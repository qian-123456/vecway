import { tNow } from "../stores/language";

export interface ModelOption {
	provider: string;
	id: string;
	name: string;
	/** Thinking levels this model supports (omp `thinking` array). Empty when unknown/unsupported. */
	thinking?: string[];
	/** Context window in tokens when the catalog reports it. */
	contextWindow?: number | null;
	/** Catalog `reasoning` flag: the model can think even when `thinking` lists no levels. */
	reasoning?: boolean | null;
	/** Effective image input from OMP catalog metadata; absent when unknown. */
	imageInput?: boolean;
}

export interface CurrentModelSelection {
	/** Canonical select value: e.g. "anthropic/claude-sonnet-4-5" or "claude-sonnet-4-5" or "" */
	value: string;
	provider?: string;
	id?: string;
	label: string;
}

export interface SetModelPayload {
	type: "set_model";
	provider: string;
	modelId: string;
}

export function toModelKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Normalize omp's `thinking` field into a flat list of effort levels.
 * Accepts both shapes observed in the wild:
 *  - `omp models --json`: `["medium","high","max"]`
 *  - `get_state` / models.db cache: `{mode, efforts:[…], defaultLevel, …}`
 * Unknown/absent input → `[]`. */
export function extractThinkingLevels(thinking: unknown): string[] {
	if (Array.isArray(thinking)) {
		return thinking.filter((t): t is string => typeof t === "string");
	}
	if (thinking && typeof thinking === "object") {
		const efforts = (thinking as Record<string, unknown>).efforts;
		if (Array.isArray(efforts)) {
			return efforts.filter((t): t is string => typeof t === "string");
		}
	}
	return [];
}

/** Ascending effort order; `auto` and `off` lead, unknown levels keep their order at the end. */
const THINKING_ORDER = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** `levels` reordered as `auto`, `off`, then weakest → strongest effort. */
function sortThinkingLevels(levels: readonly string[]): string[] {
	const rank = (level: string) => {
		const i = THINKING_ORDER.indexOf(level);
		return i === -1 ? THINKING_ORDER.length : i;
	};
	return levels
		.map((level, i) => ({ level, i }))
		.sort((a, b) => rank(a.level) - rank(b.level) || a.i - b.i)
		.map((x) => x.level);
}

/** Resolve selectable thinking levels from live capabilities, then the model catalog.
 * Keep the current RPC value visible even when it is absent from known capabilities.
 * Order: `auto`, `off`, then ascending effort (`sortThinkingLevels`). */
export function resolveThinkingLevels(
	liveThinking: unknown,
	catalogLevels?: readonly string[] | null,
	currentLevel?: string | null,
): string[] {
	const liveLevels = extractThinkingLevels(liveThinking);
	const supported =
		liveLevels.length > 0
			? liveLevels
			: (catalogLevels?.filter((level) => typeof level === "string") ?? []);
	const current = currentLevel || undefined;
	if (supported.length === 0) return current ? [current] : [];

	const levels = ["auto", ...supported.filter((level) => level !== "auto")];
	if (!levels.includes("off")) levels.push("off");
	if (current && !levels.includes(current)) levels.push(current);
	return sortThinkingLevels(levels);
}

/** What the thinking chip shows for a model.
 *  - `levels`: selectable levels (omp reports them, or live/current ones exist).
 *  - `unconfigured`: reasoning-capable but no levels configured → grey chip opening model settings.
 *  - `unsupported`: the model does not think → grey, non-interactive chip. */
export type ThinkingChipState = { kind: "levels"; levels: string[] } | { kind: "unconfigured" } | { kind: "unsupported" };

/** Chip state from already-resolved levels plus the catalog `reasoning` flag. */
export function thinkingChipState(levels: readonly string[], reasoning?: boolean | null): ThinkingChipState {
	if (levels.length > 0) return { kind: "levels", levels: [...levels] };
	return reasoning === true ? { kind: "unconfigured" } : { kind: "unsupported" };
}

export function parseModels(data: unknown): ModelOption[] {
	if (!data) return [];
	const d = data as Record<string, unknown>;
	const list = Array.isArray(d)
		? d
		: Array.isArray(d.models)
		? d.models
		: Array.isArray((d.data as Record<string, unknown>)?.models)
		? (d.data as Record<string, unknown>).models
		: Array.isArray(d.data)
		? d.data
		: [];
	const out: ModelOption[] = [];
	const seen = new Set<string>();
	for (const m of Array.isArray(list) ? list : []) {
		if (!m || typeof m !== "object") continue;
		const o = m as Record<string, unknown>;
		const id = (o.id ?? o.modelId ?? o.model) as string | undefined;
		const provider = (o.provider ?? o.providerId) as string | undefined;
		if (id && provider) {
			const cleanId = String(id).trim();
			const cleanProvider = String(provider).trim();
			if (!cleanId || !cleanProvider) continue;
			const key = toModelKey(cleanProvider, cleanId);
			if (!seen.has(key)) {
				seen.add(key);
				const thinking =
					o.thinking === undefined
						? undefined
						: extractThinkingLevels(o.thinking);
				const compat = o.compat as { stripImageInput?: unknown } | null | undefined;
				const imageInput = compat?.stripImageInput === true
					? false
					: typeof o.imageInput === "boolean"
					? o.imageInput
					: Array.isArray(o.input) && o.input.every((kind) => typeof kind === "string")
					? o.input.includes("image")
					: undefined;
				out.push({
					provider: cleanProvider,
					id: cleanId,
					name: (typeof o.name === "string" && o.name.trim()) || key,
					thinking,
					contextWindow:
						typeof o.contextWindow === "number" && o.contextWindow > 0
							? o.contextWindow
							: undefined,
					reasoning: typeof o.reasoning === "boolean" ? o.reasoning : undefined,
					imageInput,
				});
			}
		}
	}
	return out;
}

