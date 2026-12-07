/**
 * Lightweight focus request bus so clicking an inline space draft reference card
 * in the conversation stream opens the right-hand Space Drafts panel and smoothly
 * scrolls to + highlights the exact draft card.
 */
import { useUi } from "../../../stores/ui";

export interface SpaceDraftFocusRequest {
	sessionId: string;
	draftId?: string | null;
	name?: string | null;
	nonce: number;
}

type Listener = (req: SpaceDraftFocusRequest) => void;

let latestRequest: SpaceDraftFocusRequest | null = null;
let nextNonce = 1;
const listeners = new Set<Listener>();

export function openSpaceDraftsPanel(
	sessionId: string,
	target?: { draftId?: string | null; name?: string | null },
): void {
	useUi.getState().setRightTab("space");
	if (target?.draftId || target?.name) {
		latestRequest = {
			sessionId,
			draftId: target.draftId ?? null,
			name: target.name ?? null,
			nonce: nextNonce++,
		};
		for (const listener of listeners) {
			listener(latestRequest);
		}
	}
}

export function subscribeSpaceDraftFocus(listener: Listener): () => void {
	listeners.add(listener);
	if (latestRequest) {
		listener(latestRequest);
	}
	return () => {
		listeners.delete(listener);
	};
}

export function clearLatestSpaceDraftFocus(nonce?: number): void {
	if (nonce === undefined || latestRequest?.nonce === nonce) {
		latestRequest = null;
	}
}
