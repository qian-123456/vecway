import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { claimEscape } from "../../../lib/escapeClaim";
import { isComposing } from "../../../lib/hooks";
import { useT } from "../../../stores/language";
import { useLive } from "../../../stores/live";
import { useSessions } from "../../../stores/sessions";
import { inFlightMatches, type FindMatch } from "./findCore";
import { sessionFind } from "../../../lib/ipc";
import { isSideChatPrompt } from "../sideChatView";
import { useThreadFind } from "./threadFindStore";

const BTN =
	"flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-60)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] disabled:opacity-40";

function focusComposer(sessionId: string): void {
	document.querySelector<HTMLTextAreaElement>(`textarea[data-composer="${sessionId}"]`)?.focus();
}

/** Compact find bar pinned to the top-right of the chat area. */
export function ThreadFindBar({ sessionId }: { sessionId: string }) {
	const active = useThreadFind((s) => s.open && s.sessionId === sessionId);
	if (!active) return null;
	return <Bar sessionId={sessionId} />;
}

function Bar({ sessionId }: { sessionId: string }) {
	const { t } = useT();
	// Search reads the complete file, not the visible cache. Loading an older
	// page or expanding the cache for a jump must not reset the active match.
	const nextOffset = useLive((s) => s.sessions[sessionId]?.nextOffset);
	const tailId = useLive((s) => s.sessions[sessionId]?.tailId);
	const awaitingFirstPrompt = useLive((s) => s.sessions[sessionId]?.sideChatInheritedIds !== undefined);
	// The message list hides a side chat's inherited parent history; search must
	// count the same visible items or it reports hits that can never be located.
	const isSideChat = useSessions((s) => (s.sessions[sessionId]?.forkDepth ?? 0) > 0);
	const sideChatBoundaryId = useLive((s) => {
		const items = isSideChat ? s.sessions[sessionId]?.items : undefined;
		if (!items) return undefined;
		for (let i = items.length - 1; i >= 0; i--) {
			if (items[i].kind === "user" && isSideChatPrompt(items[i].text)) return items[i].id;
		}
		return undefined;
	});
	const streamingMessage = useLive((s) => s.sessions[sessionId]?.streaming ? s.sessions[sessionId]?.streamingMessage : null);
	const query = useThreadFind((s) => s.query);
	const index = useThreadFind((s) => s.index);
	const count = useThreadFind((s) => s.matches.length);
	const focusNonce = useThreadFind((s) => s.focusNonce);
	const inputRef = useRef<HTMLInputElement>(null);
	const composing = useRef(false);

	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, [focusNonce]);

	const [committed, setCommitted] = useState<FindMatch[]>([]);
	const request = useRef(0);
	useEffect(() => {
		const id = ++request.current;
		setCommitted([]);
		if (!query || (isSideChat && (awaitingFirstPrompt || !sideChatBoundaryId))) return;
		const timer = setTimeout(() => {
			sessionFind(sessionId, query, sideChatBoundaryId).then((matches) => {
				if (id === request.current) setCommitted(matches);
			}).catch(() => { if (id === request.current) setCommitted([]); });
		}, 120);
		return () => { clearTimeout(timer); request.current++; };
	}, [sessionId, query, nextOffset, tailId, isSideChat, awaitingFirstPrompt, sideChatBoundaryId]);
	useEffect(() => {
		const live = inFlightMatches(streamingMessage, query);
		useThreadFind.getState().setMatches([...committed, ...live.filter((match) => !committed.some((item) => item.itemId === match.itemId))]);
	}, [committed, streamingMessage, query]);

	const close = () => {
		useThreadFind.getState().close();
		focusComposer(sessionId);
	};

	const counter = !query ? "" : count === 0 ? t("threadFind.noResults") : `${index + 1} / ${count}`;

	return (
		<div
			data-own-find=""
			className="absolute right-4 top-2 z-30 flex items-center gap-1 rounded-xl border border-[var(--border-divider)] bg-[var(--bg-panel)] px-2 py-1 shadow-apple-modal"
		>
			<input
				ref={inputRef}
				value={query}
				placeholder={t("threadFind.placeholder")}
				aria-label={t("threadFind.ariaLabel")}
				onChange={(e) => useThreadFind.getState().setQuery(e.target.value)}
				onCompositionStart={() => (composing.current = true)}
				onCompositionEnd={() => (composing.current = false)}
				onKeyDown={(e) => {
					if (e.key === "Escape") {
						if (composing.current || isComposing(e)) return;
						e.stopPropagation();
						claimEscape(e);
						close();
						return;
					}
					if (composing.current || isComposing(e)) return;
					const st = useThreadFind.getState();
					if (e.key === "Enter") {
						e.preventDefault();
						st.step(e.shiftKey ? -1 : 1);
					} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
						e.preventDefault();
						st.step(e.key === "ArrowDown" ? 1 : -1);
					}
				}}
				className="w-44 bg-transparent px-1 text-[13px] text-[var(--text)] outline-none placeholder:text-[var(--text-40)]"
			/>
			<span className="min-w-[3.5rem] whitespace-nowrap text-right text-[12px] tabular-nums text-[var(--text-60)]">
				{counter}
			</span>
			<button
				type="button"
				aria-label={t("threadFind.previous")}
				title={t("threadFind.previousShortcut")}
				disabled={count === 0}
				onClick={() => useThreadFind.getState().step(-1)}
				className={BTN}
			>
				<ChevronUp size={14} />
			</button>
			<button
				type="button"
				aria-label={t("threadFind.next")}
				title={t("threadFind.nextShortcut")}
				disabled={count === 0}
				onClick={() => useThreadFind.getState().step(1)}
				className={BTN}
			>
				<ChevronDown size={14} />
			</button>
			<button
				type="button"
				onClick={close}
				className="shrink-0 whitespace-nowrap rounded-md border border-[var(--line)] px-2 py-0.5 text-[12px] text-[var(--text-60)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
			>
				{t("threadFind.close")}
			</button>
		</div>
	);
}
