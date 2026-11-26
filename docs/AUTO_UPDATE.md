# 应用自动更新方案指南 (Tauri 2 + GitHub Release)

本项目（`Vecway`）基于 **Tauri 2 官方 Updater 插件 + GitHub Releases** 构建了端到端的安全自动更新体系。

---

## 一、工作原理

1. **非对称加密签名（Minisign / Ed25519）**：
   - 桌面应用客户端内置**公钥** (`plugins.updater.pubkey`)。
   - 每次编译发布时，构建系统使用**私钥**对安装包签名，生成签名文件并把更新包的签名记录在 `latest.json` 中。
   - 客户端下载更新后会先校验签名，拒绝签名不匹配的更新包。

2. **版本分发与清单（GitHub Release）**：
   - 发布端（GitHub Actions）打包并上传 macOS 安装包（`.dmg`、`.tar.gz` 及签名 `.sig`）到 GitHub Releases。
   - 自动在 Release 资源中附带 `latest.json` 清单。
   - 客户端请求官方固定端点：
     `https://github.com/qian-123456/vecway/releases/latest/download/latest.json`

3. **客户端就绪体验**：
   - 「设置 ▸ 版本与更新」中展示当前应用版本及更新状态。
   - 支持手动「检查应用更新」、查看更新日志、显示下载进度（百分比）；只有签名校验和安装均成功后，才提供一键「重启应用」。
   - 下载回调的 `Finished` 只表示下载结束；官方插件随后才进行签名校验及安装。进度达到 100% 时仍保持操作互斥，不提前开放重启、重复安装或关闭更新资源。
   - 安装成功至重启之间保留待重启状态，定时检查不会覆盖该状态；安装或校验失败不显示重启入口，并保留错误供重试。
   - 重启请求只允许一个正在执行；重启失败后恢复按钮并显示错误，允许用户再次尝试。

4. **依赖版本一致性**：
   - JavaScript 包 `@tauri-apps/plugin-updater` 与 Rust crate `tauri-plugin-updater` 同时固定为 `2.14.0`，依赖锁文件一并维护。
   - 不跳过 Tauri 原生打包的版本检查；调整更新器版本时必须同步两端，并重新验证下载、校验、安装和重启流程。

---

## 二、签名密钥和仓库配置

- 公钥在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。发布时使用与该公钥配对的私钥；不要为发版临时生成新密钥。
- 私钥存放在发布人员保管的安全位置，路径由各自环境决定；不要提交到 Git、贴到日志或写进往来消息。
- 在 [Vecway 仓库的 Actions secrets](https://github.com/qian-123456/vecway/settings/secrets/actions) 设置 `TAURI_SIGNING_PRIVATE_KEY` 为配套私钥文件全文。私钥有密码时，同时设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

---

## 三、发版与验收

版本对齐、标签、CI 构建和原生发布验收以 [发版指南](RELEASE_GUIDE.md) 为准。
核对 Release 已上传平台对应的安装包、更新包、签名和 `latest.json`；再按发版指南验证从安装到重启的实际流程。
