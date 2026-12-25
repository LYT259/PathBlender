# 规划轨迹 vs 实跑日志对照（第一阶段 07 非 UI 核心）交接文档

模块位置：`packages/core/src/compare/plan-vs-log.ts`（同时经 `packages/core/src/compare/index.ts` 与根桶 `packages/core/src/index.ts` 纯加法导出）。
测试：`packages/core/test/plan-vs-log.test.ts`。

本模块为纯函数、零 DOM、零 IO、零 WPILOG 容器/Worker 耦合：输入是两个标准 `Trajectory`（一条规划、一条日志），输出是可直接给界面展示、画曲线和跳转播放头的结构化结果。**不修改任何输入对象或数组**，不新增机器人、不参与碰撞检测，不解析日志文件。

---

## 1. 基本单位、坐标系与时钟口径

- **单位**：长度米（m）、时间秒（s）、角度弧度（rad）、速度 m/s。界面显示角度制时自行 `rad * 180 / Math.PI`。
- **坐标系**：沿用 `Trajectory` 模型约定——所有 `samples` 已是 WPILib 蓝方原点世界坐标系（米、弧度）。即使输入 `Trajectory.alliance === 'red'`，也**不会二次翻转**；红方归一化由导入层完成。
- **轨迹时钟**：`tPlan` 是规划 `Trajectory.samples[].t` 所在时钟，`tLog` 是日志 `Trajectory.samples[].t` 所在时钟（08 WPILOG 提取已把自动阶段起点归零，`tLog = 0` 对应自动开始）。
- **时间偏移 `logTimeOffsetS`**（手动 `options.logTimeOffsetS` 或自动对齐后的生效值，见输出 `result.logTimeOffsetS`）：
  - 投影关系：`tPlan = tLog + logTimeOffsetS`（把日志曲线沿计划时间轴平移）。
  - 采样关系：比较计划时刻 `t` 时，在日志本地时刻 **`tLog = t - logTimeOffsetS`** 采样。
  - 直观含义：`logTimeOffsetS = +0.4` 表示把日志曲线沿计划时间轴**向右（更晚）推 0.4 s**，原本 `tLog = 0` 的日志点对齐到 `tPlan = 0.4`。
  - **默认 `0`，不自动按首帧运动对齐**。`autoAlignTime` 默认 `false`，因此真实起步等待、计划延迟和提前量默认全部保留（符合「不以第一帧运动强行对齐」口径）。
- **时长字段与差值**：
  - `plannedDurationS` = 规划预览时长（取有限非负的 `plan.durationS` 清洗值，非有限时回退最后样本 `t`）。
  - `actualDurationS` = 日志轨迹时长（取有限非负的 `log.durationS` 清洗值，含缺口跨度）。
  - `durationDeltaS = actualDurationS - plannedDurationS`（正数表示日志时长远大于/长于规划预览；含未知 named 命令、调度差异与起步差异，**不等于纯路径跟踪滞后**）。

---

## 2. 消费 06 契约（规划时间与命令语义）

读取顺序：`plan.editable?.kind === 'pathplanner-auto'` 时取 `plan.editable.auto.timing`；并读取 `plan.timingSource`。

| 输出字段 | 来源与回退 | 说明 |
| --- | --- | --- |
| `plannedDurationS` | `plan.durationS`（有限非负清洗） | 预览时间轴末尾，不是实测总时长 |
| `plannedPathS` | `timing.plannedPathS`；`timing` 缺失或值非法时为 `null` | 已生成路径段时长之和（含近似组内路径），**不是实测** |
| `declaredWaitS` | `timing.declaredWaitS`；`timing` 缺失或值非法时为 `null` | 文件声明的合法等待之和；race/deadline 真实可能提前中断，不能直接当实测等待总量 |
| `isFullyResolved` | `timing.isFullyResolved`；`timing` 缺失为 `null` | `true` 也只表示命令树由合法路径/有限非负等待/串行或无操作组构成，**不代表真车按此时间运行** |
| `timingSource` | 原样透传 `plan.timingSource`（可能为 `undefined`） | `'default-config' \| 'partial-config' \| 'full-config' \| 'logged' \| undefined` |
| `unknownNamedCommands` | `timing.unknownNamedCommands` 字符串副本；否则 `[]` | 未知耗时的命名命令名（如 `['print hello']`），其真实耗时不包含在预览时长里 |
| `approximatedGroups` | `timing.approximatedGroups` 元素浅拷贝数组；否则 `[]` | 串行近似的并发/竞态/deadline 组（`type/pathCount/hasUnknownDuration/empty`） |

