# 多路线组合搜索与比较（第二阶段第一批 · 13）

模块位置：`packages/core/src/strategy/`，入口 `route-search.ts`（`searchRouteCombinations`），配套 `route-search-types.ts`（契约与输入输出类型、上限常量）、`route-search-candidates.ts`（候选状态校验与复核记录）、`route-search-order.ts`（排序与恒等）。
测试：`packages/core/test/strategy-routes.test.ts`（行为，49 例）、`packages/core/test/strategy-routes-verdict.test.ts`（评估结论边界，10 例，#465 回归）、`packages/core/test/strategy-routes-perf.test.ts`（耗时，5 例）。

本模块是纯函数、零 DOM、零 IO：输入每个机器人槽位的备选路线（已由调用方准备好的完整 `SessionTrajectory`）和一个评估回调，输出可复现、可解释的组合清单。它**不判断风险**——每个组合的状态、车对数、出界/障碍命中、完成时间与最小中心距全部来自回调；模块只负责枚举、过滤、排序、分组和计量。但它**用评估结论自身的证据核对结论**（#465）：判 `clear` 却带确认命中的组合不进推荐，判 `clear` 却计数不可读的组合不当作可行（见 §5）。本轮保留各车原有出发时间，不做任何延迟优化（延迟优化与正式评估器由 12 负责）。

按派工约定，本分支**没有**改动 `packages/core/src/index.ts`、公共 `types.ts`、`package.json` 或任何 UI 文件；包级导出由 Codex 在统一验收时安排。在那之前从 `packages/core/src/strategy/route-search.ts` 直接导入（构建产物在 `dist/strategy/route-search.js`）。

---

## 1. 与 12 共用的接口约定

12（`createCandidateEvaluator(context)`）与 13（`searchRouteCombinations(input, evaluate)`）在各自分支按同一结构实现，类型名不加前缀，结构兼容即可：

```ts
type PickedRoute = { slotId: string; routeId: string; robot: SessionTrajectory }
type Assessment = {
  status: 'clear' | 'conflict' | 'unknown' | 'invalid',
  plannedPairs: number, tolerancePairs: number,
  boundsHits: number, obstacleHits: number,
  finishS: number | null, minCenterDistanceM: number | null,
  reasons: readonly string[]
}
type Evaluate = (picks: readonly PickedRoute[]) => Assessment
```

| 约定 | 含义 |
| --- | --- |
| 槽位 ID | 代表联盟中的一台车。同名文件、相同队号或换路线都不改变槽位身份。 |
| 路线 ID | 在槽位内唯一；不同槽位可以复用同名路线 ID。 |
| 候选状态 | 已完成配置、镜像和坐标变换的完整 `SessionTrajectory`。搜索中**不重做**导入、对齐、镜像或配置应用。 |
| `clear` | 只代表给定输入与检测条件下未检出冲突，**不承诺实车安全**。搜索只推荐自身计数不矛盾的 `clear`：带名义车对、越界或障碍命中的 `clear` 按冲突处理，计数不可读的 `clear` 按 `unknown` 处理（§5）。 |
| 车对数 | 按无序槽位对去重；名义重叠优先，同一对不重复计入纯公差车对（`tolerancePairs` 只数"仅公差内重叠"的对）。`tolerancePairs` 按定义没有名义重叠，因此不算确认命中：`clear` + 仅公差车对仍可推荐，带 `tolerance-pairs` 备注。 |
| 边界与障碍 | 按对应检测器报告的区间数计。四个计数都必须是非负整数；`NaN`、负数、非整数或缺字段不会被当成 0 放行。 |
| `minCenterDistanceM` | 名义时间轴上的最小**中心距**，不是保险杠净距。 |
| 未知值 | 填 `null`，不伪造 0。排序时未知值不得获得优势（见 §5）。`finishS` / `minCenterDistanceM` 缺省是合法的未知；计数没有"未知"，不可读即不可信。 |

---

## 2. 输入

```ts
searchRouteCombinations(input: RouteSearchInput, evaluate: Evaluate): RouteSearchResult
```

