# 覆盖提案与主人确认实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为既有成功流程增加「失败 → 同签名连续成功 2 次 → 生成待主人确认的覆盖提案」状态机，主人同意后才覆盖旧记忆并留历史。

**Architecture:** 在 `lib/capture.js` 增加零模型调用的评审/提案状态机，在 `index.js` 的 `systemPrompt.context()` 注入提案段并新增 `memory_confirm_override` 工具；`lib/inject.js` 提供预算内提案渲染。

**Tech Stack:** Node 24 ESM、零运行时依赖、`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-26-override-proposal-design.md`

## Global Constraints

- 绝不自动覆盖 `verified` 条目；仅在 `memory_confirm_override({ action: 'accept' })` 后覆盖。
- 提案正文零模型生成：旧标题 + 旧正文 + 「规则变更候选」失败/成功证据摘要。
- 2 次成功允许同会话；再次失败重置 streak；不相关工具成功忽略；`pending_review` 期间旧条目置信度冻结。
- 沿用 `signatureOf` 精确匹配；多目标取 `updatedAt` 最新的 active workflow。
- 提案段优先、预留 ≤200 tokens，无用户消息时也展示，按 scope 过滤；`pending_review` 24h 惰性过期，`awaiting_owner` 不自动过期。
- 覆盖时旧 `title/body/confidence/updatedAt` 写入 `history[]`，并调用 `store.save()`。

## Review Focus

1. 偶发失败与误报：失败后仅成功 1 次、或期间再次失败、或不相关工具成功 → 均不得生成提案。
2. 旧条目保护：提案生成后旧条目仍 `verified`、标题正文不变；只有主人 accept 才覆盖。
3. 注入预算与可见性：无用户消息、无命中记忆时仍展示提案；提案段 ≤200 tokens 且不挤爆 `maxInjectTokens`。
4. 持久化与回滚：accept/reject 后落盘；accept 的 `history[]` 可回溯旧版本。
5. 过期：24h 前的 `pending_review` 被清理，不影响 `awaiting_owner` 提案。

## Task 1: 状态机与提案生成

**Files:** Modify `lib/capture.js`; Test `tests/override.test.js`
**Interfaces:**
- `createCapture({ store, config })` → `{ onToolResult(exec, result), onSessionDeleted(request), pendingProposals(cwd) }`

- [ ] **Step 1: 写失败测试** — verified workflow → 失败 → pending_review（旧条目不变）→ 连续成功 2 次 → awaiting_owner 提案；偶发失败、再次失败重置、不相关成功忽略、24h 过期。
- [ ] **Step 2: 运行确认 RED** — `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/override.test.js`
- [ ] **Step 3: 实现状态机与 `pruneExpiredReviews`**。
- [ ] **Step 4: 运行确认 GREEN**。
- [ ] **Step 5: Commit**。

## Task 2: 提案注入与主人确认工具

**Files:** Modify `lib/inject.js`、`index.js`; Test `tests/override.test.js`
**Interfaces:**
- `renderProposals(proposals, maxTokens)` → `{ text, tokens }`
- `memory_confirm_override({ proposalId, action })` → `{ ok, action, id }`

- [ ] **Step 1: 写失败测试** — 提案段含提案 id/旧正文/新正文/确认方式、≤200 tokens、无 query 也展示；accept 覆盖+`history[]`+落盘；reject 保留旧条目并清提案。
- [ ] **Step 2: 运行确认 RED**。
- [ ] **Step 3: 实现提案渲染与确认工具**。
- [ ] **Step 4: 全量套件 GREEN（含原有 50 项）+ 冒烟脚本通过**。
- [ ] **Step 5: 更新文档并 Commit**。
