# Changelog

All notable changes to Vecway are documented in this file.

Each released version starts with a level-2 heading `## [vX.Y.Z] - YYYY-MM-DD` (newest first). Do not put `## ` subheadings inside a version entry; use `### ` for categories such as Features, Fixes, and Breaking Changes.

## [v0.4.12] - 2026-12-26

### 修复与性能 / Fixes & Performance
- **会话身份与消息顺序 / Session Identity & Transcript Order**：恢复会话时拒绝身份不一致的进程，忽略过期转写增量，并在缺少持久化时间戳时把本地消息保持在列表尾部。 / Reject resumed processes reporting a mismatched session identity, ignore stale transcript deltas, and keep local rows at the resident tail when persisted timestamps are unavailable.
- **模型角色绑定图 / Model Role Binding Graph**：对齐绑定图节点与连线端点，精简节点文案并收紧选中项编辑区。 / Align binding graph nodes and connection endpoints, remove diagnostic-looking node text, and tighten the selected-item editor.

## [v0.4.11] - 2026-12-26

### 新特性 / Features
- **子代理与模型角色绑定图 / Subagent & Model Role Binding Graph**：设置中以绑定图展示生效模型来源与关联分配，列表独立滚动，作用域内编辑与撤销与图并列，并防止过期撤销值。 / Show effective model sources and linked assignments in a binding graph with independently scrolling lists, keeping scoped edits and undo beside the graph and guarding against stale undo values.
- **本机打包备用流程 / Local macOS Packaging Fallback**：macOS 云端构建排队时可在本地产出双架构签名与公证安装包，并核验发布源与更新签名后再生成上传产物。 / Prepare signed, notarized dual-architecture assets locally when macOS CI jobs are queued, verifying the release source and updater signatures before producing upload-ready files.

### 修复与性能 / Fixes & Performance
- **向上滚动阅读位置 / Upward Scroll Stability**：修正阅读位置时同步更新虚拟行高，连续向上滚动露出新回复时保持其挂载且不跳动。 / Update the virtual row height when correcting the reading position so newly visible replies stay mounted and the reading position stays stable across consecutive upward scrolls.

## [v0.4.10] - 2026-12-25

### 修复与性能 / Fixes & Performance
- **会话续接 / Session Continuity**：修复恢复会话或升级应用后对话无法连续接上的问题。 / Preserve conversation continuity when resuming sessions or updating the app.

## [v0.4.9] - 2026-12-24

### 修复与性能 / Fixes & Performance
- **对话阅读位置 / Chat Reading Position**：输入唤醒会话时保留可见回复，消息行高连续变化时保持阅读位置。 / Preserve the visible reply when typing wakes a session and keep the reading position stable through repeated row resizes.
- **请求与会话状态 / Request and Session Status**：保持请求详情的显示顺序，并保留会话结果。 / Keep request details in order and preserve session outcomes.

## [v0.4.8] - 2026-12-22

### 修复与性能 / Fixes & Performance
- **移动端键盘与输入区 / Mobile Keyboard & Composer**：iOS 原生键盘动画曲线透传到前端，输入区停靠、单行居中与选项行收起跟随同一时序和缓动，避免收键盘时瞬间落底或快速重新聚焦时跳到旧动画终点。 / Pass the native iOS keyboard animation curve to the web layer so the composer dock, single-line alignment and options-row collapse share the same timing and easing, avoiding a sudden drop or a jump to the old animation end on rapid refocus.
- **长表格滚动稳定 / Table Scroll Stability**：向上滚动露出高表格时以可见的下一行作为阅读锚点，避免高度修正造成的阅读位置跳动。 / Anchor the visible successor row when scrolling up reveals a tall table so height corrections no longer shift the reading position.

## [v0.4.7] - 2026-12-22

### 新特性 / Features
- **通知提示音 / Notification Sounds**：新增可选开启的 Vecway 通知提示音，提供独立音量与试听，保留系统通知与会话跳转；显式测试通知使用默认提示音且不改动已保存偏好。 / Added opt-in Vecway notification chimes with independent volume and preview while keeping system notifications and session links; explicit test notifications use the default sound without changing saved preferences.
- **统一会话进度 / Unified Session Progress**：桌面端把 OMP 计划、子代理和会话任务合并为一个紧凑进度胶囊，统一 To-do/TODO 标签；接管后保留会话来源，补齐遗漏的对话变化并持久化侧边栏可见性。 / Desktop shows OMP plans, subagents and session-owned jobs in one compact capsule with consistent To-do/TODO labeling, preserving session origin through takeover and reconciling missed transcript changes and sidebar visibility.

