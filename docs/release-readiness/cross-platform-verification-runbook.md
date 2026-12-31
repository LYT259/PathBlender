# 跨平台安装、升级与离线交接验证手册

**状态：实体跨机／跨平台实测未执行。** 截至 2026-12-29，本手册描述的实体机流程一次都没有跑过：没有在 Windows／Linux 实机上执行过任何脚本命令，没有在已安装的桌面应用上打开过交接验证包，也没有第二台实体电脑的记录。已有的只是「脚本自测通过」和「本机模拟／只读核验」两层证据（见第 1 节）。在任何真实场次完成之前，不要把这份手册当成通过记录。

这本手册回答的是「怎么执行验证、怎么留证据」。三样东西各管一段，不重复：

| 文件 | 管什么 |
|---|---|
| [field-install-checklist.md](field-install-checklist.md)（赛场清单） | 每个平台安装、首启、断网、升级、回退的步骤与**已知结论**，以及证据缺口。本手册引用它的分平台清单与「后续实体机测试步骤」，不改写它的结论 |
| [releasing.md](../releasing.md) | 发版流程本身的开发者清单 |
| [onboarding-observation-protocol.md](../user-research/onboarding-observation-protocol.md) | 陌生用户观察的主持人规程、参与者任务清单与记录表。本手册只指出在哪几步观察，不改协议 |
| 本手册 | 用 `scripts/release-readiness/` 的只读脚本，把「装机前事实 → 离线摘要 → 安装首启 → 断网导入 → 保存交接 → 第二台机器回验 → 升级回退」走一遍，并把结果按统一目录、统一标记存档 |

## 1. 证据三层

每一条结论都要带下面三个标记之一。标记写进文件名或 `README.md` 第一行；没有标记的结果不进证据目录。

| 标记 | 含义 | 能证明什么 | 不能证明什么 |
|---|---|---|---|
| **脚本自测通过** | `node --test scripts/release-readiness/` 全绿；`verify-handoff-result.mjs --selftest` 七项篡改负对照全部检出 | 脚本的解析、比对逻辑与退出码符合本文的描述 | 任何机器、任何安装包、任何应用版本 |
| **本机模拟／只读核验** | 在开发机上生成交接验证包；用脚本模拟「重开 → 另存 → 导出方案包」的结果目录并回验；对已安装的 `.app` 做只读检查 | 验证包的设计成立（三队会撞、延迟后不撞、镜像后不撞）；回验能抓到篡改；某个 `.app` 的版本、架构、签名、封签 | 桌面壳的真实行为、第二台设备、系统权限提示、Windows／Linux 上任何事 |
| **实体跨机／跨平台实测（仍待执行）** | 在真实安装的桌面应用上，按第 4–8 节做完，并由**第二台实体电脑**回验 | 跨机、跨平台、升级回退的交接保真 | —（目前没有这一层） |

与赛场清单的证据标记对照：前两层合起来相当于清单里的「实测·core」「模拟·换机」「实测·本机（只读）」；第三层才是清单里的「实测·本机（真实安装）」。清单的「证据缺口」里列的项目，在本手册里全部仍是缺口。

## 2. 工具与退出码

五个脚本全部只读：不联网、不写文件、不启动应用、不改系统设置。它们跑通不代表被检查的机器通过。

| 脚本 | 在哪跑 | 做什么 | 退出码 |
|---|---|---|---|
| `scripts/release-readiness/verify-release-assets.mjs` | 任何有 Node 的机器（含断网） | 把下载目录与事先保存的 Release JSON 或 `SHA256SUMS` 逐文件比对 sha256 与大小；`--profile` 顺带核对清单本身对该通道是否齐全 | 0 全部通过；1 有不符／缺失，或清单不齐全；2 用法错误、清单读不出 |
| `scripts/release-readiness/inspect-host.mjs` | Windows／Linux 被测机（需要 Node） | 只读收集主机事实：WebView2、已装版本、glibc、WebKitGTK、FUSE、数据目录是否存在；`--installer` 再读本地安装包（Authenticode 状态、DEB 的 Depends、RPM 的 requires、AppImage 可执行位） | 0 报告已打印（缺前置条件也在报告里说）；2 用法错误、平台不支持、安装包路径不是普通文件 |
| `scripts/release-readiness/inspect-macos-app.sh` | macOS（只读） | 读一个 `.app`：版本、架构、`LSMinimumSystemVersion`、蓝牙用途说明、八份法律声明与四份图标是否齐全、签名类型、封签、Gatekeeper 裁定、隔离属性 | 0 报告已打印；1 仅 `--strict` 且硬检查失败；2 用法错误 |
| `scripts/release-readiness/prepare-handoff-kit.mjs` | 联网的开发机（需要本树 `@pathblender/core` 构建产物） | 生成脱敏的交接验证包（三队导入材料、新旧格式基线、镜像对照、损坏输入、`kit-manifest.json`） | 0 已写入；2 用法错误、缺 core、样本读不出、设计断言不成立（此时什么都不写） |
| `scripts/release-readiness/verify-handoff-result.mjs` | 任何有 Node 的机器，无需仓库 | 核对 U 盘上的包是否完好（`--verify-kit`）、内置篡改演练（`--selftest`）、比对结果目录（`--results`）、单个方案包（`--package`）或两个会话文件 | 0 一致；1 有差异；2 用法／环境错误；3 仅 `--selftest`：篡改未被检出 |

**下面三个脚本不在日常环境执行。** 它们是一次性 runner 的工具，会改动机器：

- `scripts/verify-candidate-macos.sh`：挂载 DMG、复制应用、**可见启动**、全屏截图，最后 `pkill -f` 应用进程。
- `scripts/verify-candidate-linux.sh`：启动 openbox，`sudo apt-get install` 安装 DEB，`pkill -f pathblender-desktop`，屏幕截图。
- `scripts/desktop-smoke.sh`：用**默认用户数据目录**启动桌面版，`pkill -x` 同名进程，结束时杀 `Xvfb :99`。

