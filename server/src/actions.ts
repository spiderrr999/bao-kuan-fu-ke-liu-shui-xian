import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, ne } from "drizzle-orm";
import * as schema from "./schema";

const projectStatus = z.enum([
  "pending_breakdown",
  "broken_down",
  "generating",
  "pending_edit",
  "done",
]);
const genStatus = z.enum(["pending", "submitted", "generated", "failed"]);
const assetKind = z.enum(["character", "scene", "product"]);
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD");

const segmentOut = z.object({
  id: z.number(),
  projectId: z.number(),
  idx: z.number(),
  prompt: z.string(),
  dialogue: z.string(),
  assets: z.string(),
  assetRefs: z.array(z.number()).nullable(),
  productPresence: z.enum(["auto", "yes", "no"]),
  genStatus,
});

const assetOut = z.object({
  id: z.number(),
  projectId: z.number(),
  kind: assetKind,
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  url: z.string(),
});

const sourceVideoOut = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  url: z.string(),
});

const productAnalysisFileOut = z.object({
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number(),
  url: z.string(),
});

const productInfoOut = z.object({
  spec: z.string(),
  sellingPoints: z.string(),
  ingredients: z.string(),
  audience: z.string(),
  scenes: z.string(),
  price: z.string(),
  priceMechanism: z.string(),
  brandProof: z.string(),
  complianceForbidden: z.string(),
  rawText: z.string(),
  file: productAnalysisFileOut.nullable(),
  status: z.enum(["none", "parsed", "partial", "failed"]),
  note: z.string(),
});

const voiceProfileOut = z.object({
  id: z.number(),
  projectId: z.number(),
  name: z.string(),
  gender: z.string(),
  ageRange: z.string(),
  timbre: z.string(),
  accent: z.string(),
  pace: z.string(),
  toneHabit: z.string(),
  signature: z.string(),
});

const projectOut = z.object({
  id: z.number(),
  title: z.string(),
  sourceUrl: z.string(),
  sourceVideo: sourceVideoOut.nullable(),
  product: z.string(),
  productInfo: productInfoOut,
  totalSeconds: z.number(),
  status: projectStatus,
  breakdownText: z.string(),
  geminiRunStatus: z.enum(["idle", "running", "done", "failed"]),
  geminiRunNote: z.string(),
  geminiRunAt: z.string().nullable(),
  geminiConversationUrl: z.string(),
  compliance: z.array(z.string()),
  createdAt: z.string(),
  segments: z.array(segmentOut),
  assets: z.array(assetOut),
  voiceProfiles: z.array(voiceProfileOut),
});

function parseCompliance(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseAssetRefs(raw: string | null): number[] | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? v.filter((x): x is number => typeof x === "number" && Number.isInteger(x))
      : null;
  } catch {
    return null;
  }
}

// ---------- 固定声音锁（按上传人物形象匹配设计） ----------
// 声音不取自原视频人物：不要分析、不要继承原视频人物的音色，也不输出原视频
// 声音锁表。Gemini 拆解提示词要求它根据用户上传人物图的外貌、性别、年龄、
// 身份、气质，为每个替换人物自行匹配设计一个固定声音，在改写方案里给一张
// 「固定声音锁档案表」（人物名｜性别｜年龄段｜音色描述｜口音｜语速｜语气习惯｜
// 标志性说话方式），回填拆解时把表里的人物解析进 voice_profiles，项目里可编辑；
// 已有同名档案（用户可能改过）不覆盖，只补新人物。每段豆包生成包由客户端
// 原样带上本段出场人物的声音锁全文，同一人物每段一字不差、全程锁定不变。
// 人物范围只认用户上传/从人物图库选定的人物资产：拆解里解析出的、
// 没上传过的人物名不进档案、不返回给面板，残留档案也在返回时过滤掉。

type VoiceProfileFields = {
  name: string;
  gender: string;
  ageRange: string;
  timbre: string;
  accent: string;
  pace: string;
  toneHabit: string;
  signature: string;
};

const VOICE_FIELD_LABELS: { key: keyof Omit<VoiceProfileFields, "name">; labels: string[] }[] = [
  { key: "gender", labels: ["性别"] },
  { key: "ageRange", labels: ["年龄段", "年龄"] },
  { key: "timbre", labels: ["音色描述", "音色"] },
  { key: "accent", labels: ["口音"] },
  { key: "pace", labels: ["语速"] },
  { key: "toneHabit", labels: ["语气习惯", "语气"] },
  { key: "signature", labels: ["标志性说话方式", "说话方式", "标志性"] },
];