### 修复与性能 / Fixes & Performance
- **中断回复续接 / Resume Interrupted Replies**：使用 OMP resume 续接最新中断或未完成的回答，不再重发已有用户消息和附件。 / Use OMP resume to continue the latest interrupted or unfinished reply without resending existing user messages or attachments.
- **内存与历史预算 / Memory & History Budgets**：按实例归因 WebKit 内存并区分不完整读数与无数据；隐藏会话按正常预算释放历史与索引而不丢掉未保存的回复恢复，并在出错、进程退出与空闲对账时释放每请求计时数据。 / Attribute WebKit memory per instance and distinguish incomplete readings from unavailable data; apply normal history and index budgets to hidden sessions without discarding unsaved reply recovery, and release per-request timing data on error, exit and idle reconciliation.
- **长对话渲染与滚动 / Long Chats & Scroll Stability**：减少转写负载拷贝，复用稳定 Markdown 与模型选项并合并输入框重排；调宽面板时保持对话列连续并隔离横向滚动，历史加载前恢复实时阅读位置并复用已测量行高。 / Avoid copying transcript payloads, reuse stable Markdown and model options, and coalesce composer reflows; keep the conversation column continuous across panel resizes and restore live reading positions before history loads.
- **移动端连接与输入 / Mobile Connection & Composer**：把健康的 iOS 连接入口移入设置，仅保留离线蓝牙救援横幅；键盘收起前把添加按钮留在选项行。 / Move the healthy iOS Mac connection entry into settings while keeping offline Bluetooth rescue, and keep the composer add button on the options row until the keyboard collapses it.

## [v0.4.6] - 2026-12-21

### 新特性 / Features
- **隐私还原回执 / Privacy Restoration Receipts**：本地成功还原占位符的工具会在工具行显示回执，并在该轮 AI 回复下方汇总一次；状态不含原值、不随回复复制，也不发给模型。桌面和移动端在实时执行与历史记录中均可查看。 / Tools that successfully restore placeholders locally show a receipt on the tool row and once beneath that turn's AI reply. The status contains no private values, is excluded from copied replies, and is never sent to the model; desktop and mobile show it live and in history.

### 修复与性能 / Fixes & Performance
- **隐私上下文与压缩 / Privacy Context & Compaction**：工具参数中的占位符改为可逆还原，避免调用时被二次遮蔽；首次出现已知占位符时插入一条仅随请求发送的开发者说明，不改写用户消息，并在后续回放中保持位置。 / Placeholders in tool arguments now use reversible restoration to avoid second-pass masking, and a provider-only developer instruction is inserted once at the first known placeholder without rewriting user messages or shifting on replay.
- **隐私刷新与会话保持 / Privacy Refresh & Session Continuity**：隐私配置刷新时，仅在尚未写入的会话能够继续时再重启进程，避免刷新期间丢失会话。 / Privacy refresh restarts a session only when its unwritten transcript can be resumed, preventing session loss during refresh.

## [v0.4.5] - 2026-12-20

### 新特性 / Features
- **供应商额度与重置券 / Provider Quotas & Saved Resets**：桌面端和移动端可查看受支持账号的重置券库存与可用情况，并在确认后使用一张券；若结果未确认，会提示核对库存和用量，不要重复使用。 / Desktop and mobile can check saved-reset inventory and availability for supported accounts and use one reset after confirmation. If the result is unconfirmed, the app warns you to check inventory and usage rather than retry.
- **阅读书签与分支草稿 / Reading Bookmarks & Fork Drafts**：桌面对话在切换会话或重启后两天内可恢复未读完的位置，回到最新消息底部会清除书签。按原会话和所选回答分别保留分支草稿，离开后可以继续编辑。 / Desktop chat restores your reading position within two days when switching sessions or restarting, and clears the bookmark when you reach the bottom. Fork drafts are kept separately by source session and selected answer so you can come back and continue editing.
- **模型角色变更预览 / Model Role Change Preview**：可在设置中预览自定义角色改名、删除或重定向引用的影响，查看受影响的配置，再处理引用，无需手动编辑 YAML。 / Settings can preview the impact of renaming or deleting a custom role or redirecting its references, showing affected configuration so you can update references without editing YAML by hand.