只在一次性 runner 或可丢弃的隔离机里运行它们。本手册的全部步骤都不需要它们；尤其不要在装着日常 PathBlender 的机器上跑，否则会动到日常会话的自动保存。本手册对这三个脚本没有做任何验证，以上副作用来自读源码。

Node 版本：本手册的命令在 Node v26.13.1 上验证（仓库 `engines` 为 `>=23.6`）。`verify-handoff-result.mjs` 与 `verify-release-assets.mjs` 只用 `node:` 内置模块，但更低版本没有测过。开发机上的 `node --test scripts/release-readiness/` 里，`prepare-handoff-kit.test.mjs` 会用 Node 原生类型剥离直接加载 `packages/web/src/route-library.ts`（应用真实的导入函数），需要 Node ≥ 23.6。

## 3. 准备（联网的机器，通常是开发机）

### 3.1 下载并核对资产

```bash
TAG=<要验证的标签>              # 例如 v0.1.10-beta.30
mkdir -p ~/pb-verify/dl && cd ~/pb-verify/dl
# 从 Releases 页下载该标签的全部资产到此目录，然后保存 Release JSON：
gh api "repos/LYT259/pathblender/releases/tags/$TAG" > ../release.json

node <仓库>/scripts/release-readiness/verify-release-assets.mjs --dir . --manifest ../release.json --profile auto
```

`--profile auto` 按 JSON 里的 `prerelease` 判定通道：Beta 预发布应有 11 项（含 Windows 离线包与 `latest-beta.json`），v0.1.9 形态的稳定版也是 11 项（无离线包、双 feed）。最后一行应是「完整性：齐全」。退出码与完整输出存进证据目录（第 9 节）。

再生成一份给断网机器用的摘要表：

```bash
shasum -a 256 * > ../SHA256SUMS       # macOS；Linux 用 sha256sum
```

Windows PowerShell 的等价命令（**本手册未在 Windows 上验证**）：

```powershell
Get-ChildItem -File | Get-FileHash -Algorithm SHA256 | ForEach-Object { "$($_.Hash.ToLower())  $(Split-Path $_.Path -Leaf)" } | Out-File -Encoding ascii ..\SHA256SUMS
```

### 3.2 生成交接验证包

```bash
cd <候选版本自己的仓库树>
npm run build -w @pathblender/core
node scripts/release-readiness/prepare-handoff-kit.mjs --out ~/pb-verify/usb/handoff-kit
node scripts/release-readiness/verify-handoff-result.mjs --kit ~/pb-verify/usb/handoff-kit --verify-kit   # 期望：20 个文件一致，退出 0
node scripts/release-readiness/verify-handoff-result.mjs --kit ~/pb-verify/usb/handoff-kit --selftest     # 期望：七项全部检出，退出 0
cp scripts/release-readiness/verify-handoff-result.mjs ~/pb-verify/usb/
```

两点必须照做：

- **从候选版本自己的树生成。** 包里的预期（碰撞窗、采样摘要、导入后的事件与警告）是用该树的 core 算出来的；拿别的树的包去验这个候选，差异分不清是候选的问题还是包的问题。事件与警告的预期尤其跟解析器版本走：#451 起，Example Auto 的事件标记里嵌套的命名命令会浮到时间线（1261 从 3 个事件、2 条警告变成 5 和 5，见第 4 节 D）。用不含 #451 的树生成的包去验含 #451 的候选，或反过来，`session/fresh-import.pb` 都会在 1261 的事件与警告上报差异——先确认包与候选出自同一棵树。
- **包与回验脚本一起拷走，且是同一次生成的。** 回验脚本不需要仓库，但需要 Node。

包是确定性的：同一棵树、同一个 core 构建，两次生成的每个文件逐字节相同，`kit-manifest.json` 里的 SHA-256 可复现。

### 3.3 U 盘里有什么

```
usb/
  handoff-kit/                 交接验证包（见其 README.txt）
  verify-handoff-result.mjs    与包同一次生成的回验脚本
  release.json                 联网时保存的 Release JSON
  SHA256SUMS                   联网时算好的摘要表
  dl/                          全部安装包
```

被测机没有 Node 时，`inspect-host.mjs` 与回验都跑不了。两个办法：随身带一份官方的 Node 便携包（Windows 的 `.zip`、Linux 的 `.tar.xz`，解压即用，不安装——**本手册未验证这条路**）；或者把结果目录拷回有 Node 的机器再回验。回验只读文件，在哪台机器上跑都一样。

## 4. 每台机器的通用流程

第 4 节的 A–G 是**第一台**机器（导入、调整、保存、导出）的流程；第二台实体电脑不重做导入，只做 A–C 后打开第一台的导出物并回验，步骤在 7.5。两台机器的命令里 `<usb>` 是 U 盘挂载路径，`~/pb-verify` 是工作目录；建议工作目录用不含用户名的路径（macOS／Linux 用 `/tmp/pb-verify`，Windows 用 `C:\pb-verify`），因为脚本的 JSON 输出会带绝对路径。

### A. 装机前：主机事实

```bash
# Windows / Linux
node <usb>/inspect-host.mjs --json > ~/pb-verify/host.json ; echo "exit=$?"
node <usb>/inspect-host.mjs --installer <usb>/dl/<本平台的安装包> --json > ~/pb-verify/installer.json ; echo "exit=$?"
```

把 `inspect-host.mjs`、`verify-release-assets.mjs` 也拷到 U 盘（两者零依赖）。JSON 的顶层是 `platform`、`at`、`facts`、`notes`：`facts` 是机器与安装包的事实，`notes` 是脚本据此给出的提示，两部分都要存档。记录项：

