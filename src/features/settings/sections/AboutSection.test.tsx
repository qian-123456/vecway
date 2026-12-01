// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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
});
