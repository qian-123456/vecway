// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderRow } from "../../lib/contracts";
import { confirmDialog } from "../../lib/dialogs";
import { providerFetchModels, providerTestModel } from "../../lib/ipc";
import { tNow } from "../../stores/language";

const upsert = vi.hoisted(() => vi.fn(async (_config: unknown, _key: unknown) => makeProvider()));
const saveBuiltin = vi.hoisted(() => vi.fn(async () => ({})));
const runModelTest = vi.hoisted(() => vi.fn(async (_providerId: string, _modelId: string) => {}));
const ompModelsSetContextWindows = vi.hoisted(() => vi.fn(async () => {}));
let rows: ProviderRow[] = [];

vi.mock("./store", () => ({
	useProviders: (select: (state: unknown) => unknown) =>
		select({
			rows,
			upsert,
			saveBuiltin,
			runModelTest,
			tests: {},
			modelTests: {},
		}),
}));
vi.mock("../../lib/ipc", () => ({
	providerFetchModels: vi.fn(),
	providerReadEnvFile: vi.fn(),
	providerTestModel: vi.fn(),
	listModels: vi.fn(async () => ({ models: [], source: "cli", completeness: "unverified" })),
	ompModelsSetContextWindows,
}));
vi.mock("../../stores/modelCatalog", () => ({
	useModelCatalog: Object.assign((select: (state: { models: [] }) => unknown) => select({ models: [] }), {
		getState: () => ({ refresh: vi.fn(async () => {}) }),
	}),
}));
vi.mock("../../lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../../lib/dialogs", () => ({ confirmDialog: vi.fn(async () => true), errMsg: String }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/u" }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import { loadProviderWindows, setProviderWindow } from "../settings/contextWindow/core";
import { ProviderDialog } from "./ProviderDialog";

vi.stubGlobal(
	"ResizeObserver",
	class {
		observe() {}
		unobserve() {}
		disconnect() {}
	},
);

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	rows = [];
	localStorage.clear();
});

function makeProvider(overrides: Partial<ProviderRow> = {}): ProviderRow {
	return {
		id: "custom-gw",
		displayName: "Custom Gateway",
		origin: "custom",
		baseUrl: "https://api.example.com/v1",
		defaultBaseUrl: null,
		api: "openai-completions",
		models: ["gpt-4o", "claude-3-7-sonnet", "gpt-4.1"],
		extraModels: [],
		authNone: false,
		key: { kind: "inline", masked: "sk-***" },
		testable: true,
		enabled: true,
		discoveryType: null,
		...overrides,
	} as unknown as ProviderRow;
}

function enterCustomProvider() {
	fireEvent.change(screen.getByLabelText(tNow("providers.nameLabel")), { target: { value: "custom-gw" } });
	fireEvent.change(screen.getByLabelText(tNow("providers.urlLabel")), { target: { value: "https://api.example.com/v1" } });
	fireEvent.change(screen.getByLabelText(tNow("providers.newModelInputAria")), { target: { value: "gpt-4o" } });
}

