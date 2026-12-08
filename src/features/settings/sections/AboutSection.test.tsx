// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
			loadChangelog: vi.fn().mockResolvedValue(undefined),
			loadInfo: vi.fn().mockResolvedValue(undefined),
			check: vi.fn().mockResolvedValue(undefined),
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
