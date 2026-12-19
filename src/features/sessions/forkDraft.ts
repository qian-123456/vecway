/**
 * Lazy full-session fork. Clicking "fork" only opens a DRAFT in the main area
 * that displays the parent's transcript read-only: no backend row, no session
 * file, no process. The real fork (`fork_session`) happens at the user's FIRST
 * SEND, computed at send time; the typed text is the only thing ever sent.
 *
 * The draft owns a stable composer key per parent and pinned answer. Composer and
 * MessageList run against it; `sendPrompt` routes sends for that id through
 * {@link sendFromForkDraft}, which forks, swaps the view to the real session and
 * then sends the user's text there.
 */

import { create } from "zustand";
import type { ImageAttachment, TranscriptItem } from "../../lib/contracts";
import { errMsg } from "../../lib/dialogs";
import { forkSession } from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { useComposer } from "../../stores/composer";
import { useLive } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { tNow } from "../../stores/language";
import { mergeFailedDraft } from "../chat/composerRelease";
import { pruneChips, saveChip } from "../chat/slash/chip";
import { transferDraft } from "./draftSession";
import { FORK_DRAFT_PREFIX, forkDraftId, forkDraftPrefix } from "./forkDraftKey";
import { hasComposerContent, usePendingSession } from "./pendingSession";

export const isForkDraftId = (id: string): boolean => id.startsWith(FORK_DRAFT_PREFIX);

// Unlike the pane, the first-send operation outlives navigation.
const creating = new Set<string>();

export interface ForkDraft {
	/** Synthetic session id used by the Composer / MessageList. */
	id: string;
	parentId: string;
	/** Pinned answer entry (cut exactly after it); null = parent as it stands at send time. */
	entryId: string | null;
	/** Parent transcript as displayed (cut at `entryId` when pinned); null until loaded. */
	items: TranscriptItem[] | null;
	/** First send in flight: fork is being created. */
	sending: boolean;
}

interface ForkDraftState {
	draft: ForkDraft | null;
	setItems(id: string, items: TranscriptItem[]): void;
}

export const useForkDraft = create<ForkDraftState>((set) => ({
	draft: null,
	setItems: (id, items) =>
		set((s) => (s.draft?.id === id ? { draft: { ...s.draft, items } } : s)),
}));

/** Items up to and including the entry with `entryId`; all items when none is pinned. */
export function cutItemsAtEntry(
	items: readonly TranscriptItem[],
	entryId: string | null,
): TranscriptItem[] {
	if (!entryId) return [...items];
	const at = items.findIndex((i) => i.id === entryId);
	return at < 0 ? [...items] : items.slice(0, at + 1);
}

function dropLive(id: string) {
	useLive.setState((s) => {
		if (!(id in s.sessions)) return s;
		const { [id]: _gone, ...rest } = s.sessions;
		return { sessions: rest };
	});
}

function dismissForkDraft(discard: boolean): void {
	const draft = useForkDraft.getState().draft;
	if (!draft || (discard && draft.sending)) return;
	useForkDraft.setState({ draft: null });
	dropLive(draft.id);
	if (discard) saveChip(draft.id, null);
	if (discard || (!creating.has(draft.id) && !hasComposerContent(draft.id))) {
		useComposer.getState().clearSession(draft.id);
	}
}

/** Navigation releases the transcript, not the user's input. */
export function hideForkDraft(): void {
	dismissForkDraft(false);
}

/** Explicit discard, never called by navigation or an async completion. */
export function closeForkDraft(): void {
	dismissForkDraft(true);
}

/** Called together with composer pruning only after the catalog removal grace period. */
export function pruneForkDrafts(parentIds: readonly string[]): void {
	const draft = useForkDraft.getState().draft;
	if (draft && parentIds.includes(draft.parentId)) hideForkDraft();
	const prefixes = parentIds.map(forkDraftPrefix);
	pruneChips((id) => isForkDraftId(id) && prefixes.some((prefix) => id.startsWith(prefix)));
}

/**
 * Open a draft of `parentId` in the main area. With `entryId` the answer the
 * user clicked is pinned; otherwise the fork is cut at the last complete turn
 * when the user sends. Creates nothing on the backend. Returns the draft id.
 */
export function openForkDraft(parentId: string, entryId?: string | null): string {
	const id = forkDraftId(parentId, entryId);
	const current = useForkDraft.getState().draft;
	if (current?.id !== id) hideForkDraft();
	const pending = usePendingSession.getState();
	if (pending.selectedId) pending.select(null);
	// Same placement as the new-session placeholder: session pane, nothing selected.
	useUi.setState({ selectedSessionId: null, centerView: "session" });
	if (current?.id !== id) {
		useForkDraft.setState({
			draft: { id, parentId, entryId: entryId || null, items: null, sending: creating.has(id) },
		});
	}
	useComposer.getState().focusComposer(id);
	return id;
}

