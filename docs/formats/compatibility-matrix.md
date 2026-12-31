# PathPlanner / Choreo 版本与能力兼容矩阵

核查日期：2026-12-27。代码基线：`0.1.10-beta.29`，提交 `39c858c1e4c934854ae10749cff7018a865976c2`。

本矩阵描述当前代码对仓库现有输入的实测行为，不是上游所有版本的兼容承诺。新增测试中的 `currently` 用例刻意记录当前缺陷；测试通过只表示实际行为可复现，不能据此认定异常输入已安全处理。

## 1. 版本和证据口径

- **文件格式版本**：PathPlanner 实物为字符串 `2025.0`；Choreo 实物为数字 `0`、`1`、`2`、`3` 或字符串 `v2025.0.0`；`.ghostauto` 合成样本为 `1.0`。
- **软件发布版本**：PathPlanner 固定参考来自 GUI/Lib 标签 `v2025.2.7`，官方数值由同标签发布的 `robotpy-pathplannerlib 2025.2.7` 计算。Choreo 样本的文件内部版本明确，但仓库没有为每份文件固定 GUI 发布标签，不能补写成某个 GUI 版本已验收。
- **FRC 赛季**：赛季决定场地和自动阶段等上下文，不等于文件格式版本。本矩阵不把 `2025.0`、软件 `2025.2.7` 和 2025 赛季混为同一概念。
- **扩展名**：统一入口按 JSON 结构分派，重命名扩展名不妨碍已验证结构。`.traj`、`.path`、`.auto` 后缀本身不是版本证据。
- **已核查（实物）**：仓库已有文件经过当前解析器实测；上游测试导出与真实队伍导出分开注明。
- **已核查（合成边界）**：测试在内存中修改合法结构，仅证明当前代码的边界行为，不证明对应正式发行版。
- **待实测**：没有符合来源与许可要求的实物，或尚未验证真实运行时/真实界面行为。

能力分为：**准确解释**（字段直接进入统一模型或按已验证单位转换）、**估算/降级**（有近似或信息缺失，应保留警告）、**明确拒绝**（抛出可识别的 `ParseError`）。

## 2. 样本来源、许可与最小复跑

| 样本组 | 来源与授权 | 关键结构 | 最小复跑 |
| --- | --- | --- | --- |
| `samples/pathplanner/reference/` | `mjansen4857/pathplanner` 标签 `v2025.2.7`，MIT；上游路径和逐文件 SHA-256 固定于 `manifest.json`。官方单路径 golden 来自同标签 PyPI wheel | `.path` 的路点、约束、姿态与事件；`.auto` 的顺序命令树；平铺 `settings.json` | `PATHBLENDER_REFERENCE_REPORT=1 npm test -w @pathblender/core -- test/pathplanner-reference.test.ts` |
| `samples/traj/` | 既有实物来自 Choreo 上游测试轨迹；项目记录的上游许可为 BSD-3-Clause。本轮未新增第三方文件 | 顶层 `version/snapshot/params/trajectory/events`；状态在 `trajectory.samples[]` | `npm test -w @pathblender/core -- test/format-compat-choreo.test.ts` |
| `samples/choreo/choreo.chor` | 仓库既有真机项目配置，沿用既有样本授权记录；未新增或导出队伍材料 | 项目 `version: 2`、`type: Swerve`，配置值采用 `{exp,val}` 包装 | 同上；另由 `robot-profile.test.ts`、`profile-apply.test.ts` 覆盖字段映射 |
| `samples/pathplanner/legacy_reversed.path`、`constrained_pointing.path` | 项目既有边界夹具；没有固定到官方发行版的证明 | 旧 `constraints`/`isReversed`，以及局部限速/指向区 | `npm test -w @pathblender/core -- test/pathplanner.test.ts test/format-compat-pathplanner.test.ts` |
| `samples/ghostauto/` | 按 103 fork MIT 源码中的格式事实由项目生成，不是真实队伍导出 | `version: 1.0`、`states[]`、保险杠和轮组位置 | `npm test -w @pathblender/core -- test/format-compat-choreo.test.ts test/parsers.test.ts` |

