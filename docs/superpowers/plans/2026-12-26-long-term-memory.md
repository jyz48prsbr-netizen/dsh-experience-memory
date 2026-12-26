# 长期经验记忆插件实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现零外部依赖的 DSH 长期经验记忆插件：初始化压缩本机历史会话与本机 git 记录为结构化记忆，运行时按需检索注入，支持新增/更新/去重/置信度分级。

**Architecture:** Host 插件（`index.js`）+ 纯 JS 核心模块（`lib/`），记忆库为 `$DSH_HOME/storages/experience-memory/memories.jsonl` 与 `index.json`；初始化离线预筛 + 分批模型压缩，运行时 BM25 本地检索与纯状态机证据累计，零外部服务与零每轮模型调用。

**Tech Stack:** Node 24（`node:zlib` zstd、`node:test`、`node:fs`）、Cordis Host API（`systemPrompt`、`tools`、`agent/pre-step`、`tools/result`、`workspace/session-deleted`）、无第三方运行时依赖。

**Spec:** `docs/superpowers/specs/2026-12-26-long-term-memory-design.md`

## Global Constraints

- 兼容 DSH `0.4.0-alpha.1` 与 `0.4.0-alpha.2`；`engines.dsh` 按当前安装声明。
- 零外部渠道：只读本机 `~/.dsh/sessions`、本机 git 仓库与本机文本；不访问网络/外部 API。
- `verified` 仅由 ≥2 条跨会话独立成功证据或主人明确确认达成；**禁止 Agent 自确认**。
- 删除会话后证据标 `valid: false`；条目失去全部有效证据则降为 `tentative` 并标注「来源已删，待核实」，不删除条目。
- 运行时零模型调用；固定 `systemPrompt.section` 文本跨轮不变；注入只在 `agent/pre-step` 消息层，不改写用户 prompt。
- `evidence[].quote` ≤120 字符并脱敏（密钥/token/密码/Cookie 打码）；记忆库默认不纳入 git。
- 中文五件套齐全（`locale/zh.json`、`locale/en.json`、`exports`、中文 description、`files` 含 locale）；遵守工作区命名与不删除插件规则。

## Review Focus

1. **zstd 多帧会话日志**：不同帧边界、损坏帧、非 zstd 文件混入 → 测试：多帧拼接与截断帧跳过，不抛未捕获异常。
2. **凭据泄漏**：证据摘录含 `sk-...`、Bearer token、`password=` → 测试：脱敏后无明文凭据且原文长度 ≤120。
3. **置信度越权**：Agent 调 `memory_verify` 自确认、单会话两次成功、删会话后证据全失效 → 测试：三者均不得产生/维持 `verified`。
4. **注入预算与范围泄漏**：大量高相关候选、跨项目 cwd、tentative/disputed 混合 → 测试：token 上限不被突破、project 条目不跨 git 根泄漏、disputed 永不注入。
5. **重复与冲突**：同一经验多次初始化、结论相反的新条目 → 测试：Jaccard ≥0.85 合并证据而非新建，冲突写入 `disputed` 不覆盖 `verified`。

## Task 1: 插件骨架与清单

**Files:**
- Create: `package.json`、`cordis.patch.yml`、`locale/zh.json`、`locale/en.json`、`icon.svg`、`README.md`、`CHANGELOG.md`、`docs/DETAIL.md`
- Test: `tests/manifest.test.js`

**Interfaces:**
- Produces: 包清单导出 `./index.js`、`./lib/*.js`、`./locale/*.json`、`./package.json`；`cordis.patch.yml` 的 `- insert: [{ id: ..., name: '<包名>' }]`。

- [ ] **Step 1: 写清单测试** — 断言 `package.json` 的 name 在 npm 未占用（或用未占用候选）、`engines.dsh` 覆盖 `0.4.0-alpha.1`、`exports` 含 `./locale/*.json`、`files` 含 `locale` 与 `CHANGELOG.md`/`README.md`、`cordis.patch.yml` 的 `name` 等于包名、`locale/zh.json` 与 `locale/en.json` 的 `meta.title/description` 非空。
- [ ] **Step 2: 运行测试确认失败** — `node --test tests/manifest.test.js`，预期 FAIL（文件不存在）。
- [ ] **Step 3: 创建骨架文件** — 按 DSH 0.4.0 插件规范写清单、patch、中文五件套与图标；包名选取未占用名称并回写设计文档与 README。
- [ ] **Step 4: 运行测试确认通过** — `node --test tests/manifest.test.js` 与 `npm pack --dry-run`（或 pnpm 等价）通过，清单含 locale 文件。
- [ ] **Step 5: Commit** — `git add` 本次文件并 commit。

## Task 2: 记忆库核心（schema、去重、置信度、脱敏）

**Files:**
- Create: `lib/store.js`、`lib/text.js`
- Test: `tests/store.test.js`

**Interfaces:**
- `createStore(dir)` → `{ load(), save(), upsert(entry), get(id), list(filter), invalidateSources(sessionIds), stats() }`
- `normalizeText(s: string): string`、`scrubQuote(s: string): string`（≤120 字符并打码）、`similarity(a: string, b: string): number`（字符 3-gram Jaccard）
- `Entry` 字段严格遵循 Spec「条目结构」。

- [ ] **Step 1: 写失败测试** — 覆盖 Review Focus 2、3、5：脱敏、Jaccard ≥0.85 合并证据、Agent 自确认被拒、删会话后全证据失效降级 `tentative` 且标注「来源已删，待核实」、冲突条目写入 `disputed` 不覆盖 `verified`。
- [ ] **Step 2: 运行确认失败** — `node --test tests/store.test.js`。
- [ ] **Step 3: 实现 `lib/text.js` 与 `lib/store.js`** — JSONL 原子写入（临时文件 + rename），`index.json` 保存版本与游标；去重键由规范化标题 + 关键词 + 正文相似度决定。
- [ ] **Step 4: 运行确认通过** — `node --test tests/store.test.js` 全绿。
- [ ] **Step 5: Commit**。

