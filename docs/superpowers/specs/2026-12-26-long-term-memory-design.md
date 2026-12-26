# 长期经验记忆插件设计（dsh-experience-memory）

## 意图与原因

删除会话后，Agent 会忘掉以前已经验证过的操作流程、踩过的坑、项目约定和决策依据，导致反复犯同一个错、反复做同样的调研。目标是把这些「跨会话才成立的经验」从历史会话中一次性提炼出来，以结构化、可溯源、可维护的形式长期保存；后续会话只按需取最相关的少量条目，避免全量加载浪费 tokens。

## 目标 / 非目标 / 反目标

**目标**
1. 初始化一次性通读本机全部历史会话，并**用本机钥匙串的 GitHub 凭据直调 GitHub API** 读取相关仓库记录与代码上下文（commits、issues/PR 等，辅以本机 git 记录），压缩为结构化记忆。
2. 五类条目：高频成功流程、失败教训、项目约定、决策原因、底层原理。
3. 后续会话按需检索最相关记忆（默认 top-k、token 上限），不把全库塞进提示词。
4. 支持新增经验、更新、去重、置信度区分；优先采用已验证结论，明确标注不确定信息。
5. 删除会话后经验条目不丢失；失去全部有效证据的条目按保守策略降级并明确标注，不虚报已验证。

**非目标**
- 不做云端存储、向量数据库或外部 embedding 服务。
- 不逐字保存历史对话；记忆是派生缓存，原始会话日志仍是唯一真相源。
- 不改写用户 prompt，不自动删除已验证记忆。

**反目标（会让方案失败）**
- 每轮全量注入记忆库，或注入未经标注的猜测，或把已失效来源的未验证结论当成事实。
- 为了记忆而大幅拖慢每轮响应或产生高额模型调用费用。

## 约束（事实，来自当前安装）

- 运行 DSH `0.4.0-alpha.1`（官方已发布 `0.4.0-alpha.2`）；Node `24.22.3`，`node:zlib` 自带 `zstdDecompressSync` / `createZstdDecompress`，可直接解压 `session.v4.jsonl.zstd`。
- 本机历史会话位于 `~/.dsh/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd`，多帧 zstd 压缩 JSONL；事件含 `user/message`、`assistant/message`、`tool/call`、`tool/result`、`turn/end` 等。
- 已核实的扩展点：`ctx.systemPrompt.section()` / `context()`、`ctx.tools.register()`、`agent/pre-step`（waterfall）、`tools/result`（emit）、`session/event`（emit）、`workspace/session-deleted`（parallel）、`ctx.get('llm')?.stream()`、`ctx.get('agentDefaultModel')?.currentSelection()`。
- 唯一外部渠道：本机 GitHub 凭据直调 GitHub API（只读）；其他外部渠道（网页搜索、镜像站、其他 API）一律禁止。凭据只在进程内存中用于请求头，不落盘、不写入记忆库、不出现在日志；仓库范围由 Config 白名单或本机 git remote 推断。
- 本机 `dsh-mnemon` 目录当前不在 profile 中；本插件独立实现，不依赖它。

## 实现路线（Approaches）

1. **A · 自研轻量零依赖插件（已选）**：本地结构化记忆库 + 离线初始化 + 本地 BM25 按需检索 + 宿主工具与事件联动。完全贴合需求、可控、省 tokens、无外部服务；代价是初始化需一次离线模型分析（受预算控制）。
2. **B · 基于 `dsh-meow-memory` 扩展**：复用七层 SQLite 与首轮注入，增加历史初始化与置信度。机制成熟，但绑定他人代码、对 0.4.0 兼容性待验证、可控性低。
3. **C · 纯技能 + 本地脚本**：靠 Agent 主动检索记忆文件。最轻，但没有首轮自动注入，删会话后可靠性弱。

选 A 的理由：本需求的核心是「一次性历史回溯 + 防重犯 + 置信度可审计」，与现有插件「边聊边记」不同；自研可以把来源证据、验证次数、去重和注入预算做成第一等公民。借鉴 GitHub 项目的成熟机制：`Phant0Meow/dsh-meow-memory`（缓存友好 section、去重、峰时抑制）、`AskTheWay/dsh-auto-memory`（信任状态与证据链）、`tigerless-labs/agent-memory`（Markdown 源真与 sleep-time 整理）、`mem0ai/mem0`（语义去重思路，不采用其云端路线）。

