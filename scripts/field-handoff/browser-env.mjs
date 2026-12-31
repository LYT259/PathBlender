/**
 * 浏览器环境：为“换一台电脑”准备一个彼此隔离的真实 Chrome 实例。
 *
 * 一个环境 = 独立的持久化配置目录（站点存储、缓存、自动保存都在里面）+ 独立的
 * 应用副本目录 + 独立的 127.0.0.1 端口（不同源 ⇒ 不同站点存储）。两个环境跑在同一台
 * 机器上，所以这只**模拟**换机，不等于第二台实体电脑。
 *
 * 断网：Chrome 进程级 `--host-resolver-rules` 让一切非本机主机名无法解析（Service
 * Worker 发起的请求也挡住），再叠加 Playwright 路由拦截做记录与兜底。本机 127.0.0.1
 * 的测试通道保留。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.txt': 'text/plain',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** 与 scripts/browser-walkthrough.mjs 相同的按平台 ANGLE 后端（本回归不进 3D，仅保持一致）。 */
const PLATFORM_FLAGS = {
  darwin: ['--use-angle=metal'],
  win32: ['--use-angle=d3d11', '--ignore-gpu-blocklist'],
  linux: ['--use-angle=gl', '--ignore-gpu-blocklist'],
}[process.platform] ?? [];

export function isLocalUrl(url) {
  try {
    const { hostname, protocol } = new URL(url);
    if (!protocol.startsWith('http')) return true; // data:/blob: 天然不出机器
    return LOCAL_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/** 起一个只监听 127.0.0.1 的静态服务器（端口由系统分配，避免与其他会话冲突）。 */
export async function startStaticServer(rootDir) {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = normalize(join(rootDir, p));
      if (!file.startsWith(rootDir)) { res.writeHead(403).end(); return; }
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}

/** 探测端口是否已释放（只读）。 */
export function portIsFree(port) {
  return new Promise((ok) => {
    const probe = createServer();
    probe.once('error', () => ok(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => ok(true)));
  });
}

/** 带退避地等端口释放；到上限仍未释放返回 false（由调用方如实报告）。 */
export async function waitForPortFree(port, { attempts = 20, baseMs = 100 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (await portIsFree(port)) return true;
    await delay(baseMs * 2 ** Math.min(i, 5));
  }
  return false;
}

/** APFS clonefile 复制应用副本（不支持的文件系统回退到普通复制）。 */
export function cloneDirectory(source, target) {
  return new Promise((ok, fail) => {
    const child = spawn('cp', ['-Rc', source, target], { stdio: 'ignore' });
    child.on('error', fail);
    child.on('exit', (code) => {
      if (code === 0) return ok('clone');
      const plain = spawn('cp', ['-R', source, target], { stdio: 'ignore' });
      plain.on('error', fail);
      plain.on('exit', (c) => (c === 0 ? ok('copy') : fail(new Error(`cp 失败：${c}`))));
    });
  });
}

/** 目录内全部文件的相对路径与大小（用于证明两份应用副本一致）。 */
export async function fileSizes(rootDir, prefix = '') {
  const out = [];
  for (const entry of await readdir(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await fileSizes(join(rootDir, entry.name), rel));
    else out.push({ path: rel, bytes: statSync(join(rootDir, entry.name)).size });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 打开一个环境（无头、静音）。`network.blocked` 记录一切试图离开本机的请求；
 * `network.log` 记录全部请求供审计。
 */
export async function openEnvironment({ appDir, profileDir, viewport = { width: 1440, height: 900 }, locale = 'en-US' }) {
  if (!existsSync(join(appDir, 'index.html'))) throw new Error(`应用副本缺少 index.html：${appDir}`);
  const server = await startStaticServer(appDir);
  const options = {
    headless: true,
    viewport,
    locale,
    acceptDownloads: true,
    args: [
      ...PLATFORM_FLAGS,
      // 非本机主机名一律解析失败：应用、Service Worker、浏览器自身后台请求全部不出机器。
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--mute-audio',
    ],
  };
  // 优先系统 Chrome（不下载 150 MB）；没有就退回 Playwright 自带的 Chromium。
  let ctx;
  let chrome = 'system';
  try {
    ctx = await chromium.launchPersistentContext(profileDir, { ...options, channel: 'chrome' });
  } catch {
    chrome = 'bundled';
    ctx = await chromium.launchPersistentContext(profileDir, options);
  }
  const network = { blocked: [], log: [] };
  await ctx.route('**/*', (route) => {
    const url = route.request().url();
    if (isLocalUrl(url)) return route.continue();
    network.blocked.push(url);
    return route.abort('blockedbyclient');
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => network.log.push(r.url()));
  ctx.setDefaultTimeout(60_000);
  return {
    ctx,
    page,
    origin: server.origin,
    port: server.port,
    chrome,
    network,
    errors,
    /** 断网对照：从页面内主动访问一个外部主机，必须失败才能证明外网确实关着。 */
    async probeOffline() {
      return page.evaluate(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        try {
          await fetch('https://offline-probe.invalid/', { mode: 'no-cors', signal: controller.signal, cache: 'no-store' });
          return 'reachable';
        } catch (error) {
          return `blocked (${error?.name ?? 'Error'})`;
        } finally {
          clearTimeout(timer);
        }
      });
    },
    async close() {
      await ctx.close().catch(() => {});
      await server.close();
      const released = await waitForPortFree(server.port);
      return { port: server.port, released };
    },
  };
}
