# 用量分析看板 v2 · 产品与交互方案（PRD）

> 作者：Claude Opus 5.5（产品/交互设计）· 执行：Gemini Neon (Extra)  
> 基线：`main@c0548e3 (v0.4.50)` · 本文只做设计，未改任何业务代码  
> 关联：另一侧边会话负责「默认模型」根因修复（采集链路），本文第 5 章定义修完之后的**展示与归因规范**

---

## 0. 一句话结论

把「消耗看板」从**一张流水账表格 + 一排灰柱**，升级为**一屏能回答 4 个决策问题的分析看板**：

1. 钱/Token 都花在**哪个模型、哪个 Agent、哪个项目**上？→ 构成环形图 + 交叉过滤
2. 用量**在涨还是在跌**，是谁带来的？→ 按模型堆叠的趋势图 + 环比
3. 花得**值不值**（缓存省了多少、输出多快、首字多久）？→ 效率与速度对比
4. 我**什么时候**在用？→ 活跃时段热力图

同时根治截图里的「4 行同名 默认模型」：后端不再写死 `'默认模型'` 字符串，同款模型跨渠道合并，历史无模型数据统一归入一个中性的「未记录模型」。

---

## 1. 现状盘点（证据）

### 1.1 用户截图暴露的问题

`/Users/codeax/.agentdock/uploads/ses_83d4.../1798340310482-7504e93aaccc.png`（按模型 Tab，近 7 天，共 7 项）：

| 问题 | 截图表现 | 根因（源码） |
|---|---|---|
| 多个「默认模型」 | 3 行 `默认模型`（Antigravity 401.8m / Codex 101.4m / Claude Code 37k） | `packages/storage/src/usage.ts:433` `COALESCE(NULLIF(TRIM(u.model),''),'默认模型')` + `GROUP BY agent_id, model_name`，每个 Agent 各出一行 |
| 模型名为空 | 同上 | `packages/agent-runtime/src/index.ts:2031`、`apps/server/src/usage-backfill.ts:104` 只写 `session.model ?? null`；用户没手动选模型时 `session.model` 为空（真实生效的 Agent 默认模型从未落库） |
| 只有表格，无构成分析 | 7 行流水账 + 每行一条灰色进度条 | `UsageDashboardDialog.tsx:369-463` |
| 趋势图信息量低 | 单色灰柱，只有 total，无构成、无轴、无环比 | `UsageDashboardDialog.tsx:318-367` |
| 文案与视觉违规 | 副标题「基于各 Agent 通过 ACP 真实上报…」（技术黑话 + 解释性小字）；KPI 卡下方三行解释小字；4 张 KPI 卡 + 趋势卡 + 表格卡 = 卡片堆叠；激活态 `bg-zinc-900 text-white` 绕开 `--accent` | `UsageDashboardDialog.tsx:155, 255-316, 192, 381` |

### 1.2 本机真实数据画像（只读查询 `~/.agentdock/agentdock.db`）

| 维度 | 数值 | 对设计的影响 |
|---|---|---|
| 总轮次 | 3,540 轮 / 650 会话 / 4 个有数据的 Agent / 10 个项目 | Agent 少（环形图 ≤ 5 片），项目和模型多（需要 Top N + 其他） |
| **无模型名的轮次** | **1,864 / 3,540（53%）**，约 3.2B Token；antigravity 1,093、codex 745、claude 25、omp 1 | 「未记录模型」会长期是大块，必须有体面的中性呈现，不能再拆成多行 |
| 从 `sessions.model` 可回补 | **0 条**（这些会话当前 model 也为空） | 历史数据大概率只能标「未记录」，除非根因会话能从原始日志回补 |
| 同款模型多种写法 | `cpa/claude-opus-5-5`、`claude-opus-5-5`、`cpa/claude-opus-5-5[1m]`；`workbuddy/deepseek-v4.1-flash` vs `workbuddy-ai/deepseek-v4.1-flash-sg[1m]` | 需要「同款合并 + 渠道展开」 |
| 有费用的轮次 | 81 / 3,540（2%） | **费用不配当头号 KPI**，降级为按需出现 |
| 有生成耗时 / 首字延迟 | 3,024 / 3,540（85%），平均首字 11.4s，平均整轮 306s | 可新增「首字 P50/P90」这一高价值效率指标 |
| 时段分布 | 9:00–24:00 持续活跃，凌晨 0–2 点仍有明显量 | 热力图有真实信息量 |

### 1.3 可复用的技术资产

| 资产 | 位置 | 用法 |
|---|---|---|
| ECharts 6.1（已是依赖，按需引入 + SVG 渲染，独立懒加载 chunk `genui-charts`） | `apps/web/package.json`、`vite.config.ts:98`、`genui/charts/GenUIChart.tsx` | 趋势堆叠图、环形图复用；**零新增依赖** |
| 主题色读取 `readThemePalette()` | `GenUIChart.tsx:57-97` | 抽成公共模块 `charts/chart-theme.ts`，两处共用 |
| 20 套主题 Token 源（accent / info / success / warning / danger） | `packages/shared/src/themes.ts:1369 themeToCssVariables` | 在此派生 `--chart-*` 系列色，所有主题自动跟随 |
| 动效 Token | `motion.css`：`--ease-out-expo`、`--ease-swift`、`--dur-fast/base/panel` | 所有过渡统一取这里 |
| 控件 | `CustomSelect`、antd `DatePicker.RangePicker`、`HoverTooltip`、`Disclosure`、`ExitGate` | 不引入任何原生控件 |
| 缓存命中率口径 | `computeCacheHitStats`（shared）+ `NORMALIZED_ROW_INPUT_SQL`（storage） | 保持现有口径，不另造 |

---

## 2. 页面定位与信息架构

### 2.1 定位

**个人 AI 开发成本与效率的分析台**。日常打开 ≤ 5 秒拿到结论（今天/这周用了多少、谁用的、涨没涨），需要时点一下就能钻到模型/Agent/项目/会话。

### 2.2 骨架（桌面 ≥ 1024px）

弹窗加宽到 `max-w-[1200px]`，高度 `sm:h-[min(92dvh,980px)]`，内容区单列滚动。**整页只有弹窗这一层容器**，内部各区块不加边框卡片，用「区块标题 + 留白 + 极淡分割线」分层。

