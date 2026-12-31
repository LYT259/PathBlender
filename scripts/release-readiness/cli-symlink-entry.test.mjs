// #487：release-readiness CLI 脚本与 field-handoff/generate-inputs.mjs 经符号链接路径执行时的入口回归测试（node:test）。
// 同时对照真实路径：真实路径必须正常执行，符号链接路径必须给出相同退出码与结果（不再静默退出 0）。
// macOS/Linux 必须真实创建软链；Windows 若因权限/策略不允许创建软链，显式记录原因并跳过该软链子项。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyKitFiles } from './verify-handoff-result.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RR_DIR = HERE;
const SCRIPTS_DIR = resolve(HERE, '..');
const SCRIPT_NAMES = {
  verify: 'verify-handoff-result.mjs',
  prepare: 'prepare-handoff-kit.mjs',
  assets: 'verify-release-assets.mjs',
  host: 'inspect-host.mjs',
};
const REAL = Object.fromEntries(Object.entries(SCRIPT_NAMES).map(([k, n]) => [k, join(RR_DIR, n)]));

let core = null;
try {
  core = await import('@pathblender/core');
} catch {
  core = null;
}
const NEEDS_CORE = { skip: core ? false : '需要先构建 @pathblender/core（npm run build -w @pathblender/core）' };

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const runNode = (scriptPath, args) => {
  const r = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
};

/** 创建符号链接；Windows 不支持/无权限时返回显式原因字符串，其余平台任何失败直接抛出。 */
function makeSymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' && type === 'dir' ? 'junction' : type);
    return null;
  } catch (e) {
    const code = e?.code ?? '';
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'UNKNOWN'].includes(code)) {
      return `Windows 当前环境不允许创建符号链接（${code}）：${e.message}`;
    }
    throw e;
  }
}

/**
 * 搭出三种符号链接入口：
 *  1) linkRoot/scripts-link  -> <repo>/scripts（目录软链，脚本在 …/scripts-link/release-readiness/…）
 *  2) linkRoot/rr-link       -> <repo>/scripts/release-readiness（目录软链直达目录）
 *  3) linkRoot/file-<name>   -> 单个脚本文件软链
 * 返回每种入口下 4 个脚本的路径映射；若 Windows 不支持则返回 { skipReason }。
 */
function buildLinkLayouts(root) {
  const scriptsLink = join(root, 'scripts-link');
  const rrLink = join(root, 'rr-link');
  const r1 = makeSymlink(SCRIPTS_DIR, scriptsLink, 'dir');
  if (r1) return { skipReason: r1 };
  const r2 = makeSymlink(RR_DIR, rrLink, 'dir');
  if (r2) return { skipReason: r2 };
  assert.ok(lstatSync(scriptsLink).isSymbolicLink() || process.platform === 'win32', 'scripts-link 是符号链接');
  const single = {};
  for (const [k, target] of Object.entries(REAL)) {
    const lp = join(root, `file-${SCRIPT_NAMES[k]}`);
    const r3 = makeSymlink(target, lp, 'file');
    if (r3) return { skipReason: r3 };
    assert.ok(lstatSync(lp).isSymbolicLink(), `${lp} 是单文件符号链接`);
    single[k] = lp;
  }
  const layouts = {
    '目录软链 scripts/': Object.fromEntries(Object.keys(SCRIPT_NAMES).map((k) => [k, join(scriptsLink, 'release-readiness', SCRIPT_NAMES[k])])),
    '目录软链 release-readiness/': Object.fromEntries(Object.keys(SCRIPT_NAMES).map((k) => [k, join(rrLink, SCRIPT_NAMES[k])])),
    '单文件软链': single,
  };
  for (const [label, map] of Object.entries(layouts)) {
    for (const [k, p] of Object.entries(map)) {
      assert.ok(p !== realpathSync(p), `${label} ${k}：调用路径本身含符号链接段`);
      assert.equal(realpathSync(p), realpathSync(REAL[k]), `${label} ${k}：软链指向目标脚本`);
    }
  }
  return { layouts };
}

const sample = (t, x) => ({ t, x, y: 0, heading: 0, vx: 1, vy: 0, omega: 0 });
const session = (over = {}) => ({
  app: 'pathblender',
  version: 1,
  fieldId: 'rebuilt-2026',
  savedAt: '2026-12-30T00:00:00.000Z',
  checks: { toleranceS: 0.5, fieldVariant: 'welded' },
  robots: [{
    id: 'r1', name: 'Auto', teamName: '1261', teamNumber: '1261', source: 'pathplanner-path', alliance: 'blue',
    startDelayS: 1, color: '#C5A16A', visible: true, geometry: { lengthM: 0.9, widthM: 0.9, offsetX: 0, offsetY: 0 },
    geometrySource: 'file', moduleLocations: [{ x: 0.3, y: 0.3 }], events: [{ name: 'm', t: 1 }],
    samples: [sample(0, 0), sample(0.02, 1), sample(0.04, 2)],
  }],
  ...over,
});

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

