// Privileged host handlers for 无限画布.
//
// Media bytes live twice: in ctx.blobs for display, and as plain files under
// this space's media/ folder so a spawned generation agent can pass the real
// reference images to the media tools (blobs have no read-bytes API).
// Third-party model calls (only when the user configures them in 设置) need
// outbound fetch, which portable action code does not have.
//
// Local media files are written and read in chunks. A single privileged call
// carrying a whole multi-megabyte base64 payload can be refused before the
// handler runs (that is how 图11, a 3.26MB PNG, silently lost its local file
// twice), so no call here ever carries more than ~600k base64 characters.

import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

import { isPackageFile, MEDIA_ROOT, SPACE_ROOT } from "./package-files";

function safePath(rel: string): string {
  const abs = resolve(join(MEDIA_ROOT, rel));
  if (!abs.startsWith(MEDIA_ROOT + "/")) {
    throw new Error("路径不合法");
  }
  return abs;
}

/**
 * 原版资料包只能读精确白名单里的源码/文档/示例图。
 * 数据库、media、blobs、密钥和任意其它文件都读不到。
 */
function safePackagePath(rel: string): string {
  if (!isPackageFile(rel)) {
    throw new Error("这个文件不在原版资料包白名单里");
  }
  const abs = resolve(join(SPACE_ROOT, rel));
  if (!abs.startsWith(SPACE_ROOT + "/")) {
    throw new Error("路径不合法");
  }
  return abs;
}