| 平台 | 看什么 | 对应字段／提示 |
|---|---|---|
| Windows | 有没有 WebView2 Evergreen | `notes` 里「未检测到 WebView2」意味着在线包装不了，要用离线包 |
| Windows | 安装包签名状态 | `facts.installer.signature`，预期 `NotSigned`（首跑会有 SmartScreen） |
| Windows | 离线包体积 | `facts.installer.size` 不低于 100 MiB，否则更像在线包改了名 |
| Windows | 数据目录是否已存在 | `facts.dataDirs[].exists`（只看存在与否，不读内容）：升级测试的机器应当已存在，全新机应当不存在 |
| Linux | glibc 版本 | `glibc`，构建基线是 Ubuntu 22.04 / glibc 2.35 |
| Linux | WebKitGTK 4.1 | `facts.webkit2gtk41`（`via` 写明是按包名还是按 `ldconfig` 的 so 名找到的）；没有就先装运行库 |
| Linux | FUSE | `facts.fuse.devFuse`：没有就不能直接运行 AppImage |
| Linux | 安装形态 | `facts.pathblender.via` 是 `dpkg` 还是 `rpm`；DEB／RPM 形态下应用内更新不可用（#457） |
| Linux | 包内容 | `facts.installer.package` 应为 `path-blender`；`facts.installer.depends`（DEB）或 `requires`（RPM）里应有 webkit2gtk-4.1；AppImage 看 `facts.installer.appImage.executable` |

macOS 装机前没有主机脚本：先挂载 DMG，对挂载卷里的应用跑只读检查（见 5.1）。

**边界**：`inspect-host.mjs` 的解析与命令接线有单元测试（用夹具输出），但真实 Windows／Linux 命令**从未在实体机上执行过**。第一次实机运行本身就是实验的一部分：报错时把 `--json` 输出与 stderr 原样带回。

### B. 离线摘要核对

拔网（Wi-Fi 关闭或网线拔掉，之后到 G 之前不再联网）。

```bash
cd ~/pb-verify && mkdir -p dl && cp <usb>/dl/* dl/ && cd dl
node <usb>/verify-handoff-result.mjs --kit <usb>/handoff-kit --verify-kit    # U 盘上的包没在拷贝中损坏
node <仓库或 U 盘>/verify-release-assets.mjs --dir . --manifest <usb>/release.json --profile auto
node <仓库或 U 盘>/verify-release-assets.mjs --dir . --digests <usb>/SHA256SUMS --only PathBlender_<版本>_universal.dmg
```

`--digests` 是「摘要是哪几个文件的」清单，没列到的文件记为「未核对」而不是「多余」；`--manifest` 才把目录里多出来的文件判为「多余」。

### C. 安装与首启

安装命令按平台见第 5 节；完整预期与已知结论见赛场清单的「分平台清单」。本步只记录三件事：

1. 安装是否需要管理员权限、是否弹出了意料之外的提示。
2. 首启的系统安全提示：Gatekeeper（macOS）、SmartScreen（Windows）、FUSE（Linux）。拍下提示原文与点击路径，截图先遮盖用户名与头像。
3. 欢迎页是否出现，版本号是否与安装包一致。

### D. 断网三队导入

打开应用后按包里 `README.txt` 的导入方法做（队号取自文件夹名；两次文件夹导入各弹出联盟选择，都选蓝）：

1. 文件夹导入 `handoff-kit/inputs/1261`（PathPlanner：`.auto` + 两个 `.path` + `settings.json`）。
2. 文件夹导入 `handoff-kit/inputs/225`（Choreo：`.traj` + `.chor`）。
3. 单文件导入 `handoff-kit/inputs/3303.wpilog`：位姿条目选 `NT:/Drivetrain/Pose`，时段选自动时段（日志时钟 1.0–9.0 s）。
4. 把检查条件设为公差 ±0.5 s、场地变体 AndyMark；给 225 加 2 s 起步延迟。

屏幕上应当出现的事实（全部写在 `kit-manifest.json` 的 `expect` 里）：

| 看什么 | 应当是 |
|---|---|
| 队伍 | 三队，队号 1261、225、3303，顺序即导入顺序 |
| 1261 | 路线库 3 条，活动路线是 Example Auto。事件与警告**随版本不同**（#451 起，事件标记里嵌套的命名命令浮到时间线）：**已发布版本（≤ v0.1.10-beta.29）** 3 个事件标记、2 条警告；**含 #451 的候选** 5 个事件、5 条警告。名称、顺序与时刻见下两表；与所用版本不符就如实记录，不要归为环境差异 |
| 3303 | 提示「data gap 0.82 s at t=3.98 s」与「last 0.30 s of the interval have no pose coverage」；检查面板有一条 log gap 事件 |
| 碰撞 | 1261×3303 的碰撞窗 2.56–6.04 s，最近点 3.98 s；另有 1261×225 两处（−1–0.56 s、7.96–10.2 s），是数据使然，不是缺陷 |
| 消碰撞 | 给 3303 加 4 s 起步延迟后 1261×3303 消失；调回 0 后原样复现 |

1261 的事件时间表（时刻为自动阶段秒数，取自含 #451 的候选在 40 + 29 组合树上的真实导入；界面显示精度以实机为准，核对名称、顺序与「同时刻」关系，精确值以 `kit-manifest.json` 的 `expect.import` 为准）：

| # | 事件 | 时刻 (s) | 来源 |
|---|---|---|---|
| 1 | Example Marker | 1.637 | `Pickup.path` 的事件标记（相对路点位置 0.5） |
| 2 | marker1 | 1.637 | 上一个标记里嵌套的命名命令，与标记同一触发时刻 |
| 3 | print hello | 4.137 | `.auto` 例程里的命名命令：Pickup 段（3.137 s）结束 + 声明的 1 s 等待 |
| 4 | Example Marker | 6.974 | `Score.path` 的事件标记（相对路点位置 0.8）；Score 段从 5.137 s 起（print hello + 1 s 等待） |
| 5 | marker2 | 6.974 | 上一个标记里嵌套的命名命令 |

