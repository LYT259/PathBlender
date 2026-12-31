// inspect-host.mjs 真实命令层的测试（node:test）：隔离子进程 + 临时命令夹具。
// inspect-host.test.mjs 用注入的假 query 验证解析与接线；本文件把真实的 query()
// （execFileSync）放进一个 PATH 只含夹具目录的子进程里，验证假 query 验证不到的部分：
//   - 实际传给 ldd / dpkg-query / rpm / ldconfig 的 argv（不经 shell，包名是单个 argv 元素）
//   - rpm「未安装」= 退出码 1 + stdout 文案：按退出码当作没找到，不依赖英文文案
//   - 命令不存在（ENOENT）与命令失败（非零退出）都只是换下一条探测，不崩溃
//   - 查询顺序：deb 名 → rpm 候选名（Fedora 名先、openSUSE 名后）→ ldconfig -p → 已装包
//   - CLI 的 JSON / 文本输出与退出码（在子进程里把平台置为 linux）
// 夹具输出取自各命令的公开输出格式；包名与 NEVR 形状对照官方仓库索引（Fedora
// packages.fedoraproject.org；openSUSE download.opensuse.org Leap 15.6 / Tumbleweed，2026-12-30）。
// 这仍是模拟：真实的 dpkg-query / rpm / ldconfig 从未在实体 Linux 上与本脚本一起运行过。
// 隔离方式：只改子进程的环境变量（PATH、HOME、XDG_*），不改系统路径或全局配置；
// 子进程的 PATH 里只有夹具，所以本机的同名命令不会被碰到。
// 运行：node --test scripts/release-readiness/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 夹具是 POSIX sh 脚本：Windows 上没有 /bin/sh，显式跳过并写明原因。
const SKIP = process.platform === 'win32' ? '夹具命令是 POSIX sh 脚本，Windows 上无 /bin/sh' : false;
const SCRIPT = new URL('./inspect-host.mjs', import.meta.url).href;
const US = '\x1e';

// 每个命令名一份（同一脚本，按调用的名字区分）。应答来自 $PB_FIXTURE_WORLD：
//   <命令> <最后一个参数> <退出码> [2>]<单行文本>      以 "2>" 开头的文本打到 stderr
// ldconfig 改为打印 $PB_FIXTURE_WORLD_DIR/ldconfig.out。argv 记到 $PB_FIXTURE_LOG，字段用 US 分隔。
// 只能用 shell 内建：子进程的 PATH 里只有夹具，basename、cat 这类外部命令都找不到。
const FIXTURE_SH = [
  '#!/bin/sh',
  'name=${0##*/}',
  'printf \'%s\' "$name" >> "$PB_FIXTURE_LOG"',
  'for a in "$@"; do printf \'\\036%s\' "$a" >> "$PB_FIXTURE_LOG"; done',
  'printf \'\\n\' >> "$PB_FIXTURE_LOG"',
  'eval "key=\\${$#}"',
  'while IFS=\' \' read -r fcmd fkey fcode ftext; do',
  '  [ "$fcmd" = "$name" ] || continue',
  '  [ "$fkey" = "$key" ] || continue',
  '  case "$ftext" in',
  '    \'2>\'*) printf \'%s\\n\' "${ftext#2>}" >&2 ;;',
  '    *) if [ "$name" = "ldconfig" ]; then while IFS= read -r l; do printf \'%s\\n\' "$l"; done < "$PB_FIXTURE_WORLD_DIR/ldconfig.out"; else printf \'%s\\n\' "$ftext"; fi ;;',
  '  esac',
  '  exit "$fcode"',
  'done < "$PB_FIXTURE_WORLD"',
  'exit 127',
  '',
].join('\n');

const LDD = 'ldd --version 0 ldd (GNU libc) 2.39';
const debInstalled = (pkg, version) => `dpkg-query ${pkg} 0 install ok installed ${version}`;
const debMissing = (pkg) => `dpkg-query ${pkg} 1 2>dpkg-query: no packages found matching ${pkg}`;
const rpmInstalled = (pkg, nevra) => `rpm ${pkg} 0 ${nevra}`;
const rpmMissing = (pkg) => `rpm ${pkg} 1 package ${pkg} is not installed`;
const rpmLocked = (pkg) => `rpm ${pkg} 1 2>error: cannot open rpmdb`;

