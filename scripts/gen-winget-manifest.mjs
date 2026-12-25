/** Generate the three-file Windows Package Manager (winget) manifest set for
 * LYT259.PathBlender from a version and the SHA-256 of the published online NSIS
 * installer (PathBlender_<version>_x64-setup.exe).
 *
 * Usage:
 *   node scripts/gen-winget-manifest.mjs <version> <sha256>
 *   node scripts/gen-winget-manifest.mjs <version> <sha256> --out-dir <目录>
 *
 * Schema: winget 1.6.0 multi-file manifests. Basis (verified 2026-12-24):
 *   - microsoft/winget-cli JSON schemas under schemas/JSON/manifests/v1.6.0/,
 *     whose $id values are the three aka.ms URLs below (HTTP 301 to those files):
 *     https://aka.ms/winget-manifest.version.1.6.0.schema.json
 *     https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json
 *     https://aka.ms/winget-manifest.installer.1.6.0.schema.json
 *   - microsoft/winget-pkgs doc/manifest/schema/1.6.0/README.md: community repo
 *     requires multi-file manifests (version + defaultLocale + installer) and
 *     silent install support; singleton format is deprecated there.
 *   Choosing 1.6.0 over 1.9.0: every field emitted here exists and is supported
 *   in 1.6.0, and 1.6.0 manifests are also readable by older inbox winget clients
 *   (winget 1.6+), whereas a 1.9.0 manifest requires a newer client for no gain.
 *
 * Facts grounded in this repository (no network access performed by this script):
 *   - Scope: packages/desktop/src-tauri/tauri.conf.json sets bundle.windows.nsis
 *     .installMode = "currentUser" (per-user NSIS install -> winget Scope "user";
 *     corroborated by release-verify.yml HKCU uninstall lookup and LOCALAPPDATA
 *     fallback). "perMachine" maps to "machine"; unknown values fail closed.
 *   - Asset name: release.yml builds online NSIS via `npx tauri build --bundles
 *     nsis` and stages bundle/nsis/*-setup.exe (online asset is PathBlender_<v>
 *     _x64-setup.exe; the offline one is renamed to _x64-offline-setup.exe and is
 *     intentionally NOT used here). release-verify.yml downloads
 *     PathBlender_${VER}_x64-setup.exe from releases/download/v<version>/...
 *   - Silent switch: release-verify.yml ("Silently install the downloaded
 *     installer" and offline step) passes Start-Process -ArgumentList "/S".
 *   - SHA-256: input accepts 64 hex chars in either case and always writes
 *     uppercase hex in InstallerSha256 per winget convention.
 *
 * Side-effect boundary: reads only tauri.conf.json, never touches network, git,
 * child processes, environment files or PRs. Without --out-dir it writes nothing
 * to disk and prints the three YAML documents (with filename banners) to stdout.
 * Submission to microsoft/winget-pkgs under manifests/l/LYT259/PathBlender/<version>/
 * is a separate human-reviewed step. This generator has NOT run winget validate
 * on real Windows; review and run `winget validate` on Windows before submitting.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_IDENTIFIER = 'LYT259.PathBlender';
export const PUBLISHER = 'LYT259';
export const PACKAGE_NAME = 'PathBlender';
export const DEFAULT_LOCALE = 'en-US';
export const LICENSE = 'Apache-2.0';
export const SHORT_DESCRIPTION = 'Free, open-source FRC autonomous path viewer';
export const MANIFEST_SCHEMA_VERSION = '1.6.0';
export const INSTALLER_TYPE = 'nullsoft';
export const ARCHITECTURE = 'x64';
export const SILENT_SWITCH = '/S';
export const REPO_URL = 'https://github.com/LYT259/pathblender';

export const SCHEMA_URLS = {
  version: 'https://aka.ms/winget-manifest.version.1.6.0.schema.json',
  defaultLocale: 'https://aka.ms/winget-manifest.defaultLocale.1.6.0.schema.json',
  installer: 'https://aka.ms/winget-manifest.installer.1.6.0.schema.json',
};

export const FILE_NAMES = {
  version: `${PACKAGE_IDENTIFIER}.yaml`,
  locale: `${PACKAGE_IDENTIFIER}.locale.${DEFAULT_LOCALE}.yaml`,
  installer: `${PACKAGE_IDENTIFIER}.installer.yaml`,
};

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const USAGE = 'usage: node scripts/gen-winget-manifest.mjs <version> <sha256> [--out-dir <目录>]';

const TAURI_CONF_URL = new URL('../packages/desktop/src-tauri/tauri.conf.json', import.meta.url);

function describeBad(value) {
  return JSON.stringify(String(value)).slice(0, 100);
}

export function validateVersion(version) {
  if (typeof version !== 'string' || version.length > 128 || !SEMVER_RE.test(version)) {
    throw new Error(`无效的 semver 版本号（应为如 0.1.10 或 0.1.10-beta.27 的严格 SemVer 2.0.0，≤128 字符）: ${describeBad(version)}`);
  }
  return version;
}

export function validateSha256(sha256) {
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    throw new Error(`无效的 SHA-256（应为 64 位十六进制字符，可小写或大写输入，输出统一大写）: ${describeBad(sha256)}`);
  }
  return sha256.toUpperCase();
}

export function resolveNsisScope(tauriConfig) {
  const installMode = tauriConfig?.bundle?.windows?.nsis?.installMode;
  if (installMode === 'currentUser') return 'user';
  if (installMode === 'perMachine') return 'machine';
  throw new Error(`无法从 tauri.conf.json 确认 NSIS installMode（currentUser/perMachine）对应的 winget Scope，拒绝猜测: ${describeBad(installMode)}`);
}

export function validateScope(scope) {
  if (scope !== 'user' && scope !== 'machine') {
    throw new Error(`无效的 Scope（只允许 user 或 machine）: ${describeBad(scope)}`);
  }
  return scope;
}

function yamlHeader(schemaUrl) {
  return [
    `# yaml-language-server: $schema=${schemaUrl}`,
    '# Generated offline; review manually before submitting to microsoft/winget-pkgs.',
    '# winget validate has NOT been run on Windows for this manifest.',
    '',
  ].join('\n');
}

export function buildWingManifests({ version, sha256, scope }) {
  const v = validateVersion(version);
  const hash = validateSha256(sha256);
  const s = validateScope(scope);

  const versionYaml = `${yamlHeader(SCHEMA_URLS.version)}PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: "${v}"
DefaultLocale: ${DEFAULT_LOCALE}
ManifestType: version
ManifestVersion: "${MANIFEST_SCHEMA_VERSION}"
`;

  const localeYaml = `${yamlHeader(SCHEMA_URLS.defaultLocale)}PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: "${v}"
PackageLocale: ${DEFAULT_LOCALE}
Publisher: ${PUBLISHER}
PackageName: ${PACKAGE_NAME}
PackageUrl: ${REPO_URL}
License: ${LICENSE}
LicenseUrl: ${REPO_URL}/blob/v${v}/LICENSE
ShortDescription: "${SHORT_DESCRIPTION}"
ManifestType: defaultLocale
ManifestVersion: "${MANIFEST_SCHEMA_VERSION}"
`;

  const installerYaml = `${yamlHeader(SCHEMA_URLS.installer)}PackageIdentifier: ${PACKAGE_IDENTIFIER}
PackageVersion: "${v}"
Installers:
  - Architecture: ${ARCHITECTURE}
    InstallerType: ${INSTALLER_TYPE}
    Scope: ${s}
    InstallerUrl: ${REPO_URL}/releases/download/v${v}/PathBlender_${v}_x64-setup.exe
    InstallerSha256: "${hash}"
    InstallerSwitches:
      Silent: "${SILENT_SWITCH}"
ManifestType: installer
ManifestVersion: "${MANIFEST_SCHEMA_VERSION}"
`;

  return {
    [FILE_NAMES.version]: versionYaml,
    [FILE_NAMES.locale]: localeYaml,
    [FILE_NAMES.installer]: installerYaml,
  };
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) throw new Error(USAGE);
  const positionals = [];
  let outDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(USAGE);
    if (arg === '--out-dir') {
      if (outDir !== null) throw new Error(`--out-dir 只能指定一次\n${USAGE}`);
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim() === '' || value.startsWith('-')) {
        throw new Error(`--out-dir 需要一个非空目录路径参数\n${USAGE}`);
      }
      outDir = value;
      i += 1;
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项（本脚本只接受位置参数 <version> <sha256> 与 --out-dir <目录>）: ${describeBad(arg)}\n${USAGE}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length !== 2) {
    throw new Error(`参数个数错误（需要 <version> 与 <sha256> 两个位置参数）\n${USAGE}`);
  }
  return {
    version: validateVersion(positionals[0]),
    sha256: validateSha256(positionals[1]),
    outDir,
  };
}

function readScopeFromRepo() {
  let config;
  try {
    config = JSON.parse(readFileSync(TAURI_CONF_URL, 'utf8'));
  } catch {
    throw new Error('无法读取或解析仓库内 packages/desktop/src-tauri/tauri.conf.json');
  }
  return resolveNsisScope(config);
}

export function main(argv = process.argv.slice(2)) {
  try {
    const { version, sha256, outDir } = parseCliArgs(argv);
    const scope = readScopeFromRepo();
    const manifests = buildWingManifests({ version, sha256, scope });
    const names = [FILE_NAMES.version, FILE_NAMES.locale, FILE_NAMES.installer];

    if (outDir === null) {
      process.stdout.write(names.map((name) => `# ===== ${name} =====\n${manifests[name]}`).join('---\n'));
      process.stderr.write([
        '提示：未传 --out-dir，三份清单已打印到标准输出，未写任何文件。',
        'usage: node scripts/gen-winget-manifest.mjs <version> <sha256> --out-dir <目录>',
        '边界：本脚本默认不联网、不改 git、不向 microsoft/winget-pkgs 发 PR。',
        `诚实声明：未在真实 Windows 上运行 winget validate；请人工审阅并在 Windows 上通过 winget validate 后，再人工放入 manifests/l/LYT259/PathBlender/${version}/ 提交。`,
        '',
      ].join('\n'));
      return 0;
    }

    try {
      mkdirSync(outDir, { recursive: true });
      for (const name of names) {
        writeFileSync(join(outDir, name), manifests[name], 'utf8');
      }
    } catch {
      throw new Error('写入 --out-dir 失败（目录不存在且无法创建、目标是普通文件或权限不足）；请检查目标目录后重试');
    }
    process.stdout.write([
      '已生成 winget 三文件清单（纯本地写盘，未联网、未改 git）：',
      ...names.map((name) => `  ${name}`),
      `输出目录：${outDir}`,
      `提交到 winget-pkgs 的目标相对目录（供人工放置参考）：manifests/l/LYT259/PathBlender/${version}/`,
      '注意：未在真实 Windows 上运行 winget validate；提交 microsoft/winget-pkgs 前请人工审阅并在真实 Windows 上执行 winget validate 验证。',
      '',
    ].join('\n'));
    return 0;
  } catch (error) {
    process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();
if (isCliEntry) {
  process.exitCode = main();
}
