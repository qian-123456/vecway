// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useAppUpdate } from "./appUpdate";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";

const mockGetVersion = vi.fn().mockResolvedValue("0.1.0");
vi.mock("@tauri-apps/api/app", () => ({
	getVersion: () => mockGetVersion(),
}));

const mockCheck = vi.fn();
const mockRelaunch = vi.fn();
const mockPrepare = vi.fn();
const mockRelease = vi.fn();
const mockConfirm = vi.fn();
const blocked = { blocked: true, sessionIds: ["running"] };
const safe = { blocked: false, sessionIds: [] };

vi.mock("../lib/dialogs", async (importOriginal) => ({
	...await importOriginal<Record<string, unknown>>(),
	confirmDialog: (...args: unknown[]) => mockConfirm(...args),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({
	check: () => mockCheck(),
}));

vi.mock("../lib/ipc", () => ({
	appRelaunch: () => mockRelaunch(),
	appUpdatePrepare: (relaunch: boolean) => mockPrepare(relaunch),
	appUpdateRelease: () => mockRelease(),
}));

describe("useAppUpdate store", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockPrepare.mockResolvedValue(safe);
		mockRelease.mockResolvedValue(undefined);
		mockGetVersion.mockResolvedValue("0.1.0");
		localStorage.clear();
		useAppUpdate.setState({
			appVersion: null,
			updateInfo: null,
			checking: false,
			downloading: false,
			downloadProgress: null,
			readyToRestart: false,
			restarting: false,
			cancelWait: null,
			error: null,
			updateHandle: null,
			lastUpdate: null,
		});
	});

	it("loads current application version", async () => {
		await useAppUpdate.getState().loadVersion();
		expect(useAppUpdate.getState().appVersion).toBe("0.1.0");
	});

	it("checks for updates and sets updateInfo when available", async () => {
		const mockUpdate = {
			version: "0.2.0",
			currentVersion: "0.1.0",
			date: "2026-10-25",
			body: "Bug fixes and improvements",
			downloadAndInstall: vi.fn(),
			close: vi.fn(),
		};
		mockCheck.mockResolvedValueOnce(mockUpdate);

		await useAppUpdate.getState().check(true);

		const state = useAppUpdate.getState();
		expect(state.checking).toBe(false);
		expect(state.updateInfo?.version).toBe("0.2.0");
		expect(state.updateInfo?.notes).toBe("Bug fixes and improvements");
		expect(state.updateHandle).toBe(mockUpdate);
		expect(state.error).toBeNull();
	});

	it("handles check when no update is found", async () => {
		mockCheck.mockResolvedValueOnce(null);

		await useAppUpdate.getState().check(true);

		const state = useAppUpdate.getState();
		expect(state.checking).toBe(false);
		expect(state.updateInfo).toBeNull();
		expect(state.updateHandle).toBeNull();
	});

	it("handles check error gracefully", async () => {
		mockCheck.mockRejectedValueOnce(new Error("Network connection failed"));

		await useAppUpdate.getState().check(true);

		const state = useAppUpdate.getState();
		expect(state.checking).toBe(false);
		expect(state.error).toContain("Network connection failed");
	});

	it("downloads and installs update with progress tracking", async () => {
		const mockUpdate = {
			version: "0.2.0",
			currentVersion: "0.1.0",
			downloadAndInstall: vi.fn().mockImplementation(async (cb: (event: DownloadEvent) => void) => {
				cb({ event: "Started", data: { contentLength: 1000 } });
				cb({ event: "Progress", data: { chunkLength: 500 } });
				cb({ event: "Finished" });
			}),
			close: vi.fn(),
		};

		useAppUpdate.setState({
			updateHandle: mockUpdate as unknown as Update,
			updateInfo: { version: "0.2.0", currentVersion: "0.1.0" },
		});
		await useAppUpdate.getState().downloadAndInstall();

		const state = useAppUpdate.getState();
		expect(state.downloading).toBe(false);
		expect(state.readyToRestart).toBe(true);
		expect(state.downloadProgress?.percent).toBe(100);
	});

	it("asks before installation and leaves the update available when declined", async () => {
		const downloadAndInstall = vi.fn();
		useAppUpdate.setState({ updateHandle: { downloadAndInstall } as unknown as Update });
		mockPrepare.mockResolvedValueOnce(blocked);
		mockConfirm.mockResolvedValueOnce(false);
		await useAppUpdate.getState().downloadAndInstall();
		expect(mockConfirm).toHaveBeenCalledOnce();
		expect(downloadAndInstall).not.toHaveBeenCalled();
		expect(mockRelease).not.toHaveBeenCalled();
		expect(useAppUpdate.getState().downloading).toBe(false);
	});

	it("installs only when safe, then independently checks for tasks added before restart", async () => {
		const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
		useAppUpdate.setState({ updateHandle: { downloadAndInstall } as unknown as Update });
		mockPrepare.mockResolvedValueOnce(blocked).mockResolvedValueOnce({ blocked: false, sessionIds: ["survivor"] });
		mockConfirm.mockResolvedValueOnce(true);
		await useAppUpdate.getState().downloadAndInstall();
		expect(downloadAndInstall).toHaveBeenCalledOnce();
		expect(mockRelease).toHaveBeenCalledOnce();
		expect(mockRelaunch).not.toHaveBeenCalled();
		mockPrepare.mockResolvedValueOnce(blocked);
		mockConfirm.mockResolvedValueOnce(false);
		await useAppUpdate.getState().relaunchApp();
		expect(mockPrepare.mock.calls).toEqual([[false], [false], [true]]);
		expect(mockRelaunch).not.toHaveBeenCalled();
		expect(useAppUpdate.getState().readyToRestart).toBe(true);
	});

	it("releases a restart gate acquired concurrently with cancellation", async () => {
		useAppUpdate.setState({ readyToRestart: true });
		mockPrepare.mockResolvedValueOnce(blocked).mockImplementationOnce(async () => {
			useAppUpdate.getState().cancelWait?.();
			return safe;
		});
		mockConfirm.mockResolvedValueOnce(true);
		await useAppUpdate.getState().relaunchApp();
		expect(mockRelaunch).not.toHaveBeenCalled();
		expect(mockRelease).toHaveBeenCalledOnce();
		expect(useAppUpdate.getState()).toMatchObject({ cancelWait: null, restarting: false, readyToRestart: true });
	});

	it("does not offer another install if the task gate fails to release after success", async () => {
		const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
		useAppUpdate.setState({ updateHandle: { downloadAndInstall } as unknown as Update });
		mockRelease.mockRejectedValueOnce(new Error("Failed to release gate"));
		await useAppUpdate.getState().downloadAndInstall();
		await useAppUpdate.getState().downloadAndInstall();
		expect(downloadAndInstall).toHaveBeenCalledOnce();
		expect(useAppUpdate.getState()).toMatchObject({ readyToRestart: true, downloading: false, error: "Failed to release gate" });
	});

	it("fails closed when the task check is unavailable", async () => {
		const downloadAndInstall = vi.fn();
		useAppUpdate.setState({ updateHandle: { downloadAndInstall } as unknown as Update });
		mockPrepare.mockRejectedValueOnce(new Error("Task status unavailable"));
		await useAppUpdate.getState().downloadAndInstall();
		expect(downloadAndInstall).not.toHaveBeenCalled();
		expect(useAppUpdate.getState().error).toContain("Task status unavailable");
	});

	it("keeps installation exclusive after download finishes until install succeeds", async () => {
		// The project's ES2021 library target does not expose Promise.withResolvers.
		let finishInstall!: () => void;
		const installed = new Promise<void>((resolve) => { finishInstall = resolve; });
		const downloadAndInstall = vi.fn((cb: (event: DownloadEvent) => void) => {
			cb({ event: "Started", data: { contentLength: 1000 } });
			cb({ event: "Finished" });
			return installed;
		});
		const close = vi.fn();
		const update = { downloadAndInstall, close } as unknown as Update;
		useAppUpdate.setState({ updateHandle: update });

		const installing = useAppUpdate.getState().downloadAndInstall();
		await vi.waitFor(() => expect(downloadAndInstall).toHaveBeenCalledOnce());
		expect(useAppUpdate.getState().downloadProgress?.percent).toBe(100);
		expect(useAppUpdate.getState().readyToRestart).toBe(false);
		expect(useAppUpdate.getState().downloading).toBe(true);
		await useAppUpdate.getState().relaunchApp();
		await useAppUpdate.getState().check(true);
		await useAppUpdate.getState().dismissUpdate();
		await useAppUpdate.getState().downloadAndInstall();
		expect(mockRelaunch).not.toHaveBeenCalled();
		expect(mockCheck).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
		expect(downloadAndInstall).toHaveBeenCalledTimes(1);
		expect(useAppUpdate.getState().updateHandle).toBe(update);

		finishInstall();
		await installing;
		expect(useAppUpdate.getState().readyToRestart).toBe(true);
		expect(useAppUpdate.getState().downloading).toBe(false);
		await useAppUpdate.getState().check(true);
		await useAppUpdate.getState().dismissUpdate();
		await useAppUpdate.getState().downloadAndInstall();
		expect(mockCheck).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
		expect(downloadAndInstall).toHaveBeenCalledTimes(1);
		expect(useAppUpdate.getState().readyToRestart).toBe(true);
	});

	it("does not offer restart when verification or installation fails after download", async () => {
		const downloadAndInstall = vi.fn(async (cb: (event: DownloadEvent) => void) => {
			cb({ event: "Finished" });
			throw new Error("Update signature verification failed");
		});
		useAppUpdate.setState({ updateHandle: { downloadAndInstall } as unknown as Update });

		await useAppUpdate.getState().downloadAndInstall();
		expect(useAppUpdate.getState().readyToRestart).toBe(false);
		expect(useAppUpdate.getState().downloading).toBe(false);
		expect(useAppUpdate.getState().error).toContain("signature verification failed");
		await useAppUpdate.getState().relaunchApp();
		expect(mockRelaunch).not.toHaveBeenCalled();
	});

	it("dismisses update and closes update resource handle", async () => {
		const mockClose = vi.fn().mockResolvedValue(undefined);
		useAppUpdate.setState({
			updateHandle: { close: mockClose } as unknown as Update,
			updateInfo: { version: "0.2.0", currentVersion: "0.1.0" },
		});
		await useAppUpdate.getState().dismissUpdate();

		expect(mockClose).toHaveBeenCalled();
		expect(useAppUpdate.getState().updateInfo).toBeNull();
		expect(useAppUpdate.getState().updateHandle).toBeNull();
	});

	it("allows only one restart request and permits retry after a restart failure", async () => {
		// The project's ES2021 library target does not expose Promise.withResolvers.
		let failRestart!: (error: Error) => void;
		mockRelaunch.mockImplementationOnce(() => new Promise<void>((_, reject) => {
			failRestart = reject;
		}));
		await useAppUpdate.getState().relaunchApp();
		expect(mockRelaunch).not.toHaveBeenCalled();
		useAppUpdate.setState({ readyToRestart: true });

		const restarting = useAppUpdate.getState().relaunchApp();
		await useAppUpdate.getState().relaunchApp();
		await vi.waitFor(() => expect(mockRelaunch).toHaveBeenCalledOnce());
		expect(useAppUpdate.getState().restarting).toBe(true);
		failRestart(new Error("Unable to relaunch"));
		await restarting;
		expect(mockRelease).toHaveBeenCalledOnce();
		expect(useAppUpdate.getState().restarting).toBe(false);
		expect(useAppUpdate.getState().readyToRestart).toBe(true);
		mockRelaunch.mockResolvedValueOnce(undefined);
		await useAppUpdate.getState().relaunchApp();
		expect(mockRelaunch).toHaveBeenCalledTimes(2);
	});

	it("updates autoCheck preference and interval hours", () => {
		useAppUpdate.getState().setAutoCheck(false);
		expect(useAppUpdate.getState().autoCheck).toBe(false);
		useAppUpdate.getState().setAutoCheck(true);
		expect(useAppUpdate.getState().autoCheck).toBe(true);

		useAppUpdate.getState().setCheckIntervalHours(12);
		expect(useAppUpdate.getState().checkIntervalHours).toBe(12);

		// clamps within [1, 720]; <= 0 falls back to 24 (same as normalizeHours)
		useAppUpdate.getState().setCheckIntervalHours(0);
		expect(useAppUpdate.getState().checkIntervalHours).toBe(24);
		useAppUpdate.getState().setCheckIntervalHours(1000);
		expect(useAppUpdate.getState().checkIntervalHours).toBe(720);
	});

	it("records lastSeenVersion when markUpdateSeen is called", () => {
		useAppUpdate.setState({
			updateInfo: { version: "0.2.0", currentVersion: "0.1.0" },
			lastSeenVersion: null,
		});
		useAppUpdate.getState().markUpdateSeen();
		expect(useAppUpdate.getState().lastSeenVersion).toBe("0.2.0");
	});

	it("records cumulative version transition on upgrade and preserves it across restarts", async () => {
		mockGetVersion.mockResolvedValueOnce("0.2.0");
		await useAppUpdate.getState().loadVersion();
		expect(useAppUpdate.getState().lastUpdate).toBeNull();

		// User jumps from 0.2.0 directly to 0.3.1 (skipping 0.2.1, 0.2.2, 0.3.0)
		mockGetVersion.mockResolvedValueOnce("0.3.1");
		await useAppUpdate.getState().loadVersion();
		expect(useAppUpdate.getState().lastUpdate?.fromVersion).toBe("0.2.0");
		expect(useAppUpdate.getState().lastUpdate?.toVersion).toBe("0.3.1");

		// Subsequent relaunch on 0.3.1 keeps the last-update record intact
		mockGetVersion.mockResolvedValueOnce("0.3.1");
		await useAppUpdate.getState().loadVersion();
		expect(useAppUpdate.getState().lastUpdate?.fromVersion).toBe("0.2.0");
		expect(useAppUpdate.getState().lastUpdate?.toVersion).toBe("0.3.1");
	});

	it("enriches pre-update notes with remote CHANGELOG range when available", async () => {
		const remoteMd = [
			"## [v0.3.2] - 2026-12-05",
			"- Change in 0.3.2",
			"",
			"## [v0.3.1] - 2026-12-01",
			"- Change in 0.3.1",
			"",
			"## [v0.3.0] - 2026-11-25",
			"- Baseline 0.3.0",
		].join("\n");
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({
				ok: true,
				text: async () => remoteMd,
			}),
		);
		mockGetVersion.mockResolvedValue("0.3.0");
		mockCheck.mockResolvedValueOnce({
			version: "0.3.2",
			currentVersion: "0.3.0",
			date: "2026-12-05",
			body: "Single release note",
			downloadAndInstall: vi.fn(),
			close: vi.fn(),
		});

		await useAppUpdate.getState().check(true);
		// Let async remote CHANGELOG enrichment settle
		await Promise.resolve();
		await Promise.resolve();

		const notes = useAppUpdate.getState().updateInfo?.notes ?? "";
		expect(notes).toContain("v0.3.2");
		expect(notes).toContain("v0.3.1");
		expect(notes).not.toContain("v0.3.0");
	});
});
