/**
 * Offline verification of downloaded PathBlender release assets.
 *
 * Compares the files in a local directory against a saved GitHub Release
 * manifest — the JSON that `gh api repos/<owner>/<repo>/releases/tags/<tag>`
 * prints, whose assets carry a server-side `digest` (`sha256:…`) and `size`.
 * Nothing is downloaded, written or executed here: the script only reads the
 * directory and the manifest, and prints a per-file verdict.
 *
 * Usage:
 *   node scripts/release-readiness/verify-release-assets.mjs --dir <目录> --manifest <release.json> [--only a,b] [--profile beta|stable|auto] [--json]
 *   node scripts/release-readiness/verify-release-assets.mjs --dir <目录> --digests <SHA256SUMS> [--only a,b] [--json]
 *
 *   --manifest  GitHub REST release JSON (gh api …/releases/tags/<tag>), saved beforehand
 *   --digests   plain `sha256  name` lines (e.g. a SHA256SUMS file) — offline alternative
 *   --only      verify only these comma-separated asset names (others are reported as `skipped`)
 *   --profile   also check that the MANIFEST itself is complete for that channel
 *               (`auto` = beta when release.prerelease is true, else stable)
 *   --allow-size-only  accept `size-only` verdicts as passing
 *   --json      machine-readable verdicts on stdout
 *
 * Verdicts: `ok` (sha256 + size match), `size-only` (manifest has no digest; size matches),
 * `mismatch` (bytes differ), `missing` (in the manifest, not on disk), `unexpected`
 * (on disk, not in the release manifest — reported, never fails), `uncovered` (on disk,
 * not in a --digests list — reported, never fails), `skipped` (in the manifest but
 * not selected by --only — reported, never fails).
 * Exit 0 when every expected asset is `ok` (a `size-only` line counts as ok only with
 * --allow-size-only); 1 when a verdict fails or the manifest is incomplete under
 * --profile; 2 is a usage error or an unreadable manifest/directory.
 *
 * Asset set (from scripts/prepare-release-artifacts.mjs + .github/workflows/release.yml):
 *   Universal DMG, macOS updater tar.gz + sig, Windows online setup.exe + sig, Linux
 *   DEB / AppImage / AppImage.sig / RPM, latest-beta.json — 10 files — plus the Windows
 *   offline setup.exe (every release since 0.1.10-beta.17) and latest.json (stable tags
 *   only). A beta pre-release therefore carries 11 assets; the v0.1.9 stable release
 *   also has 11 (no offline exe, but both feeds); a current stable has 12.
 *
 * Side-effect boundary: reads the directory and the manifest; never touches the
 * network, git, child processes or any file for writing.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'usage: verify-release-assets.mjs --dir <目录> (--manifest <release.json> | --digests <SHA256SUMS>) [--only a,b] [--profile beta|stable|auto] [--allow-size-only] [--json]';

/** @param {string[]} argv */
export function parseArgs(argv) {
  const out = { dir: null, manifest: null, digests: null, only: null, profile: null, allowSizeOnly: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (typeof v !== 'string' || v === '' || v.startsWith('--')) throw new Error(`${a} 需要一个参数值\n${USAGE}`);
      i += 1;
      return v;
    };
    if (a === '--dir') out.dir = value();
    else if (a === '--manifest') out.manifest = value();
    else if (a === '--digests') out.digests = value();
    else if (a === '--only') out.only = value();
    else if (a === '--profile') out.profile = value();
    else if (a === '--allow-size-only') out.allowSizeOnly = true;
    else if (a === '--json') out.json = true;
    else throw new Error(`未知参数：${a}\n${USAGE}`);
  }
  if (!out.dir) throw new Error(`缺少 --dir\n${USAGE}`);
  if ((out.manifest === null) === (out.digests === null)) throw new Error(`--manifest 与 --digests 必须且只能提供一个\n${USAGE}`);
  if (out.only !== null) {
    const names = out.only.split(',').map((s) => s.trim()).filter(Boolean);
    if (names.length === 0) throw new Error(`--only 不能为空\n${USAGE}`);
    out.only = names;
  }
  if (out.profile !== null) {
    if (!['beta', 'stable', 'auto'].includes(out.profile)) throw new Error(`--profile 只接受 beta、stable 或 auto\n${USAGE}`);
    if (out.manifest === null) throw new Error(`--profile 需要 --manifest（Release JSON 带 prerelease/tag_name）\n${USAGE}`);
  }
  return out;
}

/** Expected assets from a GitHub REST release document. @returns {{name:string,size:number|null,sha256:string|null,state:string|null}[]} */
export function expectedFromRelease(release) {
  if (!release || typeof release !== 'object' || !Array.isArray(release.assets)) {
    throw new Error('manifest 不是 GitHub Release JSON（缺少 assets 数组）');
  }
  return release.assets.map((a) => {
    const digest = typeof a.digest === 'string' ? a.digest : null;
    const m = digest && /^sha256:([0-9a-f]{64})$/i.exec(digest);
    return {
      name: String(a.name),
      size: Number.isInteger(a.size) ? a.size : null,
      sha256: m ? m[1].toLowerCase() : null,
      state: typeof a.state === 'string' ? a.state : null,
    };
  });
}

