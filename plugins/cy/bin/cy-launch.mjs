#!/usr/bin/env node
// cy 的 node 版薄启动器（只用 Node 内置模块，不需要 node_modules）。
//
//   node cy-launch.mjs <参数…>          参数原样转给单文件程序，如 `mcp`、`hook SessionStart`
//
// 和 packages/cli/launcher/ 下的 C#（cy.exe）、sh（cy）版以及本目录的 PowerShell 版（cy.ps1）是同一套
// `<CY_HOME>/bin` 约定（见 docs/15-单文件程序.md 第 4 节）：
//   versions/cy-<版本>-<sha256 前 12 位>[.exe]   每个版本一个文件，永不覆盖
//   current.json                                  指针（原子替换）
//   install.lock                                  安装锁（独占创建；15 分钟没人碰视为残留）
//   cy[.exe]                                      原生启动器的副本（固定路径）
//
// 每次启动：
//   1. 指针指向的文件存在、文件名与指针里的版本和校验和对得上、大小对得上 → 直接用（不联网）。
//   2. 否则取安装锁 → 从 Hub 读 `/dl/single-manifest.json` → 选本机平台 → 下载（gzip 优先、可续传、最多 3 次）→
//      校验 sha256 → 放进 versions/ → 原子替换指针。别的进程正在装就等它装完直接用（并发首次启动只下载一次）。
//      `hook` 角色不等下载：程序还没装好时直接以 0 退出（钩子不能卡住客户端）。
//   3. `mcp` 角色：确保常驻进程 cyd 在运行（已配对、没有存活的 cyd 时才拉起；拉起前取一把“拉起锁”，
//      同一台设备上多个客户端同时启动也只拉起一个），然后以 MCP 角色运行程序。
//   4. 下载失败时，`mcp` 角色不直接退出，而是起一个只有一个工具的临时 MCP 服务，把原因和办法用人话告诉用户。
//
// 另有一个一次性命令 `--cy-install-from-github <owner>/<repo>[@<tag>]`：用本机登录的 gh 从（私有）GitHub Release
// 预装程序，见下面“从 GitHub Release 取程序”一节。
//
// 清单地址按顺序取第一个有的：环境变量 CY_DIST_URL（开发用）→ Hub 地址（CY_HUB_URL，或 Claude Code 插件配置
// hub_url 导出的 CLAUDE_PLUGIN_OPTION_HUB_URL）→ 启动器旁边 cy.source 的第一行 → 指针里记下的上次来源。
// Hub 地址取 `<Hub>/dl/single-manifest.json`（契约的 `DIST_PATHS.singleManifest`；`/dl/manifest.json` 是 tgz 发布件清单，不是这里读的）。
/* global AbortSignal */
import { Buffer } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { createGunzip } from "node:zlib";

export const LAUNCHER_VERSION = "1.17.0";
export const MANIFEST_KIND = "cy-single";
export const SINGLE_MANIFEST_PATH = "/dl/single-manifest.json";
export const SINGLE_MANIFEST_FILENAME = "single-manifest.json";
export const LOCK_STALE_MS = 15 * 60_000;
/** 拉起锁：持有者进程不在了、或超过这个时间，视为残留。 */
export const SPAWN_LOCK_STALE_MS = 60_000;

const SHA_RE = /^[0-9a-f]{64}$/;
const NAME_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/;
const FILE_RE = /^cy-([0-9A-Za-z.+_-]+)-([0-9a-f]{12})(\.exe)?$/;

/** 带“给用户看的话”的错误。 */
export class LaunchError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

function envValue(env, key) {
  const v = env[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function cyHomeOf(env = process.env) {
  const v = envValue(env, "CY_HOME");
  return v ? path.resolve(v) : path.join(os.homedir(), ".cy");
}

export function binPaths(cyHome, platform = process.platform) {
  const binDir = path.join(cyHome, "bin");
  return {
    binDir,
    versionsDir: path.join(binDir, "versions"),
    pointer: path.join(binDir, "current.json"),
    lock: path.join(binDir, "install.lock"),
    launcher: path.join(binDir, platform === "win32" ? "cy.exe" : "cy"),
    exeSuffix: platform === "win32" ? ".exe" : "",
  };
}

function isMusl() {
  if (process.platform !== "linux") return false;
  return !process.report?.getReport?.().header?.glibcVersionRuntime;
}

/** 与 build-single.mjs 的 singlePlatformTag 一致：win-x64 / linux-x64[-musl] / darwin-arm64。 */
export function platformTag(env = process.env, platform = process.platform, arch = process.arch) {
  const o = envValue(env, "CY_PLATFORM");
  if (o) return o;
  const osName = platform === "win32" ? "win" : platform;
  return `${osName}-${arch}${platform === "linux" && isMusl() ? "-musl" : ""}`;
}

/** 版本号比较（只比数字段；数字相同时带预发布后缀的更小）。 */
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre] = String(v).split("-", 2);
    return { nums: core.split(".").map((x) => Number.parseInt(x, 10) || 0), pre: pre ?? "" };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length, 3); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

