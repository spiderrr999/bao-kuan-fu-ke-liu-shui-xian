import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { CHARACTER_LIBRARY, type LibraryCharacter } from "./characters";

const FIELDS = actionFields<typeof Actions>();

type Board = ApiResponse<typeof api, "getBoard">;
type Project = Board["projects"][number];
type Segment = Project["segments"][number];
type ProjectStatus = Project["status"];
type GenStatus = Segment["genStatus"];
type Account = Board["accounts"][number];
type Asset = Project["assets"][number];
type AssetKind = Asset["kind"];
type ProductInfo = Project["productInfo"];
type VoiceProfile = Project["voiceProfiles"][number];
type VoiceProfileDraft = Omit<VoiceProfile, "id" | "projectId">;

const ASSET_KINDS: { key: AssetKind; label: string; hint: string }[] = [
  { key: "character", label: "人物图", hint: "主角长相、服装参考图" },
  { key: "scene", label: "场景图", hint: "客厅、厨房等场景参考图" },
  { key: "product", label: "产品图", hint: "产品图/包装图 + 下面传分析表" },
];

function assetKindLabel(kind: AssetKind): string {
  return ASSET_KINDS.find((k) => k.key === kind)?.label ?? kind;
}

// 参考图编号顺序固定：人物图在前、场景图其次、产品图最后，同类按上传先后。
function sortedAssets(assets: Asset[]): Asset[] {
  const order: Record<AssetKind, number> = { character: 0, scene: 1, product: 2 };
  return [...assets].sort((a, b) => order[a.kind] - order[b.kind] || a.id - b.id);
}

function segmentRefAssets(p: Project, s: Segment): Asset[] {
  const all = sortedAssets(p.assets);
  if (s.assetRefs === null) return all;
  const picked = new Set(s.assetRefs);
  return all.filter((a) => picked.has(a.id));
}

function isImageAsset(a: Asset): boolean {
  return a.mimeType.startsWith("image/");
}

// 产品详细分析表解析出的结构化字段（与服务端 productInfo 对应），
// Gemini 改写和豆包生成包都以这份卖点/价格机制为准。
const PRODUCT_INFO_FIELDS: {
  key: keyof Omit<ProductInfo, "rawText" | "file" | "status" | "note">;
  label: string;
  placeholder: string;
  rows: number;
}[] = [
  { key: "spec", label: "规格", placeholder: "如：60片/瓶，买3瓶发4瓶", rows: 2 },
  { key: "sellingPoints", label: "卖点", placeholder: "逐行写核心卖点，如：血橙+复合B族，一天一片", rows: 3 },
  { key: "ingredients", label: "成分/配方", placeholder: "如：血橙粉、维生素B1/B2/B6…", rows: 2 },
  { key: "audience", label: "适用人群", placeholder: "如：50岁以上中老年人", rows: 2 },
  { key: "scenes", label: "使用场景/用法", placeholder: "如：早餐后温水送服，床头/餐桌场景", rows: 2 },
  { key: "price", label: "价格", placeholder: "如：原价199元，活动价129元到手4瓶", rows: 2 },
  { key: "priceMechanism", label: "优惠/价格机制", placeholder: "如：买3赠1，129元÷4瓶≈32元/瓶，一天约1块钱", rows: 3 },
  { key: "brandProof", label: "品牌背书", placeholder: "如：诺特兰德品牌，工厂直供", rows: 2 },
  { key: "complianceForbidden", label: "合规禁区（不能说的功效/极限词）", placeholder: "如：不能说治疗、根治、第一、几天见效", rows: 2 },
];

function hasProductInfo(p: Project): boolean {
  const i = p.productInfo;
  return Boolean(
    i.file ||
      i.sellingPoints.trim() ||
      i.price.trim() ||
      i.priceMechanism.trim() ||
      i.spec.trim() ||
      i.rawText.trim(),
  );
}

// 产品信息摘要行：只列填了的字段，数字原样保留。
function productInfoLines(p: Project): string[] {
  const i = p.productInfo;
  const rows: [string, string][] = [
    ["产品名", p.product],
    ["规格", i.spec],
    ["卖点", i.sellingPoints],
    ["成分/配方", i.ingredients],
    ["适用人群", i.audience],
    ["使用场景/用法", i.scenes],
    ["价格", i.price],
    ["优惠/价格机制（买赠/算账方式）", i.priceMechanism],
    ["品牌背书", i.brandProof],
    ["合规禁区（不能说的功效/极限词）", i.complianceForbidden],
  ];
  return rows
    .filter(([, v]) => v.trim())
    .map(([k, v]) => `${k}：${v.trim()}`);
}

function assetDisplayName(a: Asset): string {
  return a.fileName.replace(/\.[^.]+$/, "");
}

// 本段出场人物（说话人）：从台词和分镜台词栏里认。
function segmentSpeakers(p: Project, s: Segment): string[] {
  const speakers: string[] = [];
  const add = (raw: string) => {
    const name = raw.trim().replace(/[（(].*$/, "").trim();
    if (
      name &&
      name.length <= 10 &&
      !/^(台词|旁白|画外音|无|-|—)$/.test(name) &&
      !speakers.includes(name)
    ) {
      speakers.push(name);
    }
  };
  for (const line of s.dialogue.split(/\r?\n/)) {
    const m = line.match(/^\s*([^：:]{1,12})[：:]/);
    if (m?.[1]) add(m[1]);
  }
  for (const cells of parseSegmentShots(p.breakdownText, s.idx)) {
    const cell = cells[6] ?? "";
    for (const part of cell.split(/[；;]/)) {
      const m = part.match(/^\s*([^：:]{1,12})[：:]/);
      if (m?.[1]) add(m[1]);
    }
  }
  return speakers;
}

function segmentCorpus(p: Project, s: Segment): string {
  const shots = parseSegmentShots(p.breakdownText, s.idx)
    .map((cells) => cells.join(" "))
    .join("\n");
  return [shots, s.prompt, s.dialogue].join("\n");
}

// 人物图与本段内容的相关性：先认图名/角色词直接出现在分镜里，
// 再按性别/年龄/特殊角色（宇航员、外星人等）与出场人物匹配。
function characterRelevance(a: Asset, corpus: string, speakers: string[]): number {
  const name = assetDisplayName(a);
  if (name && corpus.includes(name)) return 100;
  const parts = name.split(/[·・\-_]/).map((x) => x.trim()).filter((x) => x.length >= 2);
  if (parts.some((part) => corpus.includes(part))) return 90;
  const text = `${corpus}\n${speakers.join(" ")}`;
  let score = 0;
  const femaleAsset = /女性|奶奶|贵妇|女孩|妈妈|阿姨|婆婆/.test(name);
  const maleAsset = !femaleAsset && /男性|爷爷|男孩|爸爸|大叔|大爷|老头|儿子/.test(name);
  const femaleText = /老奶奶|奶奶|老太太|婆婆|阿姨|妈妈|老婆|妻子|儿媳|女儿|女声|女人|她/.test(text);
  const maleText = /老爷爷|爷爷|老头|大爷|爸爸|老公|丈夫|儿子|男声|男人|他/.test(text);
  if (femaleAsset && femaleText) score += 40;
  if (maleAsset && maleText) score += 40;
  if (/老年|老奶奶|老爷爷/.test(name) && /老年|老人|老奶奶|老爷爷|老头|老太太|老伴/.test(text)) score += 20;
  if (/中年|中老年/.test(name) && /中年|儿媳|儿子|女儿|爸爸|妈妈/.test(text)) score += 15;
  if (/小女孩|小男孩|儿童/.test(name) && /小孩|孩子|孙子|孙女|男孩|女孩/.test(text)) score += 30;
  for (const kw of ["宇航员", "外星人", "外星长老", "精灵", "主持人"]) {
    if (name.includes(kw) && text.includes(kw)) score += 60;
  }
  return score;
}

function sceneRelevance(a: Asset, corpus: string): number {
  const name = assetDisplayName(a);
  if (name && corpus.includes(name)) return 100;
  const parts = name.split(/[·・\-_]/).map((x) => x.trim()).filter((x) => x.length >= 2);
  if (parts.some((part) => corpus.includes(part))) return 90;
  for (const kw of ["客厅", "厨房", "卧室", "餐桌", "餐厅", "院子", "阳台", "超市", "医院", "办公室", "教室", "街道", "农村", "家里", "家"]) {
    if (name.includes(kw) && corpus.includes(kw)) return 50;
  }
  return 0;
}

// 本段实际需要的参考图：默认按分镜/提示词内容自动选（出场人物的人物图、
// 本段场景图、有产品才带产品图）；用户手动勾选过就尊重勾选（产品仍按
// 本段是否有产品增减）。生成包清单与资产图补充说明都以这里为准。
function segmentEffectiveRefs(p: Project, s: Segment): Asset[] {
  const hasProduct = segmentHasProduct(p, s);
  const picked = segmentRefAssets(p, s);
  if (s.assetRefs !== null) {
    const adjusted = hasProduct
      ? [
          ...picked,
          ...p.assets.filter(
            (a) => a.kind === "product" && !picked.some((r) => r.id === a.id),
          ),
        ]
      : picked.filter((a) => a.kind !== "product");
    return sortedAssets(adjusted);
  }
  const corpus = segmentCorpus(p, s);
  const speakers = segmentSpeakers(p, s);
  const characters = picked.filter((a) => a.kind === "character");
  const scoredChars = characters
    .map((a) => ({ a, score: characterRelevance(a, corpus, speakers) }))
    .filter((x) => x.score > 0);
  // 认得出出场人物就只带对应人物图；认不出时带全部已上传人物图（宁多勿缺，
  // 说明里逐张写清名字，用户可点掉不需要的）。
  const neededChars =
    scoredChars.length > 0 ? scoredChars.map((x) => x.a) : characters;
  const scenes = picked.filter((a) => a.kind === "scene");
  const scoredScenes = scenes
    .map((a) => ({ a, score: sceneRelevance(a, corpus) }))
    .filter((x) => x.score > 0);
  const neededScenes = scoredScenes.length > 0 ? scoredScenes.map((x) => x.a) : scenes;
  const products = hasProduct ? picked.filter((a) => a.kind === "product") : [];
  const others = picked.filter(
    (a) => a.kind !== "character" && a.kind !== "scene" && a.kind !== "product",
  );
  return sortedAssets([...neededChars, ...neededScenes, ...products, ...others]);
}

const AUTO_ASSET_NOTE_PREFIXES = [
  "本段需要参考图",
  "本段已设置不参考",
  "本段无产品",
  "本段有产品",
];

// 资产图补充说明：按本段分镜/提示词自动生成，不让用户自己想写什么。
// 写清需要哪几张人物参考图（图号+人物名）、场景图、产品图；
// 没产品明确写本段无产品、不带产品图。用户可改，改完以用户版为准。
function autoAssetNote(p: Project, s: Segment): string {
  const hasProduct = segmentHasProduct(p, s);
  const refs = segmentEffectiveRefs(p, s);
  const refImages = refs.filter(isImageAsset);
  const imgNo = new Map(refImages.map((a, i) => [a.id, i + 1]));
  // 只认用户上传/选定的人物：旧拆解里没上传过的人物名不进说明。
  const speakers = segmentSpeakers(p, s).filter((name) => matchUploadedCharacter(p, name));
  const parts: string[] = [];
  const chars = refs.filter((a) => a.kind === "character");
  const scenes = refs.filter((a) => a.kind === "scene");
  const products = refs.filter((a) => a.kind === "product");
  if (s.assetRefs !== null && refs.length === 0) {
    parts.push("本段已设置不参考任何资产图，纯文字提示词生成");
  } else {
    if (chars.length > 0) {
      parts.push(
        `需要人物参考图：${chars
          .map((a) => `${imgNo.has(a.id) ? `图${imgNo.get(a.id)} ` : ""}「${assetDisplayName(a)}」`)
          .join("、")}（本段出场人物${speakers.length ? `：${speakers.join("、")}` : ""}，长相、发型、服装以人物图为准，全程不变脸不变装）`,
      );
    } else if (p.assets.some((a) => a.kind === "character")) {
      parts.push(
        `需要人物参考图：本段出场人物${speakers.length ? `（${speakers.join("、")}）` : ""}对应的人物图当前未勾选，生成前在下面勾上对应人物图`,
      );
    } else {
      parts.push(
        `需要人物参考图：本段出场人物${speakers.length ? `（${speakers.join("、")}）` : ""}的人物图当前还没上传，生成前先上传或从内置人物图库选，人物长相服装以人物图为准`,
      );
    }
    if (scenes.length > 0) {
      parts.push(
        `需要场景参考图：${scenes
          .map((a) => `${imgNo.has(a.id) ? `图${imgNo.get(a.id)} ` : ""}「${assetDisplayName(a)}」`)
          .join("、")}（场景布局陈设以场景图为准，全程不换场景）`,
      );
    } else if (p.assets.some((a) => a.kind === "scene")) {
      parts.push("需要场景参考图：本段场景图当前未勾选，生成前在下面勾上对应场景图");
    } else {
      parts.push("需要场景参考图：当前还没上传场景图，生成前先上传本段场景图，或按分镜的场景描述生成、全程不换场景");
    }
  }
  if (hasProduct) {
    if (products.length > 0) {
      parts.push(
        `需要产品图：${products
          .map((a) => `${imgNo.has(a.id) ? `图${imgNo.get(a.id)} ` : ""}「${assetDisplayName(a)}」`)
          .join("、")}（本段有产品${p.product ? `「${p.product}」` : ""}，外观包装以产品图为准，出现时包装朝镜头拍清、不遮挡）`,
      );
    } else {
      parts.push(
        `需要产品图：本段有产品${p.product ? `「${p.product}」` : ""}，但还没上传产品图，生成前先在产品区上传产品图/包装图`,
      );
    }
  } else {
    parts.push("本段无产品，不带产品图，画面不要出现产品、包装、瓶罐盒子，也不要提卖点和价格，只演剧情");
  }
  return `本段需要参考图——${parts.join("；")}。`;
}

function isAutoAssetNote(text: string): boolean {
  const t = text.trim();
  return (
    !t ||
    t === DEFAULT_SEGMENT_ASSETS ||
    AUTO_ASSET_NOTE_PREFIXES.some((prefix) => t.startsWith(prefix))
  );
}

// ---------- 固定声音锁（按上传人物形象匹配设计） ----------
// 声音不取自原视频人物：不分析、不继承原视频人物的音色，也不输出原视频
// 声音锁表。每个替换人物一份固定声音档案，根据用户上传人物图的外貌、性别、
// 年龄、身份、气质自行匹配设计（Gemini 拆解时定并自动回填，项目里可编辑）。
// 每段豆包生成包原样带上本段出场人物的声音锁全文，同一人物每段一字不差、
// 全程锁定不变，防止不同段分镜生成的音色不一样。人物范围只认用户上传/
// 从人物图库选定的人物资产：旧拆解文本里解析出的、没上传过的人物名
// 不提示建档案、不出现在面板和生成包声音锁里。已上传人物还没建档案时
// 按人物图形象自动匹配一份确定性的默认档案，用户可在面板里改细节。

const VOICE_PROFILE_FIELDS: {
  key: keyof Omit<VoiceProfileDraft, "name">;
  label: string;
  placeholder: string;
}[] = [
  { key: "gender", label: "性别", placeholder: "如：女 / 男" },
  { key: "ageRange", label: "年龄段", placeholder: "如：65-70岁" },
  { key: "timbre", label: "音色描述（音高/粗细/明亮或沙哑）", placeholder: "如：中低音，嗓音偏粗带一点沙哑，音量不大但清楚" },
  { key: "accent", label: "口音", placeholder: "如：标准普通话，带一点北方口音" },
  { key: "pace", label: "语速", placeholder: "如：偏慢，一句一顿，字字清楚" },
  { key: "toneHabit", label: "语气习惯", placeholder: "如：唠叨操心，爱反问，急了声音发紧" },
  { key: "signature", label: "标志性说话方式", placeholder: "如：开口先喊人名字，句尾爱带「你听我说」" },
];

function defaultVoiceProfileFor(name: string): VoiceProfileDraft {
  const n = name;
  const base = {
    name,
    accent: "标准普通话，无明显方言口音",
  };
  if (/奶奶|婆婆|老太太|外婆|姥姥/.test(n))
    return { ...base, gender: "女", ageRange: "65-75岁", timbre: "老年女声，中低音，嗓音偏粗、带一点沙哑和气声，音量不大但字字清楚", pace: "偏慢，一句一顿，停顿多", toneHabit: "操心唠叨，爱反问，急了声音发紧但不尖叫", signature: "开口先喊对方称呼，句尾常带「你听我说」「哎哟」" };
  if (/爷爷|老头|大爷|外公|姥爷|老伴.*男|老爷子/.test(n))
    return { ...base, gender: "男", ageRange: "65-75岁", timbre: "老年男声，低音，嗓音粗哑带痰音，气息偏短", pace: "慢，句子短，说几个字停一下", toneHabit: "固执嘴硬，嘟囔抱怨，服软时声音放低", signature: "爱哼一声再说话，句尾常带「哼」「行了行了」" };
  if (/儿媳|女儿|媳妇/.test(n))
    return { ...base, gender: "女", ageRange: "30-40岁", timbre: "青年女声，中音偏亮，清脆干净，不嗲不尖", pace: "中等偏快，干脆利落", toneHabit: "耐心哄劝，讲道理时放慢加重", signature: "称呼带敬称，句尾常带「您放心」「听我的」" };
  if (/儿子|女婿/.test(n))
    return { ...base, gender: "男", ageRange: "30-40岁", timbre: "青年男声，中低音，厚实平稳，不油腻", pace: "中等，沉稳清楚", toneHabit: "孝顺体贴，劝人时语气放软", signature: "开口先喊「妈/爸」，句尾常带「您就放心吧」" };
  if (/管家|精灵|仙女|天使/.test(n))
    return { ...base, gender: "女", ageRange: "25-35岁", timbre: "青年女声，中高音，明亮柔和、干净通透，带一点未来感但不机械", pace: "中等，平稳清楚，重点词放慢", toneHabit: "耐心讲解，亲切不聒噪", signature: "称呼带敬称，句尾常带「您看」「您放心」" };
  if (/长老|外星人|神仙|道长/.test(n))
    return { ...base, gender: "男", ageRange: "70岁以上", timbre: "老年男声，低音浑厚，嗓音沙哑带回响感，威严缓慢", pace: "慢，一字一句，停顿长", toneHabit: "沉稳威严，不急不躁", signature: "句首常带「嗯」，句尾拖长音" };
  if (/妈妈|母亲|阿姨|大妈|婶|姨/.test(n))
    return { ...base, gender: "女", ageRange: "50-60岁", timbre: "中年女声，中音，嗓音偏厚、略带沙哑，明亮但不尖", pace: "中等偏快，家常唠嗑节奏", toneHabit: "热心张罗，爱念叨，惊讶时音调上扬", signature: "爱用「我跟你说」开头，句尾常带「是不是」" };
  if (/爸爸|父亲|大叔|叔叔|大伯/.test(n))
    return { ...base, gender: "男", ageRange: "50-60岁", timbre: "中年男声，中低音，粗厚沉稳，带一点烟嗓沙哑", pace: "中等偏慢，一字一句", toneHabit: "话不多但有分量，训人时压着嗓子", signature: "句首常带「我说」，句尾常带「听见没」" };
  if (/孙女|小女孩|女孩|丫头/.test(n))
    return { ...base, gender: "女", ageRange: "8-12岁", timbre: "女童声，高音清亮，奶声奶气但不含糊", pace: "偏快，蹦豆子一样", toneHabit: "撒娇讨喜，惊讶时拖长音", signature: "爱喊「奶奶/爷爷」开头，句尾常带「嘛」" };
  if (/孙子|小男孩|男孩|小子/.test(n))
    return { ...base, gender: "男", ageRange: "8-12岁", timbre: "男童声，高音偏脆，活泼有劲", pace: "偏快，短句连珠", toneHabit: "调皮抢话，得意时扬声", signature: "爱用感叹句，句尾常带「啦」「哇」" };
  if (/老婆|妻子|媳妇|女人|女性|姑娘|姐姐|妹妹/.test(n))
    return { ...base, gender: "女", ageRange: "40-50岁", timbre: "中年女声，中音偏亮，干净利落", pace: "中等，清楚有节奏", toneHabit: "直来直去，埋怨时语速加快", signature: "句尾常带「你说是不是」" };
  if (/老公|丈夫|男人|男性|哥哥|弟弟|小伙/.test(n))
    return { ...base, gender: "男", ageRange: "40-50岁", timbre: "中年男声，中低音，厚实清楚", pace: "中等，沉稳", toneHabit: "好商量，急了声音抬高但不吼", signature: "句首常带「行行行」，句尾常带「听你的」" };
  if (/主持人|主播|旁白|画外音/.test(n))
    return { ...base, gender: "女", ageRange: "30-40岁", timbre: "播音女声，中高音，明亮圆润，吐字标准", pace: "中等偏快，节奏感强", toneHabit: "热情促单，重点词加重拖长", signature: "句尾常带「赶紧的」「别错过」" };
  return { ...base, gender: "按人物图性别固定（生成前在声音锁里补齐）", ageRange: "按人物图年龄感固定（生成前在声音锁里补齐）", timbre: "与人物图年龄性别一致的固定音色，音高粗细全程不变", pace: "中等，字字清楚", toneHabit: "贴合人物身份的家常语气", signature: "说话方式全程保持同一习惯，不中途换腔" };
}

// 声音锁全文：格式固定、逐字生成，同一份档案在每段生成包里一字不差。
// 档案里没填的字段用按人物形象/身份匹配的默认值补齐，保证锁是具体的、不是空话。
function voiceLockText(profile: VoiceProfileDraft): string {
  const d = defaultVoiceProfileFor(profile.name);
  const pick = (v: string, fallback: string) => v.trim() || fallback;
  const name = profile.name.trim();
  return `【固定声音锁｜${name}】性别：${pick(profile.gender, d.gender)}；年龄段：${pick(profile.ageRange, d.ageRange)}；音色：${pick(profile.timbre, d.timbre)}；口音：${pick(profile.accent, d.accent)}；语速：${pick(profile.pace, d.pace)}；语气习惯：${pick(profile.toneHabit, d.toneHabit)}；标志性说话方式：${pick(profile.signature, d.signature)}。${name}全程只用这一个按人物形象匹配设计的声音说话（不取原视频人物声音）：同一音色、同一音高、同一粗细、同一口音、同一语速基调，禁止换声、禁止变调、禁止换口音、禁止忽男忽女、忽老忽少；情绪变化只改变语气强弱和音量，不改变音色本身；不同段、不同分镜里${name}的声音必须听起来是同一个人。`;
}

function normalizeVoiceName(name: string): string {
  return name
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/^图\d+\s*/, "")
    .replace(/[\s「」『』《》]/g, "")
    .trim();
}

// 人物范围的唯一依据：用户上传/从人物图库选定的人物资产。
// 拆解文本、台词里出现的人名只有对得上这些人物图，才算本项目的人物；
// 对不上的（没上传过的人物）一律不进声音锁面板和生成包。
function uploadedCharacterAssets(p: Project): Asset[] {
  return p.assets.filter((a) => a.kind === "character");
}