```
┌──────────────────────────────────────────────────────────────────────────┐
│ 消耗看板                                                    ⟳   ✕         │ ← Header：只留标题，删副标题
├──────────────────────────────────────────────────────────────────────────┤
│ [今天|7天|30天|全部] [2026-12-21 → 2026-12-27] [全部 Agent ▾]             │ ← 筛选条（sticky）
│ 模型: Gemini 4 Neon ✕   项目: agent-dock ✕                     清除全部    │ ← 交叉过滤 Chip（有才出现）
├──────────────────────────────────────────────────────────────────────────┤
│ 总 Token        缓存命中率     输出速度      首字延迟 P50    活跃           │ ← KPI 指标带（无卡片，竖线分隔）
│ 2.55B ▲18%      95.1% ▲0.4pt  64.8 t/s ▼3%  8.2s ▼12%       141 会话       │
│ ▁▂▅▃▇▁ (spark)                                              830 轮         │
├──────────────────────────────────────────────────────────────────────────┤
│ 用量趋势    [模型|Agent|类型]  [时|日|周]       │ 构成   [模型|Agent|项目]   │
│ ████ 堆叠柱（Top5 + 其他 + 未记录）              │      ╭───╮   ● Gemini 4… │
│ ████████                                        │     │2.55B│  ● 未记录…   │
│ 12-21 … 12-27                                   │      ╰───╯   ● Gemini H… │
│                       (2/3 宽)                  │  环形图 + 图例 (1/3 宽)   │
├──────────────────────────────────────────────────────────────────────────┤
│ Token 结构与缓存               (1/2)           │ 速度与延迟          (1/2)  │
│ Gemini 4 Neon  ▓▓▓▓▓▓▓▓▓▓░░▒  95.7%            │ Gemini 4 Neon  ━━━ 59 t/s  │
│ DeepSeek V4.1  ▓▓▓▓▓▓▓▓▓░░░▒  94.8%            │                ·──●──· 8s │
├──────────────────────────────────────────────────────────────────────────┤
│ 活跃时段  （7 行 × 24 列热力格，仅 ≥ 3 天范围显示）                         │
├──────────────────────────────────────────────────────────────────────────┤
│ 明细  [项目|Agent|会话|模型]                     按 Token ▾  ·  共 7 项     │
│ 名称               Token        占比  缓存命中  输出速度  首字  轮次  费用   │
│ ● Gemini 4 Neon    1.97B ▬▬▬▬  77%   95.7%     59 t/s   7.9s  153   —     │
│ ◌ 未记录模型 ›     503M  ▬     20%   91.6%     …                         │
└──────────────────────────────────────────────────────────────────────────┘
```

### 2.3 视觉层级（从强到弱）

| 层级 | 元素 | 规格 |
|---|---|---|
| L1 | KPI 主数值 | 22px / semibold / `tabular-nums` / `text-zinc-900` |
| L2 | 区块标题（用量趋势、构成…） | 13px / semibold / `text-zinc-800`，同行右侧放该区块的切换控件 |
| L3 | 图表本体、表格主列 | 图表数据色；表格 12–13px |
| L4 | 环比、坐标轴、图例数值、次要列 | 11px / `text-zinc-500` |
| L5 | 分割线、网格线 | `rgb(var(--zinc-200))`，网格线虚线 0.7 透明 |

留白：区块间距 `28px`（`space-y-7`），区块标题与内容 `12px`，KPI 带上下 `16px`；左右内边距沿用 `px-5`。

### 2.4 文案清单（说人话，删 30%）

| 位置 | 现在 | 改为 |
|---|---|---|
| Header 副标题 | 基于各 Agent 通过 ACP 真实上报的 Token 与耗时统计（不含估算） | **删除** |
| KPI 下解释小字 ×3 | 扣除工具与审批等待后的有效输出速率 / 仅汇总 Agent 主动回报的 USD 费用 / 共 N 轮真实统计记录 | **删除**；口径说明只放进指标名 hover 的 Tooltip（一句话） |
| 趋势区右上 | 悬停柱条查看当日明细 | **删除** |
| 表格右上 | 按总 Token 降序 · 共 7 项 | `共 7 项`（排序状态由表头箭头表达） |
| 无模型 | 默认模型 | **未记录模型** / `Model not recorded` |
| 空状态 | 当前筛选条件下暂无真实 Token 消耗记录。 | `这段时间没有用量` + 按钮 `看全部时间` |

---

## 3. 筛选与交叉过滤（全局状态）

### 3.1 状态模型

```ts
interface UsageDashboardFilter {
  preset: 'today' | '7d' | '30d' | 'all' | 'custom';
  from?: string; to?: string;          // YYYY-MM-DD，本地时区（服务端 localtime）
  agentId?: string;                    // 来自 Agent 下拉 或 图表点击
  modelKey?: string;                   // 规范化模型键（含 '__unrecorded__'），来自图表点击
  project?: string;                    // cwd，来自图表点击
  granularity: 'auto' | 'hour' | 'day' | 'week' | 'month';
}
```

- 状态集中在 `UsageDashboardDialog` 顶层（或局部 zustand slice），所有查询共享同一 `queryKey` 前缀。
- **Agent 下拉与 Agent Chip 是同一状态**：点环形图的 Agent 扇区 = 下拉同步切到该 Agent，不出现两处不一致。
- 交叉过滤 Chip 行只在有 `modelKey/project` 时出现（`ExitGate` + 高度 0fr→1fr 展开，`--dur-base`），每个 Chip 带 ✕；≥2 个时右侧出现「清除全部」。

### 3.2 时间

- 预设分段：`今天 | 7 天 | 30 天 | 全部`（去掉「近」字，省字）。
- 自定义：**一个** antd `DatePicker.RangePicker`（替换现在两个 DatePicker + 「至」），`presets` 不重复放，移动端 `inputReadOnly`。
- 粒度 `auto` 规则：跨度 ≤ 2 天 → 时；≤ 62 天 → 日；≤ 400 天 → 周；更长 → 月。趋势区右侧的 `时|日|周` 分段只展示**当前跨度下有意义的**选项（今天只给「时」→ 直接隐藏分段）。
- 「全部」时间不算环比（`previous = null`），KPI 环比位置留空，不显示「—」。