### 修复与性能 / Fixes & Performance
- **对话进度与改动 / Chat Progress & File Changes**：插话送达后，上一处理段停止计时；实时活动保持用户选择的折叠状态。文件改动摘要在整轮结束后显示，包括停止或出错的轮次。 / Earlier processing segments stop timing when a steering message is delivered, and live activity stays collapsed until reopened. File-change summaries appear only after the turn ends, including stopped or failed turns.
- **公式与对话提示 / Display Math & Chat Notices**：块级公式居中且不加边框，长公式可横向滚动，悬停或键盘聚焦时可复制源码；压缩和模型切换提示留在发生的位置。 / Display math is centered and frameless, with horizontal scrolling for long formulas and source copying on hover or keyboard focus. Compaction and model-switch notices stay where they occurred.
- **长对话与后台资源 / Long Chats & Background Resources**：重新打开会话时复用仍有效的历史窗口，减少流式回复期间的渲染与数据传输；合并会话目录的重复更新，释放已保存的隐藏会话数据，并暂停不可见的界面刷新而不停止后台任务。 / Reopening a session reuses a still-valid history window and streaming does less rendering and data transfer. Repeated catalog updates are coalesced, saved data from hidden sessions can be released from memory, and hidden display refreshes pause without stopping background jobs.
- **模型选择与回退 / Model Selectors & Fallbacks**：回退规则和批量替换支持标识中含空格的供应商，移动端保留完整模型标识；桌面设置显示子代理实际使用的回退模型。 / Fallback rules and batch replacements support provider IDs containing spaces, mobile preserves full model IDs, and desktop settings show the effective subagent fallback model.
- **桌面视图与开发工作树 / Desktop Views & Development Worktrees**：导航可恢复出错的视图；重新打开工作树会修复已有窗口缺失的开发服务。隔离验收包会在启动前核对会话数据目录，避免使用日常会话目录。 / Navigation can recover a failed view, and reopening a worktree restores a missing development server for its existing window. Isolated acceptance bundles verify their session data roots before startup to avoid using everyday sessions.

## [v0.4.4] - 2026-12-16

### 新特性 / Features
- **合盖运行与手机救援 / Closed-Lid Sessions & Phone Rescue**：新增合盖后继续运行的代理会话，并支持通过已配对的 iPhone 恢复控制。 / Added agent sessions that keep running with the lid closed, plus paired-iPhone rescue controls.
- **图片与视频预览 / Image & Video Previews**：对话可从本地链接和路径预览图片与视频，支持从侧边栏点开视频，并为链接提供上下文操作。 / Added inline previews for local images and videos referenced by links or paths, sidebar video playback, and contextual link actions.
- **模型输入能力与回退 / Model Input Capabilities & Fallbacks**：可查看图片输入不匹配并选择可用的 OMP 更新；设置现支持模型回退链，并记录子代理回退情况。 / Added inline image-input mismatch guidance and available OMP update suggestions; settings now support model fallback chains and report subagent fallbacks.

### 修复与性能 / Fixes & Performance
- **对话流与批注 / Chat Streaming & Annotations**：稳定流式回复和批注交互，精简历史记录 IPC，并统一灵感导出行为。 / Stabilized streamed replies and annotation interactions, reduced history IPC overhead, and unified idea exports.
- **对话与侧边栏 / Chat & Sidebar**：恢复尾部跟随与附件灵感标签布局，修复运行中的未接纳灵感显示；点击图片可放大视频，同时不影响播放控件。 / Restored tail-follow behavior and attached-idea label layout, kept unaccepted ideas visible while sessions run, and enabled video enlargement without intercepting playback controls.
- **合盖设置与控制 / Lid Settings & Controls**：精简合盖状态说明，明确可执行操作，并仅在会话运行时显示合盖控制。 / Clarified lid status and available actions, and show lid controls only while a session is active.

## [v0.4.3] - 2026-12-11

