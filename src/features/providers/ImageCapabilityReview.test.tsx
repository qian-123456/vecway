// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Model, ProviderRow } from "../../lib/contracts";
import { useLanguageStore } from "../../stores/language";
import { useModelCatalog } from "../../stores/modelCatalog";
import { useOmpUpdate } from "../../stores/ompUpdate";
import { deriveImageCapabilitySuggestions, imagePairKey, readImageCapabilityIgnores } from "./imageCapabilities";
import { ImageCapabilityReview } from "./ImageCapabilityReview";
import { useProviders } from "./store";
import { useImageCapabilityNotice, useImageCapabilityState } from "./useImageCapabilities";

const ipc = vi.hoisted(() => ({
	list: vi.fn(),
	write: vi.fn(),
	probe: vi.fn(),
	confirm: vi.fn(),
	update: vi.fn(),
}));
vi.mock("../../lib/dialogs", () => ({ confirmDialog: ipc.confirm, errMsg: String }));
vi.mock("../../lib/ipc", () => ({
	ompModelImageInputOverrides: ipc.list,
	ompSetModelImageInputs: ipc.write,
	ompProviderTestImageInput: ipc.probe,
}));
vi.mock("../sessions/draftSession", () => ({ invalidateWarmDrafts: async () => {} }));
vi.mock("../sessions/modelRegistrySync", () => ({ markImageSessionsStale: async () => {} }));

const modelId = "spark-next";
function row(id: string, fields: Partial<ProviderRow> = {}): ProviderRow {
	return {
		api: "openai-completions", models: [modelId], key: { kind: "none", envVar: null, envSet: null }, sources: ["models.yml"],
		id, slug: id, displayName: null, origin: "custom", baseUrl: `https://${id}.example/v1`,
		enabled: true, testable: true, defaultBaseUrl: null, extraModels: [], authNone: true, ...fields,
	};
}
const official = row("openai", { origin: "builtin", baseUrl: "https://api.openai.com/v1", sources: ["built-in"], testable: false });
function record(provider: string, imageInput?: boolean, id = modelId): Model {
	return { provider, id, name: id, imageInput };
}

function Badge() {
	return useImageCapabilityNotice() ? <span>ATTENTION</span> : null;
}
function show(rows: ProviderRow[], catalog: Model[]) {
	useProviders.setState({ rows, loaded: true, error: null });
	useModelCatalog.setState({ models: catalog, status: "unverified" });
	return render(<><Badge /><ImageCapabilityReview /><span>供应商列表</span></>);
}

const updateState = useOmpUpdate.getState();
const nextVersion = { current: "1.0.0", latest: "2.0.0", updateAvailable: true, output: "" };
function offerUpdate() {
	useOmpUpdate.setState({ status: nextVersion, info: { found: true, version: "1.0.0", resolvedPath: "/omp", agentDir: "/agent", configPath: "/config", configExists: true }, runUpdate: ipc.update });
}
const catalogState = useModelCatalog.getState();
const providerState = useProviders.getState();
const locale = useLanguageStore.getState().locale;
beforeEach(() => {
	useLanguageStore.setState({ locale: "zh-CN" });
	ipc.list.mockResolvedValue([]);
	ipc.write.mockResolvedValue("revision");
	ipc.probe.mockResolvedValue("supported");
	useModelCatalog.setState({ refresh: vi.fn(async () => {}) });
});
afterEach(() => {
	cleanup();
	useOmpUpdate.setState(updateState);
	localStorage.clear();
	useImageCapabilityState.setState({ overrides: null, ignored: new Set(), saving: false });
	useProviders.setState(providerState);
	useModelCatalog.setState(catalogState);
	useLanguageStore.setState({ locale });
	vi.resetAllMocks();
});

