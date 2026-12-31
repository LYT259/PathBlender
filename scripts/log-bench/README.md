# 日志规模测试与性能记录（scripts/log-bench）

第二阶段第一批 · 11「真实日志覆盖与大文件性能验证」的交付入口，回答三个问题：**大型日志能否读完、选择是否可信、取消后能否继续导入**。本目录只在显式运行时做重负载；默认 `npm test` 只保留小而确定的回归（见下文「常规复跑」）。规则来源：主树 `AGENTS.md`（红线 3「外部文件不可信」、红线 5 隐私）与本任务派工。

第三批任务 · 39（2026-12-29）在同一目录加了只读兼容验证 `compat`：既定配置目录里有什么就验什么，边界与流程见 [docs/formats/log-compatibility-verification.md](../../docs/formats/log-compatibility-verification.md)。

## 组成

| 文件 | 作用 |
| --- | --- |
| `synth.ts` | 确定性合成 WPILOG 生成器。零依赖、仅可擦除 TypeScript：Node 直接执行（类型剥离）、vitest（node / jsdom）、浏览器 worker 都能加载 |
| `run.mjs` | 驱动。`inventory` 样本清单与真实文件统计；`bench` 分阶段计时、worker 往返、取消与重试、连续重复导入；`synth` 写出日志；`browser` 真实浏览器实测；`compat` 只读兼容验证 |
| `compat.ts` | 兼容验证链（纯函数，零运行时导入；产品 API、扫描计数器与生成器由调用方注入）：逐文件 inspect → 候选 × 时段提取 → 健康核查 → 会话往返 → 碰撞调用；`.hoot` 只读头部探测；17 项负对照 |
| `worker-entry.mjs` | 与 `packages/web/src/wpilog/worker.ts` **同消息协议**的 Node worker（基准用，另附内存快照） |
| `browser.mjs` | 无头静音系统 Chrome 中的真实导入对话框与真实 Web Worker 实测；末尾另做一次「导入规模探针」 |
| `../../packages/core/test/log-scale-synthetic.test.ts` | 默认套件：异常覆盖、选择、单位、时基、诊断（闭式期望） |
| `../../packages/core/test/log-scale-regression.test.ts` | 默认套件：全场规模形状读取到底、逐样本核对 |
| `../../packages/core/test/log-compat.test.ts` | 默认套件（任务 39）：生态形态、目标位姿诱饵、Phoenix 6 转换形态、DS 信号回退、损坏容器、`.hoot` 探测边界与验证链负对照 |
| `../../packages/web/test/log-scale-client.test.ts` | 默认套件：客户端生命周期与结算账目（MB 级载荷） |
| `../../packages/web/test/log-scale-dialog.test.tsx` | 默认套件：真实导入对话框 + 协议一致的 worker 替身 |
| `../../packages/web/test/log-scale-trail.test.ts` | 默认套件：3D 贴地轨迹构建（jsdom 不会走到的那条路径）；1501 样本一项是 `it.todo`，见 #463 |

## 命令

### 常规复跑（默认套件，小而确定，约 10 秒）

```sh
npm run build -w @pathblender/core
npm test -w @pathblender/core -- test/log-scale
npm test -w @pathblender/web -- test/log-scale
```

`npm test`（全仓）已包含这四个文件，不需要额外参数；不设任何绝对耗时门槛。

### 大样本压力（显式运行，重负载）

```sh
npm run build -w @pathblender/core
node --no-warnings scripts/log-bench/run.mjs bench --preset full --out <私有目录>/bench-full.json
```

- `--preset quick`：tiny / match-2m / match-7m 三个预设 + 同字节条目数扫描 + worker 往返 + 取消重试 + 连续导入，分钟级以内（机器有其他会话负载时更长）。
- `--preset full`：五个预设（含 59 MB 与 191 MB）都做分阶段计时与逐样本核对，最重预设受 `maxRepeat` 限制；worker 往返在 match-60m 上做，取消重试与连续导入在 match-7m 上做（它们量的是结算、退出与释放，用 7 MB 级日志跑几十轮即可）。#462 修复前 191 MB 预设单次 inspect 在数十秒量级，修复后耗时以私有证据目录的实测为准（机器耗时不写死 CI 门限）。
- `--repeat N`、`--warmup N`、`--only presets,entrySweep,worker,cancelRetry,repeatedImport` 可裁剪。内存取样需要 `node --expose-gc`，脚本检测不到时会自己带该参数重启一次。

