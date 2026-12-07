// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDrawerStore } from "../features/terminal/drawerStore";
import { useSideChatView } from "../features/sidechat/viewStore";
import { useFilePreview } from "../stores/filePreview";
import { useLive } from "../stores/live";
import { useSessions } from "../stores/sessions";
import { type RightTab, useUi } from "../stores/ui";
import { RightPanelHeader, _clearClosedBlankSideChatDrafts } from "./RightPanelHeader";

vi.mock("../features/terminal/terminalTarget", () => ({
	useTerminalScope: () => ({ scope: "", ready: true, error: null }),
}));

const badges: Record<RightTab, number> = {
	explorer: 0, sidechat: 0, heatmap: 0, git: 0, services: 0, terminal: 0, plan: 0, automation: 0, space: 0, ask: 0, files: 0,
};

function Header() {
	const activeTab = useUi((state) => state.rightTab);
	return <RightPanelHeader activeTab={activeTab ?? "git"} tabBadges={badges} />;
}

function openFeatureMenu() {
	fireEvent.click(screen.getByRole("button", { name: "打开新标签页" }));
	return screen.getByRole("button", { name: "新建终端" }).closest('[data-layer="popover"]') as HTMLElement;
}

describe("RightPanelHeader tab UX", () => {
	beforeEach(() => {
		vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
		localStorage.clear();
		_clearClosedBlankSideChatDrafts();
		useSideChatView.setState({ openTabs: {}, openChild: {}, usedAt: {} });
		useFilePreview.setState({ tabs: [], activePath: null });
		useLive.setState({ sessions: {} });
		useSessions.setState({ sessions: {}, workspaces: [] });
		useDrawerStore.setState({ tabs: [], activeTabId: null, activeByScope: {}, scope: "" });
		useUi.getState().selectSession("parent");
		useUi.setState({ rightOpen: true, rightTab: "git", openRightTabs: ["git"], rightMaximized: false });
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("keeps terminal instances expanded on another panel and activates the clicked instance and panel", () => {
		const first = useDrawerStore.getState().addTab("", "终端一");
		const second = useDrawerStore.getState().addTab("", "终端二");
		useUi.setState({ rightTab: "terminal", openRightTabs: ["terminal", "git"] });
		render(<Header />);
		expect(screen.getByRole("tab", { name: /终端二/ }).getAttribute("aria-selected")).toBe("true");
		fireEvent.click(screen.getByRole("tab", { name: /Git/ }));
		expect(screen.getByRole("tab", { name: /终端一/ }).getAttribute("aria-selected")).toBe("false");
		expect(screen.getByRole("tab", { name: /终端二/ }).getAttribute("aria-selected")).toBe("false");
		expect(useDrawerStore.getState().activeTabId).toBe(second);
		fireEvent.click(screen.getByRole("tab", { name: /终端一/ }));
		expect(useDrawerStore.getState().activeTabId).toBe(first);
		expect(useUi.getState().rightTab).toBe("terminal");
		expect(screen.getByRole("tab", { name: /终端一/ }).getAttribute("aria-selected")).toBe("true");
	});

	it("retains the base terminal tab when no instance has been created", () => {
		useUi.setState({ openRightTabs: ["git", "terminal"] });
		render(<Header />);
		fireEvent.click(screen.getByRole("tab", { name: /^终端/ }));
		expect(useUi.getState().rightTab).toBe("terminal");
	});

	it("puts new-instance actions first without a duplicate terminal panel entry", () => {
		render(<Header />);
		const menu = openFeatureMenu();
		const buttons = within(menu).getAllByRole("button");
		expect(buttons[0].textContent).toBe("新建终端");
		expect(buttons[1].textContent).toBe("新辅助对话");
		expect(within(menu).queryByRole("button", { name: /^终端$/ })).toBeNull();
		fireEvent.click(buttons[1]);
		expect(useSideChatView.getState().openTabs.parent).toHaveLength(1);
		expect(useUi.getState().rightTab).toBe("sidechat");
	});

	it("disables new side chat with an explanatory tooltip when there is no session", () => {
		useUi.setState({ selectedSessionId: null });
		render(<Header />);
		const button = within(openFeatureMenu()).getByRole("button", { name: "新辅助对话" }) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(button.title).toBe("请先选择一个会话，辅助对话依附于当前会话");
	});

	it("groups hidden tabs before visible tabs in overflow", () => {
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
		useUi.setState({ openRightTabs: ["git", "explorer", "services"] });
		render(<Header />);
		fireEvent.click(screen.getByRole("button", { name: "全部标签页" }));
		const hiddenSection = screen.getByText("已折叠").parentElement!;
		const visibleSection = screen.getByText("已显示").parentElement!;
		expect(hiddenSection.nextElementSibling).toBe(visibleSection);
		expect(within(hiddenSection).getByText("文件")).toBeTruthy();
		expect(within(hiddenSection).getByText("服务")).toBeTruthy();
		expect(within(hiddenSection).queryByText("Git")).toBeNull();
		expect(within(visibleSection).getByText("Git")).toBeTruthy();
	});

	it("keeps the recently active overflow tab visible when switching to a new tab", () => {
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(220);
		useUi.setState({ openRightTabs: ["git", "explorer", "services", "heatmap"] });
		render(<Header />);
		act(() => useUi.getState().setRightTab("services"));
		act(() => useUi.getState().setRightTab("heatmap"));
		expect(screen.getByRole("tab", { name: /服务/ })).toBeTruthy();
		expect(screen.getByRole("tab", { name: /Token 用量/ })).toBeTruthy();
		expect(screen.queryByRole("tab", { name: /Git/ })).toBeNull();
	});

	it("offers close and close-others on a normal tab and preserves that tab", () => {
		useUi.setState({ rightTab: "explorer", openRightTabs: ["explorer", "git", "services"] });
		render(<Header />);
		fireEvent.contextMenu(screen.getByRole("tab", { name: /Git/ }), { clientX: 20, clientY: 20 });
		const menu = screen.getByRole("button", { name: "关闭其他标签页" }).closest('[data-layer="menu"]') as HTMLElement;
		expect(within(menu).getByRole("button", { name: /^关闭标签页$/ })).toBeTruthy();
		fireEvent.click(within(menu).getByRole("button", { name: "关闭其他标签页" }));
		expect(useUi.getState().openRightTabs).toEqual(["git"]);
		expect(useUi.getState().rightTab).toBe("git");
		expect(screen.getByRole("tab", { name: /Git/ })).toBeTruthy();
	});
});