function uploadedCharacterNames(p: Project): string[] {
  const names: string[] = [];
  for (const a of uploadedCharacterAssets(p)) {
    const name = assetDisplayName(a).trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

// 人名与已上传人物图的对应：同名，或一方包含另一方
// （如说话人「老奶奶」对人物图「老奶奶·蓝碎花围裙」）。
function matchUploadedCharacter(p: Project, rawName: string): Asset | null {
  const name = normalizeVoiceName(rawName);
  if (!name) return null;
  const chars = uploadedCharacterAssets(p);
  const exact = chars.find((a) => normalizeVoiceName(assetDisplayName(a)) === name);
  if (exact) return exact;
  return (
    chars.find((a) => {
      const an = normalizeVoiceName(assetDisplayName(a));
      return an.length >= 2 && name.length >= 2 && (an.includes(name) || name.includes(an));
    }) ?? null
  );
}

// 已保存档案里只保留对得上已上传人物图的，残留的别的人物档案不展示不用。
function validVoiceProfiles(p: Project): VoiceProfile[] {
  return p.voiceProfiles.filter((v) => matchUploadedCharacter(p, v.name));
}

// 说话人/人物图名与声音档案匹配：同名优先，其次互相包含（如档案「婆婆」
// 对说话人「图1婆婆」、档案「老年女性·婆婆」对说话人「婆婆」）。
function matchVoiceProfile(p: Project, rawName: string): VoiceProfile | null {
  const name = normalizeVoiceName(rawName);
  if (!name || !matchUploadedCharacter(p, name)) return null;
  const profiles = validVoiceProfiles(p);
  const exact = profiles.find((v) => normalizeVoiceName(v.name) === name);
  if (exact) return exact;
  return (
    profiles.find((v) => {
      const vn = normalizeVoiceName(v.name);
      return vn.length >= 2 && (vn.includes(name) || name.includes(vn));
    }) ?? null
  );
}

type SegmentVoiceEntry = {
  /** 台词/画面里的人物称呼 */
  speaker: string;
  profile: VoiceProfileDraft;
  /** true=项目里已保存的档案；false=按人物形象/身份匹配的默认档案（还没建） */
  saved: boolean;
};

// 本段出场人物的声音锁：只认用户上传/选定的人物——台词说话人对得上
// 人物图的才带锁，再补本段参考人物图里没覆盖的已上传人物；旧拆解里
// 没上传过的人物名直接跳过，不出现在生成包声音锁里。已上传人物没建
// 档案时按人物图形象用确定性默认档案，保证每段都有锁、同一人物每段一致。
function segmentVoiceEntries(p: Project, s: Segment, refs: Asset[]): SegmentVoiceEntry[] {
  const entries: SegmentVoiceEntry[] = [];
  const coveredAssetIds = new Set<number>();
  const addAsset = (asset: Asset, speakerLabel: string) => {
    if (coveredAssetIds.has(asset.id)) return;
    coveredAssetIds.add(asset.id);
    const assetName = assetDisplayName(asset);
    const matched =
      matchVoiceProfile(p, assetName) ?? matchVoiceProfile(p, speakerLabel);
    entries.push({
      speaker: speakerLabel || assetName,
      profile: matched ?? defaultVoiceProfileFor(assetName),
      saved: Boolean(matched),
    });
  };
  for (const speaker of segmentSpeakers(p, s)) {
    const asset = matchUploadedCharacter(p, speaker);
    if (asset) addAsset(asset, normalizeVoiceName(speaker));
  }
  for (const a of refs) {
    if (a.kind === "character") addAsset(a, assetDisplayName(a));
  }
  return entries;
}

function voiceLockBlock(entries: SegmentVoiceEntry[]): string {
  if (entries.length === 0) {
    return "【固定声音锁】本段没有你上传/选定的人物出场，不要自创人物或声音；如需人物开口，先上传或从人物图库选定人物图并在「固定声音锁」里建好档案，再按档案发声。";
  }
  return [
    "【固定声音锁（本段出场人物，逐字执行，防不同段音色不一致）】下面每个人物的声音锁全文必须原样执行，同一人物在所有段、所有分镜里都是同一个声音；不同人物声音要有明显区分（男女老少分开，不串声、不共用一个音色）：",
    ...entries.map((e) => voiceLockText(e.profile)),
    `台词说话人对应声音锁：${entries.map((e) => `${e.speaker}→【固定声音锁｜${e.profile.name.trim()}】`).join("；")}。每句台词只用对应人物的声音锁发声，口型与该人物声音同步，不得把甲的台词用乙的声音说。`,
  ].join("\n");
}

// 项目人物名单 = 用户上传/选定的人物图，供一键建声音档案。
// 拆解文本里的说话人不算人物名单，没上传过的人名不提示建档案。
function projectCharacterNames(p: Project): string[] {
  return uploadedCharacterNames(p);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

// 要复刻的原视频文件：一键 Gemini 拆解必需（Gemini 读不了链接），链接只作对照。
// 上限对齐 Gemini Apps 官方限制：单个视频最大 2GB、单次最多 10 个附件、
// 免费版视频总时长最长 5 分钟（Pro/Ultra 1 小时）。大文件自动分片上传
// （每片 8MB）服务端拼装，102MB 不用自己压缩。
const MAX_SOURCE_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const GEMINI_MAX_ATTACHMENTS = 10;
const GEMINI_FREE_MAX_VIDEO_SECONDS = 5 * 60;
const SOURCE_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024;
const SOURCE_VIDEO_ACCEPT = "video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi";

// 一键发给 Gemini 的附件选择（与服务端 requestGeminiBreakdown 同一套规则）：
// Gemini 单次最多 10 个附件，原视频和产品分析表先占位，剩下名额按
// 人物图 > 产品图 > 场景图 > 人物/产品/场景文件 的优先级取，超限的
// 不带并在页面和提示词里明说，绝不悄悄丢。选中的图片图号顺序固定为
// 人物图、场景图、产品图（同类按上传先后），提示词与附件清单共用这套图号。
type GeminiAttachmentSelection = {
  images: Asset[];
  files: Asset[];
  dropped: Asset[];
  totalCount: number;
};

function geminiAttachmentSelection(p: Project): GeminiAttachmentSelection {
  const hasAnalysisFile = Boolean(p.productInfo.file);
  const slots = Math.max(0, GEMINI_MAX_ATTACHMENTS - 1 - (hasAnalysisFile ? 1 : 0));
  const priority = (a: Asset): number => {
    const kindRank = a.kind === "character" ? 0 : a.kind === "product" ? 1 : 2;
    return (isImageAsset(a) ? 0 : 3) + kindRank;
  };
  const ranked = [...p.assets].sort(
    (a, b) => priority(a) - priority(b) || a.id - b.id,
  );
  const selected = ranked.slice(0, slots);
  const dropped = sortedAssets(ranked.slice(slots));
  return {
    images: sortedAssets(selected.filter(isImageAsset)),
    files: sortedAssets(selected.filter((a) => !isImageAsset(a))),
    dropped,
    totalCount: 1 + (hasAnalysisFile ? 1 : 0) + selected.length,
  };
}

function sourceVideoFileError(file: File): string | null {
  const ext = file.name.includes(".")
    ? file.name.slice(file.name.lastIndexOf(".")).toLowerCase()
    : "";
  const videoExts = [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"];
  if (!file.type.startsWith("video/") && !videoExts.includes(ext)) {
    return `「${file.name}」不是视频文件，请选择 MP4、MOV、WEBM 等视频格式。`;
  }
  if (file.size === 0) return `「${file.name}」是空文件，请换一个视频。`;
  if (file.size > MAX_SOURCE_VIDEO_BYTES) {
    return `「${file.name}」有 ${formatBytes(file.size)}，超过 Gemini 官方单个视频 2GB 上限，请换一个 2GB 以内的原视频。`;
  }
  return null;
}

export type SourceVideoUploadProgress = { percent: number; finishing: boolean };

// 分片上传原视频：逐片传、单片失败自动重试，全部传完服务端拼装成完整文件。
async function uploadSourceVideoChunked(
  projectId: number,
  file: File,
  onProgress: (p: SourceVideoUploadProgress) => void,
): Promise<void> {
  const totalChunks = Math.ceil(file.size / SOURCE_VIDEO_CHUNK_BYTES);
  const { uploadId } = await api.startSourceVideoUpload({
    projectId,
    fileName: file.name,
    mimeType: file.type,
    totalBytes: file.size,
    totalChunks,
  });
  try {
    let sentBytes = 0;
    onProgress({ percent: 0, finishing: false });
    for (let index = 0; index < totalChunks; index++) {
      const start = index * SOURCE_VIDEO_CHUNK_BYTES;
      const slice = file.slice(start, Math.min(start + SOURCE_VIDEO_CHUNK_BYTES, file.size));
      const dataBase64 = bytesToBase64(new Uint8Array(await slice.arrayBuffer()));
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await api.uploadSourceVideoChunk({ projectId, uploadId, index, dataBase64 });
          lastError = null;
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (lastError) throw lastError;
      sentBytes += slice.size;
      onProgress({
        percent: Math.min(100, Math.round((sentBytes / file.size) * 100)),
        finishing: false,
      });
    }
    onProgress({ percent: 100, finishing: true });
    await api.finishSourceVideoUpload({
      projectId,
      uploadId,
      fileName: file.name,
      mimeType: file.type,
      totalBytes: file.size,
      totalChunks,
    });
  } catch (e) {
    await api.abortSourceVideoUpload({ projectId, uploadId }).catch(() => undefined);
    throw e;
  }
}

// 读本地视频时长（秒），读不到返回 null；只用于免费版 5 分钟上限提醒，不拦上传。
function readVideoDurationSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    const done = (v: number | null) => {
      URL.revokeObjectURL(url);
      resolve(v);
    };
    video.preload = "metadata";
    video.onloadedmetadata = () =>
      done(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => done(null);
    video.src = url;
  });
}

function geminiDurationWarning(durationSeconds: number | null): string | null {
  if (durationSeconds === null || durationSeconds <= GEMINI_FREE_MAX_VIDEO_SECONDS) {
    return null;
  }
  const mins = (durationSeconds / 60).toFixed(1);
  return `这个原视频约 ${mins} 分钟，超过 Gemini 免费版 5 分钟时长上限，发送拆解时可能被 Gemini 拒绝（Pro/Ultra 上限 1 小时）。`;
}

function sourceVideoProgressLabel(p: SourceVideoUploadProgress | null): string {
  if (!p) return "原视频上传中…";
  return p.finishing
    ? "原视频传完了，正在拼装成完整文件…"
    : `原视频上传中… ${p.percent}%（大文件自动分片，请别关页面）`;
}

const PROJECT_STATUS: { key: ProjectStatus; label: string }[] = [
  { key: "pending_breakdown", label: "待拆解" },
  { key: "broken_down", label: "已拆解" },
  { key: "generating", label: "生成中" },
  { key: "pending_edit", label: "待剪辑" },
  { key: "done", label: "已完成" },
];

const GEN_STATUS: Record<GenStatus, { label: string; color: string }> = {
  pending: { label: "待生成", color: "var(--dim)" },
  submitted: { label: "已提交豆包生成", color: "var(--amber)" },
  generated: { label: "已生成", color: "var(--ok)" },
  failed: { label: "失败重做", color: "var(--danger)" },
};

const COMPLIANCE_ITEMS: { key: string; label: string; hint: string }[] = [
  { key: "efficacy", label: "无功效宣称", hint: "不写治疗、改善、调理某病症等医疗功效" },
  { key: "symptom", label: "无症状暗示", hint: "剧情不暗示用了产品症状就消失" },
  { key: "absolute", label: "无绝对化用语", hint: "不用最、第一、100%、根治、永不复发" },
  { key: "instant", label: "无即时见效", hint: "不承诺几天见效、立刻有效" },
  { key: "price", label: "价格参数一致", hint: "价格、规格、活动机制与产品详细分析表完全一致，不照搬原视频、不跨产品混用" },
  { key: "causal", label: "无未经证实因果", hint: "剧情冲突与产品之间不编造因果关系" },
  { key: "visual", label: "画面干净", hint: "无字幕、无花字、人物与产品无文字无 logo" },
];

// 总时长自由填写（5–180秒，最长3分钟）；拆段按豆包单段最长15秒，尾段为剩余秒数。
const SEG_MAX_SECONDS = 15;

function segmentCount(totalSeconds: number): number {
  return Math.max(1, Math.ceil(totalSeconds / SEG_MAX_SECONDS));
}

function segmentRange(totalSeconds: number, idx: number): { start: number; end: number; dur: number } {
  const start = (idx - 1) * SEG_MAX_SECONDS;
  const end = Math.min(start + SEG_MAX_SECONDS, totalSeconds);
  return { start, end, dur: end - start };
}

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}秒`;
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return s ? `${m}分${s}秒` : `${m}分钟`;
}

function segmentPlanLabel(totalSeconds: number): string {
  const n = segmentCount(totalSeconds);
  const tail = totalSeconds - (n - 1) * SEG_MAX_SECONDS;
  if (n === 1) return `1段 × ${totalSeconds}秒`;
  return tail === SEG_MAX_SECONDS
    ? `${n}段 × 15秒`
    : `${n - 1}段 × 15秒 + 尾段${tail}秒（共${n}段）`;
}

function todayShanghai(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatRunTime(iso: string | null): string {
  if (!iso) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }
}

function geminiPrompt(p: Project): string {
  const segCount = segmentCount(p.totalSeconds);
  const tail = p.totalSeconds - (segCount - 1) * SEG_MAX_SECONDS;
  const durationLabel =
    p.totalSeconds >= 60
      ? `${p.totalSeconds}秒（${formatDuration(p.totalSeconds)}）`
      : `${p.totalSeconds}秒`;
  const selection = geminiAttachmentSelection(p);
  const refImages = selection.images;
  const imgNoOf = new Map(refImages.map((a, i) => [a.id, i + 1]));
  const describeImgs = (kind: AssetKind) =>
    refImages
      .filter((a) => a.kind === kind)
      .map((a) => `图${imgNoOf.get(a.id)}「${assetDisplayName(a)}」`)
      .join("、");
  const characterImgs = describeImgs("character");
  const sceneImgs = describeImgs("scene");
  const productImgs = describeImgs("product");
  const assetFileLine = selection.files.length
    ? `\n另外随附${selection.files.length}个资产文件（不是参考图、没有图号，不要给它们编图号）：${selection.files
        .map((a) => `${assetKindLabel(a.kind)}文件「${a.fileName}」`)
        .join("、")}，请打开读，里面的人物/场景/产品说明与参考图一起作为替换依据。`
    : "";
  const droppedLine = selection.dropped.length
    ? `\n注意：Gemini 单次最多${GEMINI_MAX_ATTACHMENTS}个附件，本次已优先带原视频、人物图、产品图和产品分析表，下面这些没带上、你看不到，不要引用、不要凭空描述它们：${selection.dropped
        .map((a) => `${assetKindLabel(a.kind)}「${a.fileName}」`)
        .join("、")}。没带上的场景图对应的场景，按产品分析表的使用场景和本提示词的场景要求用文字写清并全程保持一致，标注「场景图未随附，待补」。`
    : "";
  const assetLine = `
【我的人物、场景、产品参考图（随本提示词一起发给你，图号就是附件顺序，不要自己重新编号）】
${characterImgs ? `- 人物图：${characterImgs}。本片出场人物只能是上面这些我上传/选定的人物，一个都不能多：复刻时必须用这些人物替换原视频里的人物，先按原视频人物的出场顺序和人物关系做一一对应（对应表写在改写方案里），新人物长相、发型、年龄感、体型、服装全部以对应人物图为准，不得保留原视频人物的长相和服装。严禁自创、新增任何没给人物图的人物，也严禁给人物另起名字或换称呼——人物名必须原样用人物图名（图号+「人物图名」），对应表、声音锁档案表、分镜表台词说话人、每段提示词里全部一致；原视频人物比我给的人物多时，把多余角色的台词和动作合并给已给人物，绝不新增人物凑数；我给的人物比原视频多时只用剧情需要的并说明哪几张本次不用。` : "- 人物图：暂未上传/未从人物图库选。改写前先提醒我上传人物图或从人物图库选人，并标注「待补人物图」；在我给出人物图之前，严禁自创任何人物、严禁给角色起名字或编身份称呼、严禁凭空编人物长相服装，出场人物位置一律写「待补人物图」占位。"}
${sceneImgs ? `- 场景图：${sceneImgs}。复刻时必须用这些场景替换原视频场景：场景布局、陈设、光线氛围以对应场景图为准，多张场景图按分镜所在场景逐段对应，不得照搬原视频的场景陈设。` : "- 场景图：暂未上传。场景按产品分析表的使用场景/用法用文字写清（地点、陈设、光线），全程保持同一场景不跳变，并标注「待补场景图」；不要照搬原视频场景的标志性陈设。"}
${productImgs ? `- 产品图：${productImgs}。产品外观、包装外形颜色以产品图为准，产品信息（卖点、价格机制）以上面的产品详细分析表为准，两者一起用。` : "- 产品图：暂未上传。产品外观按产品详细分析表的规格描述写，并标注「待补产品图」；不要照搬原视频产品的包装。"}
每段只引用本段实际需要的图：本段出现哪些人物就引用哪些人物图（图号+人物名），出现场景引用场景图，有产品引用产品图，没产品不引用产品图。${assetFileLine}${droppedLine}`;
  // Gemini 读不了爆款链接，提示词里只认随附的原视频文件，链接不进提示词。
  const sourceLine = p.sourceVideo
    ? `已上传原视频文件「${p.sourceVideo.fileName}」（随本提示词一起发给你，请以视频画面和声音为准拆解）`
    : "";
  const infoLines = productInfoLines(p);
  const rawExcerpt = p.productInfo.rawText.trim().slice(0, 10000);
  const analysisFileLine = p.productInfo.file
    ? `我还随附了产品详细分析表文件「${p.productInfo.file.fileName}」，请打开读它；下面摘录与分析表文件冲突时，以分析表文件的数字为准。`
    : "";
  const productBlock = infoLines.length || rawExcerpt
    ? `【产品详细分析表（改写的唯一依据，换产品就换这份表）】
${analysisFileLine ? `${analysisFileLine}\n` : ""}${infoLines.join("\n")}${rawExcerpt ? `\n分析表原文摘录：\n${rawExcerpt}` : ""}`
    : `【产品详细分析表】（还没上传：改写前先提醒我上传产品详细分析表，或至少补齐产品名、规格、卖点、成分/配方、适用人群、使用场景、价格、优惠/价格机制、品牌背书、合规禁区；没有这些信息不要照搬原视频产品的卖点和价格硬编）`;
  const savedVoiceProfiles = validVoiceProfiles(p);
  const voiceBlock = savedVoiceProfiles.length
    ? `
【固定声音锁（已按我上传的人物形象匹配设计好，全程锁定不变，防不同段生成音色不一致）】
声音不取自原视频人物：不要分析、不要继承原视频人物的音色，不要输出原视频声音锁表。下面每个替换人物已经有一份按其人物图外貌、性别、年龄、身份、气质匹配设计好的固定声音档案，拆解、改写、分镜和每段提示词里必须原样沿用，不得改音色、不得换口音、不得给同一人物另编一个声音；我上传/选定的人物里还没有档案的，按他的人物图外貌、性别、年龄、身份、气质自行匹配设计一份新的并补进档案表；没上传过的人物不建档案、不出现在档案表里：
${savedVoiceProfiles.map((v) => voiceLockText(v)).join("\n")}`
    : `
【固定声音锁（你要按我上传的人物形象自行匹配设计，防不同段生成音色不一致）】
声音不取自原视频人物：不要听、不要分析、不要继承原视频人物的音色，不要输出原视频声音锁表。我上传/选定的每个出场人物必须有一份固定声音档案并全程锁定不变，没上传过的人物不建档案：根据我上传人物图的外貌、性别、年龄、身份、气质，为每人自行匹配设计一个最贴合这个形象的声音，定好性别、年龄段、音色描述（音高/粗细/明亮或沙哑）、口音、语速、语气习惯、标志性说话方式，写进下面改写方案的「固定声音锁档案表」。不同人物声音要有明显区分（男女老少分开，不能两个人共用一个音色），定好后全片不许再改。`;
  return `你是一名短视频电商编导，请分析拆解我上传的这条爆款AI视频，并把它改写成我能直接复刻生成的版本。这次复刻要整套换成我的人物、我的场景和我的产品：用我随附的人物图替换原视频人物、用我随附的场景图替换原视频场景、产品按我随附的产品图和产品详细分析表植入。改写不是换个产品名套原台词：剧情钩子、台词、卖点植入和促单段都要按我的人物身份关系和产品详细分析表重新匹配，台词内容换成匹配我人物和产品的版本，卖点和价格机制随产品换。

【原视频】${sourceLine || "（未上传原视频文件：Gemini 读不了爆款链接，请先上传原视频文件，并把视频文件随本提示词一起发给它）"}
${productBlock}
【目标受众】${p.productInfo.audience.trim() || "50岁以上中老年人"}，微信视频号/抖音投流
【成片总时长】${durationLabel}，共${segCount}段：${segmentPlanLabel(p.totalSeconds)}（豆包 Seedance 2.0 mini 单段最长15秒${tail < SEG_MAX_SECONDS && segCount > 1 ? `，尾段只生成${tail}秒` : ""}）${assetLine}${voiceBlock}
【复刻匹配总要求（最重要，先看清再拆）】
- 人物匹配：原视频有几个人、什么身份关系、什么出场顺序，先拆清；再用我的人物图一一对应替换，对应关系全程不变（同一个人不能中途换图、换脸、换装）。出场人物只能是我上传/选定的人物图里的人物，严禁自创、新增没给图的人物，严禁给人物另起名字或换称呼，人物名全程原样用人物图名（图号+「人物图名」）。我给的人物图比原视频人物多时，只用剧情需要的人物并说明哪几张本次不用；比原视频人物少时，把多余角色的台词和动作合并给已有对应人物，绝不新增人物凑数、不要新编人物长相。
- 场景匹配：原视频场景只拆结构（在哪演、怎么走位），画面场景换成我的场景图；没给场景图的段落，场景文字描述要与产品使用场景对得上（如餐桌、床头、厨房），全程同一场景、陈设光线不跳变。
- 产品匹配：剧情冲突、人物困扰、卖点植入、价格促单全部对准我的产品（分析表），原视频产品的卖点价格一律作废。
- 台词匹配：保留原爆款的钩子结构、冲突节奏、反转位置和每句台词的功能（留人/起冲突/反转/带卖点/促单），但台词内容必须按新人物身份、关系、年龄口吻和我的产品重新写：称呼要对（如婆婆叫儿媳、老伴之间怎么称呼）、说话习惯要像这个年龄身份的人、男女声线分开；不得整句照搬原视频台词，不得把原人物身份的台词套到新人物嘴上。
- 声音锁匹配：声音按我上传的人物形象匹配生成，不取原视频人物的声音——不要分析或继承原视频人物音色，不要输出原视频声音锁表。我上传/选定的每个出场人物一份固定声音档案（性别、年龄段、音色描述、口音、语速、语气习惯、标志性说话方式），根据人物图的外貌、性别、年龄、身份、气质自行匹配设计、全程锁定不变，没上传过的人物不建档案；上面已给档案的人物原样沿用，没给的按形象新设计并写进档案表。不同人物声音明显区分（男女老少分开），同一人物在所有段、所有分镜里同一音色，禁止换声、变调、换口音——这是为了防我逐段生成时同一人物每段音色不一样。

请按下面顺序输出，全部用中文：

一、爆款拆解
1. 前3秒钩子：画面、台词、为什么能留住人
2. 剧情结构：冲突怎么起、反转在哪、情绪怎么推
3. 人物关系与场景资产：原视频几个人、各自什么身份、年龄感、相互关系、出场顺序、谁先说话；原场景在哪、什么陈设（这部分只作结构参考，改写时换成我的人物图和场景图）
4. 台词逐句抄录，标注每句说话人、时长位置和这句的功能（留人钩子/起冲突/反转/带卖点/促单），方便改写时保留功能、换掉内容
5. 产品植入点：原视频在第几秒、用什么方式带出产品；原视频产品的卖点、价格、赠品、品牌单独列出来标注「原产品信息，改写时全部作废」，方便核对没有照搬

二、改写方案（换成我的人物、我的场景和我的目标产品，按人物图/场景图/产品详细分析表改）
- 先给一张「人物替换对应表」：原视频人物（身份+出场顺序）｜对应我的人物图（图号+人物名）｜新人物身份与关系｜年龄口吻与声线（按新人物形象匹配设计的男声/女声、语速习惯，不取原视频人物声音）。对应表的新人物只能是我上传/选定的人物图里的人物，人物名原样用人物图名；后面分镜表和每段提示词里的人物一律用这些新人物（图号+人物图名），不许再出现原视频人物称呼，也不许出现任何没给人物图的人物或自创称呼；人物关系要与人物图年龄感对得上（如图里是老年女性就不能演儿媳，关系对不上时在对应表里调整身份并说明）
- 再给一张「固定声音锁档案表」，只给我上传/选定且出场的人物建行（行数不能超过我给的人物图张数，没上传过的人物绝不建行），每人一行，固定八栏、一栏不能省，表头原样写：| 人物名 | 性别 | 年龄段 | 音色描述 | 口音 | 语速 | 语气习惯 | 标志性说话方式 |。人物名与对应表的新人物、人物图名原样一致，不许另起名字；每人的声音根据其人物图的外貌、性别、年龄、身份、气质自行匹配设计，不取原视频人物声音、不要输出原视频声音锁表。音色描述写清音高、粗细、明亮或沙哑（如「中低音，嗓音偏粗带一点沙哑」），口音、语速、语气习惯、标志性说话方式都要具体到能照着生成、且与人物图外貌年龄性别和身份气质对得上。上面已给声音锁的人物按已给档案原样填表，不得改；没给的按人物形象新设计。不同人物声音要有明显区分（男女老少分开，音高粗细拉开差距），定好后全程不变：后面分镜表台词栏和每段提示词里同一人物的声音描述必须与这张表逐字一致，不许每段换一种说法、更不许换音色
- 再给「场景替换说明」：原场景｜换成我的场景图（图号）或文字场景描述｜每段在哪个场景演。走位和动作可以借原视频结构，但陈设、光线、氛围按我的场景图
- 保留原视频的钩子结构和冲突节奏，人物、场景、剧情细节、台词全部换新，不照抄原台词
- 台词匹配（逐句对着原台词功能改）：每句新台词要同时对上三件事——说话的新人物身份关系与年龄口吻（称呼、语气、用词像真人）、本段剧情冲突、我的产品（困扰/使用场景/卖点/价格机制，来自分析表）；钩子句保留留人功能但冲突起因换成与我产品相关的困扰，反转句保留反转功能但内容换新，促单句只说分析表的价格机制。台词字数与每句时长位置匹配，短句口语化、去AI味、不重复；写完自查：有没有整句照搬原台词、有没有原人物身份称呼、有没有原产品卖点价格，有就改掉
- 钩子必须与我的目标产品直接相关：冲突起因、人物困扰、使用场景要对准分析表里的适用人群和使用场景，让观众一眼知道这条视频跟这个产品有关；不要用原视频产品的卖点做钩子
- 卖点植入按分析表来：从卖点里挑与剧情冲突最贴的1-2个做主线植入，成分/配方只按分析表说、分析表没写的成分和作用不要编；卖点要通过人物动作、场景和台词自然带出，不要硬念说明书
- 价格机制按分析表来：促单段把价格和优惠机制说完整——原价、活动价、到手价、买赠/赠品、规格数量、算账方式（每瓶/每天多少钱）分析表里有什么说什么，数字一字不改照分析表；只能用分析表数字做简单算术并写清算式，不得改价、不得自加赠品折扣、不得编分析表没有的活动；分析表没写的价格信息不要编，在方案里标注「待补」
- 品牌背书只用分析表里写的，没有就不要编品牌故事、工厂、代言
- 原视频产品的卖点、成分、价格、赠品、品牌、规格全部作废：改写稿里出现任何原产品信息都算错，写完逐项自查一遍
- 逐段明确产品出现情况：每一段都要标注「本段是否出现产品：有/无」。有产品的段，把产品写进该段分镜和提示词：产品外观/包装按产品图、出现时机（镜号+段内时间）、人物怎么拿/怎么用、镜头怎么拍（景别+运镜拍清产品），并标注本段植入哪个卖点、台词怎么带出；涉及价格/促单的段标注本段要说的价格机制台词（数字照分析表）。没产品的段只演剧情，明确写「本段不出现产品」，不要提前植入、不要出现产品包装、不要提卖点价格品牌，该段提示词不引用产品图
- 每段标注本段需要的参考图：出现哪些人物就写需要哪些人物参考图（图号+人物名），出现场景写场景图（图号），有产品写产品图（图号），没产品明确写本段无产品、不带产品图；不要写笼统的「参考资产图」
- 口播口语化、像真人说话、去AI味，短句，不重复表达；价格算账台词要像真人算账，一句一句说清
- 合规红线：不写医疗功效宣称、不暗示症状改善、不用绝对化用语、不承诺即时见效、不编造剧情与产品的因果；分析表合规禁区里列的词和说法一个都不能出现；价格和产品参数只能用分析表数字，不得擅自修改
- 附一张「卖点与价格机制落点表」：段号｜本段植入卖点｜对应台词｜价格/机制数字（标注来自分析表哪一项），没有卖点价格的段写「无」

三、九栏分镜表（按段分表，每段最长15秒${tail < SEG_MAX_SECONDS && segCount > 1 ? `、尾段${tail}秒` : ""}，每段内时间从0开始，整秒不带小数）
每段一张表，表头写清「第X段（成片起止秒）｜本段是否出现产品：有/无｜本段需要的参考图：图X人物参考图「人物名」、图X场景图${"、有产品写图X产品图、没产品写不带产品图"}」，固定九栏，一栏都不能省、不能合并：
段内起止（时长）｜分镜序号｜景别｜镜头运镜与画面内容｜灯光・色调｜主体动作（首帧→中段→尾帧）｜台词｜音效与背景音乐｜详细AI视频生成提示词
- 每个分镜一行，九栏逐栏写实：段内起止写清如「0-4秒」；景别写清远/全/中/近/特写；运镜写清推/拉/摇/移/跟/固定及画面里有什么，画面里的人物写图号+人物名、场景写场景图图号（或文字场景），与附件图号一致；灯光色调写清光源方向、明暗、冷暖并与场景图氛围一致；主体动作按首帧→中段→尾帧写清新人物姿态、手势、表情变化；台词栏写「说话人（图号+人物名/身份称呼）：改写后的台词原话」并标注口型与情绪（如嘴唇张合幅度、语速、喜怒）和说话人对应的固定声音锁（写「声音锁：人物名」，声线按声音锁档案表执行，不许在分镜里另编音色），说话人必须是对应表里的新人物，也就是我上传/选定的人物之一，严禁出现没给人物图的说话人；音效与背景音乐写清环境声、动作音效、音乐进出点
- 有产品的分镜，运镜与画面内容、主体动作里要写清产品怎么出现、人物怎么拿/怎么用、卖点怎么通过动作或台词带出；价格/促单分镜台词栏把价格机制台词写完整，数字照分析表
- 第九栏「详细AI视频生成提示词」不是这一镜的一句话概括，必须把本行前八栏的详情全部写进提示词：段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词（说话人+原话+口型情绪+对应固定声音锁）、音效与背景音乐、参考图图号与人物/场景/产品一致性要求、无字幕无文字无水印，一项都不能丢

四、每段的豆包生成提示词（单独列出，可直接复制到豆包画布生成）
- 每段一条完整提示词，但绝不能是单条简略概括：必须按上面九栏分镜表逐个分镜拼装，本段有几个分镜就写几个分镜段落，顺序与分镜表一致，不得合并、省略或改写任何一镜
- 每个分镜段落都要写全：段内起止时间、镜号、景别、运镜与画面内容、灯光色调、主体动作（首帧→中段→尾帧）、台词（说话人+原话+口型情绪+对应固定声音锁）、音效与背景音乐、参考图图号与人物/场景/产品一致性要求、无字幕无文字无水印；与分镜表对应行内容一致，分镜表里有的详情提示词里必须有
- 提示词开头先写本段总要求：本段时长、9:16竖屏、人物长相发型服装体型、场景布局陈设、产品包装外形颜色全部以参考图为准、全程不变脸不变装不换场景；结尾再重申：画面无字幕、无花字、无文字、无水印，人物与产品无文字、无logo
- 注明本段需要的参考图：${refImages.length ? `图号与本次附件顺序完全一致、不要重新编号，按上面参考图清单写清本段需要哪几张——出现哪些人物写哪些人物图（图号+人物名），场景写场景图（图号），有产品写产品图（图号），没产品明确写本段无产品、不带产品图；每个分镜写清本镜参考哪几张图，人物长相服装、场景陈设、产品包装分别以对应图号为准` : "写清本段需要人物参考图（出场人物）、场景图，有产品才要产品图、没产品明确写不带产品图；每个分镜写清本镜参考哪几张图"}
- 每段提示词开头先标注「本段是否出现产品：有/无」。有：把产品明确写进提示词——产品外观/包装按产品图图号、出现时机（镜号+段内时间）、人物怎么拿/怎么用、镜头怎么拍（景别+运镜，产品朝向镜头、包装拍清不遮挡），并写清本段卖点植入方式（哪个卖点、通过什么动作/台词带出）；本段涉及价格/促单时，价格机制台词逐字写进提示词，数字照分析表不得改。无：明确写「本段不出现产品，画面不要出现产品、包装、瓶罐盒子，不要提前植入，不要提卖点、价格、品牌」，且不引用产品图
- 台词字数与本段时长匹配（尾段时长短就少写台词），说话人写新人物（图号+人物图名，只能是我上传/选定的人物），男女声线按新人物形象匹配设计的声音分开标注（不取原视频人物声音），台词出现的时间点与段内起止对齐；台词是按新人物和我的产品改写后的版本，不得出现原视频台词原话和原产品卖点价格
- 每段提示词必须带固定声音锁：开头总要求之后，逐个原样写出本段出场人物（只能是我上传/选定的人物）的声音锁全文（格式「【固定声音锁｜人物名】性别：…；年龄段：…；音色：…；口音：…；语速：…；语气习惯：…；标志性说话方式：…。该人物全程只用这一个声音说话，禁止换声、变调、换口音」），内容与「固定声音锁档案表」逐字一致（声音按人物形象匹配设计，不取原视频人物声音），同一人物在每一段里一字不差地重复，不许缩写、不许换说法；本段没出场的人物不带他的声音锁，没上传过的人物绝不出现在提示词和声音锁里。台词标注说话人时同时标注对应声音锁（「说话人（声音锁：人物名）：台词原话」），每句台词只用对应人物的声音发声；不同人物声音明显区分，不串声

五、发布物料
封面标题（3:4竖版）、发布标题、话题标签，各给一版可直接复制的；标题要对准新人物关系和我的产品，涉及卖点价格的数字照分析表，不得用原视频人物身份和原视频产品的卖点价格。`;
}

// 把内置人物图库里点选的图复制进项目资产图库（人物图），返回失败的人物名。
async function addLibraryCharactersToProject(
  projectId: number,
  chars: LibraryCharacter[],
): Promise<string[]> {
  const failed: string[] = [];
  for (const c of chars) {
    try {
      const res = await fetch(c.src);
      if (!res.ok) throw new Error(`读取图库图片失败（${res.status}）`);
      const blob = await res.blob();
      const file = new File([blob], `${c.name}.jpg`, {
        type: blob.type || "image/jpeg",
      });
      const { dataBase64, mimeType } = await fileToBase64(file);
      await api.uploadAsset({
        projectId,
        kind: "character",
        fileName: file.name,
        mimeType: mimeType || "image/jpeg",
        dataBase64,
      });
    } catch {
      failed.push(c.name);
    }
  }
  return failed;
}

const DEFAULT_SEGMENT_ASSETS = "图1：人物资产图；图2：场景资产图；图3：产品图（如有）";

// 九栏分镜表的固定栏位，拼装每段生成提示词时逐栏写全、不丢字段。
const SHOT_COLUMNS = [
  "段内起止（时长）",
  "分镜序号",
  "景别",
  "镜头运镜与画面内容",
  "灯光・色调",
  "主体动作（首帧→中段→尾帧）",
  "台词（说话人+原话+口型情绪）",
  "音效与背景音乐",
  "详细AI视频生成提示词",
] as const;

function chineseNumeralToInt(s: string): number | null {
  const digits: Record<string, number> = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  if (/^\d+$/.test(s)) return Number(s);
  if (s === "十") return 10;
  const ten = s.indexOf("十");
  if (ten >= 0) {
    const tens = ten === 0 ? 1 : (digits[s[ten - 1] ?? ""] ?? 0);
    const ones = ten === s.length - 1 ? 0 : (digits[s[ten + 1] ?? ""] ?? 0);
    return tens * 10 + ones || null;
  }
  return digits[s] ?? null;
}

// 从拆解结果的九栏分镜表里取出某一段的全部镜行（每行九栏单元格）。
// 段归属优先认「第X段」标题；没有标题时按分镜表出现的先后顺序对应段号。
// 拆解里还有固定声音锁档案表、人物替换对应表、卖点落点表等非分镜表，
// 必须排除，只解析真正的九栏分镜表，否则档案行会被误拼成假分镜。
function parseSegmentShots(breakdownText: string, segIdx: number): string[][] {
  const shots: string[][] = [];
  let currentSeg: number | null = null;
  let tableBlock = 0;
  let inTable = false;
  // 当前表格块是不是九栏分镜表：null=还没看到表头行，先按行内容判断。
  let tableIsStoryboard: boolean | null = null;
  for (const rawLine of breakdownText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const isTableRow = line.startsWith("|") && line.includes("|", 1);
    if (!isTableRow) {
      inTable = false;
      tableIsStoryboard = null;
      const heading = line.match(/第\s*([0-9一二三四五六七八九十]+)\s*段/);
      if (heading?.[1]) currentSeg = chineseNumeralToInt(heading[1]);
      continue;
    }
    const cells = line
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim().replace(/<br\s*\/?>/gi, " "));
    if (!inTable) {
      inTable = true;
      // 表头决定整块表格的性质：九栏表头才是分镜表；声音锁档案表
      // （人物名/音色描述）、对应表、落点表等整块跳过且不占段号顺序。
      const isStoryboardHeader = cells.some(
        (c) => c.includes("段内起止") || c.includes("分镜序号"),
      );
      const isOtherTableHeader = cells.some((c) =>
        /^(人物名|音色描述|原视频人物|段号|说话人|项目|字段)$/.test(c),
      );
      tableIsStoryboard = isStoryboardHeader ? true : isOtherTableHeader ? false : null;
      if (tableIsStoryboard !== false) tableBlock += 1;
    }
    if (tableIsStoryboard === false) continue; // 非分镜表整块跳过
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // 分隔行
    if (cells.some((c) => c.includes("段内起止") || c.includes("分镜序号"))) {
      tableIsStoryboard = true;
      continue; // 表头
    }
    // 没表头先行的数据行：声音锁档案行（第二栏是性别、含年龄段/音色特征）
    // 不是分镜行，跳过，避免无表头时误拼。
    if (
      tableIsStoryboard === null &&
      cells.length >= 4 &&
      /^(男|女|男性|女性)$/.test(cells[1] ?? "") &&
      /\d+\s*[-~至]\s*\d+\s*岁|音|沙哑|口音/.test(cells.slice(2).join(" "))
    ) {
      continue;
    }
    if (cells.length < 3 || cells.every((c) => !c)) continue;
    // 行首自带段号时以行内为准。
    const rowSeg = cells[0]?.match(/第\s*([0-9一二三四五六七八九十]+)\s*段/)?.[1];
    const seg = (rowSeg ? chineseNumeralToInt(rowSeg) : null) ?? currentSeg ?? tableBlock;
    if (seg === segIdx) shots.push(cells);
  }
  return shots;
}

// 把一镜的九栏详情逐栏写进生成提示词，空栏也标明未填，绝不悄悄丢字段。
function shotPromptBlock(cells: string[], fallbackIdx: number): string {
  const shotNo = cells[1]?.trim() || String(fallbackIdx);
  const lines = [`分镜${shotNo}：`];
  SHOT_COLUMNS.forEach((label, i) => {
    if (i === 1) return; // 镜号已写在行首
    const value = cells[i]?.trim();
    lines.push(`- ${label}：${value || "（分镜表未填，生成前补上）"}`);
  });
  return lines.join("\n");
}

// 从拆解结果里读某一段的「本段是否出现产品：有/无」标注；没标注返回 null。
function parseProductAnnotation(breakdownText: string, segIdx: number): boolean | null {
let currentSeg: number | null = null;
let result: boolean | null = null;
for (const rawLine of breakdownText.split(/\r?\n/)) {
const line = rawLine.trim();
const heading = line.match(/第\s*([0-9一二三四五六七八九十]+)\s*段/);
if (heading?.[1] &&!line.startsWith("|")) {
currentSeg = chineseNumeralToInt(heading[1]);
}
const m = line.match(/本段[^。\n]{0,10}产品[^。\n]{0,8}?[:：]\s*(有|无|出现|不出现)/);
if (!m?.[1]) continue;
const lineSeg = heading?.[1]? chineseNumeralToInt(heading[1]): currentSeg;
if (lineSeg === segIdx) result = m[1] === "有" || m[1] === "出现";
}
return result;
}

function productNameTokens(product: string): string[] {
return product
.split(/[\s，,、；;：:（）()\[\]]+/)
.map((s) => s.trim())
.filter((s) => s.length >= 2 &&!/^\d+(\.\d+)?(元|块|瓶|盒|袋|克|g|ml)?$/i.test(s));
}

// 本段到底有没有产品：手动标注优先，其次 Gemini 拆解标注，再看分镜/台词/提示词
// 是否真的提到产品，最后看是否显式勾选了产品图；都没有就按无产品处理。
function segmentHasProduct(p: Project, s: Segment): boolean {
if (s.productPresence === "yes") return true;
if (s.productPresence === "no") return false;
const annotated = parseProductAnnotation(p.breakdownText, s.idx);
if (annotated!== null) return annotated;
const tokens = productNameTokens(p.product);
const mentionsProduct = (text: string) =>
tokens.some((tok) => text.includes(tok));
const shots = parseSegmentShots(p.breakdownText, s.idx);
const shotMentions = shots.some((cells) =>
[cells[3], cells[5], cells[6]].some(
(c) => c && (mentionsProduct(c) || /产品|包装/.test(c)),
),
);
if (shotMentions) return true;
if (mentionsProduct(s.dialogue) || mentionsProduct(s.prompt)) return true;
if (s.assetRefs!== null) {
const productIds = new Set(p.assets.filter((a) => a.kind === "product").map((a) => a.id));
if (s.assetRefs.some((id) => productIds.has(id))) return true;
}
return false;
}

function consistencyRequirement(kind: AssetKind, imgNo: number): string {
  if (kind === "character")
    return `人物长相、发型、服装、体型与图${imgNo}完全一致，全程不变脸、不变装、不换人`;
  if (kind === "scene")
    return `场景布局、陈设、光线氛围与图${imgNo}一致，全程不换场景`;
  return `产品包装外形、颜色、摆放方式与图${imgNo}一致，不变形、不换包装`;
}

function doubaoPack(p: Project, s: Segment): string {
  const { start, end, dur } = segmentRange(p.totalSeconds, s.idx);
  const hasProduct = segmentHasProduct(p, s);
  // 本段参考图按分镜/提示词内容自动选：出场人物的人物图、场景图、
  // 有产品才带产品图、没产品不带；用户手动勾选过则尊重勾选。
  const refs = segmentEffectiveRefs(p, s);
  const refImages = refs.filter(isImageAsset);
  const refFiles = refs.filter((a) => !isImageAsset(a));
  // 资产图补充说明：用户改过用用户版，没改用按本段内容自动生成的，
  // 与下面参考图清单保持一致，不留空、不写笼统占位。
  const assetNote = isAutoAssetNote(s.assets) ? autoAssetNote(p, s) : s.assets.trim();
  let assetSection: string;
  if (refs.length > 0) {
    const lines: string[] = [];
    if (refImages.length > 0) {
      lines.push("参考图（生成前先把下面图片按顺序上传到豆包画布，再粘贴提示词）：");
      refImages.forEach((a, i) => {
        lines.push(
          `图${i + 1}：${a.kind === "character" ? "人物参考图" : assetKindLabel(a.kind)}「${assetDisplayName(a)}」——${consistencyRequirement(a.kind, i + 1)}`,
        );
      });
    }
    refFiles.forEach((a) => {
      lines.push(`附带文件：${assetKindLabel(a.kind)}文件「${a.fileName}」（非图片，豆包画布无法直接作参考图，按需自行处理）`);
    });
    lines.push(`资产图补充说明：${assetNote}`);
    assetSection = lines.join("\n");
  } else if (s.assetRefs !== null && p.assets.length > 0) {
    assetSection = [
      hasProduct
        ? "参考图：本段已设置不参考任何资产图，纯文字提示词生成；本段有产品，产品外观包装按提示词描述生成，全程不变包装。"
        : "参考图：本段已设置不参考任何资产图，纯文字提示词生成；本段无产品，产品图不带入。",
      `资产图补充说明：${assetNote}`,
    ].join("\n");
  } else {
    assetSection = [
      "参考图：当前还没上传资产图，生成前先按下面说明上传对应图片再粘贴提示词。",
      `资产图补充说明：${assetNote}`,
      hasProduct
        ? "人物长相发型服装体型、场景布局陈设、产品包装外形颜色以对应参考图为准，全程不变脸、不变装、不换场景、不换包装。"
        : "本段无产品，不上传、不参考产品图；人物长相发型服装体型、场景布局陈设以对应参考图为准，全程不变脸、不变装、不换场景。",
    ].join("\n");
  }

  // 生成提示词按九栏分镜表逐镜拼装：拆解结果里有本段分镜表就逐栏写全，
  // 没有分镜表才用手填的本段提示词，避免只剩单条简略概括丢详情。
  const shots = parseSegmentShots(p.breakdownText, s.idx);
  const refSummary = refImages.length
    ? refImages
        .map(
          (a, i) =>
            `图${i + 1}是${a.kind === "character" ? `人物参考图「${assetDisplayName(a)}」` : `${assetKindLabel(a.kind)}「${assetDisplayName(a)}」`}`,
        )
        .join("、")
    : hasProduct
      ? "需要人物参考图、场景图和产品图（生成前先上传）"
      : "需要人物参考图和场景图（生成前先上传；本段无产品，不带产品图）";
  // 固定声音锁：本段出场人物（说话人+参考人物图）逐个带全文，同一人物
  // 每段一字不差，防不同段分镜生成的音色不一样。
  const voiceEntries = segmentVoiceEntries(p, s, refs);
  const voiceBlock = voiceLockBlock(voiceEntries);
  const promptHeader = `【本段总要求】本段${dur}秒（成片${start}-${end}秒，段内时间从0开始），9:16竖屏。参考图：${refSummary}，每个分镜按标注的图号引用，只引用本段实际需要的图；人物长相发型服装体型、场景布局陈设${hasProduct ? "、产品包装外形颜色" : ""}以参考图为准，全程不变脸、不变装、不换场景${hasProduct ? "、不换包装" : ""}；人物声音按下面【固定声音锁】逐字执行，同一人物全程同一音色。画面无字幕、无花字、无文字、无水印，人物${hasProduct ? "与产品" : ""}无文字、无logo。`;
  // 产品段落：有就写清外观/时机/拿法/拍法 + 本产品卖点植入 + 价格机制台词，
  // 没有就明确禁止出现产品、卖点、价格、品牌。
  const productImgNos = refImages
    .map((a, i) => (a.kind === "product" ? i + 1 : 0))
    .filter((n) => n > 0);
  const productTokens = productNameTokens(p.product);
  const productShots = shots
    .map((cells, i) => ({ cells, i }))
    .filter(({ cells }) =>
      [cells[3], cells[5], cells[6]].some(
        (c) => c && (productTokens.some((tok) => c.includes(tok)) || /产品|包装/.test(c)),
      ),
    )
    .map(({ cells, i }) => `分镜${cells[1]?.trim() || i + 1}（段内${cells[0]?.trim() || "时间见分镜表"}）`);
  const info = p.productInfo;
  const corpus = segmentCorpus(p, s);
  const isPriceSegment =
    /价格|多少钱|活动价|到手|优惠|买[0-9一二三四五六七八九十]|赠|算账|促单|下单|链接|原价|元/.test(corpus);
  const sellingLines = info.sellingPoints.trim()
    ? info.sellingPoints.trim().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    : [];
  const productInfoBlock = hasProduct
    ? [
        `【本产品资料（来自产品详细分析表，卖点和数字以此为准，不得改、不得混入原视频产品的卖点价格）】`,
        ...productInfoLines(p),
        ...(productInfoLines(p).length === 0
          ? ["（还没上传产品详细分析表/没填产品信息：生成前先在产品区上传分析表补齐卖点和价格机制，不要凭空编卖点价格）"]
          : []),
      ].join("\n")
    : "";
  const productBlock = hasProduct
    ? [
        `【本段是否出现产品：有】产品${p.product ? `「${p.product}」` : ""}${info.spec.trim() ? `（规格：${info.spec.trim()}）` : ""}必须在本段出现：外观、包装形状颜色${productImgNos.length ? `按产品图${productImgNos.map((n) => `图${n}`).join("、")}生成` : "按产品图生成（生成前先上传产品图）"}，不换包装、不变形；出现时机${productShots.length ? `在${productShots.join("、")}` : "按分镜表标注的镜号与段内时间"}，到点才出现、不要提前露面；人物拿/用产品的方式按对应分镜的主体动作执行，拿起时产品朝向镜头、包装正面拍清、手不遮挡包装；镜头按对应分镜的景别与运镜拍，产品出现时画面焦点在产品与人物手部，不虚化、不切走。`,
        sellingLines.length
          ? `【卖点植入】本产品卖点：${sellingLines.join("；")}。本段只植入与分镜剧情/台词对应的卖点，通过人物动作、使用场景和台词自然带出，不要把全部卖点堆着念；成分/配方${info.ingredients.trim() ? `按分析表说（${info.ingredients.trim()}）` : "分析表没写就不要编"}，不编功效、不暗示症状改善${info.complianceForbidden.trim() ? `；合规禁区一个都不能碰：${info.complianceForbidden.trim()}` : ""}。`
          : `【卖点植入】按分镜台词植入本产品卖点（卖点以产品详细分析表为准，还没上传分析表先补齐，不要编卖点和功效）。`,
        isPriceSegment
          ? `【价格机制台词】本段是价格/促单段，台词必须把价格机制说完整：${[info.price.trim() && `价格：${info.price.trim()}`, info.priceMechanism.trim() && `优惠/价格机制：${info.priceMechanism.trim()}`].filter(Boolean).join("；") || "（分析表还没填价格/价格机制，先补齐再生成，不要编价格）"}。数字一字不改照分析表，算账一句一句说清（原价、活动价、买赠、到手价、每瓶/每天多少钱，分析表有什么说什么），不得改价、不得自加赠品折扣；说价格时人物拿着产品朝镜头，包装拍清。`
          : `【价格机制】本产品价格${info.price.trim() ? `：${info.price.trim()}` : "（分析表待补）"}${info.priceMechanism.trim() ? `；优惠/价格机制：${info.priceMechanism.trim()}` : ""}。本段台词/分镜涉及价格时数字一字不改照此说；本段只是产品露出/剧情段就不要硬加价格台词，价格机制留到促单段完整说。`,
        info.brandProof.trim()
          ? `【品牌背书】只用分析表写的：${info.brandProof.trim()}，台词涉及品牌时照此说，不要编品牌故事。`
          : "",
        productInfoBlock,
      ]
        .filter(Boolean)
        .join("\n")
    : "【本段是否出现产品：无】本段不出现产品：画面里不要出现任何产品、包装、瓶罐、盒子、购物袋等带货物品，不要提前植入，产品图不作为本段参考图；台词不要提产品卖点、价格、优惠机制和品牌；只按分镜演剧情、说台词。";
  let promptBody: string;
  if (shots.length > 0) {
    promptBody = [
      promptHeader,
      voiceBlock,
      productBlock,
      `【逐分镜生成提示词】共${shots.length}个分镜，按下面顺序逐镜生成，不得合并、省略或改写任何一镜；每镜的段内起止、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词口型情绪、音效与背景音乐都按标注执行：`,
      ...shots.map((cells, i) => shotPromptBlock(cells, i + 1)),
      // 手填/改过的提示词附在逐镜拼装后；与拆解原文重复的自动分发提示词不重复附。
      s.prompt.trim() && !p.breakdownText.includes(s.prompt.trim())
        ? `【本段补充提示词】${s.prompt.trim()}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  } else if (s.prompt.trim()) {
    promptBody = [
      promptHeader,
      voiceBlock,
      productBlock,
      `【逐分镜生成提示词】按分镜顺序逐镜执行，每镜写全段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词（说话人+原话+口型情绪）、音效与背景音乐、参考图图号与一致性要求：`,
      s.prompt.trim(),
    ].join("\n\n");
  } else {
    promptBody = [
      promptHeader,
      voiceBlock,
      productBlock,
      "（待填：先完成 Gemini 拆解，生成包会自动按九栏分镜表逐镜拼装；或手动按分镜逐镜写全段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词说话人原话口型情绪、音效与背景音乐、参考图图号与一致性要求，不要只写单条简略提示词）",
    ].join("\n\n");
  }

  return `【豆包生成包】${p.title} · 第${s.idx}段（成片 ${start}-${end}秒，本段${dur}秒）
生成参数：Seedance 2.0 mini｜${dur}秒｜9:16竖屏｜画面无字幕、无花字、无文字、无水印；人物与产品无文字、无logo

${assetSection}

生成提示词：
${promptBody}

本段台词汇总（说话人+原话，口型与情绪对齐段内时间轴；每句台词按说话人对应的固定声音锁发声${voiceEntries.length ? `：${voiceEntries.map((e) => `${e.speaker}→【固定声音锁｜${e.profile.name.trim()}】`).join("；")}` : ""}，不同人物声音明显区分、不串声）：
${s.dialogue || "（待填）"}

${hasProduct ? `【一致性与禁项】人物、场景、产品与参考图全程一致，不变脸、不变装、不换场景、不换包装；人物声音与【固定声音锁】全程一致，同一人物同一音色、禁止换声、变调、换口音，不同人物声音明显区分；卖点、价格、赠品数字以产品详细分析表为准，一字不改，不混入原视频产品的卖点价格${info.complianceForbidden.trim() ? `；合规禁区不能碰：${info.complianceForbidden.trim()}` : ""}；画面无字幕、无花字、无文字、无水印，人物与产品无文字、无logo；台词只说标注的原话，不多说、不改词。` : "【一致性与禁项】人物、场景与参考图全程一致，不变脸、不变装、不换场景；人物声音与【固定声音锁】全程一致，同一人物同一音色、禁止换声、变调、换口音，不同人物声音明显区分；本段不出现产品及任何包装，不提卖点、价格、品牌；画面无字幕、无花字、无文字、无水印，人物无文字、无logo；台词只说标注的原话，不多说、不改词。"}`;
}

