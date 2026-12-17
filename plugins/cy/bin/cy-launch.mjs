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
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { createGunzip, gunzipSync } from "node:zlib";

export const LAUNCHER_VERSION = "1.19.36";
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

// ───────────────────────── 没有单文件程序的系统：改用 Node 发布包 ─────────────────────────
//
// 单文件程序只为部分平台构建（目前是 Windows）。别的系统（macOS 等）上，启动器自己就跑在 Node 里，
// 所以直接用 Hub 的 tgz 发布包（`/dl/manifest.json`，与一行安装器装的是同一套 `<CY_HOME>/releases/<版本>` +
// `releases/current` 布局）：下载、校验 sha256、用内置的解压（不依赖系统 tar）、切 current。
// 之后 `cy upgrade` 走发布包形态照常升级。机器上已经有发布包安装（一行安装器装的）而没有单文件程序时，
// 也直接用它，不再另下一套——同一台电脑上不该有两套传音。

const MIN_NODE_MAJOR = 24;
const RELEASE_MANIFEST_NAME = "manifest.json";
const CLI_ENTRY = "cli/index.mjs";
/** 角色 → 发布目录内的入口（与单文件引导脚本 bootstrap.cjs 的 ROLE_ENTRY 一致）。 */
const RELEASE_ROLE_ENTRY = {
  mcp: "mcp/index.mjs",
  hook: "hooks-claude/index.mjs",
  cyd: "cyd/index.mjs",
};
const WRAPPER_TAG = "# cy-installer-wrapper";
const JOIN_FILE = "join.json";
const AUTO_JOIN_TIMEOUT_MS = 30 * 1000;

function nodeMajor(o = {}) {
  return o.nodeMajor ?? Number(process.versions.node.split(".")[0]);
}

/** 已安装的发布包（`releases/current/cli/index.mjs` 在）；没有返回 null。 */
export function releaseTarget(cyHome, nodePath = process.execPath) {
  const dir = path.join(cyHome, "releases", "current");
  if (!fs.existsSync(path.join(dir, ...CLI_ENTRY.split("/")))) return null;
  let version = "unknown";
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, RELEASE_MANIFEST_NAME), "utf8"));
    if (typeof m?.version === "string") version = m.version;
  } catch {
    // 版本只用于显示
  }
  return { kind: "release", path: nodePath, dir, version };
}

/**
 * 把“程序 + 参数”变成真正要执行的命令。单文件程序：`<程序> <参数…>`；
 * 发布包：`node <入口> <其余参数…>`，第一个参数是 mcp / hook / cyd 时用对应入口，其余交给命令行。
 */
export function commandFor(target, argv) {
  if (target?.kind !== "release") return [target.path, argv];
  const entry = RELEASE_ROLE_ENTRY[argv[0]];
  const rest = entry ? argv.slice(1) : argv;
  return [
    target.path,
    [
      "--disable-warning=ExperimentalWarning",
      path.join(target.dir, ...(entry ?? CLI_ENTRY).split("/")),
      ...rest,
    ],
  ];
}

