# 长期经验记忆（dsh-experience-memory-plugin）

从本机历史会话与本机 git 记录提炼结构化经验，之后按当前任务按需检索注入，减少删会话后的遗忘与重复试错。

## 记忆条目

五类：`workflow`（已验证流程）、`lesson`（失败教训）、`convention`（项目约定）、`decision`（决策原因）、`principle`（底层原理）。

每条包含标题、正文、关键词、适用范围（`global` 或 `project:<git 根>`）、置信度、验证次数、状态、去重键、工具签名与来源证据列表。

## 置信度规则

- `verified`：≥2 条跨会话独立成功证据，或主人明确确认；禁止 Agent 自确认。
- `probable`：单次有明确证据的成功或约定。
- `tentative`：推断或单次观察；注入时标注「待核实」。
- `disputed`：出现反例或冲突；默认不注入，等待复核。

删除会话会将该会话来源的证据标为失效；条目失去全部有效证据时降级为 `tentative` 并标注「来源已删，待核实」，不删除条目本身。

## 隐私与成本

- 只读本机文件，并用本机钥匙串 GitHub 凭据直调 GitHub API（只读 GET，范围由 Config 白名单或本机 git remote 推断）；其他外部渠道一律禁止。凭据只在内存使用，不落盘、不输出到记忆库或日志；GitHub 不可用时静默降级为本机 git 记录与本机文本。
- 运行时证据累计与候选生成只用零模型调用的状态机；深度压缩仅在初始化或手动 `memory_init` 时执行，受总 token 预算限制。
- 所有文本字段（标题、正文、备注、关键词、证据摘录）写入前统一脱敏；证据摘录 ≤120 字符；记忆库默认不纳入 git 跟踪。

## 主人确认与检索注入

`verified` 只能由 ≥2 条跨会话独立成功证据或主人确认达成；主人可在插件配置 `ownerConfirmedIds` 中列出条目 id 完成确认，Agent 不能自确认。

检索结果通过 `ctx.systemPrompt.context()` 按需注入，固定 `ctx.systemPrompt.section()` 仅放恒定导引文本以维持 KV 缓存。

## 覆盖提案

既有 `workflow` 记忆（带 `toolSignature`）失败 1 次后进入「待复核」，同签名连续成功 2 次生成 `awaiting_owner` 提案并每轮提示，**旧条目的标题、正文与置信度保持不变**。提案正文由旧正文 + 失败/成功证据摘要按模板生成，不调用模型、不臆造新规则。

主人同意后调用 `memory_confirm_override({ proposalId, action: 'accept' })` 才覆盖，旧版本写入 `history[]`；`reject` 则保留旧条目。`pending_review` 24 小时无后续成功即惰性过期；`awaiting_owner` 提案等待主人决定。

## 淡忘与归档

保留度 `R = exp(-(有效年龄 / 7天)^0.8)`，有效年龄 `= 闲置天数 × (1 - importance)`；重要性按当前状态动态计算：`verified` / 约定 / 决策 / 原理 `0.95`、`lesson 0.5`、`probable workflow 0.15`、`tentative 0.1`、`disputed 0`，`memory_update` 可用 `importanceOverride` 手工保护。

旧条目按 `updatedAt` 回填并给 3 天宽限；闲置 ≥3 天且 `R < 0.2` 的非验证条目移入 `archive.jsonl`（不删除，可用 `memory_restore` 恢复）。仅注入命中回春，内存每次更新、磁盘 6 小时节流；`memory_status` 显示淡忘与归档统计；`decayEnabled: false` 完全关闭淡忘。

## 验证状态

68 项单元测试与离线冒烟通过；本机 9 个会话日志（4480 事件）只读预筛产出 35 个候选、0 解析错误；删会话降级、注入预算、覆盖提案与淡忘归档回归通过。
