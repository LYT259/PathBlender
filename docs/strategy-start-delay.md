# 自动起步延迟优化（第二阶段第一批 · 12）交接文档

模块位置：`packages/core/src/strategy/`（本任务新增 5 个文件，均为纯函数、零 DOM、零 IO）。

| 文件 | 职责 |
| --- | --- |
| `delay-contract.ts` | 12 / 13 共用的结构类型 `DelayPickedRoute` / `DelayAssessment` / `DelayEvaluate` 与理由码 |
| `delay-replay.ts` | 把一个起步延迟施加到 `SessionTrajectory`（不改动输入），重建 picks / 会话 |
| `candidate-evaluator.ts` | `createCandidateEvaluator(context)`：用生产检测器评估一组候选 |
| `delay-grid.ts` | 整数格、约束检查与排序比较器（不含任何评估） |
| `start-delay.ts` | `optimizeStartDelays(input, evaluate)`：搜索最少额外等待的起步方案 |

测试：`packages/core/test/strategy-delay-evaluator.test.ts`、`strategy-delay-optimizer.test.ts`、`strategy-delay-replay.test.ts`、`strategy-delay-segments.test.ts`（编排片段的原始值校验，#464）、`strategy-delay-input.test.ts`（坏起步延迟与损坏的编排对象，#469 #470）。

按派工约定，本分支**没有**改 `packages/core/src/index.ts`、公共 `types.ts`、`package.json` 与任何 UI。包级导出由 Codex 在统一验收时安排；在此之前从源码路径引用，例如 core 内部 `./strategy/start-delay`、测试中 `../src/strategy/start-delay`。

---

## 1. 范围与边界

- **只固定路线、只搜等待**：每队所选路线不变，搜索的是各车起步时刻能延后多少。13 负责路线枚举，14 独立复核检测器，本模块不碰二者。
- **只给建议**：`optimizeStartDelays` 返回新增对象，不改写会话、不触发自动保存、不接界面。
- **第一版不提前已有出发时刻**：格点是「当前起步 + k × 步长」，k ≥ 0。`slots.*.maxDelayS` 低于当前起步、或任何表达「提前」的输入，都按输入无效拒绝（见 §5.8）。
- **`clear` 的含义**：给定输入、检测器、公差与时限下未检出冲突。它**不是**实车安全承诺；结果里带固定英文 `disclaimer` 字段，界面自行本地化。

---

## 2. 12 / 13 共用契约

```ts
// delay-contract.ts（类型名带 Delay 前缀，结构与派工约定逐字段兼容）
interface DelayPickedRoute { slotId: string; routeId: string; robot: SessionTrajectory }
type DelayAssessmentStatus = 'clear' | 'conflict' | 'unknown' | 'invalid';
interface DelayAssessment {
  status: DelayAssessmentStatus;
  plannedPairs: number;         // 名义时间轴上有重叠的无序槽位对数
  tolerancePairs: number;       // 仅在公差滑移下才重叠的无序槽位对数（名义对不重复计入）
  boundsHits: number;           // detectFieldBounds 报告的区间数
  obstacleHits: number;         // detectObstacleCollisions 报告的区间数
  finishS: number | null;       // 已评估槽位的名义完赛时刻（activeEndT 最大值）；未知为 null
  minCenterDistanceM: number | null; // 名义时间轴最小中心距（米），不是保险杠净距；不足两车为 null
  reasons: readonly string[];   // 理由码，去重、顺序确定
}
type DelayEvaluate = (picks: readonly DelayPickedRoute[]) => DelayAssessment;
```

- **槽位身份**是 `slotId`（联盟中的一辆车），`routeId` 在槽位内唯一。同名文件、相同队号、换路线都不改变槽位身份。
- **每个候选由调用方准备好**：`robot` 是已完成配置、镜像与坐标变换的 `SessionTrajectory`，也就是 App.tsx 里经 `robotsForAlliance` → `withSeasonGeometry` 之后、进入可见集的那个对象。搜索中不做导入、不做对齐。
- `robot` 带着**当前**起步延迟：legacy 车读 `startDelayS`，编排车读第一段 `waitBeforeS`（core 的 `resolveSequence` 只认首段等待）。
- 13 的搜索入口在自己的分支用本地结构类型显式接收 `evaluate: Evaluate` 即可，不需要引用本分支的文件；两边都不复制对方的风险判断。

---

## 3. 候选评估器 `createCandidateEvaluator(context)`

### 3.1 上下文

```ts
interface DelayEvaluatorContext {
  field: FieldPackage;                       // 生效场地（变体/风格已应用）
  fieldVariant: 'welded' | 'andymark';       // 构造变体 → 障碍物外壳
  toleranceS: number;                        // 每车 ±δ 起步窗口，0 ≤ δ ≤ 1（SESSION_TOLERANCE_MAX_S）
  deadlineS: number;                         // 阶段截止（秒）；调用方传入，不假设赛季固定时长
  deadlineMarginS?: number;                  // 完赛落在截止前该裕度内时给出提示理由码，默认 0
  expectedSlotIds?: readonly string[];       // 必须到齐的槽位；缺席 → unknown + missing-slot
  timingUncertainty?: 'caveat' | 'unknown';  // 时间依据不确定时的策略，默认 'caveat'
  steps?: Partial<DelayEvaluatorSteps>;      // 检测步长覆盖，默认即生产值
}
```

`validateEvaluatorContext(context)` 返回问题列表；`createCandidateEvaluator` 在列表非空时抛 `TypeError`。**公差在创建时绑定**：优化器只拿到 `Evaluate` 函数，既看不到也改不了它。

返回值是可调用的 `DelayCandidateEvaluator`：

- `evaluate(picks)` → 契约里的 `DelayAssessment`；
- `evaluate.detail(picks)` → `DelayAssessmentDetail`（ assessment + 原始检测区间 + 逐槽位 / 逐车对判定 + `conditions`）；编排车的槽位报告在有问题时带 `segmentIssues[]`（`{ index, segmentId, code }`，按片段顺序，`index` 从 0 起）；
- `evaluate.conditions` → `{ toleranceS, deadlineS, deadlineMarginS, fieldVariant, obstacleCount, steps, timingUncertainty }`，供界面展示「时限约束与所采用的裕度口径」。

### 3.2 评估流程：与 App.tsx 同一组检测器