| 字段 | 说明 |
| --- | --- |
| `slots` | 每个槽位一组备选：`{ slotId, options: [{ routeId, robot, label? }] }`。`label` 只用于显示，不参与身份。一个组合从每个槽位恰取一个选项。 |
| `current` | 当前选择，即基准方案（`PickedRoute[]`）。 |
| `locked` | 锁定的槽位/路线；被锁槽位的其他选项不枚举。 |
| `excluded` | 排除的槽位/路线。 |
| `limit` | 保留的前 K 项，默认 `10`（1–1000）。 |
| `budget` | `evaluate` 调用上限（**基准计入**），默认 `2000`（0–1 000 000）。 |
| `signal` | 可选取消；结构上只需要 `{ aborted: boolean; reason?: unknown }`，`AbortSignal` 直接满足，Core 类型不依赖 DOM/Node 全局。每次评估前检查。 |
| `expectedSlotIds` | 必须有候选的槽位；默认取 `current` 的槽位。 |
| `eligibility` | `allowHidden` / `allowLogged` / `allowMixedAlliance`，默认全为 `false`（见 §4）。 |
| `groupExamples` | 每个非推荐分组保留的示例记录数，默认 `20`（0–200）。 |

硬上限（超出即 `invalid-input`，不枚举）：槽位 ≤ 64、单槽选项 ≤ 5000、总选项 ≤ 50 000、`budget` ≤ 1 000 000；过滤后的组合数必须是安全整数，否则 `search-space-too-large`。有了这些上限加上惰性枚举与预算，笛卡尔积不会被物化，也不会溢出或无限循环。

### 调用方如何准备候选

候选必须沿用 App 自己的切换语义，而不是把备选的原始轨迹塞回机器人：

- **单路线候选**：沿用路线切换的做法——`sequence` 清空、`trajectory` 换成备选（保留槽位的 `id`/`teamNumber`/`teamName`/`displayName`）、`routeId` 设为备选 ID、`startDelayS` 保留槽位原值（红皮书 §6.8 / §16.1）。
- **当前编排候选**：把槽位当前状态原样作为一个选项（它的 `sequence` 引用槽位自己的 `routeOptions`）。
- 镜像、红方归一化、配置应用都应在准备阶段完成（参考 `session-alliance.ts` 的视图派生与 `applyProfileToRobot`）。

不满足这些约束的状态会被**显式拒绝**（§4），不会悄悄回退到别的路线。

---

## 3. 搜索过程

1. **结构校验**：槽位/路线 ID、锁与排除的引用、基准与预期槽位、数值选项。任何结构问题 → `invalid-input`，不评估。
2. **逐选项有效性**：无效状态、隐藏、实跑参考分别计数并列入 `optionIssues`（§4）。
3. **排除与锁定**：排除项计数后移出；锁定槽位只保留被锁路线（若该路线不可用，则记入 `blockedSlots`）。
4. **按联盟分组**：默认蓝、红各自成组独立搜索（组序固定为 blue、red），绝不把不同联盟的候选拼进同一推荐；`allowMixedAlliance` 时并为一个 `mixed` 组。某组里有槽位没有可用候选 → 该组空间为 0，槽位记入 `blockedSlots`。
5. **规模**：逐槽位相乘并做安全整数检查；溢出 → `invalid-input`。
6. **基准**：状态有效且预算允许时先评估一次（计入预算）。基准与枚举中的某组合逐槽 `(slotId, routeId)` 相同：
   - 机器人对象也相同 → 直接复用基准评估，不再调用 `evaluate`（`scale.reusedBaseline = 1`）；
   - 仅 ID 相同、对象不同 → 各评估一次（两者都标 `isBaseline`）。
7. **惰性枚举**：固定里程表顺序（槽位序、选项序，末位槽位最快），每组逐一访问；只保留前 K 的缓冲和计数。
8. **分桶（以结论自身的证据为准）**：
   - `clear` 且四个计数均为零、可读 → 可推荐，进 Top-K；
   - `clear` 却带确认命中（`plannedPairs` / `boundsHits` / `obstacleHits` 非零）→ 归入 `conflicts`，记录标 `hits-with-clear-status`；评估器原话（状态、计数、原因）原样保留，**不进推荐**；
   - `clear`、无确认命中，但某个计数不可读（`NaN`、负数、非整数、缺字段）→ 改记 `unknown`，标 `malformed-assessment`；不可读的计数不会被当成 0 放行；
   - 其余 `conflict` / `unknown` / `invalid` 按评估器给的状态成组，永不因其他字段被升格；
   - 非推荐组只计数、按 `reasons` 统计并保留前 `groupExamples` 个示例；每条记录只进一个组，不重复计数。基准复用的评估走同一套分桶。