### 新特性 / Features
- **长对话分页加载与滚动稳定 / Transcript Pagination & Scroll Stability**：消息流支持分段加载历史记录，并在窗口尺寸变化、回复完成与展开详情时保持当前阅读位置或稳定跟随底部。 / Added paginated history loading for long transcripts while preserving reading position or stable bottom-following across window resizes, reply completions, and detail expansions.

### 修复与性能 / Fixes & Performance
- **前后端内存瘦身与按需加载 / Frontend & Backend Memory Slimming**：后端精简内存占用并加入定期内存回收，前端采用两级尾部预览缓存、按需加载会话与子代理详情、有界缓存及代码分包与多语言按需加载。 / Reduced Rust memory footprint with periodic purging, and introduced two-tier tail preview caching, on-demand session and subagent loading, bounded caches, bundle splitting, and lazy locale loading on the frontend.
- **批注输入与子代理界面流畅度 / Annotation & Subagent Responsiveness**：消除批注选择与输入时的卡顿，子代理标签页改为懒加载并虚拟化长执行步骤列表，同时清理冗余 GPU 合成层。 / Eliminated jank when selecting or typing in annotations, made subagent tabs lazy with virtualized process lists, and cleaned up redundant GPU compositing layers.
- **设置同步与隐私/灵感修复 / Settings Sync & Privacy/Backlog Fixes**：同步空闲挂起默认时长为 5 分钟并保护语言加载异常，修复灵感编辑缓冲区文件恢复与隐私订阅守卫。 / Synced the idle-suspend default to 5 minutes with guarded locale loading, and fixed file restoration in the backlog edit buffer and privacy subscription guards.

## [v0.4.2] - 2026-12-09

### 新特性 / Features
- **响应速度选择 / Response Speed Picker**：输入框的闪电指示器新增速度菜单，可按模型支持情况切换慢速、标准与快速模式，并与思考强度菜单互斥展开。 / Added a speed menu to the composer's lightning indicator for switching between slow, standard and fast modes where supported, with only one speed or thinking-level menu open at a time.
- **统一图片与文件附件 / Unified Image & File Attachments**：灵感、对话与批注统一使用「+」添加图片和文件，编辑与发送后保留内联编号占位符，并同步更新灵感派发与 Markdown 导出中的附件引用。 / Unified image and file attachment entry through a plus button across ideas, chats and annotations, preserved inline numbered placeholders while editing and after sending, and aligned attachment references in idea dispatch and Markdown export.
- **OMP 更新记录与兼容体检 / OMP Release Notes & Compatibility Checks**：设置中新增 OMP 更新说明与可折叠版本历史，更新前展示上游源码变更涉及的兼容领域，更新后执行离线、零 Token 引擎自检，并在关键检查失败时自动恢复旧版；也可手动运行体检。 / Added OMP release notes and collapsible version history in Settings, upstream compatibility-area previews before updating, offline zero-token engine checks after updating, automatic restoration of the previous version on critical failures, and manual self-tests.

### 修复与性能 / Fixes & Performance
- **长对话与工具详情瘦身 / Leaner Long Chats & Tool Details**：工具正文与完整参数改为展开时按需加载，长执行步骤列表支持分段展开，会话内搜索与热力图统计移至后端处理；保留文件改动路径和子代理任务摘要，并修复已展开工具详情的实时刷新。 / Loaded tool bodies and full arguments on demand, windowed long execution step lists, and moved in-thread search and heatmap indexing to the backend; preserved file-change paths and subagent summaries, and fixed live refresh of expanded tool details.
- **图片预览与界面渲染 / Image Preview & Interface Rendering**：本地图片按需生成缩略图并支持打开原图预览，修复 JPEG 方向与 Markdown 导出中的本地图片显示；移除磨砂玻璃模糊，改用主题面板配色。 / Added on-demand local image thumbnails with full-image previews, corrected JPEG orientation and local-image rendering in Markdown exports, and replaced frosted-glass blur with theme-colored panels.
- **对话视口与问答布局 / Chat Viewport & Ask Panel Layout**：修复折叠右侧面板后消息区空白，调整宽度变化时保持跟随底部或阅读位置；右侧问答面板新增已答摘要与自动增高的多行输入，并保持主对话输入框可见。 / Fixed blank message viewports after collapsing the right panel while preserving bottom following or reading position during width changes; added answered summaries and auto-growing multiline inputs to the docked ask panel while keeping the main composer visible.
- **通知权限与灵感编辑 / Notification Permissions & Idea Editing**：macOS 通知被拒绝时可直接打开系统设置，返回应用后同步授权状态；恢复灵感条目的直接编辑按钮。 / Added a direct System Settings action for denied macOS notifications with permission status refreshed on return, and restored the inline idea edit button.