describe("ProviderDialog credentials and saving", () => {
	it.each(["plain", "env"] as const)("does not save when Enter is pressed in the %s credential input", async (mode) => {
		const onClose = vi.fn();
		render(<ProviderDialog target={{ mode: "add" }} onClose={onClose} />);
		enterCustomProvider();
		if (mode === "env") fireEvent.click(screen.getByRole("radio", { name: tNow("providers.keyModeEnvShort") }));
		const keyInput = screen.getByLabelText(tNow("providers.apiKeyLabel"));
		fireEvent.change(keyInput, { target: { value: "sk-example" } });
		if (mode === "env") {
			fireEvent.click(screen.getByRole("button", { name: tNow("providers.envVarModifyBtn") }));
			const envInput = screen.getByLabelText(tNow("providers.envNameLabel"));
			fireEvent.change(envInput, { target: { value: "GW_KEY" } });
			await act(async () => {
				fireEvent.keyDown(envInput, { key: "Enter" });
			});
			expect(upsert).not.toHaveBeenCalled();
		} else {
			await act(async () => {
				fireEvent.keyDown(keyInput, { key: "Enter" });
			});
			expect(upsert).not.toHaveBeenCalled();
		}

		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(upsert).toHaveBeenCalledTimes(1);
	});

	it("does not flag the committed row as a duplicate during save or after a follow-up failure", async () => {
		const row = makeProvider({ models: ["gpt-4o"] });
		let finishUpsert!: (row: ProviderRow) => void;
		upsert.mockImplementationOnce(() => new Promise((resolve) => { finishUpsert = resolve; }));
		ompModelsSetContextWindows.mockRejectedValueOnce(new Error("context window write failed"));
		const onClose = vi.fn();
		const { rerender } = render(<ProviderDialog target={{ mode: "add" }} onClose={onClose} />);
		enterCustomProvider();
		fireEvent.change(screen.getByLabelText(tNow("providers.colContextWindow")), { target: { value: "128000" } });
		const save = screen.getByRole<HTMLButtonElement>("button", { name: tNow("common.save") });
		fireEvent.click(save);
		await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
		expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ originalId: null, id: row.id }), null);

		// The store publishes the saved row before returning from upsert.
		rows = [row];
		rerender(<ProviderDialog target={{ mode: "add" }} onClose={onClose} />);
		const duplicate = tNow("providers.duplicateIdError", { id: row.id });
		expect(save.disabled).toBe(true);
		expect(screen.queryByText(duplicate)).toBeNull();

		finishUpsert(row);
		expect(await screen.findByText(/context window write failed/)).toBeTruthy();
		expect(onClose).not.toHaveBeenCalled();
		expect(screen.queryByText(duplicate)).toBeNull();

		upsert.mockResolvedValueOnce(row);
		fireEvent.click(save);
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(upsert).toHaveBeenLastCalledWith(expect.objectContaining({ originalId: row.id, id: row.id }), null);
	});

	it("auto-derives env var name, edits it inline, fetches models, and saves both env name and encrypted secret", async () => {
		vi.mocked(providerFetchModels).mockResolvedValue([]);
		const onClose = vi.fn();
		render(<ProviderDialog target={{ mode: "add" }} onClose={onClose} />);
		enterCustomProvider();
		fireEvent.click(screen.getByRole("radio", { name: tNow("providers.keyModeEnvShort") }));

		// Auto-derived from provider id "custom-gw" -> "CUSTOM_GW_API_KEY"
		expect(screen.getByRole("button", { name: "CUSTOM_GW_API_KEY" })).toBeTruthy();

		// Inline edit the env var name via 「修改」
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.envVarModifyBtn") }));
		const env = screen.getByLabelText<HTMLInputElement>(tNow("providers.envNameLabel"));
		fireEvent.change(env, { target: { value: "custom-gw-key" } });
		expect(env.value).toBe("CUSTOM_GW_KEY");
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.envVarDoneBtn") }));
		expect(screen.getByRole("button", { name: "CUSTOM_GW_KEY" })).toBeTruthy();

		// Saving a new provider in env mode without a key shows a clear validation error
		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));
		expect(screen.getByRole("alert").textContent).toContain(tNow("providers.envSecretRequired"));
		expect(upsert).not.toHaveBeenCalled();

		// Main API key input works for show/hide, model fetch, and vault encryption on save
		const keyInput = screen.getByLabelText<HTMLInputElement>(tNow("providers.apiKeyLabel"));
		expect(keyInput.type).toBe("password");
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.showKey") }));
		expect(keyInput.type).toBe("text");
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.hideKey") }));
		expect(keyInput.type).toBe("password");

		const fetchModels = screen.getByRole("button", { name: tNow("providers.fetchModelsBtn") });
		const closePicker = async () => {
			const picker = await screen.findByRole("dialog", { name: tNow("providers.pickerTitle", { count: 0 }) });
			fireEvent.click(within(picker).getByRole("button", { name: tNow("common.cancel") }));
		};
		fireEvent.click(fetchModels);
		await closePicker();
		expect(providerFetchModels).toHaveBeenLastCalledWith("https://api.example.com/v1", "openai-completions", null, null, "CUSTOM_GW_KEY");

		fireEvent.change(keyInput, { target: { value: " sk-vault-secret " } });
		fireEvent.click(fetchModels);
		await closePicker();
		expect(providerFetchModels).toHaveBeenLastCalledWith("https://api.example.com/v1", "openai-completions", "sk-vault-secret", null, "CUSTOM_GW_KEY");

		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: "custom-gw" }), "CUSTOM_GW_KEY", "sk-vault-secret");
	});

	it.each(["pickerAppend", "pickerReplace"] as const)("preserves discovered input when saving after %s", async (action) => {
		const row = makeProvider({ models: [{ id: "gpt-test-fixed", input: ["text"] }] });
		vi.mocked(providerFetchModels).mockResolvedValue([
			{ id: "gpt-test-fixed", kind: "chat", input: ["text", "image"] },
			{ id: "gpt-test-new", kind: "chat", input: ["text", "image"] },
			{ id: "gpt-test-unknown", kind: "chat" },
		]);
		const onClose = vi.fn();
		render(<ProviderDialog target={{ mode: "edit", row }} onClose={onClose} />);
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.fetchModelsBtn") }));
		const picker = within(await screen.findByRole("dialog", { name: tNow("providers.pickerTitle", { count: 3 }) }));
		for (const id of ["gpt-test-fixed", "gpt-test-new", "gpt-test-unknown"]) {
			fireEvent.click(picker.getByText(id));
		}
		fireEvent.click(picker.getByRole("button", { name: tNow(`providers.${action}`) }));
		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
			models: [
				{ id: "gpt-test-fixed", input: ["text"] },
				{ id: "gpt-test-new", input: ["text", "image"] },
				"gpt-test-unknown",
			],
		}), null);
	});

	it("prompts for discarded changes when a new secret is entered in env mode, and keeps typed key across plain/env switch", async () => {
		const row = makeProvider({ key: { kind: "envVar", envVar: "GW_KEY", envSet: true } });
		const onClose = vi.fn();
		render(<ProviderDialog target={{ mode: "edit", row }} onClose={onClose} />);
		const keyInput = screen.getByLabelText<HTMLInputElement>(tNow("providers.apiKeyLabel"));
		expect(keyInput.placeholder).toBe(tNow("providers.keepUnchangedPlaceholder"));
		fireEvent.change(keyInput, { target: { value: "sk-new-secret" } });

		// Switching from env to direct preserves the typed key
		fireEvent.click(screen.getByRole("radio", { name: tNow("providers.keyModeDirectShort") }));
		expect(screen.getByLabelText<HTMLInputElement>(tNow("providers.apiKeyLabel")).value).toBe("sk-new-secret");

		// Dismissing prompts confirmation because a new key was entered
		fireEvent.click(screen.getByRole("button", { name: tNow("common.cancel") }));
		await waitFor(() => expect(confirmDialog).toHaveBeenCalledTimes(1));
	});
});