### 计量口径（`scale`）

| 字段 | 含义 |
| --- | --- |
| `rawOptions` / `rawOptionsPerSlot` / `rawSpace` | 过滤前的选项与乘积（溢出时 `rawSpace` 为 `Infinity`）。 |
| `invalidOptions` / `hiddenOptions` / `loggedOptions` / `excludedOptions` / `lockedSlots` | 各类被移出的选项数、锁定槽位数。 |
| `effectiveOptions` / `effectiveSpace` / `groups` | 进入枚举的选项、过滤后的组合数及分组明细。 |
| `enumerated` | 里程表访问过的组合数。 |
| `evaluated` | 对枚举组合的 `evaluate` 调用数。 |
| `baselineEvaluations` | 花在基准上的调用数（0 或 1）。 |
| `evaluationsTotal` | **全部 `evaluate` 调用数 = 已用预算**（`budget.used` 与之恒等）。 |
| `reusedBaseline` | 复用基准评估而未再调用的组合数。 |
| `unvisited` | 提前停止后未访问的组合数。 |
| `evaluatorErrors` | 抛异常的调用数（每次都变成一条 `unknown` 评估）。 |
| `contradictoryAssessments` | 评估器判 `clear` 却带确认命中的记录数。每条都已归入 `conflicts` 并标 `hits-with-clear-status`，绝不进推荐；大于 0 说明回调自相矛盾，界面应提示而不是当成普通冲突。 |

核对示例：4×5×3 无过滤、无预算限制、基准是其中一个组合且对象相同 → `effectiveSpace 60 = enumerated 60`，`evaluated 59 + baselineEvaluations 1 = evaluationsTotal 60`，`reusedBaseline 1`。锁定 B 队一条 → `effectiveSpace 12`，`groups[0].optionsPerSlot = [4, 1, 3]`。

---

## 4. 默认只推荐同一联盟、可见且有效的规划对象

| 排除码 | 触发条件 | 为什么不回退 |
| --- | --- | --- |
| `malformed-robot` / `empty-trajectory` / `invalid-sample` / `invalid-duration` / `invalid-delay` / `invalid-geometry` / `invalid-gap` | 轨迹无样本、非有限值、时间非单调、几何或缺口不合法 | 检测器读到的是这些字段；带病评分没有意义。 |
| `malformed-sequence` / `invalid-segment-wait` / `invalid-segment-play` | 编排段结构、等待或 `playS` 非法 | Core 播放会把负等待钳到 0、忽略非正 `playS`——那是播放的自愈，不是搜索可以默默采用的方案。 |
| `dangling-segment-route` | 编排段引用的路线不在本槽位 `routeOptions` 里（`current:<轨迹 id>` 伪路线除外） | `resolveSequence` 会回退到槽位当前轨迹，搜索就会给另一条路线打分。 |
| `invalid-segment-route` | 编排段引用的路线其轨迹数据不可用 | 同上。 |
| `sequence-route-mismatch` | 带编排的机器人 `routeId` 与首段路线不一致（首段为伪路线时豁免） | 这是"备选原始轨迹塞进仍含旧 sequence 的机器人"的形态：实际播放的是旧编排。 |
| `empty-arrangement` | 空编排 | 机器人什么都不跑，不该被当成"无冲突"的可行方案。 |
| `hidden` | `visible === false`（`allowHidden` 可放开） | 隐藏车会被检查漏掉，等于悄悄少算一辆。 |
| `logged-reference` | `source === 'wpilog'` 或 `timingSource === 'logged'`（`allowLogged` 可放开） | 实跑参考不是可选的规划。 |