## Task 3: 初始化器（zstd 会话、本机 git 记录、离线预筛、分批压缩）

**Files:**
- Create: `lib/init.js`、`lib/session-reader.js`
- Test: `tests/init.test.js`、`tests/session-reader.test.js`

**Interfaces:**
- `readSessionLog(path)` → `{ sessionId, events: [{ seq, type, data, time }] }`（多帧 `zstdDecompressSync`，跳过损坏帧，兼容明文 `.jsonl`）
- `prescreen(events, opts)` → `{ candidates: [...], cursor }`（无模型调用）
- `runInit({ store, llm, config, onProgress })` → `{ written, skipped, totalTokens, complete }`（受 `initBatchTokens` 与 `initTotalTokenBudget` 约束，可续跑）

- [ ] **Step 1: 写失败测试** — 覆盖 Review Focus 1：多帧 zstd 解压、损坏帧跳过、明文兼容、离线预筛按重复成功/失败修正/规则语句产出候选且不调模型、达到 `initTotalTokenBudget` 时保存游标并返回 `complete: false`。
- [ ] **Step 2: 运行确认失败** — `node --test tests/session-reader.test.js tests/init.test.js`。
- [ ] **Step 3: 实现读取与预筛** — 用 `node:zlib` 多帧解压；本机 git 记录通过 `git log` 读取工作区仓库提交与路径，不访问外部渠道；压缩批次调用 `llm.stream` 并严格解析 JSON 条目。
- [ ] **Step 4: 运行确认通过** — 两个测试文件全绿。
- [ ] **Step 5: Commit**。

## Task 4: 检索与按需注入

**Files:**
- Create: `lib/retrieve.js`、`lib/inject.js`
- Test: `tests/retrieve.test.js`、`tests/inject.test.js`

**Interfaces:**
- `buildIndex(entries)` → BM25 索引；`retrieve(index, query, opts)` → `Entry[]`（按相关度 × 置信度权重 × 新近度排序，排除 `disputed`，应用 `minConfidence` 软偏好与 `mineScope`）
- `memorySectionText()` → 恒定字符串（≤120 tokens）；`buildInjection(entries, maxTokens)` → `{ messages, tokens }`

- [ ] **Step 1: 写失败测试** — 覆盖 Review Focus 4：token 上限不被突破、project 条目按 git 根匹配不跨项目泄漏、无高置信命中时放宽到 `tentative` 且带「待核实」、`disputed` 永不注入、`memorySectionText()` 两次调用严格相等。
- [ ] **Step 2: 运行确认失败** — `node --test tests/retrieve.test.js tests/inject.test.js`。
- [ ] **Step 3: 实现检索与注入** — `agent/pre-step` 中 spread decision 后插入独立 developer 消息，不改写用户原消息；`ctx.systemPrompt.section()` 注册恒定文本。
- [ ] **Step 4: 运行确认通过** — 两个测试文件全绿。
- [ ] **Step 5: Commit**。

## Task 5: 工具与事件联动

**Files:**
- Create: `index.js`、`lib/capture.js`
- Test: `tests/capture.test.js`

**Interfaces:**
- `apply(ctx, config)` 注册 `memory_search`、`memory_add`、`memory_update`、`memory_verify`、`memory_dedupe`、`memory_status`、`memory_init`
- `createCapture({ store, config })` → `{ onToolResult(exec, result), onSessionDeleted(request) }`（纯状态机，零模型调用）

- [ ] **Step 1: 写失败测试** — 覆盖 Review Focus 3、5：`toolSignature` 匹配累加 `verifiedCount`、跨会话第 2 条证据才升 `verified`、`memory_verify` 的 Agent 自确认被拒、失败→修正→成功生成 `probable` lesson 候选、`onSessionDeleted` 只对全证据失效条目降级。
- [ ] **Step 2: 运行确认失败** — `node --test tests/capture.test.js`。
- [ ] **Step 3: 实现 `index.js` 与 `lib/capture.js`** — `ctx.tools.register()`、`ctx.on('tools/result')`、`ctx.on('workspace/session-deleted')`、`ctx.on('agent/pre-step')`；所有注册在插件 effect 内可释放。
- [ ] **Step 4: 运行确认通过** — `node --test tests/capture.test.js`；全量 `node --test tests/` 通过。
- [ ] **Step 5: Commit**。

## Task 6: 真机初始化与回归验证

**Files:**
- Modify: `README.md`、`docs/DETAIL.md`（补真实使用说明与验证记录）
- Test: `tests/e2e-smoke.js`（手动运行的冒烟脚本，不纳入默认单测）

- [ ] **Step 1: 语法与清单校验** — 对 `index.js` 与 `lib/*.js` 运行 `node --check`，`npm pack --dry-run` 核对清单与体积。
- [ ] **Step 2: 真机离线预筛验证** — 对本机 `~/.dsh/sessions` 现有 14 个 `session.v4.jsonl.zstd` 运行只读预筛，记录候选数量、耗时与解析失败数，不写 profile、不调用模型。
- [ ] **Step 3: 置信度与删会话回归** — 用临时目录模拟「跨会话成功 → verified → 删会话 → 降级 tentative + 标注」，核对注入文本标签与预算。
- [ ] **Step 4: 交付说明** — 报告已验证项与未验证项（未安装到本机 profile、未做 GUI 目视验证），给出主人自行安装与调用 `memory_init` 工具的步骤。
- [ ] **Step 5: Commit** 并完成自检。