### 3.3 交叉过滤矩阵

| 触发 | 写入状态 | 其他图表 | 同维度图表本身 |
|---|---|---|---|
| 点环形图扇区 / 图例项（模型） | `modelKey` | 全部按该模型重算 | 环形图**不按自身维度过滤**：仍显示全部扇区，被选扇区外移 6px、其余降到 30% 透明度；再点一次取消 |
| 点环形图扇区（Agent） | `agentId` | 同上 | 同上 |
| 点环形图扇区（项目） | `project` | 同上 | 同上 |
| 点趋势图某根柱 | `preset='custom', from=to=该桶` | 全部钻到该天/该周 | 粒度自动降一级（日→时） |
| 点趋势图图例 | 仅本图隐藏/显示该序列 | 不联动 | — |
| 明细表 模型/Agent/项目 Tab 的行 | 对应维度过滤 | 全部联动；行左侧出现 2px `--accent` 选中条 | — |
| 明细表 会话 Tab 的行 | 打开会话（保持现有行为） | — | — |
| 点「其他」扇区 | **不过滤**，展开图例里被合并的全部条目（`Disclosure`） | — | — |

> 实现要点：后端 `composition.<dim>` 计算时**剔除自身维度过滤条件**，其余维度照常过滤（经典 cross-filter 语义）。

---

## 4. 图表矩阵

统一约定：
- 数值格式沿用 `formatTokens`（`1.97B / 401.8M / 37K`），**统一大写单位**（现在是 `m/k` 小写，和 `B` 混用不专业）；百分比 1 位小数；时长 `<1s → 820ms`、`<60s → 8.2s`、否则 `3m 12s`；TPS `59.3 t/s`；费用 `$0.1963`（≥$1 两位）。
- Tooltip 统一：`--elevated` 底、`--zinc-200` 边、12px、`confine: true`，内容「标题行（粗）→ 指标行（数值右对齐 tabular-nums）」，不超过 5 行。
- 颜色按**当前时间范围（未加交叉过滤）**的构成排名分配，整页同一模型同一个颜色（趋势、环形、结构条、表格圆点一致），交叉过滤时颜色不变。

### 4.1 KPI 指标带

**决策问题**：这段时间整体用了多少、效率如何、和上一个同长周期比怎样。

| 指标 | 口径 | 环比 | 次要信息 |
|---|---|---|---|
| 总 Token | `SUM(total_tokens)` | `(cur-prev)/prev`，▲/▼ + 百分比 | 下方 24px 高 sparkline（按当前粒度的 totalTokens），`--chart-1` 线 + 8% 面积 |
| 缓存命中率 | 沿用 `computeCacheHitStats`（cacheRead / 归一化总输入） | 差值 `pt`（百分点） | Tooltip：`缓存命中 1.87B / 总输入 1.96B` |
| 输出速度 | `avgTps`（现口径） | 百分比 | Tooltip：`按纯生成时间计算，不含等工具和审批` |
| 首字延迟 P50 | `ttft_ms` 中位数（新增） | 百分比；**变小为好**，▼ 用 success 色 | Tooltip：`P90 21.4s` |
| 活跃 | `sessionCount` 会话（主）+ `turnCount` 轮（次，11px） | 会话数百分比 | — |

- 环比色：「变好」用 `rgb(var(--emerald-…))` 文本色、「变差」用 `rgb(var(--red-…))`，Token 用量的涨跌**不判好坏**，用 `text-zinc-500` 中性色（花得多不一定是坏事）。
- **费用不占 KPI 位**（覆盖率仅 2%）。当 `costUsd > 0` 时，在「总 Token」主值右侧以 11px 次要文本显示 `$0.20`，hover 显示 `81 / 3,540 轮有费用数据`。
- 布局：`grid-cols-5` + 竖向 1px 分割线（`divide-x divide-zinc-200`），**无背景、无边框卡片**。

### 4.2 用量趋势（堆叠柱）— 主图

**决策问题**：用量在涨还是跌？哪天异常？是哪个模型 / Agent 带来的？

- 类型：ECharts 堆叠柱（`stack: 'total'`），2/3 宽，高 240px。
- 维度切换（区块标题右侧分段）：`模型 | Agent | 类型`
  - 模型 / Agent：Top 5 + 其他 + 未记录（未记录永远在**堆叠最底层**，视觉稳定）。
  - 类型：`新输入 / 缓存读 / 缓存写 / 输出 / 思考` 五段；叠加一条右轴折线「缓存命中率」（0–100%，`--chart-success` 1.5px，无点）。仅此模式出现双轴。
- 坐标轴：X 轴按粒度 `12-21` / `14:00` / `W52` / `2026-11`，`hideOverlap`；Y 轴 3–4 条虚线网格，刻度用 `formatTokens`。
- 柱宽 `barMaxWidth: 28`，柱顶整段圆角 3px（只给最上层序列加 `borderRadius: [3,3,0,0]`）。
- 空桶补零：后端按粒度填满连续桶，不跳日（现在 `daily` 会跳过无数据日，导致「7 天」只画 5 根柱）。
- Tooltip（axis 触发）：
  ```
  12-25 · 周四                     612.4M
  ● Gemini 4 Neon                 488.0M  80%
  ● 未记录模型                     98.2M  16%
  ● 其他                           26.2M   4%
  142 轮 · 缓存命中 95.3%
  ```
- 交互：hover 整列 shadow 指示；点击柱 → 钻取（见 3.3）；图例可单独隐藏序列（仅本图）。

### 4.3 构成环形图（Donut）— 用户点名

**决策问题**：Token（或轮次/费用）主要被谁吃掉？占比多少？