/**
 * Look up a catalog entry by selector. Exact `provider/id` matches always win;
 * otherwise falls back to an unambiguous full-`id` match (covering both bare IDs
 * and slash-containing IDs such as `"agy-cli/gemini-4-hydrogen"` under `"magpie"`).
 * Never strips prefixes or guesses when multiple providers share the same `id`.
 */
export function findCatalogModel(
	selector: string,
	availableModels?: readonly ModelOption[] | null,
): ModelOption | null {
	if (!availableModels || !selector) return null;
	const exact = availableModels.find((m) => toModelKey(m.provider, m.id) === selector);
	if (exact) return exact;
	let byId: ModelOption | null = null;
	for (const m of availableModels) {
		if (m.id !== selector) continue;
		if (byId) return null;
		byId = m;
	}
	return byId;
}

/**
 * First candidate that names a model (non-empty key), resolved against the catalog.
 * `??` is not enough: a live `get_state` can carry an empty/partial `model` (`""`, `{}`)
 * that is non-nullish yet resolves to the placeholder while the session meta knows the
 * real one. An empty or unloaded catalog never matters here: a bare key resolves to
 * itself.
 */
export function pickCurrentModel(
	candidates: readonly unknown[],
	availableModels?: ModelOption[] | null,
): CurrentModelSelection {
	for (const c of candidates) {
		const r = resolveCurrentModel(c, availableModels);
		if (r.value) return r;
	}
	return resolveCurrentModel(null, availableModels);
}

export function resolveCurrentModel(
	modelState: unknown,
	availableModels?: ModelOption[] | null,
): CurrentModelSelection {
	if (!modelState) {
		return { value: "", label: tNow("models.placeholder") };
	}

	if (typeof modelState === "string") {
		const trimmed = modelState.trim();
		if (!trimmed) {
			return { value: "", label: tNow("models.placeholder") };
		}
		const matched = findCatalogModel(trimmed, availableModels);
		if (matched) {
			const key = toModelKey(matched.provider, matched.id);
			return {
				value: key,
				provider: matched.provider,
				id: matched.id,
				label: matched.id,
			};
		}
		const slashIndex = trimmed.indexOf("/");
		if (slashIndex > 0) {
			const provider = trimmed.slice(0, slashIndex).trim();
			const id = trimmed.slice(slashIndex + 1).trim();
			const key = toModelKey(provider, id);
			return {
				value: key,
				provider,
				id,
				label: key,
			};
		}
		// id only (no slash, not uniquely matched in catalog)
		return {
			value: trimmed,
			id: trimmed,
			label: trimmed,
		};
	}

	if (typeof modelState === "object") {
		const o = modelState as Record<string, unknown>;
		const rawId = (o.id ?? o.modelId ?? o.model) as string | undefined;
		const rawProvider = (o.provider ?? o.providerId) as string | undefined;
		const id = typeof rawId === "string" ? rawId.trim() : undefined;
		let provider = typeof rawProvider === "string" ? rawProvider.trim() : undefined;
		const rawName = typeof o.name === "string" ? o.name.trim() : undefined;

		if (!id && !provider) {
			return { value: "", label: tNow("models.placeholder") };
		}

		// If provider missing, resolve unambiguously from availableModels
		if (id && !provider && availableModels) {
			const matched = findCatalogModel(id, availableModels);
			if (matched) {
				const key = toModelKey(matched.provider, matched.id);
				return {
					value: key,
					provider: matched.provider,
					id: matched.id,
					label: matched.id || key,
				};
			}
		}

		// If id contains a slash (e.g. "anthropic/claude-sonnet-4-5")
		if (id && !provider && id.includes("/")) {
			const slashIndex = id.indexOf("/");
			provider = id.slice(0, slashIndex).trim();
			const cleanId = id.slice(slashIndex + 1).trim();
			const key = toModelKey(provider, cleanId);
			return {
				value: key,
				provider,
				id: cleanId,
				label: cleanId || key,
			};
		}

		if (provider && id) {
			const key = toModelKey(provider, id);
			return {
				value: key,
				provider,
				id,
				label: id || key,
			};
		}

		if (id) {
			return {
				value: id,
				id,
				label: rawName || id,
			};
		}

		if (provider) {
			return {
				value: provider,
				provider,
				label: rawName || provider,
			};
		}
	}

	return { value: "", label: tNow("models.placeholder") };
}

export function buildSetModelPayload(
	selectedValue: string,
	availableModels?: ModelOption[] | null,
): SetModelPayload | null {
	const trimmed = selectedValue.trim();
	if (!trimmed) return null;

	const matched = findCatalogModel(trimmed, availableModels);
	if (matched) {
		return {
			type: "set_model",
			provider: matched.provider,
			modelId: matched.id,
		};
	}

	const slashIndex = trimmed.indexOf("/");
	if (slashIndex > 0) {
		const provider = trimmed.slice(0, slashIndex).trim();
		const modelId = trimmed.slice(slashIndex + 1).trim();
		if (provider && modelId) {
			return {
				type: "set_model",
				provider,
				modelId,
			};
		}
	}

	return null;
}