## 架构与数据模型

**存储**：`$DSH_HOME/storages/experience-memory/` 下 `memories.jsonl`（每条一行 JSON，人可读、可备份、可 git 跟踪）+ `index.json`（BM25 词表、增量游标、统计）。实现者可在说明为何更优时改用 `node:sqlite`，但须保持同样的导出/导入格式。

**条目结构**
```
{
  id, kind, title, body, keywords[], scope,          // scope: global | project:<cwd>
  confidence, verifiedCount, status,                 // active | superseded | deprecated
  dedupeKey, toolSignature?,                         // toolSignature: 工具名 + 规范化参数键，用于运行时证据映射
  evidence[{ origin, sessionId?, seq?, commit?, quote, observedAt, valid }],
  createdAt, updatedAt, lastVerifiedAt
}
```

**scope 匹配规则**：`project:<cwd>` 在初始化时归并为「该 cwd 所属 git 仓库根」（无 git 仓库则用精确 cwd）；检索时当前 cwd 归属同一仓库根即命中，否则只取 `global`。这样子目录能继承项目约定，又不跨项目泄漏。

**置信度四态**
- `verified`：≥2 条**跨会话独立**成功证据，或主人明确确认；默认最高优先注入。禁止 Agent 自确认升为 `verified`。
- `probable`：单次有明确证据的成功/约定；次优先。
- `tentative`：推断或单次观察；仅当无更高优先级条目且未超预算时注入，必须带「待核实」标注。
- `disputed`：出现反例或冲突；默认不注入，等待复核。

「独立」证据指来自**不同会话**的成功观察；同一会话内的重复调用只算 1 条。`memory_verify` 只允许主人确认或补充跨会话证据，禁止 Agent 以自身判断把条目标成 `verified`（已定稿）。

**五类 kind**：`workflow` / `lesson` / `convention` / `decision` / `principle`。

## 行为设计

### 1. 初始化（一次性 + 增量）
1. 扫描 `~/.dsh/sessions/**/session.v4.jsonl.zstd`，用 `node:zlib` 多帧解压并逐行解析 JSONL；按 `sessionId + seq` 游标只处理未读事件。
2. 读取本机 GitHub 相关记录与代码上下文：从本机钥匙串读取 GitHub 凭据，直调 `https://api.github.com/repos/<owner>/<repo>` 的 commits、issues/PR 与相关代码上下文（只读 GET，限定仓库白名单与条数上限）；同时读取本机规则/CHANGELOG/DETAIL 等文本与本机 git 记录作为离线兜底。凭据不落盘、不输出；GitHub 不可用时静默降级，不影响本地会话初始化。
3. **离线预筛**（不耗模型 token）：按重复工具调用序列、成功 `tool/result`、失败 `tool/result` + 后续修正、用户明确规则语句、决策措辞、原理说明，抽取候选片段并去重，按出现频次与项目相关性排序，受 `initBatchTokens` 限制。
4. **分批压缩**：用宿主 `llm.stream`（或 `/memory-init` 命令由当前 Agent 执行）按批把候选片段压缩为符合上述 schema 的条目，强制输出来源证据；每批写入前做去重合并与置信度判定，单批失败可重试且不影响已写入批次。
5. 生成 `MEMORY.md` 人可读摘要，并记录初始化完成状态与游标。

### 2. 运行时按需检索与注入
- 注册一个**文本恒定**的 `ctx.systemPrompt.section()`（约 80–120 tokens）作为记忆导引与工具说明，保护 provider KV 缓存。
- 在 `agent/pre-step` 中，从当前用户消息、cwd 与会话标题提取关键词，本地 BM25 检索，按「相关度 × 置信度权重 × 新近度」排序取 top-k（默认 5 条，总预算默认 800 tokens）；`verified` 优先，`disputed` 排除，`tentative` 必须带「待核实」标签。
- 命中结果作为**独立 developer 消息**插入 `messages`（不改写用户原消息），每条带 id、置信度与来源缩略，方便 Agent 溯源与复核。

