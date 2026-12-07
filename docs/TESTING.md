# Vecway 测试与验收标准

本文档是 Vecway 项目的唯一测试与验收规范，面向开发者与 AI Agent 共同执行。发版流程与发版前 Dock/更新检查见 [发版指南](RELEASE_GUIDE.md)；原生窗口操作规程与白屏恢复见 `vecway-native-ui-acceptance` skill。

---

## 1. 按依赖边界分级（怎么判断该做到哪一档）

不死背固定案例表，直接看本次改动**实际依赖什么运行环境**；拿不准时，往更接近真实用户环境的一档归类，不向下凑合：

| 级别 | 判断标准 | 最低验收动作 |
|---|---|---|
| **L1：静态与单元测试** | 改动结果不依赖真实界面渲染或操作系统状态（纯计算逻辑、数据结构、不改变布局和交互路径的细微文案调整） | `pnpm tsc --noEmit` + 对应前端/Rust 单元测试 + 相关静态检查 |
| **L2：隔离开发版实窗** | 改动结果依赖真实界面渲染、排版、焦点、事件流或本地前后端真实联调，但**不依赖操作系统把软件当成独立正式应用** | 通过 `scripts/open-worktree.mjs` 打开对应工作树的隔离开发窗口，按真实用户路径实测并截图留证 |
| **L3：独立 `.app` 沙盒** | 改动结果**依赖操作系统对独立应用包的识别或系统级机制**（例如 macOS 系统权限归属、原生系统通知/弹窗、访达定位 `.app`、Dock/启动服务图标同步、应用内重启或安装更新） | 通过 `scripts/test-bundle.mjs` 构建并启动独立隔离 `.app` 测试包实测；开发版结果只能作初筛，不得冒充正式版通过 |

---

## 2. 日常单测与自动检查

- **前端类型与单测**：`pnpm tsc --noEmit`、`pnpm vitest run <受影响测试文件>`。
- **Rust 检查与单测**：先清空自定义包装变量（`unset RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER CARGO_BUILD_RUSTC_WRAPPER CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER`），再在 `src-tauri/` 运行 `cargo test <模块>`、`cargo clippy`、`cargo fmt --check`。
- **项目内置自动巡检**：
  - 浮层层级检查：`src/lib/zLayerGuard.test.ts`（防止弹窗/浮层乱写裸 `z-*` 导致互相遮挡）。
  - 文档链接检查：`src/lib/docsGuard.test.ts`（防止文档引用失效路径或旧仓库名）。
  - 多语言完整性检查：`src/lib/i18n/i18n.test.ts`（防止中英文文案缺键）。
- **核心必测功能（大改或发版前）**：应用启动不白屏、会话收发消息正常、系统权限引导闭环、设置项保存生效、自动更新安装与重启。
- **真实模型测试统一用 `cheap` 角色**：凡在测试或实窗验收中需要向真实模型发送消息时，优先读取并使用 omp `modelRoles.cheap` 角色当前配置对应的模型（会随配置动态变化，不要写死具体模型）；仅当具体测试场景不适用或无法使用该模型时（如验证特定模型能力、思考档位或该模型不可用），才可改用其他可用模型并在验收汇报中说明原因。

---

## 3. 隔离开发版预览（L2）

- 启动：`node scripts/open-worktree.mjs <main|分支名|目录名>`。
- 脚本自动分配独立端口（main 固定 1425，其他工作树按目录名散列）与独立数据目录（`~/.vecway-dev` 或 `~/.vecway-dev-<slug>`），与日常使用的正式版 `~/.vecway` 完全隔离。
- 停止：`node scripts/open-worktree.mjs <target> --close`。
- 排查隐性运行报错时，配合 `node scripts/diagnostics.mjs summary --instance <slug>` 查看结构化诊断记录。

---

## 4. 独立 `.app` 沙盒验收（L3，macOS 专属）

