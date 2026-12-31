/**
 * Read-only host facts for a PathBlender install/upgrade check on Windows and Linux.
 *
 * Collects, without changing anything, what the field checklist needs to know
 * before installing or upgrading on a real machine:
 *   Windows — OS release/arch, WebView2 Evergreen runtime presence (the online
 *             NSIS installer needs it or internet), the per-user PathBlender
 *             uninstall entry, the Authenticode status of a local installer, and
 *             whether the app's data directories exist.
 *   Linux   — glibc version, WebKitGTK 4.1 presence (package names differ per
 *             distribution, so the probe also falls back to the shared-library
 *             cache through ldconfig from PATH, /usr/sbin or /sbin, and says
 *             so when that probe could not run), the installed PathBlender
 *             package status, FUSE availability (AppImage), display session,
 *             the dependency fields of a local DEB/RPM, and the AppImage
 *             executable bit.
 *
 * Usage:
 *   node scripts/release-readiness/inspect-host.mjs [--installer <setup.exe|deb|rpm|AppImage>] [--json]
 *
 * Exit 0 once the report is printed (even when a prerequisite is missing — the
 * report says so); 2 for a usage error, an `--installer` path that is not a
 * readable regular file, or an unsupported platform (macOS has
 * scripts/release-readiness/inspect-macos-app.sh instead).
 *
 * Side-effect boundary: runs only read-only queries (reg query, PowerShell
 * Get-ItemProperty / Get-AuthenticodeSignature / Get-Item, dpkg-query, dpkg-deb
 * --field, rpm -q/-qp, ldd --version, ldconfig -p) with fixed argument lists —
 * no shell, no writes, no network, no installer execution. Data directories are
 * probed for existence only; their contents (autosave, preferences) are never
 * read. The installer path never enters a command string: it travels to
 * PowerShell through an environment variable and to dpkg-deb/rpm as a single
 * argv element.
 *
 * Verification boundary: the parsing functions and the command wiring are
 * unit-tested with fixture output (inspect-host.test.mjs injects a fake query
 * runner), and the real command layer — exit codes, missing commands, argv,
 * query order — is exercised in inspect-host.commands.test.mjs by running the
 * real query() in a child process whose PATH holds only fixture commands. The
 * real Windows/Linux commands have NOT been exercised on physical machines —
 * treat their first real run as part of the experiment.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { arch, homedir, release } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: inspect-host.mjs [--installer <setup.exe|deb|rpm|AppImage>] [--json]';
const WEBVIEW2_KEY = 'Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
/** Tauri's bundler names the Linux packages from productName in kebab case
 *  (tauri-bundler 2.11.x, linux/debian.rs `heck::AsKebabCase(product_name)` for
 *  `Package:`, linux/rpm.rs the same for `Name:`), so "PathBlender" →
 *  "path-blender". The file names keep the product name: PathBlender_<v>_amd64.deb,
 *  PathBlender-<v>-1.x86_64.rpm, PathBlender_<v>_amd64.AppImage. */
const LINUX_PACKAGE_NAME = 'path-blender';
/** WebKitGTK 4.1 runtime package names per packaging family. Debian/Ubuntu
 *  keep `libwebkit2gtk-4.1-0` (verified 2026-12-29 against packages.ubuntu.com
 *  jammy→noble+ and packages.debian.org bookworm→sid); Fedora uses
 *  `webkit2gtk4.1` (packages.fedoraproject.org, also EPEL 10); openSUSE splits
 *  with an underscore (#479): `libwebkit2gtk-4_1-0` (download.opensuse.org,
 *  Leap 15.6 and Tumbleweed, both verified 2026-12-30). The soname probe below
 *  is the distribution-agnostic fallback. */
const WEBKIT_DEB_NAMES = ['libwebkit2gtk-4.1-0'];
const WEBKIT_RPM_NAMES = ['webkit2gtk4.1', 'libwebkit2gtk-4_1-0'];
const WEBKIT_SONAME = 'libwebkit2gtk-4.1.so.0';
/** `ldconfig` is installed in /usr/sbin (/sbin before the /usr merge) and is not
 *  on a normal user's PATH on every distribution (openSUSE is one), so the soname
 *  probe tries PATH first, then the standard locations. Only `-p` (print the
 *  cache) is ever passed — never the cache-rewriting mode that needs root. */