对通过完整性检查、可见且非空编排的槽位，按 App.tsx 检查可见集的同一方式运行：

| 检查 | 调用 | 默认步长 |
| --- | --- | --- |
| 车对碰撞（名义 + 公差） | `detectCollisions(visible, { stepS, toleranceS: δ > 0 ? δ : undefined })` | 0.02 s |
| 场地边界 | `detectFieldBounds(visible, field, { stepS })` | 0.05 s |
| 场地障碍物 | `detectObstacleCollisions(visible, obstaclesForField(field, fieldVariant), { stepS })` | 0.05 s |
| 名义最小中心距 | `minimumSeparation(visible, { stepS })` | 0.05 s |

`minimumSeparation` 只提供 `minCenterDistanceM`，**不参与任何碰撞判定**。

### 3.2.1 编排先于归一化校验（#464；#469、#470 补齐）

core 的回放层会**有意自愈**损坏的编排：`resolveSequence` 把非有限或负的等待当作 0，`playS` 不是有限正数时播放整条路线，片段的 `routeId` 解析不到时回退到槽位当前轨迹；遇到根本不是对象数组的 `sequence` 则直接抛错。回放这么做是对的，评估不行——在被悄悄修过的编排上打分，评的就不是调用方给出的方案。所以评估器对编排车**先读结构，再读每个原始片段**，只有结构完好、全部合法且可解析的编排才会进入 `resolveSequence`：

| 顺序 | 检查 | 合法域 | 不合法时 |
| --- | --- | --- | --- |
| 1 | `sequence` 的结构（`sequenceStructureIssue`） | 省略（legacy 车），或一个对象且 `segments` 是**对象数组**（空数组合法，见下） | `invalid-picks:<slot>`；片段位置不是对象时槽位报告的 `segmentIssues[]` 列出每个位置（`segmentId` 为空串） |
| 2 | 每段的 `waitBeforeS` | 有限数且 ≥ 0（**每一段**，不只首段；与 `readSequence`、web 编排器等所有写入口一致） | 首段：`bad-delay:<slot>`；其余：`bad-segment-wait:<slot>#<index>` |
| 3 | 每段的 `playS` | 省略，或有限数且 > 0（≥ 路线时长即播放整条，沿用原约定） | `bad-segment-play:<slot>#<index>` |
| 4 | 每段的 `routeId`（`unresolvedSegments`） | 是字符串，且在本槽位 `routeOptions` 里，且**回放层会取用的那一条**（首个 id 相同的条目）带轨迹对象 | `unresolved-segment:<slot>`（unknown） |

- 结构损坏 → 该槽位 `invalid`，不进检测器；其它槽位照常评估与报告，已检出的冲突照常保留（见 §3.3）。`sequence` 为 null / 数字 / 字符串 / 数组、`segments` 不是数组、`segments` 里有空位（稀疏数组）或不是对象的元素，都属此类——在 #470 之前，这些形状会让评估器与优化器抛 `TypeError`，稀疏空位曾被归为「解析不到」。
- 非法等待或裁剪 → 该槽位 `invalid`，不进检测器。
- 同一槽位既有非法值又有解析不到的引用时，两条理由都列出，`invalid` 在前。
- `routeOptions` 不是对象数组，或含非对象条目时，整份路线库按「无法解析」处理（`resolveSequence` 读到它会抛错）。`routeOptions` 整个省略时所有引用都解析不到。
- **内存对象损坏 ≠ 正常用户文件**（判定依据是 `deserializeSession` 的实际行为，测试用真实序列化往返钉住）：文件里的 `sequence: null`、`segments` 非数组会被加载层丢弃（机器人按 legacy 车加载，评估为 `clear`）；片段不是对象、或缺字符串 `id` / `routeId` 的文件被加载层整体拒绝（`invalid auto sequence`）；JSON 带不了 NaN，手工改出的 `null` 等待被加载层钳成 0（评估的是产品实际会播放的值）。所以内存里出现这些形状只可能是被改写或手工构造的对象，按**损坏**处理。反过来，两样东西会从文件原样进入内存：**悬空路线引用**（库被编辑或删除之后）与 **legacy 车的 `startDelayS`**（`deserializeSession` 原样取用，手改成 −1、字符串或 null 都会留存）。前者是「无法判定」（unknown），后者是「非法」（`bad-delay`，见 #469）。
- 省略 `playS`、`playS` 等于或长于路线时长、以及真正的截断（播放前 `playS` 秒后停在切点）都按原约定保留，行为不变；legacy 车（省略 `sequence`）带不带 `routeOptions` 都照常评估。
- 共享读取函数都在 `delay-contract.ts`，评估器、优化器与回放入口共用同一份规则：`sequenceStructureIssue(sequence)`（结构）、`rawSegmentIssues(sequence)`（原始值）、`unresolvedSegments(robot)`（引用）。

### 3.3 状态判定与优先级

```
conflict  >  invalid  >  unknown  >  clear
```

- **conflict**：至少一项已知违规——名义车对、纯公差车对、越界区间、障碍区间、某车名义完赛超过时限。
- **invalid**：输入无法评估——畸形 picks、无样本、非有限值、时间倒序、`durationS` 与末样本不符、几何非法、起步延迟非法、编排对象结构损坏、编排片段的等待或播放时长非法（§3.2.1）。
- **unknown**：无法判定——预期槽位缺席、槽位隐藏、空编排、片段无法解析、实跑参考、（策略为 `unknown` 时）时间依据不确定。
- **clear**：以上都没有。理由码此时只剩提示类。

已知冲突优先于 unknown / invalid：某车数据坏掉或被隐藏时，另外两车之间已检出的碰撞**仍然报 `conflict`**，理由码同时列出数据问题，不吞掉已知冲突。

### 3.4 计数口径

- **车对按无序槽位对去重**，以 `slotId` 为键（即使两个槽位共用同一轨迹对象、同一 `trajectory.id`，内部也会先换成唯一扫描 id 再映射回槽位）。同一对车有多个重叠区间只算一对。
- **名义重叠优先**：一对车只要有一个 `planned` 区间，就只计入 `plannedPairs`，不再计入 `tolerancePairs`。
- **边界与障碍按对应检测器报告的区间数计**。
- **未知填 `null`，不伪造 0**：不足两车时 `minCenterDistanceM` 为 `null`；没有任何已评估槽位时 `finishS` 为 `null`。

### 3.5 时限与裕度口径