### 样本清单与真实文件统计

```sh
node scripts/log-bench/run.mjs inventory --out <私有目录>/inventory.json
```

只检查仓库已声明的位置：`WPILog_FIXTURE_DIR`（未设置时默认 `/tmp/wpilog-samples`）、`HOOT_SAMPLE_DIR`（默认 `samples/hoot`）、`samples/wpilog`。不搜索其他目录、不下载、不转换、不同意许可；环境变量的值不写进报告。

### 只读兼容验证（任务 39）

```sh
npm run build -w @pathblender/core
node scripts/log-bench/run.mjs compat --out <私有目录>/compat.json [--redact] [--max-combos N] [--require-fixtures]
```

`inventory` 只回答「声明的文件在不在、能不能解析」；`compat` 把既定配置目录里**所有** `.wpilog` / `.hoot.wpilog` / `.hoot`（固定夹具 + 后续放入的任何授权样本，递归 3 层，不跟随符号链接）逐文件推过完整验证链：`inspectWpilog` → 全部位姿候选 × 全部自动时段 `extractWpilogTrajectory`（无 DS 信号时按候选自身跨度做手动范围回退并标注）→ 速度/位姿有限性与单调时间戳健康核查（含 #454 末样本速度不变量）→ `makeSession` + `serializeSession` + `deserializeSession` 逐位往返 → `detectCollisions` 基础调用。`.hoot` 只做 `probeHootFile` 头部探测（偏移 70，最低 6）并给出 `convertible` / `rejected`，**绝不触发 owlet 下载、转换或 EULA**；桌面端到端在报告里恒为 `unverified`。

- 报告分类：`verified` / `missing` / `header-probed-*` / `parse-failed` / `read-failed` / `hash-mismatch` / `failed`；缺件、仅头部探测、未验都不计通过，`unverified[]` 另列桌面端到端、缺件与被 `--max-combos` 截断的组合。
- 17 项负对照随每次运行执行（坏魔数、截断、坏时间戳、compliancy < 6 的 `.hoot` 字节桩、被篡改的往返、抛错的碰撞调用、伪造的扫描计数……），任一未检出即退出 1——静默跳过或假绿混不过去。
- 退出码：0 = 无失败类；1 = 解析失败、哈希不符、健康/往返/碰撞失败、负对照未检出，或带 `--require-fixtures` 时缺件。
- `--redact` 用于回收报告：非固定夹具的文件名、条目名、扩展头、告警文本与失败详情一律脱敏，只留计数、类别与判定。
- 4 个固定夹具保留 SHA-256 校验：owlet 转换产物与已提交样本有登记摘要；三份大型 FRC 日志仓库未登记摘要，只报告实际值、不伪造。详细边界、样本索取清单与授权后流程见 [docs/formats/log-compatibility-verification.md](../../docs/formats/log-compatibility-verification.md)。

### 浏览器实测（真实 Web Worker + 真实界面）

```sh
npm run build -w @pathblender/core && npm run build -w @pathblender/web
node scripts/log-bench/run.mjs browser --repeat 3 --out <私有目录>/browser.json   # 退出码 1：探针项按 #463 记为失败
git checkout -- packages/web/public/sw.js   # Web 构建会改写 sw.js，跑完还原
```

无头、静音、全新非持久化浏览器上下文、临时回环端口；结束后关闭浏览器与端口并核对释放。没有构建产物或没有系统 Chrome 时，该阶段**报告为跳过并给出原因**（退出码 3），不算通过。`--log` / `--probe-log` 也接受 `.wpilog` 文件路径，按产品的容错解析器读取（不可信输入）。

分两部分，分别进报告：

