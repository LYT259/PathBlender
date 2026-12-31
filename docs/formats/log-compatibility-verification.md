# 日志兼容性验证：WPILOG 与 HOOT

> 开发说明（2026-12-29，第三批任务 39）。回答一个问题：**PathBlender 对真实 FRC 日志的兼容性，到底验证到了哪一层、还差什么、拿到样本后怎么一键补齐**。本文只描述已核查与待实测两类事实；格式事实本身见 [format-facts.md](./format-facts.md) 第 5 节与 `samples/{wpilog,hoot}/README.md`。

## 1. 四层验证边界

| 层 | 材料来源 | 验证什么 | 2026-12-29 本机状态 |
| --- | --- | --- | --- |
| **L1 仓库已提交实物** | `samples/wpilog/WPILIB_TBD_aba74b981a582b4b.wpilog`（DogLog + NT，MIT 夹具） | 生产解析器读完整容器、schema、候选与时段；每次 `npm test` 与 `compat` 都跑 | **已解析验证**：40 295 字节，73 条目，1 505 条数据记录，3 个 schema 布局，0 位姿候选，0 自动时段，0 告警，3 次全文件扫描；SHA-256 与登记值一致 |
| **L2 外部配置目录的大样本与转换产物** | `WPILog_FIXTURE_DIR`（默认 `/tmp/wpilog-samples`）里的 3 份 FRC DS 日志；`HOOT_SAMPLE_DIR`（默认 `samples/hoot`）里的 owlet 转换产物 `sim_2025-02-27_16-16-47.hoot.wpilog` | 10–15 MB 真实比赛日志与真实 CTRE 转换产物走同一条验证链 | **缺失**：本机未放置。`compat` 如实记为 `missing`，不计通过 |
| **L3 原始 `.hoot` 头部与桌面端到端** | 任意 `.hoot`（本机目前没有） | 头字节 + compliancy（偏移 70，最低 6）只读探测；owlet 转换 | **字节级探测已测，真实 `.hoot` 实体文件与 owlet 桌面转换未验**。`compat` 对 `.hoot` 只给 `convertible` / `rejected` 判定，桌面端到端恒为 `unverified` |
| **L4 合成生态矩阵** | `packages/core/test/log-compat.test.ts`（30 例，默认 `npm test`） | AdvantageKit / WPILib 形态、protobuf、`struct:Pose2d[]`、单位、Pose3d、目标位姿诱饵、Phoenix 6 转换形态、DS 信号回退、重复/乱序/截断/坏时间戳、会话往返、`.hoot` 探测边界 | **全部通过**；输入按公开二进制格式逐字节构造，期望为闭式值 |

四层互补但不互相替代：L4 通过不代表 L2 的真实样本一定能读；L2 的转换产物解析成功不代表 L3 的桌面转换链路可用。

## 2. 已验证、未验证与启发式边界

**已验证（有证据）**

- 容器：WPILib DataLog File Format 1.0 魔数、版本、扩展头、最小宽度记录头；截断尾与坏时间戳以告警上报而不崩溃，之前的数据完整。
- 解码：NT 与裸名（AdvantageKit）两种 schema 命名；`struct:Pose2d`、`struct:Pose2d[]`、protobuf `Pose2d`（经 `FileDescriptorProto` schema 条目）、`double[]` 数值数组及 `{"unit":…}` 元数据（含 `SetMetadata` 后到）；`in` / `ft` / `cm` 长度单位与 `deg` 航向单位换算；越界预览提示。
- 识别：`/RealOutputs/…`、`/Odometry/…`、`SwerveChassis/…`、`PathPlanner/…`、`Choreo/…` 等命名形状下的实跑位姿排在全部目标诱饵（`TargetPose` / `DesiredPose` / `GoalPose` / `Setpoint` / `…Trajectory`）之前，且诱饵不会被误判为实跑位姿。
- 自动时段：ControlWord 缺失时回退到 `DS:enabled` + `DS:autonomous`、`DriverStation/Enabled` + `DriverStation/Autonomous`、最后 `DS:opMode` 字符串；多时段分开且各自以 t=0 重基；无信号时诚实返回空。
- 数据卫生：乱序按时间排序、重复时间戳保留后写、非有限值不进入轨迹、缺口/跳变标记、#454 末样本速度与 #462 恒定扫描次数（一次 inspect ≤ 3 次全文件扫描，与候选数无关；每次候选提取 1 次）。
- 下游：`makeSession` → `serializeSession` → `deserializeSession` 逐位往返（样本、缺口、来源、时长）；`detectCollisions` 基础调用不抛异常。
- `.hoot` 探测：0 / 70 字节判截断；71 字节 compliancy 0、5 拒绝；6、21、255 放行；只读偏移 70 一个字节。