describe("ProviderDialog model search and scoped batch actions", () => {
	it("filters models in real time, updates matched/total pill, and supports empty-filter recovery", () => {
		render(<ProviderDialog target={{ mode: "edit", row: makeProvider() }} onClose={vi.fn()} />);

		expect(screen.getByText("3")).toBeTruthy();
		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria")) as HTMLInputElement;

		fireEvent.change(searchInput, { target: { value: "GPT" } });
		expect(screen.getByText("2 / 3")).toBeTruthy();
		expect(screen.getByDisplayValue("gpt-4o")).toBeTruthy();
		expect(screen.getByDisplayValue("gpt-4.1")).toBeTruthy();
		expect(screen.queryByDisplayValue("claude-3-7-sonnet")).toBeNull();

		fireEvent.change(searchInput, { target: { value: "does-not-exist" } });
		expect(screen.getByText("0 / 3")).toBeTruthy();
		expect(screen.getByText(tNow("providers.noMatchingModels"))).toBeTruthy();
		expect((screen.getByLabelText(tNow("providers.colContextWindow")) as HTMLInputElement).disabled).toBe(true);
		expect((screen.getByLabelText(tNow("providers.batchMaxTokensAria")) as HTMLInputElement).disabled).toBe(true);

		fireEvent.click(screen.getByText(tNow("providers.clearModelSearchBtn")));
		expect(searchInput.value).toBe("");
		expect(screen.getByText("3")).toBeTruthy();
		expect(screen.getByDisplayValue("claude-3-7-sonnet")).toBeTruthy();
	});

	it("clears search when adding a non-matching model via the bottom add bar", () => {
		render(<ProviderDialog target={{ mode: "edit", row: makeProvider() }} onClose={vi.fn()} />);
		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria")) as HTMLInputElement;

		fireEvent.change(searchInput, { target: { value: "claude" } });
		expect(screen.getByText("1 / 3")).toBeTruthy();

		fireEvent.change(screen.getByLabelText(tNow("providers.newModelInputAria")), {
			target: { value: "gemini-2.5-pro" },
		});
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.addModelBtn") }));

		expect(searchInput.value).toBe("");
		expect(screen.getByDisplayValue("gemini-2.5-pro")).toBeTruthy();
		expect(screen.getByText("4")).toBeTruthy();
	});

	it("preserves original row indices when editing and deleting filtered rows", () => {
		render(<ProviderDialog target={{ mode: "edit", row: makeProvider() }} onClose={vi.fn()} />);
		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria"));

		// Filter to index 2 ("gpt-4.1") and edit its context window
		fireEvent.change(searchInput, { target: { value: "4.1" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.contextWindowAria", { index: 3 })), {
			target: { value: "1000000" },
		});

		fireEvent.change(searchInput, { target: { value: "" } });
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 1 })) as HTMLInputElement).value).toBe("");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 2 })) as HTMLInputElement).value).toBe("");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 3 })) as HTMLInputElement).value).toBe("1000000");

		// Filter to index 1 ("claude-3-7-sonnet") and delete it
		fireEvent.change(searchInput, { target: { value: "claude" } });
		fireEvent.click(screen.getByLabelText(tNow("providers.deleteModelAria", { index: 2 })));

		fireEvent.change(searchInput, { target: { value: "" } });
		expect(screen.getByDisplayValue("gpt-4o")).toBeTruthy();
		expect(screen.queryByDisplayValue("claude-3-7-sonnet")).toBeNull();
		expect(screen.getByDisplayValue("gpt-4.1")).toBeTruthy();
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 2 })) as HTMLInputElement).value).toBe("1000000");
	});

	it("scopes batch adjust and batch clear to filtered rows without changing provider default window", async () => {
		setProviderWindow("custom-gw", 200000);
		const provider = makeProvider({
			models: [
				{ id: "gpt-4o", contextWindow: 128000, maxTokens: 4096 },
				{ id: "claude-3-7-sonnet", contextWindow: 200000, maxTokens: 8192 },
				{ id: "gpt-4.1", contextWindow: 128000, maxTokens: 4096 },
			],
		});
		render(<ProviderDialog target={{ mode: "edit", row: provider }} onClose={vi.fn()} />);

		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria"));
		const batchCtxInput = screen.getByLabelText(tNow("providers.colContextWindow")) as HTMLInputElement;
		const batchMaxInput = screen.getByLabelText(tNow("providers.batchMaxTokensAria")) as HTMLInputElement;

		expect(batchCtxInput.value).toBe("200000");

		fireEvent.change(searchInput, { target: { value: "gpt" } });
		expect(screen.getByText(tNow("providers.batchAdjustMatchedLabel", { count: 2 }))).toBeTruthy();
		expect(batchCtxInput.value).toBe("");
		expect(batchMaxInput.value).toBe("");

		fireEvent.change(batchCtxInput, { target: { value: "256000" } });
		fireEvent.change(batchMaxInput, { target: { value: "16384" } });

		// Clear search: only matched rows changed, provider-level batch input restored to 200000
		fireEvent.change(searchInput, { target: { value: "" } });
		expect(batchCtxInput.value).toBe("200000");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 1 })) as HTMLInputElement).value).toBe("256000");
		expect((screen.getByLabelText(tNow("providers.maxTokensAria", { index: 1 })) as HTMLInputElement).value).toBe("16384");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 2 })) as HTMLInputElement).value).toBe("200000");
		expect((screen.getByLabelText(tNow("providers.maxTokensAria", { index: 2 })) as HTMLInputElement).value).toBe("8192");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 3 })) as HTMLInputElement).value).toBe("256000");
		expect((screen.getByLabelText(tNow("providers.maxTokensAria", { index: 3 })) as HTMLInputElement).value).toBe("16384");

		// Save and verify provider default window was NOT overwritten and ompModelsSetContextWindows was NOT called
		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));
		await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
		expect(upsert.mock.calls[0][0]).toMatchObject({
			id: "custom-gw",
			models: [
				{ id: "gpt-4o", contextWindow: 256000, maxTokens: 16384 },
				{ id: "claude-3-7-sonnet", contextWindow: 200000, maxTokens: 8192 },
				{ id: "gpt-4.1", contextWindow: 256000, maxTokens: 16384 },
			],
		});
		expect(ompModelsSetContextWindows).not.toHaveBeenCalled();
		expect(loadProviderWindows()["custom-gw"]).toBe(200000);
	});

	it("scopes batch clear to matched rows only when filtering", () => {
		const provider = makeProvider({
			models: [
				{ id: "gpt-4o", contextWindow: 128000, maxTokens: 4096 },
				{ id: "claude-3-7-sonnet", contextWindow: 200000, maxTokens: 8192 },
			],
		});
		render(<ProviderDialog target={{ mode: "edit", row: provider }} onClose={vi.fn()} />);

		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria"));
		fireEvent.change(searchInput, { target: { value: "gpt" } });

		fireEvent.click(screen.getByRole("button", { name: tNow("providers.batchClearBtn") }));

		fireEvent.change(searchInput, { target: { value: "" } });
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 1 })) as HTMLInputElement).value).toBe("");
		expect((screen.getByLabelText(tNow("providers.maxTokensAria", { index: 1 })) as HTMLInputElement).value).toBe("");
		expect((screen.getByLabelText(tNow("providers.contextWindowAria", { index: 2 })) as HTMLInputElement).value).toBe("200000");
		expect((screen.getByLabelText(tNow("providers.maxTokensAria", { index: 2 })) as HTMLInputElement).value).toBe("8192");
	});

	it("probes only filtered models and shows matched count on the probe button", async () => {
		render(<ProviderDialog target={{ mode: "edit", row: makeProvider() }} onClose={vi.fn()} />);

		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria"));
		fireEvent.change(searchInput, { target: { value: "gpt" } });

		const probeBtn = screen.getByRole("button", { name: tNow("providers.probeMatchedBtn", { count: 2 }) });
		fireEvent.click(probeBtn);

		await waitFor(() => expect(runModelTest).toHaveBeenCalledTimes(2));
		expect(runModelTest).toHaveBeenCalledWith("custom-gw", "gpt-4o");
		expect(runModelTest).toHaveBeenCalledWith("custom-gw", "gpt-4.1");
		expect(runModelTest).not.toHaveBeenCalledWith("custom-gw", "claude-3-7-sonnet");
	});

	it("resets model search when dialog target switches to another provider", () => {
		const { rerender } = render(
			<ProviderDialog target={{ mode: "edit", row: makeProvider({ id: "provider-a" }) }} onClose={vi.fn()} />,
		);
		const searchInput = screen.getByLabelText(tNow("providers.modelSearchAria")) as HTMLInputElement;
		fireEvent.change(searchInput, { target: { value: "gpt" } });
		expect(searchInput.value).toBe("gpt");

		rerender(
			<ProviderDialog target={{ mode: "edit", row: makeProvider({ id: "provider-b" }) }} onClose={vi.fn()} />,
		);
		expect((screen.getByLabelText(tNow("providers.modelSearchAria")) as HTMLInputElement).value).toBe("");
	});

	it("locks protocol when a preset determines it, shows blur validation, and allows undoing preset switch with unsaved edits", () => {
		render(<ProviderDialog target={{ mode: "add" }} onClose={vi.fn()} />);

		const nameInput = screen.getByLabelText(tNow("providers.nameLabel")) as HTMLInputElement;
		fireEvent.focus(nameInput);
		fireEvent.blur(nameInput);
		expect(screen.getByText(tNow("providers.missingFieldsError", { fields: tNow("providers.fieldName") }))).toBeTruthy();

		// User enters unsaved edits, then picks a preset (Anthropic) -> protocol locks + Undo banner appears.
		fireEvent.change(nameInput, { target: { value: "my-custom-provider" } });
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.startFromPreset") }));
		fireEvent.click(screen.getByRole("button", { name: "Anthropic" }));

		expect(nameInput.value).toBe("anthropic");
		expect(screen.getByText(tNow("providers.presetProtocolLocked"))).toBeTruthy();
		expect(screen.getByText(tNow("providers.presetSwitchedNotice", { name: "Anthropic" }))).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: tNow("common.undo") }));
		expect(nameInput.value).toBe("my-custom-provider");
		expect(screen.queryByText(tNow("providers.presetProtocolLocked"))).toBeNull();
	});
});