const inputCls =
  "w-full rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-base text-[var(--text)] outline-none focus:border-[var(--accent)]";
const labelCls = "mb-1 block text-sm text-[var(--dim)]";

// 顶部五步流程条同时是导航：点哪步就展开并平滑滚动到下面对应区块。
// 03 分段分镜和 04 豆包逐段生成共用同一个分段区块（每段卡里上半是分镜
// 提示词/台词、下半是账号与生成状态），03 定位到区块头，04 定位到第一段
// 待生成段落的账号/生成状态区。
const STEP_META: {
  step: number;
  n: string;
  t: string;
  d: string;
  anchorId: string;
  accent: string;
}[] = [
  { step: 1, n: "01", t: "爆款原视频", d: "上传视频文件", anchorId: "step-1-source", accent: "var(--accent)" },
  { step: 2, n: "02", t: "Gemini拆解", d: "任务模式·九栏分镜", anchorId: "step-2-gemini", accent: "var(--accent)" },
  { step: 3, n: "03", t: "分段分镜", d: "每段最长15秒", anchorId: "step-3-segments", accent: "var(--amber)" },
  { step: 4, n: "04", t: "豆包逐段生成", d: "Seedance 2.0 mini", anchorId: "step-3-segments", accent: "var(--amber)" },
  { step: 5, n: "05", t: "剪辑发布", d: "拼段+字幕", anchorId: "step-5-publish", accent: "var(--ok)" },
];