已发布版本只有第 1、3、4 行。两个「Example Marker」同名不是重复计数：它们分别来自 `Pickup.path` 与 `Score.path`，位置与嵌套命令都不同；第 2、5 行在已发布版本里不显示，不是丢失。在界面上（按源码，未经实机核对）：警告在机器人卡片的检查面板里逐条列出；事件是时间轴 1261 一行上的点，播放到该时刻时列在当前动作里——同时刻的两项一起列出，两个点会重叠。

1261 的警告归因（含 #451 的候选共 5 条，各管一件事）：

| # | 警告 | 类别 |
|---|---|---|
| 1 | regenerated with real robot config from profile "pathplanner" | 配置重算：文件夹里的 `settings.json` 重新生成了时序 |
| 2 | event marker "Example Marker" named command ("marker1") runs in unknown time — event command time is not counted in the path timeline | 事件命令：`Pickup.path` 的标记嵌套 marker1，耗时未知、不计时 |
| 3 | event marker commands run in unknown time — not counted in the timeline | 事件命令：带命令标记的 `.path` 各一条稳定提示，两个路径合并后只留一条 |
| 4 | named commands run in unknown time — not counted in the timeline | 命名命令：例程里的 print hello，耗时未知、不计时 |
| 5 | event marker "Example Marker" named command ("marker2") runs in unknown time — event command time is not counted in the path timeline | 事件命令：`Score.path` 的标记嵌套 marker2，耗时未知、不计时 |

已发布版本只有第 1、4 行。「耗时未知」不等于「按 0 秒悄悄计入」：预览时长 = 两个路径段的时长 + 声明的 2 s 等待，三个命令都不占时间。回验时不必手算——`--results` 会把现场导入的事件与警告逐项与包比对。

顺手做负对照：逐个导入 `handoff-kit/negative/` 里的 8 个损坏文件。前 6 个与 `damaged.pb` 应被拒绝且**不改动现有会话**（`kit-manifest.json` 的 `negative[]` 记录了 core 给出的拒绝类别）；`truncated.wpilog` 是截断的日志，容器扫描会报告截断，是否仍可导入由界面决定——记录实际表现。

最后把方案另存为 `~/pb-verify/results/session/fresh-import.pb`。这个文件既是「这台机器导入出了什么」的证据，也是下一步方案包的基线。

### E. 保存与导出

仍在断网状态、同一台机器：

1. 文件 → 另存方案：`results/session/fresh-import.pb`（上一节已做）。
2. 文件 → 导出方案包：得到 ZIP。用**系统自带的归档工具**解包到 `results/package/`（macOS 用归档实用工具或 `ditto`；Windows 用资源管理器；Linux 用文件管理器或 `unzip`）。不要用 macOS 自带的命令行 `unzip`，它不认 ZIP 条目的 UTF-8 标志，中文名会乱码。
3. 打开 kit 的 `session/legacy-no-checks.pb`（模拟 v0.1.9 的旧格式）：应当看到「检查条件按默认值恢复」一类的提示，公差回到 0 s、场地变体回到 Welded。另存为 `results/session/legacy-no-checks.pb`。
4. 打开 kit 的 `session/current-with-checks.pb`，另存为 `results/session/current-with-checks.pb`。
5. 镜像对照：新建会话，先导入 `mirror/straight_run.ghostauto`（0001），再导入 `mirror/stop_and_score.ghostauto`（0002）；应有一处碰撞 3.84–5.32 s（最近点 4.58 s）。对 0001 点「左右镜像」，碰撞应消失。另存为 `results/mirror/mirrored.pb`。然后退出应用、重新打开：镜像按钮仍按下、几何仍是镜像后的，才算过；碰撞回来了就是 #455，如实记录。

### F. 回验

```bash
node <usb>/verify-handoff-result.mjs --kit <usb>/handoff-kit --results ~/pb-verify/results | tee ~/pb-verify/verify/verify-results.txt ; echo "exit=${PIPESTATUS[0]}"
```

全部正常时核对 12 项、退出 0。每一项的含义与差异的读法见第 7 节。

### G. 联网恢复

回验做完再恢复网络。检查更新、应用内升级需要联网，放在第 8 节单独做。

## 5. 分平台记录项

每节的「清单」指赛场清单里对应平台的清单行；这里只列执行命令与本手册新增的记录项。

### 5.1 macOS

```bash
hdiutil attach -readonly -nobrowse <usb>/dl/PathBlender_<版本>_universal.dmg
scripts/release-readiness/inspect-macos-app.sh "/Volumes/PathBlender/PathBlender.app" --expect-version <版本> --json > ~/pb-verify/app.json ; echo "exit=$?"
scripts/release-readiness/inspect-macos-app.sh "/Volumes/PathBlender/PathBlender.app" --expect-version <版本> --strict --json > ~/pb-verify/app-strict.json ; echo "exit=$?"
hdiutil detach "/Volumes/PathBlender"
```

- `--expect-version` 要显式给；`--expect-min-macos` 不给时读仓库树里的 `tauri.conf.json`，不在仓库树里运行（比如从 U 盘运行脚本）就显式给 `13.0`，否则那一项只报告声明值、不做比较。
- 预期：架构 `arm64 x86_64`；`LSMinimumSystemVersion` 13.0 且不高于本机；`NSBluetoothAlwaysUsageDescription` 存在；八份法律声明与四份图标齐全；签名类型 `adhoc`；封签 OK；Gatekeeper 裁定 `rejected`；从网上下载的副本带隔离属性。`--strict` 下封签失败、Gatekeeper 拒绝或缺法律声明会退出 1——对当前 ad-hoc 签名的发布件，`--strict` 退出 1 是**已知状态**，如实记录，不要当成新发现。
- 首启记录：Gatekeeper 提示原文、点击路径（系统设置 → 隐私与安全性 → 仍要打开）、在哪些 macOS 大版本上做过。
- Universal DMG 在真实 Intel Mac 上的表现仍未验；有 Intel 机器就做一遍并标注机型。
- 只读检查**已安装**的 `/Applications/PathBlender.app` 时注意：那是日常应用，只跑 `inspect-macos-app.sh`，不要在它里面做覆盖测试。

