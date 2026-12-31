// verify-release-assets.mjs 的行为测试（node:test，无第三方依赖）。
// 覆盖：解析、五种判定、--only 的未核对项、--profile 的清单完整性（按
// release.yml / prepare-release-artifacts.mjs 的真实资产名）、退出码与报错文本。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  expectedFromDigests,
  expectedFromRelease,
  releaseProfile,
  expectedAssetPatterns,
  checkCompleteness,
  sha256File,
  verifyDirectory,
  main,
} from './verify-release-assets.mjs';

const SCRIPT = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs');
const sha = (s) => createHash('sha256').update(s).digest('hex');

/** The exact asset names release.yml + prepare-release-artifacts.mjs produce. */
function releaseAssetNames(version, { offline = true, stable = false } = {}) {
  const names = [
    `PathBlender_${version}_universal.dmg`,
    'PathBlender.app.tar.gz',
    'PathBlender.app.tar.gz.sig',
    `PathBlender_${version}_x64-setup.exe`,
    `PathBlender_${version}_x64-setup.exe.sig`,
    ...(offline ? [`PathBlender_${version}_x64-offline-setup.exe`] : []),
    `PathBlender_${version}_amd64.deb`,
    `PathBlender_${version}_amd64.AppImage`,
    `PathBlender_${version}_amd64.AppImage.sig`,
    `PathBlender-${version}-1.x86_64.rpm`,
    'latest-beta.json',
    ...(stable ? ['latest.json'] : []),
  ];
  return names;
}

/** The release document and each asset's bytes — no disk involved. */
function releaseDoc(version, opts = {}) {
  const bodies = new Map(releaseAssetNames(version, opts).map((name, i) => [name, `asset ${version} #${i} ${name}\n`]));
  const release = {
    tag_name: `v${version}`,
    prerelease: !opts.stable,
    assets: [...bodies].map(([name, body]) => ({ name, size: Buffer.byteLength(body), state: 'uploaded', digest: `sha256:${sha(body)}` })),
  };
  return { release, bodies };
}