## [v0.4.1] - 2026-12-08

### 新特性 / Features
- **空间构建器与项目选择 / Space Builder & Project Picker**：新增空间构建器流程（草稿卡片、轮次卡片与面板生命周期），新增可排序、可筛选的项目选择器，并加入空间感知的 vecway-space 扩展。 / Added a space builder flow with draft cards, turn cards and panel lifecycle, a sortable and filterable project picker, and a space-aware vecway-space extension.
- **供应商密钥保险库 / Provider Secret Vault**：密钥保险库扩展为加密的环境变量密钥，在启动 OMP 进程时注入；密钥输入支持多种输入方式。 / Extended the provider vault to encrypt environment-variable secrets injected at OMP spawn, with richer key input modes.
- **侧边对话未读与模型替换 / Side-Chat Unread & Model Replace**：侧边对话在打开且聚焦时自动清除未读，会话右键菜单新增「标记未读」；批量替换模型时可继承原思考强度并逐行覆盖。 / Side chats acknowledge completions while open and focused, sessions gained a mark-unread action, and model replacement inherits the original thinking level with per-row overrides.
- **逐轮改动精确统计 / Authoritative Turn Diff Stats**：对话里的逐轮改动卡片改为读取快照区间的准确净增删行数与二进制标记，展开前就显示真实合计，并过滤掉非文件 URI。 / Turn diff cards now hydrate exact per-file net line counts and binary flags from snapshot ranges, hide partial totals, and filter non-file URIs.

### 修复与性能 / Fixes & Performance
- **回合统计去重 / Turn Summary Accuracy**：修复最终回答同时产生思考步骤时的重复计数，并把已完成的实时请求合并进回合统计，避免切换瞬间数字回落。 / Fixed double counting when a final answer also emits a thinking step, and merged completed live requests into turn stats so totals no longer drop during handoff.
- **会话侧边栏排序 / Sidebar Ordering**：稳定当前会话与项目排序，侧边栏刷新时不再跳动。 / Stabilized active session and project ordering so the sidebar no longer jumps on refresh.
- **主题链接色 / Theme Link Color**：单色主题改用独立的链接色变量，文字保持可辨识。 / Monochrome themes now use a dedicated link token for legibility.

### 重大改动 / Breaking Changes
- **模型替换计划 / Model Replace Plan**：替换计划现在必须显式给出思考强度与条目，「继承」改为独立类型，不再依赖可选参数和魔法字符串。 / Replacement plans now require an explicit thinking level and entries; inherit is a distinct type instead of an optional dual mode with a magic string.

## [v0.4.0] - 2026-12-04

### 新特性 / Features
- **可配置空间 / Configurable Spaces**：空间不再固定，可自定义名称、图标、提示词模板与默认模型，并支持在内置提示词段落上按需开启编辑、让 AI 生成、展开、保存与重置。 / Spaces are now user-configurable with custom prompt templates and per-space defaults, and built-in prompt sections can be edited, AI-drafted, expanded, saved, or reset on demand.
- **灵感导出 Markdown / Ideas Markdown Export**：灵感可一键导出为 Markdown，按项目汇总、附带图片资源，并可在设置中指定保存目录；同名文件自动避让为 `-2.md`，不覆盖已有内容。 / Added one-click Markdown export for ideas with image asset bundling, a configurable save directory, and non-colliding `-2.md` file names instead of overwriting.
- **灵感附件与派发预设 / Idea Attachments & Dispatch Presets**：对话与定时任务可挂载离散灵感条目，定时任务唤醒时才读取快照；Bug 与灵感派发提示词改为可配置预设。 / Attached discrete ideas to chats and schedules (read only when a schedule wakes an agent), and made bug and idea dispatch prompts configurable presets.
- **终端登录与供应商兼容 / Terminal Login & Provider Compatibility**：需要输入密钥的 OAuth 供应商（如 antigravity-cli）改为走 omp 终端登录流程并实时解析输出；支持 antigravity-cli 与从环境变量发现模型。 / Routed secret-input OAuth providers through the omp terminal login flow with live output parsing, and added antigravity-cli plus environment-based model discovery.
- **macOS 权限引导 / macOS Permissions Guide**：重新设计权限弹窗，为每项权限提供唯一明确的操作入口、实时状态轮询与分步引导。 / Redesigned the permissions dialog with one clear action per permission, live status polling, and step-by-step guidance.
- **隔离验收沙盒 / Isolated Acceptance Sandbox**：新增 `scripts/test-bundle.mjs`，构建并启动带独立 Bundle ID 与数据目录的临时 macOS `.app`，结束后自动清理权限授权。 / Added a scripted isolated macOS `.app` acceptance sandbox with distinct bundle IDs, isolated data directories, and post-run TCC cleanup.