缺队：`current` 或 `expectedSlotIds` 里有槽位但没有候选组 → `missing-slot`（`invalid-input`）；有候选组但全部不可用 → `no-solution`，并在 `blockedSlots` 写明槽位、联盟和原因。两种情况都**不会**少算一辆后输出"完整三队可行"。

时间依据不确定不走排除，而是作为 `caveats` 随记录保留：`timing-estimated`（`default-config` / `partial-config`）、`timing-source-unknown`（无 `timingSource`）、`default-geometry`、`has-gaps`、`has-warnings`、`partial-playback`（含 `playS` 截断的编排）、以及基准里的 `hidden` / `logged-reference`。评估器给出的状态不被这些备注改写。

---

## 5. 排序规则

可行项（自身计数不矛盾的 `clear`）依次按：

1. **完成时间较短**（`assessment.finishS` 升序；`null` 排在所有已知值之后）；
2. **名义最小中心距较大**（`minCenterDistanceM` 降序；`null` 排在所有已知值之后）；
3. **稳定 ID 序**（按搜索中的槽位顺序逐槽比较路线 ID，码元序，不随区域设置变化）；
4. 枚举序（兜底，保证全序）。

- 并列：前两项完全相等时由第 3 项决定，同样输入得到同样顺序。
- 缺指标：未知值只会在同一键上落后，不会因为"没有数"而排前；`clear` 但缺指标的项带 `unknown-metrics` 备注。
- **结论以自身证据为准（#465）**。备注码与处置：
  - `hits-with-clear-status`：评估器判 `clear`，但 `plannedPairs` / `boundsHits` / `obstacleHits` 至少一项非零。计数是证据，所以这条记录**不进推荐**，归入 `conflicts`；`assessment` 保持评估器原话（状态仍写 `clear`，计数与原因原样），`conflicts.reasonCounts` 照常计入它的原因。调用方按记录所在的分组判断处置，不要按 `assessment.status`。只有这类组合时结果为 `no-solution`、`optimalGuaranteed = false`；与合法组合混排时合法组合照常排序。
  - `malformed-assessment`：某字段读不出（状态不在四值之内、计数不是非负整数、指标非有限或为负、`reasons` 不是字符串数组）。`clear` 且**没有**确认命中时改记 `unknown`，不当作可行——不可读的计数不会变成 0 放行；已有确认命中时仍归 `conflicts`，两个备注都带。`conflict` / `unknown` / `invalid` 只加备注、不改状态，永不被升格。
  - `tolerance-pairs`：`clear` 且 `tolerancePairs > 0`。公差车对按 12/13 共用契约没有名义重叠，不算确认命中，**仍可推荐**、照常参与排序，备注保留风险。12 的正式评估器把 `tolerancePairs > 0` 记为冲突原因并判 `conflict`（其状态优先级 conflict > invalid > unknown > clear），正常联测不会出现这种组合；自写回调才会。
  - `unknown-metrics`：仅出现在推荐项上（缘由见上文「缺指标」）。指标缺省（`null`）是合法未知；指标非法则视为未知并另带 `malformed-assessment`，因未知指标只排最后，这不构成放行。
- 评估器抛异常 → 该组合记为 `unknown`（`reasons` 含 `evaluator threw: …`，`malformed-assessment`）；若前 5 次调用全部抛异常，搜索以 `evaluator-error` 停止。评估器返回非对象 → `unknown` + `malformed-assessment`。

---

## 6. 输出与中途停止

| `status` | `stopReason` | 含义 |
| --- | --- | --- |
| `completed` | `exhausted` | 访问完整个空间，至少一条可推荐的 `clear`；`exhaustive` 与 `optimalGuaranteed` 均为 `true`。自相矛盾的 `clear` 不算可行，也不影响合法组合的全局前 K。 |
| `no-solution` | `exhausted` | 访问完整个空间，没有可推荐的 `clear`：全部是冲突/未知/无效，或 `clear` 全部自相矛盾或不可读（含被锁/无可用候选的空间为 0）；`optimalGuaranteed` 为 `false`。被改归冲突组的矛盾项连同证据在 `conflicts` 里。 |
| `truncated` | `budget` / `evaluator-error` | 提前停止；`exhaustive = false`、`optimalGuaranteed = false`，清单只是已评估部分的前 K，**不得**声称全局最优或全局无解。已访问的矛盾项同样不进推荐。 |
| `cancelled` | `cancelled` | 信号在评估间被观察到；同上，`cancelReason` 记录原因。 |
| `invalid-input` | `invalid-input` | 结构问题（`issues`）；未评估任何组合。 |