### 5.2 Windows

两种机器，分开记：

| 机器 | 做什么 | 记录 |
|---|---|---|
| 已有 WebView2 的 Windows 10／11 | 在线包 `*_x64-setup.exe` 安装（静默 `/S` 与双击各一次） | SmartScreen 提示原文与截图；安装目录 `%LOCALAPPDATA%\PathBlender`；数据目录 `%LOCALAPPDATA%\org.gh-frc.pathblender` |
| **干净、无 WebView2、断网**的 Windows 10 | 先跑在线包：预期在下载 WebView2 时中止；再跑离线包 `*_x64-offline-setup.exe`：预期零联网装完并能启动 | 两次各自的结局与耗时；离线包是否 ≥ 100 MiB（`inspect-host.mjs --installer` 会说）；装完后 WebView2 目录是否出现 |

无 WebView2 的干净 Windows 10 是 `docs/releasing.md` 未验环境清单的第一项，一直没人做；这是本手册最想补上的一格。没有 Node 的机器按 3.3 的办法处理。

回退时注意卸载向导里的「删除应用数据」：默认不勾，勾了才会删数据。

### 5.3 Linux

三种包、两种 FUSE 状态，分开记：

| 形态 | 命令 | 记录 |
|---|---|---|
| DEB | `sudo apt install ./PathBlender_<版本>_amd64.deb` | `inspect-host.mjs --installer` 读出的 Depends；装后 `pathblender.via` 为 `dpkg` |
| RPM | `sudo dnf install ./PathBlender-<版本>-1.x86_64.rpm`（Fedora）；openSUSE 的包管理器同名不同命令 | **首次在 RPM 系发行版原生安装验收**；WebKitGTK 的包名在 openSUSE 不同（#479），`inspect-host.mjs` 的 `via` 字段会写明是按包名还是按 so 名找到的 |
| AppImage，有 FUSE | `chmod +x` 后直接运行 | 首次原生直接运行 |
| AppImage，无 FUSE | `./PathBlender_<版本>_amd64.AppImage --appimage-extract-and-run` | 与 CI 一致，已知可启动 |

DEB／RPM 形态下点「检查更新」复现 #457（先下载整个 AppImage 再失败），记录下载量与失败提示。断网导入同第 4 节 D。Linux 实机的**全部**环节目前都没有做过，每一格都是新证据。

## 6. 陌生用户观察点

依据 [onboarding-observation-protocol.md](../user-research/onboarding-observation-protocol.md)。协议的状态行是 `NOT EXECUTED`，只能凭真实场次的工程日志与匿名记录表更改；本手册不改变它。

真实场次的做法照协议：招募从未用过 PathBlender 的 FRC 队员；主持人只递任务清单，**任务期间不以口头解释代替界面**；同一步卡住约两分钟，先记卡点，再给最小提示并逐字记录；只用参与者代号，不记姓名、队号、联系方式；默认不录屏。

把第 4 节的 D、E 两步改写成参与者任务（不写按钮名、不写菜单位置），在这些地方观察并记录「卡在哪、找什么、点了什么以为是什么」：

| 步骤 | 观察点 |
|---|---|
| D1–D3 三队导入 | 文件夹导入与单文件导入两种入口是否分得清；联盟对话框是否理解；WPILOG 的两个对话框（位姿条目、时段）能否自己选对 |
| D4 检查条件 | 公差与场地变体能不能找到并改对 |
| D 看碰撞 | 能否从冲突条目跳到最近时刻；把碰撞消掉再恢复 |
| D 负对照 | 损坏文件的报错是否看得懂；被拒后能否重新导入被打断的那一队 |
| E2 导出方案包 | 能否找到导出入口；解包后中文名是否正常 |
| E5 镜像 | 单队左右镜像与会话级联盟切换是否分得清；是否说出镜像只影响分析视图（协议标准 3、4） |

协议里标准 4 的依据只算**未经提示**的理解或行为；任务清单的引言已经把「不会改写原始文件」告诉了参与者，那句话本身不算证据。

模拟场次（脚本或主持人自己走一遍）只能标「本机模拟」，不能当真人证据。

## 7. 回验：结果目录与命令

### 7.1 结果目录

```
results/
  session/legacy-no-checks.pb       打开 kit 的旧格式文件后另存（成员可省略）
  session/current-with-checks.pb    打开 kit 的当前格式文件后另存
  session/fresh-import.pb           现场导入 kit 输入、调好条件后另存
  mirror/mirrored.pb                导入 mirror/ 两份文件、镜像 0001 后另存
  package/                          导出的方案包解包（完整方案.pb、各队方案/<队>.pb、原始导入文件/<队>/…）
```

每个成员都可以省略；至少要有一个。`package/` 的基线优先取 `session/fresh-import.pb`（方案包必须从现场导入的会话导出——从 `.pb` 重开的会话**没有原件可导出**，`原始导入文件/` 会是空的），结果目录里没有它时才退回 kit 的 `current-with-checks.pb`，输出里会写明用的是哪个。

### 7.2 命令

```bash
V=<usb>/verify-handoff-result.mjs
node $V --kit <usb>/handoff-kit --results ~/pb-verify/results            # 文本
node $V --kit <usb>/handoff-kit --results ~/pb-verify/results --json     # 机器可读
node $V --kit <usb>/handoff-kit --package <某个解包目录> --baseline <导出它的那份 .pb>
node $V --baseline <a.pb> --result <b.pb>
node $V --kit <usb>/handoff-kit --verify-kit
node $V --kit <usb>/handoff-kit --selftest
```