/** A release document + a download directory holding exactly its assets. */
function releaseFixture(version, opts = {}) {
  const { release, bodies } = releaseDoc(version, opts);
  const root = mkdtempSync(join(tmpdir(), 'pb-verify-assets-'));
  const dir = join(root, 'dl');
  mkdirSync(dir);
  const writeAll = () => { for (const [name, body] of bodies) writeFileSync(join(dir, name), body); };
  return {
    root, dir, bodies, release, writeAll,
    manifestPath: () => join(root, 'release.json'),
    writeManifest: () => writeFileSync(join(root, 'release.json'), JSON.stringify(release)),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Run the CLI in a child process and return its exit code + stdout (the in-process
 *  main() writes to the same stdout as the test reporter, so text is captured here). */
function captureMain(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** In-process main() for exit-code-only assertions (output goes to the reporter stream). */
const mainCode = (args) => main(args);

test('parseArgs: 要求 --dir 且 --manifest/--digests 二选一；--profile 只配 --manifest', () => {
  assert.throws(() => parseArgs([]), /缺少 --dir/);
  assert.throws(() => parseArgs(['--dir', 'x']), /必须且只能提供一个/);
  assert.throws(() => parseArgs(['--dir', 'x', '--manifest', 'a', '--digests', 'b']), /必须且只能提供一个/);
  assert.throws(() => parseArgs(['--dir', 'x', '--manifest']), /需要一个参数值/);
  assert.throws(() => parseArgs(['--dir', 'x', '--manifest', 'a', '--bogus']), /未知参数/);
  assert.throws(() => parseArgs(['--dir', 'x', '--manifest', 'a', '--profile', 'nightly']), /只接受 beta、stable 或 auto/);
  assert.throws(() => parseArgs(['--dir', 'x', '--digests', 'a', '--profile', 'beta']), /--profile 需要 --manifest/);
  const ok = parseArgs(['--dir', 'x', '--manifest', 'a', '--only', 'a.dmg, b.exe', '--json', '--profile', 'auto']);
  assert.deepEqual(ok.only, ['a.dmg', 'b.exe']);
  assert.equal(ok.json, true);
  assert.equal(ok.profile, 'auto');
});

test('expectedFromRelease: 解析服务端 digest，拒绝非 Release 文档', () => {
  const { release, bodies } = releaseDoc('0.1.10-beta.29');
  const got = expectedFromRelease(release);
  assert.equal(got.length, 11);
  assert.equal(got[0].sha256, sha(bodies.get(releaseAssetNames('0.1.10-beta.29')[0])));
  assert.throws(() => expectedFromRelease({}), /缺少 assets 数组/);
  assert.throws(() => expectedFromRelease(null), /缺少 assets 数组/);
  // 大写 digest 归一化为小写；未知 digest 形式视为无 digest
  const [upper, odd] = expectedFromRelease({ assets: [
    { name: 'u', size: 1, digest: `SHA256:${sha('alpha').toUpperCase()}` },
    { name: 'o', size: 1, digest: 'md5:abc' },
  ] });
  assert.equal(upper.sha256, sha('alpha'));
  assert.equal(odd.sha256, null);
});

test('expectedFromDigests: 解析 sha256 行并跳过空行/注释', () => {
  const got = expectedFromDigests(`# sum\n${sha('alpha')}  a.dmg\n\n${sha('beta')} *b.exe\n`);
  assert.deepEqual(got.map((a) => a.name), ['a.dmg', 'b.exe']);
  assert.equal(got[1].sha256, sha('beta'));
  assert.throws(() => expectedFromDigests(''), /为空/);
  assert.throws(() => expectedFromDigests('not-a-hash  x'), /无法解析/);
});

test('releaseProfile: prerelease → beta，否则 stable；tag 去掉前导 v', () => {
  assert.deepEqual(releaseProfile({ tag_name: 'v0.1.10-beta.29', prerelease: true }), { channel: 'beta', version: '0.1.10-beta.29', tag: 'v0.1.10-beta.29' });
  assert.deepEqual(releaseProfile({ tag_name: 'v0.1.9', prerelease: false }), { channel: 'stable', version: '0.1.9', tag: 'v0.1.9' });
  assert.equal(releaseProfile({ tag_name: 'not-a-version', prerelease: false }).version, null);
  assert.equal(releaseProfile(null).tag, null);
});

test('checkCompleteness: beta 11 项 / v0.1.9 stable 11 项 / 现行 stable 12 项；缺项与多项分开报', () => {
  const beta = expectedFromRelease(releaseDoc('0.1.10-beta.29').release);
  const okBeta = checkCompleteness(beta, 'beta', '0.1.10-beta.29');
  assert.equal(okBeta.ok, true);
  assert.equal(okBeta.expectedCount, 11);
  assert.deepEqual(okBeta.extraInManifest, []);
  // 清单里少了离线包：不算完整（发布中断的草稿清单就是这副样子）
  const partial = beta.filter((a) => !a.name.endsWith('-offline-setup.exe'));
  const missing = checkCompleteness(partial, 'beta', '0.1.10-beta.29');
  assert.equal(missing.ok, false);
  assert.equal(missing.missingFromManifest.length, 1);
  assert.match(missing.missingFromManifest[0], /offline-setup/);
  // beta 清单按 stable 口径：缺 latest.json，离线包算「多出」
  const asStable = checkCompleteness(beta, 'stable', '0.1.10-beta.29');
  assert.equal(asStable.ok, false);
  assert.match(asStable.missingFromManifest[0], /latest\\\.json/);
  assert.deepEqual(asStable.extraInManifest, ['PathBlender_0.1.10-beta.29_x64-offline-setup.exe']);
  // v0.1.9：无离线包、双 feed → 11 项，stable 口径齐全
  const v019 = expectedFromRelease(releaseDoc('0.1.9', { offline: false, stable: true }).release);
  assert.equal(v019.length, 11);
  assert.equal(checkCompleteness(v019, 'stable', '0.1.9').ok, true);
  // 现行 stable：离线包 + 双 feed → 12 项，多出的离线包只报告不判失败
  const v0110 = expectedFromRelease(releaseDoc('0.1.10', { stable: true }).release);
  assert.equal(v0110.length, 12);
  const stable = checkCompleteness(v0110, 'stable', '0.1.10');
  assert.equal(stable.ok, true);
  assert.deepEqual(stable.extraInManifest, ['PathBlender_0.1.10_x64-offline-setup.exe']);
  // 版本不符的资产名不算命中
  const wrongVersion = checkCompleteness(beta, 'beta', '0.1.10-beta.30');
  assert.equal(wrongVersion.ok, false);
  assert.ok(wrongVersion.missingFromManifest.length >= 8);
  // 读不出版本号 → 明确报错而不是放行
  assert.throws(() => checkCompleteness(beta, 'beta', null), /读出版本号/);
  assert.throws(() => expectedAssetPatterns('nightly', '1.0.0'), /未知的 channel/);
});

test('verifyDirectory: 通过/不符/缺失/多余 四种判定 + 计数与未通过清单', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    const expected = expectedFromRelease(f.release);
    // 先去掉一个文件制造「缺失」
    rmSync(join(f.dir, 'PathBlender_0.1.10-beta.29_amd64.deb'));
    const r = await verifyDirectory(expected, f.dir);
    const by = Object.fromEntries(r.verdicts.map((v) => [v.name, v.verdict]));
    assert.equal(by['PathBlender_0.1.10-beta.29_universal.dmg'], 'ok');
    assert.equal(by['PathBlender_0.1.10-beta.29_amd64.deb'], 'missing');
    assert.equal(r.ok, false);
    assert.deepEqual(r.failing, ['missing:PathBlender_0.1.10-beta.29_amd64.deb']);
    // 同长度改一个字节 → 不符（sha256）；长度不同只会报大小不符，所以这里保持字节数一致
    const feed = f.bodies.get('latest-beta.json');
    writeFileSync(join(f.dir, 'latest-beta.json'), `X${feed.slice(1)}`);
    const r2 = await verifyDirectory(expected, f.dir);
    assert.equal(r2.verdicts.find((v) => v.name === 'latest-beta.json').verdict, 'mismatch');
    assert.match(r2.verdicts.find((v) => v.name === 'latest-beta.json').detail, /sha256 不符/);
    // 大小不同 → 直接报大小不符，并说明未再比 sha256
    writeFileSync(join(f.dir, 'PathBlender_0.1.10-beta.29_universal.dmg'), 'short');
    const r3 = await verifyDirectory(expected, f.dir);
    assert.match(r3.verdicts.find((v) => v.name.endsWith('_universal.dmg')).detail, /大小不符.*未再比对 sha256/);
    // 目录里多出的文件只报告，不判失败
    writeFileSync(join(f.dir, 'release.json'), '{}');
    const r4 = await verifyDirectory(expected, f.dir);
    assert.equal(r4.verdicts.find((v) => v.name === 'release.json').verdict, 'unexpected');
    // 全部补齐 → 整体通过（多余文件不阻断），计数齐全
    f.writeAll();
    const r5 = await verifyDirectory(expected, f.dir);
    assert.equal(r5.ok, true);
    assert.deepEqual(r5.counts, { ok: 11, unexpected: 1 });
    assert.deepEqual(r5.failing, []);
    // 清单里带路径分隔符的名字不会被读到目录之外
    const evil = expectedFromRelease({ assets: [{ name: '../escape', size: 1, digest: `sha256:${sha('x')}` }] });
    const r6 = await verifyDirectory(evil, f.dir);
    assert.equal(r6.verdicts[0].verdict, 'missing');
  } finally {
    f.cleanup();
  }
});

test('verifyDirectory: 无 digest 时仅核对大小，默认不算通过；--only 未选中的按 skipped 报告', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    const noDigest = expectedFromRelease({ assets: [{ name: 'PathBlender_0.1.10-beta.29_universal.dmg', size: f.bodies.get('PathBlender_0.1.10-beta.29_universal.dmg').length }] });
    const r = await verifyDirectory(noDigest, f.dir);
    assert.equal(r.verdicts[0].verdict, 'size-only');
    assert.equal(r.ok, false);
    assert.deepEqual(r.failing, ['size-only:PathBlender_0.1.10-beta.29_universal.dmg']);
    const r2 = await verifyDirectory(noDigest, f.dir, { allowSizeOnly: true });
    assert.equal(r2.ok, true);
    const wrongSize = expectedFromRelease({ assets: [{ name: 'PathBlender_0.1.10-beta.29_universal.dmg', size: 6 }] });
    const r3 = await verifyDirectory(wrongSize, f.dir, { allowSizeOnly: true });
    assert.equal(r3.verdicts[0].verdict, 'mismatch');
    assert.equal(r3.ok, false);
    // skipped 永远不判失败，但出现在计数里
    const r4 = await verifyDirectory(noDigest, f.dir, { allowSizeOnly: true, skipped: ['latest-beta.json'] });
    assert.equal(r4.ok, true);
    assert.deepEqual(r4.counts, { 'size-only': 1, unexpected: 9, skipped: 1 }, 'the skipped file is no longer double-reported as unexpected');
    assert.equal(r4.verdicts.find((v) => v.name === 'latest-beta.json').verdict, 'skipped');
    assert.ok(!r4.verdicts.some((v) => v.name === 'latest-beta.json' && v.verdict === 'unexpected'));
  } finally {
    f.cleanup();
  }
});