test('符号链接入口对照：inspect-host.mjs 在真实路径与三种软链路径下未知参数均退出 2、stderr 非空', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-host-'));
  try {
    const built = buildLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    const real = runNode(REAL.host, ['--unknown-flag-must-fail']);
    assert.equal(real.code, 2);
    assert.ok(real.err.length > 0 && real.out === '');
    for (const map of Object.values(built.layouts)) {
      const r = runNode(map.host, ['--unknown-flag-must-fail']);
      assert.equal(r.code, 2);
      assert.ok(r.err.length > 0 && r.out === '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接入口：三个目标脚本未知参数在真实路径与三种软链路径下都退出 2、stderr 非空、stdout 为空', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-args-'));
  try {
    const built = buildLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    for (const k of ['verify', 'prepare', 'assets']) {
      const real = runNode(REAL[k], ['--unknown-flag-must-fail']);
      assert.equal(real.code, 2, `真实路径 ${k} 退出 2`);
      assert.ok(real.err.length > 0 && real.out === '', `真实路径 ${k} stderr 非空`);
      for (const [label, map] of Object.entries(built.layouts)) {
        const r = runNode(map[k], ['--unknown-flag-must-fail']);
        assert.equal(r.code, 2, `${label} ${k} 未知参数退出 2（修前为 0 静默）`);
        assert.ok(r.err.length > 0, `${label} ${k} stderr 非空`);
        assert.equal(r.out, '', `${label} ${k} stdout 为空`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接入口：verify-handoff-result 对篡改 .pb 在真实路径与软链路径下均退出 1 并输出差异（默认与 --json）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-verify-'));
  try {
    const built = buildLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    const base = session();
    const tampered = session();
    tampered.robots[0].moduleLocations[0].x += 0.25;
    tampered.robots[0].startDelayS = 0.5;
    writeJson(join(dir, 'base.pb'), base);
    writeJson(join(dir, 'tampered.pb'), tampered);
    const args = ['--baseline', join(dir, 'base.pb'), '--result', join(dir, 'tampered.pb')];
    for (const extra of [[], ['--json']]) {
      const real = runNode(REAL.verify, [...args, ...extra]);
      assert.equal(real.code, 1, '真实路径检出篡改退出 1');
      for (const [label, map] of Object.entries(built.layouts)) {
        const r = runNode(map.verify, [...args, ...extra]);
        assert.equal(r.code, 1, `${label} 篡改 .pb 退出 1（修前为 0 假通过）`);
        if (extra.includes('--json')) {
          const paths = JSON.parse(r.out).differences.map((d) => d.path);
          assert.ok(paths.includes('robots[1261].moduleLocations[0].x'), `${label} JSON 差异路径：${paths.join(',')}`);
          assert.ok(paths.includes('robots[1261].startDelayS'));
        } else {
          assert.ok(r.out.includes('robots[1261].moduleLocations[0].x') && r.out.includes('存在差异'), `${label} 文本输出差异`);
        }
      }
    }
    // 未篡改对照经软链仍退出 0（不是一律报错）
    writeJson(join(dir, 'clean.pb'), base);
    for (const map of Object.values(built.layouts)) {
      assert.equal(runNode(map.verify, ['--baseline', join(dir, 'base.pb'), '--result', join(dir, 'clean.pb')]).code, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接入口：verify-release-assets 对错误/正确 SHA256SUMS 在真实路径与软链路径下分别退出 1 / 0 且有输出', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-assets-'));
  try {
    const built = buildLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    const assetDir = join(dir, 'assets');
    mkdirSync(assetDir, { recursive: true });
    writeFileSync(join(assetDir, 'a.bin'), Buffer.from('pathblender release asset\n'));
    writeFileSync(join(assetDir, 'b.bin'), Buffer.from('second asset\n'));
    const good = join(dir, 'good-SHA256SUMS');
    const bad = join(dir, 'bad-SHA256SUMS');
    writeFileSync(good, `${sha256(readFileSync(join(assetDir, 'a.bin')))}  a.bin\n${sha256(readFileSync(join(assetDir, 'b.bin')))}  b.bin\n`);
    writeFileSync(bad, `${'0'.repeat(64)}  a.bin\n${sha256(readFileSync(join(assetDir, 'b.bin')))}  b.bin\n`);
    for (const jsonFlag of [false, true]) {
      const extra = jsonFlag ? ['--json'] : [];
      const badArgs = ['--dir', assetDir, '--digests', bad, ...extra];
      const goodArgs = ['--dir', assetDir, '--digests', good, ...extra];
      const realBad = runNode(REAL.assets, badArgs);
      const realGood = runNode(REAL.assets, goodArgs);
      assert.equal(realBad.code, 1, '真实路径错误摘要退出 1');
      assert.equal(realGood.code, 0, '真实路径正确摘要退出 0');
      for (const [label, map] of Object.entries(built.layouts)) {
        const rb = runNode(map.assets, badArgs);
        const rg = runNode(map.assets, goodArgs);
        assert.equal(rb.code, 1, `${label} 错误 SHA256SUMS 退出 1（修前为 0 假通过）`);
        assert.equal(rg.code, 0, `${label} 正确 SHA256SUMS 退出 0`);
        assert.ok(rb.out.length > 0, `${label} 失败报告 stdout 非空`);
        if (jsonFlag) {
          const j = JSON.parse(rb.out);
          assert.equal(j.ok, false);
          assert.ok(j.failing.includes('mismatch:a.bin'));
          assert.equal(JSON.parse(rg.out).ok, true);
        } else {
          assert.ok(rb.out.includes('存在未通过项') && rb.out.includes('mismatch:a.bin'), `${label} 输出指明不符资产：${rb.out}`);
          assert.ok(rg.out.includes('全部通过'));
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接入口：prepare-handoff-kit 经真实路径与软链路径都真实写出 20 个清单文件 + README.txt + manifest 并退出 0', NEEDS_CORE, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-prepare-'));
  try {
    const built = buildLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    const checkKit = (kitDir) => {
      const manifestPath = join(kitDir, 'kit-manifest.json');
      assert.ok(existsSync(manifestPath), 'kit-manifest.json 已写出');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      assert.equal(manifest.files.length, 20, 'manifest 清单 20 项');
      const onDisk = verifyKitFiles(kitDir, manifest);
      assert.equal(onDisk.ok, true, `20 个文件与 manifest 摘要一致：${onDisk.problems.join('; ')}`);
      assert.equal(onDisk.files, 20);
      assert.ok(existsSync(join(kitDir, 'README.txt')), 'README.txt 已写出');
      return sha256(readFileSync(manifestPath));
    };
    const realOut = join(dir, 'real-kit');
    const realRun = runNode(REAL.prepare, ['--out', realOut]);
    assert.equal(realRun.code, 0, `真实路径生成 kit 退出 0：${realRun.err}`);
    assert.ok(realRun.out.includes('20 个文件'));
    const expectedManifestSha = checkKit(realOut);

    let kitSeq = 0;
    for (const [label, map] of Object.entries(built.layouts)) {
      kitSeq += 1;
      const outDir = join(dir, `kit-symlink-${kitSeq}`);
      assert.equal(existsSync(outDir), false, '输出目录事先不存在');
      const r = runNode(map.prepare, ['--out', outDir]);
      assert.equal(r.code, 0, `${label} prepare-handoff-kit 退出 0：${r.err}`);
      assert.ok(r.out.includes('20 个文件'), `${label} stdout 非空且报告写出文件数`);
      assert.equal(checkKit(outDir), expectedManifestSha, `${label} 生成的 manifest 与真实路径逐字节相同`);
      // 用真实校验器验证这个经软链生成的 kit 自检与自测通过
      assert.equal(runNode(REAL.verify, ['--kit', outDir, '--verify-kit']).code, 0);
      assert.equal(runNode(REAL.verify, ['--kit', outDir, '--selftest']).code, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FH_DIR = join(SCRIPTS_DIR, 'field-handoff');
const GEN_INPUTS_NAME = 'generate-inputs.mjs';
const REAL_GEN_INPUTS = join(FH_DIR, GEN_INPUTS_NAME);

/** 为 scripts/field-handoff/generate-inputs.mjs 搭出两种目录软链与一种单文件软链入口。 */
function buildGenerateInputsLinkLayouts(root) {
  const scriptsLink = join(root, 'scripts-link');
  const fhLink = join(root, 'fh-link');
  const fileLink = join(root, `file-${GEN_INPUTS_NAME}`);
  const r1 = makeSymlink(SCRIPTS_DIR, scriptsLink, 'dir');
  if (r1) return { skipReason: r1 };
  const r2 = makeSymlink(FH_DIR, fhLink, 'dir');
  if (r2) return { skipReason: r2 };
  const r3 = makeSymlink(REAL_GEN_INPUTS, fileLink, 'file');
  if (r3) return { skipReason: r3 };
  const layouts = {
    '目录软链 scripts/': join(scriptsLink, 'field-handoff', GEN_INPUTS_NAME),
    '目录软链 field-handoff/': join(fhLink, GEN_INPUTS_NAME),
    '单文件软链': fileLink,
  };
  for (const [label, p] of Object.entries(layouts)) {
    assert.ok(p !== realpathSync(p), `${label}：调用路径本身含符号链接段`);
    assert.equal(realpathSync(p), realpathSync(REAL_GEN_INPUTS), `${label}：软链指向 generate-inputs.mjs`);
  }
  return { layouts };
}

test('符号链接入口：generate-inputs.mjs 非法参数在真实路径与目录/单文件软链路径下均退出 2 且 stderr 非空', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-gen-args-'));
  try {
    const built = buildGenerateInputsLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    for (const badArgs of [['--unknown-flag-must-fail'], ['--out']]) {
      const real = runNode(REAL_GEN_INPUTS, badArgs);
      assert.equal(real.code, 2, `真实路径 ${JSON.stringify(badArgs)} 退出 2`);
      assert.ok(real.err.length > 0, '真实路径 stderr 非空');
      for (const [label, scriptPath] of Object.entries(built.layouts)) {
        const r = runNode(scriptPath, badArgs);
        assert.equal(r.code, 2, `${label} ${JSON.stringify(badArgs)} 退出 2（修前为 0 静默）`);
        assert.ok(r.err.length > 0, `${label} stderr 非空`);
        assert.equal(r.out, '', `${label} stdout 为空`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('符号链接入口：generate-inputs.mjs 经真实路径与目录/单文件软链路径传 --out 均真实写出输入文件与 manifest.json', NEEDS_CORE, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-cli-symlink-gen-out-'));
  try {
    const built = buildGenerateInputsLinkLayouts(dir);
    if (built.skipReason) { t.diagnostic(built.skipReason); t.skip(built.skipReason); return; }
    const checkInputs = (outDir) => {
      const inputsDir = join(outDir, 'inputs');
      const manifestPath = join(inputsDir, 'manifest.json');
      assert.ok(existsSync(manifestPath), `${manifestPath} 已写出`);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      assert.ok(Array.isArray(manifest.files) && manifest.files.length === 12, `manifest 列出 12 个输入文件（实际 ${manifest.files?.length}）`);
      for (const f of manifest.files) {
        const abs = join(inputsDir, f.path);
        assert.ok(existsSync(abs), `${f.path} 已写出`);
        const bytes = readFileSync(abs);
        assert.equal(bytes.length, f.bytes, `${f.path} 字节数一致`);
        assert.equal(sha256(bytes), f.sha256, `${f.path} sha256 一致`);
      }
      for (const rel of [
        '1261/deploy/pathplanner/autos/Example Auto.auto',
        '225/TwoPiece.traj',
        '3303.wpilog',
        'reference/1261_practice.wpilog',
      ]) {
        assert.ok(existsSync(join(inputsDir, rel)), `关键输入 ${rel} 存在`);
      }
      return manifest.files;
    };
    const realOut = join(dir, 'real-inputs');
    assert.equal(existsSync(realOut), false, '真实输出目录事先不存在');
    const realRun = runNode(REAL_GEN_INPUTS, ['--out', realOut]);
    assert.equal(realRun.code, 0, `真实路径生成输入退出 0：${realRun.err}`);
    assert.ok(realRun.out.length > 0, '真实路径 stdout 非空');
    const expectedFiles = checkInputs(realOut);

    let seq = 0;
    for (const [label, scriptPath] of Object.entries(built.layouts)) {
      seq += 1;
      const outDir = join(dir, `inputs-symlink-${seq}`);
      assert.equal(existsSync(outDir), false, `${label} 输出目录事先不存在`);
      const r = runNode(scriptPath, ['--out', outDir]);
      assert.equal(r.code, 0, `${label} generate-inputs.mjs 退出 0（修前为 0 但未写任何文件）：${r.err}`);
      assert.ok(r.out.length > 0, `${label} stdout 非空`);
      assert.deepEqual(checkInputs(outDir), expectedFiles, `${label} 写出的输入清单与真实路径一致`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