- **名义完赛**：`finishS` = 已评估槽位 `activeEndT` 的最大值；`detail.slots[i]` 给出每车的 `startS` / `endS`。
- **硬约束**：某车 `endS > deadlineS + 1e-6` 即冲突（与 `checkSequenceTiming` 同一容差），理由码 `finish-over-deadline:<slotId>`。完赛恰好等于时限**可行**。
- **裕度**：`deadlineMarginS > 0` 且 `finishS ≥ deadlineS − deadlineMarginS` 时追加提示理由码 `within-deadline-margin`，不改变状态。

### 3.6 公差语义

- `toleranceS` 是检测器的**每车 ±δ 起步窗口**，检测器在相对起步 ±2δ 的格点上重扫。它不是相对公差：两车各滑 δ，相对滑移可达 2δ。例：两车纸面需要 1.35 s 的起步差才能错开，δ = 0.3 时需要 1.35 + 2 × 0.3 = 1.95 s。
- 只要 δ > 0，**仅在公差下碰撞就是 `conflict`**，不会被当成可行。
- 优化器没有公差旋钮；公差只由评估器上下文决定。

### 3.7 理由码一览（供界面映射）

格式为 `code` 或 `code:<slotId>`；码内不含冒号，`parseDelayReason` 按第一个冒号切分，其余原样是槽位 id。指向编排中**某一个片段**的码（`bad-segment-wait`、`bad-segment-play`）再在槽位 id 后接从 0 起的片段序号：`code:<slotId>#<index>`；`parseDelayReason` 对这两个码把序号拆成 `segmentIndex` 返回，其它码不拆（槽位 id 本身以 `#数字` 结尾也原样保留）。

| 类别 | 码 | 含义 |
| --- | --- | --- |
| 冲突 | `planned-collision` | 至少一对名义碰撞 |
| 冲突 | `tolerance-collision` | 至少一对仅公差碰撞 |
| 冲突 | `out-of-bounds` | 至少一个越界区间 |
| 冲突 | `obstacle-collision` | 至少一个障碍物区间 |
| 冲突 | `finish-over-deadline:<slot>` | 该车名义完赛超过时限 |
| 无效 | `invalid-picks` / `invalid-picks:<slot|#index>` | 空列表、畸形 pick、重复槽位，以及编排对象结构损坏（`sequence` 为 null / 非对象、`segments` 非数组、片段不是对象，含稀疏空位；#470） |
| 无效 | `no-samples:<slot>` | 播放的轨迹没有样本 |
| 无效 | `non-finite-sample:<slot>` | 样本含非有限数 |
| 无效 | `non-monotonic-time:<slot>` | 样本时间倒序 |
| 无效 | `bad-duration:<slot>` | `durationS` 非有限 / 为负 / 与末样本不符 |
| 无效 | `bad-geometry:<slot>` | 保险杠几何非有限或非正 |
| 无效 | `bad-delay:<slot>` | 起步延迟或首段等待非有限 / 为负（legacy 车的 `startDelayS` 可以是手改文件留下的任何值） |
| 无效 | `bad-segment-wait:<slot>#<index>` | 首段之后某个片段的 `waitBeforeS` 不是有限数且 ≥ 0（#464） |
| 无效 | `bad-segment-play:<slot>#<index>` | 某个片段的 `playS` 给了但不是有限数且 > 0，属非法裁剪（#464） |
| 不确定 | `missing-slot:<slot>` | 预期槽位缺席 |
| 不确定 | `invisible-slot:<slot>` | 槽位隐藏，不参与检查 |
| 不确定 | `empty-arrangement:<slot>` | 编排为空，没有在跑自动 |
| 不确定 | `unresolved-segment:<slot>` | 编排片段的 `routeId` 解析不到：缺失、不是字符串、库里没有同名条目、首个同名条目不带轨迹，或路线库本身不可读；不会改用槽位当前轨迹 |
| 不确定 | `logged-reference:<slot>` | 实跑参考（WPILOG 或 `timingSource: 'logged'`） |
| 不确定 | `timing-uncertain:<slot>` | 时间依据不是完整导入配置（见 §3.1 策略） |
| 提示 | `within-deadline-margin` | 完赛落在截止裕度内 |
| 提示 | `mixed-alliance` | 已评估槽位不属同一联盟 |
| 提示 | `delay-fields-out-of-sync:<slot>` | 编排的 `startDelayS` 与首段等待不一致；按首段等待播放 |

---

## 4. 起步延迟优化器 `optimizeStartDelays(input, evaluate)`

### 4.1 输入

```ts
interface OptimizeStartDelaysInput {
  picks: readonly DelayPickedRoute[];        // 每槽位一条，带当前起步延迟；不会被修改
  stepS: number;                             // 离散步长（秒），≥ 0.001
  slots?: Readonly<Record<string, {
    locked?: boolean;                        // 锁定：保持当前起步
    maxDelayS?: number;                      // 绝对最晚起步（秒），不得低于当前
    maxAddedWaitS?: number;                  // 该车最大新增等待（秒），二者取更紧者
  }>>;
  prioritySlotIds?: readonly string[];       // 软约束：优先出发的车（见 §4.4）
  startNoLaterThan?: readonly (readonly [string, string])[]; // 硬约束：a 起步不晚于 b
  deadlineS?: number;                        // 硬约束：每车名义完赛 ≤ 该值（+1e-6），并约束格范围
  maxTotalWaitS?: number;                    // 硬约束：新增等待之和 ≤ 该值
  maxCount?: number;                         // 返回数量，默认 1
  budget?: { maxEvaluations?: number; maxVisited?: number }; // 确定性预算
  maxGridPoints?: number;                    // 格点数上限，默认 1e6
  signal?: { readonly aborted: boolean };    // 取消（AbortSignal 的结构子集）
  alliance?: Alliance;                       // 允许延后的联盟；对手车原地不动但照常参与评估
}
```

时间单位一律为秒。`evaluate` 即 §2 的 `Evaluate`——优化器对它是黑盒。

### 4.2 整数格与范围推导