/** Channel and version of a GitHub REST release document. @returns {{channel:'beta'|'stable', version:string|null, tag:string|null}} */
export function releaseProfile(release) {
  const tag = typeof release?.tag_name === 'string' ? release.tag_name : null;
  return {
    channel: release?.prerelease === true ? 'beta' : 'stable',
    version: tag && /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag.replace(/^v/, '')) ? tag.replace(/^v/, '') : null,
    tag,
  };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Asset names a complete release of `channel` at `version` must contain, as
 * RegExp matchers (the RPM release number and the Linux file suffixes are
 * build-dependent, so they are patterns rather than exact names).
 * @returns {RegExp[]}
 */
export function expectedAssetPatterns(channel, version) {
  if (!version) throw new Error('无法从 manifest 的 tag_name 读出版本号（--profile 需要形如 v0.1.10-beta.29 的标签）');
  const v = escapeRe(version);
  const common = [
    new RegExp(`^PathBlender_${v}_universal\\.dmg$`),
    /^PathBlender\.app\.tar\.gz$/,
    /^PathBlender\.app\.tar\.gz\.sig$/,
    new RegExp(`^PathBlender_${v}_x64-setup\\.exe$`),
    new RegExp(`^PathBlender_${v}_x64-setup\\.exe\\.sig$`),
    new RegExp(`^PathBlender_${v}_amd64\\.deb$`),
    new RegExp(`^PathBlender_${v}_amd64\\.AppImage$`),
    new RegExp(`^PathBlender_${v}_amd64\\.AppImage\\.sig$`),
    new RegExp(`^PathBlender-${v}-\\d+\\.x86_64\\.rpm$`),
    /^latest-beta\.json$/,
  ];
  if (channel === 'beta') return [...common, new RegExp(`^PathBlender_${v}_x64-offline-setup\\.exe$`)];
  if (channel === 'stable') return [...common, /^latest\.json$/];
  throw new Error(`未知的 channel：${channel}`);
}

/**
 * Is the manifest itself complete for its channel?
 * @returns {{ profile: string, expectedCount: number, missingFromManifest: string[], extraInManifest: string[], ok: boolean }}
 */
export function checkCompleteness(expected, channel, version) {
  const patterns = expectedAssetPatterns(channel, version);
  const names = expected.map((a) => a.name);
  const missingFromManifest = [];
  const claimed = new Set();
  for (const pattern of patterns) {
    const hit = names.find((n) => pattern.test(n));
    if (hit) claimed.add(hit);
    else missingFromManifest.push(pattern.source);
  }
  const extraInManifest = names.filter((n) => !claimed.has(n));
  return { profile: channel, expectedCount: patterns.length, missingFromManifest, extraInManifest, ok: missingFromManifest.length === 0 };
}

/** Expected assets from `sha256  name` lines. @returns {{name:string,size:null,sha256:string,state:null}[]} */
export function expectedFromDigests(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!m) throw new Error(`无法解析摘要行：${line.slice(0, 80)}`);
    out.push({ name: m[2].trim(), size: null, sha256: m[1].toLowerCase(), state: null });
  }
  if (out.length === 0) throw new Error('摘要文件为空');
  return out;
}

/** Streaming sha256 of one file. @returns {Promise<string>} */
export function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const h = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => h.update(chunk));
    stream.on('end', () => resolvePromise(h.digest('hex')));
  });
}

const FAILING = new Set(['mismatch', 'missing', 'size-only']);

/**
 * Verify every expected asset against the directory.
 * @param {{name:string,size:number|null,sha256:string|null}[]} expected
 * @param {string} dir
 * @param {{allowSizeOnly?:boolean, skipped?:string[], partialList?:boolean}} [options] —
 *   `skipped`: manifest names intentionally not verified (--only);
 *   `partialList`: `expected` comes from a digest file, which usually lists only the
 *   files its author chose, so unlisted directory files are "uncovered", not "unexpected".
 */
