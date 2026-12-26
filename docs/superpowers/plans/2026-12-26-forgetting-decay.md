# 记忆淡忘与归档实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为长期经验记忆增加「重要性屏蔽 + 使用回春」的淡忘机制，闲置泛化流程归档到 `archive.jsonl`（可恢复），保护已验证结论与项目约定。

**Architecture:** 新增 `lib/decay.js` 纯函数模块；`lib/store.js` 管理归档文件与 `lastAccessedAt` 回填；`lib/retrieve.js` 乘保留度权重；`lib/inject.js` 返回 `injectedIds`；`index.js` 负责回春、节流与 `memory_restore` 工具。

**Tech Stack:** Node 24 ESM、零运行时依赖、`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-26-forgetting-decay-design.md`

## Global Constraints

- 定稿参数：`halfLifeDays=7`、`decayMinAgeDays=3`、`decayGraceDays=3`、`decayArchiveThreshold=0.2`、`decayRejuvenationSaveHours=6`、`decaySweepIntervalHours=24`。
- 重要性动态计算：`disputed 0` / `tentative 0.1` / `probable workflow 0.15` / `lesson 0.5` / `verified|convention|decision|principle 0.95`；`importanceOverride` 优先。
- 旧条目 `lastAccessedAt` 回填 `updatedAt || createdAt || now`，宽限 3 天；不写静态 importance。
- 只注入命中回春，磁盘保存 6 小时节流；`decayEnabled: false` 完全关闭淡忘。
- 归档不删除：移入 `archive.jsonl` 并可用 `memory_restore` 恢复；零模型调用。

## Review Focus

1. 误归档保护：`verified`、约定/决策/原理、3 天宽限内条目、主人确认条目不得归档。
2. 旧库升级：无 `lastAccessedAt` 的旧条目按 `updatedAt` 回填且不立即归档。
3. 回春节流：仅实际注入条目回春，内存每次更新、磁盘 6 小时节流；`decayEnabled:false` 不回春。
4. 检索降权与排序：同相关度下高保留度优先，`disputed` 仍排除。
5. 归档可逆：`archive.jsonl` 可恢复为 active 并回春，不出现重复 id。

## Task 1: 纯函数与存储归档

**Files:** Create `lib/decay.js`; Modify `lib/store.js`; Test `tests/decay.test.js`
**Interfaces:**
- `importanceOf(entry)`, `retentionOf(entry, now, config)`, `shouldArchive(entry, now, config)`
- `store.applyDecay(config)` → `{ archived, scanned }`; `store.restore(id)` → `Entry | null`; `store.archiveList()` → `Entry[]`

- [ ] **Step 1: 写失败测试** — 重要性优先级、屏蔽曲线、误归档保护、旧条目回填、归档与恢复。
- [ ] **Step 2: 运行确认 RED**。
- [ ] **Step 3: 实现 `lib/decay.js` 与 `store` 归档/恢复/回填**。
- [ ] **Step 4: 运行确认 GREEN**。
- [ ] **Step 5: Commit**。

## Task 2: 检索降权、回春、状态与工具

**Files:** Modify `lib/retrieve.js`、`lib/inject.js`、`index.js`; Test `tests/decay.test.js`
**Interfaces:**
- `retrieve(index, query, { decay, ... })` → 按保留度降权排序
- `buildInjection(entries, maxTokens)` → `{ messages, tokens, injectedIds }`
- `memory_restore({ id })`、`memory_status` 增加 `byRetention` / `archiveCount`

- [ ] **Step 1: 写失败测试** — 保留度排序、仅注入命中回春、6 小时节流、`decayEnabled:false` 全关、`memory_restore`。
- [ ] **Step 2: 运行确认 RED**。
- [ ] **Step 3: 实现接线**。
- [ ] **Step 4: 全量套件 GREEN（现有 60 项 + 新增项）+ 冒烟通过**。
- [ ] **Step 5: 更新文档并 Commit**。
