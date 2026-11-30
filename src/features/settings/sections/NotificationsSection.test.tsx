// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as ipc from "../../../lib/ipc";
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