test('sha256File: 对文件内容做流式 sha256', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    const name = 'PathBlender_0.1.10-beta.29_universal.dmg';
    assert.equal(await sha256File(join(f.dir, name)), sha(f.bodies.get(name)));
  } finally {
    f.cleanup();
  }
});

test('main: 完整的 11 项 beta 资产 → 退出 0；--profile auto/beta 判齐全', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    f.writeManifest();
    const plain = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json']);
    assert.equal(plain.code, 0);
    const parsed = JSON.parse(plain.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.completeness, undefined, 'no profile → no completeness block');
    for (const auto of ['auto', 'beta']) {
      const r = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json', '--profile', auto]);
      assert.equal(r.code, 0);
      const p = JSON.parse(r.stdout);
      assert.equal(p.completeness.ok, true);
      assert.equal(p.completeness.expectedCount, 11);
      assert.equal(p.completeness.profile, 'beta');
    }
    // 文本报告：完整性一行 + 计数汇总
    const text = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--profile', 'auto']);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /完整性：齐全（profile beta，应有 11 项）/);
    assert.match(text.stdout, /全部通过：通过 11；目录 /);
    assert.doesNotMatch(text.stdout, /未通过：/);
  } finally {
    f.cleanup();
  }
});

test('main: --only 只核对选中的，其余按「未核对」报告；清单外的名字 → 退出 2', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    f.writeManifest();
    const r = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'PathBlender_0.1.10-beta.29_universal.dmg, latest-beta.json', '--json']);
    assert.equal(r.code, 0);
    const p = JSON.parse(r.stdout);
    assert.deepEqual(p.counts, { ok: 2, skipped: 9 }, 'unselected manifest assets are skipped, never "unexpected"');
    // 即使未选中的文件在磁盘上被删掉，也不影响 --only 的结论
    rmSync(join(f.dir, 'PathBlender-0.1.10-beta.29-1.x86_64.rpm'));
    const r2 = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'latest-beta.json', '--json']);
    assert.equal(r2.code, 0);
    assert.equal(JSON.parse(r2.stdout).ok, true);
    const text = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'latest-beta.json']);
    assert.match(text.stdout, /未核对\s+PathBlender-0\.1\.10-beta\.29-1\.x86_64\.rpm/);
    assert.match(text.stdout, /全部通过：通过 1，未核对 10；目录 /);
    // 真正不在清单里的文件仍是「多余」
    writeFileSync(join(f.dir, 'release.json'), '{}');
    const extra = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'latest-beta.json', '--json']);
    assert.deepEqual(JSON.parse(extra.stdout).counts, { ok: 1, skipped: 10, unexpected: 1 });
    const unknown = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'nope']);
    assert.equal(unknown.code, 2);
  } finally {
    f.cleanup();
  }
});