**caveats 触发规则**（同时写入机器可读 `caveatCodes` 与人读 `caveats`）：

- `timing` 缺失（`undefined`，如 `parseAutoStructure` 初始结果、未重算的手工 `ParsedAuto`、普通 `.path` 轨迹）→ `plannedPathS = null`、`declaredWaitS = null`、`isFullyResolved = null`（**不把未知写成 0 或 true**），发出 `'timing-summary-unavailable'`。
- `timingSource !== 'full-config'`（含 `default-config`、`partial-config`、`undefined`、`logged`）→ 发出 `'timing-source-not-full-config'`，明确预览时长不可当实车预期时长。
- `unknownNamedCommands.length > 0` → `'unknown-named-commands'`（caveat 文本中直接包含命令名）。
- `approximatedGroups.length > 0` → `'approximated-groups'`（文本包含组类型列表）。
- `isFullyResolved === false` → `'auto-timing-not-fully-resolved'`（文本明确 `isFullyResolved === false` 且不可当实车预期）。
- `timing.unsupportedCommandTypes` 非空 → `'unsupported-command-types'`；`timing.missingPathNames` 非空 → `'missing-path-references'`。
- **始终发出 `'preview-not-robot-expected'`**：即便 `timingSource === 'full-config'` 且 `isFullyResolved === true`，规划时长仍是模型预览而非真车实测保证；`full-config` 只表示生成所需动力学参数来自 profile。

---

## 3. 消费 08 契约（WPILOG 日志轨迹的缺口、航向与目标位姿警告）

输入只需日志 `Trajectory` 的 `samples`、`durationS`、`gaps`、`warnings`（通常 `source === 'wpilog'`、`timingSource === 'logged'`），**不需要也不接触 WPILOG bytes、inspection、worker 请求 ID**。合成样例可用 `packages/core/test/wpilog-reliability-fixture.ts` 的 `buildWpilogReliabilityFixture()` 经 `inspectWpilog` + `extractWpilogTrajectory` 生成。

### 3.1 排除 `gaps[]`（`gap` / `jump`）

- `log.gaps[]` 中每条 `{ startT, endT, kind }` 是日志时钟上的无覆盖区间。映射到计划时钟为 `[startT + offsetS, endT + offsetS]`（与 `[startT, endT)` 半开语义一致；端点本身是真实样本）。
- **gap / jump 不计入误差**：
  - 先把几何时间重叠窗减去所有日志缺口区间（同时对防御性存在的 `plan.gaps` 一并排除），得到若干互不相交的有效非缺口子窗 `validWindows`。
  - 逐点序列 `series` 只在这些子窗内取值；采样器遇到跨越缺口内部的开区间括号时只取就近端点样本，**绝不跨缺口线性插值，也不用 `sampleTrajectory` 的首末/缺口保持值伪造比较覆盖**。
- **缺口与覆盖率单独报告**（`coverage` 与 `gaps`）：
  - `gaps.gapCount`：`log.gaps` 原始条数；`gapKindCount` / `jumpCount`：其中 `kind === 'gap'` / `'jump'` 的条数。
  - `gaps.totalGapDurationS`：日志缺口在日志时钟上的并集总时长（重叠区间合并，不重复累计；非法/倒置/非有限区间不计入长度）。
  - `gaps.overlapGapCount`：与几何重叠窗相交且交集长度大于 `1e-9 s` 的日志缺口条数。
  - `coverage.overlapDurationS`：扣缺口前的几何时间重叠时长（`max(0, ovEnd - ovStart)`，秒）。
  - `coverage.validDurationS`：各有效非缺口子窗长度之和（秒）。
  - `coverage.excludedGapDurationS`（= `gaps.excludedDurationS`）：`overlapDurationS - validDurationS`（重叠窗内被排除/未覆盖的时长，夹在 `[0, overlapDurationS]`，三者恒满足 `valid + excluded = overlap` 且全部有限）。
  - `coverage.coverageRatio` = `plannedDurationS > 1e-9 ? clamp01(validDurationS / plannedDurationS) : 0`（有效覆盖率：有效非缺口实跑数据占规划预览时长的比例）。
  - `coverage.overlapCoverageRatio` = `overlapDurationS > 1e-9 ? clamp01(validDurationS / overlapDurationS) : 0`（重叠窗内非缺口占比；全缺口或无重叠时为 `0`）。
  - 排除量大于 `1e-6 s` 时发出 `'gaps-excluded'` caveat。

### 3.2 不用首末保持伪造覆盖

