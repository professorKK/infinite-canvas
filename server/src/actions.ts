// 无限画布 actions.
//
// Generation channels:
// - 文本：ctx.inference.complete 直连（参考图以 base64 真传）
// - 无参考图生图：ctx.tool.generate_media 直连
// - 带参考图生图 / 生视频：ctx.agent.spawnTask 后台 agent 用 media 工具
// 真传原图文件生成，结果经 completeGeneration 回调落盘
// - 第三方模型：用户在设置里配置后走 OpenAI 兼容接口（默认不用）

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, gte, inArray, or } from "drizzle-orm";

import { privileged } from "@space/privileged";
import { MEDIA_ROOT, PACKAGE_FILES, SPACE_SLUG } from "./package-files";
import * as schema from "./schema";

const assetOut = z.object({
id: z.string(),
kind: z.enum(["image", "video", "audio"]),
name: z.string(),
url: z.string(),
thumbUrl: z.string(),
blobKey: z.string(),
fileRel: z.string().nullable(),
contentType: z.string(),
width: z.number(),
height: z.number(),
duration: z.number(),
source: z.string(),
createdAt: z.number(),
});
type AssetOut = z.infer<typeof assetOut>;

const genResult = z.object({
mode: z.enum(["done", "job", "error", "cancelled"]),
jobId: z.string().nullable(),
assets: z.array(assetOut),
warning: z.string().nullable(),
adapted: z.boolean(),
message: z.string().nullable(),
});
type GenResult = z.infer<typeof genResult>;