- 槽位 i 的起步 `current_i + k_i · stepS`，k 为整数，绝对延迟由 k 一次算出，**不做浮点累加**。当前起步可以是任意实数（例如 0.37 s），格点以它为锚。
- 每车最大步数 `maxSteps_i` 取以下上界的最小值：`maxDelayS`、`maxAddedWaitS`、`deadlineS`（完赛 ≤ 截止所需）、锁定 / 对手（0）。
- 一个可变槽位若没有任何上界 → 输入无效 `unbounded-range:<slot>`。
- 某车即便保持当前起步也超过时限 → `no-solution`（`deadline-infeasible:<slot>`），这是格上的完整证明，不是截断。
- `gridPoints = Π(maxSteps + 1)`，饱和计算；超过 `maxGridPoints` 时在搜索前拒绝（`grid-too-large`），不会溢出成一个很小的数。

### 4.3 搜索：按新增等待总步数逐层加深

```
level 0：原方案（基准，已评估）
level W = 1, 2, …：枚举所有 Σk = W 的向量，字典序，每层枚举完整
```

- 某层枚举完且可行解数 ≥ `maxCount` 即停：更低总等待的向量已全部看过，这一层也已看完，所以**所得即全局最优**（按 §4.4 排序）。
- 整个格（受 `maxTotalWaitS` 截止）都看完仍无可行解 → `no-solution`，同样是完整证明。
- **剪枝只有格上的事实**：范围、时限、先后约束、总等待上限、预算。评估器的输出不用于剪枝——延迟不单调减少冲突，而且生产检测器是采样式的（越界 / 障碍 0.05 s 步长），采样相位随延迟移动，边界擦碰的结论可能随延迟变化，所以不能假定「越界 / 撞障碍与延迟无关」。
- **损坏的方案不搜索**（#464；#469、#470 补齐）。格点锚在「当前起步」上，而施加延迟改写的是**首段等待**，core 的回放层又会把损坏的编排悄悄修好、解析不到时改播当前轨迹，所以优化器**自己先读每个槽位**（`readSlot`，规则与评估器共用 §3.2.1 的三个读取函数），在任何回放层代码碰到它之前，按下面的顺序拒绝：
  1. **结构损坏，或 legacy 车的 `startDelayS` 不是有限数且 ≥ 0** → `bad-robot-timing:<slot>`。前者 `resolveSequence` 会抛错；后者是 core 原样取用的一个起步延迟（`deserializeSession` 不校验，手改过的会话文件会留下 −1、null 或字符串）。修复前前者让优化器抛 `TypeError`、后者抛 `RangeError`（#469、#470）。
  2. **原始片段的非法等待或裁剪**（`rawSegmentIssues`）→ `bad-delay:<slot>` / `bad-segment-wait:<slot>#<index>` / `bad-segment-play:<slot>#<index>`。
  3. **解析不到的路线引用**（`unresolvedSegments`）→ `unresolved-segment:<slot>`。它的跨度只能来自回放层改播的当前轨迹；修复前这样的方案在回退轨迹超过时限时会被误报成 `no-solution`（`deadline-infeasible`），宽松评估器下还会按回退轨迹建格搜出推荐。

  以上都与评估器无关——即使传入的 `evaluate` 对任何输入都说 `clear` 也一样拒绝。**被拒的槽位不建格、不推范围、不下时限结论**（`stepsPerSlot` 里 `maxSteps` 为 0，统计量保持有限）；基准仍只评估一次（`search.evaluated` 为 1，交给评估器的是原始 picks），`solutions` 为空，`baseline.feasible` 恒为 `false`，`baseline.assessment` 是评估器对原始 picks 的结论（别处的已知冲突留在这里），`baseline.starts` 每槽一行——被拒槽位只报读得到的东西：legacy 车的起步照实写（−1 就是 −1，不是数字就是 `NaN`），完赛在起步与跨度都是有限数时才给出，否则 `NaN`。
  4. 基准理由里含与延迟无关的「无法评估」码（`missing-slot`、`invisible-slot`、`empty-arrangement`、`unresolved-segment`、`logged-reference`）时报 `invalid-input`（`baseline-unknown`），不把预算烧在一个永远不可能 clear 的格上。
  5. 基准理由里含任一「无效输入」族代码（`DELAY_INVALID_INPUT`：`invalid-picks`、`no-samples`、`non-finite-sample`、`non-monotonic-time`、`bad-duration`、`bad-geometry`、`bad-delay`、`bad-segment-wait`、`bad-segment-play`）时报 `invalid-input`（`baseline-invalid` + 基准理由）。**不看状态**：另一处已知冲突会把状态抬成 `conflict`，但数据不是延后几秒能修好的；冲突仍留在 `baseline.assessment` 里。

  五种情况下都只评估基准一次（`search.evaluated` 为 1），`solutions` 为空。前三种是优化器自检，`issues` 只列自检出的码；隐藏槽位不在自检之列（评估器把隐藏槽位搁置不看），但优化器要重建每个槽位，所以结构损坏的隐藏槽位同样被第 1 条拒绝，`invisible-slot` 留在基准里。

### 4.4 排序（稳定，各层级逐级比较）

1. 新增等待**总和**（Σk）；
2. 优先车上的新增等待之和（`prioritySlotIds`，软约束「尽量不动优先出发的车」）；
3. **单车最大**新增等待；
4. **完成时间**（最晚完赛车的 `activeEndT`）；
5. 稳定槽位序：k 向量按槽位顺序字典序升序（并列时让靠后的槽位等待）。

原方案已满足全部硬条件时**保留原方案**（`baseline-kept`），不搜索。

### 4.5 同时满足的硬约束

可行（评估器 `clear`）、锁定与对手车不动、每车范围、先后约束、每车完赛 ≤ 时限（用 `activeEndT` 校验，+1e-6 s）、总等待上限。任一不满足即不是解。

**未知耗时与已知超时分开**：评估器给 `unknown` 的向量不是可行解，计入 `search.assessments.unknown`；完赛超过时限是 `conflict`（`finish-over-deadline`）。

### 4.6 结果与搜索统计

```ts
interface OptimizeStartDelaysResult {
  status: 'solved' | 'no-solution' | 'truncated' | 'cancelled' | 'invalid-input';
  stopReason: 'baseline-kept' | 'optimal-found' | 'no-solution' | 'budget-exhausted'
            | 'cancelled' | 'invalid-input' | 'grid-too-large';
  exhaustive: boolean;   // 停止规则已定论（最优已证 / 格上无解）；预算或取消后为 false
  baseline: { starts; assessment; feasible };   // 原始基准，任何结构性结果都带；被拒时 feasible 为 false
  solutions: readonly DelaySolution[];           // 已排序，含绝对起步时刻与各项评估
  search: DelaySearchStats;                      // 规模、已评估数、是否穷尽
  issues: readonly string[];                     // 输入无效或无解的原因
  disclaimer: string;
}
```

