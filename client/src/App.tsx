import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { bytesToBase64 } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import {
ADAPT_NOTICE,
DIRECTOR_BOX,
DIRECTOR_STAGE,
emptyDoc,
ensureStableRefNumbers,
frameFor,
healStaleMentions,
looksLikeJimeng,
nodeAllAssetIds,
nodeMediaAssetIds,
nodeVariantIndex,
nodeVariants,
uid,
upstreamMaterialIds,
type CanvasDoc,
type CanvasEdge,
type CanvasNode,
type ComposerDraft,
type DeletionLogEntry,
type MediaVariant,
type TrashEntry,
type NodeType,
type PortSide,
} from "./types";
import modelBase from "./assets/examples/model-base.webp";
import topWhiteShirt from "./assets/examples/top-white-shirt.webp";
import topKnit from "./assets/examples/top-knit.webp";
import pantsJeans from "./assets/examples/pants-jeans.webp";
import skirtBlack from "./assets/examples/skirt-black.webp";
import shoesSneakers from "./assets/examples/shoes-sneakers.webp";
import shoesHeels from "./assets/examples/shoes-heels.webp";
import accessoryNecklace from "./assets/examples/accessory-necklace.webp";

const FIELDS = actionFields<typeof Actions>();

/**
 * 画布版本号（2026-12-15 用户要求）：显示在顶栏画布标题右边，
 * 小字弱化、不抢标题。只在这里定义一处，以后改版本只改这个常量。
 * 递增规则（每次改动都必须按变化大小递增）：
 * - 小修小补（文案、样式、bug 修复）：+0.0.1，如 v1.0.0 -> v1.0.1
 * - 新增/改动功能：+0.1.0，小版本号归零，如 v1.0.3 -> v1.1.0
 * - 大改版/结构性变化：+1.0.0，后两位归零，如 v1.9.2 -> v2.0.0
 * 哪怕只改一处样式/文案，也必须先涨版本号再交付，交付前核对
 * 顶栏实际显示的是新号（2026-12-16 用户指出「已经有小改动，
 * 怎么版本还不变」后补的硬规矩，不许漏涨）。
 * 版本记录：v1.0.0 拖箭头改指向+版本号上线；v1.0.1 去掉箭头
 * 外圆圈、直接拖箭头；v1.0.2 版本号调清楚（不再淡到看不出
 * 变没变）并补涨本次小改动。
 */
const CANVAS_VERSION = "v1.0.2";

/** 节点上下左右四个连线接头 */
const PORT_SIDES: PortSide[] = ["top", "right", "bottom", "left"];
const PORT_LABEL: Record<PortSide, string> = { top: "上", right: "右", bottom: "下", left: "左" };
function portPoint(node: CanvasNode, side: PortSide): { x: number; y: number } {
  switch (side) {
    case "top": return { x: node.x + node.w / 2, y: node.y };
    case "bottom": return { x: node.x + node.w / 2, y: node.y + node.h };
    case "left": return { x: node.x, y: node.y + node.h / 2 };
    default: return { x: node.x + node.w, y: node.y + node.h / 2 };
  }
}
function portNormal(side: PortSide): { x: number; y: number } {
  switch (side) {
    case "top": return { x: 0, y: -1 };
    case "bottom": return { x: 0, y: 1 };
    case "left": return { x: -1, y: 0 };
    default: return { x: 1, y: 0 };
  }
}
/** 落点离节点哪边最近（按宽高归一化），连线就接到哪边的接头 */
function nearestPortSide(node: CanvasNode, p: { x: number; y: number }): PortSide {
  const dx = (p.x - (node.x + node.w / 2)) / Math.max(1, node.w / 2);
  const dy = (p.y - (node.y + node.h / 2)) / Math.max(1, node.h / 2);
  return Math.abs(dx) > Math.abs(dy)
    ? dx > 0
      ? "right"
      : "left"
    : dy > 0
      ? "bottom"
      : "top";
}
/** 落点命中的最上层节点（后渲染的在上面）；margin 是节点外扩的容错距离 */
function edgeDropNode(
  nodes: CanvasNode[],
  p: { x: number; y: number },
  margin: number,
): CanvasNode | undefined {
  return [...nodes]
    .reverse()
    .find(
      (n) =>
        !n.hidden &&
        p.x >= n.x - margin &&
        p.x <= n.x + n.w + margin &&
        p.y >= n.y - margin &&
        p.y <= n.y + n.h + margin,
    );
}

type Asset = ApiResponse<typeof api, "listAssets">["assets"][number];
type RefItem = { assetId: string; url: string; label: string; kind?: "image" | "video" | "audio" };

/**
 * 图片加载优化（2026-12-15 用户要求）：地址稳定。
 * 服务端每次列资产/查任务都会给同一张图换一个新签名地址，
 * 界面若照单全收，整屏 <img> 的 src 一起变化、已解码的图片
 * 被浏览器丢弃重下，就是「生成完成时整屏图片消失再重新加载」。
 * 规则：同一资产在本页第一次拿到的原图/缩略图地址固定用到底，
 * 后来再拿到新地址也不换；只有原先没有缩略图、后来补上时
 * 才采用一次。节点文档里存的地址本来就是长期有效的，
 * 固定首见地址与既有做法一致。
 */
const stableAssetUrls = new Map<string, { url: string; thumbUrl: string }>();

function stabilizeAsset(asset: Asset): Asset {
  if (!asset.id) return asset;
  const known = stableAssetUrls.get(asset.id);
  if (!known) {
    stableAssetUrls.set(asset.id, { url: asset.url, thumbUrl: asset.thumbUrl });
    return asset;
  }
  const url = known.url || asset.url;
  const thumbUrl = known.thumbUrl || asset.thumbUrl;
  if (url !== known.url || thumbUrl !== known.thumbUrl) {
    stableAssetUrls.set(asset.id, { url, thumbUrl });
  }
  if (url === asset.url && thumbUrl === asset.thumbUrl) return asset;
  return { ...asset, url, thumbUrl };
}

/** 已知的稳定缩略图地址（篮筐/@标签等小图用，绝不为小图下原图）。 */
function stableThumbUrl(assetId: string | undefined): string | undefined {
  if (!assetId) return undefined;
  return stableAssetUrls.get(assetId)?.thumbUrl || undefined;
}

/**
 * 生成/上传完成只合并新资产进本地资产表，不全量刷新：
 * 已有资产原样保留（地址不动、图片不重下），新资产插到最前
 * （与服务端按创建时间倒序一致），同 id 的只补空字段。
 */
function mergeAssets(prev: Asset[], incoming: Asset[]): Asset[] {
  if (!incoming.length) return prev;
  const byId = new Map(prev.map((a) => [a.id, a]));
  const fresh: Asset[] = [];
  let changed = false;
  for (const raw of incoming) {
    const asset = stabilizeAsset(raw);
    const old = byId.get(asset.id);
    if (!old) {
      fresh.push(asset);
      byId.set(asset.id, asset);
      changed = true;
      continue;
    }
    const merged: Asset = {
      ...old,
      url: old.url || asset.url,
      thumbUrl: old.thumbUrl || asset.thumbUrl,
      fileRel: old.fileRel ?? asset.fileRel,
      width: old.width || asset.width,
      height: old.height || asset.height,
      duration: old.duration || asset.duration,
    };
    if (
      merged.url !== old.url ||
      merged.thumbUrl !== old.thumbUrl ||
      merged.fileRel !== old.fileRel ||
      merged.width !== old.width ||
      merged.height !== old.height ||
      merged.duration !== old.duration
    ) {
      byId.set(asset.id, merged);
      changed = true;
    }
  }
  if (!changed) return prev;
  return [...fresh, ...prev.map((a) => byId.get(a.id) ?? a)];
}

/**
 * 简单人物替换句自动补全（2026-12-15 用户要求）：用户只写
 * 「以 @图38 为底图，用 @图44 替换 @图38 里面的男生」这类简单句时，
 * 系统按提示词里实际 @编号动态补上保真约束（五官脸型发型眼镜耳环
 * 与参考人物图一致、姿势角度大小与底图一致、背景光线不变），
 * 不写死任何编号。发送前核对清单展示补全后全文：原写白色、
 * 自动补蓝色，并可点「取消补全」恢复原写再发送。
 * 触发条件（保守，判断不清就不补）：
 * - 提示词里至少有两个不同的 @引用（底图 + 人物参考图）；
 * - 有替换类说法（替换/换成/换掉/换人/换脸），且提到人物
 *   （男生/女生/男人/女人/人物/模特/脸/他/她/人 等），
 *   纯换衣服/换背景这类不补人物约束；
 * - 能从句式分清哪张是底图、哪张是人物参考图：
 *   「以@A为底图…用@B替换…」「用@B替换/换掉@A…」
 *   「用@B把@A…换掉」「把@A…换成@B」「@A…换成@B」等；
 *   分不清或引用超过两张又没有明确句式时不补，不乱猜。
 * 用户已经写过的约束不重复补：写了五官/脸型等就不再补人物一致，
 * 写了姿势/角度/大小等就不再补姿势一致，写了背景/光线等就不再补
 * 背景光线不变；三条都已写则不补全。
 * 补全文字里的 @编号与原句相同，发送解析去重、按首次出现顺序，
 * 只发被 @ 的图这一既有规则不变。
 */
type PromptSegment = { text: string; auto: boolean };
type AutoCompletedPrompt = {
  completed: string;
  segments: PromptSegment[];
  baseLabel: string;
  refLabel: string;
};

function autoCompletePersonReplacePrompt(
  raw: string,
): AutoCompletedPrompt | null {
  const mentionRe = /@(图\d+(?:-\d+)?|参考\d+)/g;
  const labels: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = mentionRe.exec(raw)) !== null) {
    const prev = m.index > 0 ? raw[m.index - 1] ?? "" : "";
    const next =
      m.index + m[0].length < raw.length ? raw[m.index + m[0].length] ?? "" : "";
    if (/[A-Za-z0-9._%+\-@]/.test(prev) || /[A-Za-z0-9_]/.test(next)) continue;
    const label = m[1] ?? "";
    if (label && !labels.includes(label)) labels.push(label);
  }
  if (labels.length < 2) return null;
  if (!/(替换|换成|换掉|换人|换脸)/.test(raw)) return null;
  if (
    !/(男生|女生|男人|女人|男孩|女孩|人物|模特|帅哥|美女|换人|换脸|脸|他|她|人(?![工们]))/.test(
      raw,
    )
  ) {
    return null;
  }

  const L = "(图\\d+(?:-\\d+)?|参考\\d+)";
  let baseLabel = "";
  let refLabel = "";
  let explicit = false;
  const ba = raw.match(
    new RegExp(`把@${L}[^。；;]*?(?:换成|替换成|换为|替换为)@${L}`),
  );
  const useReplace = raw.match(
    new RegExp(`用@${L}\\s*(?:替换|换掉|换成)\\s*@${L}`),
  );
  const useBa = raw.match(
    new RegExp(`用@${L}\\s*把@${L}[^。；;]*?(?:换掉|替换|换成)`),
  );
  const baseMarker =
    raw.match(new RegExp(`@${L}\\s*(?:为|作|做)?\\s*底图`)) ??
    raw.match(new RegExp(`底图\\s*(?:是|为|:|：)?\\s*@${L}`));
  const replaceObject = raw.match(new RegExp(`(?:替换|换掉)\\s*@${L}`));
  const huanCheng = raw.match(
    new RegExp(`@${L}[^。；;]*?(?:换成|替换成|换为)@${L}`),
  );

  if (ba?.[1] && ba?.[2]) {
    baseLabel = ba[1];
    refLabel = ba[2];
    explicit = true;
  } else if (useReplace?.[1] && useReplace?.[2]) {
    refLabel = useReplace[1];
    baseLabel = useReplace[2];
    explicit = true;
  } else if (useBa?.[1] && useBa?.[2]) {
    refLabel = useBa[1];
    baseLabel = useBa[2];
    explicit = true;
  } else if (baseMarker?.[1]) {
    baseLabel = baseMarker[1];
    const useRef = raw.match(new RegExp(`用@${L}`));
    const chengRef = raw.match(
      new RegExp(`(?:换成|替换成|换为|替换为)\\s*@${L}`),
    );
    refLabel =
      (useRef?.[1] && useRef[1] !== baseLabel ? useRef[1] : "") ||
      (chengRef?.[1] && chengRef[1] !== baseLabel ? chengRef[1] : "") ||
      (labels.length === 2
        ? (labels.find((l) => l !== baseLabel) ?? "")
        : "");
    explicit = Boolean(refLabel);
  } else if (replaceObject?.[1]) {
    baseLabel = replaceObject[1];
    const useRef = raw.match(new RegExp(`用@${L}`));
    refLabel =
      (useRef?.[1] && useRef[1] !== baseLabel ? useRef[1] : "") ||
      (labels.length === 2
        ? (labels.find((l) => l !== baseLabel) ?? "")
        : "");
    explicit = Boolean(refLabel);
  } else if (huanCheng?.[1] && huanCheng?.[2]) {
    baseLabel = huanCheng[1];
    refLabel = huanCheng[2];
    explicit = true;
  }

  if (
    !explicit ||
    !baseLabel ||
    !refLabel ||
    baseLabel === refLabel ||
    !labels.includes(baseLabel) ||
    !labels.includes(refLabel)
  ) {
    return null;
  }

  const clauses: string[] = [];
  if (!/(五官|脸型|发型|眼镜|耳环)/.test(raw)) {
    clauses.push(`五官脸型发型眼镜耳环与@${refLabel}一致`);
  }
  if (!/(姿势|角度|大小|位置|站位)/.test(raw)) {
    clauses.push(`姿势角度大小与@${baseLabel}一致`);
  }
  if (!/(背景|光线|光影)/.test(raw)) {
    clauses.push("背景光线不变");
  }
  if (!clauses.length) return null;

  const autoText = `，${clauses.join("，")}`;
  const trailing = raw.match(/([。！!？?])\s*$/);
  let completed: string;
  let segments: PromptSegment[];
  if (trailing) {
    const core = raw.slice(0, raw.length - trailing[0].length);
    const punct = trailing[1] ?? "";
    completed = `${core}${autoText}${punct}`;
    segments = [
      { text: core, auto: false },
      { text: autoText, auto: true },
      { text: punct, auto: false },
    ];
  } else {
    completed = `${raw}${autoText}`;
    segments = [
      { text: raw, auto: false },
      { text: autoText, auto: true },
    ];
  }
  return { completed, segments, baseLabel, refLabel };
}

/** 生成结果资产 -> 节点里可切换的一条结果记录。 */
function variantFromAsset(
  rawAsset: Asset,
  dims?: { mediaW: number; mediaH: number; duration: number },
): MediaVariant {
  const asset = stabilizeAsset(rawAsset);
  return {
    assetId: asset.id,
    url: asset.url,
    contentType: asset.contentType,
    mediaW: dims?.mediaW ?? asset.width,
    mediaH: dims?.mediaH ?? asset.height,
    duration: dims?.duration ?? asset.duration,
  };
}

/** 同一次生成的全部结果去重后转成节点 variants（顺序即生成顺序）。 */
function variantsFromAssets(assets: Asset[]): MediaVariant[] {
  const seen = new Set<string>();
  const variants: MediaVariant[] = [];
  for (const asset of assets) {
    if (!asset.id || !asset.url || seen.has(asset.id)) continue;
    seen.add(asset.id);
    variants.push(variantFromAsset(asset));
  }
  return variants;
}

/**
 * 把节点切到同组第 index 个结果：只换当前媒体字段和下标，
 * 节点 id、固定编号、标题、位置、宽度和连线都不动；高度按
 * 新结果的真实长宽比跟随，免得竖图被压进横框里看不清。
 */
function nodeWithVariantSelection(
  node: CanvasNode,
  variants: MediaVariant[],
  index: number,
): CanvasNode {
  const variant = variants[index];
  if (!variant) return node;
  const h =
    variant.mediaW && variant.mediaH
      ? Math.round(
          Math.min(980, Math.max(140, (node.w * variant.mediaH) / variant.mediaW + 30)),
        )
      : node.h;
  return {
    ...node,
    assetId: variant.assetId,
    url: variant.url,
    contentType: variant.contentType,
    mediaW: variant.mediaW,
    mediaH: variant.mediaH,
    duration: variant.duration,
    variants,
    variantIndex: index,
    h,
  };
}

/** 旧数据/导入文件里的 variants 清洗：对不上当前图的整组丢掉，不显示假切换。 */
function normalizeNodeVariants(node: CanvasNode): CanvasNode {
  const variants = nodeVariants(node);
  if (!variants.length) {
    return node.variants || node.variantIndex !== undefined
      ? { ...node, variants: undefined, variantIndex: undefined }
      : node;
  }
  return { ...node, variants, variantIndex: nodeVariantIndex(node, variants) };
}

/** 生成已用时长：mm:ss，超过一小时 h:mm:ss。 */
function fmtElapsed(startedAt: number, now: number): string {
  const secs = Math.max(0, Math.floor((now - startedAt) / 1000));
  const s = secs % 60;
  const m = Math.floor(secs / 60) % 60;
  const h = Math.floor(secs / 3600);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

/**
 * 生成计时隔离（2026-12-15 黑闪整改）：已用时长每秒刷新只
 * 更新这个小组件自己，不再让整个 App（全部节点和连线）每秒
 * 重渲染一遍——整屏重渲染会让浏览器丢弃已解码图片重绘，
 * 就是生成中整屏黑闪/拖动画布卡顿的来源之一。
 */
function ElapsedText({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return <>{fmtElapsed(startedAt, now)}</>;
}

/**
 * 视频封面（2026-12-15 黑闪整改）：视频节点/小图先显示封面，
 * 点播放才加载视频本身，不在出现那一刻自动 seek 解码封面帧
 * （旧做法每个视频一出现就下载+解码，新视频完成那一刻叠加
 * 整屏图块丢弃，就是全黑再出现的来源之一）。
 * 用户真播放过后截一帧作封面：本机内存立刻可用，并存回
 * 服务器作这个视频资产的缩略图（saveAssetThumb），下次
 * 打开画布节点/篮筐/资产库直接显示真封面图，不再下载视频；
 * 还没播放过的显示带播放键和时长的封面占位，不露黑、也不
 * 为封面自动解码（那正是要去掉的黑闪来源）。
 */
const videoPosterCache = new Map<string, string>();

function captureVideoPoster(
  url: string,
  video: HTMLVideoElement,
  assetId?: string,
) {
  if (!url || videoPosterCache.has(url)) return;
  try {
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h) return;
    const scale = Math.min(1, 480 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return;
    ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
    videoPosterCache.set(url, canvas.toDataURL("image/jpeg", 0.8));
    // 存回服务器作视频缩略图：下次打开直接显示真封面
    if (assetId) {
      canvas.toBlob(
        (blob) => {
          if (blob) uploadThumb(assetId, blob);
        },
        "image/jpeg",
        0.8,
      );
    }
    canvas.width = 0;
    canvas.height = 0;
  } catch { /* 跨源等截不了就继续用封面占位，不影响播放 */ }
}

/** 篮筐/资产库/回收站/核对清单里的视频小图：只显示封面，不下载视频。 */
function VideoCoverThumb({
  url,
  thumbUrl,
  duration,
  className,
  label,
}: {
  url: string;
  /** 服务器存好的视频封面缩略图 */
  thumbUrl?: string;
  duration?: number;
  className?: string;
  label?: string;
}) {
  const poster = thumbUrl || videoPosterCache.get(url);
  if (poster) {
    return (
      <img
        src={poster}
        alt={label ?? ""}
        loading="lazy"
        decoding="async"
        className={className}
      />
    );
  }
  return (
    <span
      aria-label={label}
      className={`${className ?? ""} flex items-center justify-center bg-[#22242a] text-[#a8ddf5]`}
    >
      <span aria-hidden="true" className="text-[13px] leading-none">
        ▶{duration ? ` ${Math.round(duration)}s` : ""}
      </span>
    </span>
  );
}

/**
 * 黑屏兜底（2026-12-13 用户反馈：节点图片突然全黑，只剩边框和连线）。
 * 画布上同时挂着二十来张全尺寸原图（单张几 MB、两三千像素），
 * 缩到 15% 时每张只占几十像素，却要按原尺寸解码占内存；
 * 内存/显存一紧张，浏览器就把图片整片丢成黑块，且没有任何提示。
 * 规则：节点里只显示缩小到 768px 以内的缩略图（原图只在详情
 * 面板里看），缩略图排队生成、全局缓存；加载失败不留黑块，
 * 显示标题和「重新加载」，并自动重试、切回页面/恢复网络时再重试。
 * 2026-12-13 续修「又黑了，加载很难」：缩略图原先只存在浏览器
 * 内存里，每次打开都要把全部原图重新下载一遍缩小，下载还没有
 * 超时——几个慢请求占满 3 个并发槽，其余节点无限排队显示
 * 「图片加载中」且不触发重试。现在缩略图生成一次就存回服务器
 * （assets.thumb_blob_key），打开直接加载几十 KB 小图；下载
 * 20 秒超时、加载 30 秒看门狗转失败自动重试，绝不无限加载。
 */
const THUMB_MAX_EDGE = 768;
const thumbCache = new Map<string, string>();
const thumbInflight = new Map<string, Promise<string>>();
let thumbActive = 0;
const thumbWaiters: Array<{ resolve: () => void; priority: boolean }> = [];

async function withThumbSlot<T>(fn: () => Promise<T>, priority = false): Promise<T> {
  if (thumbActive >= 3) {
    await new Promise<void>((resolve) => {
      const waiter = { resolve, priority };
      if (!priority) {
        thumbWaiters.push(waiter);
        return;
      }
      // 用户刚切到的那张优先于画布外节点的缩略图排队，
      // 不能点完 2/2 还要等一堆看不见的图先加载完。
      const firstNormal = thumbWaiters.findIndex((w) => !w.priority);
      if (firstNormal < 0) thumbWaiters.push(waiter);
      else thumbWaiters.splice(firstNormal, 0, waiter);
    });
  }
  thumbActive += 1;
  try {
    return await fn();
  } finally {
    thumbActive -= 1;
    thumbWaiters.shift()?.resolve();
  }
}

type MadeThumb = { src: string; upload: Blob | null };

async function makeThumb(url: string, bust: boolean): Promise<MadeThumb> {
  // 下载必须有超时：没有超时时，几个慢/挂住的请求就能占满 3 个
  // 并发槽，其余节点无限排队、一直显示「图片加载中」且不触发
  // 重试（2026-12-13 用户反馈「又黑了，加载很难」根因）。
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 20_000);
  let blob: Blob;
  try {
    const res = await fetch(url, {
      cache: bust ? "reload" : undefined,
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    blob = await res.blob();
  } finally {
    window.clearTimeout(timer);
  }
  if (!blob.type.startsWith("image/")) throw new Error("读到的不是图片");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    // 解不了码就把原文件交给 <img> 再试，失败会走重试界面
    return { src: URL.createObjectURL(blob), upload: null };
  }
  const scale = Math.min(
    1,
    THUMB_MAX_EDGE / Math.max(bitmap.width, bitmap.height),
  );
  if (scale >= 1) {
    bitmap.close();
    return { src: url, upload: null };
  }
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) {
    bitmap.close();
    return { src: url, upload: null };
  }
  ctx2d.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  // PNG 可能带透明底（抠图），保持 PNG；其余转 webp 省内存
  const type = blob.type === "image/png" ? "image/png" : "image/webp";
  const out = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, type, 0.85),
  );
  return out
    ? { src: URL.createObjectURL(out), upload: out }
    : { src: url, upload: null };
}

/** 缩略图生成一次就存回服务器：以后打开直接加载几十 KB 的小图，
 * 不再每次把全部原图重新下载一遍缩小。存失败不影响本次显示，
 * 下次打开会再生成再存。 */
const thumbUploadTried = new Set<string>();
function uploadThumb(assetId: string, blob: Blob) {
  if (thumbUploadTried.has(assetId)) return;
  thumbUploadTried.add(assetId);
  const type = blob.type;
  if (type !== "image/webp" && type !== "image/png" && type !== "image/jpeg") return;
  void (async () => {
    try {
      const buf = new Uint8Array(await blob.arrayBuffer());
      const res = await api.saveAssetThumb({
        assetId,
        dataBase64: bytesToBase64(buf),
        contentType: type,
      });
      // 只记下这张图新补上的缩略图地址，不刷新资产表、
      // 不惊动其他图片；本节点继续显示刚生成的本地小图。
      if (res.ok && res.thumbUrl) {
        const known = stableAssetUrls.get(assetId);
        if (known && !known.thumbUrl) {
          stableAssetUrls.set(assetId, { ...known, thumbUrl: res.thumbUrl });
        }
      }
    } catch {
      thumbUploadTried.delete(assetId);
    }
  })();
}

/** 缩略图缓存按资产 id 记，不按地址：地址换新也不丢已生成的
 * 小图、不重新下载原图。没有资产 id 时才退回按地址记。 */
function thumbCacheKey(url: string, assetId: string | undefined): string {
  return assetId ?? url;
}

function loadThumb(
  url: string,
  assetId: string | undefined,
  bust = false,
  priority = false,
): Promise<string> {
  const key = thumbCacheKey(url, assetId);
  if (!bust) {
    const hit = thumbCache.get(key);
    if (hit) return Promise.resolve(hit);
    const pending = thumbInflight.get(key);
    if (pending) return pending;
  }
  const tracked = withThumbSlot(() => makeThumb(url, bust), priority).then(
    ({ src, upload }) => {
      thumbCache.set(key, src);
      thumbInflight.delete(key);
      if (assetId && upload) uploadThumb(assetId, upload);
      return src;
    },
    (e: unknown) => {
      thumbInflight.delete(key);
      throw e;
    },
  );
  if (!bust) thumbInflight.set(key, tracked);
  return tracked;
}

/** 节点里的图片：缩略图 + 加载中/失败占位，绝不留一块黑。
 * 有服务器存好的缩略图就直接显示小图，不下载原图；没有才现场
 * 生成（生成完存回服务器）。加载超过 30 秒还没出来按失败处理，
 * 走自动重试，绝不无限「图片加载中」。
 * 视口优先（2026-12-15）：节点没进视口（含周边一圈预加载区）
 * 之前不下载任何图片，拖进画面才开始加载；一旦加载过就
 * 保持显示，拖出画面也不卸载、拖回来不用重下。
 * 打开不先下原图：资产表还没回来时先等它（里面有服务器
 * 缩略图地址），不抢先下载原图做缩略图、等小图到了又换一遍；
 * 资产表 4 秒还没回来才按旧办法现场生成，不无限等。 */
const NodeThumb = memo(function NodeThumb({
  url,
  title,
  thumbUrl,
  assetId,
  priority = false,
  inView = true,
  assetsReady = true,
}: {
  url: string;
  title: string;
  thumbUrl?: string;
  assetId?: string;
  /** 同组切换刚切到的图优先生成缩略图，不排在画布外节点后面 */
  priority?: boolean;
  /** 节点在视口（含预加载边距）内；进过一次就一直保持加载 */
  inView?: boolean;
  /** 资产表是否已回来（决定有没有服务器缩略图可用） */
  assetsReady?: boolean;
}) {
  const cacheKey = thumbCacheKey(url, assetId);
  const [src, setSrc] = useState<string | null>(
    () => thumbCache.get(cacheKey) ?? null,
  );
  // 当前真正显示的那张（2026-12-15 黑闪整改第 6 条）：换图时
  // 新图先在后台加载+解码好才替换，旧图垫底，中间不露黑；
  // 同组 1/2 切换、生成结果填回原节点都走这条，不先卸旧图。
  const [displayed, setDisplayed] = useState<string | null>(
    () => thumbCache.get(cacheKey) ?? null,
  );
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [serverThumbDead, setServerThumbDead] = useState(false);
  const [activated, setActivated] = useState(inView);
  const [assetsWaitDone, setAssetsWaitDone] = useState(false);
  const useServerThumb = Boolean(thumbUrl) && !serverThumbDead && attempt === 0;
  const waitingAssets =
    Boolean(assetId) && !assetsReady && !thumbUrl && !src && !assetsWaitDone;
  const active = activated && !waitingAssets;
  // 这次要显示的候选小图：有服务器缩略图用它，否则用现场生成的
  const candidate = useServerThumb && thumbUrl ? thumbUrl : src;

  useEffect(() => {
    if (inView) setActivated(true);
  }, [inView]);

  useEffect(() => {
    if (!waitingAssets) return;
    const timer = window.setTimeout(() => setAssetsWaitDone(true), 4_000);
    return () => window.clearTimeout(timer);
  }, [waitingAssets]);

  // 换到另一张图（同组切换/生成填回）：重试状态重置，
  // 但 displayed 保留旧图垫底，等新图 decode 好再换。
  const prevAssetRef = useRef(assetId);
  useEffect(() => {
    if (prevAssetRef.current === assetId) return;
    prevAssetRef.current = assetId;
    setAttempt(0);
    setFailed(false);
    setServerThumbDead(false);
  }, [assetId]);

  useEffect(() => {
    setServerThumbDead(false);
  }, [thumbUrl]);

  // 服务器小图同样不许无限挂：15 秒没加载出来就切回现场生成
  useEffect(() => {
    if (!active || !useServerThumb || displayed === thumbUrl) return;
    const timer = window.setTimeout(() => setServerThumbDead(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [active, useServerThumb, displayed, thumbUrl]);

  useEffect(() => {
    if (!active || useServerThumb) return;
    let alive = true;
    setFailed(false);
    const hit = attempt === 0 ? thumbCache.get(cacheKey) : undefined;
    if (hit) {
      setSrc(hit);
      return;
    }
    setSrc(null);
    let settled = false;
    loadThumb(url, assetId, attempt > 0, priority).then(
      (s) => {
        settled = true;
        if (alive) setSrc(s);
      },
      () => {
        settled = true;
        if (alive) setFailed(true);
      },
    );
    // 看门狗：排队/解码任何一环挂住，30 秒后转失败自动重试
    const watchdog = window.setTimeout(() => {
      if (alive && !settled) setFailed(true);
    }, 30_000);
    return () => {
      alive = false;
      window.clearTimeout(watchdog);
    };
  }, [active, url, assetId, cacheKey, attempt, useServerThumb, priority]);

  // 新图先 decode 再上屏：decode 完成前旧图（displayed）继续垫底，
  // 不出现先黑一下再出图。decode 失败但图本身能读时照常上屏，
  // 真读不出来才走失败/切回现场生成。
  useEffect(() => {
    if (!active || !candidate || candidate === displayed) return;
    let alive = true;
    const img = new Image();
    img.src = candidate;
    img
      .decode()
      .then(() => {
        if (alive) setDisplayed(candidate);
      })
      .catch(() => {
        if (!alive) return;
        if (img.naturalWidth > 0) {
          setDisplayed(candidate);
        } else if (useServerThumb) {
          setServerThumbDead(true);
        } else {
          thumbCache.delete(cacheKey);
          setFailed(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [active, candidate, displayed, useServerThumb, cacheKey]);

  // 失败后自动重试两次；切回页面或网络恢复时也立刻重试，
  // 不用用户刷新整个画布。
  useEffect(() => {
    if (!failed) return;
    const retry = () => setAttempt((a) => a + 1);
    const timer =
      attempt < 2 ? window.setTimeout(retry, 3000) : undefined;
    const onVisible = () => {
      if (document.visibilityState === "visible") retry();
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [failed, attempt]);

  if (!activated) {
    return (
      <div className="ph">
        <span>{title}</span>
      </div>
    );
  }
  if (displayed) {
    return (
      <>
        <img
          src={displayed}
          alt={title}
          draggable={false}
          decoding="async"
          className="h-full w-full object-contain"
          onError={() => {
            if (displayed === thumbUrl) {
              setServerThumbDead(true);
              setDisplayed(null);
            } else {
              thumbCache.delete(cacheKey);
              setDisplayed(null);
              setFailed(true);
            }
          }}
        />
        {failed && (
          <span className="absolute inset-x-0 bottom-0 z-[4] flex items-center justify-center gap-2 bg-black/70 px-2 py-1.5 text-xs text-[#ffd7d7]">
            新图没加载出来
            <button
              type="button"
              data-ui
              className="wx-mini-btn"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => setAttempt((a) => a + 1)}
            >
              重新加载
            </button>
          </span>
        )}
      </>
    );
  }
  if (failed) {
    return (
      <div className="ph">
        <span>{title}</span>
        <span>图片没加载出来</span>
        <span>
          <button
            type="button"
            data-ui
            className="wx-mini-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setAttempt((a) => a + 1)}
          >
            重新加载
          </button>
        </span>
      </div>
    );
  }
  return (
    <div className="ph">
      <span>{title}</span>
      <span>图片加载中…</span>
    </div>
  );
});

/** 视频节点媒体（2026-12-15 黑闪整改第 5 条）：先显示封面，
 * 点播放才加载视频，不在节点出现那一刻自动下载/seek 解码
 * 封面帧。没进视口连封面占位都不激活；播放过后截一帧作
 * 真封面存本机内存，之后再显示直接用封面图。换到同组另
 * 一条时回到封面状态，不自动解码新视频。 */
const NodeVideo = memo(function NodeVideo({
  url,
  title,
  assetId,
  thumbUrl,
  duration,
  inView,
}: {
  url: string;
  title: string;
  assetId?: string;
  /** 服务器存好的视频封面缩略图 */
  thumbUrl?: string;
  duration?: number;
  inView: boolean;
}) {
  const [activated, setActivated] = useState(inView);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (inView) setActivated(true);
  }, [inView]);
  // 换了一条视频（同组切换/生成填回）：回到封面，点播放才加载
  useEffect(() => {
    setPlaying(false);
  }, [url]);
  if (!activated) {
    return (
      <div className="ph">
        <span>视频{duration ? ` · ${Math.round(duration)}s` : ""}</span>
      </div>
    );
  }
  if (!playing) {
    const poster = thumbUrl || videoPosterCache.get(url);
    return (
      <>
        {poster ? (
          <img
            src={poster}
            alt={title}
            draggable={false}
            decoding="async"
            className="h-full w-full object-contain"
          />
        ) : (
          <div className="ph">
            <span>视频{duration ? ` · ${Math.round(duration)}s` : ""}</span>
          </div>
        )}
        <button
          type="button"
          data-ui
          aria-label={`播放视频 ${title}${duration ? `，${Math.round(duration)} 秒` : ""}`}
          title="播放视频"
          className="absolute left-1/2 top-1/2 z-[4] flex h-14 w-14 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-[rgba(143,212,247,0.65)] bg-[rgba(13,15,19,0.78)] text-[22px] text-[#eaf4fa] shadow-[0_6px_20px_rgba(0,0,0,0.45)]"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={() => setPlaying(true)}
        >
          ▶
        </button>
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2 top-2 rounded-full bg-black/65 px-2 py-0.5 text-[11px] font-medium text-white"
        >
          ▶ 视频{duration ? ` · ${Math.round(duration)}s` : ""}
        </span>
      </>
    );
  }
  return (
    <>
      <video
        src={url}
        controls
        autoPlay
        playsInline
        preload="auto"
        className="h-full w-full object-contain"
        onPause={(e) => captureVideoPoster(url, e.currentTarget, assetId)}
        onSeeked={(e) => captureVideoPoster(url, e.currentTarget, assetId)}
        onPointerDown={(e) => {
          // 只有底部播放控制条（播放/进度/音量）那一条留给播放器；
          // 画面中间不拦，冒泡到画布拖动节点。以前整块
          // stopPropagation，点视频中间拖不动（图片节点没这问题）。
          // 控制条高度随画布缩放，strip 按当前缩放换算。
          const el = e.currentTarget;
          const rect = el.getBoundingClientRect();
          const scale = el.offsetHeight ? rect.height / el.offsetHeight : 1;
          if (e.clientY >= rect.bottom - 52 * scale) e.stopPropagation();
        }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-2 top-2 rounded-full bg-black/65 px-2 py-0.5 text-[11px] font-medium text-white"
      >
        ▶ 视频{duration ? ` · ${Math.round(duration)}s` : ""}
      </span>
    </>
  );
});

/** 篮筐/@列表/详情同组条里的小图：只用服务器缩略图或本地
 * 已生成的小图，没有就占位，绝不为几十像素的显示下载原图
 * （2026-12-15 打开不先下原图）。 */
const RefThumb = memo(function RefThumb({
  assetId,
  thumbUrl,
  alt,
  className,
}: {
  assetId: string;
  thumbUrl?: string;
  alt: string;
  className?: string;
}) {
  const src = thumbUrl ?? thumbCache.get(assetId);
  if (!src) {
    return <span aria-hidden="true" className={`${className ?? ""} inline-block bg-[#2a2d34]`} />;
  }
  return <img src={src} alt={alt} loading="lazy" decoding="async" className={className} />;
});

/** 详情面板大图：看原图；加载失败自动绕过缓存重读，仍失败给重试按钮。 */
function DetailImage({
  url,
  title,
  thumbUrl,
  onMeasured,
}: {
  url: string;
  title: string;
  /** 节点小图：大图加载好之前垫底显示，不露黑（黑闪整改第 2/6 条） */
  thumbUrl?: string;
  /** 大图实测像素回调，详情分辨率直接用它，不再另建离屏图量尺寸 */
  onMeasured?: (w: number, h: number) => void;
}) {
  const [src, setSrc] = useState(url);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setSrc(url);
    setLoadedSrc(null);
    setFailed(false);
    setAttempt(0);
  }, [url]);

  const recover = useCallback(async () => {
    try {
      const res = await fetch(url, { cache: "reload" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      setSrc(URL.createObjectURL(blob));
      setLoadedSrc(null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [url]);

  if (failed) {
    return (
      <div className="flex min-h-40 flex-col items-center justify-center gap-3 rounded-xl bg-[#202228] p-4 text-center text-sm text-[#a2a6ae]">
        <span>「{title}」没加载出来，原图还在，重新读一次试试。</span>
        <button
          type="button"
          className="wx-mini-btn"
          onClick={() => {
            setAttempt(0);
            void recover();
          }}
        >
          重新加载图片
        </button>
      </div>
    );
  }
  const largeReady = loadedSrc === src;
  return (
    <div className="relative overflow-hidden rounded-xl bg-[#202228]">
      {thumbUrl && !largeReady && (
        <img
          src={thumbUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding="async"
          className="block w-full select-none rounded-xl object-contain"
        />
      )}
      <img
        src={src}
        alt={title}
        draggable={false}
        decoding="async"
        title="按住图片往上拉，滚动查看下方内容"
        className={`block w-full cursor-grab touch-pan-y select-none rounded-xl object-contain active:cursor-grabbing ${
          thumbUrl && !largeReady
            ? "absolute inset-0 h-full opacity-0"
            : thumbUrl
              ? "absolute inset-0 h-full"
              : ""
        }`}
        onLoad={(e) => {
          const img = e.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            onMeasured?.(img.naturalWidth, img.naturalHeight);
          }
          // decode 好再露大图，小图垫底到最后一刻
          img
            .decode()
            .then(() => setLoadedSrc(src))
            .catch(() => setLoadedSrc(src));
        }}
        onError={() => {
          if (attempt < 2) {
            setAttempt((a) => a + 1);
            void recover();
          } else {
            setFailed(true);
          }
        }}
      />
      {thumbUrl && largeReady && (
        // 大图盖住后小图只留占位高度，避免面板高度跳动
        <img
          src={thumbUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="invisible block w-full select-none rounded-xl object-contain"
        />
      )}
      {!largeReady && (
        <span className="pointer-events-none absolute bottom-2 left-2 rounded-full bg-black/65 px-2 py-0.5 text-[11px] font-medium text-white">
          大图加载中…
        </span>
      )}
    </div>
  );
}

/** 没选中节点时，输入框草稿存在这个键下。 */
const CANVAS_DRAFT_KEY = "__canvas__";
const draftStorageKey = (canvasId: string) => `wu-xian-hua-bu-drafts-${canvasId}`;

/**
 * 画布位置（平移+缩放）的本机同步备份：用户一动位置就立刻写，
 * 不等 400ms 防抖的自动保存。退出太快、自动保存没发出去时，
 * 下次打开按这份备份回到上次退出的位置，再补存回服务器。
 */
const viewportStorageKey = (canvasId: string) =>
  `wu-xian-hua-bu-viewport-${canvasId}`;

type Viewport = { x: number; y: number; scale: number };

/** 只认形状对的视口，旧数据/导入文件里的杂值当作没存过位置。 */
function sanitizeViewport(raw: unknown): Viewport | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Partial<Viewport>;
  if (
    typeof v.x !== "number" || !Number.isFinite(v.x) ||
    typeof v.y !== "number" || !Number.isFinite(v.y) ||
    typeof v.scale !== "number" || !Number.isFinite(v.scale) || v.scale <= 0
  ) {
    return null;
  }
  return { x: v.x, y: v.y, scale: Math.min(2.5, Math.max(0.05, v.scale)) };
}

/** 只认形状对的草稿条目，旧数据/导入文件里的杂值直接丢掉。 */
function sanitizeDrafts(raw: unknown): Record<string, ComposerDraft> {
  const out: Record<string, ComposerDraft> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Partial<ComposerDraft>;
    if (typeof entry.text === "string" && typeof entry.updatedAt === "number") {
      out[key] = { text: entry.text, updatedAt: entry.updatedAt };
    }
  }
  return out;
}
/** 只认形状对的回收站条目，旧数据/导入文件里的杂值直接丢掉。 */
function sanitizeTrash(raw: unknown): TrashEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: TrashEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Partial<TrashEntry>;
    if (typeof entry.id !== "string" || typeof entry.deletedAt !== "number") continue;
    const nodes = (Array.isArray(entry.nodes) ? entry.nodes : [])
      .filter(
        (n): n is CanvasNode =>
          Boolean(n) && typeof n.id === "string" && typeof n.type === "string",
      )
      .map(normalizeNodeVariants);
    if (!nodes.length) continue;
    const edges = (Array.isArray(entry.edges) ? entry.edges : []).filter(
      (e) => Boolean(e) && typeof e.id === "string" &&
        typeof e.from === "string" && typeof e.to === "string",
    );
    out.push({
      id: entry.id,
      deletedAt: entry.deletedAt,
      nodes,
      edges,
      drafts: sanitizeDrafts(entry.drafts),
    });
  }
  return out;
}

/** 只认形状对的删除日志条目。 */
function sanitizeDeletionLog(raw: unknown): DeletionLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DeletionLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Partial<DeletionLogEntry>;
    if (typeof entry.at !== "number") continue;
    if (entry.action !== "delete" && entry.action !== "restore" && entry.action !== "purge") continue;
    out.push({
      at: entry.at,
      action: entry.action,
      titles: Array.isArray(entry.titles)
        ? entry.titles.filter((t): t is string => typeof t === "string")
        : [],
    });
  }
  return out.slice(0, 100);
}

function sanitizeStringArray(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string")
    : [];
}

/**
 * 旧画布首次按持久规则打开时，把回收站里之前的图片/视频恢复回画布，
 * 让用户能直接看见；版本记为 1 后，之后再删除的内容留在回收站。
 */
function restorePreviousTrashMedia(doc: CanvasDoc): {
  doc: CanvasDoc;
  restoredCount: number;
} {
  if ((doc.mediaPersistenceVersion ?? 0) >= 1) {
    return { doc, restoredCount: 0 };
  }
  const presentNodeIds = new Set(doc.nodes.map((n) => n.id));
  const presentAssetIds = new Set(doc.nodes.flatMap(nodeMediaAssetIds));
  const restoredNodes: CanvasNode[] = [];
  const restoredEdges: CanvasEdge[] = [];
  const remainingTrash: TrashEntry[] = [];
  const restoredDrafts: Record<string, ComposerDraft> = {};

  for (const entry of doc.trash ?? []) {
    const mediaNodes = entry.nodes.filter(
      (n) =>
        (n.type === "image" || n.type === "video") &&
        n.assetId &&
        !presentNodeIds.has(n.id) &&
        !presentAssetIds.has(n.assetId),
    );
    const mediaIds = new Set(mediaNodes.map((n) => n.id));
    const remainingNodes = entry.nodes.filter((n) => !mediaIds.has(n.id));
    restoredNodes.push(...mediaNodes);
    for (const node of mediaNodes) {
      presentNodeIds.add(node.id);
      for (const assetId of nodeMediaAssetIds(node)) presentAssetIds.add(assetId);
      const draft = entry.drafts?.[node.id];
      if (draft) restoredDrafts[node.id] = draft;
    }
    const remainingIds = new Set(remainingNodes.map((n) => n.id));
    const remainingEdges = entry.edges.filter(
      (e) => remainingIds.has(e.from) && remainingIds.has(e.to),
    );
    restoredEdges.push(
      ...entry.edges.filter(
        (e) =>
          (mediaIds.has(e.from) || mediaIds.has(e.to)) &&
          presentNodeIds.has(e.from) &&
          presentNodeIds.has(e.to),
      ),
    );
    if (remainingNodes.length) {
      remainingTrash.push({
        ...entry,
        nodes: remainingNodes,
        edges: remainingEdges,
        drafts: Object.fromEntries(
          Object.entries(entry.drafts ?? {}).filter(([id]) => remainingIds.has(id)),
        ),
      });
    }
  }

  const existingEdgeIds = new Set(doc.edges.map((e) => e.id));
  const existingEdgePairs = new Set(doc.edges.map((e) => `${e.from}->${e.to}`));
  const edges = restoredEdges.filter((e) => {
    const pair = `${e.from}->${e.to}`;
    if (existingEdgeIds.has(e.id) || existingEdgePairs.has(pair)) return false;
    existingEdgeIds.add(e.id);
    existingEdgePairs.add(pair);
    return true;
  });
  const restoredAssetIds = new Set(restoredNodes.flatMap(nodeMediaAssetIds));
  return {
    doc: {
      ...doc,
      nodes: [...doc.nodes, ...restoredNodes],
      edges: [...doc.edges, ...edges],
      composerDrafts: { ...restoredDrafts, ...doc.composerDrafts },
      trash: remainingTrash,
      purgedAssetIds: (doc.purgedAssetIds ?? []).filter(
        (assetId) => !restoredAssetIds.has(assetId),
      ),
      deletionLog: restoredNodes.length
        ? [
            {
              at: Date.now(),
              action: "restore" as const,
              titles: restoredNodes.map((n) => n.title),
            },
            ...(doc.deletionLog ?? []),
          ].slice(0, 100)
        : doc.deletionLog,
      mediaPersistenceVersion: 1,
    },
    restoredCount: restoredNodes.length,
  };
}

type Panel =
  | "timeline" | "subject" | "wardrobe" | "directorBox" | "directorStage"
  | "layers" | "assets" | "detail" | "trash" | null;
type GenMode = "image" | "video" | "text";
type GenOverride = {
  prompt?: string;
  mode?: GenMode;
  derivative?: string;
  targetNode?: CanvasNode;
  extraRefs?: RefItem[];
  /** 发送前核对清单确认过的参考图，确认后原样发送、不再重新汇总 */
  confirmedRefs?: RefItem[];
};

const EXAMPLES: { src: string; title: string; w: number; h: number; x: number; y: number }[] = [
  { src: modelBase, title: "模特底图", w: 1120, h: 2240, x: 30, y: 30 },
  { src: topWhiteShirt, title: "白衬衫", w: 1920, h: 1280, x: 320, y: 30 },
  { src: topKnit, title: "针织衫", w: 1600, h: 1600, x: 320, y: 250 },
  { src: pantsJeans, title: "牛仔裤", w: 1920, h: 1280, x: 600, y: 30 },
  { src: skirtBlack, title: "半身裙", w: 1920, h: 1280, x: 600, y: 250 },
  { src: shoesSneakers, title: "运动鞋", w: 1920, h: 1280, x: 320, y: 500 },
  { src: shoesHeels, title: "高跟鞋", w: 1600, h: 1600, x: 600, y: 500 },
  { src: accessoryNecklace, title: "项链", w: 1920, h: 1280, x: 880, y: 500 },
];

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? "");
      resolve(s.slice(s.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(blob);
  });
}

/**
 * 给已有媒体补本地文件：浏览器到服务端也分块传（每块 60 万 base64
 * 字符），大图不一次性提交，免得整份载荷在半路被拦下。
 */
async function repairAssetFileChunked(
  assetId: string,
  blob: Blob,
  contentType: string,
): Promise<{ fileRel: string | null }> {
  const dataBase64 = await blobToBase64(blob);
  const CHUNK = 600_000;
  // 每次补文件一个独立临时文件，两个窗口同时补也不会互相写坏；
  // 服务端核对总字节数与原图一致后才换成正式文件。
  const repairId = uid("repair");
  let last: { asset: { fileRel: string | null }; size: number; done: boolean } | null = null;
  let offset = 0;
  for (let at = 0; at < dataBase64.length; at += CHUNK) {
    const final = at + CHUNK >= dataBase64.length;
    last = await api.repairAssetFileChunk({
      assetId,
      repairId,
      dataBase64: dataBase64.slice(at, at + CHUNK),
      offset,
      expectedBytes: blob.size,
      final,
      contentType,
    });
    offset = final ? blob.size : offset + 450_000;
  }
  if (!last?.done || !last.asset.fileRel) {
    throw new Error("服务端没有确认本地文件已补上");
  }
  if (last.size !== blob.size) {
    throw new Error(`本地文件只补进 ${last.size} 字节，应为 ${blob.size} 字节`);
  }
  return last.asset;
}

function measureMedia(
  file: File,
): Promise<{ kind: "image" | "video" | "audio"; w: number; h: number; duration: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    if (file.type.startsWith("image/")) {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve({ kind: "image", w: img.naturalWidth, h: img.naturalHeight, duration: 0 });
      };
      img.onerror = () => reject(new Error("图片读不出来"));
      img.src = url;
    } else if (file.type.startsWith("video/")) {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.onloadedmetadata = () => {
        const r = { kind: "video" as const, w: v.videoWidth, h: v.videoHeight, duration: v.duration || 0 };
        URL.revokeObjectURL(url);
        resolve(r);
      };
      v.onerror = () => reject(new Error("视频读不出来"));
      v.src = url;
    } else if (file.type.startsWith("audio/")) {
      const a = document.createElement("audio");
      a.preload = "metadata";
      a.onloadedmetadata = () => {
        const d = a.duration || 0;
        URL.revokeObjectURL(url);
        resolve({ kind: "audio", w: 0, h: 0, duration: d });
      };
      a.onerror = () => reject(new Error("音频读不出来"));
      a.src = url;
    } else {
      URL.revokeObjectURL(url);
      reject(new Error("只支持图片、视频、音频文件"));
    }
  });
}

async function imageUrlToJpegBase64(url: string): Promise<string | null> {
  try {
    const res = await fetch(url);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return null;
    ctx2d.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const out = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (!out) return null;
    return await blobToBase64(out);
  } catch {
    return null;
  }
}

const ICONS: Record<string, string> = {
  text: "M5 6V4h14v2M12 4v16m-3 0h6",
  image: "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 10a1.6 1.6 0 1 0 0-.01M4 18l5-5 3 3 3-3 5 5",
  video: "M4.5 6h11a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM15.5 10.5l6-3.5v10l-6-3.5",
  audio: "M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
  timeline: "M4 6h16M4 12h16M4 18h10",
  subject: "M12 11.6a3.6 3.6 0 1 0 0-7.2 3.6 3.6 0 0 0 0 7.2zM5 20c1.2-3.4 3.8-5 7-5s5.8 1.6 7 5",
  wardrobe: "M9 11.7a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4zM3.5 19.5c.9-3 2.9-4.5 5.5-4.5s4.6 1.5 5.5 4.5M16 5.6a3.2 3.2 0 0 1 0 6M18.4 15.3c1.2.8 2 2 2.4 3.7",
  model3d: "M12 2.8 21 8v8l-9 5.2L3 16V8zM3 8l9 5 9-5M12 13v8.2",
  directorBox: "M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7z",
  directorStage: "M5 4.5h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM10 20.5h4M12 16.5v4",
  layers: "M12 4l9 5-9 5-9-5zM3 14l9 5 9-5",
  note: "M5 3h14v14l-4 4H5zM15 21v-4h4",
  assets: "M4 5a1 1 0 0 1 1-1h4l2 3h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z",
  upload: "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM9 10a1.6 1.6 0 1 0 0-.01M4 18l5-5 3 3 3-3 5 5",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1",
  attach: "M21 12.5l-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8L13 5a3.7 3.7 0 0 1 5.2 5.2l-8.2 8.2a1.85 1.85 0 0 1-2.6-2.6L15 8.2",
  at: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.5",
  send: "M22 2 11 13M22 2l-7 20-4-9-9-4z",
  fit: "M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3",
  zoomIn: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3M11 8v6M8 11h6",
  zoomOut: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3M8 11h6",
  marquee: "M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3m0 8v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3",
  export: "M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  import: "M12 15V3m0 0 4 4m-4-4L8 7M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  pack: "M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8M1 8l2-5h18l2 5H1zM10 12h4",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  trash: "M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0-1 13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1L6 7m4 4v6m4-6v6",
};

function Icon({ name, size = 19 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name] ?? ICONS.image} />
    </svg>
  );
}

const NODE_LABEL: Record<NodeType, string> = {
  image: "图片",
  video: "视频",
  audio: "音频",
  text: "文本",
  note: "便签",
  model3d: "3D 模型",
};

export function App() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<"canvas" | "generate">("canvas");
  const [canvasId, setCanvasId] = useState<string | null>(null);
  const [canvasName, setCanvasName] = useState("未命名画布");
  const [doc, setDocState] = useState<CanvasDoc>(emptyDoc());
  const [viewport, setViewportState] = useState({ x: 40, y: 30, scale: 0.82 });
  const [windowSize, setWindowSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const onResize = () => setWindowSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [selection, setSelectionState] = useState<string[]>([]);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  // 右侧面板宽度：拖左边缘拉宽，图片跟着放大看细节；宽度记住，下次打开还在
  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem("wu-xian-hua-bu-panel-width"));
      if (Number.isFinite(raw) && raw > 0) return Math.min(1400, Math.max(260, raw));
    } catch { /* ignore */ }
    return 330;
  });
  const [panelDragging, setPanelDragging] = useState(false);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");
  // 每次加载/切换画布 +1，触发把该画布的输入框草稿恢复进输入框
  const [canvasLoadSeq, setCanvasLoadSeq] = useState(0);
  const [canvasMenu, setCanvasMenu] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toasts, setToasts] = useState<{ id: string; text: string; kind: "info" | "warn" | "error" }[]>([]);
  const [banner, setBanner] = useState<string | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const [marqueeMode, setMarqueeMode] = useState(false);
  const [skill, setSkill] = useState<string | null>(null);
  const [skillMenu, setSkillMenu] = useState(false);
  // 尺寸信息设置：点底部状态条（图片 16:9 1.5K 1张）打开，不收进「/」菜单
  const [genSettingsOpen, setGenSettingsOpen] = useState(false);
  const [directorCat, setDirectorCat] = useState("相机");
  const [boxRect, setBoxRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [edgeDraft, setEdgeDraft] = useState<{ fromId: string; side: PortSide; x: number; y: number } | null>(null);
  // 拖动已有连线的箭头端改指向（2026-12-15 用户要求）：拖到当前
  // 目标节点的任意一侧改接那一侧，拖到别的节点改指向那个节点，
  // 拖到空白松开取消、恢复原指向。x/y 是指针的画布坐标，
  // hover* 是当前悬停的可落节点与最近侧边，hoverValid 为假表示
  // 落在源节点自己身上或已有同向连线，松开不生效。
  const [edgeDrag, setEdgeDrag] = useState<{
    edgeId: string;
    x: number;
    y: number;
    hoverNodeId: string | null;
    hoverSide: PortSide | null;
    hoverValid: boolean;
  } | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  // 刚删除的撤销条：删完立刻能点「撤销」，过一会儿自动收起（回收站里还在）
  const [undoNotice, setUndoNotice] = useState<{ entryId: string; text: string } | null>(null);
  useEffect(() => {
    if (!undoNotice) return;
    const t = window.setTimeout(
      () => setUndoNotice((cur) => (cur?.entryId === undoNotice.entryId ? null : cur)),
      12000,
    );
    return () => window.clearTimeout(t);
  }, [undoNotice]);
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  // 清空回收站是不可恢复的，面板里先点一次变确认、再点才真清
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  useEffect(() => {
    if (panel !== "trash") setConfirmEmptyTrash(false);
  }, [panel]);

  // composer
  const [genMode, setGenMode] = useState<GenMode>("image");
  const [composerRefs, setComposerRefs] = useState<RefItem[]>([]);
  const [ratio, setRatio] = useState("跟随底图");
  const [videoRatio, setVideoRatio] = useState("9:16");
  const [clarity, setClarity] = useState("1.5K");
  const [videoClarity, setVideoClarity] = useState("720P");
  const [count, setCount] = useState(1);
  const [background, setBackground] = useState("自动");
  const [durationSecs, setDurationSecs] = useState(8);
  const [omniRef, setOmniRef] = useState(true);
  const [copyType, setCopyType] = useState("小红书文案");
  const [generating, setGenerating] = useState(false);
  // 本地直连生成被取消后，请求可能还没返回：顶栏提示和发送按钮
  // 立刻恢复，不等模型跑完（结果回来会被丢弃）。
  const [cancelledActiveGen, setCancelledActiveGen] = useState(false);
  const activeGenJobIdRef = useRef<string | null>(null);
  // 后台真正还在跑的生成任务（来自 listJobs 轮询，不靠节点上的临时标记）：
  // 刷新页面、切走再回来、节点标记丢了，只要任务还在跑，提示就还在。
  const [runningJobs, setRunningJobs] = useState<
    { id: string; targetNodeId: string; kind: "image" | "video"; createdAt: number }[]
  >([]);
  // 生成计时由 ElapsedText 小组件自己每秒刷新（黑闪整改：
  // 不再让整个画布每秒重渲染一遍）
  // 发送前核对清单：这次实际要发给模型的参考图，确认后才真正生成
  const [pendingGen, setPendingGen] = useState<{
    override: GenOverride;
    refs: RefItem[];
    /** 用户原写提示词（白色） */
    prompt: string;
    /** 补全后完整提示词；没触发自动补全时与原写相同 */
    completedPrompt: string;
    /** 完整提示词分段：原写白色、自动补蓝色 */
    promptSegments: PromptSegment[];
    /** 本次是否触发了自动补全 */
    autoCompleted: boolean;
    /** 用户在清单里点过「取消补全」：本次按原写发送，不再补回 */
    autoCancelled: boolean;
    mode: GenMode;
    mentionOnly: boolean;
  } | null>(null);
  const [composerSize, setComposerSize] = useState<{ w: number; h: number }>(() => {
    try {
      const raw = localStorage.getItem("wu-xian-hua-bu-composer");
      if (raw) {
        const parsed = JSON.parse(raw) as { w: number; h: number };
        // 输入框改横向宽版：旧的窄尺寸（会把提示词挤成竖排）迁移到 860 宽
        if (!Number.isFinite(parsed.w) || parsed.w < 640) parsed.w = 860;
        // 框体加高：旧的矮尺寸迁移到新的默认高度
        if (!Number.isFinite(parsed.h) || parsed.h < 160) parsed.h = 176;
        return parsed;
      }
    } catch { /* ignore */ }
    return { w: 860, h: 176 };
  });
  // 点图片引用时的点击特效：被点的节点扩散光圈 + 输入框引用条闪一下
  const [clickPulse, setClickPulse] = useState<{ nodeId: string; assetId: string; key: number } | null>(null);
  useEffect(() => {
    if (!clickPulse) return;
    const t = window.setTimeout(() => setClickPulse(null), 900);
    return () => window.clearTimeout(t);
  }, [clickPulse]);
  const [mention, setMention] = useState<{ query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [refPicker, setRefPicker] = useState(false);
  const [directorBox, setDirectorBox] = useState<Record<string, string>>({});
  const [directorStage, setDirectorStage] = useState<Record<string, string>>({});
  const [wardrobe, setWardrobe] = useState<Record<string, string>>({});
  const [timelineIdx, setTimelineIdx] = useState(0);

  const docRef = useRef(doc);
  const viewportRef = useRef(viewport);
  const selectionRef = useRef(selection);
  const canvasIdRef = useRef<string | null>(null);
  const nameRef = useRef(canvasName);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const refFileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const loadingRef = useRef(true);
  const lastSavedRef = useRef("");
  const clipboardRef = useRef<CanvasNode[]>([]);
  const seenFailedJobs = useRef<Set<string>>(new Set());
  const seenDoneJobs = useRef<Set<string>>(new Set());
  const firstPollCanvasRef = useRef<string | null>(null);
  // 上次轮询开始时间：之后只查进行中 + 刚结束的任务（黑闪整改）
  const lastPollAtRef = useRef(0);
  const pollInFlightRef = useRef(false);
  // 本地文件自动补齐只试一次/张：补不上会明确提示，不反复重试刷屏
  const repairAttemptedRef = useRef<Set<string>>(new Set());
  // 同组其余结果的缩略图预生成只试一次/张，切换时直接显示小图
  const variantThumbPrewarmTriedRef = useRef<Set<string>>(new Set());
  // 重新生成替换本节点时，先去掉当前图；万一生成失败，把原图恢复回来
  const pendingReplaceRef = useRef<Map<string, Partial<CanvasNode>>>(new Map());
  // 用户点过「取消生成」的任务号：直连生成的结果晚到时据此丢弃，
  // 不填进节点、不弹失败提示（服务端也会拒绝交付，双保险）。
  const cancelledGenJobsRef = useRef<Set<string>>(new Set());
  // 详情面板里按住图片往上拉 = 滚动面板看下方内容（2026-12-13 规则）
  const panelScrollDragRef = useRef<{
    pointerId: number;
    startY: number;
    startScrollTop: number;
  } | null>(null);
  const dragRef = useRef<Record<string, unknown> | null>(null);
  // 拖动视频节点（或框选）松手后紧跟的那次 click 要吞掉的时间戳上限：
  // 不吞的话浏览器会把这次 click 当成点视频画面，顺带切换播放/暂停
  const suppressVideoClickUntilRef = useRef(0);
  // 空格是否正被按住：用 ref 同步记录，指针按下时读到的永远是当前状态，
  // 不等 React 状态刷新。焦点在输入框里时也记录（点节点后焦点会自动进
  // 输入框），这样按住空格在画布上拖动照样能框选；只是轻点空格打字不受影响。
  const spaceDownRef = useRef(false);
  // 按下空格那一刻输入框的内容快照：若随后在画布上拖动框选，
  // 把这期间误插入的空格去掉，提示词恢复原样。
  const spaceEditorSnapshotRef = useRef<{ html: string; text: string } | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{ dist: number; scale: number; cx: number; cy: number } | null>(null);
  const fitViewRef = useRef<() => void>(() => {});
  // 加载画布时把存好的位置放回去，这一步不是用户移动位置，
  // 不能给本机备份盖新时间戳，否则旧位置会冒充最新位置。
  const suppressViewportBackupRef = useRef(false);

  const setDoc = useCallback((updater: (d: CanvasDoc) => CanvasDoc) => {
    setDocState((prev) => {
      // 新出现/复制出来的图片节点当场领固定编号（@图N），
      // 篮筐、节点、提示词标签和生成解析从此用同一个号，不再重排
      const next = ensureStableRefNumbers(updater(prev)).doc;
      docRef.current = next;
      return next;
    });
  }, []);
  const setViewport = useCallback((v: Viewport) => {
    viewportRef.current = v;
    setViewportState(v);
    // 用户移动/缩放的当下就同步写本机备份：哪怕立刻退出、
    // 防抖自动保存和 pagehide 发送都没赶上，下次打开也能回到这里。
    const id = canvasIdRef.current;
    if (id && !suppressViewportBackupRef.current) {
      try {
        localStorage.setItem(
          viewportStorageKey(id),
          JSON.stringify({ ...v, updatedAt: Date.now() }),
        );
      } catch { /* 本机备份写不了还有服务器自动保存 */ }
    }
  }, []);
  const setSelection = useCallback((s: string[]) => {
    selectionRef.current = s;
    setSelectionState(s);
  }, []);

  const toast = useCallback((text: string, kind: "info" | "warn" | "error" = "info") => {
    const id = uid("toast");
    setToasts((t) => [...t.slice(-3), { id, text, kind }]);
    window.setTimeout(
      () => setToasts((t) => t.filter((x) => x.id !== id)),
      kind === "info" ? 4200 : 9000,
    );
  }, []);

  const canvasesQuery = useQuery({
    queryKey: ["canvases"],
    queryFn: () => api.listCanvases({}),
    // 黑闪整改：切回页面不自动重拉列表惊动整屏；打开画布
    // 菜单时才刷新，自动保存也不再失效画布列表。
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const assetsQuery = useQuery({
    queryKey: ["assets"],
    // 地址稳定：服务端每次返回的新签名地址不换掉已在用的旧地址，
    // 资产表刷新也不会让整屏图片重新下载。
    // 资产库只保留画布在用的（2026-12-15 规则）：服务端按全部
    // 画布的实际引用过滤，不在画布上的素材进回收站，不再把
    // 以前删掉的全部历史堆在资产库里越积越多。
    queryFn: async () => {
      const res = await api.listAssets({});
      return { assets: res.assets.map(stabilizeAsset) };
    },
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  // 回收站里的素材（不在任何画布上、也不在删除包里的）：
  // 打开回收站面板时才拉，恢复/彻底删除后失效重拉。
  const trashedAssetsQuery = useQuery({
    queryKey: ["trashedAssets"],
    enabled: panel === "trash",
    queryFn: async () => {
      const res = await api.listTrashedAssets({});
      return { ...res, assets: res.assets.map(stabilizeAsset) };
    },
  });
  // 删除/恢复/真有旧图被替换后，资产库/回收站分类要等画布
  // 文档自动保存落库（400ms 防抖）服务端才跟上。黑闪整改：
  // 多次触发防抖合并成一次、等画面停稳再刷，不在生成完成
  // 那一刻无条件全量重拉资产表惊动整屏图片。生成/上传完成
  // 本身只合并新资产（mergeNewAssets），不走这里。
  const refreshAssetListsTimerRef = useRef<number | null>(null);
  const refreshAssetListsSoon = useCallback(() => {
    if (refreshAssetListsTimerRef.current !== null) {
      window.clearTimeout(refreshAssetListsTimerRef.current);
    }
    refreshAssetListsTimerRef.current = window.setTimeout(() => {
      refreshAssetListsTimerRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ["assets"] });
      void queryClient.invalidateQueries({ queryKey: ["trashedAssets"] });
    }, 1600);
  }, [queryClient]);
  // 以前在回收站彻底删除的素材，文件还留着没清（旧逻辑只记
  // 名单不删文件）。打开画布时把这批残留真正清掉，之后彻底
  // 删除当场就清，不再积压。
  useEffect(() => {
    let cancelled = false;
    void api
      .purgeTrashedAssets({ scope: "purged" })
      .then((res) => {
        if (!cancelled && res.deleted > 0) {
          toast(`已清掉 ${res.deleted} 个以前彻底删除的素材文件`);
          refreshAssetListsSoon();
        }
      })
      .catch(() => {
        /* 清理失败不打扰，下次打开再清 */
      });
    return () => {
      cancelled = true;
    };
  }, [toast, refreshAssetListsSoon]);
  // 生成/上传完成只合并新资产，不全量刷新资产表（2026-12-15）：
  // 已有图片地址原样不动，只把新图加进来。
  const mergeNewAssets = useCallback(
    (incoming: Asset[]) => {
      if (!incoming.length) return;
      queryClient.setQueryData<{ assets: Asset[] }>(["assets"], (prev) =>
        prev
          ? { assets: mergeAssets(prev.assets, incoming) }
          : { assets: incoming.map(stabilizeAsset) },
      );
    },
    [queryClient],
  );
  // 当前视口换算到画布坐标，并向外扩一圈预加载区：
  // 视口内（含预加载区）的节点优先加载图片，区外节点
  // 不下载任何图片，拖进画面才开始（2026-12-15 视口优先）。
  const viewRect = useMemo(() => {
    const scale = viewport.scale > 0 ? viewport.scale : 1;
    const marginX = windowSize.w * 0.6;
    const marginY = windowSize.h * 0.6;
    return {
      x0: (-viewport.x - marginX) / scale,
      y0: (-viewport.y - marginY) / scale,
      x1: (windowSize.w - viewport.x + marginX) / scale,
      y1: (windowSize.h - viewport.y + marginY) / scale,
    };
  }, [viewport, windowSize]);
  const nodeInView = useCallback(
    (node: CanvasNode) =>
      node.x + node.w >= viewRect.x0 &&
      node.x <= viewRect.x1 &&
      node.y + node.h >= viewRect.y0 &&
      node.y <= viewRect.y1,
    [viewRect],
  );
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const assets = useMemo(() => assetsQuery.data?.assets ?? [], [assetsQuery.data]);
  // 服务器存好的节点缩略图（小图）：节点/篮筐/@列表优先用它，
  // 不为几十像素的显示去下载几 MB 原图。
  const thumbByAssetId = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of assets) if (a.thumbUrl) map.set(a.id, a.thumbUrl);
    return map;
  }, [assets]);

  // 同一次生成挂在节点里的其余图片提前生成缩略图并存回服务器：
  // 第二张以前只在资产库里、没有节点缩略图，点 2/2 时才现场
  // 下载原图缩小会等很久；提前备好后切换直接显示。
  // 视口优先（2026-12-15）：只预热视口内节点，且等画面停稳
  // 2.5 秒后才开始，绝不和打开画布时屏幕内的图片抢下载；
  // 视口外的同组图拖进画面、停稳后再预热。
  // 黑闪整改：生成中不预热，不和新结果抢下载/解码。
  useEffect(() => {
    if (generating || runningJobs.length > 0 || doc.nodes.some((n) => n.generating)) return;
    const timer = window.setTimeout(() => {
      for (const node of doc.nodes) {
        if (node.type !== "image" || !nodeInView(node)) continue;
        for (const variant of nodeVariants(node)) {
          if (variant.assetId === node.assetId) continue;
          if (thumbByAssetId.has(variant.assetId)) continue;
          if (variantThumbPrewarmTriedRef.current.has(variant.assetId)) continue;
          variantThumbPrewarmTriedRef.current.add(variant.assetId);
          void loadThumb(variant.url, variant.assetId).catch(() => {
            // 预生成失败不打扰用户；真正切过去时 NodeThumb 会优先重试
          });
        }
      }
    }, 2_500);
    return () => window.clearTimeout(timer);
  }, [doc.nodes, thumbByAssetId, nodeInView, generating, runningJobs.length]);

  // @图N 编号读节点上存的固定编号，不按顺序现算：删节点、恢复、
  // 复制都不能让已有图片换号，篮筐/节点/提示词/生成解析四处一致。
  const imageNumbering = useMemo(() => {
    const map = new Map<string, number>();
    let max = 0;
    for (const node of doc.nodes) {
      if (node.type === "image" && node.refNo) {
        map.set(node.id, node.refNo);
        if (node.refNo > max) max = node.refNo;
      }
    }
    // 兜底：还没领到号的图（正常路径 setDoc/加载时已发号）排在后面
    for (const node of doc.nodes) {
      if (node.type === "image" && !map.has(node.id)) {
        max += 1;
        map.set(node.id, max);
      }
    }
    return map;
  }, [doc.nodes]);

  const selectedNode = useMemo(
    () =>
      selection.length === 1
        ? doc.nodes.find((n) => n.id === selection[0]) ?? null
        : null,
    [doc.nodes, selection],
  );

  // 旧图可能只存了展示层、没有生成时要用的本地文件（大文件单次写盘
  // 被挡下过）。打开画布时自动从展示地址把原图补回本地文件，
  // 补好或补不上都明确告诉用户，不等生成被取消才发现。
  // 视口优先（2026-12-15）：补文件要下载原图，只补视口内的，
  // 不在打开时和屏幕内图片抢下载；视口外的拖进画面再补。
  useEffect(() => {
    if (!canvasId || loadingRef.current) return;
    const broken = doc.nodes.filter((node) => {
      if (!node.assetId || !node.url) return false;
      if (node.type !== "image" && node.type !== "video" && node.type !== "audio") return false;
      if (repairAttemptedRef.current.has(node.assetId)) return false;
      if (!nodeInView(node)) return false;
      const asset = assets.find((a) => a.id === node.assetId);
      return Boolean(asset && !asset.fileRel);
    });
    if (!broken.length) return;
    for (const node of broken) {
      if (node.assetId) repairAttemptedRef.current.add(node.assetId);
    }
    void (async () => {
      for (const node of broken) {
        if (!node.assetId || !node.url) continue;
        try {
          const res = await fetch(node.url);
          if (!res.ok) throw new Error(`展示图读不出来（HTTP ${res.status}）`);
          const blob = await res.blob();
          const repaired = await repairAssetFileChunked(
            node.assetId,
            blob,
            blob.type || node.contentType || "",
          );
          toast(`「${node.title}」的本地文件已补上，生成时能真传给模型了`);
          // 只把这一条的 fileRel 合并进资产表，不全量刷新
          const known = assets.find((a) => a.id === node.assetId);
          if (known) mergeNewAssets([{ ...known, fileRel: repaired.fileRel }]);
        } catch (e) {
          toast(
            `「${node.title}」的本地文件没补上，拿它生成时会取消并说明原因：${e instanceof Error ? e.message : String(e)}`,
            "error",
          );
        }
      }
    })();
  }, [assets, canvasId, doc.nodes, mergeNewAssets, nodeInView, toast]);

  // 链路突出：单选一个控件时，它本身和素材篮筐里的逆流素材保持原样，
  // 非这条链路的控件和连线变淡，一眼看清当前链路引用了什么。
  // 没选中（点空白处）或框选多个时不突出，全部恢复正常。
  const chainIds = useMemo<Set<string> | null>(() => {
    const selId = selection.length === 1 ? selection[0] : undefined;
    if (!selId) return null;
    return new Set([
      selId,
      ...upstreamMaterialIds(
        doc.nodes.map((n) => n.id),
        doc.edges,
        selId,
      ),
    ]);
  }, [doc.nodes, doc.edges, selection]);

  // 正在生成的节点：后台任务在跑的（轮询确认）+ 本地直连生成中的。
  // 提示以这个为准，节点上的 generating 标记丢了也不会看不出来。
  const runningByNode = useMemo(() => {
    const map = new Map<string, (typeof runningJobs)[number]>();
    for (const job of runningJobs) {
      const prev = map.get(job.targetNodeId);
      if (!prev || job.createdAt < prev.createdAt) map.set(job.targetNodeId, job);
    }
    return map;
  }, [runningJobs]);

  // ---------- 加载 / 种子示例画布 ----------
  const loadCanvas = useCallback(
    async (id: string) => {
      loadingRef.current = true;
      const res = await api.getCanvas({ id });
      let parsed = emptyDoc();
      let hasLegacyDeliveryFields = false;
      // 服务器文档里到底存没存过位置：存过就原样恢复，
      // 打开时绝不自动适配全部把上次退出的位置冲掉。
      let hasSavedViewport = false;
      try {
        const raw = JSON.parse(res.doc) as Partial<CanvasDoc> & {
          deliveredAssetIds?: unknown;
          dismissedRestoreAssetIds?: unknown;
        };
        hasLegacyDeliveryFields =
          "deliveredAssetIds" in raw || "dismissedRestoreAssetIds" in raw;
        const savedViewport = sanitizeViewport(raw.viewport);
        hasSavedViewport = savedViewport !== null;
        parsed = {
          nodes: (raw.nodes ?? []).map(normalizeNodeVariants),
          edges: raw.edges ?? [],
          viewport: savedViewport ?? { x: 40, y: 30, scale: 0.82 },
          subjects: raw.subjects ?? [],
          composerDrafts: sanitizeDrafts(raw.composerDrafts),
          trash: sanitizeTrash(raw.trash),
          deletionLog: sanitizeDeletionLog(raw.deletionLog),
          // 旧字段只迁移用户明确彻底删除/拒绝恢复过的资产；旧的
          // deliveredAssetIds 直接丢弃，交付过不再是消失的理由。
          purgedAssetIds: sanitizeStringArray(
            raw.purgedAssetIds ?? raw.dismissedRestoreAssetIds,
          ),
          replacedAssetIds: sanitizeStringArray(raw.replacedAssetIds),
          mediaPersistenceVersion:
            typeof raw.mediaPersistenceVersion === "number"
              ? raw.mediaPersistenceVersion
              : undefined,
          nextRefNo:
            typeof raw.nextRefNo === "number" ? raw.nextRefNo : undefined,
        };
        if ((parsed.mediaPersistenceVersion ?? 0) < 1) {
          hasLegacyDeliveryFields = true;
          parsed = restorePreviousTrashMedia(parsed).doc;
        }
      } catch { /* 用空文档 */ }
      // 输入框草稿：服务器文档里有一份，本机 localStorage 里还有一份同步备份
      // （打字当下就写，防打完立刻离开、自动保存还没来得及发出去）。
      // 按更新时间逐条取新的；本机更新的那几条随后靠自动保存补回服务器。
      const serverDoc = parsed;
      const mergedDrafts: Record<string, ComposerDraft> = { ...parsed.composerDrafts };
      try {
        const localRaw = localStorage.getItem(draftStorageKey(id));
        if (localRaw) {
          for (const [key, entry] of Object.entries(sanitizeDrafts(JSON.parse(localRaw)))) {
            const current = mergedDrafts[key];
            if (!current || entry.updatedAt > current.updatedAt) mergedDrafts[key] = entry;
          }
        }
      } catch { /* 本机备份读不了就只用服务器那份 */ }
      // 图片引用编号固定化（2026-12-13 规则）：旧画布按当前顺序发号
      // （和篮筐现在显示的一致），之后永不重排；旧草稿/提示词里因
      // 删节点重排而对不上的 @图N（如 @图18），在能唯一确定时对回
      // 篮筐里的正确编号（如 @图8），生成时就能正确解析。
      const ensured = ensureStableRefNumbers({
        ...parsed,
        composerDrafts: mergedDrafts,
      });
      const healedResult = healStaleMentions(ensured.doc);
      parsed = healedResult.doc;
      const refNumbersChanged =
        ensured.changed || healedResult.healed.length > 0;
      // 位置同理：本机备份比服务器文档新，说明上次退出前移动了位置、
      // 自动保存没赶上发出去，以本机备份为准回到退出时的位置，
      // 随后自动保存会把这个位置补回服务器。
      let initialViewport = parsed.viewport;
      let localViewportNewer = false;
      try {
        const localRaw = localStorage.getItem(viewportStorageKey(id));
        if (localRaw) {
          const local = JSON.parse(localRaw) as { updatedAt?: unknown };
          const localViewport = sanitizeViewport(local);
          if (
            localViewport &&
            typeof local.updatedAt === "number" &&
            local.updatedAt > res.updatedAt
          ) {
            initialViewport = localViewport;
            localViewportNewer = true;
          }
        }
      } catch { /* 本机备份读不了就用服务器存的位置 */ }
      canvasIdRef.current = id;
      setCanvasId(id);
      nameRef.current = res.name;
      setCanvasName(res.name);
      docRef.current = parsed;
      setDocState(parsed);
      suppressViewportBackupRef.current = true;
      setViewport(initialViewport);
      suppressViewportBackupRef.current = false;
      setSelection([]);
      setSelectedEdge(null);
      setRunningJobs([]);
      setUndoNotice(null);
      // 换画布不带上一张画布的输入内容；新画布自己的草稿由加载 effect 恢复
      if (editorRef.current) editorRef.current.innerHTML = "";
      setComposerRefs([]);
      setSkill(null);
      setMention(null);
      // 已保存快照按服务器那份算：本机备份合并进来的草稿与服务器不一致时，
      // 自动保存会把合并结果发回服务器。旧交付字段存在时也强制保存一次，
      // 把它们从服务器文档里清掉。
      lastSavedRef.current =
        hasLegacyDeliveryFields || refNumbersChanged
          ? ""
          : JSON.stringify({ name: res.name, doc: serverDoc, viewport: serverDoc.viewport });
      setSaveState(
        !hasLegacyDeliveryFields &&
          !refNumbersChanged &&
          !localViewportNewer &&
          JSON.stringify(mergedDrafts) === JSON.stringify(serverDoc.composerDrafts ?? {})
          ? "saved"
          : "dirty",
      );
      setCanvasLoadSeq((s) => s + 1);
      loadingRef.current = false;
      // 打开就停在上次退出的位置，不管屏幕宽窄都不自动适配全部——
      // 以前手机宽度打开会先适配全部、再被自动保存写回服务器，
      // 桌面上次退出的位置就这样被冲掉了。只有从没存过位置的
      // 旧画布才适配一次，免得打开是一片空白找不到作品。
      if (!hasSavedViewport && !localViewportNewer && parsed.nodes.length > 0) {
        window.setTimeout(() => fitViewRef.current(), 60);
      }
      if (healedResult.healed.length > 0) {
        toast(
          `草稿里对不上的 ${healedResult.healed
            .map((h) => `@${h.from} 已对回篮筐里的 @${h.to}`)
            .join("、")}，图片编号以后固定不变，删节点也不会再对不上`,
        );
      }
    },
    [setSelection, setViewport, toast],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { canvases } = await api.listCanvases({});
        if (cancelled) return;
        if (canvases.length > 0 && canvases[0]) {
          await loadCanvas(canvases[0].id);
          return;
        }
        // 首次打开：种子示例画布「数字人换装展示」
        toast("正在准备示例画布「数字人换装展示」…");
        const nodes: CanvasNode[] = [];
        for (const ex of EXAMPLES) {
          const blob = await (await fetch(ex.src)).blob();
          const { asset } = await api.uploadMedia({
            kind: "image",
            name: ex.title,
            dataBase64: await blobToBase64(blob),
            contentType: "image/webp",
            width: ex.w,
            height: ex.h,
            duration: 0,
            source: "example",
          });
          const frame = frameFor(ex.w, ex.h, 240);
          nodes.push({
            id: uid("node"),
            type: "image",
            x: ex.x,
            y: ex.y,
            w: frame.w,
            h: frame.h + 30,
            title: ex.title,
            assetId: asset.id,
            url: asset.url,
            contentType: asset.contentType,
            mediaW: ex.w,
            mediaH: ex.h,
          });
        }
        const resultNode: CanvasNode = {
          id: uid("node"),
          type: "image",
          x: 930,
          y: 40,
          w: 280,
          h: 350,
          title: "生成结果",
          prompt: "把@图1模特身上的衣服换成@图2白衬衫、@图4牛仔裤和@图6运动鞋，其他保持原样，服装死保原款。",
        };
        const textNode: CanvasNode = {
          id: uid("node"),
          type: "text",
          x: 30,
          y: 540,
          w: 250,
          h: 120,
          title: "换装说明",
          text: "选中右边的「生成结果」空节点，在下方对话框里写提示词，用 @图1、@图2 引用图片，点生成即可换装。连线带方向，流水顺箭头流；点一个节点，素材篮筐里是逆流水追溯到的可用素材。",
        };
        const all = [...nodes, resultNode, textNode];
        const byTitle = (t: string) => all.find((n) => n.title === t)?.id ?? "";
        const pairs: [string, string][] = [
          ["模特底图", "生成结果"],
          ["白衬衫", "生成结果"],
          ["针织衫", "生成结果"],
          ["牛仔裤", "生成结果"],
          ["半身裙", "生成结果"],
          ["运动鞋", "生成结果"],
          ["高跟鞋", "生成结果"],
          ["项链", "生成结果"],
          ["换装说明", "生成结果"],
          ["白衬衫", "牛仔裤"],
          ["针织衫", "半身裙"],
          ["运动鞋", "牛仔裤"],
          ["高跟鞋", "半身裙"],
        ];
        const edges = pairs
          .map(([a, b]) => ({ id: uid("edge"), from: byTitle(a), to: byTitle(b) }))
          .filter((e) => e.from && e.to);
        const seedDoc: CanvasDoc = {
          nodes: all,
          edges,
          viewport: { x: 24, y: 16, scale: 0.72 },
          subjects: [],
          mediaPersistenceVersion: 1,
        };
        const { id } = await api.createCanvas({
          name: "数字人换装展示",
          doc: JSON.stringify(seedDoc),
        });
        if (cancelled) return;
        await queryClient.invalidateQueries({ queryKey: ["canvases"] });
        await queryClient.invalidateQueries({ queryKey: ["assets"] });
        await loadCanvas(id);
      } catch (e) {
        toast(`加载失败：${e instanceof Error ? e.message : String(e)}`, "error");
        loadingRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------- 自动保存 ----------
  useEffect(() => {
    if (loadingRef.current || !canvasId) return;
    const snapshot = JSON.stringify({ name: canvasName, doc, viewport });
    if (snapshot === lastSavedRef.current) return;
    setSaveState("dirty");
    const timer = window.setTimeout(async () => {
      setSaveState("saving");
      try {
        await api.saveCanvas({
          id: canvasId,
          name: canvasName,
          doc: JSON.stringify({ ...doc, viewport }),
        });
        lastSavedRef.current = snapshot;
        setSaveState("saved");
        // 黑闪整改：自动保存后不再失效画布列表（每次保存都
        // 重拉列表会惊动整屏）；画布名/节点数在打开「更多」
        // 菜单时再刷新。
      } catch (e) {
        setSaveState("dirty");
        toast(`自动保存失败：${e instanceof Error ? e.message : String(e)}`, "error");
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [doc, canvasName, viewport, canvasId, queryClient, toast]);

  // 离开页面（切走/关掉）时不等防抖，立刻把没存的改动发出去，
  // 免得刚打完字就离开、回来文字不见了。pagehide 时普通请求会被
  // 浏览器随页面一起取消，必须用 sendBeacon 才能保证送达。
  useEffect(() => {
    const flush = (useBeacon: boolean) => {
      const id = canvasIdRef.current;
      if (loadingRef.current || !id) return;
      const snapshot = JSON.stringify({
        name: nameRef.current,
        doc: docRef.current,
        viewport: viewportRef.current,
      });
      if (snapshot === lastSavedRef.current) return;
      const args = {
        id,
        name: nameRef.current,
        doc: JSON.stringify({ ...docRef.current, viewport: viewportRef.current }),
      };
      if (useBeacon && typeof navigator.sendBeacon === "function") {
        try {
          const sent = navigator.sendBeacon(
            "./actions",
            new Blob([JSON.stringify({ action: "saveCanvas", args })], {
              type: "application/json",
            }),
          );
          if (sent) {
            lastSavedRef.current = snapshot;
            return;
          }
        } catch { /* beacon 发不了就退回普通请求 */ }
      }
      void api
        .saveCanvas(args)
        .then(() => {
          lastSavedRef.current = snapshot;
        })
        .catch(() => { /* 发不出去时本机草稿备份还在，下次打开合并 */ });
    };
    const onPageHide = () => flush(true);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush(false);
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("wu-xian-hua-bu-composer", JSON.stringify(composerSize));
    } catch { /* ignore */ }
  }, [composerSize]);

  useEffect(() => {
    try {
      localStorage.setItem("wu-xian-hua-bu-panel-width", String(panelWidth));
    } catch { /* ignore */ }
  }, [panelWidth]);

  // ---------- 坐标 / 节点基础操作 ----------
  const screenToWorld = useCallback((sx: number, sy: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    const v = viewportRef.current;
    return {
      x: (sx - (rect?.left ?? 0) - v.x) / v.scale,
      y: (sy - (rect?.top ?? 0) - v.y) / v.scale,
    };
  }, []);

  /**
   * 拖箭头改指向时，指针当前落在哪：命中的节点、最近的一侧、
   * 能不能落。不能落的两种：拖回源节点自己（自连没有意义）、
   * 源节点已经有一条连线指向落点节点（不造平行重复线）。
   * 容错距离按屏幕像素换算，缩放多小都一样好落。
   */
  const evaluateEdgeDrop = useCallback(
    (edgeId: string, world: { x: number; y: number }) => {
      const edge = docRef.current.edges.find((x) => x.id === edgeId);
      const margin = Math.min(64, Math.max(16, 30 / viewportRef.current.scale));
      const hit = edgeDropNode(docRef.current.nodes, world, margin);
      if (!edge || !hit) {
        return { hit: undefined, side: null as PortSide | null, valid: false, duplicate: false };
      }
      const duplicate =
        hit.id !== edge.to &&
        docRef.current.edges.some(
          (x) => x.id !== edge.id && x.from === edge.from && x.to === hit.id,
        );
      return {
        hit,
        side: nearestPortSide(hit, world),
        valid: hit.id !== edge.from && !duplicate,
        duplicate,
      };
    },
    [],
  );

  const viewCenterWorld = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    const v = viewportRef.current;
    return {
      x: ((rect?.width ?? 800) / 2 - v.x) / v.scale,
      y: ((rect?.height ?? 600) / 2 - v.y) / v.scale,
    };
  }, []);

  const patchNode = useCallback(
    (id: string, patch: Partial<CanvasNode>) => {
      setDoc((d) => ({
        ...d,
        nodes: d.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)),
      }));
    },
    [setDoc],
  );

  const applyAssetToNode = useCallback(
    (nodeId: string, rawAsset: Asset, rawVariantAssets?: Asset[]) => {
      // 地址稳定：填进节点的地址固定首见值，之后不换
      const asset = stabilizeAsset(rawAsset);
      const variantAssets = rawVariantAssets?.map(stabilizeAsset);
      const finish = (mw: number, mh: number, duration: number) => {
        // 同一次生成多张/多条：全部结果挂进同一个节点切换
        // （2026-12-14 规则），当前显示 asset 这一张；单张
        // 替换/上传则清掉旧的同组结果，不留对不上的切换入口。
        const grouped = variantsFromAssets(variantAssets ?? [asset]).map(
          (variant) =>
            variant.assetId === asset.id
              ? variantFromAsset(asset, { mediaW: mw, mediaH: mh, duration })
              : variant,
        );
        const variants = grouped.length > 1 ? grouped : undefined;
        const variantIndex = variants
          ? Math.max(0, variants.findIndex((variant) => variant.assetId === asset.id))
          : undefined;
        const groupedIds = new Set(grouped.map((variant) => variant.assetId));
        // 黑闪整改：先看这次到底有没有旧图被替换掉。填空节点
        // 没有旧图，就不刷新资产列表；新资产只合并进本地表。
        const beforeTarget = docRef.current.nodes.find((n) => n.id === nodeId);
        const hadReplacedOld = [
          beforeTarget?.assetId,
          beforeTarget?.genPrev?.assetId,
          ...(beforeTarget?.genPrev?.variants?.map((v) => v.assetId) ?? []),
          ...(beforeTarget ? nodeMediaAssetIds(beforeTarget) : []),
        ].some((id) => Boolean(id) && !groupedIds.has(id as string));
        mergeNewAssets(variantAssets ?? [asset]);
        setDoc((d) => {
          // 结果直接填回原节点（2026-12-13 规则）：被替换掉的旧图
          // 记进 replacedAssetIds，轮询绝不把它另建「之前的图片」
          // 节点补回画布。旧图不在画布上了，按 2026-12-15 规则进
          // 回收站（不再留在资产库），可在回收站恢复到画布。
          // 同组新结果全部挂在节点里，不进这个名单。
          const target = d.nodes.find((n) => n.id === nodeId);
          const replacedIds = [
            target?.assetId,
            target?.genPrev?.assetId,
            ...(target?.genPrev?.variants?.map((v) => v.assetId) ?? []),
            ...(target ? nodeMediaAssetIds(target) : []),
          ].filter(
            (id): id is string => Boolean(id) && !groupedIds.has(id as string),
          );
          return {
            ...d,
            replacedAssetIds: [
              ...new Set([
                ...(d.replacedAssetIds ?? []).filter((id) => !groupedIds.has(id)),
                ...replacedIds,
              ]),
            ],
            nodes: d.nodes.map((n) => {
              if (n.id !== nodeId) return n;
              const frame =
                asset.kind === "audio"
                  ? { w: Math.max(n.w, 280), h: 110 }
                  : mw > 0 && mh > 0
                    ? frameFor(mw, mh, 340)
                    : { w: n.w, h: n.h - 30 };
              return {
                ...n,
                type: asset.kind,
                assetId: asset.id,
                url: asset.url,
                contentType: asset.contentType,
                mediaW: mw,
                mediaH: mh,
                duration,
                variants,
                variantIndex,
                w: frame.w,
                h: frame.h + 30,
                generating: false,
                genStartedAt: undefined,
                genJobId: undefined,
                genError: undefined,
                genErrorJobId: undefined,
                genPrev: undefined,
              };
            }),
          };
        });
        // 真有旧图被替换时，旧图进回收站、资产库只留画布在用
        // 的：文档保存落库后防抖合并刷新两个列表（黑闪整改：
        // 不在生成完成那一刻无条件全量重拉）。填空节点不刷。
        if (hadReplacedOld) refreshAssetListsSoon();
      };
      if (asset.width > 0 && asset.height > 0) {
        finish(asset.width, asset.height, asset.duration);
      } else if (asset.kind === "image") {
        const img = new Image();
        img.onload = () => finish(img.naturalWidth, img.naturalHeight, 0);
        img.onerror = () => finish(0, 0, 0);
        img.src = asset.url;
      } else if (asset.kind === "video") {
        // 黑闪整改：量视频尺寸不再建离屏 video 二次解码。
        // 服务端没给宽高就先按节点原框填入，用户点播放后
        // 详情里会实测更新分辨率。
        finish(0, 0, asset.duration);
      } else {
        finish(0, 0, asset.duration);
      }
    },
    [setDoc, refreshAssetListsSoon, mergeNewAssets],
  );


  /**
   * 取消生成（2026-12-15 用户要求「已经生成中，但是我想中断」）：
   * 生成中节点上的「取消生成」按钮。点下立刻把节点恢复成生成前的
   * 样子（空节点还是空的；替换生成的原图/同组结果整组回来），
   * 同时通知服务端把这次任务标记已取消——后台任务之后交付的
   * 结果会被服务端拒收，直连生成晚到的结果也会被丢弃，
   * 绝不填进节点。后台模型本身可能还会跑完，但结果不交付。
   */
  const cancelNodeGeneration = useCallback(
    async (node: CanvasNode) => {
      const running = runningJobs.find((j) => j.targetNodeId === node.id);
      const jobId = running?.id ?? node.genJobId;
      if (jobId) cancelledGenJobsRef.current.add(jobId);
      if (jobId && jobId === activeGenJobIdRef.current) setCancelledActiveGen(true);
      const prevMedia =
        pendingReplaceRef.current.get(node.id) ??
        (node.genPrev?.assetId ? node.genPrev : undefined);
      pendingReplaceRef.current.delete(node.id);
      const prevIds = new Set<string>([
        ...(prevMedia?.assetId ? [prevMedia.assetId] : []),
        ...(prevMedia?.variants?.map((v) => v.assetId) ?? []),
      ]);
      setRunningJobs((prev) => prev.filter((j) => j.targetNodeId !== node.id));
      setDoc((d) => ({
        ...d,
        // 恢复回来的原图不再算「被替换掉的旧图」
        replacedAssetIds: (d.replacedAssetIds ?? []).filter((id) => !prevIds.has(id)),
        nodes: d.nodes.map((n) =>
          n.id === node.id
            ? {
                ...n,
                ...(prevMedia ?? {}),
                generating: false,
                genStartedAt: undefined,
                genJobId: undefined,
                genError: undefined,
                genErrorJobId: undefined,
                genPrev: undefined,
              }
            : n,
        ),
      }));
      if (!jobId || (node.type !== "image" && node.type !== "video")) {
        toast("已取消生成，节点已恢复原状");
        return;
      }
      try {
        const res = await api.cancelGeneration({
          canvasId: canvasIdRef.current ?? "",
          targetNodeId: node.id,
          kind: node.type,
          jobId,
        });
        toast(
          res.cancelled
            ? "已取消生成，节点已恢复原状，结果不会交付"
            : "这次生成已经结束了，节点已恢复原状",
        );
      } catch (e) {
        toast(
          `取消没能通知到服务端：${e instanceof Error ? e.message : String(e)}。节点已先恢复，若结果还是填进来请再点一次取消。`,
          "error",
        );
      }
    },
    [runningJobs, setDoc, toast],
  );

  /**
   * 节点内切换同一次生成的第几张/条（2026-12-14 规则）：
   * 只换当前结果，节点编号、标题、位置和连线都不动。
   * 2026-12-14 续修（用户反馈「素材库只有一个标号，但是上游
   * 是有两种图」）：同组每张在篮筐里各有自己的标号
   * （@图32-1、@图32-2），切换当前张绝不能把篮筐/提示词里
   * 已分开的两张改写成同一张。
   */
  const switchNodeVariant = useCallback(
    (nodeId: string, index: number) => {
      const node = docRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const variants = nodeVariants(node);
      if (variants.length < 2) return;
      const nextIndex = ((index % variants.length) + variants.length) % variants.length;
      if (nextIndex === nodeVariantIndex(node, variants)) return;
      const next = nodeWithVariantSelection(node, variants, nextIndex);
      setDoc((d) => ({
        ...d,
        nodes: d.nodes.map((n) => (n.id === nodeId ? next : n)),
      }));
      if (!selectionRef.current.includes(nodeId)) setSelection([nodeId]);
    },
    [setDoc, setSelection],
  );

  const addNodeBeside = useCallback(
    (anchor: CanvasNode | null, node: CanvasNode): CanvasNode => {
      const placed = anchor
        ? { ...node, x: anchor.x + anchor.w + 60, y: anchor.y }
        : node;
      setDoc((d) => ({ ...d, nodes: [...d.nodes, placed] }));
      return placed;
    },
    [setDoc],
  );

  // 删除先进回收站：节点、相关连线、输入框草稿整包存下，可撤销/恢复，
  // 并记一条删除日志。以前直接删掉，误删了无处可查、也找不回来。
  const deleteNodes = useCallback(
    (ids: string[]) => {
      const current = docRef.current;
      const removed = current.nodes.filter((n) => ids.includes(n.id));
      if (!removed.length) return;
      const locked = removed.filter((n) => n.locked);
      if (locked.length) {
        toast("有节点被锁定，先在图层里解锁再删", "warn");
        return;
      }
      const entry: TrashEntry = {
        id: uid("trash"),
        deletedAt: Date.now(),
        nodes: removed,
        edges: current.edges.filter((e) => ids.includes(e.from) || ids.includes(e.to)),
        drafts: Object.fromEntries(
          Object.entries(current.composerDrafts ?? {}).filter(([key]) => ids.includes(key)),
        ),
      };
      setDoc((d) => ({
        ...d,
        nodes: d.nodes.filter((n) => !ids.includes(n.id)),
        edges: d.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to)),
        // 被删节点的输入框草稿从画布上清掉（回收站里存着，恢复时一起回来）
        composerDrafts: Object.fromEntries(
          Object.entries(d.composerDrafts ?? {}).filter(([key]) => !ids.includes(key)),
        ),
        trash: [entry, ...(d.trash ?? [])],
        deletionLog: [
          { at: entry.deletedAt, action: "delete" as const, titles: removed.map((n) => n.title) },
          ...(d.deletionLog ?? []),
        ].slice(0, 100),
      }));
      setUndoNotice({
        entryId: entry.id,
        text: `已删除 ${removed.length} 个节点（${removed.map((n) => n.title).join("、")}），在回收站里`,
      });
      // 本机草稿备份同步清，免得下次打开又把删掉的草稿合并回来
      try {
        const id = canvasIdRef.current;
        if (id) {
          const raw = localStorage.getItem(draftStorageKey(id));
          if (raw) {
            const all = sanitizeDrafts(JSON.parse(raw));
            for (const nodeId of ids) delete all[nodeId];
            localStorage.setItem(draftStorageKey(id), JSON.stringify(all));
          }
        }
      } catch { /* ignore */ }
      setSelection(selectionRef.current.filter((id) => !ids.includes(id)));
      if (detailNodeId && ids.includes(detailNodeId)) setPanel(null);
      // 删掉的素材离开资产库、进回收站（文档保存后刷新列表）
      refreshAssetListsSoon();
    },
    [setDoc, setSelection, toast, detailNodeId, refreshAssetListsSoon],
  );

  // 从回收站恢复一包：节点、连线（两端都在才恢复）、草稿一起回来
  const restoreTrashEntry = useCallback(
    (entryId: string) => {
      const entry = (docRef.current.trash ?? []).find((t) => t.id === entryId);
      if (!entry) return;
      setDoc((d) => {
        const existingIds = new Set(d.nodes.map((n) => n.id));
        const nodes = entry.nodes.filter((n) => !existingIds.has(n.id));
        const allIds = new Set([...existingIds, ...nodes.map((n) => n.id)]);
        const existingEdgeIds = new Set(d.edges.map((e) => e.id));
        const edges = entry.edges.filter(
          (e) => allIds.has(e.from) && allIds.has(e.to) && !existingEdgeIds.has(e.id),
        );
        const restoredAssetIds = new Set(entry.nodes.flatMap(nodeMediaAssetIds));
        return {
          ...d,
          nodes: [...d.nodes, ...nodes],
          edges: [...d.edges, ...edges],
          composerDrafts: { ...entry.drafts, ...d.composerDrafts },
          trash: (d.trash ?? []).filter((t) => t.id !== entryId),
          purgedAssetIds: (d.purgedAssetIds ?? []).filter(
            (assetId) => !restoredAssetIds.has(assetId),
          ),
          replacedAssetIds: (d.replacedAssetIds ?? []).filter(
            (assetId) => !restoredAssetIds.has(assetId),
          ),
          deletionLog: [
            { at: Date.now(), action: "restore" as const, titles: entry.nodes.map((n) => n.title) },
            ...(d.deletionLog ?? []),
          ].slice(0, 100),
        };
      });
      setSelection(entry.nodes.map((n) => n.id));
      setUndoNotice((cur) => (cur?.entryId === entryId ? null : cur));
      toast(`已恢复 ${entry.nodes.length} 个节点（${entry.nodes.map((n) => n.title).join("、")}）`);
      // 恢复的素材回到资产库、离开回收站
      refreshAssetListsSoon();
    },
    [setDoc, setSelection, toast, refreshAssetListsSoon],
  );

  // 彻底删除回收站一包：这是用户明确删除，里面的生成结果不再
  // 自动回画布，素材文件（原图/缩略图/本地文件）也一起真清掉，
  // 不再只记名单留着文件越积越多。别的画布还在用的素材服务端
  // 会跳过不删。
  const purgeTrashEntry = useCallback(
    (entryId: string) => {
      const entry = (docRef.current.trash ?? []).find((t) => t.id === entryId);
      if (!entry) return;
      const assetIds = [
        ...new Set([
          ...entry.nodes.flatMap(nodeMediaAssetIds),
          ...entry.nodes.flatMap((n) => [
            ...(n.genPrev?.assetId ? [n.genPrev.assetId] : []),
            ...(n.genPrev?.variants?.map((v) => v.assetId) ?? []),
          ]),
        ]),
      ];
      setDoc((d) => ({
        ...d,
        trash: (d.trash ?? []).filter((t) => t.id !== entryId),
        purgedAssetIds: [
          ...new Set([...(d.purgedAssetIds ?? []), ...assetIds]),
        ],
        deletionLog: [
          { at: Date.now(), action: "purge" as const, titles: entry.nodes.map((n) => n.title) },
          ...(d.deletionLog ?? []),
        ].slice(0, 100),
      }));
      setUndoNotice((cur) => (cur?.entryId === entryId ? null : cur));
      void api
        .purgeAssets({ ids: assetIds })
        .then((res) => {
          toast(
            res.skipped > 0
              ? `已彻底删除；其中 ${res.skipped} 个素材别的画布还在用，文件保留`
              : "已彻底删除，回收站里也没有了，文件已清掉",
          );
          refreshAssetListsSoon();
        })
        .catch((e) => {
          toast(
            `已从回收站移除，但素材文件没清掉：${e instanceof Error ? e.message : String(e)}。下次打开画布会自动再清。`,
            "error",
          );
        });
    },
    [setDoc, toast, refreshAssetListsSoon],
  );

  // 回收站里的素材恢复到画布：建一个节点放回画布中心，
  // 它就重新成为画布在用的，回到资产库、离开回收站。
  const restoreTrashedAsset = useCallback(
    (a: Asset) => {
      const frame =
        a.kind === "audio" ? { w: 280, h: 80 } : frameFor(a.width, a.height, 340);
      const center = viewCenterWorld();
      const node: CanvasNode = {
        id: uid("node"),
        type: a.kind,
        x: center.x - frame.w / 2,
        y: center.y - frame.h / 2,
        w: frame.w,
        h: frame.h + 30,
        title: a.name,
        assetId: a.id,
        url: a.url,
        contentType: a.contentType,
        mediaW: a.width,
        mediaH: a.height,
        duration: a.duration,
      };
      setDoc((d) => ({
        ...d,
        nodes: [...d.nodes, node],
        purgedAssetIds: (d.purgedAssetIds ?? []).filter((id) => id !== a.id),
        replacedAssetIds: (d.replacedAssetIds ?? []).filter((id) => id !== a.id),
      }));
      setSelection([node.id]);
      mergeNewAssets([a]);
      queryClient.setQueryData<{
        assets: Asset[];
        total: number;
        purgedCount: number;
      }>(["trashedAssets"], (prev) =>
        prev
          ? {
              ...prev,
              assets: prev.assets.filter((x) => x.id !== a.id),
              total: Math.max(0, prev.total - 1),
            }
          : prev,
      );
      toast(`已把「${a.name}」恢复到画布`);
      refreshAssetListsSoon();
    },
    [mergeNewAssets, queryClient, refreshAssetListsSoon, setDoc, setSelection, toast, viewCenterWorld],
  );

  // 回收站里的素材彻底删除：文件一起清掉，不能恢复。
  const purgeTrashedAsset = useCallback(
    (a: Asset) => {
      void api
        .purgeAssets({ ids: [a.id] })
        .then((res) => {
          if (res.deleted > 0) {
            queryClient.setQueryData<{
              assets: Asset[];
              total: number;
              purgedCount: number;
            }>(["trashedAssets"], (prev) =>
              prev
                ? {
                    ...prev,
                    assets: prev.assets.filter((x) => x.id !== a.id),
                    total: Math.max(0, prev.total - 1),
                  }
                : prev,
            );
            toast(`已彻底删除「${a.name}」，文件已清掉`);
          } else {
            toast(`「${a.name}」画布还在用，没有删除`, "warn");
          }
          refreshAssetListsSoon();
        })
        .catch((e) => {
          toast(
            `彻底删除失败：${e instanceof Error ? e.message : String(e)}`,
            "error",
          );
        });
    },
    [queryClient, refreshAssetListsSoon, toast],
  );

  // 清空回收站：删除包全部彻底删除 + 不在画布上的素材文件
  // 全部清掉。先把画布文档存落库，服务端分类才认这批已彻底
  // 删除，再清文件。画布还在用的素材不会被清。
  const emptyTrash = useCallback(async () => {
    const current = docRef.current;
    const entries = current.trash ?? [];
    const assetIds = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.nodes.flatMap((n) => [
            ...nodeMediaAssetIds(n),
            ...(n.genPrev?.assetId ? [n.genPrev.assetId] : []),
            ...(n.genPrev?.variants?.map((v) => v.assetId) ?? []),
          ]),
        ),
      ),
    ];
    const nextDoc: CanvasDoc = {
      ...current,
      trash: [],
      purgedAssetIds: [
        ...new Set([...(current.purgedAssetIds ?? []), ...assetIds]),
      ],
      deletionLog:
        entries.length > 0
          ? [
              {
                at: Date.now(),
                action: "purge" as const,
                titles: entries.flatMap((entry) =>
                  entry.nodes.map((n) => n.title),
                ),
              },
              ...(current.deletionLog ?? []),
            ].slice(0, 100)
          : current.deletionLog,
    };
    setDoc(() => nextDoc);
    setConfirmEmptyTrash(false);
    try {
      const id = canvasIdRef.current;
      if (id) {
        await api.saveCanvas({
          id,
          name: nameRef.current,
          doc: JSON.stringify({ ...nextDoc, viewport: viewportRef.current }),
        });
      }
      const res = await api.purgeTrashedAssets({ scope: "all" });
      toast(`回收站已清空，清掉 ${res.deleted} 个素材文件`);
    } catch (e) {
      toast(
        `回收站已清空，但素材文件没清完：${e instanceof Error ? e.message : String(e)}。下次打开画布会自动再清。`,
        "error",
      );
    }
    void queryClient.invalidateQueries({ queryKey: ["assets"] });
    void queryClient.invalidateQueries({ queryKey: ["trashedAssets"] });
  }, [queryClient, setDoc, toast]);

  const duplicateNodes = useCallback(
    (ids: string[]) => {
      const src = docRef.current.nodes.filter((n) => ids.includes(n.id));
      if (!src.length) return;
      const idMap = new Map<string, string>();
      const copies = src.map((n) => {
        const id = uid("node");
        idMap.set(n.id, id);
        // 复制品领新编号，原图的 @图N 不动
        return { ...n, id, x: n.x + 44, y: n.y + 44, generating: false, refNo: undefined };
      });
      const edges = docRef.current.edges
        .filter((e) => idMap.has(e.from) && idMap.has(e.to))
        .map((e) => ({
          id: uid("edge"),
          from: idMap.get(e.from) ?? "",
          to: idMap.get(e.to) ?? "",
        }));
      setDoc((d) => {
        const composerDrafts = { ...d.composerDrafts };
        for (const [fromId, toId] of idMap) {
          const draft = d.composerDrafts?.[fromId];
          if (draft) composerDrafts[toId] = draft;
        }
        return {
          ...d,
          nodes: [...d.nodes, ...copies],
          edges: [...d.edges, ...edges],
          composerDrafts,
        };
      });
      setSelection(copies.map((c) => c.id));
      toast(`已复制 ${copies.length} 个节点`);
    },
    [setDoc, setSelection, toast],
  );

  const createNode = useCallback(
    (type: NodeType, at?: { x: number; y: number }) => {
      const center = at ?? viewCenterWorld();
      const sizes: Record<NodeType, { w: number; h: number }> = {
        image: { w: 260, h: 230 },
        video: { w: 280, h: 230 },
        audio: { w: 280, h: 110 },
        text: { w: 260, h: 150 },
        note: { w: 220, h: 170 },
        model3d: { w: 280, h: 280 },
      };
      const count = docRef.current.nodes.filter((n) => n.type === type).length + 1;
      const node: CanvasNode = {
        id: uid("node"),
        type,
        x: center.x - sizes[type].w / 2 + (count % 5) * 18,
        y: center.y - sizes[type].h / 2 + (count % 5) * 18,
        w: sizes[type].w,
        h: sizes[type].h,
        title: `${NODE_LABEL[type]}${count}`,
        text: type === "text" ? "" : type === "note" ? "双击编辑便签" : undefined,
        color: type === "note" ? "#f5d76e" : undefined,
      };
      setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
      setSelection([node.id]);
      if (type === "image") setGenMode("image");
      if (type === "video") setGenMode("video");
      if (type === "text" || type === "note") setGenMode("text");
      return node;
    },
    [setDoc, setSelection, viewCenterWorld],
  );

  // ---------- 文件进画布（上传 / 拖拽 / 粘贴） ----------
  const handleFiles = useCallback(
    async (
      files: File[],
      at: { x: number; y: number },
      targetNodeId?: string,
    ) => {
      const valid: File[] = [];
      const invalid: string[] = [];
      for (const f of files) {
        if (
          f.type.startsWith("image/") ||
          f.type.startsWith("video/") ||
          f.type.startsWith("audio/")
        ) {
          if (f.size > 40 * 1024 * 1024) invalid.push(`${f.name} 超过 40MB`);
          else valid.push(f);
        } else {
          invalid.push(f.name || "未知文件");
        }
      }
      if (invalid.length) {
        toast(`这些文件类型不对，没放进来：${invalid.join("、")}`, "warn");
      }
      let offset = 0;
      for (const file of valid) {
        try {
          const meta = await measureMedia(file);
          const { asset: uploaded } = await api.uploadMedia({
            kind: meta.kind,
            name: file.name || (meta.kind === "image" ? "粘贴的图片" : "粘贴的媒体"),
            dataBase64: await blobToBase64(file),
            contentType: file.type || "application/octet-stream",
            width: meta.w,
            height: meta.h,
            duration: meta.duration,
            source: "upload",
          });
          const asset = stabilizeAsset(uploaded);
          mergeNewAssets([asset]);
          const target =
            targetNodeId && offset === 0
              ? docRef.current.nodes.find((n) => n.id === targetNodeId)
              : undefined;
          if (
            target &&
            ((target.type === "image" && meta.kind === "image") ||
              (target.type === "video" && meta.kind === "video") ||
              (target.type === "audio" && meta.kind === "audio"))
          ) {
            applyAssetToNode(target.id, asset);
            // 上传的图不是生成出来的，清掉节点上旧的生成提示词，免得点它时误显示
            patchNode(target.id, {
              title: file.name ? file.name.replace(/\.[^.]+$/, "") : target.title,
              prompt: undefined,
              genPrev: undefined,
            });
            setSelection([target.id]);
          } else {
            const frame =
              meta.kind === "audio" ? { w: 280, h: 80 } : frameFor(meta.w, meta.h, 340);
            const node: CanvasNode = {
              id: uid("node"),
              type: meta.kind,
              x: at.x + offset,
              y: at.y + offset,
              w: frame.w,
              h: frame.h + 30,
              title: (file.name || NODE_LABEL[meta.kind]).replace(/\.[^.]+$/, ""),
              assetId: asset.id,
              url: asset.url,
              contentType: asset.contentType,
              mediaW: meta.w,
              mediaH: meta.h,
              duration: meta.duration,
            };
            setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
            setSelection([node.id]);
            if (meta.kind === "image") setGenMode("image");
            if (meta.kind === "video") setGenMode("video");
          }
          offset += 40;
        } catch (e) {
          toast(`「${file.name}」没放进来：${e instanceof Error ? e.message : String(e)}`, "error");
        }
      }
    },
    [applyAssetToNode, mergeNewAssets, patchNode, setDoc, setSelection, toast],
  );

  // 全局拖放/粘贴：拖到画布外也不让浏览器跳走
  useEffect(() => {
    const onDragOver = (e: DragEvent) => e.preventDefault();
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      const assetId = e.dataTransfer?.getData("application/x-canvas-asset");
      const rect = containerRef.current?.getBoundingClientRect();
      const inside =
        rect &&
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) {
        if (e.dataTransfer?.files.length) toast("拖到画布里面再松手", "warn");
        return;
      }
      const world = screenToWorld(e.clientX, e.clientY);
      if (assetId) {
        const asset = assets.find((a) => a.id === assetId);
        if (asset) {
          const frame = asset.kind === "audio" ? { w: 280, h: 80 } : frameFor(asset.width, asset.height, 340);
          const node: CanvasNode = {
            id: uid("node"),
            type: asset.kind,
            x: world.x - frame.w / 2,
            y: world.y - frame.h / 2,
            w: frame.w,
            h: frame.h + 30,
            title: asset.name,
            assetId: asset.id,
            url: asset.url,
            contentType: asset.contentType,
            mediaW: asset.width,
            mediaH: asset.height,
            duration: asset.duration,
          };
          setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
          setSelection([node.id]);
        }
        return;
      }
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.length) return;
      const hit = [...docRef.current.nodes]
        .reverse()
        .find(
          (n) =>
            !n.hidden &&
            world.x >= n.x &&
            world.x <= n.x + n.w &&
            world.y >= n.y &&
            world.y <= n.y + n.h,
        );
      void handleFiles(files, world, hit?.id);
    };
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      const target = e.target as HTMLElement | null;
      const inEditor = target?.closest?.("[contenteditable='true'], input, textarea");
      if (inEditor && target !== editorRef.current) return;
      e.preventDefault();
      const center = viewCenterWorld();
      void handleFiles(files, { x: center.x - 140, y: center.y - 120 });
      toast("已粘贴到画布");
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onPaste);
    };
  }, [assets, handleFiles, screenToWorld, setDoc, setSelection, toast, viewCenterWorld]);

  // ---------- 生成任务轮询 ----------
  useEffect(() => {
    if (!canvasId) return;
    let stopped = false;
    const poll = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        // 黑闪整改第 7 条：打开画布首次轮询全量核对全部历史
        // 任务（持久规则：生成结果不在画布就补回）；之后每 4 秒
        // 只查正在生成的 + 上次轮询后刚结束的，不再每次拉全部
        // 历史任务和全部结果资产。60 秒重叠窗防时钟差漏掉刚
        // 完成的任务，重复返回靠 seenDone/已存在检查去重。
        const firstPoll = firstPollCanvasRef.current !== canvasId;
        const pollStartedAt = Date.now();
        const { jobs: rawJobs } = await api.listJobs(
          firstPoll
            ? { canvasId }
            : {
                canvasId,
                onlyRunning: true,
                sinceUpdatedAt: Math.max(0, lastPollAtRef.current - 60_000),
              },
        );
        lastPollAtRef.current = pollStartedAt;
        // 地址稳定：任务结果里同一张图的新签名地址不换掉已在用的，
        // 轮询每 4 秒回来也不会让节点图片重新下载。
        const jobs = rawJobs.map((job) => ({
          ...job,
          result: job.result ? stabilizeAsset(job.result) : job.result,
          extras: job.extras.map(stabilizeAsset),
        }));
        if (stopped || canvasIdRef.current !== canvasId) return;

        // 正在生成的提示以服务端任务为准：刷新/切走回来也能立刻看出在不在生成
        const running = jobs
          .filter((j) => j.status === "running")
          .map((j) => ({
            id: j.id,
            targetNodeId: j.targetNodeId,
            kind: j.kind,
            createdAt: j.createdAt,
          }));
        setRunningJobs((prev) =>
          JSON.stringify(prev) === JSON.stringify(running) ? prev : running,
        );

        // 每个节点最近一次任务若是失败/被取消，把原因常驻贴在节点上，
        // 不靠一闪而过的 toast；用户关掉后（genErrorJobId 已记）不再贴回。
        // 最近一次是进行中/已成功时，清掉旧的失败提示。
        const latestByTarget = new Map<string, (typeof jobs)[number]>();
        for (const job of jobs) {
          const prev = latestByTarget.get(job.targetNodeId);
          if (!prev || job.createdAt > prev.createdAt) latestByTarget.set(job.targetNodeId, job);
        }
        const applyGenState = (nodes: CanvasNode[]): CanvasNode[] =>
          nodes.map((n) => {
            const latest = latestByTarget.get(n.id);
            if (!latest) return n;
            if (latest.status === "cancelled") {
              // 用户取消了这次生成：节点恢复空/原状（genPrev 整组回来），
              // 不贴失败提示；本地已有更新的一次生成在飞时不动它。
              if (n.generating && (n.genStartedAt ?? 0) > latest.createdAt && n.genJobId !== latest.id) return n;
              if (!n.generating && !n.genPrev?.assetId) return n;
              const restoredPrev =
                !n.assetId && n.genPrev?.assetId
                  ? { ...n.genPrev, genPrev: undefined }
                  : { genPrev: undefined };
              return {
                ...n,
                ...restoredPrev,
                generating: false,
                genStartedAt: undefined,
                genJobId: undefined,
                genError: undefined,
                genErrorJobId: undefined,
              };
            }
            if (latest.status === "failed") {
              // 本地已有更新的一次生成在飞（直连路径还没建任务），别把旧失败贴回来
              if (n.generating && (n.genStartedAt ?? 0) > latest.createdAt) return n;
              // 替换生成失败：原图恢复回本节点（genPrev 随画布保存，
              // 中途刷新过也恢复得回来），不另开节点展示旧图。
              const restoredPrev =
                !n.assetId && n.genPrev?.assetId
                  ? { ...n.genPrev, genPrev: undefined }
                  : { genPrev: undefined };
              if (n.genErrorJobId === latest.id && (n.assetId || !n.genPrev?.assetId)) return n;
              return {
                ...n,
                ...restoredPrev,
                generating: false,
                genStartedAt: undefined,
                genJobId: undefined,
                genError: latest.error ?? "未知原因",
                genErrorJobId: latest.id,
              };
            }
            if (n.genError) {
              return { ...n, genError: undefined, genErrorJobId: undefined };
            }
            return n;
          });
        const genStateChanged = applyGenState(docRef.current.nodes).some(
          (n, i) => n !== docRef.current.nodes[i],
        );
        if (genStateChanged && canvasIdRef.current === canvasId) {
          setDoc((d) => ({ ...d, nodes: applyGenState(d.nodes) }));
        }

        // 打开画布时已存在的失败只贴在节点上，不再弹 toast；本次打开后
        // 新失败的任务才弹。直连生成失败已由调用方提示过，也靠这里去重。
        for (const job of jobs) {
          if (job.status !== "failed") continue;
          if (firstPoll) {
            seenFailedJobs.current.add(job.id);
            continue;
          }
          if (
            !seenFailedJobs.current.has(job.id) &&
            latestByTarget.get(job.targetNodeId)?.id === job.id
          ) {
            seenFailedJobs.current.add(job.id);
            const prevMedia =
              pendingReplaceRef.current.get(job.targetNodeId) ??
              docRef.current.nodes.find((n) => n.id === job.targetNodeId)?.genPrev;
            pendingReplaceRef.current.delete(job.targetNodeId);
            patchNode(job.targetNodeId, {
              generating: false,
              genStartedAt: undefined,
              genError: job.error ?? "未知原因",
              genErrorJobId: job.id,
              genPrev: undefined,
              ...(prevMedia ?? {}),
            });
            toast(`生成失败：${job.error ?? "未知原因"}`, "error");
          }
        }

        const newlyDoneJobIds = new Set<string>();
        for (const job of jobs) {
          if (job.status !== "done" || seenDoneJobs.current.has(job.id)) continue;
          seenDoneJobs.current.add(job.id);
          if (!firstPoll) newlyDoneJobIds.add(job.id);
        }
        if (newlyDoneJobIds.size > 0) {
          // 生成完成只合并新资产，不全量刷新资产表（2026-12-15）：
          // 已有图片地址不动、已显示的不消失不重下，只加新图。
          mergeNewAssets(
            jobs
              .filter((job) => newlyDoneJobIds.has(job.id))
              .flatMap((job) => [...(job.result ? [job.result] : []), ...job.extras]),
          );
        }

        // 原节点替换规则（2026-12-13，用户明确要求，取代此前
        // 「被替换的旧图另建节点保留」的做法）：生成/替换的结果
        // 直接填回原节点，不新开节点窗口展示；被替换掉的旧图不以
        // 新节点补回画布（旧图进回收站，可在回收站恢复）。只有原节点
        // 已经不在画布上（被删/类型已变）时，最新一次的结果才
        // 另建节点，免得生成内容凭空消失。
        // 节点内切换规则（2026-12-14）：同一次生成的多张/多条
        // 全部挂回同一个节点的 variants 里用 1/2 和左右箭头切换，
        // 其余结果不再压进资产库。旧画布里第二张已被记进
        // replacedAssetIds 的，按任务记录认出来挂回原节点并
        // 从名单移除，不用重新生成；切换不换编号和连线。
        const snapshot = docRef.current;
        const presentAssetIds = new Set(snapshot.nodes.flatMap(nodeMediaAssetIds));
        const trashAssetIds = new Set(
          (snapshot.trash ?? []).flatMap((t) => t.nodes.flatMap(nodeAllAssetIds)),
        );
        const purgedAssetIds = new Set(snapshot.purgedAssetIds ?? []);
        const replacedAssetIds = new Set(snapshot.replacedAssetIds ?? []);
        const latestDoneByTarget = new Map<string, (typeof jobs)[number]>();
        for (const job of jobs) {
          if (job.status !== "done") continue;
          const prev = latestDoneByTarget.get(job.targetNodeId);
          if (!prev || job.createdAt > prev.createdAt) {
            latestDoneByTarget.set(job.targetNodeId, job);
          }
        }
        const jobAssets = (job: (typeof jobs)[number]): Asset[] =>
          [...(job.result ? [job.result] : []), ...job.extras].filter(
            (asset) => !purgedAssetIds.has(asset.id),
          );

        // 把同一次生成的其余结果挂回原节点：只认每个节点最近一次
        // 已完成任务，且节点当前显示的正是这组结果之一。用户后来
        // 手动换了图、或更新的一次生成已替换当前图时，旧组结果
        // 不会硬挂到新图上。已挂好的不重复挂、不重复提示。
        type VariantAttachment = {
          nodeId: string;
          title: string;
          kind: "image" | "video";
          variants: MediaVariant[];
          added: number;
        };
        const attachments: VariantAttachment[] = [];
        const groupedAssetIds = new Set<string>();
        for (const job of latestDoneByTarget.values()) {
          if (!job.extras.length) continue;
          const target = snapshot.nodes.find((n) => n.id === job.targetNodeId);
          if (!target || target.type !== job.kind || !target.assetId) continue;
          const assets = jobAssets(job);
          if (assets.length < 2 || !assets.some((asset) => asset.id === target.assetId)) {
            continue;
          }
          for (const asset of assets) groupedAssetIds.add(asset.id);
          const existing = nodeVariants(target);
          const existingById = new Map(existing.map((variant) => [variant.assetId, variant]));
          const variants = assets.map((asset) => {
            const old = existingById.get(asset.id);
            const isCurrent = asset.id === target.assetId;
            return {
              assetId: asset.id,
              url: asset.url || old?.url || target.url || "",
              contentType: asset.contentType || old?.contentType,
              mediaW: asset.width || old?.mediaW || (isCurrent ? target.mediaW : undefined),
              mediaH: asset.height || old?.mediaH || (isCurrent ? target.mediaH : undefined),
              duration:
                asset.duration || old?.duration || (isCurrent ? target.duration : undefined),
            };
          });
          const added = assets.filter((asset) => !existingById.has(asset.id)).length;
          const sameGroup =
            existing.length === assets.length &&
            existing.every((variant, i) => variant.assetId === assets[i]?.id);
          const staleReplaced = assets.some((asset) => replacedAssetIds.has(asset.id));
          if (!sameGroup || staleReplaced) {
            attachments.push({
              nodeId: target.id,
              title: target.title,
              kind: job.kind,
              variants,
              added,
            });
          }
        }
        if (attachments.length > 0) {
          const attachmentByNode = new Map(attachments.map((a) => [a.nodeId, a]));
          const attachedIds = new Set(
            attachments.flatMap((a) => a.variants.map((variant) => variant.assetId)),
          );
          setDoc((d) => ({
            ...d,
            replacedAssetIds: (d.replacedAssetIds ?? []).filter(
              (id) => !attachedIds.has(id),
            ),
            nodes: d.nodes.map((n) => {
              const attachment = attachmentByNode.get(n.id);
              if (!attachment || !n.assetId) return n;
              const index = attachment.variants.findIndex(
                (variant) => variant.assetId === n.assetId,
              );
              if (index < 0) return n;
              return { ...n, variants: attachment.variants, variantIndex: index };
            }),
          }));
          const addedAttachments = attachments.filter((a) => a.added > 0);
          if (addedAttachments.length === 1) {
            const only = addedAttachments[0];
            if (only) {
              toast(
                `「${only.title}」同一次生成的 ${only.variants.length} ${only.kind === "video" ? "条" : "张"}已挂回同一个节点，点${only.kind === "video" ? "视频" : "图片"}下方 ‹ › 就能切换`,
              );
            }
          } else if (addedAttachments.length > 1) {
            toast(
              `有 ${addedAttachments.length} 个节点同一次生成的多张结果已挂回原节点，点图片下方 ‹ › 就能切换`,
            );
          }
        }
        type MissingResult = {
          job: (typeof jobs)[number];
          asset: Asset;
          isExtra: boolean;
          fillTarget: boolean;
          variantAssets: Asset[];
        };
        const missing: MissingResult[] = [];
        const suppressedAssetIds: string[] = [];
        const queuedAssetIds = new Set<string>();
        for (const job of [...jobs].sort((a, b) => a.createdAt - b.createdAt)) {
          if (job.status !== "done") continue;
          const isLatest = latestByTarget.get(job.targetNodeId)?.id === job.id;
          const target = snapshot.nodes.find((n) => n.id === job.targetNodeId);
          const results = [
            ...(job.result ? [{ asset: job.result, isExtra: false }] : []),
            ...job.extras.map((asset) => ({ asset, isExtra: true })),
          ];
          for (const { asset, isExtra } of results) {
            // 已挂回原节点同组切换的结果不算缺失、不记 replaced
            if (groupedAssetIds.has(asset.id)) continue;
            if (
              presentAssetIds.has(asset.id) ||
              trashAssetIds.has(asset.id) ||
              purgedAssetIds.has(asset.id) ||
              replacedAssetIds.has(asset.id) ||
              queuedAssetIds.has(asset.id)
            ) {
              continue;
            }
            queuedAssetIds.add(asset.id);
            // 最新一次生成失败、原节点还空着时，把上一次的结果
            // 恢复回原节点本身（旧画布没有 genPrev 时的兜底），
            // 同样不另开节点。
            const restorePrevIntoTarget = Boolean(
              !isExtra &&
                !isLatest &&
                (latestByTarget.get(job.targetNodeId)?.status === "failed" ||
                  latestByTarget.get(job.targetNodeId)?.status === "cancelled") &&
                latestDoneByTarget.get(job.targetNodeId)?.id === job.id &&
                target &&
                target.type === job.kind &&
                !target.assetId,
            );
            if (isExtra || (!isLatest && !restorePrevIntoTarget)) {
              // 被新结果替换掉的旧图：记名后不再补回画布，
              // 免得替换时多跳出一个窗口。同一次生成的其余
              // 结果已在上面 groupedAssetIds 里挂回原节点，
              // 不会走到这里被压掉。
              suppressedAssetIds.push(asset.id);
              continue;
            }
            missing.push({
              job,
              asset,
              isExtra,
              fillTarget: Boolean(
                target && target.type === job.kind && (isLatest || restorePrevIntoTarget),
              ),
              variantAssets: jobAssets(job),
            });
            // 这组结果随第一张一起进同一个节点，其余结果
            // 不再单独判缺失/记 replaced
            for (const extra of job.extras) groupedAssetIds.add(extra.id);
          }
        }
        if (suppressedAssetIds.length > 0) {
          setDoc((d) => ({
            ...d,
            replacedAssetIds: [
              ...new Set([...(d.replacedAssetIds ?? []), ...suppressedAssetIds]),
            ],
          }));
        }

        // 最新一次生成的结果直接填回原节点，替换节点里原来的
        // 图片/视频——不管节点当前有没有图、页面有没有刷新过。
        const fills = missing.filter(({ fillTarget }) => fillTarget);
        const fillAssetIds = new Set(fills.map(({ asset }) => asset.id));
        for (const { job, asset, variantAssets } of fills) {
          pendingReplaceRef.current.delete(job.targetNodeId);
          applyAssetToNode(job.targetNodeId, asset, variantAssets);
          if (newlyDoneJobIds.has(job.id)) {
            const extraNote =
              variantAssets.length > 1
                ? `，共 ${variantAssets.length} ${job.kind === "video" ? "条" : "张"}挂在同一个节点里，点下方 ‹ › 切换`
                : "";
            toast(
              job.kind === "image"
                ? `图片生成好了，已替换原节点${extraNote}`
                : `视频生成好了，已替换原节点${extraNote}`,
            );
          }
        }

        const restored = missing.filter(({ asset }) => !fillAssetIds.has(asset.id));
        if (restored.length > 0) {
          const existingNodes = snapshot.nodes;
          const minX = existingNodes.length
            ? Math.min(...existingNodes.map((n) => n.x))
            : viewCenterWorld().x - 760;
          const maxY = existingNodes.length
            ? Math.max(...existingNodes.map((n) => n.y + n.h))
            : viewCenterWorld().y - 240;
          const columns =
            restored.length === 1
              ? 1
              : Math.min(5, Math.ceil(Math.sqrt(restored.length)));
          const newNodes: CanvasNode[] = restored.map(({ job, asset, variantAssets }, i) => {
            const frame = frameFor(asset.width, asset.height, 340);
            const variants = variantsFromAssets(variantAssets);
            const target = existingNodes.find((n) => n.id === job.targetNodeId);
            const anchor =
              !firstPoll && restored.length <= 3
                ? target ??
                  existingNodes.find((n) =>
                    job.sentRefs.some((ref) => ref.assetId === n.assetId),
                  )
                : undefined;
            return {
              id: uid("node"),
              type: job.kind,
              x: anchor
                ? anchor.x + anchor.w + 50 + i * 390
                : minX + (i % columns) * 390,
              y: anchor
                ? anchor.y
                : maxY + 90 + Math.floor(i / columns) * 500,
              w: frame.w,
              h: frame.h + 30,
              title: job.kind === "image" ? "生成图片" : "生成视频",
              assetId: asset.id,
              url: asset.url,
              contentType: asset.contentType,
              mediaW: asset.width,
              mediaH: asset.height,
              duration: asset.duration,
              variants: variants.length > 1 ? variants : undefined,
              variantIndex: variants.length > 1 ? 0 : undefined,
              prompt: job.prompt || undefined,
            };
          });

          const nodeIdByAssetId = new Map<string, string>();
          for (const node of existingNodes) {
            for (const assetId of nodeMediaAssetIds(node)) {
              if (!nodeIdByAssetId.has(assetId)) nodeIdByAssetId.set(assetId, node.id);
            }
          }
          restored.forEach(({ asset }, i) => {
            const node = newNodes[i];
            if (!node) return;
            nodeIdByAssetId.set(asset.id, node.id);
            for (const assetId of nodeMediaAssetIds(node)) {
              nodeIdByAssetId.set(assetId, node.id);
            }
          });
          const existingEdgePairs = new Set(
            snapshot.edges.map((e) => `${e.from}->${e.to}`),
          );
          const newEdges = restored.flatMap(({ job }, i) => {
            const target = newNodes[i];
            if (!target) return [];
            const seenFrom = new Set<string>();
            return job.sentRefs.flatMap((ref) => {
              const from = nodeIdByAssetId.get(ref.assetId);
              if (!from || from === target.id || seenFrom.has(from)) return [];
              seenFrom.add(from);
              const pair = `${from}->${target.id}`;
              if (existingEdgePairs.has(pair)) return [];
              existingEdgePairs.add(pair);
              return [{ id: uid("edge"), from, to: target.id }];
            });
          });

          setDoc((d) => {
            // 轮询期间用户刚删掉的内容不能被这轮旧快照塞回来：写入前
            // 按最新画布、回收站和彻底删除名单再核对一次。
            const latestPresent = new Set(d.nodes.flatMap(nodeMediaAssetIds));
            const latestTrash = new Set(
              (d.trash ?? []).flatMap((t) => t.nodes.flatMap(nodeAllAssetIds)),
            );
            const latestPurged = new Set(d.purgedAssetIds ?? []);
            const latestReplaced = new Set(d.replacedAssetIds ?? []);
            const keptNodes = newNodes.filter(
              (n) =>
                n.assetId &&
                !latestPresent.has(n.assetId) &&
                !latestTrash.has(n.assetId) &&
                !latestPurged.has(n.assetId) &&
                !latestReplaced.has(n.assetId),
            );
            if (!keptNodes.length) return d;
            const keptIds = new Set([
              ...d.nodes.map((n) => n.id),
              ...keptNodes.map((n) => n.id),
            ]);
            const keptEdgePairs = new Set(d.edges.map((e) => `${e.from}->${e.to}`));
            const keptEdges = newEdges.filter((e) => {
              const pair = `${e.from}->${e.to}`;
              if (!keptIds.has(e.from) || !keptIds.has(e.to) || keptEdgePairs.has(pair)) {
                return false;
              }
              keptEdgePairs.add(pair);
              return true;
            });
            return {
              ...d,
              nodes: [...d.nodes, ...keptNodes],
              edges: [...d.edges, ...keptEdges],
            };
          });
          setSelection(newNodes.map((n) => n.id));

          if (firstPoll) {
            const trashMediaCount = (snapshot.trash ?? []).reduce(
              (sum, entry) =>
                sum +
                entry.nodes.filter(
                  (n) => (n.type === "image" || n.type === "video") && n.assetId,
                ).length,
              0,
            );
            toast(
              `有 ${restored.length} 个生成结果的原节点已不在画布上，已把结果放回画布；画布位置保持不变，点右下角「适配全部内容」能看到全部。${
                trashMediaCount > 0
                  ? `回收站里还有 ${trashMediaCount} 个你删掉的图片/视频，可在回收站恢复。`
                  : ""
              }`,
            );
            // 不自动适配全部：补回作品不能把用户上次退出的位置冲掉，
            // 适配后的位置还会被自动保存写回服务器，下次打开更回不去。
          } else if (restored.some(({ job }) => newlyDoneJobIds.has(job.id))) {
            toast(
              restored.length === 1 && restored[0]?.job.kind === "video"
                ? "视频生成好了，已放进画布"
                : restored.length === 1
                  ? "图片生成好了，已放进画布"
                  : `生成好了，${restored.length} 个结果已放进画布`,
            );
          } else {
            toast("生成结果的原节点已不在画布上，已把结果放回画布");
          }
        }

        firstPollCanvasRef.current = canvasId;
      } catch {
        // 轮询失败静默重试
      } finally {
        pollInFlightRef.current = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 4000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [canvasId, applyAssetToNode, mergeNewAssets, patchNode, setDoc, setSelection, toast, viewCenterWorld]);

// ---------- 素材篮筐：随选中节点同步，逆流水追溯可用素材 ----------
const tracedMaterialNodes = useCallback((nodeId: string) => {
const d = docRef.current;
const ids = new Set(
upstreamMaterialIds(
d.nodes.map((n) => n.id),
d.edges,
nodeId,
),
);
return d.nodes.filter((n) => ids.has(n.id));
}, []);

// 节点的基础标号：图片是固定编号 图N，其余用标题。
const baseRefLabelFor = useCallback(
(node: CanvasNode) => {
const num = imageNumbering.get(node.id);
return node.type === "image" && num ? `图${num}` : node.title;
},
[imageNumbering],
);

// 一张具体素材的标号（2026-12-14 规则）：节点里挂着同一次
// 生成的两种图时，每张各有标号——图32 的两张是 图32-1、
// 图32-2；只有一张时就是 图32。不传 assetId 时指当前选中的
// 那张。篮筐、@预选、提示词标签、核对清单和生成解析都用
// 这套标号，上游有两种图就出现两个标号，不再只有一个。
const refLabelFor = useCallback(
(node: CanvasNode, assetId?: string) => {
const base = baseRefLabelFor(node);
const variants = nodeVariants(node);
if (variants.length < 2) return base;
const index = variants.findIndex(
(variant) => variant.assetId === (assetId ?? node.assetId),
);
return index >= 0 ? `${base}-${index + 1}` : base;
},
[baseRefLabelFor],
);

// 一个节点展开成全部可用素材：同组两种图展开成两条，
// 各带自己的标号和缩略图；单张节点就是一条。
const refsForNode = useCallback(
(node: CanvasNode): RefItem[] => {
if ((node.type !== "image" && node.type !== "video") || !node.assetId || !node.url) {
return [];
}
const kind = node.type === "video" ? "video" as const : "image" as const;
const variants = nodeVariants(node);
if (variants.length > 1) {
return variants.map((variant) => ({
assetId: variant.assetId,
url: variant.url,
label: refLabelFor(node, variant.assetId),
kind,
}));
}
return [{ assetId: node.assetId, url: node.url, label: refLabelFor(node), kind }];
},
[refLabelFor],
);

// 按 assetId 找它挂在哪个节点上（当前张和同组其余张都算）
const nodeForAssetId = useCallback((assetId: string) => {
return docRef.current.nodes.find(
(n) => n.assetId === assetId || nodeVariants(n).some((v) => v.assetId === assetId),
);
}, []);

// 某节点逆流水追溯到的素材 -> 篮筐标签（底图放第一位）
const basketRefsForNode = useCallback(
(nodeId: string): RefItem[] => {
// 篮筐装该节点逆流的全部素材（含直接上游），只不装节点本身；
// 上游节点里有两种图时两张都进篮筐，各一个标号
const refs: RefItem[] = tracedMaterialNodes(nodeId).flatMap((n) => refsForNode(n));
refs.sort((a, b) => {
const aBase = nodeForAssetId(a.assetId)?.title.includes("底图") ? 0 : 1;
const bBase = nodeForAssetId(b.assetId)?.title.includes("底图") ? 0 : 1;
return aBase - bBase;
});
return refs;
},
[tracedMaterialNodes, refsForNode, nodeForAssetId],
);

// 篮筐同步标记：上次同步时的连线/素材签名 + 当时追溯到的素材 id。
// 新建节点先被选中、之后才连上线时选中没变，靠签名变化发现要重算篮筐；
// 拖动节点只改坐标、不进签名，不会把手动移除的素材又塞回来。
const basketSyncKeyRef = useRef("");
const basketTracedIdsRef = useRef<Set<string>>(new Set());
const composerRefsRef = useRef<RefItem[]>([]);
composerRefsRef.current = composerRefs;
const basketSignature = (d: CanvasDoc, selKey: string) =>
[
selKey,
d.edges.map((e) => `${e.from}>${e.to}`).join(","),
d.nodes
.map((n) => {
// 签名记节点挂着的全部素材（同组两种图都记），不记当前
// 选中哪张：切换 1/2 时篮筐本来就有两张，不该重算把
// 用户手动移除的那张又塞回来
const variants = nodeVariants(n);
const media = variants.length > 1
? variants.map((v) => `${v.assetId}@${v.url}`).join("+")
: `${n.assetId ?? ""}@${n.url ?? ""}`;
return `${n.id}:${n.type}:${media}:${n.title}:${n.refNo ?? ""}`;
})
.join(","),
].join("|");

// ---------- 输入框草稿自动保存 ----------
// 在空白节点/空白处输入的文字边打边存：先同步写本机 localStorage 备份，
// 再写进画布文档随自动保存落到服务器。离开再回来、切换节点再点回来、
// 切到生成页再回来，文字都还在；每个节点的草稿分开存，不串到别的框。
const draftKeyForCurrentSelection = useCallback((): string => {
const [only] = selectionRef.current;
return selectionRef.current.length === 1 && only ? only : CANVAS_DRAFT_KEY;
}, []);

const saveComposerDraft = useCallback(
(text: string, key?: string) => {
const canvasId = canvasIdRef.current;
if (!canvasId || loadingRef.current) return;
const draftKey = key ?? draftKeyForCurrentSelection();
const entry: ComposerDraft = { text, updatedAt: Date.now() };
try {
const raw = localStorage.getItem(draftStorageKey(canvasId));
const all = raw ? sanitizeDrafts(JSON.parse(raw)) : {};
all[draftKey] = entry;
localStorage.setItem(draftStorageKey(canvasId), JSON.stringify(all));
} catch { /* 本机备份写不了时还有画布文档那份 */ }
setDoc((d) => {
if (d.composerDrafts?.[draftKey]?.text === text) return d;
return { ...d, composerDrafts: { ...d.composerDrafts, [draftKey]: entry } };
});
},
[draftKeyForCurrentSelection, setDoc],
);

// 把一段提示词填进输入框，@图N 还原成带缩略图的标签、横向排布。
// 旧提示词里 @图N 标签旁可能存进了假换行（见 getPromptText），
// 打开时并回空格横向排；与标签无关的真换行（Shift+Enter）保留。
const fillPromptEditor = useCallback(
(text: string, saveDraft = false) => {
const editor = editorRef.current;
if (!editor) return;
editor.innerHTML = "";
const normalized = text
.replace(/(?:[ \t]*\n)+[ \t]*(?=@图\d+(?:-\d+)?)/g, " ")
.replace(/(@图\d+(?:-\d+)?)(?:[ \t]*\n)+[ \t]*/g, "$1 ")
.trim();
// @图N / @图N-M 按节点上存的固定编号找图（刚加载/切换画布时
// 读 docRef，不能用还是上一张画布的 imageNumbering 状态）。
// 标签同时记下节点 id 和具体那张的 assetId：同组两种图
// （图32-1、图32-2）各指各的，切换当前张不会串。旧提示词
// 里的 @图32 指当时选中的那张，读出时标成它现在的子标号。
const byRefNo = new Map<number, CanvasNode>();
for (const node of docRef.current.nodes) {
if (node.type === "image" && node.refNo) byRefNo.set(node.refNo, node);
}
const parts = normalized.split(/(@图\d+(?:-\d+)?)/g);
let offset = 0;
for (const part of parts) {
const start = offset;
offset += part.length;
const m = part.match(/^@图(\d+)(?:-(\d+))?$/);
// 邮箱/账号式写法（字母数字._%+-@ 紧贴在 @ 前）或后面紧跟字母的，
// 不是引用，保持纯文字，与粘贴/手动输入的自动识别同一套判断
const prev = start > 0 ? normalized[start - 1] ?? "" : "";
const next = offset < normalized.length ? normalized[offset] ?? "" : "";
if (m && !/[A-Za-z0-9._%+\-@]/.test(prev) && !/[A-Za-z0-9_]/.test(next)) {
const node = byRefNo.get(Number(m[1]));
const sub = m[2] ? Number(m[2]) : undefined;
const variant = node && sub !== undefined ? nodeVariants(node)[sub - 1] : undefined;
if (node && sub !== undefined && variant) {
editor.appendChild(makeChip(refLabelFor(node, variant.assetId), variant.url, node.id, variant.assetId));
} else if (node && sub === undefined && node.assetId && node.url) {
editor.appendChild(makeChip(refLabelFor(node), node.url, node.id, node.assetId));
} else {
// 对不上具体那张（编号不存在/子编号不存在/节点还没图）：保持纯文字，
// 生成时报错取消，不拿错图
editor.appendChild(document.createTextNode(part));
}
} else if (part) {
editor.appendChild(document.createTextNode(part));
}
}
// 程序填入的提示词（如造型室一键换装）也算草稿存下来；
// 恢复草稿/原提示词时不存，免得把原提示词冻成草稿盖住新结果
if (saveDraft) saveComposerDraft(normalized);
},
[saveComposerDraft, refLabelFor],
);

// 把当前归属（选中的节点，或没选中时的画布本身）的草稿恢复进输入框。
// 有草稿记录就用草稿（哪怕是空的——用户删空了就该是空的）；
// 没有草稿时，已生成图片显示生成当时的提示词，其余清空。
const restoreComposerDraft = useCallback(() => {
const editor = editorRef.current;
if (!editor) return;
const draft = docRef.current.composerDrafts?.[draftKeyForCurrentSelection()];
if (draft) {
if (draft.text) fillPromptEditor(draft.text);
else editor.innerHTML = "";
return;
}
const [only] = selectionRef.current;
const node =
selectionRef.current.length === 1 && only
? docRef.current.nodes.find((n) => n.id === only)
: null;
if (node?.type === "image" && node.assetId && node.prompt?.trim()) {
fillPromptEditor(node.prompt);
} else {
editor.innerHTML = "";
}
}, [draftKeyForCurrentSelection, fillPromptEditor]);

// 加载/切换画布后，把这张画布的草稿恢复进输入框（离开再回来文字还在）
useEffect(() => {
if (canvasLoadSeq > 0) restoreComposerDraft();
}, [canvasLoadSeq, restoreComposerDraft]);

// 输入框在画布页/生成页之间切换会卸载重挂：重挂时把草稿填回去
const editorRefCallback = useCallback(
(el: HTMLDivElement | null) => {
editorRef.current = el;
if (el && !(el.textContent ?? "").trim()) restoreComposerDraft();
},
[restoreComposerDraft],
);

const selectionKey = selection.join(",");
const lastSelectionKey = useRef("");
// 切换到不同的控件框时，输入框显示这个框自己的草稿（边打边自动保存的），
// 不遗留上一个框的内容，也不会把这个框没写完的文字弄丢。
// 没有草稿时，已生成图片显示生成当时的提示词，方便改词再生成。
// 用 layout effect 在绘制前完成，旧内容不会先闪出来。
// 篮筐只装新节点逆流水追溯到的可用素材。
useLayoutEffect(() => {
if (selectionKey === lastSelectionKey.current) return;
lastSelectionKey.current = selectionKey;
setMention(null);
setRefPicker(false);
setSkill(null);
setClickPulse(null);
const node =
selection.length === 1
? docRef.current.nodes.find((n) => n.id === selection[0])
: null;
if (!node) {
setComposerRefs([]);
basketTracedIdsRef.current = new Set();
basketSyncKeyRef.current = basketSignature(docRef.current, selectionKey);
// 没选中节点：恢复空白处那份草稿
restoreComposerDraft();
return;
}
if (node.type === "image") setGenMode("image");
if (node.type === "video") setGenMode("video");
if (node.type === "text" || node.type === "note") setGenMode("text");
const refs = basketRefsForNode(node.id);
setComposerRefs(refs);
basketTracedIdsRef.current = new Set(refs.map((r) => r.assetId));
basketSyncKeyRef.current = basketSignature(docRef.current, selectionKey);
// 显示这个节点自己的草稿；没有草稿时已生成图片显示当时的提示词
restoreComposerDraft();
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [selectionKey]);

// 选中没变、但连线/素材变了时重算篮筐：新建控件先被选中（篮筐为空）、
// 之后才连上线，逆方向素材要马上出现，不能等切到别的控件再点回来。
// 手动 @引用进篮筐的素材保留；删线后不再追溯到的素材从篮筐去掉。
useLayoutEffect(() => {
if (selection.length !== 1) return;
const key = basketSignature(doc, selectionKey);
if (key === basketSyncKeyRef.current) return;
const node = doc.nodes.find((n) => n.id === selection[0]);
if (!node) return;
basketSyncKeyRef.current = key;
const traced = basketRefsForNode(node.id);
const tracedIds = new Set(traced.map((r) => r.assetId));
const manual = composerRefsRef.current.filter(
(r) => !basketTracedIdsRef.current.has(r.assetId) && !tracedIds.has(r.assetId),
);
basketTracedIdsRef.current = tracedIds;
setComposerRefs([...traced, ...manual]);
// eslint-disable-next-line react-hooks/exhaustive-deps
}, [doc, selectionKey]);

// ---------- 提示词编辑器（@图N + 缩略图） ----------
// @引用标签对应的纯文字：按标签记的节点 id + 具体那张的 assetId
// 换算成现在的标号（图32-1 永远指第一张，节点切到 2/2 也不串）；
// 标签上显示的旧号和篮筐/节点永远不会脱节。对不上节点时退回
// 标签自己记的标号，引用不丢失。
const chipPlainText = useCallback(
  (chip: HTMLElement): string => {
    const chipNode = chip.dataset.nodeId
      ? docRef.current.nodes.find((n) => n.id === chip.dataset.nodeId)
      : undefined;
    const chipAssetId = chip.dataset.assetId;
    const belongs =
      chipNode && chipAssetId
        ? chipNode.assetId === chipAssetId ||
          nodeVariants(chipNode).some((v) => v.assetId === chipAssetId)
        : false;
    return chipNode && (belongs || !chipAssetId)
      ? `@${refLabelFor(chipNode, chipAssetId)}`
      : `@${chip.dataset.label ?? (chip.textContent ?? "").replace(/^@/, "")}`;
  },
  [refLabelFor],
);

// 逐节点按文档顺序拼纯文字，@引用标签只贡献 @图N 本身。
// 不能用 innerText / 浏览器默认复制：标签是 inline-flex 且带缩略图，
// 默认复制会在标签前后塞换行、把 @图N 丢掉，复制出来就乱序缺引用
// （2026-12-15 用户反馈复制出「以 为底图，用 替换 里面的男生」）。
const serializePromptNodes = useCallback(
  (root: Node): string => {
    let out = "";
    const walk = (node: Node) => {
      node.childNodes.forEach((child) => {
        if (child.nodeType === Node.TEXT_NODE) {
          out += child.textContent ?? "";
          return;
        }
        if (!(child instanceof HTMLElement)) return;
        if (child.classList.contains("mention-chip")) {
          out += chipPlainText(child);
          return;
        }
        if (child.tagName === "BR") {
          out += "\n";
          return;
        }
        const block = /^(DIV|P|LI)$/.test(child.tagName);
        if (block && out && !out.endsWith("\n")) out += "\n";
        walk(child);
        if (block && out && !out.endsWith("\n")) out += "\n";
      });
    };
    walk(root);
    return out.replace(/\u00a0/g, " ");
  },
  [chipPlainText],
);

const getPromptText = useCallback(() => {
  const editor = editorRef.current;
  if (!editor) return "";
  return serializePromptNodes(editor).trim();
}, [serializePromptNodes]);

const setPromptWithChips = fillPromptEditor;

function makeChip(label: string, url?: string, nodeId?: string, assetId?: string): HTMLSpanElement {
const chip = document.createElement("span");
chip.className = "mention-chip";
chip.contentEditable = "false";
chip.dataset.label = label;
if (nodeId) chip.dataset.nodeId = nodeId;
if (assetId) chip.dataset.assetId = assetId;
// @标签里的小图只用缩略图，不为 20px 显示下载原图
const chipThumb = stableThumbUrl(assetId) ?? (assetId ? thumbCache.get(assetId) : url);
if (chipThumb) {
const img = document.createElement("img");
img.src = chipThumb;
img.alt = label;
chip.appendChild(img);
}
const span = document.createElement("span");
span.textContent = `@${label}`;
chip.appendChild(span);
return chip;
}

// 纯文字 @图N 自动识别（2026-12-15 用户反馈：复制提示词粘贴进来，
// @图42 变成了纯文字不是引用标签）：粘贴或手动输入 @图N / @图N-M
// （如 @图32-1）时，只要画布上有对应编号且真有图，就换成与手动点 @
// 选图完全相同的引用标签（带缩略图、记节点 id + 具体那张的 assetId，
// 并进素材篮筐），发送时按已有 @引用逻辑只发被 @ 的图。对不上
// （编号不存在、子编号不存在、节点还没图）保持纯文字，发送时
// parseMentionRefs 报错拦截，不拿错图。邮箱等不含 @图N 的内容不误转；
// 重复 @ 同一图可出现多个标签，发送去重沿用现有逻辑。
type PlainMentionHit = { node: CanvasNode; ref: RefItem };
const resolvePlainImageMention = (num: number, sub?: number): PlainMentionHit | null => {
const nodeId = [...imageNumbering.entries()].find(([, v]) => v === num)?.[0];
const node = docRef.current.nodes.find((n) => n.id === nodeId);
if (!node || node.type !== "image") return null;
if (sub !== undefined) {
const variant = nodeVariants(node)[sub - 1];
if (!variant) return null;
return { node, ref: { assetId: variant.assetId, url: variant.url, label: refLabelFor(node, variant.assetId), kind: "image" } };
}
if (!node.assetId || !node.url) return null;
return { node, ref: { assetId: node.assetId, url: node.url, label: refLabelFor(node), kind: "image" } };
};

const addRefsToBasket = (refs: RefItem[]) => {
if (!refs.length) return;
setComposerRefs((prev) => {
const next = [...prev];
for (const ref of refs) {
if (!next.some((r) => r.assetId === ref.assetId)) next.push(ref);
}
return next;
});
};

// 把一段纯文字切成普通文字 / @引用标签两类片段。
// requireTerminator（手动打字时）：@图N 后面还要有不能续写编号的字符
// （空格、标点、汉字等）才转，免得打 @图4 想打 @图42 时先把图4 转走；
// 停在编号末尾的由停顿、失焦、发送前补转。粘贴时整段已定稿，不要求。
type PlainMentionSegment =
| { kind: "text"; text: string }
| { kind: "chip"; text: string; hit: PlainMentionHit };
const segmentPlainMentions = (text: string, requireTerminator: boolean): PlainMentionSegment[] => {
const segments: PlainMentionSegment[] = [];
const re = /@图(\d+)(?:-(\d+))?/g;
let last = 0;
let m: RegExpExecArray | null;
while ((m = re.exec(text)) !== null) {
const start = m.index;
const end = start + m[0].length;
const prev = start > 0 ? text[start - 1] ?? "" : "";
const next = end < text.length ? text[end] ?? "" : "";
// 邮箱/账号式写法（字母数字._%+-@ 紧贴在 @ 前）不误转
if (/[A-Za-z0-9._%+\-@]/.test(prev)) continue;
// 后面紧跟字母/下划线/连字符，多半不是引用（或子编号还没打完），不转
if (/[A-Za-z0-9_-]/.test(next)) continue;
if (requireTerminator && next === "") continue;
const hit = resolvePlainImageMention(Number(m[1]), m[2] ? Number(m[2]) : undefined);
if (!hit) continue; // 对不上保持纯文字，发送时报错拦截
if (start > last) segments.push({ kind: "text", text: text.slice(last, start) });
segments.push({ kind: "chip", text: m[0], hit });
last = end;
}
if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
return segments;
};

// 把输入框里已有的纯文字 @图N 就地换成引用标签，光标按原位置映射
// 回去（转换后不打断继续输入）。已有标签内部不扫；对不上的不动。
const convertPlainMentionsInEditor = (requireTerminator: boolean, preserveSelection = true): boolean => {
const editor = editorRef.current;
if (!editor) return false;
const textNodes: Text[] = [];
const walk = (node: Node) => {
node.childNodes.forEach((child) => {
if (child.nodeType === Node.TEXT_NODE) textNodes.push(child as Text);
else if (child instanceof HTMLElement && !child.classList.contains("mention-chip")) walk(child);
});
};
walk(editor);
let converted = false;
const refs: RefItem[] = [];
for (const textNode of textNodes) {
if (!textNode.isConnected) continue;
const text = textNode.textContent ?? "";
if (!text.includes("@图")) continue;
const segments = segmentPlainMentions(text, requireTerminator);
if (!segments.some((s) => s.kind === "chip")) continue;
const sel = window.getSelection();
const cursorOffset =
preserveSelection && sel && sel.rangeCount > 0 && sel.isCollapsed && sel.getRangeAt(0).startContainer === textNode
? sel.getRangeAt(0).startOffset
: null;
const parts = segments.map((seg) =>
seg.kind === "chip"
? { node: makeChip(seg.hit.ref.label, seg.hit.ref.url, seg.hit.node.id, seg.hit.ref.assetId) as Node, len: seg.text.length, isChip: true }
: { node: document.createTextNode(seg.text) as Node, len: seg.text.length, isChip: false },
);
const parent = textNode.parentNode;
if (!parent) continue;
for (const part of parts) parent.insertBefore(part.node, textNode);
parent.removeChild(textNode);
converted = true;
for (const seg of segments) if (seg.kind === "chip") refs.push(seg.hit.ref);
if (cursorOffset !== null && sel) {
const range = document.createRange();
let acc = 0;
let placed = false;
for (const part of parts) {
if (cursorOffset <= acc + part.len) {
if (!part.isChip) range.setStart(part.node, cursorOffset - acc);
else if (cursorOffset === acc) range.setStartBefore(part.node);
else range.setStartAfter(part.node);
placed = true;
break;
}
acc += part.len;
}
if (!placed) {
const lastPart = parts[parts.length - 1];
if (lastPart) range.setStartAfter(lastPart.node);
}
range.collapse(true);
sel.removeAllRanges();
sel.addRange(range);
}
}
if (converted) {
addRefsToBasket(refs);
saveComposerDraft(getPromptText());
}
return converted;
};
const convertPlainMentionsRef = useRef(convertPlainMentionsInEditor);
convertPlainMentionsRef.current = convertPlainMentionsInEditor;

// 手动打字停在 @图N 编号末尾时，等一小会儿没再打字就补转成标签；
// 还在续写编号（@图4 → @图42）时每次输入都重置计时，不会先转走。
const plainMentionTimerRef = useRef<number | null>(null);
const schedulePlainMentionConvert = () => {
if (plainMentionTimerRef.current !== null) window.clearTimeout(plainMentionTimerRef.current);
plainMentionTimerRef.current = window.setTimeout(() => {
plainMentionTimerRef.current = null;
if (convertPlainMentionsRef.current(false)) setMention(null);
}, 900);
};
useEffect(() => () => {
if (plainMentionTimerRef.current !== null) window.clearTimeout(plainMentionTimerRef.current);
}, []);

// 粘贴纯文字进输入框：里面的 @图N / @图N-M 当场换成引用标签
// （多处 @、重复 @ 同一图都处理），光标落在粘贴内容末尾；
// 对不上的编号保持纯文字。普通文字、邮箱原样粘贴，不误转。
const insertPastedText = (text: string) => {
const editor = editorRef.current;
if (!editor) return;
editor.focus();
const sel = window.getSelection();
let range =
sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).startContainer)
? sel.getRangeAt(0)
: null;
if (!range) {
range = document.createRange();
range.selectNodeContents(editor);
range.collapse(false);
}
range.deleteContents();
const fragment = document.createDocumentFragment();
const refs: RefItem[] = [];
let lastNode: Node | null = null;
for (const seg of segmentPlainMentions(text, false)) {
const node =
seg.kind === "chip"
? makeChip(seg.hit.ref.label, seg.hit.ref.url, seg.hit.node.id, seg.hit.ref.assetId)
: document.createTextNode(seg.text);
if (seg.kind === "chip") refs.push(seg.hit.ref);
fragment.appendChild(node);
lastNode = node;
}
range.insertNode(fragment);
if (lastNode && sel) {
const after = document.createRange();
after.setStartAfter(lastNode);
after.collapse(true);
sel.removeAllRanges();
sel.addRange(after);
}
addRefsToBasket(refs);
setMention(null);
saveComposerDraft(getPromptText());
};

const onEditorInput = (e?: { nativeEvent: Event }) => {
// 手动输入 @图N 后跟了空格/标点/汉字，立刻转成引用标签；
// 停在编号末尾的等停顿补转。中文输入法组字中不转，免得打断组字。
const composing = e?.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing;
if (!composing) {
convertPlainMentionsInEditor(true);
schedulePlainMentionConvert();
}
// 边打字边自动保存草稿，离开再回来文字还在
saveComposerDraft(getPromptText());
const sel = window.getSelection();
if (!sel || sel.rangeCount === 0) return;
const range = sel.getRangeAt(0);
const node = range.startContainer;
if (node.nodeType === Node.TEXT_NODE) {
const before = (node.textContent?? "").slice(0, range.startOffset);
const m = before.match(/@([^\s@]*)$/);
if (m) {
setMention({ query: m[1]?? ""});
setMentionIndex(0);
return;
}
}
setMention(null);
};

// 输入框当前选区对应的纯文字：@引用标签按顺序换成 @图N / @图N-M，
// 不乱序、不丢失（2026-12-15 用户反馈复制出来文字乱了且没 @图片）。
// 标签旁为排版留的空格，挨着汉字/中文标点时复制时去掉，还原成
// 「以@图38为底图，用@图44替换@图38里面的男生」；挨着英文字母的
// 空格保留，粘贴回画布时仍能自动识别成引用标签。
const selectedPromptPlainText = (): string | null => {
  const editor = editorRef.current;
  const sel = window.getSelection();
  if (!editor || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return null;
  const text = serializePromptNodes(range.cloneContents())
    .replace(/([^\x00-\x7F])[ \t\u3000]+(@(?:图|参考)\d+(?:-\d+)?)/g, "$1$2")
    .replace(/(@(?:图|参考)\d+(?:-\d+)?)[ \t\u3000]+([^\x00-\x7F])/g, "$1$2")
    .trim();
  return text || null;
};

// 复制/剪切输入框文字：只写 text/plain 纯文字（@图N 在原位置），
// 不带缩略图 HTML；粘贴回画布时按纯文字 @图N 自动识别回引用标签。
// 剪切在写完剪贴板后手动删选区并存草稿，因为 preventDefault 后
// 浏览器不会再替我们删。
const handleEditorCopyCut = (
  e: React.ClipboardEvent<HTMLDivElement>,
  cut: boolean,
) => {
  const text = selectedPromptPlainText();
  if (!text) return;
  e.preventDefault();
  e.clipboardData.setData("text/plain", text);
  if (!cut) return;
  const editor = editorRef.current;
  const sel = window.getSelection();
  if (!editor || !sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  range.collapse(true);
  if (!getPromptText()) {
    editor.innerHTML = "";
    range.selectNodeContents(editor);
    range.collapse(true);
  }
  sel.removeAllRanges();
  sel.addRange(range);
  onEditorInput();
};

// 把选中的提示词拖出输入框时同样给纯文字，不拖出带缩略图的 HTML
const handleEditorDragStart = (e: React.DragEvent<HTMLDivElement>) => {
  const text = selectedPromptPlainText();
  if (!text) return;
  e.dataTransfer.setData("text/plain", text);
  e.dataTransfer.setData(
    "text/html",
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\n/g, "<br>"),
  );
};

// ref 是同组两种图里具体选的那张（图32-1 / 图32-2）；
// 不传时指节点当前选中的那张
const insertMention = (target: CanvasNode, ref?: RefItem) => {
const editor = editorRef.current;
const sel = window.getSelection();
if (!editor ||!sel || sel.rangeCount === 0) return;
const range = sel.getRangeAt(0);
const node = range.startContainer;
const label = ref?.label ?? refLabelFor(target);
const assetId = ref?.assetId ?? target.assetId;
const url = ref?.url ?? target.url;
if (node.nodeType === Node.TEXT_NODE) {
const before = (node.textContent?? "").slice(0, range.startOffset);
const at = before.lastIndexOf("@");
if (at >= 0) {
const del = document.createRange();
del.setStart(node, at);
del.setEnd(node, range.startOffset);
del.deleteContents();
}
}
const chip = makeChip(label, url, target.id, assetId);
const space = document.createTextNode(" ");
const insertRange = sel.getRangeAt(0);
insertRange.insertNode(space);
insertRange.insertNode(chip);
const after = document.createRange();
after.setStartAfter(space);
after.collapse(true);
sel.removeAllRanges();
sel.addRange(after);
setMention(null);
setMentionIndex(0);
if (assetId && url) {
setComposerRefs((refs) =>
refs.some((r) => r.assetId === assetId)
? refs
: [...refs, { assetId, url, label, kind: "image" as const }],
);
}
saveComposerDraft(getPromptText());
editor.focus();
};

// 点素材后焦点落回输入框，光标放末尾，马上能接着打字
const focusEditorAtEnd = () => {
const editor = editorRef.current;
if (!editor) return;
editor.focus();
const sel = window.getSelection();
const range = document.createRange();
range.selectNodeContents(editor);
range.collapse(false);
sel?.removeAllRanges();
sel?.addRange(range);
};

// 把一张素材以 @缩略图键入输入框：有光标就插在光标处，没有就插到末尾
const insertRefChipIntoEditor = (label: string, url: string, assetId?: string) => {
const editor = editorRef.current;
if (!editor) return;
editor.focus();
const sel = window.getSelection();
let range =
sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).startContainer)
? sel.getRangeAt(0)
: null;
if (!range) {
range = document.createRange();
range.selectNodeContents(editor);
range.collapse(false);
}
const startNode = range.startContainer;
if (startNode.nodeType === Node.TEXT_NODE) {
const before = (startNode.textContent ?? "").slice(0, range.startOffset);
const at = before.lastIndexOf("@");
if (at >= 0 && !/\s/.test(before.slice(at + 1))) {
const del = document.createRange();
del.setStart(startNode, at);
del.setEnd(startNode, range.startOffset);
del.deleteContents();
range = del;
range.collapse(true);
}
}
// 按 assetId 找挂着这张的节点（同组非当前张也算），
// 标号用这张自己的子标号，不能塌回基础号 图32
const chipNode = assetId ? nodeForAssetId(assetId) : undefined;
const chip = makeChip(
chipNode ? refLabelFor(chipNode, assetId) : label,
url,
chipNode?.id,
assetId,
);
const space = document.createTextNode(" ");
range.insertNode(space);
range.insertNode(chip);
const after = document.createRange();
after.setStartAfter(space);
after.collapse(true);
sel?.removeAllRanges();
sel?.addRange(after);
setMention(null);
saveComposerDraft(getPromptText());
};

// 解析提示词里的 @引用（@图N 是画布编号，@图N-M 是同组
// 两种图里的第 M 张，@参考N 是上传的参考图），按在提示词
// 里出现的顺序返回；对不上具体那张的引用单独报出来取消
// 生成，不能静默拿当前张冒充。
const parseMentionRefs = useCallback(
(text: string): { refs: RefItem[]; unresolved: string[] } => {
const refs: RefItem[] = [];
const unresolved: string[] = [];
const re = /@(图\d+(?:-\d+)?|参考\d+)/g;
let m: RegExpExecArray | null;
while ((m = re.exec(text))!== null) {
// 邮箱/账号式写法（字母数字._%+-@ 紧贴在 @ 前）或后面紧跟字母的
// 不是引用，不解析、不报错，与纯文字自动识别同一套判断
const prev = m.index > 0 ? text[m.index - 1] ?? "" : "";
const next = m.index + m[0].length < text.length ? text[m.index + m[0].length] ?? "" : "";
if (/[A-Za-z0-9._%+\-@]/.test(prev) || /[A-Za-z0-9_]/.test(next)) continue;
const label = m[1] ?? "";
let ref: RefItem | null = null;
if (label.startsWith("图")) {
const parsed = label.match(/^图(\d+)(?:-(\d+))?$/);
const num = parsed ? Number(parsed[1]) : NaN;
const sub = parsed?.[2] ? Number(parsed[2]) : undefined;
const nodeId = [...imageNumbering.entries()].find(([, v]) => v === num)?.[0];
const node = docRef.current.nodes.find((n) => n.id === nodeId);
if (node && sub !== undefined) {
const variant = nodeVariants(node)[sub - 1];
if (variant) {
ref = { assetId: variant.assetId, url: variant.url, label: refLabelFor(node, variant.assetId), kind: "image" };
}
} else if (node?.assetId && node.url) {
// 旧写法 @图32：指当前选中的那张，核对清单标它的子标号
ref = { assetId: node.assetId, url: node.url, label: refLabelFor(node), kind: "image" };
}
} else {
ref = composerRefs.find((r) => r.label === label) ?? null;
}
if (ref) {
if (!refs.some((r) => r.assetId === ref.assetId)) refs.push(ref);
} else if (!unresolved.includes(label)) {
unresolved.push(label);
}
}
return { refs, unresolved };
},
[imageNumbering, composerRefs, refLabelFor],
);

const presetSuffix = useCallback(() => {
const parts: string[] = [];
for (const [group, value] of Object.entries(directorBox)) {
if (value) parts.push(`${group}：${value}`);
}
for (const [group, value] of Object.entries(directorStage)) {
if (value) parts.push(`${group}：${value}`);
}
if (skill) parts.push(`技能：${skill}`);
return parts.length? `\n导演预设：${parts.join("；")}。`: "";
}, [directorBox, directorStage, skill]);

/**
 * 参考图必须有本地文件才能真传给模型；没有的先从展示地址给原资产
 * 补上本地文件。补不上直接抛错取消生成并说明是哪张，
 * 绝不悄悄带着坏引用继续发、等服务端取消才知道。
 */
const ensureRefFiles = useCallback(
async (refs: RefItem[]): Promise<RefItem[]> => {
const out: RefItem[] = [];
for (const ref of refs) {
const known = assets.find((a) => a.id === ref.assetId);
if (known?.fileRel) {
out.push(ref);
continue;
}
try {
const res = await fetch(ref.url);
if (!res.ok) throw new Error(`展示图读不出来（HTTP ${res.status}）`);
const blob = await res.blob();
const repaired = await repairAssetFileChunked(
ref.assetId,
blob,
blob.type || known?.contentType || "",
);
if (known) mergeNewAssets([{ ...known, fileRel: repaired.fileRel }]);
out.push(ref);
} catch (e) {
throw new Error(
`参考图 @${ref.label} 的本地文件没能补上，已取消这次生成，没有拿错图或少发图。原因：${e instanceof Error ? e.message : String(e)}`,
);
}
}
return out;
},
[assets, mergeNewAssets],
);

// ---------- 生成 ----------
const runGenerate = useCallback(
async (override?: GenOverride) => {
if (!canvasIdRef.current) {
toast("画布还没加载好，稍等一下", "warn");
return;
}
const mode = override?.mode?? genMode;
// 发送前把输入框里还没转的纯文字 @图N 补转成引用标签（手动输入停在
// 编号末尾就点发送时也一样）；对不上的保持纯文字，下面报错拦截
if (!override?.prompt) convertPlainMentionsRef.current(false);
const rawPrompt = (override?.prompt?? getPromptText()).trim();
if (!rawPrompt) {
toast("先写提示词，再点生成", "warn");
editorRef.current?.focus();
return;
}
if (looksLikeJimeng(rawPrompt)) setBanner(ADAPT_NOTICE);
const prompt = rawPrompt + presetSuffix();
const selNode =
override?.targetNode??
(selectionRef.current.length === 1
? docRef.current.nodes.find((n) => n.id === selectionRef.current[0])?? null
: null);
// 原节点替换规则（2026-12-13）：选中一个已有图片/视频的节点生成
// 同类结果——不管它是上传的还是生成过的，也包括抠图/扩图/局部
// 改图——结果都直接替换进这个原节点，不新开节点窗口展示。
const replaceInPlace = Boolean(
selNode &&
mode !== "text" &&
selNode.type === mode &&
selNode.assetId,
);

// 汇总参考图：提示词里有 @引用时只发 @解析出来的那几张（按出现顺序），
// 不再合并素材篮筐和逆流上游——多发的图会让模型拿错底图；
// 没有 @引用时才用素材篮筐 + 逆流水追溯到的素材，底图放第一位。
const { refs: mentionRefs, unresolved } = parseMentionRefs(rawPrompt);
if (unresolved.length && !override?.confirmedRefs) {
toast(
`提示词里引用的 ${unresolved.map((u) => `@${u}`).join("、")} 找不到对应的图，已取消生成，先检查引用`,
"error",
);
return;
}
let merged: RefItem[];
if (override?.confirmedRefs) {
merged = [...override.confirmedRefs];
} else if (mentionRefs.length > 0) {
merged = [...mentionRefs];
} else {
// 上游同组两种图两张都发，各带自己的标号（图32-1、图32-2），
// 和篮筐里看到的一致；只想发一张就在提示词里 @那一张
const incomingRefs: RefItem[] = selNode ? basketRefsForNode(selNode.id) : [];
merged = [];
for (const r of [...composerRefs,...incomingRefs,...(override?.extraRefs?? [])]) {
if (r.assetId &&!merged.some((x) => x.assetId === r.assetId)) merged.push(r);
}
merged.sort((a, b) => {
const aBase = nodeForAssetId(a.assetId)?.title.includes("底图")? 0: 1;
const bBase = nodeForAssetId(b.assetId)?.title.includes("底图")? 0: 1;
return aBase - bBase;
});
}
if (replaceInPlace && selNode?.assetId && selNode.url) {
if (override?.confirmedRefs) {
// 核对清单确认过的参考图原样发送；清单里没有原图时，把参考条里
// 它那张缩略图去掉，免得替换后还挂着旧图。
if (!merged.some((r) => r.assetId === selNode.assetId)) {
const oldAssetId = selNode.assetId;
setComposerRefs((refs) => refs.filter((r) => r.assetId !== oldAssetId));
}
} else if (mentionRefs.length === 0) {
// 没有 @引用时分两种：
// 1) 已生成节点改词重生成、且有上游/篮筐素材：按原素材重做，
//    不带当前旧结果，免得旧结果把新提示词带偏；
// 2) 上传图替换、抠图/扩图/局部改图、或没有其它素材：原图本身
//    就是要改的底图，必须真传给模型，放第一位。
const otherRefs = merged.filter((r) => r.assetId !== selNode.assetId);
const regenerateFromRefs = Boolean(
selNode.prompt?.trim() && !override?.derivative && otherRefs.length > 0,
);
if (regenerateFromRefs) {
merged = otherRefs;
} else {
const selfRef: RefItem = {
assetId: selNode.assetId,
url: selNode.url,
label: refLabelFor(selNode),
kind: selNode.type === "video" ? "video" : "image",
};
merged = [selfRef, ...otherRefs];
}
}
// 有 @引用时只发 @解析出的图（原有规则），不在这里增删。
}
// 「原图尺寸」必须有底图：没选中/没引用任何图片就没有「原图」可跟，
// 提前拦下并说明，不让用户确认完清单才在服务端被取消。
// 视频的「跟随底图」「原图尺寸」同理（2026-12-15 用户要求与图片一致）：
// 跟随底图 = 底图 A 的尺寸，原图尺寸 = A 里内嵌图片 B 的原始像素/比例，
// 没 @引用（也没选中）底图就没有尺寸可跟，发送前拦下说明。
const specialSize =
mode === "image"
? ratio === "原图尺寸"
? "原图尺寸"
: null
: mode === "video" && (videoRatio === "跟随底图" || videoRatio === "原图尺寸")
? videoRatio
: null;
if (
specialSize &&
!merged.some((r) => !r.kind || r.kind === "image")
) {
toast(
specialSize === "跟随底图"
? "选了「跟随底图」但这次没有底图：先选中底图节点、或在提示词里 @引用它，再生成，视频才会按底图的尺寸/比例出"
: "选了「原图尺寸」但这次没有底图：先选中截图（或要提取图片的那个）节点、或在提示词里 @引用它，再生成",
"error",
);
return;
}
// 发送前先让用户核对清单：这次实际发哪几张、什么顺序，确认后才生成
if (!override?.confirmedRefs) {
// 简单人物替换句自动补全：清单里展示补全后全文（原写白色、
// 自动补蓝色），可取消补全；确认后按清单展示的全文发送。
const auto =
mode !== "text" ? autoCompletePersonReplacePrompt(rawPrompt) : null;
setPendingGen({
override: override ?? {},
refs: mode === "text" ? merged.slice(0, 4) : merged,
prompt: rawPrompt,
completedPrompt: auto?.completed ?? rawPrompt,
promptSegments: auto?.segments ?? [{ text: rawPrompt, auto: false }],
autoCompleted: Boolean(auto),
autoCancelled: false,
mode,
mentionOnly: mentionRefs.length > 0,
});
return;
}

setGenerating(true);
// 本次生成的任务号先在客户端发好：生成中点「取消生成」就按这个号
// 取消，哪怕生成请求还没在服务端建任务、或页面刷新过也对得上。
const clientJobId = uid("job");
activeGenJobIdRef.current = clientJobId;
setCancelledActiveGen(false);
let replaceTargetId: string | null = null;
let genTargetId: string | null = null;
try {
if (mode === "text") {
const refTexts = selNode
? tracedMaterialNodes(selNode.id)
.filter((n) => n.type === "text" || n.type === "note")
.map((n) => n.text?? "")
.filter(Boolean)
: [];
const refImages: { dataBase64: string; caption: string}[] = [];
for (const ref of merged.slice(0, 4)) {
const b64 = await imageUrlToJpegBase64(ref.url);
if (b64) refImages.push({ dataBase64: b64, caption: ref.label});
}
let target: CanvasNode;
if (selNode && (selNode.type === "text" || selNode.type === "note") &&!selNode.text?.trim()) {
target = selNode;
} else {
target = addNodeBeside(selNode, {
id: uid("node"),
type: "text",
x: viewCenterWorld().x - 140,
y: viewCenterWorld().y - 80,
w: 300,
h: 190,
title: "文案",
text: "",
});
}
genTargetId = target.id;
patchNode(target.id, { generating: true, genStartedAt: Date.now(), genJobId: clientJobId, genError: undefined, genErrorJobId: undefined, prompt: rawPrompt});
saveComposerDraft(rawPrompt, target.id);
setSelection([target.id]);
const res = await api.generateText({
prompt: `${prompt}`,
refTexts,
refImages,
});
// 已取消：晚到的文案不填进节点，节点保持取消时恢复的样子
if (cancelledGenJobsRef.current.has(clientJobId)) return;
if (res.adapted) setBanner(ADAPT_NOTICE);
patchNode(target.id, { text: res.text, generating: false, genStartedAt: undefined, genJobId: undefined, h: Math.max(target.h, 220)});
toast("文案生成好了");
return;
}

const kind = mode;
const refs = await ensureRefFiles(merged);
// 目标节点：选中的同类节点就是原节点——空的填本身，已有图片/
// 视频的直接替换本身，不新开节点；只有没选中同类节点（或跨类
// 生成，如选图片生成视频）才在旁边新建下游节点。
let target: CanvasNode;
const canFill =
selNode &&
selNode.type === kind &&
(!selNode.assetId || replaceInPlace);
if (canFill && selNode) {
target = selNode;
} else {
const center = viewCenterWorld();
target = addNodeBeside(selNode, {
id: uid("node"),
type: kind,
x: center.x - 140,
y: center.y - 140,
w: 280,
h: 300,
title: kind === "image"? "生成图片": "生成视频",
});
if (selNode) {
setDoc((d) => ({
...d,
edges: [...d.edges, { id: uid("edge"), from: selNode.id, to: target.id}],
}));
}
}
if (replaceInPlace && selNode) {
// 先把当前的去掉，新图生成好直接填回这个原节点。原图记进
// genPrev 随画布保存（失败/刷新后恢复回本节点），同时记进
// replacedAssetIds：生成中途轮询也不能把旧图另建节点补回来。
replaceTargetId = target.id;
const prevMedia = {
assetId: selNode.assetId,
url: selNode.url,
contentType: selNode.contentType,
mediaW: selNode.mediaW,
mediaH: selNode.mediaH,
duration: selNode.duration,
// 生成失败/取消恢复原图时，当时提示词和同组结果也一起恢复
prompt: selNode.prompt,
variants: selNode.variants,
variantIndex: selNode.variantIndex,
};
pendingReplaceRef.current.set(target.id, prevMedia);
genTargetId = target.id;
setDoc((d) => ({
...d,
replacedAssetIds: [
...new Set([
...(d.replacedAssetIds ?? []),
...(selNode.assetId ? [selNode.assetId] : []),
]),
],
nodes: d.nodes.map((n) =>
n.id === target.id
? {
...n,
generating: true,
genStartedAt: Date.now(),
genJobId: clientJobId,
genError: undefined,
genErrorJobId: undefined,
prompt: rawPrompt,
variants: undefined,
variantIndex: undefined,
assetId: undefined,
url: undefined,
contentType: undefined,
mediaW: undefined,
mediaH: undefined,
duration: undefined,
genPrev: prevMedia,
}
: n,
),
}));
} else {
genTargetId = target.id;
patchNode(target.id, { generating: true, genStartedAt: Date.now(), genJobId: clientJobId, genError: undefined, genErrorJobId: undefined, prompt: rawPrompt});
}
saveComposerDraft(rawPrompt, target.id);
setSelection([target.id]);
lastSelectionKey.current = target.id;

const bgSuffix =
kind === "image" && background!== "自动"? `\n背景：${background}。`: "";
const res =
kind === "image"
? await api.generateImage({
canvasId: canvasIdRef.current,
targetNodeId: target.id,
jobId: clientJobId,
prompt: prompt + bgSuffix,
refs: refs.map((r) => ({ assetId: r.assetId, label: r.label})),
ratio,
count,
clarity,
derivative: override?.derivative?? null,
})
: await api.generateVideo({
canvasId: canvasIdRef.current,
targetNodeId: target.id,
jobId: clientJobId,
prompt: omniRef? `${prompt}\n全能参考：综合参考全部参考图。`: prompt,
refs: refs.map((r) => ({ assetId: r.assetId, label: r.label})),
ratio: videoRatio,
count,
durationSecs,
});

// 已取消：结果不交付，节点保持取消时恢复的空/原状，不弹失败提示
if (res.mode === "cancelled" || cancelledGenJobsRef.current.has(clientJobId)) {
pendingReplaceRef.current.delete(target.id);
return;
}
if (res.adapted) setBanner(ADAPT_NOTICE);
if (res.warning) toast(res.warning, "warn");
if (res.mode === "error") {
const prevMedia = pendingReplaceRef.current.get(target.id);
pendingReplaceRef.current.delete(target.id);
patchNode(target.id, { generating: false, genStartedAt: undefined, genJobId: undefined, genError: res.message?? "生成失败", genPrev: undefined, ...(prevMedia?? {})});
toast(res.message?? "生成失败", "error");
} else if (res.mode === "done" && res.assets.length) {
pendingReplaceRef.current.delete(target.id);
const doneAssets = res.assets.map(stabilizeAsset);
const [first,...rest] = doneAssets;
// 一次多张/多条全部挂进同一个节点切换（2026-12-14 规则）：
// 不新开节点窗口，其余结果也不再压进资产库让人找不到。
if (first) applyAssetToNode(target.id, first, doneAssets);
// 生成完成只合并新资产，不全量刷新资产表（2026-12-15）
mergeNewAssets(doneAssets);
const extraNote = rest.length > 0 ? `，共 ${res.assets.length} ${kind === "video" ? "条" : "张"}挂在同一个节点里，点下方 ‹ › 切换` : "";
toast(
(replaceInPlace
? kind === "image"
? "图片生成好了，已替换当前图片"
: "视频生成好了，已替换当前视频"
: kind === "image"
? "图片生成好了，已填进节点"
: "视频生成好了，已填进节点") + extraNote,
);
} else {
// 后台任务已启动：立刻记进正在生成清单，顶栏和节点提示马上出现，不等下一轮轮询
if (res.jobId) {
const jobId = res.jobId;
setRunningJobs((prev) => [
...prev.filter((j) => j.id !== jobId),
{ id: jobId, targetNodeId: target.id, kind, createdAt: Date.now() },
]);
}
toast(
replaceInPlace
? kind === "image"
? "正在生成，好了会直接替换当前图片…"
: "正在生成，好了会直接替换当前视频…"
: kind === "image"
? "正在生成图片，参考图已真传给模型，好了会自动填进节点…"
: "正在生成视频，参考图已真传给模型，好了会自动填进节点…",
);
}
} catch (e) {
// 已取消的生成报错也不贴回节点，节点保持恢复后的样子
if (cancelledGenJobsRef.current.has(clientJobId)) return;
const errText = e instanceof Error? e.message: String(e);
toast(`生成失败：${errText}`, "error");
const prevMedia = replaceTargetId
? pendingReplaceRef.current.get(replaceTargetId)
: undefined;
if (replaceTargetId) pendingReplaceRef.current.delete(replaceTargetId);
setDoc((d) => ({
...d,
nodes: d.nodes.map((n) =>
n.id === genTargetId
? {...n, ...(n.id === replaceTargetId? prevMedia?? {}: {}), generating: false, genStartedAt: undefined, genJobId: undefined, genError: errText, genPrev: undefined}
: n,
),
}));
} finally {
// 取消后又发了新生成时，旧请求返回不能把新生成的「生成中」关掉
if (activeGenJobIdRef.current === clientJobId) {
activeGenJobIdRef.current = null;
setGenerating(false);
setCancelledActiveGen(false);
}
}
},
[
addNodeBeside, applyAssetToNode, background, clarity, composerRefs, copyType, count,
durationSecs, ensureRefFiles, genMode, getPromptText, basketRefsForNode, nodeForAssetId, omniRef,
parseMentionRefs, patchNode, presetSuffix, mergeNewAssets, ratio, refLabelFor,
saveComposerDraft, setDoc, setSelection, toast, videoRatio, viewCenterWorld,
],
);

  // ---------- 键盘 ----------
  useEffect(() => {
    const isTyping = () => {
      const el = document.activeElement as HTMLElement | null;
      return Boolean(el?.closest?.("input, textarea, [contenteditable='true']"));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        const firstPress = !spaceDownRef.current;
        spaceDownRef.current = true;
        if (!isTyping() || dragRef.current?.kind === "box") {
          // 不在打字（或正在框选拖动中）：空格是框选修饰键，
          // 拦住默认行为（页面滚动 / 按钮触发 / 往输入框塞空格）
          e.preventDefault();
          setSpaceDown(true);
        } else if (firstPress && document.activeElement === editorRef.current) {
          // 焦点在提示词输入框：先放行，轻点空格照常打字；
          // 记下快照，若按住不放又在画布上拖动，框选开始时
          // 把误插入的空格去掉（见 onContainerPointerDown）
          const editor = editorRef.current;
          if (editor) {
            spaceEditorSnapshotRef.current = {
              html: editor.innerHTML,
              text: editor.textContent ?? "",
            };
          }
        }
      }
      if (isTyping()) return;
      if ((e.key === "Delete" || e.key === "Backspace")) {
        if (selectedEdge) {
          setDoc((d) => ({ ...d, edges: d.edges.filter((x) => x.id !== selectedEdge) }));
          setSelectedEdge(null);
        } else if (selectionRef.current.length) {
          deleteNodes([...selectionRef.current]);
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        const latest = (docRef.current.trash ?? [])[0];
        if (latest) {
          e.preventDefault();
          restoreTrashEntry(latest.id);
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        duplicateNodes([...selectionRef.current]);
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c") {
        clipboardRef.current = docRef.current.nodes.filter((n) =>
          selectionRef.current.includes(n.id),
        );
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v" && clipboardRef.current.length) {
        const copies = clipboardRef.current.map((n) => ({
          ...n,
          id: uid("node"),
          x: n.x + 48,
          y: n.y + 48,
          generating: false,
          // 粘贴品领新编号，原图的 @图N 不动
          refNo: undefined,
        }));
        setDoc((d) => ({ ...d, nodes: [...d.nodes, ...copies] }));
        setSelection(copies.map((c) => c.id));
      }
      if (e.key === "Escape") {
        setSelection([]);
        setSelectedEdge(null);
        setPanel(null);
        setCanvasMenu(false);
        setMention(null);
        setRefPicker(false);
        setSkillMenu(false);
        setGenSettingsOpen(false);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        spaceDownRef.current = false;
        spaceEditorSnapshotRef.current = null;
        setSpaceDown(false);
      }
    };
    const onBlur = () => {
      // 切走窗口时松开空格收不到 keyup，别让框选模式卡住
      spaceDownRef.current = false;
      spaceEditorSnapshotRef.current = null;
      setSpaceDown(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [deleteNodes, duplicateNodes, restoreTrashEntry, selectedEdge, setDoc, setSelection]);

  // ---------- 画布指针交互 ----------
  // 点画布关弹窗：尺寸信息、/ 技能、@ 引用框、顶栏「更多」菜单都关。
  // @ 打字预选框（mention）不在这里关：写提示词时点图片是引用这张图，
  // 靠它判定，空白点击松手时再关（见 onUp 的 pan 分支）。
  const closeCanvasPopups = () => {
    setGenSettingsOpen(false);
    setSkillMenu(false);
    setRefPicker(false);
    setCanvasMenu(false);
  };

  // 弹窗通用规则：只要点了弹窗以外的内容（画布、顶栏、工具栏、输入框、
  // 其它按钮都算），就保存并退出弹窗。弹窗里的选择都是点选即生效的，
  // 关闭时不回滚、已选的都保留；这次点击本身不拦截，照常落到被点的地方。
  // 两个例外：点弹窗自己的触发按钮由按钮的开关逻辑处理（再点一次关闭，
  // 不能先关再被开关逻辑重新打开）；@ 预选框打开时点画布上的图片是
  // 引用这张图，等引用插入完再关（见 onUp 的 reference 分支）。
  useEffect(() => {
    if (!skillMenu && !refPicker && !genSettingsOpen && !canvasMenu && !mention) return;
    const onPointerDownCapture = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || typeof t.closest !== "function") return;
      if (t.closest(".wx-pop")) return;
      const trigger = t.closest("[data-popup-trigger]") as HTMLElement | null;
      if (trigger) {
        // 点的是某个弹窗的触发按钮：它自己的弹窗交给按钮开关逻辑
        // （再点一次关闭），其余已打开的弹窗照样保存并退出，
        // 不能出现两个弹窗同时挂着
        const which = trigger.dataset.popupTrigger;
        if (which !== "skill") setSkillMenu(false);
        if (which !== "ref") setRefPicker(false);
        if (which !== "gen") setGenSettingsOpen(false);
        if (which !== "canvas") setCanvasMenu(false);
        setMention(null);
        return;
      }
      if (mention) {
        const nodeEl = t.closest("[data-node-id]") as HTMLElement | null;
        const node = nodeEl
          ? docRef.current.nodes.find((n) => n.id === nodeEl.dataset.nodeId)
          : null;
        if (node?.type === "image" && node.assetId && node.url) {
          closeCanvasPopups();
          return;
        }
      }
      closeCanvasPopups();
      setMention(null);
    };
    document.addEventListener("pointerdown", onPointerDownCapture, true);
    return () => document.removeEventListener("pointerdown", onPointerDownCapture, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillMenu, refPicker, genSettingsOpen, canvasMenu, mention]);
  const onContainerPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("[data-ui]")) return;
    closeCanvasPopups();
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          scale: viewportRef.current.scale,
          cx: (a.x + b.x) / 2,
          cy: (a.y + b.y) / 2,
        };
      }
      dragRef.current = null;
      return;
    }
    // 按住空格（或打开框选模式）拖动 = 框选，优先级最高：
    // 从节点身上起拖也先拉选框，不再被当成点选/拖动单个节点
    // 把已有选中冲掉。框住后松开空格，拖任意一个一起移动。
    if (spaceDownRef.current || marqueeMode) {
      e.preventDefault();
      // 焦点在提示词输入框时按住空格拖画布：去掉误插入的空格并失焦，
      // 免得空格长按的自动重复继续往提示词里塞空格
      const snapshot = spaceEditorSnapshotRef.current;
      const editor = editorRef.current;
      if (snapshot && editor && document.activeElement === editor) {
        const nowText = editor.textContent ?? "";
        // 只在「期间只多了空格」时恢复快照，打了别的字就不动提示词
        let i = 0;
        let onlySpacesInserted = true;
        for (const ch of nowText) {
          if (ch === snapshot.text[i]) i += 1;
          else if (ch !== " ") { onlySpacesInserted = false; break; }
        }
        if (onlySpacesInserted && i === snapshot.text.length) {
          editor.innerHTML = snapshot.html;
          saveComposerDraft(getPromptText());
        }
        editor.blur();
      }
      spaceEditorSnapshotRef.current = null;
      setSpaceDown(true);
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const base = additive ? [...selectionRef.current] : [];
      dragRef.current = {
        kind: "box",
        startX: e.clientX,
        startY: e.clientY,
        additive,
        base,
      };
      setSelection(base);
      setSelectedEdge(null);
      setBoxRect({ x: e.clientX, y: e.clientY, w: 0, h: 0 });
      return;
    }
    const nodeEl = (e.target as HTMLElement).closest("[data-node-id]") as HTMLElement | null;
    const portEl = (e.target as HTMLElement).closest("[data-port]") as HTMLElement | null;
    const world = screenToWorld(e.clientX, e.clientY);
    if (portEl && nodeEl) {
      const nodeId = nodeEl.dataset.nodeId ?? "";
      const rawSide = portEl.dataset.port ?? "right";
      const side: PortSide = (PORT_SIDES as string[]).includes(rawSide)
        ? (rawSide as PortSide)
        : "right";
      dragRef.current = { kind: "edge", fromId: nodeId, side };
      setEdgeDraft({ fromId: nodeId, side, x: world.x, y: world.y });
      return;
    }
    if ((e.target as HTMLElement).closest("[data-node-resize]") && nodeEl) {
      const node = docRef.current.nodes.find((n) => n.id === nodeEl.dataset.nodeId);
      if (node) {
        dragRef.current = {
          kind: "resize-node",
          nodeId: node.id,
          startX: e.clientX,
          startW: node.w,
          startH: node.h,
          mediaRatio:
            node.mediaW && node.mediaH ? node.mediaW / node.mediaH : null,
        };
      }
      return;
    }
    if (nodeEl) {
      const nodeId = nodeEl.dataset.nodeId ?? "";
      const node = docRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      const wasSelected = selectionRef.current.includes(nodeId);
      // 只有正在输入框里打 @ 引用时点画布上的图片 = 引用这张图：
      // 不切换选中，松手时把 @缩略图插进提示词、引用条里也加上。
      // 其余时候点不同的控件框就是切换选中，输入框会先清空，
      // 不再把上一个框的输入遗留下来（点完节点焦点会自动落进
      // 输入框，若按“焦点在输入框”判定，每次切换都会误判成引用）。
      const editor = editorRef.current;
      // 按住 Ctrl（Mac 上 Cmd）或 Shift 点击 = 多选增减，不触发 @引用
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const referencing =
        mention !== null &&
        !additive &&
        node.type === "image" &&
        Boolean(node.assetId && node.url) &&
        editor !== null &&
        document.activeElement === editor &&
        !(selectionRef.current.length === 1 && selectionRef.current[0] === nodeId);
      if (referencing) {
        e.preventDefault(); // 保住输入框焦点和光标位置
        const sel = window.getSelection();
        const savedRange =
          sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).startContainer)
            ? sel.getRangeAt(0).cloneRange()
            : null;
        dragRef.current = {
          kind: "node",
          nodeId,
          wasSelected,
          reference: true,
          savedRange,
          startX: e.clientX,
          startY: e.clientY,
          starts: new Map([[nodeId, { x: node.x, y: node.y }]]),
          moved: false,
          locked: node.locked === true,
        };
        return;
      }
      let nextSelection: string[];
      if (additive && !wasSelected) {
        // Ctrl+点击未选中的控件：加入多选，按住直接拖也能整组移动
        nextSelection = [...selectionRef.current, nodeId];
      } else if (wasSelected && selectionRef.current.length > 1) {
        // 已在多选里：先保持整组（方便直接拖动一起移动）；
        // 若是 Ctrl+点击且没有拖动，松手时再把它移出多选（见 onUp）
        nextSelection = selectionRef.current;
      } else {
        nextSelection = [nodeId];
      }
      setSelection(nextSelection);
      setSelectedEdge(null);
      const starts = new Map<string, { x: number; y: number }>();
      for (const n of docRef.current.nodes) {
        if (nextSelection.includes(n.id)) starts.set(n.id, { x: n.x, y: n.y });
      }
      dragRef.current = {
        kind: "node",
        nodeId,
        wasSelected,
        additive,
        pendingDeselect: additive && wasSelected ? nodeId : null,
        startX: e.clientX,
        startY: e.clientY,
        starts,
        moved: false,
        locked: node.locked === true,
      };
      return;
    }
    // 空白处（框选已在上面优先处理）：拖动平移画布。
    // 先清掉可能残留的文字选中（如刚在详情面板里选过字），
    // 平移途中固定文字不可选中由 CSS user-select 保证，
    window.getSelection()?.removeAllRanges();
    dragRef.current = {
      kind: "pan",
      startX: e.clientX,
      startY: e.clientY,
      vx: viewportRef.current.x,
      vy: viewportRef.current.y,
      moved: false,
    };
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (pointersRef.current.has(e.pointerId)) {
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (pinchRef.current && pointersRef.current.size === 2) {
        const [a, b] = [...pointersRef.current.values()];
        if (a && b) {
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const scale = Math.min(2.5, Math.max(0.05, pinchRef.current.scale * (dist / pinchRef.current.dist)));
          const rect = containerRef.current?.getBoundingClientRect();
          const cx = pinchRef.current.cx - (rect?.left ?? 0);
          const cy = pinchRef.current.cy - (rect?.top ?? 0);
          const v = viewportRef.current;
          const wx = (cx - v.x) / v.scale;
          const wy = (cy - v.y) / v.scale;
          setViewport({ x: cx - wx * scale, y: cy - wy * scale, scale });
        }
        return;
      }
      const drag = dragRef.current;
      if (!drag) return;
      // 拖箭头只认抓箭头的那根手指/那个指针，另一根手指落下不串扰
      if (drag.kind === "edge-retarget" && e.pointerId !== drag.pointerId) return;
      const v = viewportRef.current;
      if (drag.kind === "pan") {
        const dx = e.clientX - (drag.startX as number);
        const dy = e.clientY - (drag.startY as number);
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        setViewport({
          x: (drag.vx as number) + dx,
          y: (drag.vy as number) + dy,
          scale: v.scale,
        });
      } else if (drag.kind === "node") {
        const dx = (e.clientX - (drag.startX as number)) / v.scale;
        const dy = (e.clientY - (drag.startY as number)) / v.scale;
        if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
        if (drag.locked) return;
        const starts = drag.starts as Map<string, { x: number; y: number }>;
        setDoc((d) => ({
          ...d,
          nodes: d.nodes.map((n) => {
            const s = starts.get(n.id);
            return s && !n.locked ? { ...n, x: s.x + dx, y: s.y + dy } : n;
          }),
        }));
      } else if (drag.kind === "box") {
        const x = Math.min(drag.startX as number, e.clientX);
        const y = Math.min(drag.startY as number, e.clientY);
        const w = Math.abs(e.clientX - (drag.startX as number));
        const h = Math.abs(e.clientY - (drag.startY as number));
        setBoxRect({ x, y, w, h });
        const tl = screenToWorld(x, y);
        const br = screenToWorld(x + w, y + h);
        const hit = docRef.current.nodes
          .filter(
            (n) =>
              !n.hidden &&
              n.x + n.w >= tl.x &&
              n.x <= br.x &&
              n.y + n.h >= tl.y &&
              n.y <= br.y,
          )
          .map((n) => n.id);
        const base = drag.base as string[];
        setSelection([...new Set([...base, ...hit])]);
      } else if (drag.kind === "edge") {
        const world = screenToWorld(e.clientX, e.clientY);
        setEdgeDraft((prev) => (prev ? { ...prev, x: world.x, y: world.y } : prev));
      } else if (drag.kind === "edge-retarget") {
        if (
          Math.abs(e.clientX - (drag.startX as number)) +
            Math.abs(e.clientY - (drag.startY as number)) >
          4
        ) {
          drag.moved = true;
          document.body.style.cursor = "grabbing";
        }
        const world = screenToWorld(e.clientX, e.clientY);
        const drop = evaluateEdgeDrop(drag.edgeId as string, world);
        setEdgeDrag({
          edgeId: drag.edgeId as string,
          x: world.x,
          y: world.y,
          hoverNodeId: drop.hit?.id ?? null,
          hoverSide: drop.side,
          hoverValid: drop.valid,
        });
      } else if (drag.kind === "resize-node") {
        const dx = (e.clientX - (drag.startX as number)) / v.scale;
        const newW = Math.max(120, (drag.startW as number) + dx);
        const ratio = drag.mediaRatio as number | null;
        patchNode(drag.nodeId as string, {
          w: Math.round(newW),
          h: ratio
            ? Math.round(newW / ratio) + 30
            : Math.max(90, Math.round((drag.startH as number) + dx * 0.7)),
        });
      } else if (drag.kind === "composer-resize") {
        const dx = e.clientX - (drag.startX as number);
        const dy = e.clientY - (drag.startY as number);
        setComposerSize({
          // 最小 640 宽，保证提示词横向排布、不被挤成竖排
          w: Math.min(1100, Math.max(640, (drag.startW as number) + dx)),
          h: Math.min(560, Math.max(150, (drag.startH as number) + dy)),
        });
      } else if (drag.kind === "panel-resize") {
        // 面板贴在右侧：往左拖变宽，图片跟着放大
        const dx = (drag.startX as number) - e.clientX;
        const maxW = Math.max(300, Math.min(1400, window.innerWidth - 24));
        setPanelWidth(Math.min(maxW, Math.max(260, (drag.startW as number) + dx)));
      }
    };
    const onUp = (e: PointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size < 2) pinchRef.current = null;
      const drag = dragRef.current;
      if (drag?.kind === "edge-retarget" && e.pointerId !== drag.pointerId) return;
      dragRef.current = null;
      if (!drag) return;
      // 真拖动过（挪节点 / 拉框选）松手后浏览器还会补发一次 click；
      // 若落在视频画面上会被当成点画面切换播放，先记下要吞掉它
      if (
        (drag.kind === "node" && drag.moved) ||
        (drag.kind === "box" &&
          Math.abs(e.clientX - (drag.startX as number)) +
            Math.abs(e.clientY - (drag.startY as number)) >
            4)
      ) {
        suppressVideoClickUntilRef.current = Date.now() + 400;
      }
      if (drag.kind === "panel-resize") {
        setPanelDragging(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
      if (drag.kind === "pan" && !drag.moved) {
        setSelection([]);
        setSelectedEdge(null);
        setMention(null);
        setRefPicker(false);
      }
      if (drag.kind === "box") setBoxRect(null);
      if (drag.kind === "edge") {
        const world = screenToWorld(e.clientX, e.clientY);
        const hit = [...docRef.current.nodes]
          .reverse()
          .find(
            (n) =>
              !n.hidden &&
              n.id !== drag.fromId &&
              world.x >= n.x - 14 &&
              world.x <= n.x + n.w + 14 &&
              world.y >= n.y - 14 &&
              world.y <= n.y + n.h + 14,
          );
        if (hit) {
          const from = drag.fromId as string;
          const to = hit.id;
          const fromSide = (drag.side as PortSide) ?? "right";
          // 落点离目标节点哪边最近，线就接到哪边的接头
          const dx = (world.x - (hit.x + hit.w / 2)) / Math.max(1, hit.w / 2);
          const dy = (world.y - (hit.y + hit.h / 2)) / Math.max(1, hit.h / 2);
          const toSide: PortSide =
            Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top";
          if (from !== to) {
            const exists = docRef.current.edges.some((x) => x.from === from && x.to === to);
            setDoc((d) => ({
              ...d,
              edges: exists
                ? d.edges.map((x) => (x.from === from && x.to === to ? { ...x, fromSide, toSide } : x))
                : [...d.edges, { id: uid("edge"), from, to, fromSide, toSide }],
            }));
            toast("已连线，流水顺箭头方向流动");
          }
        }
        setEdgeDraft(null);
      }
      if (drag.kind === "edge-retarget") {
        document.body.style.cursor = "";
        setEdgeDrag(null);
        const edge = docRef.current.edges.find((x) => x.id === drag.edgeId);
        // 没真拖动只是点了一下箭头：选中这条连线（删除键随之出现），指向不动
        if (edge && drag.moved) {
          const world = screenToWorld(e.clientX, e.clientY);
          const drop = evaluateEdgeDrop(edge.id, world);
          if (drop.hit && drop.side && drop.valid) {
            const hit = drop.hit;
            const side = drop.side;
            if (hit.id === edge.to && side === (edge.toSide ?? "left")) {
              // 拖回原节点原侧边，等于没改
            } else {
              setDoc((d) => ({
                ...d,
                edges: d.edges.map((x) =>
                  x.id === edge.id ? { ...x, to: hit.id, toSide: side } : x,
                ),
              }));
              toast(
                hit.id === edge.to
                  ? `箭头已改接到「${hit.title}」的${PORT_LABEL[side]}边`
                  : `连线已改指向「${hit.title}」的${PORT_LABEL[side]}边，流水顺箭头方向流动`,
              );
            }
          } else if (drop.duplicate && drop.hit) {
            toast(`已经有一条连线指向「${drop.hit.title}」了，这条指向没改`, "warn");
          } else if (drop.hit && drop.hit.id === edge.from) {
            toast("不能把箭头拖回出发的节点自己，指向没改", "warn");
          } else {
            // 拖到空白处松开：取消，恢复原指向，不删连线
            toast("已取消改指向，连线还是原来的指向");
          }
        }
      }
      if (drag.kind === "node" && !drag.moved) {
        const node = docRef.current.nodes.find((n) => n.id === drag.nodeId);
        // Ctrl+点击已选中的控件且没拖动：把它移出多选
        if (drag.pendingDeselect) {
          setSelection(selectionRef.current.filter((id) => id !== drag.pendingDeselect));
        }
        if (node && drag.wasSelected && !drag.additive && (node.type === "text" || node.type === "note")) {
          setEditingNodeId(node.id);
        }
        // 写提示词时点图片 = 引用这张图；普通点选节点则由选中同步把
        // 逆流水追溯到的素材放进篮筐，节点本身不进篮筐
        if (node && node.type === "image" && node.assetId && node.url && !drag.additive) {
          const assetId = node.assetId;
          const url = node.url;
          const label = refLabelFor(node);
          if (drag.reference) {
            // 正在写提示词：@缩略图插到光标处（先清掉没打完的 @ 查询）
            const editor = editorRef.current;
            if (editor) {
              editor.focus();
              const sel = window.getSelection();
              let range = drag.savedRange as Range | null;
              if (!range || !editor.contains(range.startContainer)) {
                range = document.createRange();
                range.selectNodeContents(editor);
                range.collapse(false);
              }
              const startNode = range.startContainer;
              if (startNode.nodeType === Node.TEXT_NODE) {
                const before = (startNode.textContent ?? "").slice(0, range.startOffset);
                const at = before.lastIndexOf("@");
                if (at >= 0 && !/\s/.test(before.slice(at + 1))) {
                  const del = document.createRange();
                  del.setStart(startNode, at);
                  del.setEnd(startNode, range.startOffset);
                  del.deleteContents();
                  range = del;
                  range.collapse(true);
                }
              }
              const chip = makeChip(label, url, node.id, assetId);
              const space = document.createTextNode(" ");
              range.insertNode(space);
              range.insertNode(chip);
              const after = document.createRange();
              after.setStartAfter(space);
              after.collapse(true);
              sel?.removeAllRanges();
              sel?.addRange(after);
              saveComposerDraft(getPromptText());
            }
            setMention(null);
          }
          if (drag.reference) {
            setComposerRefs((refs) =>
              refs.some((r) => r.assetId === assetId)
                ? refs
                : [...refs, { assetId, url, label, kind: "image" as const }],
            );
            setClickPulse({ nodeId: node.id, assetId, key: Date.now() });
          }
        }
        // 点了素材节点，焦点直接落到下面输入框，马上能打字；
        // 引用插入时光标已停在插入处，不再挪到末尾
        if (
          node &&
          (node.type === "image" || node.type === "video") &&
          !drag.additive &&
          !drag.reference
        ) {
          // 本来就选中着再点一次（选中没变、上面的同步不会重跑）：
          // 输入框恢复这个节点的草稿；没有草稿时已生成图片显示当时提示词。
          // 不能直接填原提示词，那会盖掉还没生成的草稿改动
          if (
            selectionRef.current.length === 1 &&
            selectionRef.current[0] === node.id
          ) {
            restoreComposerDraft();
          }
          setMention(null);
          focusEditorAtEnd();
        }
      }
    };
    // 捕获阶段先于视频播放器内部处理：拖完松手补发的那次 click 在这里
    // 拦下，免得拖动视频节点顺带把播放/暂停切换了；正常点画面不受影响
    const onClickCapture = (e: MouseEvent) => {
      // Ctrl/Cmd/Shift+点击是多选增减，同样不该顺带切换播放
      const modifierClick = e.ctrlKey || e.metaKey || e.shiftKey;
      if (!modifierClick && Date.now() > suppressVideoClickUntilRef.current) return;
      const t = e.target as HTMLElement | null;
      if (t && t.tagName === "VIDEO" && t.closest("[data-node-id]")) {
        e.preventDefault();
        e.stopPropagation();
        suppressVideoClickUntilRef.current = 0;
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    window.addEventListener("click", onClickCapture, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      window.removeEventListener("click", onClickCapture, true);
    };
  }, [evaluateEdgeDrop, getPromptText, patchNode, refLabelFor, restoreComposerDraft, saveComposerDraft, screenToWorld, setDoc, setSelection, setViewport, toast]);

  const onWheel = (e: React.WheelEvent) => {
    if ((e.target as HTMLElement).closest("[data-ui]")) return;
    const rect = containerRef.current?.getBoundingClientRect();
    const cx = e.clientX - (rect?.left ?? 0);
    const cy = e.clientY - (rect?.top ?? 0);
    const v = viewportRef.current;
    const factor = e.deltaY < 0 ? 1.09 : 0.92;
    const scale = Math.min(2.5, Math.max(0.05, v.scale * factor));
    const wx = (cx - v.x) / v.scale;
    const wy = (cy - v.y) / v.scale;
    setViewport({ x: cx - wx * scale, y: cy - wy * scale, scale });
  };

  const fitView = useCallback(() => {
    const nodes = docRef.current.nodes.filter((n) => !n.hidden);
    const rect = containerRef.current?.getBoundingClientRect();
    if (!nodes.length || !rect) {
      setViewport({ x: 40, y: 30, scale: 1 });
      return;
    }
    const minX = Math.min(...nodes.map((n) => n.x));
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + n.w));
    const maxY = Math.max(...nodes.map((n) => n.y + n.h));
    const scale = Math.min(
      1.2,
      Math.max(0.05, Math.min((rect.width - 120) / (maxX - minX), (rect.height - 220) / (maxY - minY))),
    );
    setViewport({
      x: (rect.width - (maxX - minX) * scale) / 2 - minX * scale,
      y: Math.max(16, (rect.height - 160 - (maxY - minY) * scale) / 2 - minY * scale),
      scale,
    });
  }, [setViewport]);

  fitViewRef.current = fitView;

  // 点顶栏「正在生成」提示：跳到那个节点并选中（节点在视口外也找得到）
  const centerNode = useCallback(
    (nodeId: string) => {
      const node = docRef.current.nodes.find((n) => n.id === nodeId);
      if (!node) return;
      setView("canvas");
      setSelection([node.id]);
      const rect = containerRef.current?.getBoundingClientRect();
      const scale = viewportRef.current.scale;
      if (rect) {
        setViewport({
          x: rect.width / 2 - (node.x + node.w / 2) * scale,
          y: Math.max(16, (rect.height - 180) / 2 - (node.y + node.h / 2) * scale),
          scale,
        });
      }
    },
    [setSelection, setViewport],
  );

  // ---------- 画布管理 ----------
  const switchCanvas = async (id: string) => {
    setCanvasMenu(false);
    if (id === canvasIdRef.current) return;
    await loadCanvas(id);
  };

  const newCanvas = async () => {
    const doc0 = emptyDoc();
    const { id } = await api.createCanvas({
      name: `画布 ${(canvasesQuery.data?.canvases.length ?? 0) + 1}`,
      doc: JSON.stringify(doc0),
    });
    await queryClient.invalidateQueries({ queryKey: ["canvases"] });
    setCanvasMenu(false);
    await loadCanvas(id);
    toast("已新建画布，点左侧工具添加节点，或直接拖文件进来");
  };

  const removeCanvas = async (id: string) => {
    await api.deleteCanvas({ id });
    const { canvases } = await api.listCanvases({});
    await queryClient.invalidateQueries({ queryKey: ["canvases"] });
    if (id === canvasIdRef.current) {
      if (canvases[0]) await loadCanvas(canvases[0].id);
      else await newCanvas();
    }
    toast("画布已删除");
  };

  const [winSize, setWinSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const onResize = () => setWinSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const settings = settingsQuery.data;
  const modelLabel =
    settings?.provider === "third"
      ? genMode === "image"
        ? settings.imageModel || "第三方图片模型"
        : genMode === "video"
          ? settings.videoModel || "第三方视频模型"
          : settings.textModel || "第三方文本模型"
      : genMode === "image"
        ? "Muse 图片模型"
        : genMode === "video"
          ? "Muse 视频模型"
          : "Muse 文本模型";

  // @预选按具体那张列：同组两种图是两行（图32-1、图32-2），
  // 各带自己的缩略图，选中哪行就引用哪张
  const mentionCandidates = useMemo(() => {
    if (!mention) return [];
    return doc.nodes
      .filter((n) => n.type === "image")
      .flatMap((node) => refsForNode(node).map((ref) => ({ node, ref })))
      .filter(
        ({ node, ref }) =>
          mention.query === "" ||
          ref.label.includes(mention.query) ||
          baseRefLabelFor(node).includes(mention.query) ||
          node.title.includes(mention.query),
      );
  }, [mention, doc.nodes, refsForNode, baseRefLabelFor]);

  const mentionActiveIndex =
    mentionCandidates.length > 0
      ? Math.min(Math.max(mentionIndex, 0), mentionCandidates.length - 1)
      : 0;

  // 上下箭头移动预选时，把高亮项滚进可见区
  useEffect(() => {
    if (!mention) return;
    mentionListRef.current
      ?.querySelector(`[data-mention-index="${mentionActiveIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [mention, mentionActiveIndex]);

  const selectCls =
    "rounded-lg border border-[#34373f] bg-[#17181c] px-2 py-1.5 text-[13px] text-[#eceef1] outline-none";
  const chipCls = (active: boolean) =>
    `rounded-full border px-2.5 py-1 text-[13px] transition-colors ${
      active
        ? "border-[#6cb8dc] bg-[rgba(108,184,220,0.16)] text-[#6cb8dc]"
        : "border-[#2e3038] bg-[#22242a] text-[#c9ccd2]"
    }`;

  // 底部行展示当前选中的生成状态（如「图片 16:9 1.5K 1张」），
  // 点它打开尺寸信息设置（比例、清晰度、数量、时长），不在「/」菜单里展示
  const genStatusParts: string[] =
    genMode === "video"
      ? videoRatio === "跟随底图" || videoRatio === "原图尺寸"
        ? // 跟随底图锁底图 A 尺寸、原图尺寸锁内嵌图片 B 原始像素，
          // 清晰度档位不生效，状态条不展示（与图片原图尺寸一致）
          ["视频", videoRatio, `${count}条`, `${durationSecs}s`]
        : ["视频", videoRatio, videoClarity, `${count}条`, `${durationSecs}s`]
      : genMode === "text"
        ? ["文本", copyType]
        : ratio === "原图尺寸"
          ? // 原图尺寸锁死内嵌图片原始像素，清晰度档位不生效，状态条不展示
            ["图片", ratio, `${count}张`]
          : ["图片", ratio, clarity, `${count}张`];

  const renderComposer = (style: React.CSSProperties, extraCls = "") => (
    <div
      data-ui
      className={`wx-composer relative ${extraCls}`}
      style={style}
      onPointerDown={(e) => {
        e.stopPropagation();
        // 点输入框的空白处（素材行间隙、边距、提示文字）也把焦点给输入区，
        // 不然点了上面素材再打字，字进不去
        const t = e.target as HTMLElement;
        if (t.closest("button, select, input, textarea, [contenteditable='true'], .wx-pop")) return;
        e.preventDefault();
        if (document.activeElement !== editorRef.current) focusEditorAtEnd();
      }}
    >
      {/* 素材：技能 + @引用素材，无框一排标签；没素材时整行不占地方。
          素材行和下面文字输入之间一条横条隔开 */}
      {(skill || composerRefs.length > 0) && (
      <>
      <div className="wx-basket" aria-label="素材篮筐">
          <div className="wx-chips">
          {skill && (
            <span className="chip skill">
              /{skill}
              <button type="button" aria-label="取消技能" onClick={() => setSkill(null)}>×</button>
            </span>
          )}
          {composerRefs.map((ref) => (
            <span
              key={`${ref.assetId}-${clickPulse?.assetId === ref.assetId ? clickPulse.key : ""}`}
              className={`chip ${clickPulse?.assetId === ref.assetId ? "just-added" : ""}`}
            >
              {/* 点素材标签 = 把 @引用键入下面输入框；pointerdown 先拦住，
                  保住输入框原有焦点和光标位置 */}
              <button
                type="button"
                className="chip-main"
                aria-label={`把 @${ref.label} 键入输入框`}
                title={`点一下把 @${ref.label} 键入输入框`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => insertRefChipIntoEditor(ref.label, ref.url, ref.assetId)}
              >
                {ref.kind === "video" ? (
                  <VideoCoverThumb url={ref.url} thumbUrl={thumbByAssetId.get(ref.assetId)} label={ref.label} className="h-5 w-5 rounded object-cover" />
                ) : (
                  <RefThumb assetId={ref.assetId} thumbUrl={thumbByAssetId.get(ref.assetId)} alt={ref.label} />
                )}
                <span className="max-w-[180px] truncate">@{ref.label}</span>
              </button>
              <button
                type="button"
                aria-label={`移除参考图 ${ref.label}`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  setComposerRefs((refs) => refs.filter((r) => r.assetId !== ref.assetId));
                  if (document.activeElement !== editorRef.current) focusEditorAtEnd();
                }}
              >
                ×
              </button>
            </span>
          ))}
          </div>
      </div>
      <div className="wx-basket-divider" aria-hidden="true" />
      </>
      )}

      {/* 输入区 */}
      <div className="relative">
        <div
          ref={editorRefCallback}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-label="生成提示词"
          aria-expanded={Boolean(mention && mentionCandidates.length > 0)}
          aria-activedescendant={
            mention && mentionCandidates[mentionActiveIndex]
              ? `mention-option-${mentionCandidates[mentionActiveIndex].ref.assetId}`
              : undefined
          }
          data-placeholder="输入想法，支持 / 技能，@ 引用画布节点"
          className="composer-editor thin-scroll"
          style={{ maxHeight: Math.max(140, Math.min(320, composerSize.h)) }}
          onInput={onEditorInput}
          onCopy={(e) => handleEditorCopyCut(e, false)}
          onCut={(e) => handleEditorCopyCut(e, true)}
          onDragStart={handleEditorDragStart}
          onCompositionEnd={() => onEditorInput()}
          onBlur={() => convertPlainMentionsInEditor(false, false)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files ?? []);
            if (files.length) return; // 交给全局粘贴进画布
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain");
            if (looksLikeJimeng(text)) setBanner(ADAPT_NOTICE);
            // 粘贴的纯文字 @图N 当场识别成引用标签，兼容复制来的提示词
            insertPastedText(text);
          }}
          onKeyDown={(e) => {
            // @ 预选框打开时：上下箭头移动选择，Tab（或回车）选中使用
            if (mention && mentionCandidates.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((mentionActiveIndex + 1) % mentionCandidates.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex(
                  (mentionActiveIndex - 1 + mentionCandidates.length) %
                    mentionCandidates.length,
                );
                return;
              }
              if (e.key === "Tab" && e.shiftKey) {
                e.preventDefault();
                setMentionIndex(
                  (mentionActiveIndex - 1 + mentionCandidates.length) %
                    mentionCandidates.length,
                );
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                const target = mentionCandidates[mentionActiveIndex];
                if (target) insertMention(target.node, target.ref);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void runGenerate();
            }
            if (e.key === "Escape") setMention(null);
          }}
        />
        {mention && mentionCandidates.length > 0 && (
          <div
            ref={mentionListRef}
            role="listbox"
            aria-label="@ 引用预选"
            className="wx-pop absolute bottom-full left-0 z-30 mb-2 max-h-[330px] w-[min(330px,calc(100vw-24px))] overflow-y-auto thin-scroll"
          >
            <h4>引用节点 — ↑↓ 移动，Tab 选中</h4>
            {mentionCandidates.map(({ node: n, ref }, i) => (
              <button
                key={ref.assetId}
                type="button"
                role="option"
                id={`mention-option-${ref.assetId}`}
                aria-selected={i === mentionActiveIndex}
                data-mention-index={i}
                aria-label={`引用 ${ref.label} ${n.title}`}
                className={`item ${i === mentionActiveIndex ? "on" : ""}`}
                onMouseEnter={() => setMentionIndex(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  insertMention(n, ref);
                }}
              >
                <span className="ref">{ref.label}</span>
                <RefThumb assetId={ref.assetId} thumbUrl={thumbByAssetId.get(ref.assetId)} alt={n.title} className="h-8 w-8 shrink-0 rounded-md object-cover" />
                <span className="min-w-0 flex-1 truncate">{n.title}</span>
                <span className="sub">图片</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* @ 引用选择（Wxhb #refPicker） */}
      {refPicker && (
        <div className="wx-pop absolute bottom-full left-0 z-30 mb-2 max-h-[330px] w-[min(330px,calc(100vw-24px))] overflow-y-auto thin-scroll">
          <h4>引用节点 — 点一下加入，发送时一起带上</h4>
          {doc.nodes
            .filter((n) => n.type === "image")
            .flatMap((n) => refsForNode(n).map((ref) => ({ node: n, ref })))
            .map(({ node: n, ref }) => {
              const on = composerRefs.some((r) => r.assetId === ref.assetId);
              return (
                <button
                  key={ref.assetId}
                  type="button"
                  aria-label={`${on ? "取消引用" : "引用"} ${ref.label} ${n.title}`}
                  className={`item ${on ? "on" : ""}`}
                  onClick={() =>
                    setComposerRefs((refs) =>
                      on
                        ? refs.filter((r) => r.assetId !== ref.assetId)
                        : [...refs, ref],
                    )
                  }
                >
                  <span className="ref">{ref.label}</span>
                  <RefThumb assetId={ref.assetId} thumbUrl={thumbByAssetId.get(ref.assetId)} alt={n.title} className="h-8 w-8 shrink-0 rounded-md object-cover" />
                  <span className="min-w-0 flex-1 truncate">{n.title}</span>
                  <span className="sub">图片</span>
                </button>
              );
            })}
          {doc.nodes.filter((n) => n.type === "image" && n.assetId && n.url).length === 0 && (
            <div className="px-2.5 py-2 text-[13px] text-[#6d7078]">画布上还没有可以引用的图 / 视频 / 文本节点</div>
          )}
          <button
            type="button"
            className="item"
            onClick={() => {
              setRefPicker(false);
              refFileInputRef.current?.click();
            }}
          >
            上传参考图
          </button>
        </div>
      )}

      {/* 尺寸信息：点底部状态条打开，图片 / 视频 / 文本的比例、清晰度、
          数量、时长都在这里改，不再收进「/」菜单 */}
      {genSettingsOpen && (
        <div className="wx-pop absolute bottom-full left-0 z-30 mb-2 max-h-[70vh] w-[min(320px,100%)] overflow-y-auto thin-scroll">
          <h4>
            {genMode === "video" ? "视频尺寸" : genMode === "text" ? "文本设置" : "图片尺寸"} · {modelLabel}
          </h4>
          <div className="mb-2 flex gap-1.5 px-1">
            {(
              [
                ["image", "图片"],
                ["video", "视频"],
                ["text", "文本"],
              ] as [GenMode, string][]
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                aria-label={`${label}生成模式`}
                aria-pressed={genMode === mode}
                className={chipCls(genMode === mode)}
                onClick={() => setGenMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
            {genMode === "image" && (
              <>
                <select aria-label="图片比例" className={selectCls} value={ratio} onChange={(e) => setRatio(e.target.value)}>
                  {["跟随底图", "原图尺寸", "9:16", "3:4", "4:3", "1:1", "16:9", "3:2"].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
                <select
                  aria-label="图片清晰度"
                  className={`${selectCls} disabled:opacity-40`}
                  value={clarity}
                  disabled={ratio === "原图尺寸"}
                  title={ratio === "原图尺寸" ? "原图尺寸时清晰度不生效，输出与内嵌图片原始像素一致" : undefined}
                  onChange={(e) => setClarity(e.target.value)}
                >
                  {["1.5K", "2K", "1K"].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
                <select aria-label="生成数量" className={selectCls} value={count} onChange={(e) => setCount(Number(e.target.value))}>
                  {[1, 2, 3, 4].map((r) => (
                    <option key={r} value={r}>{r}张</option>
                  ))}
                </select>
                <select aria-label="背景" className={selectCls} value={background} onChange={(e) => setBackground(e.target.value)}>
                  {["自动", "透明背景", "纯白背景"].map((r) => (
                    <option key={r} value={r}>背景{r}</option>
                  ))}
                </select>
              </>
            )}
            {genMode === "video" && (
              <>
                <select aria-label="视频比例" className={selectCls} value={videoRatio} onChange={(e) => setVideoRatio(e.target.value)}>
                  {["跟随底图", "原图尺寸", "9:16", "3:4", "4:3", "1:1", "16:9", "3:2"].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
                <select
                  aria-label="视频清晰度"
                  className={`${selectCls} disabled:opacity-40`}
                  value={videoClarity}
                  disabled={videoRatio === "跟随底图" || videoRatio === "原图尺寸"}
                  title={
                    videoRatio === "跟随底图"
                      ? "跟随底图时清晰度不生效，输出与底图尺寸一致"
                      : videoRatio === "原图尺寸"
                        ? "原图尺寸时清晰度不生效，输出与内嵌图片原始像素一致"
                        : undefined
                  }
                  onChange={(e) => setVideoClarity(e.target.value)}
                >
                  {["720P", "1080P"].map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
                <select aria-label="视频数量" className={selectCls} value={count} onChange={(e) => setCount(Number(e.target.value))}>
                  {[1, 2, 3, 4].map((r) => (
                    <option key={r} value={r}>{r}条</option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label="全能参考开关"
                  aria-pressed={omniRef}
                  className={chipCls(omniRef)}
                  onClick={() => setOmniRef((v) => !v)}
                >
                  全能参考
                </button>
                <label className="flex items-center gap-1 text-[13px] text-[#c9ccd2]">
                  时长
                  <input
                    aria-label="视频时长秒"
                    type="range"
                    min={4}
                    max={15}
                    step={1}
                    value={durationSecs}
                    onChange={(e) => setDurationSecs(Number(e.target.value))}
                    className="w-20 accent-[#6cb8dc]"
                  />
                  {durationSecs}s
                </label>
              </>
            )}
            {genMode === "text" && (
              <select aria-label="文案类型" className={selectCls} value={copyType} onChange={(e) => setCopyType(e.target.value)}>
                {["小红书文案", "商品标题", "详情页文案", "短视频脚本", "自由写作"].map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            )}
          </div>
          {genMode === "image" && ratio === "原图尺寸" && (
            <p className="px-1 pb-1 text-[12.5px] leading-relaxed text-[#a2a6ae]">
              原图尺寸 = 底图里内嵌图片本身的原始像素（如截图里的那张照片），不是整张截图的尺寸；输出不放大不缩小，清晰度不生效。生成时先选中截图节点或用 @ 引用它。
            </p>
          )}
          {genMode === "video" && videoRatio === "跟随底图" && (
            <p className="px-1 pb-1 text-[12.5px] leading-relaxed text-[#a2a6ae]">
              跟随底图 = 视频按底图（整张图 A）的尺寸/比例出，清晰度不生效。生成时先选中底图节点或用 @ 引用它，没引用底图会被拦下。
            </p>
          )}
          {genMode === "video" && videoRatio === "原图尺寸" && (
            <p className="px-1 pb-1 text-[12.5px] leading-relaxed text-[#a2a6ae]">
              原图尺寸 = 视频按底图里内嵌图片本身（图片 B，如截图里的那张照片）的原始像素/比例出，不是整张截图的尺寸；不放大不缩小，清晰度不生效。生成时先选中截图节点或用 @ 引用它，没引用底图会被拦下。
            </p>
          )}
        </div>
      )}

      {/* / 技能（Wxhb #skillMenu，只放技能，尺寸信息点状态条改） */}
      {skillMenu && (
        <div className="wx-pop absolute bottom-full left-0 z-30 mb-2 max-h-[70vh] w-[min(320px,100%)] overflow-y-auto thin-scroll">
          <h4>技能</h4>
          {["换装搭配", "短视频脚本", "选品分析", "口播文案", "分镜故事板"].map((name) => (
            <button
              key={name}
              type="button"
              aria-label={`技能 ${name}`}
              aria-pressed={skill === name}
              className={`item ${skill === name ? "on" : ""}`}
              onClick={() => {
                setSkill(skill === name ? null : name);
                if (name === "换装搭配") setGenMode("image");
                else setGenMode("text");
                setSkillMenu(false);
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}

      {/* 底部行（Wxhb .comp-row） */}
      <div className="wx-comp-row">
        <button
          type="button"
          aria-label="上传参考图"
          title="上传图片 / 视频 / 音频到画布"
          className="cbtn"
          onClick={() => refFileInputRef.current?.click()}
        >
          <Icon name="attach" size={19} />
        </button>
        <button
          type="button"
          data-popup-trigger="skill"
          aria-label="选择技能"
          title="选择技能"
          className={`cbtn ${skillMenu ? "on" : ""}`}
          onClick={() => {
            setSkillMenu((v) => !v);
            setRefPicker(false);
            setGenSettingsOpen(false);
          }}
        >
          <span style={{ fontSize: 17, fontWeight: 600 }}>/</span>
        </button>
        <button
          type="button"
          data-popup-trigger="ref"
          aria-label="引用画布节点"
          title="引用画布节点（@图1 这样）"
          className={`cbtn ${refPicker ? "on" : ""}`}
          onClick={() => {
            setRefPicker((v) => !v);
            setSkillMenu(false);
            setGenSettingsOpen(false);
          }}
        >
          <Icon name="at" size={19} />
        </button>
        <button
          type="button"
          data-popup-trigger="gen"
          className={`wx-gen-status ${genSettingsOpen ? "on" : ""}`}
          aria-label={`更换${genMode === "video" ? "视频尺寸信息" : genMode === "text" ? "文本设置" : "图片尺寸信息"}，当前：${genStatusParts.join(" ")}`}
          aria-expanded={genSettingsOpen}
          title="点开更换图片 / 视频尺寸信息"
          onClick={() => {
            setGenSettingsOpen((v) => !v);
            setSkillMenu(false);
            setRefPicker(false);
          }}
        >
          {genStatusParts.map((part, i) => (
            <span key={i} className={i === 0 ? "mode" : undefined}>
              {part}
            </span>
          ))}
          <span className="chev" aria-hidden="true">▾</span>
        </button>
        <div className="wx-comp-hint">Enter 发送 · Shift+Enter 换行</div>
        <button
          type="button"
          aria-label="开始生成"
          disabled={generating && !cancelledActiveGen}
          onClick={() => void runGenerate()}
          className="wx-send"
        >
          <Icon name="send" size={16} />
          {generating && !cancelledActiveGen ? "生成中…" : "发送"}
        </button>
      </div>

      {/* 右下角拖动改尺寸 */}
      <div
        aria-hidden="true"
        className="absolute bottom-0 right-0 h-5 w-5 cursor-nwse-resize touch-none"
        onPointerDown={(e) => {
          e.stopPropagation();
          dragRef.current = {
            kind: "composer-resize",
            startX: e.clientX,
            startY: e.clientY,
            startW: composerSize.w,
            startH: composerSize.h,
          };
        }}
        onDoubleClick={() => setComposerSize({ w: 860, h: 176 })}
      />
    </div>
  );

  // 横向宽版：至少 640 宽（小屏则占满可用宽度），内容横向排布
  const composerW = Math.min(Math.max(composerSize.w, 640), winSize.w - 16);
  const composerStyle = (): React.CSSProperties => ({ width: composerW });

  // ---------- 侧边面板 ----------
  const panelTitle: Record<string, string> = {
    timeline: "时间线",
    subject: "主体",
    wardrobe: "角色造型室",
    directorBox: "导演工具箱",
    directorStage: "导演台",
    layers: "图层编辑",
    assets: "资产库",
    detail: "节点详情",
    trash: "回收站",
  };

  const presetPanel = (
    groups: { group: string; options: string[] }[],
    value: Record<string, string>,
    setValue: (v: Record<string, string>) => void,
    hint: string,
  ) => (
    <div className="space-y-4">
      <p className="text-[13px] leading-relaxed text-[#a2a6ae]">{hint}</p>
      {groups.map(({ group, options }) => (
        <div key={group}>
          <div className="mb-1.5 text-sm font-medium">{group}</div>
          <div className="flex flex-wrap gap-1.5">
            {options.map((opt) => (
              <button
                key={opt}
                type="button"
                aria-label={`${group} ${opt}`}
                aria-pressed={value[group] === opt}
                className={chipCls(value[group] === opt)}
                onClick={() =>
                  setValue({ ...value, [group]: value[group] === opt ? "" : opt })
                }
              >
                {opt}
              </button>
            ))}
          </div>
        </div>
      ))}
      {Object.values(value).some(Boolean) && (
        <button
          type="button"
          className="text-[13px] text-[#6cb8dc]"
          onClick={() => setValue({})}
        >
          清空全部预设
        </button>
      )}
    </div>
  );


  // 导演工具箱外观数据（与 Wxhb 同一套 hero / 色块 / 说明）
  const DIRECTOR_UI: Record<string, { heading: string; sub: string; hero: string; visuals: Record<string, { desc: string; swatch?: string; colors?: string[] }> }> = {
    "相机": {
      heading: "选择相机预设", sub: "赋予图片/视频独特的相机质感",
      hero: "radial-gradient(circle at 30% 20%, #3a3f4a 0%, #17181c 62%)",
      visuals: {
        "电影机": { desc: "电影级动态范围，浅景深", swatch: "linear-gradient(135deg,#4b5563,#111827)" },
        "单反": { desc: "细节锐利，色彩真实", swatch: "linear-gradient(135deg,#64748b,#1e293b)" },
        "胶片机": { desc: "35mm 胶片颗粒，柔和色调", swatch: "linear-gradient(135deg,#b08968,#3f2d20)" },
        "手机拍摄": { desc: "生活感强，真实随手拍", swatch: "linear-gradient(135deg,#38bdf8,#0c4a6e)" },
        "长焦": { desc: "85mm 长焦，背景虚化", swatch: "linear-gradient(135deg,#a78bfa,#312e81)" },
        "广角": { desc: "24mm 广角，空间纵深", swatch: "linear-gradient(135deg,#34d399,#064e3b)" },
        "微距": { desc: "微距特写，纹理放大", swatch: "linear-gradient(135deg,#fbbf24,#78350f)" },
        "复古镜头": { desc: "柔焦眩光，老镜头味", swatch: "linear-gradient(135deg,#e7cba9,#57534e)" },
      },
    },
    "配色": {
      heading: "设置配色", sub: "用色彩营造氛围",
      hero: "linear-gradient(120deg,#a8c5d6 0%,#5b7a99 45%,#2b2118 100%)",
      visuals: {
        "冷调": { desc: "冷蓝灰，清冷高级", colors: ["#a8c5d6", "#e8ecec", "#5b7a99", "#8fa8b8", "#5b6b7a", "#1f2a36"] },
        "暖调": { desc: "暖橙黄，温馨亲和", colors: ["#f6d8a8", "#f2b879", "#d98e4a", "#a85f2a", "#7a4322", "#3a2415"] },
        "复古胶片": { desc: "褪色胶片，怀旧颗粒", colors: ["#d9c7a7", "#b5a642", "#7d8471", "#5c6650", "#8a5a44", "#2e2a26"] },
        "黑白": { desc: "黑白灰阶，经典耐看", colors: ["#f5f5f5", "#d4d4d4", "#a3a3a3", "#737373", "#404040", "#0a0a0a"] },
        "高饱和": { desc: "鲜艳跳脱，抓眼球", colors: ["#ff5a5f", "#ffb400", "#3ec1d3", "#2e933c", "#7b2ff7", "#14151a"] },
        "低饱和": { desc: "柔和克制，不抢戏", colors: ["#d8d3c8", "#b8b2a7", "#9a958a", "#7c766b", "#57534a", "#2b2925"] },
        "青橙调": { desc: "电影常用青橙对比", colors: ["#7fd1c8", "#2a9d8f", "#17616b", "#f4a261", "#e76f51", "#1d2129"] },
        "莫兰迪": { desc: "灰调柔和，气质安静", colors: ["#cbb9a8", "#a8b5a0", "#93a5b1", "#b08968", "#6f7d7a", "#3c3a38"] },
      },
    },
    "风格": {
      heading: "选择视觉风格", sub: "从影视到动作，多种风格任你选择",
      hero: "linear-gradient(135deg,#f0abfc 0%,#6366f1 55%,#0f172a 100%)",
      visuals: {
        "电影感": { desc: "宽画幅光影，故事感", swatch: "linear-gradient(135deg,#1e293b,#b45309)" },
        "动漫": { desc: "日系动画，线条干净", swatch: "linear-gradient(135deg,#f9a8d4,#818cf8)" },
        "日系清新": { desc: "明亮通透，空气感", swatch: "linear-gradient(135deg,#bae6fd,#fef9c3)" },
        "赛博朋克": { desc: "霓虹夜色，未来感", swatch: "linear-gradient(135deg,#22d3ee,#e879f9 60%,#1e1b4b)" },
        "复古港风": { desc: "90 年代港片氛围", swatch: "linear-gradient(135deg,#dc2626,#f59e0b 55%,#134e4a)" },
        "极简": { desc: "大量留白，干净利落", swatch: "linear-gradient(135deg,#f8fafc,#cbd5e1)" },
        "时尚大片": { desc: "杂志级造型和光影", swatch: "linear-gradient(135deg,#18181b,#f5f5f4 130%)" },
        "纪实": { desc: "真实自然，不摆拍", swatch: "linear-gradient(135deg,#78716c,#292524)" },
      },
    },
    "运镜": {
      heading: "设置镜头运动", sub: "打造自然、生动的镜头运动（主要用于视频）",
      hero: "linear-gradient(120deg,#0f172a 0%,#334155 55%,#f59e0b 130%)",
      visuals: {
        "推镜": { desc: "镜头缓缓推近主体", swatch: "linear-gradient(135deg,#0ea5e9,#082f49)" },
        "拉镜": { desc: "镜头后拉展示全景", swatch: "linear-gradient(135deg,#38bdf8,#164e63)" },
        "环绕": { desc: "围绕主体旋转拍摄", swatch: "linear-gradient(135deg,#a78bfa,#4c1d95)" },
        "跟随": { desc: "镜头跟着主体移动", swatch: "linear-gradient(135deg,#34d399,#064e3b)" },
        "摇镜": { desc: "机位不动，左右摇动", swatch: "linear-gradient(135deg,#fbbf24,#78350f)" },
        "升降": { desc: "镜头上升或下降", swatch: "linear-gradient(135deg,#f472b6,#831843)" },
        "手持跟拍": { desc: "轻微晃动，临场感", swatch: "linear-gradient(135deg,#fb923c,#7c2d12)" },
        "固定机位": { desc: "机位不动，主体表演", swatch: "linear-gradient(135deg,#94a3b8,#1e293b)" },
      },
    },
  };

  const renderDirectorDrawer = () => {
    const cat = DIRECTOR_BOX.find((g) => g.group === directorCat) ?? DIRECTOR_BOX[0];
    if (!cat) return null;
    const ui = DIRECTOR_UI[cat.group];
    const chosen = DIRECTOR_BOX.filter((g) => directorBox[g.group]).map(
      (g) => `${g.group}：${directorBox[g.group]}`,
    );
    return (
      <div data-ui className="absolute inset-0 z-[90]" onPointerDown={(e) => e.stopPropagation()}>
        <div className="absolute inset-0 bg-black/45" onClick={() => setPanel(null)} />
        <aside className="wx-director-panel" aria-label="导演工具箱">
          <div className="wx-dir-cats">
            <h3>导演工具箱</h3>
            {DIRECTOR_BOX.map((g) => (
              <button
                key={g.group}
                type="button"
                aria-label={`导演工具箱 ${g.group}`}
                className={directorCat === g.group ? "on" : ""}
                onClick={() => setDirectorCat(g.group)}
              >
                {g.group}
                {directorBox[g.group] ? <span className="cnt">已选</span> : null}
              </button>
            ))}
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="wx-dir-main thin-scroll">
              <div className="hero" style={{ background: ui?.hero }} />
              <h3>{ui?.heading}</h3>
              <div className="sub">{ui?.sub}。选好的预设会写进发送的提示词里。</div>
              <div className="wx-preset-grid">
                <button
                  type="button"
                  aria-label={`${cat.group} 不使用`}
                  aria-pressed={!directorBox[cat.group]}
                  className={`wx-preset ${!directorBox[cat.group] ? "on" : ""}`}
                  onClick={() => setDirectorBox({ ...directorBox, [cat.group]: "" })}
                >
                  <span className="sw" style={{ background: "#2c2f36" }} />
                  <span className="nm">不使用</span>
                  <span className="ds">不带这个预设</span>
                </button>
                {cat.options.map((opt) => {
                  const v = ui?.visuals[opt];
                  const on = directorBox[cat.group] === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      aria-label={`${cat.group} ${opt}`}
                      aria-pressed={on}
                      className={`wx-preset ${on ? "on" : ""}`}
                      onClick={() =>
                        setDirectorBox({ ...directorBox, [cat.group]: on ? "" : opt })
                      }
                    >
                      {v?.colors ? (
                        <span className="dots">
                          {v.colors.map((c) => (
                            <i key={c} style={{ background: c }} />
                          ))}
                        </span>
                      ) : (
                        <span className="sw" style={{ background: v?.swatch ?? "#2c2f36" }} />
                      )}
                      <span className="nm">{opt}</span>
                      <span className="ds">{v?.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="wx-dir-foot">
              <div className="sum">
                {chosen.length ? `当前预设：${chosen.join("；")}` : "还没选预设"}
              </div>
              <button type="button" className="wx-tbtn" onClick={() => setDirectorBox({})}>
                全部清除
              </button>
              <button type="button" className="wx-tbtn primary" onClick={() => setPanel(null)}>
                完成
              </button>
            </div>
          </div>
        </aside>
      </div>
    );
  };

  const renderPanel = () => {
    if (!panel) return null;
    if (panel === "directorBox") return renderDirectorDrawer();
    const detailNode = detailNodeId
      ? doc.nodes.find((n) => n.id === detailNodeId) ?? null
      : null;
    const timelineNodes = doc.nodes.filter(
      (n) => (n.type === "video" || n.type === "audio") && n.url,
    );
    const imageNodes = doc.nodes.filter((n) => n.type === "image" && n.assetId && n.url);
    const effectivePanelW = Math.min(panelWidth, Math.floor(winSize.w * 0.94));
    return (
      <aside
        data-ui
        className={`absolute bottom-0 right-0 top-0 z-[80] flex flex-col border-l bg-[#17181c] shadow-[-18px_0_44px_rgba(0,0,0,0.5)] ${
          panelDragging ? "border-[#6cb8dc]" : "border-[#26282e]"
        }`}
        style={{ width: effectivePanelW }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {/* 左边缘拖动把手：往左拉宽面板，图片跟着放大看细节；双击恢复默认宽 */}
        <div
          role="separator"
          aria-label="拖动调整面板宽度"
          aria-orientation="vertical"
          tabIndex={0}
          title="拖动调整宽度，双击恢复默认"
          className="group absolute -left-[7px] top-0 z-10 flex h-full w-[14px] cursor-ew-resize touch-none items-center justify-center outline-none"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragRef.current = {
              kind: "panel-resize",
              startX: e.clientX,
              startW: effectivePanelW,
            };
            setPanelDragging(true);
            document.body.style.cursor = "ew-resize";
            document.body.style.userSelect = "none";
          }}
          onDoubleClick={() => setPanelWidth(330)}
          onKeyDown={(e) => {
            const maxW = Math.max(300, Math.min(1400, window.innerWidth - 24));
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              setPanelWidth((w) => Math.min(maxW, w + 24));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              setPanelWidth((w) => Math.max(260, w - 24));
            }
          }}
        >
          <span
            className={`h-14 w-[5px] rounded-full transition-colors ${
              panelDragging ? "bg-[#6cb8dc]" : "bg-[#3a3d45] group-hover:bg-[#6cb8dc]"
            }`}
          />
        </div>
        <div className="flex items-center justify-between px-4 py-3">
          <h2 className="text-[15px] font-medium">{panelTitle[panel]}</h2>
          <button
            type="button"
            aria-label="关闭面板"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-lg text-[#c9ccd2] hover:bg-[#2b2e35]"
            onClick={() => setPanel(null)}
          >
            ×
          </button>
        </div>
        {/* 详情面板上下滚动（2026-12-13 规则）：面板拉宽后图片很高，
            滚轮、触摸上滑、按住图片往上拉都能滚动看完整图片和
            下方内容；滚动条常驻可见，不让内容藏在面板外面。 */}
        <div
          data-panel-scroll
          aria-label="面板内容，可上下滚动"
          className="wx-panel-scroll min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-4 pb-10"
          onPointerDown={(e) => {
            // 只接管按住图片的鼠标/笔拖动；按钮、输入框、视频控件照常。
            // 缩略图本身就在按钮里：不能把它的 pointerdown 抢去拖动
            // 滚动，否则桌面端点第二张缩略图永远切不过去。
            if (e.pointerType === "touch") return;
            const target = e.target as HTMLElement;
            if (target.closest("button, a, input, textarea, select, [data-ui]")) return;
            if (!target.closest("img")) return;
            panelScrollDragRef.current = {
              pointerId: e.pointerId,
              startY: e.clientY,
              startScrollTop: e.currentTarget.scrollTop,
            };
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
          }}
          onPointerMove={(e) => {
            const drag = panelScrollDragRef.current;
            if (!drag || drag.pointerId !== e.pointerId) return;
            e.currentTarget.scrollTop =
              drag.startScrollTop - (e.clientY - drag.startY);
          }}
          onPointerUp={(e) => {
            if (panelScrollDragRef.current?.pointerId === e.pointerId) {
              panelScrollDragRef.current = null;
            }
          }}
          onPointerCancel={() => {
            panelScrollDragRef.current = null;
          }}
        >
          {panel === "directorStage" &&
            presetPanel(
              DIRECTOR_STAGE,
              directorStage,
              setDirectorStage,
              "景别、角度、焦段会拼进生成提示词，每组单选，再点一次取消。",
            )}

          {panel === "layers" && (
            <div className="space-y-1">
              {[...doc.nodes].reverse().map((n) => (
                <div
                  key={n.id}
                  className={`flex items-center gap-2 rounded-lg px-2 py-1.5 ${
                    selection.includes(n.id) ? "bg-[#6cb8dc]/15" : "bg-[#22242a]"
                  }`}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-sm"
                    onClick={() => setSelection([n.id])}
                  >
                    <span className="mr-1.5 text-[#6d7078]">{NODE_LABEL[n.type]}</span>
                    {n.title}
                  </button>
                  <button
                    type="button"
                    aria-label={`${n.hidden ? "显示" : "隐藏"} ${n.title}`}
                    className="px-1 text-sm text-[#c9ccd2]"
                    onClick={() => patchNode(n.id, { hidden: !n.hidden })}
                  >
                    {n.hidden ? "○" : "●"}
                  </button>
                  <button
                    type="button"
                    aria-label={`${n.locked ? "解锁" : "锁定"} ${n.title}`}
                    className="px-1 text-sm text-[#c9ccd2]"
                    onClick={() => patchNode(n.id, { locked: !n.locked })}
                  >
                    {n.locked ? "🔒" : "🔓"}
                  </button>
                  <button
                    type="button"
                    aria-label={`上移图层 ${n.title}`}
                    className="px-1 text-sm text-[#c9ccd2]"
                    onClick={() =>
                      setDoc((d) => {
                        const idx = d.nodes.findIndex((x) => x.id === n.id);
                        if (idx < 0 || idx >= d.nodes.length - 1) return d;
                        const nodes = [...d.nodes];
                        const [item] = nodes.splice(idx, 1);
                        if (item) nodes.splice(idx + 1, 0, item);
                        return { ...d, nodes };
                      })
                    }
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`下移图层 ${n.title}`}
                    className="px-1 text-sm text-[#c9ccd2]"
                    onClick={() =>
                      setDoc((d) => {
                        const idx = d.nodes.findIndex((x) => x.id === n.id);
                        if (idx <= 0) return d;
                        const nodes = [...d.nodes];
                        const [item] = nodes.splice(idx, 1);
                        if (item) nodes.splice(idx - 1, 0, item);
                        return { ...d, nodes };
                      })
                    }
                  >
                    ↓
                  </button>
                </div>
              ))}
              {doc.nodes.length === 0 && <p className="text-sm text-[#6d7078]">画布上还没有节点</p>}
            </div>
          )}

          {panel === "assets" && (
            <div>
              <p className="mb-2 text-[13px] leading-relaxed text-[#a2a6ae]">
                只显示画布正在用的素材（{assets.length} 个），不在画布上的在回收站里。点一下放进画布，也可以拖到画布上。
              </p>
              <div className="grid grid-cols-3 gap-2">
                {assets.map((a) => (
                  <div key={a.id} className="group relative">
                    <button
                      type="button"
                      aria-label={`把资产 ${a.name} 放进画布`}
                      draggable
                      onDragStart={(e) =>
                        e.dataTransfer.setData("application/x-canvas-asset", a.id)
                      }
                      className="block w-full"
                      onClick={() => {
                        const frame = a.kind === "audio" ? { w: 280, h: 80 } : frameFor(a.width, a.height, 340);
                        const center = viewCenterWorld();
                        const node: CanvasNode = {
                          id: uid("node"),
                          type: a.kind,
                          x: center.x - frame.w / 2,
                          y: center.y - frame.h / 2,
                          w: frame.w,
                          h: frame.h + 30,
                          title: a.name,
                          assetId: a.id,
                          url: a.url,
                          contentType: a.contentType,
                          mediaW: a.width,
                          mediaH: a.height,
                          duration: a.duration,
                        };
                        setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
                        setSelection([node.id]);
                      }}
                    >
                      {a.kind === "image" ? (
                        <RefThumb assetId={a.id} thumbUrl={a.thumbUrl || undefined} alt={a.name} className="h-20 w-full rounded-lg object-cover" />
                      ) : a.kind === "video" ? (
                        <VideoCoverThumb url={a.url} thumbUrl={a.thumbUrl || undefined} duration={a.duration} className="h-20 w-full rounded-lg object-cover" />
                      ) : (
                        <div className="flex h-20 items-center justify-center rounded-lg bg-[#22242a] text-2xl">♪</div>
                      )}
                      <span className="mt-0.5 block truncate text-left text-[11px] text-[#a2a6ae]">{a.name}</span>
                    </button>
                  </div>
                ))}
              </div>
              {assets.length === 0 && (
                <p className="text-sm leading-relaxed text-[#6d7078]">
                  画布上还没有素材，上传或生成后会出现在这里；不在画布上的旧素材在回收站里。
                </p>
              )}
            </div>
          )}

          {panel === "subject" && (
            <div className="space-y-3">
              <p className="text-[13px] leading-relaxed text-[#a2a6ae]">
                把常用的人物 / 商品图存成主体，之后一键放回画布当参考图。
              </p>
              <button
                type="button"
                className="w-full rounded-xl bg-[#2b2e35] py-2.5 text-sm"
                onClick={() => {
                  const n = selectedNode;
                  if (!n || n.type !== "image" || !n.assetId || !n.url) {
                    toast("先在画布上选中一个有图片的节点", "warn");
                    return;
                  }
                  setDoc((d) => ({
                    ...d,
                    subjects: [
                      ...d.subjects,
                      {
                        id: uid("subject"),
                        name: n.title,
                        assetId: n.assetId ?? "",
                        url: n.url ?? "",
                        mediaW: n.mediaW ?? 0,
                        mediaH: n.mediaH ?? 0,
                      },
                    ],
                  }));
                  toast(`已把「${n.title}」存为主体`);
                }}
              >
                把选中图片存为主体
              </button>
              <div className="grid grid-cols-3 gap-2">
                {doc.subjects.map((s) => (
                  <div key={s.id} className="group relative">
                    <button
                      type="button"
                      aria-label={`放入主体 ${s.name}`}
                      className="block w-full"
                      onClick={() => {
                        const frame = frameFor(s.mediaW, s.mediaH, 320);
                        const center = viewCenterWorld();
                        const node: CanvasNode = {
                          id: uid("node"),
                          type: "image",
                          x: center.x - frame.w / 2,
                          y: center.y - frame.h / 2,
                          w: frame.w,
                          h: frame.h + 30,
                          title: s.name,
                          assetId: s.assetId,
                          url: s.url,
                          mediaW: s.mediaW,
                          mediaH: s.mediaH,
                        };
                        setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
                        setSelection([node.id]);
                      }}
                    >
                      <img src={s.url} alt={s.name} className="h-20 w-full rounded-lg object-cover" />
                      <span className="mt-0.5 block truncate text-left text-[11px] text-[#a2a6ae]">{s.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除主体 ${s.name}`}
                      className="absolute right-1 top-1 hidden h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white group-hover:flex"
                      onClick={() =>
                        setDoc((d) => ({
                          ...d,
                          subjects: d.subjects.filter((x) => x.id !== s.id),
                        }))
                      }
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              {doc.subjects.length === 0 && <p className="text-sm text-[#6d7078]">还没有主体</p>}
            </div>
          )}

          {panel === "wardrobe" && (
            <div className="space-y-3">
              <p className="text-[13px] leading-relaxed text-[#a2a6ae]">
                选好底图和要换的衣服，一键生成换装结果，服装死保原款。
              </p>
              {["底图", "上衣", "下装", "鞋子", "配饰"].map((slot) => (
                <label key={slot} className="block">
                  <span className="mb-1 block text-sm">{slot}</span>
                  <select
                    aria-label={`造型室${slot}`}
                    className={`${selectCls} w-full py-2`}
                    value={wardrobe[slot] ?? ""}
                    onChange={(e) => setWardrobe({ ...wardrobe, [slot]: e.target.value })}
                  >
                    <option value="">不选</option>
                    {imageNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {refLabelFor(n)}·{n.title}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <button
                type="button"
                className="w-full rounded-xl bg-[#4d7186] hover:bg-[#5a829a] py-2.5 text-sm font-medium text-white"
                onClick={() => {
                  const picks = ["底图", "上衣", "下装", "鞋子", "配饰"]
                    .map((slot) => ({ slot, node: doc.nodes.find((n) => n.id === wardrobe[slot]) }))
                    .filter((p): p is { slot: string; node: CanvasNode } => Boolean(p.node?.assetId));
                  if (!picks.some((p) => p.slot === "底图")) {
                    toast("先选一张模特底图", "warn");
                    return;
                  }
                  if (picks.length < 2) {
                    toast("再选至少一件要换的衣服", "warn");
                    return;
                  }
                  const base = picks.find((p) => p.slot === "底图")?.node;
                  const center = viewCenterWorld();
                  const result: CanvasNode = {
                    id: uid("node"),
                    type: "image",
                    x: center.x + 180,
                    y: center.y - 180,
                    w: 280,
                    h: 350,
                    title: "换装结果",
                  };
                  setDoc((d) => ({
                    ...d,
                    nodes: [...d.nodes, result],
                    edges: [
                      ...d.edges,
                      ...picks.map((p) => ({ id: uid("edge"), from: p.node.id, to: result.id })),
                    ],
                  }));
                  setSelection([result.id]);
                  lastSelectionKey.current = result.id;
                  const desc = picks
                    .filter((p) => p.slot !== "底图")
                    .map((p) => `${p.slot}换成@${refLabelFor(p.node)}（${p.node.title}）`)
                    .join("，");
                  const prompt = `把@${base ? refLabelFor(base) : "图1"}模特底图上的人物${desc}，人物、姿势、背景、光线保持原样，只换服装，服装的款式、颜色、图案、版型死保原款。`;
                  setPromptWithChips(prompt, true);
                  setPanel(null);
                  void runGenerate({
                    prompt,
                    mode: "image",
                    targetNode: result,
                    extraRefs: picks.map((p) => ({
                      assetId: p.node.assetId ?? "",
                      url: p.node.url ?? "",
                      label: refLabelFor(p.node),
                    })),
                  });
                }}
              >
                生成换装
              </button>
            </div>
          )}

          {panel === "timeline" && (
            <div className="space-y-3">
              {timelineNodes.length === 0 ? (
                <p className="text-sm text-[#6d7078]">画布上还没有视频 / 音频节点</p>
              ) : (
                <>
                  {timelineNodes[timelineIdx]?.type === "video" ? (
                    <video
                      key={timelineNodes[timelineIdx]?.id}
                      src={timelineNodes[timelineIdx]?.url}
                      controls
                      autoPlay
                      playsInline
                      className="w-full rounded-xl bg-black"
                      onEnded={() =>
                        setTimelineIdx((i) => Math.min(i + 1, timelineNodes.length - 1))
                      }
                    />
                  ) : (
                    <audio
                      key={timelineNodes[timelineIdx]?.id}
                      src={timelineNodes[timelineIdx]?.url}
                      controls
                      autoPlay
                      className="w-full"
                      onEnded={() =>
                        setTimelineIdx((i) => Math.min(i + 1, timelineNodes.length - 1))
                      }
                    />
                  )}
                  <div className="space-y-1">
                    {timelineNodes.map((n, i) => (
                      <button
                        key={n.id}
                        type="button"
                        aria-label={`时间线播放 ${n.title}`}
                        className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm ${
                          i === timelineIdx ? "bg-[#6cb8dc]/20" : "bg-[#22242a]"
                        }`}
                        onClick={() => {
                          setTimelineIdx(i);
                          setSelection([n.id]);
                        }}
                      >
                        <span className="truncate">
                          {i + 1}. {n.title}
                        </span>
                        <span className="text-xs text-[#a2a6ae]">
                          {n.duration ? `${n.duration.toFixed(1)}s` : ""}
                        </span>
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-[#6d7078]">按顺序连播，播完自动下一条。</p>
                </>
              )}
            </div>
          )}

          {panel === "trash" && (
            <div className="space-y-4">
              <p className="text-[13px] leading-relaxed text-[#a2a6ae]">
                删除的节点和不在画布上的素材都在这里，资产库只保留画布正在用的。恢复后回到画布；彻底删除后文件一起清掉，不能恢复。
              </p>
              {((doc.trash ?? []).length > 0 ||
                (trashedAssetsQuery.data?.total ?? 0) > 0) &&
                (confirmEmptyTrash ? (
                  <div className="flex items-center gap-2">
                    <span className="flex-1 text-[13px] text-[#ffb4c0]">
                      清空后不能恢复，确定？
                    </span>
                    <button
                      type="button"
                      aria-label="取消清空回收站"
                      className="rounded-full bg-[#2b2e35] px-4 py-1.5 text-[13px]"
                      onClick={() => setConfirmEmptyTrash(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      aria-label="确认清空回收站"
                      className="rounded-full bg-[#4a2430] px-4 py-1.5 text-[13px] text-[#ffb4c0]"
                      onClick={() => void emptyTrash()}
                    >
                      确认清空
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-label="清空回收站"
                    className="rounded-full bg-[#4a2430] px-4 py-1.5 text-[13px] text-[#ffb4c0]"
                    onClick={() => setConfirmEmptyTrash(true)}
                  >
                    清空回收站
                  </button>
                ))}
              {(doc.trash ?? []).length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-sm font-medium">
                    已删除的节点（{(doc.trash ?? []).length} 包）
                  </h3>
                  {(doc.trash ?? []).map((entry) => (
                    <div key={entry.id} className="rounded-xl bg-[#22242a] p-3">
                      <div className="text-sm leading-relaxed">
                        {entry.nodes.map((n) => n.title).join("、")}
                      </div>
                      <div className="mt-0.5 text-xs text-[#6d7078]">
                        {new Date(entry.deletedAt).toLocaleString()} 删除 · {entry.nodes.length} 个节点
                      </div>
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          aria-label={`恢复 ${entry.nodes.map((n) => n.title).join("、")}`}
                          className="rounded-full bg-[#33566b] px-4 py-1.5 text-[13px] text-[#eaf4fa]"
                          onClick={() => restoreTrashEntry(entry.id)}
                        >
                          恢复
                        </button>
                        <button
                          type="button"
                          aria-label={`彻底删除 ${entry.nodes.map((n) => n.title).join("、")}`}
                          className="rounded-full bg-[#4a2430] px-4 py-1.5 text-[13px] text-[#ffb4c0]"
                          onClick={() => purgeTrashEntry(entry.id)}
                        >
                          彻底删除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              <div className="space-y-2">
                <h3 className="text-sm font-medium">
                  不在画布上的素材
                  {trashedAssetsQuery.data
                    ? `（${trashedAssetsQuery.data.total} 个）`
                    : ""}
                </h3>
                {trashedAssetsQuery.isLoading ? (
                  <p className="text-sm text-[#6d7078]">正在整理回收站…</p>
                ) : trashedAssetsQuery.isError ? (
                  <div className="space-y-2">
                    <p className="text-sm leading-relaxed text-[#ffb4c0]">
                      回收站素材没读出来：
                      {trashedAssetsQuery.error instanceof Error
                        ? trashedAssetsQuery.error.message
                        : String(trashedAssetsQuery.error)}
                    </p>
                    <button
                      type="button"
                      aria-label="重新读取回收站素材"
                      className="rounded-full bg-[#2b2e35] px-4 py-1.5 text-[13px]"
                      onClick={() => void trashedAssetsQuery.refetch()}
                    >
                      重新读取
                    </button>
                  </div>
                ) : (trashedAssetsQuery.data?.total ?? 0) === 0 ? (
                  <p className="text-sm text-[#6d7078]">
                    没有不在画布上的素材
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-3 gap-2">
                      {(trashedAssetsQuery.data?.assets ?? []).map((a) => (
                        <div key={a.id}>
                          {a.kind === "image" ? (
                            <RefThumb
                              assetId={a.id}
                              thumbUrl={a.thumbUrl || undefined}
                              alt={a.name}
                              className="h-20 w-full rounded-lg object-cover"
                            />
                          ) : a.kind === "video" ? (
                            <VideoCoverThumb
                              url={a.url}
                              thumbUrl={a.thumbUrl || undefined}
                              duration={a.duration}
                              className="h-20 w-full rounded-lg object-cover"
                            />
                          ) : (
                            <div className="flex h-20 items-center justify-center rounded-lg bg-[#22242a] text-2xl">
                              ♪
                            </div>
                          )}
                          <span className="mt-0.5 block truncate text-[11px] text-[#a2a6ae]">
                            {a.name}
                          </span>
                          <div className="mt-1 flex gap-1">
                            <button
                              type="button"
                              aria-label={`恢复素材 ${a.name} 到画布`}
                              className="flex-1 whitespace-nowrap rounded-full bg-[#33566b] px-1 py-1 text-[11px] text-[#eaf4fa]"
                              onClick={() => restoreTrashedAsset(a)}
                            >
                              恢复
                            </button>
                            <button
                              type="button"
                              aria-label={`彻底删除素材 ${a.name}`}
                              className="flex-1 whitespace-nowrap rounded-full bg-[#4a2430] px-1 py-1 text-[11px] text-[#ffb4c0]"
                              onClick={() => purgeTrashedAsset(a)}
                            >
                              彻底删除
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    {(trashedAssetsQuery.data?.total ?? 0) >
                      (trashedAssetsQuery.data?.assets.length ?? 0) && (
                      <p className="text-[12.5px] text-[#6d7078]">
                        还有{" "}
                        {(trashedAssetsQuery.data?.total ?? 0) -
                          (trashedAssetsQuery.data?.assets.length ?? 0)}{" "}
                        个没显示，清空回收站会一起清掉。
                      </p>
                    )}
                  </>
                )}
              </div>
              {(doc.trash ?? []).length === 0 &&
                trashedAssetsQuery.data?.total === 0 && (
                  <p className="text-sm text-[#6d7078]">回收站是空的</p>
                )}
              {(doc.deletionLog ?? []).length > 0 && (
                <div>
                  <h3 className="mb-1.5 text-sm font-medium">删除记录</h3>
                  <ul className="space-y-1 text-[12.5px] leading-relaxed text-[#a2a6ae]">
                    {(doc.deletionLog ?? []).slice(0, 30).map((log, i) => (
                      <li key={`${log.at}-${i}`}>
                        {new Date(log.at).toLocaleString()} ·{" "}
                        {log.action === "delete" ? "删除" : log.action === "restore" ? "恢复" : "彻底删除"}{" "}
                        {log.titles.join("、")}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {panel === "detail" && detailNode && (
            <DetailPanel
              node={detailNode}
              variantLabels={refsForNode(detailNode).map((r) => r.label)}
              thumbByAssetId={thumbByAssetId}
              onSelectVariant={(index) => switchNodeVariant(detailNode.id, index)}
              draftPrompt={doc.composerDrafts?.[detailNode.id]?.text}
              onDraftChange={(text) => saveComposerDraft(text, detailNode.id)}
              onPatch={(patch) => patchNode(detailNode.id, patch)}
              onGenerate={(prompt, mode, derivative) => {
                setSelection([detailNode.id]);
                void runGenerate({
                  prompt,
                  mode,
                  derivative,
                  targetNode: detailNode,
                  extraRefs:
                    detailNode.assetId && detailNode.url
                      ? [{ assetId: detailNode.assetId, url: detailNode.url, label: refLabelFor(detailNode) }]
                      : [],
                });
              }}
              onReplace={() => replaceInputRef.current?.click()}
              onDuplicate={() => duplicateNodes([detailNode.id])}
              onDelete={() => deleteNodes([detailNode.id])}
            />
          )}
          {panel === "detail" && !detailNode && (
            <p className="text-sm text-[#6d7078]">先选中一个节点，再打开详情</p>
          )}
        </div>
      </aside>
    );
  };

  const tools: { id: string; label: string; sepBefore?: boolean; action: () => void }[] = [
    { id: "text", label: "文本", action: () => createNode("text") },
    { id: "image", label: "图片", action: () => createNode("image") },
    { id: "video", label: "视频", action: () => createNode("video") },
    { id: "audio", label: "音频", action: () => createNode("audio") },
    { id: "timeline", label: "时间线", sepBefore: true, action: () => setPanel(panel === "timeline" ? null : "timeline") },
    { id: "subject", label: "主体", action: () => setPanel(panel === "subject" ? null : "subject") },
    { id: "wardrobe", label: "角色造型室", action: () => setPanel(panel === "wardrobe" ? null : "wardrobe") },
    { id: "model3d", label: "3D 模型", action: () => createNode("model3d") },
    { id: "directorBox", label: "导演工具箱", action: () => setPanel(panel === "directorBox" ? null : "directorBox") },
    { id: "directorStage", label: "导演台", action: () => setPanel(panel === "directorStage" ? null : "directorStage") },
    { id: "layers", label: "图层编辑", action: () => setPanel(panel === "layers" ? null : "layers") },
    { id: "note", label: "便签", action: () => createNode("note") },
    { id: "assets", label: "资产库", action: () => setPanel(panel === "assets" ? null : "assets") },
    { id: "trash", label: "回收站", action: () => setPanel(panel === "trash" ? null : "trash") },
    { id: "upload", label: "上传", sepBefore: true, action: () => fileInputRef.current?.click() },
  ];

  // ---------- 导出 / 导入 / 打包单文件（Wxhb 顶栏） ----------
  const downloadFile = (filename: string, blob: Blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 400);
  };
  const exportCanvas = () => {
    const data = {
      app: "wu-xian-hua-bu",
      version: 1,
      exportedAt: new Date().toISOString(),
      name: canvasName,
      nodes: docRef.current.nodes,
      edges: docRef.current.edges,
      viewport: viewportRef.current,
      subjects: docRef.current.subjects,
      composerDrafts: docRef.current.composerDrafts ?? {},
      trash: docRef.current.trash ?? [],
      deletionLog: docRef.current.deletionLog ?? [],
      purgedAssetIds: docRef.current.purgedAssetIds ?? [],
      replacedAssetIds: docRef.current.replacedAssetIds ?? [],
      mediaPersistenceVersion: docRef.current.mediaPersistenceVersion ?? 1,
      nextRefNo: docRef.current.nextRefNo ?? 1,
    };
    downloadFile(
      `${canvasName || "无限画布"}.canvas.json`,
      new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    );
    toast("画布文件已下载，拷到另一台电脑后用「导入画布」打开它");
  };
  const importCanvasFile = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as Partial<CanvasDoc> & {
        name?: string;
        dismissedRestoreAssetIds?: unknown;
      };
      if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
        throw new Error("不是画布文件");
      }
      const nodes = data.nodes
        .filter(
          (n): n is CanvasNode =>
            Boolean(n) && typeof n.id === "string" && typeof n.type === "string",
        )
        .map(normalizeNodeVariants);
      const ids = new Set(nodes.map((n) => n.id));
      const edges = (data.edges ?? []).filter((e) => ids.has(e.from) && ids.has(e.to));
      const imported = healStaleMentions(
        ensureStableRefNumbers(
          restorePreviousTrashMedia({
            nodes,
            edges,
            viewport: data.viewport ?? { x: 30, y: 16, scale: 0.8 },
            subjects: Array.isArray(data.subjects) ? data.subjects : [],
            composerDrafts: sanitizeDrafts(data.composerDrafts),
            trash: sanitizeTrash(data.trash),
            deletionLog: sanitizeDeletionLog(data.deletionLog),
            purgedAssetIds: sanitizeStringArray(
              data.purgedAssetIds ?? data.dismissedRestoreAssetIds,
            ),
            replacedAssetIds: sanitizeStringArray(data.replacedAssetIds),
            mediaPersistenceVersion:
              typeof data.mediaPersistenceVersion === "number"
                ? data.mediaPersistenceVersion
                : undefined,
            nextRefNo:
              typeof data.nextRefNo === "number" ? data.nextRefNo : undefined,
          }).doc,
        ).doc,
      );
      setDoc(() => imported.doc);
      const importedViewport = sanitizeViewport(data.viewport);
      if (importedViewport) setViewport(importedViewport);
      if (typeof data.name === "string" && data.name) {
        nameRef.current = data.name;
        setCanvasName(data.name);
      }
      setSelection([]);
      // 输入框换成导入画布自己的草稿，不留导入前的内容
      window.setTimeout(() => restoreComposerDraft(), 0);
      toast(`导入成功：${typeof data.name === "string" ? data.name : "画布"}`);
    } catch {
      toast("这个文件打不开，可能不是画布导出文件", "error");
    }
  };
  const packCanvas = async () => {
    toast("正在打包，稍等…");
    try {
      const nodes = await Promise.all(
        docRef.current.nodes.map(async (n) => {
          if (!n.url || n.url.startsWith("data:")) return n;
          try {
            const blob = await (await fetch(n.url)).blob();
            const dataUrl = await new Promise<string>((resolve, reject) => {
              const rd = new FileReader();
              rd.onload = () => resolve(String(rd.result));
              rd.onerror = () => reject(new Error("read"));
              rd.readAsDataURL(blob);
            });
            return { ...n, url: dataUrl };
          } catch {
            return n;
          }
        }),
      );
      const seed = JSON.stringify({
        name: canvasName,
        nodes,
        edges: docRef.current.edges,
        viewport: viewportRef.current,
      }).replace(/</g, "\\u003c");
      const safeTitle = canvasName.replace(/[<>&"]/g, "");
      const packedScript = [
        'var S=' + seed + ';',
        'document.getElementById("bar").textContent=S.name;',
        'var vp=S.viewport||{x:30,y:16,scale:.8};',
        'var world=document.getElementById("world"),cv=document.getElementById("cv");',
        'function apply(){world.style.transform="translate("+vp.x+"px,"+vp.y+"px) scale("+vp.scale+")";cv.style.backgroundPosition=vp.x+"px "+vp.y+"px";cv.style.backgroundSize=(26*vp.scale)+"px "+(26*vp.scale)+"px"}',
        'var byId={};S.nodes.forEach(function(n){byId[n.id]=n});',
        'var svg=document.getElementById("edges");',
        'function pp(n,s){return s==="top"?[n.x+n.w/2,n.y]:s==="bottom"?[n.x+n.w/2,n.y+n.h]:s==="left"?[n.x,n.y+n.h/2]:[n.x+n.w,n.y+n.h/2]}function pn(s){return s==="top"?[0,-1]:s==="bottom"?[0,1]:s==="left"?[-1,0]:[1,0]}S.edges.forEach(function(e){var a=byId[e.from],b=byId[e.to];if(!a||!b)return;var fs=e.fromSide||"right",ts=e.toSide||"left",p1=pp(a,fs),p2=pp(b,ts),n1=pn(fs),n2=pn(ts),d=Math.max(48,Math.min(220,Math.hypot(p2[0]-p1[0],p2[1]-p1[1])/2));var path=document.createElementNS("http://www.w3.org/2000/svg","path");path.setAttribute("d","M "+p1[0]+" "+p1[1]+" C "+(p1[0]+n1[0]*d)+" "+(p1[1]+n1[1]*d)+", "+(p2[0]+n2[0]*d)+" "+(p2[1]+n2[1]*d)+", "+p2[0]+" "+p2[1]);path.setAttribute("fill","none");path.setAttribute("stroke","#565b64");path.setAttribute("stroke-width","1.8");path.setAttribute("marker-end","url(#arr)");svg.appendChild(path);var fl=path.cloneNode();fl.removeAttribute("marker-end");fl.setAttribute("stroke","#6cb8dc");fl.setAttribute("stroke-width","2.2");fl.setAttribute("stroke-dasharray","10 14");fl.setAttribute("stroke-linecap","round");fl.setAttribute("class","flow");svg.appendChild(fl)});',
        'var okUrl=function(u){return typeof u==="string"&&/^(data:image\/|data:video\/|data:audio\/|https:\/\/|blob:)/.test(u)};',
        'var wrap=document.getElementById("nodes");',
        'S.nodes.forEach(function(n){var sec=document.createElement("section");sec.className="node";sec.style.left=n.x+"px";sec.style.top=n.y+"px";sec.style.width=n.w+"px";sec.style.height=n.h+"px";var hd=document.createElement("div");hd.className="hd";hd.textContent=n.title||"";sec.appendChild(hd);var bd=document.createElement("div");bd.className="bd";if(okUrl(n.url)&&n.type==="video"){var v=document.createElement("video");v.controls=true;v.playsInline=true;v.src=n.url;bd.appendChild(v)}else if(okUrl(n.url)&&n.type==="audio"){var au=document.createElement("audio");au.controls=true;au.style.width="92%";au.src=n.url;bd.appendChild(au)}else if(okUrl(n.url)){var im=document.createElement("img");im.alt=n.title||"";im.src=n.url;bd.appendChild(im)}else{bd.textContent=n.text||""}sec.appendChild(bd);wrap.appendChild(sec)});',
        'var drag=null;cv.addEventListener("pointerdown",function(e){drag={x:e.clientX,y:e.clientY,vx:vp.x,vy:vp.y}});',
        'window.addEventListener("pointermove",function(e){if(!drag)return;vp.x=drag.vx+e.clientX-drag.x;vp.y=drag.vy+e.clientY-drag.y;apply()});',
        'window.addEventListener("pointerup",function(){drag=null});',
        'cv.addEventListener("wheel",function(e){e.preventDefault();vp.scale=Math.min(3,Math.max(.08,vp.scale*(e.deltaY<0?1.1:.9)));apply()},{passive:false});',
        'apply();',
      ].join("\n");
      const html =
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        `<title>${safeTitle}</title>` +
        '<style>body{margin:0;background:#0b0c0f;color:#eceef1;font-family:"PingFang SC","Microsoft YaHei",sans-serif;overflow:hidden}' +
        '#bar{height:56px;display:flex;align-items:center;padding:0 14px;background:rgba(16,17,20,.92);border-bottom:1px solid #23252b;font-size:16px;font-weight:600}' +
        '#cv{position:fixed;inset:56px 0 0;background-image:radial-gradient(circle,#26282f 1.2px,transparent 1.35px);cursor:grab}' +
        '.node{position:absolute;background:#24262c;border:1.5px solid #34373f;border-radius:12px;box-shadow:0 6px 22px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}' +
        '.hd{padding:8px 10px 4px;font-size:13px;font-weight:600}' +
        '.bd{flex:1;padding:2px 10px 10px;font-size:13px;line-height:1.55;color:#d6d8dd;white-space:pre-wrap}' +
        '.bd img,.bd video{width:100%;height:100%;object-fit:contain;background:#17181c;border-radius:8px}' +
        '.flow{animation:flow 1.1s linear infinite}@keyframes flow{to{stroke-dashoffset:-24}}@media (prefers-reduced-motion:reduce){.flow{animation:none}}</style></head>' +
        '<body><div id="bar"></div><div id="cv"><div id="world" style="position:absolute;left:0;top:0;transform-origin:0 0">' +
        '<svg id="edges" style="position:absolute;overflow:visible" width="1" height="1"><defs><marker id="arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#6cb8dc"/></marker></defs></svg><div id="nodes"></div></div></div>' +
        `<script>${packedScript}<\/script></body></html>`;
      downloadFile(
        `${canvasName || "无限画布"}-便携版.html`,
        new Blob([html], { type: "text/html" }),
      );
      toast("打包好了：把这个 html 文件拷到另一台电脑，双击就能打开，画布和图片都在里面");
    } catch {
      toast("打包失败，可以改用「导出画布」把画布文件拷过去再导入", "error");
    }
  };
  // 原版安装资料包：全部源码、规则与安装说明，不含当前私人素材、
  // 节点数据、资产和密钥。发给其他 Muse 用户即可原版安装。
  const downloadInstallPackage = async () => {
    toast("正在打包原版安装资料包，稍等…");
    try {
      const res = await api.downloadInstallPackage({});
      const blob = await (await fetch(res.url)).blob();
      downloadFile(res.filename, blob);
      toast(
        `资料包已下载（${res.fileCount} 个文件）：把 ZIP 发给对方的 Muse，按包内安装说明即可原版安装，不含你的私人素材`,
      );
    } catch (e) {
      toast(
        `资料包打包失败：${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    }
  };

  // 连线几何只算这一处：路径和删除键位置共用同一组控制点，
  // 保证删除键永远落在线上（上下等角度连线时曲线会拱出端点直线中点）。
  const edgeCurve = (
    from: CanvasNode,
    to: CanvasNode,
    fromSide: PortSide = "right",
    toSide: PortSide = "left",
  ) => {
    const p1 = portPoint(from, fromSide);
    const p2 = portPoint(to, toSide);
    const n1 = portNormal(fromSide);
    const n2 = portNormal(toSide);
    const d = Math.max(40, Math.min(220, Math.hypot(p2.x - p1.x, p2.y - p1.y) / 2));
    return {
      p1,
      c1: { x: p1.x + n1.x * d, y: p1.y + n1.y * d },
      c2: { x: p2.x + n2.x * d, y: p2.y + n2.y * d },
      p2,
    };
  };

  const edgePath = (
    from: CanvasNode,
    to: CanvasNode,
    fromSide: PortSide = "right",
    toSide: PortSide = "left",
  ) => {
    const { p1, c1, c2, p2 } = edgeCurve(from, to, fromSide, toSide);
    return `M ${p1.x} ${p1.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${p2.x} ${p2.y}`;
  };

  /**
   * 删除键位置：平时放曲线正中间（t=0.5，任何角度都在线上）；
   * 正中间被节点遮住、或落在视野外时，改放到视野内可见线段的中间——
   * 沿曲线采样，挑最长的一段没被节点盖住且在画布视野内的线，
   * 按弧长取它正中间的点，保证删除键压在看得见的线上。
   */
  const edgeDeletePoint = (
    from: CanvasNode,
    to: CanvasNode,
    fromSide: PortSide = "right",
    toSide: PortSide = "left",
  ) => {
    const { p1, c1, c2, p2 } = edgeCurve(from, to, fromSide, toSide);
    const pointAt = (t: number) => {
      const u = 1 - t;
      return {
        x: u * u * u * p1.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p2.x,
        y: u * u * u * p1.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p2.y,
      };
    };
    const mid = pointAt(0.5);
    const cw = containerRef.current?.clientWidth ?? winSize.w;
    const ch = containerRef.current?.clientHeight ?? Math.max(0, winSize.h - 56);
    if (!cw || !ch || viewport.scale <= 0) return mid;
    // 当前视野换算到画布坐标
    const view = {
      x0: -viewport.x / viewport.scale,
      y0: -viewport.y / viewport.scale,
      x1: (cw - viewport.x) / viewport.scale,
      y1: (ch - viewport.y) / viewport.scale,
    };
    const occluders = doc.nodes.filter((n) => !n.hidden);
    // pad：离节点多远才算没被遮住；inset：离视野边缘多远（给删除键留半径）
    const isVisible = (p: { x: number; y: number }, pad: number, inset: number) =>
      p.x >= view.x0 + inset &&
      p.x <= view.x1 - inset &&
      p.y >= view.y0 + inset &&
      p.y <= view.y1 - inset &&
      !occluders.some(
        (n) => p.x > n.x - pad && p.x < n.x + n.w + pad && p.y > n.y - pad && p.y < n.y + n.h + pad,
      );
    const inset = 18 / viewport.scale;
    if (isVisible(mid, 2, inset)) return mid;

    const SAMPLES = 480;
    const pts = Array.from({ length: SAMPLES + 1 }, (_, i) => pointAt(i / SAMPLES));
    // 先要求删除键整个不贴着节点，实在没地方再逐步放宽
    for (const [pad, ins] of [
      [16, inset],
      [6, inset],
      [0, 0],
    ] as const) {
      const runs: { start: number; end: number; length: number }[] = [];
      let runStart = -1;
      let runLength = 0;
      const closeRun = (endIdx: number) => {
        if (runStart >= 0 && runLength > 0) {
          runs.push({ start: runStart, end: endIdx, length: runLength });
        }
        runStart = -1;
        runLength = 0;
      };
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (!p) continue;
        if (!isVisible(p, pad, ins)) {
          closeRun(i - 1);
          continue;
        }
        if (runStart < 0) {
          runStart = i;
          runLength = 0;
          continue;
        }
        const prev = pts[i - 1];
        if (prev) runLength += Math.hypot(p.x - prev.x, p.y - prev.y);
      }
      closeRun(pts.length - 1);
      const best = runs.sort((a, b) => b.length - a.length)[0];
      if (!best) continue;
      // 按弧长走到最长可见段的正中间，再换算回曲线参数 t，点精确落在线上
      const target = best.length / 2;
      let acc = 0;
      for (let i = best.start + 1; i <= best.end; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        if (!a || !b) continue;
        const seg = Math.hypot(b.x - a.x, b.y - a.y);
        if (acc + seg >= target) {
          const frac = seg > 0 ? (target - acc) / seg : 0;
          return pointAt((i - 1 + frac) / SAMPLES);
        }
        acc += seg;
      }
      return pointAt(best.end / SAMPLES);
    }
    return mid;
  };

  const renderNode = (node: CanvasNode) => {
    const isSelected = selection.includes(node.id);
    // 不在当前链路（被点控件 + 篮筐逆流素材）里的控件变淡
    const chainDim = chainIds !== null && !chainIds.has(node.id);
    const isEditing = editingNodeId === node.id;
    // 是否在生成以服务端任务为准（runningByNode），本地标记为辅
    const runningJob = runningByNode.get(node.id);
    const nodeGenerating = Boolean(node.generating || runningJob);
    const genStartedAt = runningJob?.createdAt ?? node.genStartedAt;
    const genKindLabel =
      runningJob?.kind === "video" || node.type === "video"
        ? "视频"
        : node.type === "text" || node.type === "note"
          ? "文案"
          : "图片";
    const uploadIntoNode = () => {
      setDetailNodeId(node.id);
      replaceInputRef.current?.click();
    };
    // 同一次生成多张/多条挂在同一个节点里：1/2 标记 + 左右
    // 箭头放在节点方框外正下方（2026-12-14 用户纠正「是放
    // 方框下面，不是让缩小图片」）：不占节点框内高度，图片/
    // 视频保持原大小完整显示，也不覆盖画面。箭头是 data-ui，
    // 点它只切换，不拖节点、不触发 @引用。
    const variants = nodeVariants(node);
    const variantIndex = nodeVariantIndex(node, variants);
    const variantUnit = node.type === "video" ? "条" : "张";
    // 按键在方框外下方：节点不在当前视口里时不渲染按键（同右上角
    // 删除键的规则），平移画布把节点带进画面后自动出现，免得
    // 画面外留着够不着的控件。按键中心画布坐标：框下沿 +24 间距
    // + 按键半高 22；半宽约 82（两箭头 + 1/2 + 内边距）。
    const switcherCx = viewport.x + (node.x + node.w / 2) * viewport.scale;
    const switcherCy = viewport.y + (node.y + node.h + 46) * viewport.scale;
    const switcherVisible =
      switcherCx - 82 * viewport.scale >= 4 &&
      switcherCx + 82 * viewport.scale <= windowSize.w - 4 &&
      switcherCy - 24 * viewport.scale >= 4 &&
      switcherCy + 24 * viewport.scale <= windowSize.h - 4;
    const variantSwitcher =
      variants.length > 1 && node.url && !nodeGenerating && switcherVisible ? (
        <div
          data-ui
          className="wx-variant-switch"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            aria-label={`切换到上一${variantUnit}，当前第${variantIndex + 1}${variantUnit}，共${variants.length}${variantUnit}`}
            title={`上一${variantUnit}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => switchNodeVariant(node.id, variantIndex - 1)}
          >
            ‹
          </button>
          <span aria-label={`当前第${variantIndex + 1}${variantUnit}，共${variants.length}${variantUnit}`}>
            {variantIndex + 1}/{variants.length}
          </span>
          <button
            type="button"
            aria-label={`切换到下一${variantUnit}，当前第${variantIndex + 1}${variantUnit}，共${variants.length}${variantUnit}`}
            title={`下一${variantUnit}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => switchNodeVariant(node.id, variantIndex + 1)}
          >
            ›
          </button>
        </div>
      ) : null;
    // 删除按钮在节点右上角：节点不在当前视口里时不渲染这个按钮，
    // 平移画布把它带进画面后自动出现，免得手机上有够不着的控件。
    const deleteBtnX = viewport.x + (node.x + node.w) * viewport.scale;
    const deleteBtnY = viewport.y + node.y * viewport.scale;
    const deleteVisible =
      deleteBtnX >= 10 &&
      deleteBtnX <= windowSize.w - 10 &&
      deleteBtnY >= 10 &&
      deleteBtnY <= windowSize.h - 10;
    return (
      <section
        key={node.id}
        data-node-id={node.id}
        data-chain-dim={chainDim || undefined}
        className={`wx-node ${isSelected ? "sel" : ""} ${chainDim ? "chain-dim" : ""} ${node.type === "note" ? "note-node" : ""} ${edgeDrag?.hoverNodeId === node.id ? (edgeDrag.hoverValid ? "edge-drop-target" : "edge-drop-invalid") : ""}`}
        style={{
          left: node.x,
          top: node.y,
          width: node.w,
          height: node.h,
          touchAction: "none",
          zIndex: isSelected ? 30 : undefined,
          ...(node.type === "note" ? { background: node.color ?? "#f5d76e" } : {}),
        }}
        onDoubleClick={() => {
          if (node.type === "text" || node.type === "note") setEditingNodeId(node.id);
          else {
            setDetailNodeId(node.id);
            setPanel("detail");
          }
        }}
      >
        {deleteVisible && (
        <button
          type="button"
          data-ui
          aria-label={`删除节点 ${node.title}`}
          title="删除节点（框选了多个时一起删）"
          className="wx-node-x"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            if (selection.includes(node.id) && selection.length > 1) {
              deleteNodes([...selection]);
            } else {
              deleteNodes([node.id]);
            }
          }}
        >
          <i>×</i>
        </button>
        )}
        <div className="wx-node-head">
          <span className={node.type === "note" ? "text-[#6b5d1e]" : "text-[#c9ccd2]"}>
            <Icon name={node.type} size={15} />
          </span>
          {/* 固定引用编号，和篮筐/提示词里的 @图N 是同一个号；
              同组两种图时显示当前这张的子标号（图32-2），
              篮筐里图32-1、图32-2 两张都在 */}
          {node.type === "image" && node.assetId && imageNumbering.get(node.id) ? (
            <span className="ref">{refLabelFor(node)}</span>
          ) : null}
          <span className="ttl">{node.title}</span>
          <span className="kind">
            {nodeGenerating ? (
              <span className="generating-pulse text-[#6cb8dc]">
                生成中{genStartedAt ? <> <ElapsedText startedAt={genStartedAt} /></> : "…"}
              </span>
            ) : node.genError ? (
              <span className="text-[#ff9d9d]">生成失败</span>
            ) : (
              NODE_LABEL[node.type]
            )}
          </span>
        </div>
        <div className="wx-node-body">
          {node.type === "image" &&
            (node.url ? (
              <div className="media">
                {/* 不按 assetId 设 key：换图时组件不卸载，
                    旧图垫底等新图 decode 好再换（黑闪整改） */}
                <NodeThumb
                  url={node.url}
                  title={node.title}
                  assetId={node.assetId}
                  thumbUrl={node.assetId ? thumbByAssetId.get(node.assetId) : undefined}
                  priority={variants.length > 1}
                  inView={nodeInView(node)}
                  assetsReady={assetsQuery.isSuccess || assetsQuery.isError}
                />
              </div>
            ) : (
              <div className="media">
                {/* 生成中只显示上层生成提示（转圈+已用时长），
                    占位图标/文字不再同时显示，避免两层文字重叠 */}
                {!nodeGenerating && (
                  <div className="ph">
                    <Icon name="image" size={30} />
                    <span>上传图片，或把图片文件拖进来</span>
                    <span>
                      <button type="button" data-ui className="wx-mini-btn" onClick={uploadIntoNode} onPointerDown={(e) => e.stopPropagation()}>
                        上传
                      </button>
                    </span>
                  </div>
                )}
              </div>
            ))}
          {node.type === "video" &&
            (node.url ? (
              <div className="media">
                <NodeVideo
                  url={node.url}
                  title={node.title}
                  assetId={node.assetId}
                  thumbUrl={node.assetId ? thumbByAssetId.get(node.assetId) : undefined}
                  duration={node.duration}
                  inView={nodeInView(node)}
                />
              </div>
            ) : (
              <div className="media">
                {/* 同图片节点：生成中隐藏占位，只留上层生成提示，防文字重叠 */}
                {!nodeGenerating && (
                  <div className="ph">
                    <Icon name="video" size={30} />
                    <span>上传一段视频</span>
                    <span>
                      <button type="button" data-ui className="wx-mini-btn" onClick={uploadIntoNode} onPointerDown={(e) => e.stopPropagation()}>
                        上传
                      </button>
                    </span>
                  </div>
                )}
              </div>
            ))}
          {node.type === "audio" &&
            (node.url ? (
              <div className="media">
                <audio src={node.url} controls preload="none" className="w-[92%]" onPointerDown={(e) => e.stopPropagation()} />
              </div>
            ) : (
              <div className="media">
                <div className="ph">
                  <Icon name="audio" size={30} />
                  <span>上传一段音频</span>
                  <span>
                    <button type="button" data-ui className="wx-mini-btn" onClick={uploadIntoNode} onPointerDown={(e) => e.stopPropagation()}>
                      上传
                    </button>
                  </span>
                </div>
              </div>
            ))}
          {(node.type === "text" || node.type === "note") &&
            (isEditing ? (
              <textarea
                aria-label={`编辑${node.title}`}
                autoFocus
                defaultValue={node.text ?? ""}
                className={`min-h-[60px] flex-1 resize-none rounded-lg border border-[#6cb8dc] px-2 py-[7px] text-[13px] leading-[1.55] outline-none ${
                  node.type === "note" ? "bg-transparent text-[#463c12]" : "bg-[#191b1f] text-[#eceef1]"
                }`}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => {
                  // 边打字边存进画布文档随自动保存落盘，
                  // 不等失焦——打完直接离开也不会丢
                  patchNode(node.id, { text: e.target.value });
                }}
                onBlur={(e) => {
                  patchNode(node.id, { text: e.target.value });
                  setEditingNodeId(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
                  e.stopPropagation();
                }}
              />
            ) : (
              <div className="wx-node-text thin-scroll">
                {nodeGenerating ? (
                  <span className="flex flex-col items-start gap-2">
                    <span className="generating-pulse text-[#6cb8dc]">
                      正在写文案…{genStartedAt ? <> <ElapsedText startedAt={genStartedAt} /></> : ""}
                    </span>
                    <button
                      type="button"
                      data-ui
                      aria-label="取消生成文案，节点恢复原状"
                      title="取消这次生成，节点恢复生成前的样子，结果不交付"
                      className="wx-gen-cancel"
                      onPointerDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={() => void cancelNodeGeneration(node)}
                    >
                      取消生成
                    </button>
                  </span>
                ) : (
                  node.text || <span className={node.type === "note" ? "text-[#8a7a35]" : "text-[#6d7078]"}>点击编辑文本…</span>
                )}
              </div>
            ))}
          {node.type === "model3d" && <Model3D />}
          {nodeGenerating && (node.type === "image" || node.type === "video") && (
            <div
              role="status"
              aria-label={`正在生成${genKindLabel}`}
              className="pointer-events-none absolute inset-0 z-[5] flex flex-col items-center justify-center gap-2 bg-black/55 px-3 text-center"
            >
              <span className="wx-gen-spinner" aria-hidden="true" />
              <span className="text-sm font-semibold text-white">
                正在生成{genKindLabel}
                {genStartedAt ? <> · 已用 <ElapsedText startedAt={genStartedAt} /></> : "…"}
              </span>
              <span className="text-xs text-[#c9ccd2]">好了会自动填进这个节点</span>
              <button
                type="button"
                data-ui
                aria-label={`取消生成${genKindLabel}，节点恢复原状`}
                title="取消这次生成，节点恢复生成前的样子，结果不交付"
                className="wx-gen-cancel"
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => void cancelNodeGeneration(node)}
              >
                取消生成
              </button>
            </div>
          )}
          {!nodeGenerating && node.genError && (
            <div
              role="alert"
              className="absolute inset-x-0 bottom-0 z-[5] flex items-start gap-2 bg-[rgba(74,36,48,0.94)] px-3 py-2 text-left"
            >
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-[#ffb4c0]">
                  {node.genError.includes("已取消") ? "没在生成 · 已取消" : "没在生成 · 生成失败"}
                </div>
                <div className="mt-0.5 line-clamp-3 text-xs leading-relaxed text-[#f0d7dc]">
                  {node.genError}
                </div>
              </div>
              <button
                type="button"
                data-ui
                aria-label={`关掉${node.title}的生成失败提示`}
                title="关掉这条提示"
                className="flex-none rounded-full bg-[rgba(255,255,255,0.12)] px-2 py-0.5 text-xs text-white"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => patchNode(node.id, { genError: undefined })}
              >
                ×
              </button>
            </div>
          )}
        </div>
        {/* 翻图按键挂在方框外正下方（绝对定位，见 theme.css
            .wx-variant-switch），不占框内高度、图片不缩小 */}
        {variantSwitcher}
        {clickPulse?.nodeId === node.id && (
          <span key={clickPulse.key} className="wx-click-pulse" aria-hidden="true">
            <i>✓ 已引用</i>
          </span>
        )}
        {PORT_SIDES.map((side) => (
          <div
            key={side}
            data-port={side}
            aria-hidden="true"
            title={`从${PORT_LABEL[side]}边接头拖出连线，流水流向连到的节点`}
            className={`wx-port port-${side} ${edgeDrag?.hoverNodeId === node.id && edgeDrag.hoverSide === side ? (edgeDrag.hoverValid ? "drop-target" : "drop-invalid") : ""}`}
            style={{ touchAction: "none" }}
          >
            <i>+</i>
          </div>
        ))}
        <div data-node-resize aria-hidden="true" className="wx-node-resize" style={{ touchAction: "none" }} />
      </section>
    );
  };

  // 顶栏常驻生成提示：只要有任务在跑就一直显示（转圈 + 已用时长），
  // 不用盯着节点猜；点它跳到正在生成的节点。没在生成时不显示。
  const oldestRunning =
    runningJobs.length > 0
      ? runningJobs.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b))
      : null;
  const localGenNode = doc.nodes.find((n) => n.generating) ?? null;
  const genPill = oldestRunning
    ? {
        targetNodeId: oldestRunning.targetNodeId,
        label:
          runningJobs.length > 1
            ? `正在生成 ${runningJobs.length} 个`
            : `正在生成${oldestRunning.kind === "video" ? "视频" : "图片"}`,
        startedAt: oldestRunning.createdAt as number | null,
      }
    : (generating && !cancelledActiveGen) || localGenNode
      ? {
          targetNodeId: localGenNode?.id ?? null,
          label: `正在生成${genMode === "video" ? "视频" : genMode === "text" ? "文案" : "图片"}`,
          startedAt: localGenNode?.genStartedAt ?? null,
        }
      : null;

  return (
    <div className="flex h-full min-h-screen flex-col bg-[#0b0c0f] text-[#eceef1]">
      {/* 顶栏（Wxhb #topbar） */}
      <header data-ui className="wx-topbar relative z-[60] shrink-0 pt-safe">
        <input
          aria-label="画布名称"
          {...FIELDS.saveCanvas.name}
          value={canvasName}
          onChange={(e) => {
            nameRef.current = e.target.value;
            setCanvasName(e.target.value);
          }}
          className="wx-board-name"
          // 标题框按字数收窄，版本号紧贴标题文字右边（上限见 CSS max-width）
          style={{ width: `calc(${Math.max(3, [...canvasName].length)}em + 22px)` }}
        />
        <span className="wx-board-version" aria-label={`画布版本 ${CANVAS_VERSION}`}>
          {CANVAS_VERSION}
        </span>
        <div className={`wx-save-state ${saveState === "saved" ? "" : "dirty"}`}>
          <span className="dot" />
          <span className="txt">
            {saveState === "saved" ? "已保存" : saveState === "saving" ? "保存中…" : "未保存"}
            {` · ${doc.nodes.length} 节点`}
          </span>
        </div>
        {genPill && (
          <button
            type="button"
            role="status"
            aria-label={`${genPill.label}，点这里跳到正在生成的节点`}
            title="点这里跳到正在生成的节点"
            className="wx-gen-pill"
            onClick={() => {
              if (genPill.targetNodeId) centerNode(genPill.targetNodeId);
            }}
          >
            <span className="wx-gen-spinner small" aria-hidden="true" />
            <span className="wx-gen-pill-text">
              {genPill.label}
              {genPill.startedAt ? (
                <>
                  {" · 已用 "}
                  <ElapsedText startedAt={genPill.startedAt} />
                </>
              ) : (
                "…"
              )}
            </span>
          </button>
        )}
        <div className="flex-1" />
        <button
          type="button"
          aria-label="导演工具箱"
          title="导演工具箱：相机 / 配色 / 风格 / 运镜预设"
          className="wx-tbtn"
          onClick={() => {
            setView("canvas");
            setPanel(panel === "directorBox" ? null : "directorBox");
          }}
        >
          <Icon name="directorBox" size={19} />
          <span className="lbl">导演工具箱</span>
          {Object.values(directorBox).filter(Boolean).length > 0 && (
            <span className="badge">{Object.values(directorBox).filter(Boolean).length}</span>
          )}
        </button>
        <button
          type="button"
          aria-label="导出画布"
          title="把当前画布导出成一个文件，拷到另一台电脑再导入"
          className="wx-tbtn"
          onClick={exportCanvas}
        >
          <Icon name="export" size={19} />
          <span className="lbl">导出画布</span>
        </button>
        <button
          type="button"
          aria-label="导入画布"
          title="导入之前导出的画布文件"
          className="wx-tbtn"
          onClick={() => importInputRef.current?.click()}
        >
          <Icon name="import" size={19} />
          <span className="lbl">导入画布</span>
        </button>
        <button
          type="button"
          aria-label="打包单文件"
          title="生成一个单文件版画布，拷到任何电脑上双击就能打开，连图片一起带走"
          className="wx-tbtn primary"
          onClick={() => void packCanvas()}
        >
          <Icon name="pack" size={19} />
          <span className="lbl">打包单文件</span>
        </button>
        <button
          type="button"
          data-popup-trigger="canvas"
          aria-label="更多"
          title="更多"
          className="wx-tbtn"
          onClick={() => {
            // 打开菜单时才刷新画布列表（自动保存不再失效它）
            if (!canvasMenu) {
              void queryClient.invalidateQueries({ queryKey: ["canvases"] });
            }
            setCanvasMenu((v) => !v);
          }}
        >
          <Icon name="more" size={19} />
        </button>
        {canvasMenu && (
          <div className="wx-pop absolute right-2 top-[60px] z-[80] max-h-[80vh] w-[260px] max-w-[calc(100vw-16px)] overflow-y-auto thin-scroll">
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                void newCanvas();
              }}
            >
              新建空白画布
            </button>
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                setView(view === "generate" ? "canvas" : "generate");
              }}
            >
              {view === "generate" ? "回到画布" : "生成页"}
              <span className="sub">{view === "generate" ? "画布" : "生成"}</span>
            </button>
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                setView("canvas");
                setPanel("layers");
              }}
            >
              图层编辑
            </button>
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                setView("canvas");
                setPanel("assets");
              }}
            >
              资产库
            </button>
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                setView("canvas");
                setPanel("trash");
              }}
            >
              回收站
              {(doc.trash ?? []).length > 0 && (
                <span className="sub">{(doc.trash ?? []).length} 包</span>
              )}
            </button>
            <button
              type="button"
              className="item"
              onClick={() => {
                setCanvasMenu(false);
                setSettingsOpen(true);
              }}
            >
              模型设置
            </button>
            <button
              type="button"
              className="item"
              aria-label="下载原版安装资料包"
              title="全部源码、规则与安装说明，不含私人素材、节点数据、资产和密钥；发给其他 Muse 用户可原版安装"
              onClick={() => {
                setCanvasMenu(false);
                void downloadInstallPackage();
              }}
            >
              下载原版安装资料包
              <span className="sub">源码+规则</span>
            </button>
            <h4 className="mt-2">切换画布</h4>
            {(canvasesQuery.data?.canvases ?? []).map((c) => (
              <div key={c.id} className={`flex items-center gap-1 rounded-[9px] ${c.id === canvasId ? "bg-[rgba(108,184,220,0.16)]" : ""}`}>
                <button
                  type="button"
                  className="item min-w-0 flex-1"
                  onClick={() => void switchCanvas(c.id)}
                >
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  <span className="sub">{c.nodeCount} 个节点</span>
                </button>
                <button
                  type="button"
                  aria-label={`删除画布 ${c.name}`}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#a2a6ae] hover:bg-[#2e3038]"
                  onClick={() => void removeCanvas(c.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
      </header>

      {undoNotice && (
        <div
          data-ui
          role="status"
          className="fixed bottom-[206px] left-1/2 z-[110] flex w-[min(560px,94vw)] -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-2 rounded-full border border-[#454954] bg-[rgba(43,46,53,0.97)] px-4 py-2 text-[13px] text-[#f0f1f4] shadow-[0_10px_30px_rgba(0,0,0,0.5)]"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="min-w-0 flex-1 truncate">{undoNotice.text}</span>
          <button
            type="button"
            className="flex-none rounded-full bg-[#4d7186] px-4 py-1 font-medium text-white hover:bg-[#5a829a]"
            onClick={() => restoreTrashEntry(undoNotice.entryId)}
          >
            撤销
          </button>
          <button
            type="button"
            aria-label="关掉删除提示"
            className="flex-none rounded-full px-2 py-1 text-[#a2a6ae]"
            onClick={() => setUndoNotice(null)}
          >
            ×
          </button>
        </div>
      )}

      {view === "generate" ? (
        <main className="min-h-0 flex-1 overflow-y-auto px-3 py-6 thin-scroll">
          <div className="mx-auto flex max-w-[920px] flex-col items-center gap-6">
            {banner && (
              <div className="w-full rounded-xl border border-[#6cb8dc]/40 bg-[#6cb8dc]/10 px-4 py-3 text-sm leading-relaxed">
                {banner}
                <button type="button" aria-label="关闭提示" className="ml-2 text-[#6cb8dc]" onClick={() => setBanner(null)}>
                  知道了
                </button>
              </div>
            )}
            {renderComposer(composerStyle())}
            <section className="w-full">
              <h2 className="mb-2 text-sm font-medium text-[#c9ccd2]">最近生成</h2>
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6">
                {assets
                  .filter((a) => a.source === "generated")
                  .slice(0, 24)
                  .map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      aria-label={`把生成结果 ${a.name} 放进画布`}
                      className="block"
                      onClick={() => {
                        const frame = frameFor(a.width, a.height, 340);
                        const center = viewCenterWorld();
                        const node: CanvasNode = {
                          id: uid("node"),
                          type: a.kind,
                          x: center.x - frame.w / 2,
                          y: center.y - frame.h / 2,
                          w: frame.w,
                          h: frame.h + 30,
                          title: a.name,
                          assetId: a.id,
                          url: a.url,
                          contentType: a.contentType,
                          mediaW: a.width,
                          mediaH: a.height,
                          duration: a.duration,
                        };
                        setDoc((d) => ({ ...d, nodes: [...d.nodes, node] }));
                        setSelection([node.id]);
                        setView("canvas");
                      }}
                    >
                      {a.kind === "video" ? (
                        <VideoCoverThumb url={a.url} thumbUrl={a.thumbUrl || undefined} duration={a.duration} className="aspect-[3/4] w-full rounded-xl object-cover" />
                      ) : (
                        <RefThumb assetId={a.id} thumbUrl={a.thumbUrl || undefined} alt={a.name} className="aspect-[3/4] w-full rounded-xl object-cover" />
                      )}
                    </button>
                  ))}
              </div>
              {assets.filter((a) => a.source === "generated").length === 0 && (
                <p className="text-sm text-[#6d7078]">还没有生成结果，在上面的对话框里生成第一张。</p>
              )}
            </section>
          </div>
        </main>
      ) : (
        <div className="relative min-h-0 flex-1">
          {/* 画布 */}
          <div
            ref={containerRef}
            role="application"
            aria-label="无限画布区域"
            className={`canvas-dots absolute inset-0 overflow-hidden ${
              spaceDown || marqueeMode ? "cursor-crosshair" : "cursor-grab active:cursor-grabbing"
            }`}
            style={{
              backgroundSize: `${26 * viewport.scale}px ${26 * viewport.scale}px`,
              backgroundPosition: `${viewport.x}px ${viewport.y}px`,
              touchAction: "none",
            }}
            onPointerDown={onContainerPointerDown}
            onClick={(e) => {
              // 点画布关弹窗（pointerdown 已关一次；这里兜住只发 click
              // 不发 pointerdown 的点击方式）。工具栏、输入框、弹窗本身
              // 都是 data-ui，点它们不关。
              if ((e.target as HTMLElement).closest("[data-ui]")) return;
              closeCanvasPopups();
            }}
            onContextMenu={(e) => {
              // Mac 上 Ctrl+点击会被当成右键：多选时别弹菜单
              if (e.ctrlKey) e.preventDefault();
            }}
            onWheel={onWheel}
          >
            {/* 左侧悬浮工具栏（Wxhb #toolbar） */}
            <nav
              data-ui
              aria-label="添加节点"
              className="wx-toolbar thin-scroll"
              onPointerDown={(e) => e.stopPropagation()}
            >
              {tools.map((tool) => (
                <span key={tool.id} className="contents">
                  {tool.sepBefore && <div className="sep" />}
                  <button
                    type="button"
                    aria-label={tool.label}
                    title={tool.id === "upload" ? "上传图片 / 视频 / 音频" : `添加${tool.label}节点`}
                    className={panel === tool.id ? "on" : ""}
                    onClick={tool.action}
                  >
                    <Icon name={tool.id} size={19} />
                    <span className="tl">{tool.label}</span>
                  </button>
                </span>
              ))}
            </nav>

            <div
              className="absolute left-0 top-0 origin-top-left"
              style={{
                transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
              }}
            >
              <svg
                className="absolute left-0 top-0 overflow-visible"
                width="1"
                height="1"
                aria-hidden="true"
              >
                <defs>
                  <marker
                    id="wx-edge-arrow"
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#6cb8dc" />
                  </marker>
                  <marker
                    id="wx-edge-arrow-active"
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#a8ddf5" />
                  </marker>
                  <marker
                    id="wx-edge-arrow-invalid"
                    viewBox="0 0 10 10"
                    refX="8.5"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 10 5 L 0 10 z" fill="#e0655f" />
                  </marker>
                </defs>
                {doc.edges.map((edge) => {
                  const from = doc.nodes.find((n) => n.id === edge.from);
                  const to = doc.nodes.find((n) => n.id === edge.to);
                  if (!from || !to || from.hidden || to.hidden) return null;
                  const active = selectedEdge === edge.id;
                  // 两端不都在当前链路里的连线跟着变淡，链路内的线保持原样
                  const chainDim =
                    chainIds !== null &&
                    !(chainIds.has(edge.from) && chainIds.has(edge.to));
                  const d = edgePath(from, to, edge.fromSide ?? "right", edge.toSide ?? "left");
                  // 正在拖这条线的箭头：原线退成淡淡的影子，
                  // 跟随指针的预览线才是当前指向，松开取消时原线恢复
                  const beingRetargeted = edgeDrag?.edgeId === edge.id;
                  return (
                    <g
                      key={edge.id}
                      data-chain-dim={chainDim || undefined}
                      opacity={beingRetargeted ? 0.15 : chainDim ? 0.13 : 1}
                      style={{ transition: "opacity 0.25s" }}
                    >
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={16}
                        style={{ pointerEvents: "stroke", cursor: "pointer" }}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          closeCanvasPopups();
                          setSelectedEdge(edge.id);
                          setSelection([]);
                        }}
                      />
                      {/* 底线 + 箭头：箭头指向下游节点 */}
                      <path
                        d={d}
                        fill="none"
                        stroke={active ? "#6cb8dc" : "#565b64"}
                        strokeWidth={active ? 2.4 : 1.8}
                        markerEnd={`url(#${active ? "wx-edge-arrow-active" : "wx-edge-arrow"})`}
                        style={{ pointerEvents: "none" }}
                      />
                      {/* 流水：亮段顺着 from -> to 方向流动 */}
                      <path
                        d={d}
                        fill="none"
                        stroke={active ? "#c9ecfb" : "#6cb8dc"}
                        strokeWidth={active ? 2.6 : 2.2}
                        strokeLinecap="round"
                        strokeDasharray="10 14"
                        className={`wx-edge-flow ${active ? "active" : ""}`}
                        style={{ pointerEvents: "none" }}
                      />
                    </g>
                  );
                })}
                {edgeDraft &&
                  (() => {
                    const from = doc.nodes.find((n) => n.id === edgeDraft.fromId);
                    if (!from) return null;
                    const { x: x1, y: y1 } = portPoint(from, edgeDraft.side);
                    return (
                      <path
                        d={`M ${x1} ${y1} L ${edgeDraft.x} ${edgeDraft.y}`}
                        fill="none"
                        stroke="#6cb8dc"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeDasharray="10 14"
                        markerEnd="url(#wx-edge-arrow)"
                        className="wx-edge-flow active"
                      />
                    );
                  })()}
                {edgeDrag &&
                  (() => {
                    // 拖箭头改指向的预览线：从源节点接头出发跟随指针；
                    // 悬停在可落节点上时箭头吸附到最近一侧的接头，
                    // 不能落（源节点自己/已有同向连线）时整线变红
                    const edge = doc.edges.find((x) => x.id === edgeDrag.edgeId);
                    const from = doc.nodes.find((n) => n.id === edge?.from);
                    if (!edge || !from) return null;
                    const fromSide = edge.fromSide ?? "right";
                    const p1 = portPoint(from, fromSide);
                    const n1 = portNormal(fromSide);
                    const hoverNode = edgeDrag.hoverNodeId
                      ? doc.nodes.find((n) => n.id === edgeDrag.hoverNodeId)
                      : undefined;
                    const end =
                      hoverNode && edgeDrag.hoverSide
                        ? portPoint(hoverNode, edgeDrag.hoverSide)
                        : { x: edgeDrag.x, y: edgeDrag.y };
                    const n2 = edgeDrag.hoverSide
                      ? portNormal(edgeDrag.hoverSide)
                      : { x: 0, y: 0 };
                    const bend = Math.max(
                      40,
                      Math.min(220, Math.hypot(end.x - p1.x, end.y - p1.y) / 2),
                    );
                    const invalid = Boolean(hoverNode) && !edgeDrag.hoverValid;
                    return (
                      <g style={{ pointerEvents: "none" }}>
                        <path
                          d={`M ${p1.x} ${p1.y} C ${p1.x + n1.x * bend} ${p1.y + n1.y * bend}, ${end.x + n2.x * bend} ${end.y + n2.y * bend}, ${end.x} ${end.y}`}
                          fill="none"
                          stroke={invalid ? "#e0655f" : "#8fd4f7"}
                          strokeWidth={2.6}
                          strokeLinecap="round"
                          strokeDasharray="10 14"
                          markerEnd={`url(#${invalid ? "wx-edge-arrow-invalid" : "wx-edge-arrow-active"})`}
                          className="wx-edge-flow active"
                        />
                      </g>
                    );
                  })()}
              </svg>
              {doc.nodes.filter((n) => !n.hidden).map(renderNode)}
              {/* 箭头拖动把手（2026-12-16 用户要求去掉圆圈）：
                  没有可见圆环，直接按住箭头本身拖动改指向；
                  命中区是透明的，悬停/聚焦/选中时只亮起箭头
                  本身（一个小三角盖在箭头上）。命中区随画布
                  缩放一起缩小（上限封顶），缩到总览时不再
                  一圈圈盖住节点；中心偏在节点外侧，
                  节点内侧的 + 接头照常能拖出新连线 */}
              {doc.edges.map((edge) => {
                const to = doc.nodes.find((n) => n.id === edge.to);
                const from = doc.nodes.find((n) => n.id === edge.from);
                if (!from || !to || from.hidden || to.hidden) return null;
                if (edgeDrag?.edgeId === edge.id) return null;
                const side = edge.toSide ?? "left";
                const p = portPoint(to, side);
                const n = portNormal(side);
                // 同一个接头挂多条线时把手沿边扇开，每条都抓得到
                const siblings = doc.edges.filter(
                  (x) => x.to === edge.to && (x.toSide ?? "left") === side,
                );
                const idx = siblings.findIndex((x) => x.id === edge.id);
                const fan =
                  (idx - (siblings.length - 1) / 2) *
                  Math.min(22 / viewport.scale, 24);
                // 命中区随画布缩放：正常大小时约 44 屏幕像素好抓，
                // 缩小画布时跟着箭头一起变小（世界尺寸封顶），
                // 不再固定屏幕大小盖住节点。中心向节点外偏，
                // 命中区罩住箭头身，但不盖住 + 接头的中心，
                // 按 + 中心拖出仍是新建连线，抓箭头拖才是改指向
                const size = Math.min(44 / viewport.scale, 48);
                const offset = Math.min(26 / viewport.scale, 28);
                const cx = p.x + n.x * offset - n.y * fan;
                const cy = p.y + n.y * offset + n.x * fan;
                // 悬停时亮起的小三角要落在箭头本身上（接头外约
                // 9 世界单位），从把手中心朝节点方向挪过去；
                // 三角尖指向节点，和箭头方向一致
                const triShift = offset - 9;
                const triAngle = (Math.atan2(-n.y, -n.x) * 180) / Math.PI;
                // 把手不在当前视口里就不渲染（同删除键/翻图按键规则），
                // 平移画布把箭头带进画面后自动出现
                const handleSx = viewport.x + cx * viewport.scale;
                const handleSy = viewport.y + cy * viewport.scale;
                if (
                  handleSx < 24 ||
                  handleSx > windowSize.w - 24 ||
                  handleSy < 24 ||
                  handleSy > windowSize.h - 56 - 24
                ) {
                  return null;
                }
                const chainDim =
                  chainIds !== null &&
                  !(chainIds.has(edge.from) && chainIds.has(edge.to));
                return (
                  <button
                    key={`arrow-${edge.id}`}
                    type="button"
                    data-ui
                    data-edge-arrow={edge.id}
                    aria-label={`拖动箭头改指向：当前指向「${to.title}」的${PORT_LABEL[side]}边，可拖到这个节点的其他边或其他节点，拖到空白处取消`}
                    title="按住拖动箭头改指向：拖到当前图片的上面/下面/左边/右边，或拖到其他图片；拖到空白处松开取消"
                    className={`wx-edge-arrow-handle ${selectedEdge === edge.id ? "on" : ""} ${chainDim ? "chain-dim" : ""}`}
                    style={{
                      left: cx - size / 2,
                      top: cy - size / 2,
                      width: size,
                      height: size,
                      zIndex: 40,
                      touchAction: "none",
                    }}
                    onPointerDown={(e) => {
                      // 按住空格/框选模式时不抢，交给框选
                      if (spaceDownRef.current || marqueeMode) return;
                      e.stopPropagation();
                      e.preventDefault();
                      closeCanvasPopups();
                      setSelectedEdge(edge.id);
                      const world = screenToWorld(e.clientX, e.clientY);
                      dragRef.current = {
                        kind: "edge-retarget",
                        edgeId: edge.id,
                        pointerId: e.pointerId,
                        startX: e.clientX,
                        startY: e.clientY,
                        moved: false,
                      };
                      const drop = evaluateEdgeDrop(edge.id, world);
                      setEdgeDrag({
                        edgeId: edge.id,
                        x: world.x,
                        y: world.y,
                        hoverNodeId: drop.hit?.id ?? null,
                        hoverSide: drop.side,
                        hoverValid: drop.valid,
                      });
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <i
                      aria-hidden="true"
                      style={{
                        transform: `translate(${-n.x * triShift}px, ${-n.y * triShift}px) rotate(${triAngle}deg)`,
                      }}
                    />
                  </button>
                );
              })}
              {selectedEdge && !edgeDrag &&
                (() => {
                  const edge = doc.edges.find((e) => e.id === selectedEdge);
                  const from = doc.nodes.find((n) => n.id === edge?.from);
                  const to = doc.nodes.find((n) => n.id === edge?.to);
                  if (!from || !to) return null;
                  const mid = edgeDeletePoint(
                    from,
                    to,
                    edge?.fromSide ?? "right",
                    edge?.toSide ?? "left",
                  );
                  return (
                    <button
                      type="button"
                      data-ui
                      aria-label="删除这条连线"
                      className="absolute z-20 flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-[#6cb8dc] text-[#0d2a3a] shadow"
                      style={{
                        left: mid.x,
                        top: mid.y,
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={() => {
                        setDoc((d) => ({
                          ...d,
                          edges: d.edges.filter((x) => x.id !== selectedEdge),
                        }));
                        setSelectedEdge(null);
                      }}
                    >
                      ×
                    </button>
                  );
                })()}
            </div>

            {doc.nodes.length === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-8 text-center text-sm leading-relaxed text-[#6d7078]">
                空画布：点左侧工具添加节点，或把图片 / 视频 / 音频文件直接拖进来，也可以 Ctrl+V 粘贴截图。
              </div>
            )}

            {selection.length > 1 && (
              <div
                data-ui
                className="absolute left-1/2 top-3 z-[54] flex -translate-x-1/2 items-center gap-2 rounded-full border border-[#34373f] bg-[rgba(30,32,38,0.92)] px-4 py-[7px] text-[12.5px] text-[#c9ccd2] shadow-xl"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span>已选 {selection.length} 个</span>
                <button
                  type="button"
                  className="rounded-full bg-[#34373f] px-3 py-1 text-[#e8eaee]"
                  onClick={() => duplicateNodes([...selection])}
                >
                  复制
                </button>
                <button
                  type="button"
                  className="rounded-full bg-[#4a2430] px-3 py-1 text-[#ffb4c0]"
                  onClick={() => deleteNodes([...selection])}
                >
                  删除
                </button>
              </div>
            )}

            {banner && (
              <div
                data-ui
                className="absolute left-1/2 top-3 z-[54] w-[min(620px,92vw)] -translate-x-1/2 rounded-[14px] border border-[#363943] bg-[#22242a] px-4 py-3 text-[13.5px] leading-relaxed shadow-[0_16px_44px_rgba(0,0,0,0.55)]"
                onPointerDown={(e) => e.stopPropagation()}
              >
                {banner}
                <button
                  type="button"
                  aria-label="关闭提示"
                  className="ml-2 text-[#6cb8dc]"
                  onClick={() => setBanner(null)}
                >
                  知道了
                </button>
              </div>
            )}

            <div
              className="wx-composer-wrap pointer-events-none absolute bottom-[14px] left-1/2 z-[56] flex -translate-x-1/2 flex-row items-end justify-center"
              style={{ width: composerW }}
            >
              {renderComposer(
                { ...composerStyle(), flexShrink: 1, minWidth: 0 },
                "pointer-events-auto",
              )}
            </div>

            {/* 缩放控制（Wxhb #zoomctl） */}
            <div data-ui className="wx-zoomctl" onPointerDown={(e) => e.stopPropagation()}>
              <button type="button" aria-label="适配全部内容" title="适配全部内容" onClick={fitView}>
                <Icon name="fit" size={19} />
              </button>
              <button
                type="button"
                aria-label="放大画布"
                title="放大"
                onClick={() =>
                  setViewport({ ...viewport, scale: Math.min(2.5, viewport.scale * 1.25) })
                }
              >
                <Icon name="zoomIn" size={19} />
              </button>
              <div className="wx-zoom-pct">{Math.round(viewport.scale * 100)}%</div>
              <button
                type="button"
                aria-label="缩小画布"
                title="缩小"
                onClick={() =>
                  setViewport({ ...viewport, scale: Math.max(0.05, viewport.scale * 0.8) })
                }
              >
                <Icon name="zoomOut" size={19} />
              </button>
              <button
                type="button"
                aria-label="框选模式"
                aria-pressed={marqueeMode}
                title="框选模式（手机上没有空格键时用）：打开后拖动就是框选，从节点上起拖也可以"
                className={marqueeMode ? "on" : ""}
                onClick={() => {
                  setMarqueeMode((v) => !v);
                  toast(
                    marqueeMode
                      ? "框选模式已关闭"
                      : "框选模式已打开：拖动拉框选节点，关掉框选后拖任意一个一起移动",
                  );
                }}
              >
                <Icon name="marquee" size={19} />
              </button>
            </div>

            {boxRect && (
              <div
                aria-hidden="true"
                className="pointer-events-none fixed z-[60] border-[1.5px] border-dashed border-[#6cb8dc] bg-[rgba(108,184,220,0.10)]"
                style={{ left: boxRect.x, top: boxRect.y, width: boxRect.w, height: boxRect.h }}
              />
            )}
          </div>

          {renderPanel()}
        </div>
      )}

      {/* Toasts（Wxhb #toast） */}
      <div className="pointer-events-none fixed left-1/2 top-[70px] z-[120] flex w-max max-w-[calc(100vw-32px)] -translate-x-1/2 flex-col items-center gap-2">
        {toasts.map((t) => (
          <div key={t.id} role="status" className="wx-toast">
            {t.text}
          </div>
        ))}
      </div>

      {pendingGen && (
        <div
          className="fixed inset-0 z-[130] flex items-end justify-center bg-black/60 p-3 sm:items-center"
          onClick={() => setPendingGen(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="发送前核对参考图"
            className="w-full max-w-[520px] rounded-2xl border border-[#34373f] bg-[#1d1f24] p-4 text-[#eceef1] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[15px] font-medium">发送前核对 · 这次实际发给模型的图</div>
            <p className="mt-1 text-[13px] leading-relaxed text-[#a2a6ae]">
              {pendingGen.mentionOnly
                ? "提示词里有 @引用，只发下面这几张，素材篮筐和上游的图不带。"
                : pendingGen.refs.length > 0
                  ? "提示词里没有 @引用，按素材篮筐和逆流上游发下面这几张。"
                  : "这次不带参考图，只按文字生成。"}
            </p>
            {pendingGen.refs.length > 0 && (
              <ul className="mt-3 max-h-[40vh] space-y-2 overflow-y-auto thin-scroll">
                {pendingGen.refs.map((ref, i) => (
                  <li key={ref.assetId} className="flex items-center gap-3">
                    {ref.kind === "video" ? (
                      <VideoCoverThumb url={ref.url} thumbUrl={thumbByAssetId.get(ref.assetId)} label={ref.label} className="h-11 w-11 shrink-0 rounded-lg object-cover" />
                    ) : (
                      <RefThumb assetId={ref.assetId} thumbUrl={thumbByAssetId.get(ref.assetId)} alt={ref.label} className="h-11 w-11 shrink-0 rounded-lg object-cover" />
                    )}
                    <span className="text-sm">
                      第{i + 1}张 · @{ref.label}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {pendingGen.mode === "image" && (
              <p className="mt-3 text-[13px] leading-relaxed text-[#a8ddf5]">
                尺寸：{ratio}
                {ratio === "原图尺寸"
                  ? "（输出与底图内嵌图片的原始像素一致，不按整张截图尺寸、不缩放）"
                  : ` · ${clarity}`}
                {` · ${count}张`}
              </p>
            )}
            {pendingGen.mode === "video" && (
              <p className="mt-3 text-[13px] leading-relaxed text-[#a8ddf5]">
                尺寸：{videoRatio}
                {videoRatio === "跟随底图"
                  ? "（视频与底图整张图的尺寸/比例一致，不按清晰度档位缩放）"
                  : videoRatio === "原图尺寸"
                    ? "（视频与底图内嵌图片的原始像素/比例一致，不按整张截图尺寸、不缩放）"
                    : ` · ${videoClarity}`}
                {` · ${count}条 · ${durationSecs}s`}
              </p>
            )}
            <div className="mt-3 rounded-xl bg-[#24262c] p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-[#a2a6ae]">完整提示词</span>
                {pendingGen.autoCompleted && !pendingGen.autoCancelled && (
                  <span className="text-[#6cb8dc]">蓝色为自动补全</span>
                )}
                {pendingGen.autoCompleted && pendingGen.autoCancelled && (
                  <span className="text-[#a2a6ae]">已取消补全，按原写发送</span>
                )}
              </div>
              <p
                aria-label="完整提示词"
                className="thin-scroll mt-1 max-h-[30vh] overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed"
              >
                {pendingGen.autoCancelled ? (
                  <span className="text-white">{pendingGen.prompt}</span>
                ) : (
                  pendingGen.promptSegments.map((seg, i) => (
                    <span
                      key={i}
                      data-auto-segment={seg.auto ? "true" : undefined}
                      className={seg.auto ? "text-[#6cb8dc]" : "text-white"}
                    >
                      {seg.text}
                    </span>
                  ))
                )}
              </p>
            </div>
            <div className="mt-4 flex gap-2">
              <button
                type="button"
                aria-label="取消发送"
                className="flex-1 rounded-xl bg-[#2b2e35] py-2.5 text-sm text-[#eceef1]"
                onClick={() => setPendingGen(null)}
              >
                取消
              </button>
              {pendingGen.autoCompleted && !pendingGen.autoCancelled && (
                <button
                  type="button"
                  aria-label="取消补全"
                  className="flex-1 rounded-xl bg-[#2b2e35] py-2.5 text-sm text-[#6cb8dc]"
                  onClick={() =>
                    setPendingGen((cur) =>
                      cur ? { ...cur, autoCancelled: true } : cur,
                    )
                  }
                >
                  取消补全
                </button>
              )}
              <button
                type="button"
                aria-label="确认发送生成"
                className="flex-1 rounded-xl bg-[#4d7186] py-2.5 text-sm font-medium text-white hover:bg-[#5a829a]"
                onClick={() => {
                  const pending = pendingGen;
                  setPendingGen(null);
                  // 按清单展示的全文发送：未取消补全发补全后全文，
                  // 取消补全发用户原写；参考图仍是清单确认的那几张。
                  void runGenerate({
                    ...pending.override,
                    prompt: pending.autoCancelled
                      ? pending.prompt
                      : pending.completedPrompt,
                    confirmedRefs: pending.refs,
                  });
                }}
              >
                确认发送
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && settings && (
        <SettingsForm
          key={`${settings.provider}-${settings.apiUrl}-${settings.hasKey}`}
          initial={settings}
          onClose={() => setSettingsOpen(false)}
          onSaved={() => {
            setSettingsOpen(false);
            void queryClient.invalidateQueries({ queryKey: ["settings"] });
            toast("设置已保存");
          }}
        />
      )}

      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        aria-label="导入画布文件"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void importCanvasFile(file);
          e.target.value = "";
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        multiple
        className="hidden"
        aria-label="上传文件到画布"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          const center = viewCenterWorld();
          if (files.length) void handleFiles(files, { x: center.x - 150, y: center.y - 130 });
          e.target.value = "";
        }}
      />
      <input
        ref={refFileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        aria-label="上传参考图"
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []);
          for (const file of files) {
            try {
              const meta = await measureMedia(file);
              const { asset: uploaded } = await api.uploadMedia({
                kind: "image",
                name: file.name,
                dataBase64: await blobToBase64(file),
                contentType: file.type,
                width: meta.w,
                height: meta.h,
                duration: 0,
                source: "upload",
              });
              const asset = stabilizeAsset(uploaded);
              mergeNewAssets([asset]);
              setComposerRefs((refs) => [
                ...refs,
                { assetId: asset.id, url: asset.url, label: `参考${refs.length + 1}` },
              ]);
            } catch (err) {
              toast(`参考图没传上去：${err instanceof Error ? err.message : String(err)}`, "error");
            }
          }
          e.target.value = "";
        }}
      />
      <input
        ref={replaceInputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        className="hidden"
        aria-label="替换节点媒体"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          const node = docRef.current.nodes.find((n) => n.id === detailNodeId);
          if (files.length && node) {
            void handleFiles(files, { x: node.x, y: node.y }, node.id);
          }
          e.target.value = "";
        }}
      />
    </div>
  );
}

/**
 * 图片下载格式（2026-12-15 用户要求「可以分格式，但是不要加入太多
 * 点击动作」）：下载按钮旁一排紧凑切换「原图|PNG|JPG|WebP」，点一次
 * 即记住（localStorage，刷新/重开画布仍是上次选择），之后点下载一键
 * 按当前选中格式下载，不再弹菜单/确认。首次默认「原图」，保持原有
 * 下载原文件行为。原图本身就是所选格式时直接下原文件、不重编码；
 * 转 JPG 时透明处填白底；文件名扩展名与实际格式一致。
 * 只对图片节点生效，视频下载不受影响。
 */
type DownloadImageFormat = "original" | "png" | "jpg" | "webp";
const DOWNLOAD_FORMAT_KEY = "wu-xian-hua-bu-download-format";
const DOWNLOAD_FORMATS: { id: DownloadImageFormat; label: string }[] = [
  { id: "original", label: "原图" },
  { id: "png", label: "PNG" },
  { id: "jpg", label: "JPG" },
  { id: "webp", label: "WebP" },
];
const DOWNLOAD_FORMAT_MIME: Record<Exclude<DownloadImageFormat, "original">, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};
const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

function loadDownloadFormat(): DownloadImageFormat {
  try {
    const raw = localStorage.getItem(DOWNLOAD_FORMAT_KEY);
    if (raw === "png" || raw === "jpg" || raw === "webp" || raw === "original") {
      return raw;
    }
  } catch { /* 本机存不了就用默认原图 */ }
  return "original";
}

function downloadFilenameFor(title: string, ext: string | null): string {
  const clean = title.replace(/[\\/]/g, "_").trim();
  // 识别不出实际格式时保留标题原样（含原扩展名），不下成无扩展名文件
  if (!ext) return clean || "图片";
  const base =
    clean.replace(/\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i, "").trim() || "图片";
  return `${base}.${ext}`;
}

function triggerBlobDownload(filename: string, blob: Blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 400);
}

/**
 * 下载超时恢复（2026-12-15 用户实测选 PNG 点下载，按钮一直「下载中…」
 * 卡住不恢复）：原逻辑按钮恢复靠 try/finally 本身没问题，卡住是因为
 * fetch 原图、图片解码、canvas.toBlob 转码三步都没有超时——任一步的
 * Promise 只要不 resolve/reject（大图如 3072×4096 转 PNG 编码慢/内存
 * 紧张、原图读取连接挂起、解码回调不来），await 就永远等下去，
 * finally 永不执行，按钮永久禁用且无任何提示。
 * 修复：每一步都加超时并抛明确错误，超时后迟到的结果直接丢弃、
 * 不再触发下载；调用方 finally 因此必定在有限时间内恢复按钮。
 * 另：blob.type 为空/不准时按文件头识别真实格式，原图本就是所选
 * 格式（如原图是 PNG 又选 PNG）直接下原文件，避免无谓的大图重编码。
 */
const DOWNLOAD_FETCH_TIMEOUT_MS = 20_000;
const DOWNLOAD_DECODE_TIMEOUT_MS = 15_000;
const DOWNLOAD_ENCODE_TIMEOUT_MS = 30_000;

/** 给一个可能永不 settle 的 Promise 加超时；超时抛错，迟到结果丢弃 */
function withDownloadTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(message));
      },
    );
  });
}

/** blob.type 不可信时看文件头识别 PNG/JPG/WebP，避免同格式还重编码 */
async function sniffImageExt(blob: Blob): Promise<string | null> {
  const byMime = MIME_TO_EXT[blob.type] ?? null;
  if (byMime) return byMime;
  try {
    const head = new Uint8Array(
      await withDownloadTimeout(
        blob.slice(0, 16).arrayBuffer(),
        5_000,
        "原图读取超时，请重试或选「原图」下载",
      ),
    );
    if (
      head.length >= 8 &&
      head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    ) {
      return "png";
    }
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
      return "jpg";
    }
    if (
      head.length >= 12 &&
      head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
      head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
    ) {
      return "webp";
    }
  } catch { /* 识别不出就按未知格式走转码，失败时有明确报错 */ }
  return null;
}

/** 按选中格式下载图片：同格式/原图直下原文件，其余浏览器内转码后下载 */
async function downloadImageInFormat(
  url: string,
  title: string,
  format: DownloadImageFormat,
): Promise<void> {
  // 读取原图带超时并真中断连接：连接挂起时不再无限等
  const controller = new AbortController();
  const fetchTimer = window.setTimeout(
    () => controller.abort(),
    DOWNLOAD_FETCH_TIMEOUT_MS,
  );
  let blob: Blob;
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`原图读取失败（${res.status}），请重试`);
    blob = await res.blob();
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error("下载超时：读取原图太慢，请重试或选「原图」下载");
    }
    throw e instanceof Error
      ? e
      : new Error("原图读取失败，请重试或选「原图」下载");
  } finally {
    window.clearTimeout(fetchTimer);
  }
  const sourceExt = await sniffImageExt(blob);
  if (format === "original" || sourceExt === format) {
    triggerBlobDownload(downloadFilenameFor(title, sourceExt), blob);
    return;
  }
  const objectUrl = URL.createObjectURL(blob);
  let canvas: HTMLCanvasElement | null = null;
  try {
    const img = await withDownloadTimeout(
      new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () =>
          reject(new Error("这张图转不了格式，可以选「原图」直接下载"));
        el.src = objectUrl;
      }),
      DOWNLOAD_DECODE_TIMEOUT_MS,
      "下载超时：图片解码太慢，请重试或选「原图」下载",
    );
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error("这张图转不了格式，可以选「原图」直接下载");
    canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("浏览器不支持转格式，可以选「原图」直接下载");
    if (format === "jpg") {
      // JPG 没有透明通道：先填白底，透明处不会变黑
      ctx2d.fillStyle = "#ffffff";
      ctx2d.fillRect(0, 0, w, h);
    }
    ctx2d.drawImage(img, 0, 0, w, h);
    const mime = DOWNLOAD_FORMAT_MIME[format];
    // 大图转 PNG 编码可能很慢甚至回调永不来：超时抛错恢复按钮，
    // 回调为空（内存不足等）也明确报错，不静默卡住
    const out = await withDownloadTimeout(
      new Promise<Blob | null>((resolve) =>
        canvas?.toBlob(resolve, mime, format === "png" ? undefined : 0.92),
      ),
      DOWNLOAD_ENCODE_TIMEOUT_MS,
      `下载超时：转 ${format.toUpperCase()} 太慢（大图常见），请重试，或选「原图」/JPG 下载`,
    );
    if (!out || out.type !== mime) {
      throw new Error(
        `这个浏览器转不了 ${format.toUpperCase()}（图太大时也会这样），可以换个格式或选「原图」下载`,
      );
    }
    triggerBlobDownload(downloadFilenameFor(title, format), out);
  } finally {
    URL.revokeObjectURL(objectUrl);
    // 释放大图 canvas 占的内存，避免连续下载越用越卡
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function DetailPanel({
  node,
  variantLabels,
  thumbByAssetId,
  onSelectVariant,
  draftPrompt,
  onDraftChange,
  onPatch,
  onGenerate,
  onReplace,
  onDuplicate,
  onDelete,
}: {
  node: CanvasNode;
  /** 同组每张/条各自的标号（图32-1、图32-2），和篮筐里一致 */
  variantLabels: string[];
  /** 服务器存好的缩略图小图，详情里选同组结果时优先用 */
  thumbByAssetId: Map<string, string>;
  /** 切换同一次生成的第几张/条（只换当前结果，不换编号和连线） */
  onSelectVariant: (index: number) => void;
  /** 这个节点输入框草稿（边打边自动保存）；undefined 表示还没写过草稿 */
  draftPrompt?: string;
  onDraftChange: (text: string) => void;
  onPatch: (patch: Partial<CanvasNode>) => void;
  onGenerate: (prompt: string, mode: GenMode, derivative?: string) => void;
  onReplace: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  // 提示词直接读草稿：这里打的字和底部输入框是同一份，边打边存，
  // 离开再回来还在；没写过草稿时显示生成当时的提示词
  const prompt = draftPrompt ?? node.prompt ?? "";
  const variants = nodeVariants(node);
  const variantIndex = nodeVariantIndex(node, variants);
  const variantUnit = node.type === "video" ? "条" : "张";
  const btn =
    "rounded-lg bg-[#2b2e35] px-3 py-2 text-sm text-[#eceef1] hover:bg-[#2b2e35]";
  // 下载格式：选一次记住（localStorage），之后点下载直接按上次格式下，
  // 不每次弹菜单。只对图片生效，视频下载照旧下原文件。
  const [downloadFormat, setDownloadFormat] =
    useState<DownloadImageFormat>(loadDownloadFormat);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // 详情面板标题处显示当前图片/视频的实际分辨率（如 949×2048），
  // 方便核对生成尺寸是否按规则走（2026-12-15 用户要求）。
  // 黑闪整改：不再为量尺寸另建离屏 img/video 二次下载解码——
  // 图片用详情大图本身实测的像素（onMeasured 回调），视频先用
  // 服务端/节点存的宽高，用户点播放加载元数据后再实测更新；
  // 切换同组结果时按新媒体重新实测。
  const mediaKey = node.url ? `${node.type}:${node.assetId ?? ""}:${node.url}` : "";
  const [measuredSize, setMeasuredSize] = useState<{
    key: string;
    w: number;
    h: number;
  } | null>(null);
  const storedW = node.mediaW && node.mediaW > 0 ? Math.round(node.mediaW) : 0;
  const storedH = node.mediaH && node.mediaH > 0 ? Math.round(node.mediaH) : 0;
  const resolution =
    measuredSize?.key === mediaKey
      ? `${measuredSize.w}×${measuredSize.h}`
      : storedW && storedH
        ? `${storedW}×${storedH}`
        : node.url
          ? "读取分辨率…"
          : node.type === "video"
            ? "暂无视频"
            : "暂无图片";
  const chooseDownloadFormat = (format: DownloadImageFormat) => {
    setDownloadFormat(format);
    setDownloadError(null);
    try {
      localStorage.setItem(DOWNLOAD_FORMAT_KEY, format);
    } catch { /* 本机存不了时本次打开期间仍按所选格式下载 */ }
  };
  const downloadFormatLabel =
    DOWNLOAD_FORMATS.find((f) => f.id === downloadFormat)?.label ?? "原图";
  const handleDownloadImage = async () => {
    if (!node.url || downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      await downloadImageInFormat(node.url, node.title, downloadFormat);
    } catch (e) {
      if (downloadFormat === "original") {
        // 原图直下失败时退回浏览器原生下载链接再试一次
        const a = document.createElement("a");
        a.href = node.url;
        a.download = node.title;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        setDownloadError(
          e instanceof Error ? e.message : "下载失败，请重试或选「原图」下载",
        );
      }
    } finally {
      setDownloading(false);
    }
  };
  return (
    <div className="space-y-4">
      <label className="block">
        <span className="mb-1 block text-xs text-[#6d7078]">节点名称</span>
        <input
          aria-label="节点名称"
          value={node.title}
          onChange={(e) => onPatch({ title: e.target.value })}
          className="w-full rounded-lg border border-[#2e3038] bg-[#22242a] px-2.5 py-2 text-sm outline-none"
        />
      </label>
      {(node.type === "text" || node.type === "note") && (
        <label className="block">
          <span className="mb-1 block text-xs text-[#6d7078]">文字内容</span>
          <textarea
            aria-label="节点文字内容"
            value={node.text ?? ""}
            rows={6}
            onChange={(e) => onPatch({ text: e.target.value })}
            className="w-full rounded-lg border border-[#2e3038] bg-[#22242a] px-2.5 py-2 text-sm leading-relaxed outline-none"
          />
        </label>
      )}
      {node.type === "note" && (
        <div>
          <span className="mb-1 block text-xs text-[#6d7078]">便签颜色</span>
          <div className="flex gap-2">
            {["#f5d76e", "#7dd3a8", "#6cb8dc", "#f2a7c3", "#eceef1"].map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`便签颜色 ${c}`}
                className="h-8 w-8 rounded-full border border-black/30"
                style={{ background: c }}
                onClick={() => onPatch({ color: c })}
              />
            ))}
          </div>
        </div>
      )}
      {(node.type === "image" || node.type === "video") && (
        <div className="space-y-3">
          <div
            className="text-sm font-medium tabular-nums"
            title={node.type === "video" ? "视频分辨率" : "图片分辨率"}
            aria-label={`${node.type === "video" ? "视频" : "图片"}分辨率 ${resolution}`}
          >
            {resolution}
          </div>
          {node.url && node.type === "image" && (
            <DetailImage
              key={node.assetId ?? node.url}
              url={node.url}
              title={node.title}
              thumbUrl={node.assetId ? thumbByAssetId.get(node.assetId) : undefined}
              onMeasured={(w, h) => setMeasuredSize({ key: mediaKey, w, h })}
            />
          )}
          {node.url && node.type === "video" && (
            <video
              key={node.assetId ?? node.url}
              src={node.url}
              controls
              playsInline
              preload="none"
              poster={(node.assetId ? thumbByAssetId.get(node.assetId) : undefined) ?? videoPosterCache.get(node.url)}
              className="w-full touch-pan-y rounded-xl bg-black"
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setMeasuredSize({ key: mediaKey, w: v.videoWidth, h: v.videoHeight });
                }
              }}
              onPause={(e) => {
                if (node.url) captureVideoPoster(node.url, e.currentTarget, node.assetId);
              }}
            />
          )}
          {variants.length > 1 && (
            <div aria-label={`同一次生成的${variants.length}${variantUnit}，当前第${variantIndex + 1}${variantUnit}`}>
              <div className="mb-2 flex items-center justify-between text-sm">
                <span className="font-medium">同一次生成的{variants.length}{variantUnit}</span>
                <span className="font-semibold text-[#a8ddf5]">
                  {variantIndex + 1}/{variants.length}
                </span>
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1 thin-scroll">
                {variants.map((variant, i) => (
                  <button
                    key={variant.assetId}
                    type="button"
                    aria-label={`查看 @${variantLabels[i] ?? `第${i + 1}${variantUnit}`}${i === variantIndex ? "，当前选中" : ""}`}
                    aria-pressed={i === variantIndex}
                    disabled={Boolean(node.generating)}
                    onClick={() => onSelectVariant(i)}
                    className={`relative h-16 w-16 flex-none overflow-hidden rounded-lg border-2 bg-[#202228] disabled:opacity-50 ${
                      i === variantIndex
                        ? "border-[#8fd4f7] shadow-[0_0_0_2px_rgba(108,184,220,0.35)]"
                        : "border-[#34373f] hover:border-[#6cb8dc]"
                    }`}
                  >
                    {node.type === "video" ? (
                      <VideoCoverThumb
                        url={variant.url}
                        thumbUrl={thumbByAssetId.get(variant.assetId)}
                        duration={variant.duration}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <RefThumb
                        assetId={variant.assetId}
                        thumbUrl={thumbByAssetId.get(variant.assetId)}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    )}
                    <span className="absolute bottom-1 left-1 rounded-full bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      {variantLabels[i] ?? i + 1}
                    </span>
                    {i === variantIndex && (
                      <span className="absolute right-1 top-1 rounded-full bg-[#6cb8dc] px-1.5 py-0.5 text-[11px] font-bold text-[#0d2a3a]">
                        当前
                      </span>
                    )}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-[#a2a6ae]">
                点缩略图切换当前{variantUnit}；下游素材篮筐里{variants.length}{variantUnit}都在，各有标号（{variantLabels.map((l) => `@${l}`).join("、")}），提示词里 @哪{variantUnit}就发哪{variantUnit}，不写 @ 时{variants.length}{variantUnit}一起发。
              </p>
            </div>
          )}
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">
              生成提示词（写了 @图1 就只发 @引用的图；没写 @ 时逆流水追溯的素材自动作参考）
            </span>
            <textarea
              aria-label="节点生成提示词"
              value={prompt}
              rows={4}
              onChange={(e) => onDraftChange(e.target.value)}
              placeholder={
                node.type === "video"
                  ? "描述视频内容、动作和运镜…"
                  : "描述要生成的图片…"
              }
              className="w-full rounded-lg border border-[#2e3038] bg-[#22242a] px-2.5 py-2 text-sm leading-relaxed outline-none"
            />
          </label>
          <button
            type="button"
            className="w-full rounded-xl bg-[#4d7186] hover:bg-[#5a829a] py-2.5 text-sm font-medium text-white"
            onClick={() =>
              onGenerate(
                prompt.trim() ||
                  (node.type === "video"
                    ? "让画面自然动起来，人物动作流畅，服装死保原款"
                    : "按参考图生成，服装死保原款"),
                node.type === "video" ? "video" : "image",
              )
            }
          >
            {node.type === "video" ? "AI 生成视频" : "AI 生成图片"}
            {node.assetId ? "（替换本节点）" : "（填进本节点）"}
          </button>
          {node.type === "image" && node.assetId && (
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                className={btn}
                onClick={() =>
                  onGenerate(
                    "抠图：把主体完整抠出来，背景换成纯白，主体和服装的款式、颜色、图案、细节完全不变。",
                    "image",
                    "抠图",
                  )
                }
              >
                抠图
              </button>
              <button
                type="button"
                className={btn}
                onClick={() =>
                  onGenerate(
                    "扩图：向四周自然扩展画面，主体和服装完全不变，扩展部分与原图风格、光线一致。",
                    "image",
                    "扩图",
                  )
                }
              >
                扩图
              </button>
              <button
                type="button"
                className={btn}
                onClick={() =>
                  onGenerate(
                    prompt.trim() || "局部改图：只改提示词提到的局部，其余部分和服装完全不变。",
                    "image",
                    "局部改图",
                  )
                }
              >
                局部改图
              </button>
            </div>
          )}
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className={btn} onClick={onReplace}>
                替换{node.type === "video" ? "视频" : "图片"}
              </button>
              {node.url && node.type === "image" ? (
                <button
                  type="button"
                  className={`${btn} disabled:opacity-60`}
                  disabled={downloading}
                  aria-label={`下载 ${node.title}（${downloadFormatLabel}格式）`}
                  onClick={() => void handleDownloadImage()}
                >
                  {downloading
                    ? "下载中…"
                    : downloadFormat === "original"
                      ? "下载原文件"
                      : `下载 ${downloadFormatLabel}`}
                </button>
              ) : node.url ? (
                <a
                  href={node.url}
                  download={node.title}
                  className={`${btn} text-center`}
                  aria-label={`下载 ${node.title}`}
                >
                  下载原文件
                </a>
              ) : (
                <span className={`${btn} text-center text-[#6d7078]`}>暂无文件</span>
              )}
            </div>
            {node.type === "image" && node.url && (
              <div className="flex items-center gap-2">
                <span className="flex-none text-xs text-[#6d7078]">下载格式</span>
                <div
                  role="group"
                  aria-label="下载格式，选一次记住"
                  title="选一次记住，以后点下载直接按这个格式下载"
                  className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg border border-[#2e3038] bg-[#22242a] p-0.5"
                >
                  {DOWNLOAD_FORMATS.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      aria-label={`下载格式 ${f.label}`}
                      aria-pressed={downloadFormat === f.id}
                      className={`min-h-[36px] rounded-md px-1 text-[12.5px] ${
                        downloadFormat === f.id
                          ? "bg-[#4d7186] font-semibold text-white"
                          : "text-[#a2a6ae] hover:bg-[#2b2e35] hover:text-[#eceef1]"
                      }`}
                      onClick={() => chooseDownloadFormat(f.id)}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {downloadError && (
              <p role="alert" className="text-xs leading-relaxed text-[#ff9d9d]">
                {downloadError}
              </p>
            )}
          </div>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className={btn} onClick={onDuplicate}>
          复制节点
        </button>
        <button
          type="button"
          className="rounded-lg bg-[#4a2430] px-3 py-2 text-sm text-[#ffb4c0]"
          onClick={onDelete}
        >
          删除节点
        </button>
      </div>
      <p className="text-xs leading-relaxed text-[#6d7078]">
        拖节点移动；按住 Ctrl 点击多个节点可多选，拖任意一个一起移动，再 Ctrl+点击移出多选；拖节点两侧小圆点连线；按住空格拖动框选；右上角小叉删除。拖面板左边缘可拉宽放大图片，面板里上下滚动（或按住图片往上拉）看完整图片和下方内容；生成结果直接替换本节点，不新开节点。
      </p>
    </div>
  );
}

function SettingsForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: ApiResponse<typeof api, "getSettings">;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [provider, setProvider] = useState<"muse" | "third">(initial.provider);
  const [apiUrl, setApiUrl] = useState(initial.apiUrl);
  const [apiKey, setApiKey] = useState("");
  const [imageModel, setImageModel] = useState(initial.imageModel);
  const [videoModel, setVideoModel] = useState(initial.videoModel);
  const [textModel, setTextModel] = useState(initial.textModel);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputCls =
    "w-full rounded-lg border border-[#2e3038] bg-[#22242a] px-2.5 py-2 text-sm outline-none";
  // 保存并退出：点保存按钮、或点弹窗以外的遮罩，都先保存再关；
  // 校验没过或保存失败就留在弹窗里把原因显示出来，不丢已填的内容
  const saveAndClose = async () => {
    if (saving) return;
    if (provider === "third" && !apiUrl.trim()) {
      setError("切到第三方模型要先填 API 地址");
      return;
    }
    if (provider === "third" && !apiKey.trim() && !initial.hasKey) {
      setError("切到第三方模型要先填 API Key");
      return;
    }
    setSaving(true);
    try {
      await api.saveSettings({ provider, apiUrl, apiKey, imageModel, videoModel, textModel });
      onSaved();
    } catch (e) {
      setError(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-label="模型设置"
      onClick={() => void saveAndClose()}
    >
      <div
        className="max-h-[92vh] w-[min(520px,94vw)] overflow-y-auto rounded-2xl border border-[#363943] bg-[#1d1f24] p-5 thin-scroll"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-base font-medium">模型设置</h2>
          <button
            type="button"
            aria-label="关闭设置"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-lg hover:bg-[#2b2e35]"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <p className="mb-4 text-[13px] leading-relaxed text-[#a2a6ae]">
          默认用 Muse 自带的图片、视频、文本模型。想接第三方模型时，在下面填接入信息并切换过去。
        </p>
        <div className="mb-4 grid grid-cols-2 gap-2">
          <button
            type="button"
            aria-pressed={provider === "muse"}
            className={`rounded-xl border px-3 py-3 text-sm ${
              provider === "muse"
                ? "border-[#6cb8dc] bg-[#6cb8dc]/15"
                : "border-[#2e3038] bg-[#22242a]"
            }`}
            onClick={() => setProvider("muse")}
          >
            Muse 自带模型（默认）
          </button>
          <button
            type="button"
            aria-pressed={provider === "third"}
            className={`rounded-xl border px-3 py-3 text-sm ${
              provider === "third"
                ? "border-[#6cb8dc] bg-[#6cb8dc]/15"
                : "border-[#2e3038] bg-[#22242a]"
            }`}
            onClick={() => setProvider("third")}
          >
            第三方模型
          </button>
        </div>
        <div className="space-y-3">
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">API 地址（OpenAI 兼容，如 https://api.example.com/v1）</span>
            <input {...FIELDS.saveSettings.apiUrl} aria-label="第三方 API 地址" value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://…" className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">
              API Key{initial.hasKey ? `（已保存，尾号 ${initial.keyTail}，留空不改）` : ""}
            </span>
            <input {...FIELDS.saveSettings.apiKey} aria-label="第三方 API Key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="sk-…" className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">图片模型名</span>
            <input {...FIELDS.saveSettings.imageModel} aria-label="第三方图片模型名" value={imageModel} onChange={(e) => setImageModel(e.target.value)} className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">视频模型名</span>
            <input {...FIELDS.saveSettings.videoModel} aria-label="第三方视频模型名" value={videoModel} onChange={(e) => setVideoModel(e.target.value)} className={inputCls} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-[#6d7078]">文本模型名</span>
            <input {...FIELDS.saveSettings.textModel} aria-label="第三方文本模型名" value={textModel} onChange={(e) => setTextModel(e.target.value)} className={inputCls} />
          </label>
        </div>
        {error && <p className="mt-3 text-sm text-[#ffb4c0]">{error}</p>}
        <button
          type="button"
          disabled={saving}
          className="mt-5 w-full rounded-xl bg-[#6cb8dc] py-2.5 text-sm font-medium text-white disabled:opacity-50"
          onClick={() => void saveAndClose()}
        >
          {saving ? "保存中…" : "保存设置"}
        </button>
      </div>
    </div>
  );
}

function Model3D() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rotRef = useRef({ x: -0.5, y: 0.7 });
  const dragRef2 = useRef<{ x: number; y: number } | null>(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, rect.width * dpr);
    canvas.height = Math.max(1, rect.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const verts: [number, number, number][] = [
      [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
      [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
    ];
    const edges: [number, number][] = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ];
    const { x: rx, y: ry } = rotRef.current;
    const scale = Math.min(rect.width, rect.height) * 0.32;
    const projected = verts.map(([x, y, z]) => {
      const x1 = x * Math.cos(ry) + z * Math.sin(ry);
      const z1 = -x * Math.sin(ry) + z * Math.cos(ry);
      const y2 = y * Math.cos(rx) - z1 * Math.sin(rx);
      const z2 = y * Math.sin(rx) + z1 * Math.cos(rx);
      const persp = 3.2 / (3.2 + z2 * 0.35);
      return [rect.width / 2 + x1 * scale * persp, rect.height / 2 + y2 * scale * persp] as const;
    });
    ctx.strokeStyle = "#6cb8dc";
    ctx.lineWidth = 1.6;
    for (const [a, b] of edges) {
      const pa = projected[a];
      const pb = projected[b];
      if (!pa || !pb) continue;
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.stroke();
    }
    ctx.fillStyle = "#c9ccd2";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("拖动旋转 3D 模型", rect.width / 2, rect.height - 12);
  }, []);

  useEffect(() => {
    draw();
    const onResize = () => draw();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [draw]);

  return (
    <canvas
      ref={canvasRef}
      aria-label="3D 模型预览，拖动旋转"
      className="h-full w-full cursor-move bg-[#14171e]"
      style={{ touchAction: "none" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        dragRef2.current = { x: e.clientX, y: e.clientY };
      }}
      onPointerMove={(e) => {
        if (!dragRef2.current) return;
        rotRef.current = {
          x: rotRef.current.x + (e.clientY - dragRef2.current.y) * 0.01,
          y: rotRef.current.y + (e.clientX - dragRef2.current.x) * 0.01,
        };
        dragRef2.current = { x: e.clientX, y: e.clientY };
        draw();
      }}
      onPointerUp={() => {
        dragRef2.current = null;
      }}
    />
  );
}
