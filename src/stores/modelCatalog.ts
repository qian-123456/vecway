import { create } from "zustand";
import type { Model, ModelCatalogWarning } from "../lib/contracts";
import { listModels, ompModelsContextWindowOverrides, ompModelsSetContextWindows } from "../lib/ipc";
import { type ModelOption, parseModels } from "../lib/models";
import { loadProviderWindows, loadRules, pickRule } from "../features/settings/contextWindow/core";
import { errMsg } from "../lib/dialogs";
import { toast } from "../lib/toast";
import { tNow } from "./language";

const CACHE_KEY = "ompws:cached-models";
const UNAVAILABLE_KEY = "ompws:unavailable-models";
const OPEN_CACHE_MS = 60_000;

/**
 * Last catalog persisted in localStorage. Accepts both the current shape
 * (raw `Model[]`) and the legacy parsed `ModelOption[]` (a subset of `Model`);
 * malformed entries are dropped, unusable payloads yield null.
 */
export function readCachedModels(key = CACHE_KEY): Model[] | null {
	try {
		const raw = globalThis.localStorage?.getItem(key);
		if (!raw) return null;
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return null;
		const out: Model[] = [];
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue;
			const o = item as Record<string, unknown>;
			if (typeof o.provider !== "string" || typeof o.id !== "string") continue;
			if (!o.provider || !o.id) continue;
			out.push({
				provider: o.provider,
				id: o.id,
				name: typeof o.name === "string" && o.name ? o.name : `${o.provider}/${o.id}`,
				thinking: Array.isArray(o.thinking)
					? o.thinking.filter((t): t is string => typeof t === "string")
					: undefined,
				contextWindow: typeof o.contextWindow === "number" ? o.contextWindow : null,
				reasoning: typeof o.reasoning === "boolean" ? o.reasoning : undefined,
				imageInput: typeof o.imageInput === "boolean" ? o.imageInput : undefined,
				imageReviewBlocked: o.imageReviewBlocked === true || undefined,
			});
		}
		return parsed.length === 0 || out.length > 0 ? out : null;
	} catch {
		return null;
	}
}

function writeCachedModels(models: Model[], key = CACHE_KEY): void {
	try {
		globalThis.localStorage?.setItem(key, JSON.stringify(models));
	} catch {
		// Storage full/unavailable: the in-memory catalog still works.
	}
}

const modelKey = (model: Model) => `${model.provider}\0${model.id}`;

function sameModel(a: Model, b: Model): boolean {
	return a.provider === b.provider && a.id === b.id && a.name === b.name
		&& a.contextWindow === b.contextWindow && a.reasoning === b.reasoning
		&& a.imageInput === b.imageInput && a.imageReviewBlocked === b.imageReviewBlocked
		&& (a.thinking === b.thinking || (a.thinking?.length === b.thinking?.length
			&& a.thinking?.every((level, i) => level === b.thinking?.[i]) === true));
}

interface ModelCatalogState {
	/** Most recent successful CLI result; stale results are retained for context only. */
	models: Model[] | null;
	loading: boolean;
	status: "idle" | "unverified" | "stale" | "failed";
	error: string | null;
	unavailable: Model[];
	warnings: ModelCatalogWarning[];
	refreshOnline: () => Promise<void>;
	/** Passive opens may reuse a recent CLI result. Explicit refreshes always read;
	 * confirmed mutations evict affected providers and supersede earlier reads. */
	refresh: (request?: "if-stale" | readonly string[]) => Promise<void>;
}

const cachedModels = readCachedModels();