- 类型：ECharts `pie`，`radius: ['62%','84%']`（细环更现代），`padAngle: 1.5`，`itemStyle.borderRadius: 3`，`borderColor: --surface`、`borderWidth: 2`，**不显示扇区外标签与引线**（图例承担）。
- 维度切换：`模型 | Agent | 项目`；度量切换（小号，位于中心值下方的文字按钮）：`Token | 轮次 | 费用`，「费用」在 `costUsd = 0` 时不出现。
- 中心汇总（HTML 叠层，绝对居中，不用 ECharts graphic，方便字体与动效）：
  - 默认：主值 `2.55B`（20px semibold）+ 次行 `7 个模型`（11px zinc-500）
  - hover 扇区：主值切换为该扇区值 `1.97B`，次行 `Gemini 4 Neon · 77.3%`；`opacity + translateY(2px)` 交叉淡入 `--dur-fast`
  - 选中（交叉过滤中）：中心常驻选中项，扇区外移 6px（`emphasis.scale` 关闭，用 `selectedOffset: 6`）
- 图例（环右侧，竖排列表，最多 7 行）：`● 名称   值   占比`，名称超长省略号 + `title` 全称；行可点（= 点扇区）、可键盘聚焦（`button` + `aria-pressed`）。
- 合并规则：
  - **Top 5 + 「其他」+「未记录模型」**；第 6 名起合并为「其他」，但若合并后「其他」只有 1 项，则直接展示该项（不造 1 项的「其他」）。
  - 「其他」用 `--chart-other`（中性灰）；点它在图例下方 `Disclosure` 展开被合并的完整清单（可滚动，最大高 180px）。
  - 「未记录模型」用 `--chart-unrecorded` + ECharts `decal` 斜线纹理，**固定排在环的最后一段**（顺时针末尾），不论大小。
- 少数据态：只有 1 项 → 满环 + 中心显示该项名称；0 项 → 不渲染环，见 4.8。
- Tooltip（item 触发）：
  ```
  Gemini 4 Neon                     1.97B
  Google Antigravity · 153 轮       77.3%
  缓存命中 95.7% · 59.3 t/s
  ```
  未记录模型 Tooltip：`这部分记录生成时没有保存模型名` + `涉及 Codex、Google Antigravity、Claude Code`。

### 4.4 Token 结构与缓存（100% 横向堆叠条）

**决策问题**：哪个模型最省（缓存吃得多）？哪个模型输入浪费大？

- 每个模型一行（Top 6 + 未记录，按 Token 降序），行高 28px：`名称 | 100% 堆叠条 | 命中率`。
- 条内五段：新输入（`--chart-2`）/ 缓存读（`--chart-3`）/ 缓存写（`--chart-3` 50% 透明）/ 输出（`--chart-1`）/ 思考（`--chart-4`）。顶部一行共享图例。
- 命中率数值右对齐，≥ 90% 用 success 文本色，< 50% 用 warning，其余 zinc-700。
- 实现：**纯 CSS flex**（无需 ECharts），每段 `transition: flex-grow var(--dur-panel) var(--ease-out-expo)`，切换筛选时平滑变形。
- Tooltip：五段绝对值 + 占比，和「归一化总输入」。

### 4.5 速度与延迟（点线范围图）

**决策问题**：哪个模型出字快、首字等待短？谁在拖慢体验？

- 每个模型一行（同 4.4 的行序，两图视觉对齐）：
  - 左半：输出速度横条（长度按最大 TPS 归一化，`--chart-1` 60% 透明，右端标 `59.3 t/s`）
  - 右半：首字延迟范围 `P50 ●` 与 `P90 ·` 由细线连接（对数刻度 0.5s–120s，共享刻度轴只在底部画一次）
- 纯 SVG/CSS 实现；无计时数据的行（`acpx-backfill` 来源）显示 `—`，不画条。
- Tooltip：`输出 59.3 t/s · 首字 P50 7.9s · P90 21.4s · 平均整轮 4m 12s · 153 轮`。

### 4.6 活跃时段热力图

**决策问题**：我主要在什么时候用？哪些时段负载集中（便于安排长任务/定时任务）？

- 7 行（周一 → 周日）× 24 列（0–23 时）的方格，格子 `aspect-square`、gap 2px、圆角 2px；颜色 = `--chart-1` 的 5 档透明度（0 / 15 / 35 / 60 / 90%），按当前范围内分位数分档。
- 度量跟随 KPI：默认「轮次」，可切 Token（区块标题右侧小分段）。
- 仅当范围 ≥ 3 天时显示（「今天」没有意义，直接不渲染该区块，不留空位）。
- 纯 CSS Grid 实现；hover 格子：`周四 14:00–15:00 · 23 轮 · 41.2M`。点击格子不过滤（避免过度交互）。
- 时区：服务端 `localtime`（本机即新加坡 UTC+8），列头只标 `0 6 12 18`。

### 4.7 明细表（精修）

- Tab：`项目 | Agent | 会话 | 模型`（去掉「按」字；激活态改 `bg-accent text-accent-fg`）。
- 默认列：`名称 | Token（数值 + 占比条） | 占比 | 缓存命中 | 输出速度 | 首字 P50 | 轮次 | 费用`
  - 「输入 / 缓存读 / 输出 / 思考」拆分列移入**行 hover Tooltip**（4.4 已有结构图，表格不再重复堆数字）。
  - 整列全空时自动隐藏（费用、首字）。
- 名称列：左侧 8px 颜色圆点（与图表同色）；主名 13px medium；副名 11px zinc-400（Agent 名 / 项目路径 basename / 原始模型 ID 等宽字体）。
- 占比条：替换现在的灰条，用该项的图表色，高 3px。
- **Agent Tab**：占比条换成「模型构成迷你堆叠条」（该 Agent 下各模型的 Token 份额，同色板），一眼看出 Antigravity 里 Neon vs Helium vs 未记录各占多少。
- **模型 Tab**：同款模型合并为一行，右侧 `›` 可展开子行（按「渠道 · Agent」拆分，如 `cpa · Claude Code`、`直连 · Google Antigravity`），子行缩进 20px、无圆点。
- 排序：表头可点（自定义按钮，`aria-sort`），默认 Token 降序。
- 数量：默认显示前 20 行，底部 `显示全部 47 项` 文字按钮（不分页）。
- 表头 `sticky top-0`（相对弹窗滚动容器），名称列 `sticky left-0`（窄屏横滚时保留）。

### 4.8 状态矩阵