| 选项 | 用在什么时候 |
|---|---|
| `--ignore checks` | 基线是没有 `checks` 的旧格式文件（`--results` 对 `legacy-no-checks.pb` 已自动忽略） |
| `--ignore warnings` | 跨版本比较时警告文案可能随解析器版本变化 |
| `--ignore originals` | 方案包出自从 `.pb` 重开的会话，本来就没有原件 |
| `--ignore color` | 两次独立导入之间：槽位色随导入顺序分配，不是队伍属性。色盲调色板偏好也会改色 |
| `--relaxed-originals` | 原件缺失降为警告；原件字节不符仍判失败 |
| `--full-samples` | 把采样摘要的差异点名到第几个样本、哪个字段（默认只报摘要） |
| `--fields handoff` | 只比交接必须保住的字段：队号、起步延迟、可见、镜像标志、联盟、样本数、时长、首末位姿、采样摘要。给**旧版本另存的结果**用（第 8 节） |
| `--pose-tolerance <m>` | 首末位姿的数值容差，默认 1e-6 |

### 7.3 十二项各自比什么

| 检查 | 基线 | 层 | 比什么 |
|---|---|---|---|
| `session/legacy-no-checks.pb` | kit 同名文件 | 会话 | 全部会话字段（忽略 `checks`）。另存后 `checks` 被填回默认值 `{"toleranceS":0,"fieldVariant":"welded"}` 属预期，输出里有说明 |
| `session/current-with-checks.pb` | kit 同名文件 | 会话 | 全部会话字段：`checks`、每队的队号／名称／起步延迟／可见／镜像／颜色／联盟／几何／模块位置／事件／缺口／警告／时序来源／路线库与配置库（含 id）／样本数／首末位姿／采样摘要 |
| `session/fresh-import.pb` | `kit-manifest.json` 的 `expect.import` | 会话 | 现场导入应当复现的事实：队号、名称、延迟、可见、几何、事件、警告、时序来源、路线／配置库（按相对路径与样本数，**不看随机 id 与槽位色**）、样本数、首末位姿、采样摘要；外加 `checks` 与场地 |
| `mirror/mirrored.pb ↔ kit 期望` | 清单 | 会话 | 宽松：队数、队号、镜像标志、可见、样本数、采样摘要（源坐标或已烘焙镜像两种表示都接受） |
| `mirror/mirrored.pb ↔ kit 参考` | `session/mirror-reference.pb` | 会话 | 交接字段（同 `--fields handoff`）。全新导入带来的 id 与路线库簿记不比 |
| `package/完整方案.pb` | 方案包基线 | 会话 | 全部会话字段 |
| `package/各队方案/<队>.pb` ×3 | 基线里该队 | 会话 | 该队必须恰好一台，字段与基线一致，`checks` 一致 |
| `package/原始导入文件/<队>/` ×3 | kit 输入 | 原件 | 逐字节 SHA-256 + 文件名。多出来的文件按路径报出；缺的按「未包含」报出 |

所有会话比对都忽略 `savedAt` 与 `ui`；数值容差：起步延迟与时长 1e-9，首末位姿默认 1e-6，采样摘要按 1e-9 取整。

### 7.4 怎么读差异

退出 1 时每条差异带精确路径、基线值与结果值。常见的几类：

| 路径 | 多半是什么 |
|---|---|
| `checks` | 公差或场地变体没按设计设，或旧版本丢了 `checks` |
| `robots.count`、`robots.order`、`robots[<队>]`（present/missing） | 缺队、多队或队号变了 |
| `robots[<队>].startDelayS` | 起步延迟丢了或变了 |
| `robots[<队>].samplesDigest` | 有采样变了；加 `--full-samples` 看第几个 |
| `robots[<队>].mirrored` | 镜像标志丢了 |
| `robots[<队>].routeOptions`、`profileOptions`、`routeId` | 路线库／配置库丢了，或方案包与基线不是同一次导入（id 不同） |
| `robots[*].color` 全部 | 导入顺序不同或色盲调色板偏好；`--ignore color` 复跑 |
| `原始导入文件/<队>/<文件>` | 原件字节与 kit 输入不一致（SHA-256 对不上任何 kit 输入） |
| `原始导入文件/<队>/…/<文件>` | kit 输入没有出现在方案包里 |

带「提示：镜像队的采样表示形式变了……#455」的差异：只有镜像队的采样与首末位姿变了、其余字段一致——这是 #455「保存后重开失效」在文件层面的特征（采样被烘焙成镜像坐标，又保留镜像标志，重开时二次翻转）。修复前的版本上出现它是已知缺陷，不是环境问题；修复后的版本上不应出现。

`--selftest` 退出 3 表示某个篡改没被检出，说明比对逻辑有漏洞，先修脚本再做实机。给 `--selftest` 加 `--ignore checks` 会让「公差被改」漏检并退出 3——这是如实告诉你这个忽略项让回验对公差失明。

### 7.5 第二台实体电脑：跨机打开与回验

「换机」只有做到第二台**实体**电脑才算数；同一台机器换一套浏览器配置只是「本机模拟」。第二台最好换平台（例如 macOS → Windows），一次覆盖跨机与跨平台。第二台**不重新导入** kit 的输入：它拿到的应当只有第一台的导出物，这正是交接要验的东西。

1. **带过去的东西**：U 盘上的 `handoff-kit/`、`verify-handoff-result.mjs`，加上第一台机器的整个 `results/` 目录（第 7.1 节）和它导出的方案包 ZIP。第二台先做第 4 节 A–C（主机事实、离线摘要、安装首启），全程不联网。
2. **先验包，再开应用**：把方案包 ZIP 用系统归档工具解包到 `~/pb-verify/package-from-m1/`，然后

   ```bash
   node $V --kit <usb>/handoff-kit --package ~/pb-verify/package-from-m1 --baseline <usb>/results/session/fresh-import.pb ; echo "exit=$?"
   ```

   期望退出 0。这一步不需要应用：它证明方案包与它的基线经过 U 盘搬运后仍逐字节完好（整包、每队方案、原件）。
