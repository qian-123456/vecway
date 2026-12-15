// @vitest-environment jsdom
/**
 * Settings ▸ 模型角色: the page-level scope row decides which config layer the table
 * reads and writes, so switching scope must re-read that layer, and 项目 must be
 * unreachable when there is no project to configure.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRoleLayer, ModelRoleSnapshot } from "../../lib/contracts";

const { rolesRead, rolesSet, changeDefinition, confirmDialog } = vi.hoisted(() => ({
	rolesRead: vi.fn(), rolesSet: vi.fn(), changeDefinition: vi.fn(), confirmDialog: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.reject(new Error("no tauri"))) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})), emit: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(() => Promise.resolve("0.0.0-test")) }));
vi.mock("../../lib/dialogs", async (importOriginal) => {
	const dialogs = await importOriginal<object>();
	return { ...dialogs, confirmDialog };
});
vi.mock("../../lib/ipc", () => ({
	ompModelRolesRead: rolesRead,
	ompModelRolesSet: rolesSet,
	ompModelRoleDefinitionChange: changeDefinition,
	ompConfigList: vi.fn(() => Promise.resolve({ found: true, entries: [] })),
}));

import { useModelCatalog } from "../../stores/modelCatalog";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { AgentModelAssignmentsPanel } from "./AgentModelAssignmentsPanel";
import { RoleScopeBar, useRoleScope } from "./modelRoleScope";

/** The panel as `RolesSection` mounts it: scope state owned above, bar passed in. */
function Harness() {
	const roleScope = useRoleScope();
	return <AgentModelAssignmentsPanel roleScope={roleScope} scopeBar={<RoleScopeBar roleScope={roleScope} />} />;
}

const SNAPSHOT = {
	global: {
		path: "/home/u/.omp/config.yml",
		exists: true,
		modelRoles: { default: "openai/gpt-5" },
		agentModelOverrides: {},
	},
	project: null,
	agents: [],
};

const NO_PROJECT_GUIDE = "先在侧栏添加一个项目或打开一个会话";