const line = (soname, path) => `\t${soname} (libc6,x86-64) => ${path}`;
const CACHE_HEADER = '\t1342 libs found in cache `/etc/ld.so.cache\' (arch x86-64).';
const CACHE_41 = [
  CACHE_HEADER,
  line('libjavascriptcoregtk-4.1.so.0', '/usr/lib64/libjavascriptcoregtk-4.1.so.0'),
  line('libwebkit2gtk-4.1.so.0', '/usr/lib64/libwebkit2gtk-4.1.so.0'),
  line('libgtk-3.so.0', '/usr/lib64/libgtk-3.so.0'),
].join('\n') + '\n';
const CACHE_WITHOUT_41 = [
  CACHE_HEADER,
  line('libgtk-3.so.0', '/usr/lib64/libgtk-3.so.0'),
  line('libglib-2.0.so.0', '/usr/lib64/libglib-2.0.so.0'),
].join('\n') + '\n';

const NONE_INSTALLED = [debMissing('libwebkit2gtk-4.1-0'), rpmMissing('webkit2gtk4.1'), rpmMissing('libwebkit2gtk-4_1-0'),
  debMissing('path-blender'), rpmMissing('path-blender')];
/** 让 ldconfig 夹具正常打印缓存；cache 传 null 则不给它应答（模拟它执行失败）。 */
const LDCONFIG_OK = 'ldconfig -p 0';

/** 建一个临时世界：bin/ 里只放 commands 列出的夹具。 */
function world(t, { commands, replies, cache = '' }) {
  const root = mkdtempSync(join(tmpdir(), 'pb-inspect-cmds-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const cmd of commands) {
    const file = join(bin, cmd);
    writeFileSync(file, FIXTURE_SH);
    chmodSync(file, 0o755);
  }
  const env = {
    PATH: bin,
    HOME: root,
    XDG_DATA_HOME: join(root, 'xdg-data'),
    XDG_CACHE_HOME: join(root, 'xdg-cache'),
    PB_FIXTURE_LOG: join(root, 'argv.log'),
    PB_FIXTURE_WORLD: join(root, 'world'),
    PB_FIXTURE_WORLD_DIR: root,
  };
  writeFileSync(env.PB_FIXTURE_WORLD, [LDD, ...(cache === null ? [] : [LDCONFIG_OK]), ...replies].join('\n') + '\n');
  writeFileSync(join(root, 'ldconfig.out'), cache ?? '');

  /** 在只含夹具的 PATH 下跑一段导入 inspect-host.mjs 的模块代码。 */
  const run = (body) => {
    const code = `import { collectLinux, main, query } from ${JSON.stringify(SCRIPT)};\nimport { existsSync } from 'node:fs';\nimport { homedir } from 'node:os';\n${body}`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, timeout: 60000 });
    assert.equal(child.error, undefined, `子进程无法启动：${child.error}`);
    assert.equal(child.status, 0, `子进程退出码 ${child.status}\nstderr: ${child.stderr}`);
    // 一条命令都没执行时日志文件不存在
    const argvLog = existsSync(env.PB_FIXTURE_LOG)
      ? readFileSync(env.PB_FIXTURE_LOG, 'utf8').split('\n').filter(Boolean).map((l) => l.split(US))
      : [];
    return { stdout: child.stdout, stderr: child.stderr, argvLog };
  };
  /** collectLinux(null, …)：默认用模块自己的依赖（真实 query）；depsExpr 是第二参数的源码。 */
  const linux = (depsExpr = '') => {
    const { stdout, argvLog } = run(`process.stdout.write(JSON.stringify(collectLinux(null${depsExpr})));\n`);
    return { report: JSON.parse(stdout), calls: argvLog };
  };
  return { root, env, run, linux };
}

