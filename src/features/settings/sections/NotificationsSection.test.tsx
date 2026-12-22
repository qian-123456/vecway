// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as ipc from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { useUi } from "../../../stores/ui";
import { _resetSettingsStore, DEFAULT_SETTINGS, useSettings } from "../store";
import { NotificationsSection } from "./NotificationsSection";

afterEach(() => {
	cleanup();
	_resetSettingsStore();
	vi.restoreAllMocks();
});

it("waits for system acceptance before showing that the test was submitted", async () => {
	let complete!: () => void;
	vi.spyOn(ipc, "notifyTest").mockReturnValue(new Promise<void>((resolve) => { complete = resolve; }));
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	expect(screen.queryByText("测试通知已发送")).toBeNull();
	complete();
	expect(await screen.findByText("测试通知已发送")).toBeDefined();
});

it("targets the session selected at send time and offers sound settings after submission", async () => {
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("authorized");
	const send = vi.spyOn(ipc, "notifyTest").mockResolvedValue(undefined);
	const open = vi.spyOn(ipc, "notifyOpenSystemSettings").mockResolvedValue(undefined);
	render(<NotificationsSection />);
	const previous = useUi.getState().selectedSessionId;
	try {
		useUi.setState({ selectedSessionId: "session-at-send" });
		fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
		expect(send).toHaveBeenCalledWith("session-at-send");
		fireEvent.click(await screen.findByRole("button", { name: "打开系统设置" }));
		await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
	} finally {
		useUi.setState({ selectedSessionId: previous });
	}
});

it("submits without a session and omits the macOS settings shortcut on unsupported platforms", async () => {
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("unsupported");
	const send = vi.spyOn(ipc, "notifyTest").mockResolvedValue(undefined);
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	await screen.findByText("测试通知已发送");
	expect(send).toHaveBeenCalledWith(null);
	expect(screen.queryByRole("button", { name: "打开系统设置" })).toBeNull();
	expect(screen.queryByRole("slider")).toBeNull();
	expect(screen.queryByRole("button", { name: "试听" })).toBeNull();
});

it.each(["denied", "unbundled"] as const)("previews while both sound switches are off and banners are %s", async (auth) => {
	useSettings.setState({ settings: { ...DEFAULT_SETTINGS, notifySound: false, notifyAppSound: false, notifySoundVolume: 31 } });
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue(auth);
	const preview = vi.spyOn(ipc, "notifyPreviewSound").mockResolvedValue(undefined);
	const send = vi.spyOn(ipc, "notifyTest");
	render(<NotificationsSection />);
	fireEvent.click(await screen.findByRole("button", { name: "试听" }));
	expect(preview).toHaveBeenCalledWith(31);
	expect(send).not.toHaveBeenCalled();
	expect(screen.getByLabelText(/macOS 专注模式下也可能听到提示音/)).toBeDefined();
});

it("offers an actionable preview error instead of exposing playback details", async () => {
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("unbundled");
	vi.spyOn(ipc, "notifyPreviewSound").mockRejectedValue(new Error("Playback failed: OSStatus -50"));
	const showError = vi.spyOn(toast, "error").mockImplementation(() => {});
	render(<NotificationsSection />);
	fireEvent.click(await screen.findByRole("button", { name: "试听" }));
	await waitFor(() => expect(showError).toHaveBeenCalledWith("没能播放提示音，请检查 Mac 的声音输出设备后再试。"));
});

it("saves the final drag and keyboard volumes once each and previews the new volume", async () => {
	useSettings.setState({ settings: DEFAULT_SETTINGS });
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("authorized");
	const patch = vi.spyOn(ipc, "patchSettings").mockImplementation(async (change) => ({ ...DEFAULT_SETTINGS, ...change }));
	const preview = vi.spyOn(ipc, "notifyPreviewSound").mockResolvedValue(undefined);
	render(<NotificationsSection />);
	const slider = await screen.findByRole("slider", { name: "Vecway 提示音音量" });
	fireEvent.change(slider, { target: { value: "28" } });
	fireEvent.change(slider, { target: { value: "0" } });
	expect(screen.getByText("0%")).toBeDefined();
	expect(patch).not.toHaveBeenCalled();
	fireEvent.pointerUp(slider);
	fireEvent.blur(slider);
	await waitFor(() => expect(patch).toHaveBeenCalledWith({ notifySoundVolume: 0 }));
	fireEvent.change(slider, { target: { value: "100" } });
	fireEvent.keyUp(slider, { key: "End" });
	await waitFor(() => expect(patch).toHaveBeenCalledWith({ notifySoundVolume: 100 }));
	expect(patch).toHaveBeenCalledTimes(2);
	fireEvent.click(screen.getByRole("button", { name: "试听" }));
	expect(preview).toHaveBeenCalledWith(100);
});

it.each([
	{ notifySound: false, notifyAppSound: false, notifySoundVolume: 65 },
	{ notifySound: true, notifyAppSound: true, notifySoundVolume: 0 },
])("reports a silent banner when muted (%j)", async (sound) => {
	useSettings.setState({ settings: { ...DEFAULT_SETTINGS, ...sound } });
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("authorized");
	vi.spyOn(ipc, "notifyTest").mockResolvedValue(undefined);
	render(<NotificationsSection />);
	await screen.findByRole("slider");
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	expect(await screen.findByText("测试通知已静音发送")).toBeDefined();
});

it.each([
	[{ kind: "denied" }, "允许 Vecway 发送通知"],
	[{ kind: "unbundled" }, "请在已安装的 Vecway 应用中测试通知"],
	[{ kind: "system", detail: "System rejected the request" }, "System rejected the request"],
])("does not report a successful test when the desktop rejects it (%j)", async (error, message) => {
	vi.spyOn(ipc, "notifyTest").mockRejectedValue(error);
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	expect((await screen.findByRole("alert")).textContent).toContain(message);
	expect(screen.queryByText("测试通知已发送")).toBeNull();
});

it("offers an Open System Settings action when the test notification is denied", async () => {
	vi.spyOn(ipc, "notifyAuthorizationStatus").mockResolvedValue("notDetermined");
	vi.spyOn(ipc, "notifyTest").mockRejectedValue({ kind: "denied" });
	const openSpy = vi.spyOn(ipc, "notifyOpenSystemSettings").mockResolvedValue(undefined);
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	const openBtn = await screen.findByRole("button", { name: "打开系统设置" });
	fireEvent.click(openBtn);
	await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
});

it("shows a permission warning on mount when denied and clears it after regaining focus as authorized", async () => {
	const statusSpy = vi
		.spyOn(ipc, "notifyAuthorizationStatus")
		.mockResolvedValueOnce("denied")
		.mockResolvedValueOnce("authorized");
	render(<NotificationsSection />);
	expect((await screen.findByRole("alert")).textContent).toContain("macOS 当前未允许 Vecway 发送通知");
	expect(screen.getByRole("button", { name: "打开系统设置" })).toBeDefined();

	fireEvent(window, new Event("focus"));
	await waitFor(() => expect(statusSpy).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
	expect(screen.queryByRole("button", { name: "打开系统设置" })).toBeNull();
});
