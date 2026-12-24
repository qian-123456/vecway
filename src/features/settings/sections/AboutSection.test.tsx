// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useAppUpdate } from "../../../stores/appUpdate";
import { useOmpUpdate } from "../../../stores/ompUpdate";
import { useOmpInstall } from "../../../stores/ompInstall";
import { useOmpUpdateSessions } from "../../../stores/ompUpdateSessions";
import { useSessions } from "../../../stores/sessions";
import { AboutSection } from "./AboutSection";

vi.mock("@tauri-apps/api/app", () => ({
	getVersion: vi.fn().mockResolvedValue("0.3.1"),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
	check: vi.fn().mockResolvedValue(null),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
	openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../OmpSettingsList", () => ({
	OmpSections: () => null,
}));

vi.mock("../SectionJumpBar", () => ({
	SectionJumpBar: () => null,
}));

vi.mock("../useAppSettings", () => ({
	useAppSettings: () => ({ settings: null, save: vi.fn() }),
}));

describe("AboutSection changelog & markdown notes", () => {
	it("localizes known engine checks while preserving unknown labels", () => {
		useOmpUpdate.setState({ selfTest: {
			passed: true, criticalFailure: false, durationMs: 1,
			checks: ["version", "rpc_handshake", "extension_probe", "transcript_contract", "custom"].map((id) => ({
				id, label: `Raw ${id}`, severity: "critical" as const, passed: true,
			})),
		} });
		render(<AboutSection />);
		for (const title of ["OMP 版本", "RPC 握手", "扩展探测", "会话记录协议", "Raw custom"]) {
			expect(screen.getByText(title)).toBeTruthy();
		}
		expect(screen.queryByText("Raw version")).toBeNull();
	});
	beforeEach(() => {
		useSessions.setState({ sessions: {} });
		useOmpUpdate.setState({
			appVersion: "0.3.1",
			info: { found: true, resolvedPath: "/usr/local/bin/omp", version: "0.1.0", agentDir: "/tmp/.omp/agent", configPath: "/tmp/.omp/agent/config.yml", configExists: true },
			status: null,
			checking: false,
			updating: false,
			lastCheckedAt: null,
			error: null,
			lastOutput: null,
			updateNotes: null,
			lastUpdate: null,
			changelogEntries: [],
			changelogLoading: false,
			changelogError: null,
			preflight: null,
			preflightLoading: false,
			updateStage: null,
			selfTest: null,
			selfTestRunning: false,
			rolledBack: false,
			loadChangelog: vi.fn().mockResolvedValue(undefined),
			loadInfo: vi.fn().mockResolvedValue(undefined),
			check: vi.fn().mockResolvedValue(undefined),
			runPreflight: vi.fn().mockResolvedValue(undefined),
			runSelfTest: vi.fn().mockResolvedValue(undefined),
			runUpdate: vi.fn().mockResolvedValue(undefined),
		});
		useOmpInstall.setState({
			openAndInstall: vi.fn().mockResolvedValue(undefined),
		});
		useOmpUpdateSessions.setState({
			pendingSessionIds: [],
		});
		useAppUpdate.setState({
			appVersion: "0.3.1",
			updateInfo: null,
			lastUpdate: null,
			checking: false,
			downloading: false,
			downloadProgress: null,
			readyToRestart: false,
			restarting: false,
			cancelWait: null,
			lastCheckedAt: null,
			error: null,
			autoCheck: true,
			checkIntervalHours: 24,
			loadVersion: vi.fn().mockResolvedValue(undefined),
			markUpdateSeen: vi.fn(),
		});
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("allows cancelling a deferred restart without exposing an immediate restart", () => {
		const cancelWait = vi.fn();
		useAppUpdate.setState({ readyToRestart: true, restarting: true, cancelWait });
		render(<AboutSection />);
		expect(screen.queryByRole("button", { name: "重启应用" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "取消等待" }));
		expect(cancelWait).toHaveBeenCalledOnce();
	});

	it("renders pre-update release notes as Markdown instead of raw markdown text", () => {
		useAppUpdate.setState({
			updateInfo: {
				version: "0.3.2",
				currentVersion: "0.3.1",
				notes: "### 新特性 / Features\n- **Bold feature**: [Link](https://example.com)",
			},
		});

		const { container } = render(<AboutSection />);
		expect(screen.getByRole("heading", { name: /Features/, level: 3 })).toBeTruthy();
		expect(container.querySelector("li strong")?.textContent).toBe("Bold feature");
		expect(screen.getByRole("link", { name: "Link" }).getAttribute("href")).toBe("https://example.com");
	});

	it("shows cumulative multi-version changes for the last completed update anytime after updating", () => {
		useAppUpdate.setState({
			appVersion: "0.3.1",
			updateInfo: null,
			lastUpdate: {
				fromVersion: "0.2.0",
				toVersion: "0.3.1",
				updatedAt: Date.now() - 60_000,
			},
		});

		render(<AboutSection />);
		expect(screen.getByText("v0.2.0 → v0.3.1")).toBeTruthy();
		// Multi-version span includes intermediate versions 0.3.1, 0.3.0, 0.2.2, 0.2.1 (and excludes 0.2.0)
		expect(screen.getByRole("heading", { name: /v0\.3\.1/, level: 2 })).toBeTruthy();
		expect(screen.getByRole("heading", { name: /v0\.3\.0/, level: 2 })).toBeTruthy();
		expect(screen.getByRole("heading", { name: /v0\.2\.2/, level: 2 })).toBeTruthy();
		expect(screen.getByRole("heading", { name: /v0\.2\.1/, level: 2 })).toBeTruthy();
		expect(screen.queryByRole("heading", { name: /v0\.2\.0/, level: 2 })).toBeNull();
	});

	it("renders pending omp release notes with the current and target versions", () => {
		useOmpUpdate.setState({
			status: { current: "19.4.8", latest: "19.4.9", updateAvailable: true, output: "" },
			updateNotes: "### omp fixes\n- **Tool improvement**",
		});
		render(<AboutSection />);
		expect(screen.getByText(/更新说明.*v19\.4\.8 → v19\.4\.9/)).toBeTruthy();
		expect(screen.getByRole("heading", { name: "omp fixes" })).toBeTruthy();
		expect(screen.getByText("Tool improvement").tagName).toBe("STRONG");
	});

	it("shows the completed omp multi-version range by default and toggles recent versions", () => {
		useOmpUpdate.setState({
			lastUpdate: { fromVersion: "19.4.7", toVersion: "19.4.9", updatedAt: Date.now() - 60_000 },
			changelogEntries: [
				{ version: "19.4.9", body: "Latest omp fix" },
				{ version: "19.4.8", body: "Intermediate omp fix" },
				{ version: "19.4.7", body: "Earlier omp fix" },
			],
		});
		render(<AboutSection />);
		expect(screen.getByText("v19.4.7 → v19.4.9")).toBeTruthy();
		expect(screen.getByText("含 2 个版本")).toBeTruthy();
		expect(screen.getByText("Intermediate omp fix")).toBeTruthy();
		expect(screen.queryByText("Earlier omp fix")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "全部版本" }));
		expect(screen.getByText("Earlier omp fix")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "只看上次更新" }));
		expect(screen.queryByText("Earlier omp fix")).toBeNull();
	});

	it("loads an opened omp changelog and offers force retry after a loading error", () => {
		const load = vi.fn().mockResolvedValue(undefined);
		useOmpUpdate.setState({ loadChangelog: load });
		render(<AboutSection />);
		expect(load).not.toHaveBeenCalled();
		const toggles = screen.getAllByRole("button", { name: "查看日志" });
		fireEvent.click(toggles[toggles.length - 1]);
		expect(load).toHaveBeenCalledOnce();
		act(() => useOmpUpdate.setState({ changelogLoading: true }));
		expect(screen.getByText("正在加载更新日志")).toBeTruthy();
		act(() => useOmpUpdate.setState({ changelogLoading: false, changelogError: "offline" }));
		expect(screen.getByText("更新日志加载失败，请重试")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "重试" }));
		expect(load).toHaveBeenLastCalledWith(true);
		act(() => useOmpUpdate.setState({ changelogEntries: [{ version: "19.4.9", body: "Recovered notes" }], changelogError: null }));
		expect(screen.getByText("Recovered notes")).toBeTruthy();
	});

	it("keeps persisted last-update notes visible while lazily loading upstream history", () => {
		const load = vi.fn().mockResolvedValue(undefined);
		useOmpUpdate.setState({ loadChangelog: load, lastUpdate: {
			fromVersion: "19.4.8", toVersion: "19.4.9", updatedAt: Date.now(), notes: "### Saved omp notes\n- Offline notes",
		} });
		render(<AboutSection />);
		expect(load).toHaveBeenCalledOnce();
		expect(screen.getByRole("heading", { name: "Saved omp notes" })).toBeTruthy();
	});

	it("caps recent omp history at thirty versions", () => {
		useOmpUpdate.setState({ changelogEntries: Array.from({ length: 31 }, (_, i) => ({ version: `19.4.${31 - i}`, body: `Fix ${31 - i}` })) });
		render(<AboutSection />);
		const toggles = screen.getAllByRole("button", { name: "查看日志" });
		fireEvent.click(toggles[toggles.length - 1]);
		expect(screen.getByRole("heading", { name: "v19.4.2" })).toBeTruthy();
		expect(screen.queryByRole("heading", { name: "v19.4.1" })).toBeNull();
	});
});

