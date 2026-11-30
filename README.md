<div align="center">

<img src="docs/images/vecway-logo.svg" alt="Vecway Logo" width="112" height="112" />

# Vecway

**The Native Desktop GUI & Intelligent Routing Workbench for [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi) AI Coding Agents.**  
专为 [`oh-my-pi`（`omp`）](https://github.com/can1357/oh-my-pi) 智能体打造的现代化原生桌面 GUI 与智能路由工作台。

[![GitHub release](https://img.shields.io/github/v/release/qian-123456/vecway?include_prereleases&style=flat-square&color=2563eb)](https://github.com/qian-123456/vecway/releases)
[![Powered by oh-my-pi (omp)](https://img.shields.io/badge/powered%20by-oh--my--pi%20(omp)-0f172a?style=flat-square)](https://github.com/can1357/oh-my-pi)
[![Platform: macOS](https://img.shields.io/badge/platform-macOS-lightgrey?style=flat-square&logo=apple)](https://github.com/qian-123456/vecway)
[![Built with Tauri 2](https://img.shields.io/badge/built%20with-Tauri%202-blue?style=flat-square&logo=tauri)](https://tauri.app/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)

[Website](https://vecway.azurewind.xyz) | [官方网站](https://vecway.azurewind.xyz/zh/) | [English](#english) | [中文说明](#中文说明) | [User Guide](docs/guide/en) | [中文手册](docs/guide/zh) | [`llms.txt`](llms.txt)

<br/>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/workbench-overview.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/workbench-clean.png" />
  <img src="docs/images/workbench-overview.png" alt="Vecway — Native Desktop GUI Workbench for oh-my-pi (omp)" width="900" />
</picture>

</div>

---

<a name="english"></a>
## English

**Vecway** is a fast, native desktop GUI and multi-path routing workbench built for [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi) AI coding agent sessions. Engineered with **Tauri 2, Rust, React 19, TypeScript, and Tailwind CSS v4**, it turns raw terminal agent power into a calm, structured desktop workspace.

Vecway works **alongside** the `omp` CLI rather than replacing it: terminal sessions under `~/.omp/agent/sessions/` appear in the sidebar in real time, and any desktop session can be taken over in your terminal whenever you want.

### ⚡ Quick Facts

| Attribute | Details |
|---|---|
| **Product** | **Vecway** |
| **Website** | [vecway.azurewind.xyz](https://vecway.azurewind.xyz) · [中文官网](https://vecway.azurewind.xyz/zh/) |
| **Underlying Agent CLI** | [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi) — full bidirectional session sync |
| **Providers & Auth** | GUI setup for OAuth subscriptions, API keys, and custom gateways (no manual config editing) |
| **Core Workflow** | Parallel Git worktrees, Subagents panel, unified Inbox, Side Chat & Quotes, scheduled automations, live TTFT/TPS telemetry |
| **Platform & Engine** | macOS 12+ (Apple Silicon & Intel) · Windows & Linux coming soon · Tauri 2 + Rust (auto idle agent suspend) |
| **Stack** | Tauri 2 · Rust · React 19 · TypeScript · Tailwind CSS v4 |
| **License** | MIT |

### 🔀 Why Vecway? — Multi-Agent Orchestration Built for `omp`

Complex AI coding rarely fits a single terminal tab. Vecway adds desktop-native orchestration on top of your existing `omp` CLI setup:
- **GUI Subscriptions & API Keys (No Config Editing)**: Sign in to OAuth subscriptions, paste API keys, or configure custom OpenAI-compatible gateways directly inside Vecway's GUI—synced cleanly with `~/.omp/agent/models.yml`.
- **Parallel Worktrees & Auto Idle Suspend**: Run multiple `omp` agents simultaneously across isolated Git worktrees with live lifecycle states, per-turn checkpoints, and automatic idle agent process suspension (keeping at most 2 idle sessions live, waking on demand in milliseconds).
- **Subagents Panel**: Inspect delegated subagents side by side with live task trees, run states, and tool activity.
- **Inbox & Mobile Remote**: Aggregate every agent awaiting approval, input, or error recovery across all projects into one unified Inbox, with remote phone approvals over LAN or Cloudflare Tunnel.
- **Side Chat & Quote/Annotate**: Ask quick questions in an isolated Side Chat without polluting main context, or highlight any text to quote and annotate straight back into the composer.
- **Scheduled Automations & Execution Telemetry**: Run recurring audits, sweeps, and digests autonomously in isolated Git worktrees even when Vecway is closed, and inspect expanded tool traces with live TTFT, TPS, cache hits, and 5-way context breakdown.
- **Idea Capture, Privacy Placeholders & Instant Sharing**: Capture fleeting ideas or bugs from any app via `⌘⇧I` and open them into session drafts in one click; mask secrets as `⟦LABEL_xxxx⟧` before hitting LLMs; render selected chat turns into styled share-card PNGs, share links, Markdown, or HTML.

### 🖼️ Beyond the `omp` TUI — Visual Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/worktree-diff.png" alt="Parallel Multi-Agent Git Worktrees" width="100%" />
      <br />
      <strong>Parallel Multi-Agent Worktrees</strong> — Run multiple <code>omp</code> agents concurrently across isolated Git worktrees on the same repo without collisions, with automatic per-turn checkpoints.
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-subagents.png" alt="Subagents Panel with Live Task Hierarchy" width="100%" />
      <br />
      <strong>Subagents Panel</strong> — Track delegated subagents side by side with live task trees, run states, and tool execution progress.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-inbox.png" alt="Unified Inbox Across Projects" width="100%" />
      <br />
      <strong>Inbox &amp; Mobile Remote</strong> — One unified queue for every agent awaiting approval, input, or error recovery across all projects, with keyboard jump and remote phone approvals.
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/annotate-sidechat.png" alt="Side Chat and Inline Quote Annotation" width="100%" />
      <br />
      <strong>Side Chat &amp; Quotes</strong> — Ask quick side questions in an isolated Side Chat without polluting main context, or highlight any text to quote and annotate straight back into the composer.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-automations.png" alt="Scheduled AI Coding Automations" width="100%" />
      <br />
      <strong>Scheduled Automations</strong> — Run recurring audits, flake watchers, and TODO sweeps autonomously in isolated Git worktrees — even after closing Vecway.
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-trace.png" alt="Expanded Execution Trace and Request Telemetry" width="100%" />
      <br />
      <strong>Execution Trace &amp; Request Telemetry</strong> — Expand full thinking and structured tool calls alongside live TTFT, TPS, cache hit counts, and request duration.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/appearance-themes.png" alt="31 Themes and Frosted-Glass Appearance Settings" width="100%" />
      <br />
      <strong>31 Themes + Frosted Glass</strong> — Official Ink &amp; Bone (<code>Vecway Dark</code>) and Alabaster &amp; Graphite (<code>Vecway Light</code>), 31 built-in themes, frosted-glass backgrounds, and density controls.
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/context-tokens.png" alt="Context Window Token Breakdown Donut" width="100%" />
      <br />
      <strong>Context Spectrum &amp; Session Doctor</strong> — Live 5-way token donut decomposing Conversation, Tool calls, Thinking, System prompt, and Free space with one-click Compact and Session Doctor auditing.
    </td>
  </tr>
</table>

### 🌟 Key Features

#### 1. 🗂️ Unified Agent Session Hub
- **Bi-directional Synchronization**: Monitors `~/.omp/agent/sessions/` in real time. Sessions started in CLI show up immediately, and vice versa.
- **Multi-space Workspace**: Partition workflows by focus: `Code`, `Work`, `Study`, `Research`, and `Universal`.
- **Session Lifecycle & Status Engine**: Clear visual indicators for *Running*, *Awaiting Input/Approval*, *Awaiting Review*, *Idle*, *Error/Interrupted*, and *External Takeover*.
- **Smart Idle Suspend**: Automatically suspends idle sessions to free up system RAM; wakes up in milliseconds the instant you send a message.

#### 2. 💬 Full Execution Trace & Interactive Composer
- **Visual Trace**: Unfold reasoning/thinking steps, structured tool-call parameters, outputs, and live git diffs.
- **Command Output Images**: Expand an execution step to see screenshots, charts, or other images returned by the tool. Click a thumbnail to open the gallery.
- **Cross-surface Annotation**: Highlight any line of code or text in the chat, click annotate, and send it directly back to the input box with precise quotes.
- **Side Chat**: A lightweight, distraction-free auxiliary dialogue pane for quick questions without polluting your main session context.
- **Conversation Tree**: Sibling branching, step-back navigation, and edit-resend. Editing wakes suspended sessions and restores the original text without waiting for background history refreshes.
- **Plan Mode**: Visual checklist tracking step-by-step agent task planning and execution progress.

#### 3. 🌿 Git Worktree Multi-Agent Parallelism
- **Zero-collision Coding**: Spawn multiple agents on different branches or isolated Git Worktrees simultaneously on the same repository.
- **Time-Machine Checkpoints**: Auto-snapshot every turn with instant preview and safe point-in-time recovery.
- **Diff & Branch Inspector**: Inspect uncommitted changes and branch switches at a glance.

#### 4. 🛠️ Integrated Workspace Tooling
- **Project File Explorer**: Fast tree view with fuzzy filtering (`⌘F`) and native Finder integration.
- **Dual-Pane Document Viewer**: CodeMirror powered editor and rendered Markdown viewer side-by-side with chat.
- **Persistent Multi-tab Terminal**: Built-in PTY terminal that can collapse background servers into background service chips.
- **Port & Service Guard**: Detects open development ports and terminates stray zombie processes with one click.

#### 5. ⏰ Automations, Inbox & Idea Capture
- **Scheduled Tasks (Cron)**: Automate daily standup summaries, dependency security audits, or TODO sweeps; runs safely in dedicated isolated worktrees.
- **Unified Inbox**: Centralized hub (the bell icon) aggregating all sessions needing your attention (tool approvals, questions, runtime errors, interrupted sessions, and unread reviews).
- **Idea Capture & One-Click Dispatch**: Press `⌘⇧I` (customizable global shortcut) from any app to capture fleeting ideas or bugs with optional images, and open them into editable project session drafts in one click.

#### 6. 🧠 Model Governance, Privacy & Sharing
- **Unified Providers**: Full support for API Keys, custom OpenAI-compatible base URLs, and OAuth subscriptions.
- **Readable Model Selection**: A grouped, scrollable two-pane picker keeps provider names and model identifiers accessible; thinking controls use the selected model's catalog and runtime capabilities.
- **Role Precedence & Fallback Chains**: Assign specialized models for Main, Lightweight, Vision, and Consultant roles, backed by automated retry chains.
- **Subagents Panel & Custom Subagents**: Monitor live delegated subagent trees and create specialized subagent personas with a built-in drafting assistant.
- **Privacy Placeholders**: Bundled `omp` extension masks secrets (stored locally in `~/.vecway/privacy/secrets.json`) into `⟦LABEL_xxxx⟧` placeholders before sending to upstream LLMs, restores real values locally before tool execution, and shows click-to-reveal lock chips in chat.
- **Instant Sharing**: Select one or more chat turns to render styled share-card PNGs (copy to clipboard or save to disk), or export via share links, Markdown, and HTML.

#### 7. 📊 Request Telemetry, Deep Doctor & Mobile Remote Access
- **Request Telemetry & Token Breakdown**: Inspect per-request TTFT, TPS, cache hits, and duration alongside the 5-category context water-gauge meter (Conversation, Tool calls, Thinking, System Prompt, Free space).
- **Session Doctor**: Independent lightweight model analyzing long sessions across 4 axes: Cost Optimization, Prompt Tuning, Code Traps, and Free Audit.
- **Mobile Access**: Pair your phone via local LAN, Cloudflare Tunnel, or IPv6 HTTPS for on-the-go progress tracking and approvals.

---

### 📦 Download and Install

Download the latest release for your Mac architecture from [GitHub Releases](https://github.com/qian-123456/vecway/releases/latest):

| Architecture | Chip / Hardware | Installer Asset |
|---|---|---|
| **Apple Silicon** (Recommended) | M1 / M2 / M3 / M4 / M5 series Mac | `Vecway_<version>_aarch64.dmg` |
| **Intel Mac** | Older Intel-based Mac | `Vecway_<version>_x64.dmg` |

> ✅ **Signed & Notarized**: Official releases are signed with an Apple Developer ID certificate and notarized by Apple. Drag `Vecway.app` into **Applications** and open it directly.  
> 🚧 **Platforms**: macOS 12+ is supported today. **Windows & Linux versions are coming soon.**

---

### 🛠️ Build from Source

**Requirements**: macOS 12+, Node.js 18+, `pnpm`, and Rust 1.85+.

```bash
# Clone the repository
git clone https://github.com/qian-123456/vecway.git
cd vecway

# Install dependencies and start development mode
pnpm install
pnpm tauri dev

# Build production macOS application bundle (.dmg)
pnpm build:app
```

#### Local Rust builds: official Cargo + Kache

Local builds on this Mac use official Cargo (the rustup proxy at `~/.cargo/bin/cargo`) with pinned Kache **2.0.0** installed at `~/.local/share/omp-workspace/kache/2.0.0/bin/kache`. There is no alternate Cargo installation or opt-in build command. Use the regular `pnpm tauri dev`, `pnpm dev:preview`, and `pnpm build:app` commands above.

The user's Cargo configuration is the single source of compiler-cache selection. Configure `~/.cargo/config.toml` (or `$CARGO_HOME/config.toml` when explicitly using a different Cargo home) with an **absolute** executable path; Cargo does not expand `~` in this value:

```toml
[build]
rustc-wrapper = "/absolute/path/to/.local/share/omp-workspace/kache/2.0.0/bin/kache"
```

Install the matching `kache-engine` beside `kache`. Tool installation and user configuration are managed separately; repository launchers never download or update tools. This Mac's Kache configuration uses a permanent shared local-only store at `~/.local/share/omp-workspace/kache-cache`, a 10 GiB blob budget, and no automatic target-directory deletion. The cache budget is not a hard limit on peak build disk use; official Cargo still keeps final outputs in each worktree's target directory.

All project Tauri entry points run through `scripts/tauri.mjs`, which puts `$CARGO_HOME/bin` (defaulting to the official `~/.cargo/bin`) first on `PATH`, selects its Cargo executable (`cargo.exe` on Windows), and **removes** inherited `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `CARGO_BUILD_RUSTC_WRAPPER`, and `CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER` overrides so the user's Cargo configuration wins. Removing these variables is intentional: an empty `RUSTC_WRAPPER` would disable the configured cache. `scripts/open-worktree.mjs` uses this same entry point.

For direct Cargo commands, remove old wrapper overrides in the calling shell first:

```bash
source ~/.cargo/env
unset RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER \
  CARGO_BUILD_RUSTC_WRAPPER CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER
cargo check --manifest-path src-tauri/Cargo.toml
```

New worktrees need the current tracked launchers and package commands; uncommitted main-checkout changes do not propagate through `git worktree add`. Existing running applications do not need restarting for this configuration change, but already-loaded agent instructions and custom shell commands may still contain obsolete wrapper exports. Clear those exports before issuing direct Cargo commands. Fingerprinted statechart audit documents and saved evidence describe their historical baseline, not the current cache policy. CI release builds keep their existing official-Cargo policy.

### ❓ FAQ

- **What is the desktop GUI for `oh-my-pi` (`omp`)?**  
  **Vecway** (formerly `omp-workspace` / `omp-studio`) is a community-built native desktop GUI and workbench for `oh-my-pi` (`omp`). If you do not have `omp` installed yet, Vecway can install it automatically on first launch.
- **Does Vecway replace my `omp` terminal workflow?**  
  No. Both Vecway and the `omp` CLI share `~/.omp/agent/sessions/` and `~/.omp/agent/models.yml`, so you can switch seamlessly between terminal and GUI on the same session.
- **Will upgrading from `omp-workspace` keep my existing local settings and history?**  
  Yes. Vecway preserves the local data directory (`~/.omp-workspace/`) and application identifier (`ai.omp.workspace`) for seamless continuity.

---

<a name="中文说明"></a>
## 中文说明

**Vecway** 是专为 [`oh-my-pi`（`omp`）](https://github.com/can1357/oh-my-pi) 智能体命令行引擎打造的高性能原生桌面 GUI 与智能路由工作台。采用 **Tauri 2 + Rust + React 19 + TypeScript + Tailwind CSS v4** 技术栈构建，将命令行的硬核能力与原生桌面的清晰秩序融为一体。

工作台与终端 `omp` 紧密协作而非割裂替代：终端中创建的会话会实时呈现在左侧栏，桌面发起的任务亦可随时在终端中无缝续接。

### 🔀 为什么用 Vecway？— 专为 `omp` 打造的多智能体编排层

复杂 AI 编程很少只靠一个终端标签页就能搞定。Vecway 在你现有的 `omp` CLI 之上补齐桌面原生编排能力：
- **GUI 订阅与 API 接入（告别手改配置）**：在设置界面直接登录 OAuth 订阅账号、填入 API Key 或添加自定义 OpenAI 兼容网关，无需手动编辑 YAML，并与 `~/.omp/agent/models.yml` 实时同步。
- **并行工作树与闲置自动回收**：基于原生 Git Worktree 并行驱动多个 `omp` 智能体同时编码，每轮自动快照；闲置会话超时自动挂起释放后台智能体进程（默认最多保留 2 个闲置活进程），发消息时毫秒级按需唤醒。
- **Subagents 面板**：同屏追踪所有委派子智能体的任务树、运行状态与工具调用进度。
- **收件箱与手机远程审批**：跨仓库聚合所有等待审批、人工输入或报错恢复的智能体，支持快捷键直达与手机端远程审批。
- **辅助对话与引用批注**：旁枝追问走独立辅助对话绝不污染主上下文；划选任意文本即可附带引用批注一键回填输入框。
- **定时自动化与执行追踪指标**：按周期在独立 Git 工作树无人值守跑巡检与清理（关闭应用照常运行），并展开完整思考/工具链路与实时首字延迟（TTFT）、输出速度（TPS）、缓存命中与五维上下文构成。
- **想法收集、隐私替换占位符与一键分享**：全局快捷键 `⌘⇧I` 随时记录想法/缺陷并一键转入项目会话草稿；发往大模型前自动替换为 `⟦LABEL_xxxx⟧` 占位符并在本地工具执行时还原；勾选对话即可生成精美分享长图、分享链接、Markdown 或 HTML。

### 🖼️ 超越 `omp` 终端 — 界面亮点一览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/worktree-diff-zh.png" alt="Git Worktree 多智能体并行编码" width="100%" />
      <br />
      <strong>并行工作树</strong> — 在同一仓库下并行驱动多个隔离 Git Worktree 的 <code>omp</code> 智能体同时编码，零文件冲突，每轮自动生成可回滚快照。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-subagents-zh.png" alt="Subagents 子智能体面板" width="100%" />
      <br />
      <strong>Subagents 面板</strong> — 实时追踪所有委派子智能体的任务树、运行状态与工具调用进度。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-inbox-zh.png" alt="跨项目统一收件箱" width="100%" />
      <br />
      <strong>收件箱与手机远程审批</strong> — 跨项目聚合所有待审批、报错与待确认智能体，支持键盘直达介入与手机远程审批。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/annotate-sidechat-zh.png" alt="独立辅助对话与划选引用批注" width="100%" />
      <br />
      <strong>辅助对话与批注</strong> — 旁枝追问分流至独立辅助对话面板，绝不污染主上下文；划选任意文本即可附带引用批注一键回填输入框。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-automations-zh.png" alt="定时自动化 AI 编程任务" width="100%" />
      <br />
      <strong>定时自动化</strong> — 按周期在独立 Git 工作树自动跑依赖安全审计、TODO 清理与周报起草，关闭窗口依然后台执行。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/vecway-trace-zh.png" alt="展开执行追踪与请求指标" width="100%" />
      <br />
      <strong>执行追踪与请求指标</strong> — 展开完整思考与工具调用链路，实时透视首字延迟（TTFT）、输出速度（TPS）、缓存命中与请求耗时。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/appearance-themes-zh.png" alt="31 套主题与磨砂晶透外观设置" width="100%" />
      <br />
      <strong>31 套主题与磨砂晶透</strong> — 内置官方玄墨骨白（<code>Vecway Dark</code>）与霜白石墨（<code>Vecway Light</code>）、31 套纯色主题、磨砂晶透背景与字体密度调节。
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/context-tokens-zh.png" alt="上下文窗口 Token 构成环形水位计" width="100%" />
      <br />
      <strong>上下文透视与 Session Doctor</strong> — 环形水位计实时拆解对话、工具调用、思考、系统提示词与剩余空间，支持一键压缩与会话体检。
    </td>
  </tr>
</table>

### 🌟 核心特性全景

#### 1. 🗂️ 智能体多会话中心
- **双向无缝同步**：毫秒级监控 `~/.omp/agent/sessions/`，无论是终端命令还是桌面操作，会话双向实时一致。
- **多空间工作区**：专为深度研发打造五大空间体系（`Code` 代码研发、`Work` 事务协作、`Study` 学习阅读、`Research` 方案调研、`Universal` 自由对话）。
- **完整会话状态机**：运行中、待回复/审批、待验收、空闲、报错中断、外部终端接管等状态一目了然。
- **智能闲置休眠**：长时间闲置的会话自动进入内存挂起状态，发消息时即刻毫秒级唤醒，几十个会话同时开启依然流畅轻盈。

#### 2. 💬 可视化执行追踪与交互
- **全链路追踪卡片**：智能体思考过程（Thinking）、工具调用输入参数与执行结果结构化折叠，代码 Diff 实时审查。
- **执行结果图片**：展开执行记录，即可查看工具返回的截图、图表等图片。点击缩略图可打开大图，多张图片可切换浏览。
- **跨界面划选批注**：选中聊天记录或代码中任意语句，点击批注即可带着上下文一键反向引用发回输入框。
- **辅助对话（Side Chat）**：轻量级独立侧聊面板，随时对智能体提出周边问题，完全不污染主会话上下文。
- **分支对话树**：随时切换同级分支版本，支持历史轮次回溯与编辑重发；编辑会唤醒已挂起的会话，原文回填不再等待后台历史刷新。
- **计划模式（Plan Mode）**：步骤化展示复杂任务的实施方案，实时勾选推进进度。

#### 3. 🌿 Git Worktree 独立工作树并行开发
- **多 Agent 零冲突协作**：基于原生 Git Worktree 隔离机制，多个智能体可在同一仓库的不同分支或工作树下并行编码，绝不踩踏工作区。
- **时光机版本快照（Checkpoints）**：每轮交互自动生成版本快照，随时支持历史改动预览与一键安全回溯。
- **变更一览**：未提交改动审查、文件 Diff、工作树状态实时感知。

#### 4. 🛠️ 内置工作区工具链
- **项目文件树**：树状浏览工作区文件，支持 `⌘F` 实时模糊过滤，与 macOS 访达深度联动。
- **代码与文档分栏视图**：基于 CodeMirror 的多语言编辑器与 Markdown 沉浸式阅读器，支持与聊天双栏同屏。
- **内置持久化终端**：基于 PTY 的多标签交互式终端，可将正在运行的服务器一键折叠收纳为后台服务。
- **端口与服务治理**：自动扫描本机端口占用，快速识别开发服务器，一键清理残留僵尸进程。

#### 5. ⏰ 定时自动化、收件箱与想法收集
- **周期定时任务（Cron）**：支持每日晨会准备、依赖安全巡检、TODO 盘点等模板，支持在独立 Worktree 中全自动或受控运行。
- **收件箱（Inbox）**：点击左侧栏顶部的铃铛图标，跨项目聚合所有需要人工介入的会话动态（待审批、智能体提问、运行报错、异常中断与待验收完成），支持键盘极速穿梭直达目标会话。
- **想法收集，一键派单**：全局快捷键 `⌘⇧I`（可自定义）在任意应用中快速记录灵感与缺陷（支持附图），一键转入项目会话草稿派发给智能体。

#### 6. 🧠 模型治理、隐私保护与一键分享
- **多供应商接入**：原生支持 API Key、自定义 Base URL 兼容网关与 OAuth 订阅账号统一配置。
- **完整模型选择信息**：可滚动双栏选择器保留供应商名称与模型标识，思考选项依据所选模型的目录和运行时能力显示。
- **模型角色分工与回退链**：支持为主力、轻量、视觉、深度思考等角色分配最佳模型，并配置自动降级重试回退链。
- **Subagents 面板与自定义子代理**：实时追踪委派子智能体树，并可视化创建专属 Agent（内置“让 AI 帮我写”辅助起草）。
- **隐私替换占位符**：内置 `omp` 扩展将本地密钥库（`~/.vecway/privacy/secrets.json`）中的敏感信息在发往大模型前自动替换为 `⟦LABEL_xxxx⟧` 占位符，本地执行工具前透明还原，聊天界面展示可点击查看的加密胶囊。
- **一键分享**：勾选一条或多条对话即可渲染精美分享长图（直接复制剪贴板或保存本地），并支持分享链接、Markdown 复制与 HTML 导出。

#### 7. 📊 请求指标、深度体检与手机远程互联
- **请求指标与 Token 用量分析**：实时展示每次请求的首字延迟（TTFT）、输出速度（TPS）、缓存命中与总耗时，配合五维上下文水位计拆解开销。
- **会话深度体检（Session Doctor）**：由独立轻量模型回看长会话，针对「省钱瘦身」、「提问调优」、「代码暗坑」开具诊断单并生成一键纠偏提示词。
- **全场景手机远程访问**：支持同一局域网扫码直连、Cloudflare Tunnel 隧道穿透或 IPv6 直连，手机端随时查看进展与远程审批。

---

### 📥 下载与安装

请前往 [GitHub Releases 最新发布页](https://github.com/qian-123456/vecway/releases/latest) 下载对应芯片的安装包：

- **苹果 M 系列芯片（Apple Silicon: M1/M2/M3/M4/M5）**：下载 `Vecway_<version>_aarch64.dmg`（绝大多数用户推荐）
- **老款 Intel 芯片**：下载 `Vecway_<version>_x64.dmg`

> ✅ **已签名并公证**：正式版安装包均已通过 **Apple Developer ID** 证书签名与 **Apple 官方公证**，下载后拖入「应用程序」即可直接双击打开。  
> 🚧 **平台支持**：目前已正式支持 macOS 12+，**Windows 与 Linux 版本即将推出**。

---

### 💻 源码编译与本地开发

**运行环境**：macOS 12+，Node.js 18+，`pnpm`，Rust 1.85+。

```bash
# 1. 克隆代码仓库
git clone https://github.com/qian-123456/vecway.git
cd vecway

# 2. 安装前端依赖
pnpm install

# 3. 启动本地开发模式（构建 Rust 后端 + Vite 前端热重载）
pnpm tauri dev

# 4. 打包 macOS 正式版应用安装包 (.app / .dmg)
pnpm build:app
```

开发辅助命令：
```bash
pnpm tsc --noEmit    # 前端 TypeScript 类型检查
pnpm vitest run      # 前端单元测试
cd src-tauri && cargo clippy  # 后端 Rust 代码检查
```

---

### ❓ 常见问题（FAQ）

- **这是不是 `oh-my-pi`（`omp`）的桌面客户端 / GUI？**  
  是的。**Vecway**（原 `omp-workspace` / `omp-studio`）正是专为 `omp` 命令行智能体打造的社区原生桌面 GUI 与多路径路由工作台。未安装 `omp` 时，首次启动工作台会自动完成安装。
- **改名为 Vecway 后，之前 `omp-workspace` 的配置和会话会丢吗？**  
  不会。Vecway 完整保留了本地数据目录（`~/.omp-workspace/`）和系统级应用标识，升级覆盖即可无缝延续所有会话与设置。

---

### 📖 文档与指引

- 官方网站：[vecway.azurewind.xyz](https://vecway.azurewind.xyz)（英文）、[vecway.azurewind.xyz/zh/](https://vecway.azurewind.xyz/zh/)（中文）
- 完整使用指南：[`docs/guide/zh/`](docs/guide/zh)（中文版）、[`docs/guide/en/`](docs/guide/en)（英文版）
- AI 检索索引文件：[`llms.txt`](llms.txt)
- 系统架构与模块契约：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
- 发版与 Release 规范：[`docs/RELEASE_GUIDE.md`](docs/RELEASE_GUIDE.md)
- 贡献者与智能体工作纪律：[`AGENTS.md`](AGENTS.md)

---

### 📄 开源许可证

本项目采用 [MIT 许可证](LICENSE) 开源。