- **主流程**（`--log`，默认 `match-7m-50hz`：7 MB，自动时段 751 样本）：预热一轮并等 3D 场地画布分块加载后，重复 `--repeat` 轮 drop → 单选框出现（inspect 往返）→ 点导入 → toast（extract 往返），每轮之后读 worker 目标、强制 GC 后的堆与 DOM 计数；再分别做「读取中取消」「提取中取消」各 `ceil(repeat/2)` 次，取消后立刻重试同一日志。提取中取消是在页面内同一个任务链里「点导入 → 一看到提取 worker 被构造就点关闭」，所以取消落在几十毫秒的提取窗口内；若某次提取在点击前就完成，记为 `finished-before-cancel` 并再试一次。主流程期间页面一旦出现未捕获异常，所有等待立即以该异常中止，不会空等到超时。
- **导入规模探针**（`--probe-log`，默认 `match-7m`：1501 样本；`--no-probe` 关闭）：在主流程之后导入，记录 toast 之后是否出现未捕获异常、`#root` 是否清空、刷新后是否恢复（会话自动保存会恢复这条路线）。在 #463 修复前，探针会让 `status.failed` 多出 `browser.import.large-sample` 一项、命令退出码为 1；只想要测量值时加 `--no-probe`。

测量上的两个坑（都已处理）：每次导入的 toast 文案相同，下一轮 drop 前必须等上一条 toast 消失，否则「已导入」的等待会命中旧 toast；`terminate()` 调用后浏览器要再过一会儿才撤掉 worker 目标，所以取消后轮询到目标数归零并记录耗时，而不是只看取消瞬间。

### 写出合成日志（手工验证 / 浏览器 / 任务 09 复用）

```sh
node scripts/log-bench/run.mjs synth --out <dir> --set tiny|field|bench
```

写出 `<name>.wpilog` 与 `manifest.json`（参数、字节数、SHA-256、位姿源与单位、自动时段、每时段期望样本数、异常计划）。

## 合成生成器（synth.ts）

**格式事实**（与 `packages/core/test/wpilog.test.ts`、`wpilog-reliability-fixture.ts` 同一公开格式，按 WPILib DataLog File Format 1.0 逐字节写出）：

- 容器头：`WPILOG` + 版本 `0x0100` + u32 扩展头长度 + 扩展头；记录头为一个位域字节（entry ID 长度、payload 长度、时间戳长度）后接小端整数；时间戳为整数微秒。
- Schema：`NT:/.schema/struct:Pose2d`（`Translation2d translation;Rotation2d rotation`）、`Translation2d`（`double x;double y`）、`Rotation2d`（`double value`）、`ControlWord`（`uint64 opModeHash:56;enum{…} uint64 robotMode:2;bool enabled:1;…`）、`SwerveModuleState`（`double speed;Rotation2d angle`，可解码但无 x/y，不是位姿候选）。
- 自动时段：`NT:/DriverStation/ControlWord`（`struct:ControlWord`），mode @56、enabled @58。
- 位姿：`NT:/Drivetrain/Pose`（`struct:Pose2d`，或 `double[]` 数值数组 + 元数据 `{"unit":…}`）；诱饵 `NT:/Drive/TargetPose`（20 Hz）。

**确定性**：同一参数与种子产出逐字节相同的文件（无时钟、无 `Math.random`）。`log-scale-synthetic.test.ts` 钉住了 BASE 预设的 SHA-256（`dde08189…90805`，44 134 字节）——生成器漂移会先让测试变红。

**运动模型**：`line`（x = 1 + 0.5·τ，y = 2，航向 0，闭式）或 `curve`（场内有界利萨如曲线，|v| ≤ 约 1.6 m/s）。`τ` 为运动时钟：静止段内冻结，恢复后从冻结位姿继续，所以不会产生假的跳变。

**异常与期望**（全部有闭式期望，见测试）：