beforeEach(() => {
	rolesRead.mockReset().mockResolvedValue(SNAPSHOT);
	rolesSet.mockReset().mockRejectedValue(new Error("unused"));
	useUi.setState({ selectedSessionId: null, lastSessionId: null });
	useSessions.setState({ sessions: {}, workspaces: [] });
	// The model picker's FloatingLayer measures its anchor with ResizeObserver, which jsdom lacks.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	useModelCatalog.setState({ models: [], unavailable: [], warnings: [], status: "unverified", loading: false, error: null, refresh: () => Promise.resolve() });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("模型角色 scope row", () => {
	it("disables the project scope and explains it once when there is no project", async () => {
		render(<Harness />);
		await waitFor(() => expect(screen.getByTestId("role-table")).toBeTruthy());

		const project = screen.getByRole("radio", { name: "项目" }) as HTMLButtonElement;
		expect(project.disabled).toBe(true);
		expect(project.title).toBe(NO_PROJECT_GUIDE);
		// The row's own description is the only explanation: no separate warning block.
		expect(screen.queryByText(NO_PROJECT_GUIDE)).toBeNull();
		expect(screen.getByText("对所有项目生效，不受当前会话所在项目影响。")).toBeTruthy();
		expect(rolesRead).toHaveBeenCalledWith(null, null);
	});

	it("reveals the project picker and reads the project layer once 项目 is chosen", async () => {
		useSessions.setState({
			workspaces: [{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" }],
		});
		render(<Harness />);
		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith(null, null));

		fireEvent.click(screen.getByRole("radio", { name: "项目" }));

		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith("/repo/alpha", null));
		expect(screen.getByRole("combobox", { name: "选择要配置的项目" }).getAttribute("data-value")).toBe("/repo/alpha");
		expect(screen.getByText(/只写入/).textContent).toContain("alpha");
	});

	it("clears a project role override when inheriting, then reflects later global changes", async () => {
		const initialSnapshot: ModelRoleSnapshot & { project: ModelRoleLayer } = {
			...SNAPSHOT,
			global: {
				...SNAPSHOT.global,
				modelRoles: { default: "openai/gpt-5", smol: "anthropic/claude-3-5-sonnet" },
			},
			project: {
				path: "/repo/alpha",
				exists: true,
				modelRoles: { default: "@smol" },
				agentModelOverrides: {},
			},
		};
		let currentSnapshot = initialSnapshot;
		rolesRead.mockImplementation(async () => currentSnapshot);
		confirmDialog.mockResolvedValueOnce(true);
		changeDefinition.mockImplementationOnce(async (_cwd, _scope, name) => {
			const modelRoles = { ...currentSnapshot.project.modelRoles };
			delete modelRoles[name];
			currentSnapshot = { ...currentSnapshot, project: { ...currentSnapshot.project, modelRoles } };
			return currentSnapshot;
		});
		useSessions.setState({
			workspaces: [{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" }],
		});
		render(<Harness />);
		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith(null, null));
		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith("/repo/alpha", null));

		fireEvent.click(screen.getByRole("radio", { name: "项目" }));
		await waitFor(() => expect(screen.getByTestId("role-table").getAttribute("data-scope")).toBe("project"));

		const defaultRow = screen.getByTestId("role-table").querySelector('[data-row-kind="role"][data-row-name="default"]')!;
		fireEvent.click(defaultRow.querySelector('[role="button"]')!);
		const reuseRole = defaultRow.querySelector("select") as HTMLSelectElement;
		expect(reuseRole.value).toBe("@smol");
		fireEvent.click(within(defaultRow as HTMLElement).getByRole("button", { name: "恢复全局继承" }));

		await waitFor(() =>
			expect(changeDefinition).toHaveBeenCalledWith("/repo/alpha", "project", "default", "@smol", { action: "reset" }, null),
		);
		await waitFor(() => expect(defaultRow.textContent).toContain("openai/gpt-5"));

		currentSnapshot = {
			...currentSnapshot,
			global: { ...currentSnapshot.global, modelRoles: { ...currentSnapshot.global.modelRoles, default: "openai/gpt-5.1" } },
		};
		const projectReads = rolesRead.mock.calls.filter(([cwd]) => cwd === "/repo/alpha").length;
		fireEvent.click(screen.getByRole("button", { name: "重新读取模型角色" }));
		await waitFor(() =>
			expect(rolesRead.mock.calls.filter(([cwd]) => cwd === "/repo/alpha").length).toBe(projectReads + 1),
		);
		await waitFor(() => expect(defaultRow.textContent).toContain("openai/gpt-5.1"));
	});

	it("saves the selected model under its spaced provider key in the project slow role", async () => {
		const provider = "聪明 AI-散户";
		const old = `${provider}/gpt-6-astra`;
		const next = `${provider}/gpt-6.3-astra`;
		const project = {
			path: "/repo/alpha/.omp/config.yml",
			exists: true,
			modelRoles: { slow: old },
			agentModelOverrides: {},
		};
		rolesRead.mockImplementation(async (cwd) => (cwd ? { ...SNAPSHOT, project } : SNAPSHOT));
		rolesSet.mockResolvedValue({ ...SNAPSHOT, project: { ...project, modelRoles: { slow: next } } });
		useSessions.setState({
			workspaces: [{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" }],
		});
		useModelCatalog.setState({
			models: [{ provider, id: "gpt-6.3-astra", name: "gpt-6.3-astra" }],
		});
		render(<Harness />);
		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith("/repo/alpha", null));
		fireEvent.click(screen.getByRole("radio", { name: "项目" }));
		await waitFor(() => expect(screen.getByTestId("role-table").getAttribute("data-scope")).toBe("project"));

		const row = screen.getByTestId("role-table").querySelector('[data-row-kind="role"][data-row-name="slow"]') as HTMLElement;
		fireEvent.click(within(row).getByRole("button"));
		fireEvent.click(within(row).getByRole("button", { name: old }));
		const search = screen.getByPlaceholderText("搜索模型，或直接输入模型标识…");
		fireEvent.change(search, { target: { value: "gpt-6.3-astra" } });
		fireEvent.click(screen.getByTitle(next));

		await waitFor(() => expect(rolesSet).toHaveBeenCalledWith("/repo/alpha", "project", "modelRoles", "slow", next, null));
		await waitFor(() => expect(within(row).getByRole("button", { name: next })).toBeTruthy());
	});

	it("re-reads the current scope from the header action", async () => {
		render(<Harness />);
		await waitFor(() => expect(screen.getByTestId("role-table")).toBeTruthy());
		const before = rolesRead.mock.calls.length;

		const reload = screen.getByRole("button", { name: "重新读取模型角色" });
		// It is a page-level action: in the header, not inside the card.
		const header = reload.parentElement!.parentElement!;
		expect(header.contains(screen.getByRole("heading", { name: "模型角色" }))).toBe(true);
		expect(screen.getByTestId("role-table").closest("section")!.contains(reload)).toBe(false);

		fireEvent.click(reload);

		await waitFor(() => expect(rolesRead.mock.calls.length).toBe(before + 1));
	});

	it("renders a scope's rows on the switch itself once it has been read, never blanking the table", async () => {
		useSessions.setState({
			workspaces: [{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" }],
		});
		render(<Harness />);
		await waitFor(() => expect(screen.getByTestId("role-table")).toBeTruthy());
		// The panel warms the project layer while the global one is shown, so the flip is instant.
		await waitFor(() => expect(rolesRead).toHaveBeenCalledWith("/repo/alpha", null));

		fireEvent.click(screen.getByRole("radio", { name: "项目" }));

		// Same commit as the switch: rows, not the "reading" placeholder.
		expect(screen.getByTestId("role-table")).toBeTruthy();
		expect(document.querySelector('[data-row-kind="role"][data-row-name="default"]')).toBeTruthy();
		expect(screen.queryByText("正在读取模型角色")).toBeNull();

		fireEvent.click(screen.getByRole("radio", { name: "全局" }));
		expect(screen.getByTestId("role-table")).toBeTruthy();
		expect(screen.queryByText("正在读取模型角色")).toBeNull();
	});
});

describe("模型角色 添加角色", () => {
	it("writes a new custom role into the shown scope and lists it", async () => {
		rolesSet.mockResolvedValue({
			...SNAPSHOT,
			global: { ...SNAPSHOT.global, modelRoles: { default: "openai/gpt-5", reviewer: "openai/gpt-5.5" } },
		});
		render(<Harness />);
		await waitFor(() => expect(screen.getByTestId("role-table")).toBeTruthy());

		fireEvent.click(screen.getByRole("button", { name: /添加角色/ }));
		fireEvent.change(screen.getByLabelText("新角色名称"), { target: { value: "reviewer" } });
		fireEvent.click(screen.getByRole("button", { name: /选择模型/ }));
		const search = screen.getByPlaceholderText("搜索模型，或直接输入模型标识…");
		fireEvent.change(search, { target: { value: "openai/gpt-5.5" } });
		fireEvent.keyDown(search, { key: "Enter" });
		fireEvent.click(screen.getByRole("button", { name: "添加" }));

		await waitFor(() => expect(screen.queryByTestId("add-role-form")).toBeNull());
		expect(rolesSet).toHaveBeenCalledWith(null, "global", "modelRoles", "reviewer", "openai/gpt-5.5", null);
		const row = document.querySelector('[data-row-kind="role"][data-row-name="reviewer"]');
		// Nothing references the new role yet, so the row says it will not be called.
		expect(row?.textContent).toContain("未被引用，不会被调用");
	});

	it("refuses a name that is already a role without writing", async () => {
		render(<Harness />);
		await waitFor(() => expect(screen.getByTestId("role-table")).toBeTruthy());

		fireEvent.click(screen.getByRole("button", { name: /添加角色/ }));
		fireEvent.change(screen.getByLabelText("新角色名称"), { target: { value: "smol" } });
		fireEvent.click(screen.getByRole("button", { name: "添加" }));

		expect(screen.getByRole("alert").textContent).toContain("已有角色「smol」");
		expect(rolesSet).not.toHaveBeenCalled();
	});
});
