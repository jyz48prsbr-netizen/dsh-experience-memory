# dsh-experience-memory-plugin

DeepSeek Harness 跨会话长期经验记忆插件。解决「删除会话后忘掉既往操作、反复犯错」的问题，同时只按需注入少量最相关记忆，节省 tokens。

## 功能

- **一次性初始化**：读取本机 `~/.dsh/sessions` 下的历史会话日志（zstd 压缩 JSONL）与本机 git 提交记录，离线预筛后分批压缩为结构化记忆；零外部渠道，不访问网络或外部 API。
- **五类结构化条目**：高频成功流程、失败教训、项目约定、决策原因、底层原理；每条带来源证据、置信度、验证次数与更新时间。
- **按需检索**：本地 BM25 检索 top-k，默认上限 800 tokens；恒定系统提示词 section 保护 KV 缓存；命中结果作为独立消息注入，不改写用户 prompt。
- **置信度分级**：`verified`（≥2 条跨会话独立成功证据或主人确认）> `probable` > `tentative`（标注「待核实」）；`disputed` 默认不注入。禁止 Agent 自确认 `verified`。
- **维护与去重**：`memory_search`、`memory_add`、`memory_update`、`memory_verify`、`memory_dedupe`、`memory_status`、`memory_init` 工具；字符 3-gram 相似度自动合并重复条目。
- **删会话不遗忘**：删除会话后对应证据标记失效；若条目失去全部有效证据则降级为 `tentative` 并标注「来源已删，待核实」，条目本身不删除。
- **脱敏**：证据摘录 ≤120 字符并对密钥、token、密码、Cookie 打码；记忆库默认不纳入 git 跟踪。

## 安装与使用

安装后在插件页确认本插件已启用，新会话中可按需要调用 `memory_init` 启动初始化（默认手动触发，避免意外模型费用）；初始化支持按预算分批与断点续跑。

记忆库默认位于 `$DSH_HOME/storages/experience-memory/`，可在插件配置中调整目录、top-k、注入 token 上限与初始化预算。

## 依据与借鉴

设计借鉴了 GitHub 上 `dsh-meow-memory`（缓存友好与去重）、`AskTheWay/dsh-auto-memory`（证据链与信任状态）、`tigerless-labs/agent-memory`（本地源真与整理）等项目的机制；本插件为独立零依赖实现。