3. **在应用里打开并另存**：用「文件 → 打开」依次打开 `<usb>/results/session/fresh-import.pb`、解包目录里的 `完整方案.pb`、每一份 `各队方案/<队>.pb`，以及 `<usb>/results/mirror/mirrored.pb`。每次先核对检查面板（队伍顺序、公差、场地变体、每条风险的时间窗；镜像那份还要看 0001 的镜像按钮是否仍按下、几何是否仍是镜像后的），再各另存到 `~/pb-verify/results-2/`，文件名保持不变。中文名若在解包后乱码，换系统自带的归档工具重解（见第 4 节 E2）。
4. **回验**（`$V` 同 7.2；每条都应退出 0）：

   ```bash
   R1=<usb>/results; P1=~/pb-verify/package-from-m1; R2=~/pb-verify/results-2
   node $V --baseline $R1/session/fresh-import.pb --result $R2/fresh-import.pb ; echo "exit=$?"
   node $V --baseline $P1/完整方案.pb          --result $R2/完整方案.pb     ; echo "exit=$?"
   node $V --baseline $P1/各队方案/1261.pb     --result $R2/1261.pb         ; echo "exit=$?"
   node $V --baseline $P1/各队方案/225.pb      --result $R2/225.pb          ; echo "exit=$?"
   node $V --baseline $P1/各队方案/3303.pb     --result $R2/3303.pb         ; echo "exit=$?"
   node $V --baseline $R1/mirror/mirrored.pb   --result $R2/mirrored.pb     ; echo "exit=$?"
   ```

   退出 1 时按 7.4 读路径：`robots[<队>].samplesDigest` 表示另一平台的「打开 → 另存」改了采样（加 `--full-samples` 看第几个）；只有 `robots[0001]` 的采样与首末位姿变化并带 #455 提示，表示这台机器上的版本重开时把镜像翻了回去——修复前的版本上会出现，如实记录。
5. **两台机器版本不同时**（例如第二台还是 v0.1.9）：给对应那条加 `--ignore checks`（没有 `checks` 的那一边）或 `--fields handoff --ignore checks`（旧版本另存的那一边），含义见 7.2。
6. **证据**：两台机器分开放在各自的 `evidence/…/<机器代号>/`，第二台的 `README.md` 写明「第二台实体电脑，来自 M-0x，日期」。只有这一节每条回验都退出 0 并有两台机器的记录，才能把「实体跨机／跨平台实测」从「仍待执行」里划掉。

## 8. 升级与回退

需要联网（应用内更新要访问 GitHub）。两台机器各自做一遍，跨平台的升级回退才算覆盖。

### 8.1 v0.1.9 → 候选（真实旧版）

1. 装 v0.1.9，导入 kit 的输入（第 4 节 D1–D3；v0.1.9 没有检查条件，跳过 D4），另存为 `~/pb-verify/upgrade/v019.pb`。
2. 升级到候选版本（偏好 → 更新里切通道，或手动覆盖安装；赛场清单写明切通道**选中即开始下载安装并重启**，先确保方案已保存）。
3. 打开 `v019.pb`：预期出现「检查条件按默认值恢复」提示；公差 0 s、Welded。另存为 `upgrade/candidate.pb`。
4. `node $V --baseline ~/pb-verify/upgrade/v019.pb --result ~/pb-verify/upgrade/candidate.pb --ignore checks`，期望退出 0：候选版本读旧文件不该改动任何它认识的字段。

### 8.2 候选 → v0.1.9（回退）

1. 在候选版本里打开 `session/current-with-checks.pb`（或 `fresh-import.pb`），另存为 `upgrade/before-rollback.pb`。
2. 装回 v0.1.9（手动安装旧包；应用内没有降级路径）。
3. 打开 `before-rollback.pb`，另存为 `upgrade/after-rollback.pb`。
4. 先看旧版丢掉了什么：`node $V --baseline before-rollback.pb --result after-rollback.pb --json`，退出 1，差异就是「v0.1.9 不认识、另存后消失」的字段清单，原样记录。
5. 再看交接字段是否保住：加 `--fields handoff --ignore checks`，期望退出 0。退出 1 说明回退后队伍、延迟、可见性或采样本身变了，这是要建 Issue 的问题。

数据目录在升级与回退前后都不该被删除：升级前用 `inspect-host.mjs` 记下 `dataDirs` 存在，回退后再记一次。Windows 回退时不要勾「删除应用数据」。

### 8.3 模拟基线的边界

kit 的 `legacy-no-checks.pb` 是**模拟**：由当前 core 生成后去掉 `checks`，不是真实的 v0.1.9 导出文件。它能验「候选版本读没有 `checks` 的文件时按默认值恢复」，验不了真实 v0.1.9 写出的文件在候选版本里的表现——那一格只能靠 8.1。

## 9. 证据目录模板（脱敏）

每个「候选版本 × 平台 × 机器」一个目录，机器只用代号（M-01、M-02…），不写用户名、主机名、序列号、IP、真实姓名路径；截图先遮盖菜单栏、头像与用户名再放进来。

```
evidence/<候选版本>/<平台>/<机器代号>/
  README.md                 第一行：证据标记（三层之一）；执行人代号、日期、系统版本、CPU 架构、
                            安装形态（DMG / 在线包 / 离线包 / DEB / RPM / AppImage 有无 FUSE）、
                            应用版本、是否第二台机器
  host.json                 inspect-host.mjs --json（或 macOS 的 inspect-macos-app.sh --json）
  host.txt                  同上的文本版与退出码
  installer.json            inspect-host.mjs --installer … --json 与退出码（若有）
  assets/
    verify-release-assets.txt   摘要核对的完整输出与退出码（SHA256SUMS 可放，release.json 不放：太大且可重新获取）
  first-launch/             Gatekeeper / SmartScreen / FUSE 提示的照片或截图（已遮盖）
  import/                   三队导入后的检查面板截图；负对照的报错横幅截图
  results/                  第 7.1 节的结果目录（.pb 与解包的方案包）
  verify/
    verify-results.txt      verify-handoff-result.mjs --results 的文本输出与退出码
    verify-results.json     同上的 --json
    selftest.txt            --selftest 输出与退出码（在本机跑的那一次）
  upgrade/                  第 8 节的四个 .pb 与两条回验命令的输出（若做了升级回退）
  observation/              真实场次的匿名观察记录表（协议第 3 部分）；模拟场次不放这里
  notes.md                  逐条记录项：做了什么、实际结果、与预期的偏差、未做的项与原因
```

