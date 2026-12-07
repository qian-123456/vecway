// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectPicker, type ProjectPickerItem } from "./ProjectPicker";
import { PROJECT_PICKER_SORT_STORAGE_KEY } from "../lib/projectSort";
import { RoleScopeBar, useRoleScope } from "../features/settings/modelRoleScope";
import { McpScopePicker, type PickerProject } from "../features/settings/McpScopePicker";
import { SessionSearchFiltersPopover } from "../features/sessions/search/SessionSearchFiltersPopover";
import { DEFAULT_SEARCH_FILTERS } from "../features/sessions/search/searchModel";
import { useSessions } from "../stores/sessions";
import { RulesCard } from "../features/settings/modelTemplates/RulesCard";
import { useUi } from "../stores/ui";

globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
	localStorage.clear();
	useUi.setState({ selectedSessionId: null, lastSessionId: null });
	useSessions.setState({ sessions: {}, workspaces: [] });
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	document.body.innerHTML = "";
});

const PROJECTS: ProjectPickerItem[] = [
	{ value: "/repo/zeta", name: "Zeta", path: "/repo/zeta", activityMs: 100, isCurrent: true },
	{ value: "/repo/alpha", name: "Alpha", path: "/repo/alpha", activityMs: 200 },
	{ value: "/repo/beta", name: "Beta", path: "/repo/beta", activityMs: 500 },
];

