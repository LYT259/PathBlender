// inspect-host.mjs 解析函数、命令接线与参数处理的行为测试（node:test）。
// 「单测已验」= 纯函数 + 注入假 query 的命令接线（argv 形态、退出码、解析）；
// 真实 query()（execFileSync）的退出码、命令不存在与 argv 由同目录的
// inspect-host.commands.test.mjs 在隔离子进程里验证。
// 「实体未验」= 真实 Windows/Linux 上 reg / powershell.exe / dpkg-query /
// dpkg-deb / rpm / ldconfig 的实际输出（见脚本头注释）。假 query 的夹具输出
// 取自各命令的公开文档格式，第一次实机运行时请把真实输出带回校正。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  parseRegQueryPv,
  windowsReleaseFromBuild,
  parseDpkgQuery,
  parseLddVersion,
  parseAuthenticodeStatus,
  parsePowerShellJson,
  buildInstallerQuery,
  parseInstallerSignature,
  installerKind,
  parseDebianControl,
  parseDebianDepends,
  parseRpmQueryFormat,
  parseRpmRequires,
  parseLdconfigSoname,
  appImageFacts,
  dataDirsFor,
  collectWindows,
  collectLinux,
  main,
} from './inspect-host.mjs';

const SCRIPT = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs');
const ON_WINDOWS = process.platform === 'win32';

test('parseArgs: --installer 需要路径，拒绝未知参数', () => {
  assert.deepEqual(parseArgs([]), { installer: null, json: false });
  assert.deepEqual(parseArgs(['--installer', 'x.exe', '--json']), { installer: 'x.exe', json: true });
  assert.throws(() => parseArgs(['--installer']), /需要一个文件路径/);
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
});

test('parseRegQueryPv: 读取 WebView2 版本，缺失返回 null', () => {
  const out = '\nHKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}\n    pv    REG_SZ    131.0.2903.86\n';
  assert.equal(parseRegQueryPv(out), '131.0.2903.86');
  assert.equal(parseRegQueryPv('ERROR: The system was unable to find the specified registry key or value.'), null);
  assert.equal(parseRegQueryPv(null), null);
});

test('windowsReleaseFromBuild: 10 / 11 / 更早 / 无法判断', () => {
  assert.equal(windowsReleaseFromBuild('10.0.22631.3447'), '11');
  assert.equal(windowsReleaseFromBuild('10.0.19045.4291'), '10');
  assert.equal(windowsReleaseFromBuild('6.1.7601'), 'older');
  assert.equal(windowsReleaseFromBuild(''), null);
  assert.equal(windowsReleaseFromBuild(undefined), null);
});

test('parseDpkgQuery: 安装状态与版本', () => {
  assert.deepEqual(parseDpkgQuery('install ok installed 0.1.10-beta.29'), { installed: true, status: 'install ok installed', version: '0.1.10-beta.29' });
  assert.deepEqual(parseDpkgQuery('deinstall ok config-files 0.1.9'), { installed: false, status: 'deinstall ok config-files', version: '0.1.9' });
  assert.equal(parseDpkgQuery(''), null);
  assert.equal(parseDpkgQuery(null), null);
});

test('parseLddVersion: glibc 版本', () => {
  assert.equal(parseLddVersion('ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35\nCopyright (C) 2022 Free Software Foundation, Inc.'), '2.35');
  assert.equal(parseLddVersion('ldd (GNU libc) 2.31'), '2.31');
  assert.equal(parseLddVersion('not installed'), null);
});

test('parseAuthenticodeStatus: 仅接受单个状态词', () => {
  assert.equal(parseAuthenticodeStatus('NotSigned\r\n'), 'NotSigned');
  assert.equal(parseAuthenticodeStatus('Valid'), 'Valid');
  assert.equal(parseAuthenticodeStatus('Get-AuthenticodeSignature : The file does not exist.'), null);
  assert.equal(parseAuthenticodeStatus(null), null);
});

