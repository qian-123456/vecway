# Vecway 测试与验收标准

本文档是 Vecway 项目的唯一测试与验收规范，面向开发者与 AI Agent 共同执行。发版流程与发版前 Dock/更新检查见 [发版指南](RELEASE_GUIDE.md)；原生窗口操作规程与白屏恢复见 `vecway-native-ui-acceptance` skill。

---

## 1. 按依赖边界分级（怎么判断该做到哪一档）

不死背固定案例表，直接看本次改动**实际依赖什么运行环境**；拿不准时，往更接近真实用户环境的一档归类，不向下凑合：

| 级别 | 判断标准 | 最低验收动作 |
|---|---|---|
| **L1：静态与单元测试** | 改动结果不依赖真实界面渲染或操作系统状态（纯计算逻辑、数据结构、不改变布局和交互路径的细微文案调整） | `pnpm tsc --noEmit` + 对应前端/Rust 单元测试 + 相关静态检查 |
| **L2：隔离开发版实窗** | 改动结果依赖真实界面渲染、排版、焦点、事件流或本地前后端真实联调，但**不依赖操作系统把软件当成独立正式应用** | 通过 `scripts/open-worktree.mjs` 打开对应工作树的隔离开发窗口，按真实用户路径实测并按第 6 节留证 |
| **L3：独立 `.app` 沙盒** | 改动结果**依赖操作系统对独立应用包的识别或系统级机制**（例如 macOS 系统权限归属、原生系统通知/弹窗、访达定位 `.app`、Dock/启动服务图标同步、应用内重启或安装更新） | 通过 `scripts/test-bundle.mjs` 构建并启动独立隔离 `.app` 测试包实测并按第 6 节留证；开发版结果只能作初筛，不得冒充正式版通过 |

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

- 默认启动：在当前 Git 工作树中运行 `node scripts/open-worktree.mjs`，不传选择器；直接复用当前工作树，不新建 checkout。如需打开另一个**已有**工作树，仍可用 `node scripts/open-worktree.mjs <main|分支名|目录名>`。
- 脚本自动分配独立端口（main 固定 1425，其他工作树按目录名散列）与独立数据目录（`~/.vecway-dev` 或 `~/.vecway-dev-<slug>`），与日常使用的正式版 `~/.vecway` 完全隔离。
- 停止：`node scripts/open-worktree.mjs <target> --close`。
- 排查隐性运行报错时，配合 `node scripts/diagnostics.mjs summary --instance <slug>` 查看结构化诊断记录。
- 只有验收必须同时保留另一份源码快照时，才显式运行 `node scripts/open-worktree.mjs --temporary <revision>`。脚本为该修订新建唯一的分离 HEAD 工作树，不复用、接管或清理已有工作树或目录，也不改动用户分支。验收证据存放在 checkout 之外，见第 6 节。
- 启动器进程实际退出时才自动检查；窗口隐藏或失焦不算退出。若异常退出未完成清理，下次正常启动会重新检查遗留的脚本自有记录。仅当能确认归属、仍为原始分离 HEAD、没有关联进程在运行且没有未预期内容时，才用 Git 非强制移除临时工作树。若 HEAD 或分支状态改变、存在未预期的已跟踪或暂存改动、未跟踪或被忽略的文件，或进程、归属、清洁状态无法确认，则保留现场，避免丢失工作或干扰运行中的验收。不会强制移除工作树或批量清理其他 Git 工作树。
- 仅在临时启动开始时对应路径不存在、且生成后被 Git 忽略的情况下，`node_modules`、`src-tauri/target` 和 `src-tauri/mobile-dist` 这三个目录才按可清理的启动产物处理。其他被忽略的内容（如 `.cache`、`.omp`、日志）会让工作树保留。不要把需要保留的文件放进上述目录；截图和其他验收证据应存放在临时 checkout 之外。
- 显式选择 `--temporary` 即授权脚本按上述边界创建并自动清理该临时工作树及其约定的生成产物，无需退出后再发消息确认。这仅适用于 L2 开发版源码快照，不改变下文 L3 的打包、启动和清理流程。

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

## 6. 实窗视频、截图与汇报规范

- **实窗验收涉及操作或状态转换时，默认以视频作为交付主证据**，记录操作前、过程中和操作后的实际窗口。截图用于补充静态布局、细节或最终状态；纯静态验收可以截图为主。
- 委派给 SubAgent 时，主 Agent 在委派中明确要求录制；由操作该窗口的同一位 GUI 负责人编写并执行确定性验收脚本，同时录制，不另外安排一个 Agent 操作或补拍同一窗口。
- 只录本任务拥有的确切隔离窗口（核对窗口 ID 和 PID），仅使用合成验收数据。不得捕获整屏、音频或其他窗口（含系统弹窗和替换窗口），不得录入或交付密钥、凭据或用户数据。未经明确授权不得激活窗口，录制不是激活授权。
- 在仓库根目录运行（将大写变量替换为已核对的窗口 ID、PID 和任务标识；场景命令接在 `--` 后）：

  ```bash
  node scripts/record-acceptance.mjs --window-id "$WINDOW_ID" --pid "$PID" \
    --output "$HOME/Library/Caches/vecway-acceptance-evidence/$SLUG/recordings/scenario.mp4" \
    -- bash /absolute/path/to/scenario.sh
  ```

- `--output` 必须是未被占用的绝对 `.mp4` 路径。脚本通过 `agent-desktop` 对目标窗口采样，按实际经过时间生成无声 H.264 MP4；需有可用的 `ffmpeg` 和 `ffprobe`，并具备该窗口的截图权限。这不是原生连续录制，可能漏掉快速动画或短暂状态，不能用成片证明未采到的瞬间。若无法安全录制或录像未覆盖关键转换，明确说明具体原因和未留证的部分，可附已有的安全证据，但不要冒称已录到或绕过捕获边界。
- 将录像保存在 checkout 和沙盒清理目录之外（如上例）；截图也必须保留在 checkout 之外，若存入沙盒 `screenshots/`，清理时用 `--keep-screenshots`。不要让清理移除要交付的证据。
- 交付前实际检查成片：确认能播放、窗口和场景正确、关键操作及结果可见、无不应披露的内容；仅有文件、成功退出码或媒体元数据不算验证。主 Agent 在最终汇报中直接附上可点击的视频链接，以及用作补充的截图链接；有助定位时附简短时间点（如 `00:08 打开菜单`）。清楚区分：
  1. **真实实测看到的现象**（标明是开发版还是独立 `.app` 测试包）；
  2. **仅由单元测试/模拟覆盖的部分**；
  3. **刻意未测、未录到或受环境限制的边界**。