const LDCONFIG_BINARIES = ['ldconfig', '/usr/sbin/ldconfig', '/sbin/ldconfig'];
/** CI gate in scripts/prepare-release-artifacts.mjs: an offline installer is
 *  never smaller than this, so a smaller "*-offline-setup.exe" is an online build. */
const OFFLINE_INSTALLER_MIN_BYTES = 104857600;

/** Run a fixed-argument command, returning trimmed stdout or null when it fails
 *  (non-zero exit, command not found, timeout, or unreadable output). */
export function query(cmd, args, options = {}) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { installer: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--installer') {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v === '') throw new Error(`--installer 需要一个文件路径\n${USAGE}`);
      out.installer = v;
      i += 1;
    } else if (a === '--json') out.json = true;
    else throw new Error(`未知参数：${a}\n${USAGE}`);
  }
  return out;
}

/** `reg query … /v pv` output → the WebView2 version string or null. */
export function parseRegQueryPv(text) {
  if (!text) return null;
  const m = /^\s*pv\s+REG_SZ\s+(\S+)/m.exec(text);
  return m ? m[1] : null;
}

/** Windows build number → "10" / "11" / null (11 starts at build 22000). */
export function windowsReleaseFromBuild(build) {
  const n = Number.parseInt(String(build ?? '').split('.')[2] ?? '', 10);
  if (!Number.isInteger(n)) return null;
  if (n >= 22000) return '11';
  if (n >= 10240) return '10';
  return n >= 6000 ? 'older' : null;
}

/** `dpkg-query -W -f='${Status} ${Version}'` output → { installed, version } | null. */
export function parseDpkgQuery(text) {
  if (!text) return null;
  const m = /^(\S+ \S+ \S+) (\S*)$/.exec(text.trim());
  if (!m) return null;
  return { installed: m[1].endsWith(' installed'), status: m[1], version: m[2] || null };
}

/** `ldd --version` first line (glibc) → version or null. */
export function parseLddVersion(text) {
  const m = /ldd \([^)]*\) ([0-9]+\.[0-9]+)/.exec(text ?? '');
  return m ? m[1] : null;
}

/** PowerShell `(Get-AuthenticodeSignature path).Status` → trimmed status or null. */
export function parseAuthenticodeStatus(text) {
  const t = (text ?? '').trim();
  return /^[A-Za-z]+$/.test(t) ? t : null;
}

/**
 * PowerShell `ConvertTo-Json -Compress` output → plain object or null.
 * An empty string (no uninstall entry matched → nothing on the pipeline), a
 * BOM, a non-JSON error message, or `null` all yield null instead of throwing.
 * @returns {Record<string, unknown> | null}
 */