`minConfidence` 是**软偏好而非硬门槛**：先取 `verified` / `probable`，命中不足时才放宽到 `tentative` 并显式标注「待核实」；`disputed` 始终排除。

### 3. 新增、更新、去重、置信度
- 工具：`memory_search`、`memory_add`、`memory_update`、`memory_verify`、`memory_dedupe`、`memory_status`、`memory_init`。
- **运行时零模型调用**：观察 `tools/result` 与 `session/event` 只用纯状态机（计数器 + 模板候选），不在每轮调用 LLM，避免拖慢响应或产生模型费用；深度总结只在初始化与 `/memory-init` 执行。
- **证据映射**：初始化时为带明确工具调用模式的条目写入 `toolSignature`（工具名 + 规范化参数键，忽略易变值）；运行时用「`toolSignature` 精确匹配 → `dedupeKey` / 关键词匹配」两级索引把成功结果映射到既有条目，累加 `verifiedCount`，不依赖每次调模型分类。
- 出现工具失败后紧跟修正并最终成功，按模板生成 `lesson` 候选（默认 `probable`，待确认），不自动生成 `verified`。
- 去重：规范化标题 + 关键词 + 正文字符 3-gram Jaccard ≥ 0.85 判为重复，合并 evidence、更新 `lastVerifiedAt`，不新建条目。
- 冲突：新条目与既有 `verified` 条目结论相反时，不覆盖，写入 `disputed` 候选等待主人/Agent 复核。
- **脱敏**：`evidence[].quote` 只存 ≤120 字符的短摘录，写入前用正则打码密钥、token、密码、 Cookie 与疑似凭据；不把原始对话长文本写入记忆库；默认不把记忆库纳入 git 跟踪（可手动导出脱敏副本）。
- `workspace/session-deleted`：把引用被删会话的证据标为 `valid: false`；若条目因此**不再有任何有效证据**，降级为 `tentative` 并标注「来源已删，待核实」，**不删除条目本身**（保守策略，已定稿）；仍有其他有效证据的条目维持原置信度。

### 4. 配置（Config）
`enabled`、`memoryDir`、`topK`（默认 5）、`maxInjectTokens`（默认 800）、`minConfidence`（默认 `probable`，软偏好）、`initBatchTokens`（默认 4000）、`initTotalTokenBudget`（默认 60000，达上限即停止并保存游标，本次标记为「部分完成，可续跑」）、`autoCapture`（默认 true，仅零 token 状态机）、`githubRepos`（可选白名单，默认由本机 git remote 推断）、`githubMaxPerRepo`（默认 20）、`峰时抑制窗口`（可选，仅影响初始化）。

## 验收标准

1. 单元测试：zstd 多帧解压、JSONL 解析、BM25 排序、去重阈值、四态置信度迁移、删除会话降级、注入 token 上限。
2. 真机初始化：对本机现有 14 个会话日志完成一次初始化，产出结构化条目与来源证据，token 消耗在预算内。
3. 回归验证：删除一个测试会话后，新会话中仍能检索到该会话贡献的经验条目；若该条目全部证据来自被删会话，则已降级为 `tentative` 并标注「来源已删，待核实」，且 `verified` 条目不能由 Agent 自确认产生。
4. 缓存友好：固定 section 文本跨轮不变；注入只在 `agent/pre-step` 的消息层发生。
5. 脱敏：含密钥样式文本的证据摘录在写入后被打码，不出现明文凭据。

## 明确留给实现者的决定

- 插件最终包名与图标：已定稿 `dsh-experience-memory-plugin`（npm 未占用）与原创 `icon.svg`，符合工作区命名与中文五件套规则。
- 记忆库采用 JSONL + 内存索引还是 `node:sqlite`（默认 JSONL）。
- 是否提供 Client 设置页（第一版可只提供工具与命令，符合最小可行交付）。
- 初始化分析由宿主 `llm.stream` 自动执行，还是由 `/memory-init` 命令手动触发（默认手动触发以避免意外模型费用，工具可一键启动）。