// A local draft and a fork both use a session pane with no real session selected.
useUi.subscribe((s) => {
	if (!useForkDraft.getState().draft) return;
	if (s.selectedSessionId !== null || usePendingSession.getState().selectedId !== null ||
		(s.centerView !== "session" && s.centerView !== "settings")) {
		hideForkDraft();
	}
});

/**
 * First send from a draft: show the typed message at once, fork the parent now,
 * swap the view to the new session, then send ONLY the typed text there.
 * The composer releases the submitted input on echo. Retarget its retry to
 * the real session after handoff; before that, errors belong to this draft.
 */
export async function sendFromForkDraft(
	draftId: string,
	text: string,
	opts: { images?: ImageAttachment[]; onEchoed?: () => void; onHandoff?: (sessionId: string) => void },
	send: (sessionId: string) => Promise<void>,
): Promise<void> {
	const draft = useForkDraft.getState().draft;
	if (!draft || draft.id !== draftId) throw new Error(tNow("sessions.forkDraftClosedError"));
	if (draft.sending) throw new Error(tNow("sessions.forkDraftCreatingError"));
	creating.add(draftId);
	useForkDraft.setState({ draft: { ...draft, sending: true } });

	let newId: string;
	try {
		useLive.getState().addUserEcho(draftId, text, opts.images);
		opts.onEchoed?.();
		const info = await forkSession(draft.parentId, draft.entryId ?? undefined);
		newId = info.sessionId;
		await useSessions.getState().load().catch(() => {});
	} catch (err) {
		// Nothing was created: remove the echo, keep the draft usable.
		const cur = useForkDraft.getState().draft;
		if (cur?.id === draftId) {
			useForkDraft.setState({ draft: { ...cur, sending: false } });
			dropLive(draftId);
			if (cur.items) useLive.getState().setItems(draftId, cur.items, 0);
		}
		throw err;
	} finally {
		creating.delete(draftId);
	}

	// A parent `/fork text` command has no composer handoff: leave any
	// parked, unpinned input alone. Slash commands inside a fork release later.
	if (opts.onEchoed || opts.onHandoff) transferDraft(draftId, newId);
	opts.onHandoff?.(newId);
	if (useForkDraft.getState().draft?.id === draftId) {
		hideForkDraft();
		useUi.getState().selectSession(newId);
	}
	try {
		await send(newId);
	} catch (err) {
		if (opts.onHandoff) throw err;
		// Non-composer sends have no restore callback. Keep later edits and ranges.
		const composer = useComposer.getState();
		const current = composer.drafts[newId] ?? "";
		composer.setDraft(newId, mergeFailedDraft(text, current, 0, 0), undefined, 0, { start: 0, end: 0 });
		toast.error(tNow("sessions.sendFailed", { error: errMsg(err) }));
	}
}

/**
 * `/fork <text>`: the user already spoke, so fork now and send that text. The
 * draft is shown for the moment it takes; on failure return to the parent
 * only if this operation still owns the pane.
 */
export async function forkAndSend(
	parentId: string,
	text: string,
	send: (sessionId: string) => Promise<void>,
): Promise<void> {
	const id = openForkDraft(parentId);
	try {
		await sendFromForkDraft(id, text, {}, send);
	} catch (err) {
		const current = useForkDraft.getState().draft;
		if (current?.id === id && !current.sending) {
			hideForkDraft();
			useUi.getState().selectSession(parentId);
		}
		throw err;
	}
}

/** Parent is mid-task: running, or waiting on a tool approval / question dialog. */
export function isParentBusy(parentId: string): boolean {
	const status = useSessions.getState().sessions[parentId]?.status;
	return (
		useLive.getState().sessions[parentId]?.streaming === true ||
		status === "working" ||
		status === "awaiting_approval" ||
		status === "awaiting_answer"
	);
}

/**
 * Fork entry point (answer-footer icon, `/fork` without text). Decided at click
 * time: resume a saved draft even when the parent has since become idle.
 * Otherwise only a busy parent waits for first send; idle forks immediately.
 */
export async function startFork(parentId: string, entryId?: string | null): Promise<void> {
	const id = forkDraftId(parentId, entryId);
	if (isParentBusy(parentId) || creating.has(id) || hasComposerContent(id)) {
		openForkDraft(parentId, entryId);
		return;
	}
	const ui = useUi.getState();
	const pendingId = usePendingSession.getState().selectedId;
	const activeDraft = useForkDraft.getState().draft;
	try {
		const info = await forkSession(parentId, entryId || undefined);
		await useSessions.getState().load().catch(() => {});
		const current = useUi.getState();
		if (current.selectedSessionId !== ui.selectedSessionId || current.centerView !== ui.centerView ||
			usePendingSession.getState().selectedId !== pendingId || useForkDraft.getState().draft !== activeDraft) return;
		current.selectSession(info.sessionId);
		useComposer.getState().focusComposer(info.sessionId);
	} catch (err) {
		toast.error(tNow("sessions.createForkFailed", { error: errMsg(err) }));
	}
}
