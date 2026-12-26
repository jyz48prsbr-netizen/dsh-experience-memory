# 覆盖提案与主人确认（增量设计）

## 意图与原因

某条成功流程被多次验证并记为 `verified` 后，因外部规则变化突然失败一次，随后又连续成功。当前实现只会新增一条 `probable` 的 `lesson` 候选，旧 `verified` 流程仍按「已验证」注入，可能误导后续会话继续用旧规则。需要在检测到「时序性失效」时提出覆盖提案，等主人明确同意再覆盖旧记忆。

## 目标 / 非目标

**目标**
1. 检测「既有成功流程 → 失败 → 连续成功 2 次」的时序，生成覆盖提案，不自动改旧条目。
2. 每轮把待确认提案随按需记忆一起提示给主人，并给出确认方式。
3. 主人明确同意后才覆盖旧条目，旧版本留历史；拒绝则丢弃提案、保留旧条目。

**非目标**
- 不自动覆盖 `verified` 条目，不允许 Agent 自行发起覆盖。
- 不调用模型生成提案（零模型调用状态机）。
- 不改现有 `verified` 的达成规则（≥2 跨会话独立成功证据或主人确认）。

## 触发条件（事实，基于现有实现）

- 目标条目：`status === 'active'`、`kind === 'workflow'`、`toolSignature` 非空、`confidence` 为 `verified` 或 `probable`。
- 阶段 1（失败）：`onToolResult` 失败且 `signatureOf({name, arguments})` 命中目标条目 → 在条目上写 `review = { state: 'pending_review', failedAt, failedQuote, sessionId, failureCount }`，**不降置信度、不删除条目**。
- 阶段 2（后续成功）：同签名成功且 `review.state === 'pending_review'` → `successStreak++`；达到 **2** 时写 `overrideProposal = { id, targetId, oldTitle, oldBody, proposedTitle, proposedBody, evidence: [失败证据, 成功证据…], createdAt, state: 'awaiting_owner' }`，并把 `review.state` 置为 `awaiting_owner`。旧条目的 `title/body/confidence` 此时**保持不变**。
- 偶发失败（失败后只成功 1 次，或后续成功的是不相关签名）不生成提案；`review` 在 24 小时后自动过期清理。

**状态机定稿（实现者决定）**
- 2 次成功**允许发生在同一会话**（规则变化往往在同一会话内被观察到），不要求跨会话。
- 待复核期间再次失败：`failureCount++`、`successStreak = 0`、刷新 `failedQuote/failedAt`。
- 不相关签名的成功：忽略，既不累计也不打断 `successStreak`。
- `pending_review` 期间旧条目的 `confidence` 冻结，但既有证据累计路径仍可继续追加成功证据；提案一旦生成，`awaiting_owner` 优先。
- 目标匹配沿用 `signatureOf` 精确匹配（与现有证据累计一致）；若同签名命中多条目标，取 `updatedAt` 最新的 `active` workflow。
- `pending_review` 24 小时无后续成功则惰性过期清理（在 `load` / `onToolResult` / `recallText` 时检查）；`awaiting_owner` 提案**不自动过期**，等待主人决定，但注入受预算上限约束。

**提案文本来源（零模型调用，实现者决定）**
- `proposedTitle` 沿用旧 `title`（保留主题，不编造新流程名）。
- `proposedBody` = 旧 `body` + `【规则变更候选】失败「{failedQuote}」后，同签名连续成功 2 次：{successQuote}；旧流程可能已失效，请主人确认覆盖。`
- 不调用模型重写正文，不臆造新规则；主人可先用 `memory_update` 修订提案文案再确认。

## 提示与确认

- 在 `systemPrompt.context()` 的 `recallText` 中，除正常命中记忆外追加「待确认覆盖提案」段落：列出提案 id、旧标题/正文、建议新正文、失败与成功证据摘要，以及「主人确认后回复『确认覆盖 <id>』或调用 `memory_confirm_override`」；受 `maxInjectTokens` 约束，零模型调用。
- 新增工具 `memory_confirm_override({ proposalId, action: 'accept' | 'reject' })`：
  - `accept`：仅当提案状态为 `awaiting_owner` 时，把 `proposedTitle/proposedBody` 写回原条目，旧 `title/body/confidence/updatedAt` 存入 `history[]`，合并提案证据，按既有规则重算 `verifiedCount` 与 `confidence`，清除 `review` 与 `overrideProposal`，调用 `store.save()`。
  - `reject`：清除 `review` 与 `overrideProposal`，保留旧条目，调用 `store.save()`。
- 工具描述明确「仅在主人明确同意后调用」；提案不会由 Agent 自行产生覆盖动作。

**确认通道与注入预算（实现者决定）**
- 插件不拦截用户消息（现有架构无该钩子）；对话中主人回复「确认覆盖 <id>」后，由 Agent 调用 `memory_confirm_override` 执行，与 `ownerConfirmedIds` 的「主人授权、Agent 执行」模式一致，不额外校验调用者来源。
- 提案段**优先于命中记忆**，预留最多 200 tokens；即使无用户消息或命中为空，只要存在 `awaiting_owner` 提案仍展示提案段；提案按 scope 过滤（global 或与当前 cwd 同 git 根的 project 提案）。

## 数据模型增量

条目新增可选字段：
```
review?: { state: 'pending_review'|'awaiting_owner', failedAt, failedQuote, sessionId, failureCount, successStreak, updatedAt }
overrideProposal?: { id, targetId, oldTitle, oldBody, proposedTitle, proposedBody, evidence[], createdAt, state: 'awaiting_owner' }
history?: Array<{ title, body, confidence, updatedAt, reason }>
```

## 验收标准

1. 单元测试：多次成功（verified）→ 失败 1 次 → 标 `pending_review` 且旧条目未变；再连续成功 2 次 → 生成 `awaiting_owner` 提案，旧条目仍 `verified`。
2. 单元测试：偶发失败（只成功 1 次）不生成提案；不相关工具成功不累计 streak。
3. 单元测试：`recallText` 注入文本包含提案 id、旧/新正文与确认方式。
4. 单元测试：`accept` 覆盖并写入 `history[]`、落盘；`reject` 保留旧条目并清除提案。
5. 全量套件保持绿（现有 50 项 + 新增项）。
