export type NodeType = "image" | "video" | "audio" | "text" | "note" | "model3d";

/**
 * 同一次生成挂在同一个节点里的一个结果（2026-12-14 规则）。
 * 一次生成 2–4 张/条时，全部结果都进目标节点的 variants，
 * 节点上用 1/2 标记和左右箭头切换，详情里点缩略图选；
 * 不能只把第一张进节点、其余结果悄悄压进资产库让人找不到。
 */
export interface MediaVariant {
  assetId: string;
  url: string;
  contentType?: string;
  mediaW?: number;
  mediaH?: number;
  duration?: number;
}

export interface CanvasNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  text?: string;
  assetId?: string;
  url?: string;
  contentType?: string;
  mediaW?: number;
  mediaH?: number;
  duration?: number;
  /**
   * 同一次生成的全部结果（只在多于一个时存）。节点当前的
   * assetId/url/contentType/mediaW/mediaH/duration 永远镜像
   * variants[variantIndex]。切换只换当前结果，不换节点 id、
   * 固定引用编号 refNo、标题、位置和连线。
   * 2026-12-14 续修（用户反馈「素材库只有一个标号，但是
   * 上游是有两种图」）：同组每张在篮筐/@引用里各有子标号
   * （基础号 图32 的两张是 图32-1、图32-2），下游篮筐
   * 两张都出现；提示词 @图32-1 只发第一张，不写 @ 时
   * 两张一起发。旧写法 @图32 指当前选中的那张。
   */
  variants?: MediaVariant[];
  /** 当前选中的是 variants 里的第几个（从 0 数） */
  variantIndex?: number;
  prompt?: string;
  /**
   * 图片节点的固定引用编号（@图N 里的 N，2026-12-13 规则）。
   * 节点第一次出现时分配一次，之后永远不变、永不复用：删掉别的
   * 节点、恢复回收站、复制节点都不能让已有图片换编号。篮筐、
   * 节点标题旁、@预选框、提示词标签和生成解析用的都是这一个号，
   * 四处必须一致。以前编号按节点顺序现算，删掉前面的节点后后面
   * 全部重排，草稿里存的 @图18 就对不上篮筐里的 @图8 了。
   */
  refNo?: number;
  color?: string;
  hidden?: boolean;
  locked?: boolean;
  generating?: boolean;
  /** 本次生成开始时间（毫秒），节点上显示已用时长用 */
  genStartedAt?: number;
  /**
   * 本次生成的任务号（客户端发送前预先发号，随画布保存）。
   * 生成中点「取消生成」按这个号取消：刷新过页面、或生成请求
   * 还没在服务端建任务时，也能准确取消这一次，不误伤别的任务。
   */
  genJobId?: string;
  /**
   * 上次生成失败/被取消的原因，常驻显示在节点上（不靠一闪而过的 toast），
   * 直到用户关掉、重新生成或生成成功。genErrorJobId 记对应任务，
   * 关掉后轮询不会把同一条失败又贴回来。
   */
  genError?: string;
  genErrorJobId?: string;
  /**
   * 替换生成开始前本节点原来的图片/视频。生成中节点先空着显示进度，
   * 结果好了直接填回本节点；生成失败（哪怕中途刷新过页面）把原图
   * 恢复回本节点，不另开节点展示旧图。
   */
  genPrev?: {
    assetId?: string;
    url?: string;
    contentType?: string;
    mediaW?: number;
    mediaH?: number;
    duration?: number;
    prompt?: string;
    /** 原节点同组多张/多条结果，取消/失败恢复时整组一起回来 */
    variants?: MediaVariant[];
    variantIndex?: number;
  };
}

/**
 * 节点里可切换的全部结果：只认形状对、assetId 不重复的条目。
 * 当前图不在名单里（旧数据/导入文件对不上）时返回空数组，
 * 界面就不显示切换入口，绝不拿一张对不上的图冒充当前结果。
 */
