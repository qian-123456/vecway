// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as ipc from "../../../lib/ipc";
import { useUi } from "../../../stores/ui";
import { NotificationsSection } from "./NotificationsSection";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it("waits for system acceptance before showing that the test was submitted", async () => {
	let complete!: () => void;
	vi.spyOn(ipc, "notifyTest").mockReturnValue(new Promise<void>((resolve) => { complete = resolve; }));
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	expect(screen.queryByText(/已在 .* 提交测试通知/)).toBeNull();
	complete();
	expect(await screen.findByText(/已在 .* 提交测试通知/)).toBeDefined();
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
	await screen.findByText(/已在 .* 提交测试通知/);
	expect(send).toHaveBeenCalledWith(null);
	expect(screen.queryByRole("button", { name: "打开系统设置" })).toBeNull();
});

it.each([
	[{ kind: "denied" }, "macOS 未允许 Vecway 发送通知"],
	[{ kind: "unbundled" }, "未以 macOS 应用包运行"],
	[{ kind: "system", detail: "System rejected the request" }, "System rejected the request"],
])("does not report a successful test when the desktop rejects it (%j)", async (error, message) => {
	vi.spyOn(ipc, "notifyTest").mockRejectedValue(error);
	render(<NotificationsSection />);
	fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
	expect((await screen.findByRole("alert")).textContent).toContain(message);
	expect(screen.queryByText(/已在 .* 提交测试通知/)).toBeNull();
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
