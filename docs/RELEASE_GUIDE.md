# Vecway 发版与 Release 规范指南

本文档定义 Vecway（基于 `oh-my-pi` / `omp`）项目在 GitHub Releases 上的发版标准、内容规范及发布流程。所有发版者与 CI/CD 自动化流水线必须严格遵循本规范。

---

## 1. GitHub Release 正文强制包含的信息

每次发布新版本时，GitHub Release 的正文（Release Notes）**必须完整包含**以下六大板块信息，严禁使用只有单句简述（如 `See assets to download`）的空白说明：

### 1.1 核心板块清单

| 板块 | 必须性 | 核心内容要求 |
|---|---|---|
| **架构与安装包选型** | **必须** | 明确指引 Apple Silicon（M 系列，`aarch64.dmg`）与 Intel Mac（`x64.dmg`）的对应关系，并说明 `.app.tar.gz` 为自动更新内部使用。 |
| **签名与公证状态说明** | **必须** | 说明安装包已通过 Apple Developer ID 代码签名与官方公证，拖入「应用程序」即可直接打开。 |
| **运行依赖与环境说明** | **必须** | 说明 `omp` CLI 运行环境依赖（未安装时应用会自动调用官方安装器安装，亦可手动安装），以及需准备模型 API Key 或订阅。 |
| **版本变更日志（Changelog）** | **必须** | 按「新增功能（Features）」、「体验与缺陷修复（Fixes）」、「重大改动（Breaking Changes）」分类列出本次更新亮点。 |
| **校验与文件完整性（Checksums）** | 建议 | 附带发布产物的 SHA256 校验和，便于安全校验。 |
| **技术支持与反馈入口** | **必须** | 提供 GitHub Issues 链接与用户指南链接。 |

---

## 2. 标准 GitHub Release 模板正文（中英双语）

```markdown
## 下载与安装指南 / Installation Guide

| 架构 / Architecture | 适用机型 / Device | 下载文件 / Asset |
|---|---|---|
| **Apple Silicon**（推荐） | M1 / M2 / M3 / M4 / M5 系列芯片 Mac | `Vecway_<version>_aarch64.dmg` |
| **Intel** | 老款 Intel 处理器 Mac | `Vecway_<version>_x64.dmg` |

> 💡 **说明**：`.app.tar.gz` 与 `.sig` 文件为应用内置自动更新器使用，日常使用请直接下载对应 `.dmg` 安装包。

---

### ✅ 签名与公证 / Signed & Notarized

- 本版本已使用 **Apple Developer ID** 证书签名并通过 **Apple 官方公证（Notarized）**，下载后将 `Vecway.app` 拖入「应用程序」即可直接双击打开。
- Signed with an **Apple Developer ID** certificate and notarized by Apple. Drag `Vecway.app` into **Applications** and open directly.

---

### 运行环境要求 / Prerequisites

- **操作系统**：macOS 12.0 及以上版本
- **底层 CLI 引擎**：需要 [`omp`](https://github.com/can1357/oh-my-pi) 命令行工具。若尚未安装，工作台在首次启动时会自动弹出官方安装器静默安装；亦可在终端手动运行 `curl -fsSL https://omp.sh/install | sh`。
- **模型凭据**：准备至少一个模型供应商密钥（支持 API Key、自定义 Base URL 兼容网关或 OAuth 订阅）。

---

### 本次更新内容 / What's New

<!-- 在此处填入具体版本的更新日志 -->
#### 新增功能 / Features
- ...

#### 修复与优化 / Bug Fixes & Improvements
- ...

---

### 问题反馈与帮助 / Support