`README.md` 的「未做」一节与「做了」同等重要：没做的写明原因（没有设备、没有 Node、时间不够），不要留空。

归档进仓库私有目录前再过一遍：`grep -ri "<用户名>" evidence/` 应无结果；`inspect-host.mjs` 的 JSON 里 `dataDirs` 带家目录路径，Windows 的 `%LOCALAPPDATA%` 路径里带用户名，要么用不含用户名的工作目录重跑，要么手工遮盖后再归档。

脚本自测与本机模拟的证据（第一、二层）单独放，文件名带「脚本自测」或「本机模拟」，不要与实机证据混在一个目录里。

## 10. 已知限制与未验边界

- **Windows／Linux 上的真实命令接线未验。** `inspect-host.mjs` 调用的 `reg query`、PowerShell、`dpkg-query`、`dpkg-deb`、`rpm`、`ldconfig` 只在夹具输出上测过解析，参数传递只在单元测试里断言了 argv。实体机首跑是实验。
- **PowerShell 的容错是单测层面的。** `parsePowerShellJson` 对空输出、BOM、非 JSON、`null`、数组都返回 `null` 并给出提示，但没在真实 PowerShell 上跑过。
- **kit 的基线由 core 生成，未经应用界面打开。** 生成器按 `App.tsx`／`route-library.ts` 的导入逻辑复算；`prepare-handoff-kit.test.mjs` 每次运行都把这份复刻与应用真实的 `robotsFromImport`（直接加载 `packages/web/src/route-library.ts`）逐项对照——事件、警告、时序来源、采样摘要、整条路线库与配置库（2026-12-30 在任务 40 单独与 40 + 29 组合两棵树上均一致）——但基线 `.pb` 本身没有在桌面应用里打开过。首次实机执行若应用打不开 kit 的 `.pb`，那是 kit 的问题，记为脚本缺陷，不是产品缺陷。
- **事件与警告的计数随解析器版本变化。** #451 之前（已发布 ≤ v0.1.10-beta.29）Example Auto 是 3 个事件、2 条警告；含 #451 的候选是 5 和 5（第 4 节 D 有时间表与归因）。`node --test scripts/release-readiness/` 在不含 #451 的树上会有 3 个用例失败并写明原因，这是预期行为：kit 的测试按含 #451 的候选验收，不两种计数都接受，也不条件跳过。事件标记的精确时刻只有回归钉——官方金样只有逐状态采样与 `print hello` 的时刻（本树与之相差小于 1e-14 s），没有标记时刻；取标记时刻的规则与上游 v2025.2.7 `PathPlannerTrajectory` 相同（取跨过标记位置的前一个状态的 timeSeconds）。
- **现场导入的名称字段来自导入对话框的命名约定**（WPILOG 用文件名作路线名）。若实机上只有 `name`／`teamName` 与预期不同、采样摘要一致，先怀疑约定，记录后修正 kit。
- **色盲调色板、团队占位符等界面偏好会改槽位色或补队号。** 回验前把偏好恢复默认，或用 `--ignore color`。
- **样本都是仓库里的小文件与合成日志。** 真实大型 WPILOG、HOOT 转换、真实队伍文件不在 kit 里；约 1429 样本以上的轨迹导入在 beta.29 上会白屏（#463），kit 的 346 样本日志碰不到那条线。
- **方案包里的 `回放.mp4`／`.webm` 与 `路线总览.png` 只记录大小，不作通过条件**（录到与否取决于浏览器引擎）。
- **#455 的修复未合入。** 在已发布版本上，第 4 节 E5 的重开与第 7.4 节的提示会出现，这是已知缺陷。
- **`verify-release-assets.mjs` 的 `--profile` 完整性判定按 `release.yml` 与 `prepare-release-artifacts.mjs` 当前的资产名。** 发布流程改了资产清单，这里要跟着改。
- **回退后的字段丢失清单本身不是缺陷**（旧版本不认识新字段），但清单内容要记录：它决定回退后哪些功能按默认值处理。

## 11. 复跑命令

```bash
# 脚本自身的行为测试（开发机，需先 npm run build -w @pathblender/core，否则 kit 相关用例跳过）
node --test scripts/release-readiness/

# 生成包、包自检、内置篡改演练
node scripts/release-readiness/prepare-handoff-kit.mjs --out /tmp/pb-verify/usb/handoff-kit
node scripts/release-readiness/verify-handoff-result.mjs --kit /tmp/pb-verify/usb/handoff-kit --verify-kit
node scripts/release-readiness/verify-handoff-result.mjs --kit /tmp/pb-verify/usb/handoff-kit --selftest

# 资产摘要核对（联网机器先保存 release.json）
node scripts/release-readiness/verify-release-assets.mjs --dir <下载目录> --manifest release.json --profile auto
node scripts/release-readiness/verify-release-assets.mjs --dir <下载目录> --digests SHA256SUMS --only PathBlender_<版本>_universal.dmg

# 主机事实
node scripts/release-readiness/inspect-host.mjs --installer <安装包> --json
scripts/release-readiness/inspect-macos-app.sh "/Volumes/PathBlender/PathBlender.app" --expect-version <版本> --json

# 结果回验
node scripts/release-readiness/verify-handoff-result.mjs --kit <kit> --results <结果目录> --json
node scripts/release-readiness/verify-handoff-result.mjs --kit <kit> --package <解包目录> --baseline <导出它的那份 .pb>
node scripts/release-readiness/verify-handoff-result.mjs --baseline <第一台的 .pb> --result <第二台另存的 .pb>
node scripts/release-readiness/verify-handoff-result.mjs --baseline <a.pb> --result <b.pb> --ignore checks --fields handoff
```