// 03/04 共用一个可折叠区块，展开状态只记一份（键 3）。
function stepSectionKey(step: number): number {
  return step === 4 ? 3 : step;
}

function currentStepForProject(p: Project | null): number {
  if (!p) return 1;
  if (p.status === "done" || p.status === "pending_edit") return 5;
  if (p.segments.length > 0 && p.segments.every((s) => s.genStatus === "generated")) return 5;
  if (p.status === "generating") return 4;
  if (p.geminiRunStatus === "running") return 2;
  if (p.status === "broken_down") return 3;
  return p.sourceVideo ? 2 : 1;
}

function scrollToAnchor(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
}

// 可折叠区块：点标题展开/收起。收起时内容只隐藏不卸载，里面填了一半的
// 输入框、上传进度、按钮状态都原样保留，展开后接着用。
function CollapsibleSection(props: {
  id: string;
  step?: number;
  badge?: string;
  title: string;
  summary?: ReactNode;
  open: boolean;
  onToggle: () => void;
  accent?: string;
  className?: string;
  children: ReactNode;
}) {
  const bodyId = `${props.id}-body`;
  const accent = props.accent ?? "var(--accent)";
  return (
    <section
      id={props.id}
      data-step-section={props.step}
      aria-label={props.title}
      className={`scroll-mt-28 rounded-[var(--radius)] border bg-[var(--surface)] sm:scroll-mt-36 ${props.className ?? ""}`}
      style={{ borderColor: props.open ? accent : "var(--border)" }}
    >
      <h2 className="m-0">
        <button
          type="button"
          aria-expanded={props.open}
          aria-controls={bodyId}
          aria-label={`${props.open ? "收起" : "展开"}${props.title}`}
          onClick={props.onToggle}
          className="flex w-full items-center gap-3 px-4 py-3 text-left sm:px-5"
        >
          {props.badge && (
            <span className="mono shrink-0 text-sm font-bold" style={{ color: accent }}>
              {props.badge}
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-base font-semibold">{props.title}</span>
            {props.summary && (
              <span className="mt-0.5 block text-sm font-normal leading-snug text-[var(--dim)]">
                {props.summary}
              </span>
            )}
          </span>
          <span className="hidden shrink-0 text-sm text-[var(--dim)] sm:block">
            {props.open ? "收起" : "展开"}
          </span>
          <span
            aria-hidden
            className="shrink-0 text-lg leading-none text-[var(--dim)] transition-transform"
            style={{ transform: props.open ? "rotate(180deg)" : undefined }}
          >
            ▾
          </span>
        </button>
      </h2>
      <div
        id={bodyId}
        hidden={!props.open}
        className="border-t border-[var(--border)] px-4 py-4 sm:px-5"
      >
        {props.children}
      </div>
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const today = useMemo(todayShanghai, []);
  const board = useQuery({
    queryKey: ["board", today],
    queryFn: () => api.getBoard({ today }),
    // 一键发给 Gemini 后自动轮询，回复回填了页面自己更新，不用手动刷新。
    refetchInterval: (query) =>
      query.state.data?.projects.some((p) => p.geminiRunStatus === "running")
        ? 5000
        : false,
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["board"] });
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  // 导航高亮的当前步骤 + 各步骤区块的展开状态（03/04 共用键 3）。
  const [activeStep, setActiveStep] = useState(1);
  const [openSteps, setOpenSteps] = useState<Record<number, boolean>>({ 1: true });
  const [openTop, setOpenTop] = useState<Record<string, boolean>>({});
  const [openSegmentIds, setOpenSegmentIds] = useState<number[]>([]);
  const navLockUntil = useRef(0);
  const sectionsProjectId = useRef<number | null>(null);
  const topPanelsInitialized = useRef(false);

  const projects = board.data?.projects ?? [];
  const selected =
    projects.find((p) => p.id === selectedId) ?? projects[0] ?? null;

  useEffect(() => {
    if (selected && selectedId !== selected.id) setSelectedId(selected.id);
  }, [selected, selectedId]);

  const queue = useMemo(() => {
    const items: { project: Project; segment: Segment }[] = [];
    const sorted = [...projects].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    for (const p of sorted) {
      if (p.status === "done" || p.status === "pending_edit") continue;
      for (const s of p.segments) {
        if (s.genStatus === "pending" || s.genStatus === "failed") {
          items.push({ project: p, segment: s });
        }
      }
    }
    return items;
  }, [projects]);

  // 账号自动分配：按队列顺序把每个账号的今日剩余名额依次分给待生成段落，
  // 某账号额度用完（剩余0）后后续段落自动切换到下一个还有额度的账号；
  // 额度变化后分配自动更新。手动下拉只是改选，默认不用选。
  const accountAllocations = useMemo(() => {
    const slots: Account[] = [];
    for (const a of board.data?.accounts ?? []) {
      for (let i = 0; i < a.remaining; i++) slots.push(a);
    }
    const map = new Map<number, Account>();
    queue.forEach((item, i) => {
      const slot = slots[i];
      if (slot) map.set(item.segment.id, slot);
    });
    return map;
  }, [queue, board.data?.accounts]);

  // 换项目（或首次加载）时只展开当前步骤，其余收起，页面不要太长；
  // 同一项目里状态变化不重置，用户手动展开的区块不被打扰。
  useEffect(() => {
    if (!board.data) return;
    if (!topPanelsInitialized.current) {
      topPanelsInitialized.current = true;
      setOpenTop({
        accounts: board.data.accounts.length === 0,
        projects: board.data.projects.length === 0,
      });
    }
    const pid = selected?.id ?? null;
    if (sectionsProjectId.current === pid) return;
    sectionsProjectId.current = pid;
    const step = currentStepForProject(selected);
    setActiveStep(step);
    setOpenSteps({ [stepSectionKey(step)]: true });
    const firstPending =
      selected?.segments.find((s) => s.genStatus === "pending" || s.genStatus === "failed") ??
      selected?.segments[0];
    setOpenSegmentIds(firstPending ? [firstPending.id] : []);
  }, [board.data, selected]);

  // 滚动时高亮当前所在步骤：区块头滚到吸顶导航下方就切到那一步。
  useEffect(() => {
    if (!selected) return;
    const els = Array.from(document.querySelectorAll<HTMLElement>("[data-step-section]"));
    if (els.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (Date.now() < navLockUntil.current) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const step = Number((entry.target as HTMLElement).dataset.stepSection);
          if (!step) continue;
          // 分段区块同时是 03 和 04：刚点过 04 就保持 04 高亮。
          setActiveStep((prev) => (step === 3 && prev === 4 ? 4 : step));
        }
      },
      { rootMargin: "-130px 0px -60% 0px" },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [selected?.id, board.data]);

  const toggleTop = (key: string) =>
    setOpenTop((prev) => ({ ...prev, [key]: !prev[key] }));

  // 点步骤区块标题：展开这一步并收起其他步（手风琴），再点一次收起自己。
  const toggleStep = (step: number) => {
    const key = stepSectionKey(step);
    setOpenSteps((prev) => (prev[key] ? {} : { [key]: true }));
    setActiveStep(step);
  };

  const toggleSegment = (id: number) =>
    setOpenSegmentIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );

  // 点顶部五步导航：展开对应区块，平滑滚动定位过去并高亮这一步。
  const navigateToStep = (step: number) => {
    if (!selected) {
      setOpenTop((prev) => ({ ...prev, projects: true }));
      setNotice("先新建或选择一个复刻项目，再按上面五步往下做。");
      navLockUntil.current = Date.now() + 1600;
      window.setTimeout(() => scrollToAnchor("panel-projects"), 80);
      return;
    }
    setActiveStep(step);
    setOpenSteps({ [stepSectionKey(step)]: true });
    navLockUntil.current = Date.now() + 1600;
    let anchorId = STEP_META.find((s) => s.step === step)?.anchorId ?? "step-1-source";
    if (step === 4) {
      const target =
        selected.segments.find((s) => s.genStatus === "pending" || s.genStatus === "failed") ??
        selected.segments[0];
      if (target) {
        setOpenSegmentIds((prev) => (prev.includes(target.id) ? prev : [...prev, target.id]));
        anchorId = `segment-gen-${target.id}`;
      }
    }
    window.setTimeout(() => scrollToAnchor(anchorId), 80);
  };

  const pickProject = (id: number) => {
    setSelectedId(id);
    setOpenTop((prev) => ({ ...prev, projects: false }));
    navLockUntil.current = Date.now() + 1600;
    window.setTimeout(() => scrollToAnchor("project-detail"), 120);
  };

  const pickQueueSegment = (projectId: number, segmentId: number) => {
    setSelectedId(projectId);
    setActiveStep(4);
    setOpenSteps({ 3: true });
    setOpenSegmentIds((prev) => (prev.includes(segmentId) ? prev : [...prev, segmentId]));
    navLockUntil.current = Date.now() + 1600;
    window.setTimeout(() => scrollToAnchor(`segment-${segmentId}`), 150);
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-5xl px-4 pb-16">
        <FlowNav activeStep={activeStep} openSteps={openSteps} onNavigate={navigateToStep} />
        {notice && (
          <p role="status" className="mt-3 text-sm text-[var(--accent)]">
            {notice}
          </p>
        )}
        {board.isPending && <p className="py-10 text-center text-[var(--dim)]">加载流水线…</p>}
        {board.error && (
          <p className="py-10 text-center text-[var(--danger)]">
            加载失败：{String(board.error)}，请下拉刷新重试。
          </p>
        )}
        {board.data && (
          <>
            <CollapsibleSection
              id="panel-accounts"
              title="豆包账号池"
              summary={`今日总剩余 ${board.data.quota.remaining}/${board.data.quota.total} 条 · ${board.data.accounts.length} 个账号${board.data.accounts.length > 0 && board.data.quota.remaining === 0 ? " · 今日额度已用完，明天再生成" : ""}`}
              open={Boolean(openTop.accounts)}
              onToggle={() => toggleTop("accounts")}
              accent="var(--amber)"
              className="mt-4"
            >
              <AccountPoolPanel
                today={today}
                accounts={board.data.accounts}
                quota={board.data.quota}
                queueCount={queue.length}
                onSaved={invalidate}
                setNotice={setNotice}
              />
            </CollapsibleSection>
            {queue.length > 0 && (
              <CollapsibleSection
                id="panel-queue"
                title="生成队列"
                summary={`${queue.length} 段待生成${board.data.accounts.length > 0 && board.data.quota.remaining <= 0 ? " · 今日额度已用完，明天再生成" : " · 账号已按额度自动分配，用完自动切换"}`}
                open={Boolean(openTop.queue)}
                onToggle={() => toggleTop("queue")}
                accent="var(--amber)"
                className="mt-3"
              >
                <QueuePanel
                  queue={queue}
                  accounts={board.data.accounts}
                  allocations={accountAllocations}
                  remaining={board.data.quota.remaining}
                  onPick={pickQueueSegment}
                />
              </CollapsibleSection>
            )}
            <CollapsibleSection
              id="panel-projects"
              title="复刻项目"
              summary={
                selected
                  ? `当前「${selected.title}」 · 共 ${projects.length} 个项目，点开切换或新建`
                  : "还没有项目，点开新建第一个"
              }
              open={Boolean(openTop.projects)}
              onToggle={() => toggleTop("projects")}
              className="mt-3"
            >
              <NewProjectForm
                onCreated={(id, message) => {
                  invalidate();
                  setSelectedId(id);
                  setOpenTop((prev) => ({ ...prev, projects: false }));
                  setNotice(
                    message ??
                      "项目已建好。Gemini 读不了爆款链接，先在项目里上传原视频文件，再点「一键发给 Gemini 拆解」。",
                  );
                  navLockUntil.current = Date.now() + 1600;
                  window.setTimeout(() => scrollToAnchor("project-detail"), 200);
                }}
                setNotice={setNotice}
              />
              <ProjectList
                projects={projects}
                selectedId={selected?.id ?? null}
                onPick={pickProject}
              />
            </CollapsibleSection>
            {selected ? (
              <ProjectDetail
                key={selected.id}
                project={selected}
                today={today}
                accounts={board.data.accounts}
                allocations={accountAllocations}
                remaining={board.data.quota.remaining}
                openSteps={openSteps}
                onToggleStep={toggleStep}
                onExpandAllSteps={() =>
                  setOpenSteps({ 1: true, 2: true, 3: true, 5: true })
                }
                onCollapseToCurrentStep={() => {
                  const step = currentStepForProject(selected);
                  setActiveStep(step);
                  setOpenSteps({ [stepSectionKey(step)]: true });
                }}
                openSegmentIds={openSegmentIds}
                onToggleSegment={toggleSegment}
                onExpandAllSegments={() =>
                  setOpenSegmentIds(selected.segments.map((s) => s.id))
                }
                onCollapseSegments={() => {
                  const firstPending =
                    selected.segments.find(
                      (s) => s.genStatus === "pending" || s.genStatus === "failed",
                    ) ?? selected.segments[0];
                  setOpenSegmentIds(firstPending ? [firstPending.id] : []);
                }}
                onChanged={invalidate}
                setNotice={setNotice}
              />
            ) : (
              <section className="mt-8 rounded-[var(--radius)] border border-dashed border-[var(--border)] p-6 text-center text-[var(--dim)]">
                还没有复刻项目。刷到爆款 AI 视频，把原视频文件上传进来建第一个项目（Gemini
                读不了链接，必须发视频文件给它），然后点「一键发给 Gemini 拆解」开始拆，不用手动复制。
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}

// 顶部五步导航：吸顶常驻，点哪步展开并滚动到下面对应区块，
// 当前所在步骤高亮；已展开的步骤下方有小圆点。
function FlowNav(props: {
  activeStep: number;
  openSteps: Record<number, boolean>;
  onNavigate: (step: number) => void;
}) {
  return (
    <nav
      aria-label="五步流程导航，点一步跳到下面对应区块"
      className="sticky top-0 z-40 -mx-4 bg-[var(--bg)]/95 px-4 pb-2 pt-3 backdrop-blur"
    >
      <div className="grid grid-cols-5 gap-1.5 sm:gap-3">
        {STEP_META.map((s, i) => {
          const active = props.activeStep === s.step;
          const expanded = Boolean(props.openSteps[stepSectionKey(s.step)]);
          return (
            <div key={s.n} className="relative">
              <button
                type="button"
                aria-current={active ? "step" : undefined}
                aria-label={`导航到第${s.step}步 ${s.t}，${s.d}${expanded ? "，已展开" : "，点击展开"}`}
                onClick={() => props.onNavigate(s.step)}
                className="w-full rounded-[var(--radius)] border px-1 py-2 text-center transition-colors sm:px-3 sm:py-3"
                style={{
                  borderColor: active ? s.accent : "var(--border)",
                  background: active ? "var(--surface2)" : "var(--surface)",
                  boxShadow: active ? `inset 0 0 0 1px ${s.accent}` : undefined,
                }}
              >
                <span
                  className="mono block text-xs"
                  style={{ color: active ? s.accent : "var(--dim)" }}
                >
                  {s.n}
                </span>
                <span
                  className="mt-0.5 block text-[13px] font-semibold leading-tight sm:text-base"
                  style={{ color: active ? s.accent : undefined }}
                >
                  {s.t}
                </span>
                <span className="mt-0.5 hidden text-xs text-[var(--dim)] sm:block">{s.d}</span>
                <span
                  aria-hidden
                  className="mx-auto mt-1 block h-1.5 w-1.5 rounded-full"
                  style={{ background: expanded ? s.accent : "transparent" }}
                />
              </button>
              {i < STEP_META.length - 1 && (
                <span
                  aria-hidden
                  className="absolute -right-2 top-1/2 z-10 hidden -translate-y-1/2 text-[var(--dim)] sm:block"
                >
                  →
                </span>
              )}
            </div>
          );
        })}
      </div>
    </nav>
  );
}

function AccountPoolPanel(props: {
  today: string;
  accounts: Account[];
  quota: Board["quota"];
  queueCount: number;
  onSaved: () => void;
  setNotice: (s: string) => void;
}) {
  const [nickname, setNickname] = useState("");
  const [note, setNote] = useState("");
  const [dailyTotal, setDailyTotal] = useState("4");
  const [formError, setFormError] = useState("");
  const add = useMutation({
    mutationFn: () =>
      api.createAccount({
        nickname: nickname.trim(),
        note: note.trim(),
        dailyTotal: Number(dailyTotal),
      }),
    onSuccess: () => {
      setNickname("");
      setNote("");
      setDailyTotal("4");
      setFormError("");
      props.onSaved();
      props.setNotice("账号已加入账号池，今日额度已计入总剩余。");
    },
    onError: (e) => setFormError(`添加失败：${String(e)}`),
  });
  const { quota, accounts } = props;
  const estMin = Math.floor(quota.estSeconds / 60);
  const estSec = quota.estSeconds % 60;
  const estLabel =
    quota.estSeconds >= 60
      ? `${estMin}分${estSec ? `${estSec}秒` : ""}（${quota.estSeconds}秒）`
      : `${quota.estSeconds}秒`;
  return (
    <div aria-label="豆包账号池与今日免费额度">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-sm text-[var(--dim)]">
            今日总剩余 · <span className="mono">{props.today}</span> · 每天0点自动重置
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-2">
            <span
              className="mono text-5xl font-bold leading-none"
              style={{ color: quota.remaining > 0 ? "var(--amber)" : "var(--danger)" }}
            >
              {quota.remaining}
            </span>
            <span className="text-sm text-[var(--dim)]">
              条 / 共 <span className="mono">{quota.total}</span> 条 · 已用{" "}
              <span className="mono">{quota.used}</span> 条 · {accounts.length} 个账号
            </span>
          </div>
          <p className="mt-2 text-sm text-[var(--dim)]">
            预计今天还能生成 <span className="mono" style={{ color: "var(--amber)" }}>{estLabel}</span>
            （按每段最长15秒估算）
            {props.queueCount > 0 &&
              ` · 队列待生成 ${props.queueCount} 段，今天能排 ${Math.min(quota.remaining, props.queueCount)} 段`}
            {accounts.length > 0 && quota.remaining === 0 && " · 今日额度已用完，明天再生成"}
          </p>
        </div>
      </div>

      {accounts.length === 0 ? (
        <p className="mt-4 rounded-lg border border-dashed border-[var(--border)] p-3 text-sm text-[var(--dim)]">
          账号池还是空的。把你自己的豆包账号加进来（只填昵称/备注和每日免费条数，绝不要填密码），
          流水线会汇总每个账号的今日剩余，每段自动分配一个还有额度的账号，某个账号用完自动切换到下一个，不用每段手动选。
        </p>
      ) : (
        <ul className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {accounts.map((a) => (
            <AccountCard key={a.id} account={a} onSaved={props.onSaved} setNotice={props.setNotice} />
          ))}
        </ul>
      )}

      <form
        className="mt-4 grid gap-3 border-t border-[var(--border)] pt-4 sm:grid-cols-[1fr_1fr_9rem_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (!nickname.trim()) {
            setFormError("请填账号昵称，比如「主号」「小号2-Edge」。");
            return;
          }
          const v = Number(dailyTotal);
          if (!Number.isInteger(v) || v < 0 || v > 99) {
            setFormError("每日免费条数请填 0–99 的整数。");
            return;
          }
          setFormError("");
          add.mutate();
        }}
      >
        <div>
          <label htmlFor="acc-nickname" className={labelCls}>账号昵称 *</label>
          <input
            {...FIELDS.createAccount.nickname}
            id="acc-nickname"
            className={inputCls}
            placeholder="如：主号 / 小号2"
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="acc-note" className={labelCls}>备注（不要填密码）</label>
          <input
            {...FIELDS.createAccount.note}
            id="acc-note"
            className={inputCls}
            placeholder="如：Edge登录 / 手机端"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="acc-daily" className={labelCls}>每日免费条数</label>
          <input
            {...FIELDS.createAccount.dailyTotal}
            id="acc-daily"
            inputMode="numeric"
            className={`${inputCls} mono`}
            value={dailyTotal}
            onChange={(e) => setDailyTotal(e.target.value)}
          />
        </div>
        <button
          type="submit"
          disabled={add.isPending}
          className="rounded-lg bg-[var(--amber)] px-4 py-2 font-semibold text-[#2b1d02] disabled:opacity-50"
        >
          {add.isPending ? "添加中…" : "+ 添加账号"}
        </button>
      </form>
      {formError && <p className="mt-2 text-sm text-[var(--danger)]">{formError}</p>}
      <p className="mt-2 text-xs text-[var(--dim)]">
        每个账号每日免费额度约3–5条，官方未公布确切数字，以各账号「设置→订阅与额度管理」显示为准，填实际条数。这里只做你自有账号的额度台账，不保存任何密码。
      </p>
    </div>
  );
}

function AccountCard(props: {
  account: Account;
  onSaved: () => void;
  setNotice: (s: string) => void;
}) {
  const a = props.account;
  const [editing, setEditing] = useState(false);
  const [nickname, setNickname] = useState(a.nickname);
  const [note, setNote] = useState(a.note);
  const [dailyTotal, setDailyTotal] = useState(String(a.dailyTotal));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const update = useMutation({
    mutationFn: () =>
      api.updateAccount({
        id: a.id,
        nickname: nickname.trim(),
        note: note.trim(),
        dailyTotal: Number(dailyTotal),
      }),
    onSuccess: () => {
      setEditing(false);
      props.onSaved();
      props.setNotice(`账号「${nickname.trim()}」已更新。`);
    },
    onError: (e) => props.setNotice(`账号保存失败：${String(e)}`),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAccount({ id: a.id }),
    onSuccess: () => {
      props.onSaved();
      props.setNotice(`账号「${a.nickname}」已移出账号池。`);
    },
    onError: (e) => props.setNotice(`移除失败：${String(e)}`),
  });
  const pct = a.dailyTotal > 0 ? Math.min(100, (a.usedToday / a.dailyTotal) * 100) : 0;
  if (editing) {
    return (
      <li className="rounded-lg border border-[var(--amber)] bg-[var(--bg)] p-3">
        <div className="grid gap-2">
          <div>
            <label htmlFor={`acc-${a.id}-nickname`} className={labelCls}>账号昵称</label>
            <input {...FIELDS.updateAccount.nickname} id={`acc-${a.id}-nickname`} className={inputCls} value={nickname} onChange={(e) => setNickname(e.target.value)} />
          </div>
          <div>
            <label htmlFor={`acc-${a.id}-note`} className={labelCls}>备注（不要填密码）</label>
            <input {...FIELDS.updateAccount.note} id={`acc-${a.id}-note`} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div>
            <label htmlFor={`acc-${a.id}-daily`} className={labelCls}>每日免费条数</label>
            <input {...FIELDS.updateAccount.dailyTotal} id={`acc-${a.id}-daily`} inputMode="numeric" className={`${inputCls} mono`} value={dailyTotal} onChange={(e) => setDailyTotal(e.target.value)} />
          </div>
        </div>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            disabled={update.isPending || !nickname.trim()}
            onClick={() => update.mutate()}
            className="rounded-lg bg-[var(--amber)] px-3 py-1.5 text-sm font-semibold text-[#2b1d02] disabled:opacity-50"
          >
            保存账号
          </button>
          <button type="button" onClick={() => setEditing(false)} className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-sm text-[var(--dim)]">
            取消
          </button>
        </div>
      </li>
    );
  }
  return (
    <li
      className="rounded-lg border bg-[var(--bg)] p-3"
      style={{ borderColor: a.remaining > 0 ? "var(--border)" : "var(--danger)" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-semibold">{a.nickname}</div>
          {a.note && <div className="truncate text-xs text-[var(--dim)]">{a.note}</div>}
        </div>
        <div className="shrink-0 text-right">
          <span className="mono text-2xl font-bold" style={{ color: a.remaining > 0 ? "var(--amber)" : "var(--danger)" }}>
            {a.remaining}
          </span>
          <span className="text-xs text-[var(--dim)]"> 条剩余</span>
        </div>
      </div>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--surface)]" role="progressbar" aria-label={`${a.nickname}今日已用额度`} aria-valuenow={a.usedToday} aria-valuemin={0} aria-valuemax={a.dailyTotal}>
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: "var(--amber)" }} />
      </div>
      <div className="mt-2 flex items-center justify-between text-xs text-[var(--dim)]">
        <span className="mono">今日已用 {a.usedToday}/{a.dailyTotal} · 还能生成 {a.remaining * 15}秒</span>
        <span className="flex gap-2">
          <button type="button" onClick={() => setEditing(true)} aria-label={`编辑账号 ${a.nickname}`} className="underline underline-offset-2">
            编辑
          </button>
          {confirmDelete ? (
            <button type="button" disabled={remove.isPending} onClick={() => remove.mutate()} aria-label={`确认移除账号 ${a.nickname}`} className="font-semibold text-[var(--danger)] underline underline-offset-2">
              确认移除
            </button>
          ) : (
            <button type="button" onClick={() => setConfirmDelete(true)} aria-label={`移除账号 ${a.nickname}`} className="underline underline-offset-2">
              移除
            </button>
          )}
        </span>
      </div>
    </li>
  );
}

function QueuePanel(props: {
  queue: { project: Project; segment: Segment }[];
  accounts: Account[];
  allocations: Map<number, Account>;
  remaining: number;
  onPick: (projectId: number, segmentId: number) => void;
}) {
  if (props.queue.length === 0) return null;
  const allExhausted = props.accounts.length > 0 && props.remaining <= 0;
  return (
    <div aria-label="生成队列">
      <p className="text-sm text-[var(--dim)]">
        {allExhausted
          ? "今日额度已用完，明天再生成。点任意一段可跳到那一段查看。"
          : "账号已按额度自动分配，某个账号用完自动切换下一个。点任意一段直接跳到那一段生成。"}
      </p>
      <ol className="mt-2 space-y-2">
        {props.queue.map(({ project, segment }, i) => {
          const allocated = props.allocations.get(segment.id);
          return (
          <li key={segment.id}>
            <button
              type="button"
              onClick={() => props.onPick(project.id, segment.id)}
              aria-label={`打开项目 ${project.title} 第${segment.idx}段`}
              className="flex w-full items-center gap-3 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-left"
            >
              <span
                className="mono flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-sm"
                style={{
                  borderColor: i < props.remaining ? "var(--amber)" : "var(--border)",
                  color: i < props.remaining ? "var(--amber)" : "var(--dim)",
                }}
              >
                {i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{project.title}</span>
                <span className="block text-xs text-[var(--dim)]">
                  第{segment.idx}段 · {segmentRange(project.totalSeconds, segment.idx).start}-
                  {segmentRange(project.totalSeconds, segment.idx).end}秒 ·{" "}
                  {GEN_STATUS[segment.genStatus].label}
                  {segment.prompt.trim() ? " · 提示词已备" : " · 提示词待填"}
                  {allocated ? ` · 自动分配账号「${allocated.nickname}」（今日剩余${allocated.remaining}条）` : ""}
                </span>
              </span>
              <span
                className="shrink-0 text-xs"
                style={{ color: allocated ? "var(--amber)" : "var(--danger)" }}
              >
                {allocated
                  ? `自动分配「${allocated.nickname}」`
                  : props.accounts.length === 0
                    ? "先加账号"
                    : "今日额度已用完，明天再生成"}
              </span>
            </button>
          </li>
          );
        })}
      </ol>
    </div>
  );
}

function CopyButton(props: {
  text: string;
  label: string;
  accent?: boolean;
  setNotice: (s: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={props.label}
      className="rounded-lg px-4 py-2 font-semibold disabled:opacity-50"
      style={
        props.accent
          ? { background: "var(--amber)", color: "#2b1d02" }
          : { background: "var(--accent)", color: "var(--on-accent)" }
      }
      onClick={async () => {
        const ok = await copyText(props.text);
        if (ok) {
          setCopied(true);
          props.setNotice(`已复制：${props.label}，直接粘贴使用。`);
          setTimeout(() => setCopied(false), 2000);
        } else {
          props.setNotice("复制失败，请长按文本框手动全选复制。");
        }
      }}
    >
      {copied ? "已复制 ✓" : props.label}
    </button>
  );
}

function CharacterLibraryPicker(props: {
  selectedIds: string[];
  onToggle: (id: string) => void;
  existingNames?: Set<string>;
  disabled?: boolean;
}) {
  const selected = new Set(props.selectedIds);
  return (
    <div>
      <p className="text-sm text-[var(--dim)]">
        内置人物图库共 {CHARACTER_LIBRARY.length} 位，点选多张（已选 {props.selectedIds.length} 张），
        选中的会进项目资产图库的人物图，生成包自动标注图号；也可以在下面自行上传人物图。
      </p>
      <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-6">
        {CHARACTER_LIBRARY.map((c) => {
          const isSelected = selected.has(c.id);
          const alreadyIn = props.existingNames?.has(`${c.name}.jpg`) ?? false;
          return (
            <button
              key={c.id}
              type="button"
              disabled={props.disabled || alreadyIn}
              aria-pressed={isSelected}
              aria-label={
                alreadyIn
                  ? `人物 ${c.name} 已在项目资产图库里`
                  : `${isSelected ? "取消选择" : "选择"}人物 ${c.name}`
              }
              onClick={() => props.onToggle(c.id)}
              className="overflow-hidden rounded-lg border bg-[var(--bg)] text-left disabled:cursor-default"
              style={{
                borderColor: isSelected ? "var(--accent)" : "var(--border)",
                boxShadow: isSelected ? "0 0 0 1px var(--accent)" : undefined,
                opacity: alreadyIn ? 0.55 : 1,
              }}
            >
              <span className="relative block">
                <img
                  src={c.src}
                  alt={`人物设定图 ${c.name}`}
                  loading="lazy"
                  className="aspect-[16/10] w-full object-cover"
                  style={{ objectPosition: "12% center" }}
                />
                {(isSelected || alreadyIn) && (
                  <span
                    className="absolute right-1 top-1 rounded-full px-1.5 py-0.5 text-[11px] font-bold"
                    style={
                      alreadyIn
                        ? { background: "var(--surface2)", color: "var(--dim)" }
                        : { background: "var(--accent)", color: "var(--on-accent)" }
                    }
                  >
                    {alreadyIn ? "已在项目里" : "✓ 已选"}
                  </span>
                )}
              </span>
              <span className="block px-1.5 py-1 text-[11px] leading-tight">{c.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NewProjectForm(props: {
  onCreated: (id: number, message?: string) => void;
  setNotice: (s: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [sourceVideoFile, setSourceVideoFile] = useState<File | null>(null);
  const [sourceVideoDuration, setSourceVideoDuration] = useState<number | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [selectedCharIds, setSelectedCharIds] = useState<string[]>([]);
  const [product, setProduct] = useState("");
  const [totalSecondsText, setTotalSecondsText] = useState("30");
  const [error, setError] = useState("");
  const [phase, setPhase] = useState<"creating" | "uploading" | "characters" | null>(null);
  const [videoProgress, setVideoProgress] = useState<SourceVideoUploadProgress | null>(null);
  const totalSeconds = Number(totalSecondsText);
  const secondsValid =
    Number.isInteger(totalSeconds) && totalSeconds >= 5 && totalSeconds <= 180;
  const create = useMutation({
    mutationFn: async () => {
      setPhase("creating");
      const { id } = await api.createProject({
        title: title.trim(),
        sourceUrl: sourceUrl.trim(),
        product: product.trim(),
        totalSeconds,
      });
      const errors: string[] = [];
      if (sourceVideoFile) {
        setPhase("uploading");
        try {
          await uploadSourceVideoChunked(id, sourceVideoFile, setVideoProgress);
        } catch (e) {
          errors.push(`原视频上传失败：${String(e)}，在项目详情的「原视频」窗口重新上传即可`);
        } finally {
          setVideoProgress(null);
        }
      }
      const chars = CHARACTER_LIBRARY.filter((c) => selectedCharIds.includes(c.id));
      let charAdded = 0;
      if (chars.length > 0) {
        setPhase("characters");
        const failed = await addLibraryCharactersToProject(id, chars);
        charAdded = chars.length - failed.length;
        if (failed.length > 0) {
          errors.push(`人物图 ${failed.join("、")} 加入失败，可在项目资产图库里重新点选`);
        }
      }
      return { id, errors, charCount: charAdded };
    },
    onSuccess: ({ id, errors, charCount }) => {
      const hadVideo = sourceVideoFile !== null;
      setTitle("");
      setSourceUrl("");
      setSourceVideoFile(null);
      setSourceVideoDuration(null);
      setSelectedCharIds([]);
      setLibraryOpen(false);
      setProduct("");
      setTotalSecondsText("30");
      setPhase(null);
      setOpen(false);
      const done: string[] = ["项目已建好"];
      if (hadVideo && !errors.some((e) => e.startsWith("原视频"))) done.push("原视频已上传");
      if (charCount > 0) done.push(`${charCount} 张人物图已进资产图库`);
      props.onCreated(
        id,
        errors.length > 0
          ? `${done.join("，")}；但${errors.join("；")}。`
          : hadVideo
            ? `${done.join("，")}。下一步：点项目里的「一键发给 Gemini 拆解」，会切到 Gemini「任务」模式，把原视频文件和提示词一起发过去。`
            : `${done.join("，")}。Gemini 读不了爆款链接，先在项目里上传原视频文件，再点「一键发给 Gemini 拆解」。`,
      );
    },
    onError: (e) => {
      setPhase(null);
      setError(`新建失败：${String(e)}`);
    },
  });
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full rounded-[var(--radius)] border border-dashed border-[var(--accent)] py-3 font-semibold text-[var(--accent)]"
      >
        + 新建复刻项目（上传原视频文件拆解，链接仅对照）
      </button>
    );
  }
  return (
    <form
      className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!title.trim()) {
          setError("请先填项目标题，比如「夫妻吵架反转带货-血橙B族」。");
          return;
        }
        if (!secondsValid) {
          setError("成片总时长请填 5–180 之间的整数秒数，最长3分钟。");
          return;
        }
        setError("");
        create.mutate();
      }}
    >
      <h2 className="text-base font-semibold">新建复刻项目</h2>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="np-title" className={labelCls}>项目标题 *</label>
          <input
            {...FIELDS.createProject.title}
            id="np-title"
            className={inputCls}
            placeholder="如：儿媳妇反转-骨胶原钙VD"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor="np-product" className={labelCls}>目标产品</label>
          <input
            {...FIELDS.createProject.product}
            id="np-product"
            className={inputCls}
            placeholder="如：诺特兰德血橙复合B族维生素"
            value={product}
            onChange={(e) => setProduct(e.target.value)}
          />
        </div>
        <div className="sm:col-span-2">
          <span className={labelCls}>要复刻的原视频（Gemini 读不了链接，一键拆解必须上传视频文件；链接只留作自己对照）</span>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="np-url" className={labelCls}>爆款视频链接（仅对照，Gemini 读不了）</label>
              <input
                {...FIELDS.createProject.sourceUrl}
                id="np-url"
                className={inputCls}
                placeholder="粘贴抖音/视频号分享链接"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
              />
            </div>
            <div>
              <span className={labelCls}>上传原视频文件（拆解必需）</span>
              {sourceVideoFile ? (
                <div className="flex items-center gap-2 rounded-lg border border-[var(--accent)] bg-[var(--bg)] px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium" title={sourceVideoFile.name}>
                      {sourceVideoFile.name}
                    </span>
                    <span className="mono block text-xs text-[var(--dim)]">
                      {formatBytes(sourceVideoFile.size)} · 创建项目时一起上传
                    </span>
                    {geminiDurationWarning(sourceVideoDuration) && (
                      <span className="block text-xs" style={{ color: "var(--amber)" }}>
                        {geminiDurationWarning(sourceVideoDuration)}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除已选原视频 ${sourceVideoFile.name}`}
                    onClick={() => {
                      setSourceVideoFile(null);
                      setSourceVideoDuration(null);
                    }}
                    className="shrink-0 text-sm text-[var(--dim)] underline underline-offset-2"
                  >
                    移除
                  </button>
                </div>
              ) : (
                <>
                  <label
                    htmlFor="np-video-file"
                    className="flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--accent)]"
                    style={{ minHeight: "2.5rem" }}
                  >
                    + 选择原视频文件上传
                  </label>
                  <input
                    id="np-video-file"
                    type="file"
                    accept={SOURCE_VIDEO_ACCEPT}
                    aria-label="上传要复刻的原视频文件"
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      e.target.value = "";
                      if (!file) return;
                      const err = sourceVideoFileError(file);
                      if (err) {
                        setError(err);
                        return;
                      }
                      setError("");
                      setSourceVideoFile(file);
                      setSourceVideoDuration(null);
                      void readVideoDurationSeconds(file).then(setSourceVideoDuration);
                    }}
                  />
                </>
              )}
              <p className="mt-1 text-xs text-[var(--dim)]">
                MP4 / MOV / WEBM 等，单个最大 2GB（Gemini 官方视频上限），大文件自动分片上传、不用自己压缩；免费版时长 ≤5 分钟。一键拆解时会把这个视频文件发给 Gemini（任务模式）；只有链接不能一键拆解。
              </p>
            </div>
          </div>
        </div>
        <div className="sm:col-span-2">
          <span className={labelCls}>
            人物图（可选，可多选；创建后进项目资产图库，也可建好后自行上传）
          </span>
          <button
            type="button"
            aria-expanded={libraryOpen}
            aria-label={libraryOpen ? "收起内置人物图库" : "打开内置人物图库选人物"}
            onClick={() => setLibraryOpen((v) => !v)}
            className="w-full rounded-lg border border-dashed border-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--accent)]"
          >
            {libraryOpen
              ? "收起人物图库"
              : `从内置人物图库选人物（${CHARACTER_LIBRARY.length} 位${selectedCharIds.length ? ` · 已选 ${selectedCharIds.length} 张` : ""}）`}
          </button>
          {!libraryOpen && selectedCharIds.length > 0 && (
            <p className="mt-1.5 text-sm text-[var(--dim)]">
              已选：
              {CHARACTER_LIBRARY.filter((c) => selectedCharIds.includes(c.id))
                .map((c) => c.name)
                .join("、")}
            </p>
          )}
          {libraryOpen && (
            <div className="mt-2">
              <CharacterLibraryPicker
                selectedIds={selectedCharIds}
                onToggle={(id) =>
                  setSelectedCharIds((prev) =>
                    prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
                  )
                }
              />
            </div>
          )}
        </div>
        <div className="sm:col-span-2">
          <label htmlFor="np-seconds" className={labelCls}>
            成片总时长（自己填秒数，5–180秒，最长3分钟）
          </label>
          <div className="flex items-center gap-3">
            <div className="flex shrink-0 items-center gap-1">
              <input
                {...FIELDS.createProject.totalSeconds}
                id="np-seconds"
                inputMode="numeric"
                aria-label="成片总时长（秒）"
                className={`${inputCls} mono w-24 text-center text-lg font-bold`}
                value={totalSecondsText}
                onChange={(e) => setTotalSecondsText(e.target.value)}
              />
              <span className="text-[var(--dim)]">秒</span>
            </div>
            <input
              type="range"
              min={5}
              max={180}
              step={1}
              aria-label="拖动选择成片总时长（秒）"
              className="min-w-0 flex-1 accent-[#22d3ee]"
              value={secondsValid ? totalSeconds : 5}
              onChange={(e) => setTotalSecondsText(e.target.value)}
            />
          </div>
          <div className="mono mt-1 flex justify-between text-xs text-[var(--dim)]" aria-hidden>
            <span>5秒</span>
            <span>1分钟</span>
            <span>2分钟</span>
            <span>3分钟</span>
          </div>
          <p className="mt-2 text-sm" role="status">
            {secondsValid ? (
              <>
                <span className="mono font-semibold text-[var(--accent)]">
                  {formatDuration(totalSeconds)}
                </span>
                <span className="text-[var(--dim)]">
                  {" "}· 自动拆 {segmentPlanLabel(totalSeconds)} · 需要{" "}
                  {segmentCount(totalSeconds)} 条豆包免费额度
                </span>
              </>
            ) : (
              <span className="text-[var(--danger)]">
                请填 5–180 之间的整数秒数，最长3分钟。
              </span>
            )}
          </p>
        </div>
      </div>
      {error && <p className="mt-2 text-sm text-[var(--danger)]">{error}</p>}
      <div className="mt-4 flex gap-2">
        <button
          type="submit"
          disabled={create.isPending}
          className="rounded-lg bg-[var(--accent)] px-5 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-50"
        >
          {phase === "uploading"
            ? sourceVideoProgressLabel(videoProgress)
            : phase === "characters"
              ? "人物图加入资产图库中…"
              : create.isPending
                ? "创建中…"
                : sourceVideoFile || selectedCharIds.length > 0
                  ? "创建项目并带上原视频/人物图"
                  : "创建项目"}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="rounded-lg border border-[var(--border)] px-4 py-2 text-[var(--dim)]"
        >
          取消
        </button>
      </div>
    </form>
  );
}

function ProjectList(props: {
  projects: Project[];
  selectedId: number | null;
  onPick: (id: number) => void;
}) {
  if (props.projects.length === 0) return null;
  return (
    <div aria-label="项目列表" className="mt-4">
      <div className="grid gap-2 sm:grid-cols-2">
        {props.projects.map((p) => {
          const doneSegs = p.segments.filter((s) => s.genStatus === "generated").length;
          const statusLabel =
            PROJECT_STATUS.find((s) => s.key === p.status)?.label ?? p.status;
          const active = p.id === props.selectedId;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => props.onPick(p.id)}
              aria-label={`打开项目 ${p.title}`}
              aria-pressed={active}
              className="rounded-[var(--radius)] border bg-[var(--surface)] p-3 text-left"
              style={{ borderColor: active ? "var(--accent)" : "var(--border)" }}
            >
              <span className="flex items-start justify-between gap-2">
                <span className="min-w-0 truncate font-semibold">{p.title}</span>
                <span
                  className="shrink-0 rounded-full border px-2 py-0.5 text-xs"
                  style={{
                    borderColor: p.status === "done" ? "var(--ok)" : "var(--border)",
                    color: p.status === "done" ? "var(--ok)" : "var(--dim)",
                  }}
                >
                  {statusLabel}
                </span>
              </span>
              <span className="mt-1 block truncate text-sm text-[var(--dim)]">
                {p.product || "未填目标产品"} ·{" "}
                <span className="mono">{formatDuration(p.totalSeconds)}</span> ·{" "}
                {p.segments.length}段
                {p.sourceVideo
                  ? " · 原视频已上传"
                  : p.sourceUrl.trim()
                    ? " · 只有链接，待上传原视频"
                    : " · 未上传原视频"}
                {p.assets.length > 0 ? ` · 资产图${p.assets.length}个` : ""}
                {p.productInfo.file ? " · 产品分析表已上传" : p.productInfo.sellingPoints.trim() ? " · 产品卖点已填" : " · 待上传产品分析表"}
                {p.geminiRunStatus === "running" ? (
                  <span style={{ color: "var(--amber)" }}> · Gemini拆解中…</span>
                ) : p.geminiRunStatus === "failed" ? (
                  <span style={{ color: "var(--danger)" }}> · Gemini发送失败</span>
                ) : (
                  ""
                )}
              </span>
              <span className="mt-2 flex items-center gap-2">
                <span className="flex min-w-0 flex-1 gap-1" aria-hidden>
                  {p.segments.map((s) => (
                    <span
                      key={s.id}
                      className="h-2 min-w-0 max-w-6 flex-1 rounded-full"
                      style={{
                        background:
                          s.genStatus === "generated"
                            ? "var(--ok)"
                            : s.genStatus === "submitted"
                              ? "var(--amber)"
                              : s.genStatus === "failed"
                                ? "var(--danger)"
                                : "var(--border)",
                      }}
                    />
                  ))}
                </span>
                <span className="mono shrink-0 text-xs text-[var(--dim)]">
                  已生成 {doneSegs}/{p.segments.length}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SourceVideoPanel(props: {
  project: Project;
  open: boolean;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const p = props.project;
  const video = p.sourceVideo;
  const [uploading, setUploading] = useState(false);
  const [videoProgress, setVideoProgress] = useState<SourceVideoUploadProgress | null>(null);
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inputId = `source-video-upload-${p.id}`;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // 区块收起时暂停原视频，别在看不见的地方继续出声。
  useEffect(() => {
    if (!props.open) videoRef.current?.pause();
  }, [props.open]);

  async function handleFile(file: File | null) {
    if (!file) return;
    const err = sourceVideoFileError(file);
    if (err) {
      setError(err);
      return;
    }
    setError("");
    setUploading(true);
    void readVideoDurationSeconds(file).then(setVideoDuration);
    try {
      await uploadSourceVideoChunked(p.id, file, setVideoProgress);
      props.onChanged();
      props.setNotice(
        video
          ? `原视频已替换为「${file.name}」，Gemini 拆解提示词已同步更新。`
          : `原视频「${file.name}」已上传，点「一键发给 Gemini 拆解」时会切到 Gemini「任务」模式，连同这个视频文件一起发过去。`,
      );
    } catch (e) {
      setError(`上传失败：${String(e)}`);
    } finally {
      setUploading(false);
      setVideoProgress(null);
    }
  }

  const remove = useMutation({
    mutationFn: () => api.deleteSourceVideo({ projectId: p.id }),
    onSuccess: () => {
      setConfirmDelete(false);
      props.onChanged();
      props.setNotice("已删除上传的原视频文件。没有原视频文件时不能一键拆解，Gemini 读不了链接（链接仍保留作对照）。");
    },
    onError: (e) => setError(`删除失败：${String(e)}`),
  });

  return (
    <div>
      <p className="text-sm text-[var(--dim)]">
        {video
          ? "已上传文件，一键拆解时会把这个视频发给 Gemini。"
          : p.sourceUrl.trim()
            ? "当前只有链接，Gemini 读不了链接，必须上传视频文件才能一键拆解。"
            : "上传视频文件后才能一键拆解，Gemini 读不了链接。"}
      </p>

      {video ? (
        <div className="mt-3">
          <video
            ref={videoRef}
            src={video.url}
            controls
            playsInline
            preload="metadata"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d)) setVideoDuration(d);
            }}
            aria-label={`原视频 ${video.fileName}`}
            className="max-h-[540px] w-full rounded-lg bg-black object-contain"
          />
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="min-w-0 max-w-full truncate font-medium" title={video.fileName}>
              {video.fileName}
            </span>
            <span className="mono shrink-0 text-xs text-[var(--dim)]">
              {formatBytes(video.sizeBytes)}
            </span>
            <a
              href={video.url}
              download={video.fileName}
              aria-label={`下载原视频 ${video.fileName}`}
              className="shrink-0 text-[var(--accent)] underline underline-offset-2"
            >
              下载原视频
            </a>
          </div>
        </div>
      ) : (
        <p className="mt-2 text-sm text-[var(--dim)]">
          还没上传原视频文件，暂时不能一键拆解：Gemini 读不了爆款链接，只发链接它看不到视频。
          把要复刻的那条爆款视频存到手机/电脑后，从下面窗口上传进来，再点「一键发给 Gemini
          拆解」，视频文件会随提示词一起发到 Gemini「任务」模式。
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label
          htmlFor={inputId}
          className="flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-[var(--accent)]"
          style={{ minHeight: "2.5rem", opacity: uploading ? 0.5 : 1 }}
        >
          {uploading
            ? sourceVideoProgressLabel(videoProgress)
            : video
              ? "替换原视频文件（最大2GB）"
              : "+ 上传原视频文件（MP4/MOV/WEBM，最大2GB）"}
        </label>
        <input
          id={inputId}
          type="file"
          accept={SOURCE_VIDEO_ACCEPT}
          aria-label={video ? "替换要复刻的原视频文件" : "上传要复刻的原视频文件"}
          className="sr-only"
          disabled={uploading}
          onChange={(e) => {
            void handleFile(e.target.files?.[0] ?? null);
            e.target.value = "";
          }}
        />
        {video &&
          (confirmDelete ? (
            <span className="flex items-center gap-2 text-sm">
              <span className="text-[var(--danger)]">确定删除这个原视频文件？</span>
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
                aria-label="确认删除原视频文件"
                className="rounded-lg bg-[var(--danger)] px-3 py-1.5 font-semibold text-[#2b0202] disabled:opacity-50"
              >
                确认删除
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
              >
                不删了
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              aria-label="删除原视频文件"
              className="text-sm text-[var(--dim)] underline underline-offset-4"
            >
              删除原视频
            </button>
          ))}
      </div>
      {uploading && videoProgress && (
        <div
          className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--bg)]"
          role="progressbar"
          aria-label="原视频上传进度"
          aria-valuenow={videoProgress.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-[var(--accent)] transition-[width]"
            style={{ width: `${videoProgress.percent}%` }}
          />
        </div>
      )}
      {geminiDurationWarning(videoDuration) && (
        <p className="mt-2 text-sm" role="alert" style={{ color: "var(--amber)" }}>
          {geminiDurationWarning(videoDuration)}
        </p>
      )}
      <p className="mt-2 text-xs text-[var(--dim)]">
        单个最大 2GB（Gemini 官方视频上限），免费版时长 ≤5 分钟；100MB 以上的大文件自动分片上传、传完拼装成完整视频，不用自己压缩，上传时请别关页面。
      </p>
      {error && <p className="mt-2 text-sm text-[var(--danger)]">{error}</p>}
    </div>
  );
}

function AssetsPanel(props: {
  project: Project;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const p = props.project;
  const [uploadingKind, setUploadingKind] = useState<AssetKind | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [selectedCharIds, setSelectedCharIds] = useState<string[]>([]);
  const [addingChars, setAddingChars] = useState(false);
  const existingCharacterNames = new Set(
    p.assets.filter((a) => a.kind === "character").map((a) => a.fileName),
  );
  // 产品分析表没传时默认展开提醒上传，传好解析后默认收起省地方。
  const [analysisOpen, setAnalysisOpen] = useState(() => !hasProductInfo(p));

  async function handleAddLibraryCharacters() {
    const chars = CHARACTER_LIBRARY.filter((c) => selectedCharIds.includes(c.id));
    if (chars.length === 0) return;
    setAddingChars(true);
    const failed = await addLibraryCharactersToProject(p.id, chars);
    setAddingChars(false);
    setSelectedCharIds([]);
    props.onChanged();
    props.setNotice(
      failed.length > 0
        ? `已加入 ${chars.length - failed.length} 张人物图；${failed.join("、")} 加入失败，请重试。`
        : `已把 ${chars.length} 张人物图加入项目资产图库（${chars.map((c) => c.name).join("、")}），一键拆解时会发给 Gemini 用这些人物替换原视频人物，每段生成包也会自动标注图号。`,
    );
  }

  async function handleFiles(kind: AssetKind, files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploadingKind(kind);
    let okCount = 0;
    for (const file of Array.from(files)) {
      if (file.size > 10 * 1024 * 1024) {
        props.setNotice(`「${file.name}」超过10MB，已跳过，请压缩后再上传。`);
        continue;
      }
      try {
        const { dataBase64, mimeType } = await fileToBase64(file);
        await api.uploadAsset({
          projectId: p.id,
          kind,
          fileName: file.name,
          mimeType: mimeType || file.type,
          dataBase64,
        });
        okCount += 1;
      } catch (e) {
        props.setNotice(`「${file.name}」上传失败：${String(e)}`);
      }
    }
    setUploadingKind(null);
    if (okCount > 0) {
      props.onChanged();
      props.setNotice(
        `已上传 ${okCount} 个${assetKindLabel(kind)}文件到项目资产库，一键拆解时会随原视频发给 Gemini 按它匹配复刻，豆包生成包也会自动标注图号。`,
      );
    }
  }

  return (
    <div>
      <p className="text-sm text-[var(--dim)]">
        人物图可以直接从内置图库点选，也可以自行上传；场景图和要替换的产品图自行上传（图片或文件，单个最大10MB，可多选）。
        这里选好/传好的人物、场景、产品图，一键拆解时会随原视频一起发给 Gemini，要求它用你的人物和场景替换原视频的、产品按分析表匹配、台词按新人物和产品重写。
        产品不光传产品图，还要在下面上传产品详细分析表，卖点和价格机制按分析表换。每段会按分镜内容自动选需要的人物/场景/产品参考图并标注图号，也可手动增减。
      </p>
      <button
        type="button"
        aria-expanded={libraryOpen}
        aria-label={libraryOpen ? "收起内置人物图库" : "打开内置人物图库选人物"}
        onClick={() => setLibraryOpen((v) => !v)}
        className="mt-3 w-full rounded-lg border border-dashed border-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--accent)]"
      >
        {libraryOpen
          ? "收起人物图库"
          : `从内置人物图库选人物（${CHARACTER_LIBRARY.length} 位，可多选）`}
      </button>
      {libraryOpen && (
        <div className="mt-3 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3">
          <CharacterLibraryPicker
            selectedIds={selectedCharIds}
            existingNames={existingCharacterNames}
            disabled={addingChars}
            onToggle={(id) =>
              setSelectedCharIds((prev) =>
                prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
              )
            }
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={addingChars || selectedCharIds.length === 0}
              aria-label={`把选中的 ${selectedCharIds.length} 张人物图加入项目资产图库`}
              onClick={() => void handleAddLibraryCharacters()}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-50"
            >
              {addingChars
                ? "加入中…"
                : `加入项目资产图库（已选 ${selectedCharIds.length} 张）`}
            </button>
            {selectedCharIds.length > 0 && (
              <span className="text-sm text-[var(--dim)]">
                {CHARACTER_LIBRARY.filter((c) => selectedCharIds.includes(c.id))
                  .map((c) => c.name)
                  .join("、")}
              </span>
            )}
          </div>
        </div>
      )}
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        {ASSET_KINDS.map(({ key, label, hint }) => {
          const items = p.assets.filter((a) => a.kind === key);
          const inputId = `asset-upload-${p.id}-${key}`;
          return (
            <div key={key}>
              <div className="flex items-baseline justify-between gap-2">
                <h4 className="font-semibold">
                  {label}
                  <span className="mono ml-1.5 text-xs font-normal text-[var(--dim)]">
                    {items.length} 个
                  </span>
                </h4>
                <span className="text-xs text-[var(--dim)]">{hint}</span>
              </div>
              {items.length > 0 && (
                <ul className="mt-2 grid grid-cols-3 gap-2">
                  {items.map((a) => (
                    <AssetTile
                      key={a.id}
                      asset={a}
                      onChanged={props.onChanged}
                      setNotice={props.setNotice}
                    />
                  ))}
                </ul>
              )}
              <label
                htmlFor={inputId}
                className="mt-2 flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-[var(--accent)]"
                style={{ minHeight: "2.25rem" }}
              >
                {uploadingKind === key ? "上传中…" : `+ 上传${label}（图片/文件）`}
              </label>
              <input
                id={inputId}
                type="file"
                multiple
                accept="image/*,.pdf,.doc,.docx,.txt,.md,.xls,.xlsx,.ppt,.pptx"
                aria-label={`上传${label}图片或文件`}
                className="sr-only"
                disabled={uploadingKind !== null}
                onChange={(e) => {
                  void handleFiles(key, e.target.files);
                  e.target.value = "";
                }}
              />
            </div>
          );
        })}
      </div>
      <CollapsibleSection
        id={`product-analysis-${p.id}`}
        title="产品详细分析表"
        summary={
          p.productInfo.file
            ? `已上传「${p.productInfo.file.fileName}」${p.productInfo.status === "parsed" ? " · 已解析，卖点价格以分析表为准" : p.productInfo.status === "partial" ? " · 部分解析，待补全" : p.productInfo.status === "failed" ? " · 没解析出文字，待手填" : ""}`
            : hasProductInfo(p)
              ? "产品卖点/价格已手填，点开可改或上传分析表"
              : "还没上传：卖点和价格机制按分析表换，换产品重新上传"
        }
        open={analysisOpen}
        onToggle={() => setAnalysisOpen((v) => !v)}
        accent="var(--amber)"
        className="mt-4"
      >
        <ProductAnalysisPanel
          project={p}
          onChanged={props.onChanged}
          setNotice={props.setNotice}
        />
      </CollapsibleSection>
    </div>
  );
}

const PRODUCT_ANALYSIS_ACCEPT =
  ".xlsx,.xls,.csv,.docx,.doc,.pdf,.pptx,.ppt,.png,.jpg,.jpeg,.webp,.gif,.bmp,.txt,.md,.json,.rtf,.html,.htm,.xml,image/*";

function ProductAnalysisPanel(props: {
  project: Project;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const p = props.project;
  const info = p.productInfo;
  const [productName, setProductName] = useState(p.product);
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(PRODUCT_INFO_FIELDS.map((f) => [f.key, info[f.key]])),
  );
  const [rawText, setRawText] = useState(info.rawText);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const dirty = useRef(false);
  const lastProjectId = useRef(p.id);

  // 上传解析/外部更新后同步表单；用户正在编辑时不覆盖他打的字，换项目必同步。
  useEffect(() => {
    if (lastProjectId.current !== p.id) {
      lastProjectId.current = p.id;
      dirty.current = false;
      setConfirmClear(false);
    }
    if (!dirty.current) {
      setProductName(p.product);
      setFields(
        Object.fromEntries(PRODUCT_INFO_FIELDS.map((f) => [f.key, p.productInfo[f.key]])),
      );
      setRawText(p.productInfo.rawText);
    }
  }, [p.id, p.product, p.productInfo]);

  const save = useMutation({
    mutationFn: () =>
      api.updateProductInfo({
        id: p.id,
        product: productName.trim(),
        spec: fields.spec ?? "",
        sellingPoints: fields.sellingPoints ?? "",
        ingredients: fields.ingredients ?? "",
        audience: fields.audience ?? "",
        scenes: fields.scenes ?? "",
        price: fields.price ?? "",
        priceMechanism: fields.priceMechanism ?? "",
        brandProof: fields.brandProof ?? "",
        complianceForbidden: fields.complianceForbidden ?? "",
        rawText,
      }),
    onSuccess: () => {
      dirty.current = false;
      props.onChanged();
      props.setNotice("产品信息已保存，Gemini拆解提示词和每段豆包生成包会按这份卖点与价格机制走。");
    },
    onError: (e) => setError(`保存失败：${String(e)}`),
  });
  const clear = useMutation({
    mutationFn: () => api.clearProductInfo({ id: p.id }),
    onSuccess: () => {
      dirty.current = false;
      setConfirmClear(false);
      setProductName("");
      setFields(Object.fromEntries(PRODUCT_INFO_FIELDS.map((f) => [f.key, ""])));
      setRawText("");
      props.onChanged();
      props.setNotice("旧产品信息和分析表已清空（产品图保留），上传新产品的分析表即可切换。");
    },
    onError: (e) => setError(`清空失败：${String(e)}`),
  });

  async function handleAnalysisFile(file: File | undefined) {
    if (!file) return;
    setError("");
    if (file.size === 0) {
      setError(`「${file.name}」是空文件，请换一个分析表。`);
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setError(`「${file.name}」有 ${formatBytes(file.size)}，超过20MB，请压缩或拆分后再上传。`);
      return;
    }
    setUploading(true);
    try {
      const { dataBase64, mimeType } = await fileToBase64(file);
      const res = await api.uploadProductAnalysis({
        projectId: p.id,
        fileName: file.name,
        mimeType: mimeType || file.type,
        dataBase64,
      });
      dirty.current = false;
      setProductName(res.product);
      setFields(
        Object.fromEntries(
          PRODUCT_INFO_FIELDS.map((f) => [f.key, res.productInfo[f.key]]),
        ),
      );
      setRawText(res.productInfo.rawText);
      props.onChanged();
      props.setNotice(res.productInfo.note);
    } catch (e) {
      setError(`分析表上传失败：${String(e)}`);
    } finally {
      setUploading(false);
    }
  }

  const statusMeta =
    info.status === "parsed"
      ? { label: "已解析，可用", color: "var(--ok)" }
      : info.status === "partial"
        ? { label: "部分解析，待补全", color: "var(--amber)" }
        : info.status === "failed"
          ? { label: "没解析出文字，待手填", color: "var(--danger)" }
          : { label: "还没上传分析表", color: "var(--dim)" };
  const inputId = `product-analysis-upload-${p.id}`;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <span
          className="rounded-full border px-2 py-0.5 text-xs font-semibold"
          style={{ borderColor: statusMeta.color, color: statusMeta.color }}
        >
          {statusMeta.label}
        </span>
        {info.file && (
          <a
            href={info.file.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`打开产品详细分析表 ${info.file.fileName}`}
            className="min-w-0 truncate text-sm text-[var(--accent)] underline underline-offset-2"
          >
            {info.file.fileName}（{formatBytes(info.file.sizeBytes)}）↗
          </a>
        )}
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]">
        产品区不光传产品图，还要传产品详细分析表（Excel/CSV/Word/PDF/图片/文本均可，单个最大20MB）。
        上传后自动解析出产品名、规格、卖点、成分/配方、适用人群、使用场景、价格、优惠/价格机制、品牌背书、合规禁区；
        Gemini拆解会按这份卖点和价格机制改写钩子、台词和促单段，每段豆包生成包的有产品段落也会写清卖点植入和价格机制台词。
        换产品重新上传新分析表即可整体切换，旧卖点价格不会残留。
      </p>
      {info.note && (
        <p className="mt-2 text-sm" style={{ color: statusMeta.color }}>
          {info.note}
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <label
          htmlFor={inputId}
          className="flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-[var(--amber)] px-4 py-2.5 text-sm font-semibold"
          style={{ color: "var(--amber)", minHeight: "2.25rem" }}
        >
          {uploading
            ? "正在上传并解析分析表…"
            : info.file
              ? "重新上传分析表（整体替换当前产品信息）"
              : "+ 上传产品详细分析表（Excel/CSV/Word/PDF/图片/文本）"}
        </label>
        <input
          id={inputId}
          type="file"
          accept={PRODUCT_ANALYSIS_ACCEPT}
          aria-label="上传产品详细分析表文件"
          className="sr-only"
          disabled={uploading}
          onChange={(e) => {
            void handleAnalysisFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
        {(info.file || hasProductInfo(p) || p.product.trim()) &&
          (confirmClear ? (
            <>
              <button
                type="button"
                disabled={clear.isPending}
                onClick={() => clear.mutate()}
                aria-label="确认清空旧产品信息和分析表"
                className="rounded-lg border border-[var(--danger)] px-3 py-2 text-sm font-semibold text-[var(--danger)] disabled:opacity-50"
              >
                确认清空旧产品信息
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
              >
                先不清空
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              aria-label="清空旧产品信息和分析表"
              className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
            >
              清空旧产品信息
            </button>
          ))}
      </div>
      {error && (
        <p className="mt-2 text-sm text-[var(--danger)]" role="alert">
          {error}
        </p>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label htmlFor={`pa-${p.id}-name`} className={labelCls}>
            产品名
          </label>
          <input
            {...FIELDS.updateProductInfo.product}
            id={`pa-${p.id}-name`}
            className={inputCls}
            placeholder="如：诺特兰德血橙复合B族维生素"
            value={productName}
            onChange={(e) => {
              dirty.current = true;
              setProductName(e.target.value);
            }}
          />
        </div>
        {PRODUCT_INFO_FIELDS.map((f) => (
          <div
            key={f.key}
            className={
              f.key === "sellingPoints" || f.key === "priceMechanism"
                ? "sm:col-span-2"
                : undefined
            }
          >
            <label htmlFor={`pa-${p.id}-${f.key}`} className={labelCls}>
              {f.label}
            </label>
            <textarea
              {...FIELDS.updateProductInfo[f.key]}
              id={`pa-${p.id}-${f.key}`}
              rows={f.rows}
              className={`${inputCls} text-sm leading-relaxed`}
              placeholder={f.placeholder}
              value={fields[f.key] ?? ""}
              onChange={(e) => {
                dirty.current = true;
                setFields((prev) => ({ ...prev, [f.key]: e.target.value }));
              }}
            />
          </div>
        ))}
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-sm text-[var(--dim)]">
          分析表原文（解析出的全文，可改；拆解提示词会带上）
        </summary>
        <label htmlFor={`pa-${p.id}-raw`} className="sr-only">
          产品详细分析表原文
        </label>
        <textarea
          {...FIELDS.updateProductInfo.rawText}
          id={`pa-${p.id}-raw`}
          rows={8}
          className={`${inputCls} mt-2 text-sm leading-relaxed`}
          placeholder="上传分析表后解析出的原文会出现在这里；也可以直接把分析表内容粘贴进来，保存后拆解提示词会带上。"
          value={rawText}
          onChange={(e) => {
            dirty.current = true;
            setRawText(e.target.value);
          }}
        />
      </details>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={save.isPending || uploading}
          onClick={() => save.mutate()}
          aria-label="保存产品信息"
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-50"
        >
          {save.isPending ? "保存中…" : "保存产品信息"}
        </button>
        <span className="text-xs text-[var(--dim)]">
          解析结果请核对卖点和价格数字；保存后拆解与生成包立即按新信息走。
        </span>
      </div>
    </div>
  );
}

function AssetTile(props: {
  asset: Asset;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const a = props.asset;
  const [imgBroken, setImgBroken] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = useMutation({
    mutationFn: () => api.deleteAsset({ id: a.id }),
    onSuccess: () => {
      props.onChanged();
      props.setNotice(`已删除${assetKindLabel(a.kind)}「${a.fileName}」。`);
    },
    onError: (e) => props.setNotice(`删除失败：${String(e)}`),
  });
  const showImage = isImageAsset(a) && !imgBroken;
  return (
    <li className="overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg)]">
      <a
        href={a.url}
        target="_blank"
        rel="noreferrer"
        aria-label={`打开${assetKindLabel(a.kind)} ${a.fileName}`}
        className="block"
      >
        {showImage ? (
          <img
            src={a.url}
            alt={`${assetKindLabel(a.kind)} ${a.fileName}`}
            className="h-20 w-full object-cover"
            loading="lazy"
            onError={() => setImgBroken(true)}
          />
        ) : (
          <span className="flex h-20 w-full items-center justify-center px-2 text-center text-xs text-[var(--dim)]">
            {isImageAsset(a) ? "图片预览不可用，点开查看" : "文件，点开查看/下载"}
          </span>
        )}
      </a>
      <div className="px-2 py-1.5">
        <div className="truncate text-xs" title={a.fileName}>
          {a.fileName}
        </div>
        <div className="mt-0.5 flex items-center justify-between text-xs text-[var(--dim)]">
          <span className="mono">{formatBytes(a.sizeBytes)}</span>
          {confirmDelete ? (
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
              aria-label={`确认删除 ${a.fileName}`}
              className="font-semibold text-[var(--danger)] underline underline-offset-2"
            >
              确认删除
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              aria-label={`删除 ${a.fileName}`}
              className="underline underline-offset-2"
            >
              删除
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

// 固定声音锁面板：只针对用户上传/选定的人物资产建档案，每人一份按
// 人物图形象匹配设计的声音档案（不取原视频人物声音），可编辑；
// 拆解文本里没上传过的人物名不出现在这里、不提示建档案。
// 每段豆包生成包原样带上本段出场人物的声音锁全文，同一人物每段一字不差、
// 全程锁定不变，防止不同段生成音色不一致。
function VoiceLockPanel(props: {
  project: Project;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const p = props.project;
  const toDrafts = (list: VoiceProfile[]): VoiceProfileDraft[] =>
    list.map(({ id: _id, projectId: _pid, ...rest }) => rest);
  const [drafts, setDrafts] = useState<VoiceProfileDraft[]>(() => toDrafts(validVoiceProfiles(p)));
  const [error, setError] = useState("");
  const dirty = useRef(false);
  const lastProjectId = useRef(p.id);

  // Gemini 回填/外部更新后同步；用户正在编辑时不覆盖，换项目必同步。
  useEffect(() => {
    if (lastProjectId.current !== p.id) {
      lastProjectId.current = p.id;
      dirty.current = false;
    }
    if (!dirty.current) setDrafts(toDrafts(validVoiceProfiles(p)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id, p.voiceProfiles]);

  const save = useMutation({
    mutationFn: () =>
      api.saveVoiceProfiles({
        projectId: p.id,
        profiles: drafts
          .map((d) => ({
            name: d.name.trim(),
            gender: d.gender.trim(),
            ageRange: d.ageRange.trim(),
            timbre: d.timbre.trim(),
            accent: d.accent.trim(),
            pace: d.pace.trim(),
            toneHabit: d.toneHabit.trim(),
            signature: d.signature.trim(),
          }))
          .filter((d) => d.name),
      }),
    onSuccess: (r) => {
      dirty.current = false;
      props.onChanged();
      props.setNotice(
        `固定声音锁已保存（${r.count} 个人物档案）：每段豆包生成包会原样带上本段出场人物的声音锁全文，同一人物每段一字不差。`,
      );
    },
    onError: (e) => setError(`保存失败：${String(e)}`),
  });

  const characterNames = projectCharacterNames(p);
  const missingNames = characterNames.filter(
    (name) =>
      !drafts.some(
        (d) =>
          normalizeVoiceName(d.name) === name ||
          (normalizeVoiceName(d.name).length >= 2 &&
            (normalizeVoiceName(d.name).includes(name) || name.includes(normalizeVoiceName(d.name)))),
      ),
  );

  const updateDraft = (idx: number, patch: Partial<VoiceProfileDraft>) => {
    dirty.current = true;
    setDrafts((prev) => prev.map((d, i) => (i === idx ? { ...d, ...patch } : d)));
  };

  return (
    <div>
      <p className="text-sm text-[var(--dim)]">
        只针对你上传/从人物图库选定的人物建档案，拆解里没上传过的人物不会出现在这里。声音不取自原视频人物：每人一份固定声音档案（性别、年龄段、音色、口音、语速、语气习惯、标志性说话方式），
        根据你上传人物图的外貌、性别、年龄、身份、气质自行匹配设计，一键拆解时 Gemini 会按人物形象给每人定好并自动填到这里，你也可以自己改。
        每段复制豆包生成包时，会原样带上本段出场人物的声音锁全文——同一人物每段一字不差、全程锁定不变，
        明确要求全程同一音色、禁止换声/变调/换口音，不同人物声音明显区分（男女老少分开），
        防止不同段分镜生成的音色不一样。你上传的人物里还没建档案的，点下面「按人物形象自动建档案」会按人物图形象先匹配一份默认声音，你再改细节、保存；生成包也会先按同一份默认声音锁带上（同一人物每段一致）。
      </p>

      {missingNames.length > 0 && (
        <p className="mt-3 text-sm" style={{ color: "var(--amber)" }}>
          你上传/选定的人物里还有没建声音档案的：{missingNames.join("、")}。点下面「按人物形象自动建档案」会按人物图形象先匹配一份默认声音（不取原视频人物声音），你再改细节、保存。
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={missingNames.length === 0}
          onClick={() => {
            dirty.current = true;
            setDrafts((prev) => [
              ...prev,
              ...missingNames.map((name) => defaultVoiceProfileFor(name)),
            ]);
            props.setNotice(
              `已按人物形象补上 ${missingNames.length} 份声音档案（按形象匹配的默认值，不取原视频人物声音）：核对性别、年龄段、音色、口音后点「保存声音锁」。`,
            );
          }}
          className="rounded-lg border border-[var(--accent)] px-4 py-2 font-semibold text-[var(--accent)] disabled:opacity-50"
        >
          按人物形象自动建档案{missingNames.length > 0 ? `（缺 ${missingNames.length} 人）` : ""}
        </button>
        <button
          type="button"
          disabled={save.isPending}
          onClick={() => {
            setError("");
            if (drafts.some((d) => !d.name.trim() && VOICE_PROFILE_FIELDS.some((f) => d[f.key].trim()))) {
              setError("有档案没填人物名：填上人物名再保存，或删掉那份空档案。");
              return;
            }
            save.mutate();
          }}
          className="rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-50"
        >
          {save.isPending ? "保存中…" : "保存声音锁"}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-sm" style={{ color: "var(--danger)" }}>
          {error}
        </p>
      )}

      {drafts.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          还没有声音档案。先在第01步资产图库上传或选好人物，再点「按人物形象自动建档案」按你的人物图形象匹配声音；
          建好保存后，每段生成包自动带声音锁。
        </p>
      ) : (
        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          {drafts.map((d, idx) => (
            <div
              key={idx}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface2)] p-3"
            >
              <div className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <label htmlFor={`voice-name-${p.id}-${idx}`} className={labelCls}>
                    人物（你上传/选定的人物图）
                  </label>
                  <input
                    {...FIELDS.saveVoiceProfiles.profiles.name}
                    id={`voice-name-${p.id}-${idx}`}
                    className={inputCls}
                    value={d.name}
                    readOnly
                  />
                </div>
                <button
                  type="button"
                  aria-label={`删除${d.name.trim() || "这份"}声音档案`}
                  onClick={() => {
                    dirty.current = true;
                    setDrafts((prev) => prev.filter((_, i) => i !== idx));
                  }}
                  className="shrink-0 rounded-lg border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
                >
                  删除档案
                </button>
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {VOICE_PROFILE_FIELDS.map((f) => (
                  <div key={f.key} className={f.key === "timbre" || f.key === "signature" ? "sm:col-span-2" : ""}>
                    <label htmlFor={`voice-${f.key}-${p.id}-${idx}`} className={labelCls}>
                      {f.label}
                    </label>
                    <input
                      {...FIELDS.saveVoiceProfiles.profiles[f.key]}
                      id={`voice-${f.key}-${p.id}-${idx}`}
                      className={inputCls}
                      placeholder={f.placeholder}
                      value={d[f.key]}
                      onChange={(e) => updateDraft(idx, { [f.key]: e.target.value })}
                    />
                  </div>
                ))}
              </div>
              {d.name.trim() && (
                <details className="mt-2">
                  <summary className="cursor-pointer text-sm text-[var(--dim)]">
                    预览「{d.name.trim()}」声音锁全文（每段生成包原样带这段）
                  </summary>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                    {voiceLockText(d)}
                  </p>
                </details>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectDetail(props: {
  project: Project;
  today: string;
  accounts: Account[];
  allocations: Map<number, Account>;
  remaining: number;
  openSteps: Record<number, boolean>;
  onToggleStep: (step: number) => void;
  onExpandAllSteps: () => void;
  onCollapseToCurrentStep: () => void;
  openSegmentIds: number[];
  onToggleSegment: (id: number) => void;
  onExpandAllSegments: () => void;
  onCollapseSegments: () => void;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const p = props.project;
  const [title, setTitle] = useState(p.title);
  const [sourceUrl, setSourceUrl] = useState(p.sourceUrl);
  const [product, setProduct] = useState(p.product);
  const [breakdown, setBreakdown] = useState(p.breakdownText);
  const breakdownDirty = useRef(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmResend, setConfirmResend] = useState(false);
  // 步骤区块内的子折叠：默认只展开原视频，其余收起省地方。
  const [infoOpen, setInfoOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(true);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const prompt = useMemo(() => geminiPrompt({ ...p, title, sourceUrl, product }), [p, title, sourceUrl, product]);

  // 产品分析表解析/产品信息保存改了产品名时，同步到顶部输入框。
  useEffect(() => {
    setProduct(p.product);
  }, [p.product]);
  // Gemini 自动回填后同步到文本框；用户正在手动编辑时不覆盖他打的字。
  useEffect(() => {
    if (!breakdownDirty.current) setBreakdown(p.breakdownText);
  }, [p.breakdownText]);
  useEffect(() => {
    setConfirmResend(false);
    if (p.geminiRunStatus === "done") setBreakdownOpen(true);
  }, [p.geminiRunStatus, p.geminiRunAt]);

  const update = useMutation({
    mutationFn: (args: Parameters<typeof api.updateProject>[0]) => api.updateProject(args),
    onSuccess: () => props.onChanged(),
    onError: (e) => props.setNotice(`保存失败：${String(e)}`),
  });
  const sendToGemini = useMutation({
    mutationFn: async (force: boolean) => {
      // 先把标题/链接/产品存好，保证发出去的提示词和项目信息一致。
      await api.updateProject({
        id: p.id,
        title: title.trim(),
        sourceUrl: sourceUrl.trim(),
        product: product.trim(),
      });
      return api.requestGeminiBreakdown({ id: p.id, prompt, force });
    },
    onSuccess: (r) => {
      props.onChanged();
      props.setNotice(
        r.ok
          ? (() => {
              const sel = geminiAttachmentSelection(p);
              const n = (kind: AssetKind) =>
                sel.images.filter((a) => a.kind === kind).length;
              const parts = [
                "原视频文件",
                ...(n("character") ? [`人物图${n("character")}张`] : []),
                ...(n("scene") ? [`场景图${n("scene")}张`] : []),
                ...(n("product") ? [`产品图${n("product")}张`] : []),
                ...(p.productInfo.file ? ["产品详细分析表"] : []),
              ];
              return `已发给 Gemini：正在你的 Gemini 里新开对话、切到「任务」模式拆解，${parts.join("、")}已随提示词一起发过去，要求按你的人物、场景和产品匹配复刻、台词重写，回复会自动填回下面，不用手动复制。${r.droppedAssetNames.length > 0 ? `附件超限没带上的：${r.droppedAssetNames.join("、")}。` : ""}`;
            })()
          : `没能发出去：${r.error}`,
      );
    },
    onError: (e) => props.setNotice(`发送失败：${String(e)}`),
  });
  const geminiRunning = p.geminiRunStatus === "running";
  // Gemini 读不了爆款链接：没有上传的原视频文件就不许一键发送。
  const hasSourceVideo = Boolean(p.sourceVideo);
  // Gemini 官方单次最多 10 个附件：原视频 + 产品分析表（如有）先占位，
  // 参考图按人物图 > 产品图 > 场景图优先级带，超限的不带并提示（不拦发送）。
  const hasAnalysisFile = Boolean(p.productInfo.file);
  const attachmentSelection = geminiAttachmentSelection(p);
  const droppedAssets = attachmentSelection.dropped;
  const needsResendConfirm =
    geminiRunning || Boolean(p.breakdownText.trim()) || p.geminiRunStatus === "done";
  const remove = useMutation({
    mutationFn: () => api.deleteProject({ id: p.id }),
    onSuccess: () => {
      props.onChanged();
      props.setNotice(`项目「${p.title}」已删除。`);
    },
    onError: (e) => props.setNotice(`删除失败：${String(e)}`),
  });

  const complianceDone = COMPLIANCE_ITEMS.filter((i) => p.compliance.includes(i.key)).length;
  const generatedCount = p.segments.filter((s) => s.genStatus === "generated").length;
  const characterCount = p.assets.filter((a) => a.kind === "character").length;
  const sceneCount = p.assets.filter((a) => a.kind === "scene").length;
  const productImgCount = p.assets.filter((a) => a.kind === "product").length;
  const voiceProfileCount = validVoiceProfiles(p).length;
  const voiceMissingCount = Math.max(0, projectCharacterNames(p).length - voiceProfileCount);
  const statusLabel = PROJECT_STATUS.find((x) => x.key === p.status)?.label ?? p.status;

  return (
    <section
      id="project-detail"
      aria-label={`项目详情 ${p.title}`}
      className="mt-6 scroll-mt-28 sm:scroll-mt-36"
    >
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-xl font-bold">{p.title}</h2>
          <p className="mt-0.5 text-sm text-[var(--dim)]">
            {statusLabel} · <span className="mono">{formatDuration(p.totalSeconds)}</span> ·{" "}
            {p.segments.length}段 · 已生成 {generatedCount}/{p.segments.length}
            {geminiRunning ? <span style={{ color: "var(--amber)" }}> · Gemini拆解中…</span> : ""}
          </p>
        </div>
        <div className="flex shrink-0 gap-2 text-sm">
          <button
            type="button"
            onClick={props.onExpandAllSteps}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
          >
            全部展开
          </button>
          <button
            type="button"
            onClick={props.onCollapseToCurrentStep}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
          >
            只看当前步
          </button>
        </div>
      </div>

      <CollapsibleSection
        id="step-1-source"
        step={1}
        badge="01"
        title="爆款原视频"
        summary={
          p.sourceVideo
            ? `原视频已上传 · 资产图 ${p.assets.length} 个（人物${characterCount}/场景${sceneCount}/产品${productImgCount}）${hasProductInfo(p) ? " · 产品分析表已就绪" : " · 待上传产品分析表"}`
            : "还没上传原视频文件，先传进来才能一键拆解"
        }
        open={Boolean(props.openSteps[1])}
        onToggle={() => props.onToggleStep(1)}
        className="mt-3"
      >
        <CollapsibleSection
          id={`project-info-${p.id}`}
          title="项目信息与状态"
          summary={`${p.product || "未填目标产品"} · ${statusLabel} · ${formatDuration(p.totalSeconds)} · ${segmentPlanLabel(p.totalSeconds)}`}
          open={infoOpen}
          onToggle={() => setInfoOpen((v) => !v)}
        >
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="项目状态">
          {PROJECT_STATUS.map((s, i) => {
            const currentIdx = PROJECT_STATUS.findIndex((x) => x.key === p.status);
            const active = s.key === p.status;
            return (
              <button
                key={s.key}
                type="button"
                aria-pressed={active}
                aria-label={`把项目状态设为${s.label}`}
                onClick={() => update.mutate({ id: p.id, status: s.key })}
                className="rounded-full border px-3 py-1.5 text-sm"
                style={
                  active
                    ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 700 }
                    : i < currentIdx
                      ? { borderColor: "var(--border)", color: "var(--ok)" }
                      : { borderColor: "var(--border)", color: "var(--dim)" }
                }
              >
                {i < currentIdx ? "✓ " : ""}
                {s.label}
              </button>
            );
          })}
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="pd-title" className={labelCls}>项目标题</label>
            <input {...FIELDS.updateProject.title} id="pd-title" className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div>
            <label htmlFor="pd-product" className={labelCls}>目标产品</label>
            <input {...FIELDS.updateProject.product} id="pd-product" className={inputCls} value={product} onChange={(e) => setProduct(e.target.value)} />
          </div>
          <div>
            <label htmlFor="pd-url" className={labelCls}>爆款视频链接</label>
            <input {...FIELDS.updateProject.sourceUrl} id="pd-url" className={inputCls} value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={update.isPending || !title.trim()}
            onClick={() =>
              update.mutate(
                { id: p.id, title: title.trim(), sourceUrl: sourceUrl.trim(), product: product.trim() },
                { onSuccess: () => props.setNotice("项目信息已保存，Gemini提示词已按新信息更新。") },
              )
            }
            className="rounded-lg border border-[var(--accent)] px-4 py-2 font-semibold text-[var(--accent)] disabled:opacity-50"
          >
            保存项目信息
          </button>
          {p.sourceUrl.trim() && (
            <a
              href={p.sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-[var(--border)] px-4 py-2 text-[var(--dim)]"
              style={{ minHeight: "2.25rem", display: "inline-flex", alignItems: "center" }}
            >
              打开原视频 ↗
            </a>
          )}
          <span className="mono text-sm text-[var(--dim)]">
            {p.totalSeconds >= 60
              ? `${p.totalSeconds}秒（${formatDuration(p.totalSeconds)}）`
              : `${p.totalSeconds}秒`}{" "}
            · {segmentPlanLabel(p.totalSeconds)}
          </span>
        </div>
        </CollapsibleSection>

        <CollapsibleSection
          id={`source-video-${p.id}`}
          title="要复刻的原视频"
          summary={
            p.sourceVideo
              ? `已上传「${p.sourceVideo.fileName}」（${formatBytes(p.sourceVideo.sizeBytes)}）`
              : p.sourceUrl.trim()
                ? "只有链接，Gemini 读不了，必须上传视频文件"
                : "待上传视频文件（最大2GB）"
          }
          open={sourceOpen}
          onToggle={() => setSourceOpen((v) => !v)}
          className="mt-3"
        >
          <SourceVideoPanel
            project={p}
            open={sourceOpen && Boolean(props.openSteps[1])}
            onChanged={props.onChanged}
            setNotice={props.setNotice}
          />
        </CollapsibleSection>

        <CollapsibleSection
          id={`assets-${p.id}`}
          title="资产图库"
          summary={`人物${characterCount} · 场景${sceneCount} · 产品图${productImgCount}${p.productInfo.file ? " · 产品分析表已上传" : hasProductInfo(p) ? " · 产品卖点已填" : " · 待上传产品分析表"}`}
          open={assetsOpen}
          onToggle={() => setAssetsOpen((v) => !v)}
          className="mt-3"
        >
          <AssetsPanel project={p} onChanged={props.onChanged} setNotice={props.setNotice} />
        </CollapsibleSection>

        <CollapsibleSection
          id={`voice-lock-${p.id}`}
          title="固定声音锁"
          summary={
            characterCount === 0
              ? "先在资产图库选好人物，再按人物形象建声音档案"
              : `${voiceProfileCount} 个人物档案${voiceMissingCount > 0 ? ` · 还缺 ${voiceMissingCount} 人没建` : " · 已齐，每段生成包原样带上"}`
          }
          open={voiceOpen}
          onToggle={() => setVoiceOpen((v) => !v)}
          className="mt-3"
        >
          <VoiceLockPanel project={p} onChanged={props.onChanged} setNotice={props.setNotice} />
        </CollapsibleSection>
      </CollapsibleSection>

      <CollapsibleSection
        id="step-2-gemini"
        step={2}
        badge="02"
        title="Gemini拆解"
        summary={
          geminiRunning
            ? "已发给 Gemini，正在任务模式里拆解，回复会自动填回来"
            : p.geminiRunStatus === "failed"
              ? "上次没发成，点开处理后再发一次"
              : p.breakdownText.trim()
                ? "拆解结果已回填，点开可查看或重新拆解"
                : hasSourceVideo
                  ? "原视频已就绪，点开一键发给 Gemini 拆解"
                  : "先在第01步上传原视频文件，再回来一键拆解"
        }
        open={Boolean(props.openSteps[2])}
        onToggle={() => props.onToggleStep(2)}
        className="mt-3"
      >
        <p className="text-sm text-[var(--dim)]">
          点下面按钮，Muse 会打开你的 Gemini、新开一个对话，先切到输入框下方的「任务」模式（不是普通「对话」模式），再把原视频文件、你上传/从人物图库选的人物图、场景图、产品图、产品详细分析表文件（如有）和这段拆解提示词一起发过去。Gemini
          读不了爆款链接，所以必须先上传原视频文件；提示词会要求它用你的人物替换原视频人物（关系和出场顺序一一对应）、用你的场景替换原场景、产品按分析表的卖点和价格机制植入，台词按新人物身份关系、年龄口吻和你的产品重新匹配改写，并根据你上传人物图的外貌、性别、年龄、身份、气质，为每个替换人物自行匹配设计一份固定声音锁档案（性别、年龄段、音色、口音、语速、语气习惯、标志性说话方式，全程锁定不变、男女老少声音分开；不取原视频人物的声音、不分析继承原人物音色），保留钩子结构和节奏，不照搬原视频人物台词和原产品卖点。拆完后回复会自动填到下面的「拆解结果」，每段的生成提示词和台词也会顺手分发到各段，全程不用手动复制。
        </p>

        {geminiRunning && (
          <p
            role="status"
            className="mt-3 flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm"
            style={{ borderColor: "var(--amber)", color: "var(--amber)" }}
          >
            <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--amber)]" />
            <span>
              已发给 Gemini，正在「任务」模式里拆解{formatRunTime(p.geminiRunAt) ? `（${formatRunTime(p.geminiRunAt)} 发出）` : ""}，一般要几分钟。
              这期间不用复制粘贴，也不用守着页面，回复会自动填回来。
            </span>
          </p>
        )}
        {p.geminiRunStatus === "done" && (
          <p
            role="status"
            className="mt-3 rounded-lg border px-3 py-2.5 text-sm"
            style={{ borderColor: "var(--ok)", color: "var(--ok)" }}
          >
            Gemini 已回复并自动填回下面的拆解结果{formatRunTime(p.geminiRunAt) ? `（${formatRunTime(p.geminiRunAt)}）` : ""}。
            {p.geminiRunNote ? ` ${p.geminiRunNote}` : ""}
            {p.geminiConversationUrl && (
              <>
                {" "}
                <a
                  href={p.geminiConversationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  打开 Gemini 那个对话 ↗
                </a>
              </>
            )}
          </p>
        )}
        {p.geminiRunStatus === "failed" && (
          <p
            role="alert"
            className="mt-3 rounded-lg border px-3 py-2.5 text-sm"
            style={{ borderColor: "var(--danger)", color: "var(--danger)" }}
          >
            没发成{p.geminiRunNote ? `：${p.geminiRunNote}` : "。"}处理好后再点一次下面的按钮，或用复制提示词手动发。
          </p>
        )}
        {!hasSourceVideo && (
          <p
            role="alert"
            className="mt-3 rounded-lg border px-3 py-2.5 text-sm"
            style={{ borderColor: "var(--amber)", color: "var(--amber)" }}
          >
            还没上传原视频文件，先上传再一键拆解：Gemini 读不了爆款链接，只发链接它看不到视频。
            {sourceUrl.trim()
              ? "上面填的链接留着自己对照即可，不能代替视频文件。"
              : ""}
            在第01步「要复刻的原视频」里上传视频文件后，下面的按钮就能点了。
          </p>
        )}
        {hasSourceVideo && !hasProductInfo(p) && (
          <p className="mt-3 text-sm" style={{ color: "var(--amber)" }}>
            还没上传产品详细分析表、也没填卖点价格机制，Gemini 改写时容易照搬原视频产品的卖点价格。
            建议先在第01步资产图库的产品区上传分析表（或手动填好卖点、价格、价格机制）再发。
          </p>
        )}
        {hasSourceVideo && hasProductInfo(p) && (
          <p className="mt-3 text-sm" style={{ color: "var(--ok)" }}>
            产品信息已就绪{p.productInfo.file ? `（分析表「${p.productInfo.file.fileName}」会随拆解一起发给 Gemini）` : ""}：
            拆解提示词已带上本产品卖点与价格机制，换产品时重新上传分析表即可切换。
          </p>
        )}
        <p className="mt-3 text-sm text-[var(--dim)]">
          本次发给 Gemini 的附件（共 {attachmentSelection.totalCount}/
          {GEMINI_MAX_ATTACHMENTS} 个）：原视频
          {hasAnalysisFile ? " + 产品详细分析表" : ""}
          {attachmentSelection.images.length > 0
            ? ` + ${attachmentSelection.images
                .map((a, i) => `图${i + 1}${assetKindLabel(a.kind)}「${assetDisplayName(a)}」`)
                .join("、")}`
            : "（还没选人物/场景/产品图，Gemini 只能按文字描述改写，建议先在第01步资产图库选好人物和场景再发）"}
          {attachmentSelection.files.length > 0
            ? ` + 资产文件 ${attachmentSelection.files.map((a) => `「${a.fileName}」`).join("、")}`
            : ""}
          。提示词里的图号与这个附件顺序一致。
        </p>
        {droppedAssets.length > 0 && (
          <p
            role="alert"
            className="mt-3 rounded-lg border px-3 py-2.5 text-sm"
            style={{ borderColor: "var(--amber)", color: "var(--amber)" }}
          >
            参考图太多了，Gemini 单次最多 {GEMINI_MAX_ATTACHMENTS} 个附件：已优先带原视频、人物图、产品图
            {hasAnalysisFile ? "和产品详细分析表" : ""}，下面 {droppedAssets.length}{" "}
            个这次不带、Gemini 看不到：
            {droppedAssets
              .map((a) => `${assetKindLabel(a.kind)}「${a.fileName}」`)
              .join("、")}
            。提示词里已写明没带上的不要引用；想带上它们，先删减资产图库里不用的参考图再发。
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          {confirmResend ? (
            <>
              <button
                type="button"
                disabled={sendToGemini.isPending || !hasSourceVideo || !title.trim()}
                onClick={() => sendToGemini.mutate(true)}
                className="rounded-lg bg-[var(--accent)] px-5 py-2.5 font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                {sendToGemini.isPending ? "正在发送…" : "确认重新发给 Gemini"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmResend(false)}
                className="rounded-lg border border-[var(--border)] px-4 py-2.5 text-[var(--dim)]"
              >
                先不发
              </button>
              <span className="text-sm text-[var(--dim)]">
                {geminiRunning
                  ? "上一次还在等 Gemini 回复，重新发会再开一个新对话并切到「任务」模式，两边回复谁后到谁覆盖。"
                  : "会新开一个 Gemini 对话、切到「任务」模式重新拆，回复会覆盖现有的拆解结果。"}
              </span>
            </>
          ) : (
            <button
              type="button"
              disabled={sendToGemini.isPending || !hasSourceVideo || !title.trim()}
              onClick={() => {
                if (needsResendConfirm) setConfirmResend(true);
                else sendToGemini.mutate(false);
              }}
              className="rounded-lg bg-[var(--accent)] px-5 py-2.5 font-semibold text-[var(--on-accent)] disabled:opacity-50"
            >
              {sendToGemini.isPending
                ? "正在发送…"
                : geminiRunning
                  ? "重新发给 Gemini"
                  : p.geminiRunStatus === "failed"
                    ? "再试一次：一键发给 Gemini 拆解"
                    : "一键发给 Gemini 拆解"}
            </button>
          )}
          <CopyButton text={prompt} label="复制提示词（手动发备用：切「任务」模式并附原视频）" setNotice={props.setNotice} />
        </div>

        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-[var(--dim)]">
            查看将要发给 Gemini 的提示词全文
          </summary>
          <label htmlFor="gemini-prompt" className="sr-only">Gemini拆解提示词全文</label>
          <textarea
            id="gemini-prompt"
            {...FIELDS.requestGeminiBreakdown.prompt}
            readOnly
            rows={10}
            className={`${inputCls} mt-2 text-sm leading-relaxed`}
            value={prompt}
          />
        </details>

        <CollapsibleSection
          id={`breakdown-${p.id}`}
          title="拆解结果（九栏分镜表，自动回填）"
          summary={
            breakdown.trim()
              ? `已回填 ${breakdown.trim().length} 字，点开查看或修改`
              : geminiRunning
                ? "Gemini 拆解中，回复后会自动填到这里"
                : "还没拆解，点上面一键发送后自动填到这里"
          }
          open={breakdownOpen}
          onToggle={() => setBreakdownOpen((v) => !v)}
          className="mt-4"
        >
        <p className="text-sm text-[var(--dim)]">
          Gemini 回复后会自动填到这里，也可以自己粘贴修改后保存；每段的生成提示词和台词会自动分发到第03步各段，对不上的段再手动补。
        </p>
        <label htmlFor="breakdown-text" className="sr-only">Gemini拆解结果回填</label>
        <textarea
          id="breakdown-text"
          {...FIELDS.updateProject.breakdownText}
          rows={8}
          placeholder="点「一键发给 Gemini 拆解」后，Gemini 的回复会自动填到这里；也可以自己粘贴拆解结果（钩子分析、九栏分镜表、每段提示词…）"
          className={`${inputCls} mt-3 text-sm leading-relaxed`}
          value={breakdown}
          onChange={(e) => {
            breakdownDirty.current = true;
            setBreakdown(e.target.value);
          }}
        />
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={update.isPending}
            onClick={() =>
              update.mutate(
                {
                  id: p.id,
                  breakdownText: breakdown,
                  status: p.status === "pending_breakdown" && breakdown.trim() ? "broken_down" : p.status,
                },
                {
                  onSuccess: () => {
                    breakdownDirty.current = false;
                    props.setNotice("拆解结果已保存，项目状态更新为「已拆解」。");
                  },
                },
              )
            }
            className="rounded-lg bg-[var(--accent)] px-4 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-50"
          >
            保存拆解结果
          </button>
          {breakdown.trim() && (
            <CopyButton text={breakdown} label="复制拆解结果" setNotice={props.setNotice} />
          )}
        </div>
        </CollapsibleSection>
      </CollapsibleSection>

      <CollapsibleSection
        id="step-3-segments"
        step={3}
        badge="03·04"
        title="分段分镜 · 豆包逐段生成"
        summary={`共 ${p.segments.length} 段 · 已生成 ${generatedCount}/${p.segments.length} · 豆包全池今日剩余 ${props.remaining} 条${props.remaining <= 0 && props.accounts.length > 0 ? "，今日额度已用完，明天再生成" : ""}`}
        open={Boolean(props.openSteps[3])}
        onToggle={() => props.onToggleStep(3)}
        accent="var(--amber)"
        className="mt-3"
      >
        <p className="text-sm text-[var(--dim)]">
          每段复制「豆包生成包」（提示词已按九栏分镜表逐镜拼装详情，参考图按本段出场人物/场景/产品自动选好并写清资产图补充说明，本段出场人物的固定声音锁全文原样带上、同一人物每段一字不差；有产品段落带本产品卖点植入与价格机制台词，数字以分析表为准），到豆包画布选 Seedance 2.0 mini、按本段时长（最长15秒）、9:16，上传生成包里列的参考图后粘贴生成；账号不用自己选，每段已自动分配一个今日还有额度的账号（用完自动切换下一个），点「已提交」自动扣该账号额度（全池剩余 {props.remaining} 条{props.remaining <= 0 && props.accounts.length > 0 ? "，今日额度已用完，明天再生成" : ""}）。每段单独可折叠，默认只展开第一段待生成的。
        </p>
        <div className="mt-3 flex gap-2 text-sm">
          <button
            type="button"
            onClick={props.onExpandAllSegments}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
          >
            展开全部段
          </button>
          <button
            type="button"
            onClick={props.onCollapseSegments}
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
          >
            只展开待生成段
          </button>
        </div>
        <div className="mt-3 grid items-start gap-3 lg:grid-cols-2">
          {p.segments.map((s) => {
            const range = segmentRange(p.totalSeconds, s.idx);
            const allocated = props.allocations.get(s.id);
            return (
              <CollapsibleSection
                key={s.id}
                id={`segment-${s.id}`}
                title={`第${s.idx}段（${range.start}-${range.end}秒）`}
                summary={`${GEN_STATUS[s.genStatus].label} · ${segmentHasProduct(p, s) ? "有产品" : "无产品"} · ${s.prompt.trim() ? "提示词已备" : "提示词待填"}${allocated ? ` · 自动分配「${allocated.nickname}」` : ""}`}
                open={props.openSegmentIds.includes(s.id)}
                onToggle={() => props.onToggleSegment(s.id)}
                accent="var(--amber)"
              >
                <SegmentCard
                  project={p}
                  segment={s}
                  today={props.today}
                  accounts={props.accounts}
                  allocatedAccount={allocated ?? null}
                  remaining={props.remaining}
                  onChanged={props.onChanged}
                  setNotice={props.setNotice}
                />
              </CollapsibleSection>
            );
          })}
        </div>
      </CollapsibleSection>

      <CollapsibleSection
        id="step-5-publish"
        step={5}
        badge="05"
        title="剪辑发布 · 合规检查清单"
        summary={`合规已勾 ${complianceDone}/${COMPLIANCE_ITEMS.length} · 已生成 ${generatedCount}/${p.segments.length} 段${complianceDone === COMPLIANCE_ITEMS.length ? " · 全过，可以剪辑发布" : ""}`}
        open={Boolean(props.openSteps[5])}
        onToggle={() => props.onToggleStep(5)}
        accent="var(--ok)"
        className="mt-3"
      >
        <p className="text-sm text-[var(--dim)]">各段生成下载回来后拼段加字幕；发布/投流前逐项核对台词、画面和价格，全部勾完再发布，发布后把项目状态点到「已完成」（在第01步项目信息里）。</p>
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {COMPLIANCE_ITEMS.map((item) => {
            const checked = p.compliance.includes(item.key);
            return (
              <li key={item.key}>
                <label
                  className="flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5"
                  style={{ borderColor: checked ? "var(--ok)" : "var(--border)" }}
                >
                  <input
                    type="checkbox"
                    className="mt-1 h-5 w-5 shrink-0 accent-[#4ade80]"
                    checked={checked}
                    aria-label={`合规项：${item.label}`}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...p.compliance, item.key]
                        : p.compliance.filter((k) => k !== item.key);
                      update.mutate({ id: p.id, compliance: next });
                    }}
                  />
                  <span>
                    <span className="block font-medium" style={checked ? { color: "var(--ok)" } : undefined}>
                      {item.label}
                    </span>
                    <span className="block text-xs text-[var(--dim)]">{item.hint}</span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        {complianceDone === COMPLIANCE_ITEMS.length && (
          <p className="mt-3 text-sm" style={{ color: "var(--ok)" }}>
            合规清单全过，可以剪辑发布了。发布后把项目状态点到「已完成」。
          </p>
        )}
      </CollapsibleSection>

      <div className="mt-6 flex justify-end">
        {confirmDelete ? (
          <span className="flex items-center gap-2 text-sm">
            <span className="text-[var(--danger)]">确定删除这个项目和全部分段？</span>
            <button
              type="button"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
              className="rounded-lg bg-[var(--danger)] px-3 py-1.5 font-semibold text-[#2b0202] disabled:opacity-50"
            >
              确认删除
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-[var(--dim)]"
            >
              不删了
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="text-sm text-[var(--dim)] underline underline-offset-4"
          >
            删除这个项目
          </button>
        )}
      </div>
    </section>
  );
}

function SegmentCard(props: {
  project: Project;
  segment: Segment;
  today: string;
  accounts: Account[];
  allocatedAccount: Account | null;
  remaining: number;
  onChanged: () => void;
  setNotice: (s: string) => void;
}) {
  const s = props.segment;
  const [prompt, setPrompt] = useState(s.prompt);
  const [dialogue, setDialogue] = useState(s.dialogue);
  // 资产图补充说明按本段分镜/提示词自动生成（需要哪些人物参考图、场景图、
  // 有没有产品），不用用户自己想；用户改过就以用户版为准，可恢复自动。
  const [assets, setAssets] = useState(() =>
    isAutoAssetNote(s.assets) ? autoAssetNote(props.project, s) : s.assets,
  );
  const assetsDirty = useRef(!isAutoAssetNote(s.assets));
  const autoNote = autoAssetNote(props.project, { ...s, prompt, dialogue });
  useEffect(() => {
    if (!assetsDirty.current) setAssets(autoNote);
  }, [autoNote]);
  const pack = doubaoPack(props.project, { ...s, prompt, dialogue, assets });
  const shotCount = parseSegmentShots(props.project.breakdownText, s.idx).length;
  const hasProduct = segmentHasProduct(props.project, s);
  const setProduct = useMutation({
    mutationFn: (productPresence: Segment["productPresence"]) =>
      api.setSegmentProductPresence({ id: s.id, productPresence }),
    onSuccess: (_res, productPresence) => {
      props.onChanged();
      props.setNotice(
        productPresence === "yes"
          ? `第${s.idx}段已标注有产品：生成包会带产品图，并把产品外观、出现时机、拿法、拍法、卖点植入和价格机制台词写进提示词，资产图补充说明已自动更新。`
          : productPresence === "no"
            ? `第${s.idx}段已标注无产品：生成包不带产品图，提示词会明确禁止出现产品、卖点和价格，资产图补充说明已自动更新。`
            : `第${s.idx}段恢复自动判断是否出现产品（当前判断：${hasProduct ? "有产品" : "无产品"}）。`,
      );
    },
    onError: (e) => props.setNotice(`产品标注失败：${String(e)}`),
  });
  // 账号默认自动分配（按队列顺序分今日剩余名额，用完自动切换下一个），
  // 下拉只作手动改选；手动选的账号额度用完后也自动切回自动分配。
  const [manualAccountId, setManualAccountId] = useState<number | null>(null);
  const manualAccount =
    manualAccountId !== null
      ? (props.accounts.find((a) => a.id === manualAccountId) ?? null)
      : null;
  const allocatedAccount = props.allocatedAccount;
  const chosenAccount =
    manualAccount && manualAccount.remaining > 0
      ? manualAccount
      : allocatedAccount;
  const chosenAccountId = chosenAccount?.id ?? null;
  const quotaExhausted = props.accounts.length > 0 && props.remaining <= 0;
  const needsQuota =
    s.genStatus === "pending" || s.genStatus === "failed";

  const setRefs = useMutation({
    mutationFn: (assetIds: number[] | null) =>
      api.setSegmentAssetRefs({ id: s.id, assetIds }),
    onSuccess: () => props.onChanged(),
    onError: (e) => props.setNotice(`参考图设置失败：${String(e)}`),
  });
  const refAssets = segmentEffectiveRefs(props.project, { ...s, prompt, dialogue });
  const refIds = new Set(refAssets.map((a) => a.id));

  const save = useMutation({
    mutationFn: () => api.updateSegment({ id: s.id, prompt, dialogue, assets }),
    onSuccess: () => {
      props.onChanged();
      props.setNotice(`第${s.idx}段已保存。`);
    },
    onError: (e) => props.setNotice(`第${s.idx}段保存失败：${String(e)}`),
  });
  const setStatus = useMutation({
    mutationFn: (status: GenStatus) =>
      api.setSegmentStatus({
        id: s.id,
        status,
        today: props.today,
        ...(chosenAccountId ? { accountId: chosenAccountId } : {}),
      }),
    onSuccess: (res, status) => {
      props.onChanged();
      props.setNotice(
        status === "submitted"
          ? res.consumed
            ? `第${s.idx}段已提交豆包生成，已扣账号「${res.accountNickname || chosenAccount?.nickname || ""}」今日额度1条${res.switched ? "（原账号额度已用完，已自动切换到这个账号）" : ""}，后续段落的账号分配已自动更新。`
            : `第${s.idx}段状态已更新。`
          : status === "generated"
            ? res.consumed
              ? `第${s.idx}段已生成，已扣账号「${res.accountNickname || chosenAccount?.nickname || ""}」今日额度1条${res.switched ? "（原账号额度已用完，已自动切换）" : ""}，下载回来等剪辑拼接。`
              : `第${s.idx}段已生成，下载回来等剪辑拼接。`
            : status === "failed"
              ? `第${s.idx}段标记失败重做，改完提示词重新提交（再扣1条额度）。`
              : `第${s.idx}段已重置为待生成。`,
      );
    },
    onError: (e) => props.setNotice(`状态更新失败：${String(e)}`),
  });

  const { start, end, dur } = segmentRange(props.project.totalSeconds, s.idx);
  const statusMeta = GEN_STATUS[s.genStatus];
  return (
    <article aria-label={`第${s.idx}段`}>
      <div className="flex items-center justify-between gap-2">
        <span className="mono text-sm text-[var(--dim)]">
          成片 {start}-{end}秒{dur < SEG_MAX_SECONDS ? ` · 本段${dur}秒` : ""}
        </span>
        <span
          className="rounded-full border px-2 py-0.5 text-xs font-semibold"
          style={{ borderColor: statusMeta.color, color: statusMeta.color }}
        >
          {statusMeta.label}
        </span>
      </div>

      <div className="mt-3">
        <span className={labelCls}>
          本段是否出现产品（当前：{hasProduct ? "有产品" : "无产品"}
          {s.productPresence === "auto" ? "，自动判断" : "，已手动标注"}）
        </span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={`第${s.idx}段是否出现产品`}>
          {(
            [
              { key: "auto", label: `自动判断（${hasProduct ? "有" : "无"}）` },
              { key: "yes", label: "有产品" },
              { key: "no", label: "无产品" },
            ] as { key: Segment["productPresence"]; label: string }[]
          ).map((opt) => {
            const active = s.productPresence === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                disabled={setProduct.isPending}
                aria-pressed={active}
                aria-label={`第${s.idx}段产品标注：${opt.label}`}
                onClick={() => setProduct.mutate(opt.key)}
                className="rounded-full border px-3 py-1.5 text-sm disabled:opacity-50"
                style={
                  active
                    ? { borderColor: "var(--amber)", color: "var(--amber)", fontWeight: 600 }
                    : { borderColor: "var(--border)", color: "var(--dim)" }
                }
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          {hasProduct
            ? "有产品：复制生成包会带产品图，提示词写清产品外观包装、出现时机、人物怎么拿/用、镜头怎么拍，并带本产品卖点植入与价格机制台词（数字以分析表为准）。"
            : "无产品：复制生成包不带产品图，提示词明确禁止出现产品、包装、卖点和价格，只演剧情。"}
        </p>
      </div>

      <div className="mt-3">
        <label htmlFor={`seg-${s.id}-prompt`} className={labelCls}>
          本段详细生成提示词（逐分镜写全九栏详情，不要单条简略概括）
        </label>
        <textarea
          id={`seg-${s.id}-prompt`}
          {...FIELDS.updateSegment.prompt}
          rows={8}
          placeholder="按分镜逐镜写：段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词说话人原话口型情绪、音效与背景音乐、参考图图号与一致性、无字幕无文字无水印…"
          className={`${inputCls} text-sm leading-relaxed`}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          {shotCount > 0
            ? `拆解结果里已识别本段 ${shotCount} 个分镜，复制豆包生成包时会自动按九栏分镜表逐镜拼装详情（起止、景别、运镜、灯光、动作首中尾帧、台词口型、音效、参考图图号），不用只靠上面这条提示词。`
            : "拆解后复制豆包生成包，会按九栏分镜表逐镜拼装详情；手动填时也请逐镜写全，不要只写一句概括。"}
        </p>
      </div>
      <div className="mt-3">
        <label htmlFor={`seg-${s.id}-dialogue`} className={labelCls}>
          本段台词（口语化，字数匹配本段{dur}秒）
        </label>
        <textarea
          id={`seg-${s.id}-dialogue`}
          {...FIELDS.updateSegment.dialogue}
          rows={2}
          placeholder="如：老伴儿你看，这瓶子我天天放床头…（女声，语速正常）"
          className={`${inputCls} text-sm leading-relaxed`}
          value={dialogue}
          onChange={(e) => setDialogue(e.target.value)}
        />
        {(() => {
          const draftSeg = { ...s, prompt, dialogue, assets };
          const entries = segmentVoiceEntries(
            props.project,
            draftSeg,
            segmentEffectiveRefs(props.project, draftSeg),
          );
          if (entries.length === 0) return null;
          const unsaved = entries.filter((e) => !e.saved);
          return (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              本段固定声音锁：{entries.map((e) => e.profile.name.trim()).join("、")}
              ——复制生成包时逐个原样带上声音锁全文，同一人物每段一字不差、禁止换声变调换口音，台词按说话人对应声音锁发声。
              {unsaved.length > 0
                ? `其中 ${unsaved.map((e) => e.speaker).join("、")} 还没建档案，生成包先按人物形象/身份匹配一份默认声音锁（不取原视频人物声音），建议在第01步「固定声音锁」里点「按人物形象自动建档案」建好保存。`
                : ""}
            </p>
          );
        })()}
      </div>
      <div className="mt-3">
        <label htmlFor={`seg-${s.id}-assets`} className={labelCls}>
          资产图补充说明（按本段分镜/提示词自动生成，可改；会附在生成包参考图清单后）
        </label>
        <textarea
          {...FIELDS.updateSegment.assets}
          id={`seg-${s.id}-assets`}
          rows={3}
          className={`${inputCls} text-sm leading-relaxed`}
          value={assets}
          onChange={(e) => {
            assetsDirty.current = true;
            setAssets(e.target.value);
          }}
        />
        <p className="mt-1.5 text-xs text-[var(--dim)]">
          {assetsDirty.current
            ? "你已手动改过这段说明，生成包会用你这版；点「恢复自动生成」可按本段内容重新生成。"
            : "已按本段内容自动写好：出现哪些人物就写需要哪些人物参考图（图号+人物名），场景写场景图，有产品写产品图、没产品明确写不带产品图；改提示词/台词/产品标注后会自动更新。"}
          {assetsDirty.current && (
            <button
              type="button"
              aria-label={`第${s.idx}段资产图补充说明恢复自动生成`}
              onClick={() => {
                assetsDirty.current = false;
                setAssets(autoNote);
              }}
              className="ml-2 font-semibold text-[var(--accent)] underline underline-offset-2"
            >
              恢复自动生成
            </button>
          )}
        </p>
      </div>

      {props.project.assets.length > 0 && (
        <div className="mt-3">
          <span className={labelCls}>
            本段参考图（已按分镜/提示词自动选好需要的人物、场景、产品图，可点选增减；生成包按此标注图1、图2…，资产图补充说明与之保持一致）
          </span>
          <div className="flex flex-wrap gap-1.5">
            {sortedAssets(props.project.assets).map((a) => {
              const picked = refIds.has(a.id);
              const imageIdx = refAssets.filter(isImageAsset).findIndex((x) => x.id === a.id);
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={setRefs.isPending}
                  aria-pressed={picked}
                  aria-label={`第${s.idx}段${picked ? "取消参考" : "参考"}${assetKindLabel(a.kind)} ${a.fileName}`}
                  onClick={() => {
                    const next = picked
                      ? refAssets.filter((x) => x.id !== a.id).map((x) => x.id)
                      : [...refAssets.map((x) => x.id), a.id];
                    setRefs.mutate(next);
                  }}
                  className="flex items-center gap-1.5 rounded-full border py-1 pl-1 pr-2.5 text-xs disabled:opacity-50"
                  style={
                    picked
                      ? { borderColor: "var(--amber)", color: "var(--amber)" }
                      : { borderColor: "var(--border)", color: "var(--dim)", opacity: 0.65 }
                  }
                >
                  {isImageAsset(a) ? (
                    <img
                      src={a.url}
                      alt=""
                      className="h-6 w-6 rounded-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--surface2)] text-[10px]">
                      文件
                    </span>
                  )}
                  <span>
                    {picked && imageIdx >= 0 ? `图${imageIdx + 1} · ` : ""}
                    {assetKindLabel(a.kind)}
                  </span>
                  <span className="max-w-24 truncate">{a.fileName}</span>
                </button>
              );
            })}
            {s.assetRefs !== null && (
              <button
                type="button"
                disabled={setRefs.isPending}
                onClick={() => setRefs.mutate(null)}
                aria-label={`第${s.idx}段恢复按内容自动参考`}
                className="rounded-full border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--dim)] underline underline-offset-2 disabled:opacity-50"
              >
                恢复按内容自动参考
              </button>
            )}
          </div>
          {refAssets.length === 0 && (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              本段当前不参考任何资产图，生成包会注明纯文字生成；点上面任意一张可加回来，或恢复按内容自动参考。
            </p>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={save.isPending}
          onClick={() => save.mutate()}
          className="rounded-lg border border-[var(--accent)] px-3 py-2 text-sm font-semibold text-[var(--accent)] disabled:opacity-50"
        >
          保存本段
        </button>
        <CopyButton
          text={pack}
          label={`复制第${s.idx}段豆包生成包`}
          accent
          setNotice={props.setNotice}
        />
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-sm text-[var(--dim)]">
          预览第{s.idx}段豆包生成包全文
        </summary>
        <label htmlFor={`seg-${s.id}-pack`} className="sr-only">
          第{s.idx}段豆包生成包全文
        </label>
        <textarea
          id={`seg-${s.id}-pack`}
          readOnly
          rows={10}
          className={`${inputCls} mt-2 text-sm leading-relaxed`}
          value={pack}
        />
      </details>

      <div
        id={`segment-gen-${s.id}`}
        className="mt-3 scroll-mt-28 border-t border-[var(--border)] pt-3 sm:scroll-mt-36"
      >
        <label htmlFor={`seg-${s.id}-account`} className={labelCls}>
          本段豆包账号（自动分配，不用手动选）
        </label>
        {props.accounts.length === 0 ? (
          <p className="text-sm text-[var(--danger)]">账号池为空，先点开页面上方的「豆包账号池」添加你的豆包账号，添加后每段会自动分配账号。</p>
        ) : quotaExhausted && needsQuota ? (
          <p className="text-sm font-semibold text-[var(--danger)]" role="alert">
            今日额度已用完，明天再生成（每天0点自动重置，重置后账号会自动重新分配）。
          </p>
        ) : (
          <>
            <p className="text-sm">
              {chosenAccount ? (
                <>
                  <span style={{ color: "var(--amber)" }} className="font-semibold">
                    {manualAccount && manualAccount.remaining > 0
                      ? `手动改选「${chosenAccount.nickname}」`
                      : `自动分配「${chosenAccount.nickname}」`}
                  </span>
                  <span className="text-[var(--dim)]">
                    {" "}· 今日剩余{chosenAccount.remaining}/{chosenAccount.dailyTotal}条
                    {manualAccount && manualAccount.remaining > 0
                      ? "；这个账号额度用完后会自动切换到下一个有额度的账号"
                      : "；生成后扣这个账号1条，它额度用完后续段落自动切换下一个账号"}
                  </span>
                </>
              ) : (
                <span className="text-[var(--dim)]">
                  本段暂未分配到今日名额（排在队列后面），前面段落生成后分配会自动更新；也可以在下面手动改选一个还有额度的账号。
                </span>
              )}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <select
                id={`seg-${s.id}-account`}
                aria-label={`第${s.idx}段手动改选豆包账号`}
                className={`${inputCls} min-w-0 flex-1`}
                value={chosenAccountId ?? ""}
                onChange={(e) => setManualAccountId(Number(e.target.value))}
              >
                {chosenAccountId === null && (
                  <option value="">自动分配中（暂无今日名额）</option>
                )}
                {props.accounts.map((a) => (
                  <option key={a.id} value={a.id} disabled={a.remaining <= 0}>
                    {a.nickname} · 今日剩余{a.remaining}/{a.dailyTotal}条
                    {a.remaining <= 0 ? "（已用完）" : ""}
                    {allocatedAccount?.id === a.id ? " · 本段自动分配" : ""}
                    {a.note ? ` · ${a.note}` : ""}
                  </option>
                ))}
              </select>
              {manualAccountId !== null && (
                <button
                  type="button"
                  aria-label={`第${s.idx}段恢复自动分配账号`}
                  onClick={() => setManualAccountId(null)}
                  className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
                >
                  恢复自动分配
                </button>
              )}
            </div>
          </>
        )}
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label={`第${s.idx}段生成状态`}>
        {(
          [
            { key: "submitted", label: "已提交豆包生成" },
            { key: "generated", label: "已生成" },
            { key: "failed", label: "失败重做" },
            { key: "pending", label: "重置待生成" },
          ] as { key: GenStatus; label: string }[]
        ).map((b) => {
          const consumes =
            (b.key === "submitted" && s.genStatus !== "submitted") ||
            (b.key === "generated" &&
              (s.genStatus === "pending" || s.genStatus === "failed"));
          const blockedByQuota = consumes && (quotaExhausted || !chosenAccountId);
          return (
          <button
            key={b.key}
            type="button"
            disabled={setStatus.isPending || s.genStatus === b.key || blockedByQuota}
            aria-pressed={s.genStatus === b.key}
            aria-label={`第${s.idx}段标记为${b.label}${blockedByQuota ? "（今日额度已用完，明天再生成）" : ""}`}
            onClick={() => {
              if (consumes && props.accounts.length === 0) {
                props.setNotice("先点开页面上方的「豆包账号池」添加你的豆包账号，再标记生成扣额度。");
                return;
              }
              if (consumes && quotaExhausted) {
                props.setNotice("今日额度已用完，明天再生成。");
                return;
              }
              setStatus.mutate(b.key);
            }}
            className="rounded-full border px-3 py-1.5 text-sm disabled:opacity-40"
            style={
              s.genStatus === b.key
                ? { borderColor: statusMeta.color, color: statusMeta.color, fontWeight: 700 }
                : { borderColor: "var(--border)", color: "var(--dim)" }
            }
          >
            {b.label}
          </button>
          );
        })}
      </div>
      {quotaExhausted && needsQuota && (
        <p className="mt-2 text-xs text-[var(--danger)]">
          今日额度已用完，这段先别提交，明天0点重置后会自动分配账号再生成。
        </p>
      )}
    </article>
  );
}