export function parsePowerShellJson(text) {
  if (typeof text !== 'string') return null;
  let t = text.replace(/^\uFEFF/, '').trim();
  if (!t || t === 'null') return null;
  // Windows PowerShell may precede/follow the document with its own text
  // (CLIXML progress, a warning); keep the outermost brace-balanced span.
  if (!t.startsWith('{')) {
    const first = t.indexOf('{');
    const last = t.lastIndexOf('}');
    if (first < 0 || last <= first) return null;
    t = t.slice(first, last + 1);
  }
  try {
    const value = JSON.parse(t);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The fixed PowerShell script that reports an installer's Authenticode status
 * and version resource. The installer path is NOT interpolated: the script
 * reads it from the PB_INSTALLER_PATH environment variable, so `$`, backtick
 * or `$(…)` in a file name can never be evaluated as PowerShell.
 * @returns {{ script: string, env: Record<string, string> }}
 */
export function buildInstallerQuery() {
  return {
    script: '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); '
      + '$ErrorActionPreference = "SilentlyContinue"; '
      + '$p = $env:PB_INSTALLER_PATH; '
      + '$s = (Get-AuthenticodeSignature -LiteralPath $p).Status; '
      + '$v = (Get-Item -LiteralPath $p).VersionInfo.ProductVersion; '
      + 'if (-not $s) { $s = "Unknown" }; '
      + 'Write-Output ("STATUS=" + $s); '
      + 'Write-Output ("PRODUCTVERSION=" + $v)',
    env: { PB_INSTALLER_PATH: '' },
  };
}

/** Output of buildInstallerQuery()'s script → { status, productVersion } | null. */
export function parseInstallerSignature(text) {
  if (typeof text !== 'string') return null;
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^(STATUS|PRODUCTVERSION)=(.*)$/.exec(line.trim());
    if (m) map[m[1]] = m[2].trim();
  }
  const status = parseAuthenticodeStatus(map.STATUS);
  if (!status) return null;
  return { status, productVersion: map.PRODUCTVERSION || null };
}

/** The fixed PowerShell script that lists the per-user/system uninstall entry. */
const UNINSTALL_QUERY = '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); '
  + 'Get-ItemProperty "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",'
  + '"HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*",'
  + '"HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*" '
  + '-ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq "PathBlender" } '
  + '| Select-Object -First 1 DisplayName,DisplayVersion,InstallLocation,PSPath | ConvertTo-Json -Compress';

/** Classify an installer by its file name. @returns {'exe-online'|'exe-offline'|'deb'|'rpm'|'appimage'|null} */
export function installerKind(fileName) {
  const n = basename(String(fileName ?? '')).toLowerCase();
  if (n.endsWith('-offline-setup.exe')) return 'exe-offline';
  if (n.endsWith('-setup.exe')) return 'exe-online';
  if (n.endsWith('.deb')) return 'deb';
  if (n.endsWith('.rpm')) return 'rpm';
  if (n.endsWith('.appimage')) return 'appimage';
  return null;
}

/**
 * `dpkg-deb --field <deb>` control block → { fields, depends: string[] } | null.
 * Control fields are RFC-822-like: `Name: value`, continuation lines start
 * with whitespace. Depends is reduced to the first alternative of each entry.
 * A block without a `Package` field is not a control block (dpkg-deb prints
 * `dpkg-deb: error: …` on a damaged file) and yields null.
 */
export function parseDebianControl(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const fields = {};
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z][A-Za-z0-9-]*):\s?(.*)$/.exec(line);
    if (m) {
      last = m[1];
      fields[last] = m[2].trim();
    } else if (last && /^[ \t]/.test(line)) {
      fields[last] = `${fields[last]} ${line.trim()}`.trim();
    }
  }
  if (!fields.Package) return null;
  const depends = parseDebianDepends(fields.Depends);
  return { fields, depends };
}

/** `a (>= 1), b | c, d` → ['a', 'b', 'd'] (first alternative, constraints dropped). */
export function parseDebianDepends(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text.split(',').map((entry) => {
    const first = entry.split('|')[0].trim();
    return first.replace(/\s*\(.*\)\s*$/, '').trim();
  }).filter(Boolean);
}

/** `rpm -qp --qf '%{NAME}\n%{VERSION}\n%{ARCH}\n'` output → { name, version, arch } | null. */
export function parseRpmQueryFormat(text) {
  if (typeof text !== 'string') return null;
  const lines = text.trim().split(/\r?\n/).map((l) => l.trim());
  if (lines.length < 3 || lines.some((l) => !l) || /not installed/i.test(text)) return null;
  return { name: lines[0], version: lines[1], arch: lines[2] };
}

/** `rpm -qp --requires` output → requires without rpmlib(...) internal entries. */
export function parseRpmRequires(text) {
  if (typeof text !== 'string') return [];
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('rpmlib('));
}

/** `ldconfig -p` output → true when the WebKitGTK 4.1 soname is in the loader cache. */
export function parseLdconfigSoname(text, soname = WEBKIT_SONAME) {
  if (typeof text !== 'string') return false;
  return text.split(/\r?\n/).some((line) => new RegExp(`(^|\\s)${soname.replace(/[.]/g, '\\.')}(\\s|$)`).test(line));
}

/**
 * AppImage facts read from the file itself: executable bit, ELF magic, size.
 * No execution, no extraction.
 * @returns {{ executable: boolean, elf: boolean, size: number } | null}
 */