| 状态 | 表现 |
|---|---|
| 首次加载 | 骨架屏：KPI 5 个灰块、趋势 7 根灰柱、环形灰环（`--zinc-100`），复用现有 `ui-skeleton` 微光（`index.css:608`）；**不显示「正在加载…」文字** |
| 切换筛选（已有数据） | `placeholderData: keepPreviousData`；旧图保持，图区 `opacity .55` + 120ms 过渡，新数据到达后 ECharts `animationDurationUpdate: 360` 形变过去 |
| 范围内无数据 | 整个分析区（KPI 以下）替换成一行居中：`这段时间没有用量` + 文本按钮 `看全部时间`；筛选条保持 |
| 有数据但交叉过滤后为空 | 图区显示 `没有符合条件的用量` + `清除筛选` |
| 只有 1 个模型/Agent | 环形满环；趋势图单色；结构/速度图只有 1 行，照常显示 |
| 模型 > 6 | Top 5 + 其他 + 未记录（见 4.3） |
| 只有 1 天数据 | 趋势自动按小时 |
| 接口失败 | 图区一行 `加载失败` + `重试`，不弹 alert |

---

## 5. 「多个默认模型」的产品级归因与呈现规范

### 5.1 三条铁律

1. **任何界面、任何接口都不再出现字面量「默认模型」作为模型名**。后端 `usage.ts:433` 的 `'默认模型'` 兜底必须删除。
2. **一个模型只出现一次**：同款模型跨渠道/变体合并为一行（可展开看渠道）；无模型名的记录**跨 Agent 合并**为一个「未记录模型」。
3. **能知道就写真名，不知道就老实说「未记录」**：不猜、不用 Agent 当前默认模型去倒推历史（历史默认值可能已经变过，倒推等于造数）。

### 5.2 新数据（根因修复后）的写入要求（给根因会话对齐）

`turn_usage.model` 写入优先级：

1. ACP / 侧车在该轮 usage 事件里回报的模型（如果有）
2. 会话当前生效模型 `session.model`
3. Agent 运行时通告的**当前生效模型**（ACP `models.currentModelId` / 探测到的默认模型 wire 值）
4. 都拿不到 → `NULL`（不写任何占位字符串）

> 验收：根因修复后新跑一轮 Codex / Antigravity / Claude Code（均不手动选模型），`turn_usage` 新行 `model` 非空且为真实模型 ID。

### 5.3 规范化：`describeUsageModel(raw)`（新增于 `packages/shared/src/usage-model.ts`，前后端共用）

```ts
export const USAGE_UNRECORDED_MODEL_KEY = '__unrecorded__';

export interface UsageModelIdentity {
  key: string;        // 合并键：去渠道前缀、去变体后缀、小写，如 'claude-opus-5-5'；空 → '__unrecorded__'
  label: string;      // 展示名：'Claude Opus 5.5'；未记录 → 由前端 i18n（'未记录模型' / 'Model not recorded'）
  raw: string | null; // 原始 ID，等宽字体展示在副名 / Tooltip
  route?: string;     // 渠道：'cpa' / 'workbuddy' / 'magpie/trae-cn'；无前缀 → undefined（展示为「直连」）
  variant?: string;   // 变体：'[1m]' → '1M 上下文'
  unrecorded: boolean;
}
```

规则：

| 原始值 | key | label | route | variant |
|---|---|---|---|---|
| `NULL` / `''` / 历史残留 `'默认模型'` | `__unrecorded__` | 未记录模型 | — | — |
| `gemini-4-neon` | `gemini-4-neon` | Gemini 4 Neon | — | — |
| `cpa/claude-opus-5-5` | `claude-opus-5-5` | Claude Opus 5.5 | cpa | — |
| `cpa/claude-opus-5-5[1m]` | `claude-opus-5-5` | Claude Opus 5.5 | cpa | 1M 上下文 |
| `workbuddy-ai/deepseek-v4.1-flash-sg[1m]` | `deepseek-v4.1-flash-sg` | DeepSeek V4.1 Flash SG | workbuddy-ai | 1M 上下文 |
| `magpie/trae-cn/Kuka-T-max` | `kuka-t-max` | Kuka T Max | magpie/trae-cn | — |
| opaque 编码值 | 先 `formatModelDisplayId()` 解码再走上述规则 | | | |

展示名美化：按 `-` 切词；相邻纯数字段合成版本号（`5-5 → 5.5`，`4.1` 保留）；品牌词表 `gpt→GPT, deepseek→DeepSeek, claude→Claude, gemini→Gemini, qwen→Qwen, kimi→Kimi, glm→GLM, o3→o3`；其余首字母大写。**美化失败或歧义时直接用原始 ID**（宁可朴素，不可错名）。

### 5.4 各位置的呈现

| 位置 | 已识别模型 | 未记录模型 |
|---|---|---|
| 环形图 | 扇区 + 图例 `● Claude Opus 5.5` | 单一扇区，`--chart-unrecorded` + 斜线纹理，固定排在末尾；图例 `◌ 未记录模型` |
| 趋势图 | 序列色 | 堆叠最底层，同纹理 |
| 明细表·模型 Tab | 一行，副名 `cpa · Claude Code 等 2 个渠道`，可展开 | **一行**，名称 `未记录模型`（zinc-600，不加粗），副名 `Codex、Google Antigravity、Claude Code`，可展开按 Agent 拆分子行；按真实 Token 参与排序（不藏到最后，诚实呈现量级） |
| 明细表·Agent Tab | 模型构成迷你条中的色段 | 迷你条中的斜纹灰段 |
| 会话 Tab 副名 | `Codex · agent-dock · GPT-5.5` | 不显示模型段（不写「未记录」占位） |
| 首次出现说明 | — | 仅 hover Tooltip：`这部分记录生成时没有保存模型名`，**不在界面常驻解释** |

### 5.5 历史数据处理

- 不做「用 Agent 当前默认模型回填」。
- 若根因会话确认原始来源日志（如 Codex rollout、Antigravity 会话 JSONL）里**逐轮**带模型名，可做一次性回补（按 `session_id + request_id` 精确匹配），回补不了的保持 `NULL` → 「未记录模型」。
- 本机实测：1,864 条 NULL 中，可由 `sessions.model` 回补 0 条。

---