export function versionFileName(version, sha256, platform = process.platform) {
  return `cy-${version}-${sha256.slice(0, 12)}${platform === "win32" ? ".exe" : ""}`;
}

export async function readPointer(paths) {
  let o;
  try {
    o = JSON.parse(await fsp.readFile(paths.pointer, "utf8"));
  } catch {
    return null;
  }
  if (
    !o ||
    typeof o.version !== "string" ||
    typeof o.file !== "string" ||
    !FILE_RE.test(o.file) ||
    typeof o.sha256 !== "string" ||
    !SHA_RE.test(o.sha256) ||
    typeof o.size !== "number"
  ) {
    return null;
  }
  return o;
}

export async function sha256File(file) {
  const h = createHash("sha256");
  await pipeline(fs.createReadStream(file), h);
  return h.digest("hex");
}

/**
 * 指针指向的可用程序：文件存在；文件名里的版本、校验和前缀与指针一致（“版本匹配”）；大小对得上。
 * `verify` 为真时再算一遍完整 sha256。不可用返回 null。
 */
export async function currentTarget(paths, { verify = false } = {}) {
  const ptr = await readPointer(paths);
  if (!ptr) return null;
  const m = FILE_RE.exec(ptr.file);
  if (!m || m[1] !== ptr.version || m[2] !== ptr.sha256.slice(0, 12)) return null;
  const full = path.join(paths.versionsDir, ptr.file);
  try {
    const st = await fsp.stat(full);
    if (!st.isFile() || st.size !== ptr.size) return null;
    if (verify && (await sha256File(full)) !== ptr.sha256) return null;
  } catch {
    return null;
  }
  return { path: full, version: ptr.version, sha256: ptr.sha256, source: ptr.source };
}

function isHttp(s) {
  return /^https?:\/\//i.test(s);
}

/** Hub 地址：空值和没替换掉的 `${…}` 占位不算。 */
export function hubUrlOf(env = process.env) {
  for (const k of ["CY_HUB_URL", "CLAUDE_PLUGIN_OPTION_HUB_URL"]) {
    const v = envValue(env, k);
    if (v && !v.startsWith("${")) return v.replace(/\/+$/, "");
  }
  return undefined;
}

function normalizeSource(s) {
  if (isHttp(s)) return s.endsWith("/") ? s + SINGLE_MANIFEST_FILENAME : s;
  let p = /^file:\/\//i.test(s) ? fileURLToPath(s) : path.resolve(s);
  try {
    if (fs.statSync(p).isDirectory()) p = path.join(p, SINGLE_MANIFEST_FILENAME);
  } catch {
    // 不存在：按文件处理，读的时候再报错
  }
  return p;
}

function readSourceFile(launcherDir) {
  if (!launcherDir) return undefined;
  try {
    const text = fs.readFileSync(path.join(launcherDir, "cy.source"), "utf8");
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line && !line.startsWith("#")) return line;
    }
  } catch {
    // 没有 cy.source
  }
  return undefined;
}

/** 清单地址与它从哪来（`from` 用于提示）。没有返回 null。 */
export function resolveSource({ env = process.env, launcherDir, pointer } = {}) {
  const dist = envValue(env, "CY_DIST_URL");
  if (dist) return { source: normalizeSource(dist), from: "CY_DIST_URL" };
  const hub = hubUrlOf(env);
  if (hub) return { source: hub + SINGLE_MANIFEST_PATH, from: "hub" };
  const file = readSourceFile(launcherDir);
  if (file) return { source: normalizeSource(file), from: "cy.source" };
  if (pointer?.source) return { source: pointer.source, from: "pointer" };
  return null;
}