test('main: 缺失 / 篡改 / size-only → 退出 1，报错列出未通过项；--allow-size-only 放行 size-only', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    f.writeManifest();
    rmSync(join(f.dir, 'PathBlender-0.1.10-beta.29-1.x86_64.rpm'));
    writeFileSync(join(f.dir, 'PathBlender_0.1.10-beta.29_x64-setup.exe.sig'), 'tampered signature\n');
    const r = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath()]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /缺失\s+PathBlender-0\.1\.10-beta\.29-1\.x86_64\.rpm/);
    assert.match(r.stdout, /不符\s+PathBlender_0\.1\.10-beta\.29_x64-setup\.exe\.sig/);
    assert.match(r.stdout, /存在未通过项：通过 9，不符 1，缺失 1；目录 /);
    assert.match(r.stdout, /未通过：mismatch:PathBlender_0\.1\.10-beta\.29_x64-setup\.exe\.sig，missing:PathBlender-0\.1\.10-beta\.29-1\.x86_64\.rpm\n$/);
    // size-only：清单没有 digest
    const noDigest = { ...f.release, assets: f.release.assets.map((a) => ({ ...a, digest: null })) };
    writeFileSync(f.manifestPath(), JSON.stringify(noDigest));
    f.writeAll();
    const sizeOnly = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json']);
    assert.equal(sizeOnly.code, 1);
    assert.equal(JSON.parse(sizeOnly.stdout).counts['size-only'], 11);
    const allowed = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--allow-size-only', '--json']);
    assert.equal(allowed.code, 0);
  } finally {
    f.cleanup();
  }
});

