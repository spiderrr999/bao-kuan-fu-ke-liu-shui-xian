import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  sourceUrl: text("source_url").notNull().default(""),
  // Uploaded original viral video file (alternative/complement to sourceUrl).
  sourceVideoBlobKey: text("source_video_blob_key"),
  sourceVideoFileName: text("source_video_file_name").notNull().default(""),
  sourceVideoMimeType: text("source_video_mime_type").notNull().default(""),
  sourceVideoSizeBytes: integer("source_video_size_bytes").notNull().default(0),
  product: text("product").notNull().default(""),
  // 产品详细分析表：上传 Excel/CSV/Word/PDF/图片/文本后解析出的结构化信息，
  // 全部可编辑；Gemini 改写与豆包生成包都以这里的卖点和价格机制为准，
  // 换产品重新上传分析表即整体替换。
  productSpec: text("product_spec").notNull().default(""),
  productSellingPoints: text("product_selling_points").notNull().default(""),
  productIngredients: text("product_ingredients").notNull().default(""),
  productAudience: text("product_audience").notNull().default(""),
  productScenes: text("product_scenes").notNull().default(""),
  productPrice: text("product_price").notNull().default(""),
  productPriceMechanism: text("product_price_mechanism").notNull().default(""),
  productBrandProof: text("product_brand_proof").notNull().default(""),
  productComplianceForbidden: text("product_compliance_forbidden")
    .notNull()
    .default(""),
  productAnalysisRawText: text("product_analysis_raw_text").notNull().default(""),
  productAnalysisBlobKey: text("product_analysis_blob_key"),
  productAnalysisFileName: text("product_analysis_file_name").notNull().default(""),
  productAnalysisMimeType: text("product_analysis_mime_type").notNull().default(""),
  productAnalysisSizeBytes: integer("product_analysis_size_bytes")
    .notNull()
    .default(0),
  productAnalysisStatus: text("product_analysis_status", {
    enum: ["none", "parsed", "partial", "failed"],
  })
    .notNull()
    .default("none"),
  productAnalysisNote: text("product_analysis_note").notNull().default(""),
  totalSeconds: integer("total_seconds").notNull().default(30),
  status: text("status", {
    enum: ["pending_breakdown", "broken_down", "generating", "pending_edit", "done"],
  })
    .notNull()
    .default("pending_breakdown"),
  breakdownText: text("breakdown_text").notNull().default(""),
  // One-click Gemini breakdown run: idle/running/done/failed, with the last
  // prompt sent, a failure/completion note, and the Gemini conversation link.
  geminiRunStatus: text("gemini_run_status", {
    enum: ["idle", "running", "done", "failed"],
  })
    .notNull()
    .default("idle"),
  geminiRunNote: text("gemini_run_note").notNull().default(""),
  geminiRunAt: integer("gemini_run_at", { mode: "timestamp_ms" }),
  geminiConversationUrl: text("gemini_conversation_url").notNull().default(""),
  geminiPromptText: text("gemini_prompt_text").notNull().default(""),
  compliance: text("compliance").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const segments = sqliteTable("segments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  idx: integer("idx").notNull(),
  prompt: text("prompt").notNull().default(""),
  dialogue: text("dialogue").notNull().default(""),
  assets: text("assets").notNull().default(""),
  // JSON array of project_assets ids this segment references; null = all project assets.
  assetRefs: text("asset_refs"),
  // Whether the product appears in this segment: auto = detect from the
  // breakdown/prompt, yes/no = user (or Gemini annotation) decided explicitly.
  productPresence: text("product_presence", { enum: ["auto", "yes", "no"] })
    .notNull()
    .default("auto"),
  genStatus: text("gen_status", {
    enum: ["pending", "submitted", "generated", "failed"],
  })
    .notNull()
    .default("pending"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const projectAssets = sqliteTable("project_assets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  kind: text("kind", { enum: ["character", "scene", "product"] }).notNull(),
  blobKey: text("blob_key").notNull(),
  fileName: text("file_name").notNull(),
  mimeType: text("mime_type").notNull().default(""),
  sizeBytes: integer("size_bytes").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 固定声音锁：每个替换人物一份声音档案（性别/年龄段/音色/口音/语速/语气习惯/
// 标志性说话方式）。声音不取自原视频人物：Gemini 拆解时根据用户上传人物图的
// 外貌、性别、年龄、身份、气质，为每个替换人物自行匹配设计一个固定声音并
// 自动回填，项目里可编辑；每段豆包生成包原样带上本段出场人物的声音锁全文，
// 同一人物每段一字不差、全程锁定不变，防串音色。
export const voiceProfiles = sqliteTable("voice_profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  name: text("name").notNull(),
  gender: text("gender").notNull().default(""),
  ageRange: text("age_range").notNull().default(""),
  timbre: text("timbre").notNull().default(""),
  accent: text("accent").notNull().default(""),
  pace: text("pace").notNull().default(""),
  toneHabit: text("tone_habit").notNull().default(""),
  signature: text("signature").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const quotaDays = sqliteTable("quota_days", {
  date: text("date").primaryKey(),
  total: integer("total").notNull().default(4),
});

export const doubaoAccounts = sqliteTable("doubao_accounts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  nickname: text("nickname").notNull(),
  note: text("note").notNull().default(""),
  dailyTotal: integer("daily_total").notNull().default(4),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const quotaLedger = sqliteTable("quota_ledger", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(),
  segmentId: integer("segment_id").notNull(),
  projectId: integer("project_id").notNull(),
  accountId: integer("account_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 原视频分片上传的暂存片（每片 8MB 的 base64）：ctx.blobs 只能写不能读回字节，
// 分片先存这里，传完拼装成完整文件存入 blobs 后立即删掉这些行。
export const sourceVideoChunks = sqliteTable("source_video_chunks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id").notNull(),
  uploadId: text("upload_id").notNull(),
  idx: integer("idx").notNull(),
  dataBase64: text("data_base64").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