describe("AboutSection two-gate OMP compatibility verification", () => {
	beforeEach(() => {
		useSessions.setState({ sessions: {} });
		useOmpUpdate.setState({
			appVersion: "0.3.1",
			info: { found: true, resolvedPath: "/usr/local/bin/omp", version: "19.4.8", agentDir: "/tmp/.omp/agent", configPath: "/tmp/.omp/agent/config.yml", configExists: true },
			status: { current: "19.4.8", latest: "19.4.9", updateAvailable: true, output: "" },
			checking: false,
			updating: false,
			lastCheckedAt: null,
			error: null,
			lastOutput: null,
			updateNotes: null,
			lastUpdate: null,
			changelogEntries: [],
			changelogLoading: false,
			changelogError: null,
			preflight: null,
			preflightLoading: false,
			updateStage: null,
			selfTest: null,
			selfTestRunning: false,
			rolledBack: false,
			loadChangelog: vi.fn().mockResolvedValue(undefined),
			loadInfo: vi.fn().mockResolvedValue(undefined),
			check: vi.fn().mockResolvedValue(undefined),
			runPreflight: vi.fn().mockResolvedValue(undefined),
			runSelfTest: vi.fn().mockResolvedValue(undefined),
			runUpdate: vi.fn().mockResolvedValue(undefined),
		});
		useOmpUpdateSessions.setState({ pendingSessionIds: [] });
		useAppUpdate.setState({
			appVersion: "0.3.1",
			updateInfo: null,
			lastUpdate: null,
			checking: false,
			downloading: false,
			downloadProgress: null,
			readyToRestart: false,
			restarting: false,
			lastCheckedAt: null,
			error: null,
			autoCheck: true,
			checkIntervalHours: 24,
			loadVersion: vi.fn().mockResolvedValue(undefined),
			markUpdateSeen: vi.fn(),
		});
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("shows Gate 1 loading message while checking GitHub source changes", () => {
		useOmpUpdate.setState({ preflightLoading: true });
		render(<AboutSection />);
		expect(screen.getByText("正在检查 GitHub 源码变更 v19.4.8 → v19.4.9")).toBeTruthy();
	});

	it("renders Gate 1 safe status with changed file count, GitHub compare link, and refresh", () => {
		const runPreflight = vi.fn().mockResolvedValue(undefined);
		useOmpUpdate.setState({
			runPreflight,
			preflight: {
				status: "safe",
				currentVersion: "19.4.8",
				targetVersion: "19.4.9",
				compareUrl: "https://github.com/can1357/oh-my-pi/compare/v19.4.8...v19.4.9",
				totalChangedFiles: 12,
				touchedAreas: [],
			},
		});
		render(<AboutSection />);
		expect(screen.getByText("未触及关键兼容模块")).toBeTruthy();
		expect(screen.getByText("共变更 12 个文件")).toBeTruthy();
		const link = screen.getByRole("link", { name: "查看 GitHub 对比" });
		expect(link.getAttribute("href")).toBe("https://github.com/can1357/oh-my-pi/compare/v19.4.8...v19.4.9");
		fireEvent.click(link);
		expect(openUrl).toHaveBeenCalledWith("https://github.com/can1357/oh-my-pi/compare/v19.4.8...v19.4.9");
		fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
		expect(runPreflight).toHaveBeenCalledWith("19.4.8", "19.4.9");
	});

	it("renders Gate 1 review status with touched areas and expandable full file paths", () => {
		useOmpUpdate.setState({
			preflight: {
				status: "review",
				currentVersion: "19.4.8",
				targetVersion: "19.4.9",
				compareUrl: "https://github.com/can1357/oh-my-pi/compare/v19.4.8...v19.4.9",
				totalChangedFiles: 28,
				touchedAreas: [
					{ area: "rpc", label: "RPC 协议", files: ["packages/coding-agent/src/modes/rpc/rpc-mode.ts", "packages/coding-agent/src/modes/rpc/rpc-types.ts"] },
					{ area: "session", label: "会话存储", files: ["packages/coding-agent/src/session/session-manager.ts"] },
				],
			},
		});
		render(<AboutSection />);
		expect(screen.getByText("涉及 2 处关键模块改动")).toBeTruthy();
		expect(screen.getByText("RPC 协议 (2)")).toBeTruthy();
		expect(screen.getByText("会话存储 (1)")).toBeTruthy();
		expect(screen.queryByText("packages/coding-agent/src/modes/rpc/rpc-mode.ts")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "展开全部 3 个文件" }));
		expect(screen.getByText("packages/coding-agent/src/modes/rpc/rpc-mode.ts")).toBeTruthy();
		expect(screen.getByText("packages/coding-agent/src/modes/rpc/rpc-types.ts")).toBeTruthy();
		expect(screen.getByText("packages/coding-agent/src/session/session-manager.ts")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "收起文件列表" }));
		expect(screen.queryByText("packages/coding-agent/src/modes/rpc/rpc-mode.ts")).toBeNull();
	});

	it("renders Gate 1 unreachable status with note clearly", () => {
		useOmpUpdate.setState({
			preflight: {
				status: "unreachable",
				currentVersion: "19.4.8",
				targetVersion: "19.4.9",
				compareUrl: "https://github.com/can1357/oh-my-pi/compare/v19.4.8...v19.4.9",
				totalChangedFiles: 0,
				touchedAreas: [],
				note: "无法连接 GitHub 源码对比，更新后仍将通过本地兼容体检并支持自动回滚",
			},
		});
		render(<AboutSection />);
		expect(screen.getByText("无法连接 GitHub 源码对比，更新后仍将通过本地兼容体检并支持自动回滚")).toBeTruthy();
	});

	it("displays Gate 2 live update stages while updating", () => {
		useOmpUpdate.setState({ updating: true, updateStage: { stage: "backing_up", detail: "Saving /usr/local/bin/omp" } });
		render(<AboutSection />);
		expect(screen.getAllByText("正在备份旧版 OMP").length).toBeGreaterThan(0);
		expect(screen.getByText("Saving /usr/local/bin/omp")).toBeTruthy();
		act(() => useOmpUpdate.setState({ updateStage: { stage: "updating" } }));
		expect(screen.getAllByText("正在更新 OMP").length).toBeGreaterThan(0);
		act(() => useOmpUpdate.setState({ updateStage: { stage: "verifying" } }));
		expect(screen.getAllByText("正在运行本地兼容体检").length).toBeGreaterThan(0);
		act(() => useOmpUpdate.setState({ updateStage: { stage: "rolling_back" } }));
		expect(screen.getAllByText("检测到关键不兼容，正在自动回滚").length).toBeGreaterThan(0);
	});

	it("triggers manual self-test and displays full checklist details", () => {
		const runSelfTest = vi.fn().mockResolvedValue(undefined);
		useOmpUpdate.setState({
			runSelfTest,
			selfTest: {
				passed: false,
				criticalFailure: true,
				version: "19.4.9",
				durationMs: 412,
				checks: [
					{ id: "version", label: "OMP 版本握手", severity: "critical", passed: true },
					{ id: "rpc", label: "RPC get_state 响应格式", severity: "critical", passed: false, detail: "missing field sessionId in response payload" },
					{ id: "ext", label: "可选扩展探针", severity: "warning", passed: false, detail: "legacy hook deprecated" },
				],
			},
		});
		render(<AboutSection />);
		fireEvent.click(screen.getByRole("button", { name: "运行兼容体检" }));
		expect(runSelfTest).toHaveBeenCalledOnce();
		expect(screen.getByText("检测到关键不兼容")).toBeTruthy();
		expect(screen.getByText("412 ms")).toBeTruthy();
		expect(screen.getByText("OMP 版本")).toBeTruthy();
		expect(screen.getByText("RPC get_state 响应格式")).toBeTruthy();
		expect(screen.getByText("missing field sessionId in response payload")).toBeTruthy();
		expect(screen.getByText("legacy hook deprecated")).toBeTruthy();
	});

	it("shows rollback banner with two-step force update confirmation", () => {
		const runUpdate = vi.fn().mockResolvedValue(undefined);
		useOmpUpdate.setState({
			rolledBack: true,
			runUpdate,
		});
		render(<AboutSection />);
		expect(screen.getByText("更新未通过兼容体检，已自动恢复旧版 OMP")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "仍要强制更新" }));
		expect(runUpdate).not.toHaveBeenCalled();
		expect(screen.getByText("强制更新将跳过关键兼容体检阻断并保留新版 OMP，确定继续？")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "取消" }));
		expect(screen.queryByRole("button", { name: "确认强制更新" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "仍要强制更新" }));
		fireEvent.click(screen.getByRole("button", { name: "确认强制更新" }));
		expect(runUpdate).toHaveBeenCalledWith(true);
	});
});