几何时间重叠窗为 `[max(planFirstSampleT, logFirstSampleT + offsetS), min(planLastSampleT, logLastSampleT + offsetS)]`。
因此日志样本起点之前（如 08 警告 `first ... s of the interval have no pose coverage` 的时段）或末样本之后**不会产生任何比较点**；`series` 中的 `planTimeS` 严格落在双方实际样本时间跨度交集内。两条时间轴仅在单个时刻端点相接（`ovEnd - ovStart <= 1e-9 s`）视为 `'no-overlap'`。

### 3.3 缺航向不造假

满足任一条件即判定 `result.headingMissing === true`：
- `log.warnings` 中有包含 `'heading missing'`（大小写不敏感）的警告——与 08 `extract.ts` 产出的 `'heading missing in some or all records — rendered as 0 until the first heading sample'` 精确对应；
- 日志原始样本 `heading` 出现非有限值，或规划原始样本 `heading` 出现非有限值。

后果（严格执行「置 null 不造假」）：
- `result.headingError === null`；
- 所有 `result.series[i].headingErrorRad === null`（即使内部样本里留有回退的 `heading` 数值也不用于误差）；
- `result.startEnd.start.headingDiffRad` 与 `end.headingDiffRad` 也为 `null`（`startEnd` 对象本身存在时）；
- 发出 `'heading-missing'` caveat；位置误差、速度差等其余指标照常计算。
- 部分记录缺航向的警告同样保守地把整段航向误差置 `null`（因为无法分辨哪些样本的 0 是真实测量、哪些是显示回退）。`positionError.maxPoint.logPose.heading` 仅是轨迹样本自身的数值（可能为日志回退值），调用方须结合 `headingMissing` 解读。

### 3.4 透传 `likelyTarget` 警告

- `result.logWarnings`：日志 `warnings` 的完整字符串副本（不与原数组共享引用）。
- `result.likelyTargetWarnings`：逐字透传命中的原始警告字符串。命中判定：包含 `'target/desired pose'`，或大小写不敏感包含 `'likelyTarget'` / `'likely target'` / `'suggests a target'`。真实提取器产出的原串为 `'entry name suggests a target/desired pose, not the measured robot pose'`。
- `result.likelyTarget`：是否有命中（布尔）。
- 命中时发出 `'likely-target-pose'` caveat，提示当前对照的可能是期望/目标位姿而非实测底盘位姿；**不静默丢弃或改写原警告**。

---

## 4. 误差指标、时间对齐与逐点序列口径

### 4.1 位置误差 `positionError`

在有效非缺口子窗 `[a, b]` 内取 `N = max(1, ceil((b - a) / effectiveStepS))` 个等分区间、共 `N + 1` 个网格点（含精确端点 `a` 与 `b`，步宽 `h = (b - a) / N`），位置误差为二维欧氏距离 `hypot(logX - planX, logY - planY)`。

- `meanM`：时间加权均值，权重为梯形权重（每子窗端点权重 `h/2`，内部点权重 `h`，全部子窗权重之和 = `validDurationS`）。
- `rmsM`：同一时间权重的均方根 `sqrt(Σ wᵢ eᵢ² / Σ wᵢ)`（内部用缩放平方和算法防溢出，**与 `stepS` 加密基本无关**，明确的时间权重而非简单点数平均）。
- `p95M`：完整评估网格点的最近秩 95 百分位——升序排列 `n` 个点后取第 `min(n, max(1, ceil(0.95*n)))` 小值（不按权重插值）。
- `maxM`：完整评估网格点的最大位置误差。
- `maxPoint`：`{ errorM, planTimeS, logTimeS, planPose: {x,y,heading}, logPose: {x,y,heading} }`，给出峰值在计划时钟的时刻（供时间轴跳转）和对应日志时刻及双方位姿；无有效比较点时为 `null`。
- 不使用「最近空间点」猜时间（回环或重复经过同一点时仍严格按 `tLog = tPlan - offsetS` 对齐）。
- `maxSeriesPoints` 抽稀只影响 `series`，**`positionError` 的 mean/rms/p95/max/maxPoint 始终在完整网格上计算**。

### 4.2 航向误差 `headingError`（`headingError === null` 时不可用）