| 参数 | 写入什么 | 读取端必须怎样 |
| --- | --- | --- |
| `duplicateCount` | 同一时间戳写两次，第一次 x 偏 +0.3 m | 保留后写（更正），样本数不变 |
| `outOfOrderCount` | 第 i 条记录延后 3 个位置写出 | 按时间排序，不按文件顺序 |
| `autoSpans` 多段 | 多个 enabled+autonomous 窗口 | 时段分开；每段 t=0 为该段起点 |
| `stationary` | 机器人静止但持续记录 | 无缺口，速度为 0，时间照常流逝 |
| `silentHolds` | 机器人已静止、记录器静默 | 折叠为保持，不判缺口 |
| `dropouts` | 机器人运动中无记录 | 标为 gap，保持位姿，不插值 |
| `resets` | 位姿瞬移（+3.0 m、−1.5 m、+π/2） | 标为 jump，不当成运动 |
| `withHeading: false` | 数值数组只有 x/y | `hasHeading=false`，航向 0 并给出警告 |
| `lengthUnit/headingUnit` | cm/deg（数值数组） | `unitHint`、`outOfFieldRange`、精确换算 |
| `truncateBytes` | 截掉文件尾 | 「truncated tail」警告，之前数据完整 |
| `corrupt: 'timestamp'` | 流中间一条不可能的时间戳 | 在该字节停止，给偏移，之前数据完整 |
| `corrupt: 'payload-length'` | 最后一条记录 payload 长度超界 | 读作截断尾 |
| `corrupt: 'magic'` | 破坏容器签名 | 抛出明确的 `ParseError` |

**预设**：`tiny`（15 s / 100 Hz / 8 条遥测，约 0.1 MB）、`match-2m`（150 s / 100 Hz / 40 条遥测，1.7 MB）、`match-7m`（120 条，7.5 MB）、`match-7m-50hz`（同上但位姿 50 Hz，751 样本；浏览器阶段默认）、`match-60m`（400 条 50 Hz，59 MB）、`match-190m`（160 s / 250 Hz 位姿 / 600 条遥测 100 Hz，191 MB）；`entrySweep` 三档同量级字节（约 5 MB：`sweep-4struct` / `sweep-32struct` / `sweep-128struct`）不同 struct 遥测条目数（`telemetryEntries` 16 / 128 / 512，其中 `struct:SwerveModuleState` 遥测条目各为 4 / 32 / 128，加上控制字与位姿/诱饵 struct 条目后 `inspect` 预筛的 struct 探测对象为 7 / 35 / 131 个），用于隔离逐条目成本。

## 阶段定义与测量方法

| 阶段 | 测什么 | 报告字段 |
| --- | --- | --- |
| 容器扫描 | `catalogWpilog`（一次全文件扫描建目录） | `presets[].stages.containerScanMs` |
| 候选识别 + 自动时段 | `inspectWpilog` 减容器扫描（**派生**：两项实测之差） | `candidateAndIntervalsMs`（`derived: true`） |
| 位姿提取 | `extractWpilogTrajectory`（首个非目标候选 × 第一个自动时段） | `poseExtractMs` |
| 一次完整导入 | inspect + extract（**派生**：两项实测之和） | `fullImportMs` |
| worker 往返 | 新建 worker → 投递 → 回包（与 `worker.ts` 同协议；启动与作业分开计） | `workerRoundTrip` |
| 取消与重试 | 在检查进行到 5% / 30% / 60% 时 terminate，量结算与退出耗时，再立刻重试 | `cancelRetry` |
| 连续重复导入 | 每轮 inspect + extract 两个 worker，终止并等 exit 后 gc 取样 | `repeatedImport` |
| 浏览器 | 真实界面：drop → 单选框出现 → 点击导入 → toast；取消两种时机；末尾一次导入规模探针 | `browser` |