export function nodeVariants(node: CanvasNode): MediaVariant[] {
  if (!Array.isArray(node.variants) || node.variants.length < 2) return [];
  const seen = new Set<string>();
  const variants: MediaVariant[] = [];
  for (const variant of node.variants) {
    if (
      !variant ||
      typeof variant.assetId !== "string" ||
      !variant.assetId ||
      typeof variant.url !== "string" ||
      !variant.url ||
      seen.has(variant.assetId)
    ) {
      continue;
    }
    seen.add(variant.assetId);
    variants.push(variant);
  }
  if (variants.length < 2) return [];
  if (node.assetId && !seen.has(node.assetId)) return [];
  return variants;
}

/** 当前选中的是第几个结果（从 0 数）；以当前 assetId 为准，不只信存的下标。 */
export function nodeVariantIndex(
  node: CanvasNode,
  variants: MediaVariant[] = nodeVariants(node),
): number {
  const byAsset = variants.findIndex((variant) => variant.assetId === node.assetId);
  if (byAsset >= 0) return byAsset;
  if (
    typeof node.variantIndex === "number" &&
    Number.isInteger(node.variantIndex) &&
    node.variantIndex >= 0 &&
    node.variantIndex < variants.length
  ) {
    return node.variantIndex;
  }
  return 0;
}

/**
 * 一个节点占着的全部媒体 assetId：当前结果 + 同组其余结果。
 * 轮询补回、回收站、彻底删除都按这份名单核对，免得节点里
 * 挂着的第二张被当成「不在画布上」另建节点或被彻底删除漏掉。
 */
export function nodeMediaAssetIds(node: CanvasNode): string[] {
  const ids = new Set<string>();
  if (node.assetId) ids.add(node.assetId);
  for (const variant of nodeVariants(node)) ids.add(variant.assetId);
  return [...ids];
}

/**
 * 一个节点牵着的全部素材 assetId：当前结果 + 同组其余结果 +
 * 生成中暂存的原图（genPrev 及其同组结果）。资产库/回收站
 * 分类、轮询补回、彻底删除都按这份名单核对，免得生成中被删
 * 的原图被轮询塞回画布、或彻底删除时漏清文件。
 */
export function nodeAllAssetIds(node: CanvasNode): string[] {
  const ids = new Set(nodeMediaAssetIds(node));
  if (node.genPrev?.assetId) ids.add(node.genPrev.assetId);
  for (const variant of node.genPrev?.variants ?? []) ids.add(variant.assetId);
  return [...ids];
}

/** 节点四边的连线接头 */
export type PortSide = "top" | "right" | "bottom" | "left";

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  /** 连线从源节点哪边的接头出发（旧数据没有，默认右侧） */
  fromSide?: PortSide;
  /** 连线接到目标节点哪边的接头（旧数据没有，默认左侧） */
  toSide?: PortSide;
}

/**
 * 逆流水追溯可用素材：连线 from -> to 表示水流方向，点中一个节点时，
 * 素材篮筐只装该节点的祖先——逆着水流往上游追溯到的每一个节点都进
 * 篮筐，包括直接上游（哪怕它自己也是由上游生成的中间节点、哪怕被点
 * 的节点已经生成过）。绝不走任何顺流边：祖先分出去的其它支流不进
 * 篮筐，不管它是从直接上游还是更上游分出去的。
 *
 * 例：a->b、c->b、b->d、b->e、d->f，点 f 时篮筐只有 a、b、c、d：
 * d 是 f 的直接上游，照样进篮筐；e 是 b 分出去的支流（顺流方向），
 * 不进。又如 1->2、2->4、3->4、2->7、3->7，点 7 时逆水只有 1、2、3，
 * 4 是从直接上游 2、3 顺水流出去的，不出现。
 * 结果按画布节点顺序返回；有环也不会死循环。
 */