- 单点有符号角差：`wrapAngle(logHeading - planHeading)`（`wrapAngle` 值域 `(-π, π]`，正数表示日志航向相对规划逆时针偏转）。例如计划 `+179°`、日志 `-179°` 时误差为 `+2°`（`2 * π / 180` rad），不是 `-358°`。
- 字段：`meanAbsRad`（时间加权平均绝对角误差）、`rmsRad`（时间加权 RMS）、`p95AbsRad`（最近秩 95 百分位）、`maxAbsRad`、`meanSignedRad`（圆周均值 `atan2(Σ w sin Δθ, Σ w cos Δθ)`，避免跨 ±π 算术平均失真）、`maxPoint: { errorRad, absErrorRad, planTimeS, logTimeS, planHeadingRad, logHeadingRad } | null`（按 `absErrorRad` 最大取点，首个最大值优先）。
- 单位全部为 **rad**；无有效比较点时也返回 `null`。

### 4.3 速度差 `velocityError`

- 单点速度差模 `velocityDiffMps = hypot(vxLog - vxPlan, vyLog - vyPlan)`（世界系速度矢量差大小，m/s）；同时给标量速率差 `speedDeltaMps = hypot(vxLog, vyLog) - hypot(vxPlan, vyPlan)`（m/s）。
- 任一 `vx/vy` 非有限（原始样本脏数据）时该点速度差为 `null` 且不参与速度统计；若所有比较点都无有效速度，`velocityError` 各字段全为 `null`（不伪造 0 速度差）。
- 字段：`meanDiffMps`、`rmsDiffMps`（时间加权）、`maxDiffMps`、`meanSpeedDeltaMps`（时间加权平均标量速率差，可能为负）、`maxPoint: { diffMps, speedDeltaMps, planTimeS, logTimeS, planSpeedMps, logSpeedMps } | null`。

### 4.4 起终点差 `startEnd`

- `start` / `end` 分别用**双方各自本地时钟的首样本 / 末样本位姿**做空间比较（`planPose`、`logPose`、`planTimeS`、`logTimeS`、`dxM = log.x - plan.x`、`dyM = log.y - plan.y`、`distanceM`、`headingDiffRad`）。
- 它回答「起点放在哪差多少 / 最后停在哪差多少」，**与时间偏移无关**；即使时间轴 `no-overlap` 或 `all-gap` 导致时序指标为 `null`，只要双方都有样本 `startEnd` 仍给出有限的端点差；任一方无样本则对应项为 `null`。
- 缺航向时 `headingDiffRad` 为 `null`。

### 4.5 轻量逐点序列 `series`

每个元素 10 个扁平字段：

```ts
interface PlanVsLogSeriesPoint {
  planTimeS: number;            // 计划时钟时刻 s（用于跳转/画横轴）
  logTimeS: number;             // 对应日志时钟时刻 s = planTimeS - logTimeOffsetS
  positionErrorM: number;       // 位置欧氏误差 m
  headingErrorRad: number | null; // 最短有符号角差 rad（log - plan），缺航向为 null
  velocityDiffMps: number | null; // 速度矢量差模 m/s，无有效速度为 null
  planX: number;                // 计划位置 m（便于叠加画轨迹）
  planY: number;
  logX: number;                 // 日志位置 m
  logY: number;
}
```

- 默认最多 `2000` 点（`DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS`），可用 `options.maxSeriesPoints` 调整（最小 `1`）。
- 点数超限时确定性抽稀：保留首点、末点与**最大位置误差点**，使曲线峰值与摘要 `maxPoint` 一致；触发时发出 `'series-thinned'`。
- `coverage.pointCount` 记录**抽稀前**完整网格点数，`coverage.comparedWindowCount` 为实际有比较点的子窗数。

### 4.6 手动与自动时间对齐

- `timeAlignment` 字段：
  - `requestedOffsetS`：清洗后的手动偏移（`logTimeOffsetS` 非有限时按 `0` 处理并发出 `'invalid-offset'`）。
  - `autoAlignEnabled`：是否开启自动对齐。
  - `autoApplied`：本次是否成功应用了自动估计结果。
  - `autoEstimatedOffsetS`：自动搜索得到的偏移估计值（未应用为 `null`）。
  - `appliedOffsetS`：实际用于比较的偏移（恒等于顶层 `result.logTimeOffsetS`）。
  - `searchRadiusS`：自动搜索半径（秒）。