- 每项先预热 `warmup` 次，再计 `repeat` 次；每次运行前 `gc`；计时 `performance.now()`；报告中位数、最小、最大、p25、p75 与全部样本。**机器耗时不作固定 CI 门限**（报告同时记录 `environment.loadavg1mBefore/After` 与 `coreDistBuiltAt` 供核对运行环境）。
- `derived: true` 的字段是实测值的加减；`ratioInspectOverScan` 是 `inspect.medianMs / containerScan.medianMs` 的计时比值，也不直接等于扫描次数。
- **扫描次数分实测与估算两列，严禁把模型当实测**：
  - `scanObservation`（以及每项里的 `scanObservation.scanCount`）是**真实测量值**：在计时循环之外，重置 `container.ts` 内 `scanWpilogRecords` 的调用计数器，在 `measureWpilogScanOffsets` 作用域里运行一次未计时的 `core.inspectWpilog`，读出实际调用次数 `scanCount`、`fromOffsets` 与 `allFromFirstRecordOffset`（所有扫描都从 `firstRecordOffset` 起跑，说明每次都是完整记录流扫描，而非局部跳转读取）。`scanWpilogRecords` 本身没有中途提前返回接口（除容器正常的 EOF / 截断 / 坏时间戳停止外），所以在非损坏日志上每次调用就是一遍全文件扫描。
  - `container.ts` 的计数器默认只累加一个模块整数、不记录偏移数组（正常应用运行不增长内存）；偏移列表只在 `measureWpilogScanOffsets` 的 `try/finally` 作用域内记录并在退出时恢复。这两个函数只从内部模块 `dist/parsers/wpilog/container.js` 导出，不加入 `@pathblender/core` 包入口，公开 API 与 worker 协议不变。
  - `modelScanCount` 只是对当前代码结构的粗估算（目录 1 次 + 有 schema 时 1 次 + 非空目录 1 次共享扫描，合计通常 3 次），**不是测量值**。修 #462 前模型公式是「每 struct/proto/位姿命名条目各 +1」，修后在旧公式未更新时它仍输出 `10/38/134`，而实测已是 `3/3/3`——这正是模型估算不能替代实测计数的原因。
- 内存观察：每项 `benchPreset` 另给 `memoryAfterBenchMB`（计时与扫描计数完成后 `gc` 一次的 `heapUsedMB` / `rssMB` / `externalMB` / `arrayBuffersMB` 快照）；`workerRoundTrip.workerMemory`（worker 作业后、GC 前的快照）与 `repeatedImport`（每轮 worker 退出并 `gc` 后的 `heapUsedMB` / `rssMB` 序列与极差）保持原有口径。
- `verified`（`verifyPreset`）核对容器读完、警告为空、候选数与首选非目标候选、自动时段、逐样本 `t/x/y/heading`（1e-9 容差）与缺口数，并核对 #454 不变量（全部 `vx/vy/omega` 有限且非 `-0`，末段非缺口时末样本等于后向差分），返回 `lastSampleVx` 供查看。
- 未实际测到的量不估填：`skipped` 带原因；浏览器内存只在 `browser` 阶段读（CDP 强制 GC 后），Node 阶段只有 worker 的作业后快照与 `benchPreset` 收尾快照。

## 报告结构（`schema: pathblender.log-bench/1`）

顶层：`task`、`command`、`generatedAt`、`git{branch,head}`、`environment{node,v8,platform,cpuModel,logicalCores,totalMemBytes,loadavg1mBefore/After,coreVersion,coreDistBuiltAt,exposedGc,timer}`，然后按命令：`categories`/`realSamples`/`synthetic`（inventory）、`bench{profile,warmup,repeat,method,presets,entrySweep,workerRoundTrip,cancelRetry,repeatedImport,status}`、`browser{…}`、`compat{declaredLocations,discovery,directories,fixedFixtures,files[],negativeControls[],desktopHootEndToEnd,status}`（`task: task:r3-log-compat-verify`，其余命令仍为 `task:p2-log-scale`）。

`status` 分四类，逐类带定位依据：`executed`（真实执行，指向证明字段）、`skipped`（带原因）、`failed`（类名 + 细节，命令退出码 1）、`unverified`（边界）。`bench.status` 另附 `resolvedDefects`（本分支已修复并纳入验证的 #454/#462 及证据位置）与 `scopeNotes`（#463 归属与阶段边界说明），`knownDefects` 在 Node `bench` 阶段为空数组；`browser` 阶段的 `knownDefects` 仍按探针实测结果填写。真实样本的 `status` 枚举：`parsed` / `missing` / `hash-mismatch` / `parse-failed` / `read-failed`；缺件标缺失，**存在但解析失败记为错误**而不是跳过。

