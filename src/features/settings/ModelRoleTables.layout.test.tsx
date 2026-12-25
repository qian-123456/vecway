// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentModelAssignment } from "../../lib/contracts";
import { useModelCatalog } from "../../stores/modelCatalog";
import { useModelKindCatalog } from "../../stores/modelKinds";
import { buildAssignmentRows, type AssignmentScope } from "./agentModelAssignments";
import { type AssignmentContext, RoleAssignmentTable } from "./ModelRoleTables";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.reject(new Error("no tauri"))) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})), emit: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(() => Promise.resolve("0.0.0-test")) }));

function agent(name: string, declaredModel: string | null): AgentModelAssignment {
	return { name, source: "builtin", declaredModel, effectiveModel: null, effectiveSource: "unresolved", reason: "" };
}

function renderTable({
	globalRoles = { default: "openai-codex/gpt-5.4-codex-extra-long-model:high" },
	projectRoles = {},
	scope = "global",
	agents = [],
	query = "",
}: {
	globalRoles?: Record<string, string>;
	projectRoles?: Record<string, string>;
	scope?: AssignmentScope;
	agents?: AgentModelAssignment[];
	query?: string;
} = {}) {
	const rows = buildAssignmentRows({
		global: { modelRoles: globalRoles, agentModelOverrides: {} },
		project: scope === "project" ? { modelRoles: projectRoles, agentModelOverrides: {} } : null,
		agents,
		sessionModel: null,
	});
	const ctx: AssignmentContext = {
		scope,
		models: [{ provider: "openai-codex", id: "gpt-5.4-codex-extra-long-model", name: "gpt-5.4-codex-extra-long-model", thinking: ["low", "high"] }],
		projectName: "alpha",
		sessionSelected: false,
		globalPath: "/home/u/.omp/config.yml",
		projectPath: scope === "project" ? "/repo/alpha/.omp/config.yml" : null,
		projectCwd: scope === "project" ? "/repo/alpha" : null,
		busy: false,
		roles: scope === "project" ? { ...globalRoles, ...projectRoles } : globalRoles,
		roleUsers: new Map(),
		write: vi.fn(async () => {}),
		previewDefinition: vi.fn(),
		changeDefinition: vi.fn(),
	};
	return render(<RoleAssignmentTable rows={rows} query={query} ctx={ctx} />);
}

function graphNode(kind: "agent" | "role" | "model", name: string) {
	return screen.getByTestId("role-binding-graph").querySelector<HTMLElement>(`[data-row-kind="${kind}"][data-row-name="${name}"]`);
}

describe("model role binding graph", () => {
	beforeEach(() => {
		useModelCatalog.setState({ models: [], loading: false, refresh: async () => {} });
		useModelKindCatalog.setState({ entries: [], kindBySelector: new Map(), error: null, loading: false, load: async () => {} });
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("keeps the full long selector, its thinking level and inheritance visible on the role node", () => {
		renderTable({ scope: "project" });
		const node = graphNode("role", "default")!;
		expect(node.textContent).toContain("openai-codex/gpt-5.4-codex-extra-long-model");
		expect(node.textContent).toContain("继承全局");
		expect(within(node).getByText("high")).toBeTruthy();
		const editor = screen.getByTestId("assignment-editor");
		expect(editor.getAttribute("data-selection")).toBe("role:default");
		expect(within(editor).getByRole("combobox", { name: /复用角色模型/ })).toBeTruthy();
	});

	it("prefers reviewer and moves the single editor between same-named agent and role nodes", () => {
		renderTable({
			globalRoles: { task: "p/task" },
			agents: [agent("task", "@task"), agent("reviewer", "@task")],
		});
		const editor = () => screen.getByTestId("assignment-editor");
		expect(editor().getAttribute("data-selection")).toBe("agent:reviewer");
		expect(screen.getByTestId("role-binding-graph").contains(editor())).toBe(false);
		const reviewer = within(graphNode("agent", "reviewer")!);
		expect(reviewer.getByRole("button", { expanded: true })).toBeTruthy();

		const taskAgent = within(graphNode("agent", "task")!);
		fireEvent.click(taskAgent.getByRole("button", { expanded: false }));
		expect(editor().getAttribute("data-selection")).toBe("agent:task");
		expect(reviewer.getByRole("button", { expanded: false })).toBeTruthy();
		fireEvent.click(within(editor()).getByRole("button", { name: /查看读写的字段和优先级/ }));
		expect(within(editor()).getByText(/task 用哪个模型/)).toBeTruthy();

		const taskRole = within(graphNode("role", "task")!);
		fireEvent.click(taskRole.getByRole("button", { expanded: false }));
		expect(editor().getAttribute("data-selection")).toBe("role:task");
		expect(taskAgent.getByRole("button", { expanded: false })).toBeTruthy();
		expect(screen.queryByText(/task 用哪个模型/)).toBeNull();

		fireEvent.click(taskRole.getByRole("button", { expanded: true }));
		expect(screen.queryByTestId("assignment-editor")).toBeNull();
		expect(taskRole.getByRole("button", { expanded: false })).toBeTruthy();
	});

	it("falls back to the first agent and shares one direct-model node across thinking levels", () => {
		renderTable({ agents: [agent("scout", "p/shared:high"), agent("coder", "p/shared:low")] });
		expect(screen.getByTestId("assignment-editor").getAttribute("data-selection")).toBe("agent:scout");
		const graph = screen.getByTestId("role-binding-graph");
		expect([...graph.querySelectorAll('[data-row-kind="model"]')].map((node) => node.getAttribute("data-row-name"))).toEqual(["p/shared"]);
	});

	it("filters roles and agents by effective model selector", () => {
		renderTable({
			globalRoles: { task: "p/shared" },
			agents: [agent("scout", "@task"), agent("reviewer", "p/unrelated")],
			query: "p/shared",
		});
		expect(graphNode("agent", "scout")).toBeTruthy();
		expect(graphNode("role", "task")).toBeTruthy();
		expect(graphNode("agent", "reviewer")).toBeNull();
	});
});