export function upstreamMaterialIds(
  orderedNodeIds: string[],
  edges: CanvasEdge[],
  nodeId: string,
): string[] {
  const parentsOf = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    parentsOf.set(edge.to, [...(parentsOf.get(edge.to) ?? []), edge.from]);
  }

  // 只逆流往上游走，收集全部祖先；不补任何支流
  const ancestors = new Set<string>();
  const stack = [...(parentsOf.get(nodeId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || id === nodeId || ancestors.has(id)) continue;
    ancestors.add(id);
    stack.push(...(parentsOf.get(id) ?? []));
  }
  return orderedNodeIds.filter((id) => ancestors.has(id));
}

export interface Subject {
  id: string;
  name: string;
  assetId: string;
  url: string;
  mediaW: number;
  mediaH: number;
}

/** 输入框草稿：边打字边存进画布文档，离开再回来还在。 */
export interface ComposerDraft {
  text: string;
  updatedAt: number;
}

/** 回收站一条：一次删除的全部节点、相关连线和输入框草稿，恢复时一起回来。 */
export interface TrashEntry {
  id: string;
  deletedAt: number;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  drafts?: Record<string, ComposerDraft>;
}

/** 删除日志一条：删了什么、什么时候删/恢复/彻底删除，事后能查。 */
export interface DeletionLogEntry {
  at: number;
  action: "delete" | "restore" | "purge";
  titles: string[];
}

export interface CanvasDoc {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  viewport: { x: number; y: number; scale: number };
  subjects: Subject[];
  /** 回收站：删除的节点先放这里，可恢复；彻底删除才真的没了。 */
  trash?: TrashEntry[];
  /** 删除/恢复/彻底删除的日志，最多留最近 100 条。 */
  deletionLog?: DeletionLogEntry[];
  /**
   * 用户在回收站里明确彻底删除过的生成结果 assetId。只有这种明确删除
   * 才会让生成结果不再回到画布；交付过本身不构成删除理由。
   */
  purgedAssetIds?: string[];
  /**
   * 已被新结果替换掉、不再单独占一个节点的生成结果 assetId
   * （2026-12-13 规则：生成/替换结果直接填回原节点，不新开节点
   * 窗口展示，被替换的旧图也不以「之前的图片」节点补回画布）。
   * 旧图不在画布上了，按 2026-12-15 规则进回收站（资产库只
   * 保留画布在用的），用户可在回收站恢复到画布或彻底删除。
   * 例外（2026-12-14）：同一次生成的多张结果全部挂回目标节点
   * 的 variants 里切换，不进这个名单；旧画布里已被记进名单的
   * 第二张，打开时按生成任务记录自动挂回原节点并从名单移除。
   */
  replacedAssetIds?: string[];
  /**
   * 生成内容持久规则版本。旧画布首次按新规则打开时，把回收站里之前的
   * 图片/视频一并恢复到画布；之后用户再删除的才留在回收站。
   */
  mediaPersistenceVersion?: number;
  /**
   * 底部输入框的文字草稿，按归属分开存：键是节点 id，
   * 没选中节点时键是 "__canvas__"。随画布自动保存到服务器。
   */
  composerDrafts?: Record<string, ComposerDraft>;
  /**
   * 下一个可分配的图片引用编号（@图N）。只增不减，删掉的图占的
   * 号不回收，免得旧草稿里的 @图N 指到一张新图上。
   */
  nextRefNo?: number;
}

const isValidRefNo = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * 给所有图片节点补齐固定引用编号（见 CanvasNode.refNo）。
 * 已有编号的原样保留；没编号/编号重复的（新节点、复制出来的节点、
 * 导入的旧画布）按顺序领新号，号从 nextRefNo 往后发、不复用旧号。
 * 整张画布都没有编号的旧数据：先按当前顺序给已有图片的节点发号，
 * 和用户现在篮筐里看到的编号一致，再给空图片节点和回收站里的图发号。
 * 没有要补的就原样返回同一个 doc，不触发多余保存。
 */