- 自动对齐算法（`autoAlignTime: true` 时）：
  - 在手动偏移为中心的 `[requestedOffsetS - R, requestedOffsetS + R]` 内搜索（`R = maxAutoOffsetS`，默认 `5 s`，`0 <= R` 有限；非法回退默认并发 `'invalid-offset'`）。
  - 粗搜索：最多 `201` 个均匀候选偏移，每个候选在计划时间轴取固定 `64` 个探针时刻（避开缺口），用位置均方误差 MSE 评分；候选有效非缺口重叠须至少达到 `min(planSpanS, logSpanS)` 的 `50%` 且至少有 `8` 个有效探针，防止「极小重叠恰好重合」的假最优。
  - 精搜索：在最佳粗候选左右一个粗步长内做 40 次黄金分割细化，并与粗结果对比取更优者（不会比粗结果更差）。
  - 防退化：静止/完全自重叠平局时偏向离手动偏移更近的候选；若范围内无可行重叠或最终重叠为空，回退到手动偏移并发出 `'auto-align-unavailable'`。
  - 成功后发出 `'auto-align-applied'`（caveat 文本也提示需对照真实起步时刻核对，重复路径段下对齐可能多解）。自动对齐是位置轨迹最佳拟合偏移，**不是唯一时钟真值**，UI 应在结果旁显示生效 `logTimeOffsetS` 并允许用户手动改。

### 4.7 `stepS` 与计算量上限

- `stepS` 默认 `DEFAULT_PLAN_VS_LOG_STEP_S = 0.05`。
- 非有限或 `<= 0`（如 `NaN`、`Infinity`、`0`、`-1`）→ 回退默认 `0.05` 并发出 `'invalid-step'`；输出 `stepS` 始终是有限正数，`requestedStepS` 保留有限原始输入（非有限或缺省为 `null`）。
- 有效子窗总区间数上限为 `100_000`：若 `stepS` 极小导致预估区间数超限，会把有效名义步长放大到 `validDurationS / 100000`，保证极端输入下不会死循环或撑爆内存；此时 `result.stepS` 报告放大后的名义步长。

---

## 5. 退化输入与有限数值保证（零 NaN / Infinity）

任何合法或损坏输入下，**结果对象内所有 `number` 类型字段均满足 `Number.isFinite`**（无 `NaN`/`Infinity`/`-Infinity`）；不可用/不可计算的指标用 `null`（航向按契约 `null`），覆盖率比例夹在 `[0, 1]`。输入样本按 `t` 排序副本处理（相同 `t` 保留最后一条，不改动调用方数组）；`t/x/y` 非有限的样本被丢弃并发出 `'non-finite-samples-dropped'`。

时序比较门禁按以下优先级判定，触发任一条件时：`compared = false`、`series = []`、`coverage.pointCount = 0`、`coverage.comparedWindowCount = 0`、`positionError` 各统计与 `maxPoint` 全 `null`、`headingError = null`、`velocityError` 各统计与 `maxPoint` 全 `null`（`startEnd` 仍按第 4.4 节规则给出空间端点差）：

| 条件（按优先级先后判断） | `caveatCodes` | `coverage` 特征 |
| --- | --- | --- |
| 任一方清洗后样本数 `0` | `'empty-samples'` | `overlapDurationS = 0`、`validDurationS = 0`、`coverageRatio = 0`、`overlapCoverageRatio = 0` |
| 任一方清洗后样本数 `1` | `'single-sample'` | `pointCount = 0`（区间几何字段按实际重叠窗给出，时序误差统计全为 `null`） |
| 任一方样本时间跨度 `<= 1e-9 s` | `'zero-duration'` | `pointCount = 0`（区间几何字段按实际重叠窗给出，时序误差统计全为 `null`） |
| 几何重叠窗长 `<= 1e-9 s`（含端点相接、完全无重叠） | `'no-overlap'` | `overlapDurationS = 0`、`validDurationS = 0`、`coverageRatio = 0`、`overlapCoverageRatio = 0`；caveat 含 `logTimeOffsetS` / `autoAlignTime` 恢复提示 |
| 重叠非空但扣除缺口后有效长 `<= 1e-9 s` | `'all-gap-overlap'` | `validDurationS = 0`、`coverageRatio = 0`、`overlapCoverageRatio = 0` |

`invalid-step`、`invalid-offset`、`gaps-excluded` 等提示性 code 可与上述退化 code 同时出现。

---

## 6. 完整 TypeScript 导出类型

导出函数与常量：

```ts
function comparePlanVsLog(plan: Trajectory, log: Trajectory, options?: PlanVsLogOptions): PlanVsLogResult;

const DEFAULT_PLAN_VS_LOG_STEP_S = 0.05;
const DEFAULT_PLAN_VS_LOG_MAX_SERIES_POINTS = 2000;
const DEFAULT_PLAN_VS_LOG_MAX_AUTO_OFFSET_S = 5;
```

类型定义（与 `packages/core/src/compare/plan-vs-log.ts` 一致）：

