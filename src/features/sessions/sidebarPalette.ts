import { isGlobalWorkspaceId } from "./modes";

export interface WorkspacePalette {
	folderColor: string;
}

export const WORKSPACE_PALETTES: WorkspacePalette[] = [
	{ folderColor: "text-[var(--status-renamed)]" },
	{ folderColor: "text-[var(--status-success)]" },
	{ folderColor: "text-[var(--status-warning)]" },
	{ folderColor: "text-[var(--accent-strong)]" },
	{ folderColor: "text-[var(--status-error)]" },
	{ folderColor: "text-[var(--text-muted)]" },
];

export function getWorkspacePalette(idOrName: string): WorkspacePalette {
	if (isGlobalWorkspaceId(idOrName)) {
		return { folderColor: "text-[var(--accent)]" };
	}
	let hash = 0;
	for (let i = 0; i < idOrName.length; i++) {
		hash = (hash << 5) - hash + idOrName.charCodeAt(i);
		hash |= 0;
	}
	const idx = Math.abs(hash) % WORKSPACE_PALETTES.length;
	return WORKSPACE_PALETTES[idx];
}