## 供任务 09 复用的输入（不依赖本分支）

- 生成方法：`node scripts/log-bench/run.mjs synth --out <dir> --set field` 产出三队日志 `team-a.wpilog`（100 Hz，含一次定位重置）、`team-b.wpilog`（50 Hz，两个自动时段、一段缺帧、一段静止）、`team-c.wpilog`（200 Hz，cm/deg 数值数组位姿，含静默保持、重复时间戳、乱序）与 `manifest.json`。
- 09 若不引入本分支：按上文「格式事实」用 beta 上已有的 writer（`packages/core/test/wpilog.test.ts` 的写法）自行生成等价日志，参数与期望以 `manifest.json` 的字段为准（`options`、`autoWindowsS`、`expectedSamplesPerWindow`、`anomalyPlan`、`pose`）。验收比的是样本数、时段与缺口数，不是字节哈希。

## 真实赛场验证仍需索取的最少材料

1. **3 份真实比赛 `.wpilog`**（WPILib DS 日志，10–15 MB；`samples/wpilog/README.md` 列出的三份，或队伍自有的带位姿源与自动时段的日志）→ 放到 `WPILog_FIXTURE_DIR`。有了它们，`inventory`、`compat` 与 `wpilog.test.ts` 的大样本检查自动从「跳过」变为「执行」。
2. **一份真实 owlet 转换产物 `.hoot.wpilog`**（最好含位姿）→ `HOOT_SAMPLE_DIR`。
3. **一份原始 `.hoot`**（compliancy ≥ 6）并由**用户本人**在桌面 App 内同意 owlet EULA——只有这样才能做桌面端到端；转换产物的解析成功不能替代。放入 `HOOT_SAMPLE_DIR` 后 `compat` 会先给出只读头部判定。
4. 上述材料的来源与许可说明（能否入库，或仅本地使用）。

## 缺陷修复状态（#454 / #462 在本分支修复；#463 归任务 17）

- **#454（本分支已修复）**：WPILOG 轨迹最后一个样本速度恒为 0。根因：`buildSamples` 末样本（以及缺口边缘回退分支）把 `side = i - 1` 传给 `oneSidedVelocity`，内部算 `dt = samples[side].t - samples[i].t < 0` 后被 `dt <= 1e-9` 直接返回；若单纯放宽 `dt` 符号又会在缺口边缘回退到 `i - 1` 时跨缺口/跨定位重置差分。修法：单侧差分用对称割线斜率 `(b - a) / (b.t - a.t)` 与 `|dt| > 1e-9` 守卫（结果与先后参数顺序无关，时间正向物理量不变）并归一化 `-0` 为 `0`；邻居选择要求 `|i - j| = 1` 且两段索引之间不是 `nextGapKind` 标记的缺口/跳变（末样本 `i = N-1` 取 `i - 1`），无有效邻居时保持 `0`。`log-scale-synthetic.test.ts` 的 `it.todo` 已改成 `it`（250 Hz、0.5 m/s 直线末样本 `vx ≈ 0.5`），`wpilog.test.ts`（`wpilog velocity hygiene (#454)`）与 `log-scale-regression.test.ts` 覆盖 x/y/omega、±π 双向跨绕、真实静止、首尾两点/单点、重复时间戳、缺口/跳变与无邻居孤立点；`run.mjs` 的 `bench.status` 已把 #454 从 `unverified` / `knownDefects` 移入 `resolvedDefects` 并加进 `verified` 不变量。
- **#462（本分支已修复）**：`inspectWpilog` 原来对每个 struct / proto / 位姿命名的数值条目各跑一次 `probeEntry` 全文件扫描（收满 96 条预览仍扫到底），自动时段 `collectSamples` 又对各信号各跑一次全文件扫描。修法：`catalogWpilog`（1 遍）与 `collectSchemas`（0 或 1 遍）之后，把全部预筛候选探测与自动信号序列收集挂到同一个 `sinks` 表，用一次共享 `scanWpilogRecords` 完成（`inspectWpilog` 全文件扫描总数 ≤ 3，与候选数无关；公开 `detectAutoIntervals` 也改为单次共享扫描、签名与返回值不变）。原语义逐项保留：
  - `PREVIEW_LIMIT = 96` 不变：每条目取**扫描顺序上前 96 个成功解码的位姿**（收满 96 后不再解码该条目，但仍扫到底部以免漏掉后到的候选），按 `timestampUs` 稳定排序后取首 / 中（`floor(n/2)`）/ 末 3 个预览点；`decodedCount` 为这 96 上限内的成功解码数（外部只看是否为 0）。
  - `payloadBytes` 首值锁存（`payloadBytes === 0` 时持续取当前记录长度，直到遇到非零长度）、`elementCount` 计算与后处理过滤（数值数组仅 2/3 元素、长度整除检查等）、`hasHeading` / `outOfFieldRange` 只看 3 个预览点、名称/类型/单位元数据（含 SetMetadata 后值）/顺序/`likelyTarget`/`score` 排序与 `catalog.entries` 原顺序全部不变。
  - 自动时段信号**不套 96 上限**（区间结束时间依赖信号序列末尾），保留完整解码步进序列并按时间戳排序，优先级、空序列回退、同刻 `<=` 合并顺序、`recordCount = 0` 条目跳过均与原逻辑一致；截断与坏时间戳诊断仍由 `catalogWpilog` 的 `scan` 结果产生。
  - 不减少候选、不降低预览采样、不缓存整份日志字节或全量位姿记录：每个候选最多缓存 96 个小预览位姿对象，信号桶只存已知 DS 信号名对应的解码步进值。
  - 证据字段：`entrySweep[].scanObservation` 实测三档全文件扫描次数由修前 `10 / 38 / 134` 变为修后 `3 / 3 / 3`（输入三档字节数与 SHA-256 修前修后一致）；`wpilog.test.ts` 的 `wpilog shared inspect scan (#462)` 用计数器断言 1 / 4 / 16 / 64 组候选与 struct/proto/数组条目下扫描次数恒定（≤ 3）且候选项不漏，并用逐条目 Oracle 对照预览/单位/顺序/后处理细节。