test('真实命令层：Debian/Ubuntu —— dpkg-query 命中即止，没有 rpm 也不影响', { skip: SKIP }, (t) => {
  // Debian/Ubuntu 上 rpm 通常没装：rpm -q 根本执行不到，因为 dpkg 已给出答案
  const w = world(t, { commands: ['ldd', 'dpkg-query', 'ldconfig'], replies: [debInstalled('libwebkit2gtk-4.1-0', '2.44.0-2'), debInstalled('path-blender', '0.1.10-beta.29')] });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.glibc, '2.39');
  assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'dpkg:libwebkit2gtk-4.1-0', version: '2.44.0-2' });
  assert.deepEqual(report.facts.pathblender, { installed: true, via: 'dpkg', version: '0.1.10-beta.29' });
  // 包名是单个 argv 元素；格式串原样、未经 shell 展开（${Status} 里没有值）
  assert.deepEqual(calls, [
    ['ldd', '--version'],
    ['dpkg-query', '-W', '-f=${Status} ${Version}', 'libwebkit2gtk-4.1-0'],
    ['dpkg-query', '-W', '-f=${Status} ${Version}', 'path-blender'],
  ]);
  assert.ok(report.notes.some((n) => /DEB 安装/.test(n) && /#457/.test(n)));
  assert.ok(report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
});

test('真实命令层：Fedora —— rpm 第一个候选名命中，不再问第二个名与 ldconfig', { skip: SKIP }, (t) => {
  // Fedora 上没有 dpkg-query（ENOENT）；webkit2gtk4.1 是 webkitgtk 的子包，NEVRA 形如 webkit2gtk4.1-2.54.5-1.fc45.x86_64
  const w = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmInstalled('webkit2gtk4.1', 'webkit2gtk4.1-2.54.5-1.fc45.x86_64'), rpmMissing('path-blender')], cache: CACHE_41 });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'rpm:webkit2gtk4.1', version: 'webkit2gtk4.1-2.54.5-1.fc45.x86_64' });
  assert.deepEqual(report.facts.pathblender, { installed: false, via: null, version: null });
  assert.deepEqual(calls, [
    ['ldd', '--version'],
    ['rpm', '-q', 'webkit2gtk4.1'],
    ['rpm', '-q', 'path-blender'],
  ]);
  assert.ok(report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
});

test('真实命令层：openSUSE —— 第一个名「未安装」（退出码 1、文案在 stdout），第二个名命中', { skip: SKIP }, (t) => {
  // openSUSE 没有 webkit2gtk4.1 这个包名（Leap 15.6 / Tumbleweed 的 oss 仓库索引里都没有），
  // rpm -q webkit2gtk4.1 以退出码 1 结束；libwebkit2gtk-4_1-0 的 NEVR 里 release 含点号。
  for (const [release, nevra] of [['Leap 15.6', 'libwebkit2gtk-4_1-0-2.42.5-150600.10.35.x86_64'], ['Tumbleweed', 'libwebkit2gtk-4_1-0-2.54.5-2.1.x86_64']]) {
    const w = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmMissing('webkit2gtk4.1'), rpmInstalled('libwebkit2gtk-4_1-0', nevra), rpmMissing('path-blender')], cache: CACHE_41 });
    const { report, calls } = w.linux();
    assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'rpm:libwebkit2gtk-4_1-0', version: nevra }, release);
    // 先问 Fedora 名、再问 openSUSE 名；命中后不再碰 ldconfig
    assert.deepEqual(calls, [
      ['ldd', '--version'],
      ['rpm', '-q', 'webkit2gtk4.1'],
      ['rpm', '-q', 'libwebkit2gtk-4_1-0'],
      ['rpm', '-q', 'path-blender'],
    ], release);
    assert.ok(report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)), release);
  }
});

test('真实命令层：rpm 的「未安装」文案被本地化时仍按退出码判断', { skip: SKIP }, (t) => {
  // rpm 按 locale 翻译提示；退出码才是稳定的信号
  const w = world(t, {
    commands: ['ldd', 'rpm', 'ldconfig'],
    replies: [`rpm webkit2gtk4.1 1 软件包 webkit2gtk4.1 没有安装`, rpmInstalled('libwebkit2gtk-4_1-0', 'libwebkit2gtk-4_1-0-2.42.5-150600.10.35.x86_64'), 'rpm path-blender 1 软件包 path-blender 没有安装'],
    cache: CACHE_41,
  });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'rpm:libwebkit2gtk-4_1-0', version: 'libwebkit2gtk-4_1-0-2.42.5-150600.10.35.x86_64' });
  assert.deepEqual(report.facts.pathblender, { installed: false, via: null, version: null });
  assert.deepEqual(calls.filter((c) => c[0] === 'ldconfig'), []);
});

