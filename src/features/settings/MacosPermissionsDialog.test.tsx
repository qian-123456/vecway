// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
		permissions: [
			{ id: "accessibility", state: "granted", canPrompt: true },
			{ id: "screenRecording", state: "denied", canPrompt: true },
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
	vi.restoreAllMocks();
});

describe("MacosPermissionsDialog", () => {
	it("renders both groups, all 11 permissions, app locator strip, and status badges", async () => {
		const statusSpy = vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());

		render(<MacosPermissionsDialog onClose={() => {}} />);

		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));
		expect(screen.getByText("/Applications/Vecway.app")).toBeDefined();

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		expect(within(dialog).getByText("系统与开发")).toBeDefined();
		expect(within(dialog).getByText("个人数据与自动化")).toBeDefined();

		const accRow = dialog.querySelector('[data-permission-id="accessibility"]') as HTMLElement;
		const srRow = dialog.querySelector('[data-permission-id="screenRecording"]') as HTMLElement;
		const fdaRow = dialog.querySelector('[data-permission-id="fullDiskAccess"]') as HTMLElement;
		const lnRow = dialog.querySelector('[data-permission-id="localNetwork"]') as HTMLElement;
		const devRow = dialog.querySelector('[data-permission-id="developerTools"]') as HTMLElement;
		const remRow = dialog.querySelector('[data-permission-id="reminders"]') as HTMLElement;
		const calRow = dialog.querySelector('[data-permission-id="calendars"]') as HTMLElement;
		const autoRow = dialog.querySelector('[data-permission-id="automation"]') as HTMLElement;
		const contactsRow = dialog.querySelector('[data-permission-id="contacts"]') as HTMLElement;
		const micRow = dialog.querySelector('[data-permission-id="microphone"]') as HTMLElement;
		const filesRow = dialog.querySelector('[data-permission-id="filesAndFolders"]') as HTMLElement;

		expect(within(accRow).getByText("辅助功能")).toBeDefined();
		expect(within(accRow).getByText("已授权")).toBeDefined();

		expect(within(srRow).getByText("屏幕录制")).toBeDefined();
		expect(within(srRow).getByText("未授权")).toBeDefined();
		expect(within(srRow).getByRole("button", { name: "请求授权" })).toBeDefined();

		expect(within(fdaRow).getByText("完全磁盘访问")).toBeDefined();
		expect(within(fdaRow).getByText("未授权")).toBeDefined();

		expect(within(lnRow).getByText("本地网络")).toBeDefined();
		expect(within(lnRow).getByText("手动确认")).toBeDefined();

		expect(within(devRow).getByText("开发者工具")).toBeDefined();
		expect(within(devRow).getByText("手动确认")).toBeDefined();

		expect(within(remRow).getByText("提醒事项")).toBeDefined();
		expect(within(remRow).getByText("按需触发")).toBeDefined();
		expect(within(remRow).getByRole("button", { name: "请求授权" })).toBeDefined();

		expect(within(calRow).getByText("日历")).toBeDefined();
		expect(within(calRow).getByText("按需触发")).toBeDefined();

		expect(within(autoRow).getByText("自动化（控制其他应用）")).toBeDefined();
		expect(within(autoRow).getByText("手动确认")).toBeDefined();

		expect(within(contactsRow).getByText("通讯录")).toBeDefined();
		expect(within(contactsRow).queryByRole("button", { name: "请求授权" })).toBeNull();

		expect(within(micRow).getByText("麦克风")).toBeDefined();
		expect(within(micRow).getByText("已授权")).toBeDefined();

		expect(within(filesRow).getByText("文件和文件夹")).toBeDefined();
		expect(within(filesRow).getByText("手动确认")).toBeDefined();
	});

	it("invokes macosOpenPermissionPane and refreshes after Request Access", async () => {
		const statusSpy = vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());
		const openSpy = vi.spyOn(ipc, "macosOpenPermissionPane").mockResolvedValue({
			prompted: true,
			granted: true,
			openedSettings: false,
		});

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(screen.getByText("/Applications/Vecway.app")).toBeDefined());

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		const accRow = dialog.querySelector('[data-permission-id="accessibility"]') as HTMLElement;
		const remRow = dialog.querySelector('[data-permission-id="reminders"]') as HTMLElement;
		const autoRow = dialog.querySelector('[data-permission-id="automation"]') as HTMLElement;

		fireEvent.click(within(accRow).getByRole("button", { name: /打开设置/ }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("accessibility"));
		expect(screen.getByRole("status").textContent).toContain("已打开系统设置中的「辅助功能」");

		fireEvent.click(within(remRow).getByRole("button", { name: "请求授权" }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("reminders", true));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
		expect(screen.getByRole("status").textContent).toContain("已授予「提醒事项」权限");

		openSpy.mockResolvedValueOnce({
			prompted: true,
			granted: false,
			openedSettings: false,
		});
		fireEvent.click(within(remRow).getByRole("button", { name: "请求授权" }));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(3));
		expect(screen.getByRole("status").textContent).toContain("未授予「提醒事项」权限");

		fireEvent.click(within(autoRow).getByRole("button", { name: /打开设置/ }));
		await waitFor(() => expect(openSpy).toHaveBeenCalledWith("automation"));
	});

	it("shows restart hint when opening Screen Recording settings", async () => {
		vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());
		vi.spyOn(ipc, "macosOpenPermissionPane").mockResolvedValue({
			prompted: false,
			granted: null,
			openedSettings: true,
		});

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(screen.getByText("/Applications/Vecway.app")).toBeDefined());

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		const srRow = dialog.querySelector('[data-permission-id="screenRecording"]') as HTMLElement;
		fireEvent.click(within(srRow).getByRole("button", { name: /打开设置/ }));

		await waitFor(() =>
			expect(screen.getByRole("status").textContent).toContain("勾选后需重启 Vecway 才会生效"),
		);
	});

	it("invokes macosRevealCurrentApp when clicking Reveal in Finder", async () => {
		vi.spyOn(ipc, "macosPermissionsStatus").mockResolvedValue(makeStatus());
		const revealSpy = vi.spyOn(ipc, "macosRevealCurrentApp").mockResolvedValue(undefined);

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(screen.getByText("/Applications/Vecway.app")).toBeDefined());

		fireEvent.click(screen.getByRole("button", { name: "在访达中显示" }));
		await waitFor(() => expect(revealSpy).toHaveBeenCalledTimes(1));
	});

	it("re-checks status on Re-check button click and on window focus", async () => {
		const initial = makeStatus();
		const updated = makeStatus({
			permissions: [
				{ id: "accessibility", state: "granted", canPrompt: true },
				{ id: "screenRecording", state: "granted", canPrompt: true },
				{ id: "fullDiskAccess", state: "granted", canPrompt: false },
				{ id: "localNetwork", state: "unknown", canPrompt: false },
				{ id: "developerTools", state: "unknown", canPrompt: false },
				{ id: "reminders", state: "granted", canPrompt: false },
				{ id: "calendars", state: "notDetermined", canPrompt: true },
				{ id: "automation", state: "unknown", canPrompt: false },
				{ id: "contacts", state: "notDetermined", canPrompt: true },
				{ id: "microphone", state: "granted", canPrompt: false },
				{ id: "filesAndFolders", state: "unknown", canPrompt: false },
			],
		});

		const statusSpy = vi
			.spyOn(ipc, "macosPermissionsStatus")
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(initial)
			.mockResolvedValueOnce(updated);

		render(<MacosPermissionsDialog onClose={() => {}} />);
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(1));

		const dialog = screen.getByRole("dialog", { name: "macOS 系统权限" });
		const srRow = dialog.querySelector('[data-permission-id="screenRecording"]') as HTMLElement;
		const remRow = dialog.querySelector('[data-permission-id="reminders"]') as HTMLElement;
		expect(within(srRow).getByText("未授权")).toBeDefined();
		expect(within(remRow).getByText("按需触发")).toBeDefined();

		fireEvent.click(screen.getByRole("button", { name: "重新检测" }));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));

		fireEvent(window, new Event("focus"));
		await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(3));
		await waitFor(() => expect(within(srRow).getByText("已授权")).toBeDefined());
		expect(within(remRow).getByText("已授权")).toBeDefined();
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