async function readJson(source, fetchFn) {
  if (isHttp(source)) {
    const res = await fetchFn(source, {
      signal: AbortSignal.timeout(15_000),
      headers: { "user-agent": "cy-launcher" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return JSON.parse(await res.text());
  }
  return JSON.parse(await fsp.readFile(source, "utf8"));
}

const SAFE_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** tgz 发布包清单里本机平台的条目（musl 的 Linux 没有单独的 tgz，用 linux-<cpu> 的）。 */
export function pickReleaseArtifact(raw, tag) {
  if (!raw || typeof raw !== "object") throw new Error("不是 JSON 对象");
  if (typeof raw.version !== "string" || !SAFE_NAME_RE.test(raw.version))
    throw new Error("version 不合法");
  if (!Array.isArray(raw.artifacts)) throw new Error("没有 artifacts");
  const tags = tag.endsWith("-musl") ? [tag, tag.slice(0, -"-musl".length)] : [tag];
  for (const t of tags) {
    const a = raw.artifacts.find((x) => x && x.platform === t);
    if (!a) continue;
    if (
      typeof a.name !== "string" ||
      !SAFE_NAME_RE.test(a.name) ||
      typeof a.sha256 !== "string" ||
      !SHA256_RE.test(a.sha256.toLowerCase()) ||
      !Number.isInteger(a.size) ||
      a.size <= 0
    ) {
      throw new Error("artifacts 里本机平台的条目不合法（name/sha256/size）");
    }
    return {
      version: raw.version,
      name: a.name,
      sha256: a.sha256.toLowerCase(),
      size: a.size,
    };
  }
  return null;
}

/** 解压 tgz（ustar 的普通文件与目录）到 dest；路径越界的条目直接报错。返回文件数。 */
export async function extractTgz(file, dest) {
  const tar = gunzipSync(await fsp.readFile(file));
  const text = (b) => {
    const i = b.indexOf(0);
    return b.subarray(0, i < 0 ? b.length : i).toString("utf8");
  };
  const root = path.resolve(dest);
  let n = 0;
  for (let off = 0; off + 512 <= tar.length;) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = Number.parseInt(text(h.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("发布包里有损坏的条目");
    const type = String.fromCharCode(h[156] || 48);
    const prefix = text(h.subarray(345, 500));
    const name = (prefix ? `${prefix}/` : "") + text(h.subarray(0, 100));
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type !== "0" && type !== "5") continue;
    const out = path.resolve(root, name);
    if (out !== root && !out.startsWith(root + path.sep))
      throw new Error(`发布包里有越界的路径：${name}`);
    if (type === "5") {
      await fsp.mkdir(out, { recursive: true });
      continue;
    }
    if (body.length !== size) throw new Error("发布包不完整");
    await fsp.mkdir(path.dirname(out), { recursive: true });
    await fsp.writeFile(out, body);
    n += 1;
  }
  return n;
}

/** 把 `releases/current` 指到 <版本>（POSIX：相对符号链接、原子替换；Windows：目录联接）。 */
async function switchCurrent(releasesDir, version, platform) {
  const current = path.join(releasesDir, "current");
  let st = null;
  try {
    st = await fsp.lstat(current);
  } catch {
    // 还没有
  }
  if (st && !st.isSymbolicLink()) {
    // 真实目录（不是链接）：改名保留，不删
    await fsp.rename(current, path.join(releasesDir, `current.legacy-${Date.now()}`));
    st = null;
  }
  if (platform === "win32") {
    if (st) await fsp.rm(current, { force: true });
    await fsp.symlink(path.join(releasesDir, version), current, "junction");
    return;
  }
  const tmp = path.join(releasesDir, `.current-new-${process.pid}`);
  await fsp.rm(tmp, { force: true });
  await fsp.symlink(version, tmp);
  await fsp.rename(tmp, current);
}

const shQuote = (s) => `'${s.split("'").join(`'"'"'`)}'`;

/** macOS / Linux：在 `<CY_HOME>/bin/cy` 放一个包装脚本（与一行安装器放的是同一个，`cy upgrade` 等命令靠它）。 */
async function writeCyWrapper(o, nodePath) {
  if (o.platform === "win32") return;
  const file = path.join(o.paths.binDir, "cy");
  try {
    if (!(await fsp.readFile(file, "utf8")).includes(WRAPPER_TAG)) return; // 不是我们生成的：不覆盖
  } catch (e) {
    if (e.code !== "ENOENT") return;
  }
  const entry = path.join(o.cyHome, "releases", "current", ...CLI_ENTRY.split("/"));
  const text =
    `#!/bin/sh\n${WRAPPER_TAG}（由传音插件的启动器生成）\n` +
    `CY_HOME="\${CY_HOME:-${o.cyHome}}" exec ${shQuote(nodePath)} ${shQuote(entry)} "$@"\n`;
  await fsp.mkdir(o.paths.binDir, { recursive: true });
  const tmp = `${file}.new-${process.pid}`;
  await fsp.writeFile(tmp, text, { mode: 0o755 });
  await fsp.chmod(tmp, 0o755);
  await fsp.rename(tmp, file);
}

/**
 * 安装 Node 发布包（调用时拿着安装锁）。`source` 是单文件清单的地址，发布包清单就在它旁边。
 * 返回 { kind:"release", path, dir, version, downloaded:true }。
 */
async function installRelease(o, source) {
  const tag = platformTag(o.env, o.platform);
  if (nodeMajor(o) < MIN_NODE_MAJOR) {
    throw new LaunchError(
      "node-too-old",
      `Hub 上没有适合本机（${tag}）的免装 Node 程序，改用 Node 版需要 Node ${MIN_NODE_MAJOR} 或更新版本（现在是 ${process.version}）：请先升级 Node（https://nodejs.org），再重新打开客户端`,
    );
  }
  const manifestUrl = siblingOf(source, RELEASE_MANIFEST_NAME);
  let art;
  try {
    art = pickReleaseArtifact(await readJson(manifestUrl, o.fetchFn), tag);
  } catch (e) {
    throw new LaunchError("manifest-fetch", `读不到可用的 ${manifestUrl}：${e.message}`, {
      cause: e,
    });
  }
  if (!art) {
    throw new LaunchError(
      "no-platform",
      `Hub 上既没有适合本机（${tag}）的免装 Node 程序，也没有这个平台的 Node 发布包`,
    );
  }
  const releasesDir = path.join(o.cyHome, "releases");
  await fsp.mkdir(releasesDir, { recursive: true });
  const url = siblingOf(manifestUrl, art.name);
  const part = path.join(releasesDir, `.dl-${art.name}.part`);
  o.log(`正在下载传音 ${art.version}（Node 版，${(art.size / 1048576).toFixed(1)} MB）…`);
  const touch = () => fs.utimes(o.paths.lock, new Date(), new Date(), () => {});
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fetchTo(url, part, art.size, o.fetchFn, touch);
      const got = (await fsp.stat(part)).size;
      if (got !== art.size)
        throw new LaunchError("download", `下载不完整：${got}/${art.size} 字节`);
      const gotSha = await sha256File(part);
      if (gotSha !== art.sha256) {
        await fsp.rm(part, { force: true });
        throw new LaunchError(
          "checksum",
          `校验和不匹配（应为 ${art.sha256}，实际 ${gotSha}），已丢弃下载的文件`,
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
  const staging = path.join(releasesDir, `.staging-${art.version}-${process.pid}`);
  const dest = path.join(releasesDir, art.version);
  try {
    await fsp.rm(staging, { recursive: true, force: true });
    await extractTgz(part, staging);
    if (!fs.existsSync(path.join(staging, ...CLI_ENTRY.split("/"))))
      throw new LaunchError("release-invalid", "发布包里没有 cli/index.mjs，已丢弃");
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.rename(staging, dest);
    await switchCurrent(releasesDir, art.version, o.platform);
  } catch (e) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    if (e instanceof LaunchError) throw e;
    throw new LaunchError("release-install", `安装 Node 版传音失败：${e.message}`, { cause: e });
  } finally {
    await fsp.rm(part, { force: true }).catch(() => {});
  }
  await writeCyWrapper(o, process.execPath).catch(() => {});
  const target = releaseTarget(o.cyHome);
  if (!target)
    throw new LaunchError("release-install", "切换后找不到 releases/current/cli/index.mjs");
  return { ...target, downloaded: true };
}

/** 已经能用的程序：单文件程序优先；没有就看发布包（Node 够新才算）。 */
async function usableTarget(o) {
  const cur = await currentTarget(o.paths, { verify: o.verify });
  if (cur) return cur;
  return nodeMajor(o) >= MIN_NODE_MAJOR ? releaseTarget(o.cyHome) : null;
}

/** 启动器旁边或上一级（插件根）的接入入口文件；没有返回 null。 */
function findJoinFile(launcherDir) {
  if (!launcherDir) return null;
  for (const f of [
    path.join(launcherDir, JOIN_FILE),
    path.join(path.dirname(launcherDir), JOIN_FILE),
  ]) {
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch {
      // 看下一个
    }
  }
  return null;
}

function pairState(cyHome) {
  let text;
  try {
    text = fs.readFileSync(path.join(cyHome, "config.json"), "utf8");
  } catch (e) {
    return e?.code === "ENOENT" ? "unpaired" : "unknown";
  }
  try {
    const c = JSON.parse(text);
    if (!c || typeof c !== "object") return "unknown";
    return typeof c.deviceToken === "string" && c.deviceToken !== "" ? "paired" : "unpaired";
  } catch {
    return "unknown";
  }
}

function joinState(cyHome) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(cyHome, "join-pending.json"), "utf8"));
    return p && p.v === 1 && typeof p.state === "string" ? p.state : null;
  } catch {
    return null;
  }
}

