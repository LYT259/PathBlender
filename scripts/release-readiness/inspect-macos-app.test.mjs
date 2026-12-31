// inspect-macos-app.sh 的行为测试（node:test）。只在 macOS 上有意义（依赖
// PlistBuddy / codesign / spctl / lipo），其他平台整文件跳过。
// 夹具是隔离临时目录里的伪 .app 结构——绝不触碰 /Applications 里已安装的 App。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'inspect-macos-app.sh');
const DARWIN = process.platform === 'darwin';
const LEGAL = [
  'LICENSE', 'NOTICE.md', 'licenses/FRCDesignApp-MIT.txt', 'licenses/ble-peripheral-rust-MIT.txt',
  'licenses/btleplug-LICENSE.md', 'licenses/x25519-dalek-LICENSE', 'licenses/chacha20poly1305-LICENSE', 'licenses/hkdf-LICENSE',
];
const ICONS = ['icons/icon-day.png', 'icons/icon-night.png', 'icons/icon-mono-day.png', 'icons/icon-mono-night.png'];

const run = (args, cwd) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', cwd });

function plist({ version = '0.1.10-beta.29', build = '0.1.10-beta.29', minMacos = '13.0', identifier = 'org.gh-frc.pathblender', bluetooth = true } = {}) {
  const bt = bluetooth
    ? '    <key>NSBluetoothAlwaysUsageDescription</key>\n    <string>PathBlender uses Bluetooth to exchange path files directly between nearby computers.</string>\n'
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>pathblender-desktop</string>
    <key>CFBundleShortVersionString</key>
    <string>${version}</string>
    <key>CFBundleVersion</key>
    <string>${build}</string>
    <key>CFBundleIdentifier</key>
    <string>${identifier}</string>
    <key>LSMinimumSystemVersion</key>
    <string>${minMacos}</string>
${bt}</dict>
</plist>
`;
}

/** A fake .app in an isolated temp dir. `omit` lists resource paths to leave out. */
function makeBundle(root, name, options = {}) {
  const app = join(root, name);
  const contents = join(app, 'Contents');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(join(contents, 'Resources', 'licenses'), { recursive: true });
  mkdirSync(join(contents, 'Resources', 'icons'), { recursive: true });
  writeFileSync(join(contents, 'Info.plist'), plist(options));
  // A real universal system binary so `lipo -archs` reports both slices.
  try {
    copyFileSync('/usr/bin/true', join(contents, 'MacOS', 'pathblender-desktop'));
  } catch {
    writeFileSync(join(contents, 'MacOS', 'pathblender-desktop'), 'not-a-mach-o');
  }
  const omit = new Set(options.omit ?? []);
  for (const rel of [...LEGAL, ...ICONS, 'Assets.car']) {
    if (omit.has(rel)) continue;
    writeFileSync(join(contents, 'Resources', rel), rel.endsWith('.car') ? Buffer.from([0, 1, 2, 3]) : `fixture ${rel}\n`);
  }
  return app;
}

function temp() {
  return mkdtempSync(join(tmpdir(), 'pb-inspect-macos-'));
}

test('inspect-macos-app.sh: 完整伪包报告版本、最低 macOS、蓝牙键、8 项许可与图标', { skip: !DARWIN }, () => {
  const root = temp();
  try {
    const app = makeBundle(root, 'PathBlender.app');
    const r = run([app]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^version:\s+0\.1\.10-beta\.29$/m);
    assert.match(r.stdout, /^build:\s+0\.1\.10-beta\.29$/m);
    assert.match(r.stdout, /^identifier:\s+org\.gh-frc\.pathblender$/m);
    assert.match(r.stdout, /^minimum macOS:\s+13\.0$/m);
    // 期望值读自仓库的 tauri.conf.json（bundle.macOS.minimumSystemVersion）
    assert.match(r.stdout, /^expected minimum macOS:\s+13\.0$/m);
    assert.match(r.stdout, /^minimum macOS check:\s+matches$/m);
    assert.match(r.stdout, /^host macos:\s+\d+\.\d+( \(≥ 13\.0: this host can run the bundle\))?$/m);
    assert.match(r.stdout, /^bluetooth usage description:\s+present$/m);
    // 复制来的系统二进制切片随系统而异，只要求列出切片或如实报 lipo 失败
    assert.match(r.stdout, /^architectures:\s+(\S+( \S+)*|\(lipo failed\))$/m);
    for (const rel of LEGAL) assert.match(r.stdout, new RegExp(`^resource ${rel.replace(/[.]/g, '\\.')}:\\s+present$`, 'm'), rel);
    for (const rel of ICONS) assert.match(r.stdout, new RegExp(`^resource ${rel.replace(/[.]/g, '\\.')}:\\s+present$`, 'm'), rel);
    assert.match(r.stdout, /^resource Assets\.car:\s+present$/m);
    assert.match(r.stdout, /^legal notices:\s+8\/8 present$/m);
    // 未签名的伪包：封签失败，但默认退出码仍是 0（报告已打印）
    assert.match(r.stdout, /^seal \(strict\):\s+FAILED$/m);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^resource licenses\/x25519-dalek-LICENSE:\s+present$/m);
    // 旧版脚本漏掉的三份许可必须逐项出现
    for (const rel of ['x25519-dalek-LICENSE', 'chacha20poly1305-LICENSE', 'hkdf-LICENSE']) {
      assert.ok(r.stdout.includes(`resource licenses/${rel}:`), rel);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspect-macos-app.sh: 缺许可文件 / 缺蓝牙键 / 版本与最低 macOS 不符时逐项报告，--strict 退出 1', { skip: !DARWIN }, () => {
  const root = temp();
  try {
    const partial = makeBundle(root, 'Partial.app', { omit: ['licenses/hkdf-LICENSE', 'NOTICE.md', 'icons/icon-night.png'], bluetooth: false, minMacos: '12.0', version: '0.1.9' });
    const r = run([partial]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^resource licenses\/hkdf-LICENSE:\s+MISSING$/m);
    assert.match(r.stdout, /^resource NOTICE\.md:\s+MISSING$/m);
    assert.match(r.stdout, /^legal notices:\s+6\/8 present$/m);
    assert.match(r.stdout, /^resource icons\/icon-night\.png:\s+MISSING$/m);
    assert.match(r.stdout, /^bluetooth usage description:\s+MISSING \(NSBluetoothAlwaysUsageDescription\)$/m);
    assert.match(r.stdout, /^minimum macOS check:\s+expected 13\.0, got 12\.0$/m);
    assert.match(r.stdout, /未通过 \d+ 项硬检查/);
    const strict = run([partial, '--strict']);
    assert.equal(strict.status, 1);
    // --expect-version 不符 → MISMATCH
    const wrongVersion = run([partial, '--expect-version', '0.1.10-beta.29']);
    assert.match(wrongVersion.stdout, /^version check:\s+expected 0\.1\.10-beta\.29, got 0\.1\.9$/m);
    const rightVersion = run([partial, '--expect-version', '0.1.9']);
    assert.match(rightVersion.stdout, /^version check:\s+matches 0\.1\.9$/m);
    // --expect-min-macos 覆盖 tauri.conf.json 的期望值
    const override = run([partial, '--expect-min-macos', '12.0']);
    assert.match(override.stdout, /^minimum macOS check:\s+matches$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspect-macos-app.sh: 路径含空格、尾随斜杠、符号链接都能检查', { skip: !DARWIN }, () => {
  const root = temp();
  try {
    const app = makeBundle(root, 'Path Blinder Copy.app');
    assert.ok(app.includes(' '));
    const withSpace = run([app]);
    assert.equal(withSpace.status, 0, withSpace.stderr);
    assert.match(withSpace.stdout, /^version:\s+0\.1\.10-beta\.29$/m);
    const trailing = run([`${app}/`]);
    assert.equal(trailing.status, 0, trailing.stderr);
    assert.match(trailing.stdout, /^minimum macOS:\s+13\.0$/m);
    const link = join(root, 'Linked.app');
    spawnSync('ln', ['-s', app, link]);
    const viaLink = run([link]);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    // 符号链接按物理路径报告，避免 codesign/spctl 看到两个不同的包路径
    assert.match(viaLink.stdout, /^bundle:\s+.*Path Blinder Copy\.app$/m);
    assert.match(viaLink.stdout, /^minimum macOS:\s+13\.0$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspect-macos-app.sh: 不存在 / 不是 .app / 缺 Info.plist / 未知参数 / 缺参数 → 退出 2 并说明原因', { skip: !DARWIN }, () => {
  const root = temp();
  try {
    const missing = run([join(root, 'Nope.app')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /路径不存在或不是目录/);
    const notApp = run([root]);
    assert.equal(notApp.status, 2);
    assert.match(notApp.stderr, /不是 \.app 包/);
    const bare = join(root, 'Bare.app', 'Contents');
    mkdirSync(bare, { recursive: true });
    const noPlist = run([join(root, 'Bare.app')]);
    assert.equal(noPlist.status, 2);
    assert.match(noPlist.stderr, /缺少 .*Info\.plist/);
    const app = makeBundle(root, 'PathBlender.app');
    const unknown = run([app, '--bogus']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /未知参数/);
    const noArg = run([]);
    assert.equal(noArg.status, 2);
    assert.match(noArg.stderr, /需要提供 PathBlender\.app 的路径/);
    const extra = run([app, app]);
    assert.equal(extra.status, 2);
    assert.match(extra.stderr, /多余的位置参数/);
    const dangling = run([app, '--expect-version']);
    assert.equal(dangling.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspect-macos-app.sh: --json 输出可解析，含状态前缀与关键键', { skip: !DARWIN }, () => {
  const root = temp();
  try {
    const app = makeBundle(root, 'PathBlender.app', { omit: ['licenses/hkdf-LICENSE'] });
    const r = run([app, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed['version'], '[info] 0.1.10-beta.29');
    assert.equal(parsed['minimum macOS'], '[info] 13.0');
    assert.equal(parsed['bluetooth usage description'], '[ok] present');
    assert.equal(parsed['resource licenses/hkdf-LICENSE'], '[MISSING] MISSING');
    assert.equal(parsed['legal notices'], '[MISSING] 7/8 present');
    assert.equal(parsed['identifier check'], '[ok] matches org.gh-frc.pathblender');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