export function ensureStableRefNumbers(doc: CanvasDoc): {
  doc: CanvasDoc;
  changed: boolean;
} {
  const trash = doc.trash ?? [];
  const allNodes = [...doc.nodes, ...trash.flatMap((entry) => entry.nodes)];
  const keepers = new Set<CanvasNode>();
  const used = new Set<number>();
  let maxRefNo = 0;
  for (const node of allNodes) {
    if (node.type !== "image" || !isValidRefNo(node.refNo)) continue;
    if (used.has(node.refNo)) continue;
    used.add(node.refNo);
    keepers.add(node);
    if (node.refNo > maxRefNo) maxRefNo = node.refNo;
  }
  const pending = allNodes.filter(
    (node) => node.type === "image" && !keepers.has(node),
  );
  const counterStale =
    isValidRefNo(doc.nextRefNo) && doc.nextRefNo <= maxRefNo;
  if (pending.length === 0 && !counterStale) {
    return { doc, changed: false };
  }
  let next = Math.max(
    isValidRefNo(doc.nextRefNo) ? doc.nextRefNo : 1,
    maxRefNo + 1,
  );
  const canvasPending = pending.filter((node) => doc.nodes.includes(node));
  const trashPending = pending.filter((node) => !doc.nodes.includes(node));
  // 旧画布第一次发号：已有图片的先按当前顺序领号，保住篮筐现编号
  const ordered =
    used.size === 0
      ? [
          ...canvasPending.filter((node) => node.assetId),
          ...canvasPending.filter((node) => !node.assetId),
          ...trashPending.filter((node) => node.assetId),
          ...trashPending.filter((node) => !node.assetId),
        ]
      : [...canvasPending, ...trashPending];
  const assigned = new Map<CanvasNode, number>();
  for (const node of ordered) {
    assigned.set(node, next);
    next += 1;
  }
  const withRefNo = (node: CanvasNode): CanvasNode => {
    const refNo = assigned.get(node);
    return refNo === undefined ? node : { ...node, refNo };
  };
  return {
    doc: {
      ...doc,
      nodes: doc.nodes.map(withRefNo),
      trash: trash.map((entry) => ({
        ...entry,
        nodes: entry.nodes.map(withRefNo),
      })),
      nextRefNo: next,
    },
    changed: true,
  };
}

/**
 * 把旧草稿/旧提示词里对不上图的 @图N 对回正确的图（2026-12-13）。
 * 编号改固定之前，删节点会让图片重排，存下来的 @图18 可能已经
 * 没有对应的图，而它真正指的那张在篮筐里变成了 @图8。对回的
 * 条件必须唯一、不能猜：这段文字只有一个对不上的 @引用，且
 * 归属节点逆流水追溯到的素材里恰好只有一张还没被文字里其它
 * @引用指到——那张就是它。对不上又不唯一的原样留着，生成时
 * 仍按旧规则报错取消，绝不拿错图。
 */