本轮所有新异常变体均由测试构造，没有修改 `samples/`，也没有引入来源或许可不明的新夹具。

## 3. 实物兼容矩阵

| 格式 | 样本版本 | 真实或合成 | 输入组合 | 实际行为 | 关键数值 | 核查状态 | 风险 | 证据路径 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| PathPlanner `.path` | 文件 `2025.0`；软件 `v2025.2.7` | 官方实物 | `Pickup.path`，无配置 | 路点准确解析；轨迹按默认 Kraken X60 配置生成，属于**估算**；提示附 `settings.json` | 起点 `(1.426728578,1.879767337)`；默认配置警告和 `timingSource=default-config` | 已核查（实物） | 无配置时几何与时间不能当作对方实车值 | `packages/core/test/format-compat-pathplanner.test.ts` |
| PathPlanner `.path` | 同上 | 官方实物 + 官方完整配置 | `Pickup.path + settings.json` | **准确解释**受支持字段并重算；与该版本官方单路径输出逐项对照 | 33 样本；时长 `3.136622553066529 s`，官方 `3.1366225530665304 s`；终点 `(7.726886295,0.807712528)`、朝向 `0°` | 已核查（实物 + 官方输出） | 完整配置仍是规划结果，不是实跑日志 | 同上；`samples/pathplanner/reference/manifest.json` |
| PathPlanner `.path` | 同上 | 官方实物 + 官方完整配置 | `Score.path + settings.json` | 按约束生成；在既定容差内匹配官方参考 | 时长 `4.082737556237078 s`，官方 `4.073021663182226 s`，相对差 `0.2385426%`；最大位置差 `0.016182829 m`、朝向差 `0.195694°`、速度差 `0.126877 m/s` | 已核查（实物 + 官方输出） | 使用既有容差，不扩大为所有路径完全数值一致 | `packages/core/test/pathplanner-reference.test.ts`；新增套件的关键时刻对照 |
| PathPlanner `.auto` | 文件 `2025.0`；软件 `v2025.2.7` | 官方实物输入 + 声明式拼接基准 | `Example Auto.auto + Pickup.path + Score.path + settings.json` | 顺序路径与显式等待可预览；命名命令只留标记且耗时未知；整体属于**估算** | 时长 `9.219360109303606 s`；路径 `7.219360109303606 s` + 等待 `2 s`；拼接基准 `9.209644216248757 s`，相对差 `0.1054969%` | 已核查（分段基准） | **不是官方整段调度器输出**；`isFullyResolved=false` | 新增 PathPlanner 套件；参考 README 的 composite 说明 |
| PathPlanner `settings.json` | 软件 `v2025.2.7` 平铺结构 | 官方实物 | 完整尺寸、模块、质量、惯量、轮径、传动、电机、电流、COF、默认约束 | 所有生成输入的来源均为 `file`；角度约束从度转弧度 | 尺寸 `0.9×0.9 m`；质量 `74.088 kg`；电流 `60 A`；`540°/s→3π rad/s`、`720°/s²→4π rad/s²` | 已核查（实物） | 只覆盖该平铺实物结构 | `packages/core/test/format-compat-pathplanner.test.ts` |
| PathPlanner 旧 `.path` | 文件 `2024.0` | 项目合成夹具 | `legacy_reversed.path` | **降级**：警告未知版本和旧约束被忽略；`isReversed` 映射到 `reversed` | 2 个旧约束不参与生成 | 已核查（合成边界）；官方 2024 实物待实测 | 旧约束缺失会改变时间/路线，不应称为完整 2024 支持 | `samples/pathplanner/legacy_reversed.path`；新增 PathPlanner 套件 |
| PathPlanner 局部约束 `.path` | 标称 `2025.0` | 项目合成夹具 | `constrained_pointing.path` | 局部速度上限和 point-towards 朝向参与生成 | 既有测试断言区内速度不超过 `1 m/s` | 已核查（合成边界） | 不证明官方相同场景数值一致 | `packages/core/test/pathplanner.test.ts` |
| Choreo `.traj` | 数字 `0` | 上游测试实物 | `v0_swerve.traj`；无 `sampleType`、无 config | 按已有 Swerve 状态**准确解释**；几何使用默认值并警告 | 55 样本；`2.525657212804956 s`；终点约 `(3,3)`、朝向约 `π` | 已核查（实物） | 缺几何影响尺寸相关分析；缺失 sampleType 的异常变体另有 #447 | `packages/core/test/format-compat-choreo.test.ts` |
| Choreo `.traj` | 数字 `1`、`2` | 上游测试实物 | `v1_swerve.traj`、`v2_swerve.traj` | `sampleType=Swerve`；采样字段准确进入统一模型；默认几何并警告 | 各 55 样本；`2.525657212804956 s` | 已核查（实物） | 没有对应差速实物 | 同上 |
| Choreo `.traj` | 数字 `3` | 上游测试实物 | `v3_swerve.traj`；内嵌 config | 采样、事件、保险杠与模块位置可解释；时间采样不被配置重算 | 55 样本；`1.19651 s`；终点 `(3,3)`、`3.12431 rad`；几何 `0.8128×0.8128 m` | 已核查（实物） | 力/加速度扩展字段不等于实车测量 | 同上 |
| Choreo `.traj` | 数字 `3` | 上游测试实物 | `v3_differential.traj`；内嵌 config | `Differential` 分支将左右轮速度折成场向 `vx`，`vy=0` | 29 样本；`1.33223 s`；终点 `(3,1)`；逐样本 `vx=(vl+vr)/2` | 已核查（实物） | 不把该结论外推到其他版本的差速结构 | 同上 |
| Choreo `.traj` | 字符串 `v2025.0.0` | 上游测试实物 | `v2025.0.0_swerve.traj`；无 sampleType/config | 现有样本按 Swerve 采样准确解析；默认几何并警告 | 55 样本；`2.525657212804956 s` | 已核查（实物） | 只证明这一文件结构，不覆盖所有同字符串版本导出 | 同上 |
| Choreo `.traj` | 数字 `3` | 上游 choreolib 测试实物 | `swerve_test.traj`；事件 offset `-1 s`；`pplib_commands: []` | 采样和配置可解析；事件时间应用偏移；会话往返保留采样和事件 | 17 样本；`1.3926677138988457 s`；事件 `0.3926677138988457 s` | 已核查（实物） | 空 `pplib_commands` 不能证明非空命令兼容 | 同上 |
| Choreo `.chor` | 项目数字 `2` | 既有真机项目配置 | `.chor` 伴读，含 `{exp,val}` | 解包配置并读取几何、模块、质量和驱动形式；不会重生成 `.traj` 时间采样 | 几何约 `0.90100048654 m` 见方；质量 `65 kg`；传动 `7.15` | 已核查（实物配置） | 项目版本不是 `.traj` 文件版本 | `packages/core/test/robot-profile.test.ts`；新增 Choreo 套件 |
| 103 fork `.ghostauto` | 标称 `1.0` | 项目按上游源码生成 | `straight_run.ghostauto` | `states[]` 转为统一采样；自带几何和模块；不重新生成时间 | 84 样本；`8.3 s`；起终点 `(2,2)→(11.96,2)` | 已核查（合成样本）；真实导出待实测 | 不并入 Choreo 或 PathPlanner 的版本支持声明 | 新增 Choreo/相关格式套件 |

