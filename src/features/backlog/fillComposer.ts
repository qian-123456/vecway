import type { BacklogItem } from "../../lib/contracts";
import { useComposer } from "../../stores/composer";
import { backlogItemToAttachedIdea } from "./attachedIdeaUtils";

/** Attach live inbox ideas as discrete draft copies without mutating the backlog or sending. */
export function fillIdeasIntoComposer(sessionId: string, items: BacklogItem[]): void {
	const attached = items
		.filter((item) => item.status === "inbox" && !item.deletedAt)
		.map(backlogItemToAttachedIdea);
	if (attached.length === 0) return;
	const composer = useComposer.getState();
	composer.addAttachedIdeas(sessionId, attached);
	composer.focusComposer(sessionId);
}
