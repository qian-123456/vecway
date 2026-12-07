// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: vi.fn() }));
vi.mock("../features/terminal/terminalTabs", () => ({ closeTerminalTab: vi.fn().mockResolvedValue(undefined) }));

import { listen } from "@tauri-apps/api/event";
import { type DrawerState, type DrawerTab, useDrawerStore } from "../features/terminal/drawerStore";
import { closeTerminalTab } from "../features/terminal/terminalTabs";
import { type UiState, useUi } from "../stores/ui";
import { claimEscape, isEscapeClaimed } from "./escapeClaim";
import { installEscapeGuard, installNativeShortcuts, resolveCloseTarget } from "./nativeShortcuts";

describe("resolveCloseTarget", () => {
	it("prefers an open layer, then the active tab, then hides", () => {
		expect(resolveCloseTarget({ layerOpen: true, rightOpen: true, rightTab: "git" })).toBe("layer");
		expect(resolveCloseTarget({ layerOpen: false, rightOpen: true, rightTab: "git" })).toBe("tab");
		expect(resolveCloseTarget({ layerOpen: false, rightOpen: false, rightTab: "git" })).toBe("hide");
		expect(resolveCloseTarget({ layerOpen: false, rightOpen: true, rightTab: null })).toBe("hide");
	});
});

describe("installEscapeGuard", () => {
	it("cancels every Esc but only claimEscape marks it as consumed", () => {
		const off = installEscapeGuard();
		const seen: { prevented: boolean; claimed: boolean }[] = [];
		const probe = (e: KeyboardEvent) => seen.push({ prevented: e.defaultPrevented, claimed: isEscapeClaimed(e) });
		const claim = (e: KeyboardEvent) => claimEscape(e);
		const fire = () =>
			document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));

		window.addEventListener("keydown", probe);
		fire();
		window.addEventListener("keydown", claim, true);
		fire();
		window.removeEventListener("keydown", claim, true);
		window.removeEventListener("keydown", probe);
		off();
		expect(seen).toEqual([
			{ prevented: true, claimed: false },
			{ prevented: true, claimed: true },
		]);
	});

	it("a claim made through a React synthetic event is visible to window listeners", () => {
		const native = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
		claimEscape({ nativeEvent: native, preventDefault: () => native.preventDefault() });
		expect(isEscapeClaimed(native)).toBe(true);
		expect(native.defaultPrevented).toBe(true);
	});
});

describe("native terminal close", () => {
	let restoreUi: UiState;
	let restoreDrawer: DrawerState;
	let uninstall: () => void;
	let now = Date.now();

	const terminal = (id: string, scope = "current", detached = false): DrawerTab => ({
		id, scope, detached, cwd: "/repo", sessionId: null, workspaceId: null,
		title: id, status: "ready", exitCode: null,
	});

	beforeEach(() => {
		restoreUi = useUi.getState();
		restoreDrawer = useDrawerStore.getState();
		vi.mocked(listen).mockClear().mockResolvedValue(() => {});
		vi.mocked(closeTerminalTab).mockClear();
		vi.spyOn(Date, "now").mockReturnValue(now += 1_000);
		useUi.setState({ centerView: "home", rightOpen: true, rightTab: "terminal" });
		useDrawerStore.setState({
			scope: "current", activeTabId: null, activeByScope: {},
			tabs: [terminal("other", "elsewhere"), terminal("detached", "current", true), terminal("first"), terminal("second")],
		});
		uninstall = installNativeShortcuts();
	});

	afterEach(() => {
		uninstall();
		vi.restoreAllMocks();
		useUi.setState(restoreUi, true);
		useDrawerStore.setState(restoreDrawer, true);
	});

	const close = () => {
		const handler = vi.mocked(listen).mock.calls.find(([name]) => name === "native:close-tab")?.[1];
		expect(handler).toBeDefined();
		handler!({ event: "native:close-tab", id: 0, payload: undefined });
	};

	it.each([
		{ active: "second", saved: "first", expected: "second" },
		{ active: "other", saved: "second", expected: "second" },
		{ active: "detached", saved: "second", expected: "second" },
		{ active: null, saved: "second", expected: "second" },
		{ active: "missing", saved: "detached", expected: "first" },
		{ active: "missing", saved: "other", expected: "first" },
	])("closes $expected when active=$active and remembered=$saved", ({ active, saved, expected }) => {
		useDrawerStore.setState({ activeTabId: active, activeByScope: { current: saved } });
		close();
		expect(closeTerminalTab).toHaveBeenCalledExactlyOnceWith(expected);
		expect(useUi.getState().rightTab).toBe("terminal");
		expect(useUi.getState().rightOpen).toBe(true);
	});

	it("closes the panel tab when only detached or out-of-scope terminals remain", () => {
		useDrawerStore.setState({
			tabs: [terminal("other", "elsewhere"), terminal("detached", "current", true)],
			activeTabId: "other", activeByScope: { current: "detached" },
		});
		const closePanel = vi.spyOn(useUi.getState(), "closeRightTab");
		close();
		expect(closeTerminalTab).not.toHaveBeenCalled();
		expect(closePanel).toHaveBeenCalledExactlyOnceWith("terminal");
	});
});