`DelaySolution`：`rank`、`delays`（按 slotId 的绝对起步）、`starts[]`（`slotId / routeId / previousDelayS / delayS / addedWaitS / finishS`）、`totalAddedWaitS`、`priorityAddedWaitS`、`maxAddedWaitS`、`finishS`、`levelSteps`、`assessment`、`optimal`。

`starts[]` 每槽一行，`baseline.starts` 也一样。解里的 `finishS` 是施加延迟后 `activeEndT` 的实测值；`baseline.starts` 中被优化器拒绝的槽位只报读得到的值——起步照实写（不是数字时为 `NaN`），起步或跨度不是有限数时 `finishS` 为 `NaN`。解里永远不会出现被拒的槽位。

`DelaySearchStats`：`slotCount`、`variableSlotCount`、`lockedSlotIds`、`opponentSlotIds`、`stepsPerSlot[]`、`gridPoints`、`latticeSteps`、`levelCap`、`levelsCompleted`、`visited`、`skipped`、`evaluated`、`feasible`、`assessments`（按状态计数）、`budget`。结果里**没有墙钟时间**，重复运行逐字段一致。

`solutions[].optimal`：总等待更少的向量已全部枚举且本解所在层已完整枚举时为 `true`。截断或取消时，已完成层里的解仍为 `true`，被截断那一层里捡到的解为 `false`。

### 4.7 分别报告

| 情形 | `status` | `stopReason` | `exhaustive` |
| --- | --- | --- | --- |
| 原方案已可行 | `solved` | `baseline-kept` | `true` |
| 找到并证明最优 | `solved` | `optimal-found` | `true` |
| 格上无解 | `no-solution` | `no-solution` | `true` |
| 预算用尽 | `truncated` | `budget-exhausted` | `false` |
| 取消 | `cancelled` | `cancelled` | `false` |
| 输入无效 | `invalid-input` | `invalid-input` / `grid-too-large` | `false` |

截断后不声称全局最优，也不声称全局无解。

### 4.8 输入校验（`issues` 里的码）

`picks-missing`、`invalid-pick:<i>`、`duplicate-slot:<slot>`、`evaluate-missing`、`step-invalid`、`step-too-small`、`slot-rules-invalid[:<slot>]`、`unknown-slot-rule:<slot>`、`unknown-priority-slot:<id>`、`bad-order-constraint:<i>`、`deadline-invalid`、`max-total-wait-invalid`、`max-count-invalid`、`budget-invalid`、`max-grid-points-invalid`、`signal-invalid`、`alliance-ambiguous`（picks 跨两个联盟而未指定 `alliance`）、`max-below-current:<slot>`、`unbounded-range:<slot>`、`baseline-invalid`、`baseline-unknown`、`grid-too-large:<latticeSteps>`、`deadline-infeasible:<slot>` + `no-lattice-point-meets-the-deadline`，以及优化器自检出的码（§4.3）：`bad-robot-timing:<slot>`（编排对象结构损坏，或 legacy 车的 `startDelayS` 不是有限数且 ≥ 0；该槽位不再附带任何范围或时限的码）、`bad-delay:<slot>` / `bad-segment-wait:<slot>#<index>` / `bad-segment-play:<slot>#<index>`（#464）、`unresolved-segment:<slot>`（解析不到的路线引用）。

### 4.9 默认值

`maxCount` 1；`budget.maxEvaluations` 5000；`budget.maxVisited` 200 000；`maxGridPoints` 1 000 000；最小步长 0.001 s。预算只按计数，不按墙钟。

---

## 5. 施加延迟与重建会话（`delay-replay.ts`）

这一组是把方案落成对象的入口，不是判定入口：遇到无法照写的对象就**抛出有文档的错误**，绝不悄悄修好、编造或改用当前轨迹（#469、#470）。

- `currentStartDelayS(robot)`：生效起步 = `activeStartT`（编排取首段等待）。
- `activeSpanS(robot)`：生效起步到完赛的跨度，与延迟无关（编排内的等待与裁剪都在跨度里）。

这两个是**读取器**：报的是 core 时间轴实际采用的时序。结构损坏的编排抛 `TypeError`（下表）；结构完好但有非法等待值的编排，它们照旧报回放层会播放的值（修过的那个）——拒绝非法值是判定入口（评估器、优化器）和会把它留下来的重建入口的事，不是读取器的事。
- `withStartDelay(robot, delayS)`：返回副本，**不改动输入**。legacy 车只写 `startDelayS`；编排车同时写 `startDelayS` 与**第一段** `waitBeforeS`——与 `serializeSession`、`deserializeSession`、web 的 `applySequenceSegments` 的同步规则一致。后段等待、`playS` 裁剪、片段 `id` 与 `routeId` 原样保留（解析不到的引用也原样保留，不替换）。显式空编排保持为空。
- `rebuildPicksWithDelays(picks, delays)` / `rebuildSessionRobots(picks, delays)`：按槽位 id 的**绝对**延迟重建 picks / 会话机器人。**先读完全部 picks 再动手**，损坏的机器人留在列表里也不会出现半重建的结果。`delays` 里没有的槽位保持当前起步——**按原样读取**（legacy 车读 `startDelayS`，编排读原始首段等待，空编排读 0），不用回放层修过的值。
- `slotAlliance(robot)`：`teamAlliance`（未设 ≡ blue）。

抛错约定（都是明示的契约，测试逐一钉住）：

| 情形 | 异常 |
| --- | --- |
| `delayS` 不是有限非负数；`delays` 指向未知槽位；省略槽位的当前起步（原样）不是有限非负数 | `RangeError`（后两种点名槽位，如 `delay for slot C must be …`、`delay given for unknown slot: Z`） |
| 机器人的 `sequence` 不是对象数组（`sequenceStructureIssue` 判定） | `TypeError`，消息说明是哪种损坏（如 `structurally damaged robot sequence: segments is not an array`）；重建入口再点名槽位 |

修复前：稀疏空位经 `withStartDelay` 会凭空多出一个只有 `waitBeforeS` 的片段；`segments` 非数组时抛出的是 `resolveSequence` 里读不懂的 `TypeError`；省略槽位且首段等待为 `NaN` 时 `rebuildPicksWithDelays` 会把它洗成回放层播放的 0。