空解、输入无效、预算截断、取消四种结果分别报告。每个推荐项和分组示例都带：

- `key`（`slot=route|…`，槽位按搜索顺序）与 `ordinal`（枚举序号）——可重建；
- `picks`——交给 `evaluate` 的原对象，可直接回放；
- `details[]`——每台车的 `startS`/`endS`（绝对时间，编排感知）、`playback`（单路线或编排各段的起止）、`provenance`（轨迹 ID、名称、来源、队号、联盟、镜像、`profileId`/`profileName`、几何来源、`timingSource`、原 `startDelayS`、`label`、警告数）、`caveats`；
- `assessment` 原样（评估器原话，包括自相矛盾的 `clear`；仅"不可读的 `clear`"被改记为 `unknown`）、用于排序的 `finishS` / `minCenterDistanceM`、`isBaseline`、`notes`（含义见 §5）。

基准记录 `baseline` 带同样的 `assessment`，另有 `notes`（未评估时为空数组）：基准的评估若自相矛盾，`baseline.notes` 含 `hits-with-clear-status`，枚举到基准组合并复用该评估时走同一套分桶——它只会出现在 `conflicts` 里、带 `isBaseline`，不会再被推荐，也不会被重复计数。

---

## 7. UI 数据样例

合成夹具（三个固定槽位 A 4 条、B 5 条、C 3 条，16.54 m × 8.07 m 场地，A1 与 B1 在场地中央同时交叉）跑真实检测器适配器、`limit: 3`、基准为 A1/B1/C1 的实际输出，节选（推荐项的 `details` 只保留第一台车，基准的 `details` 与分组示例从略）：

```json
{
  "status": "completed",
  "stopReason": "exhausted",
  "exhaustive": true,
  "optimalGuaranteed": true,
  "budget": { "limit": 2000, "used": 60, "baselineIncluded": true },
  "scale": {
    "slots": 3, "rawOptions": 12, "rawOptionsPerSlot": [4, 5, 3], "rawSpace": 60,
    "invalidOptions": 0, "hiddenOptions": 0, "loggedOptions": 0, "excludedOptions": 0, "lockedSlots": 0,
    "effectiveOptions": 12, "effectiveSpace": 60,
    "groups": [{ "alliance": "blue", "optionsPerSlot": [4, 5, 3], "space": 60 }],
    "enumerated": 60, "evaluated": 59, "baselineEvaluations": 1, "evaluationsTotal": 60,
    "reusedBaseline": 1, "unvisited": 0, "evaluatorErrors": 0, "contradictoryAssessments": 0
  },
  "baseline": {
    "picks": [{ "slotId": "A", "routeId": "A1" }, { "slotId": "B", "routeId": "B1" }, { "slotId": "C", "routeId": "C1" }],
    "key": "A=A1|B=B1|C=C1",
    "assessment": {
      "status": "conflict", "plannedPairs": 1, "tolerancePairs": 0, "boundsHits": 0, "obstacleHits": 0,
      "finishS": 6, "minCenterDistanceM": 5.9580819677934555e-15, "reasons": ["planned overlap A~B"]
    },
    "notes": [],
    "issues": [], "mixedAlliance": false, "match": "same-object"
  },
  "recommended": [
    {
      "key": "A=A1|B=B2|C=C1", "ordinal": 3, "alliance": "blue",
      "picks": [{ "slotId": "A", "routeId": "A1" }, { "slotId": "B", "routeId": "B2" }, { "slotId": "C", "routeId": "C1" }],
      "details": [{
        "slotId": "A", "routeId": "A1", "startS": 0, "endS": 6, "playback": { "kind": "route" },
        "provenance": {
          "trajectoryId": "traj-A1", "name": "A1.traj", "source": "choreo-traj", "teamNumber": "1000", "teamName": "Synthetic A",
          "alliance": "blue", "mirrored": false, "profileId": null, "profileName": null, "geometrySource": "file",
          "geometry": { "lengthM": 0.9, "widthM": 0.9, "offsetX": 0, "offsetY": 0 },
          "timingSource": null, "durationS": 6, "startDelayS": 0, "label": "A/A1.traj", "warningCount": 0
        },
        "caveats": ["timing-source-unknown"]
      }],
      "assessment": {
        "status": "clear", "plannedPairs": 0, "tolerancePairs": 0, "boundsHits": 0, "obstacleHits": 0,
        "finishS": 6, "minCenterDistanceM": 3.1765, "reasons": []
      },
      "finishS": 6, "minCenterDistanceM": 3.1765, "isBaseline": false, "notes": [], "rank": 1
    }
  ],
  "conflicts": { "count": 46, "reasonCounts": [{ "reason": "field bounds 1", "count": 24 }, { "reason": "field bounds 2", "count": 4 }, { "reason": "obstacle 1", "count": 15 }, { "reason": "planned overlap A~B", "count": 30 }], "examples": ["…"] },
  "unknown": { "count": 0, "reasonCounts": [], "examples": [] },
  "invalid": { "count": 0, "reasonCounts": [], "examples": [] },
  "issues": [], "optionIssues": [], "blockedSlots": [], "cancelReason": null
}
```