function uid(prefix: string): string {
return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`;
}

function extOf(contentType: string): string {
const map: Record<string, string> = {
"image/png": "png",
"image/jpeg": "jpg",
"image/webp": "webp",
"image/gif": "gif",
"video/mp4": "mp4",
"video/webm": "webm",
"video/quicktime": "mov",
"audio/mpeg": "mp3",
"audio/wav": "wav",
"audio/x-wav": "wav",
"audio/ogg": "ogg",
"audio/mp4": "m4a",
};
return map[contentType]?? "bin";
}

async function toAssetOut(
ctx: Ctx,
row: typeof schema.assets.$inferSelect,
): Promise<AssetOut> {
// 单条资产的 blob 缺失不能拖垮整个列表接口，url 给空串由界面兜底
let url = "";
try {
url = await ctx.blobs.getUrl(row.blobKey);
} catch {
url = "";
}
let thumbUrl = "";
if (row.thumbBlobKey) {
try {
thumbUrl = await ctx.blobs.getUrl(row.thumbBlobKey);
} catch {
thumbUrl = "";
}
}
return {
id: row.id,
kind: row.kind,
name: row.name,
url,
thumbUrl,
blobKey: row.blobKey,
fileRel: row.fileRel,
contentType: row.contentType,
width: row.width,
height: row.height,
duration: row.duration,
source: row.source,
createdAt: row.createdAt,
};
}

/**
 * 本地媒体文件分块写：单次 privileged 调用带整份 base64 时，大文件
 * （如 3.26MB 的图11，base64 约 434 万字符）会被单次载荷上限挡下，
 * 之前这里把失败吞掉、只存展示层，生成时才发现参考图传不出去。
 * 现在分块写（每块 60 万字符），写失败直接抛错告诉用户，
 * 绝不悄悄只存一半。
 */
const MEDIA_CHUNK_B64 = 600_000;
const MEDIA_CHUNK_BYTES = 450_000;

async function writeMediaFile(
ctx: Ctx,
relPath: string,
dataBase64: string,
): Promise<number> {
if (!dataBase64) throw new Error("文件内容是空的");
let size = 0;
let offset = 0;
for (let at = 0; at < dataBase64.length; at += MEDIA_CHUNK_B64) {
const chunk = dataBase64.slice(at, at + MEDIA_CHUNK_B64);
const res = await ctx.executePrivileged(privileged.writeMediaChunk, {
relPath,
dataBase64: chunk,
offset,
});
size = res.size;
offset += Buffer.from(chunk, "base64").length;
}
const expected = Buffer.from(dataBase64, "base64").length;
if (size !== expected) {
throw new Error(`本地文件只写进 ${size} 字节，应为 ${expected} 字节`);
}
return size;
}

async function readMediaFileBase64(ctx: Ctx, relPath: string): Promise<string> {
const parts: string[] = [];
let offset = 0;
for (;;) {
const res = await ctx.executePrivileged(privileged.readMediaChunk, {
relPath,
offset,
length: MEDIA_CHUNK_BYTES,
});
if (res.dataBase64) parts.push(res.dataBase64);
offset = res.nextOffset;
if (offset >= res.totalBytes) break;
}
return parts.join("");
}

async function storeAsset(
ctx: Ctx,
input: {
kind: "image" | "video" | "audio";
name: string;
dataBase64: string;
contentType: string;
width: number;
height: number;
duration: number;
source: string;
},
): Promise<AssetOut> {
const id = uid("asset");
const ext = extOf(input.contentType);
const blobKey = `media/${id}.${ext}`;
const fileRel = `${id}.${ext}`;
// 先写本地文件（生成时真传给模型的那份），写不上就明确报错、
// 不落库，免得画布上看得见、生成时却传不出去还不吭声。
try {
await writeMediaFile(ctx, fileRel, input.dataBase64);
} catch (e) {
throw new Error(
`「${input.name}」的本地文件没存上（生成时要真传给模型的那份），已取消这次保存，没有悄悄只存展示图。原因：${e instanceof Error ? e.message : String(e)}`,
);
}
const bytes = Buffer.from(input.dataBase64, "base64");
await ctx.blobs.put(blobKey, bytes, { contentType: input.contentType});
const row = {
id,
kind: input.kind,
name: input.name,
blobKey,
thumbBlobKey: null,
fileRel,
contentType: input.contentType,
width: input.width,
height: input.height,
duration: input.duration,
source: input.source,
createdAt: Date.now(),
};
await ctx.db<typeof schema>().insert(schema.assets).values(row);
return toAssetOut(ctx, row);
}

/**
 * 资产库只保留画布在用的，其余进回收站（2026-12-15 用户要求：
 * 画布明明只有十几张图，资产库却堆着以前删掉的全部历史，
 * 越积越多、无限制膨胀）。
 *
 * 分类按全部画布的实际引用现算，不另存状态，永远和画布一致：
 * - used：任一画布的节点（含同组 variants、生成中 genPrev）
 *   或主体正在用 -> 资产库
 * - recent：刚上传/刚生成不到 1 分钟、节点还没保存落库的，
 *   先留在资产库，免得刚放上画布的图闪进回收站
 * - trashEntry：已在某个画布回收站的删除包里，回收站面板
 *   按删除包展示，不在素材回收站里重复列
 * - purged：用户已在回收站彻底删除过、文件却还留着的，
 *   不展示，由 purgeTrashedAssets 真正清掉文件
 * - trashed：其余不在任何画布上的（被替换的旧图、删掉画布的
 *   素材、历史遗留）-> 回收站，可恢复到画布或彻底删除
 */
const ASSET_RECENT_GRACE_MS = 60_000;

interface AssetUsage {
  used: Set<string>;
  inTrashEntries: Set<string>;
  purged: Set<string>;
}

function collectNodeAssetIds(node: unknown, into: Set<string>): void {
  if (!node || typeof node !== "object") return;
  const n = node as Record<string, unknown>;
  if (typeof n.assetId === "string" && n.assetId) into.add(n.assetId);
  const addVariants = (variants: unknown) => {
    if (!Array.isArray(variants)) return;
    for (const variant of variants) {
      if (variant && typeof variant === "object") {
        const assetId = (variant as Record<string, unknown>).assetId;
        if (typeof assetId === "string" && assetId) into.add(assetId);
      }
    }
  };
  addVariants(n.variants);
  if (n.genPrev && typeof n.genPrev === "object") {
    const prev = n.genPrev as Record<string, unknown>;
    if (typeof prev.assetId === "string" && prev.assetId) into.add(prev.assetId);
    addVariants(prev.variants);
  }
}

async function collectAssetUsage(ctx: Ctx): Promise<AssetUsage> {
  const usage: AssetUsage = {
    used: new Set(),
    inTrashEntries: new Set(),
    purged: new Set(),
  };
  const rows = await ctx.db<typeof schema>().select().from(schema.canvases);
  for (const row of rows) {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(row.doc) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (Array.isArray(doc.nodes)) {
      for (const node of doc.nodes) collectNodeAssetIds(node, usage.used);
    }
    if (Array.isArray(doc.subjects)) {
      for (const subject of doc.subjects) {
        if (subject && typeof subject === "object") {
          const assetId = (subject as Record<string, unknown>).assetId;
          if (typeof assetId === "string" && assetId) usage.used.add(assetId);
        }
      }
    }
    if (Array.isArray(doc.trash)) {
      for (const entry of doc.trash) {
        if (!entry || typeof entry !== "object") continue;
        const nodes = (entry as Record<string, unknown>).nodes;
        if (Array.isArray(nodes)) {
          for (const node of nodes) collectNodeAssetIds(node, usage.inTrashEntries);
        }
      }
    }
    if (Array.isArray(doc.purgedAssetIds)) {
      for (const assetId of doc.purgedAssetIds) {
        if (typeof assetId === "string" && assetId) usage.purged.add(assetId);
      }
    }
  }
  return usage;
}

type AssetClass = "used" | "recent" | "trashEntry" | "purged" | "trashed";

function classifyAsset(
  row: typeof schema.assets.$inferSelect,
  usage: AssetUsage,
  now: number,
): AssetClass {
  if (usage.used.has(row.id)) return "used";
  if (now - row.createdAt < ASSET_RECENT_GRACE_MS) return "recent";
  if (usage.inTrashEntries.has(row.id)) return "trashEntry";
  if (usage.purged.has(row.id)) return "purged";
  return "trashed";
}

/**
 * 彻底删除一个素材的全部存储：展示 blob、缩略图 blob、
 * 生成真传用的本地文件和资产行。以前只删展示 blob 和行，
 * 缩略图与本地文件一直留着，越积越多。
 * 调用方必须声明 privileged.deleteMedia。
 */
async function deleteAssetStorage(
  ctx: Ctx,
  row: {
    id: string;
    blobKey: string;
    thumbBlobKey: string | null;
    fileRel: string | null;
  },
): Promise<void> {
  try {
    await ctx.blobs.delete(row.blobKey);
  } catch {
    // blob 已不存在时忽略
  }
  if (row.thumbBlobKey) {
    try {
      await ctx.blobs.delete(row.thumbBlobKey);
    } catch {
      // 缩略图 blob 已不存在时忽略
    }
  }
  if (row.fileRel) {
    try {
      await ctx.executePrivileged(privileged.deleteMedia, {
        relPath: row.fileRel,
      });
    } catch {
      // 本地文件已不存在时忽略
    }
  }
  await ctx
    .db<typeof schema>()
    .delete(schema.assets)
    .where(eq(schema.assets.id, row.id));
}

async function loadSettings(ctx: Ctx) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.settings)
.where(eq(schema.settings.id, 1));
return (
rows[0]?? {
id: 1,
provider: "muse" as const,
apiUrl: "",
apiKey: "",
imageModel: "",
videoModel: "",
textModel: "",
}
);
}

/** 去掉即梦专属写法，返回适配后的提示词与是否命中即梦特征。 */
function adaptPrompt(raw: string): { prompt: string; adapted: boolean} {
let adapted = false;
let p = raw;
const patterns: RegExp[] = [
/\[image\]/gi,
/\[图片\]/g,
/Seedream\s*[\d.]*\s*(Pro|Lite)?/gi,
/Seedance\s*[\d.]*\s*(Pro|Lite)?/gi,
/即梦\s*(AI|人工智能)?/g,
/消耗\s*\d+\s*积分/g,
/\d+\s*积分/g,
/全能参考模式/g,
];
for (const re of patterns) {
if (re.test(p)) adapted = true;
p = p.replace(re, " ");
}
p = p.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
return { prompt: p, adapted};
}

const KEEP_ORIGINAL =
"生成结果绝不能擅自改变商品服装的款式、颜色、图案、版型、领口、袖型、纹理、纽扣和装饰细节，必须与参考图中的服装完全一致；底图（第一张参考图）的人物、姿势、背景、光线保持原样，只在局部更换服装。禁止把人物本身拉扁或拉宽（这只约束人物形体，不约束画幅：画幅按所选比例走）。";

/** 非换装任务（改微笑、抠图、扩图等）的保真要求，不带换装定式。 */
const KEEP_UNCHANGED =
"只按提示词修改提到的内容；提示词没提到的部分（人物、服装、姿势、背景、光线）保持原样，不要擅自更换服装或背景。禁止把人物本身拉扁或拉宽（这只约束人物形体，不约束画幅：画幅按所选比例走）。";

/**
 * 画幅要求：只有用户选了「跟随底图」才跟参考图比例走；明确选了比例
 * （如 16:9）时必须严格按所选比例重新排布，禁止沿用参考图比例。
 * 此前无条件写「跟第一张参考图比例走，不要强制改比例」，与所选的
 * 16:9 自相矛盾，模型按参考图出了 3:4 竖版。
 *
 * 「原图尺寸」（2026-12-15 用户要求）：与「跟随底图」不同——图片跟随
 * 底图只跟比例、像素仍按清晰度档位缩放；原图尺寸锁死像素：输出与底图
 * 里内嵌的那张图片本身（图片 B，如截图里的照片）在底图中的原始像素
 * 完全一致，不按整张截图（图片 A）的尺寸、不放大不缩小，清晰度档位
 * 不生效。底图本身就是完整图片时，输出与底图原始像素一致。
 *
 * 视频尺寸（2026-12-15 用户要求与图片一致）：视频下拉同样有「跟随
 * 底图」「原图尺寸」。视频跟随底图 = 按底图整张图 A 的尺寸/比例出片
 * （锁 A 的像素宽高，清晰度档位不生效）；视频原图尺寸 = 按内嵌图片
 * B 的原始像素/比例出片。两者都必须有底图，没 @引用/没选中底图时
 * 客户端与服务端都拦截说明，不悄悄按默认比例生成。
 */
function ratioInstruction(
ratio: string,
hasRefs: boolean,
baseSize?: { width: number; height: number } | null,
kind: "image" | "video" = "image",
): string {
const baseLine =
baseSize && baseSize.width > 0 && baseSize.height > 0
? `第一张参考图（底图）文件本身是 ${baseSize.width}×${baseSize.height} 像素。`
: "";
if (ratio === "原图尺寸") {
if (kind === "video") {
return `原图尺寸（硬性要求，优先级最高）：${baseLine}先量出底图里内嵌的那张图片本身（图片 B，例如截图里的照片区域）在底图中的原始像素宽高——只算内嵌图片区域，不算截图的黑边、状态栏、按钮和界面元素。输出视频的画面像素宽高必须与图片 B 的原始像素完全一致，一像素不差，宽高比严格等于图片 B 的宽高比：不放大、不缩小、不按整张底图/截图的尺寸输出，也不要按 720P/1080P 等清晰度档位缩放。若底图本身就是一张完整图片、没有内嵌图片，则输出视频与底图原始像素完全一致。画面内容只保留图片 B 的范围，不要带截图界面，也不要为了凑尺寸拉伸或裁掉主体。`;
}
return `原图尺寸（硬性要求，优先级最高）：${baseLine}先量出底图里内嵌的那张图片本身（图片 B，例如截图里的照片区域）在底图中的原始像素宽高——只算内嵌图片区域，不算截图的黑边、状态栏、按钮和界面元素。输出图片的像素宽高必须与图片 B 的原始像素完全一致，一像素不差：不放大、不缩小、不按整张底图/截图的尺寸输出，也不要按 1K/1.5K/2K 等清晰度档位缩放。若底图本身就是一张完整图片、没有内嵌图片，则输出与底图原始像素完全一致。画面内容只保留图片 B 的范围，不要带截图界面，也不要为了凑尺寸拉伸或裁掉主体。`;
}
if (ratio === "跟随底图" && hasRefs) {
if (kind === "video") {
return `跟随底图（硬性要求，优先级最高）：${baseLine}输出视频的画面像素宽高必须与第一张参考图（底图，整张图 A）的尺寸完全一致，宽高比严格等于底图的宽高比，不要强制改比例，也不要按 720P/1080P 等清晰度档位缩放；底图文件像素未知时先量出底图实际宽高再生成。不要为了凑尺寸拉伸或裁掉主体。`;
}
return "画幅比例：跟随第一张参考图（底图）的比例，不要强制改比例。";
}
const target = ratio === "跟随底图" ? "3:4" : ratio;
return `画幅比例（硬性要求，优先级最高）：生成结果的宽高比必须严格为 ${target}。禁止沿用或跟随任何参考图的比例，即使参考图是竖版/横版、与 ${target} 不同，也必须按 ${target} 重新排布构图（延展或重组画面空间），不得靠拉伸人物或主体凑比例。保真要求只约束人物与服装本身，不要求保持参考图的画幅和构图范围。`;
}

/** 换装定式只在换装任务时加，其余任务不能被带偏成换装。 */
function isWardrobeTask(prompt: string, derivative: string | null): boolean {
if (derivative === "换装") return true;
return /换装|换成|换上|穿上|服装搭配|换衣服/.test(prompt);
}

type SentRef = { assetId: string; label: string };

/**
 * 把提示词里的 @标签改写成与实际发送顺序一致的「第K张参考图」。
 * 标签编号（如 @图4）是画布编号，和发送位置无关；不改写的话模型会
 * 按位置读 @图4，读到第 4 张别的图。改写后提示词只剩位置说法，
 * 与参考图清单一一对应，没有第二种读法。
 * 返回改写后的提示词和没能对上发送清单的 @标签（有则不应生成）。
 */
function rewriteMentions(
prompt: string,
sentRefs: SentRef[],
): { prompt: string; unresolved: string[] } {
const posByLabel = new Map<string, number>();
sentRefs.forEach((r, i) => {
if (!posByLabel.has(r.label)) posByLabel.set(r.label, i + 1);
});
// 同组两种图各有子标号（图32-1、图32-2）；旧写法 @图32 指
// 当前选中的那张，客户端已解析成具体一张发送。发送清单里
// 这个基础号只有一张时，基础号作它的别名；两张都在清单里
// 时不设别名，@图32 对不上就报 unresolved，不猜是哪张。
const baseCounts = new Map<string, number>();
for (const r of sentRefs) {
const base = r.label.match(/^(图\d+)-\d+$/)?.[1];
if (base) baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
}
sentRefs.forEach((r, i) => {
const base = r.label.match(/^(图\d+)-\d+$/)?.[1];
if (base && baseCounts.get(base) === 1 && !posByLabel.has(base)) {
posByLabel.set(base, i + 1);
}
});
// 按已知标签逐个替换（长标签优先，避免 @图1 抢先匹配 @图10 的前半截；
// 标签后紧跟数字或 -数字时不匹配，避免把 @图44 误认成 @图4、
// 把 @图32-1 误认成基础号 @图32）
let rewritten = prompt;
const labels = [...posByLabel.keys()].sort((a, b) => b.length - a.length);
for (const label of labels) {
const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
rewritten = rewritten.replace(
new RegExp(`@${escaped}(?![0-9-])`, "g"),
`第${posByLabel.get(label)}张参考图`,
);
}
const unresolved = [...new Set(rewritten.match(/@(?:图\d+(?:-\d+)?|参考\d+)/g) ?? [])];
return { prompt: rewritten, unresolved };
}

/** 记录一次生成实际发了哪几张图（直连路径也记，方便画布核对全部结果）。
 * 客户端预先发号（id）时用这个号记：用户在生成中点「取消生成」会先
 * 在这个号上落一条 cancelled 记录，直连结果回来时先查它——已取消就
 * 不记 done、不交付，返回 true 让调用方丢弃结果并清理资产。 */
async function recordDirectJob(
ctx: Ctx,
input: {
id?: string;
canvasId: string;
targetNodeId: string;
kind: "image" | "video";
prompt: string;
sentRefs: SentRef[];
status: "done" | "failed";
resultAssetId: string | null;
extraAssetIds: string[];
error: string | null;
},
): Promise<boolean> {
const db = ctx.db<typeof schema>();
const now = Date.now();
if (input.id) {
const rows = await db.select().from(schema.jobs).where(eq(schema.jobs.id, input.id));
const existing = rows[0];
if (existing?.status === "cancelled") return true;
if (existing) {
await db
.update(schema.jobs)
.set({
status: input.status,
prompt: input.prompt,
resultAssetId: input.resultAssetId,
extraAssetIds: JSON.stringify(input.extraAssetIds),
error: input.error,
sentRefs: JSON.stringify(input.sentRefs),
updatedAt: now,
})
.where(eq(schema.jobs.id, input.id));
return false;
}
}
await db.insert(schema.jobs).values({
id: input.id ?? uid("job"),
canvasId: input.canvasId,
targetNodeId: input.targetNodeId,
kind: input.kind,
status: input.status,
prompt: input.prompt,
resultAssetId: input.resultAssetId,
extraAssetIds: JSON.stringify(input.extraAssetIds),
error: input.error,
sentRefs: JSON.stringify(input.sentRefs),
createdAt: now,
updatedAt: now,
});
return false;
}

/** 丢弃已取消生成的直连结果资产：删资产行和展示 blob，不进资产库、不交付。 */
async function discardGeneratedAssets(ctx: Ctx, assets: AssetOut[]): Promise<void> {
for (const asset of assets) {
// 展示 blob、本地文件和资产行一起清，不留孤儿文件
await deleteAssetStorage(ctx, {
id: asset.id,
blobKey: asset.blobKey,
thumbBlobKey: null,
fileRel: asset.fileRel,
});
}
}

const cancelledResult = (adapted: boolean): GenResult => ({
mode: "cancelled",
jobId: null,
assets: [],
warning: null,
adapted,
message: "已取消生成",
});

async function spawnGenerationJob(
ctx: Ctx,
input: {
jobId?: string;
canvasId: string;
targetNodeId: string;
kind: "image" | "video";
prompt: string;
refPaths: { absPath: string; label: string}[];
ratio: string;
count: number;
durationSecs: number;
clarity: string;
derivative: string | null;
sentRefs: SentRef[];
wardrobe: boolean;
/** 第一张参考图（底图）的文件像素尺寸，「原图尺寸」时用来区分整张截图与内嵌图片 */
baseSize?: { width: number; height: number } | null;
},
): Promise<{ jobId: string; cancelled: boolean }> {
const jobId = input.jobId ?? uid("job");
// 用户可能在任务建起来之前就点了取消（cancelGeneration 先落了
// cancelled 记录）：这时绝不启动后台生成，直接按已取消返回。
if (input.jobId) {
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.jobs)
.where(eq(schema.jobs.id, jobId));
if (rows[0]?.status === "cancelled") return { jobId, cancelled: true };
}
const now = Date.now();
await ctx.db<typeof schema>().insert(schema.jobs).values({
id: jobId,
canvasId: input.canvasId,
targetNodeId: input.targetNodeId,
kind: input.kind,
status: "running",
prompt: input.prompt,
extraAssetIds: "[]",
sentRefs: JSON.stringify(input.sentRefs),
createdAt: now,
updatedAt: now,
});

// 清单按发送顺序编号，提示词里的「第K张参考图」与清单第 K 张一一对应。
// 画布标签（@图4 之类）只作备注，编号与发送位置无关，不能按标签编号找图。
const refList =
input.refPaths.length > 0
? input.refPaths
.map((r, i) => `第${i + 1}张参考图（画布标签 @${r.label}）：${r.absPath}`)
.join("\n")
: "（无参考图）";
const baseLine = input.wardrobe ? "第一张是底图，放第一位；" : "";
const ratioLine = ratioInstruction(input.ratio, input.refPaths.length > 0, input.baseSize, input.kind);
const originalSize = input.kind === "image" && input.ratio === "原图尺寸";
// 视频「跟随底图 / 原图尺寸」锁像素（底图 A / 内嵌图片 B），清晰度不生效
const videoSpecialSize =
input.kind === "video" && (input.ratio === "跟随底图" || input.ratio === "原图尺寸");
const toolLine =
input.kind === "image"
? originalSize
? `用 media.generate_image 生成图片。把上面全部参考图按清单顺序作为图片输入传给它（${baseLine}顺序不要调换），提示词用下面这段，提示词里写的「第K张参考图」就是清单里的第 K 张。生成 ${input.count} 张：每张单独调用一次（或一次多张后逐张交付）。${ratioLine}把这条原图尺寸要求原样写进传给 media.generate_image 的提示词里，不要改写。清晰度档位这次不生效，不要按 ${input.clarity} 缩放。交付前必须核对确切像素：先用 gm identify 量底图文件尺寸，并确定内嵌图片 B 在底图中的原始像素宽高（量 B 的实际占位区域；底图是完整图片时 B 就是底图本身）；若这次只是提取内嵌图片、不需要改内容，优先按 B 的区域原样裁出交付，像素与 B 一致、不重新生成缩放；需要编辑/生成时，生成后用 gm identify 核对每张结果的宽高，必须与 B 的原始像素完全相等——宽高比对不上就按 B 的宽高比重新生成，宽高比对、只是像素数不同则把结果等比对齐到 B 的确切像素再交付（只允许这一步对齐，不得改变宽高比、不得拉伸变形）。最终交付文件宽高与 B 不一致的不要交付。`
: `用 media.generate_image 生成图片。把上面全部参考图按清单顺序作为图片输入传给它（${baseLine}顺序不要调换），提示词用下面这段，提示词里写的「第K张参考图」就是清单里的第 K 张。生成 ${input.count} 张：每张单独调用一次（或一次多张后逐张交付）。${ratioLine}把这条画幅要求原样写进传给 media.generate_image 的提示词里，不要改写。清晰度 ${input.clarity}。交付前用 gm identify 核对每张结果的实际宽高比，与要求比例偏差超过约 2% 的不要交付，重新生成到符合为止。`
: videoSpecialSize
? `用 media.generate_video 生成视频。把上面全部参考图按清单顺序作为图片输入传给它（${baseLine}顺序不要调换），提示词用下面这段，提示词里写的「第K张参考图」就是清单里的第 K 张。${ratioLine}把这条尺寸要求原样写进传给 media.generate_video 的提示词里，不要改写。时长约 ${input.durationSecs} 秒（最长 15 秒）。清晰度档位这次不生效，不要按 ${input.clarity} 缩放。生成 ${input.count} 条。交付前必须核对确切像素：先用 gm identify 量底图文件尺寸${input.ratio === "原图尺寸" ? "，并确定内嵌图片 B 在底图中的原始像素宽高（量 B 的实际占位区域；底图是完整图片时 B 就是底图本身），目标宽高就是 B 的原始像素" : "，目标宽高就是底图整张图 A 的像素宽高"}；生成后用 ffprobe 核对每条结果的实际宽高，必须与目标像素完全相等——宽高比对不上就按目标宽高比重新生成，宽高比对、只是像素数不同则把结果等比对齐到目标确切像素再交付（只允许这一步对齐，不得改变宽高比、不得拉伸变形）。最终交付文件宽高与目标不一致的不要交付。`
: `用 media.generate_video 生成视频。把上面全部参考图按清单顺序作为图片输入传给它（${baseLine}顺序不要调换），提示词用下面这段，提示词里写的「第K张参考图」就是清单里的第 K 张。${ratioLine}把这条画幅要求原样写进传给 media.generate_video 的提示词里，不要改写。时长约 ${input.durationSecs} 秒（最长 15 秒），720P。生成 ${input.count} 条。交付前用 ffprobe 核对每条结果的实际宽高比，与要求比例偏差超过约 2% 的不要交付，重新生成到符合为止。`;
const derivativeLine = input.derivative
? `\n这是「${input.derivative}」操作：必须带上原图生成，保留原图主体，只做该操作对应的修改。`
: "";
const message = [
`你是「无限画布」空间（slug: ${SPACE_SLUG}）的后台生成任务。不要向用户提问，直接完成生成并回调。`,
``,
`参考图（必须把原图文件真正传给生成模型，不许只传文字描述；清单顺序即发送顺序，提示词按「第K张参考图」引用，画布标签的编号与发送位置无关）：`,
refList,
``,
toolLine + derivativeLine,
``,
`提示词：`,
input.prompt,
``,
input.wardrobe ? KEEP_ORIGINAL : KEEP_UNCHANGED,
...(input.wardrobe
? [`内容较多（多件衣服、多个主体）时自动分步换装：一次只换一件，用上一步的结果作底图继续下一步，最后只交付最终图。`]
: []),
``,
ratioLine,
``,
`交付方式：每个生成结果调用一次本空间的 completeGeneration action（若它返回 ok:false，说明用户已取消这次生成，立即停止，不要再生成、不要再交付、不要重试），参数：jobId="${jobId}"，dataBase64 传 {"$file": "<生成文件的绝对路径>"}，contentType 传文件真实类型（如 image/webp、video/mp4），width/height 传真实像素尺寸（用 gm identify 或 ffprobe 查），duration 传视频秒数（图片传 0）。全部交付完即可结束。若生成失败，调用 failGeneration，参数 jobId="${jobId}" 和 error 说明原因。`,
].join("\n");

const res = await ctx.agent.spawnTask(message, {
expectsAction: "completeGeneration",
dedupeKey: jobId,
allowParallel: true,
});
if (!res.ok) {
await ctx
.db<typeof schema>()
.update(schema.jobs)
.set({ status: "failed", error: res.error, updatedAt: Date.now()})
.where(eq(schema.jobs.id, jobId));
throw new Error(`生成任务没能启动：${res.error}`);
}
return { jobId, cancelled: false };
}

async function thirdPartyFetch(
ctx: Ctx,
settings: Awaited<ReturnType<typeof loadSettings>>,
path: string,
body: unknown,
): Promise<{ status: number; json: Record<string, unknown>}> {
const base = settings.apiUrl.replace(/\/+$/, "");
const res = await ctx.executePrivileged(privileged.fetchThird, {
url: `${base}${path}`,
method: "POST",
headers: {
"content-type": "application/json",
authorization: `Bearer ${settings.apiKey}`,
},
body: JSON.stringify(body),
});
let json: Record<string, unknown> = {};
try {
json = JSON.parse(res.body) as Record<string, unknown>;
} catch {
json = { raw: res.body.slice(0, 500)};
}
return { status: res.status, json};
}

const refInput = z.object({
assetId: z.string(),
label: z.string().max(60),
});

/**
 * 原版安装资料包：只读 PACKAGE_FILES 白名单（源码、配置、迁移、
 * 交接文档、内置示例图），绝不读数据库、media、blobs 或设置值。
 * ZIP 用 store 方式打包（不压缩），文件名 UTF-8，并附逐文件
 * SHA256SUMS.txt 方便接手 Muse 核对完整性。
 */
const CRC_TABLE = (() => {
const table = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
let c = n;
for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
table[n] = c >>> 0;
}
return table;
})();

function crc32(data: Buffer): number {
let crc = 0xffffffff;
for (const byte of data) {
crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
}
return (crc ^ 0xffffffff) >>> 0;
}

async function sha256Hex(data: Buffer): Promise<string> {
const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
return [...new Uint8Array(digest)]
.map((b) => b.toString(16).padStart(2, "0"))
.join("");
}

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
const now = new Date();
const dosTime =
(now.getHours() << 11) |
(now.getMinutes() << 5) |
Math.floor(now.getSeconds() / 2);
const dosDate =
(((now.getFullYear() - 1980) & 0x7f) << 9) |
((now.getMonth() + 1) << 5) |
now.getDate();
const localParts: Buffer[] = [];
const centralParts: Buffer[] = [];
let offset = 0;
for (const entry of entries) {
const nameBytes = Buffer.from(entry.name, "utf8");
const crc = crc32(entry.data);
const local = Buffer.alloc(30);
local.writeUInt32LE(0x04034b50, 0);
local.writeUInt16LE(20, 4);
local.writeUInt16LE(0x0800, 6);
local.writeUInt16LE(0, 8);
local.writeUInt16LE(dosTime, 10);
local.writeUInt16LE(dosDate, 12);
local.writeUInt32LE(crc, 14);
local.writeUInt32LE(entry.data.length, 18);
local.writeUInt32LE(entry.data.length, 22);
local.writeUInt16LE(nameBytes.length, 26);
local.writeUInt16LE(0, 28);
localParts.push(local, nameBytes, entry.data);

const central = Buffer.alloc(46);
central.writeUInt32LE(0x02014b50, 0);
central.writeUInt16LE(20, 4);
central.writeUInt16LE(20, 6);
central.writeUInt16LE(0x0800, 8);
central.writeUInt16LE(0, 10);
central.writeUInt16LE(dosTime, 12);
central.writeUInt16LE(dosDate, 14);
central.writeUInt32LE(crc, 16);
central.writeUInt32LE(entry.data.length, 20);
central.writeUInt32LE(entry.data.length, 24);
central.writeUInt16LE(nameBytes.length, 28);
central.writeUInt16LE(0, 30);
central.writeUInt16LE(0, 32);
central.writeUInt16LE(0, 34);
central.writeUInt16LE(0, 36);
central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
central.writeUInt32LE(offset, 42);
centralParts.push(central, nameBytes);

offset += local.length + nameBytes.length + entry.data.length;
}
const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);
return Buffer.concat([...localParts, ...centralParts, end]);
}

async function readPackageFile(ctx: Ctx, relPath: string): Promise<Buffer> {
const parts: Buffer[] = [];
let offset = 0;
for (;;) {
const res = await ctx.executePrivileged(privileged.readPackageChunk, {
relPath,
offset,
length: MEDIA_CHUNK_BYTES,
});
if (res.dataBase64) parts.push(Buffer.from(res.dataBase64, "base64"));
if (res.nextOffset <= offset && res.nextOffset < res.totalBytes) {
throw new Error(`资料包文件 ${relPath} 读取失败`);
}
offset = res.nextOffset;
if (offset >= res.totalBytes) break;
}
return Buffer.concat(parts);
}

export const Actions = {
listCanvases: defineAction({
description: "列出全部画布（名称、节点数、更新时间）",
request: z.object({}),
response: z.object({
canvases: z.array(
z.object({
id: z.string(),
name: z.string(),
nodeCount: z.number(),
updatedAt: z.number(),
}),
),
}),
async handler(ctx) {
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.canvases)
.orderBy(desc(schema.canvases.updatedAt));
return {
canvases: rows.map((r) => {
let nodeCount = 0;
try {
const doc = JSON.parse(r.doc) as { nodes?: unknown[]};
nodeCount = Array.isArray(doc.nodes)? doc.nodes.length: 0;
} catch {
nodeCount = 0;
}
return { id: r.id, name: r.name, nodeCount, updatedAt: r.updatedAt};
}),
};
},
}),

getCanvas: defineAction({
description: "读取一个画布的完整文档（节点、连线、视口）",
request: z.object({ id: z.string()}),
response: z.object({
id: z.string(),
name: z.string(),
doc: z.string(),
updatedAt: z.number(),
}),
async handler(ctx, args) {
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.canvases)
.where(eq(schema.canvases.id, args.id));
const row = rows[0];
if (!row) throw new Error("画布不存在");
return { id: row.id, name: row.name, doc: row.doc, updatedAt: row.updatedAt};
},
}),

createCanvas: defineAction({
description: "新建一个画布",
request: z.object({ name: z.string().trim().min(1).max(60), doc: z.string().max(2_000_000)}),
response: z.object({ id: z.string()}),
async handler(ctx, args) {
const id = uid("canvas");
const now = Date.now();
await ctx.db<typeof schema>().insert(schema.canvases).values({
id,
name: args.name,
doc: args.doc,
createdAt: now,
updatedAt: now,
});
ctx.invalidateQueries({ queryKey: ["canvases"] });
return { id};
},
}),

saveCanvas: defineAction({
description: "自动保存画布文档",
request: z.object({
id: z.string(),
name: z.string().trim().min(1).max(60),
doc: z.string().max(2_000_000),
}),
response: z.object({ updatedAt: z.number()}),
async handler(ctx, args) {
const now = Date.now();
await ctx
.db<typeof schema>()
.update(schema.canvases)
.set({ name: args.name, doc: args.doc, updatedAt: now})
.where(eq(schema.canvases.id, args.id));
return { updatedAt: now};
},
}),

deleteCanvas: defineAction({
description: "删除一个画布",
request: z.object({ id: z.string()}),
response: z.object({ ok: z.boolean()}),
async handler(ctx, args) {
await ctx
.db<typeof schema>()
.delete(schema.canvases)
.where(eq(schema.canvases.id, args.id));
ctx.invalidateQueries({ queryKeys: [["canvases"], ["assets"], ["trashedAssets"]] });
return { ok: true};
},
}),

uploadMedia: defineAction({
description: "上传图片/视频/音频到资产库并返回可展示地址",
request: z.object({
kind: z.enum(["image", "video", "audio"]),
name: z.string().max(200),
dataBase64: z.string().min(1).max(60_000_000),
contentType: z.string().max(100),
width: z.number().int().min(0).max(100000),
height: z.number().int().min(0).max(100000),
duration: z.number().min(0).max(86400),
source: z.string().max(40).default("upload"),
}),
response: z.object({ asset: assetOut}),
privileged: [privileged.writeMediaChunk],
async handler(ctx, args) {
const asset = await storeAsset(ctx, args);
ctx.invalidateQueries({ queryKey: ["assets"] });
return { asset};
},
}),

listAssets: defineAction({
description: "列出资产库媒体：只保留画布正在用的（任一画布节点/主体引用），不在画布上的进回收站",
request: z.object({}),
response: z.object({ assets: z.array(assetOut)}),
async handler(ctx) {
const usage = await collectAssetUsage(ctx);
const now = Date.now();
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.assets)
.orderBy(desc(schema.assets.createdAt));
const kept = rows
.filter((row) => {
const cls = classifyAsset(row, usage, now);
return cls === "used" || cls === "recent";
})
.slice(0, 1000);
const assets = await Promise.all(kept.map((row) => toAssetOut(ctx, row)));
return { assets};
},
}),

listTrashedAssets: defineAction({
description: "列出回收站里的素材：不在任何画布上、也不在删除包里的媒体，可恢复到画布或彻底删除",
request: z.object({}),
response: z.object({
assets: z.array(assetOut),
total: z.number(),
purgedCount: z.number(),
}),
async handler(ctx) {
const usage = await collectAssetUsage(ctx);
const now = Date.now();
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.assets)
.orderBy(desc(schema.assets.createdAt));
const trashed = rows.filter(
(row) => classifyAsset(row, usage, now) === "trashed",
);
const purgedCount = rows.filter(
(row) => classifyAsset(row, usage, now) === "purged",
).length;
const assets = await Promise.all(
trashed.slice(0, 300).map((row) => toAssetOut(ctx, row)),
);
return { assets, total: trashed.length, purgedCount};
},
}),

purgeAssets: defineAction({
description: "彻底删除指定的回收站素材（原图、缩略图、本地文件一起清）；画布还在用的会跳过不删",
request: z.object({ ids: z.array(z.string().min(1)).max(500)}),
response: z.object({ deleted: z.number(), skipped: z.number()}),
privileged: [privileged.deleteMedia],
async handler(ctx, args) {
const usage = await collectAssetUsage(ctx);
const ids = [...new Set(args.ids)];
let deleted = 0;
let skipped = 0;
for (const id of ids) {
if (usage.used.has(id)) {
skipped += 1;
continue;
}
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.assets)
.where(eq(schema.assets.id, id));
const row = rows[0];
if (!row) continue;
await deleteAssetStorage(ctx, row);
deleted += 1;
}
if (deleted > 0) ctx.invalidateQueries({ queryKeys: [["assets"], ["trashedAssets"]] });
return { deleted, skipped};
},
}),

purgeTrashedAssets: defineAction({
description: "清空回收站素材文件：scope=purged 只清用户已彻底删除却还留着文件的，scope=all 清全部不在画布上的素材",
request: z.object({ scope: z.enum(["purged", "all"])}),
response: z.object({ deleted: z.number()}),
privileged: [privileged.deleteMedia],
async handler(ctx, args) {
const usage = await collectAssetUsage(ctx);
const now = Date.now();
const rows = await ctx.db<typeof schema>().select().from(schema.assets);
let deleted = 0;
for (const row of rows) {
const cls = classifyAsset(row, usage, now);
const target =
args.scope === "all"
? cls === "trashed" || cls === "purged"
: cls === "purged";
if (!target) continue;
await deleteAssetStorage(ctx, row);
deleted += 1;
}
if (deleted > 0) ctx.invalidateQueries({ queryKeys: [["assets"], ["trashedAssets"]] });
return { deleted};
},
}),

saveAssetThumb: defineAction({
description: "保存图片/视频资产的节点缩略图（视频为封面图），之后打开画布直接加载小图不再下载原图/视频",
request: z.object({
assetId: z.string().min(1),
dataBase64: z.string().min(1).max(600_000),
contentType: z.enum(["image/webp", "image/png", "image/jpeg"]),
}),
response: z.object({ ok: z.boolean(), thumbUrl: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, args.assetId));
const row = rows[0];
if (!row || (row.kind !== "image" && row.kind !== "video")) return { ok: false, thumbUrl: ""};
const ext = extOf(args.contentType);
const thumbBlobKey = `thumbs/${row.id}.${ext}`;
await ctx.blobs.put(thumbBlobKey, Buffer.from(args.dataBase64, "base64"), {
contentType: args.contentType,
});
await db
.update(schema.assets)
.set({ thumbBlobKey})
.where(eq(schema.assets.id, row.id));
let thumbUrl = "";
try {
thumbUrl = await ctx.blobs.getUrl(thumbBlobKey);
} catch {
thumbUrl = "";
}
return { ok: true, thumbUrl};
},
}),

deleteAsset: defineAction({
description: "彻底删除一个不在画布上的媒体（原图、缩略图、本地文件一起清）；画布还在用的拒绝删除",
request: z.object({ id: z.string()}),
response: z.object({ ok: z.boolean()}),
privileged: [privileged.deleteMedia],
async handler(ctx, args) {
const usage = await collectAssetUsage(ctx);
if (usage.used.has(args.id)) {
throw new Error(
"这张素材画布还在用，不能直接删。先删掉画布上的节点，它会进回收站，再在回收站彻底删除。",
);
}
const rows = await ctx
.db<typeof schema>()
.select()
.from(schema.assets)
.where(eq(schema.assets.id, args.id));
const row = rows[0];
if (row) await deleteAssetStorage(ctx, row);
ctx.invalidateQueries({ queryKeys: [["assets"], ["trashedAssets"]] });
return { ok: true};
},
}),

repairAssetFile: defineAction({
description: "给已有媒体补上生成时要用的本地文件（旧图只存了展示层时用）",
request: z.object({
assetId: z.string(),
dataBase64: z.string().min(1).max(60_000_000),
contentType: z.string().max(100),
}),
response: z.object({ asset: assetOut}),
privileged: [privileged.writeMediaChunk],
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, args.assetId));
const row = rows[0];
if (!row) throw new Error("这张图在资产库里找不到，没能补本地文件");
if (
args.contentType &&
args.contentType !== "application/octet-stream" &&
args.contentType !== row.contentType
) {
throw new Error(
`「${row.name}」补文件时类型对不上（存的是 ${row.contentType}，拿到的是 ${args.contentType}），已取消，没拿错图补。`,
);
}
const fileRel = `${row.id}.${extOf(row.contentType)}`;
try {
await writeMediaFile(ctx, fileRel, args.dataBase64);
} catch (e) {
throw new Error(
`「${row.name}」的本地文件没补上，生成时还是传不出去。原因：${e instanceof Error ? e.message : String(e)}`,
);
}
await db
.update(schema.assets)
.set({ fileRel})
.where(eq(schema.assets.id, row.id));
// 黑闪整改：补本地文件只合并这一条 fileRel，不全量失效惊动整屏
return { asset: await toAssetOut(ctx, {...row, fileRel})};
},
}),

repairAssetFileChunk: defineAction({
description: "分块给已有媒体补本地文件（大图不一次性传输，校验大小后才生效）",
request: z.object({
assetId: z.string(),
repairId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
dataBase64: z.string().min(1).max(700_000),
offset: z.number().int().min(0),
expectedBytes: z.number().int().min(1).max(100_000_000),
final: z.boolean(),
contentType: z.string().max(100),
}),
response: z.object({ asset: assetOut, size: z.number(), done: z.boolean()}),
privileged: [
privileged.writeMediaChunk,
privileged.statMedia,
privileged.hashMedia,
privileged.renameMedia,
privileged.deleteMedia,
],
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, args.assetId));
const row = rows[0];
if (!row) throw new Error("这张图在资产库里找不到，没能补本地文件");
if (
args.contentType &&
args.contentType !== "application/octet-stream" &&
args.contentType !== row.contentType
) {
throw new Error(
`「${row.name}」补文件时类型对不上（存的是 ${row.contentType}，拿到的是 ${args.contentType}），已取消，没拿错图补。`,
);
}
const ext = extOf(row.contentType);
const fileRel = `${row.id}.${ext}`;
// 每次补文件写自己的临时文件：两个窗口同时补同一张图也不会
// 互相追加写坏；全部块到齐且总字节数与原图完全一致后，
// 才把临时文件换成正式本地文件并记 fileRel。
const stagingRel = `${row.id}.repair-${args.repairId}.${ext}`;
let size = 0;
try {
const res = await ctx.executePrivileged(privileged.writeMediaChunk, {
relPath: stagingRel,
dataBase64: args.dataBase64,
offset: args.offset,
});
size = res.size;
} catch (e) {
throw new Error(
`「${row.name}」的本地文件没补上，生成时还是传不出去。原因：${e instanceof Error ? e.message : String(e)}`,
);
}
if (!args.final) {
return { asset: await toAssetOut(ctx, row), size, done: false};
}
const info = await ctx.executePrivileged(privileged.statMedia, {
relPath: stagingRel,
});
if (!info.exists || info.size !== args.expectedBytes) {
await ctx.executePrivileged(privileged.deleteMedia, { relPath: stagingRel});
throw new Error(
`「${row.name}」的本地文件没补上：只收到 ${info.exists ? info.size : 0} 字节，应为 ${args.expectedBytes} 字节，已丢弃这份不完整的文件，没有标记为补好。`,
);
}
// 正式文件已经是同一份内容时不重写它，只把 fileRel 记回去。
const stagingHash = await ctx.executePrivileged(privileged.hashMedia, {
relPath: stagingRel,
});
const existingHash = await ctx.executePrivileged(privileged.hashMedia, {
relPath: fileRel,
});
let renamed: { size: number};
if (
existingHash.exists &&
existingHash.size === args.expectedBytes &&
existingHash.sha256 === stagingHash.sha256
) {
await ctx.executePrivileged(privileged.deleteMedia, { relPath: stagingRel});
renamed = { size: existingHash.size};
} else {
renamed = await ctx.executePrivileged(privileged.renameMedia, {
fromRel: stagingRel,
toRel: fileRel,
});
}
if (renamed.size !== args.expectedBytes) {
throw new Error(
`「${row.name}」的本地文件大小不对（${renamed.size} 字节，应为 ${args.expectedBytes} 字节），没有标记为补好。`,
);
}
await db
.update(schema.assets)
.set({ fileRel})
.where(eq(schema.assets.id, row.id));
// 黑闪整改：补本地文件只合并这一条 fileRel，不全量失效惊动整屏
return {
asset: await toAssetOut(ctx, {...row, fileRel}),
size: renamed.size,
done: true,
};
},
}),

getSettings: defineAction({
description: "读取模型设置（第三方 Key 只回掩码）",
request: z.object({}),
response: z.object({
provider: z.enum(["muse", "third"]),
apiUrl: z.string(),
hasKey: z.boolean(),
keyTail: z.string(),
imageModel: z.string(),
videoModel: z.string(),
textModel: z.string(),
}),
async handler(ctx) {
const s = await loadSettings(ctx);
return {
provider: s.provider,
apiUrl: s.apiUrl,
hasKey: s.apiKey.length > 0,
keyTail: s.apiKey? s.apiKey.slice(-4): "",
imageModel: s.imageModel,
videoModel: s.videoModel,
textModel: s.textModel,
};
},
}),

saveSettings: defineAction({
description: "保存模型设置（默认 Muse 自带模型，可选第三方接入）",
request: z.object({
provider: z.enum(["muse", "third"]),
apiUrl: z.string().max(500),
apiKey: z.string().max(500),
imageModel: z.string().max(200),
videoModel: z.string().max(200),
textModel: z.string().max(200),
}),
response: z.object({ ok: z.boolean()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const existing = await loadSettings(ctx);
const apiKey = args.apiKey.trim()? args.apiKey.trim(): existing.apiKey;
const values = {
id: 1,
provider: args.provider,
apiUrl: args.apiUrl.trim(),
apiKey,
imageModel: args.imageModel.trim(),
videoModel: args.videoModel.trim(),
textModel: args.textModel.trim(),
};
const rows = await db
.select()
.from(schema.settings)
.where(eq(schema.settings.id, 1));
if (rows[0]) {
await db.update(schema.settings).set(values).where(eq(schema.settings.id, 1));
} else {
await db.insert(schema.settings).values(values);
}
ctx.invalidateQueries({ queryKey: ["settings"] });
return { ok: true};
},
}),

generateText: defineAction({
description: "文本生成（写文案，可引用文本/图片/Markdown）",
request: z.object({
prompt: z.string().trim().min(1).max(20000),
refTexts: z.array(z.string().max(20000)).max(10).default([]),
refImages: z
.array(
z.object({
dataBase64: z.string().max(12_000_000),
caption: z.string().max(200),
}),
)
.max(6)
.default([]),
}),
response: z.object({
text: z.string(),
adapted: z.boolean(),
warning: z.string().nullable(),
}),
privileged: [privileged.fetchThird],
async handler(ctx, args) {
const { prompt, adapted} = adaptPrompt(args.prompt);
const settings = await loadSettings(ctx);
const refBlock = args.refTexts.length
? `\n\n\n${args.refTexts.map((t, i) => `--- 引用${i + 1} ---\n${t}`).join("\n")}`
: "";
if (settings.provider === "third" && settings.apiUrl && settings.apiKey) {
const { status, json} = await thirdPartyFetch(ctx, settings, "/chat/completions", {
model: settings.textModel || "gpt-4o-mini",
messages: [{ role: "user", content: prompt + refBlock}],
});
if (status >= 400) {
throw new Error(`第三方文本模型报错（HTTP ${status}）：${JSON.stringify(json).slice(0, 300)}`);
}
const choices = json.choices as
| { message?: { content?: string}}[]
| undefined;
const text = choices?.[0]?.message?.content?? "";
if (!text) throw new Error("第三方文本模型没有返回内容");
return { text, adapted, warning: null};
}
const result = await ctx.inference.complete(prompt + refBlock, {
schema: z.object({ text: z.string()}),
system:
"你是电商文案助手。用中文输出，直接给文案本身，不要解释过程。若引用了图片，结合图片内容写。",
images: args.refImages.map((img) => ({
dataBase64: img.dataBase64,
mimeType: "image/jpeg" as const,
caption: img.caption,
})),
timeout_secs: 120,
});
return { text: result.text, adapted, warning: null};
},
}),

generateImage: defineAction({
description: "图片生成（带参考图时真传原图，换装死保原款）",
request: z.object({
canvasId: z.string(),
targetNodeId: z.string(),
jobId: z.string().max(80).optional(),
prompt: z.string().trim().min(1).max(20000),
refs: z.array(refInput).max(10).default([]),
ratio: z.string().max(20).default("跟随底图"),
count: z.number().int().min(1).max(4).default(1),
clarity: z.string().max(20).default("1.5K"),
derivative: z.string().max(40).nullable().default(null),
}),
response: genResult,
privileged: [privileged.writeMediaChunk, privileged.readMediaChunk, privileged.fetchThird, privileged.fetchBinary, privileged.deleteMedia],
async handler(ctx, args): Promise<GenResult> {
const { prompt, adapted} = adaptPrompt(args.prompt);
const wardrobe = isWardrobeTask(prompt, args.derivative);
const fidelity = wardrobe ? KEEP_ORIGINAL : KEEP_UNCHANGED;
const settings = await loadSettings(ctx);
const db = ctx.db<typeof schema>();
// 用户已在生成开始前点了取消：不启动任何模型调用。
if (args.jobId) {
const prior = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
if (prior[0]?.status === "cancelled") return cancelledResult(adapted);
}

const refRows: { label: string; row: typeof schema.assets.$inferSelect}[] = [];
for (const ref of args.refs) {
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, ref.assetId));
if (rows[0]) refRows.push({ label: ref.label, row: rows[0]});
}
const missingRefs = args.refs.length - refRows.length;
const warning =
missingRefs > 0
? `有 ${missingRefs} 张参考图没能传给模型，这次只能按文字和其余参考图生成。`
: null;
// 提示词 @引用的图若没能真正发出去，宁可报错也不按错误映射生成
const unresolvedError = async (unresolved: string[]): Promise<GenResult> => {
const message = `提示词里引用的 ${unresolved.join("、")} 没能传给模型，已取消这次生成，避免拿错图生成。`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
};

// 「原图尺寸」必须有底图：没有参考图就没有「原图」可跟，
// 宁可报错取消，也不悄悄按默认比例生成一张尺寸不对的图。
if (args.ratio === "原图尺寸" && refRows.length === 0) {
const message =
"选了「原图尺寸」但这次没有底图/参考图，已取消生成。先选中截图（或要提取图片的那个）节点、或在提示词里 @引用它，再生成，输出才会与内嵌图片的原始像素一致。";
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const baseRow = refRows[0]?.row;
const baseSize =
baseRow && baseRow.width > 0 && baseRow.height > 0
? { width: baseRow.width, height: baseRow.height }
: null;

if (settings.provider === "third" && settings.apiUrl && settings.apiKey) {
const sentRows = refRows.filter((r) => r.row.fileRel);
const sentRefs: SentRef[] = sentRows.map((r) => ({ assetId: r.row.id, label: r.label }));
const { prompt: rewritten, unresolved } = rewriteMentions(prompt, sentRefs);
if (unresolved.length) return unresolvedError(unresolved);
const fullPrompt = `${rewritten}\n${fidelity}\n${ratioInstruction(args.ratio, sentRows.length > 0, baseSize)}`;
const images: string[] = [];
for (const r of sentRows) {
if (r.row.fileRel) {
const dataBase64 = await readMediaFileBase64(ctx, r.row.fileRel);
images.push(`data:${r.row.contentType};base64,${dataBase64}`);
}
}
const { status, json} = await thirdPartyFetch(ctx, settings, "/images/generations", {
model: settings.imageModel || "gpt-image-1",
prompt: fullPrompt,
n: args.count,
...(images.length? { image: images}: {}),
});
if (status >= 400) {
const message = `第三方图片模型报错（HTTP ${status}）：${JSON.stringify(json).slice(0, 300)}`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt: rewritten,
sentRefs,
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const data = (json.data as { b64_json?: string; url?: string}[])?? [];
const assets: AssetOut[] = [];
for (const item of data.slice(0, args.count)) {
let b64 = item.b64_json?? "";
let ct = "image/png";
if (!b64 && item.url) {
const fetched = await ctx.executePrivileged(privileged.fetchBinary, { url: item.url});
b64 = fetched.dataBase64;
ct = fetched.contentType.startsWith("image/")? fetched.contentType: "image/png";
}
if (!b64) continue;
assets.push(
await storeAsset(ctx, {
kind: "image",
name: "生成图片",
dataBase64: b64,
contentType: ct,
width: 0,
height: 0,
duration: 0,
source: "generated",
}),
);
}
if (!assets.length) {
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt: rewritten,
sentRefs,
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: "第三方图片模型没有返回图片",
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message: "第三方图片模型没有返回图片"};
}
const cancelledThird = await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt: rewritten,
sentRefs,
status: "done",
resultAssetId: assets[0]?.id ?? null,
extraAssetIds: assets.slice(1).map((a) => a.id),
error: null,
});
if (cancelledThird) {
await discardGeneratedAssets(ctx, assets);
return cancelledResult(adapted);
}
ctx.invalidateQueries({ queryKey: ["assets"] });
return {
mode: "done",
jobId: null,
assets,
warning:
args.ratio === "原图尺寸"
? [warning, "第三方图片模型不能保证确切像素，已在提示词里要求原图尺寸，交付尺寸请核对。"]
.filter(Boolean)
.join(" ")
: warning,
adapted,
message: null,
};
}

if (refRows.length === 0) {
const { prompt: rewritten, unresolved } = rewriteMentions(prompt, []);
if (unresolved.length) return unresolvedError(unresolved);
const fullPrompt = `${rewritten}\n${fidelity}`;
const orientation =
args.ratio === "1:1"
? ("square" as const)
: ["16:9", "4:3", "3:2"].includes(args.ratio)
? ("landscape" as const)
: ("portrait" as const);
const assets: AssetOut[] = [];
for (let i = 0; i < args.count; i++) {
const gen = await ctx.tool.generate_media(
`${fullPrompt}\n${ratioInstruction(args.ratio, false)}高清 ${args.clarity}，完整显示主体不裁切。`,
{ orientation},
);
const id = uid("asset");
const row = {
id,
kind: "image" as const,
name: "生成图片",
blobKey: gen.blobKey,
thumbBlobKey: null,
fileRel: null,
contentType: gen.contentType,
width: 0,
height: 0,
duration: 0,
source: "generated",
createdAt: Date.now(),
};
await db.insert(schema.assets).values(row);
assets.push(await toAssetOut(ctx, row));
}
const cancelledDirect = await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt: rewritten,
sentRefs: [],
status: "done",
resultAssetId: assets[0]?.id ?? null,
extraAssetIds: assets.slice(1).map((a) => a.id),
error: null,
});
if (cancelledDirect) {
await discardGeneratedAssets(ctx, assets);
return cancelledResult(adapted);
}
ctx.invalidateQueries({ queryKey: ["assets"] });
return {
mode: "done",
jobId: null,
assets,
warning:
warning??
(args.refs.length > 0
? "参考图没能传给模型，这次只能按文字生成。"
: null),
adapted,
message: null,
};
}

const sentRows = refRows.filter((r) => r.row.fileRel);
const sentRefs: SentRef[] = sentRows.map((r) => ({ assetId: r.row.id, label: r.label }));
const { prompt: rewritten, unresolved } = rewriteMentions(prompt, sentRefs);
if (unresolved.length) return unresolvedError(unresolved);
const refPaths = sentRows.map((r) => ({
label: r.label,
absPath: `${MEDIA_ROOT}/${r.row.fileRel}`,
}));
const spawned = await spawnGenerationJob(ctx, {
jobId: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "image",
prompt: rewritten,
refPaths,
ratio: args.ratio,
count: args.count,
durationSecs: 0,
clarity: args.clarity,
derivative: args.derivative,
sentRefs,
wardrobe,
baseSize,
});
if (spawned.cancelled) return cancelledResult(adapted);
return {
mode: "job",
jobId: spawned.jobId,
assets: [],
warning:
refPaths.length < refRows.length
? "有参考图没有本地文件、没能传给模型，这次按其余参考图生成。"
: warning,
adapted,
message: null,
};
},
}),

generateVideo: defineAction({
description: "视频生成（AI 生成视频，参考图真传，默认 9:16 / 720P / 8s）",
request: z.object({
canvasId: z.string(),
targetNodeId: z.string(),
jobId: z.string().max(80).optional(),
prompt: z.string().trim().min(1).max(20000),
refs: z.array(refInput).max(10).default([]),
ratio: z.string().max(20).default("9:16"),
count: z.number().int().min(1).max(4).default(1),
durationSecs: z.number().int().min(4).max(15).default(8),
}),
response: genResult,
privileged: [privileged.writeMediaChunk, privileged.readMediaChunk, privileged.fetchThird, privileged.fetchBinary, privileged.deleteMedia],
async handler(ctx, args): Promise<GenResult> {
const { prompt, adapted} = adaptPrompt(args.prompt);
const wardrobe = isWardrobeTask(prompt, null);
const fidelity = wardrobe ? KEEP_ORIGINAL : KEEP_UNCHANGED;
const settings = await loadSettings(ctx);
const db = ctx.db<typeof schema>();
// 用户已在生成开始前点了取消：不启动任何模型调用。
if (args.jobId) {
const prior = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
if (prior[0]?.status === "cancelled") return cancelledResult(adapted);
}
const refRows: { label: string; row: typeof schema.assets.$inferSelect}[] = [];
for (const ref of args.refs) {
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, ref.assetId));
if (rows[0]) refRows.push({ label: ref.label, row: rows[0]});
}
const warning =
args.refs.length > refRows.length
? "有参考图没能传给模型，这次只能按文字和其余参考图生成视频。"
: null;
const unresolvedError = async (unresolved: string[]): Promise<GenResult> => {
const message = `提示词里引用的 ${unresolved.join("、")} 没能传给模型，已取消这次生成，避免拿错图生成。`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
};

// 视频「跟随底图 / 原图尺寸」必须有底图（与图片一致）：没 @引用/没选中
// 任何图片就没有尺寸可跟，报错取消，不悄悄按默认比例生成。
const specialVideoSize = args.ratio === "跟随底图" || args.ratio === "原图尺寸";
const baseImageRow = refRows.find((r) => r.row.kind === "image")?.row;
if (specialVideoSize && !baseImageRow) {
const message =
args.ratio === "跟随底图"
? "选了「跟随底图」但这次没有底图/参考图，已取消生成。先选中底图节点、或在提示词里 @引用它，再生成，视频才会按底图的尺寸/比例出。"
: "选了「原图尺寸」但这次没有底图/参考图，已取消生成。先选中截图（或要提取图片的那个）节点、或在提示词里 @引用它，再生成，视频才会与内嵌图片的原始像素/比例一致。";
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const baseSize =
baseImageRow && baseImageRow.width > 0 && baseImageRow.height > 0
? { width: baseImageRow.width, height: baseImageRow.height }
: null;

if (settings.provider === "third" && settings.apiUrl && settings.apiKey) {
// 第三方视频接口不传参考图：提示词 @了图就不能假装带上了
const { prompt: rewritten, unresolved } = rewriteMentions(prompt, []);
if (unresolved.length) return unresolvedError(unresolved);
// 第三方视频接口不传参考图，没法按底图 A / 内嵌图片 B 的尺寸出片：
// 明确报错，不把「跟随底图/原图尺寸」当 aspect_ratio 发过去、也不悄悄换比例。
if (specialVideoSize) {
const message = `选了「${args.ratio}」，但当前第三方视频接口不传参考图，没法按底图尺寸生成，已取消。切回 Muse 自带模型，或改选固定比例（如 9:16）再生成。`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const fullPrompt = `${rewritten}\n${fidelity}\n${ratioInstruction(args.ratio, false, null, "video")}`;
const { status, json} = await thirdPartyFetch(ctx, settings, "/videos", {
model: settings.videoModel || "sora-2",
prompt: fullPrompt,
duration: args.durationSecs,
aspect_ratio: args.ratio,
});
if (status >= 400) {
const message = `第三方视频模型报错（HTTP ${status}）：${JSON.stringify(json).slice(0, 300)}`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const url =
(json.video_url as string) || (json.url as string) || "";
if (!url) {
const message = "第三方视频接口已受理但没直接返回视频地址（异步接口需在服务商后台查看）；可切回 Muse 自带模型生成。";
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const fetched = await ctx.executePrivileged(privileged.fetchBinary, { url});
const asset = await storeAsset(ctx, {
kind: "video",
name: "生成视频",
dataBase64: fetched.dataBase64,
contentType: fetched.contentType.startsWith("video/")
? fetched.contentType
: "video/mp4",
width: 0,
height: 0,
duration: args.durationSecs,
source: "generated",
});
const cancelledVideo = await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
sentRefs: [],
status: "done",
resultAssetId: asset.id,
extraAssetIds: [],
error: null,
});
if (cancelledVideo) {
await discardGeneratedAssets(ctx, [asset]);
return cancelledResult(adapted);
}
ctx.invalidateQueries({ queryKey: ["assets"] });
return {
mode: "done",
jobId: null,
assets: [asset],
warning:
warning ??
(args.refs.length > 0 ? "第三方视频接口没传参考图，这次只按文字生成。" : null),
adapted,
message: null,
};
}

const sentRows = refRows.filter((r) => r.row.fileRel);
// 选了跟随底图/原图尺寸，底图必须真的发出去（有本地文件）；
// 底图没发出去就没有尺寸可跟，报错取消，不按默认比例出片。
if (
specialVideoSize &&
baseImageRow &&
!sentRows.some((r) => r.row.id === baseImageRow.id)
) {
const message = `选了「${args.ratio}」，但底图的本地文件没能传给模型，已取消生成，避免按错误尺寸出片。刷新画布等底图补齐后再生成。`;
await recordDirectJob(ctx, {
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt,
sentRefs: [],
status: "failed",
resultAssetId: null,
extraAssetIds: [],
error: message,
});
return { mode: "error", jobId: null, assets: [], warning, adapted, message };
}
const sentRefs: SentRef[] = sentRows.map((r) => ({ assetId: r.row.id, label: r.label }));
const { prompt: rewritten, unresolved } = rewriteMentions(prompt, sentRefs);
if (unresolved.length) return unresolvedError(unresolved);
const refPaths = sentRows.map((r) => ({
label: r.label,
absPath: `${MEDIA_ROOT}/${r.row.fileRel}`,
}));
const spawned = await spawnGenerationJob(ctx, {
jobId: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
refPaths,
ratio: args.ratio,
count: args.count,
durationSecs: args.durationSecs,
clarity: "720P",
derivative: null,
sentRefs,
wardrobe,
baseSize,
});
if (spawned.cancelled) return cancelledResult(adapted);
return {
mode: "job",
jobId: spawned.jobId,
assets: [],
warning:
refPaths.length < refRows.length
? "有参考图没有本地文件、没能传给模型，这次按其余参考图生成视频。"
: warning,
adapted,
message: null,
};
},
}),

resendFailedGeneration: defineAction({
description: "补好参考图本地文件后，用原提示词重发一次失败的视频生成",
request: z.object({
canvasId: z.string(),
targetNodeId: z.string(),
failedJobId: z.string(),
refs: z.array(refInput).max(10).default([]),
ratio: z.string().max(20).default("9:16"),
durationSecs: z.number().int().min(4).max(15).default(8),
}),
response: genResult,
privileged: [privileged.statMedia],
async handler(ctx, args): Promise<GenResult> {
const db = ctx.db<typeof schema>();
const fail = (message: string): GenResult => ({
mode: "error",
jobId: null,
assets: [],
warning: null,
adapted: false,
message,
});
const jobRows = await db
.select()
.from(schema.jobs)
.where(eq(schema.jobs.canvasId, args.canvasId))
.orderBy(desc(schema.jobs.createdAt))
.limit(50);
const failed = jobRows.find((j) => j.id === args.failedJobId);
if (
!failed ||
failed.targetNodeId !== args.targetNodeId ||
failed.kind !== "video" ||
failed.status !== "failed"
) {
return fail("要重发的那次失败任务找不到或状态不对，没有重复发送。");
}
// 只重发一次：这个节点只要已经有更新的任务（在跑、成功或又失败），
// 就说明已经重发过了，不再重复生成。
const latestForTarget = jobRows.find((j) => j.targetNodeId === args.targetNodeId);
if (latestForTarget && latestForTarget.id !== failed.id) {
return fail("这个节点已经有更新的生成任务，没有重复发送。");
}
const canvasRows = await db
.select()
.from(schema.canvases)
.where(eq(schema.canvases.id, args.canvasId));
const canvas = canvasRows[0];
if (!canvas) return fail("画布找不到，没能重发。");
type DocNode = Record<string, unknown> & { id?: unknown};
type DocLike = Record<string, unknown> & { nodes?: DocNode[]};
let doc: DocLike;
try {
doc = JSON.parse(canvas.doc) as DocLike;
} catch {
return fail("画布文档读不出来，没能重发。");
}
const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
if (!nodes.some((n) => n.id === args.targetNodeId)) {
return fail("目标节点不在画布上，没能重发。");
}
const patchTargetNode = async (
patch: Record<string, unknown>,
removeKeys: string[] = [],
) => {
const nextNodes = nodes.map((n) => {
if (n.id !== args.targetNodeId) return n;
const next: DocNode = {...n, ...patch};
for (const key of removeKeys) delete next[key];
return next;
});
await db
.update(schema.canvases)
.set({ doc: JSON.stringify({...doc, nodes: nextNodes}), updatedAt: Date.now()})
.where(eq(schema.canvases.id, args.canvasId));
};
// 参考图：本地文件已补到 media/ 的，把 fileRel 记回资产行；
// 还缺的直接写到节点上说明，不悄悄少发一张。
const refRows: { label: string; row: typeof schema.assets.$inferSelect}[] = [];
const missingLabels: string[] = [];
for (const ref of args.refs) {
const rows = await db
.select()
.from(schema.assets)
.where(eq(schema.assets.id, ref.assetId));
const row = rows[0];
if (!row) {
missingLabels.push(ref.label);
continue;
}
if (row.fileRel) {
refRows.push({ label: ref.label, row});
continue;
}
const candidate = `${row.id}.${extOf(row.contentType)}`;
const info = await ctx.executePrivileged(privileged.statMedia, {
relPath: candidate,
});
if (info.exists && info.size > 0) {
await db
.update(schema.assets)
.set({ fileRel: candidate})
.where(eq(schema.assets.id, row.id));
refRows.push({ label: ref.label, row: {...row, fileRel: candidate}});
} else {
missingLabels.push(ref.label);
}
}
if (missingLabels.length) {
const message = `参考图 ${missingLabels.map((l) => `@${l}`).join("、")} 的本地文件还是没补上，已取消重发，避免拿错图生成。`;
await patchTargetNode({ generating: false, genError: message}, ["genStartedAt"]);
// 黑闪整改：重发状态靠客户端轮询，不全量失效
return fail(message);
}
const sentRefs: SentRef[] = refRows.map((r) => ({ assetId: r.row.id, label: r.label}));
const { prompt: rewritten, unresolved} = rewriteMentions(failed.prompt, sentRefs);
if (unresolved.length) {
const message = `提示词里引用的 ${unresolved.join("、")} 没能传给模型，已取消重发，避免拿错图生成。`;
await patchTargetNode({ generating: false, genError: message}, ["genStartedAt"]);
// 黑闪整改：重发状态靠客户端轮询，不全量失效
return fail(message);
}
const refPaths = refRows.map((r) => ({
label: r.label,
absPath: `${MEDIA_ROOT}/${r.row.fileRel}`,
}));
// 重发同样守视频尺寸规则：跟随底图/原图尺寸必须有底图图片
const resendBaseRow = refRows.find((r) => r.row.kind === "image")?.row;
if ((args.ratio === "跟随底图" || args.ratio === "原图尺寸") && !resendBaseRow) {
const message = `选了「${args.ratio}」但这次没有底图/参考图，已取消重发。先选中底图节点、或在提示词里 @引用它，再生成。`;
await patchTargetNode({ generating: false, genError: message}, ["genStartedAt"]);
// 黑闪整改：重发状态靠客户端轮询，不全量失效
return fail(message);
}
try {
const spawned = await spawnGenerationJob(ctx, {
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: "video",
prompt: rewritten,
refPaths,
ratio: args.ratio,
count: 1,
durationSecs: args.durationSecs,
clarity: "720P",
derivative: null,
sentRefs,
wardrobe: isWardrobeTask(rewritten, null),
baseSize:
resendBaseRow && resendBaseRow.width > 0 && resendBaseRow.height > 0
? { width: resendBaseRow.width, height: resendBaseRow.height }
: null,
});
await patchTargetNode(
{ generating: true, genStartedAt: Date.now()},
["genError", "genErrorJobId"],
);
// 黑闪整改：重发状态靠客户端轮询，不全量失效
return { mode: "job", jobId: spawned.jobId, assets: [], warning: null, adapted: false, message: null};
} catch (e) {
const message = `重发没能启动：${e instanceof Error ? e.message : String(e)}`;
await patchTargetNode({ generating: false, genError: message}, ["genStartedAt"]);
// 黑闪整改：重发状态靠客户端轮询，不全量失效
return fail(message);
}
},
}),

cancelGeneration: defineAction({
description: "取消正在进行的图片/视频生成：任务标记已取消，之后到达的结果不交付、节点恢复原状",
request: z.object({
canvasId: z.string(),
targetNodeId: z.string(),
kind: z.enum(["image", "video"]),
jobId: z.string().max(80),
}),
response: z.object({ cancelled: z.boolean(), status: z.string()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
const job = rows[0];
if (!job) {
// 生成请求还没在服务端建任务就被取消：先落一条 cancelled 记录占住
// 这个号，生成请求随后到达时查到它就不再启动/交付。
const now = Date.now();
await db.insert(schema.jobs).values({
id: args.jobId,
canvasId: args.canvasId,
targetNodeId: args.targetNodeId,
kind: args.kind,
status: "cancelled",
prompt: "",
extraAssetIds: "[]",
sentRefs: "[]",
error: "已取消生成",
createdAt: now,
updatedAt: now,
});
// 黑闪整改：取消状态靠客户端轮询，不全量失效
return { cancelled: true, status: "cancelled" };
}
if (job.canvasId !== args.canvasId || job.targetNodeId !== args.targetNodeId) {
return { cancelled: false, status: job.status };
}
if (job.status === "cancelled") return { cancelled: true, status: "cancelled" };
if (job.status === "failed") return { cancelled: false, status: "failed" };
// running 直接取消；刚 done（结果还没被画布取走/其余同组结果还在路上）
// 也允许取消：任务改 cancelled 后轮询不再把结果填进节点，后续
// completeGeneration 回调也会被拒收。
await db
.update(schema.jobs)
.set({ status: "cancelled", error: "已取消生成", updatedAt: Date.now()})
.where(eq(schema.jobs.id, args.jobId));
// 黑闪整改：取消状态靠客户端轮询，不全量失效
return { cancelled: true, status: "cancelled" };
},
}),

completeGeneration: defineAction({
description: "生成任务回调：把生成好的图片/视频文件存入资产库并标记任务完成",
request: z.object({
jobId: z.string(),
dataBase64: z.string().min(1).max(120_000_000),
contentType: z.string().max(100),
width: z.number().int().min(0).max(100000).default(0),
height: z.number().int().min(0).max(100000).default(0),
duration: z.number().min(0).max(86400).default(0),
}),
response: z.object({ ok: z.boolean(), assetId: z.string()}),
privileged: [privileged.writeMediaChunk],
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db
.select()
.from(schema.jobs)
.where(eq(schema.jobs.id, args.jobId));
const job = rows[0];
if (!job) throw new Error("任务不存在");
// 用户已取消这次生成：结果绝不落盘、不交付，回调方据此立即停止。
if (job.status === "cancelled") return { ok: false, assetId: "" };
const asset = await storeAsset(ctx, {
kind: job.kind,
name: job.kind === "image"? "生成图片": "生成视频",
dataBase64: args.dataBase64,
contentType: args.contentType,
width: args.width,
height: args.height,
duration: args.duration,
source: "generated",
});
if (!job.resultAssetId) {
await db
.update(schema.jobs)
.set({ status: "done", resultAssetId: asset.id, updatedAt: Date.now()})
.where(eq(schema.jobs.id, job.id));
} else {
let extras: string[] = [];
try {
extras = JSON.parse(job.extraAssetIds) as string[];
} catch {
extras = [];
}
extras.push(asset.id);
await db
.update(schema.jobs)
.set({ extraAssetIds: JSON.stringify(extras), updatedAt: Date.now()})
.where(eq(schema.jobs.id, job.id));
}
// 黑闪整改：生成完成只由轮询把新结果填回原节点，不全量失效资产表惊动整屏图片
return { ok: true, assetId: asset.id};
},
}),

failGeneration: defineAction({
description: "生成任务回调：标记生成失败及原因",
request: z.object({ jobId: z.string(), error: z.string().max(1000)}),
response: z.object({ ok: z.boolean()}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
const rows = await db.select().from(schema.jobs).where(eq(schema.jobs.id, args.jobId));
// 已取消的任务保持 cancelled，不被后台的失败回调改写成失败。
if (rows[0] && rows[0].status !== "cancelled") {
await db
.update(schema.jobs)
.set({ status: "failed", error: args.error, updatedAt: Date.now()})
.where(eq(schema.jobs.id, args.jobId));
}
// 黑闪整改：失败状态靠客户端轮询，不全量失效
return { ok: true};
},
}),

listJobs: defineAction({
description: "查询画布生成任务状态与结果：默认全部（打开时核对持久结果），onlyRunning 时只查进行中与刚结束的",
request: z.object({
canvasId: z.string(),
onlyRunning: z.boolean().default(false),
sinceUpdatedAt: z.number().min(0).default(0),
}),
response: z.object({
jobs: z.array(
z.object({
id: z.string(),
targetNodeId: z.string(),
kind: z.enum(["image", "video"]),
status: z.enum(["running", "done", "failed", "cancelled"]),
prompt: z.string(),
error: z.string().nullable(),
sentRefs: z.array(z.object({ assetId: z.string(), label: z.string() })),
result: assetOut.nullable(),
extras: z.array(assetOut),
createdAt: z.number(),
}),
),
}),
async handler(ctx, args) {
const db = ctx.db<typeof schema>();
// 打开画布首次核对不截断历史任务：只要用户没删除，以前的
// 图片和视频都必须能回到画布上。黑闪整改：之后轮询只查
// 正在生成的 + sinceUpdatedAt 之后刚结束的，不再每 4 秒
// 把全部历史任务和全部结果资产拉一遍。
const rows = await db
.select()
.from(schema.jobs)
.where(
args.onlyRunning
? and(
eq(schema.jobs.canvasId, args.canvasId),
or(
eq(schema.jobs.status, "running"),
gte(schema.jobs.updatedAt, args.sinceUpdatedAt),
),
)
: eq(schema.jobs.canvasId, args.canvasId),
)
.orderBy(desc(schema.jobs.createdAt));
const extraIdsByJob = new Map<string, string[]>();
const assetIds = new Set<string>();
for (const job of rows) {
if (job.resultAssetId) assetIds.add(job.resultAssetId);
let extraIds: string[] = [];
try {
const parsed = JSON.parse(job.extraAssetIds) as unknown;
if (Array.isArray(parsed)) {
extraIds = parsed.filter((id): id is string => typeof id === "string");
}
} catch {
extraIds = [];
}
extraIdsByJob.set(job.id, extraIds);
for (const id of extraIds) assetIds.add(id);
}
const assetRows = assetIds.size
? await db
.select()
.from(schema.assets)
.where(inArray(schema.assets.id, [...assetIds]))
: [];
const assetById = new Map<string, AssetOut>();
await Promise.all(
assetRows.map(async (row) => {
assetById.set(row.id, await toAssetOut(ctx, row));
}),
);
const jobs = [];
for (const job of rows) {
let status = job.status;
let error = job.error;
if (status === "running" && Date.now() - job.createdAt > 20 * 60_000) {
status = "failed";
error = "生成超时（超过 20 分钟没返回），请重试。";
await db
.update(schema.jobs)
.set({ status, error, updatedAt: Date.now()})
.where(eq(schema.jobs.id, job.id));
}
const result = job.resultAssetId
? assetById.get(job.resultAssetId) ?? null
: null;
const extras = (extraIdsByJob.get(job.id) ?? []).flatMap((id) => {
const asset = assetById.get(id);
return asset ? [asset] : [];
});
let sentRefs: SentRef[] = [];
try {
const parsed = JSON.parse(job.sentRefs) as unknown;
if (Array.isArray(parsed)) {
sentRefs = parsed.filter(
(r): r is SentRef =>
typeof r === "object" && r !== null &&
typeof (r as SentRef).assetId === "string" &&
typeof (r as SentRef).label === "string",
);
}
} catch {
sentRefs = [];
}
jobs.push({
id: job.id,
targetNodeId: job.targetNodeId,
kind: job.kind,
status,
prompt: job.prompt,
error,
sentRefs,
result,
extras,
createdAt: job.createdAt,
});
}
return { jobs};
},
}),

downloadInstallPackage: defineAction({
description: "打包下载原版安装资料包（全部源码、规则与安装说明，不含私人素材、节点数据、资产和密钥）",
request: z.object({}),
response: z.object({
url: z.string(),
filename: z.string(),
size: z.number(),
fileCount: z.number(),
}),
privileged: [privileged.readPackageChunk],
async handler(ctx) {
const folder = "无限画布-原版安装资料包";
const entries: { name: string; data: Buffer }[] = [];
const hashLines: string[] = [];
for (const relPath of PACKAGE_FILES) {
const data = await readPackageFile(ctx, relPath);
entries.push({ name: `${folder}/${relPath}`, data });
hashLines.push(`${await sha256Hex(data)}  ${relPath}`);
}
entries.push({
name: `${folder}/SHA256SUMS.txt`,
data: Buffer.from(`${hashLines.join("\n")}\n`, "utf8"),
});
const zip = buildZip(entries);
const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const filename = `无限画布-原版安装资料包-${stamp}.zip`;
const blobKey = `packages/${filename}`;
await ctx.blobs.put(blobKey, zip, { contentType: "application/zip" });
const url = await ctx.blobs.getUrl(blobKey);
return { url, filename, size: zip.length, fileCount: entries.length };
},
}),
} satisfies ActionsModule;