test('真实命令层：rpm 存在但失败（数据库不可用）→ 两个名都落空，回退 ldconfig -p 的 soname', { skip: SKIP }, (t) => {
  const w = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmLocked('webkit2gtk4.1'), rpmLocked('libwebkit2gtk-4_1-0'), rpmLocked('path-blender')], cache: CACHE_41 });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.deepEqual(calls, [
    ['ldd', '--version'],
    ['rpm', '-q', 'webkit2gtk4.1'],
    ['rpm', '-q', 'libwebkit2gtk-4_1-0'],
    ['ldconfig', '-p'],
    ['rpm', '-q', 'path-blender'],
  ]);
  assert.ok(report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
});

test('真实命令层：只有 soname（没有 dpkg-query 与 rpm）→ ldconfig-soname；ldconfig 只带 -p', { skip: SKIP }, (t) => {
  // Arch、Void 等：既没有 dpkg-query 也没有 rpm（ENOENT），唯一依据是 ld.so.cache
  const w = world(t, { commands: ['ldd', 'ldconfig'], replies: [], cache: CACHE_41 });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
  assert.deepEqual(report.facts.pathblender, { installed: false, via: null, version: null });
  assert.deepEqual(calls, [['ldd', '--version'], ['ldconfig', '-p']]);
  // 只读约束：ldconfig 永远只以 -p 调用（不带 -p 会重写 ld.so.cache，需要 root）
  assert.ok(calls.filter((c) => c[0] === 'ldconfig').every((c) => c.length === 2 && c[1] === '-p'));
  assert.ok(report.notes.every((n) => !/未检测到 WebKitGTK/.test(n)));
});

test('真实命令层：三类探测都执行了仍没有 → present=false，完整顺序与全部候选名', { skip: SKIP }, (t) => {
  const w = world(t, { commands: ['ldd', 'dpkg-query', 'rpm', 'ldconfig'], replies: NONE_INSTALLED, cache: CACHE_WITHOUT_41 });
  const { report, calls } = w.linux();
  assert.deepEqual(report.facts.webkit2gtk41, { present: false, via: null, version: null });
  // 顺序：glibc → deb 名 → rpm 候选名（Fedora 名先）→ ld.so.cache → 已装包（dpkg 先于 rpm）
  assert.deepEqual(calls, [
    ['ldd', '--version'],
    ['dpkg-query', '-W', '-f=${Status} ${Version}', 'libwebkit2gtk-4.1-0'],
    ['rpm', '-q', 'webkit2gtk4.1'],
    ['rpm', '-q', 'libwebkit2gtk-4_1-0'],
    ['ldconfig', '-p'],
    ['dpkg-query', '-W', '-f=${Status} ${Version}', 'path-blender'],
    ['rpm', '-q', 'path-blender'],
  ]);
  assert.deepEqual(report.facts.pathblender, { installed: false, via: null, version: null });
  // notes 与结论一致：一条「未检测到」，列出查过的全部包名与 soname
  const missing = report.notes.filter((n) => /未检测到 WebKitGTK 4.1/.test(n));
  assert.equal(missing.length, 1);
  for (const token of ['libwebkit2gtk-4.1-0', 'webkit2gtk4.1', 'libwebkit2gtk-4_1-0', 'libwebkit2gtk-4.1.so.0']) assert.ok(missing[0].includes(token), token);
  // ldconfig 跑过了：结论经过了 ld.so.cache 证实，不该出现「未经证实」的说明
  assert.ok(report.notes.every((n) => !/未经 ld\.so\.cache 证实/.test(n)));
});

