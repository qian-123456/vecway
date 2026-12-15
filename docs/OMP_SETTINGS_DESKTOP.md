# OMP 设置（桌面端）维护文档

本文面向维护者，说明设置页 omp 配置键的放置与可见性规则、模型角色与回退链编辑器的行为，以及 omp 升级后的同步步骤。实现代码集中在 `src/features/settings/`。

## 1. 背景与目标

桌面端以 `omp --mode rpc` 运行 omp（见 `docs/ARCHITECTURE.md` §7 的 `rpc_*` 命令族），全程无终端 UI。设置页此前直接镜像 omp TUI `/settings` 面板的标签页，并把键按 8 个类目堆成扁平列表，大量只影响终端渲染与交互的键（主题、状态栏、输入框、键位……）成为噪音，也难以找到想改的东西。

现在设置页**按用户意图组织**（导航见 `docs/ARCHITECTURE.md` §11 D），omp 配置键由 `ompPlacement.ts` 一处定义「键 → 桌面页面 / 小节」，并按三类处理：

- **桌面相关**：影响 agent 核心 / RPC 行为的键，放入对应桌面页面的小节展示（§3）。
- **TUI 专用**：只影响终端界面的键，整组隐藏（§2）。
- **模型角色与回退链**：`modelRoles`、`task.agentModelOverrides` 与 `retry.fallbackChains` 及六个回退开关键（`retry.modelFallback`、`retry.fallbackOn`、`retry.fallbackRevertPolicy`、`retry.usageAwareFallback`、`retry.usageReservePct`、`retry.usageReservePolicy`）由专用页「模型角色」「备用模型与重试」维护（§4）。

同时与 TUI 保持可对照的线索：只给已修改的行做标记（圆点 + tooltip 里的默认值 + 重置）；TUI 的 ⚠ 警告原样保留；TUI 里条件可见的键同样条件可见并给出提示；导航按页显示已修改数量；小节标题带 TUI 分组名；搜索同时匹配中文、英文 TUI 标签与配置键。

## 2. 可见性规则

判定规则：**影响 agent 核心或 RPC 行为的键展示；只影响终端 UI 渲染/交互的键隐藏**。隐藏 ≠ 删除——这些键的值原样保留在 `~/.omp/agent/config.yml`，TUI 里照常生效，只是不占用桌面端界面。

实现见 `src/features/settings/ompPlacement.ts`：`isDesktopRelevant(key)` 对隐藏键与专用编辑器键返回 `false`。

- **隐藏前缀**（`HIDDEN_PREFIXES`）：`theme.` `statusLine.` `composer.` `tui.` `display.` `terminal.` `startup.` `keybindings.` `paste.` `speech.` `stt.` `live.` `spelling.` `loop.` `gc.` `stream.` `collab.` `recap.` `commit.`
- **隐藏精确键**（`HIDDEN_KEYS`）：`symbolPreset` `colorBlindMode` `showHardwareCursor` `autocompleteMaxVisible` `emojiAutocomplete` `doubleEscapeAction` `treeFilterMode` `autoResume` `completion.notify` `error.notify` `read.toolResultPreview` `setupVersion` `hideThinkingBlock` `proseOnlyThinking` `expandThinkingBlocks` `branchSummary.enabled` `branchSummary.reserveTokens` `ask.notify` `git.enabled` `goal.statusInFooter` `read.renderMarkdown` `mcp.renderMarkdownResults` `task.showResolvedModelBadge` `tasks.todoClearDelay` `dev.autoqaConsent` `input.bareExitOnEmptySession` `input.bareSlashCommands` `worktree.onStart` `worktree.onExit` `memories.enabled` `tools.approvalMode`
- **专用编辑器键**（`EDITOR_KEYS` / `EDITOR_PREFIXES`，不进入通用行）：`modelRoles` `task.agentModelOverrides` `retry.fallbackChains` `retry.modelFallback` `retry.fallbackOn` `retry.fallbackRevertPolicy` `retry.usageAwareFallback` `retry.usageReservePct` `retry.usageReservePolicy` `cycleOrder` `modelRoleStorage` `extendedContext`，前缀 `compaction.` `contextPromotion.`。它们分别由「模型角色」「备用模型与重试」「上下文窗口」页维护（§4）。
- **放出的键**（旧版误隐藏）：`readLineNumbers`（改变模型可见的读取文本）、`shellMinimizer.*`（作用于 bash 工具）、`ttsr.*`（构建系统提示与会话判定时读取）。

