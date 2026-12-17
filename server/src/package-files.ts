// 安装适配与原版资料包白名单。
//
// 换到另一个 Muse 账号安装时，只需要核对这里的 SPACE_ROOT /
// SPACE_SLUG 是否指向新空间的真实目录与 slug。不要把绝对路径再散写
// 回 actions.ts / privileged.ts。
//
// PACKAGE_FILES 是「下载原版安装资料包」的精确白名单：只含源码、
// 配置、迁移、交接文档和内置示例图。当前用户的私人素材、节点数据、
// 资产库、数据库、生成记录、密钥、构建产物和审计记录永远不能加入。
// 新增源码文件、迁移、示例资源或规则文档时，必须同步更新这里、
// 《02-资料包清单与隐私边界.md》和《01-全部规则与使用逻辑.md》。

export const SPACE_SLUG = "wu-xian-hua-bu";
export const SPACE_ROOT = "/home/hatch/workspace/ts-spaces/wu-xian-hua-bu";
export const MEDIA_ROOT = `${SPACE_ROOT}/media`;

export const PACKAGE_FILES = [
  "00-先看我-安装说明.md",
  "01-全部规则与使用逻辑.md",
  "02-资料包清单与隐私边界.md",
  "03-给接手Muse的原版重建指令.md",
  "AGENTS.md",
  "DATA-PLAN.md",
  "space.json",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.base.json",
  "client/build.mjs",
  "client/index.html",
  "client/tsconfig.json",
  "client/src/App.tsx",
  "client/src/api.ts",
  "client/src/globals.d.ts",
  "client/src/main.tsx",
  "client/src/theme.css",
  "client/src/types.ts",
  "client/src/assets/examples/model-base.webp",
  "client/src/assets/examples/top-white-shirt.webp",
  "client/src/assets/examples/top-knit.webp",
  "client/src/assets/examples/pants-jeans.webp",
  "client/src/assets/examples/skirt-black.webp",
  "client/src/assets/examples/shoes-sneakers.webp",
  "client/src/assets/examples/shoes-heels.webp",
  "client/src/assets/examples/accessory-necklace.webp",
  "server/tsconfig.json",
  "server/src/actions.ts",
  "server/src/package-files.ts",
  "server/src/privileged.ts",
  "server/src/schema.ts",
  "drizzle/0001_initial.sql",
  "drizzle/0002_canvas_tables.sql",
  "drizzle/0003_add_job_sent_refs.sql",
  "drizzle/0004_add_asset_thumb.sql",
  "drizzle/meta/_journal.json",
] as const;

export type PackageFile = (typeof PACKAGE_FILES)[number];

const PACKAGE_FILE_SET = new Set<string>(PACKAGE_FILES);

export function isPackageFile(relPath: string): relPath is PackageFile {
  return PACKAGE_FILE_SET.has(relPath);
}