describe("ProjectPicker", () => {
	it("renders selected label, sorts by recent by default with current pinned first, and persists sort mode", () => {
		const onChange = vi.fn();
		render(
			<ProjectPicker
				aria-label="选择项目"
				value="/repo/zeta"
				onChange={onChange}
				pinnedTop={[{ value: "global", label: "全局" }]}
				projects={PROJECTS}
				pinnedBottom={[{ value: "__custom", label: "自定义路径…" }]}
			/>,
		);

		const trigger = screen.getByRole("combobox", { name: "选择项目" });
		expect(trigger.textContent).toContain("Zeta");
		expect(screen.queryByRole("listbox")).toBeNull();

		fireEvent.click(trigger);

		const listbox = screen.getByRole("listbox", { name: "选择项目" });
		const opts = within(listbox).getAllByRole("option");
		// Order: pinnedTop (全局), current (Zeta with 当前 badge), recent desc (Beta 500, Alpha 200), pinnedBottom (自定义路径…)
		expect(opts.map((o) => o.textContent)).toEqual([
			expect.stringContaining("全局"),
			expect.stringContaining("Zeta"),
			expect.stringContaining("Beta"),
			expect.stringContaining("Alpha"),
			expect.stringContaining("自定义路径…"),
		]);
		expect(opts[1].textContent).toContain("当前");

		// Switch sort mode to 名称 -> persisted to localStorage, current stays pinned first among projects
		const nameBtn = screen.getByRole("button", { name: "名称" });
		fireEvent.click(nameBtn);
		expect(localStorage.getItem(PROJECT_PICKER_SORT_STORAGE_KEY)).toBe("name");

		const reordered = within(listbox).getAllByRole("option");
		expect(reordered.map((o) => o.textContent)).toEqual([
			expect.stringContaining("全局"),
			expect.stringContaining("Zeta"),
			expect.stringContaining("Alpha"),
			expect.stringContaining("Beta"),
			expect.stringContaining("自定义路径…"),
		]);

		fireEvent.click(reordered[2]);
		expect(onChange).toHaveBeenCalledWith("/repo/alpha");
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("filters case-insensitively by name and path, and shows empty state when nothing matches", () => {
		render(
			<ProjectPicker
				aria-label="选择项目"
				value="/repo/alpha"
				onChange={vi.fn()}
				pinnedTop={[{ value: "all", label: "全部项目" }]}
				projects={PROJECTS}
			/>,
		);

		fireEvent.click(screen.getByRole("combobox", { name: "选择项目" }));
		const search = screen.getByRole("textbox", { name: "搜索项目" }) as HTMLInputElement;
		expect(document.activeElement).toBe(search);

		// Filter by path segment (case-insensitive)
		fireEvent.change(search, { target: { value: "BETA" } });
		const opts = screen.getAllByRole("option");
		expect(opts).toHaveLength(1);
		expect(opts[0].textContent).toContain("Beta");

		// No match -> empty state
		fireEvent.change(search, { target: { value: "nonexistent-xyz" } });
		expect(screen.queryAllByRole("option")).toHaveLength(0);
		expect(screen.getByText("没有匹配的项目")).toBeTruthy();

		// First Escape clears search query while keeping menu open
		fireEvent.keyDown(search, { key: "Escape" });
		expect(search.value).toBe("");
		expect(screen.getByRole("listbox")).toBeTruthy();

		// Second Escape (when query is empty) closes menu and restores focus to trigger
		fireEvent.keyDown(search, { key: "Escape" });
		expect(screen.queryByRole("listbox")).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "选择项目" }));
	});

	it("supports keyboard navigation (ArrowDown/ArrowUp/Enter) with IME guard and disabled state", () => {
		const onChange = vi.fn();
		const { rerender } = render(
			<ProjectPicker
				aria-label="选择项目"
				value="/repo/zeta"
				onChange={onChange}
				projects={PROJECTS}
			/>,
		);

		const trigger = screen.getByRole("combobox", { name: "选择项目" });
		trigger.focus();
		fireEvent.keyDown(trigger, { key: "ArrowDown" });
		const search = screen.getByRole("textbox", { name: "搜索项目" });

		// Move from Zeta (index 0) -> Beta (index 1)
		fireEvent.keyDown(search, { key: "ArrowDown" });
		// IME composing Enter must not commit
		fireEvent.keyDown(search, { key: "Enter", isComposing: true });
		expect(onChange).not.toHaveBeenCalled();

		fireEvent.keyDown(search, { key: "Enter" });
		expect(onChange).toHaveBeenCalledWith("/repo/beta");
		expect(screen.queryByRole("listbox")).toBeNull();

		// Disabled trigger cannot open menu
		rerender(
			<ProjectPicker
				aria-label="选择项目"
				value="/repo/beta"
				disabled
				onChange={onChange}
				projects={PROJECTS}
			/>,
		);
		fireEvent.click(screen.getByRole("combobox", { name: "选择项目" }));
		expect(screen.queryByRole("listbox")).toBeNull();
	});
});