export function healStaleMentions(doc: CanvasDoc): {
  doc: CanvasDoc;
  healed: { from: string; to: string }[];
} {
  const byRefNo = new Map<number, CanvasNode>();
  for (const node of doc.nodes) {
    if (node.type === "image" && node.assetId && isValidRefNo(node.refNo)) {
      byRefNo.set(node.refNo, node);
    }
  }
  const healed: { from: string; to: string }[] = [];
  const healText = (text: string, ownerId: string): string => {
    // 带子标号的 @图32-1 是新写法、指具体那张，不参与旧号对回，
    // 免得把它的基础号当旧号改掉、子标号挂到别的图上
    const tokens = [...new Set([...text.matchAll(/@图(\d+)(?!-\d)/g)].map((m) => Number(m[1])))];
    const unresolved = tokens.filter((num) => !byRefNo.has(num));
    if (unresolved.length !== 1) return text;
    const resolved = new Set(tokens.filter((num) => byRefNo.has(num)));
    const upstreamIds = new Set(
      upstreamMaterialIds(doc.nodes.map((n) => n.id), doc.edges, ownerId),
    );
    const candidates = doc.nodes.filter(
      (node) =>
        upstreamIds.has(node.id) &&
        node.type === "image" &&
        node.assetId &&
        isValidRefNo(node.refNo) &&
        !resolved.has(node.refNo),
    );
    if (candidates.length !== 1) return text;
    const target = candidates[0];
    if (!target || !isValidRefNo(target.refNo)) return text;
    const from = `图${unresolved[0]}`;
    const to = `图${target.refNo}`;
    if (!healed.some((h) => h.from === from && h.to === to)) {
      healed.push({ from, to });
    }
    return text.replace(new RegExp(`@${from}(?![\\d-])`, "g"), `@${to}`);
  };

  let changed = false;
  const nodes = doc.nodes.map((node) => {
    if (!node.prompt) return node;
    const prompt = healText(node.prompt, node.id);
    if (prompt === node.prompt) return node;
    changed = true;
    return { ...node, prompt };
  });
  const nodeIds = new Set(doc.nodes.map((node) => node.id));
  const composerDrafts = { ...doc.composerDrafts };
  for (const [key, entry] of Object.entries(composerDrafts)) {
    if (!nodeIds.has(key)) continue;
    const text = healText(entry.text, key);
    if (text !== entry.text) {
      changed = true;
      composerDrafts[key] = { ...entry, text };
    }
  }
  return {
    doc: changed ? { ...doc, nodes, composerDrafts } : doc,
    healed,
  };
}

export const emptyDoc = (): CanvasDoc => ({
  nodes: [],
  edges: [],
  viewport: { x: 60, y: 60, scale: 1 },
  subjects: [],
  composerDrafts: {},
  trash: [],
  deletionLog: [],
  purgedAssetIds: [],
  replacedAssetIds: [],
  mediaPersistenceVersion: 1,
  nextRefNo: 1,
});

export const uid = (p: string) =>
  `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`;

/** 按真实长宽比定框：长边不超过 maxDim，完整显示不裁切。 */
export function frameFor(mediaW: number, mediaH: number, maxDim = 320): { w: number; h: number } {
  if (!mediaW || !mediaH) return { w: 260, h: 200 };
  const ratio = mediaW / mediaH;
  if (ratio >= 1) {
    const w = Math.min(maxDim, Math.max(180, mediaW / 4));
    return { w: Math.round(w), h: Math.round(w / ratio) };
  }
  const h = Math.min(maxDim + 80, Math.max(200, mediaH / 4));
  return { w: Math.round(h * ratio), h: Math.round(h) };
}

export const DIRECTOR_BOX: { group: string; options: string[] }[] = [
  { group: "相机", options: ["电影机", "单反", "胶片机", "手机拍摄", "长焦", "广角", "微距", "复古镜头"] },
  { group: "配色", options: ["冷调", "暖调", "复古胶片", "黑白", "高饱和", "低饱和", "青橙调", "莫兰迪"] },
  { group: "风格", options: ["电影感", "动漫", "日系清新", "赛博朋克", "复古港风", "极简", "时尚大片", "纪实"] },
  { group: "运镜", options: ["推镜", "拉镜", "环绕", "跟随", "摇镜", "升降", "手持跟拍", "固定机位"] },
];

export const DIRECTOR_STAGE: { group: string; options: string[] }[] = [
  { group: "景别", options: ["特写", "近景", "中景", "全景", "远景"] },
  { group: "角度", options: ["平视", "俯拍", "仰拍", "侧面", "背面", "过肩"] },
  { group: "焦段", options: ["24mm", "35mm", "50mm", "85mm", "135mm"] },
];

export const ADAPT_NOTICE =
  "这是即梦提示词，已按 Muse 写法适配：参考图会真正传给模型，服装死保原款、不改款式颜色图案版型；内容多时自动分步换装。";

export function looksLikeJimeng(text: string): boolean {
  return /即梦|Seedream|Seedance|\[image\]|\[图片\]|\d+\s*积分/i.test(text);
}
