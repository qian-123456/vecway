import type { FallbackChainSnapshot } from "./contracts";

/** The native file entry selected for this role or rule. Does not resolve aliases or match model rules. */
export function configuredFallbackChain(
	snapshot: FallbackChainSnapshot,
	key: string,
	includeDefault: boolean,
): { scope: "global" | "project"; key: string; items: string[] } | null {
	const { project, global } = snapshot;
	if (project && Object.prototype.hasOwnProperty.call(project, key)) return { scope: "project", key, items: project[key] };
	if (Object.prototype.hasOwnProperty.call(global, key)) return { scope: "global", key, items: global[key] };
	if (includeDefault && key !== "default") {
		if (project && Object.prototype.hasOwnProperty.call(project, "default")) return { scope: "project", key: "default", items: project.default };
		if (Object.prototype.hasOwnProperty.call(global, "default")) return { scope: "global", key: "default", items: global.default };
	}
	return null;
}

/** Update a local draft without merging inherited values into it. */
export function withFallbackChain(
	chains: Record<string, string[]>,
	key: string,
	items: string[] | null,
): Record<string, string[]> {
	if (items !== null) return { ...chains, [key]: items };
	const next = { ...chains };
	delete next[key];
	return next;
}
