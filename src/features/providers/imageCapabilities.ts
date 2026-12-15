import type { Model, ProviderRow } from "../../lib/contracts";
import { modelEntryId } from "./modelEntry";
import { presetById } from "./presets";

export const imagePairKey = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId]);

export interface ImageCapabilitySuggestion {
	provider: ProviderRow;
	modelId: string;
	fingerprint: string;
	references: readonly string[];
}

const OFFICIAL_REFERENCES: Readonly<Record<string, true>> = { openai: true, anthropic: true, google: true };

function officialReference(row: ProviderRow): boolean {
	return OFFICIAL_REFERENCES[row.id] === true
		&& (row.origin === "builtin" || (row.origin === "override" && !row.extraModels.length))
		&& row.sources.includes("built-in")
		&& row.baseUrl?.replace(/\/$/, "") === presetById(row.id)?.baseUrl;
}

/** A route change invalidates previous probe attribution and suggestions. */
export function imageCapabilityRoute(provider: ProviderRow, modelId: string) {
	const model = provider.extraModels.find((entry) => modelEntryId(entry) === modelId)
		?? provider.models.find((entry) => modelEntryId(entry) === modelId);
	return [provider.baseUrl, typeof model === "object" ? model.api ?? provider.api : provider.api] as const;
}

/** Exact model IDs only. An upstream capability is a reason to review, never proof about a relay. */
export function deriveImageCapabilitySuggestions(
	catalog: readonly Model[],
	rows: readonly ProviderRow[],
	overrides: ReadonlyMap<string, boolean>,
	ignored: ReadonlySet<string>,
): Map<string, ImageCapabilitySuggestion[]> {
	const providers = new Map(rows.map((row) => [row.id, row]));
	const referenceIds = new Map<string, string[]>();
	const conflictingIds = new Set<string>();
	for (const model of catalog) {
		const row = providers.get(model.provider);
		if (!row || !officialReference(row) || model.imageInput === undefined
			|| overrides.has(imagePairKey(model.provider, model.id))) continue;
		if (!model.imageInput) {
			conflictingIds.add(model.id);
			continue;
		}
		const ids = referenceIds.get(model.id);
		if (ids) ids.push(model.provider);
		else referenceIds.set(model.id, [model.provider]);
	}
	for (const references of referenceIds.values()) references.sort();

	const groups = new Map<string, ImageCapabilitySuggestion[]>();
	for (const model of catalog) {
		if (model.imageInput !== false || model.imageReviewBlocked || conflictingIds.has(model.id)) continue;
		const references = referenceIds.get(model.id);
		const provider = providers.get(model.provider);
		if (!references || !provider?.enabled || officialReference(provider)) continue;
		const key = imagePairKey(model.provider, model.id);
		if (overrides.has(key)) continue;
		const fingerprint = JSON.stringify([model.provider, model.id, ...imageCapabilityRoute(provider, model.id), references]);
		if (ignored.has(fingerprint)) continue;
		const suggestion = { fingerprint, provider, modelId: model.id, references };
		const group = groups.get(model.id);
		if (group) group.push(suggestion);
		else groups.set(model.id, [suggestion]);
	}
	return groups;
}

export function readImageCapabilityIgnores(storage: Pick<Storage, "getItem">): Set<string> {
	try {
		const value: unknown = JSON.parse(storage.getItem("ompws:imageCapabilityIgnores:v1") ?? "[]");
		return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
	} catch {
		return new Set();
	}
}

export function writeImageCapabilityIgnores(storage: Pick<Storage, "setItem">, ignored: ReadonlySet<string>) {
	storage.setItem("ompws:imageCapabilityIgnores:v1", JSON.stringify([...ignored]));
}