export const useModelCatalog = create<ModelCatalogState>((set, get) => {
	let inflight: { online: boolean; promise: Promise<void> } | null = null;
	let generation = 0;
	let freshUntil = 0;
	const refresh = (reason?: "if-stale" | readonly string[], online = false) => {
		const invalidateProviders = reason === "if-stale" ? undefined : reason;
		// An ordinary read cannot satisfy an explicit online discovery request.
		if (!invalidateProviders && inflight && (!online || inflight.online)) return inflight.promise;
		if (reason === "if-stale" && get().status === "unverified" && performance.now() < freshUntil) {
			return Promise.resolve();
		}
		freshUntil = 0;
		const current = ++generation;
		if (invalidateProviders !== undefined) {
			const affected = new Set(invalidateProviders);
			const models = get().models?.filter((model) => !affected.has(model.provider)) ?? null;
			const unavailable = get().unavailable.filter((model) => !affected.has(model.provider));
			const warnings = get().warnings.filter((warning) => "provider" in warning && !affected.has(warning.provider));
			set({ models, unavailable, warnings });
			if (models !== null) writeCachedModels(models);
			writeCachedModels(unavailable, UNAVAILABLE_KEY);
		}
		set({ loading: true });
		const publish = async (list: Model[], warnings: ModelCatalogWarning[]): Promise<boolean> => {
			if (current !== generation) return false;
			// The CLI returns a new object graph on every read. Keep the existing
			// snapshot and derived picker options when even the metadata is identical.
			const baseline = get().models;
			if (baseline && get().status === "unverified" && baseline.length === list.length
				&& list.every((model, i) => sameModel(model, baseline[i]!))) {
				set({ warnings });
				return true;
			}
			const previous = new Map<string, Model>();
			if (baseline) for (const model of baseline) previous.set(modelKey(model), model);
			const unavailable = new Map<string, Model>();
			for (const model of get().unavailable) unavailable.set(modelKey(model), model);
			let added = false;
			for (const model of list) {
				const key = modelKey(model);
				if (!previous.delete(key)) added = true;
				unavailable.delete(key);
			}
			for (const [key, model] of previous) unavailable.set(key, model);
			const missing = [...unavailable.values()];
			// A manual refresh or a normal reread can discover an external provider
			// change. Sync existing processes before exposing the new selectors.
			if (added && invalidateProviders === undefined && (baseline !== null || online)) {
				await Promise.allSettled([
					import("../features/sessions/draftSession").then(({ invalidateWarmDrafts }) =>
						current === generation ? invalidateWarmDrafts() : undefined),
					import("../features/sessions/modelRegistrySync").then(({ markLiveSessionsStale }) =>
						current === generation ? markLiveSessionsStale() : undefined),
				]);
				if (current !== generation) return false;
			}
			set({ models: list, status: "unverified", error: null, warnings, unavailable: missing });
			writeCachedModels(list);
			writeCachedModels(missing, UNAVAILABLE_KEY);
			return true;
		};
		const request = (async () => {
			try {
				const { models: list, warnings = [] } = await listModels(online);
				if (!(await publish(list, warnings)) || current !== generation) return;
				const rules = loadRules();
				const providerWindows = loadProviderWindows();
				let writing = false;
				if (rules.length > 0 || Object.keys(providerWindows).length > 0) {
					try {
						const overrides = await ompModelsContextWindowOverrides();
						if (current !== generation) return;
						const explicit = new Set(overrides.map((o) => `${o.providerId}\0${o.modelId}`));
						const edits = list.flatMap((model) => {
							const window = providerWindows[model.provider] ?? pickRule(rules, model.id)?.contextWindow;
							return window != null && !explicit.has(`${model.provider}\0${model.id}`)
								? [{ providerId: model.provider, modelId: model.id, contextWindow: window }]
								: [];
						});
						if (edits.length > 0) {
							writing = true;
							await ompModelsSetContextWindows(edits, true);
							if (current !== generation) return;
							// This read is for metadata only. A second discovery pass
							// must not override the membership or diagnostics just published.
							const result = await listModels();
							if (current !== generation) return;
							const resolved = new Map<string, Model>();
							for (const model of result.models) resolved.set(modelKey(model), model);
							const models = list.map((m) => resolved.get(modelKey(m)) ?? m);
							set({ models });
							writeCachedModels(models);
						}
					} catch (error) {
						if (current !== generation) return;
						toast.error(tNow(writing ? "settingsSectionsContext.context.writeFailed" : "settingsSectionsContext.context.readOverridesFailed", { error: errMsg(error) }));
						return;
					}
				}
				freshUntil = performance.now() + OPEN_CACHE_MS;
			} catch (error) {
				if (current === generation) set({
					status: get().models === null ? "failed" : "stale",
					warnings: [],
					error: tNow("models.catalogRefreshFailed", { error: errMsg(error) }),
				});
			} finally {
				if (current === generation) {
					inflight = null;
					set({ loading: false });
				}
			}
		})();
		inflight = { online, promise: request };
		return request;
	};
	return {
		models: cachedModels,
		loading: false,
		status: cachedModels === null ? "idle" : "stale",
		error: null,
		unavailable: readCachedModels(UNAVAILABLE_KEY) ?? [],
		warnings: [],
		refresh: (reason) => refresh(reason),
		refreshOnline: () => refresh(undefined, true),
	};
});

// A single immutable catalog can feed many mounted composers and settings rows.
const optionsByCatalog = new WeakMap<Model[], ModelOption[]>();

/** Catalog as picker options; null until the first load. */
export function useModelOptions(): ModelOption[] | null {
	const models = useModelCatalog((s) => s.models);
	if (!models) return null;
	let options = optionsByCatalog.get(models);
	if (!options) {
		options = parseModels(models);
		optionsByCatalog.set(models, options);
	}
	return options;
}
