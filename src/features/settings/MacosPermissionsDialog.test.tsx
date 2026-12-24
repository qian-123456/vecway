// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ipc from "../../lib/ipc";
import type { MacosPermissionsStatus } from "../../lib/ipc";
import { useLanguageStore } from "../../stores/language";
import { findMatchingField } from "./fieldRegistry";
import { MacosPermissionsDialog } from "./MacosPermissionsDialog";

function makeStatus(
	overrides?: Partial<MacosPermissionsStatus>,
): MacosPermissionsStatus {
	return {
		supported: true,
		appPath: "/Applications/Vecway.app",
		appName: "Vecway",
		isBundled: true,
		permissions: [
			{ id: "accessibility", state: "granted", canPrompt: false },
			{ id: "screenRecording", state: "denied", canPrompt: false },
			{ id: "fullDiskAccess", state: "denied", canPrompt: false },
			{ id: "localNetwork", state: "unknown", canPrompt: false },
			{ id: "developerTools", state: "unknown", canPrompt: false },
			{ id: "reminders", state: "notDetermined", canPrompt: true },
			{ id: "calendars", state: "notDetermined", canPrompt: true },
			{ id: "automation", state: "unknown", canPrompt: false },
			{ id: "contacts", state: "notDetermined", canPrompt: false },
			{ id: "microphone", state: "granted", canPrompt: false },
			{ id: "filesAndFolders", state: "unknown", canPrompt: false },
		],
		...overrides,
	};
}

beforeEach(() => {
	window.localStorage.clear();
	useLanguageStore.setState({ locale: "zh-CN" });
});