- **#463（未在本分支修复，任务 17 独占 Web 渲染与探针）**：3D 贴地轨迹合并每段顶点时大数组展开抛 `RangeError` 导致白屏、刷新后仍白屏。任务 17（`fix/r1-trail-buffer`）负责 `ground-trail3d.ts` 与 `log-scale-trail.test.ts`；本分支**未修改** `ground-trail3d.ts`、`log-scale-trail.test.ts`、`browser.mjs` 或浏览器探针的通过条件，也不预判任务 17 已修好。本分支当前实测基线：
  - `npx vitest run --root packages/web test/log-scale-trail.test.ts`：退出码 0，`1 passed | 1 todo`（1501 样本项仍是 `it.todo`）。
  - 在本分支（无任务 17 分支代码）构建 Core 与 Web 后执行 `node scripts/log-bench/run.mjs browser --repeat 1`：**退出码 1**；751 样本主流程导入（inspect 往返 83 ms、extract 往返 124 ms）与 4 次取消/重试（读取中 2 次、提取中 2 次，重试全部导入成功）全部通过，`portReleased: true`、结束时 worker `live: 0`；1501 样本导入规模探针在导入后 83 ms 出现未捕获 `RangeError: Maximum call stack size exceeded`，`#root` 清空、刷新后约 12 s 观察窗内 `rootChildren` 一直为 0（`recovered: false`），`status.failed` 仅 `browser.import.large-sample` 一项，`knownDefects` 列 #463。#463 修好后的探针通过与否须以合入任务 17 代码后的实际运行结果为准。

## 隐私、许可与仓库卫生

- 大文件、机器相关耗时与明细只进私有证据目录（本仓库 `engineering-log/`，已被 `.gitignore` 排除）；本目录只提交源码与本说明。
- 不得把真实队伍日志、个人路径、环境变量的值写进仓库或报告；`inventory` 对环境变量只记「已设置 / 未设置」。
- 一切外部文件都是不可信输入：基准只把它们交给产品的容错解析器，不执行、不加载其中任何内容。
