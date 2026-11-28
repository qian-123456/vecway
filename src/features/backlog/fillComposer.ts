import type { BacklogItem } from "../../lib/contracts";
import { useComposer } from "../../stores/composer";
import { refImagePaths, storedImagePaths, toComposerText } from "./ideaTokens";
import { appendToDraft, buildBatchFillText } from "./ideasLogic";
/** Append to the editable draft without changing the backlog or initiating work. */
export function fillIdeasIntoComposer(sessionId: string, items: BacklogItem[]): void {
	if (items.length === 0) return;
	const composer = useComposer.getState();
	const paths = items.flatMap((it) => storedImagePaths(it.text, refImagePaths(it.refs)));
	const numbers = composer.attachImages(sessionId, paths);
	const numberByPath = new Map(paths.map((p, i) => [p, numbers[i]]));
	const numberOf = (p: string) => numberByPath.get(p) ?? 0;
	const bodies = items.map((it) => ({ kind: it.kind, body: toComposerText(it.text, refImagePaths(it.refs), numberOf) }));
	const ideas: Array<{ id: string; start: number; end: number }> = [];
	const record = (index: number, start: number, end: number) => {
		const item = items[index];
		if (item.status === "inbox" && !item.deletedAt && end > start) ideas.push({ id: item.id, start, end });
	};
	const text = items.length === 1 ? bodies[0].body : buildBatchFillText(bodies, record);
	if (items.length === 1) record(0, 0, text.length);
	const next = appendToDraft(composer.drafts[sessionId] ?? "", text);
	const offset = next.length - text.length;
	composer.setDraft(sessionId, next, ideas.map((idea) => ({ ...idea, start: idea.start + offset, end: idea.end + offset })));
	composer.focusComposer(sessionId);
}
