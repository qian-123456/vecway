// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelOption } from "../../lib/models";
import { useModelCatalog } from "../../stores/modelCatalog";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { ModelRulesSection } from "./ModelRulesSection";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.reject(new Error("no tauri"))) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(() => Promise.resolve(() => {})), emit: vi.fn() }));
vi.mock("../../lib/ipc", () => ({
	ompConfigList: vi.fn().mockResolvedValue([]),
}));

const MOCK_MODELS: ModelOption[] = [
	{
		provider: "sub2api-gpt-pro",
		id: "gpt-5.6-luna",
		name: "GPT 5.6 Luna",
		thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
	},
	{
		provider: "ZZZ Pro",
		id: "gpt-5.6-luna",
		name: "GPT 5.6 Luna",
		thinking: ["minimal", "low", "medium", "high", "xhigh", "max"],
	},
	{
		provider: "openai",
		id: "gpt-5",
		name: "GPT 5",
		thinking: ["low", "medium", "high"],
	},
];

// jsdom lacks ResizeObserver, which FloatingLayer uses for positioning.
globalThis.ResizeObserver ??= class {
	observe() {}
	unobserve() {}
	disconnect() {}
} as unknown as typeof ResizeObserver;

afterEach(cleanup);

const KEY = "CTAI-luna+plus/gpt-5.6-luna";

function renderEditor(items: string[] | undefined, onWrite = vi.fn().mockResolvedValue(undefined)) {
	useModelCatalog.setState({ loading: false, refresh: async () => {} });
	render(
		<FallbackChainEditor
			chainKey={KEY}
			value={items}
			models={MOCK_MODELS}
			roleIds={["default"]}
			onWrite={onWrite}
			onCollapse={vi.fn()}
			unsetTitle="未设置"
			emptyTitle="不回退"
		/>,
	);
}

const thinkingSelects = () =>
	(screen.getAllByRole("combobox") as HTMLSelectElement[]).filter((s) =>
		Array.from(s.options).some((o) => o.text === "沿用出错那一轮"),
	);

/** Open the grouped model picker of an entry row, search and pick the first hit with Enter. */
function pickInRow(currentLabel: string, query: string) {
	fireEvent.click(screen.getByRole("button", { name: currentLabel }));
	const box = screen.getByPlaceholderText(/搜索模型/);
	fireEvent.change(box, { target: { value: query } });
	fireEvent.keyDown(box, { key: "Enter" });
}

describe("FallbackChainEditor grouped model picker", () => {
	it("shows the selector on the picker button and keeps the thinking level in its own select", () => {
		renderEditor(["sub2api-gpt-pro/gpt-5.6-luna:xhigh", "ZZZ Pro/gpt-5.6-luna:xhigh"]);
		expect(screen.queryByPlaceholderText(/供应商\/模型/)).toBeNull();
		expect(screen.getByRole("button", { name: "sub2api-gpt-pro/gpt-5.6-luna" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "ZZZ Pro/gpt-5.6-luna" })).toBeTruthy();
		const selects = thinkingSelects();
		expect(selects).toHaveLength(2);
		expect(selects.map((s) => s.value)).toEqual(["xhigh", "xhigh"]);
	});

	it("changing the thinking dropdown serializes selector:level on apply", async () => {
		const onWrite = vi.fn().mockResolvedValue(undefined);
		renderEditor(["sub2api-gpt-pro/gpt-5.6-luna:xhigh"], onWrite);
		fireEvent.change(screen.getByDisplayValue("xhigh"), { target: { value: "medium" } });
		fireEvent.click(screen.getByRole("button", { name: "应用" }));
		await waitFor(() => expect(onWrite).toHaveBeenLastCalledWith(KEY, ["sub2api-gpt-pro/gpt-5.6-luna:medium"]));
	});

	it("picking another model in the grouped picker keeps the chosen thinking level", async () => {
		const onWrite = vi.fn().mockResolvedValue(undefined);
		renderEditor(["sub2api-gpt-pro/gpt-5.6-luna:xhigh"], onWrite);
		pickInRow("sub2api-gpt-pro/gpt-5.6-luna", "ZZZ Pro");
		expect(screen.getByRole("button", { name: "ZZZ Pro/gpt-5.6-luna" })).toBeTruthy();
		expect(thinkingSelects()[0].value).toBe("xhigh");
		fireEvent.click(screen.getByRole("button", { name: "应用" }));
		await waitFor(() => expect(onWrite).toHaveBeenLastCalledWith(KEY, ["ZZZ Pro/gpt-5.6-luna:xhigh"]));
	});

	it("offers the picked model's own catalog thinking levels", () => {
		renderEditor(["sub2api-gpt-pro/gpt-5.6-luna"]);
		pickInRow("sub2api-gpt-pro/gpt-5.6-luna", "openai/gpt-5");
		const levels = Array.from(thinkingSelects()[0].options).map((o) => o.value);
		expect(levels).toEqual(["", "off", "low", "medium", "high"]);
	});

	it("applies manually entered model and wildcard selectors with a spaced provider unchanged", async () => {
		const onWrite = vi.fn().mockResolvedValue(undefined);
		renderEditor(undefined, onWrite);
		pickInRow("添加备用模型", "Private Gateway/org/gpt-5:high");
		pickInRow("添加备用模型", "Private Gateway/org/*");
		fireEvent.click(screen.getByRole("button", { name: "应用" }));
		await waitFor(() => expect(onWrite).toHaveBeenCalledWith(KEY, ["Private Gateway/org/gpt-5:high", "Private Gateway/org/*"]));
	});

	it("writes an explicit empty list when disabling an unset chain", async () => {
		const onWrite = vi.fn().mockResolvedValue(undefined);
		renderEditor(undefined, onWrite);
		fireEvent.click(screen.getByRole("radio", { name: "不回退" }));
		await waitFor(() => expect(onWrite).toHaveBeenCalledWith(KEY, []));
	});
});

describe("ModelRulesSection", () => {
	it.each(["Private Gateway/org/gpt-5", "Private Gateway/*", "Private Gateway/org/*"])(
		"saves the manually entered rule key %s unchanged",
		async (key) => {
			const onWrite = vi.fn().mockResolvedValue(undefined);
			useModelCatalog.setState({ loading: false, refresh: async () => {} });
			render(<ModelRulesSection chains={{}} inherited={null} models={MOCK_MODELS} roleIds={[]} query="" onWrite={onWrite} />);
			pickInRow("选择要设规则的模型", key);
			fireEvent.click(screen.getByRole("radio", { name: "不回退" }));
			await waitFor(() => expect(onWrite).toHaveBeenCalledWith(key, []));
		},
	);
});