/** 插件里写的是占位地址（`*.invalid`，构建时没给真正的 Hub 地址）。 */
export function isPlaceholderSource(source) {
  if (!isHttp(source)) return false;
  try {
    return new URL(source).hostname.toLowerCase().endsWith(".invalid");
  } catch {
    return false;
  }
}

function siblingOf(source, name) {
  if (isHttp(source)) return new URL(name, source).toString();
  return path.join(path.dirname(source), name);
}

/** 清单校验（与契约的 SingleManifest、cli 的 parseSingleManifest 同一套规则）。 */
export function parseManifest(raw) {
  if (!raw || typeof raw !== "object") throw new Error("不是 JSON 对象");
  if (raw.kind !== MANIFEST_KIND || raw.schema !== 1)
    throw new Error("不是单文件清单（kind 应为 cy-single、schema 应为 1）");
  if (typeof raw.version !== "string" || !/^\d+\.\d+\.\d+/.test(raw.version))
    throw new Error("version 缺失或不是版本号");
  if (!Array.isArray(raw.artifacts) || raw.artifacts.length === 0)
    throw new Error("artifacts 缺失或为空");
  const artifacts = raw.artifacts.map((a) => {
    if (
      !a ||
      typeof a.platform !== "string" ||
      typeof a.name !== "string" ||
      !NAME_RE.test(a.name) ||
      typeof a.sha256 !== "string" ||
      !SHA_RE.test(a.sha256.toLowerCase()) ||
      !Number.isInteger(a.size) ||
      a.size <= 0
    ) {
      throw new Error("artifacts 里有不合法的条目（platform/name/sha256/size）");
    }
    const out = {
      platform: a.platform,
      name: a.name,
      sha256: a.sha256.toLowerCase(),
      size: a.size,
    };
    if (
      typeof a.gzName === "string" &&
      NAME_RE.test(a.gzName) &&
      typeof a.gzSha256 === "string" &&
      SHA_RE.test(a.gzSha256.toLowerCase()) &&
      Number.isInteger(a.gzSize) &&
      a.gzSize > 0
    ) {
      Object.assign(out, {
        gzName: a.gzName,
        gzSha256: a.gzSha256.toLowerCase(),
        gzSize: a.gzSize,
      });
    }
    return out;
  });
  return { version: raw.version, artifacts };
}

async function loadManifest(source, fetchFn) {
  let text;
  try {
    if (isHttp(source)) {
      const res = await fetchFn(source, {
        signal: AbortSignal.timeout(15_000),
        headers: { "user-agent": "cy-launcher" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } else {
      text = await fsp.readFile(source, "utf8");
    }
  } catch (e) {
    throw new LaunchError("manifest-fetch", `读不到 ${source}：${e.message}`, { cause: e });
  }
  try {
    return parseManifest(JSON.parse(text));
  } catch (e) {
    throw new LaunchError("manifest-invalid", `${source} 不是合法的下载清单：${e.message}`, {
      cause: e,
    });
  }
}

/** 取到 part（http 时 part 已有内容就带 Range 续传）。 */
async function fetchTo(url, part, expect, fetchFn, touch) {
  if (!isHttp(url)) {
    await fsp.copyFile(url, part);
    return;
  }
  let have;
  try {
    have = (await fsp.stat(part)).size;
  } catch {
    have = 0;
  }
  if (have > expect) {
    await fsp.rm(part, { force: true });
    have = 0;
  }
  if (have === expect && have > 0) return;
  const headers = { "user-agent": "cy-launcher" };
  if (have > 0) headers.range = `bytes=${have}-`;
  const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const append = have > 0 && res.status === 206;
  const out = fs.createWriteStream(part, { flags: append ? "a" : "w" });
  let last = Date.now();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!out.write(value)) await new Promise((r) => out.once("drain", r));
      if (Date.now() - last > 5000) {
        last = Date.now();
        touch();
      }
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
}

async function writeFileAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await fsp.writeFile(tmp, text);
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (e) {
      // Windows：别的进程正读着目标文件时改名会短暂失败
      if (i >= 40 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
        await fsp.rm(tmp, { force: true });
        throw e;
      }
      await sleep(50);
    }
  }
}

async function tryLock(lock) {
  try {
    const fd = await fsp.open(lock, "wx");
    await fd.writeFile(`${process.pid} ${new Date().toISOString()}\n`);
    await fd.close();
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      const st = await fsp.stat(lock);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) await fsp.rm(lock, { force: true });
    } catch {
      // 刚好被放掉了
    }
    return false;
  }
}