test('parsePowerShellJson: 正常对象 / 空串 / BOM / null / 非 JSON / 前后夹杂文本 / 非对象', () => {
  const entry = { DisplayName: 'PathBlender', DisplayVersion: '0.1.10-beta.29', InstallLocation: 'C:\\Users\\x\\AppData\\Local\\PathBlender' };
  assert.deepEqual(parsePowerShellJson(JSON.stringify(entry)), entry);
  // 未安装时管道为空 → 空串；不得抛异常
  assert.equal(parsePowerShellJson(''), null);
  assert.equal(parsePowerShellJson('   \r\n'), null);
  assert.deepEqual(parsePowerShellJson('\uFEFF' + JSON.stringify(entry)), entry);
  assert.equal(parsePowerShellJson('null'), null);
  assert.equal(parsePowerShellJson('Get-ItemProperty : 找不到路径'), null);
  assert.equal(parsePowerShellJson(null), null);
  // Windows PowerShell 可能在前后夹带 CLIXML 进度/警告文本
  const noisy = '#< CLIXML\r\n' + JSON.stringify(entry) + '\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04" />';
  assert.deepEqual(parsePowerShellJson(noisy), entry);
  // 合法 JSON 但不是对象 → null
  assert.equal(parsePowerShellJson('[1,2]'), null);
  assert.equal(parsePowerShellJson('42'), null);
  // 花括号不配对 → null
  assert.equal(parsePowerShellJson('{ "a": 1'), null);
});