export const privileged = definePrivilegedContracts({
  writeMediaChunk: {
    request: z.object({
      relPath: z.string().min(1).max(300),
      // 600k base64 chars ≈ 450KB of bytes per call, far below any
      // single-call payload ceiling.
      dataBase64: z.string().min(1).max(700_000),
      // Positional write: retrying the same chunk rewrites the same
      // bytes at the same offset instead of appending a second copy.
      offset: z.number().int().min(0),
    }),
    response: z.object({ absPath: z.string(), size: z.number() }),
    capabilities: ["filesystem.write"],
    timeoutMs: 120_000,
  },
  readMediaChunk: {
    request: z.object({
      relPath: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(500_000),
    }),
    response: z.object({
      dataBase64: z.string(),
      totalBytes: z.number(),
      nextOffset: z.number(),
    }),
    capabilities: ["filesystem.read"],
    timeoutMs: 120_000,
  },
  renameMedia: {
    request: z.object({
      fromRel: z.string().min(1).max(300),
      toRel: z.string().min(1).max(300),
    }),
    response: z.object({ absPath: z.string(), size: z.number() }),
    capabilities: ["filesystem.write"],
    timeoutMs: 30_000,
  },
  deleteMedia: {
    request: z.object({ relPath: z.string().min(1).max(300) }),
    response: z.object({ ok: z.boolean() }),
    capabilities: ["filesystem.write"],
    timeoutMs: 30_000,
  },
  hashMedia: {
    request: z.object({ relPath: z.string().min(1).max(300) }),
    response: z.object({
      exists: z.boolean(),
      size: z.number(),
      sha256: z.string(),
    }),
    capabilities: ["filesystem.read"],
    timeoutMs: 60_000,
  },
  statMedia: {
    request: z.object({ relPath: z.string().min(1).max(300) }),
    response: z.object({ exists: z.boolean(), size: z.number() }),
    capabilities: ["filesystem.read"],
    timeoutMs: 30_000,
  },
  fetchThird: {
    request: z.object({
      url: z.string().url().max(2000),
      method: z.enum(["GET", "POST"]),
      headers: z.record(z.string(), z.string()),
      body: z.string().max(40_000_000).optional(),
    }),
    response: z.object({ status: z.number(), body: z.string() }),
    capabilities: ["network.fetch"],
    timeoutMs: 300_000,
  },
  fetchBinary: {
    request: z.object({ url: z.string().url().max(4000) }),
    response: z.object({
      dataBase64: z.string(),
      contentType: z.string(),
    }),
    capabilities: ["network.fetch"],
    timeoutMs: 300_000,
  },
  readPackageChunk: {
    request: z.object({
      relPath: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(500_000),
    }),
    response: z.object({
      dataBase64: z.string(),
      totalBytes: z.number(),
      nextOffset: z.number(),
    }),
    capabilities: ["filesystem.read"],
    timeoutMs: 120_000,
  },
});

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  async writeMediaChunk(args) {
    const abs = safePath(args.relPath);
    await mkdir(dirname(abs), { recursive: true });
    const bytes = Buffer.from(args.dataBase64, "base64");
    let handle;
    try {
      handle = await open(abs, "r+");
    } catch {
      handle = await open(abs, "w+");
    }
    try {
      if (args.offset === 0) await handle.truncate(0);
      await handle.write(bytes, 0, bytes.length, args.offset);
      const info = await handle.stat();
      return { absPath: abs, size: info.size };
    } finally {
      await handle.close();
    }
  },
  async renameMedia(args) {
    const from = safePath(args.fromRel);
    const to = safePath(args.toRel);
    await mkdir(dirname(to), { recursive: true });
    await rename(from, to);
    const info = await stat(to);
    return { absPath: to, size: info.size };
  },
  async deleteMedia(args) {
    const abs = safePath(args.relPath);
    try {
      await unlink(abs);
    } catch {
      // Already gone is fine.
    }
    return { ok: true };
  },
  async readMediaChunk(args) {
    const abs = safePath(args.relPath);
    const info = await stat(abs);
    const totalBytes = info.size;
    if (args.offset >= totalBytes) {
      return { dataBase64: "", totalBytes, nextOffset: totalBytes };
    }
    const length = Math.min(args.length, totalBytes - args.offset);
    const handle = await open(abs, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, args.offset);
      return {
        dataBase64: buffer.subarray(0, bytesRead).toString("base64"),
        totalBytes,
        nextOffset: args.offset + bytesRead,
      };
    } finally {
      await handle.close();
    }
  },
  async hashMedia(args) {
    const abs = safePath(args.relPath);
    try {
      const bytes = await readFile(abs);
      return {
        exists: true,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    } catch {
      return { exists: false, size: 0, sha256: "" };
    }
  },
  async statMedia(args) {
    const abs = safePath(args.relPath);
    try {
      const info = await stat(abs);
      return { exists: info.isFile(), size: info.isFile() ? info.size : 0 };
    } catch {
      return { exists: false, size: 0 };
    }
  },
  async fetchThird(args) {
    const res = await fetch(args.url, {
      method: args.method,
      headers: args.headers,
      body: args.method === "POST" ? args.body : undefined,
      signal: AbortSignal.timeout(280_000),
    });
    const body = await res.text();
    return { status: res.status, body: body.slice(0, 20_000_000) };
  },
  async fetchBinary(args) {
    const res = await fetch(args.url, {
      signal: AbortSignal.timeout(280_000),
    });
    if (!res.ok) {
      throw new Error(`下载生成结果失败：HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > 80 * 1024 * 1024) {
      throw new Error("生成结果文件过大");
    }
    return {
      dataBase64: Buffer.from(bytes).toString("base64"),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  },
  async readPackageChunk(args) {
    const abs = safePackagePath(args.relPath);
    const info = await stat(abs);
    if (!info.isFile()) throw new Error("资料包文件不存在");
    const totalBytes = info.size;
    if (args.offset >= totalBytes) {
      return { dataBase64: "", totalBytes, nextOffset: totalBytes };
    }
    const length = Math.min(args.length, totalBytes - args.offset);
    const handle = await open(abs, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, args.offset);
      return {
        dataBase64: buffer.subarray(0, bytesRead).toString("base64"),
        totalBytes,
        nextOffset: args.offset + bytesRead,
      };
    } finally {
      await handle.close();
    }
  },
});