## 6. 视觉、配色与动效

### 6.1 图表色 Token（新增，跟随 20 套主题）

在 `packages/shared/src/themes.ts` 的 `themeToCssVariables()` 中派生（RGB 三元组，和现有 `--accent` 同格式），`apps/web/src/index.css` 的 `:root` / `[data-theme="dark"]` 给出默认值：

| Token | 派生 | 默认浅色 | 默认深色 | 用途 |
|---|---|---|---|---|
| `--chart-1` | `accent`（彩色主题用 accent，单色主题用 textPrimary） | 13 13 13 | 236 236 236 | 第 1 名 / 输出 |
| `--chart-2` | `info` | 37 99 235 | 122 167 255 | 第 2 名 / 新输入 |
| `--chart-3` | `success` | 5 150 105 | 52 211 153 | 第 3 名 / 缓存 |
| `--chart-4` | `warning` | 217 119 6 | 251 191 36 | 第 4 名 / 思考 |
| `--chart-5` | `mix(info, danger, .5)` | 147 51 234 附近 | 192 132 252 附近 | 第 5 名 |
| `--chart-6` | `mix(success, info, .5)` | 13 148 136 附近 | 45 212 191 附近 | 备用 |
| `--chart-other` | `zinc-400` | | | 其他 |
| `--chart-unrecorded` | `zinc-300` + decal 斜线（线色 `zinc-400`） | | | 未记录 |

- `readThemePalette()` 从 `GenUIChart.tsx` 抽到 `apps/web/src/charts/chart-theme.ts`，改为读取上述 Token；GenUIChart 同步改用（其系列色顺序保持不变，避免影响对话内图表）。
- 禁止在看板代码出现十六进制色值、`rgba(…)` 硬编码（含现在弹窗的 `shadow-[0_24px_80px_rgba(12,13,16,.24)]`，改用已有 `ui-dialog` 阴影类或 `rgb(var(--scrim)/.24)`）。
- 颜色存在的理由：只有「区分系列」和「好/坏语义（环比、命中率）」两种；不加渐变，不加装饰阴影，sparkline 面积 8% 透明度是唯一的填充。

### 6.2 动效（全部取 `motion.css` Token，`prefers-reduced-motion` 时 ECharts `animation: false`、CSS 过渡置 0）

| 场景 | 动效 | 时长/曲线 |
|---|---|---|
| 弹窗打开 | 沿用 `ui-overlay-sheet` 现有进场；**退场**用 `ExitGate` 配对（缩放 0.98 + 淡出） | `--dur-panel` / `--ease-out-expo` |
| 环形图首次出现 | 从 12 点方向顺时针扫出（`animationType: 'expansion'`，`startAngle: 90`） | 600ms / expo |
| 柱图首次出现 | 从基线生长，序列间 `animationDelay: idx*12ms` | 480ms / expo |
| 筛选变化 | 数据形变（不重放进场），`animationDurationUpdate: 360`、`animationEasingUpdate: 'cubicOut'` | 360ms |
| hover 扇区 | 扇区外移 4px，其余 → 30% 透明；中心数值交叉淡入 | `--dur-fast` |
| 交叉过滤 Chip | 出现：高度 0fr→1fr + 淡入；消失：镜像收起 | `--dur-base` / `--ease-swift` |
| 结构条 / 速度条 | `flex-grow` / `width` 过渡 | `--dur-panel` / expo |
| 数值变化 | 不做数字滚动（日常克制）；旧值淡出、新值淡入 | 120ms |

---

## 7. 响应式

| 断点 | 布局 |
|---|---|
| ≥ 1024px | 如 2.2：趋势 2/3 + 环形 1/3；结构 1/2 + 速度 1/2；热力图通栏 |
| 640–1023px | 趋势通栏；环形图 + 图例左右并排通栏；结构、速度上下堆叠；热力图通栏（格子缩小） |
| < 640px（手机，全屏 Sheet） | 筛选条：预设分段通栏 → RangePicker 通栏 → Agent 下拉通栏，**筛选条不 sticky**（省高度），Chip 行可横滑；KPI 改 `grid-cols-2`，第 5 项「活跃」跨两列，横线分隔；趋势高 200px，X 轴自动抽稀，维度/粒度分段合并为一个 `CompactSelect`；环形图 200px 居中、图例在下方两列；结构与速度合并为一个「模型效率」列表（每行：名称 / 命中率 / t/s / 首字）；**热力图换成 24 列单行「时段分布」柱**；明细表改为行列表：名称 + Token + 占比条，点行展开详细指标（`Disclosure`），横向不滚动 |

触控：所有可点元素 ≥ 36px 高；环形图在触屏上 tap = hover 显示中心值，再 tap = 选中过滤。

---

## 8. 后端数据契约

### 8.1 新增聚合接口 `GET /api/usage/insights`

一次请求返回看板（除明细表外）所需的全部数据，保证同一快照、减少往返。权限与 `/api/usage/summary` 一致（master token），同样先 `await usageBackfiller.sync()`。

**Query**：`from, to, agentId, project, modelKey, granularity=auto|hour|day|week|month, top=5`