describe("Upgraded call site integration", () => {
	it("RoleScopeBar excludes global workspaces from the project dropdown", () => {
		function RoleScopeHarness() {
			const roleScope = useRoleScope();
			return <RoleScopeBar roleScope={roleScope} />;
		}

		// When only a global workspace exists, 项目 radio must be disabled
		useSessions.setState({
			workspaces: [
				{ id: "global", name: "全局", path: "/home/u/.omp/global", kind: "global", sort: 0, mode: "code" },
			],
		});
		const { unmount } = render(<RoleScopeHarness />);
		const projectRadio = screen.getByRole("radio", { name: "项目" }) as HTMLButtonElement;
		expect(projectRadio.disabled).toBe(true);
		unmount();

		// Even when the active session lives in the global workspace, global never leaks into the project picker
		useUi.setState({ selectedSessionId: "s-global" });
		useSessions.setState({
			workspaces: [
				{ id: "global", name: "全局", path: "/home/u/.omp/global", kind: "global", sort: 0, mode: "chat" },
				{ id: "w1", name: "Alpha", path: "/repo/alpha", kind: "project", sort: 1, mode: "code" },
				{ id: "w2", name: "Beta", path: "/repo/beta", kind: "project", sort: 2, mode: "code" },
			],
			sessions: {
				"s-global": {
					id: "s-global",
					tool: "omp",
					file: "/tmp/s-global.jsonl",
					cwd: "/home/u/.omp/global",
					title: "Global chat",
					label: "#1",
					createdAt: "2026-04-01T00:00:00Z",
					updatedAt: "2026-04-01T00:00:00Z",
					parentId: null,
					groupId: null,
					forkDepth: 0,
					status: "idle",
					unread: false,
					pending: null,
					live: false,
					externalPid: null,
					pinned: false,
					archived: false,
					workspaceId: "global",
					repoRoot: null,
					git: null,
					result: null,
					lastAssistant: null,
					model: null,
					attention: null,
					mode: "chat",
				},
			},
		});
		render(<RoleScopeHarness />);
		fireEvent.click(screen.getByRole("radio", { name: "项目" }));
		fireEvent.click(screen.getByRole("combobox", { name: "选择要配置的项目" }));
		const opts = screen.getAllByRole("option");
		expect(opts.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining("全局"));
		expect(opts.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining("global"));
		expect(opts).toHaveLength(2);
	});

	it("SessionSearchFiltersPopover supports searchable project selection and respects universal disabled state", () => {
		const anchor = document.createElement("button");
		document.body.appendChild(anchor);
		const onFiltersChange = vi.fn();
		const onClose = vi.fn();
		const workspaces = [
			{ id: "g1", name: "全局", path: "/global", kind: "global" as const, sort: 0, mode: "code" as const },
			{ id: "w1", name: "Alpha", path: "/repo/alpha", kind: "project" as const, sort: 1, mode: "code" as const },
			{ id: "w2", name: "Beta", path: "/repo/beta", kind: "project" as const, sort: 2, mode: "code" as const },
		];

		const { rerender } = render(
			<SessionSearchFiltersPopover
				anchor={anchor}
				open
				onClose={onClose}
				filters={DEFAULT_SEARCH_FILTERS}
				onFiltersChange={onFiltersChange}
				workspaces={workspaces}
			/>,
		);

		const picker = screen.getByRole("combobox", { name: "项目" }) as HTMLButtonElement;
		expect(picker.disabled).toBe(false);
		expect(picker.textContent).toContain("全部项目");

		fireEvent.click(picker);
		const search = screen.getByRole("textbox", { name: "搜索项目" });
		fireEvent.change(search, { target: { value: "beta" } });
		fireEvent.click(screen.getByRole("option", { name: /Beta/ }));

		expect(onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ projectId: "w2" }));
		expect(onClose).not.toHaveBeenCalled();

		// Universal scope disables project picker
		rerender(
			<SessionSearchFiltersPopover
				anchor={anchor}
				open
				onClose={onClose}
				filters={{ ...DEFAULT_SEARCH_FILTERS, scope: "universal" }}
				onFiltersChange={onFiltersChange}
				workspaces={workspaces}
			/>,
		);
		expect((screen.getByRole("combobox", { name: "项目" }) as HTMLButtonElement).disabled).toBe(true);
		anchor.remove();
	});

	it("McpScopePicker sorts by recent/name while keeping current project pinned first", () => {
		useSessions.setState({
			workspaces: [
				{ id: "w1", name: "Alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" },
				{ id: "w2", name: "Beta", path: "/repo/beta", kind: "project", sort: 1, mode: "code" },
				{ id: "w3", name: "Zeta", path: "/repo/zeta", kind: "project", sort: 2, mode: "code" },
			],
			sessions: {
				s1: {
					id: "s1",
					tool: "omp",
					file: "/tmp/s1.jsonl",
					cwd: "/repo/alpha",
					title: "t1",
					label: "#1",
					createdAt: "2026-04-01T00:00:00Z",
					updatedAt: "2026-04-01T00:00:00Z",
					parentId: null,
					groupId: null,
					forkDepth: 0,
					status: "idle",
					unread: false,
					pending: null,
					live: false,
					externalPid: null,
					pinned: false,
					archived: false,
					workspaceId: "w1",
					repoRoot: null,
					git: null,
					result: null,
					lastAssistant: null,
					model: null,
					attention: null,
					mode: "code",
				},
				s2: {
					id: "s2",
					tool: "omp",
					file: "/tmp/s2.jsonl",
					cwd: "/repo/beta",
					title: "t2",
					label: "#2",
					createdAt: "2026-04-05T00:00:00Z",
					updatedAt: "2026-04-05T00:00:00Z",
					parentId: null,
					groupId: null,
					forkDepth: 0,
					status: "idle",
					unread: false,
					pending: null,
					live: false,
					externalPid: null,
					pinned: false,
					archived: false,
					workspaceId: "w2",
					repoRoot: null,
					git: null,
					result: null,
					lastAssistant: null,
					model: null,
					attention: null,
					mode: "code",
				},
			},
		});

		const projects: PickerProject[] = [
			{ path: "/repo/alpha", name: "Alpha", worktrees: 0 },
			{ path: "/repo/beta", name: "Beta", worktrees: 0 },
			{ path: "/repo/zeta", name: "Zeta", worktrees: 0 },
		];

		render(
			<McpScopePicker
				projects={projects}
				current="/repo/zeta"
				value={{ allProjects: false, projects: ["/repo/zeta"] }}
				onChange={vi.fn()}
			/>,
		);

		const checkboxOrder = () =>
			screen.getAllByRole("checkbox").map((el) => el.getAttribute("aria-label"));

		// Recent mode: Zeta (current) pinned first, then Beta (Apr 5), then Alpha (Apr 1)
		expect(checkboxOrder()).toEqual(["Zeta", "Beta", "Alpha"]);

		// Switch to Name mode: Zeta (current) stays first, then Alpha, then Beta
		fireEvent.click(screen.getByRole("button", { name: "名称" }));
		expect(checkboxOrder()).toEqual(["Zeta", "Alpha", "Beta"]);
	});

	it("RulesCard pins GLOBAL_SCOPE at top and filters out global workspace duplicates", () => {
		useSessions.setState({
			workspaces: [
				{ id: "global", name: "全局", path: "/home/u/.omp/global", kind: "global", sort: 0, mode: "code" },
				{ id: "w1", name: "Alpha", path: "/repo/alpha", kind: "project", sort: 1, mode: "code" },
				{ id: "w2", name: "Beta", path: "/repo/beta", kind: "project", sort: 2, mode: "code" },
			],
		});
		render(
			<RulesCard
				snapshot={{
					templates: [{ id: "tpl-1", name: "Default", scope: "global", isBottomLine: false, modelRoles: {}, agentModelOverrides: {} }],
					rules: [],
					conflicts: [],
					settings: { autoSwitchEnabled: true, pollMinutes: 10 },
					switchLog: [],
					currents: [],
				} as never}
				status={{ providers: [], blocked: null, lastPollAt: null } as never}
				scope="global"
				projects={[
					{ path: "/home/u/.omp/global", name: "全局" },
					{ path: "/repo/alpha", name: "Alpha" },
					{ path: "/repo/beta", name: "Beta" },
				]}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "新建规则" }));
		const scopePicker = screen.getByRole("combobox", { name: "作用范围" });
		expect(scopePicker.textContent).toContain("全局");
		fireEvent.click(scopePicker);

		const listbox = screen.getByRole("listbox", { name: "作用范围" });
		const opts = within(listbox).getAllByRole("option");
		expect(opts).toHaveLength(3);
		expect(opts[0].textContent).toContain("全局");
		expect(opts.slice(1).map((o) => o.textContent)).not.toContainEqual(expect.stringContaining("/home/u/.omp/global"));

		fireEvent.click(within(listbox).getByRole("option", { name: /Beta/ }));
		expect(scopePicker.getAttribute("data-value")).toBe("/repo/beta");
	});
});