界面可直接用 `baseline.assessment` 显示"当前方案：冲突 1 对"，用 `recommended[].rank / key / details[].startS` 列出替代方案，用 `status`、`exhaustive` 决定是否显示"结果可能不完整"的提示，用 `scale.contradictoryAssessments > 0` 提示"评估器给出的 N 条结论自相矛盾，已按冲突处理"。

---

## 8. 与 12 组合的最短示例

`createCandidateEvaluator` 属于 12 的分支，本分支不引用它；统一验收时按下例组合（context 字段以 12 的实际导出为准）：

```ts
import { createCandidateEvaluator } from '@pathblender/core';            // 12：延迟优化与正式评估器
import { searchRouteCombinations } from '@pathblender/core';              // 13：本模块（包级导出待统一安排）

// 每个候选都是已准备好的完整 SessionTrajectory（见 §2「调用方如何准备候选」）。
const evaluate = createCandidateEvaluator({
  field, fieldVariant: 'welded', toleranceS: 0.5, autoPeriodS: field.autoPeriodS, /* strategy */,
});

const result = searchRouteCombinations(
  { slots, current, locked, excluded, limit: 10, budget: 2000, signal: controller.signal },
  evaluate,
);

if (result.status === 'invalid-input') {
  showIssues(result.issues);
} else {
  showBaseline(result.baseline.assessment, result.baseline.notes);
  showRanking(result.recommended);          // 可行项，按完成时间 / 最小中心距 / ID 序
  showGroups(result.conflicts, result.unknown, result.invalid);
  // 评估器判 clear 却带确认命中的记录已归入 conflicts，别按 assessment.status 当成可行。
  if (result.scale.contradictoryAssessments > 0) warnContradictoryEvaluator(result.scale.contradictoryAssessments);
  if (!result.exhaustive) warnPartial(result.stopReason);   // 截断或取消后不得声称全局最优 / 无解
}
```

---

## 9. 测试与实测

`strategy-routes.test.ts`（49 例）：