```ts
type PlanVsLogCaveatCode =
  | 'empty-samples' | 'single-sample' | 'zero-duration' | 'no-overlap' | 'all-gap-overlap'
  | 'invalid-step' | 'invalid-offset' | 'gaps-excluded' | 'heading-missing' | 'likely-target-pose'
  | 'timing-summary-unavailable' | 'timing-source-not-full-config'
  | 'unknown-named-commands' | 'approximated-groups' | 'auto-timing-not-fully-resolved'
  | 'preview-not-robot-expected' | 'auto-align-applied' | 'auto-align-unavailable'
  | 'series-thinned' | 'non-finite-samples-dropped' | 'unsupported-command-types' | 'missing-path-references';

interface PlanVsLogOptions {
  logTimeOffsetS?: number;
  stepS?: number;
  autoAlignTime?: boolean;
  maxAutoOffsetS?: number;
  maxSeriesPoints?: number;
}

interface PlanVsLogTimeAlignment {
  requestedOffsetS: number;
  autoAlignEnabled: boolean;
  autoApplied: boolean;
  autoEstimatedOffsetS: number | null;
  appliedOffsetS: number;
  searchRadiusS: number;
}

interface PlanVsLogCoverage {
  planSpanS: number;
  logSpanS: number;
  overlapDurationS: number;
  excludedGapDurationS: number;
  validDurationS: number;
  coverageRatio: number;
  overlapCoverageRatio: number;
  comparedWindowCount: number;
  pointCount: number;
}

interface PlanVsLogGapSummary {
  gapCount: number;
  gapKindCount: number;
  jumpCount: number;
  totalGapDurationS: number;
  overlapGapCount: number;
  excludedDurationS: number;
}

interface PlanVsLogPositionExtremum {
  errorM: number;
  planTimeS: number;
  logTimeS: number;
  planPose: Pose2d;
  logPose: Pose2d;
}
interface PlanVsLogPositionError {
  meanM: number | null;
  rmsM: number | null;
  p95M: number | null;
  maxM: number | null;
  maxPoint: PlanVsLogPositionExtremum | null;
}

interface PlanVsLogHeadingExtremum {
  errorRad: number;
  absErrorRad: number;
  planTimeS: number;
  logTimeS: number;
  planHeadingRad: number;
  logHeadingRad: number;
}
interface PlanVsLogHeadingError {
  meanAbsRad: number | null;
  rmsRad: number | null;
  p95AbsRad: number | null;
  maxAbsRad: number | null;
  meanSignedRad: number | null;
  maxPoint: PlanVsLogHeadingExtremum | null;
}

interface PlanVsLogVelocityExtremum {
  diffMps: number;
  speedDeltaMps: number;
  planTimeS: number;
  logTimeS: number;
  planSpeedMps: number;
  logSpeedMps: number;
}
interface PlanVsLogVelocityError {
  meanDiffMps: number | null;
  rmsDiffMps: number | null;
  maxDiffMps: number | null;
  meanSpeedDeltaMps: number | null;
  maxPoint: PlanVsLogVelocityExtremum | null;
}

interface PlanVsLogEndpointDiff {
  planTimeS: number;
  logTimeS: number;
  planPose: Pose2d;
  logPose: Pose2d;
  dxM: number;
  dyM: number;
  distanceM: number;
  headingDiffRad: number | null;
}
interface PlanVsLogStartEndDiff {
  start: PlanVsLogEndpointDiff | null;
  end: PlanVsLogEndpointDiff | null;
}

interface PlanVsLogSeriesPoint {
  planTimeS: number;
  logTimeS: number;
  positionErrorM: number;
  headingErrorRad: number | null;
  velocityDiffMps: number | null;
  planX: number;
  planY: number;
  logX: number;
  logY: number;
}

interface PlanVsLogResult {
  plannedDurationS: number;
  plannedPathS: number | null;
  declaredWaitS: number | null;
  actualDurationS: number;
  durationDeltaS: number;
  isFullyResolved: boolean | null;
  timingSource: TimingSource | undefined;
  unknownNamedCommands: string[];
  approximatedGroups: AutoCommandGroupFinding[];
  caveats: string[];
  caveatCodes: PlanVsLogCaveatCode[];
  logTimeOffsetS: number;
  timeAlignment: PlanVsLogTimeAlignment;
  headingMissing: boolean;
  headingError: PlanVsLogHeadingError | null;
  likelyTarget: boolean;
  likelyTargetWarnings: string[];
  logWarnings: string[];
  positionError: PlanVsLogPositionError;
  velocityError: PlanVsLogVelocityError;
  startEnd: PlanVsLogStartEndDiff;
  coverage: PlanVsLogCoverage;
  gaps: PlanVsLogGapSummary;
  series: PlanVsLogSeriesPoint[];
  stepS: number;
  requestedStepS: number | null;
  compared: boolean;
}
```

