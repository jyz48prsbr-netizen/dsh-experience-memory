# dsh-experience-memory-plugin

DeepSeek Harness 跨会话长期经验记忆插件。解决「删除会话后忘掉既往操作、反复犯错」的问题，同时只按需注入少量最相关记忆，节省 tokens。

## 功能

- **一次性初始化**：读取本机 `~/.dsh/sessions` 下的历史会话日志（zstd 压缩 JSONL），并用本机钥匙串的 GitHub 凭据直调 GitHub API 读取相关仓库的 commits/issues 与代码上下文（本机 git 记录作为离线兜底），离线预筛后分批压缩为结构化记忆。唯一外部渠道为 GitHub API，其他外部渠道一律禁止；凭据只在内存使用，不落盘、不输出。
- **五类结构化条目**：高频成功流程、失败教训、项目约定、决策原因、底层原理；每条带来源证据、置信度、验证次数与更新时间。
- **按需检索**：本地 BM25 检索 top-k，默认上限 800 tokens；恒定系统提示词 section 保护 KV 缓存；命中结果作为独立消息注入，不改写用户 prompt。
- **置信度分级**：`verified`（≥2 条跨会话独立成功证据或主人确认）> `probable` > `tentative`（标注「待核实」）；`disputed` 默认不注入。禁止 Agent 自确认 `verified`。
- **维护与去重**：`memory_search`、`memory_add`、`memory_update`、`memory_verify`、`memory_dedupe`、`memory_status`、`memory_init` 工具；字符 3-gram 相似度自动合并重复条目。
- **删会话不遗忘**：删除会话后对应证据标记失效；若条目失去全部有效证据则降级为 `tentative` 并标注「来源已删，待核实」，条目本身不删除。
- **覆盖提案与主人确认**：既有成功流程失败 1 次、随后同签名连续成功 2 次时，生成「待主人确认覆盖」提案并每轮提示，**绝不自动改旧记忆**；主人同意后调用 `memory_confirm_override` 才覆盖，旧版本存入 `history[]`。
- **淡忘与归档**：按「重要性屏蔽 + 使用回春」计算保留度，长期闲置且未验证的泛化流程移入 `archive.jsonl`（不删除，可用 `memory_restore` 恢复）；已验证结论与项目约定受高重要性保护；`decayEnabled: false` 可完全关闭。
- **脱敏**：证据摘录 ≤120 字符并对密钥、token、密码、Cookie 打码；记忆库默认不纳入 git 跟踪。

## 安装与使用

安装后在插件页确认本插件已启用，在新会话中让 Agent 调用 `memory_init` 工具启动初始化（默认手动触发，避免意外模型费用）；初始化支持按预算分批与断点续跑。初始化会用本机钥匙串 GitHub 凭据只读访问 GitHub API；如不希望联网，可在插件配置中设置 `githubRepos: []` 关闭。

出现覆盖提案时，主人回复「确认覆盖 `<提案 id>`」后由 Agent 调用 `memory_confirm_override({ proposalId, action: 'accept' })` 执行；也可 `action: 'reject'` 拒绝并保留旧条目。

## 验证记录（2026-12-26，本机离线冒烟）

- 68 项单元测试全通过；`node --check` 与 `pnpm pack --dry-run` 通过。
- 只读预筛本机 `~/.dsh/sessions` 的 9 个会话日志文件、4480 条事件：产出 35 个候选（workflow 30 / decision 3 / convention 2），0 损坏帧、0 解析错误，耗时约 180ms；未写 profile、未调用模型。
- 回归冒烟：跨会话成功累计升为 `verified` → 删除全部来源会话后降级为 `tentative` 并标注「来源已删，待核实」，条目保留且注入仍在 100 tokens 预算内。
- 运行时注入改用 `ctx.systemPrompt.context()`（符合 DSH 0.4.0 `agent/pre-step` 契约），恒定 section 保留以保护 KV 缓存；所有写入操作落盘；全文本字段脱敏；主人可通过 `ownerConfirmedIds` 配置确认条目；覆盖提案与淡忘归档均经回归验证。
- 未验证：尚未安装到本机 profile，未做 GUI 目视验证与真实模型压缩调用。

记忆库默认位于 `$DSH_HOME/storages/experience-memory/`，可在插件配置中调整目录、top-k、注入 token 上限与初始化预算。

## 依据与借鉴

设计借鉴了 GitHub 上 `dsh-meow-memory`（缓存友好与去重）、`AskTheWay/dsh-auto-memory`（证据链与信任状态）、`tigerless-labs/agent-memory`（本地源真与整理）等项目的机制；本插件为独立零依赖实现。