- 夹具自检：A1 与 B1 在 `t = 3` 同时到达场地中心 (8.27, 4.035)，C1 远离交叉点（> 8 m）；每对路线要么重叠 ≥ 0.1 s、要么保持 ≥ 0.05 m 间隙；出界/障碍路线命中明确、其余留有余量。
- 枚举与计量：4×5×3 恰好 60 个不同候选且集合等于独立笛卡尔积；锁定 B 一条 → 12；排除 → 30；同名跨队（A、B 各有 `L1`/`L2`）→ 4 个不同组合；单槽位；字节级确定性；深冻结输入不被修改；交给 `evaluate` 的是调用方原对象。
- 排序：4 个种子 × 4 个 K 与**独立完整枚举 + 独立比较器**的前 K 逐一相同；并列按 ID 序；`null` 完成时间排最后、`null` 中心距在同一完成时间内排最后；仅公差车对的 `clear` 留 `tolerance-pairs` 备注、照常推荐；`clear` 带确认命中不进推荐，完整证据（状态、计数、原因、`picks`、`details`、`hits-with-clear-status`）在冲突组里且只计一次；全冲突 → `no-solution`、60 条原因计数。
- 基准：同对象只评一次并标 `isBaseline`；同 ID 不同对象评两次；基准在空间之外单独评估；`budget: 0` 不评估任何东西；基准冲突不进推荐但保留在分组。
- 无效与不合格：缺队（`current` 缺槽位 / `expectedSlotIds`）→ `invalid-input`；整队不可用 → `no-solution` + `blockedSlots`；重复槽位/路线 ID；无效锁/排除引用；各类数值与数量上限；编排悬空引用、塞轨迹（`sequence-route-mismatch`）、空编排、负等待、段路线不可用；非有限/空轨迹；基准状态无效仍继续搜索；隐藏/实跑默认排除、按需放开；红蓝分组与混合联盟；锁定路线联盟不符。
- 编排、镜像、延迟：多段编排记录各段绝对起止；编辑器伪路线 `current:<id>` 可用（陈旧 `routeId` 亦不误拒）；镜像候选原样评估且 `mirrored` 随记录；各车 `startDelayS` 不被改写。
- 预算/取消/失控输入：40^5 = 102 400 000 空间、预算 25 → 截断且不物化；10 槽 × 5000 选项乘积超出安全整数 → 枚举前拒绝；取消 → `cancelled` 且记录原因；评估器抛异常 → `unknown`，前 5 次全抛 → `evaluator-error` 停止；畸形评估 → `unknown`。
- **真实 Core 检测器三车示例**：测试适配器接入 `detectCollisions` / `detectFieldBounds` / `detectObstacleCollisions` / `minimumSeparation`，与独立解析模型在全部 60 个组合上一致（14 个可行、46 个冲突）；中央交叉计 1 个名义车对、A3 障碍 1 个区间、B5/C3 出界各 1 个区间、已知不相交的 A2/B2/C2 最小中心距 = hypot(1.03, 1.0)；±0.5 s 公差下车对按无序槽位对去重且名义优先。

`strategy-routes-verdict.test.ts`（10 例，#465 回归；自带同一夹具的副本与真实 Core 检测器适配器，不引用 12）：

- 独立复现 Issue 步骤：仅保留 A1/B1/C1，真实检测器对照给出 1 个名义车对；回调只把状态改成 `clear`、保留计数与原因 → `recommended` 为空、`no-solution`、`optimalGuaranteed = false`，矛盾项连原话进 `conflicts`，`scale.contradictoryAssessments = 1`。
- 只有矛盾项：名义碰撞、障碍命中、越界（顶边 / 右边）四种单候选空间全部 `no-solution`，各自带完整证据。
- 合法与矛盾混排：真实检测器 + 状态改 `clear` 跑满 60 组，14 条合法组合与独立比较器的前 K 逐一相同（`optimalGuaranteed = true`），46 条矛盾项全部进 `conflicts`、原话与调用方对象原样、原因计数等于独立汇总、四组之和 60。
- 非法计数不可读（`NaN`、负数、小数、`Infinity`、缺字段、字符串、`null`）：不被清洗成 0 放行，改记 `unknown`；全是非法计数 → `no-solution`；`conflict` / `unknown` / `invalid` 不被升格，带确认命中 + 非法计数仍归冲突并两个备注都带。
- 缺省指标与非法计数分开：`null` 指标照常推荐并带 `unknown-metrics`，非法指标视为未知排最后，非法计数才离开推荐。
- 公差车对：±0.5 s 下 A4×B1 仅公差重叠，状态改 `clear` 后仍可推荐并带 `tolerance-pairs`；同一公差下名义交叉仍是确认命中。
- 矛盾基准复用：同对象基准评估一次、复用、只在 `conflicts` 出现一次并带 `isBaseline`；同 ID 不同对象评估两次、同样不进推荐；一致基准不受影响（`baseline.notes` 为空）。
- 预算用尽：预算 1 时基准评估一次后被复用并归冲突、`truncated`、`unvisited 59`；预算 10 时推荐等于已访问 10 组的独立前 K。
- 取消：第 6 次评估后中止，`cancelled`，已访问的矛盾项只在 `conflicts`；预先中止则不评估、不分组。