### 修复与性能 / Fixes & Performance
- **输入与面板体验 / Input & Panel Polish**：修复输入法回车/退格转义误触、模型选择器左侧滚动跳动、Mermaid 预览与批注焦点问题，并把定时日期字段换为应用内日历。 / Guarded IME Enter/Esc, stabilized model picker scrolling, repaired Mermaid previews and annotation focus, and replaced native scheduling date fields with in-app calendar pickers.
- **对话与布局 / Chat & Layout**：折叠输入框与侧边对话保持正常高度并汇总溢出内容，灵感缩略图统一编号去重，长文件路径在内容区完整可读。 / Kept collapsed composer and side chat at normal height with summarized overflow, unified numbered idea thumbnails, and made long file paths readable in content.

## [v0.3.1] - 2026-12-01

### 新特性 / Features
- **工具输出图片预览与粘贴识别 / Tool Image Preview & Paste Sniffing**：支持在对话工具卡片中直接预览执行返回的图片，并在粘贴或无扩展名图片时自动识别类型。 / Added inline preview for images returned by tool executions, plus image kind preservation on paste and extensionless image sniffing.
- **Plan 执行与工作流反馈加固 / Plan Execution & Workflow Hardening**：强化 Plan 执行状态流转、Git 状态反馈以及灵感（Ideas）编辑输入保留与派发追踪。 / Hardened plan execution and workflow feedback, and preserved Ideas editor input with dispatched work tracking.

### 修复与性能 / Fixes & Performance
- **对话可靠性与模型恢复 / Chat Reliability & Model Restoration**：修复未送达与已提交提示词对账、回复断层、模型回退恢复与显式思考强度保持，以及空批注提示换行问题。 / Reconciled undelivered and committed prompts, closed reply gaps, honored explicit effort on model restoration, and kept empty annotation prompts on one line.
- **桌面与移动端体验对齐 / Desktop & Mobile UX Alignment**：根据确认的设计意图对齐桌面端与移动端交互细节，并更新文档与站点资源。 / Aligned desktop and mobile UX with confirmed design intent and refreshed docs and site assets.

## [v0.3.0] - 2026-11-25

### 新特性 / Features
- **移动端与局域网配对 / Mobile Companion & LAN Pairing**：新增 iOS / Android 移动端支持，支持桌面端局域网 TLS 加密与二维码配对、工作区抽屉、Plan 视图及侧边对话同步。 / Added iOS & Android companion support with pinned LAN TLS & QR pairing, workspace drawer, Plan sheet, and side-chat sync.
- **自动化草稿与定时任务 / Automation Drafts & Schedules**：新增自动化任务草稿箱、定时调度管理与相关设置。 / Added automation drafts, schedule management, and settings.
- **思考强度快速模式与交互优化 / Thinking Fast Mode & UX Polish**：思考强度选择器新增一键快速模式开关、空白侧边对话关闭支持多草稿撤销，并全面打磨桌面端与移动端交互细节。 / Added one-click fast-mode toggle in the thinking level picker, per-tab multi-draft undo for blank side-chat close, and desktop/mobile UI polish.