以上函数、常量和全部 `PlanVsLog*` 类型均已从 `@pathblender/core`（`packages/core/src/index.ts`）与 `packages/core/src/compare/index.ts` 导出。

---

## 7. `caveatCodes` 对照表（供 UI 做 40 语 i18n 映射）

`caveats` 为英文说明串（与 core 既有 `warnings` 风格一致，可直接作为兜底展示或写入 tooltip）；正式 UI 建议按 `caveatCodes` 映射界面字典键，`caveats` 作为补充详情。

| `caveatCode` | 触发条件 | 中文展示建议（供 UI 参考，非 UI 本轮不写界面字典） |
| --- | --- | --- |
| `preview-not-robot-expected` | 始终存在 | 规划时长为预览估算，不代表真车实际执行时长 |
| `timing-source-not-full-config` | `timingSource !== 'full-config'` | 未使用完整机器人配置（默认/部分/未知来源），预览时长不可作实车预期 |
| `timing-summary-unavailable` | 无可用 `AutoTiming` 或字段缺失 | 缺少自动路径时间分量明细，路径时长与声明等待未知 |
| `unknown-named-commands` | `unknownNamedCommands` 非空 | 含未知耗时的命名命令（名称见列表），预览未计入其耗时 |
| `approximated-groups` | `approximatedGroups` 非空 | 并发/竞态/deadline 组按串行近似预览，与实际调度不同 |
| `auto-timing-not-fully-resolved` | `isFullyResolved === false` | 自动命令树未完全解析，预览时长不完整 |
| `unsupported-command-types` | `unsupportedCommandTypes` 非空 | 存在未建模的命令类型，预览时长未包含 |
| `missing-path-references` | `missingPathNames` 非空 | 引用的路径文件缺失，路径时间分量不完整 |
| `gaps-excluded` | 重叠内排除缺口时长 > `1e-6 s` | 已剔除日志断流/跳变区间，不计入误差 |
| `heading-missing` | 检出缺航向警告或非有限航向 | 日志航向缺测，航向误差不可用（0 rad 仅为回退显示） |
| `likely-target-pose` | 检出目标/期望位姿警告 | 该日志条目可能是目标/期望位姿而非实测位姿，请注意甄别 |
| `invalid-step` | `stepS` 非有限或 `<= 0` | 步长参数非法，已回退默认步长 |
| `invalid-offset` | `logTimeOffsetS` 非有限或 `maxAutoOffsetS` 非法 | 时间偏移参数非法，已按安全值处理 |
| `non-finite-samples-dropped` | 丢弃了非有限 `t/x/y` 样本 | 已忽略部分损坏（非数值）采样点 |
| `empty-samples` | 任一方无可用样本 | 轨迹或日志为空，无法对照 |
| `single-sample` | 任一方仅 1 个样本 | 仅单个采样点，无法形成时间比较窗 |
| `zero-duration` | 任一方时间跨度近零 | 轨迹或日志时间跨度为零，无法比较 |
| `no-overlap` | 无几何重叠时间窗 | 计划与日志在当前时间偏移下无重叠，请调整时间偏移、开启自动对齐并确认属同一辆车同一自动段 |
| `all-gap-overlap` | 重叠窗全部被缺口覆盖 | 重叠时段全部是日志缺口，无可信数据可比较 |
| `auto-align-applied` | 自动对齐成功应用 | 已自动估计时间对齐偏移（请核对实际起步时刻） |
| `auto-align-unavailable` | 自动对齐失败回退手动值 | 自动时间对齐未找到足够重叠，已回退手动偏移 |
| `series-thinned` | `series` 被抽稀 | 逐点曲线已抽稀显示，统计值与峰值基于完整网格计算 |

---

## 8. UI 调用样例（给界面负责方）

红线提醒：
- UI 只消费已导入好的规划 `Trajectory` 与日志 `Trajectory`，**不要在 UI 里重新解析文件或调用 WPILOG 容器接口**。
- 对照是临时视图状态，**不要把参考计划或日志塞进会话 `robots` 参与碰撞检查**（避免同车自撞或多出「第四台机器人」）；退出对照时恢复原有检查集合与回放状态。
- 若工作区有单车起步延迟或会话级 `t` 偏移，跳转播放头时由 UI 负责把 `planTimeS`（`Trajectory` 样本 `t` 时钟）换算到会话时间轴。