## 4. 输入组合、异常与降级矩阵

| 格式 | 样本版本 | 真实或合成 | 输入组合 | 实际行为 | 关键数值 | 核查状态 | 风险 | 证据路径 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `.path` | `2025.0` 基准变体 | 合成 | 缺配置 / 仅尺寸和质量 / 完整配置 | 分别为 `default-config` / `partial-config` / `full-config`；部分配置明确列出默认回填项 | 部分配置尺寸 `0.82×0.94 m`、质量 `61.2 kg` | 已核查（合成边界） | 不把任一字段识别成功写成完整实车校准 | 新增 PathPlanner 套件 |
| `settings.json` | 2024 嵌套、2023 及更早形状 | 既有合成测试 | `robotConfig/generationSettings` 或顶层 `moduleLocations` | 当前代码有兼容分支 | 缺尺寸逐项回退，缺失 `holonomicMode` 不擅自变为差速 | 已核查（合成）；真实版本待实测 | 不能宣称对应正式发行版已验证 | `packages/core/test/robot-profile.test.ts` |
| `settings.json` | 完整实物变体 | 合成 | 负电流、未知电机 | 电流标为 `invalid` 并回退 `60 A`；未知电机标为 `unsupported` 并警告 | `driveCurrentLimit=-5`；电机 `madeUp2027` | 已核查（合成边界） | 回退后仍是部分估算 | 新增 PathPlanner 套件 |
| `settings.json` | 完整实物变体 | 合成 | 非零 `bumperOffsetX/Y` | 当前偏移仍为零，无专门警告，`geometrySource=file` | 输入 `(0.1,-0.05) m`；输出 `(0,0)` | 已核查（合成边界），#458 | **高风险**：几何中心被静默改变 | 新增 PathPlanner 套件 |
| `.auto` | `2025.0` 基准变体 | 合成 | 缺失引用 | **明确拒绝** `ParseError`，消息含缺失路径名和同批导入提示 | `Pickup` 可定位 | 已核查 | 不借用其他调用的同名路径 | 新增 PathPlanner 套件 |
| `.auto` | 同上 | 合成 | 同一例程重复引用 `Pickup` | resolver 只解析一次，结构保留两个路径段 | 总时长 `2×Pickup + 0.25 s` | 已核查 | 重复引用是合法复用，不等于同名文件消歧 | 同上 |
| `.auto` | 同上 | 合成 | 两次调用均引用 `Shared`，resolver 分别给 Pickup/Score | 每次调用使用自己的依赖，无跨调用缓存 | 两条终点和时长不同 | 已核查（Core 边界） | 真实文件选择器的重复文件名消歧仍需界面/文件夹实测 | 同上 |
| `.auto` | 同上 | 合成 | `pathName="toString"` | resolver 未调用，抛原生 `TypeError` | `ParseError` 未产生 | 已核查，#448 | 明确可用性缺陷 | 同上 |
| `.auto` | 同上 | 合成 | 显式等待、命名命令 | 等待保持位姿；命名命令事件保留、耗时未知并警告 | 示例两个 `1 s` 等待合成 `2 s` 静止区间 | 已核查 | 预览总时长不含命名命令实际耗时 | 同上 |
| `.auto` | 同上 | 合成 | parallel/race/deadline/group 及嵌套 | 顺序展开并警告；多路径并发分支另警告；空 race 不伪装成零秒 | timing 保留组类型、路径数、未知时长状态 | 已核查（合成边界） | 顺序和时长不能解释为真实并发调度 | 同上；`pathplanner-commands.test.ts` |
| `.auto` | 同上 | 合成 | 超过 12 层命令嵌套 | 截断更深分支，警告并设 `isFullyResolved=false` | 构造的 `4 s` 等待未计入 | 已核查 | 截断不会静默变成完整例程 | 新增 PathPlanner 套件 |
| `.auto` | 同上 | 合成 | 负等待 / 非数值等待 | 负值**明确拒绝**；非数值按 `0 s` 预览并警告、标 unresolved | 非数值 + 合法 `0.5 s` 等待，声明等待合计仅 `0.5 s` | 已核查 | 零秒是降级预览，不是已知真实耗时 | 同上 |
| `.auto` | 同上 | 合成 | 空命令数组、纯等待、纯命名命令 | **明确拒绝** `ParseError`，不产生无运动轨迹 | 无有效样本 | 已核查 | — | 同上 |
| `.auto` | 未知、缺失、非字符串 | 合成 | `2026.0`、数字 `2026`、缺失、`null` | 均可生成，当前无版本警告 | 其余警告仍只描述配置/命令 | 已核查，#450 | **高风险**：陌生结构可能被当作 2025.0 解释 | 同上 |
| `.path` | `2025.0` 官方输入变体 | 合成 | 首个 `anchor.x` 改为字符串 | 当前坐标变为 `0`，仍生成可播放路线且无字段警告 | 起点 `x: 1.426728578→0` | 已核查，#449 | **高风险**：静默改变路线和分析结论 | 同上 |
| `.path` | `v2025.2.7` 官方实物 | 实物字段核查 | `eventMarkers[].command` 含命名命令 | 当前只保留外层 marker 名称和估算位置；命令树及未知耗时警告省略 | 原始命令 `marker1`；输出事件 `Example Marker` | 已核查，#451 | **高风险**：真实命令时间未进入总时长 | 同上 |
| `.traj` | `3` 基准变体 | 合成 | `samples: []` / 缺 trajectory / 截断 / 顶层数组 | 分别以 `empty-trajectory` / `missing-trajectory` / `invalid-json` / `unrecognized-format` **明确拒绝** | 均为 `ParseError` | 已核查 | — | 新增 Choreo 套件 |
| `.traj` | 数字 `4`、字符串 `v2026.0.0` | 合成 | 合法样本 + 未知 version | **降级**解析并明确 `parsed best-effort` 警告 | 两样本时长 `1 s` | 已核查 | 不代表这些正式版本已经验证 | 同上 |
| `.traj` | 缺失、对象、数组 version | 合成 | 合法样本 | 当前无版本警告 | 同上 | 已核查，#447 | 版本漂移可不可见 | 同上 |
| `.traj` | `3` 基准变体 | 合成 | 重复时间 `[0,0,1]` | 当前保留全部样本、无警告；同刻样本导致跳变 | `t=0` 返回首个 `x=0`；`t=0.5` 得 `x=15` | 已核查，#446 | **高风险**：时间轴与位姿关系被静默改变 | 同上 |
| `.traj` / `.ghostauto` | `3` / `1.0` 基准变体 | 合成 | 倒序时间 `[1,0]` | 当前按最后样本取时长 `0`，采样钳到端点，无时间警告 | 中间查询 `t=0.5` 返回首个 `x=0` | 已核查；Choreo #446，ghostauto 同源行为待统一登记 | **高风险**：文件实际时间跨度未进入分析 | 同上 |
| `.traj` | `3` 基准变体 | 合成 | 某行 `t` 非数值；其他行 heading/vx 为字符串 | 当前坏行被丢弃，其他坏字段变 `0`；成功导入且无字段警告 | 时间序列 `[0,0.5,1]` | 已核查，#447 | **高风险**：损坏轨迹看似可信 | 同上 |
| `.traj` | `3` 基准变体 | 合成 | 缺失、未知或 null `sampleType`，样本只有 `vl/vr` | 当前按 Swerve 读取，输出 `vx=0`，无驱动类型警告 | 两样本均为零速度 | 已核查（合成），#447；真实旧差速结构待实测 | **高风险**：驱动形式误判 | 同上 |
| 统一轨迹 | Choreo 实物 + 合成角度 | 混合 | `+π/-π` 跨界、红方视图、会话往返 | 角度按最短弧插值；红方做 180° 变换，速度反向、角速度不变；返回蓝方时数值在浮点误差内恢复 | 跨界的中间朝向绝对值为 `π`；往返位置/朝向误差按 `1e-12` 精度断言 | 已核查 | 不宣称 IEEE 字节逐位可逆 | 新增 Choreo 套件 |
| 外部文本 | 各 JSON 格式 | 合成 | 名称和事件中含命令外观字符串 | 字符串只作为数据保留，测试的全局探针未被写入 | `globalThis.__pathBlenderFormatProbe` 保持 undefined | 已核查（指定载荷） | 不等同于对所有未来解析代码的形式化安全证明 | 新增 Choreo 套件；解析器只用 `JSON.parse` |

