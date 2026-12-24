# PathPlanner 时间与命令语义核对（第一阶段 06）

## 范围与结论

本说明对应 `task:p1-pathplanner-timing`，基线为 `f3e1f40c2c0c053be4a2addf4581ee73a6150cd5`。目标是让赛场离线使用者区分：

1. 由 `.path` 和机器人配置生成的规划时间；
2. 文件中明确声明的等待；
3. 文件无法提供的 named 命令耗时；
4. 只能作为预览的并发/竞态/deadline 组合。

`Trajectory.durationS` 和 `AutoTiming.previewDurationS` 都是当前预览时间轴的末尾，不是机器人实测结果。`timingSource: 'full-config'` 只说明生成所需动力学参数均来自 profile，不表示命令树已完全解析，也不表示真车按该曲线运行。

ADR-0001 已把并发组串行化和 named 零秒占位列为设计的近似。本轮属于时间说明与保守处理的功能增强：保留数值预览及公开调用，增加结构化摘要、Choreo 表达式等待、空组边界和警告生命周期测试。#431 的会话重开警告由第一阶段 02 处理，本轮不改存储。

## 上游依据与许可

- PathPlanner `v2025.2.7`，MIT：[`CommandUtil.java`](https://github.com/mjansen4857/pathplanner/blob/v2025.2.7/pathplannerlib/src/main/java/com/pathplanner/lib/auto/CommandUtil.java)、[`NamedCommands.java`](https://github.com/mjansen4857/pathplanner/blob/v2025.2.7/pathplannerlib/src/main/java/com/pathplanner/lib/auto/NamedCommands.java)、Python [`auto.py`](https://github.com/mjansen4857/pathplanner/blob/v2025.2.7/pathplannerlib-python/pathplannerlib/auto.py) 和 [`commands.py`](https://github.com/mjansen4857/pathplanner/blob/v2025.2.7/pathplannerlib-python/pathplannerlib/commands.py)。
- WPILib `v2025.3.2`，BSD-3-Clause：[`ParallelCommandGroup`](https://github.com/wpilibsuite/allwpilib/blob/v2025.3.2/wpilibNewCommands/src/main/java/edu/wpi/first/wpilibj2/command/ParallelCommandGroup.java)、[`ParallelRaceGroup`](https://github.com/wpilibsuite/allwpilib/blob/v2025.3.2/wpilibNewCommands/src/main/java/edu/wpi/first/wpilibj2/command/ParallelRaceGroup.java)、[`ParallelDeadlineGroup`](https://github.com/wpilibsuite/allwpilib/blob/v2025.3.2/wpilibNewCommands/src/main/java/edu/wpi/first/wpilibj2/command/ParallelDeadlineGroup.java)。PathPlanner 的构建声明为 WPILib `2025.+`，这里记录实际读取的 WPILib 标签，不把它冒充 PathPlanner 发布时锁定的依赖提交。
- 没有复制上游实现代码；命令分发和完成规则来自上述源码。既有生成器移植署名见 `NOTICE.md` 与 ADR-0001，解析器头部也记录本次命令语义来源。

## 固定输入与哈希核对

本轮在独立工作树重跑仓内固定 golden 对照，没有安装依赖或重新运行官方 wheel。官方单路径数值来自项目此前用 `robotpy-pathplannerlib 2025.2.7` 生成的 golden；wheel 的既有登记 SHA-256 为 `a1f5ab93a87301b85813bc8cfe3d4f4ad80e540d45248fa6e6edfe77a34e9f74`。本轮核对的是本地输入及 golden 字节，不把这一点写成重新取得了上游运行结果。

| 文件 | 已核对 SHA-256 | 来源/用途 |
|---|---|---|
| `settings.json` | `ded3e52d3c063e3eaf65096eabcabfced4fbd20f8a56433e3ee3dc9fc15bb3d1` | 上游 v2025.2.7 示例机器人配置 |
| `Pickup.path` | `cd8d84c892f581703c9a3fd590c5153015a31da1d4e32877430de347d5393b46` | 上游单路径输入 |
| `Score.path` | `2c9677bf72408e2d4228e45ffae505b97faaef292fd72d0aa5e18f83fd86f145` | 上游单路径输入 |
| `Example Auto.auto` | `fa5a1e34ba44e20637ff1f0a0d4c58879550abccb84acedbe897bbc6a4e3fdb1` | 上游命令树输入 |
| `golden-pickup.json` | `fa71baa2e7e3bc03cc9ef2a63a0e86dc0e8effc6e99866ca154483b59279fadc` | 官方 wheel 单路径输出 |
| `golden-score.json` | `18f3d72c72a5e548ce1e58093f9b334e2e59badb9ea4d00c091ddb3ed8cd66cf` | 官方 wheel 单路径输出 |
| `golden-example-auto.json` | `735ef5707bd8ce341e6a66ace862bd0733d75cb9498176a31fcd8b9b5fb3aad3` | 官方分段输出的声明式拼接，非完整调度器输出 |
| `golden-runner.py` | `1e76deccc09290e3ed1184f1ee2793a46bec3abe22be899dfe2555aff67f82b1` | 既有单路径生成器，与登记一致 |
| `auto-golden-runner.py` | `0742f71655673b609afcd33e3affdfbd5aac6dde253cc05256f6525e9e94e2e7` | 本轮额外记录；该文件未纳入 manifest 哈希锁定 |

## 逐样本数值结果

单位为秒、米、度、m/s、m/s²。时长差为 `实际 − 参考`，时长相对误差为 `|实际 − 参考| / 参考`；位置误差为二维欧氏距离；航向误差为圆周最短角；速度为 `hypot(vx, vy)`；加速度为相邻速度标量的前向差分。曲线比较把本仓轨迹采样到 golden 自带时刻，采样器在线性段内插值、首尾钳制。

| 样本与参考来源 | 配置 | 时长：参考 → 实测（差值） | 终点位置/航向误差 | 峰值速度差 | 峰值加速度差 | 阈值依据与约束 |
|---|---|---|---|---|---|---|
| Pickup；官方 wheel 单路径 | 固定 `settings.json` 经真实 profile 管线 | 3.136622553 → 3.136622553 s（约 −1.33×10⁻¹⁵ s） | 0 m / 0° | 约 −4.44×10⁻¹⁶ m/s | 0 m/s² | 时长 ±2%（0.062732 s）；位置 ±0.05 m；航向 ±3°；速度 ±0.2 m/s；加速度 ±0.5 m/s²；3 m/s 约束无实际越限 |
| Score；官方 wheel 单路径 | 同上 | 4.073021663 → 4.082737556 s（+0.009715893 s，0.238543%） | 0 m / 约 1.42×10⁻¹⁴° | 0 m/s | +0.177122665 m/s² | 同一组既定阈值；时长门限 0.081460 s；3 m/s 约束仅有约 4.44×10⁻¹⁶ m/s 浮点尾差 |
| Example Auto；官方分段输出的声明式复合 | 同上 | 9.209644216 → 9.219360109 s（+0.009715893 s，0.105497%） | 0 m / 约 1.42×10⁻¹⁴° | 0 m/s | +0.006401303 m/s² | 同一组既定阈值；时长门限 0.184193 s；2 秒声明等待的位姿保持检查通过；不是完整命令调度器验收 |

三条样本的起点和终点速度实测均为 0 m/s。Example Auto 的实测分量是 `plannedPathS = 7.219360109 s`、`declaredWaitS = 2 s`、`unknownNamedCommands = ['print hello']`；9.219360109 s 不包含 named 的真实耗时。

### 误差集中位置

| 样本 | 最大位置误差（时刻） | 最大航向误差（时刻） | 最大速度误差（时刻） |
|---|---|---|---|
| Pickup | 约 3.57×10⁻¹⁵ m（2.245509 s） | 0°（全程浮点零差） | 约 5.33×10⁻¹⁵ m/s（2.410800 s） |
| Score | 0.016182829 m（3.540136 s） | 0.195693829°（3.444325 s） | 0.126876729 m/s（2.086447 s） |
| Example Auto 复合 | 0.016182829 m（8.676759 s） | 0.195693829°（8.580947 s） | 0.126876729 m/s（7.223069 s） |

复合误差集中在 Score 段，时刻相对单路径平移了 Pickup 与两段等待。加速度峰值差来自采样间距和有限差分，既定阈值说明保留不变。

可重复报告命令：

```sh
PATHBLENDER_REFERENCE_REPORT=1 npm test -w @pathblender/core -- pathplanner-reference.test.ts
```

原始输出保存在本任务私有证据 `engineering-log/attachments/p1-pathplanner-timing/reference-report.txt`。该环境变量只开启数值 JSON 打印，不改变断言或基准。

## 命令组合支持表

下表的“预览”都指规划回放；只有明确写出的等待时长是文件声明值，路径时长仍受配置、起始状态和跟踪器影响。

| 结构 | 上游 v2025.2.7 / WPILib 语义 | 当前 PathBlender 行为 | 时间确定性 |
|---|---|---|---|
| `sequential` | 深度优先依次执行 | 逐段生成并平移，子项统计向上传播 | 后代均 resolved 时为规划序列；named/未知项会使其不完整 |
| `path` | `FollowPathCommand` 初始化时可按实时速度/朝向重生成 | 用 ideal 起始状态生成；位姿跳变沿用既有警告 | 可核算规划值，不是实际运行时长 |
| `wait` | 数字或 Choreo `{ "val": number }` | 有限且非负的数字或 `{ "val": number }` 按声明秒数支持：10 Hz 保持前一位姿，零速度；首段等待显式生成首路径起点的静止占位，即使 ideal 起速非零。负值/非有限值在导入时抛 `ParseError`；非数值/无法求值（如 `"abc"`、`{}`、缺数字 `val`）按 0 秒预览并发出明确警告；手工/损坏结构的负或非有限 `seconds` 在 `generateAutoTrajectory` 中钳为 0 秒并警告 | 合法声明秒数可核算；非数值或钳制等待不视为已知零秒，`isFullyResolved=false`；不产生负 `t`、负 `durationS` 或负 `declaredWaitS`（#439） |
| `named` | 已注册命令由队伍代码决定；未注册时上游给空命令并报警 | 保留最早计划时刻的事件，预览不推进时钟；警告固定为原串 `named commands run in unknown time — not counted in the timeline`（与 02 精确断言逐字一致，不追加子句） | `unknownNamedCommands` 列出名称且 `isFullyResolved=false`；未知耗时语义由结构化字段承载，不丢语义 |
| `parallel` | 所有子命令结束才结束；共享驱动子系统的多路径组合不能直接成立 | 仍按 ADR 串行预览，记录组类型、路径数和未知传播 | 近似；多路径另发警告 |
| `race` | 任一子命令结束即中断其余 | 仍按串行预览 | 近似；未知子项向上传播 |
| 空 `race` | 初始化后没有子命令可置完成标志 | 不虚构零秒，发出 `never finishes` 警告 | `empty=true`、`hasUnknownDuration=true`、未 resolved |
| `deadline` | 首命令结束即中断其余 | 仍按串行预览，保留既有 upper-bound 警告 | 近似；多路径另发警告 |
| 空 `sequential` / `parallel` / `deadline` / 旧 `group` | 相应上游空组/空命令不增加运动 | 作为无操作处理 | 已知零贡献，不发近似的组警告 |
| 嵌套组 | 按实际组类型组合 | 递归收集；超过 12 层保护上限（`depth > 12`）的节点不进入预览，写入 `command nesting exceeds the 12-level limit — …` 警告 | 截断发生时 `isFullyResolved` 保守为 `false`（即使截断分支内没有任何 named/近似组）；可测试嵌套传播，深层截断不声称还原 |
| 未知命令类型 | 上游 `CommandUtil` 默认给空命令 | 离线查看器保守忽略并报告类型，避免把未建模副作用当成已知零秒 | `unsupportedCommandTypes` 非空且未 resolved |
| 缺路径引用 | 无法加载对应 `.path` | 正常导入抛 `ParseError`；手工构造的结构生成时跳过该段并警告 | `missingPathNames` 保留名称且未 resolved |
| 空自动/无运动 | 没有可跟随轨迹 | 维持 `empty-trajectory` 错误 | 不返回伪造轨迹 |

## 结构化接口与调用样例

公开函数签名及 `samples/events/warnings/durationS` 保持原样。`generateAutoTrajectory` 的返回值新增 `timing`；一键导入和 profile 重算把同一对象写到 `editable.auto.timing`。`parseAutoStructure` 尚未选择机器人配置，因此其 `timing` 可选且初始为空。旧的手工 `ParsedAuto` 也没有该字段，消费者必须处理 `undefined`。

```ts
import {
  generateAutoTrajectory,
  parseAutoStructure,
  parsePathPlannerAuto,
  applyProfileToTrajectory,
  type AutoTiming,
  type AutoCommandGroupFinding,
  type AutoCommandGroupType,
  type ParsedAuto,
} from '@pathblender/core';

const auto: ParsedAuto = parseAutoStructure(autoText, 'Example Auto.auto', resolvePath);
const generated = generateAutoTrajectory(auto, config);
const timing: AutoTiming = generated.timing;
const firstGroupType: AutoCommandGroupType | undefined = timing.approximatedGroups[0]?.type;
const firstGroup: AutoCommandGroupFinding | undefined = timing.approximatedGroups[0];

const imported = parsePathPlannerAuto(autoText, 'Example Auto.auto', resolvePath);
const recalculated = applyProfileToTrajectory(imported, profile);
if (recalculated.editable?.kind === 'pathplanner-auto') {
  const current = recalculated.editable.auto.timing;
  if (current?.isFullyResolved === false) {
    // 展示未知 named、近似组、未知类型、非法等待、深层截断或缺路径；不要把 previewDurationS 当实测总时长。
  }
}
```

`AutoTiming`、`AutoCommandGroupFinding`、`AutoCommandGroupType` 现已从 `packages/core/src/index.ts` 桶入口纯加法导出，07 及外部 `@pathblender/core` 消费者可直接 `import type`（也可沿用 `NonNullable<ParsedAuto['timing']>`）。

字段语义：

- `previewDurationS`：当前预览末尾，等于该 auto 的 `durationS`。
- `plannedPathS`：所有已解析路径段生成时长的和，包括近似组内的路径；不是实测时间。
- `declaredWaitS`：所有合法 authored wait 的和，包括真实 race/deadline 可能提前中断的等待，不能直接当作实际等待总量；非法等待按 0 贡献且恒为非负有限值。
- `unknownNamedCommands`：按预览顺序列出 named 名称。
- `approximatedGroups[]`：`type/pathCount/hasUnknownDuration/empty`；多路径和空 race 可据此单独提示。
- `unsupportedCommandTypes`、`missingPathNames`：分别列出未建模类型和生成时缺失的引用。
- `unlimitedPathNames`：保留 unlimited 路径名称。导入使用既有逐路径警告；profile 重算保留既有通用警告，名称由此字段承载，避免重复警告。
- `isFullyResolved`：只表示命令树完全由合法路径、有限非负等待、串行/无操作组构成，且无截断、无未求值等待、无缺失；不代表真车时间已验证。

正常导入的非法 JSON、缺命令树、无运动、缺引用及**负值/非有限 `waitTime`** 抛 `ParseError`（其中负值/非有限 `waitTime` 的 `kind` 为 `unrecognized-format`，原文 `waitTime` 写入 `ParseError.message`；含 `NaN`/`Infinity` 字面量的非法 JSON 由 `parseJson` 抛 `invalid-json`）。非数值/无法求值的 `waitTime` 按 `0` 秒预览，写入 `commandWarnings` 与轨迹 `warnings`（含 `waitTime` 与 `0 s` 说明），并在 `generateAutoTrajectory` 中置 `isFullyResolved=false`；该判定同时识别 `commandWarnings` 中的对应警告与手工结构非法 `seconds`，因此 profile 重算和会话往返后都不会退回 `true`。两层防护保证预览恒有 `t >= 0`、`durationS >= 0`、`declaredWaitS >= 0` 且样本 `t` 单调不减，不会写出触发 `invalid team route options` 的 `routeOptions`。直接生成手工结构时缺引用是非致命跳过，同时通过警告和 `missingPathNames` 报告。无 DOM、IO 或输入内容执行。

## 默认、部分、完整及替换 profile

`packages/core/test/pathplanner-commands.test.ts` 用真实公开路径的最小合成变体覆盖：

- 默认导入：`timingSource='default-config'`，有默认配置估算警告。
- 部分 profile：重新生成，`timingSource='partial-config'`，警告逐项保留默认回退；命令未知项不消失。
- 完整 profile：`timingSource='full-config'`，仍有 named 未知，`isFullyResolved=false`。
- 从 40 A 完整 profile 切到 80 A 完整 profile：动力学敏感样本总时长下降，路径分量按新配置重算，2 秒等待不变，新 profile 名替换旧名，无重复警告。
- 重复应用同一 profile：逐路径 unlimited 名称、通用兼容警告及时间摘要保持，警告不累积。

## 非致命警告的触发与消失

| 警告 | 触发 | 消失/替换条件 |
|---|---|---|
| 默认配置估算 | `.path`/`.auto` 未带 profile 导入 | 带动力学的 profile 重算后由部分/完整来源说明替换；纯几何 profile 按设计保留原时间来源 |
| 部分配置估算 | 生成参数有默认、无效或不支持项 | 换用完整有效 profile 后替换；未知电机另有明确警告 |
| named 未知耗时 | 命令树含 named（警告原串 `named commands run in unknown time — not counted in the timeline`） | 应用任何 profile 都不会消失；只有换成不含 named 的输入才消失；名称由 `timing.unknownNamedCommands` 承载 |
| 并发组串行近似 | 非空 parallel/race/deadline/旧 group | 换成无近似组输入；配置重算不会消除 |
| 多路径并发 | 组内深度优先路径引用数大于 1 | 改成至多一条运动分支；配置重算不会消除 |
| 空 race 不终止 | race 没有子命令 | 增加子命令或改组类型；配置重算不会消除 |
| 未知命令类型 | 遇到未支持 `type` | 新输入移除该类型；同一未知类型重复出现只警告一次 |
| 非法/非数值 `waitTime` | `waitTime` 为 `"abc"`、`null`、`{}`、缺数字 `val` 或缺字段；或手工结构 `seconds` 为负/非有限（文件中负值/非有限 `waitTime` 在导入期已抛 `ParseError`） | 改为有限非负数字或合法 `{ val: number }` 后重新导入；配置重算不会消除既有警告与未 resolved 状态 |
| 命令嵌套超深截断 | 命令节点 `depth > 12` 被截断（警告含 `command nesting exceeds the 12-level limit`） | 将嵌套精简到 12 层保护深度内后重新导入；配置重算不会消除 |
| 缺路径 | 手工 `ParsedAuto` 缺引用源；正常导入则直接失败 | 补齐本队同批 `.path` 后重新导入/生成 |
| unlimited 约束 | 引用路径的全局速度约束为无限 | 改用有效约束输入；重算不会误删，路径名由 `timing.unlimitedPathNames` 保留 |
| 零时长退化运动 | 当前配置使路径生成无法移动 | 换用可产生有效运动的配置；逐段警告不会被 wait 掩盖 |

## 给第一阶段 02 和 07 的公开输入复现

输入全部位于 `samples/pathplanner/reference/`：`Example Auto.auto`、`Pickup.path`、`Score.path`、`settings.json`。

1. 同批导入三份路径/自动文件，再应用同目录 `settings.json`。
2. 默认导入应有默认配置和 named 未知警告；应用完整配置后来源变为 `full-config`，named 未知仍保留。
3. 数值预览应约为 9.219360109 秒；Pickup 结束后有两段共 2 秒静止保持，`print hello` 标记位于约 4.136622553 秒。该标记不是零耗时实测。
4. 02 在此基础上保存并重开会话，核对 #431 的警告往返。named 警告串已恢复为 `named commands run in unknown time — not counted in the timeline` 原串，与 02 的 `session-warnings.test.ts` 逐字兼容；`unknownNamedCommands` 与 `isFullyResolved=false` 承载「不是已知零秒」语义。本轮已核对 02 提交 `72ddb6d` 的 `commandWarnings`/`editable` 保留逻辑，未改 `session.ts`。
5. 07 对照日志时分别读取路径规划分量、2 秒声明等待和 named 未知列表；完整自动的实际结束时刻必须允许包含 named 耗时、实时起始状态引起的重生成及命令调度差异。07 与外部包消费者可直接从 `@pathblender/core` 导入 `AutoTiming`、`AutoCommandGroupFinding`、`AutoCommandGroupType` 三个类型。

本轮只运行 Core 模拟/数值测试，没有执行上述浏览器或桌面界面步骤。

## 本轮实测

首轮 06（基线 `f3e1f40c`、提交 `506a7986`）记录：

- `npm test -w @pathblender/core -- pathplanner-commands.test.ts pathplanner-reference.test.ts pathplanner.test.ts profile-apply.test.ts`：103/103 通过。
- `npm run build -w @pathblender/core`：通过；随后从包名导入的运行时入口经 `realpathSync` 确认落在本树 `packages/core/dist/index.js`，Example Auto 返回上述时间摘要。
- 独立树根目录 `npm run typecheck`：Core、Web 均通过。
- 独立树根目录 `npm test`：Core 418 通过、3 跳过；Web 1612 通过。3 个跳过均属 `hoot-samples.test.ts`，因为本机未提供既有测试要求的 CTRE 转换 WPILOG 文件；本任务没有下载该非授权入库样本，也没有把缺样本记为通过。
- 最终日志位于 `engineering-log/attachments/p1-pathplanner-timing/` 的 `typecheck.txt`、`npm-test.txt` 和 `reference-report.txt`。首轮类型检查曾因测试使用当前 target 不含的 `findLast` 失败，改成既有 `.at()` 风格后重新执行完整门禁通过；首轮输出另存 `typecheck-initial.txt`。

### 返修实测（2026-12-24，`506a7986` 上追加，#439 + 02 警告串兼容 + 两项 Minor）

执行环境：派工模型 Kimi K3.2 Flash（按 Kimi K3.1 Pro Max 同等非 UI 职责），实际环境 `kimi-code/k3.2-flash`（Kimi Code Desktop），Node `v26.13.1`。全程仅运行无头 Node/Vitest，无音频输出、未改系统音量，未打开浏览器或桌面窗口。

- **TDD 红→绿**：先补行为测试并在修复前源码上运行 `pathplanner-commands.test.ts`：**7 失败 / 14 通过（21）**（`rework-red.txt`）。其中负 `waitTime` 未抛错、`NaN`/`Infinity`/负 `seconds` 污染时钟、`"abc"`/`{}` 被静默标 `isFullyResolved=true`、14 层嵌套截断无警告且 `isFullyResolved=true`、named 警告带多余后缀均复现失败；带 `routeOptions` 的往返测试在 `session.ts:479` 真实抛出 `Error: invalid team route options`。修复后同一文件 **21/21 通过**，其中 12 层边界对照用例在修复前后均通过。
- **定向测试**：`npx vitest run --root packages/core pathplanner-commands.test.ts pathplanner-reference.test.ts pathplanner.test.ts profile-apply.test.ts session.test.ts session-options.test.ts` → **6 文件 139/139 通过**（`rework-targeted.txt`）。
- **06+02 汇合隔离验证**（在 `/tmp` 临时副本叠加 02 `72ddb6d2` 的 `session.ts`、`index.ts` 补丁、`session-warnings.test.ts` 与 `session-checks.test.ts`，不改任何工作树；临时副本验证后已删除）：
  - 阴性对照：换回旧 06 `pathplanner-auto.ts` 时，`session-warnings.test.ts` 精确复现 **3 失败 / 3 通过**（`merge-02-with-old-06-control.txt`）。
  - 修复后 06 + 02：全量 Core **33 文件通过，449 通过 / 3 跳过（452），退出码 0**，其中 `session-warnings.test.ts` **6/6**、`session-checks.test.ts` **17/17**、`pathplanner-commands.test.ts` **21/21**（`merge-02-plus-06-core-tests.txt`）。
- **Core 构建**：`npm run build -w @pathblender/core` 通过（`rework-core-build.txt`）；构建后 `git status` 仅 4 个预期受控文件改动，无 `sw.js` 等生成噪音。对构建产物 `packages/core/dist` 另做真实 Node ESM 冒烟（`@pathblender/core` 包名解析落点核对、负 `waitTime` 抛 `ParseError`、非数值 `waitTime` 的 `isFullyResolved=false` 与警告、`routeOptions` 往返、`dist/index.d.ts` 三个类型导出），全部通过（`rework-dist-smoke.txt`）。
- **类型检查**：独立树根目录 `npm run typecheck` 退出码 **0**，Core 与 Web 均通过（`rework-typecheck.txt`）。
- **全量测试**：独立树根目录 `npm test` 退出码 **0**：Core **31 文件通过，426 通过 / 3 跳过（429）**；Web **150 文件通过，1612 通过 / 0 跳过（1612）**（`rework-npm-test.txt`）。3 个跳过仍全部来自 `hoot-samples.test.ts` 缺失本机 CTRE 转换 WPILOG 样本，与基线相同，未计入通过。

以上结果属于 Node 数值/行为测试、构建产物冒烟和 Web 的 Vitest/jsdom 测试，不是浏览器、桌面安装或真实机器人验收。

## 未覆盖项与验收边界

- 没有官方完整 `.auto` 调度输出；复合 golden 只验证声明式拼接。
- 并发组仍是串行预览，没有实现 WPILib 子系统调度、命令中断、队伍 named 代码或真实并发轨迹。
- 非常规表达式字符串（如非 `{val}` 的 `exp` 数学式）本仓不求值；上游对负值/非法 `waitTime` 的真机执行行为未做运行验收，本仓按不可信外部输入在导入时抛 `ParseError` 或显式降级。空 named 名的上游行为未单独做运行验收。
- 未运行真实机器人、真实调度器、浏览器、桌面或真机日志对照；规划时间不能替代这些证据。
- #431 会话恢复由 02 负责（本树未改 `session.ts`），规划/日志数值对照归 07；本任务只提供现有轨迹类型、规划来源、结构化摘要和警告，并验证带 `routeOptions` 的 Core `serializeSession → deserializeSession` 往返。