```ts
import {
  comparePlanVsLog,
  type PlanVsLogResult,
  type Trajectory,
} from '@pathblender/core';

// planTraj: 用户选定的工作区规划轨迹（如 .auto 或 .path 导入后的 Trajectory）。
// logTraj:  用户已通过既有 WPILOG 导入流程提取出的同车日志轨迹（Trajectory）。
declare const planTraj: Trajectory;
declare const logTraj: Trajectory;

const result: PlanVsLogResult = comparePlanVsLog(planTraj, logTraj, {
  logTimeOffsetS: 0,       // 手动偏移：tPlan = tLog + logTimeOffsetS
  stepS: 0.05,             // 误差曲线评估步长（非法值安全回退 0.05）
  autoAlignTime: false,    // 默认不自动对齐，保留真实起步等待；用户点击「自动对齐」再置 true
  maxAutoOffsetS: 3,       // 自动对齐搜索半径 ±3 s
  maxSeriesPoints: 1500,   // 曲线点数预算
});

// 1) 时长对照卡：null 显示「— / 未知」，不要显示成 0。
const durationRows = {
  plannedPreview: result.plannedDurationS,       // 规划预览时长
  plannedPath: result.plannedPathS,              // 路径生成时长分量（可能 null）
  declaredWait: result.declaredWaitS,            // 声明等待分量（可能 null）
  actualLogged: result.actualDurationS,          // 日志记录时长
  deltaActualMinusPlan: result.durationDeltaS,   // actual - planned
  unknownNamed: result.unknownNamedCommands,     // 如 ['print hello']
};

// 2) 误差指标卡：全部 null 显示「不可用/无可比区间」，航向缺测显示「航向缺测」。
const cards = result.compared
  ? {
      posMeanM: result.positionError.meanM,
      posRmsM: result.positionError.rmsM,
      posP95M: result.positionError.p95M,
      posMaxM: result.positionError.maxM,
      headingMaxDeg: result.headingError ? result.headingError.maxAbsRad! * 180 / Math.PI : null,
      velMaxMps: result.velocityError.maxDiffMps,
      startDiffM: result.startEnd.start?.distanceM ?? null,
      endDiffM: result.startEnd.end?.distanceM ?? null,
      validCoveragePct: result.coverage.coverageRatio * 100,
      excludedGapS: result.gaps.excludedDurationS,
      gapCount: result.gaps.gapCount,
    }
  : null;

// 3) 峰值跳转（播放头跳到最大位置误差对应的计划时刻；会话时钟换算由 UI 处理）。
function jumpToPeak(): number | null {
  return result.positionError.maxPoint?.planTimeS ?? null;
}

// 4) 提示与警告：优先按 caveatCodes 走 i18n，再附原始日志警告。
const codesToTranslate = result.caveatCodes;
const rawLogWarnings = result.logWarnings;
const targetWarnings = result.likelyTargetWarnings; // likelyTarget 为 true 时重点提示
void durationRows; void cards; void codesToTranslate; void rawLogWarnings; void targetWarnings;
void jumpToPeak;
```

---

## 9. 本轮自测与未验证边界

- 已在 Node + Vitest 下覆盖：零误差、不等采样率、回环重复空间点不按最近点猜时间、0.4 m 横向偏移、航向偏置与 `+179°/-179°` 最短角环绕、手动 `logTimeOffsetS` 正负时移与自动对齐（含真实 `Pickup.path` 时移恢复与搜索半径约束）、`samples/pathplanner/reference/` 的 `Example Auto.auto`（named `print hello`、2 s 声明等待、default/partial/full profile、`parseAutoStructure` 的 `timing === undefined`、`.path` 无 `timing`、parallel 近似组）、`buildWpilogReliabilityFixture()` 与真实 `extractWpilogTrajectory` 产出的 gap/jump/缺航向/likelyTarget、梯形时间加权 mean/rms 与最近秩 p95 精确值、峰值定位与抽稀保峰、起终点差、全部退化与对抗非有限输入下的递归零 `NaN/Infinity` 和输入不可变性（含 `Object.freeze`）、红方 `alliance` 不二次翻转。
- 本模块自测仅覆盖 Node/Vitest 纯计算层；真实浏览器界面接线、播放头联动、桌面 WKWebView、真实同车实跑 WPILOG 与官方 `.auto` 配对均未在本轮验证，由后续 UI 接线与 Codex 统一验收完成。