function cleanVoiceCell(s: string): string {
  return s.replace(/[*_`#]/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
}

function parseVoiceProfilesFromBreakdown(text: string): VoiceProfileFields[] {
  const profiles: VoiceProfileFields[] = [];
  const seen = new Set<string>();
  const push = (p: VoiceProfileFields) => {
    const name = cleanVoiceCell(p.name).replace(/^图\d+\s*/, "");
    if (!name || name.length > 30 || seen.has(name)) return;
    if (/^(人物名|人物|说话人|角色)$/.test(name)) return;
    // 至少要有性别/年龄段/音色之一才算一份档案，避免把普通表格行误认进来。
    if (!p.gender && !p.ageRange && !p.timbre) return;
    seen.add(name);
    profiles.push({ ...p, name });
  };
  let inVoiceSection = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    // 原视频声音锁表不是我们要的：声音按上传人物形象匹配设计，出现这种表
    // 整段跳过，绝不把原视频人物的声音解析进档案。
    if (/原视频声音锁|原人物声音锁/.test(line) && !line.startsWith("|")) {
      inVoiceSection = false;
      continue;
    }
    if (/声音锁|声音档案/.test(line) && !line.startsWith("|")) inVoiceSection = true;
    else if (/^[一二三四五六七八九十]+、/.test(line) && !/声音/.test(line)) inVoiceSection = false;
    if (!inVoiceSection) continue;
    if (line.startsWith("|")) {
      const cells = line
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map(cleanVoiceCell);
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (cells.some((c) => c === "人物名" || c === "音色描述")) continue; // 表头
      if (cells.length >= 4) {
        push({
          name: cells[0] ?? "",
          gender: cells[1] ?? "",
          ageRange: cells[2] ?? "",
          timbre: cells[3] ?? "",
          accent: cells[4] ?? "",
          pace: cells[5] ?? "",
          toneHabit: cells[6] ?? "",
          signature: cells[7] ?? "",
        });
      }
      continue;
    }
    // 非表格写法：「婆婆｜性别：女｜年龄段：65-70岁｜音色：…」或「- 婆婆：性别女，…」
    if (!/性别|音色|年龄段/.test(line)) continue;
    const head = line.replace(/^[-*•\d.、\s]+/, "").split(/[｜|:：]/)[0] ?? "";
    const profile: VoiceProfileFields = {
      name: head,
      gender: "",
      ageRange: "",
      timbre: "",
      accent: "",
      pace: "",
      toneHabit: "",
      signature: "",
    };
    for (const { key, labels } of VOICE_FIELD_LABELS) {
      for (const label of labels) {
        const m = line.match(new RegExp(`${label}\\s*[:：]?\\s*([^｜|；;，,]+)`));
        if (m?.[1]) {
          profile[key] = cleanVoiceCell(m[1]);
          break;
        }
      }
    }
    push(profile);
  }
  return profiles.slice(0, 12);
}

function normalizeCharacterName(name: string): string {
  return name
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/^图\d+\s*/, "")
    .replace(/[\s「」『』《》]/g, "")
    .trim();
}

function assetDisplayName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "");
}

// 人名是否对得上用户上传/选定的人物图（同名或一方包含另一方，
// 如「老奶奶」对人物图「老奶奶·蓝碎花围裙」）。对不上 = 没上传过的人物。
function matchesUploadedCharacter(name: string, characterNames: string[]): boolean {
  const n = normalizeCharacterName(name);
  if (!n) return false;
  return characterNames.some((raw) => {
    const an = normalizeCharacterName(raw);
    return an === n || (an.length >= 2 && n.length >= 2 && (an.includes(n) || n.includes(an)));
  });
}

async function uploadedCharacterNames(
  ctx: Ctx,
  projectId: number,
): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.projectAssets)
    .where(eq(schema.projectAssets.projectId, projectId));
  return rows
    .filter((a) => a.kind === "character")
    .map((a) => assetDisplayName(a.fileName));
}

// 把拆解里解析到的声音档案补进项目：只收对得上已上传人物图的，
// 没上传过的人物名直接丢弃；同名已有档案不覆盖（尊重用户编辑），
// 只新增还没有的人物。返回新增人数。
async function mergeVoiceProfilesFromBreakdown(
  ctx: Ctx,
  projectId: number,
  breakdownText: string,
): Promise<number> {
  const characterNames = await uploadedCharacterNames(ctx, projectId);
  const parsed = parseVoiceProfilesFromBreakdown(breakdownText).filter((profile) =>
    matchesUploadedCharacter(profile.name, characterNames),
  );
  if (parsed.length === 0) return 0;
  const db = ctx.db<typeof schema>();
  const existing = await db
    .select()
    .from(schema.voiceProfiles)
    .where(eq(schema.voiceProfiles.projectId, projectId));
  const existingNames = new Set(existing.map((v) => v.name.trim()));
  const fresh = parsed.filter((p) => !existingNames.has(p.name));
  if (fresh.length === 0) return 0;
  const now = new Date();
  await db.insert(schema.voiceProfiles).values(
    fresh.map((p) => ({ projectId, ...p, createdAt: now, updatedAt: now })),
  );
  return fresh.length;
}

// ---------- 产品详细分析表解析 ----------
// 支持 Excel(xlsx/xls)/CSV/Word(docx/doc)/PDF/图片/文本(txt/md/json/rtf/html)。
// xlsx/docx/pptx 是 zip+XML，这里做最小解包抽文本；旧版 xls/doc 只能抽字符串，
// PDF 抽文本流，抽不全时状态标 partial，原文件仍会随一键拆解发给 Gemini 读，
// 结构化字段也可手动补。结构化优先用 ctx.inference 抽取，失败退回关键词匹配。

const MAX_PRODUCT_ANALYSIS_BYTES = 20 * 1024 * 1024;
const MAX_PRODUCT_RAW_TEXT = 60000;
const PRODUCT_ANALYSIS_EXTS = [
  ".xlsx", ".xls", ".csv", ".docx", ".doc", ".pdf", ".pptx", ".ppt",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
  ".txt", ".md", ".json", ".rtf", ".html", ".htm", ".xml",
];

type ProductInfoFields = {
  productName: string;
  spec: string;
  sellingPoints: string;
  ingredients: string;
  audience: string;
  scenes: string;
  price: string;
  priceMechanism: string;
  brandProof: string;
  complianceForbidden: string;
};

const EMPTY_PRODUCT_INFO: ProductInfoFields = {
  productName: "",
  spec: "",
  sellingPoints: "",
  ingredients: "",
  audience: "",
  scenes: "",
  price: "",
  priceMechanism: "",
  brandProof: "",
  complianceForbidden: "",
};

const productInfoSchema = z.object({
  productName: z.string().max(6000),
  spec: z.string().max(6000),
  sellingPoints: z.string().max(6000),
  ingredients: z.string().max(6000),
  audience: z.string().max(6000),
  scenes: z.string().max(6000),
  price: z.string().max(6000),
  priceMechanism: z.string().max(6000),
  brandProof: z.string().max(6000),
  complianceForbidden: z.string().max(6000),
});

function fileExt(fileName: string): string {
  return fileName.includes(".")
    ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase()
    : "";
}

function decodeTextBytes(bytes: Uint8Array): string {
  const utf8 = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const bad = (utf8.match(/�/g) ?? []).length;
  if (bad > Math.max(4, utf8.length / 100)) {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(bytes);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) =>
      String.fromCodePoint(Number.parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// XML/HTML 转纯文本：段落/行换行，单元格用制表符分隔，保留表格结构给抽取用。
function xmlToText(xml: string): string {
  const withBreaks = xml
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(w:p|a:p|p|div|li|tr|w:tr|row|h[1-6])>/gi, "\n")
    .replace(/<\/(w:tc|tc|td|th)>/gi, "\t")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(withBreaks)
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").replace(/ \t/g, "\t").trim())
    .filter(Boolean)
    .join("\n");
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 最小 ZIP 读取（xlsx/docx/pptx）：读中央目录，逐个解出需要的条目。
async function unzipEntries(
  bytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip");
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLen),
    );
    offset += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    if (view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    try {
      entries.set(
        name,
        method === 0 ? new Uint8Array(compressed) : await inflateRaw(compressed),
      );
    } catch {
      // 单个条目解不开就跳过，其余条目继续。
    }
  }
  return entries;
}

function columnIndex(cellRef: string): number {
  const letters = cellRef.replace(/[^A-Z]/gi, "").toUpperCase();
  let idx = 0;
  for (const ch of letters) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, idx - 1);
}

// xlsx：sharedStrings + 每个 sheet 按行列拼成制表符分隔文本。
function xlsxToText(entries: Map<string, Uint8Array>): string {
  const shared: string[] = [];
  const sharedXml = entries.get("xl/sharedStrings.xml");
  if (sharedXml) {
    const xml = decodeTextBytes(sharedXml);
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) ?? []) {
      shared.push(
        [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
          .map((m) => decodeXmlEntities(m[1] ?? ""))
          .join(""),
      );
    }
  }
  const sheetNames = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort();
  const parts: string[] = [];
  for (const name of sheetNames) {
    const xml = decodeTextBytes(entries.get(name) as Uint8Array);
    const lines: string[] = [];
    for (const rowMatch of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const rowXml = rowMatch[1] ?? "";
      const cells: string[] = [];
      for (const cellMatch of rowXml.matchAll(
        /<c\s+([^>]*)>([\s\S]*?)<\/c>|<c\s+([^>]*)\/>/g,
      )) {
        const attrs = cellMatch[1] ?? cellMatch[3] ?? "";
        const inner = cellMatch[2] ?? "";
        const ref = attrs.match(/r="([A-Z]+\d+)"/i)?.[1] ?? "";
        const type = attrs.match(/t="([^"]+)"/)?.[1] ?? "";
        let value = "";
        if (type === "s") {
          const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
          value = shared[Number(v)] ?? "";
        } else if (type === "inlineStr" || inner.includes("<is>")) {
          value = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
            .map((m) => decodeXmlEntities(m[1] ?? ""))
            .join("");
        } else {
          value = decodeXmlEntities(inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "");
        }
        const idx = ref ? columnIndex(ref) : cells.length;
        while (cells.length < idx) cells.push("");
        cells[idx] = value.trim();
      }
      const line = cells.join("\t").replace(/\t+$/g, "").trim();
      if (line) lines.push(line);
    }
    if (lines.length) parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

function docxToText(entries: Map<string, Uint8Array>): string {
  const names = [...entries.keys()].filter(
    (k) =>
      k === "word/document.xml" ||
      /^word\/(header|footer)\d*\.xml$/.test(k) ||
      k === "word/footnotes.xml",
  );
  return names
    .map((k) => xmlToText(decodeTextBytes(entries.get(k) as Uint8Array)))
    .filter(Boolean)
    .join("\n");
}

function pptxToText(entries: Map<string, Uint8Array>): string {
  const names = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort();
  return names
    .map((k) => xmlToText(decodeTextBytes(entries.get(k) as Uint8Array)))
    .filter(Boolean)
    .join("\n\n");
}

// PDF：解 FlateDecode 文本流，抽 Tj/TJ 字符串。中文 CID 字体可能抽不全，
// 那种情况靠原文件附件发给 Gemini + 手动补字段。
async function pdfToText(bytes: Uint8Array): Promise<string> {
  const latin = new TextDecoder("latin1").decode(bytes);
  const texts: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (const m of latin.matchAll(streamRe)) {
    const raw = m[1] ?? "";
    const rawBytes = Uint8Array.from(raw, (c) => c.charCodeAt(0) & 0xff);
    let content: string;
    try {
      content = new TextDecoder("latin1").decode(await inflateZlib(rawBytes));
    } catch {
      content = raw;
    }
    if (!content.includes("Tj") && !content.includes("TJ")) continue;
    const pieces: string[] = [];
    for (const tm of content.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj/g)) {
      pieces.push(pdfStringDecode(tm[0].slice(1, tm[0].lastIndexOf(")"))));
    }
    for (const tm of content.matchAll(/\[((?:\\.|[^\]])*)\]\s*TJ/g)) {
      const inner = tm[1] ?? "";
      const joined = [...inner.matchAll(/\((?:\\.|[^\\()])*\)/g)]
        .map((s) => pdfStringDecode(s[0].slice(1, -1)))
        .join("");
      if (joined) pieces.push(joined);
    }
    for (const tm of content.matchAll(/<([0-9a-fA-F\s]+)>\s*Tj/g)) {
      const hex = (tm[1] ?? "").replace(/\s+/g, "");
      if (hex.length >= 4 && hex.length % 4 === 0) {
        let s = "";
        for (let i = 0; i < hex.length; i += 4) {
          s += String.fromCharCode(Number.parseInt(hex.slice(i, i + 4), 16));
        }
        pieces.push(s);
      }
    }
    const joined = pieces.join(" ").trim();
    if (joined) texts.push(joined);
  }
  return texts.join("\n");
}

function pdfStringDecode(s: string): string {
  const unescaped = s
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "")
    .replace(/\\t/g, "\t")
    .replace(/\\([()\\])/g, "$1");
  // UTF-16BE with BOM 的字符串（常见于中文 PDF）。
  if (unescaped.charCodeAt(0) === 0xfe && unescaped.charCodeAt(1) === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < unescaped.length; i += 2) {
      out += String.fromCharCode(
        (unescaped.charCodeAt(i) << 8) | unescaped.charCodeAt(i + 1),
      );
    }
    return out;
  }
  try {
    return decodeTextBytes(Uint8Array.from(unescaped, (c) => c.charCodeAt(0) & 0xff));
  } catch {
    return unescaped;
  }
}

// 旧版 .doc/.xls 等二进制：抽可读字符串（UTF-16LE 与 GB/UTF-8 混排），聊胜于无。
function binaryStringsText(bytes: Uint8Array): string {
  const lines: string[] = [];
  let current = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const lo = bytes[i] ?? 0;
    const hi = bytes[i + 1] ?? 0;
    const code = lo | (hi << 8);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x20 && code < 0x7f) ||
      code === 0x3001 || code === 0x3002 || code === 0xff0c || code === 0xff1a
    ) {
      current += String.fromCharCode(code);
    } else {
      if (current.trim().length >= 4) lines.push(current.trim());
      current = "";
    }
  }
  if (current.trim().length >= 4) lines.push(current.trim());
  return lines.join("\n");
}

async function extractAnalysisRawText(
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
): Promise<{ rawText: string; partial: boolean }> {
  const ext = fileExt(fileName);
  try {
    if (ext === ".xlsx") {
      const text = xlsxToText(await unzipEntries(bytes));
      return { rawText: text, partial: text.trim().length < 20 };
    }
    if (ext === ".docx") {
      const text = docxToText(await unzipEntries(bytes));
      return { rawText: text, partial: text.trim().length < 20 };
    }
    if (ext === ".pptx") {
      const text = pptxToText(await unzipEntries(bytes));
      return { rawText: text, partial: text.trim().length < 20 };
    }
    if (ext === ".pdf" || mimeType === "application/pdf") {
      const text = await pdfToText(bytes);
      return { rawText: text, partial: text.trim().length < 40 };
    }
    if (ext === ".xls" || ext === ".doc" || ext === ".ppt") {
      const text = binaryStringsText(bytes);
      return { rawText: text, partial: true };
    }
    if (mimeType.startsWith("image/") || [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext)) {
      return { rawText: "", partial: false };
    }
    let text = decodeTextBytes(bytes);
    if (ext === ".html" || ext === ".htm" || ext === ".xml") text = xmlToText(text);
    if (ext === ".rtf") {
      text = text
        .replace(/\\par[d]?\b/g, "\n")
        .replace(/\\'[0-9a-fA-F]{2}/g, "")
        .replace(/\\[a-zA-Z]+-?\d* ?/g, "")
        .replace(/[{}]/g, "");
    }
    if (ext === ".csv") {
      text = text
        .split(/\r?\n/)
        .map((line) => line.replace(/","/g, "\t").replace(/^"|"$/g, "").replace(/,/g, "\t"))
        .join("\n");
    }
    return { rawText: text.trim(), partial: text.trim().length < 20 };
  } catch {
    return { rawText: "", partial: true };
  }
}

const PRODUCT_FIELD_KEYWORDS: { key: keyof ProductInfoFields; words: string[] }[] = [
  { key: "productName", words: ["产品名称", "产品名", "商品名称", "商品名", "品名", "产品"] },
  { key: "spec", words: ["规格", "净含量", "包装规格", "含量", "容量", "数量", "克重"] },
  { key: "sellingPoints", words: ["核心卖点", "卖点", "产品优势", "优势", "特点", "亮点", "功能卖点"] },
  { key: "ingredients", words: ["成分", "配方", "配料", "原料", "添加"] },
  { key: "audience", words: ["适用人群", "目标人群", "适合人群", "适宜人群", "人群", "受众"] },
  { key: "scenes", words: ["使用场景", "应用场景", "使用方法", "食用方法", "用法", "场景"] },
  { key: "priceMechanism", words: ["价格机制", "优惠机制", "活动机制", "促销机制", "买赠", "赠品", "算账", "满减", "折扣", "优惠", "活动"] },
  { key: "price", words: ["到手价", "活动价", "原价", "售价", "零售价", "价格", "定价"] },
  { key: "brandProof", words: ["品牌背书", "背书", "品牌", "资质", "认证", "工厂", "厂家", "代言"] },
  { key: "complianceForbidden", words: ["合规禁区", "禁区", "不能说", "禁用词", "极限词", "违禁词", "合规", "禁忌", "注意事项"] },
];

function matchProductField(label: string): keyof ProductInfoFields | null {
  const clean = label.replace(/[\s：:【】\[\]()（）]/g, "");
  if (!clean || clean.length > 12) return null;
  for (const { key, words } of PRODUCT_FIELD_KEYWORDS) {
    if (words.some((w) => clean === w || clean.startsWith(w))) return key;
  }
  return null;
}

// 关键词兜底抽取：认「标签：值」「标签\t值」和表头行+数据行两种常见表形。
function heuristicProductInfo(rawText: string): ProductInfoFields {
  const info: ProductInfoFields = { ...EMPTY_PRODUCT_INFO };
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const append = (key: keyof ProductInfoFields, value: string) => {
    const v = value.trim();
    if (!v || v.length > 2000) return;
    if (!info[key].includes(v)) info[key] = info[key] ? `${info[key]}\n${v}` : v;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const cells = line.split(/\t| {2,}/).map((c) => c.trim()).filter(Boolean);
    // 表头行：多个单元格都是字段名，下一行起按列取值。
    const headerKeys = cells.map(matchProductField);
    if (cells.length >= 2 && headerKeys.filter(Boolean).length >= 2) {
      for (let r = i + 1; r < Math.min(lines.length, i + 6); r++) {
        const rowCells = (lines[r] ?? "").split(/\t| {2,}/).map((c) => c.trim());
        if (rowCells.map(matchProductField).filter(Boolean).length >= 2) break;
        headerKeys.forEach((key, c) => {
          if (key && rowCells[c]) append(key, rowCells[c] as string);
        });
      }
      continue;
    }
    const colon = line.match(/^([^：:]{2,12})[：:]\s*(.+)$/);
    if (colon?.[1] && colon[2]) {
      const key = matchProductField(colon[1]);
      if (key) {
        append(key, colon[2]);
        continue;
      }
    }
    if (cells.length >= 2) {
      const key = matchProductField(cells[0] ?? "");
      if (key) append(key, cells.slice(1).join(" "));
    }
  }
  return info;
}

function mergeProductInfo(
  primary: ProductInfoFields,
  fallback: ProductInfoFields,
): ProductInfoFields {
  const out = { ...EMPTY_PRODUCT_INFO };
  (Object.keys(out) as (keyof ProductInfoFields)[]).forEach((key) => {
    out[key] = (primary[key].trim() || fallback[key].trim()).slice(0, 4000);
  });
  out.productName = out.productName.slice(0, 120);
  return out;
}

async function structureProductInfo(
  ctx: Ctx,
  rawText: string,
  image: { dataBase64: string; mimeType: "image/jpeg" | "image/png" } | null,
): Promise<{ info: ProductInfoFields; viaInference: boolean }> {
  const heuristic = heuristicProductInfo(rawText);
  if (!image && rawText.trim().length < 20) {
    return { info: heuristic, viaInference: false };
  }
  const instruction = [
    "下面是一份电商带货产品的详细分析表，请只抽取表中明确写出的产品信息，填到对应字段。",
    "字段含义：productName=产品名；spec=规格/净含量/数量；sellingPoints=卖点（多条逐行列）；ingredients=成分/配方/配料；audience=适用人群；scenes=使用场景与用法；price=价格（原价/活动价/到手价等，带单位）；priceMechanism=优惠与价格机制（买赠、赠品、满减、折扣、算账方式如每瓶/每天多少钱）；brandProof=品牌背书/资质/工厂/代言；complianceForbidden=合规禁区（不能说的功效、极限词、禁忌）。",
    "铁律：只抽取原文有的，原文没有的字段填空字符串；价格、规格、数量、赠品等数字一字不改照抄原文；不推测、不补全、不改写卖点含义；同一字段多条信息逐行列出。",
    image ? "产品信息在随附的图片里，请读图抽取。" : `分析表原文：\n${rawText.slice(0, 40000)}`,
  ].join("\n");
  try {
    const result = await ctx.inference.complete(instruction, {
      schema: productInfoSchema,
      timeout_secs: 120,
      ...(image
        ? { images: [{ dataBase64: image.dataBase64, mimeType: image.mimeType }] }
        : {}),
    });
    return { info: mergeProductInfo(result, heuristic), viaInference: true };
  } catch {
    return { info: heuristic, viaInference: false };
  }
}

function productInfoSummaryLines(p: {
  product: string;
  productSpec: string;
  productSellingPoints: string;
  productIngredients: string;
  productAudience: string;
  productScenes: string;
  productPrice: string;
  productPriceMechanism: string;
  productBrandProof: string;
  productComplianceForbidden: string;
}): string[] {
  const rows: [string, string][] = [
    ["产品名", p.product],
    ["规格", p.productSpec],
    ["卖点", p.productSellingPoints],
    ["成分/配方", p.productIngredients],
    ["适用人群", p.productAudience],
    ["使用场景/用法", p.productScenes],
    ["价格", p.productPrice],
    ["优惠/价格机制", p.productPriceMechanism],
    ["品牌背书", p.productBrandProof],
    ["合规禁区（不能说的功效/极限词）", p.productComplianceForbidden],
  ];
  return rows.filter(([, v]) => v.trim()).map(([k, v]) => `${k}：${v.trim()}`);
}

// 原视频上限对齐 Gemini Apps 官方限制：单个视频最大 2GB、单次最多 10 个附件、
// 免费版视频总时长最长 5 分钟（Pro/Ultra 1 小时）。页面走分片上传（每片 8MB），
// 服务端拼装成完整文件，102MB 这类大视频不用用户自己压缩。
const MAX_SOURCE_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const GEMINI_MAX_ATTACHMENTS = 10;
const SOURCE_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024;
const VIDEO_EXTS = [".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"];

function videoFileExt(fileName: string): string {
  return fileName.includes(".")
    ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase()
    : "";
}

// 校验是视频文件并返回最终 MIME；不是视频直接抛用户能看懂的错。
function resolveVideoMimeType(fileName: string, mimeType: string): string {
  const ext = videoFileExt(fileName);
  if (!mimeType.startsWith("video/") && !VIDEO_EXTS.includes(ext)) {
    throw new Error("请选择视频文件（MP4、MOV、WEBM 等格式）");
  }
  return mimeType.startsWith("video/")
    ? mimeType
    : ext === ".mov"
      ? "video/quicktime"
      : ext === ".webm"
        ? "video/webm"
        : "video/mp4";
}

function sourceVideoChunkPrefix(projectId: number): string {
  return `source-video-chunks/${projectId}/`;
}

// 清掉某个项目遗留的分片（中断/失败的上传），可保留正在用的那一份。
// 分片暂存在 source_video_chunks 表（blobs 读不回字节）；旧版遗留在 blobs
// 里的分片也顺手清掉。
async function cleanupSourceVideoChunks(
  ctx: Ctx,
  projectId: number,
  keepUploadId?: string,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const where = keepUploadId
    ? and(
        eq(schema.sourceVideoChunks.projectId, projectId),
        ne(schema.sourceVideoChunks.uploadId, keepUploadId),
      )
    : eq(schema.sourceVideoChunks.projectId, projectId);
  await db.delete(schema.sourceVideoChunks).where(where);
  const prefix = sourceVideoChunkPrefix(projectId);
  const keepPrefix = keepUploadId ? `${prefix}${keepUploadId}/` : null;
  const chunks = await ctx.blobs.list(prefix);
  await Promise.all(
    chunks
      .filter((c) => !keepPrefix || !c.key.startsWith(keepPrefix))
      .map((c) => ctx.blobs.delete(c.key)),
  );
}

// 把拼装好的完整原视频挂到项目上，替换旧视频，返回给前端的视频信息。
async function attachSourceVideo(
  ctx: Ctx,
  projectId: number,
  fileName: string,
  mimeType: string,
  sizeBytes: number,
  data: Blob | Uint8Array,
): Promise<z.infer<typeof sourceVideoOut>> {
  const db = ctx.db<typeof schema>();
  const [project] = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  if (!project) throw new Error("找不到这个项目，请刷新后重试");
  const safeExt = videoFileExt(fileName).replace(/[^a-zA-Z0-9.]/g, "");
  const blobKey = `source-videos/${projectId}/${crypto.randomUUID()}${safeExt}`;
  await ctx.blobs.put(blobKey, data, { contentType: mimeType });
  try {
    await db
      .update(schema.projects)
      .set({
        sourceVideoBlobKey: blobKey,
        sourceVideoFileName: fileName,
        sourceVideoMimeType: mimeType,
        sourceVideoSizeBytes: sizeBytes,
        updatedAt: new Date(),
      })
      .where(eq(schema.projects.id, projectId));
  } catch (e) {
    await ctx.blobs.delete(blobKey);
    throw e;
  }
  if (project.sourceVideoBlobKey && project.sourceVideoBlobKey !== blobKey) {
    await ctx.blobs.delete(project.sourceVideoBlobKey);
  }
  ctx.invalidateQueries();
  return {
    fileName,
    mimeType,
    sizeBytes,
    url: await ctx.blobs.getUrl(blobKey),
  };
}

async function loadBoard(ctx: Ctx, today: string) {
  const db = ctx.db<typeof schema>();
  const projectRows = await db
    .select()
    .from(schema.projects)
    .orderBy(desc(schema.projects.updatedAt), desc(schema.projects.id));
  const segmentRows = await db
    .select()
    .from(schema.segments)
    .orderBy(asc(schema.segments.projectId), asc(schema.segments.idx));
  const assetRows = await db
    .select()
    .from(schema.projectAssets)
    .orderBy(asc(schema.projectAssets.id));
  const voiceRows = await db
    .select()
    .from(schema.voiceProfiles)
    .orderBy(asc(schema.voiceProfiles.id));
  const assetUrls = new Map<number, string>();
  await Promise.all(
    assetRows.map(async (a) => {
      assetUrls.set(a.id, await ctx.blobs.getUrl(a.blobKey));
    }),
  );
  const sourceVideoUrls = new Map<number, string>();
  await Promise.all(
    projectRows
      .filter((p) => p.sourceVideoBlobKey)
      .map(async (p) => {
        sourceVideoUrls.set(p.id, await ctx.blobs.getUrl(p.sourceVideoBlobKey as string));
      }),
  );
  const analysisUrls = new Map<number, string>();
  await Promise.all(
    projectRows
      .filter((p) => p.productAnalysisBlobKey)
      .map(async (p) => {
        analysisUrls.set(
          p.id,
          await ctx.blobs.getUrl(p.productAnalysisBlobKey as string),
        );
      }),
  );
  const accountRows = await db
    .select()
    .from(schema.doubaoAccounts)
    .orderBy(asc(schema.doubaoAccounts.id));
  const ledger = await db
    .select()
    .from(schema.quotaLedger)
    .where(eq(schema.quotaLedger.date, today));
  const accounts = accountRows.map((a) => {
    const used = ledger.filter((l) => l.accountId === a.id).length;
    return {
      id: a.id,
      nickname: a.nickname,
      note: a.note,
      dailyTotal: a.dailyTotal,
      usedToday: used,
      remaining: Math.max(0, a.dailyTotal - used),
    };
  });
  const totalQuota = accounts.reduce((n, a) => n + a.dailyTotal, 0);
  const totalUsed = accounts.reduce((n, a) => n + a.usedToday, 0);
  const totalRemaining = accounts.reduce((n, a) => n + a.remaining, 0);
  return {
    today,
    accounts,
    quota: {
      date: today,
      total: totalQuota,
      used: totalUsed,
      remaining: totalRemaining,
      estSeconds: totalRemaining * 15,
    },
    projects: projectRows.map((p) => ({
      id: p.id,
      title: p.title,
      sourceUrl: p.sourceUrl,
      sourceVideo: p.sourceVideoBlobKey
        ? {
            fileName: p.sourceVideoFileName,
            mimeType: p.sourceVideoMimeType,
            sizeBytes: p.sourceVideoSizeBytes,
            url: sourceVideoUrls.get(p.id) ?? "",
          }
        : null,
      product: p.product,
      productInfo: {
        spec: p.productSpec,
        sellingPoints: p.productSellingPoints,
        ingredients: p.productIngredients,
        audience: p.productAudience,
        scenes: p.productScenes,
        price: p.productPrice,
        priceMechanism: p.productPriceMechanism,
        brandProof: p.productBrandProof,
        complianceForbidden: p.productComplianceForbidden,
        rawText: p.productAnalysisRawText,
        file: p.productAnalysisBlobKey
          ? {
              fileName: p.productAnalysisFileName,
              mimeType: p.productAnalysisMimeType,
              sizeBytes: p.productAnalysisSizeBytes,
              url: analysisUrls.get(p.id) ?? "",
            }
          : null,
        status: p.productAnalysisStatus,
        note: p.productAnalysisNote,
      },
      totalSeconds: p.totalSeconds,
      status: p.status,
      breakdownText: p.breakdownText,
      geminiRunStatus: p.geminiRunStatus,
      geminiRunNote: p.geminiRunNote,
      geminiRunAt: p.geminiRunAt ? p.geminiRunAt.toISOString() : null,
      geminiConversationUrl: p.geminiConversationUrl,
      compliance: parseCompliance(p.compliance),
      createdAt: p.createdAt.toISOString(),
      segments: segmentRows
        .filter((s) => s.projectId === p.id)
        .map((s) => ({
          id: s.id,
          projectId: s.projectId,
          idx: s.idx,
          prompt: s.prompt,
          dialogue: s.dialogue,
          assets: s.assets,
          assetRefs: parseAssetRefs(s.assetRefs),
          productPresence: s.productPresence,
          genStatus: s.genStatus,
        })),
      assets: assetRows
        .filter((a) => a.projectId === p.id)
        .map((a) => ({
          id: a.id,
          projectId: a.projectId,
          kind: a.kind,
          fileName: a.fileName,
          mimeType: a.mimeType,
          sizeBytes: a.sizeBytes,
          url: assetUrls.get(a.id) ?? "",
        })),
      // 只返回对得上已上传/选定人物图的档案，残留的别的人物档案不展示。
      voiceProfiles: voiceRows
        .filter(
          (v) =>
            v.projectId === p.id &&
            matchesUploadedCharacter(
              v.name,
              assetRows
                .filter((a) => a.projectId === p.id && a.kind === "character")
                .map((a) => assetDisplayName(a.fileName)),
            ),
        )
        .map((v) => ({
          id: v.id,
          projectId: v.projectId,
          name: v.name,
          gender: v.gender,
          ageRange: v.ageRange,
          timbre: v.timbre,
          accent: v.accent,
          pace: v.pace,
          toneHabit: v.toneHabit,
          signature: v.signature,
        })),
    })),
  };
}

const boardResponse = z.object({
  today: z.string(),
  accounts: z.array(
    z.object({
      id: z.number(),
      nickname: z.string(),
      note: z.string(),
      dailyTotal: z.number(),
      usedToday: z.number(),
      remaining: z.number(),
    }),
  ),
  quota: z.object({
    date: z.string(),
    total: z.number(),
    used: z.number(),
    remaining: z.number(),
    estSeconds: z.number(),
  }),
  projects: z.array(projectOut),
});

export const Actions = {
  getBoard: defineAction({
    description: "读取流水线看板：全部复刻项目（含15秒分段）与今日豆包免费额度。",
    request: z.object({ today: dateKey }),
    response: boardResponse,
    async handler(ctx, args): Promise<z.infer<typeof boardResponse>> {
      return loadBoard(ctx, args.today);
    },
  }),

  createProject: defineAction({
    description:
      "新建复刻项目，总时长5–180秒自由填写（最长3分钟），自动按每段最长15秒拆段，尾段为剩余秒数。",
    request: z.object({
      title: z.string().trim().min(1, "请填写项目标题").max(120),
      sourceUrl: z.string().trim().max(500).default(""),
      product: z.string().trim().max(120).default(""),
      totalSeconds: z
        .number()
        .int("总时长请填整数秒")
        .min(5, "总时长最少5秒")
        .max(180, "总时长最长180秒（3分钟）"),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      const [inserted] = await db
        .insert(schema.projects)
        .values({
          title: args.title,
          sourceUrl: args.sourceUrl,
          product: args.product,
          totalSeconds: args.totalSeconds,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new Error("新建项目失败，请重试");
      const count = Math.ceil(args.totalSeconds / 15);
      await db.insert(schema.segments).values(
        Array.from({ length: count }, (_, i) => ({
          projectId: inserted.id,
          idx: i + 1,
          assets: "",
          updatedAt: now,
        })),
      );
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updateProject: defineAction({
    description: "更新项目标题、爆款链接、目标产品、状态、Gemini拆解回填或合规勾选。",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(120).optional(),
      sourceUrl: z.string().trim().max(500).optional(),
      product: z.string().trim().max(120).optional(),
      status: projectStatus.optional(),
      breakdownText: z.string().max(200000).optional(),
      compliance: z.array(z.string().max(40)).max(20).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const patch: Partial<typeof schema.projects.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (args.title !== undefined) patch.title = args.title;
      if (args.sourceUrl !== undefined) patch.sourceUrl = args.sourceUrl;
      if (args.product !== undefined) patch.product = args.product;
      if (args.status !== undefined) patch.status = args.status;
      if (args.breakdownText !== undefined) patch.breakdownText = args.breakdownText;
      if (args.compliance !== undefined) patch.compliance = JSON.stringify(args.compliance);
      await db.update(schema.projects).set(patch).where(eq(schema.projects.id, args.id));
      // 手动粘贴的拆解里若有固定声音锁档案表，也把新人物档案补进项目。
      if (args.breakdownText?.trim()) {
        await mergeVoiceProfilesFromBreakdown(ctx, args.id, args.breakdownText);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveVoiceProfiles: defineAction({
    description:
      "保存项目固定声音锁档案（人物名、性别、年龄段、音色描述、口音、语速、语气习惯、标志性说话方式），整表替换；只接受对得上用户上传/从人物图库选定的人物图的档案，没上传过的人物名会被丢弃。声音根据用户上传人物图的外貌、性别、年龄、身份、气质匹配设计，不取原视频人物的声音。每段豆包生成包会原样带上本段出场人物的声音锁全文，同一人物每段一字不差、全程锁定不变，防止不同段生成音色不一致。",
    request: z.object({
      projectId: z.number().int().positive(),
      profiles: z
        .array(
          z.object({
            name: z.string().trim().max(30),
            gender: z.string().trim().max(30),
            ageRange: z.string().trim().max(60),
            timbre: z.string().trim().max(300),
            accent: z.string().trim().max(120),
            pace: z.string().trim().max(120),
            toneHabit: z.string().trim().max(300),
            signature: z.string().trim().max(300),
          }),
        )
        .max(12),
    }),
    response: z.object({ ok: z.literal(true), count: z.number() }),
    async handler(ctx, args): Promise<{ ok: true; count: number }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      const characterNames = await uploadedCharacterNames(ctx, args.projectId);
      const seen = new Set<string>();
      const profiles = args.profiles.filter((p) => {
        if (!p.name || seen.has(p.name)) return false;
        // 没上传过的人物不建档案，保存时直接丢弃（整表替换顺带清残留）。
        if (!matchesUploadedCharacter(p.name, characterNames)) return false;
        seen.add(p.name);
        return true;
      });
      const now = new Date();
      await db
        .delete(schema.voiceProfiles)
        .where(eq(schema.voiceProfiles.projectId, args.projectId));
      if (profiles.length > 0) {
        await db.insert(schema.voiceProfiles).values(
          profiles.map((p) => ({
            projectId: args.projectId,
            ...p,
            createdAt: now,
            updatedAt: now,
          })),
        );
      }
      ctx.invalidateQueries();
      return { ok: true, count: profiles.length };
    },
  }),

  uploadProductAnalysis: defineAction({
    description:
      "给项目上传产品详细分析表（Excel/CSV/Word/PDF/图片/文本，单个最大20MB）：解析出产品名、规格、卖点、成分/配方、适用人群、使用场景、价格、优惠/价格机制、品牌背书、合规禁区并存入项目，整体替换旧产品信息（换产品重新上传即可切换）；解析不全时原文件保留，一键 Gemini 拆解时会作为附件发给 Gemini 读，字段也可手动补。",
    request: z.object({
      projectId: z.number().int().positive(),
      fileName: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(100).default(""),
      dataBase64: z
        .string()
        .min(1)
        .max(28_000_000, "分析表太大了，单个文件最大20MB"),
    }),
    response: z.object({
      productInfo: productInfoOut,
      product: z.string(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ productInfo: z.infer<typeof productInfoOut>; product: string }> {
      const ext = fileExt(args.fileName);
      if (!PRODUCT_ANALYSIS_EXTS.includes(ext) && !args.mimeType.startsWith("image/")) {
        throw new Error(
          "请选择产品详细分析表文件：Excel、CSV、Word、PDF、图片或文本文件",
        );
      }
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      } catch {
        throw new Error("分析表文件读取失败，请重新选择文件上传");
      }
      if (bytes.length === 0) throw new Error("这个文件是空的，请换一个文件");
      if (bytes.length > MAX_PRODUCT_ANALYSIS_BYTES) {
        throw new Error("分析表太大了，单个文件最大20MB");
      }
      const mimeType =
        args.mimeType ||
        (ext === ".pdf"
          ? "application/pdf"
          : ext === ".csv"
            ? "text/csv"
            : ext === ".xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : ext === ".docx"
                ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                : "application/octet-stream");
      const { rawText, partial } = await extractAnalysisRawText(
        bytes,
        args.fileName,
        mimeType,
      );
      const isImage =
        mimeType.startsWith("image/") ||
        [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"].includes(ext);
      const visionImage =
        isImage && (mimeType === "image/jpeg" || mimeType === "image/png")
          ? {
              dataBase64: args.dataBase64,
              mimeType: mimeType as "image/jpeg" | "image/png",
            }
          : null;
      const { info, viaInference } = await structureProductInfo(
        ctx,
        rawText,
        visionImage,
      );
      const filledCount = [
        info.spec, info.sellingPoints, info.ingredients, info.audience,
        info.scenes, info.price, info.priceMechanism, info.brandProof,
        info.complianceForbidden,
      ].filter((v) => v.trim()).length;
      const status: "parsed" | "partial" | "failed" =
        filledCount >= 4 && !partial
          ? "parsed"
          : filledCount > 0 || rawText.trim()
            ? "partial"
            : "failed";
      const note =
        status === "parsed"
          ? `已从「${args.fileName}」解析出产品信息，核对一遍卖点和价格数字，没问题就能发拆解。`
          : status === "partial"
            ? `「${args.fileName}」只解析出一部分${viaInference ? "" : "（自动抽取没跑通，先按关键词填了能认的）"}，请在下面手动补全卖点、价格机制等字段；原文件一键拆解时会发给 Gemini 读。`
            : `「${args.fileName}」没能自动解析出文字（可能是扫描版/旧格式），请在下面手动填写产品信息；原文件一键拆解时会发给 Gemini 读。`;
      const blobKey = `product-analysis/${args.projectId}/${crypto.randomUUID()}${ext.replace(/[^a-zA-Z0-9.]/g, "")}`;
      await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
      const storedRaw = rawText.slice(0, MAX_PRODUCT_RAW_TEXT);
      try {
        await db
          .update(schema.projects)
          .set({
            // 重新上传 = 换产品：结构化信息整体替换，旧卖点价格不残留。
            product: info.productName,
            productSpec: info.spec,
            productSellingPoints: info.sellingPoints,
            productIngredients: info.ingredients,
            productAudience: info.audience,
            productScenes: info.scenes,
            productPrice: info.price,
            productPriceMechanism: info.priceMechanism,
            productBrandProof: info.brandProof,
            productComplianceForbidden: info.complianceForbidden,
            productAnalysisRawText: storedRaw,
            productAnalysisBlobKey: blobKey,
            productAnalysisFileName: args.fileName,
            productAnalysisMimeType: mimeType,
            productAnalysisSizeBytes: bytes.length,
            productAnalysisStatus: status,
            productAnalysisNote: note,
            updatedAt: new Date(),
          })
          .where(eq(schema.projects.id, args.projectId));
      } catch (e) {
        await ctx.blobs.delete(blobKey);
        throw e;
      }
      if (project.productAnalysisBlobKey) {
        await ctx.blobs.delete(project.productAnalysisBlobKey);
      }
      ctx.invalidateQueries();
      return {
        product: info.productName,
        productInfo: {
          spec: info.spec,
          sellingPoints: info.sellingPoints,
          ingredients: info.ingredients,
          audience: info.audience,
          scenes: info.scenes,
          price: info.price,
          priceMechanism: info.priceMechanism,
          brandProof: info.brandProof,
          complianceForbidden: info.complianceForbidden,
          rawText: storedRaw,
          file: {
            fileName: args.fileName,
            mimeType,
            sizeBytes: bytes.length,
            url: await ctx.blobs.getUrl(blobKey),
          },
          status,
          note,
        },
      };
    },
  }),

  updateProductInfo: defineAction({
    description:
      "保存手动编辑的产品信息（产品名、规格、卖点、成分/配方、适用人群、使用场景、价格、优惠/价格机制、品牌背书、合规禁区、分析表原文），Gemini 拆解提示词与豆包生成包会按新信息更新。",
    request: z.object({
      id: z.number().int().positive(),
      product: z.string().trim().max(120).optional(),
      spec: z.string().max(4000).optional(),
      sellingPoints: z.string().max(4000).optional(),
      ingredients: z.string().max(4000).optional(),
      audience: z.string().max(4000).optional(),
      scenes: z.string().max(4000).optional(),
      price: z.string().max(4000).optional(),
      priceMechanism: z.string().max(4000).optional(),
      brandProof: z.string().max(4000).optional(),
      complianceForbidden: z.string().max(4000).optional(),
      rawText: z.string().max(MAX_PRODUCT_RAW_TEXT).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      const patch: Partial<typeof schema.projects.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (args.product !== undefined) patch.product = args.product;
      if (args.spec !== undefined) patch.productSpec = args.spec;
      if (args.sellingPoints !== undefined)
        patch.productSellingPoints = args.sellingPoints;
      if (args.ingredients !== undefined) patch.productIngredients = args.ingredients;
      if (args.audience !== undefined) patch.productAudience = args.audience;
      if (args.scenes !== undefined) patch.productScenes = args.scenes;
      if (args.price !== undefined) patch.productPrice = args.price;
      if (args.priceMechanism !== undefined)
        patch.productPriceMechanism = args.priceMechanism;
      if (args.brandProof !== undefined) patch.productBrandProof = args.brandProof;
      if (args.complianceForbidden !== undefined)
        patch.productComplianceForbidden = args.complianceForbidden;
      if (args.rawText !== undefined) patch.productAnalysisRawText = args.rawText;
      // 手动补全后状态跟着走：有卖点/价格等关键信息就算可用。
      const merged = {
        spec: patch.productSpec ?? project.productSpec,
        sellingPoints: patch.productSellingPoints ?? project.productSellingPoints,
        price: patch.productPrice ?? project.productPrice,
        priceMechanism: patch.productPriceMechanism ?? project.productPriceMechanism,
      };
      if (
        merged.sellingPoints.trim() &&
        (merged.price.trim() || merged.priceMechanism.trim())
      ) {
        patch.productAnalysisStatus = "parsed";
        patch.productAnalysisNote = "产品信息已手动核对保存，拆解与生成包会按这份卖点和价格机制走。";
      } else if (
        project.productAnalysisStatus === "none" &&
        (merged.spec.trim() || merged.sellingPoints.trim() || merged.price.trim())
      ) {
        patch.productAnalysisStatus = "partial";
        patch.productAnalysisNote = "已手动填写部分产品信息，建议补全卖点和价格机制，或上传产品详细分析表自动解析。";
      }
      await db
        .update(schema.projects)
        .set(patch)
        .where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearProductInfo: defineAction({
    description:
      "清空项目的产品信息与已上传的产品详细分析表（产品图保留，需单独删除），换产品前清掉旧卖点价格避免混用。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      await db
        .update(schema.projects)
        .set({
          product: "",
          productSpec: "",
          productSellingPoints: "",
          productIngredients: "",
          productAudience: "",
          productScenes: "",
          productPrice: "",
          productPriceMechanism: "",
          productBrandProof: "",
          productComplianceForbidden: "",
          productAnalysisRawText: "",
          productAnalysisBlobKey: null,
          productAnalysisFileName: "",
          productAnalysisMimeType: "",
          productAnalysisSizeBytes: 0,
          productAnalysisStatus: "none",
          productAnalysisNote: "",
          updatedAt: new Date(),
        })
        .where(eq(schema.projects.id, args.id));
      if (project.productAnalysisBlobKey) {
        await ctx.blobs.delete(project.productAnalysisBlobKey);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestGeminiBreakdown: defineAction({
    description:
      "一键把拆解提示词发给用户自己的 Gemini（云浏览器新开一个对话，先切到输入框下方的「任务」模式再发送，必须附上上传的原视频文件、用户上传/从人物图库选定的人物图、场景图、产品图与产品详细分析表文件（如有），要求 Gemini 出场人物只能用用户上传/选定的人物（不得自创未上传人物或另起称呼）、用用户的人物和场景替换原视频的、产品按分析表卖点价格机制植入、台词按新人物身份关系年龄口吻和产品重新匹配改写、并根据上传人物图的外貌性别年龄身份气质为每个替换人物匹配设计固定声音锁（不取原视频人物声音、不分析继承原人物音色、不输出原视频声音锁表）；附件总数不超过 Gemini 上限10个，超限时优先原视频+人物图+产品图+分析表，没带上的在返回和提示词里明说；Gemini 读不了爆款链接，没有原视频文件时拒绝发送），Gemini 回复后自动回填到项目，不用手动复制粘贴。",
    request: z.object({
      id: z.number().int().positive(),
      prompt: z.string().trim().min(1, "拆解提示词不能为空").max(60000),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      taskId: z.string(),
      error: z.string(),
      droppedAssetNames: z.array(z.string()),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: boolean; taskId: string; error: string; droppedAssetNames: string[] }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      if (project.geminiRunStatus === "running" && !args.force) {
        throw new Error("已经在发给 Gemini 了，正在等它回复，不用重复点。");
      }
      if (!project.sourceVideoBlobKey) {
        throw new Error(
          "Gemini 读不了爆款链接，必须把原视频文件发给它。先在项目里上传原视频文件，再点一键拆解（链接可以留着自己对照，但不能代替视频文件）。",
        );
      }
      const segmentRows = await db
        .select()
        .from(schema.segments)
        .where(eq(schema.segments.projectId, args.id))
        .orderBy(asc(schema.segments.idx));
      const assetRows = await db
        .select()
        .from(schema.projectAssets)
        .where(eq(schema.projectAssets.projectId, args.id))
        .orderBy(asc(schema.projectAssets.id));
      const kindOrder: Record<string, number> = { character: 0, scene: 1, product: 2 };
      const kindLabel: Record<string, string> = {
        character: "人物图",
        scene: "场景图",
        product: "产品图",
      };
      // Gemini 官方单次最多 10 个附件：原视频 + 产品分析表（如有）先占位，
      // 剩下名额按人物图 > 产品图 > 场景图 > 资产文件优先级取（与客户端
      // geminiAttachmentSelection 同一套规则，保证提示词图号与附件一致）；
      // 超限的不带并明说，不拦发送、更不悄悄丢。
      const hasAnalysisFile = Boolean(project.productAnalysisBlobKey);
      const assetSlots = Math.max(
        0,
        GEMINI_MAX_ATTACHMENTS - 1 - (hasAnalysisFile ? 1 : 0),
      );
      const priority = (a: (typeof assetRows)[number]): number => {
        const kindRank = a.kind === "character" ? 0 : a.kind === "product" ? 1 : 2;
        return (a.mimeType.startsWith("image/") ? 0 : 3) + kindRank;
      };
      const rankedAssets = [...assetRows].sort(
        (a, b) => priority(a) - priority(b) || a.id - b.id,
      );
      const selectedAssets = rankedAssets.slice(0, assetSlots);
      const droppedAssets = rankedAssets
        .slice(assetSlots)
        .sort((a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || a.id - b.id);
      const droppedAssetNames = droppedAssets.map(
        (a) => `${kindLabel[a.kind] ?? a.kind}「${a.fileName}」`,
      );
      // 图号顺序固定：人物图、场景图、产品图（同类按上传先后），与提示词一致。
      const imageAssets = selectedAssets
        .filter((a) => a.mimeType.startsWith("image/"))
        .sort((a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || a.id - b.id);
      const fileAssets = selectedAssets
        .filter((a) => !a.mimeType.startsWith("image/"))
        .sort((a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || a.id - b.id);
      const attachmentTotal =
        1 + (hasAnalysisFile ? 1 : 0) + selectedAssets.length;
      const assetLines: string[] = [];
      for (const [i, a] of imageAssets.entries()) {
        assetLines.push(
          `图${i + 1}：${kindLabel[a.kind] ?? a.kind}「${a.fileName}」下载地址 ${await ctx.blobs.getUrl(a.blobKey)}`,
        );
      }
      const assetFileLines: string[] = [];
      for (const a of fileAssets) {
        assetFileLines.push(
          `${kindLabel[a.kind] ?? a.kind}文件「${a.fileName}」（非图片资产文件，没有图号）下载地址 ${await ctx.blobs.getUrl(a.blobKey)}`,
        );
      }
      const countKind = (kind: string) =>
        imageAssets.filter((a) => a.kind === kind).length;
      const sourceVideoMb = (project.sourceVideoSizeBytes / 1024 / 1024).toFixed(1);
      const sourceVideoLine = `原视频文件「${project.sourceVideoFileName}」（${sourceVideoMb}MB，完整原文件）下载地址 ${await ctx.blobs.getUrl(project.sourceVideoBlobKey)}`;
      const analysisLine = hasAnalysisFile
        ? `产品详细分析表文件「${project.productAnalysisFileName}」（${(project.productAnalysisSizeBytes / 1024 / 1024).toFixed(2)}MB，改写卖点与价格机制的依据，不是参考图、不要编图号）下载地址 ${await ctx.blobs.getUrl(project.productAnalysisBlobKey as string)}`
        : "";
      const productSummary = productInfoSummaryLines(project);
      const segmentLines = segmentRows.map(
        (s) =>
          `第${s.idx}段 segmentId=${s.id}，assets 字段现值（回填时原样传回，不要改）：${s.assets}`,
      );
      const now = new Date();
      await db
        .update(schema.projects)
        .set({
          geminiRunStatus: "running",
          geminiRunNote: "",
          geminiRunAt: now,
          geminiPromptText: args.prompt,
          updatedAt: now,
        })
        .where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      const message = [
        `任务：把「爆款复刻流水线」项目「${project.title}」(projectId=${project.id}) 的拆解提示词，直接发给用户自己的 Gemini，拿到回复后自动回填到该项目。用户点了「一键发给 Gemini」，就是不想手动复制粘贴，全程你办完，不要让用户复制、粘贴或回填任何东西。发送方式是用户明确纠正过的，务必照做：新开对话后先选「任务」模式再发送，不要用普通「对话」模式直接发；Gemini 不能直接读取爆款链接，必须把原视频文件作为附件发给它，只发链接等于它没看到视频。用户上传/从人物图库选定的人物图、场景图、产品图和产品分析表也必须随提示词一起发，拆解提示词要求 Gemini 用用户的人物和场景替换原视频的、产品按分析表植入、台词按新人物和产品重新匹配改写，附件缺了这套匹配就做不成。`,
        ``,
        `【怎么做】`,
        `1. 用云浏览器打开 Gemini 网页版（gemini.google.com），账号是用户自己的（yeye niu，通常已登录）。务必点「新对话 / New chat」新开一个对话，不要在旧对话里续聊，也不要发到 Muse工作群或任何其他地方。新对话打开后，先点输入框下方「对话 / 任务」切换里的「任务」，切到任务模式再发送：切对了输入框占位文字会变成「描述任务」、「任务」会呈选中态。确认已在「任务」模式后才进行后面的附件上传与发送；绝不要在普通「对话」模式下直接发。找不到这个切换、或点完仍切不到「任务」模式时，不要凑合用对话模式发，按第 6 步回填 failed，note 写清页面上实际看到什么。`,
        `2. 登录纪律：未登录时只用浏览器保存的登录凭据尝试登录一次；遇到手机/数字验证，把平台提示原样记下来，保住同一浏览器会话原地等用户批准后在同一会话继续，绝不结束任务等新进程重开登录、不点重发/换方式、不重复提交登录。会话保不住或确实登不上时，按第 6 步回填 failed，note 写清卡在哪、需要用户做什么（例如到 App 私聊的云浏览器完成一次登录），不要编造拆解结果。`,
        `3. 附件（顺序不要乱）：先把原视频文件下载到本地，再上传进这个已切到「任务」模式的新对话，然后上传产品详细分析表文件（如附件清单里有，它是改写卖点与价格机制的依据，不是参考图、不要给它编图号），最后按图号顺序上传人物图、场景图、产品图（图1、图2……顺序不要乱，提示词里的图号就是这个附件顺序），资产文件（如有）在参考图之后上传。上传前逐个核对文件名与下面【附件清单】的图号、与拆解提示词里的参考图清单三者一致；对不上就停下按第 6 步回填 failed 说明，不要带着错位图号硬发（Gemini 会把人物/场景/产品对应错）。下载地址在下面【附件清单】里；地址打不开时，也可以用 artifact 工具调用本空间的 getBoard 动作（today 传今天上海日期）重新取该项目的 sourceVideo.url、productInfo.file.url 与 assets[].url 再下载。原视频文件是必需附件：Gemini 读不了爆款链接。原视频可能是 100MB 以上的大文件，下载时耐心等它下完整、核对文件大小与附件清单一致再上传，不要截断、不要只传一部分。先原样上传完整文件；Gemini 官方限制：单个视频最大 2GB、单次最多 10 个附件（本次附件数已校验在 10 个以内）、免费版视频总时长最长 5 分钟（Pro/Ultra 1 小时）。只有 Gemini 明确因文件过大拒绝附件时，才把副本压到它能接受的大小再传（保住完整时长、声音和尽量清晰的画面，不要裁剪时长），并在回填 note 里注明压过；若因时长超过免费版 5 分钟被拒，不要擅自裁剪视频，按第 6 步回填 failed 并写清平台原话，让用户决定。视频附件实在传不上去就不要硬发纯文字提示词、也不要只发链接凑数（它没看到视频会编），直接按第 6 步回填 failed 说明附件失败原因和平台原话。人物图、场景图、产品图和产品详细分析表文件都是本次匹配复刻的必需附件（Gemini 要用用户的人物和场景替换原视频的、按分析表匹配产品和台词）：任何一张参考图或分析表文件传不上，先重试一次，仍传不上就不要硬发（缺图发送会让它照搬原视频人物场景或编卖点价格），按第 6 步回填 failed，note 写清哪张图/哪个文件没带上和平台原话。非图片资产文件传不上时可以在提示词前面加一句说明哪个文件没带上、其余原文不动继续发送，并在回填 note 里注明。`,
        `4. 确认仍在「任务」模式、原视频文件、人物图、场景图、产品图、产品详细分析表文件（如有）附件全部挂上且图号顺序与提示词一致后，把下面【拆解提示词全文】一字不改地发出去（资产文件缺失说明除外）。发送后耐心等 Gemini 回复完整生成结束（九栏分镜表很长，可能要几分钟）；出现「继续生成」就点继续并把几部分拼成完整一份，不要只拿一半。`,
        `5. 回复完整后，调用本空间的 saveGeminiBreakdown 动作回填：{ id: ${project.id}, status: "done", breakdownText: Gemini 回复全文原文（一字不改、不总结、不润色、不删减）, conversationUrl: 这个 Gemini 任务对话的链接（拿得到才传，拿不到传空字符串）, note: "" 或附件缺失等需要用户知道的一句话 }。`,
        `6. 任何一步失败（登不上、切不到「任务」模式、额度用完、Gemini 拒绝、原视频文件附件传不上、等太久没回复），调用 saveGeminiBreakdown 回填 { id: ${project.id}, status: "failed", note: 具体卡在哪、平台原话、需要用户做什么 }，绝不自己编一份拆解冒充 Gemini 回复，也绝不退回普通对话模式或只发链接凑数。`,
        `7. 回填完拆解后，再顺手把每段的生成提示词和台词分发到各段，省得用户手动拆：从 Gemini 回复的「四、每段的豆包生成提示词」和分镜表台词栏里，逐段提取提示词与台词。提示词必须是整段详细版：按九栏分镜表逐个分镜写全段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作首帧→中段→尾帧、台词说话人原话口型情绪、音效与背景音乐、参考图图号与人物/场景/产品一致性、无字幕无文字无水印；绝不许把提示词摘要成单条简略概括，「四」里写得比九栏分镜表简略时，以分镜表为准逐镜拼装补全再回填，对下面每段调用 updateSegment { id: segmentId, prompt: 该段提示词原文, dialogue: 该段台词原文, assets: 该段 assets 现值若是用户手写的说明就原样传回，若是自动生成/默认占位就传空字符串（页面会按该段分镜内容自动生成资产图补充说明，不要自己编）}。分发时卖点、价格、赠品等数字一字不改照 Gemini 回复与产品分析表，不许改价或换卖点。提取不准、对应不上的段就跳过不填，绝不自己编提示词或台词。另外逐段看 Gemini 标注的「本段是否出现产品」，标注了的段调用 setSegmentProductPresence（id 传 segmentId，productPresence 出现填 yes、不出现填 no）；没标注的段不调用，保持自动判断。分发提示词时，每段提示词里本段出场人物的「固定声音锁」全文必须原样保留、一字不改（同一人物各段的声音锁必须完全一致，删掉或改写会让不同段生成音色不一致），台词说话人标注要对应到各自的声音锁；Gemini 回复改写方案里的「固定声音锁档案表」不要改动，saveGeminiBreakdown 会自动把档案解析进项目；声音锁档案表只能有用户上传/选定的人物、人物名与人物图名一致，声音应是按上传人物形象（外貌、性别、年龄、身份、气质）匹配设计的，若回复里出现原视频声音锁表、或明显在分析/继承原视频人物音色，不要自己改写冒充，在 saveGeminiBreakdown 的 note 里提醒用户这份拆解声音锁没按人物形象设计、建议重新发。分发时台词说话人只能是用户上传/选定的人物（图号+人物图名原样）；若 Gemini 回复里出现没上传过的人物或自创称呼，不要自己改写冒充，在 saveGeminiBreakdown 的 note 里提醒用户这份拆解出现了未上传人物、建议重新发。若 Gemini 回复明显没按人物图/场景图替换、或整句照搬原视频台词、或用了原产品卖点价格，不要自己改写冒充，在 saveGeminiBreakdown 的 note 里提醒用户这份拆解没匹配好、建议重新发。分发完不用再改项目状态，saveGeminiBreakdown 已处理。`,
        ``,
        `【项目信息】标题：${project.title}；目标产品：${project.product || "（未填）"}；总时长：${project.totalSeconds}秒；爆款链接：${project.sourceUrl || "（无）"}（链接仅供用户自己对照，Gemini 读不了，不要指望它打开链接，一律以附件的原视频文件为准）`,
        ...(productSummary.length
          ? [`【产品信息（来自产品详细分析表，改写卖点与价格机制以此为准，数字不得改）】`, ...productSummary]
          : [`【产品信息】尚未上传产品详细分析表/未填写产品信息，提示词里如有说明照提示词发，不要自己补产品卖点价格。`]),
        `【附件清单】共 ${attachmentTotal} 个（Gemini 上限 ${GEMINI_MAX_ATTACHMENTS} 个）：原视频 1 个${hasAnalysisFile ? " + 产品详细分析表 1 个" : ""} + 人物图 ${countKind("character")} 张 + 场景图 ${countKind("scene")} 张 + 产品图 ${countKind("product")} 张${fileAssets.length ? ` + 资产文件 ${fileAssets.length} 个` : ""}。人物/场景/产品图是用户选定要替换进复刻的，提示词图号与下面顺序一致。`,
        sourceVideoLine,
        ...(analysisLine ? [analysisLine] : []),
        ...(assetLines.length ? assetLines : ["资产参考图：无（用户还没选人物/场景/产品图，提示词里已说明待补）"]),
        ...assetFileLines,
        ...(droppedAssetNames.length
          ? [`附件超限没带上的（提示词里已明说不要引用，不要擅自补发）：${droppedAssetNames.join("、")}`]
          : []),
        `【分段清单】`,
        ...segmentLines,
        ``,
        `【拆解提示词全文】`,
        args.prompt,
      ].join("\n");
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "saveGeminiBreakdown",
      });
      if (!result.ok) {
        await db
          .update(schema.projects)
          .set({
            geminiRunStatus: "failed",
            geminiRunNote: `没能启动发送任务：${result.error}。可以再点一次「一键发给 Gemini」，或用复制提示词手动发。`,
            geminiRunAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(schema.projects.id, args.id));
        ctx.invalidateQueries();
        return { ok: false, taskId: "", error: result.error, droppedAssetNames };
      }
      return { ok: true, taskId: result.taskId, error: "", droppedAssetNames };
    },
  }),

  saveGeminiBreakdown: defineAction({
    description:
      "回填一键 Gemini 拆解的结果：done 时把 Gemini 回复原文存入项目拆解结果并推进状态，failed 时记录卡住的原因供用户处理。",
    request: z.object({
      id: z.number().int().positive(),
      status: z.enum(["done", "failed"]),
      breakdownText: z.string().max(200000).default(""),
      note: z.string().trim().max(1000).default(""),
      conversationUrl: z.string().trim().max(500).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      const now = new Date();
      if (args.status === "done") {
        if (!args.breakdownText.trim()) {
          throw new Error("Gemini 回复是空的，不能回填，请确认拿到完整回复后再存。");
        }
        await db
          .update(schema.projects)
          .set({
            breakdownText: args.breakdownText,
            geminiRunStatus: "done",
            geminiRunNote: args.note,
            geminiRunAt: now,
            ...(args.conversationUrl
              ? { geminiConversationUrl: args.conversationUrl }
              : {}),
            status:
              project.status === "pending_breakdown" ? "broken_down" : project.status,
            updatedAt: now,
          })
          .where(eq(schema.projects.id, args.id));
        // Gemini 按上传人物形象匹配设计的固定声音锁档案表，解析进项目供编辑与生成包引用。
        await mergeVoiceProfilesFromBreakdown(ctx, args.id, args.breakdownText);
      } else {
        await db
          .update(schema.projects)
          .set({
            geminiRunStatus: "failed",
            geminiRunNote: args.note || "发给 Gemini 时卡住了，原因未注明，可以再试一次或手动复制发送。",
            geminiRunAt: now,
            updatedAt: now,
          })
          .where(eq(schema.projects.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteProject: defineAction({
    description: "删除一个复刻项目及其全部分段、上传的资产文件与产品详细分析表（已消耗的额度记录保留）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const assetRows = await db
        .select()
        .from(schema.projectAssets)
        .where(eq(schema.projectAssets.projectId, args.id));
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.id));
      await Promise.all([
        ...assetRows.map((a) => ctx.blobs.delete(a.blobKey)),
        ...(project?.sourceVideoBlobKey
          ? [ctx.blobs.delete(project.sourceVideoBlobKey)]
          : []),
        ...(project?.productAnalysisBlobKey
          ? [ctx.blobs.delete(project.productAnalysisBlobKey)]
          : []),
      ]);
      await cleanupSourceVideoChunks(ctx, args.id);
      await db.batch([
        db.delete(schema.projectAssets).where(eq(schema.projectAssets.projectId, args.id)),
        db.delete(schema.voiceProfiles).where(eq(schema.voiceProfiles.projectId, args.id)),
        db.delete(schema.segments).where(eq(schema.segments.projectId, args.id)),
        db.delete(schema.projects).where(eq(schema.projects.id, args.id)),
      ]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  uploadSourceVideo: defineAction({
    description:
      "给项目上传要复刻的原视频文件（MP4/MOV/WEBM等，对齐 Gemini 官方上限单个最大2GB），一键 Gemini 拆解必需（Gemini 读不了爆款链接）；再次上传会替换旧视频。页面上走分片上传（startSourceVideoUpload 起头，最大2GB），这个单次入口留给直接传较小文件的调用。",
    request: z.object({
      projectId: z.number().int().positive(),
      fileName: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(100).default(""),
      dataBase64: z.string().min(1).max(280_000_000, "视频太大了，单次入口最大约200MB，更大的请在页面分片上传（最大2GB）"),
    }),
    response: z.object({ sourceVideo: sourceVideoOut }),
    async handler(ctx, args): Promise<{ sourceVideo: z.infer<typeof sourceVideoOut> }> {
      const mimeType = resolveVideoMimeType(args.fileName, args.mimeType);
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      } catch {
        throw new Error("视频文件读取失败，请重新选择文件上传");
      }
      if (bytes.length === 0) throw new Error("这个视频文件是空的，请换一个文件");
      if (bytes.length > MAX_SOURCE_VIDEO_BYTES) {
        throw new Error("视频太大了，超过 Gemini 官方单个视频 2GB 上限，请换一个 2GB 以内的原视频");
      }
      const sourceVideo = await attachSourceVideo(
        ctx,
        args.projectId,
        args.fileName,
        mimeType,
        bytes.length,
        bytes,
      );
      return { sourceVideo };
    },
  }),

  startSourceVideoUpload: defineAction({
    description:
      "开始分片上传原视频（对齐 Gemini 官方上限最大2GB，每片8MB）：先登记文件名和总大小，拿到 uploadId 后逐片调 uploadSourceVideoChunk，最后调 finishSourceVideoUpload 拼装。",
    request: z.object({
      projectId: z.number().int().positive(),
      fileName: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(100).default(""),
      totalBytes: z
        .number()
        .int()
        .positive("这个视频文件是空的，请换一个文件")
        .max(MAX_SOURCE_VIDEO_BYTES, "视频太大了，超过 Gemini 官方单个视频 2GB 上限，请换一个 2GB 以内的原视频"),
      totalChunks: z.number().int().min(1).max(256),
    }),
    response: z.object({ uploadId: z.string(), chunkBytes: z.number() }),
    async handler(ctx, args): Promise<{ uploadId: string; chunkBytes: number }> {
      resolveVideoMimeType(args.fileName, args.mimeType);
      const expectedChunks = Math.ceil(args.totalBytes / SOURCE_VIDEO_CHUNK_BYTES);
      if (args.totalChunks !== expectedChunks) {
        throw new Error("分片数量对不上，请重新选择文件上传");
      }
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      // 新上传开始前清掉这个项目上次中断遗留的分片，免得越攒越多。
      await cleanupSourceVideoChunks(ctx, args.projectId);
      return { uploadId: crypto.randomUUID(), chunkBytes: SOURCE_VIDEO_CHUNK_BYTES };
    },
  }),

  uploadSourceVideoChunk: defineAction({
    description: "上传原视频的其中一片（每片最大8MB），index 从 0 开始按顺序传。",
    request: z.object({
      projectId: z.number().int().positive(),
      uploadId: z.string().regex(/^[0-9a-f-]{36}$/i, "上传编号不对，请重新选择文件上传"),
      index: z.number().int().min(0).max(255),
      dataBase64: z.string().min(1).max(11_200_000, "这一片太大了，请重新选择文件上传"),
    }),
    response: z.object({ ok: z.literal(true), index: z.number(), receivedBytes: z.number() }),
    async handler(
      ctx,
      args,
    ): Promise<{ ok: true; index: number; receivedBytes: number }> {
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      } catch {
        throw new Error("这一片读取失败，请重新上传");
      }
      if (bytes.length === 0 || bytes.length > SOURCE_VIDEO_CHUNK_BYTES) {
        throw new Error("这一片大小不对，请重新选择文件上传");
      }
      const db = ctx.db<typeof schema>();
      // 同一片重传（重试）直接覆盖，不留重复行。
      await db
        .delete(schema.sourceVideoChunks)
        .where(
          and(
            eq(schema.sourceVideoChunks.projectId, args.projectId),
            eq(schema.sourceVideoChunks.uploadId, args.uploadId),
            eq(schema.sourceVideoChunks.idx, args.index),
          ),
        );
      await db.insert(schema.sourceVideoChunks).values({
        projectId: args.projectId,
        uploadId: args.uploadId,
        idx: args.index,
        dataBase64: args.dataBase64,
        sizeBytes: bytes.length,
        createdAt: new Date(),
      });
      return { ok: true, index: args.index, receivedBytes: bytes.length };
    },
  }),

  finishSourceVideoUpload: defineAction({
    description:
      "分片全部传完后拼装成完整原视频并挂到项目上（替换旧视频），拼装后可播放预览、也可作为附件发给 Gemini 拆解。",
    request: z.object({
      projectId: z.number().int().positive(),
      uploadId: z.string().regex(/^[0-9a-f-]{36}$/i, "上传编号不对，请重新选择文件上传"),
      fileName: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(100).default(""),
      totalBytes: z
        .number()
        .int()
        .positive("这个视频文件是空的，请换一个文件")
        .max(MAX_SOURCE_VIDEO_BYTES, "视频太大了，超过 Gemini 官方单个视频 2GB 上限，请换一个 2GB 以内的原视频"),
      totalChunks: z.number().int().min(1).max(256),
    }),
    response: z.object({ sourceVideo: sourceVideoOut }),
    async handler(ctx, args): Promise<{ sourceVideo: z.infer<typeof sourceVideoOut> }> {
      const mimeType = resolveVideoMimeType(args.fileName, args.mimeType);
      if (args.totalChunks !== Math.ceil(args.totalBytes / SOURCE_VIDEO_CHUNK_BYTES)) {
        throw new Error("分片数量对不上，请重新选择文件上传");
      }
      const db = ctx.db<typeof schema>();
      const chunkRows = await db
        .select()
        .from(schema.sourceVideoChunks)
        .where(
          and(
            eq(schema.sourceVideoChunks.projectId, args.projectId),
            eq(schema.sourceVideoChunks.uploadId, args.uploadId),
          ),
        )
        .orderBy(asc(schema.sourceVideoChunks.idx));
      const receivedBytes = chunkRows.reduce((n, c) => n + c.sizeBytes, 0);
      const complete =
        chunkRows.length === args.totalChunks &&
        chunkRows.every((c, i) => c.idx === i) &&
        receivedBytes === args.totalBytes;
      if (!complete) {
        throw new Error(
          `原视频没传完整（应到 ${args.totalBytes} 字节，实际 ${receivedBytes} 字节），请重新上传`,
        );
      }
      const parts: Uint8Array[] = chunkRows.map((c) =>
        Uint8Array.from(atob(c.dataBase64), (ch) => ch.charCodeAt(0)),
      );
      const whole = new Blob(parts, { type: mimeType });
      if (whole.size !== args.totalBytes) {
        throw new Error("原视频拼装后大小对不上，请重新上传");
      }
      const sourceVideo = await attachSourceVideo(
        ctx,
        args.projectId,
        args.fileName,
        mimeType,
        args.totalBytes,
        whole,
      );
      await cleanupSourceVideoChunks(ctx, args.projectId);
      return { sourceVideo };
    },
  }),

  abortSourceVideoUpload: defineAction({
    description: "放弃一次没传完的原视频分片上传，清掉已传的分片。",
    request: z.object({
      projectId: z.number().int().positive(),
      uploadId: z.string().regex(/^[0-9a-f-]{36}$/i),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await cleanupSourceVideoChunks(ctx, args.projectId);
      return { ok: true };
    },
  }),

  deleteSourceVideo: defineAction({
    description: "删除项目里上传的原视频文件（爆款链接保留）。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      await cleanupSourceVideoChunks(ctx, args.projectId);
      if (project?.sourceVideoBlobKey) {
        await ctx.blobs.delete(project.sourceVideoBlobKey);
        await db
          .update(schema.projects)
          .set({
            sourceVideoBlobKey: null,
            sourceVideoFileName: "",
            sourceVideoMimeType: "",
            sourceVideoSizeBytes: 0,
            updatedAt: new Date(),
          })
          .where(eq(schema.projects.id, args.projectId));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  uploadAsset: defineAction({
    description:
      "给项目上传一张资产图或文件（人物图/场景图/产品图，单个最大10MB），存入项目资产库供预览和每段引用。",
    request: z.object({
      projectId: z.number().int().positive(),
      kind: assetKind,
      fileName: z.string().trim().min(1, "文件名不能为空").max(200),
      mimeType: z.string().trim().max(100).default(""),
      dataBase64: z.string().min(1).max(14_000_000, "文件太大了，单个文件最大10MB"),
    }),
    response: z.object({ asset: assetOut }),
    async handler(ctx, args): Promise<{ asset: z.infer<typeof assetOut> }> {
      const db = ctx.db<typeof schema>();
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("找不到这个项目，请刷新后重试");
      const existing = await db
        .select()
        .from(schema.projectAssets)
        .where(eq(schema.projectAssets.projectId, args.projectId));
      if (existing.length >= 60) throw new Error("这个项目的资产文件已达60个上限，先删掉不用的再上传");
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.from(atob(args.dataBase64), (c) => c.charCodeAt(0));
      } catch {
        throw new Error("文件读取失败，请重新选择文件上传");
      }
      if (bytes.length === 0) throw new Error("这个文件是空的，请换一个文件");
      if (bytes.length > 10 * 1024 * 1024) throw new Error("文件太大了，单个文件最大10MB");
      const ext = args.fileName.includes(".")
        ? args.fileName.slice(args.fileName.lastIndexOf(".")).replace(/[^a-zA-Z0-9.]/g, "")
        : "";
      const blobKey = `assets/${args.projectId}/${crypto.randomUUID()}${ext}`;
      await ctx.blobs.put(blobKey, bytes, {
        contentType: args.mimeType || "application/octet-stream",
      });
      const [inserted] = await db
        .insert(schema.projectAssets)
        .values({
          projectId: args.projectId,
          kind: args.kind,
          blobKey,
          fileName: args.fileName,
          mimeType: args.mimeType,
          sizeBytes: bytes.length,
          createdAt: new Date(),
        })
        .returning();
      if (!inserted) throw new Error("上传失败，请重试");
      ctx.invalidateQueries();
      return {
        asset: {
          id: inserted.id,
          projectId: inserted.projectId,
          kind: inserted.kind,
          fileName: inserted.fileName,
          mimeType: inserted.mimeType,
          sizeBytes: inserted.sizeBytes,
          url: await ctx.blobs.getUrl(blobKey),
        },
      };
    },
  }),

  deleteAsset: defineAction({
    description: "删除项目里上传的一张资产图或文件。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [asset] = await db
        .select()
        .from(schema.projectAssets)
        .where(eq(schema.projectAssets.id, args.id));
      if (asset) {
        await ctx.blobs.delete(asset.blobKey);
        await db
          .delete(schema.projectAssets)
          .where(eq(schema.projectAssets.id, args.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setSegmentAssetRefs: defineAction({
    description:
      "设置某一段生成时参考哪些已上传资产图（传资产id数组；传null恢复默认全部参考），豆包生成包会按勾选标注图号。",
    request: z.object({
      id: z.number().int().positive(),
      assetIds: z.array(z.number().int().positive()).max(60).nullable(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const [seg] = await db
        .select()
        .from(schema.segments)
        .where(eq(schema.segments.id, args.id));
      if (!seg) throw new Error("找不到这一段，请刷新后重试");
      let assetRefs: string | null = null;
      if (args.assetIds !== null) {
        const projectAssets = await db
          .select()
          .from(schema.projectAssets)
          .where(eq(schema.projectAssets.projectId, seg.projectId));
        const valid = new Set(projectAssets.map((a) => a.id));
        assetRefs = JSON.stringify(args.assetIds.filter((id) => valid.has(id)));
      }
      await db
        .update(schema.segments)
        .set({ assetRefs, updatedAt: new Date() })
        .where(eq(schema.segments.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setSegmentProductPresence: defineAction({
    description:
      "标注某一段是否出现产品（yes=有产品，生成包带产品图并把产品写进提示词；no=无产品，生成包不带产品图且明确禁止出现产品；auto=按拆解结果自动判断）。",
    request: z.object({
      id: z.number().int().positive(),
      productPresence: z.enum(["auto", "yes", "no"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.segments)
        .set({ productPresence: args.productPresence, updatedAt: new Date() })
        .where(eq(schema.segments.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateSegment: defineAction({
    description: "保存某一段的详细生成提示词（按九栏分镜表逐镜写全详情）、台词与资产图说明。",
    request: z.object({
      id: z.number().int().positive(),
      prompt: z.string().max(30000),
      dialogue: z.string().max(5000),
      assets: z.string().max(1000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.segments)
        .set({
          prompt: args.prompt,
          dialogue: args.dialogue,
          assets: args.assets,
          updatedAt: new Date(),
        })
        .where(eq(schema.segments.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setSegmentStatus: defineAction({
    description:
      "标记分段生成状态（待生成/已提交豆包生成/已生成/失败重做）；提交生成时自动扣减一个今日还有免费额度的豆包账号（指定的账号额度已用完会自动切换到下一个还有额度的账号，全部用完时拒绝并提示明天再生成），失败后重新提交再扣一条。",
    request: z.object({
      id: z.number().int().positive(),
      status: genStatus,
      today: dateKey,
      accountId: z.number().int().positive().optional(),
    }),
    response: z.object({
      ok: z.literal(true),
      consumed: z.boolean(),
      accountId: z.number().nullable(),
      accountNickname: z.string(),
      switched: z.boolean(),
    }),
    async handler(
      ctx,
      args,
    ): Promise<{
      ok: true;
      consumed: boolean;
      accountId: number | null;
      accountNickname: string;
      switched: boolean;
    }> {
      const db = ctx.db<typeof schema>();
      const [seg] = await db
        .select()
        .from(schema.segments)
        .where(eq(schema.segments.id, args.id));
      if (!seg) throw new Error("找不到这一段，请刷新后重试");
      // 提交生成消耗一条额度；从待生成/失败直接标已生成同样视为已消耗过一条。
      const consumed =
        (args.status === "submitted" && seg.genStatus !== "submitted") ||
        (args.status === "generated" &&
          (seg.genStatus === "pending" || seg.genStatus === "failed"));
      let consumedAccountId: number | null = null;
      let consumedNickname = "";
      let switched = false;
      if (consumed) {
        // 账号自动切换：优先用页面自动分配/手动改选的账号，它今日额度
        // 已用完（剩余0）就自动切到下一个还有额度的账号；全部用完拒绝扣减。
        const accountRows = await db
          .select()
          .from(schema.doubaoAccounts)
          .orderBy(asc(schema.doubaoAccounts.id));
        if (accountRows.length === 0) {
          throw new Error("账号池为空，先添加豆包账号再标记生成。");
        }
        const ledger = await db
          .select()
          .from(schema.quotaLedger)
          .where(eq(schema.quotaLedger.date, args.today));
        const remainingOf = (a: (typeof accountRows)[number]) =>
          a.dailyTotal - ledger.filter((l) => l.accountId === a.id).length;
        const requested =
          args.accountId !== undefined
            ? accountRows.find((a) => a.id === args.accountId)
            : undefined;
        const pick =
          requested && remainingOf(requested) > 0
            ? requested
            : accountRows.find((a) => remainingOf(a) > 0);
        if (!pick) {
          throw new Error("今日额度已用完，明天再生成（每天0点自动重置）。");
        }
        switched = Boolean(requested && requested.id !== pick.id);
        consumedAccountId = pick.id;
        consumedNickname = pick.nickname;
        await db.insert(schema.quotaLedger).values({
          date: args.today,
          segmentId: seg.id,
          projectId: seg.projectId,
          accountId: pick.id,
          createdAt: new Date(),
        });
      }
      await db
        .update(schema.segments)
        .set({ genStatus: args.status, updatedAt: new Date() })
        .where(eq(schema.segments.id, args.id));
      // 项目状态随生成进度自动推进（不覆盖待剪辑/已完成）。
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, seg.projectId));
      if (project && (project.status === "broken_down" || project.status === "pending_breakdown")) {
        if (args.status === "submitted" || args.status === "generated") {
          await db
            .update(schema.projects)
            .set({ status: "generating", updatedAt: new Date() })
            .where(eq(schema.projects.id, project.id));
        }
      }
      if (project && project.status === "generating") {
        const siblings = await db
          .select()
          .from(schema.segments)
          .where(eq(schema.segments.projectId, project.id));
        const allDone = siblings.every((s) =>
          s.id === seg.id ? args.status === "generated" : s.genStatus === "generated",
        );
        if (allDone) {
          await db
            .update(schema.projects)
            .set({ status: "pending_edit", updatedAt: new Date() })
            .where(eq(schema.projects.id, project.id));
        }
      }
      ctx.invalidateQueries();
      return {
        ok: true,
        consumed,
        accountId: consumedAccountId,
        accountNickname: consumedNickname,
        switched,
      };
    },
  }),

  createAccount: defineAction({
    description: "往豆包账号池添加一个自有账号，只记昵称、备注与每日免费条数，不涉及密码。",
    request: z.object({
      nickname: z.string().trim().min(1, "请填写账号昵称").max(60),
      note: z.string().trim().max(120).default(""),
      dailyTotal: z.number().int().min(0).max(99).default(4),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [inserted] = await db
        .insert(schema.doubaoAccounts)
        .values({
          nickname: args.nickname,
          note: args.note,
          dailyTotal: args.dailyTotal,
          createdAt: new Date(),
        })
        .returning();
      if (!inserted) throw new Error("添加账号失败，请重试");
      ctx.invalidateQueries();
      return { id: inserted.id };
    },
  }),

  updateAccount: defineAction({
    description: "更新豆包账号的昵称、备注或每日免费条数。",
    request: z.object({
      id: z.number().int().positive(),
      nickname: z.string().trim().min(1).max(60).optional(),
      note: z.string().trim().max(120).optional(),
      dailyTotal: z.number().int().min(0).max(99).optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      const patch: Partial<typeof schema.doubaoAccounts.$inferInsert> = {};
      if (args.nickname !== undefined) patch.nickname = args.nickname;
      if (args.note !== undefined) patch.note = args.note;
      if (args.dailyTotal !== undefined) patch.dailyTotal = args.dailyTotal;
      await db
        .update(schema.doubaoAccounts)
        .set(patch)
        .where(eq(schema.doubaoAccounts.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteAccount: defineAction({
    description: "从账号池移除一个豆包账号（历史额度记录保留）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.doubaoAccounts)
        .where(eq(schema.doubaoAccounts.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
