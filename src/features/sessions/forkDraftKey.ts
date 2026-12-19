/** Stable, unambiguous composer keys for every answer (or the latest turn) of a parent. */
export const FORK_DRAFT_PREFIX = "fork-draft:";

export function forkDraftPrefix(parentId: string): string {
	return `${FORK_DRAFT_PREFIX}${encodeURIComponent(parentId)}:`;
}

export function forkDraftId(parentId: string, entryId?: string | null): string {
	return forkDraftPrefix(parentId) + encodeURIComponent(entryId || "");
}