test('main: 清单本身不完整（少了离线包）→ 不加 --profile 会放行，加 --profile auto 退出 1 并点名', async () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    const partial = { ...f.release, assets: f.release.assets.filter((a) => !a.name.endsWith('-offline-setup.exe')) };
    const bodies = new Map(f.bodies);
    bodies.delete('PathBlender_0.1.10-beta.29_x64-offline-setup.exe');
    for (const [name, body] of bodies) writeFileSync(join(f.dir, name), body);
    writeFileSync(f.manifestPath(), JSON.stringify(partial));
    // 陷阱：只比对「清单里有的」，草稿清单会被当成全部通过
    const naive = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json']);
    assert.equal(naive.code, 0);
    // --profile auto 读 prerelease=true → beta 口径 → 少了离线包
    const strict = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json', '--profile', 'auto']);
    assert.equal(strict.code, 1);
    const p = JSON.parse(strict.stdout);
    assert.equal(p.completeness.ok, false);
    assert.equal(p.completeness.missingFromManifest.length, 1);
    assert.match(p.completeness.missingFromManifest[0], /offline-setup/);
    assert.deepEqual(p.failing, []);
    const text = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--profile', 'beta']);
    assert.equal(text.code, 1);
    assert.match(text.stdout, /完整性：不齐全（profile beta，应有 11 项，清单缺少：.*offline-setup/);
    // --profile 与 manifest 的 prerelease 不符 → 用法错误
    const mismatch = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--profile', 'stable']);
    assert.equal(mismatch.code, 2);
    // 空清单 → 退出 2
    writeFileSync(f.manifestPath(), JSON.stringify({ tag_name: 'v0.1.10-beta.29', prerelease: true, assets: [] }));
    const empty = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath()]);
    assert.equal(empty.code, 2);
  } finally {
    f.cleanup();
  }
});