```ts
// packages/shared/src/index.ts 新增
export type UsageGranularity = 'hour' | 'day' | 'week' | 'month';
export type UsageDimension = 'model' | 'agent' | 'project';

export interface UsageLatency {
  ttftP50Ms: number | null;
  ttftP90Ms: number | null;
  avgDurationMs: number | null;  // 仅统计 duration_ms > 0 的轮次
}

export interface UsageSliceBase {
  key: string;                    // model: 规范化 key；agent: agentId；project: cwd；合并项: '__other__'
  label: string;                  // 展示名（未记录模型由前端本地化，label 给英文兜底即可）
  sublabel?: string;              // model: 主 Agent 名；project: 路径
  kind: 'item' | 'other' | 'unrecorded';
}

export interface UsageCompositionSlice extends UsageSliceBase {
  totalTokens: number;
  turnCount: number;
  costUsd: number;
  share: number;                  // 0–1，按 totalTokens
  members?: Array<{ key: string; label: string; totalTokens: number; turnCount: number }>; // kind='other'
  agents?: Array<{ agentId: string; label: string; totalTokens: number }>;                 // kind='unrecorded'
  rawModels?: string[];           // dimension=model 时，被合并的原始 ID
}

export interface UsageSeries extends UsageSliceBase {
  values: number[];               // 与 buckets 等长，totalTokens
}

export interface UsageEfficiencyRow extends UsageSliceBase {
  freshInputTokens: number;       // 归一化总输入 - cacheRead - cacheWrite
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  totalInputTokens: number;
  cacheHitRate: number | null;
  avgTps: number | null;
  turnCount: number;
  latency: UsageLatency;
}

export interface UsageInsights {
  range: { from?: string; to?: string; granularity: UsageGranularity; buckets: string[] }; // 连续、补零
  kpis: {
    current: UsageTotals & UsageLatency;
    previous: (UsageTotals & UsageLatency) | null;   // 同长度前一周期；all 时为 null
    spark: number[];                                  // 每桶 totalTokens
  };
  composition: Record<UsageDimension, UsageCompositionSlice[]>; // 各自剔除本维度过滤；Top N + other + unrecorded
  series: {
    byModel: UsageSeries[];
    byAgent: UsageSeries[];
    byTokenType: { freshInput: number[]; cacheRead: number[]; cacheWrite: number[]; output: number[]; thought: number[] };
    cacheHitRate: Array<number | null>;
    turns: number[];
  };
  efficiency: UsageEfficiencyRow[];                   // Top 6 模型 + unrecorded
  activity: { turns: number[][]; tokens: number[][] } | null; // 7×24，周一=0；范围 < 3 天为 null
  coverage: { totalTurns: number; withModel: number; withCost: number; withTiming: number };
}
```

### 8.2 现有接口的扩展（向后兼容，CLI `agent-dock usage` 不破）

| 变更 | 位置 | 说明 |
|---|---|---|
| `UsageQueryFilter.modelKey?: string` | shared + `buildFilterWhere` | 先 `SELECT DISTINCT model FROM turn_usage` → `describeUsageModel` → 收集 key 匹配的原始值 → `u.model IN (...)`；`__unrecorded__` → `(u.model IS NULL OR TRIM(u.model) = '' OR u.model = '默认模型')`。原 `model` 精确匹配保留 |
| `UsageTotals` 增加可选 `ttftP50Ms / ttftP90Ms / avgDurationMs` | shared | breakdown 每项也返回，供表格「首字 P50」列 |
| `breakdown('model')` 改为按规范化 key 合并 | `usage.ts:430-455` | SQL 先按 `(agent_id, model)` 聚合（**去掉 `'默认模型'` COALESCE**），TS 端按 `describeUsageModel().key` 合并；返回项新增 `modelKey, rawModels[], routes[], unrecorded, children[]`（children = 渠道 × Agent 子行，各自带 `totals`） |
| `breakdown('agent')` 每项新增 `modelMix: Array<{ key; totalTokens }>` | 同上 | Agent Tab 迷你构成条 |
| `breakdown('session')` 的 `sublabel` | `usage.ts:505` | 改为 `Agent 名 · 项目名`（现在是 agentId），模型名放 `model` 字段由前端格式化 |
| `summary.daily` 补零连续日 | `usage.ts:343-367` | 范围有界时补齐无数据日（`all` 时从首条记录日开始） |
| `UsageBreakdownItem.totals` 新增 `share` 由前端算即可 | — | 不改后端 |

### 8.3 实现要点

- 分桶 SQL（服务端 `localtime`）：hour `strftime('%Y-%m-%d %H:00', created_at, 'localtime')`、day `date(created_at,'localtime')`、week：以周一为起点 `date(created_at,'localtime','weekday 0','-6 days')`、month `strftime('%Y-%m', …)`。TS 端生成完整桶序列再 merge，缺失补 0。
- 百分位：SQLite 无内置，按组 `SELECT key, ttft_ms … ORDER BY key, ttft_ms` 后在 TS 中取 `floor((n-1)*p)`；本机 3.5k 行毫秒级。为防大库，单次查询只取过滤范围内且 `ttft_ms IS NOT NULL`。
- 环比：`previous` 窗口 = `[from - span, from - 1ms]`，复用同一 `buildFilterWhere`。
- Top N 与合并在 TS 层统一一个函数 `rankAndMerge(slices, top, { pinUnrecordedLast: true })`，composition / series / efficiency 共用，保证三处「其他」包含的成员一致。
- `activity`：`strftime('%w', created_at, 'localtime')`（0=周日 → 转为周一=0）× `strftime('%H', …)`。
- 不新增表、不加列；必要时补索引 `turn_usage(model, created_at)`（`modelKey` 过滤用）。

### 8.4 数据流

```mermaid
flowchart LR
  F["筛选状态 (range / agent / modelKey / project)"] --> Q1["GET /api/usage/insights"]
  F --> Q2["GET /api/usage/breakdown?groupBy=tab"]
  Q1 --> K["KPI 指标带"]
  Q1 --> T["用量趋势"]
  Q1 --> D["构成环形图"]
  Q1 --> E["结构与缓存 / 速度与延迟"]
  Q1 --> H["活跃时段"]
  Q2 --> TB["明细表"]
  D -- "点击扇区" --> F
  TB -- "点击行" --> F
  T -- "点击柱" --> F
```

---

## 9. 前端实现建议

- 文件拆分（`apps/web/src/usage-dashboard/`）：
  - `UsageDashboardDialog.tsx`（外壳 + 筛选状态，替换原文件，`App.tsx` 引用路径不变或同步改）
  - `UsageFilterBar.tsx`、`UsageKpiStrip.tsx`、`UsageTrendChart.tsx`、`UsageCompositionDonut.tsx`、`UsageEfficiencyBars.tsx`、`UsageLatencyRanges.tsx`、`UsageActivityHeatmap.tsx`、`UsageBreakdownTable.tsx`
  - `usage-format.ts`（Token/时长/环比格式化）、`usage-colors.ts`（稳定配色映射）