**未验证（如实保留）**

- 3 份真实 FRC DS 大日志与真实 owlet 转换产物的实跑（本机缺件）。
- 真实 `.hoot` 实体文件；偏移 70 处字段的实际宽度与端序仍只与 CTRE 公开来源核对，未与真实文件比对。
- owlet 下载、转换与 EULA 流程的桌面端到端（须用户本人在桌面 App 内同意 EULA）；Gatekeeper 对下载转换器的执行行为。
- 各框架**精确**的条目名与 schema 文本：L4 的条目名按公开示例的命名习惯构造，Pose3d / Rotation3d / Quaternion 的 struct 文本为确定性桩，均未与某一版本的真实日志逐字比对。

**启发式边界（产品既有设计，记录给统筹方判断是否处理，本任务未改产品代码）**

- `likelyTarget` 只看条目名的最后一段：`/Drive/TargetPose` 被标记，而 `/Drive/Targets/Pose` 不会（末段是 `Pose`）。导入对话框始终要求用户确认位姿源。
- `DS:opMode` 回退只匹配 `/auton/i`：模式名 `Autonomous` 识别为自动，拼作 `Auto` 不识别（此时对话框提供手动范围）。
- `Pose3d` 形状的条目能取出 x / y，但旋转为四元数时没有角度字段，航向记为 0 并给出 "heading missing" 告警。
- 数值数组位姿只接受 2 / 3 元素；4 元素数组（如展平的 Pose3d）不作为候选，需走自定义字段映射。
- 三份大型 FRC 日志在仓库里没有登记摘要：`compat` 记录并报告它们的实际 SHA-256，但无法钉死；只有 owlet 转换产物与已提交样本有登记摘要。

## 3. 一键兼容验证命令

```sh
npm run build -w @pathblender/core
node scripts/log-bench/run.mjs compat --out <私有目录>/compat.json            # 默认
node scripts/log-bench/run.mjs compat --redact --out <私有目录>/compat-redact.json
node scripts/log-bench/run.mjs compat --require-fixtures --out <私有目录>/compat.json
```

**只扫描既定配置目录**：`samples/wpilog/`、`samples/hoot/`、`WPILog_FIXTURE_DIR`（未设置时 `/tmp/wpilog-samples`）、`HOOT_SAMPLE_DIR`（未设置时 `samples/hoot`）。目录内递归最多 3 层，跳过点开头条目，**不跟随符号链接**，每目录最多 256 个候选；不搜索其他目录、不联网、不下载、不转换、不同意任何许可。环境变量的值只记「已设置 / 未设置」，绝不写入报告。

**发现规则**：`.wpilog` 与 `.hoot.wpilog` 走 WPILOG 验证链，`.hoot` 只走头部探测。4 个固定夹具（3 份 FRC 日志 + 1 份 owlet 转换产物）按文件名跨目录匹配，放在「错误」的目录也会被验证并在报告里标明所在目录；已提交样本同样钉摘要。目录里其余任何授权样本自动发现、逐文件验证。

**每个 `.wpilog` / `.hoot.wpilog` 的验证链**（`scripts/log-bench/compat.ts`，零运行时依赖，产品 API 注入）：

1. `inspectWpilog`：头部、条目、数据记录、schema、扫描停止原因、告警，并实测一次 inspect 的全文件扫描次数（#462 契约 ≤ 3）。
2. 全部位姿候选 × 全部自动时段 `extractWpilogTrajectory`。没有任何 DS 信号时，另按每个候选自身的记录跨度做一次**手动范围回退**（报告里标 `manual-fallback`，不计为自动时段）。
3. 轨迹健康：全部 `t/x/y/heading/vx/vy/omega` 有限；时间严格递增且 t ≥ 0；`durationS` 等于末样本时刻；缺口区间良构；首末样本速度等于其非缺口邻居的差分（#454）。负零速度只计数报告，不计失败（产品的居中差分分支不归一化 −0，数值上无害）。
4. `makeSession` + `serializeSession` + `deserializeSession` 往返，逐样本逐字段、缺口、来源、时长精确相等。
5. `detectCollisions` 基础调用：单机器人返回空；还原后的机器人与自身副本配对须全程重叠；区间数值有限；不抛异常。

**每个 `.hoot`**：仅 `probeHootFile` 读取偏移 70 的 compliancy 字节，给出 `convertible` / `rejected`（`compliancy-too-old` 为正常拒绝；`truncated` 记为文件损坏）。报告中桌面端到端恒为 `unverified`，并列明三条理由。