function lockExists(lock) {
  return fs.existsSync(lock);
}

async function prune(paths, keep) {
  let names;
  try {
    names = await fsp.readdir(paths.versionsDir);
  } catch {
    return;
  }
  for (const n of names) {
    if (n === keep) continue;
    // 正在运行的旧版本在 Windows 上删不掉，下次再清
    await fsp.rm(path.join(paths.versionsDir, n), { force: true }).catch(() => {});
  }
}

/** 把插件里的原生启动器（cy.exe / cy）放到 `<CY_HOME>/bin/` 的固定路径（已是同一份就不动）。 */
async function copyNativeLauncher(paths, launcherDir) {
  if (!launcherDir) return;
  const src = path.join(launcherDir, path.basename(paths.launcher));
  try {
    const mine = await fsp.readFile(src);
    try {
      const theirs = await fsp.readFile(paths.launcher);
      if (Buffer.compare(mine, theirs) === 0) return;
      await fsp.rename(paths.launcher, `${paths.launcher}.old-${Date.now()}`).catch(() => {});
    } catch {
      // 还没有副本
    }
    const tmp = `${paths.launcher}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, mine, { mode: 0o755 });
    await fsp.rename(tmp, paths.launcher);
  } catch {
    // 插件里没有原生启动器，或写不了：不影响本次启动
  }
}

/**
 * 安装（调用时拿着锁）。versions/ 里已有校验通过的同一文件时不重下，只改指针。
 * 返回 { path, version, downloaded }。
 */
async function install(paths, source, o) {
  const manifest = await loadManifest(source, o.fetchFn);
  const tag = platformTag(o.env, o.platform);
  const art = manifest.artifacts.find((a) => a.platform === tag);
  if (!art)
    throw new LaunchError(
      "no-platform",
      `Hub 上还没有适合本机（${tag}）的程序（清单版本 ${manifest.version}）`,
    );
  await fsp.mkdir(paths.versionsDir, { recursive: true });
  const fileName = versionFileName(manifest.version, art.sha256, o.platform);
  const file = path.join(paths.versionsDir, fileName);
  let have;
  try {
    have = (await fsp.stat(file)).size === art.size && (await sha256File(file)) === art.sha256;
  } catch {
    have = false;
  }
  if (!have) {
    const gz = !!art.gzName;
    const url = siblingOf(source, gz ? art.gzName : art.name);
    const part = `${file}${gz ? ".gz" : ""}.part`;
    const wantSha = gz ? art.gzSha256 : art.sha256;
    const wantSize = gz ? art.gzSize : art.size;
    o.log(`正在下载传音程序 ${manifest.version}（${(wantSize / 1048576).toFixed(1)} MB）…`);
    const touch = () => fs.utimes(paths.lock, new Date(), new Date(), () => {});
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await fetchTo(url, part, wantSize, o.fetchFn, touch);
        const got = (await fsp.stat(part)).size;
        if (got !== wantSize)
          throw new LaunchError("download", `下载不完整：${got}/${wantSize} 字节`);
        const gotSha = await sha256File(part);
        if (gotSha !== wantSha) {
          await fsp.rm(part, { force: true });
          throw new LaunchError(
            "checksum",
            `校验和不匹配（应为 ${wantSha}，实际 ${gotSha}），已丢弃下载的文件`,
          );
        }
        last = undefined;
        break;
      } catch (e) {
        last = e;
        if (attempt < 2) await sleep(o.retryDelayMs * (attempt + 1));
      }
    }
    if (last) {
      await fsp.rm(part, { force: true }).catch(() => {});
      const code = last instanceof LaunchError ? last.code : "download";
      throw new LaunchError(code, `从 ${url} 下载失败：${last.message}`, { cause: last });
    }
    const tmp = `${file}.new-${process.pid}`;
    try {
      if (gz) {
        await pipeline(fs.createReadStream(part), createGunzip(), fs.createWriteStream(tmp));
        if ((await fsp.stat(tmp)).size !== art.size || (await sha256File(tmp)) !== art.sha256) {
          throw new LaunchError("checksum", "解压后的校验和不匹配，已丢弃下载的文件");
        }
        await fsp.rm(part, { force: true });
      } else {
        await fsp.rename(part, tmp);
      }
      await fsp.chmod(tmp, 0o755);
      await fsp.rename(tmp, file);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      await fsp.rm(part, { force: true }).catch(() => {});
      throw e;
    }
  }
  const ptr = {
    schema: 1,
    version: manifest.version,
    file: fileName,
    sha256: art.sha256,
    size: art.size,
    source,
    installedAt: new Date().toISOString(),
  };
  await writeFileAtomic(paths.pointer, JSON.stringify(ptr, null, 2) + "\n");
  await prune(paths, fileName);
  await copyNativeLauncher(paths, o.launcherDir);
  return { path: file, version: manifest.version, sha256: art.sha256, source, downloaded: true };
}

function defaults(o = {}) {
  const env = o.env ?? process.env;
  const platform = o.platform ?? process.platform;
  const cyHome = o.cyHome ?? cyHomeOf(env);
  return {
    env,
    platform,
    cyHome,
    paths: binPaths(cyHome, platform),
    fetchFn: o.fetchFn ?? globalThis.fetch,
    launcherDir: o.launcherDir,
    log: o.log ?? ((msg) => process.stderr.write(`cy: ${msg}\n`)),
    waitMs: o.waitMs ?? (Number(envValue(env, "CY_LAUNCHER_WAIT_SEC")) || 600) * 1000,
    retryDelayMs: o.retryDelayMs ?? (Number(envValue(env, "CY_LAUNCHER_RETRY_MS")) || 500),
    verify: o.verify ?? envValue(env, "CY_LAUNCHER_VERIFY") === "1",
  };
}

/**
 * 确保程序已安装。返回 { path, version, downloaded }；装不上抛 LaunchError（`message` 是给人看的原因）。
 */
export async function ensureInstalled(opts = {}) {
  const o = defaults(opts);
  const { paths } = o;
  // force：已经装好也重新按 source 装一遍（从 GitHub Release 预装 / 升级用）；source：不查 Hub，直接用这个清单地址或目录
  const force = opts.force === true;
  if (!force) {
    const cur = await currentTarget(paths, { verify: o.verify });
    if (cur) return { ...cur, downloaded: false };
  }
  const resolved =
    typeof opts.source === "string" && opts.source !== ""
      ? { source: normalizeSource(opts.source), from: "source" }
      : resolveSource({
          env: o.env,
          launcherDir: o.launcherDir,
          pointer: await readPointer(paths),
        });
  if (!resolved) {
    throw new LaunchError(
      "no-source",
      "还没有安装传音程序，也不知道去哪里下载：请在插件设置里填写 Hub 地址（Claude Code 是插件配置 hub_url），或设置环境变量 CY_HUB_URL",
    );
  }
  if (isPlaceholderSource(resolved.source)) {
    throw new LaunchError(
      "placeholder",
      `插件里的 Hub 地址还是占位值（${resolved.source}）：请在插件设置里填写你们的 Hub 地址（Claude Code 是插件配置 hub_url），或设置环境变量 CY_HUB_URL`,
    );
  }
  await fsp.mkdir(paths.binDir, { recursive: true });
  const deadline = Date.now() + o.waitMs;
  let told = false;
  for (;;) {
    if (await tryLock(paths.lock)) {
      try {
        if (!force) {
          const again = await currentTarget(paths, { verify: o.verify });
          if (again) return { ...again, downloaded: false };
        }
        return await install(paths, resolved.source, o);
      } finally {
        await fsp.rm(paths.lock, { force: true }).catch(() => {});
      }
    }
    if (!told) {
      told = true;
      o.log("另一个进程正在安装传音程序，等它完成…");
    }
    // 等持锁的进程放锁，然后用它的结果；它失败了（锁没了、指针还是不可用）就自己再试
    while (lockExists(paths.lock) && Date.now() < deadline) {
      await sleep(200);
      const t = await currentTarget(paths, { verify: o.verify });
      if (t) return { ...t, downloaded: false };
    }
    const t = await currentTarget(paths, { verify: o.verify });
    if (t) return { ...t, downloaded: false };
    if (Date.now() >= deadline) {
      throw new LaunchError("lock-timeout", `等另一个进程安装传音程序超时（${paths.lock}）`);
    }
  }
}

// ───────────────────────── 从 GitHub Release 取程序（私有仓库，可选） ─────────────────────────
//
// 用法：node cy-launch.mjs --cy-install-from-github <owner>/<repo>[@<tag>]    不带 @tag ＝ 最新的 Release
//
// 为什么是“预装”而不是又一种清单来源：四个启动器（C#、sh、node、PowerShell）共用同一套 `<CY_HOME>/bin` 约定，
// 指针指向的程序已经装好时谁都不再联网。所以这里只在 node 版里加一个一次性命令：用本机已登录的 `gh`
// 把 Release 里的单文件清单和本机平台的程序下载到临时目录，再走同一套安装逻辑（sha256 校验、versions/、原子写指针），
// 之后插件里的启动器直接用它，不需要去 Hub 下载。
// 令牌：全程由 `gh` 自己持有（`gh auth login`），本程序不读、不存、不打印任何令牌，也不自己发 GitHub 请求。
// 限制：清单本身的真伪靠“GitHub 账号的读权限 + TLS”保证（程序的 sha256 以清单为准）；以后的升级仍走 Hub
// （`cy update`），Hub 不可达时重新运行本命令装新的 Release。

export const GITHUB_FLAG = "--cy-install-from-github";
const GH_REPO_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*\/[0-9A-Za-z][0-9A-Za-z._-]*$/;
const GH_TAG_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;

/** `owner/repo` 或 `owner/repo@tag`；不合法抛 LaunchError。 */
export function parseGithubSpec(spec) {
  const s = typeof spec === "string" ? spec.trim() : "";
  const at = s.indexOf("@");
  const repo = at < 0 ? s : s.slice(0, at);
  const tag = at < 0 ? undefined : s.slice(at + 1);
  if (!GH_REPO_RE.test(repo))
    throw new LaunchError("gh-spec", `仓库写法不对：${s || "（空）"}，应为 <owner>/<repo>[@<tag>]`);
  if (tag !== undefined && !GH_TAG_RE.test(tag))
    throw new LaunchError("gh-spec", `tag 写法不对：${tag}（只能含字母、数字、. _ + -）`);
  return { repo, tag };
}

/** 运行 `gh`（不经 shell）；返回 { status, stdout, stderr, error? }，不抛。 */
function runGh(args, env) {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      { env, windowsHide: true, maxBuffer: 4 << 20, timeout: 15 * 60_000 },
      (error, stdout, stderr) => {
        resolve({
          status: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          ...(error ? { error } : {}),
        });
      },
    );
  });
}

/**
 * 从 GitHub Release 把程序装进 `<CY_HOME>/bin`。`ghFn(args, env)` 可注入（测试用），缺省调本机的 `gh`。
 * 成功返回 { path, version, sha256, repo, tag }；失败抛 LaunchError（`message` 是给人看的原因）。
 */
export async function installFromGithub(opts = {}) {
  const { repo, tag } = parseGithubSpec(opts.repo);
  const o = defaults(opts);
  const gh = opts.ghFn ?? runGh;
  const dir = path.join(
    o.cyHome,
    "dist",
    `github-${repo.replace("/", "_")}-${tag ?? "latest"}-${process.pid}`,
  );
  const download = async (pattern) => {
    const args = [
      "release",
      "download",
      ...(tag ? [tag] : []),
      "--repo",
      repo,
      "--pattern",
      pattern,
      "--dir",
      dir,
      "--clobber",
    ];
    const r = await gh(args, o.env);
    if (r.error && r.error.code === "ENOENT") {
      throw new LaunchError(
        "gh-missing",
        "没找到 gh（GitHub 命令行）：先安装 https://cli.github.com ，再运行 gh auth login 登录有该仓库读权限的账号",
      );
    }
    if (r.status !== 0) {
      const why = (r.stderr || r.stdout || "")
        .trim()
        .split(/\r?\n/)
        .slice(-3)
        .join(" / ")
        .slice(0, 400);
      throw new LaunchError(
        "gh-failed",
        `gh release download 失败（${repo}${tag ? `@${tag}` : "，最新 Release"}，${pattern}）：${why || `退出码 ${r.status}`}。` +
          "私有仓库要先 gh auth login，并确认这个账号有该仓库的读权限（没有权限时 GitHub 也会报“找不到”）；" +
          "Release 里要有 single-manifest.json 和本机平台的程序",
      );
    }
  };
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    await download(SINGLE_MANIFEST_FILENAME);
    let manifest;
    try {
      manifest = parseManifest(
        JSON.parse(await fsp.readFile(path.join(dir, SINGLE_MANIFEST_FILENAME), "utf8")),
      );
    } catch (e) {
      throw new LaunchError(
        "manifest-invalid",
        `Release 里的 ${SINGLE_MANIFEST_FILENAME} 不是合法的下载清单：${e.message}`,
        { cause: e },
      );
    }
    const plat = platformTag(o.env, o.platform);
    const art = manifest.artifacts.find((a) => a.platform === plat);
    if (!art) {
      throw new LaunchError(
        "no-platform",
        `这个 Release（清单版本 ${manifest.version}）里没有适合本机（${plat}）的程序`,
      );
    }
    await download(art.gzName ?? art.name);
    const r = await ensureInstalled({ ...opts, force: true, source: dir });
    // 来源指向的是用完即删的临时目录：别把它留在指针里
    const ptr = await readPointer(o.paths);
    if (ptr) {
      delete ptr.source;
      await writeFileAtomic(o.paths.pointer, JSON.stringify(ptr, null, 2) + "\n");
    }
    return { path: r.path, version: r.version, sha256: r.sha256, repo, tag: tag ?? null };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runGithubInstall(args, o) {
  const out = (m) => process.stdout.write(`${m}\n`);
  try {
    const r = await installFromGithub({ ...o, repo: args[0] });
    out(`已从 GitHub Release 装好传音程序 ${r.version}（${r.path}）`);
    return 0;
  } catch (e) {
    const why = e instanceof LaunchError ? e.message : `安装失败：${e.message}`;
    process.stderr.write(`cy: ${why}\n`);
    return 1;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function cydAlive(cyHome) {
  try {
    const host = JSON.parse(fs.readFileSync(path.join(cyHome, "host.json"), "utf8"));
    return pidAlive(host?.pid);
  } catch {
    return false;
  }
}

/**
 * 确保常驻进程 cyd 在运行（`mcp` 角色调用；条件与单文件引导脚本的 ensureDaemon 相同：已配对、没有存活的 cyd）。
 * 多个客户端同时启动：拉起锁 `<CY_HOME>/cyd-spawn.lock`（独占创建，记下拉起的 cyd 的 pid）保证只拉起一个；
 * 持有者进程已经不在、或锁超过 SPAWN_LOCK_STALE_MS 视为残留，由下一个启动接管。
 * 返回 { spawned, reason, pid? }，不抛异常（拉不起来不影响 MCP 壳本身）。
 */
export async function ensureCyd(opts) {
  const env = opts.env ?? process.env;
  const cyHome = opts.cyHome ?? cyHomeOf(env);
  const spawnFn = opts.spawnFn ?? spawn;
  if (envValue(env, "CY_NO_AUTOSTART") === "1") return { spawned: false, reason: "disabled" };
  if (!fs.existsSync(path.join(cyHome, "config.json")))
    return { spawned: false, reason: "unpaired" };
  if (cydAlive(cyHome)) return { spawned: false, reason: "running" };
  const lock = path.join(cyHome, "cyd-spawn.lock");
  for (let i = 0; i < 2; i++) {
    let fd;
    try {
      fd = await fsp.open(lock, "wx");
    } catch (e) {
      if (e.code !== "EEXIST") return { spawned: false, reason: "error", error: e.message };
      let holder;
      let age;
      try {
        holder = Number.parseInt((await fsp.readFile(lock, "utf8")).split(/\s+/)[0] ?? "", 10);
        age = Date.now() - (await fsp.stat(lock)).mtimeMs;
      } catch {
        continue; // 刚被删掉：再抢一次
      }
      // 刚创建、还没写进 pid 的锁（age 很小）也算有人在拉起
      if ((pidAlive(holder) || (!holder && age < 5000)) && age < SPAWN_LOCK_STALE_MS) {
        return { spawned: false, reason: "starting" };
      }
      await fsp.rm(lock, { force: true }).catch(() => {});
      continue;
    }
    try {
      if (cydAlive(cyHome)) {
        await fd.close();
        await fsp.rm(lock, { force: true }).catch(() => {});
        return { spawned: false, reason: "running" };
      }
      const childEnv = { ...env, CY_HOME: cyHome };
      delete childEnv.CY_NO_AUTOSTART;
      const child = spawnFn(opts.target, ["cyd", "run"], {
        cwd: cyHome,
        env: childEnv,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on?.("error", () => {});
      child.unref?.();
      await fd.writeFile(`${child.pid ?? 0} ${new Date().toISOString()}\n`);
      await fd.close();
      return { spawned: true, reason: "spawned", pid: child.pid };
    } catch (e) {
      await fd.close().catch(() => {});
      await fsp.rm(lock, { force: true }).catch(() => {});
      return { spawned: false, reason: "error", error: e.message };
    }
  }
  return { spawned: false, reason: "starting" };
}

/** 程序装不上时给 MCP 客户端的临时服务：一个 `cy_status` 工具，内容是原因和办法。 */
export function serveSetupError(message, { input = process.stdin, output = process.stdout } = {}) {
  const text = `传音（cy）还不能用：${message}\n\n改好后重启客户端即可，插件会自动重新下载。`;
  const send = (o) => output.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  let buf = "";
  return new Promise((resolve) => {
    input.setEncoding?.("utf8");
    input.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === undefined || msg.id === null) continue;
        if (msg.method === "initialize") {
          send({
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "cy", version: LAUNCHER_VERSION },
              instructions: text,
            },
          });
        } else if (msg.method === "tools/list") {
          send({
            id: msg.id,
            result: {
              tools: [
                {
                  name: "cy_status",
                  description: "传音（cy）程序还没装好。调用它查看原因和解决办法，并转告用户。",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        } else if (msg.method === "tools/call") {
          send({ id: msg.id, result: { content: [{ type: "text", text }], isError: true } });
        } else if (msg.method === "ping") {
          send({ id: msg.id, result: {} });
        } else {
          send({ id: msg.id, error: { code: -32601, message: `不支持 ${msg.method}` } });
        }
      }
    });
    input.on("end", () => resolve());
    input.on("close", () => resolve());
  });
}

/** 运行程序：标准输入输出直接继承，退出码原样返回。 */
export function runTarget(target, args, env) {
  return new Promise((resolve) => {
    const child = spawn(target, args, { stdio: "inherit", env, windowsHide: true });
    const forward = (sig) => {
      try {
        child.kill(sig);
      } catch {
        // 已经退出
      }
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    child.on("error", (e) => {
      process.stderr.write(`cy: 无法启动 ${target}：${e.message}\n`);
      resolve(127);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/**
 * 给 DSH 组合包这类“跑在宿主 Node 里”的调用方：确保程序已安装、cyd 在运行，返回程序路径。
 */
export async function prepare(opts = {}) {
  const r = await ensureInstalled(opts);
  const cyd = await ensureCyd({ ...opts, target: r.path });
  return { ...r, cyd };
}

export async function main(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env ?? process.env;
  const launcherDir = opts.launcherDir ?? path.dirname(fileURLToPath(import.meta.url));
  const role = argv[0];
  const o = { ...opts, env, launcherDir };
  const paths = binPaths(o.cyHome ?? cyHomeOf(env), o.platform ?? process.platform);
  if (role === GITHUB_FLAG) return runGithubInstall(argv.slice(1), o);
  if (role === "hook") {
    // 钩子不等下载，也不联网
    const cur = await currentTarget(paths);
    if (!cur) return 0;
    return runTarget(cur.path, argv, { ...env, CY_LAUNCHER: fileURLToPath(import.meta.url) });
  }
  let target;
  try {
    target = await ensureInstalled(o);
  } catch (e) {
    const why = e instanceof LaunchError ? e.message : `安装传音程序失败：${e.message}`;
    process.stderr.write(`cy: ${why}\n`);
    if (role === "mcp") {
      await serveSetupError(why);
      return 0;
    }
    return 127;
  }
  const childEnv = { ...env, CY_LAUNCHER: fileURLToPath(import.meta.url) };
  if (role === "mcp") {
    await ensureCyd({
      env,
      cyHome: o.cyHome ?? cyHomeOf(env),
      target: target.path,
      spawnFn: o.spawnFn,
    });
    // 已经由启动器处理过：不让程序的引导脚本再拉一次（两边各拉一个会多出一个立即退出的 cyd）
    childEnv.CY_NO_AUTOSTART = "1";
  }
  return runTarget(target.path, argv, childEnv);
}

const invokedDirectly = (() => {
  try {
    return (
      !!process.argv[1] &&
      fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`cy: ${e?.stack ?? e}\n`);
      process.exit(127);
    },
  );
}
