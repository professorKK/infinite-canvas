import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const canvases = sqliteTable("canvases", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  doc: text("doc").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  kind: text("kind", { enum: ["image", "video", "audio"] }).notNull(),
  name: text("name").notNull(),
  blobKey: text("blob_key").notNull(),
  /** 节点缩略图（≤768px）的 blob key，客户端生成一次后存回，之后打开直接加载小图 */
  thumbBlobKey: text("thumb_blob_key"),
  fileRel: text("file_rel"),
  contentType: text("content_type").notNull(),
  width: integer("width").notNull().default(0),
  height: integer("height").notNull().default(0),
  duration: real("duration").notNull().default(0),
  source: text("source").notNull().default("upload"),
  createdAt: integer("created_at").notNull(),
});

export const jobs = sqliteTable("jobs", {
  id: text("id").primaryKey(),
  canvasId: text("canvas_id").notNull(),
  targetNodeId: text("target_node_id").notNull(),
  kind: text("kind", { enum: ["image", "video"] }).notNull(),
  status: text("status", { enum: ["running", "done", "failed", "cancelled"] }).notNull(),
  prompt: text("prompt").notNull(),
  resultAssetId: text("result_asset_id"),
  extraAssetIds: text("extra_asset_ids").notNull().default("[]"),
  error: text("error"),
  /** 本次生成实际发给模型的参考图 JSON：[{assetId,label}]，顺序即发送顺序 */
  sentRefs: text("sent_refs").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  provider: text("provider", { enum: ["muse", "third"] }).notNull().default("muse"),
  apiUrl: text("api_url").notNull().default(""),
  apiKey: text("api_key").notNull().default(""),
  imageModel: text("image_model").notNull().default(""),
  videoModel: text("video_model").notNull().default(""),
  textModel: text("text_model").notNull().default(""),
});