- ECharts：抽 `charts/useEChart.ts`（init / setOption / ResizeObserver / dispose，SVG renderer），趋势与环形图用它；`BarChart / LineChart / PieChart / Grid / Tooltip / Legend / SVGRenderer` 已注册，无需新增模块；「未记录模型」斜线纹理用单个数据项的 `itemStyle.decal`（不要开全局 `aria.decal`，否则所有扇区都会带纹理）。看板图表模块用 `React.lazy` 懒加载，打开看板前 0 KB。
- 分段切换控件：抽一个 `UsageSegmented`（现有预设按钮样式），激活态 `bg-accent text-accent-fg`，带一个 `transform` 滑动的选中底块（`--dur-base` / `--ease-swift`）。
- React Query：`placeholderData: keepPreviousData`，`staleTime: 15s` 保持；刷新按钮同时 refetch insights + breakdown。
- 所有文案走 `L(zh, en)`；新增 i18n 键不暴露 `ACP / JSONL / ttft / turn_usage` 等字段名（英文版用 `Time to first token` 而非 `TTFT`，中文「首字延迟」）。

---

## 10. 给 Neon Extra 的执行验收清单

### 10.1 后端（vitest 必须覆盖）

- [ ] `packages/storage/src/usage.ts` 不再包含字面量 `'默认模型'`；`breakdown('model')` 对 `NULL / '' / '默认模型'` 合并为 **1 项** `modelKey='__unrecorded__'`，且 `agents[]` / `children[]` 列出涉及的 Agent
- [ ] `cpa/claude-opus-5-5`、`claude-opus-5-5`、`cpa/claude-opus-5-5[1m]` 合并为 1 项 `claude-opus-5-5`，`rawModels` 含 3 个原始值，`children` 按渠道 × Agent 拆分
- [ ] `describeUsageModel` 单测覆盖 5.3 表格全部样例 + opaque 编码值 + 美化失败回退原始 ID
- [ ] `modelKey` 过滤：规范化 key 与 `__unrecorded__` 均正确；原 `model` 精确过滤行为不变
- [ ] `/api/usage/insights`：`buckets` 连续补零（7 天 = 7 桶、今天 = 24 桶）；`previous` 在 `all` 时为 `null`；`composition.model` 在带 `modelKey` 过滤时仍返回全部扇区；Top N 合并后 `share` 之和 = 1（±0.001）；「其他」成员在 composition / series / efficiency 三处一致
- [ ] TTFT P50/P90 计算与手算一致；无计时数据组返回 `null`
- [ ] `agent-dock usage` CLI 输出不回归（`usage-cli.ts` 相关测试通过）

### 10.2 前端静态检查

- [ ] `native-controls-consistency.test.ts` 通过；看板目录无原生 `<select>` / `input[type=date…]` / `window.alert|confirm|prompt`
- [ ] 新增守卫测试：`apps/web/src/usage-dashboard/**` 不含 `默认模型`、`ACP`、十六进制色值与 `rgba(` 硬编码
- [ ] `pnpm lint`、`pnpm typecheck`、相关 vitest、`pnpm build` 全绿；主 bundle 不含 echarts（仍在懒加载 chunk）

### 10.3 `ego-browser` 实机验收（`pnpm build` 后 `node apps/server/dist/cli.js dev up` 隔离沙箱，禁止碰 4310）

| # | 场景 | 通过标准 |
|---|---|---|
| 1 | 打开看板（近 7 天） | Header 无副标题；KPI 带 5 项横排、无卡片边框；首屏出现趋势堆叠柱 + 环形图 |
| 2 | 模型 Tab | **只有 1 行「未记录模型」**，没有任何「默认模型」；Claude Opus 5.5 只有 1 行且可展开看到渠道 |
| 3 | 环形图 hover | 中心数值切换为该扇区值与占比，其余扇区变淡；Tooltip 格式符合 4.3 |
| 4 | 点击扇区「Gemini 4 Neon」 | 出现 Chip `模型: Gemini 4 Neon ✕`；KPI/趋势/效率/热力/明细全部重算；环形图仍显示全部扇区且该扇区外移 |
| 5 | 点 Chip ✕ | 恢复全量，Chip 行平滑收起（非闪没） |
| 6 | 维度切换 模型→Agent→项目 | 环形图形变过渡，配色同一对象保持一致 |
| 7 | 点趋势图某天柱 | 时间切换为该日，粒度变为小时，24 根柱 |
| 8 | 「今天」 | 趋势按小时；热力图区块不出现；环比显示对比昨天 |
| 9 | 「全部」 | 粒度自动为周/月；KPI 无环比 |
| 10 | 构成「其他」 | 点击后图例下方展开被合并清单，不触发过滤 |
| 11 | 亮 / 暗 / 任一彩色主题（如抹茶） | 图表色、网格、Tooltip 全部跟随；无白底黑块 |
| 12 | 390px 手机视口 | 全屏 Sheet；KPI 两列；环形图图例在下；热力图换成 24 时段柱；明细为可展开行列表；无横向滚动条 |
| 13 | 空范围（选一个无数据的历史日期） | 只显示 `这段时间没有用量` + `看全部时间`，点击可恢复 |
| 14 | `prefers-reduced-motion` | 图表无进场动画、切换无形变，功能正常 |
| 15 | 关闭看板 | 有退场动画；再次打开无 ECharts 残留实例报错 |

截图存证：1440×900 亮色、1440×900 暗色、390×844 手机各一张，放 `docs/qa/usage-dashboard-v2/`。

---

## 11. 已拍板的默认决策（如需调整，主会话可改）

| 决策 | 默认 | 备选 |
|---|---|---|
| 同款模型跨渠道合并 | **合并**，行内展开看渠道 | 不合并，每个原始 ID 一行 |
| 未记录模型在表格中的排序 | **按真实量参与排序**（诚实呈现）；仅在环形/趋势里固定在末尾 | 表格中也固定置底 |
| 费用 | **不占 KPI 位**，有数据才在 Token 旁出现 | 保留独立 KPI 卡 |
| 弹窗宽度 | **加宽到 1200px** | 保持 1024px（结构/速度图改上下堆叠） |
| 热力图 | **桌面保留、手机换时段柱** | 首版不做热力图 |
| 图表库 | **复用已有 ECharts**（趋势/环形）+ 纯 CSS/SVG（KPI 火花线、结构条、速度范围、热力格） | 全部手写 SVG |
