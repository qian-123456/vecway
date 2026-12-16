// @vitest-environment jsdom
/**
 * Settings ▸ 模型角色: the page-level scope row decides which config layer the table
 * reads and writes, so switching scope must re-read that layer, and 项目 must be
 * unreachable when there is no project to configure.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRoleLayer, ModelRoleSnapshot } from "../../lib/contracts";

const { rolesRead, rolesSet, previewDefinition, changeDefinition } = vi.hoisted(() => ({
	rolesRead: vi.fn(), rolesSet: vi.fn(), previewDefinition: vi.fn(), changeDefinition: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.reject(new Error("no tauri"))) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})), emit: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(() => Promise.resolve("0.0.0-test")) }));
vi.mock("../../lib/ipc", () => ({
	ompModelRolesRead: rolesRead,
	ompModelRolesSet: rolesSet,
	ompModelRoleDefinitionPreview: previewDefinition,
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
	previewDefinition.mockReset();
	changeDefinition.mockReset();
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
		previewDefinition.mockResolvedValueOnce({
			files: [{ path: "/repo/alpha/.omp/config.yml", changes: ["移除 modelRoles.default"] }],
			blockers: [], canReplace: false, token: "reset-preview",
		});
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
		const confirm = await within(defaultRow as HTMLElement).findByRole("button", { name: "确认变更" });
		expect(changeDefinition).not.toHaveBeenCalled();
		fireEvent.click(confirm);

		await waitFor(() =>
			expect(changeDefinition).toHaveBeenCalledWith("/repo/alpha", "project", "default", "@smol", { action: "reset" }, null, "reset-preview"),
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

describe("subagent model overrides", () => {
	const literal = "gemini-edge/gemini-4-hydrogen:high";
	const task = "openai/task-model";
	const snapshot: ModelRoleSnapshot = {
		...SNAPSHOT,
		global: { ...SNAPSHOT.global, modelRoles: { task } },
		agents: [{ name: "i18n-flash", source: "user", declaredModel: literal, effectiveModel: literal, effectiveSource: "agent", reason: "" }],
	};
	const expandAgent = async () => {
		const table = await screen.findByTestId("role-table");
		const row = table.querySelector<HTMLElement>('[data-row-kind="agent"][data-row-name="i18n-flash"]')!;
		const summary = within(row).getByRole("button", { expanded: false });
		fireEvent.click(summary);
		return { row: within(row), summary };
	};

	it("shows the declared literal without marking @task active, then explicitly assigns and clears @task", async () => {
		rolesRead.mockResolvedValue(snapshot);
		rolesSet.mockResolvedValueOnce({ ...snapshot, global: { ...snapshot.global, agentModelOverrides: { "i18n-flash": "@task" } } })
			.mockResolvedValueOnce(snapshot);
		render(<Harness />);
		const { row, summary } = await expandAgent();
		const picker = row.getByRole("combobox", { name: /复用角色模型.*i18n-flash/ }) as HTMLSelectElement;
		expect(summary.textContent).toContain("gemini-edge/gemini-4-hydrogen");
		expect(picker.value).toBe("");
		expect(picker.selectedOptions[0].textContent).toBe(`跟随子代理定义 → ${literal}`);
		expect(row.queryByText("正在使用")).toBeNull();
		expect((row.getByRole("option", { name: `@task → ${task}` }) as HTMLOptionElement).value).toBe("@task");

		fireEvent.change(picker, { target: { value: "@task" } });
		await waitFor(() => expect(summary.textContent).toContain(task));
		expect(rolesSet).toHaveBeenLastCalledWith(null, "global", "agentModelOverrides", "i18n-flash", "@task", null);
		expect(picker.value).toBe("@task");
		expect(row.getByText("正在使用")).toBeTruthy();

		fireEvent.change(picker, { target: { value: "" } });
		await waitFor(() => expect(summary.textContent).toContain("gemini-edge/gemini-4-hydrogen"));
		expect(rolesSet).toHaveBeenLastCalledWith(null, "global", "agentModelOverrides", "i18n-flash", null, null);
		expect(picker.selectedOptions[0].textContent).toBe(`跟随子代理定义 → ${literal}`);
		expect(row.queryByText("正在使用")).toBeNull();
	});

	it("allows clearing the project alias without clearing the global override that wins", async () => {
		const global = { ...snapshot.global, agentModelOverrides: { "i18n-flash": "@task" } };
		const project = {
			path: "/repo/alpha/.omp/config.yml", exists: true, modelRoles: { slow: "openai/slow" },
			agentModelOverrides: { "i18n-flash": "@slow" },
		};
		useSessions.setState({
			workspaces: [{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" }],
		});
		rolesRead.mockImplementation(async (cwd: string | null) => ({ ...snapshot, global, project: cwd ? project : null }));
		rolesSet.mockResolvedValueOnce({ ...snapshot, global, project: { ...project, agentModelOverrides: {} } });
		render(<Harness />);
		await screen.findByTestId("role-table");
		fireEvent.click(screen.getByRole("radio", { name: "项目" }));
		await waitFor(() => expect(screen.getByTestId("role-table").getAttribute("data-scope")).toBe("project"));
		const { row, summary } = await expandAgent();
		const picker = row.getByRole("combobox", { name: /复用角色模型.*i18n-flash/ }) as HTMLSelectElement;
		expect(summary.textContent).toContain(task);
		expect(picker.value).toBe("@slow");
		expect(row.queryByText("正在使用")).toBeNull();
		fireEvent.change(picker, { target: { value: "" } });
		await waitFor(() => expect(picker.value).toBe(""));
		expect(rolesSet).toHaveBeenLastCalledWith("/repo/alpha", "project", "agentModelOverrides", "i18n-flash", null, null);
		expect(picker.selectedOptions[0].textContent).toBe(`跟随全局设置 → @task → ${task}`);
		expect(summary.textContent).toContain(task);
		expect(row.getByText("正在使用")).toBeTruthy();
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
		expect(row?.textContent).toContain("当前视图无引用");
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

describe("model role definition previews", () => {
	const otherProjectConfig = "/repo/beta/.omp/config.yml";
	const global = { ...SNAPSHOT.global, modelRoles: { ...SNAPSHOT.global.modelRoles, review: "openai/review", backup: "openai/backup" } };
	const configWithRole = { ...SNAPSHOT, global };
	const expandReview = async () => {
		const table = await screen.findByTestId("role-table");
		const row = table.querySelector<HTMLElement>('[data-row-kind="role"][data-row-name="review"]')!;
		fireEvent.click(within(row).getByRole("button", { expanded: false }));
		return within(row);
	};

	it("shows cross-project rename changes and requires a fresh confirmation after a stale write", async () => {
		rolesRead.mockResolvedValue(configWithRole);
		const files = [
			{ path: global.path, changes: ["modelRoles.review → modelRoles.audit"] },
			{ path: otherProjectConfig, changes: ["task.agentModelOverrides.worker: @review → @audit"] },
		];
		previewDefinition.mockResolvedValueOnce({ files, blockers: [], canReplace: false, token: "original" })
			.mockResolvedValueOnce({ files, blockers: [], canReplace: false, token: "stale" })
			.mockResolvedValueOnce({
				files: [...files, { path: "/repo/gamma/.omp/config.yml", changes: ["modelRoles.slow: @review → @audit"] }],
				blockers: [], canReplace: false, token: "fresh",
			});
		changeDefinition.mockRejectedValueOnce("配置文件已更改，请重新预览").mockResolvedValueOnce({
			...SNAPSHOT, global: { ...global, modelRoles: { ...SNAPSHOT.global.modelRoles, backup: "openai/backup", audit: "openai/review" } },
		});
		render(<Harness />);
		const row = await expandReview();
		expect(row.getByText("当前视图无引用")).toBeTruthy();
		expect(previewDefinition).not.toHaveBeenCalled();
		fireEvent.click(row.getByRole("button", { name: "重命名" }));
		fireEvent.change(row.getByRole("textbox", { name: "角色 review的新名称" }), { target: { value: "audit" } });
		fireEvent.click(row.getByRole("button", { name: "预览变更" }));
		expect(await row.findByText(otherProjectConfig)).toBeTruthy();
		expect(row.getByText("task.agentModelOverrides.worker: @review → @audit")).toBeTruthy();
		expect(row.getByText("配置范围：全局")).toBeTruthy();
		expect(changeDefinition).not.toHaveBeenCalled();
		fireEvent.click(row.getByRole("button", { name: "返回" }));
		expect((row.getByRole("textbox", { name: "角色 review的新名称" }) as HTMLInputElement).value).toBe("audit");
		fireEvent.click(row.getByRole("button", { name: "预览变更" }));
		fireEvent.click(await row.findByRole("button", { name: "确认变更" }));
		expect((await row.findByRole("alert")).textContent).toBe("配置文件已更改，请重新预览");
		expect(row.queryByRole("button", { name: "确认变更" })).toBeNull();
		fireEvent.click(row.getByRole("button", { name: "重新预览" }));
		expect(await row.findByText("/repo/gamma/.omp/config.yml")).toBeTruthy();
		expect(changeDefinition).toHaveBeenCalledTimes(1);
		fireEvent.click(row.getByRole("button", { name: "确认变更" }));
		await waitFor(() => expect(changeDefinition).toHaveBeenLastCalledWith(null, "global", "review", "openai/review", { action: "rename", to: "audit" }, null, "fresh"));
		expect(await screen.findByText("audit")).toBeTruthy();
	});

	it("can cancel a replacement preview and then confirm a fresh replacement for a blocked delete", async () => {
		rolesRead.mockResolvedValue(configWithRole);
		previewDefinition.mockImplementation(async (_cwd, _scope, _name, _expected, op) => op.replacement ? {
			files: [
				{ path: global.path, changes: ["移除 modelRoles.review"] },
				{ path: otherProjectConfig, changes: ["modelRoles.slow: @review → @backup"] },
			], blockers: [], canReplace: false, token: "replace-preview",
		} : {
			files: [], blockers: [`引用：${otherProjectConfig} · modelRoles.slow`], canReplace: true, token: "blocked-preview",
		});
		changeDefinition.mockResolvedValue({ ...SNAPSHOT, global: { ...global, modelRoles: { ...SNAPSHOT.global.modelRoles, backup: "openai/backup" } } });
		render(<Harness />);
		const row = await expandReview();
		const replace = async () => {
			fireEvent.click(row.getByRole("button", { name: "删除" }));
			expect(await row.findByText(`引用：${otherProjectConfig} · modelRoles.slow`)).toBeTruthy();
			expect(row.queryByRole("button", { name: "确认删除" })).toBeNull();
			const picker = row.getByRole("combobox", { name: "替换引用的角色" });
			expect(within(picker).queryByRole("option", { name: "@review" })).toBeNull();
			fireEvent.change(picker, { target: { value: "backup" } });
			fireEvent.click(row.getByRole("button", { name: "预览变更" }));
			expect(await row.findByText(otherProjectConfig)).toBeTruthy();
			expect(row.getByText("modelRoles.slow: @review → @backup")).toBeTruthy();
		};
		await replace();
		fireEvent.click(row.getByRole("button", { name: "返回" }));
		expect((await row.findByRole("combobox", { name: "替换引用的角色" }) as HTMLSelectElement).value).toBe("backup");
		fireEvent.click(row.getByRole("button", { name: "取消" }));
		expect(row.queryByText(otherProjectConfig)).toBeNull();
		expect(changeDefinition).not.toHaveBeenCalled();
		await replace();
		expect(changeDefinition).not.toHaveBeenCalled();
		fireEvent.click(row.getByRole("button", { name: "确认删除" }));
		await waitFor(() => expect(changeDefinition).toHaveBeenCalledWith(null, "global", "review", "openai/review", { action: "delete", replacement: "backup" }, null, "replace-preview"));
		await waitFor(() => expect(screen.queryByText("review")).toBeNull());
	});

	it("offers a way forward when a referenced role has no replacement", async () => {
		rolesRead.mockResolvedValue({ ...SNAPSHOT, global: { ...global, modelRoles: { review: "openai/review" } } });
		previewDefinition.mockResolvedValue({
			files: [], blockers: [`引用：${otherProjectConfig} · modelRoles.slow`], canReplace: true, token: "blocked-preview",
		});
		render(<Harness />);
		const row = await expandReview();
		fireEvent.click(row.getByRole("button", { name: "删除" }));
		expect(await row.findByText(/取消后先添加角色/)).toBeTruthy();
		expect(row.queryByRole("combobox", { name: "替换引用的角色" })).toBeNull();
		fireEvent.click(row.getByRole("button", { name: "取消" }));
		fireEvent.click(screen.getByRole("button", { name: "添加角色" }));
		expect(screen.getByRole("textbox", { name: "新角色名称" })).toBeTruthy();
		expect(changeDefinition).not.toHaveBeenCalled();
	});

	it("discards a visible preview when switching scopes or projects", async () => {
		useSessions.setState({
			workspaces: [
				{ id: "w1", name: "alpha", path: "/repo/alpha", kind: "project", sort: 0, mode: "code" },
				{ id: "w2", name: "beta", path: "/repo/beta", kind: "project", sort: 1, mode: "code" },
			],
		});
		rolesRead.mockImplementation(async (cwd: string | null) => cwd === null ? configWithRole : {
			...configWithRole, project: { path: `${cwd}/.omp/config.yml`, exists: true, modelRoles: { review: `openai/${cwd.slice(cwd.lastIndexOf("/") + 1)}-review` }, agentModelOverrides: {} },
		});
		previewDefinition.mockResolvedValue({ files: [{ path: global.path, changes: ["移除 modelRoles.review"] }], blockers: [], canReplace: false, token: "global-only" });
		render(<Harness />);
		const row = await expandReview();
		fireEvent.click(row.getByRole("button", { name: "删除" }));
		await row.findByRole("button", { name: "确认删除" });
		fireEvent.click(screen.getByRole("radio", { name: "项目" }));
		fireEvent.click(await screen.findByRole("button", { name: "恢复全局继承" }));
		expect(screen.queryByRole("button", { name: "确认删除" })).toBeNull();
		await screen.findByRole("button", { name: "确认变更" });
		fireEvent.click(screen.getByRole("combobox", { name: "选择要配置的项目" }));
		fireEvent.click(await screen.findByRole("option", { name: /beta/ }));
		await screen.findAllByText("openai/beta-review");
		expect(screen.queryByRole("button", { name: "确认变更" })).toBeNull();
		fireEvent.click(screen.getByRole("radio", { name: "全局" }));
		expect((await expandReview()).getByRole("button", { name: "删除" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "确认删除" })).toBeNull();
		expect(changeDefinition).not.toHaveBeenCalled();
	});
});