test('buildInstallerQuery: 安装包路径不进入命令串，只走环境变量', () => {
  const { script, env } = buildInstallerQuery();
  assert.equal(typeof script, 'string');
  assert.match(script, /\$env:PB_INSTALLER_PATH/);
  assert.match(script, /-LiteralPath \$p/);
  // 脚本里没有子表达式与反引号：调用方也没有任何可拼接的入口
  assert.ok(!/\$\(|`/.test(script));
  assert.deepEqual(Object.keys(env), ['PB_INSTALLER_PATH']);
  // 构造函数不接收路径：含 $、反引号、引号、分号的文件名只可能出现在 env 值里
  assert.equal(buildInstallerQuery().script, script);
});

test('parseInstallerSignature: STATUS/PRODUCTVERSION 两行输出', () => {
  assert.deepEqual(parseInstallerSignature('STATUS=NotSigned\r\nPRODUCTVERSION=\r\n'), { status: 'NotSigned', productVersion: null });
  assert.deepEqual(parseInstallerSignature('STATUS=Valid\nPRODUCTVERSION=0.1.10-beta.29\n'), { status: 'Valid', productVersion: '0.1.10-beta.29' });
  assert.equal(parseInstallerSignature(''), null);
  assert.equal(parseInstallerSignature('STATUS=The file does not exist'), null);
  assert.equal(parseInstallerSignature(null), null);
});

test('installerKind: 按文件名识别安装包类型', () => {
  assert.equal(installerKind('PathBlender_0.1.10-beta.29_x64-offline-setup.exe'), 'exe-offline');
  assert.equal(installerKind('PathBlender_0.1.10-beta.29_x64-setup.exe'), 'exe-online');
  assert.equal(installerKind('PathBlender_0.1.10-beta.29_amd64.deb'), 'deb');
  assert.equal(installerKind('PathBlender-0.1.10-beta.29-1.x86_64.rpm'), 'rpm');
  assert.equal(installerKind('PathBlender_0.1.10-beta.29_amd64.AppImage'), 'appimage');
  assert.equal(installerKind('PathBlender_0.1.10-beta.29_universal.dmg'), null);
  assert.equal(installerKind(null), null);
});

test('parseDebianControl / parseDebianDepends: 控制字段、续行与依赖归一', () => {
  const control = 'Package: path-blender\nVersion: 0.1.10-beta.29\nArchitecture: amd64\nInstalled-Size: 123456\nDepends: libwebkit2gtk-4.1-0 (>= 2.40), libgtk-3-0,\n  libayatana-appindicator3-1, libssl3 | libssl3t64\nPriority: optional\n';
  const got = parseDebianControl(control);
  assert.equal(got.fields.Package, 'path-blender');
  assert.equal(got.fields.Version, '0.1.10-beta.29');
  assert.equal(got.fields.Architecture, 'amd64');
  assert.deepEqual(got.depends, ['libwebkit2gtk-4.1-0', 'libgtk-3-0', 'libayatana-appindicator3-1', 'libssl3']);
  assert.equal(parseDebianControl(''), null);
  assert.equal(parseDebianControl('dpkg-deb: error: file is not a debian binary archive'), null);
  assert.deepEqual(parseDebianDepends('a (>= 1) | b, c'), ['a', 'c']);
  assert.deepEqual(parseDebianDepends(undefined), []);
});

test('parseRpmQueryFormat / parseRpmRequires / parseLdconfigSoname', () => {
  assert.deepEqual(parseRpmQueryFormat('path-blender\n0.1.10-beta.29\nx86_64\n'), { name: 'path-blender', version: '0.1.10-beta.29', arch: 'x86_64' });
  assert.equal(parseRpmQueryFormat('package path-blender is not installed\n'), null);
  assert.equal(parseRpmQueryFormat(''), null);
  assert.deepEqual(
    parseRpmRequires('libwebkit2gtk-4.1.so.0()(64bit)\nrpmlib(CompressedFileNames) <= 3.0.4-1\nlibgtk-3.so.0()(64bit)\n/bin/sh\n'),
    ['libwebkit2gtk-4.1.so.0()(64bit)', 'libgtk-3.so.0()(64bit)', '/bin/sh'],
  );
  assert.deepEqual(parseRpmRequires(null), []);
  const cache = '\tlibwebkit2gtk-4.1.so.0 (libc6,x86-64) => /usr/lib/x86_64-linux-gnu/libwebkit2gtk-4.1.so.0\n\tlibgtk-3.so.0 (libc6,x86-64) => /usr/lib/x86_64-linux-gnu/libgtk-3.so.0\n';
  assert.equal(parseLdconfigSoname(cache), true);
  assert.equal(parseLdconfigSoname('\tlibwebkit2gtk-4.0.so.37 (libc6,x86-64) => /usr/lib/x86_64-linux-gnu/webkit2gtk-4.0/libwebkit2gtk-4.0.so.37\n'), false);
  assert.equal(parseLdconfigSoname(''), false);
  assert.equal(parseLdconfigSoname(null), false);
});

test('appImageFacts: 可执行位与 ELF 魔数（只读文件头，不执行）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    const img = join(root, 'PathBlender_amd64.AppImage');
    writeFileSync(img, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 1, 2, 3]));
    chmodSync(img, 0o644);
    let facts = appImageFacts(img);
    assert.equal(facts.elf, true);
    assert.equal(facts.size, 11);
    if (!ON_WINDOWS) assert.equal(facts.executable, false);
    chmodSync(img, 0o755);
    facts = appImageFacts(img);
    if (!ON_WINDOWS) assert.equal(facts.executable, true);
    const notElf = join(root, 'broken.AppImage');
    writeFileSync(notElf, 'PK\u0003\u0004zip-payload');
    assert.equal(appImageFacts(notElf).elf, false);
    assert.equal(appImageFacts(join(root, 'missing.AppImage')), null);
    assert.equal(appImageFacts(root), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dataDirsFor: 只探测目录存在性，路径来自 env/家目录；未知平台为空', () => {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-home-'));
  try {
    mkdirSync(join(root, 'AppData', 'Local', 'org.gh-frc.pathblender'), { recursive: true });
    mkdirSync(join(root, '.local', 'share', 'org.gh-frc.pathblender'), { recursive: true });
    const win = dataDirsFor('win32', { LOCALAPPDATA: join(root, 'AppData', 'Local') }, root);
    assert.deepEqual(win.map((d) => [d.label, d.exists]), [['webview2-profile (autosave/prefs)', true], ['program', false]]);
    const linux = dataDirsFor('linux', {}, root);
    assert.deepEqual(linux.map((d) => [d.label, d.exists]), [['app data (XDG)', true], ['app cache (XDG)', false]]);
    const xdg = dataDirsFor('linux', { XDG_DATA_HOME: join(root, 'elsewhere') }, root);
    assert.equal(xdg[0].path, join(root, 'elsewhere', 'org.gh-frc.pathblender'));
    assert.deepEqual(dataDirsFor('darwin', {}, root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectWindows: 命令接线（注入假 query）—— 无安装包', () => {
  // 第一个 hive 未命中、第二个命中
  const calls = [];
  const query = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'reg' && args[1].startsWith('HKLM\\SOFTWARE\\WOW6432Node')) return 'ERROR: The system was unable to find the specified registry key or value.';
    if (cmd === 'reg') return '\n    pv    REG_SZ    131.0.2903.86\n';
    return JSON.stringify({ DisplayName: 'PathBlender', DisplayVersion: '0.1.9', InstallLocation: 'C:\\Users\\p\\AppData\\Local\\PathBlender' });
  };
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    const { facts, notes } = collectWindows(null, { query, env: { LOCALAPPDATA: root, PROCESSOR_ARCHITECTURE: 'AMD64' }, home: () => root, exists: () => false });
    assert.deepEqual(facts.webview2, { installed: true, version: '131.0.2903.86' });
    assert.equal(facts.pathblender.DisplayVersion, '0.1.9');
    assert.equal(facts.os.arch, 'AMD64');
    assert.equal(facts.installer, undefined);
    assert.equal(notes.length, 0);
    // reg query 的参数是固定 argv，无 shell
    assert.deepEqual(calls[0].args, ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', '/v', 'pv']);
    assert.deepEqual(calls[1].args.slice(0, 3), ['query', 'HKLM\\SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', '/v']);
    assert.equal(calls[2].cmd, 'powershell.exe');
    assert.match(calls[2].args[3], /ConvertTo-Json/);
    assert.match(calls[2].args[3], /UTF8Encoding/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectWindows: 未安装（空输出）与非 JSON 输出都不崩溃，note 说清楚', () => {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    const noEntry = collectWindows(null, { query: () => '', env: {}, home: () => root, exists: () => false });
    assert.equal(noEntry.facts.pathblender, null);
    assert.ok(noEntry.notes.some((n) => /未找到已安装的 PathBlender/.test(n)));
    const garbage = collectWindows(null, { query: (cmd) => (cmd === 'powershell.exe' ? 'Get-ItemProperty : 拒绝访问。' : ''), env: {}, home: () => root, exists: () => false });
    assert.equal(garbage.facts.pathblender, null);
    assert.ok(garbage.notes.some((n) => /不是 JSON/.test(n)));
    // 未检测到 WebView2 时给出离线包提示
    assert.ok(noEntry.notes.some((n) => /offline-setup\.exe/.test(n)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectWindows: --installer 路径不进入 PowerShell 命令串，只经环境变量传入', () => {
  const calls = [];
  const installer = join(tmpdir(), 'evil $(Write-Host pwned) `x`; -setup.exe');
  const query = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (cmd === 'reg') return '\n    pv    REG_SZ    131.0.2903.86\n';
    if (args[3].includes('Get-AuthenticodeSignature')) return 'STATUS=NotSigned\r\nPRODUCTVERSION=\r\n';
    return '';
  };
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    const { facts, notes } = collectWindows(installer, { query, env: { LOCALAPPDATA: root }, home: () => root, exists: () => false });
    const sigCall = calls.find((c) => c.args[3].includes('Get-AuthenticodeSignature'));
    assert.ok(sigCall, 'should run the signature query');
    // 命令串与 buildInstallerQuery() 逐字相同：任何路径字符都不在 argv 里
    assert.equal(sigCall.args[3], buildInstallerQuery().script);
    assert.ok(!sigCall.args.some((a) => a.includes('evil') || a.includes('pwned')));
    assert.equal(sigCall.options.env.PB_INSTALLER_PATH, installer);
    assert.equal(facts.installer.kind, 'exe-online');
    assert.equal(facts.installer.signature, 'NotSigned');
    assert.ok(notes.some((n) => /SmartScreen/.test(n)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectWindows: 离线包体积低于 CI 下限时提示；签名非 Valid 时提示不要安装', () => {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    // 让 statSync 拿到一个小文件
    const small = join(root, 'PathBlender_0.1.10-beta.29_x64-offline-setup.exe');
    writeFileSync(small, 'tiny');
    const query = (cmd, args) => (cmd === 'reg' ? '\n    pv    REG_SZ    1\n' : (args[3].includes('Get-AuthenticodeSignature') ? 'STATUS=HashMismatch\r\nPRODUCTVERSION=0.1.10-beta.29\r\n' : ''));
    const { facts, notes } = collectWindows(small, { query, env: {}, home: () => root, exists: () => false });
    assert.equal(facts.installer.kind, 'exe-offline');
    assert.equal(facts.installer.signature, 'HashMismatch');
    assert.equal(facts.installer.productVersion, '0.1.10-beta.29');
    assert.ok(notes.some((n) => /100 MiB 下限/.test(n)));
    assert.ok(notes.some((n) => /不要安装/.test(n)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('collectLinux: WebKitGTK 与已装包的命令接线、包名 path-blender（dpkg 命中）', () => {
  const calls = [];
  const query = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'dpkg-query' && args[2] === 'libwebkit2gtk-4.1-0') return 'install ok installed 2.44.0-2';
    if (cmd === 'dpkg-query' && args[2] === 'path-blender') return 'install ok installed 0.1.10-beta.29';
    if (cmd === 'ldd') return 'ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35';
    return '';
  };
  const { facts, notes } = collectLinux(null, { query, env: { XDG_SESSION_TYPE: 'wayland' }, home: () => '/home/x', exists: () => true });
  assert.equal(facts.glibc, '2.35');
  assert.deepEqual(facts.webkit2gtk41, { present: true, via: 'dpkg:libwebkit2gtk-4.1-0', version: '2.44.0-2' });
  assert.deepEqual(facts.pathblender, { installed: true, via: 'dpkg', version: '0.1.10-beta.29' });
  assert.deepEqual(facts.fuse, { devFuse: true, sessionType: 'wayland', display: null, waylandDisplay: null });
  assert.ok(notes.some((n) => /DEB 安装/.test(n) && /#457/.test(n)));
  // dpkg 命中后不再问 ldconfig；rpm 只用于查已装包 path-blender
  assert.ok(calls.every((c) => c.cmd !== 'ldconfig'));
  assert.ok(calls.filter((c) => c.cmd === 'rpm').every((c) => c.args[1] === 'path-blender'));
  assert.deepEqual(calls.find((c) => c.cmd === 'dpkg-query' && c.args[2] === 'path-blender').args, ['-W', '-f=${Status} ${Version}', 'path-blender']);
});

test('collectLinux: WebKitGTK 在 RPM 系按多个包名与 soname 兜底（#479）', () => {
  const calls = [];
  const base = (reply, cache = '\tlibwebkit2gtk-4.1.so.0 (libc6,x86-64) => /usr/lib64/libwebkit2gtk-4.1.so.0\n') => (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'rpm') return reply(args);
    if (cmd === 'ldconfig') return cache;
    return '';
  };
  const deps = (query) => ({ query, env: {}, home: () => '/home/x', exists: () => false });
  const fedora = collectLinux(null, deps(base((args) => (args[0] === '-q' && args[1] === 'webkit2gtk4.1' ? 'webkit2gtk4.1-2.46.1-1.fc40.x86_64' : 'package x is not installed'))));
  assert.deepEqual(fedora.facts.webkit2gtk41, { present: true, via: 'rpm:webkit2gtk4.1', version: 'webkit2gtk4.1-2.46.1-1.fc40.x86_64' });
  const suse = collectLinux(null, deps(base((args) => (args[0] === '-q' && args[1] === 'libwebkit2gtk-4_1-0' ? 'libwebkit2gtk-4_1-0-2.46.1-1.1.x86_64' : 'package x is not installed'))));
  assert.deepEqual(suse.facts.webkit2gtk41, { present: true, via: 'rpm:libwebkit2gtk-4_1-0', version: 'libwebkit2gtk-4_1-0-2.46.1-1.1.x86_64' });
  // 包库都查不到（或没有 rpm），但 ld.so.cache 里有 soname
  const sonameOnly = collectLinux(null, deps(base(() => 'package x is not installed')));
  assert.deepEqual(sonameOnly.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.ok(sonameOnly.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
  // 真的没有：包库与 ld.so.cache 都查不到
  const none = collectLinux(null, deps(base(() => '', '')));
  assert.deepEqual(none.facts.webkit2gtk41, { present: false, via: null, version: null });
  assert.ok(none.notes.some((n) => /未检测到 WebKitGTK 4.1/.test(n) && /libwebkit2gtk-4_1-0/.test(n)));
  // RPM 系已装 PathBlender：rpm -q path-blender
  const rpmInstalled = collectLinux(null, deps(base((args) => (args[0] === '-q' && args[1] === 'path-blender' ? 'path-blender-0.1.10-beta.29-1.x86_64' : 'package x is not installed'))));
  assert.deepEqual(rpmInstalled.facts.pathblender, { installed: true, via: 'rpm', version: 'path-blender-0.1.10-beta.29-1.x86_64' });
});

test('parseLdconfigSoname: 相似 soname 的阴性对照（#479 复核）', () => {
  // ldconfig -p 每行是「soname (依赖集) => 路径」；只有 soname 列的整词匹配才算数
  const line = (soname, path) => `\t${soname} (libc6,x86-64) => ${path}\n`;
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.1.so.0', '/usr/lib64/libwebkit2gtk-4.1.so.0')), true);
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.1.so.0', '/usr/lib/x86_64-linux-gnu/libwebkit2gtk-4.1.so.0')), true);
  // Debian 把 4.0 的库放在 webkit2gtk-4.0/ 子目录：目录名像，soname 不是
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.0.so.37', '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.0/libwebkit2gtk-4.0.so.37')), false);
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.0.so.37', '/usr/lib64/libwebkit2gtk-4.0.so.37')), false);
  // 与 4.1 运行库同装、名字相近的兄弟库
  assert.equal(parseLdconfigSoname(line('libjavascriptcoregtk-4.1.so.0', '/usr/lib64/libjavascriptcoregtk-4.1.so.0')), false);
  // GTK4 的 6.0 API 不是 Tauri 2 需要的 4.1
  assert.equal(parseLdconfigSoname(line('libwebkitgtk-6.0.so.0', '/usr/lib64/libwebkitgtk-6.0.so.0')), false);
  // 前缀相同但版本号更长（4.10 / 4.1.so.0.x）不是同一个 soname
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.10.so.0', '/usr/lib64/libwebkit2gtk-4.10.so.0')), false);
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.1.so.0.9.2', '/usr/lib64/libwebkit2gtk-4.1.so.0.9.2')), false);
  assert.equal(parseLdconfigSoname(line('webkit2gtk-4.1.so.0', '/usr/lib64/webkit2gtk-4.1.so.0')), false);
  // 自定义 soname 参数只按整词匹配
  assert.equal(parseLdconfigSoname(line('libwebkit2gtk-4.0.so.37', '/x'), 'libwebkit2gtk-4.0.so.37'), true);
});

test('collectLinux: #479 复核——「未安装」、非零退出与命令不存在都走 null，回退链不依赖文案', () => {
  // 真实命令的失败形态：rpm 未安装 = 退出码 1 + stdout 文案（随 locale 翻译）；dpkg-query 查不到 =
  // 退出码 1 + stderr；命令不存在 = ENOENT。query() 把它们都折叠成 null，上面的假 query 却从不返回
  // null。这里每个查询只回「找到了」或 null。
  const cache = '\tlibwebkit2gtk-4.1.so.0 (libc6,x86-64) => /usr/lib64/libwebkit2gtk-4.1.so.0\n';
  const run = (reply) => collectLinux(null, { query: (cmd, args) => reply(cmd, args) ?? null, env: {}, home: () => '/home/x', exists: () => false });
  // openSUSE：没有 dpkg-query；rpm -q webkit2gtk4.1 退出 1；rpm -q libwebkit2gtk-4_1-0 命中
  const suse = run((cmd, args) => (cmd === 'rpm' && args[1] === 'libwebkit2gtk-4_1-0' ? 'libwebkit2gtk-4_1-0-2.42.5-150600.10.35.x86_64' : null));
  assert.deepEqual(suse.facts.webkit2gtk41, { present: true, via: 'rpm:libwebkit2gtk-4_1-0', version: 'libwebkit2gtk-4_1-0-2.42.5-150600.10.35.x86_64' });
  // Fedora：没有 dpkg-query；rpm 第一个名命中
  const fedora = run((cmd, args) => (cmd === 'rpm' && args[1] === 'webkit2gtk4.1' ? 'webkit2gtk4.1-2.54.5-1.fc45.x86_64' : null));
  assert.deepEqual(fedora.facts.webkit2gtk41, { present: true, via: 'rpm:webkit2gtk4.1', version: 'webkit2gtk4.1-2.54.5-1.fc45.x86_64' });
  // Debian/Ubuntu：rpm 根本不存在（ENOENT）→ ldconfig。（rpm 存在但非零退出的情形在
  // inspect-host.commands.test.mjs 里用真实子进程验证：到了这一层两者都是 null，无法区分。）
  const debian = run((cmd) => (cmd === 'ldconfig' ? cache : null));
  assert.deepEqual(debian.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
});

test('collectLinux: ldconfig 不在 PATH 时依次尝试 /usr/sbin 与 /sbin（#479 soname 回退在 openSUSE 可达）', () => {
  // ldconfig 装在 /usr/sbin（未合并 /usr 的系统在 /sbin），openSUSE 等发行版的普通用户 PATH 不含 sbin。
  // 只按 PATH 找会让「与发行版无关的 soname 兜底」在最需要它的发行版上静默失效。
  const cache = '\tlibwebkit2gtk-4.1.so.0 (libc6,x86-64) => /usr/lib64/libwebkit2gtk-4.1.so.0\n';
  const collect = (answer) => {
    const calls = [];
    const report = collectLinux(null, { query: (cmd, args) => { calls.push([cmd, ...args]); return answer(cmd) ?? null; }, env: {}, home: () => '/home/x', exists: () => false });
    return { report, ldconfigCalls: calls.filter((c) => /ldconfig$/.test(c[0])) };
  };
  const viaUsrSbin = collect((cmd) => (cmd === '/usr/sbin/ldconfig' ? cache : null));
  assert.deepEqual(viaUsrSbin.report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.ok(viaUsrSbin.report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
  // PATH 查找落空后只补一次 /usr/sbin；命中后不再试 /sbin。via 保持 ldconfig-soname
  assert.deepEqual(viaUsrSbin.ldconfigCalls, [['ldconfig', '-p'], ['/usr/sbin/ldconfig', '-p']]);
  const viaSbin = collect((cmd) => (cmd === '/sbin/ldconfig' ? cache : null));
  assert.deepEqual(viaSbin.report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.deepEqual(viaSbin.ldconfigCalls, [['ldconfig', '-p'], ['/usr/sbin/ldconfig', '-p'], ['/sbin/ldconfig', '-p']]);
  // PATH 里有 ldconfig 时不碰绝对路径
  const viaPath = collect((cmd) => (cmd === 'ldconfig' ? cache : null));
  assert.deepEqual(viaPath.report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.deepEqual(viaPath.ldconfigCalls, [['ldconfig', '-p']]);
});

test('collectLinux: 所有探测都无法执行时，notes 说明结论未经 ld.so.cache 证实（#479 复核）', () => {
  // dpkg-query / rpm 不存在且 ldconfig 在哪都找不到：脚本其实什么都不知道，
  // 不能只写一句「请先安装对应运行库」把人支去装一个可能已经装了的库。
  const blind = collectLinux(null, { query: () => null, env: {}, home: () => '/home/x', exists: () => false });
  assert.deepEqual(blind.facts.webkit2gtk41, { present: false, via: null, version: null });
  assert.equal(blind.facts.glibc, null);
  assert.ok(blind.notes.some((n) => /未检测到 WebKitGTK 4.1/.test(n)));
  assert.ok(blind.notes.some((n) => /未经 ld\.so\.cache 证实/.test(n)), '要有一条 note 说明 soname 探测没能执行');
  // ldconfig 跑过了、缓存里确实没有：不加这条说明
  const ran = collectLinux(null, { query: (cmd) => (cmd === 'ldconfig' ? '\tlibgtk-3.so.0 (libc6,x86-64) => /usr/lib64/libgtk-3.so.0\n' : null), env: {}, home: () => '/home/x', exists: () => false });
  assert.deepEqual(ran.facts.webkit2gtk41, { present: false, via: null, version: null });
  assert.ok(ran.notes.every((n) => !/未经 ld\.so\.cache 证实/.test(n)));
});

test('collectLinux: --installer DEB/RPM/AppImage 的只读检查', () => {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-host-'));
  try {
    const control = 'Package: path-blender\nVersion: 0.1.10-beta.29\nArchitecture: amd64\nDepends: libwebkit2gtk-4.1-0 (>= 2.40), libgtk-3-0\n';
    const debCalls = [];
    const deb = collectLinux(join(root, 'PathBlender_0.1.10-beta.29_amd64.deb'), {
      query: (cmd, args) => {
        debCalls.push({ cmd, args });
        return cmd === 'dpkg-deb' ? control : '';
      },
      env: {}, home: () => root, exists: () => false,
    });
    const fieldCall = debCalls.find((c) => c.cmd === 'dpkg-deb');
    // 路径是单个 argv 元素，不经 shell
    assert.deepEqual(fieldCall.args, ['--field', join(root, 'PathBlender_0.1.10-beta.29_amd64.deb')]);
    assert.equal(deb.facts.installer.package, 'path-blender');
    assert.equal(deb.facts.installer.version, '0.1.10-beta.29');
    assert.deepEqual(deb.facts.installer.depends, ['libwebkit2gtk-4.1-0', 'libgtk-3-0']);
    assert.ok(deb.notes.some((n) => /sha256 digest/.test(n)));
    assert.ok(!deb.notes.some((n) => /Depends 里没有/.test(n)));

    // DEB 缺 WebKitGTK 依赖 → 提示
    const noWebkit = collectLinux(join(root, 'x.deb'), {
      query: (cmd) => (cmd === 'dpkg-deb' ? 'Package: path-blender\nVersion: 1\nDepends: libgtk-3-0\n' : ''),
      env: {}, home: () => root, exists: () => false,
    });
    assert.ok(noWebkit.notes.some((n) => /Depends 里没有 libwebkit2gtk-4.1-0/.test(n)));

    // RPM：requires 列表 + 元数据
    const rpmCalls = [];
    const rpm = collectLinux(join(root, 'PathBlender-0.1.10-beta.29-1.x86_64.rpm'), {
      query: (cmd, args) => {
        rpmCalls.push({ cmd, args });
        if (cmd === 'rpm' && args.includes('--requires')) return 'libwebkit2gtk-4.1.so.0()(64bit)\nrpmlib(CompressedFileNames) <= 3.0.4-1\n';
        if (cmd === 'rpm' && args[0] === '-qp') return 'path-blender\n0.1.10-beta.29\nx86_64\n';
        return '';
      },
      env: {}, home: () => root, exists: () => false,
    });
    assert.equal(rpm.facts.installer.package, 'path-blender');
    assert.deepEqual(rpm.facts.installer.requires, ['libwebkit2gtk-4.1.so.0()(64bit)']);
    const requiresCall = rpmCalls.find((c) => c.args.includes('--requires'));
    assert.deepEqual(requiresCall.args, ['-qp', '--nosignature', '--requires', join(root, 'PathBlender-0.1.10-beta.29-1.x86_64.rpm')]);

    // AppImage：没有可执行位 → 提示
    const img = join(root, 'PathBlender_amd64.AppImage');
    writeFileSync(img, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]));
    chmodSync(img, 0o644);
    const app = collectLinux(img, { query: () => '', env: {}, home: () => root, exists: () => false });
    assert.equal(app.facts.installer.kind, 'appimage');
    if (!ON_WINDOWS) assert.ok(app.notes.some((n) => /没有可执行位/.test(n)));

    // 不认识的文件名
    const other = collectLinux(join(root, 'PathBlender_universal.dmg'), { query: () => '', env: {}, home: () => root, exists: () => false });
    assert.ok(other.notes.some((n) => /不认识的安装包类型/.test(n)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('main: 非 Windows/Linux 平台返回 2 且不执行查询', () => {
  if (process.platform === 'win32' || process.platform === 'linux') return;
  const rc = main([]);
  assert.equal(rc, 2);
});

test('CLI: 用法错误退出 2；--installer 指向不存在的文件退出 2', () => {
  const bad = spawnSync(process.execPath, [SCRIPT, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /未知参数/);
  const missing = spawnSync(process.execPath, [SCRIPT, '--installer', '/nonexistent/path/setup.exe'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  const dir = spawnSync(process.execPath, [SCRIPT, '--installer', tmpdir()], { encoding: 'utf8' });
  assert.equal(dir.status, 2);
});