## 5. 字段解释与未覆盖语义

| 格式 | 可准确解释 | 只支持估算或有条件使用 | 当前忽略/待实测 |
| --- | --- | --- | --- |
| PathPlanner `.path` | 路点 anchor/控制点、数值约束区、旋转目标、point-towards、首尾状态、事件 marker 位置；角度度转弧度 | 无采样，全部时间线均需生成；配置可改变估算；旧约束被忽略但有警告 | `isLocked`、`linkedName`、`folder` 不进入轨迹；实物 `useDefaultConstraints=false`，其他形态待实测；`endWaypointRelativePos` 和事件 command 树未形成完整命令调度；畸形几何见 #449/#451 |
| PathPlanner `.auto` | sequential、path 引用、非负有限 wait、named 标记；同调用依赖隔离 | parallel/race/deadline/group 仅顺序近似；命名/未知命令耗时未知；过深嵌套截断；路径衔接仅警告 | `resetOdom` 实物仅为 true，`choreoAuto` 实物仅为 false；其他组合和真实调度待实测；版本警告见 #450 |
| PathPlanner `settings.json` | 已列平铺尺寸、模块、动力学和默认约束；无效/未知字段有来源状态 | 缺字段逐项默认；完整配置仍是规划；默认约束不覆盖路径显式 `unlimited` | `pathFolders/autoFolders/robotFeatures` 不影响核心轨迹；非零 `bumperOffsetX/Y` 未应用；旧嵌套真实样本待实测 |
| Choreo `.traj` | 已列实物的 `t/x/y/heading/vx/vy/omega`，差速 `vl/vr` 转换，事件 timestamp+offset，已有 config 几何 | 无 config 时默认几何；未知标量版本 best-effort；`fx/fy` 只在有质量/COF 时给附着余量警告 | `ax/ay/alpha` 不进入统一状态；`params`/`snapshot` 约束不覆盖已有时间采样；`trajectory.splits` 索引不直接保留，编辑数据使用 `trajectory.waypoints` 时间；非空 `pplib_commands`、复杂事件命令、其他驱动/版本组合待实测 |
| `.ghostauto` | 项目生成 `1.0` 形状的 states、几何、轮组和队名 | 缺 bumper 时默认几何并警告 | 真实 fork 导出、未知版本、moduleStates 的下游语义和异常时间处理待实测/登记；不与 Choreo 共用版本号 |