export async function verifyDirectory(expected, dir, options = {}) {
  const allowSizeOnly = options.allowSizeOnly === true;
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`目录不存在：${dir}`);
  const onDisk = new Set(readdirSync(root).filter((n) => statSync(join(root, n)).isFile()));
  const verdicts = [];
  for (const asset of expected) {
    const path = join(root, asset.name);
    if (!onDisk.has(asset.name)) {
      verdicts.push({ name: asset.name, verdict: 'missing', detail: '清单中有、目录里没有' });
      continue;
    }
    const size = statSync(path).size;
    if (asset.size !== null && size !== asset.size) {
      verdicts.push({ name: asset.name, verdict: 'mismatch', detail: `大小不符：磁盘 ${size}，清单 ${asset.size}（未再比对 sha256）` });
      continue;
    }
    if (asset.sha256 === null) {
      verdicts.push({ name: asset.name, verdict: 'size-only', detail: `清单无 sha256 digest，仅核对大小 ${size}` });
      continue;
    }
    const actual = await sha256File(path);
    if (actual === asset.sha256) {
      verdicts.push({ name: asset.name, verdict: 'ok', detail: `sha256 ${actual}` });
    } else {
      verdicts.push({ name: asset.name, verdict: 'mismatch', detail: `sha256 不符：磁盘 ${actual}，清单 ${asset.sha256}` });
    }
  }
  for (const name of options.skipped ?? []) {
    verdicts.push({ name, verdict: 'skipped', detail: '清单中有、--only 未选中，未核对' });
  }
  const skippedNames = new Set(options.skipped ?? []);
  const expectedNames = new Set(expected.map((a) => a.name));
  for (const name of onDisk) {
    // A --only subset makes the other manifest assets "skipped" (above), not "unexpected".
    if (expectedNames.has(name) || skippedNames.has(name)) continue;
    if (options.partialList === true) {
      verdicts.push({ name, verdict: 'uncovered', detail: '目录里有、摘要清单里没有，未核对' });
    } else {
      verdicts.push({ name, verdict: 'unexpected', detail: '目录里有、清单中没有' });
    }
  }
  const counts = {};
  for (const v of verdicts) counts[v.verdict] = (counts[v.verdict] ?? 0) + 1;
  const failing = verdicts.filter((v) => FAILING.has(v.verdict) && !(allowSizeOnly && v.verdict === 'size-only'));
  return { dir: root, ok: failing.length === 0, verdicts, counts, failing: failing.map((v) => `${v.verdict}:${v.name}`) };
}

/** Display width (CJK counts 2) so the text report aligns. */
function displayWidth(s) {
  let w = 0;
  for (const ch of s) w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}
function padDisplay(s, width) {
  return s + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  let expected;
  let result;
  let completeness = null;
  try {
    let release = null;
    if (args.manifest !== null) {
      release = JSON.parse(readFileSync(args.manifest, 'utf8'));
      expected = expectedFromRelease(release);
    } else {
      expected = expectedFromDigests(readFileSync(args.digests, 'utf8'));
    }
    if (expected.length === 0) throw new Error('清单里没有任何资产');
    // Completeness is judged on the whole manifest, never on the --only subset.
    if (args.profile !== null && release) {
      const profile = releaseProfile(release);
      const channel = args.profile === 'auto' ? profile.channel : args.profile;
      if (channel !== profile.channel) {
        throw new Error(`--profile ${channel} 与 manifest 不符：tag ${profile.tag ?? '?'} 的 prerelease=${release.prerelease === true}（${profile.channel}）`);
      }
      completeness = checkCompleteness(expected, channel, profile.version);
    }
    const skipped = [];
    if (args.only !== null) {
      const keep = new Set(args.only);
      const unknown = [...keep].filter((n) => !expected.some((a) => a.name === n));
      if (unknown.length) throw new Error(`--only 指定的资产不在清单中：${unknown.join(', ')}`);
      skipped.push(...expected.filter((a) => !keep.has(a.name)).map((a) => a.name));
      expected = expected.filter((a) => keep.has(a.name));
    }
    result = await verifyDirectory(expected, args.dir, { allowSizeOnly: args.allowSizeOnly, skipped, partialList: args.manifest === null });
  } catch (e) {
    process.stderr.write(`错误：${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  if (completeness) {
    result.completeness = completeness;
    if (!completeness.ok) result.ok = false;
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    const label = { ok: '通过', 'size-only': '仅大小', mismatch: '不符', missing: '缺失', unexpected: '多余', skipped: '未核对', uncovered: '未核对' };
    for (const v of result.verdicts) {
      process.stdout.write(`${padDisplay(label[v.verdict], 8)}${v.name}\n        ${v.detail}\n`);
    }
    if (completeness) {
      const parts = [`profile ${completeness.profile}`, `应有 ${completeness.expectedCount} 项`];
      if (completeness.missingFromManifest.length) parts.push(`清单缺少：${completeness.missingFromManifest.join('；')}`);
      if (completeness.extraInManifest.length) parts.push(`清单多出（不判失败）：${completeness.extraInManifest.join('；')}`);
      process.stdout.write(`\n完整性：${completeness.ok ? '齐全' : '不齐全'}（${parts.join('，')}）\n`);
    }
    const order = ['ok', 'size-only', 'mismatch', 'missing', 'unexpected', 'skipped', 'uncovered'];
    // Verdicts sharing a label (skipped / uncovered both read 未核对) are summed, not repeated.
    const parts = [];
    for (const k of order) {
      const n = result.counts[k];
      if (!n) continue;
      const same = parts.find((p) => p.label === label[k]);
      if (same) same.n += n;
      else parts.push({ label: label[k], n });
    }
    process.stdout.write(`${result.ok ? '全部通过' : '存在未通过项'}：${parts.map((p) => `${p.label} ${p.n}`).join('，')}；目录 ${result.dir}\n`);
    if (!result.ok) process.stdout.write(`未通过：${result.failing.join('，')}\n`);
  }
  return result.ok ? 0 : 1;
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
  process.exitCode = await main();
}