test('真实命令层：阴性对照 —— 只有 4.0 运行库或只有相似 soname 时判为未检测到', { skip: SKIP }, (t) => {
  // Debian/Ubuntu：装的是 4.0 的 libwebkit2gtk-4.0-2，库在 webkit2gtk-4.0/ 子目录
  const deb40 = world(t, { commands: ['ldd', 'dpkg-query', 'rpm', 'ldconfig'], replies: NONE_INSTALLED, cache: [
    CACHE_HEADER,
    line('libwebkit2gtk-4.0.so.37', '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.0/libwebkit2gtk-4.0.so.37'),
    line('libjavascriptcoregtk-4.0.so.18', '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.0/libjavascriptcoregtk-4.0.so.18'),
  ].join('\n') + '\n' });
  const deb40Report = deb40.linux();
  assert.deepEqual(deb40Report.report.facts.webkit2gtk41, { present: false, via: null, version: null });
  assert.ok(deb40Report.report.notes.some((n) => /未检测到 WebKitGTK 4.1/.test(n)));
  // 脚本从不按 4.0 的包名去问：问了也不该把 4.0 当成 4.1
  assert.ok(deb40Report.calls.every((c) => !/webkit2gtk-4[._]0/.test(c.join(' '))));

  // openSUSE Leap 15.6：只装了 libwebkit2gtk-4_0-37（与 4.1 并列的真实包名）
  const suse40 = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmMissing('webkit2gtk4.1'), rpmMissing('libwebkit2gtk-4_1-0'), rpmMissing('path-blender')], cache: [
    CACHE_HEADER,
    line('libwebkit2gtk-4.0.so.37', '/usr/lib64/libwebkit2gtk-4.0.so.37'),
  ].join('\n') + '\n' });
  const suse40Report = suse40.linux();
  assert.deepEqual(suse40Report.report.facts.webkit2gtk41, { present: false, via: null, version: null });

  // 相似 soname：与 4.1 同装的 JavaScriptCore 库、GTK4 的 6.0 API，都不是 Tauri 需要的 4.1
  const similar = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmMissing('webkit2gtk4.1'), rpmMissing('libwebkit2gtk-4_1-0'), rpmMissing('path-blender')], cache: [
    CACHE_HEADER,
    line('libjavascriptcoregtk-4.1.so.0', '/usr/lib64/libjavascriptcoregtk-4.1.so.0'),
    line('libwebkitgtk-6.0.so.0', '/usr/lib64/libwebkitgtk-6.0.so.0'),
  ].join('\n') + '\n' });
  const similarReport = similar.linux();
  assert.deepEqual(similarReport.report.facts.webkit2gtk41, { present: false, via: null, version: null });
  // 阴性对照的完整性：同样的世界只要缓存里真有 4.1 soname，就判为存在（否则上面的 false 可能来自别的原因）
  const positive = world(t, { commands: ['ldd', 'rpm', 'ldconfig'], replies: [rpmMissing('webkit2gtk4.1'), rpmMissing('libwebkit2gtk-4_1-0'), rpmMissing('path-blender')], cache: [
    CACHE_HEADER,
    line('libjavascriptcoregtk-4.1.so.0', '/usr/lib64/libjavascriptcoregtk-4.1.so.0'),
    line('libwebkitgtk-6.0.so.0', '/usr/lib64/libwebkitgtk-6.0.so.0'),
    line('libwebkit2gtk-4.1.so.0', '/usr/lib64/libwebkit2gtk-4.1.so.0'),
  ].join('\n') + '\n' });
  assert.deepEqual(positive.linux().report.facts.webkit2gtk41, { present: true, via: 'ldconfig-soname', version: null });
});