test('main: v0.1.9 形态（无离线包、双 feed）按 --profile stable 判齐全，11 项', async () => {
  const f = releaseFixture('0.1.9', { offline: false, stable: true });
  try {
    f.writeAll();
    f.writeManifest();
    const r = await captureMain(['--dir', f.dir, '--manifest', f.manifestPath(), '--json', '--profile', 'auto']);
    assert.equal(r.code, 0);
    const p = JSON.parse(r.stdout);
    assert.equal(p.completeness.profile, 'stable');
    assert.equal(p.completeness.expectedCount, 11);
    assert.equal(p.counts.ok, 11);
    // --digests 离线摘要表同样能走通（只有一项时只比一项）；表里没列的文件记为「未核对」，不是「多余」
    const sums = join(f.root, 'SHA256SUMS');
    const name = 'PathBlender_0.1.9_universal.dmg';
    writeFileSync(sums, `${sha(f.bodies.get(name))}  ${name}\n`);
    const d = await captureMain(['--dir', f.dir, '--digests', sums, '--json']);
    assert.equal(d.code, 0);
    assert.deepEqual(JSON.parse(d.stdout).counts, { ok: 1, uncovered: 10 });
    const dText = await captureMain(['--dir', f.dir, '--digests', sums]);
    assert.equal(dText.code, 0);
    assert.match(dText.stdout, /未核对\s+latest-beta\.json\n        目录里有、摘要清单里没有，未核对/);
    assert.equal((dText.stdout.match(/^多余/m) ?? []).length, 0);
    assert.match(dText.stdout, /全部通过：通过 1，未核对 10；目录 /);
    // 表里两项、--only 只选一项：被排除的一项与表外的九项合写成「未核对 10」，不重复成两段
    const second = 'latest-beta.json';
    writeFileSync(sums, `${sha(f.bodies.get(name))}  ${name}\n${sha(f.bodies.get(second))}  ${second}\n`);
    const dOnly = await captureMain(['--dir', f.dir, '--digests', sums, '--json', '--only', name]);
    assert.equal(dOnly.code, 0);
    assert.deepEqual(JSON.parse(dOnly.stdout).counts, { ok: 1, uncovered: 9, skipped: 1 });
    const dOnlyText = await captureMain(['--dir', f.dir, '--digests', sums, '--only', name]);
    assert.match(dOnlyText.stdout, /全部通过：通过 1，未核对 10；目录 /);
    assert.equal((dOnlyText.stdout.match(/未核对 \d+/g) ?? []).length, 1, 'one 未核对 figure in the summary');
    // 摘要表里列了、目录里没有 → 缺失，退出 1
    writeFileSync(sums, `${sha(f.bodies.get(name))}  ${name}\n${'0'.repeat(64)}  not-downloaded.deb\n`);
    const dMissing = await captureMain(['--dir', f.dir, '--digests', sums, '--json']);
    assert.equal(dMissing.code, 1);
    assert.deepEqual(JSON.parse(dMissing.stdout).counts, { ok: 1, uncovered: 10, missing: 1 });
  } finally {
    f.cleanup();
  }
});

test('CLI: 进程退出码与 --json 输出', () => {
  const f = releaseFixture('0.1.10-beta.29');
  try {
    f.writeAll();
    f.writeManifest();
    const ok = spawnSync(process.execPath, [SCRIPT, '--dir', f.dir, '--manifest', f.manifestPath(), '--json'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.ok, true);
    const bad = spawnSync(process.execPath, [SCRIPT, '--dir', f.dir], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /必须且只能提供一个/);
    const tampered = spawnSync(process.execPath, [SCRIPT, '--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'latest-beta.json'], { encoding: 'utf8' });
    assert.equal(tampered.status, 0);
    writeFileSync(join(f.dir, 'latest-beta.json'), '{"version":"0.0.0"}');
    const fail = spawnSync(process.execPath, [SCRIPT, '--dir', f.dir, '--manifest', f.manifestPath(), '--only', 'latest-beta.json'], { encoding: 'utf8' });
    assert.equal(fail.status, 1);
    assert.match(fail.stdout, /未通过：mismatch:latest-beta\.json/);
  } finally {
    f.cleanup();
  }
});