afterEach(() => {
	cleanup();
	document.body.innerHTML = "";
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("MacosPermissionsDialog", () => {
	it("renders all 11 permissions uncollapsed with a single action per row and hides dev notice for bundled apps", async () => {
		const statusSpy = vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());

		render(<MacosPermissionsDialog onClose={() => {}} />);

		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		expect(within(dialog).getByText("核心系统权限")).toBeDefined();
		expect(within(dialog).getByText("个人数据与扩展权限")).toBeDefined();
		expect(within(dialog).getByText("核心权限已开启 1 / 3")).toBeDefined();
		expect(within(dialog).queryByTestId("dev-unbundled-notice")).toBeNull();

		const accRow = dialog.querySelector('[data-permission-id="accessibility"]') as HTMLElement;
		const srRow = dialog.querySelector('[data-permission-id="screenRecording"]') as HTMLElement;
		const fdaRow = dialog.querySelector('[data-permission-id="fullDiskAccess"]') as HTMLElement;
		const remRow = dialog.querySelector('[data-permission-id="reminders"]') as HTMLElement;
		const calRow = dialog.querySelector('[data-permission-id="calendars"]') as HTMLElement;
		const contactsRow = dialog.querySelector('[data-permission-id="contacts"]') as HTMLElement;
		const micRow = dialog.querySelector('[data-permission-id="microphone"]') as HTMLElement;
		const autoRow = dialog.querySelector('[data-permission-id="automation"]') as HTMLElement;
		const filesRow = dialog.querySelector('[data-permission-id="filesAndFolders"]') as HTMLElement;
		const lnRow = dialog.querySelector('[data-permission-id="localNetwork"]') as HTMLElement;
		const devRow = dialog.querySelector('[data-permission-id="developerTools"]') as HTMLElement;

		// Core permissions: granted shows quiet View Settings, denied shows single Set Up button
		expect(within(accRow).getByText("辅助功能")).toBeDefined();
		expect(within(accRow).getByText("已开启")).toBeDefined();
		expect(within(accRow).getAllByRole("button")).toHaveLength(1);

		expect(within(srRow).getByText("屏幕录制")).toBeDefined();
		expect(within(srRow).getByText("未开启")).toBeDefined();
		expect(within(srRow).getAllByRole("button")).toHaveLength(1);
		expect(within(srRow).getByRole("button", { name: /去开启/ })).toBeDefined();

		expect(within(fdaRow).getByText("完全磁盘访问")).toBeDefined();
		expect(within(fdaRow).getByText("未开启")).toBeDefined();
		expect(within(fdaRow).getAllByRole("button")).toHaveLength(1);

		// Personal data & additional permissions: directly visible without collapsing
		expect(within(remRow).getByText("提醒事项")).toBeDefined();
		expect(within(remRow).getByRole("button", { name: /一键开启/ })).toBeDefined();
		expect(within(remRow).getAllByRole("button")).toHaveLength(1);

		expect(within(calRow).getByText("日历")).toBeDefined();
		expect(within(calRow).getByRole("button", { name: /一键开启/ })).toBeDefined();

		expect(within(contactsRow).getByText("通讯录")).toBeDefined();
		expect(within(contactsRow).getByRole("button", { name: /去开启/ })).toBeDefined();

		expect(within(micRow).getByText("麦克风")).toBeDefined();
		expect(within(micRow).getByText("已开启")).toBeDefined();

		expect(within(autoRow).getByText("自动化（控制其他应用）")).toBeDefined();
		expect(within(autoRow).getByText("系统设置")).toBeDefined();

		expect(within(filesRow).getByText("文件和文件夹")).toBeDefined();
		expect(within(lnRow).getByText("本地网络")).toBeDefined();
		expect(within(devRow).getByText("开发者工具")).toBeDefined();
	});

	it("shows dev-only notice exclusively for unpackaged dev binaries", async () => {
		vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(
			makeStatus({
				isBundled: false,
				appPath: "/Users/dev/Vecway/src-tauri/target/debug/vecway",
			}),
		);

		render(<MacosPermissionsDialog onClose={() => {}} />);

		await waitFor(() =>
			expect(screen.getByTestId("dev-unbundled-notice").textContent).toContain("本地开发版"),
		);
	});

	it("guides core permissions step by step with back/next, Finder locate, and restart relaunch", async () => {
		vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());
		const openSpy = vi.spyOn(ipc, "macosOpenPermissionPane").mockResolvedValue({
			prompted: false,
			granted: null,
			openedSettings: true,
		});
		const revealSpy = vi.spyOn(ipc, "macosRevealCurrentApp").mockResolvedValue(undefined);
		vi.spyOn(ipc, "appUpdatePrepare").mockResolvedValue({ blocked: false, sessionIds: [] });
		const relaunchSpy = vi.spyOn(ipc, "appRelaunch").mockResolvedValue(undefined);

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(screen.getByRole("button", { name: "引导开启" })).toBeDefined());

		fireEvent.click(screen.getByRole("button", { name: "引导开启" }));

		// Starts at first ungranted core permission (screenRecording)
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("screenRecording"));
		const srGuide = document.querySelector('[data-permission-guide="screenRecording"]') as HTMLElement;
		expect(srGuide).toBeDefined();
		expect(within(srGuide).getByText("开关已是蓝色，但这里仍显示未开启？")).toBeDefined();

		// Locate in Finder inside guide card works
		fireEvent.click(within(srGuide).getByRole("button", { name: "在访达中定位应用" }));
		await waitFor(() => expect(revealSpy).toHaveBeenCalledTimes(1));

		// Navigate next to fullDiskAccess and back to screenRecording
		fireEvent.click(within(srGuide).getByRole("button", { name: "下一项" }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("fullDiskAccess"));
		const fdaGuide = document.querySelector('[data-permission-guide="fullDiskAccess"]') as HTMLElement;
		expect(fdaGuide).toBeDefined();

		fireEvent.click(within(fdaGuide).getByRole("button", { name: "上一步" }));
		await waitFor(() => expect(document.querySelector('[data-permission-guide="screenRecording"]')).not.toBeNull());

		// Mark Screen Recording enabled & advance to Full Disk Access, surfacing pending restart banner
		const srGuideAgain = document.querySelector('[data-permission-guide="screenRecording"]') as HTMLElement;
		fireEvent.click(within(srGuideAgain).getByRole("button", { name: "我已打开，继续下一项" }));
		await waitFor(() =>
			expect(document.querySelector('[data-permission-guide="fullDiskAccess"]')).not.toBeNull(),
		);
		const restartBanner = screen.getByTestId("pending-restart-banner");
		expect(restartBanner.textContent).toContain("重启 Vecway");

		fireEvent.click(within(restartBanner).getByRole("button", { name: "立即重启 Vecway" }));
		await waitFor(() => expect(relaunchSpy).toHaveBeenCalledTimes(1));
	});

	it("polls automatically while a guide card is open and advances when granted", async () => {
		vi.useFakeTimers();
		const initial = makeStatus({
			permissions: [
				{ id: "accessibility", state: "denied", canPrompt: false },
				{ id: "screenRecording", state: "denied", canPrompt: false },
				{ id: "fullDiskAccess", state: "granted", canPrompt: false },
				{ id: "localNetwork", state: "unknown", canPrompt: false },
				{ id: "developerTools", state: "unknown", canPrompt: false },
				{ id: "reminders", state: "notDetermined", canPrompt: true },
				{ id: "calendars", state: "notDetermined", canPrompt: true },
				{ id: "automation", state: "unknown", canPrompt: false },
				{ id: "contacts", state: "notDetermined", canPrompt: true },
				{ id: "microphone", state: "granted", canPrompt: false },
				{ id: "filesAndFolders", state: "unknown", canPrompt: false },
			],
		});
		const afterAccGranted = makeStatus({
			permissions: initial.permissions.map((p) =>
				p.id === "accessibility" ? { ...p, state: "granted" } : p,
			),
		});

		const statusSpy = vi
			.spyOn(ipc, "macosPermissionsStatus")
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(afterAccGranted);
		const openSpy = vi.spyOn(ipc, "macosOpenPermissionPane").mockResolvedValue({
			prompted: false,
			granted: null,
			openedSettings: true,
		});

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await act(async () => {
			await Promise.resolve();
		});
		expect(statusSpy).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: "引导开启" }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(openSpy).toHaveBeenCalledWith("accessibility");
		expect(document.querySelector('[data-permission-guide="accessibility"]')).not.toBeNull();

		// Advance 1.2s for live poll — accessibility flips granted and advances to screenRecording
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1250);
		});

		expect(statusSpy).toHaveBeenCalledTimes(2);
		expect(document.querySelector('[data-permission-guide="screenRecording"]')).not.toBeNull();
		expect(openSpy).toHaveBeenCalledWith("screenRecording");
		expect(screen.getByRole("status").textContent).toContain("「辅助功能」已开启");
	});

	it("handles one-click native allow for Reminders and falls back to guide card on deny", async () => {
		const statusSpy = vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());
		const openSpy = vi
			.spyOn(ipc, "macosOpenPermissionPane")
			.mockResolvedValueOnce({
				prompted: true,
				granted: true,
				openedSettings: false,
			})
			.mockResolvedValueOnce({
				prompted: true,
				granted: false,
				openedSettings: false,
			});

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		const remRow = dialog.querySelector('[data-permission-id="reminders"]') as HTMLElement;
		const calRow = dialog.querySelector('[data-permission-id="calendars"]') as HTMLElement;

		fireEvent.click(within(remRow).getByRole("button", { name: /一键开启/ }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("reminders", true));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
		expect(screen.getByRole("status").textContent).toContain("「提醒事项」已开启");

		// Denied prompt expands guide card directly under the row
		fireEvent.click(within(calRow).getByRole("button", { name: /一键开启/ }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("calendars", true));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(3));
		expect(screen.getByRole("status").textContent).toContain("未授予「日历」权限");
		expect(document.querySelector('[data-permission-guide="calendars"]')).not.toBeNull();
	});

	it("opens tailored inline guide cards for Automation and Local Network and supports footer actions", async () => {
		const initial = makeStatus();
		const updated = makeStatus({
			permissions: initial.permissions.map((p) =>
				p.id === "screenRecording" || p.id === "fullDiskAccess" ? { ...p, state: "granted" } : p,
			),
		});
		const statusSpy = vi
			.spyOn(ipc, "macosPermissionsStatus")
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(updated);
		const openSpy = vi.spyOn(ipc, "macosOpenPermissionPane").mockResolvedValue({
			prompted: false,
			granted: null,
			openedSettings: true,
		});
		const revealSpy = vi.spyOn(ipc, "macosRevealCurrentApp").mockResolvedValue(undefined);

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		const autoRow = dialog.querySelector('[data-permission-id="automation"]') as HTMLElement;
		fireEvent.click(within(autoRow).getByRole("button", { name: /去设置/ }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("automation"));
		const autoGuide = document.querySelector('[data-permission-guide="automation"]') as HTMLElement;
		expect(autoGuide.textContent).toContain("展开「Vecway」");

		// Footer Reveal in Finder and Re-check + window focus
		fireEvent.click(screen.getByRole("button", { name: "在访达中定位应用" }));
		await waitFor(() => expect(revealSpy).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByRole("button", { name: "重新检测" }));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));

		fireEvent(window, new Event("focus"));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(3));
		await waitFor(() => expect(screen.getByText("3 项核心权限已全部就绪")).toBeDefined());
	});

	it.each([
		"系统权限",
		"辅助功能",
		"accessibility",
		"screen recording",
		"提醒事项",
		"reminders",
		"日历",
		"自动化权限",
		"备忘录",
		"通讯录",
		"验收",
	])(
		"registers %s search keywords in General fieldRegistry",
		(query) => {
			expect(findMatchingField("general", query)).toMatchObject({
				id: "macosPermissions",
				sectionId: "general",
			});
		},
	);
});