- 完整使用指南：[在线用户手册](https://github.com/qian-123456/vecway/tree/main/docs/guide/zh)
- 提交 Bug 或功能建议：[GitHub Issues](https://github.com/qian-123456/vecway/issues)
```

---

## 3. 版本号管理、Changelog 与发版流程

### 3.1 版本号对齐规范
每次发版必须同时更新以下三个文件中的版本号，确保三者完全一致：
1. `package.json` 中的 `"version": "x.y.z"`
2. `src-tauri/tauri.conf.json` 中的 `"version": "x.y.z"`
3. `src-tauri/Cargo.toml` 中的 `version = "x.y.z"`

### 3.2 `CHANGELOG.md` 维护规范（唯一事实源）
- 仓库根目录的 `CHANGELOG.md` 同时服务于**应用内更新后跨版本变更展示**（含跳过中间版本升级时的累计变更）以及 **GitHub Release 正文生成**。
- 每次发版前在 `CHANGELOG.md` 顶部新增一节，标题必须严格采用：
  `## [vx.y.z] - YYYY-MM-DD`
- 版本节内部使用三级标题分类（如 `### 新特性 / Features`、`### 修复与性能 / Fixes & Performance`、`### 重大改动 / Breaking Changes`），不要在版本节内使用 `## ` 二级标题，也不要把 DMG 下载说明或支持链接写进 `CHANGELOG.md`。
- CI 在打包发布时会运行 `node scripts/release-notes.mjs --tag vx.y.z --verify-versions` 校验三处版本号与 `CHANGELOG.md` 对应条目，并自动拼接标准下载指引与支持链接生成 Release 正文；平时发版无需再手动修改 `.github/workflows/release.yml`。

### 3.3 发版标准步骤
1. 完成代码修改并通过全量测试与构建校验（`pnpm tsc --noEmit`、`pnpm vitest run`、`cargo check`）；核对 [设计意图](DESIGN_INTENT.md) 与 [自动更新配置](AUTO_UPDATE.md)；
2. 更新上述三个文件的版本号，并在 `CHANGELOG.md` 顶部补充对应 `## [vx.y.z] - YYYY-MM-DD` 更新条目；
3. 发版前本地自检：`node scripts/release-notes.mjs --tag vx.y.z --check --verify-versions`；
4. 提交变更：`git commit -m "chore(release): bump to vx.y.z"`；
5. 打标签：`git tag -a vx.y.z -m "Vecway vx.y.z"`；
6. 推送代码与标签：`git push origin main && git push origin vx.y.z`；
7. GitHub Actions (`.github/workflows/release.yml`) 自动校验、提取 `CHANGELOG.md` 条目、构建并发布 Release。

### 3.4 GitHub macOS 排队时：本机打包备用流程

常规发版仍走 GitHub Actions。只有 macOS 任务长期排队或失败时，才改由本机产出双架构安装包。打包不会推送标签、上传文件或发布；可以在云端任务排队时先准备本机产物。

1. **锁定版本。** 从已通过发版前检查的同一标签创建独立、干净的工作树，不拿手头正在改的源码打包。新版备用脚本可以打旧标签，源工作树不需要带有该脚本。以下命令从包含本节的仓库根目录运行，每次使用一个新的工作树目录。

   ```bash
   TAG=vX.Y.Z
   SOURCE="$PWD/.worktrees/local-release-$TAG"
   git worktree add --detach "$SOURCE" "$TAG"
   node scripts/release-local.mjs "$TAG" --source "$SOURCE" --check
   ```

2. **本机签名打包。** 需要 Xcode 命令行工具、Node.js、pnpm、`minisign`（用于核对更新包）和两个 Rust 目标：`rustup target add aarch64-apple-darwin x86_64-apple-darwin`。准备好钥匙串中的 Developer ID Application 签名身份，以及以下当前终端环境变量。凭据仅从安全存储加载，不贴到命令记录、不写入仓库，也不为备用流程换更新密钥。

   - Apple：`APPLE_SIGNING_IDENTITY`、`APPLE_API_ISSUER`、`APPLE_API_KEY`、`APPLE_API_KEY_PATH`（原有公证 `.p8` 文件的绝对路径）。
   - 更新器：`TAURI_SIGNING_PRIVATE_KEY`（原有私钥内容或绝对路径），如有密码再提供 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

   ```bash
   node scripts/release-local.mjs "$TAG" --source "$SOURCE"
   ```

   同一工作树一次只运行一个打包任务。脚本复用 Tauri 构建入口和本地 Cargo 缓存，仍需联网完成 Apple 公证。脚本验证两个架构、应用签名和公证票据，并用应用内置公钥核验两份更新包。只有全部通过后，才输出就绪目录。就绪目录在 `~/Library/Caches/vecway-releases/`，包含两份 DMG、两份更新包及其签名、`latest.json` 和发布说明。失败时没有就绪提示，不要上传半成品。

3. **切换发布方。** 若决定用本机产物，先停止同一标签的云端发版任务，并确认它已结束。核对 GitHub 上的标签与本机打包提交一致，也确认云端没有创建该版本的 Release。若已经公开，不要强行覆盖该 Release 的资产。完整则沿用；缺件则走新补丁版本，避免用户拿到安装包和更新清单不一致的同一版本。

4. **先传草稿。** 只在确认要上传后运行下面的 GitHub CLI 命令。`OUT` 填脚本刚打印的就绪目录。保持草稿，核对上传清单并完成下文原生发布验收后再手动发布。

   ```bash
   gh release create "$TAG" --repo qian-123456/vecway --verify-tag --draft \
     --title "Vecway $TAG" --notes-file "$OUT/release-notes.md" \
     "$OUT"/Vecway_*.dmg "$OUT"/Vecway_*.app.tar.gz \
     "$OUT"/Vecway_*.app.tar.gz.sig "$OUT/latest.json"
   ```

   本机发布不会触发原发版任务下游的官网部署，官网版本更新需要另行安排。若只是自己试包，不走本节，直接使用[隔离测试包](TESTING.md)。

## 4. macOS 应用身份与 Dock 验收

### 4.1 正式版与开发版分离

- 正式版继续使用 `ai.omp.workspace`、`Vecway.app` 和原图标；不得通过修改正式版标识、签名公钥或用户 Dock 偏好来掩盖重复图标。
- `pnpm tauri dev`、`pnpm dev:preview` 和 `scripts/open-worktree.mjs` 的开发启动统一经过 `scripts/tauri.mjs`，自动先合并 `src-tauri/tauri.dev.conf.json`，再合并调用方的端口等配置。
- 开发版使用 `ai.omp.workspace.dev`、`Vecway Dev`，以及带橙色 DEV 标签的独立 PNG/ICNS 图标。`pnpm tauri build` 和 `pnpm build:app` 不自动合并开发配置。
- 修改开发图标时，在仓库根目录执行 `swift scripts/generate-dev-icon.swift`，只更新 `src-tauri/icons/dev.png` 和 `src-tauri/icons/dev.icns`，不修改正式版素材。
- 不使用 `pnpm exec tauri dev` 绕过项目入口；已经运行的开发进程需要在其下一次正常启动时加载新配置，不为更换图标强制重启用户实例。

### 4.2 原生发布门槛

以下项目必须在隔离的 macOS 测试环境完成（隔离规范与一键测试包脚本见 [测试与验收标准](TESTING.md)），单元测试或构建成功不能替代 Dock 验收：

测试隔离只使用 `OMPWS_DATA_DIR` 和 `PI_CODING_AGENT_DIR`，绝不覆盖 `HOME`（替换系统主目录会让 macOS 找不到登录钥匙串并弹出重置提示；若出现钥匙串提示，取消并停止该测试实例，绝不重置系统钥匙串）。

1. 从 DMG 安装到「应用程序」，从访达启动，再固定到 Dock；确认固定入口与运行指示合并为一个正式版图标。
2. 从固定入口反复打开，确认不产生第二个正式版图标。
3. 通过带有效签名的更新包完成应用内升级、重启，再从原固定入口启动；确认固定路径、正式版应用标识和图标合并关系不变。
4. 下载达到 100% 但签名校验或安装尚未完成时，不出现可用的重启入口；校验/安装失败时不得显示「可以重启」。
5. 正式版与开发版同时运行时，开发版具有 DEV 图标和独立名称，不能把它误认成第二个正式版。

缺失 Dock 记录字段或存在多个进程只能作为调查线索，不能单独视为重复图标根因；未观察到上述原生行为时，不得宣称已彻底修复。
