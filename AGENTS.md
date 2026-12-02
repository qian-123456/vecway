# Vecway — Agent Rules

Tauri 2 + React 19 + TS + Vite + Tailwind v4 desktop workbench for OMP agent sessions.

## Documentation map

| Read | For |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Types (§4), events (§5), DB (§6), commands (§7), module APIs (§9) |
| [Design intent](docs/DESIGN_INTENT.md) | User-confirmed UX, visual, copy, and product decisions |
| [Mobile design](docs/MOBILE_DESIGN.md) · [Mobile PRD](docs/MOBILE_PRD.md) | Phone UI and acceptance · capabilities |
| [Layers](docs/LAYERS.md) · [Desktop OMP settings](docs/OMP_SETTINGS_DESKTOP.md) | Floating UI · settings placement |
| [Auto-update](docs/AUTO_UPDATE.md) · [Release guide](docs/RELEASE_GUIDE.md) | Signing and update behavior · release workflow |

Archived audits, plans and handoffs under `docs/archive/` are historical, not active contracts.
Report exact architecture contract changes under “Contract changes” and keep the contract in sync.

## Design intent & maintenance discipline

- Before UI/UX overhauls, style unification, or removing seemingly unused UI/logic, read
  `docs/DESIGN_INTENT.md`. Surface affected decision IDs, new visual shells and implicit
  side effects before acting; never override a choice silently.
- When the user rejects a proposal, chooses between alternatives or overrides a preference,
  update the relevant entry in place. Do not add AI defaults or one-off audit notes to active docs.
- For a periodic or pre-release review, use `vecway-design-intent-audit`.

## Product direction

- **Agentic coding & AI-first**: Vecway is an Agentic coding and AI-core workbench for directing, reviewing, and steering AI coding agents—not a traditional manual-coding IDE. Do not carry over legacy manual-coding IDE features that are unnecessary in AI coding; prioritize agent review, annotation, steering, and verification flows.

## Upstream reference

OMP upstream repository (`https://github.com/can1357/oh-my-pi`) is the canonical truth.
Always inspect GitHub source directly (via `gh api`, web fetch, or repo search); never reverse-engineer local binaries.

## Module boundaries

Cross-module Rust calls go through each module's `pub` API (§9 in `docs/ARCHITECTURE.md`); frontend cross-feature interaction goes through `src/stores/*` and `src/lib/ipc.ts`. Keep the architecture contract synchronized when changing types, commands, events, or DB schema.

## Build / verify

```bash
source ~/.cargo/env          # Rust toolchain (rustup minimal profile)
pnpm install                 # frontend deps
pnpm tsc --noEmit            # typecheck
pnpm vitest run              # unit tests
pnpm tauri dev               # dev run (builds Rust + Vite)

cd src-tauri
cargo check                  # fast typecheck
cargo clippy                 # lint (must be clean)
cargo fmt                    # format (CI expects fmt-clean)
```

Use official Cargo from `~/.cargo/bin` with the user-configured Kache 2.0.0 shared local cache.
Before direct Cargo calls: `unset RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER CARGO_BUILD_RUSTC_WRAPPER CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER`.
The project Tauri launchers do this automatically; never export alternate wrappers.

**Live UI:** small copy/spacing/style changes: targeted tests + `pnpm tsc --noEmit`; visually spot-check an existing preview when convenient.
Multi-step interactions, floating layers, native shell changes or final sign-off: verify the live target window; use `vecway-native-ui-acceptance` for full native checks or white screens. Reuse the same idle verifier for follow-up; stop and report inaccessible UI rather than guessing coordinates. Avoid concurrent edits to mutually imported files while watching.

**Bundled macOS acceptance (TCC permissions, notifications, Finder reveal, LaunchServices/icon, packaged relaunch):** unpackaged `tauri dev` inherits host-app TCC identity and does not prove release behavior. Verify these in an isolated temporary `.app` bundle with a distinct test bundle ID, temporary `OMPWS_DATA_DIR`, and post-run cleanup (`tccutil reset All <test-bundle-id>`) per `vecway-native-ui-acceptance` — never reuse `ai.omp.workspace` or touch `/Applications/Vecway.app` / `~/.vecway`.

## Git worktrees

- **「打开 X 工作树」/「打开 Main」/「打开 XX 分支」= 启动该工作树的开发版窗口**（不是应用内会话/面板，也不是 Finder/VS Code）：
  `node scripts/open-worktree.mjs <main|分支名|目录名|绝对路径>`。同一个工作树只保留一个实例，
  再次调用只报告已有端口/窗口；`--close` 停止，`--dry-run` 只看解析结果。
  端口从 1425 起（main 固定 1425，工作树按目录名散列），数据目录隔离（main → `~/.vecway-dev`，
  工作树 → `~/.vecway-dev-<目录名>`）；脚本会等到窗口真的出现再回报窗口标题。
- **Naming**: Use clear, task-specific path and branch names (e.g. `.worktrees/<slug>` on `omp/<slug>`), never generic names.
- **Port & window isolation**: Run dev instances on distinct ports (e.g. `pnpm dev:preview`), and confirm the inspected window matches target worktree.
- **Stage isolation & cleanup**: Stage only modified files for current task (`git add <paths>`, never `git add -A`). After merge, remove finished worktrees and merged task branches promptly.

Use pinned dependencies (no `latest` or `*`). LLM prompt templates in `src-tauri/prompts/*.md` are loaded via `include_str!`.

## UI rules (check every UI change against these)

- **No vertical text wrapping**: Never allow single-character vertical wrapping; keep short labels, badges, and status chips wide enough with `whitespace-nowrap`.
- **Model picker**: Use app's grouped two-pane picker (`ModelMenuContent` / `ModelSelect`), never a flat linear list.
- **No text truncation**: Important text (model names, locations, diffs, errors) must be fully readable (wrap or expandable 「全部 N 处」 control); errors shown in full.
- **Button labels**: No trailing ellipsis (use 「替换」, not 「替换…」); use plain labels (「换成别的模型」, not jargon).
- **Action appearance**: Actions must be recognizable; choose shape by context. Never wrap shell-free toolbars, list rows or pagination in capsules/boxes (see Design intent).
- **Wizard navigation**: Multi-step flows must allow going back (「上一步」) and keep previous choices.
- **Capabilities from data**: Choices like thinking levels must be derived from model capabilities (`resolveThinkingLevels` in `src/lib/models.ts`).
- **Floating UI layers**: Popovers, modals, drawers, toasts must use `FloatingLayer` / `Z_LAYER` (`docs/LAYERS.md`), never raw `z-*` classes (enforced by `zLayerGuard.test.ts`).

## Agent diagnostics

- Start investigation with `node scripts/diagnostics.mjs summary --instance main`
  (or the exact worktree slug / `--data-dir <isolated-directory>`). Use
  `node scripts/diagnostics.mjs instances` when selection is unclear.
- Follow returned operation filters with `node scripts/diagnostics.mjs trace
  --instance <slug> --operation <UUID>`; narrow by run/session rather than reading
  full log files or chat transcripts first. Default output is at most 8 KiB.
- Preserve observed/unknown and `contextOnly` distinctions. Missing completion
  does not prove a crash; missing logs do not prove health. Legacy lifecycle files
  are not the new writer. Never upload diagnostics automatically or touch another
  instance; native acceptance and process-isolation rules above still apply.
- Release and development users can disable new capture in General →
  Troubleshooting → Local diagnostic records. Respect that persisted choice;
  existing files remain historical evidence, not proof recording is enabled.