**负对照**（每次运行内置 17 项，输入全部为合成字节，不读真实样本）：健康检查对 NaN / 时间倒退 / 末样本速度为零必须报错，对干净基线必须放行；往返检查对被篡改或抛错的反序列化必须报错；碰撞调用抛错必须记为失败；坏魔数记 `parse-failed`；截断尾与坏时间戳必须记为失败类且之前的数据仍能提取；扫描计数被伪造为 7 时必须触发；`.hoot` compliancy 5 拒绝、70 字节截断、compliancy 6 放行、非 `.hoot` 文件名记录。任一负对照未检出，命令退出码为 1——静默的探测器不可能混出绿灯。

**报告分类**（`status.counts`）：`verified` / `missing` / `header-probed-convertible` / `header-probed-rejected` / `header-probed-failed` / `parse-failed` / `read-failed` / `hash-mismatch` / `failed`。缺失、仅头部探测、未验**都不计通过**；`unverified[]` 单列桌面端到端、缺件与被 `--max-combos` 截断的组合。

**退出码**：0 = 没有任何失败类（可以有缺件与未验项）；1 = 存在解析失败、哈希不符、健康/往返/碰撞失败、负对照未检出，或带 `--require-fixtures` 时缺件。

| 开关 | 作用 |
| --- | --- |
| `--out <file>` | 报告写入文件（建议放 `engineering-log/attachments/…`，已被 Git 忽略）；省略则打印到标准输出 |
| `--redact` | 回收报告用：非固定夹具的文件名改为 `sample-NN.<ext>`，条目名、扩展头、自动时段来源、轨迹告警文本与失败详情一律隐去，只保留计数、类别与判定 |
| `--max-combos N` | 限制每文件「候选 × 时段」提取次数（每次提取是一次全文件扫描）；超出部分列入 `unverified` |
| `--require-fixtures` | 固定夹具缺失时退出 1 |

**报告结构**：沿用 `schema: pathblender.log-bench/1`，`task: task:r3-log-compat-verify`，全部内容在 `compat{declaredLocations, discovery, directories, fixedFixtures, files[], negativeControls[], desktopHootEndToEnd, status}` 下；原有 `inventory` / `bench` / `synth` / `browser` 的接口与报告不变。

## 4. 拿到授权样本之后

### 4.1 索取清单（最小集）

| 样本 | 用途 | 要求 |
| --- | --- | --- |
| 1–3 份真实比赛 `.wpilog`（WPILib DS 或机器人端日志，10–15 MB） | L2：大文件、真实命名、真实 DS 信号 | 含至少一个位姿源与至少一个自动时段；覆盖 `FRC_2024…` 三份或队伍自有日志 |
| 1 份 owlet 转换产物 `.hoot.wpilog`（最好含位姿） | L2：CTRE 转换产物 × WPILOG 管线 | 记录 owlet 版本与 compliancy |
| 1 份原始 `.hoot`（compliancy ≥ 6） | L3：头部探测 + 桌面端到端 | 由队伍自己用 Phoenix 6 / Signal Logger 录制 |

同时请对方写明：来源（哪场比赛 / 哪次仿真、录制软件与版本）、许可（能否入库，还是仅本地验证使用）、可公开的范围（文件名、队号、条目名是否可出现在报告中）。

### 4.2 隐私与许可核对

- 真实队伍日志默认**只在本地使用，不提交仓库**；Chief Delphi 附件无明示许可，现有 `.hoot.wpilog` 样本即按此处理。
- 放入前核对目录：只放既定配置目录，不放 `samples/`（除非许可明确允许入库）。
- 回收报告用 `--redact`，并且报告只进 `engineering-log/attachments/`（Git 忽略）；不要把环境变量的绝对路径值或未授权真实队伍日志写进报告、Issue 或 PR。
- 不要为了凑样本去搜索用户电脑其他目录、联网下载未授权样本、下载或运行 owlet、或代替用户同意 CTRE EULA。

### 4.3 操作步骤