`strategy-routes-perf.test.ts`（5 例，打印 `[route-search-perf]` JSON 行；断言只防数量级回归，不是性能门禁）。本机实测（Apple M5 Pro，macOS 27.4，Node v26.13.1，2026-12-27，合成两样本路线），"单跑"为只跑该文件、"全量"为 `npm test` 并行期间的同机数字：

| 场景 | 评估器 | 组合 / 评估数 | 单跑 | 全量并行 |
| --- | --- | --- | --- | --- |
| 60 组 | 测试回调 | 60 | 中位 0.21 ms（3.4 µs/次） | 中位 0.30 ms（5.0 µs/次） |
| 60 组 | 真实检测器，公差 0 | 60 | 中位 9.4 ms（0.16 ms/次） | 中位 21.0 ms（0.35 ms/次） |
| 20 组（C 锁定） | 真实检测器，公差 ±0.5 s | 20 | 中位 8.7 ms（0.44 ms/次） | 中位 44.2 ms（2.2 ms/次） |
| 240 组（6×8×5） | 真实检测器，公差 0 | 240 | 42 ms（0.18 ms/次） | 110 ms（0.46 ms/次） |
| 40^5 空间，预算 50 000 | 测试回调 | 50 000 | 45 ms（0.9 µs/次） | 139 ms（2.8 µs/次） |

#465 修复后复测（2026-12-28，同一台机，分桶改为按结论自身证据归组）：单跑依次为 0.21 ms / 9.3 ms / 10.3 ms / 54 ms / 44 ms，`npm test` 并行期间为 0.37 ms / 18.7 ms / 13.4 ms / 185 ms / 95 ms，与上表同量级，各断言上限不变。

真实路径文件的样本数远多于两样本合成路线，评估器单次成本会高得多——那是 12 的检测器成本，不在本模块范围内；本模块自身开销约每次评估 1–5 µs，内存只随 K 与分组示例数增长（5 万次评估前后堆用量无增长）。

复跑命令（工作树根目录）：

```sh
npm run build -w @pathblender/core
npm run typecheck
npm test
# 仅本模块（三个 strategy-routes* 文件）
npm test -w @pathblender/core -- strategy-routes
```

---

## 10. 遗留与未验边界

- 包级导出、与 12 真实评估器的联测、UI 接线均未在本分支进行，由 Codex 统一验收时安排。#465 的修复只在本分支用测试适配器与自写回调验证，12 的正式评估器从未产生过这种矛盾，联测时请再跑一遍"状态改 `clear`"的反例。
- 测试适配器的状态策略（任何命中 → `conflict`，仅公差 → `unknown`）只是测试用途，不是 12 的正式判定。仅公差重叠在 12 的正式评估器下判 `conflict`，所以"可推荐 + `tolerance-pairs`"只会出现在自写回调里；这是按共用契约（`tolerancePairs` 无名义重叠）作出的处理，12/13 合并时如有异议由验收方定。
- 矛盾规则只作用于会进推荐的 `clear`：评估器判 `unknown` / `invalid` 却带确认命中的记录留在原组（本来就不推荐），不另行改归冲突。
- 证据只认四个计数。`reasons` 是自由文本（12 用 `planned-collision`、`tolerance-collision` 这类码，适配器用别的写法），无法可靠解析，不参与判定：状态与计数一致、只有理由文本提到碰撞的记录不会被改判。
- `contradictoryAssessments` 计的是被改归冲突组的记录数（每条枚举组合一次），不是 `evaluate` 调用数；基准在空间之外或未被枚举到时，它的矛盾只在 `baseline.notes` 里体现。
- 默认 `budget: 2000` 依据红皮书 §16.24 的"典型数千组"；对真实路径与公差扫描是否够用需在联测时按 12 的实测成本复核。
- `sequence-route-mismatch` 依赖 App 维护的"编排机器人 `routeId` = 首段路线"约定；手工构造且违反该约定的状态会被拒绝，需调用方先修正。