---

## 6. 调用示例

### 6.1 12 自用：评估器 + 优化器 + 还原会话

```ts
import { fieldById, withFieldVariant, detectCollisions } from '@pathblender/core';
import { createCandidateEvaluator } from './strategy/candidate-evaluator';
import { optimizeStartDelays } from './strategy/start-delay';
import { rebuildSessionRobots } from './strategy/delay-replay';

// 1) 调用方先备好候选：与 App.tsx 相同的派生 —— 联盟视图、赛季几何、可见且非空编排。
//    picks = robotsForAlliance(sourceRobots, alliance, field)
//              .map((robot) => withSeasonGeometry(robot, field.year))
//              .filter((robot) => robot.visible && !hasEmptyArrangement(robot))
//              .map((robot) => ({ slotId: robot.trajectory.id, routeId: robot.routeId ?? robot.trajectory.id, robot }));

// 2) 评估器绑定检查条件（公差在此固定，搜索改不了）。
const field = withFieldVariant(fieldById(fieldId), fieldVariant);
const evaluate = createCandidateEvaluator({
  field, fieldVariant,
  toleranceS: 0.3,          // 每车 ±0.3 s
  deadlineS: field.autoPeriodS,
  deadlineMarginS: 0.5,
  expectedSlotIds: picks.map((pick) => pick.slotId),
});

// 3) 搜索：锁定第二台车，第三台车优先出发，0.25 s 步长。
const result = optimizeStartDelays({
  picks, stepS: 0.25,
  deadlineS: field.autoPeriodS,
  slots: { [picks[1]!.slotId]: { locked: true } },
  prioritySlotIds: [picks[2]!.slotId],
  maxCount: 3,
  budget: { maxEvaluations: 2000 },
}, evaluate);

if (result.status === 'solved') {
  const best = result.solutions[0]!;
  // 谁延后多少：best.starts[].addedWaitS；原冲突：result.baseline.assessment；新评估：best.assessment
  // 4) 还原成具体会话（新增对象，原会话不动），需要时再跑原检测器复核。
  const robots = rebuildSessionRobots(picks, new Map(best.starts.map((start) => [start.slotId, start.delayS])));
  const conflicts = detectCollisions(robots, { toleranceS: 0.3 }); // []
} else {
  // no-solution / truncated / cancelled / invalid-input：看 result.issues 与 result.stopReason
}
```

**如何向用户解释一个方案**（全部来自结果对象，界面不需要再算）：

| 要回答的问题 | 取自 |
| --- | --- |
| 谁延后多少？ | `solution.starts[]`：每车 `previousDelayS → delayS`、`addedWaitS`；合计 `totalAddedWaitS`，最大 `maxAddedWaitS` |
| 原来有什么冲突？ | `result.baseline.assessment`（`plannedPairs / tolerancePairs / boundsHits / obstacleHits` 与理由码）；需要细节时对原 picks 调 `evaluate.detail()` |
| 现在呢？ | `solution.assessment`（可行解必为 `clear`，`reasons` 里只剩提示类码） |
| 牺牲了什么？ | 各车新增等待；完赛从 `baseline.starts` 的最晚完赛推到 `solution.finishS`；优先车是否被延后看 `priorityAddedWaitS` |
| 还剩什么不确定？ | `solution.assessment.reasons` 中的提示码（`timing-uncertain`、`within-deadline-margin`、`mixed-alliance`、`delay-fields-out-of-sync`）、`result.disclaimer`，以及被排除/锁定的车（`search.opponentSlotIds`、`search.lockedSlotIds`） |
| 这个结论有多可靠？ | `solution.optimal`、`result.exhaustive`、`result.stopReason`、`result.search.evaluated`；截断或取消时明确告知未穷尽 |

### 6.2 给 13：搜索入口显式接收 `evaluate`

```ts
// 13 分支里的本地结构类型（与 §2 逐字段兼容，不引用本分支文件）
type PickedRoute = { slotId: string; routeId: string; robot: SessionTrajectory };
type Assessment = { status: 'clear' | 'conflict' | 'unknown' | 'invalid'; /* … */ };
type Evaluate = (picks: readonly PickedRoute[]) => Assessment;

export function searchRoutes(input: RouteSearchInput, evaluate: Evaluate): RouteSearchResult {
  // 路线枚举 + 排序由 13 自己实现；对每个组合：
  //   const assessment = evaluate([{ slotId: 'A', routeId: 'A1', robot }, …]);
  // 不在 13 的生产代码里复制风险判断；'clear' 以外的状态都不是可行组合。
}
```

测试 `strategy-delay-optimizer.test.ts` 里的「a minimal enumerator over A × B × C routes takes the same Evaluate」给出一个 4 × 5 × 3 = 60 次评估的最小枚举器，可直接照搬验证结构兼容。

---

## 7. 共同联测样例（合成数据）

定义在四个测试文件里（文件名受派工限制不能共用 fixture，各自带一份相同的数据）：自定义场地 **16 m × 8 m、自动阶段 15 s**；直线轨迹、速度显式；保险杠 0.9 m × 0.9 m；`geometrySource: 'file'`、`timingSource: 'full-config'`。

| 槽位 | 路线 | 几何与速度 |
| --- | --- | --- |
| A（4 条） | A1 | (2,4)→(14,4)，6 s，2 m/s；t = 3 过场地中央 (8,4) |
| | A2 | (2,5.5)→(14,5.5)，6 s，2 m/s |
| | A3 | (2,4)→(14,4)，8 s，1.5 m/s；t = 4 过中央 |
| | A4 | (2,2)→(14,2)，6 s，2 m/s |
| B（5 条） | B1 | (8,1)→(8,7)，6 s，1 m/s；t = 3 过中央 —— **与 A1 同时交叉** |
| | B2 | (8,1)→(8,7)，3 s，2 m/s |
| | B3 | (5,1)→(5,7)，6 s，1 m/s |
| | B4 | (11,1)→(11,7)，6 s，1 m/s |
| | B5 | (8,7)→(8,1)，6 s，1 m/s；t = 3 过中央 |
| C（3 条） | C1 | (1,7)→(5,7)，4 s，1 m/s；**远离交叉点**（与 (8,4) 最近 4.24 m） |
| | C2 | (1,1)→(5,1)，4 s，1 m/s |
| | C3 | (15,7)→(11,7)，4 s，1 m/s |