### 修复与性能 / Fixes & Performance
- **内存与稳定性优化 / Memory & Reliability**：限制空闲会话转录缓存并精简后台轮询；修复恢复子代理归属展示、外部模型上下文窗口解析及工作树归属校验等问题。 / Bounded idle transcript caches and trimmed background polling; fixed resumed subagent visibility, external model context windows, and worktree ownership checks.

## [v0.2.2] - 2026-11-21

### 修复与优化 / Fixes
- **修复 macOS 应用内更新重启后提示“已损坏” / Fix macOS "App is damaged" after in-app update relaunch**：修复重启辅助脚本在正式版安装包内错误创建空 `dev.icns` 文件导致 Apple 代码签名校验失败的问题（`v0.2.0` / `v0.2.1` 自动升级到本版本时旧进程仍会执行最后一次旧重启脚本，如遇提示请重新从 `.dmg` 拖入覆盖安装，后续版本即可正常无缝重启）。 / Prevented the relaunch helper from creating an empty `dev.icns` inside signed release bundles, which invalidated the sealed code signature.

## [v0.2.1] - 2026-11-21

### 新特性 / Features
- **macOS 权限引导弹窗 / macOS Permissions Guide**：在「设置 → 通用」新增辅助功能、屏幕录制与完全磁盘访问权限状态检查及系统设置直达引导。 / Added status probes and System Settings deep links for Accessibility, Screen Recording, and Full Disk Access in General Settings.
- **文件浏览、预览与搜索体验增强 / Explorer, Preview & Search**：文件树合并为紧凑单行工具栏，支持隐藏点文件/构建目录、自动刷新与定位预览文件；支持右侧面板临时最大化、目录链接直接定位，以及全局 `/` 快捷键快速搜索。 / Consolidated the file explorer header into a compact toolbar with dotfile/build filtering, auto-refresh, active-file reveal, right-panel maximize, directory link navigation, and scoped `/` search shortcuts.
- **定时自动化草稿与交互升级 / Automations & Chat Interactions**：新增定时任务草稿面板、统一表单/问答确认面板，并优化供应商模型搜索与记忆开关设置。 / Added the automation drafts panel, unified ask-form step navigation, provider model search/batch actions, and explicit memory enablement toggle.

### 修复与优化 / Fixes & Performance
- **性能与内存大幅瘦身 / Frontend & Mobile Performance**：精简前端与移动端包体积、按需懒加载弹窗、批处理 RPC 事件帧并优化流式渲染与手绘草图热路径。 / Trimmed bundle sizes, gated lazy overlays, batched RPC frames, and optimized streaming and sketch rendering hot paths.
- **后端安全与并发加固 / Backend Security & Concurrency**：改为按会话独立加锁、有界子代理与缓存读取、SQLite/磁盘扫描隔离、更稳健的进程超时与资源上限控制。 / Switched to per-session startup locks, bounded caches/process limits, offloaded SQLite/catalog scans, and hardened provider/mobile authorization.
- **桌面端细节修复 / Desktop Polish**：优化待审阅计划自动弹出、子代理分段计时与多处布局/主题对比度细节。 / Refined plan panel auto-open lifecycle, multi-segment subagent run timing, and layout/theme contrast details.

## [v0.2.0] - 2026-11-19

### 新特性 / Features
- **供应商与模型体验升级 / Provider & Model Experience**：全新供应商配置界面与模型自动发现，支持记录最近使用的模型选择历史。 / Reworked provider setup dialog and model discovery with catalog refresh and recent picker history.
- **定时自动化工作流重做 / Scheduled Automations Overhaul**：全新任务创建与切换体验，支持指定多个工作目录并行执行。 / Streamlined creation and switching flow with multi-worktree targeting.
- **对话与会话交互增强 / Chat & Session Interactions**：新增内联引用来源标签与多源预览弹窗、对话中直接交互式确认、请求统计可点击查看、复制结果提示，以及侧边栏会话悬停预览与筛选。 / Added inline citation chips with multi-source preview popovers, interactive prompts, clickable request stats, copy feedback pill, session hover cards, and sidebar filters.

### 修复与优化 / Fixes & Improvements
- **会话与布局优化 / Session & Layout Improvements**：优化会话目录识别、多工作树角色配置继承，以及启动页与侧边栏的排版间距。 / Improved session catalog identity resolution, worktree role inheritance, and start/sidebar layout spacing.