判定依据：以 [oh-my-pi GitHub 源码](https://github.com/can1357/oh-my-pi) 为准，核对目标版本声明及配置键在 RPC、TUI 和 CLI 中的实际读取路径。

- 桌面启动命令是 `omp --mode rpc --approval-mode <m> --cwd <dir>`（`src-tauri/src/rpc/process.rs`），不是 `rpc-ui`，因此 `hasUI=false`、`tuiTranscript=false`；仅在交互 / TUI 路径读取的键（状态栏、`/loop`、协作、空闲回顾、分支摘要弹窗、通知等）在桌面无效，故隐藏。`/loop`、`/collab` 只有 `handleTui`，RPC 不执行。
- `gc.` / `stream.` / `commit.` 只被 `omp gc` / `omp stream`、`omp clip` / `omp commit` 这类 CLI 命令读取，桌面从不调用。
- `share.*` 与 `update.channel` **保留**：桌面「分享链接」运行 `omp share`，版本更新运行 `omp update` / `omp update --check`，它们都会读取这些键。
- `tools.approvalMode` 隐藏：桌面每次启动都传 `--approval-mode`，omp 把它作为运行时覆盖，配置值对桌面会话无效；真正的控制是「通用 ▸ 默认审批模式」。
- `dev.autoqaConsent` 是同意流程写入的状态值，按策略隐藏；`memories.enabled` 已被 `memory.backend` 取代；`worktree.onStart/onExit` 只在交互模式生效（RPC 固定为 `off` / `keep`）。
- 保留但存疑：`commands.enableClaudeProject` 等四个命令来源开关（RPC 会合并可用命令）、`marketplace.autoUpdate`（RPC 下也会运行，放在「插件」页）、`worktree.cleanSource`（`/wt` 在 RPC 可用）、`dev.autoqa*`。

## 3. 页面与小节放置

每个桌面相关键在 `ompPlacement.ts` 的 `RULES` 表里恰好属于一个小节（`ompSectionFor(key)`）：先按 `exact` 精确匹配（顺序即显示顺序），再按最长 `prefixes` 匹配；`*.enabled` 形式的工具开关归入 `tools.available`；都未命中则落入兜底 `advanced.other`。小节标题旁以灰字显示 TUI 分组名（`tui` 列）。

| 小节 id | 页面 | 标题 | TUI 组 | 匹配规则 |
|---|---|---|---|---|
| `general.system` | `general` | 系统 | Power | `power.sleepPrevention` |
| `privacy.omp` | `privacy` | 密钥脱敏与数据上报 | Privacy | `secrets.enabled` `telemetry.otlpExportEnabled` |
| `about.update` | `about` | omp 更新 | Startup & Updates | `update.channel` |
| `providers.catalog` | `providers`（slot `keys`） | 启用的模型与供应商 | Model | `enabledModels` `enabledProviders` `disabledProviders` `modelProviderOrder` `modelTags` `modelPresets` |
| `providers.advanced` | `providers`（slot `keys`） | 供应商高级选项 | Protocol | 一批 `providers.*` 精确键（端点、并发、WebSocket、缓存等）；前缀 `providers.` `provider.` `auth.` |
| `providers.resets` | `providers`（slot `quota`） | 额度用完时自动兑换 | Services | `codexResets.` `claudeResets.` |
| `thinking.level` | `thinking` | 思考 | Thinking | `defaultThinkingLevel` `providers.autoThinkingMaxEffort` `externalThinking` `omitThinking` `thinkingBudgets.` |
| `thinking.sampling` | `thinking` | 采样参数 | Sampling | `temperature` `topP` `topK` `minP` `presencePenalty` `repetitionPenalty` |
| `thinking.style` | `thinking` | 回复风格 | Prompt | `personality` `textVerbosity` |
| `thinking.tier` | `thinking` | 服务等级 | Sampling | `tier.` |
| `helper.advisor` | `helper-models` | 顾问模型 | Advisor | `advisor.` |
| `helper.prewalk` | `helper-models` | 预探 | Prewalk | `prewalk.` |
| `helper.images` | `helper-models` | 图片与识图 | Vision | `images.` |
| `helper.tiny` | `helper-models` | 本地小模型 | Tiny Model | `providers.tinyModelDevice` `providers.tinyModelDtype` |
| `fallback.retry` | `model-fallback` | 重试 | Retry & Fallback | `providers.anthropic.serverSideFallback` `retry.` |
| `fallback.timeouts` | `model-fallback` | 超时与并发 | Timeouts | `providers.streamFirstEventTimeoutSeconds` `providers.streamIdleTimeoutSeconds` `providers.maxInFlightRequests` |
| `fallback.guard` | `model-fallback` | 防死循环与意外停止 | Thinking | `features.unexpectedStopDetection` `model.loopGuard.` `model.toolCallLoopGuard.` |
| `context.snapcompact` | `context-window` | 实验：快照压缩 | Experimental | `snapcompact.` |
| `sessions.queue` | `sessions` | 消息排队与打断 | Input | `steeringMode` `followUpMode` `interruptMode` |
| `sessions.ask` | `sessions` | AI 提问 | Notifications | `ask.enabled` `ask.timeout` |
| `sessions.modes` | `sessions` | 计划与目标模式 | Modes | `plan.` `goal.` |
| `sessions.keywords` | `sessions` | 魔法关键词 | Magic Keywords | `magicKeywords.` |
| `sessions.title` | `sessions` | 会话标题 | Modes | `title.` |
| `sessions.share` | `sessions` | 分享 | Collab | `share.` |
| `rules.ttsr` | `agents-md` | 实时规则（TTSR） | Rules (TTSR) | `ttsr.` |
| `prompt.contents` | `prompt-composition` | 提示词包含的内容 | Prompt | `includeModelInPrompt` `includeWorkspaceTree` `inlineToolDescriptors` `skillful` `contextFiles.` `workspace.` |
| `tools.available` | `tools` | 可用工具 | Available Tools | 一批工具 `*.enabled` 开关（`astEdit` `astGrep` `checkpoint` `debug` `find` `glob` `grep` `launch` `security` `vault` 等） |
| `tools.approval` | `tools` | 工具审批规则 | Approvals | `tools.approval` |
| `tools.todo` | `tools` | 待办 | Todos | `todo.` |
| `tools.search` | `tools` | 代码搜索 | Grep & Browser | `grep.` `astGrep.` |
| `tools.browser` | `tools` | 浏览器 | Grep & Browser | `browser.` |
| `tools.computer` | `tools` | 电脑操控 | Computer | `computer.` |
| `tools.speech` | `tools` | 语音生成 | Services | `speechgen.` `tts.` |
| `tools.github` | `tools` | GitHub | GitHub | `github.` |
| `tools.ida` | `tools` | IDA Pro | IDA Pro | `ida.` |
| `tools.output` | `tools` | 输出长度限制 | Output Limits | `tools.artifact*` `tools.outputMaxColumns` |
| `tools.execution` | `tools` | 执行方式 | Execution | `images.questionTimeoutMs` `tools.abortOnFabricatedResult` `tools.intentTracing` `tools.maxTimeout` `tools.format` `async.` `tools.speculativeExecution.` |
| `tools.other` | `tools` | 其他工具设置 | Available Tools | `tools.` |
| `files.edit` | `files` | 编辑 | Editing | `edit.` |
| `files.read` | `files` | 读取 | Reading | `readLineNumbers` `read.` |
| `files.summary` | `files` | 读取摘要 | Read Summaries | `read.summarize.` |
| `files.lsp` | `files` | 代码诊断（LSP） | LSP | `lsp.` |
| `shell.bash` | `shell` | Bash | Bash | `shellPath` `bash.` `bashInterceptor.` |
| `shell.minimizer` | `shell` | 命令输出精简 | Bash | `shellMinimizer.` |
| `shell.eval` | `shell` | 代码运行 | Eval & Runtimes | `eval.` `python.` |
| `subagents.behavior` | `subagents` | 子代理 | Subagents | `task.` `tasks.` |
| `subagents.isolation` | `subagents` | 隔离与工作树 | Isolation | `task.isolation.` `isolation.` `worktree.` |
| `memory.general` | `memory` | 记忆 | General | `memory.backend` |
| `memory.autolearn` | `memory` | 自主学习 | Auto-Learn | `autolearn.` |
| `memory.local` | `memory` | 本地记忆参数 | General | `memories.` |
| `memory.hindsight` | `memory` | Hindsight | Hindsight | `hindsight.` |
| `memory.mnemopi` | `memory` | Mnemopi | Mnemopi | `mnemopi.` |
| `memory.sharpshooter` | `memory` | Sharpshooter | Sharpshooter | `sharpshooter.` |
| `skills.skills` | `skills` | 技能 | Skills | `skills.` |
| `skills.commands` | `skills` | 自定义命令 | Commands & Skills | `commands.` |
| `mcp.runtime` | `mcp` | MCP 运行参数 | Discovery & MCP | `mcp.` |
| `mcp.xdev` | `mcp` | 工具设备（xd://） | Discovery & MCP | `tools.xdev` `tools.xdevDocs` `tools.xdevInlineDevices` |
| `plugins.extensions` | `plugins` | 扩展 | Extensions | `extensions` `disabledExtensions` `marketplace.autoUpdate` `extensionHandlers.` |
| `web.tools` | `web` | 联网工具 | Available Tools | `web_search.enabled` `fetch.enabled` `providers.fetch` `providers.webSearchTimeoutSeconds` |
| `web.exa` | `web` | Exa | Services | `exa.` |
| `web.searxng` | `web` | SearXNG | Services | `searxng.` |
| `advanced.autoqa` | `advanced` | 问题自动上报 | Developer | `dev.` |
| `advanced.other` | `advanced` | 其他（兜底） | — | 其余桌面相关键；`ompPlacement.test.ts` 保证不应有桌面相关键落在这里 |

桌面页面与承载的小节（`ompSectionsForPage(page)`；页面 id 即导航 id，仅 `OmpHostPage` 中的页面承载 omp 键）：

- 通用 `general`：`general.system`；隐私 `privacy`：`privacy.omp`；版本与更新 `about`：`about.update`。
- 模型与供应商 `providers`：`providers.catalog`、`providers.advanced`（子页 `keys`），`providers.resets`（子页 `quota`）。
- 思考与采样 `thinking`：`thinking.*`；辅助模型 `helper-models`：`helper.*`；备用模型与重试 `model-fallback`：`fallback.*`；上下文窗口 `context-window`：`context.snapcompact`。
- 会话 `sessions`：`sessions.*`；规则文件 AGENTS.md `agents-md`：`rules.ttsr`；系统提示词构成 `prompt-composition`：`prompt.contents`。
- 工具 `tools`：`tools.*`；文件读写 `files`：`files.*`；命令行 `shell`：`shell.*`；子代理 `subagents`：`subagents.*`；记忆 `memory`：`memory.*`；技能与命令 `skills`：`skills.*`。
- MCP 服务器 `mcp`：`mcp.*`；插件 `plugins`：`plugins.extensions`；联网搜索 `web`：`web.*`。
- 高级 `advanced`：`advanced.autoqa`、`advanced.other`。

**看图提问**：「辅助模型 → 图片与识图」中的「看图提问用哪个模型」（`images.questionRouting`）仅在当前 OMP 支持该设置时显示。它只影响读取工具的图片提问（`read` 的 `?q=`），不会改变直接附在消息里的图片所针对的对话模型。「自动」可能把图片发送给其他供应商；「仅当前对话模型」在该模型不支持图片时报错。

**条件可见**（`ompConditionMet` / `ompConditionHint`，取 omp 的 `ui.condition`，缺失时按键族推断；未设置的值按 `ompConfigDefaults.ts` 默认值求值，条件不满足时该行隐藏并显示中文提示）：`advisor.*` 需 `advisor.enabled`；`hindsight.*` / `mnemopi.*` / `sharpshooter.*` / `memories.*` 需 `memory.backend` 为对应后端；`autolearn.*` 需 `autolearn.enabled`；`providers.autoThinkingMaxEffort` 需 `defaultThinkingLevel=auto`；`retry.usage*` 相关行需 `retry.usageAwareFallback`；`plan.*` 需 `plan.enabled`，`plan.autosaveDir` 另需 `plan.autosave`。纯终端能力 / 平台 / 来源条件（`macOS`、`hasImageProtocol`、`nativeRendering`、`contextFilesExtraNotProject`）在桌面恒视为满足。

**对齐 TUI 的提示**：只有已修改（与默认不同）的行才标记——圆点、tooltip 内的默认值与重置按钮；带 `ui.warning` 的键显示 ⚠；每行可显示该键在终端 `/settings` 里的位置（`ompTuiLocation`，如「终端 /settings › Model › Thinking · Default Thinking Level」）；导航按页显示已修改数量（`modifiedCountsByPage`）；搜索匹配键名、中文标题、英文 TUI 标签、中文描述、小节标题与 TUI 组名（`ompSearchTerms`）。

导航「模型」组中，`模型角色`（`omp-roles`）与 `备用模型与重试`（`model-fallback`）含专用页面（§4）；`modelRoles`、`task.agentModelOverrides`、`retry.fallbackChains`、六个回退开关键、`cycleOrder`、`modelRoleStorage` 不出现在通用行里。

## 4. 模型角色与回退链

导航「模型」组里有两个独立页面，各自只写一类键：

- **模型角色**（`omp-roles`）：`AgentModelAssignmentsPanel.tsx` 渲染，只读写 `modelRoles.*` 与 `task.agentModelOverrides.*`。
- **备用模型与重试**（`model-fallback`）：`FallbackChainsSection.tsx` 渲染回退链，读写 `retry.fallbackChains.*`、`cycleOrder`、`modelRoleStorage`；顶部的 `FallbackSwitchesCard.tsx` 读写六个回退开关键（`retry.modelFallback` 总开关、`retry.fallbackOn`、`retry.fallbackRevertPolicy`、`retry.usageAwareFallback`、`retry.usageReservePct`、`retry.usageReservePolicy`），均为标量键，用 `omp config set <key> <value>` 即时保存。同页还承载三个普通小节（`fallback.retry` 重试、`fallback.timeouts` 超时与并发、`fallback.guard` 防死循环与意外停止，见 §3），由 `ompPlacement.ts` 放置，不属于本节的专用编辑器。

### 4.1 模型角色

- **读写通道**：`omp_model_roles_read` / `omp_model_roles_set`（`src/lib/ipc.ts` → `settings_model_roles.rs`）。前端不读取配置原文，也不整体重写任何 record。Rust 侧用保格式 YAML AST 只修改单个键，原子保存，符号链接写穿并保留权限；无法安全处理的结构直接拒绝写入。错误信息不含配置原文或密钥片段。
- **读写边界**：写入 IPC 的 `table` 只接受 `modelRoles` 与 `agentModelOverrides`（即 `task.agentModelOverrides`）两张表。快照只投影这两个键，同一配置文件中的其它键不返回、不记录；写入前后只在内存中比对其它键，以证明本次编辑没有触及它们。
- **代理发现的窄读取**：除两张模型表外，经用户批准，仅读取发现所需的扩展路径（`extensions`）、提供者启用名单（`enabledProviders` / `disabledProviders`）、插件注册表与 Claude `enabledPlugins` 布尔开关，并读取代理 Markdown 文件。其它配置内容与密钥不回传、不记录。
- **发现设置只读**：上述扩展路径、启用名单、插件开关均不会被本页面修改；`--extension`、`--plugin-dir` 等命令行临时根目录不属于持久配置，本页面不猜测其他进程的临时参数。
- **作用范围**：全局写 `~/.omp/agent/config.yml`（只有 `config.yaml` 存在时写 `config.yaml`）；项目写所选项目的 `<cwd>/.omp/config.yml`。页面顶部「全局 | 项目」Tab 一次只显示一个范围，**每次进入页面默认全局，不跟随当前会话**；全局读取传 `cwd = null`，因此不会混入任何项目层。切到「项目」时**默认选中当前会话所在项目**（没有会话时用第一个已注册 workspace），不得停在「未选择」；用户可改选任一已注册 workspace，所选项目在页面内保持。只有一个项目都没有时才显示引导，不渲染表格、不写任何项目配置。切换范围/项目后只显示对应快照，过期读写响应不会覆盖当前视图。
- **体验契约（用户纠正记录）**：①只有一张「角色分配」表——内置聊天角色、自定义角色、发现的子智能体、服务类角色按此顺序排在同一张表里，不再有单独的代理结果卡片或「高级：点名表」；②收起行只显示名字、最终模型、`@来源角色`、思考级别（项目范围另显示「继承全局」），前三层都没有值时显示「跟随当前会话 → 模型」；中文用途小字（如「轻量后台」）收起时不显示，展开后才出现；③每行展开后是「专属模型」与「复用角色模型」两种方式（不带序号，正在使用的一种以浅绿底色加「正在使用」标记；下拉切换 `@default` / `@smol` / `@slow` 等任意角色），二者存同一个字段、互相替换；**什么都没设置时两种方式都不标「正在使用」**，不得把「未设置」归到任何一类；子智能体的默认项标「（出厂设置）」「（定义中设置）」或「（未设置时默认使用）」；④ⓘ 面板写明读写字段与配置文件路径：角色行为 `modelRoles.<名字>`，子智能体行按优先级列出 4 层（`task.agentModelOverrides.<名字>`、定义里的 `model:`、`modelRoles.task`、当前会话模型）并标出生效层，项目点名被全局遮蔽时明确提示；⑤范围不跟随会话——默认全局。保存角色不修改正在运行的会话或子智能体。
- **覆盖规则**：`modelRoles` 按角色取值，项目值优先于全局，未设置的角色继承全局（显示「继承自全局」）。`agentModelOverrides` 中，全局点名无视项目；项目点名只补充全局未点名的代理。
- **子智能体实际模型**：`task.agentModelOverrides.<名字>` > 定义里的 `model:` > `modelRoles.task` > 会话当前模型，第一个能解析出模型的层生效（第 3 层只看 `modelRoles.task`，不看 `modelRoles.<名字>`）。`@角色` 别名递归解析；`@角色:思考级别`、逗号分隔的候选列表与 `*` / `*:级别`（即 `@default`）按后端规则解析，第一个能解析出模型的候选生效。未配置的内置角色（如 `smol`、`slow`、`task`）视为未设置，解析时跳过；未知角色与循环引用标为「无法解析」，不会把 `@别名` 显示成实际模型。出厂定义：`scout` / `sonic` 为 `@smol`，`reviewer` 为 `@slow`，`task` 为 `@task`，`security-reviewer` 未设置。无会话时明确显示「跟随当前会话（未选择会话）」。
- **值格式**：三种写法：`provider/模型[:思考级别]`、`@角色` 与 `@角色:思考级别`。字面选择器必须带 provider（裸模型名如 `gpt-4o` 会被拒绝）：provider 只允许字母、数字与 `- _ .`，且非空；`/` 之后的模型部分只允许字母、数字与 `- _ . / : +`，且非空。`@角色[:层级]` 的角色名只允许字母、数字与 `- _ .`（不超过 128 字符），冒号之后的层级必须非空、字符集与角色名相同，且整个引用只允许一个冒号。全部取值不超过 256 字符，不接受空格、逗号与 `*`，`@` 只能作为引用开头。所有角色（包括 image / web / speech / dictation / judge）都接受 `:思考级别`，不额外限制。
- **「通用」页联动**：「全局默认模型」只读显示 `modelRoles.default` 的当前值并跳转到本页，不再是第二个编辑入口，也不写入任何设置。
- **子智能体如何修改**：本页只写优先级第 1 层 `task.agentModelOverrides.<名字>`：「专属模型」写入模型名，「复用角色模型」选非默认角色时写入 `@角色名`（例如把出厂 `@smol` 的 scout 切到 `@slow`），选回默认项删除这一项，交给定义里的 `model:` 与 `modelRoles.task`。子智能体定义文件（含 OMP 出厂定义）从不修改，因为 OMP 升级会覆盖出厂定义。
- **添加角色**：页头「添加角色」按钮展开行内表单，填写角色名并选择模型（可设置思考级别或输入模型）。角色名不得与内置角色或任一层已有角色重名。保存写入当前范围；切换范围或项目会关闭表单。
- **管理角色**：模型角色和子代理即使同名也各有一行。展开自定义角色即可编辑模型、重命名或确认删除；内置角色只能清除本层设置、恢复默认。移除项目覆盖会恢复全局继承，不删除全局角色。重命名或彻底删除前，系统检查本机已知的设置和子代理引用（例如 `@角色`、角色标签、切换顺序、备用链）；如果仍在使用，会指出需先处理的位置，不改动文件。自由文本提示、会话历史和未登记项目不在检查范围内。
- **自定义角色何时被调用**：OMP 不会主动调用自定义角色，只有被 `@名字` 引用时才用到——子代理的点名（`task.agentModelOverrides`）或定义里的 `model:`、别的角色的值、`cycleOrder`（模型切换轮换）。表单里写明这一点；表格中自定义角色的收起行显示「被 N 处使用」或警告「未被引用，不会被调用」，ⓘ 面板列出引用方与引用方法。引用方由 `roleUsers`（`agentModelAssignments.ts`）按当前范围计算：子代理只算实际生效的那一层（有点名时不算定义里的 `model:`），只统计直接引用，`cycleOrder` 取自 `omp_config_list`。
- **后续改动的预防检查**：先读取本节体验契约，再走查默认全局（即使已有项目会话）、自由选择另一个项目、两步选择即时保存与失败保留原值、`@角色` 切换与选回默认删除点名、项目恢复继承、ⓘ 面板字段与遮蔽提示。收起行不得重复显示思考级别。验证通过隔离 IPC fixture 渲染真实组件；这是 UI 与请求目标验证，不冒充真实配置落盘验证。

### 4.2 回退链与切换（「备用模型与重试」页）

- **写入路径**：`omp config set` 只接受**顶层 schema 键**，`retry.fallbackChains` 是 record，因此每次修改都是「读取整份 record → 替换或删除该角色 → 整体写回」（`withChain`；移除某角色链 = 删键后整体写回）。

```bash
omp config set retry.fallbackChains '{"web":["web/parallel","web/exa"]}'   # 整份 record 重写
omp config set cycleOrder '["default","smol"]'                              # 普通数组键
```

- **回退链三态**：未设置（model-kind 角色走内置优先级表，chat 角色可继承 `default` 链）/ `[]`（显式不回退）/ 自定义列表。链条目可为 `provider/id[:level]` 或 `@role` 别名（如 `@tiny`、`@default`）。
- **切换顺序**：`cycleOrder` 是会话内切换模型时轮换的对话角色顺序。
- **/model 保存位置**：`modelRoleStorage` 只决定终端 `/model` 把角色存到全局还是项目。`omp config set` 无论该取值如何都**一律写全局** `config.yml`，所以本页的回退链与切换只编辑全局。底部「高级」卡片名为「命令行 /model 保存位置」。
- **清除语义**：`omp config reset` 把 schema 默认值**写回**而不是删键，UI 不用它做清除。

### 4.3 管理子代理（「子代理」页）

- **入口**：「子代理」页（`subagents`）子代理列表卡片的「新建子代理」按钮，展开 `sections/NewAgentForm.tsx`。用户要的「像 task / scout 一样能被主 AI 直接派发的角色」就是子代理定义文件，不是 `modelRoles` 里的模型角色。
- **字段**：名字（`checkNewAgentName`：只允许字母、数字、`-`、`_`，拒绝 omp 保留名 `main` / `sub` 与列表里已有的名字，含内置子代理）、负责什么（frontmatter `description`，必填；主 AI 只凭它决定何时派发）、工作要求（正文 = 子代理系统提示词，必填）、可用工具（默认全部 = 不写 `tools` / 只读 = `read, grep, glob, find, web_search` / 自己选）、模型（跟随主会话 = 不写 `model` / 复用模型角色 = `@角色名` / 指定模型 = `provider/model[:思考级别]`）。
- **工具点选**：「自己选」不让用户手填工具名，而是按「查看与搜索 / 修改文件 / 运行 / 联网 / 协作」分组点选（`AGENT_TOOL_GROUPS`，名字取自 omp `docs/tools/*.md`，每个附一句中文用途），初始选中只读那组；写入时按目录顺序排列（`orderPickedTools`）。MCP、插件与自定义工具由 omp 自动附加，不列出。omp 升级后对照 `omp://tools/` 核对这份目录。
- **当前范围**：配置取自 OMP 当前配置档案和最近的项目 `.omp/agents` 目录。项目页可查看继承的全局子代理并创建项目覆盖，不会修改全局文件。新建 `agents/<名字>.md` 使用 `omp_agent_write(path, content, null)`，不会覆盖已有文件；创建后列表刷新并展开编辑器。
- **编辑、重命名、删除与恢复**：可编辑定义内容；更改派发名请使用「重命名」，它会同步修改文件名和 frontmatter 的 `name`。删除自定义定义或恢复内置默认前需要确认。移除项目覆盖会露出继承的同名定义；恢复内置默认只移除当前层的覆盖，不写入另一份默认文本。仍被代理专属设置或其他子代理的 `spawns` 引用的名字会被阻止重命名或彻底删除。
- **上游契约**：[任务子代理发现与名称解析](https://github.com/can1357/oh-my-pi/blob/aa4b7842aa7ab8aa1658886311819be518f646e8/docs/task-agent-discovery.md)、[内置模型角色](https://github.com/can1357/oh-my-pi/blob/aa4b7842aa7ab8aa1658886311819be518f646e8/packages/coding-agent/src/config/model-roles.ts)。
- **何时被调用**：表单顶部写明：主 AI 在 task 工具的子代理列表里看到它，按「负责什么」自行决定派发，也可以被点名派发；omp 在执行时重新发现子代理，已开会话可点名使用，但 task 工具描述按会话缓存，要让主 AI 主动想到它，新开会话最稳妥。
- **让 AI 帮我写**：用 `buildAgentDraftPrompt` 把已填内容（未填的标「还没想好」）、目标文件路径与文件格式写成草稿，在目标位置新建会话（项目范围用该项目，全局用当前会话所在目录，否则 home），填入输入框并切到该会话，不自动发送、不写文件。

## 5. 维护指南

omp 升级后按序执行：

1. 重新跑 `omp config list --json`，对比键集合变化（新增 / 改名 / 删除）。
2. 在 [oh-my-pi GitHub 仓库](https://github.com/can1357/oh-my-pi) 检查目标版本的 settings schema 源码。用条目的 `type` 和 `ui`（含 `tab`、`warning`、`condition`）更新 `ompConfigMeta.ts`，用同一源码的 `default` 更新 `ompConfigDefaults.ts`。`omp config list --json` 用于核对键集合，不是默认值来源；不要从本机二进制提取元数据。
3. 新键在 `src/features/settings/ompPlacement.ts` 里二选一：放进某个小节的 `exact` / `prefixes`（§3），或是仅终端生效的键则补进 `HIDDEN_PREFIXES` / `HIDDEN_KEYS`（§2，需先核对 omp 源码里该键的读取路径在 RPC 下是否生效）。新增 `ui.condition` 时在 `CONDITIONS` 补一条（含中文提示），纯终端 / 平台条件加入 `ALWAYS_MET`。
4. 新键的中文标题与描述分别补到 `ompConfigZh.ts`、`ompConfigDescZh.ts`。
5. 运行 `pnpm vitest run src/features/settings/ompPlacement.test.ts`：桌面相关的键若落入兜底小节 `advanced.other`（「其他」）会使测试失败，按第 3 步补放置规则。
6. 小节增删、改名或调整匹配规则时，同步更新本文 §3 的表与 §2 的隐藏清单。