describe("ProviderDialog unsaved & draft model probing", () => {
	it("probes individual models and batch-probes before saving a new provider", async () => {
		vi.mocked(providerTestModel).mockResolvedValue({ ok: true, latencyMs: 120, detail: "模型可用 · 200 OK" });
		render(<ProviderDialog target={{ mode: "add" }} onClose={vi.fn()} />);

		// Without URL, batch probe is disabled with clear reason
		const batchBtn = screen.getByRole<HTMLButtonElement>("button", { name: tNow("providers.probeAllBtn") });
		expect(batchBtn.disabled).toBe(true);
		expect(batchBtn.title).toBe(tNow("providers.probeNeedUrl"));

		// Fill URL, key (env mode), and add two models without saving
		fireEvent.change(screen.getByLabelText(tNow("providers.nameLabel")), { target: { value: "subQ" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.urlLabel")), { target: { value: "https://subq.example/v1" } });
		fireEvent.click(screen.getByRole("radio", { name: tNow("providers.keyModeEnvShort") }));
		fireEvent.change(screen.getByLabelText(tNow("providers.apiKeyLabel")), { target: { value: "sk-subq-draft" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.newModelInputAria")), { target: { value: "gpt-4o, claude-3-7-sonnet" } });
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.addModelBtn") }));

		expect(batchBtn.disabled).toBe(false);

		// Individual model test before saving
		const singleBtn = screen.getByRole<HTMLButtonElement>("button", { name: tNow("providers.testModelAria", { id: "gpt-4o" }) });
		expect(singleBtn.disabled).toBe(false);
		fireEvent.click(singleBtn);
		await waitFor(() =>
			expect(providerTestModel).toHaveBeenCalledWith("", "gpt-4o", {
				baseUrl: "https://subq.example/v1",
				api: "openai-completions",
				apiKey: "sk-subq-draft",
				envVar: "SUBQ_API_KEY",
				authNone: false,
			}),
		);
		expect(await screen.findByText(tNow("providers.modelTestOk"))).toBeTruthy();

		// Changing Base URL clears stale draft probe results
		fireEvent.change(screen.getByLabelText(tNow("providers.urlLabel")), { target: { value: "https://subq-v2.example/v1" } });
		expect(screen.queryByText(tNow("providers.modelTestOk"))).toBeNull();

		// Batch probe uses updated unsaved URL
		vi.mocked(providerTestModel).mockClear();
		fireEvent.click(batchBtn);
		await waitFor(() => expect(providerTestModel).toHaveBeenCalledTimes(2));
		expect(providerTestModel).toHaveBeenCalledWith("", "gpt-4o", expect.objectContaining({ baseUrl: "https://subq-v2.example/v1" }));
		expect(providerTestModel).toHaveBeenCalledWith("", "claude-3-7-sonnet", expect.objectContaining({ baseUrl: "https://subq-v2.example/v1" }));
	});

	it("uses draft probe when editing an existing provider with unsaved changes", async () => {
		vi.mocked(providerTestModel).mockResolvedValue({ ok: true, latencyMs: 85, detail: "模型可用 · 200 OK" });
		render(<ProviderDialog target={{ mode: "edit", row: makeProvider() }} onClose={vi.fn()} />);

		fireEvent.change(screen.getByLabelText(tNow("providers.urlLabel")), { target: { value: "https://relay.example/v1" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.apiKeyLabel")), { target: { value: "sk-relay" } });

		fireEvent.click(screen.getByRole("button", { name: tNow("providers.testModelAria", { id: "gpt-4o" }) }));
		await waitFor(() =>
			expect(providerTestModel).toHaveBeenCalledWith("custom-gw", "gpt-4o", {
				baseUrl: "https://relay.example/v1",
				api: "openai-completions",
				apiKey: "sk-relay",
				envVar: null,
				authNone: false,
			}),
		);
		expect(runModelTest).not.toHaveBeenCalled();
	});
});

describe("ProviderDialog env var collision avoidance and sharing notices", () => {
	it("auto-suffixes colliding similar provider names and supports sharing or switching back to separate variable", async () => {
		rows = [
			makeProvider({
				id: "my_api",
				displayName: "my_api",
				key: { kind: "envVar", envVar: "MY_API_API_KEY", envSet: true } as ProviderRow["key"],
			}),
		];
		const onClose = vi.fn();
		render(<ProviderDialog target={{ mode: "add" }} onClose={onClose} />);

		// Similar name `my-api` normalizes to `MY_API_API_KEY` which is taken by `my_api`
		fireEvent.change(screen.getByLabelText(tNow("providers.nameLabel")), { target: { value: "my-api" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.urlLabel")), { target: { value: "https://my-api.example/v1" } });
		fireEvent.click(screen.getByRole("radio", { name: tNow("providers.keyModeEnvShort") }));

		// Auto-suffixed to MY_API_API_KEY_2 with inline info notice
		expect(screen.getByRole("button", { name: "MY_API_API_KEY_2" })).toBeTruthy();
		expect(
			screen.getByText(
				tNow("providers.envAutoSuffixedNotice", {
					base: "MY_API_API_KEY",
					owners: "my_api",
					next: "MY_API_API_KEY_2",
				}),
			),
		).toBeTruthy();

		// Click "改为共用原变量": switches to MY_API_API_KEY, allows leaving key empty to reuse stored secret
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.envShareOriginalBtn") }));
		expect(screen.getByRole("button", { name: "MY_API_API_KEY" })).toBeTruthy();
		expect(
			screen.getByText(
				tNow("providers.envSharedReuseNotice", {
					name: "MY_API_API_KEY",
					owners: "my_api",
				}),
			),
		).toBeTruthy();
		expect((screen.getByLabelText(tNow("providers.apiKeyLabel")) as HTMLInputElement).placeholder).toBe(
			tNow("providers.keepSharedEnvPlaceholder", { names: "my_api" }),
		);

		// Typing a new key switches notice to overwrite warning
		fireEvent.change(screen.getByLabelText(tNow("providers.apiKeyLabel")), { target: { value: "sk-updated" } });
		expect(
			screen.getByText(
				tNow("providers.envSharedOverwriteNotice", {
					name: "MY_API_API_KEY",
					owners: "my_api",
				}),
			),
		).toBeTruthy();

		// Clicking "改为独立变量名" restores MY_API_API_KEY_2
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.envUseIndependentBtn") }));
		expect(screen.getByRole("button", { name: "MY_API_API_KEY_2" })).toBeTruthy();

		// Switch back to shared with blank key, add model, and save -> succeeds without envSecret
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.envShareOriginalBtn") }));
		fireEvent.change(screen.getByLabelText(tNow("providers.apiKeyLabel")), { target: { value: "" } });
		fireEvent.change(screen.getByLabelText(tNow("providers.newModelInputAria")), { target: { value: "gpt-4o" } });
		fireEvent.click(screen.getByRole("button", { name: tNow("providers.addModelBtn") }));
		fireEvent.click(screen.getByRole("button", { name: tNow("common.save") }));

		await waitFor(() => expect(upsert).toHaveBeenCalledTimes(1));
		expect(upsert).toHaveBeenCalledWith(
			expect.objectContaining({ id: "my-api", baseUrl: "https://my-api.example/v1" }),
			"MY_API_API_KEY",
		);
	});
});