/**
 * 发布包形态下 MCP 启动时的接入申请：与单文件引导脚本（bootstrap.cjs 的 autoJoin）同一套规则——
 * 本机还没配对、启动器旁有 join.json 时提交 / 查询一次；还在等批准就留一个后台进程接着等。
 * 已配对或配置读不了的设备一律不动。不抛异常。
 */
export function autoJoinRelease(target, o) {
  const file = findJoinFile(o.launcherDir);
  if (file === null) return { attempted: false, enrolled: false, reason: "no-file" };
  const before = pairState(o.cyHome);
  if (before !== "unpaired") return { attempted: false, enrolled: false, reason: before };
  const env = { ...o.env, CY_HOME: o.cyHome };
  const runSync = o.spawnSyncFn ?? spawnSync;
  try {
    fs.mkdirSync(o.cyHome, { recursive: true });
    const [cmd, args] = commandFor(target, ["join", "--file", file, "--auto", "--no-start"]);
    runSync(cmd, args, {
      cwd: o.cyHome,
      env,
      stdio: ["ignore", 2, 2],
      timeout: AUTO_JOIN_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    // 起不来：当没成功
  }
  if (pairState(o.cyHome) === "paired")
    return { attempted: true, enrolled: true, reason: "enrolled" };
  const st = joinState(o.cyHome);
  if (st !== "pending" && st !== "approved")
    return { attempted: true, enrolled: false, reason: st ?? "failed" };
  try {
    const [cmd, args] = commandFor(target, ["join", "--wait", "--auto"]);
    const child = (o.spawnFn ?? spawn)(cmd, args, {
      cwd: o.cyHome,
      env,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on?.("error", () => {});
    child.unref?.();
  } catch {
    // 下次启动会接着查
  }
  return { attempted: true, enrolled: false, reason: "pending" };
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
    nodeMajor: o.nodeMajor,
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
    const cur = await usableTarget(o);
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
          const again = await usableTarget(o);
          if (again) return { ...again, downloaded: false };
        }
        try {
          return await install(paths, resolved.source, o);
        } catch (e) {
          // 这个平台没有单文件程序（如 macOS）：改装 Node 发布包
          if (!(e instanceof LaunchError) || e.code !== "no-platform") throw e;
          return await installRelease(o, resolved.source);
        }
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
      const t = await usableTarget(o);
      if (t) return { ...t, downloaded: false };
    }
    const t = await usableTarget(o);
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
      const [cydCmd, cydArgs] = commandFor(
        typeof opts.target === "string" ? { path: opts.target } : opts.target,
        ["cyd", "run"],
      );
      const child = spawnFn(cydCmd, cydArgs, {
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
  const [cmd, cmdArgs] = commandFor(typeof target === "string" ? { path: target } : target, args);
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { stdio: "inherit", env, windowsHide: true });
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
      process.stderr.write(`cy: 无法启动 ${cmd}：${e.message}\n`);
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
  const cyd = await ensureCyd({ ...opts, target: r });
  // command / args：调用方挂 MCP 时用（发布包形态下不是“<程序> mcp”）
  let [command, args] = commandFor(r, ["mcp"]);
  // 单文件形态：不把带版本号的 versions/cy-<版本>-<sha>.exe 交给调用方（升级后它会被清理，DSH 重连就起不来）；
  // 固定入口是启动器 ~/.cy/bin/cy[.exe]，它每次读指针，永远是当前版本。发布包形态 commandFor 给的本来就是 releases/current，不变。
  if (r.kind !== "release") {
    const { paths } = defaults(opts);
    if (fs.existsSync(paths.launcher)) {
      command = paths.launcher;
      args = ["mcp"];
    }
  }
  return { ...r, cyd, command, args };
}

export async function main(argv = process.argv.slice(2), opts = {}) {
  const env = opts.env ?? process.env;
  const launcherDir = opts.launcherDir ?? path.dirname(fileURLToPath(import.meta.url));
  const role = argv[0];
  const o = { ...opts, env, launcherDir };
  if (role === GITHUB_FLAG) return runGithubInstall(argv.slice(1), o);
  if (role === "hook") {
    // 钩子不等下载，也不联网
    const cur = await usableTarget(defaults(o));
    if (!cur) return 0;
    return runTarget(cur, argv, { ...env, CY_LAUNCHER: fileURLToPath(import.meta.url) });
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
    const cyHome = o.cyHome ?? cyHomeOf(env);
    // 发布包形态没有单文件引导脚本替它提交接入申请：这里做同一件事
    if (target.kind === "release") autoJoinRelease(target, { ...o, cyHome });
    await ensureCyd({
      env,
      cyHome,
      target,
      spawnFn: o.spawnFn,
    });
    // 已经由启动器处理过：不让程序的引导脚本再拉一次（两边各拉一个会多出一个立即退出的 cyd）
    childEnv.CY_NO_AUTOSTART = "1";
  }
  return runTarget(target, argv, childEnv);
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