test('真实命令层：ldconfig 找不到或执行失败 → 结论不变，notes 说明未经 ld.so.cache 证实', { skip: SKIP }, (t) => {
  // 把候选列表限定为 PATH 查找，免得跑测试的 Linux 主机上真实的 /usr/sbin/ldconfig 被调用，
  // 结果随主机而变；其余依赖仍是模块默认的那几项（真实 query）。
  const PATH_ONLY = ", { query, env: process.env, home: homedir, exists: existsSync, ldconfigBinaries: ['ldconfig'] }";
  const unverified = (report) => {
    assert.deepEqual(report.facts.webkit2gtk41, { present: false, via: null, version: null });
    assert.equal(report.notes.filter((n) => /未检测到 WebKitGTK 4.1/.test(n)).length, 1);
    const notes = report.notes.filter((n) => /未经 ld\.so\.cache 证实/.test(n));
    assert.equal(notes.length, 1, '所有探测都无法执行时，要有且只有一条说明 soname 未能核对');
    assert.match(notes[0], /ldconfig -p 没能执行/);
  };
  // (a) 没有 dpkg-query、rpm、ldconfig 的机器：脚本其实什么都不知道
  const missing = world(t, { commands: ['ldd'], replies: [] });
  const missingRun = missing.linux(PATH_ONLY);
  unverified(missingRun.report);
  assert.deepEqual(missingRun.report.facts.glibc, '2.39');
  // (b) 包库都说没有，ldconfig 在 PATH 里但执行失败（非零退出、无输出）
  const failing = world(t, { commands: ['ldd', 'dpkg-query', 'rpm', 'ldconfig'], replies: NONE_INSTALLED, cache: null });
  const failingRun = failing.linux(PATH_ONLY);
  unverified(failingRun.report);
  assert.deepEqual(failingRun.calls.slice(0, 5), [
    ['ldd', '--version'],
    ['dpkg-query', '-W', '-f=${Status} ${Version}', 'libwebkit2gtk-4.1-0'],
    ['rpm', '-q', 'webkit2gtk4.1'],
    ['rpm', '-q', 'libwebkit2gtk-4_1-0'],
    ['ldconfig', '-p'],
  ]);
});

test('真实命令层：CLI —— JSON 顶层结构、文本输出、缺运行库仍退出 0', { skip: SKIP }, (t) => {
  // main() 读的是 process.platform；本文件只在子进程里把它置为 linux，宿主进程不受影响。
  // 这验证的是输出形态与退出码，不是 Linux 实机行为。
  const w = world(t, { commands: ['ldd', 'dpkg-query', 'rpm', 'ldconfig'], replies: NONE_INSTALLED, cache: CACHE_WITHOUT_41 });
  const platformLinux = "Object.defineProperty(process, 'platform', { value: 'linux' });\n";
  const json = w.run(`${platformLinux}process.stdout.write('\\n__RC=' + main(['--json']) + '\\n');`);
  const [jsonText, rcLine] = json.stdout.split('\n__RC=');
  assert.equal(rcLine.trim(), '0', '报告打印出来即退出 0，即使缺少运行库');
  const out = JSON.parse(jsonText);
  assert.deepEqual(Object.keys(out), ['platform', 'at', 'facts', 'notes']);
  assert.equal(out.platform, 'linux');
  assert.equal(out.facts.os.platform, 'linux');
  assert.deepEqual(out.facts.webkit2gtk41, { present: false, via: null, version: null });
  assert.ok(out.notes.some((n) => /未检测到 WebKitGTK 4.1/.test(n)));
  assert.ok(Number.isNaN(Date.parse(out.at)) === false);

  const text = w.run(`${platformLinux}process.stdout.write('\\n__RC=' + main([]) + '\\n');`);
  const [textOut, textRc] = text.stdout.split('\n__RC=');
  assert.equal(textRc.trim(), '0');
  assert.match(textOut, /^webkit2gtk41:\n {2}\{\n {4}"present": false,\n {4}"via": null,\n {4}"version": null\n {2}\}\n/m);
  assert.match(textOut, /^notes:\n {2}- 未检测到 WebKitGTK 4.1/m);

  // 用法错误的退出码与平台无关，且不触发任何命令（用新世界，日志从空开始）
  const fresh = world(t, { commands: ['ldd', 'dpkg-query', 'rpm', 'ldconfig'], replies: NONE_INSTALLED, cache: CACHE_WITHOUT_41 });
  const bad = fresh.run(`${platformLinux}process.stdout.write('\\n__RC=' + main(['--nope']) + '\\n');`);
  assert.equal(bad.stdout.split('\n__RC=')[1].trim(), '2');
  assert.deepEqual(bad.argvLog, []);
  assert.match(bad.stderr, /未知参数/);
});
