/** [providers] Logic shared by every place a key is entered: plain text vs environment variable. */

import type { ProviderRow } from "../../lib/contracts";
import { toast } from "../../lib/toast";
import { tNow } from "../../stores/language";

/** Same shape the backend accepts as an env-var reference (rows.rs::is_env_name). */
export const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export type KeyInputMode = "plain" | "env";

export type KeyInputProblem = "envEmpty" | "envInvalid" | "envSecretRequired" | "plainLooksLikeName" | "plainRequired";

export const isEnvName = (value: string): boolean => ENV_NAME_RE.test(value.trim());

export const normalizeEnvNameInput = (value: string): string => value.trim().replace(/-/g, "_").toUpperCase();

/** Derive a valid default env var name from a provider id (`subQ` -> `SUBQ_API_KEY`). */
export function defaultEnvVarForId(id: string): string {
	const trimmed = id.trim();
	if (!trimmed) return "";
	const cleaned = trimmed
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
	if (!cleaned) return "PROVIDER_API_KEY";
	const prefixed = /^[0-9]/.test(cleaned) ? `P_${cleaned}` : cleaned;
	return prefixed.endsWith("_API_KEY") ? prefixed : `${prefixed}_API_KEY`;
}

export interface ResolvedAutoEnvVar {
	/** Chosen collision-free variable name (may carry a `_2`, `_3`, ... suffix). */
	name: string;
	/** Original derived name before collision avoidance. */
	baseName: string;
	/** Other providers currently using `baseName` when a suffix was needed. */
	conflictedWith: ProviderRow[];
}

/** Other providers currently referencing the same environment variable name. */
export function findEnvVarOwners(
	rows: readonly ProviderRow[],
	envVar: string,
	excludeProviderId?: string | null,
): ProviderRow[] {
	const target = envVar.trim();
	if (!target) return [];
	return rows.filter(
		(row) => row.id !== excludeProviderId && row.key.kind === "envVar" && row.key.envVar === target,
	);
}

/** Resolve a collision-free env var name by appending `_2`, `_3`, ... when another provider already uses `baseName`. */
export function resolveUniqueEnvVar(
	baseName: string,
	rows: readonly ProviderRow[],
	excludeProviderId?: string | null,
): ResolvedAutoEnvVar {
	const base = baseName.trim();
	if (!base) return { name: "", baseName: "", conflictedWith: [] };
	const conflictedWith = findEnvVarOwners(rows, base, excludeProviderId);
	if (conflictedWith.length === 0) {
		return { name: base, baseName: base, conflictedWith: [] };
	}
	const occupied = new Set<string>();
	for (const row of rows) {
		if (row.id !== excludeProviderId && row.key.kind === "envVar" && row.key.envVar) {
			occupied.add(row.key.envVar);
		}
	}
	let suffix = 2;
	while (occupied.has(`${base}_${suffix}`)) {
		suffix += 1;
	}
	return { name: `${base}_${suffix}`, baseName: base, conflictedWith };
}

/** Derive a collision-free default env var name for a provider id. */
export function uniqueDefaultEnvVarForId(
	id: string,
	rows: readonly ProviderRow[],
	excludeProviderId?: string | null,
): ResolvedAutoEnvVar {
	return resolveUniqueEnvVar(defaultEnvVarForId(id), rows, excludeProviderId);
}

/** Join provider display names (falling back to ids) for inline conflict notices. */
export function formatProviderOwnerNames(owners: readonly ProviderRow[], separator: string): string {
	return owners.map((row) => row.displayName || row.id).join(separator);
}

/** `envVar` rows open in env mode; everything else is plain text. */
export function initialKeyInputMode(row?: Pick<ProviderRow, "key"> | null): KeyInputMode {
	return row?.key.kind === "envVar" ? "env" : "plain";
}

/** The row's current variable name, else the preset's conventional one, else empty. */
export function initialEnvName(row?: Pick<ProviderRow, "key"> | null, presetEnvVar?: string): string {
	if (row?.key.kind === "envVar" && row.key.envVar) return row.key.envVar;
	return presetEnvVar ?? "";
}

export function keyInputProblem(args: {
	mode: KeyInputMode;
	envName: string;
	plainKey: string;
	/** Plain mode must carry a typed key (e.g. switching away from an env reference). */
	requirePlainKey?: boolean;
	/** Env mode must carry a typed secret (e.g. creating a new provider or var isn't set yet). */
	requireEnvSecret?: boolean;
}): KeyInputProblem | null {
	if (args.mode === "env") {
		const name = args.envName.trim();
		if (!name) return "envEmpty";
		if (!isEnvName(name)) return "envInvalid";
		const secret = args.plainKey.trim();
		if (!secret && args.requireEnvSecret) return "envSecretRequired";
		return null;
	}
	const key = args.plainKey.trim();
	if (key && isEnvName(key)) return "plainLooksLikeName";
	if (!key && args.requirePlainKey) return "plainRequired";
	return null;
}

/** What goes into `apiKey`: the variable name in env mode, the typed key (or null = keep) in plain mode. */
export function keyToSend(args: { mode: KeyInputMode; envName: string; plainKey: string }): string | null {
	if (args.mode === "env") return args.envName.trim();
	return args.plainKey.trim() || null;
}

/** Real secret to encrypt into the local vault in env mode (null = keep existing vault/OS value). */
export function envSecretToSend(args: { mode: KeyInputMode; plainKey: string }): string | null {
	if (args.mode !== "env") return null;
	return args.plainKey.trim() || null;
}

/** True when env mode was saved but the variable is missing from the app's own environment. */
export function isEnvUnsetAfterSave(row: ProviderRow | undefined, mode: KeyInputMode): boolean {
	return mode === "env" && !!row && row.key.kind === "envVar" && row.key.envSet !== true;
}

/** Long how-to-fix notice for a saved-but-unset variable. */
export function toastEnvUnset(row: ProviderRow): void {
	toast.info(tNow("providers.envSavedUnsetToast", { name: row.key.envVar ?? "" }), 15000);
}

/** Success toast; in env mode with the variable missing, the how-to-fix notice instead. */
export function toastKeySaved(row: ProviderRow | undefined, mode: KeyInputMode, successText: string): void {
	if (row && isEnvUnsetAfterSave(row, mode)) toastEnvUnset(row);
	else toast.success(successText);
}
