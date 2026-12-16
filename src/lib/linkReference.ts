import { useComposer } from "../stores/composer";

/** Append to the source conversation without replacing unsent text or attachments. */
export function insertLinkReference(markdown: string, sessionId: string): void {
	const composer = useComposer.getState();
	const draft = composer.drafts[sessionId] ?? "";
	const separator = draft && !draft.endsWith("\n") ? "\n" : "";
	composer.setDraft(sessionId, `${draft}${separator}${markdown}\n`);
	composer.focusComposer(sessionId);
}