- **已知不相交候选**：`A2 / B3 / C2`（名义最小中心距 √7.2 ≈ 2.683 m；δ ≤ 0.5 仍 clear，δ = 0.9 变为仅公差碰撞）。
- **障碍物 / 场地变体样例**：2025 REEFSCAPE 场地，机器人静止于 (1.201, 1.08)、朝向 90°，0.9 m 方块：welded 外壳下撞 `coral-station-blue-low`（SAT 深度 0.0817 m ≥ 0.0762），AndyMark 外壳下不撞（≈ 0.0704 m），两种变体都不出界。
- **编排片段样例**（`strategy-delay-segments.test.ts`，#464）：槽位 C 以自己的库路线 C2 组成编排——#464 的原型是「C2 整条，等 0.5 s，再播 C2 的前 0.2 s」（完赛 4.7 s，与 A2 / B3 不相交）；位置矩阵用三段版本（末段再等 0.25 s 后整条播放，完赛 8.95 s）。`lane` 是 C2 车道上的慢速车（(3,1)→(3.5,1)，4 s），t = 2 时在 (3.25,1)，与 C2 的 (3,1) 相撞，用来证明「库条目坏了却回退到槽位当前轨迹」会漏报真实碰撞。

---

## 8. 自测覆盖与实测

五个文件共 **251** 个用例（原有 60 + #464 新增 59 + #469 / #470 新增 132），全部使用生产检测器（可控回调仅用于钉住排序层级，以及证明优化器不依赖评估器也会拒绝损坏的输入）。原有覆盖：三车交叉、原方案已可行、锁定车、优先约束、先后约束、确切时限边界（完赛 = 时限可行，多一步不可行；某车已超时 → 无解证明）、仅在公差下碰撞、每车公差 ≠ 相对公差、静止占位（编排车停车等待挡道）、障碍物、场地变体、多段路线（首段等待同步、后段等待与 `playS` 保留）、异常步长、超大组合（溢出安全）、截断（评估预算与访问预算）、取消、输入不变、重复运行一致、会话序列化往返、**还原成会话后按 App.tsx 管线跑原检测器复核**（三个检测器的原始区间逐一相等）。

**编排片段回归**（`strategy-delay-segments.test.ts`）：#464 的三个反例（第二段等待 NaN / −1、第二段 `playS` NaN → `invalid` + 零解）与合法对照（`clear` + 锁定三车 `baseline-kept`）；首 / 中 / 末段的等待与 `playS`；非法值全表（±Infinity、负数、零 / −0、字符串、null、false）与合法值全表（省略、显式 undefined、短于 / 等于 / 长于路线时长）；解析不到的引用（首 / 中 / 末段）、同名库条目首条损坏、非法值与坏引用并存；**混合冲突**（另一处 A1 × B1 已知碰撞 + 非法片段 → `conflict` 且两条理由并列；首段等待 NaN 或 `startDelayS` NaN 叠加冲突 → `invalid-input`、零解、冲突仍在 `baseline.assessment`）；优化器自检（`evaluate` 恒 `clear` 也拒绝，且只把原始 picks 交给评估器一次）；合法多段回放（后段对象原样随格点传递、推荐解回放与评估一致）；输入不变（含 NaN）、预算无关（恒 1 次评估）、确定性；理由码语法与解析。#470 之后，解析不到的引用由优化器自检拒绝（`issues` 为 `unresolved-segment:<slot>`），不再走 `baseline-unknown`。

**坏延迟与损坏编排回归**（`strategy-delay-input.test.ts`，#469 #470）：

- #469：legacy 车 `startDelayS` 为 −1 / NaN / ±Infinity / 字符串 / null / undefined——评估器 `invalid` + `bad-delay`，叠加 A1 × B1 交叉时 `conflict` 且碰撞不丢；优化器 `invalid-input` + `bad-robot-timing:<slot>`、零解、只评估基准一次、`baseline.assessment` 为评估器原结论、`baseline.starts` 每槽一行（被拒车照实写起步、可算则给完赛否则 `NaN`）、`stepsPerSlot` 为 0、统计量有限；不附带 `max-below-current` / `unbounded-range` / 时限的码；宽松评估器下同样拒绝且只把原始 picks 交给它一次；锁定 / 反序 / 纯净与确定性。
- #470：16 种结构损坏形状（`sequence` 为 null / 数字 / 字符串 / 数组，`segments` 为数字 / null / 字符串 / 伪数组对象，稀疏 `Array(1)` / `Array(3)`，段间空位，null / 数字 / 字符串 / 布尔 / 数组片段）——评估器 `invalid` + `invalid-picks:<slot>`、槽位报告点名每个坏位置、与可调用形式一致；优化器 `invalid-input` + `bad-robot-timing:<slot>`、不读出任何数字；叠加交叉时碰撞不丢；宽松评估器同样拒绝；锁定与隐藏槽位同样读；与另一槽位的非法值并列点名；不改动损坏对象、重复一致。
- 共享读取：`sequenceStructureIssue` 的全表与「无异议」形状（legacy、空、带多余键）、`describeSequenceDamage` 文案、`rawSegmentIssues` 对损坏结构不产出值问题、`unresolvedSegments` 取回放层会播的那一条库条目。
- 空编排与合法省略：`segments: []` → `unknown` + `empty-arrangement`、优化器 `baseline-unknown`、施加延迟后保持为空；无 `sequence` 的 legacy 车带不带路线库都 `clear`；省略 `playS` 播放整条。
- 缺失或无效路线引用（10 例：`routeId` 省略 / 数字 / null / 库里没有、首个同名条目不带轨迹、路线库为数字 / null / 含非对象 / 省略、第二段悬空）——评估器 `unknown` + `unresolved-segment`，绝不按槽位当前轨迹判 `clear`（对照：所声称的路线确实与 B 相撞）；优化器自检拒绝、起步可读完赛 `NaN`、不建格；**回退轨迹超时不再误报 `no-solution`**；施加延迟时引用原样随行、不替换。
- 相关公开回放入口：16 种损坏形状下 `withStartDelay` / `rebuildPicksWithDelays` / `rebuildSessionRobots` 抛 `TypeError`（重建入口点名槽位）、`currentStartDelayS` / `activeSpanS` 抛 `TypeError`、不凭空造片段、不改动输入；先读完再建、未知槽位仍 `RangeError`；省略槽位遇非法当前起步抛点名 `RangeError` 而不是洗成 0；合法输入行为不变；两个读取器对「结构完好但首段等待非法」的编排仍报回放层采用的时序（与 `activeStartT` / `activeEndT` 一致），而评估器、优化器与重建入口拒绝该值。
- 内存损坏 ≠ 正常文件（真实 `serializeSession` → 手改 → `deserializeSession`）：`sequence: null` / `segments: 42` 的文件按 legacy 车加载后 `clear`；非对象片段、缺 `id` / `routeId` 的文件被加载层拒绝；`null` 等待被钳成 0 后按 0 评估；悬空引用与 legacy `startDelayS` −1 / 字符串 / null 从文件原样进入内存并分别得到 `unknown` 与 `invalid` / `invalid-input`。