export function appImageFacts(path) {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    let elf = false;
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(4);
      const n = readSync(fd, buf, 0, 4, 0);
      elf = n === 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
    } finally {
      closeSync(fd);
    }
    return { executable: (st.mode & 0o111) !== 0, elf, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Known PathBlender data locations, probed for existence only.
 * Windows: WebView2 profile (autosave lives under EBWebView) and the per-user
 * program directory (tauri.conf.json bundle.windows.nsis.installMode =
 * currentUser). Linux: Tauri's XDG data/cache dirs for the bundle identifier
 * (static inference from Tauri's path resolution; not yet confirmed on a device).
 * @returns {{ label: string, path: string, exists: boolean }[]}
 */
export function dataDirsFor(platform, env = process.env, home = homedir()) {
  const probe = (label, base, leaf) => {
    const path = resolve(base, leaf);
    return { label, path, exists: existsSync(path) };
  };
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || resolve(home, 'AppData', 'Local');
    return [
      probe('webview2-profile (autosave/prefs)', base, 'org.gh-frc.pathblender'),
      probe('program', base, 'PathBlender'),
    ];
  }
  if (platform === 'linux') {
    const data = env.XDG_DATA_HOME || resolve(home, '.local', 'share');
    const cache = env.XDG_CACHE_HOME || resolve(home, '.cache');
    return [
      probe('app data (XDG)', data, 'org.gh-frc.pathblender'),
      probe('app cache (XDG)', cache, 'org.gh-frc.pathblender'),
    ];
  }
  return [];
}

/** The injected seams for the platform collectors (tests replace `query`;
 *  `ldconfigBinaries` is where collectLinux looks for ldconfig, in order). */
const DEFAULT_DEPS = {
  query: (cmd, args, options) => query(cmd, args, options),
  env: process.env,
  home: homedir,
  exists: existsSync,
  ldconfigBinaries: LDCONFIG_BINARIES,
};

/** Read-only facts about a local installer file. @returns { kind, path, size, notes: string[], ... } */
function inspectInstallerFile(installer, deps) {
  const notes = [];
  const kind = installerKind(installer);
  const out = { kind, path: resolve(installer) };
  try {
    const st = statSync(installer);
    out.size = st.size;
    out.modified = st.mtime.toISOString();
  } catch {
    out.size = null;
  }
  if (kind === 'deb') {
    const control = parseDebianControl(deps.query('dpkg-deb', ['--field', installer]));
    if (!control) {
      notes.push('dpkg-deb 读不出 DEB 控制字段（未装 dpkg，或文件不是有效的 DEB）。');
    } else {
      out.package = control.fields.Package ?? null;
      out.version = control.fields.Version ?? null;
      out.architecture = control.fields.Architecture ?? null;
      out.depends = control.depends;
      if (out.package !== LINUX_PACKAGE_NAME) notes.push(`DEB 包名是 ${out.package}，与 Tauri 打包器对 productName=PathBlender 的预期 ${LINUX_PACKAGE_NAME} 不一致。`);
      if (!control.depends.some((d) => /webkit2gtk-4\.1/.test(d))) notes.push('DEB 的 Depends 里没有 libwebkit2gtk-4.1-0：运行库不会被 apt 一并安装，装后可能无法启动。');
      if (out.architecture && out.architecture !== (arch() === 'x64' ? 'amd64' : arch())) notes.push(`DEB 架构 ${out.architecture} 与本机 ${arch()} 不匹配。`);
    }
  } else if (kind === 'rpm') {
    const meta = parseRpmQueryFormat(deps.query('rpm', ['-qp', '--nosignature', '--qf', '%{NAME}\\n%{VERSION}\\n%{ARCH}\\n', installer]));
    out.requires = parseRpmRequires(deps.query('rpm', ['-qp', '--nosignature', '--requires', installer]));
    if (meta) {
      out.package = meta.name;
      out.version = meta.version;
      out.architecture = meta.arch;
      if (meta.name !== LINUX_PACKAGE_NAME) notes.push(`RPM 包名是 ${meta.name}，与 Tauri 打包器对 productName=PathBlender 的预期 ${LINUX_PACKAGE_NAME} 不一致。`);
    } else {
      notes.push('rpm 读不出 RPM 的名称/版本/架构（未装 rpm，或文件不是有效的 RPM）。');
    }
    if (out.requires.length && !out.requires.some((r) => /webkit2gtk-4\.1/.test(r))) notes.push('RPM 的 requires 里没有 libwebkit2gtk-4.1：装后可能无法启动。');
  } else if (kind === 'appimage') {
    out.appImage = appImageFacts(installer);
    if (!out.appImage) notes.push('AppImage 文件不可读。');
    else {
      if (!out.appImage.elf) notes.push('AppImage 文件头不是 ELF：不是有效的 AppImage，或下载不完整。');
      if (!out.appImage.executable) notes.push('AppImage 没有可执行位：需要 chmod +x，或用 --appimage-extract-and-run 运行。');
    }
  } else if (kind === 'exe-online' || kind === 'exe-offline') {
    const { script, env } = buildInstallerQuery();
    const parsed = parseInstallerSignature(deps.query('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...env, PB_INSTALLER_PATH: resolve(installer) } }));
    if (!parsed) {
      notes.push('PowerShell 没有返回安装包的签名状态（Get-AuthenticodeSignature 不可用或文件不可读）。');
    } else {
      out.signature = parsed.status;
      out.productVersion = parsed.productVersion;
      if (parsed.status === 'NotSigned') notes.push('安装包未做 Authenticode 签名：首运会弹出 SmartScreen「Windows 已保护你的电脑」，需点「更多信息 → 仍要运行」。');
      else if (parsed.status !== 'Valid') notes.push(`安装包签名状态为 ${parsed.status}（不是 Valid）：不要安装，先重新下载并核对 sha256。`);
    }
    if (kind === 'exe-offline' && typeof out.size === 'number' && out.size < OFFLINE_INSTALLER_MIN_BYTES) {
      notes.push(`离线安装包只有 ${out.size} 字节，低于 CI 的 100 MiB 下限：更像在线包改了名，断网机器装不了。`);
    }
  } else {
    notes.push(`不认识的安装包类型（${basename(installer)}）：支持 -setup.exe、-offline-setup.exe、.deb、.rpm、.AppImage。`);
  }
  return { facts: out, notes };
}

export function collectWindows(installer, deps = DEFAULT_DEPS) {
  const facts = {};
  const notes = [];
  const build = release();
  facts.os = { platform: 'windows', release: windowsReleaseFromBuild(build), build, arch: deps.env.PROCESSOR_ARCHITEW6432 || deps.env.PROCESSOR_ARCHITECTURE || arch() };
  let pv = null;
  for (const hive of ['HKLM\\SOFTWARE\\WOW6432Node', 'HKLM\\SOFTWARE', 'HKCU\\SOFTWARE']) {
    pv = parseRegQueryPv(deps.query('reg', ['query', `${hive}\\${WEBVIEW2_KEY}`, '/v', 'pv']));
    if (pv) break;
  }
  facts.webview2 = pv ? { installed: true, version: pv } : { installed: false, version: null };
  if (!pv) {
    notes.push('未检测到 WebView2 Evergreen 运行时：在线安装包需要联网从 Microsoft 下载，断网请改用 *_x64-offline-setup.exe。');
  }
  const raw = deps.query('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', UNINSTALL_QUERY]);
  facts.pathblender = parsePowerShellJson(raw);
  if (!facts.pathblender) {
    notes.push(raw
      ? '已安装条目的查询输出不是 JSON（PowerShell 编码或版本差异），按「未找到」处理；请把本次输出一并带回。'
      : '未找到已安装的 PathBlender（按用户或系统级卸载注册表项的 DisplayName 查找）。');
  }
  facts.dataDirs = dataDirsFor('win32', deps.env, deps.home());
  if (installer) {
    const inspected = inspectInstallerFile(installer, deps);
    facts.installer = inspected.facts;
    notes.push(...inspected.notes);
  }
  return { facts, notes };
}

export function collectLinux(installer, deps = DEFAULT_DEPS) {
  const facts = {};
  const notes = [];
  facts.os = { platform: 'linux', kernel: release(), arch: arch() };
  facts.glibc = parseLddVersion(deps.query('ldd', ['--version']));
  // WebKitGTK 4.1: package database under every known name, then the loader cache.
  let webkit = null;
  let loaderCache = null; // `ldconfig -p` stdout; stays null when no ldconfig could be run
  for (const name of WEBKIT_DEB_NAMES) {
    const deb = parseDpkgQuery(deps.query('dpkg-query', ['-W', '-f=${Status} ${Version}', name]));
    if (deb?.installed) { webkit = { present: true, via: `dpkg:${name}`, version: deb.version }; break; }
  }
  if (!webkit) {
    for (const name of WEBKIT_RPM_NAMES) {
      const rpm = deps.query('rpm', ['-q', name]);
      if (rpm && !/not installed/i.test(rpm)) { webkit = { present: true, via: `rpm:${name}`, version: rpm.trim() }; break; }
    }
  }
  if (!webkit) {
    for (const bin of deps.ldconfigBinaries ?? LDCONFIG_BINARIES) {
      loaderCache = deps.query(bin, ['-p']) ?? null;
      if (loaderCache !== null) break;
    }
    if (parseLdconfigSoname(loaderCache)) {
      webkit = { present: true, via: 'ldconfig-soname', version: null };
    }
  }
  facts.webkit2gtk41 = webkit ?? { present: false, via: null, version: null };
  if (!facts.webkit2gtk41.present) {
    notes.push('未检测到 WebKitGTK 4.1 运行库（包名 libwebkit2gtk-4.1-0 / webkit2gtk4.1 / libwebkit2gtk-4_1-0，或 ld.so.cache 中的 libwebkit2gtk-4.1.so.0）：DEB/RPM 安装后应用无法启动，请先安装对应运行库。');
    if (loaderCache === null) {
      notes.push('上面「未检测到」未经 ld.so.cache 证实：ldconfig -p 没能执行（PATH、/usr/sbin、/sbin 里都找不到 ldconfig，或它运行失败）。不用 dpkg/rpm 的发行版上请先手动确认 libwebkit2gtk-4.1.so.0 是否存在，再按上面的提示处理。');
    }
  }
  const pkgDeb = parseDpkgQuery(deps.query('dpkg-query', ['-W', '-f=${Status} ${Version}', LINUX_PACKAGE_NAME]));
  const pkgRpm = deps.query('rpm', ['-q', LINUX_PACKAGE_NAME]);
  facts.pathblender = pkgDeb ? { installed: pkgDeb.installed, via: 'dpkg', version: pkgDeb.version }
    : pkgRpm && !/not installed/i.test(pkgRpm) ? { installed: true, via: 'rpm', version: pkgRpm.trim() }
      : { installed: false, via: null, version: null };
  facts.fuse = { devFuse: deps.exists('/dev/fuse'), sessionType: deps.env.XDG_SESSION_TYPE || null, display: deps.env.DISPLAY || null, waylandDisplay: deps.env.WAYLAND_DISPLAY || null };
  if (!facts.fuse.devFuse) {
    notes.push('没有 /dev/fuse：AppImage 需要 FUSE 才能直接运行，可改用 --appimage-extract-and-run，或安装 DEB/RPM 包。');
  }
  if (facts.pathblender.installed && facts.pathblender.via) {
    const form = facts.pathblender.via === 'dpkg' ? 'DEB' : 'RPM';
    notes.push(`当前为 ${form} 安装：应用内更新不支持该形态（#457），升级请下载并安装新包。`);
  }
  facts.dataDirs = dataDirsFor('linux', deps.env, deps.home());
  if (installer) {
    const inspected = inspectInstallerFile(installer, deps);
    facts.installer = inspected.facts;
    notes.push(...inspected.notes);
    notes.push('Linux 安装包不做签名校验；完整性以 GitHub Release 资产页的 sha256 digest 为准（见 verify-release-assets.mjs）。');
  }
  return { facts, notes };
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const platform = process.platform;
  if (platform !== 'win32' && platform !== 'linux') {
    process.stderr.write(`不支持的平台：${platform}（macOS 请用 scripts/release-readiness/inspect-macos-app.sh）\n`);
    return 2;
  }
  let installer = null;
  if (args.installer) {
    try {
      const st = statSync(args.installer);
      if (!st.isFile()) throw new Error('not a regular file');
      installer = realpathSync(args.installer);
    } catch {
      process.stderr.write(`错误：--installer 不是可读取的普通文件：${args.installer}\n${USAGE}\n`);
      return 2;
    }
  }
  const report = platform === 'win32' ? collectWindows(installer) : collectLinux(installer);
  const out = { platform, at: new Date().toISOString(), ...report };
  if (args.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    for (const [group, value] of Object.entries(report.facts)) {
      process.stdout.write(`${group}:\n${JSON.stringify(value, null, 2).replace(/^/gm, '  ')}\n`);
    }
    process.stdout.write(report.notes.length ? `notes:\n${report.notes.map((n) => `  - ${n}`).join('\n')}\n` : 'notes:\n  - 无\n');
  }
  return 0;
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isCliEntry) {
  process.exitCode = main();
}
