# 记忆淡忘与归档（增量设计）

## 意图与原因

当前记忆库只增不减，32 条中 27 条为泛化 `workflow`，长期不用的条目会持续占掉每轮 top-k 注入名额。需要一种低成本、可逆的淡忘机制：让闲置且未验证的条目逐步降低检索权重，并在长期无用时归档，同时保护已验证结论与项目约定。

## 目标 / 非目标

**目标**
1. 引入「重要性屏蔽 + 使用回春」的保留度计算，零模型调用、零外部依赖。
2. 按需检索时按保留度降权；命中即回春。
3. 低于保留阈值且长期未命中的非验证条目移入 `archive.jsonl`（归档不删除，可恢复），不再注入。
4. `memory_status` 展示淡忘与归档统计。

**非目标**
- 不硬删除任何条目，不改 `verified` 达成规则，不调用模型评分。
- 不依赖正在创建的统计页面；页面后续可自行读取新统计字段。

## 算法（借鉴 ramtoo-cell/agentic-memory-decay，MIT）

- `importance`（0..1，**按当前条目状态实时计算，不落盘静态值**，因此置信度升级/降级自动联动）：
  - `disputed` → `0`
  - `tentative`（含「来源已删，待核实」降级）→ `0.1`
  - `verified` 或 `convention` / `decision` / `principle` → `0.95`
  - `lesson` → `0.5`
  - 其余（`probable` `workflow`）→ `0.15`
  - 可选 `importanceOverride`（0..1，由 `memory_update` 手工设置并落盘）优先于自动推导，供主人保护特定条目。
- `ageDays = (now - lastAccessedAt) / 86400000`
- `effectiveAge = ageDays × (1 - importance)`（重要性屏蔽）
- `retention = exp(-(effectiveAge / halfLifeDays) ** 0.8)`（艾宾浩斯风格曲线，定稿 `halfLifeDays = 7`）
- 检索排序：`score × (0.2 + 0.8 × retention)`，避免低分条目瞬间消失；是否移除交给归档。

**旧条目迁移与回春实现（实现者决定）**
- 旧条目缺少 `lastAccessedAt` 时按 `updatedAt || createdAt || now` 回填，并给予 `decayGraceDays = 3` 天宽限期（宽限期内不归档）；`importance` 不回填，按上述规则实时推导。
- `buildInjection` 保持纯函数，额外返回实际写入注入文本的 `injectedIds`（被预算截断而未注入的条目不回春）。
- 仅**注入命中**回春（工具自动捕获不触发）；回春由 `index.js` 的 `recallText` 负责：`injectedIds` 对应条目**内存中每次命中都更新** `lastAccessedAt = now`；`store.save()` 由 `meta.lastRejuvenationSaveAt` 节流（**6 小时**最多一次），避免每轮 IO；重启至多丢失 6 小时内的回春时间戳。
- `decayEnabled: false` 时**完全关闭淡忘**：检索不乘保留度、不回春、不归档扫描，行为与 0.1.1 一致。

## 归档规则与触发

- 条件：`ageDays >= decayMinAgeDays`（定稿 3）且 `retention < decayArchiveThreshold`（定稿 0.2）且 `confidence !== 'verified'` 且未列入 `ownerConfirmedIds`。
- 动作：从 `memories.jsonl` 移至 `archive.jsonl`（保留完整条目 + `archivedAt` / `archiveReason`），可从归档恢复（提供 `memory_restore` 工具，按 id 恢复为 active 并回春）。
- 触发：惰性扫描，在 `load()` 与 `memory_status` 时执行，且受 `lastDecaySweepAt` 节流（默认每 24h 最多一次），避免每轮开销。
- 配置（Config）：`decayEnabled`（默认 true）、`decayHalfLifeDays`（7）、`decayArchiveThreshold`（0.2）、`decayMinAgeDays`（3）、`decayGraceDays`（3）、`decayRejuvenationSaveHours`（6）、`decaySweepIntervalHours`（24）。

**效果估算（推断，基于公式）**：`probable workflow`（importance 0.15）闲置约 16 天即 `R < 0.2` 归档；`convention`/`verified`（0.95）闲置 100 天仍 `R > 0.6`，基本不误归档。

## 验收标准

1. 重要性屏蔽：同等 30 天闲置，`convention`/`verified` 的 retention 显著高于 `probable workflow`。
2. 命中回春：访问后 `lastAccessedAt` 更新、retention 回升。
3. 归档：低重要性超阈值条目移入 `archive.jsonl`，主库不再注入；`verified` 与新条目（<14 天）不被归档。
4. 恢复：`memory_restore` 能把归档条目恢复为 active 并回春。
5. 检索排序：同相关度下高保留度条目排在低保留度之前。
6. 全程零模型调用；全量单测保持绿。