1. 把 `.wpilog` / `.hoot.wpilog` 放进 `WPILog_FIXTURE_DIR` 或 `HOOT_SAMPLE_DIR` 指向的目录（环境变量未设置时即默认目录）；原始 `.hoot` 放进 `HOOT_SAMPLE_DIR`。**不改任何代码。**
2. `npm run build -w @pathblender/core && node scripts/log-bench/run.mjs compat --out engineering-log/attachments/<任务>/compat.json`。
3. 逐类读报告：`verified` 计通过；`missing` 记缺件；`parse-failed` / `failed` 是错误，带失败类与证据字段；`.hoot` 只有头部判定。
4. 大型日志同时跑 `npm test -w @pathblender/core -- test/wpilog.test.ts test/hoot-samples.test.ts`：对应的 `skipIf` 门控会自动从「跳过」变为「执行」。
5. 桌面端到端：由用户本人在桌面 App 内导入该 `.hoot`，阅读并同意 owlet EULA 后完成下载与转换；把转换产物放回 `HOOT_SAMPLE_DIR` 再跑一次 `compat`。只有这一步能把 L3 的桌面端到端从 `unverified` 改为已验，脚本与测试都不替代。
6. 把命令退出码、各类计数、跳过数与跳过原因记入当天工程日志；跳过不算通过。

## 5. 合成生态矩阵（`packages/core/test/log-compat.test.ts`）

| 组 | 用例 | 钉住的事实 |
| --- | --- | --- |
| AdvantageKit / WPILib | `AdvantageKit` 扩展头；裸名 schema；`/RealOutputs/…`、`/Odometry/…`、`DriverStation/Enabled`+`Autonomous` | `advantageKit=true`；两实跑位姿并列 5 分按名字排序，诱饵 −1 分垫底 |
| | protobuf `Pose2d`（手写 `FileDescriptorProto`，`wpi.math` 包） | 候选类型 `proto-pose`，解码 x / y / 航向，提取闭式 |
| | `struct:Pose2d[]`（Field2d 形态，3 元素） | `elementCount=3`，预览首/中/末，按元素下标提取 |
| | `double[]` + `{"unit":"m/cm/in/ft"}`；`deg` 航向；2 元素无航向；4 元素 | `unitHint`、`outOfFieldRange`、精确换算；无航向显式告警；4 元素不作候选 |
| | `Pose3d` 确定性桩 | 取出 x / y，`hasHeading=false`，提取带 "heading missing" |
| | `SetMetadata` 后到 | 元数据在数据记录之后写入仍生效 |
| 命名与诱饵 | 6 个实跑名 × 8 个诱饵名，诱饵 101 点 20 s，实跑 3 点 0.2 s | `likelyTarget` 全对；实跑 4 分全部排在诱饵 1 分之前；提取诱饵带告警 |
| CTRE Phoenix 6 | 144 个 `Phoenix6/<device>/<signal>` 非位姿信号（double / int64 / boolean / raw / float / uint32）+ 非位姿 `double[]` | 0 候选、0 时段、0 坏时间戳告警、不崩溃、扫描 ≤ 3；`.hoot.wpilog` 文件名路由 |
| | 同上混入 NT 里程计位姿 + `DS:enabled`/`DS:autonomous` | 1 候选，时段来源 `DS:enabled/DS:autonomous`，提取与往返闭式 |
| DS 回退与损坏 | 三级回退、多时段、无时段（手动范围）、无位姿源 | 时段与来源标签闭式；无信号返回空且手动范围可用 |
| | 乱序、重复（后写为准）、NaN 记录、截断尾、坏时间戳 | 排序与去重闭式；告警文本精确；验证链记为失败类而之前数据完整 |
| | 1 / 4 / 16 / 64 候选 | 一次 inspect 恒为 3 次扫描；一次候选提取恒为 1 次（#454 / #462） |
| | 带缺口的轨迹 | 缺口往返保留；缺口两侧样本只对非缺口邻居差分 |
| `.hoot` 探测 | 常量、文件名大小写与裸点文件、0 / 70 / 71 字节、compliancy 0 / 5 / 6 / 21 / 255、只读偏移 70 | 判定与边界闭式；桌面端到端恒 `unverified` |
| 验证链 | 17 项负对照、健康检测器直测、哈希不符、已提交样本、非 WPILOG | 探测器可失败；已提交样本 73 条目 / 3 schema / 3 次扫描；摘要与 README 登记一致 |

复跑：

```sh
npm run build -w @pathblender/core
npm test -w @pathblender/core -- test/log-compat.test.ts
```

## 6. 红线与仓库卫生

- 样本范围严格限定在仓库已提交样本与两个环境变量目录；发现逻辑不跟随符号链接、不进入点开头目录。
- `.hoot` 永远只做只读头部探测；owlet 的下载、转换与 EULA 只属于用户在桌面 App 内的操作。
- 真实样本、机器相关耗时与报告明细只进私有证据目录；本目录只提交源码与本说明。
- 一切外部文件都是不可信输入：验证链只把它们交给产品的容错解析器，不执行、不加载其中任何内容。