## 6. 高风险缺陷与最小复现

以下问题均交给 Codex 统筹修复。本任务没有修改解析器、现有容差或产品界面。

| Issue | 最小输入 | 实测结果 | 安全期望 | 复现证据 |
| --- | --- | --- | --- | --- |
| [#446](https://github.com/LYT259/PathBlender/issues/446) | Choreo 时间 `[0,0,1]` 或 `[1,0]` | 成功导入、无时间警告；倒序时 `durationS=0` | 明确拒绝，或有定义完整且可见的降级 | `format-compat-choreo.test.ts` 的 duplicate/reversed 用例 |
| [#447](https://github.com/LYT259/PathBlender/issues/447) | 坏 `t/x/heading/vx`、缺 version、未知 sampleType | 丢行、归零或按 Swerve 解读，无字段警告 | 关键字段拒绝；安全默认必须明确且有警告 | 同文件的 malformed/version/drive-type 用例 |
| [#448](https://github.com/LYT259/PathBlender/issues/448) | `.auto` 引用 `toString` | resolver 调用 0 次，抛原生 `TypeError` | 正常解析该名称或抛带名称的 `ParseError` | `format-compat-pathplanner.test.ts` 的 Object-prototype 用例 |
| [#449](https://github.com/LYT259/PathBlender/issues/449) | `Pickup.path` 首个 `anchor.x="not-a-number"` | 起点 x 静默变为 0，仍生成完整轨迹 | 明确拒绝非法承重几何 | 同文件的 malformed anchor 用例 |
| [#450](https://github.com/LYT259/PathBlender/issues/450) | `.auto` version 为 `2026.0`、缺失或 null | 正常生成，无版本警告 | 未知版本明确警告或拒绝 | 同文件的 auto version 用例 |
| [#451](https://github.com/LYT259/PathBlender/issues/451) | 官方 Pickup 的 `eventMarkers[0].command` | 只显示 `Example Marker`，`marker1` 和未知耗时消失 | 保留命令身份并标记未知耗时/unresolved | 同文件的 event-command 用例 |
| [#458](https://github.com/LYT259/PathBlender/issues/458) | 完整 settings 仅改 `bumperOffsetX=0.1`、`bumperOffsetY=-0.05` | 两处输出仍为 0，`geometrySource=file` 且无警告 | 应用偏移，或明确标记该几何字段未支持 | 同文件的 bumper offsets 用例 |

`#446`–`#451` 及 `#458` 已通过独立远端读取确认：状态均为 `OPEN`，均带 `bug` 标签、最小复现和发现来源。

## 7. 发给任务 10 的用户文案事实

以下是可供用户指南/导入提示使用的事实底稿，发布前需与修复后的实际行为重新核对：

1. **Choreo**：仓库已实测数字格式 0/1/2/3 和字符串 `v2025.0.0` 的现有样本。PathBlender 读取导出中的时间采样，不用机器人配置重新生成这些采样。没有内嵌几何时使用默认值，并提示附带 `.chor` 或其他受支持配置。
2. **PathPlanner**：已固定验证的实物是文件格式 `2025.0`、上游软件 `v2025.2.7`。`.path` 不含时间采样，导入后会按机器人配置生成估算轨迹；完整配置仍不等于实车实测。
3. **自动例程**：`.auto` 需要同队同批的引用路径。显式等待会保留；命名命令的实际耗时未知；parallel/race/deadline 等组只提供带警告的顺序近似。`Example Auto` 的数值是官方单路径输出的声明式拼接基准，不是官方整段自动导出。
4. **版本表述**：扩展名、文件格式版本、软件发布版本和 FRC 赛季分别记录。不得因为测试数量增加就扩大为“支持所有 PathPlanner/Choreo 版本”。
5. **异常输入**：在 #446–#451 和 #458 收口前，损坏、陌生版本或含未验证字段的文件不应作为联盟策略结论的唯一依据。可解析不等于上游运行时语义完整。
6. **隐私**：路径和配置在本机解析；本轮没有上传、遥测、外部 AI 处理或执行文件中的文本内容。

### 需要补齐的样本

每份新样本都应记录授权、上游项目、软件发布标签、文件内部 version、FRC 赛季、原始路径和 SHA-256；构造变体不能替代这些实物。

- PathPlanner：其他正式发布标签的 `.path/.auto/settings.json`；2024 嵌套和更早配置实物；非零 bumper offset；`useDefaultConstraints=true`；含复杂 event command 的导出；真实 parallel/race/deadline 运行证据；同名文件位于不同目录的真实导入组合。
- PathPlanner `.auto`：上游没有可直接导出的整段 golden，因此需要明确采集条件的 GUI/运行时证据或实跑对照，不能把项目拼接结果改称官方整段输出。
- Choreo：0/1/2/`v2025.0.0` 的差速实物；更多带真实发布标签的 Swerve/Differential 导出；非空 `pplib_commands`；复杂事件命令；多 split；角度跨界和不同采样间隔的真实导出。
- 103 fork：经授权的 `.ghostauto` 真实导出及其软件提交/发布信息，用于核实项目生成的 `1.0` 形状。
- 真实文件选择器/文件夹层：同批缺失依赖、同目录重复文件名、跨队同名引用和特殊路径名。Core resolver 隔离测试不能替代这层实测。

WPILOG/HOOT 样本和结论由任务 11 单独维护；本矩阵不代为声明。

## 8. 复跑与结果

```sh
# 本任务专项：22 + 26 = 48 项，实测 48 通过、0 失败
npm test -w @pathblender/core -- test/format-compat-pathplanner.test.ts test/format-compat-choreo.test.ts

# 固定官方参考：33 项，实测 33 通过；输出实际数值与差值
PATHBLENDER_REFERENCE_REPORT=1 npm test -w @pathblender/core -- test/pathplanner-reference.test.ts

# 修改后标准门禁
npm run build -w @pathblender/core
npm run typecheck
npm test
```

未修改前的全量基线为 Core 533 通过、6 个既有缺样本跳过，Web 1773 通过；跳过项不计入通过能力证据。

最终实测：Core 构建退出 0；全仓类型检查退出 0；全量 `npm test` 退出 0，Core 39 个文件、581 通过、6 个既有缺样本跳过，Web 159 个文件、1773 通过、0 跳过。新增 48 项均已包含在这组全量结果中。私有实测记录见本工作树 `engineering-log/2026.12.27.md`。独立验收与交付由 Codex 后续安排。
