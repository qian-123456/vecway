// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "../../core/api";
import * as format from "../../core/lib/format";
import { nav, paths } from "../../core/nav";
import { events } from "../../core/sse";
import { useSessions } from "../../core/stores/sessions";
import { ServicesPanel, type ServiceInfo } from "./ServicesPage";
import { useRightDrawer } from "./rightDrawerStore";

const service: ServiceInfo = {
	pid: 10, port: 5173, name: "vite", cwd: "/proj", command: "vite", sessionId: "s1",
	startedByApp: true, memoryKb: null,
};
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "操作 vite" }));

async function mount(url?: string, embedded = true) {
	const api = vi.spyOn(apiModule, "api").mockResolvedValue([{ ...service, url }]);
	render(<ServicesPanel sessionId="s1" embedded={embedded} />);
	await screen.findByText("vite");
	return api;
}

describe("phone service previews", () => {
	beforeEach(() => {
		vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
		vi.spyOn(window, "open").mockReturnValue(null);
		useSessions.setState({
			byId: { s1: { id: "s1", label: "#1", title: "主会话", status: "idle", updatedAt: "", cwd: "/proj", live: true } },
		});
		useRightDrawer.setState({ sessionId: "s1", open: true, pendingMain: null });
	});

	afterEach(() => {
		cleanup();
		useRightDrawer.setState({ sessionId: null, open: false, pendingMain: null });
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it.each([
		"localhost", "LocalHost.", "web.localhost", "127.0.0.1", "127.2.3.4", "127.1", "[::1]",
		"[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.1]", "0.0.0.0", "[::]",
	])("keeps desktop address %s visible and copyable but never opens it from the row or menu", async (host) => {
		const address = `http://${host}:5173/app?path=/a#b`;
		const copy = vi.spyOn(format, "copyText").mockResolvedValue(true);
		await mount(address);
		expect(screen.getByText("电脑上运行的服务 · 1")).toBeTruthy();
		expect(screen.getByText("电脑本机地址，手机无法预览")).toBeTruthy();
		expect(screen.getByText("vite").closest("button")).toBeNull();
		fireEvent.click(screen.getByText("vite"));
		openMenu();
		expect(screen.queryByRole("button", { name: /在浏览器打开/ })).toBeNull();
		expect(screen.getByRole("button", { name: "停止服务" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "复制电脑本机地址" }));
		expect(copy).toHaveBeenCalledWith(address);
		expect(window.open).not.toHaveBeenCalled();
	});

	it.each([undefined, "", "/relative", "http://", "file:///tmp/app", "https://user:pass@example.org/app"])(
		"does not invent an endpoint for %s", async (address) => {
			await mount(address);
			expect(screen.getByText("电脑未提供有效的预览地址")).toBeTruthy();
			expect(screen.queryByText(/localhost|user:pass/)).toBeNull();
			openMenu();
			expect(screen.queryByRole("button", { name: /在浏览器打开|复制.*地址|验收请求/ })).toBeNull();
			expect(window.open).not.toHaveBeenCalled();
		},
	);

	it.each(["https://preview.example.org/p/a?q=localhost#view", "http://192.168.2.5:5173/", "http://[fd00::2]:8080/"])(
		"offers the exact supplied URL %s on both entry points without claiming reachability", async (address) => {
			await mount(address);
			expect(window.open).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole("button", { name: /尝试在手机上打开/ }));
			openMenu();
			expect(screen.getByText("尚未验证手机能否访问")).toBeTruthy();
			fireEvent.click(screen.getByRole("button", { name: /在浏览器打开/ }));
			expect(window.open).toHaveBeenCalledTimes(2);
			for (const i of [1, 2]) expect(window.open).toHaveBeenNthCalledWith(i, address, "_blank", "noopener,noreferrer");
		},
	);

	it("does not leave a stale open action after a resync", async () => {
		const api = await mount("https://preview.example.org/app");
		openMenu();
		expect(screen.getByRole("button", { name: /在浏览器打开/ })).toBeTruthy();
		api.mockResolvedValue([{ ...service, url: "http://localhost:5173" }]);
		await act(async () => events.emit("resync", { reason: "online" }));
		expect(screen.queryByRole("button", { name: /在浏览器打开/ })).toBeNull();
		expect(screen.getByRole("button", { name: "复制电脑本机地址" })).toBeTruthy();
	});

	it.each([true, false])("only stages a review request for this conversation (embedded=%s)", async (embedded) => {
		const push = vi.spyOn(nav, "push").mockImplementation(() => {});
		const api = await mount("http://localhost:5173/demo", embedded);
		openMenu();
		fireEvent.click(screen.getByRole("button", { name: /起草验收请求.*不自动发送/ }));
		expect(useRightDrawer.getState().open).toBe(false);
		const draft = useRightDrawer.getState().consumeMainAnnotation("s1");
		expect(draft?.quote).toContain("vite · http://localhost:5173/demo");
		expect(draft?.quote).toContain("/proj");
		expect(draft?.comment).toContain("截图");
		if (embedded) expect(push).not.toHaveBeenCalled();
		else expect(push).toHaveBeenCalledWith(paths.chat("s1"));
		expect(api.mock.calls.map(([method, path]) => [method, path])).toEqual([["GET", "/services?all=false"]]);
		expect(window.open).not.toHaveBeenCalled();
	});
});