describe("image capability review", () => {
	const review = async () => fireEvent.click(await screen.findByRole("button", { name: "检查并处理" }));
	const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

	it("offers an update only with findings, keeps direct review and never installs on its own", async () => {
		offerUpdate();
		show([official, row("a")], [record("openai", true), record("a", false)]);
		await screen.findByText(/新版 OMP 可能已修正/);
		expect(ipc.update).not.toHaveBeenCalled();
		click("直接处理");
		expect(screen.getByRole("button", { name: "开启图片输入" })).toBeTruthy();
		expect(ipc.confirm).not.toHaveBeenCalled();
		expect(ipc.write).not.toHaveBeenCalled();
	});

	it("respects cancellation and removes only recovered models after updating", async () => {
		offerUpdate();
		const refs = [record("openai", true), record("openai", true, "second")];
		show([official, row("a")], [...refs, record("a", false), record("a", false, "second")]);
		await screen.findByText(/涉及 1 家供应商/);
		ipc.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		await act(async () => click("更新 OMP"));
		expect(ipc.update).not.toHaveBeenCalled();
		await act(async () => click("更新 OMP"));
		expect(ipc.update).toHaveBeenCalledTimes(1);
		await act(async () => {
			useOmpUpdate.setState({ status: { ...nextVersion, updateAvailable: false } });
			useModelCatalog.setState({ models: [...refs, record("a", true), record("a", false, "second")] });
		});
		expect(screen.getByText("second 的图片输入未开启")).toBeTruthy();
		expect(screen.queryByText("更新 OMP")).toBeNull();
		act(() => useModelCatalog.setState({ models: [...refs, record("a", true), record("a", true, "second")] }));
		expect(screen.queryByRole("region")).toBeNull();
		expect(ipc.write).not.toHaveBeenCalled();
	});

	it("leaves normal batch processing available after a failed version check", async () => {
		offerUpdate();
		useOmpUpdate.setState({ error: "offline" });
		show([official, row("a")], [record("openai", true), record("a", false)]);
		await screen.findByRole("button", { name: "开启图片输入" });
		expect(screen.queryByText("更新 OMP")).toBeNull();
	});
	const edit = (providerId: string, imageInput: true | null = true) => ({ providerId, modelId, imageInput });
	it("does not suggest changes from stale declarations after a failed refresh", async () => {
		const catalog = [record("openai", true), record("a", false)];
		show([official, row("a")], catalog);
		await screen.findByRole("button", { name: "开启图片输入" });
		ipc.list.mockRejectedValueOnce(new Error("unreadable config"));
		await act(async () => { useModelCatalog.setState({ models: [...catalog] }); });
		expect(screen.queryByText("ATTENTION")).toBeNull();
		expect(screen.queryByRole("button", { name: "开启图片输入" })).toBeNull();
		await act(async () => { useModelCatalog.setState({ models: [...catalog] }); });
		expect(screen.getByText("ATTENTION")).toBeTruthy();
	});


	it("shows no management list for healthy, unknown, filtered, or manually configured models", async () => {
		ipc.list.mockResolvedValue([{ ...edit("manual"), imageInput: false }]);
		await act(async () => { show([official, row("unknown"), row("filtered"), row("manual")], [record("openai", true), record("unknown"), { ...record("filtered", false), imageReviewBlocked: true }, record("manual", false)]); });
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.queryByText("ATTENTION")).toBeNull();
		expect(screen.getByText("供应商列表")).toBeTruthy();
	});

	it("preselects all mismatches, excludes one provider, then undoes only the written pairs", async () => {
		const rows = [{ ...official, origin: "override" as const }, row("a"), row("b"), row("c")];
		show(rows, rows.map(r => record(r.id, r === rows[0])));
		await screen.findByRole("button", { name: "开启图片输入" });
		expect(screen.queryByRole("checkbox")).toBeNull();
		expect(screen.queryByText("b")).toBeNull();
		click("3 家供应商");
		fireEvent.click(screen.getByRole("checkbox", { name: "b" }));
		await act(async () => click("开启所选（2 项）"));
		expect(ipc.write).toHaveBeenCalledExactlyOnceWith([edit("a"), edit("c")], null);
		expect(ipc.probe).not.toHaveBeenCalled();
		expect(screen.getByText(/未能确认所有模型/)).toBeTruthy();
		await act(async () => click("撤销"));
		expect(ipc.write).toHaveBeenLastCalledWith([edit("a", null), edit("c", null)], "revision");
	});

	it("allows several model groups in a single change without opening any of them", async () => {
		show([official, row("a")], [record("openai", true), record("a", false), record("openai", true, "second"), record("a", false, "second")]);
		await review();
		await act(async () => click("统一开启（2 项）"));
		expect(ipc.write).toHaveBeenCalledExactlyOnceWith([edit("a"), { ...edit("a"), modelId: "second" }], null);
	});

	it("confirms charges, skips changed routes, and only reselects verified results", async () => {
		const rows = [official, row("relay-a"), row("relay-b"), row("relay-c", { testable: false }), row("relay-d")];
		show(rows, rows.map(r => record(r.id, r === official)));
		let finish!: (s: string) => void;
		ipc.probe.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce("inconclusive");
		await screen.findByRole("button", { name: "开启图片输入" });
		click("先测试");
		expect(screen.getByText(/共 3 次请求，可能计费/)).toBeTruthy();
		click("取消");
		expect(ipc.probe).not.toHaveBeenCalled();
		click("先测试");
		click("发送测试请求");
		expect(screen.getByText("正在测试 relay-a。")).toBeTruthy();
		act(() => useProviders.setState({ rows: [...rows.slice(0, -1), row("relay-d", { baseUrl: "https://changed.example" })] }));
		await act(async () => finish("supported"));
		expect(ipc.probe.mock.calls).toEqual([["relay-a", modelId], ["relay-b", modelId]]);
		expect(ipc.write).not.toHaveBeenCalled();
		expect(screen.getByText(/未能确认 relay-b/)).toBeTruthy();
		await act(async () => click("开启所选（1 项）"));
		expect(ipc.write).toHaveBeenCalledExactlyOnceWith([edit("relay-a")], null);
	});

	it("ignores only selected findings and supports undo and changed endpoints", async () => {
		const catalog = [record("openai", true), record("a", false)];
		const rows = [official, row("a")];
		show(rows, catalog);
		await screen.findByRole("button", { name: "开启图片输入" });
		click("忽略");
		expect(screen.queryByText("ATTENTION")).toBeNull();
		const ignored = readImageCapabilityIgnores(localStorage);
		expect(deriveImageCapabilitySuggestions(catalog, rows, new Set(), ignored).size).toBe(0);
		expect(deriveImageCapabilitySuggestions(catalog, [official, row("a", { baseUrl: "https://changed.example" })], new Set(), ignored).size).toBe(1);
		click("撤销");
		expect(screen.getByText("ATTENTION")).toBeTruthy();
		expect(ipc.write).not.toHaveBeenCalled();
	});

	it("does not treat a relay, customized official entry, or near-match as trusted evidence", () => {
		const rows = [official, row("source-relay"), row("target-relay")];
		const catalog = [record("openai", true, `${modelId}-2026`), record("source-relay", true), record("target-relay", false)];
		expect(deriveImageCapabilitySuggestions(catalog, rows, new Set(), new Set()).size).toBe(0);
		const exact = [record("openai", true), record("target-relay", false)];
		expect(deriveImageCapabilitySuggestions(exact, [{ ...official, baseUrl: "https://proxy.example/v1" }, rows[2]], new Set(), new Set()).size).toBe(0);
		expect(deriveImageCapabilitySuggestions(exact, rows, new Set([imagePairKey("openai", modelId)]), new Set()).size).toBe(0);
	});
});