### 4.1 为什么不能用开发版代替

`tauri dev` 运行的是未打包的裸二进制文件：macOS 会把系统权限记在启动它的宿主应用（如终端或 IDE）头上，访达定位会指向调试文件，重启也走不到打包版 `.app` 的重启路径。因此凡涉及上述系统能力的改动，必须走独立 `.app` 沙盒。

### 4.2 三层强制隔离原则（零干扰日常正式版）

1. **独立应用身份**：使用临时配置生成独立的应用名与身份标识（`ai.omp.workspace.acceptance.<slug>`），绝不复用正式版 `ai.omp.workspace`，避免覆盖本机已授权的 TCC 权限记录或与启动服务冲突。
2. **独立数据目录（且重启不丢隔离）**：通过 `OMPWS_DATA_DIR=~/Library/Caches/vecway-acceptance/<slug>/data` 启动，绝不修改系统主目录 `HOME`（修改 `HOME` 会导致 macOS 找不到登录钥匙串并弹出重置提示）。macOS 重启脚本已通过 `/usr/bin/open --env` 自动保留 `OMPWS_DATA_DIR` 和 `PI_CODING_AGENT_DIR`，在测试包内点击「立即重启」后仍保持隔离，不会回落到 `~/.vecway`。
3. **临时运行位置与测后清理**：测试 `.app` 存放在 `~/Library/Caches/vecway-acceptance/<slug>/` 运行（绝不拷入 `/Applications`，也不放 `/tmp`——macOS 启动服务会忽略 `/tmp` 中的应用包导致 `tccutil reset` 找不到对应标识）；测完后优雅关闭、先用 `tccutil reset All <测试标识>` 仅清理测试身份权限，再反注册并删除测试 `.app` 与临时数据目录（严禁对 `ai.omp.workspace` 执行 `tccutil`）。

### 4.3 一键脚本用法

```bash
# 构建并启动独立测试包（默认 slug 为 acceptance，可按任务命名如 permissions）
node scripts/test-bundle.mjs permissions

# 仅查看当前沙盒状态 / 仅预览将要生成的隔离路径
node scripts/test-bundle.mjs permissions --status
node scripts/test-bundle.mjs permissions --dry-run

# 测完清理测试包、临时数据目录和测试身份的系统权限（保留截图供主人查看）
node scripts/test-bundle.mjs permissions --clean --keep-screenshots

# 连截图一起彻底清理
node scripts/test-bundle.mjs permissions --clean
```

- 默认使用调试编译加速打包（`--debug`），并用 `src-tauri/Entitlements.plist` 做本地临时签名，足以真实覆盖打包版界面逻辑、访达定位 `.app`、系统首次权限弹窗、系统设置拨开关自动感知、以及重启生效。
- 如需测正式 Release 编译产物，追加 `--release`。本地临时签名在每次重新构建后哈希会变化，每个测试包视为单次验收使用，用完即清。

---

## 5. 移动端验收

- iOS 模拟器测试统一通过 `simslim` 管理瘦身后再启动，避免后台无用系统服务占满内存；验收结束后执行 `simslim shutdown <udid>` 关闭。
- 手机端界面与交互验收标准见 [移动端设计规范](MOBILE_DESIGN.md) 与 [移动端需求文档](MOBILE_PRD.md)。

---

## 6. 视觉截图留证与汇报规范

- 凡涉及界面效果、布局或交互流程的实窗验收，**截图统一存入沙盒或临时证据目录（如 `~/Library/Caches/vecway-acceptance/<slug>/screenshots/`）并在汇报前保留**，不要测完立刻删掉。
- 最终汇报中直接附上可点击的截图链接，并清楚区分：
  1. **真实实测看到的现象**（标明是开发版还是独立 `.app` 测试包）；
  2. **仅由单元测试/模拟覆盖的部分**；
  3. **刻意未测或受环境限制的边界**。