**朴素穷举对照**：测试内独立实现整格笛卡尔积与最简排序，与优化器结果逐项相等（三车交叉、有界格前三名、两车无解）。

**三车耗时与评估次数**（本机 arm64，Node v26.13.1，vitest 4.1.12；耗时随机器与负载浮动，评估次数是确定值）：

| 场景 | 已评估 / 已访问 | 状态 | 实测耗时 |
| --- | --- | --- | --- |
| {A1, B1, C1}，步长 0.25，无公差 → B 延后 1.5 s | 84 / 84 | solved | 15–24 ms（≈ 0.18–0.29 ms/次） |
| 同上，δ = 0.3 → B 延后 2.0 s | 165 / 165 | solved | 54–70 ms（≈ 0.33–0.42 ms/次） |
| 三车各最多 1.0 s，125 点格，无解 | 125 / 125 | no-solution | ≈ 40 ms（≈ 0.31 ms/次） |

按 0.25 s 步长，第 W 层有 (W+1)(W+2)/2 个向量；默认预算 5000 次评估约对应 1.5–2 s 的最坏情况。

---

## 9. 明确未支持的情形与已知边界

- **不提前出发**：第一版格点只有 k ≥ 0；`maxDelayS` 低于当前起步按输入无效处理。
- **不换路线、不改等待编排内部**：只平移整台车的起步；编排内后段等待、`playS` 不参与搜索（13 负责路线，编排编辑属既有功能）。
- **对手车不延后**：只对 `alliance` 一方给出建议，对手车作为活动障碍物参与评估、原地不动。
- **实跑参考不作为候选**：`wpilog` 来源或 `timingSource: 'logged'` 的轨迹 → `unknown`。
- **评估器不做联盟视图 / 镜像 / 赛季几何**：这些由调用方在 App.tsx 同一派生管线里完成；core 测试无法引用 web 的 `robotsForAlliance`，所以「红方视图 + 单队镜像后的候选」这一路径本模块未直接测试，依赖调用方传入已派生对象。
- **检测器是采样式的**：越界 / 障碍 0.05 s、碰撞 0.02 s（公差路径另有 0.01 s 相对格）。边界擦碰的结论可能随采样相位变化，`clear` 只对给定步长成立。
- **两车都静止等待的时段不在扫描窗口内**：生产检测器从最早的活动起步开始扫描；若两车都尚未起步且停在同一位置，不会报（各自停在合法起步位，物理上不会重合，但这是既有检测器的边界）。
- **时间依据不确定默认只是提示**：`timingUncertainty: 'caveat'` 下 Choreo 等未知来源仍是 `clear` + `timing-uncertain` 理由码；要严格模式由调用方设 `'unknown'`。
- **墙钟不参与停止**：预算只按评估次数 / 访问次数；若调用方传入很慢的评估器，耗时由调用方自行控制。
- **未接入 `index.ts` / `package.json` 导出**：等 Codex 统一安排。
- **编排片段校验只认原始值**（#464）：评估器与优化器不做、也不代替编排编辑——片段不连续、`playS` 是否合理都不在判断之列，只拒绝写入口不会产出的非法值；合法省略与合法截断沿用回放层约定。
- **编辑器伪路线**：web 编排器对没有匹配库条目的 legacy 车使用伪路线 id `current:<trajectory id>`（由 `resolveSequence` 回退到槽位当前轨迹）。本评估器把不在 `routeOptions` 里的 id 一律记为 `unresolved-segment`（unknown），13 的候选检查则显式放行该伪路线。是否对齐由 Codex 在 12 × 13 联测时判断，本次未改。
- **判定入口不抛异常，落放入口抛明示异常**（#469、#470，第二批修复 · 28）：评估器与优化器对结构损坏的编排、非法的 legacy 起步延迟、解析不到的引用一律给出结论（§3.2.1、§4.3）；回放入口（§5）对结构损坏抛 `TypeError`、对非法延迟抛 `RangeError`。没有用最外层 `catch` 兜底：每一处都是先做结构判断再继续，其它异常照常抛出。
- **`sequence: null` 等形状在 core 其它入口的行为未改**：`resolveSequence` 把 null 当作 legacy 车、`hasEmptyArrangement` 对 null 抛错，这两处都在 `session.ts` / `auto-sequence.ts`，不在本模块范围；本模块只是保证自己不被它们波及。会话加载层不校验 legacy 车的 `startDelayS`（手改成负数或字符串会原样进入内存，产品回放与采样会受其影响），同样属于 `session.ts` 的范围，本次只保证策略评估如实拒绝。

## 10. 待实测 / 交接事项

- 真实三队路径文件夹上的耗时与评估次数（本模块只用合成数据自测）。
- 界面展示理由码的本地化映射（码表见 §3.7；`bad-segment-wait` / `bad-segment-play` 需要带片段序号展示；`invalid-picks:<slot>` 现在也用于编排对象结构损坏，`baseline.starts` 里被拒槽位的 `NaN` 需要显示为「不可读」而不是数字）。
- 12 的真实评估器与 13 的搜索入口的组合验证，由 Codex 统一进行；#464 修复后 12 与 13 对片段合法域的口径一致（任意段等待须有限且 ≥ 0；`playS` 须省略或有限且 > 0；引用须可解析到带轨迹的库条目）。
- #469、#470 已在第二批修复 · 28（分支 `fix/r2-delay-input`）处理，待 Codex 统一验收；13 若自行解析编排对象，其 `sequenceIssues` 的口径（结构损坏是否算 `invalid`）由联测对齐。
