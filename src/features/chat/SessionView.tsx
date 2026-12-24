/** [B] Center session view: message stream + pending dialogs +
 * held-queue bar + composer. `compact` = embedded side-chat mode. */

import { useCallback, useEffect, useRef, useState } from "react";
import { useDocumentVisible } from "./useDocumentVisible";
import { ArrowDown, Loader2 } from "lucide-react";
import type {
	PendingUiRequest,
	SessionStatus,
	TurnCheckpoint,
} from "../../lib/contracts";
import { errMsg } from "../../lib/dialogs";
import {
	gitSessionTurns,
	rpcPendingUi,
	rpcSend,
} from "../../lib/ipc";
import { onTreeNavigated } from "../../lib/events";
import { useTree } from "../../stores/tree";
import { TreeResendBanner } from "./TreeResendBanner";
import { isPartialHistoryWindow, markTreeNavigated, useLive } from "../../stores/live";
import { loadCompleteTranscript, loadNewerTranscript, loadOlderTranscript, openTranscriptWindow, refreshTranscriptCache, trimTranscriptWindow } from "../../stores/transcript";
import type { TrimPlan } from "./historyWindowPolicy";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { toast } from "../../lib/toast";
import { scrollBehavior } from "../../lib/motion";
import { useT, tNow } from "../../stores/language";
import { abortTurn } from "./send";
import { HomeRecentSessions, StartGlow } from "../../components/StartHero";
import { Notice } from "../../components/Notice";
import { MODAL_SELECTOR } from "../../components/FloatingLayer";
import { ChatTrace } from "./ChatTrace";
import { AnnotationMarkers } from "./AnnotationMarkers";
import { Composer } from "./Composer";
import { StopTimeoutBanner } from "./StopTimeoutBanner";
import { useQueueAutoSend } from "./QueuedBar";
import { MessageList } from "./MessageList";
import { PendingUiCard } from "./PendingUiCard";
import { AskPanel, useAskRouting, useCanDockAskAside, useAskPanelLifecycle } from "./ask/AskPanel";
import { SelectionToolbar } from "./SelectionToolbar";
import { ShareSelectionBar } from "./share/ShareSelectionBar";
import { useShareSelection } from "./share/shareStore";
import { useComposer } from "../../stores/composer";
import { isComposing } from "../../lib/hooks";
import { claimEscape, isEscapeClaimed } from "../../lib/escapeClaim";
import { ThreadFindBar } from "./find/ThreadFindBar";
import { useFindHighlights } from "./find/useFindHighlights";
import { useThreadFind } from "./find/threadFindStore";
import { TopCapsule } from "./subagents/TopCapsule";
import { useGutterSelection } from "./gutterSelection";
import { useAutomationPanelLifecycle } from "./automation/useAutomationPanelLifecycle";
import { useSpaceBuilder } from "./spaceBuilder/spaceBuilderStore";
import { useSpacePanelLifecycle } from "./spaceBuilder/useSpacePanelLifecycle";

const EMPTY_PENDING_UI: PendingUiRequest[] = [];
const EMPTY_TURNS: TurnCheckpoint[] = [];
const NO_REF = { current: null };

function missingWindowLeaf(sessionId: string, leaf: string | null | undefined) {
	if (!leaf) return null;
	const live = useLive.getState().sessions[sessionId];
	if (!live || !isPartialHistoryWindow(live.historyWindow)) return null;
	// A bottom-trimmed window already has a cursor for the journal tail.
	if (live.historyWindow?.newerCursor && leaf === live.tailId) return null;
	return live.items.some((item) => item.id === leaf) ? null : leaf;
}

export function SessionView({
	sessionId,
	compact,
}: {
	sessionId: string;
	compact?: boolean;
}) {
	const { t } = useT();
	const meta = useSessions((s) => s.sessions[sessionId]);
	const streaming = useLive((s) => s.sessions[sessionId]?.streaming === true);
	useQueueAutoSend(sessionId, streaming);
	const alive = useLive((s) => s.sessions[sessionId]?.alive === true);
	const interruption = useLive((s) => s.sessions[sessionId]?.interruption);
	const automationState = useLive((s) => s.sessions[sessionId]?.automationState);
	useAutomationPanelLifecycle(sessionId, automationState, compact);
	const spaceBuilderState = useSpaceBuilder((s) => s.sessions[sessionId]);
	useSpacePanelLifecycle(sessionId, spaceBuilderState, compact);
	const pendingUi = useLive((s) => s.sessions[sessionId]?.pendingUi ?? EMPTY_PENDING_UI);
	const setPendingUi = useLive((s) => s.setPendingUi);
	const ask = useAskRouting(sessionId, pendingUi);
	const canUseAside = useCanDockAskAside(compact);
	const askKey = ask.route ? `${ask.route.spec.toolCallId}:${ask.route.match.requestId}` : null;
	useAskPanelLifecycle(sessionId, askKey, canUseAside);
	const rightOpen = useUi((s) => s.rightOpen);
	const rightTab = useUi((s) => s.rightTab);
	const askReq = ask.route?.req;
	const hasAskDraft = useComposer((s) => Boolean(askReq && !canUseAside) && (
		(s.drafts[sessionId] ?? "").trim().length > 0 ||
		(s.images[sessionId]?.length ?? 0) > 0 ||
		(s.files[sessionId]?.length ?? 0) > 0
	));
	const otherPendingUi = askReq ? pendingUi.filter((r) => r !== askReq) : pendingUi;
	const askActive = Boolean(ask.route) || ask.awaiting;
	const hideComposer = (askActive && !canUseAside) || otherPendingUi.length > 0;

	const scrollRef = useRef<HTMLDivElement>(null);
	const scrollToBottomRef = useRef<(() => void) | null>(null);
	useGutterSelection(scrollRef);
	const [scrollPill, setScrollPill] = useState({
		nearBottom: true,
		hasNewMessages: false,
	});
	const status: SessionStatus =
		streaming
			? "working"
			: (meta?.status ?? (alive ? "working" : "idle"));
	const external = status === "external";
	const usePagedHistory = Boolean(!compact && meta?.file && !meta.forkDepth && meta.kind !== "side" && !external);
	const historyPending = meta?.historyPending === true;
	const [turnsResult, setTurnsResult] = useState<{ file: string; list: TurnCheckpoint[] }>();
	const sessionFile = meta?.file ?? "";
	const turns = turnsResult?.file === sessionFile ? turnsResult.list : EMPTY_TURNS;
	// Latest request wins: a slow fetch from a previous session file (or an
	// older call for the same file) must not overwrite newer chips.
	const turnsReq = useRef(0);
	const loadTurns = useCallback(() => {
		const req = ++turnsReq.current;
		if (!sessionFile || historyPending) return;
		gitSessionTurns(sessionFile)
			.then((list) => {
				if (req === turnsReq.current) setTurnsResult({ file: sessionFile, list });
			})
			.catch((error) => {
				if (req === turnsReq.current) toast.error(tNow("chatView.sessionView.refreshHistoryFailed", { error: errMsg(error) }));
			});
	}, [sessionFile, historyPending]);
	useEffect(() => {
		loadTurns();
		return () => {
			turnsReq.current++;
		};
	}, [loadTurns]);

	const [isLoadingTranscript, setIsLoadingTranscript] = useState(!historyPending);
	const [emptyState, setEmptyState] = useState(false);
	// Empty sessions get a centered composer + quick prompts (like the start page).
	const centered = emptyState && !compact;
	const [transcriptError, setTranscriptError] = useState<string | null>(null);

	const transcriptReq = useRef(0);
	const refreshTranscript = useCallback(async (incremental = false, openWindow = false) => {
		// Settlement frames can arrive before React observes file readiness.
		if (useSessions.getState().sessions[sessionId]?.historyPending) return;
		const req = ++transcriptReq.current;
		try {
			const applied = openWindow ? await openTranscriptWindow(sessionId) : await refreshTranscriptCache(sessionId, incremental);
			if (!applied || req !== transcriptReq.current) return;
			setTranscriptError(null);
			void useTree.getState().refreshLeaf(sessionId);
		} catch (err) {
			if (req !== transcriptReq.current) return;
			if (incremental) toast.error(tNow("chatView.sessionView.refreshHistoryFailed", { error: errMsg(err) }));
			else setTranscriptError(errMsg(err));
		} finally {
			if (req === transcriptReq.current) setIsLoadingTranscript(false);
		}
	}, [sessionId]);
	const handleHistoryLoadError = useCallback((error: unknown) => {
		toast.error(tNow("chatView.sessionView.refreshHistoryFailed", { error: errMsg(error) }));
		return false;
	}, []);
	const loadOlderHistory = useCallback((beforeApply: () => void, maxRows?: number) =>
		loadOlderTranscript(sessionId, beforeApply, maxRows).catch(handleHistoryLoadError), [sessionId, handleHistoryLoadError]);
	const loadNewerHistory = useCallback((maxRows?: number) =>
		loadNewerTranscript(sessionId, maxRows).catch(handleHistoryLoadError), [sessionId, handleHistoryLoadError]);
	const trimHistoryWindow = useCallback((plan: TrimPlan, beforeApply?: () => void) =>
		trimTranscriptWindow(sessionId, plan, beforeApply), [sessionId]);
	const jumpToLatestHistory = useCallback(() =>
		openTranscriptWindow(sessionId, { fastTail: false }).catch(handleHistoryLoadError), [sessionId, handleHistoryLoadError]);
	const loadAllHistory = useCallback((reason?: "message") =>
		loadCompleteTranscript(sessionId, reason).catch(handleHistoryLoadError), [sessionId, handleHistoryLoadError]);
	const pagedAtOpen = useRef(usePagedHistory);
	pagedAtOpen.current = usePagedHistory;

	const loadTranscript = useCallback(() => {
		if (historyPending) {
			setIsLoadingTranscript(false);
			setTranscriptError(null);
			return;
		}
		setIsLoadingTranscript(true);
		setTranscriptError(null);
		return refreshTranscript(false, pagedAtOpen.current);
	}, [refreshTranscript, historyPending]);

	const handleHoldTimeout = useCallback(() => {
		void refreshTranscript(useLive.getState().sessions[sessionId]?.historyWindow != null);
	}, [refreshTranscript, sessionId]);

	// Waking a session can append invisible entries before the first prompt.
	// A leaf outside the page is not necessarily a rewind into older history.
	const missingLeaf = useTree((s) => missingWindowLeaf(sessionId, s.leaf[sessionId]));
	useEffect(() => {
		if (!missingLeaf) return;
		if (useLive.getState().sessions[sessionId]?.historyWindow?.newerCursor) {
			void loadAllHistory();
			return;
		}
		let cancelled = false;
		void refreshTranscriptCache(sessionId, true).then((applied) => {
			if (!applied || cancelled) return;
			// Only a still-missing, still-authoritative leaf needs the full branch.
			const leaf = useTree.getState().leaf[sessionId];
			if (leaf === missingLeaf && missingWindowLeaf(sessionId, leaf)) void loadAllHistory();
		}).catch(handleHistoryLoadError);
		return () => { cancelled = true; };
	}, [sessionId, missingLeaf, loadAllHistory, handleHistoryLoadError]);

	useEffect(() => {
		void loadTranscript();
		return () => { transcriptReq.current++; };
	}, [sessionFile, loadTranscript]);

	// Pending prompts belong to the process, not the transcript file.
	useEffect(() => {
		let cancelled = false;
		let pendingUiChanged = false;
		const stopPendingWatch = useLive.subscribe((state, previous) => {
			const current = state.sessions[sessionId];
			const prev = previous.sessions[sessionId];
			if (current?.pendingUi !== prev?.pendingUi && (prev || current?.pendingUi.length)) pendingUiChanged = true;
		});

		rpcPendingUi(sessionId)
			.then((list) => {
				if (!cancelled && !pendingUiChanged && list.length) setPendingUi(sessionId, list);
			})
			.catch(() => {})
			.finally(stopPendingWatch);
		if (useLive.getState().sessions[sessionId]?.alive) {
			rpcSend(sessionId, { type: "get_state", eventOnly: true }).catch(() => {});
		}
		return () => {
			cancelled = true;
			stopPendingWatch();
		};
	}, [sessionId, setPendingUi]);

	// Observe every store transition, including start/end frames delivered in
	// one React batch while the window is hidden. Rendered flags can miss a turn.
	useEffect(() => {
		let cancelled = false;
		void useTree.getState().refreshLeaf(sessionId);
		const off = useLive.subscribe((state, previous) => {
			const live = state.sessions[sessionId];
			const prev = previous.sessions[sessionId];
			if (!live || live === prev) return;
			const settled = prev?.streaming && !live.streaming;
			// The preceding reply may already be journaled when OMP delivers a
			// queued input, including a steer, without settling the run.
			const lastRequest = live.liveRequests[live.liveRequests.length - 1];
			const followUpDelivered = live.streaming && (
				((live.startedInputMessages?.length ?? 0) > (prev?.startedInputMessages?.length ?? 0) &&
					lastRequest?.hasText && lastRequest.toolCallIds.length === 0 && !lastRequest.stat.error) ||
				(prev?.pendingUserEchoes !== live.pendingUserEchoes &&
					live.pendingUserEchoes.some((echo) => echo.held && echo.delivered &&
						prev?.pendingUserEchoes.some((old) => old.id === echo.id && !old.delivered)))
			);
			if (settled || followUpDelivered) {
				if (!live.alive) void useTree.getState().refreshLeaf(sessionId);
				// Only a cold session needs a latest-page open. A complete journal
				// also has an append cursor, even though it has no paging metadata.
				void refreshTranscript(true, !live.historyWindow && !live.nextOffset && pagedAtOpen.current).then(() => {
					if (!cancelled) loadTurns();
				});
			} else if (live.alive !== prev?.alive || live.streaming !== prev?.streaming) {
				void useTree.getState().refreshLeaf(sessionId);
			}
		});
		return () => {
			cancelled = true;
			off();
		};
	}, [sessionId, refreshTranscript, loadTurns]);

	// Leaf pointer + cross-window tree navigation sync. A navigation from this
	// window already refetched; the other windows land here.
	useEffect(() => {
		let cancelled = false;
		const off = onTreeNavigated((p) => {
			if (cancelled || p.sessionId !== sessionId) return;
			markTreeNavigated(p.sessionId);
			void refreshTranscript();
		});
		return () => {
			cancelled = true;
			void off.then((fn) => fn());
		};
	}, [sessionId, refreshTranscript]);

	// A session driven by a terminal `omp` is observed read-only: nothing streams
	// into the live store, so re-read the appended transcript tail whenever the
	// catalog reports new activity (its updatedAt follows the last message).
	// SessionView is only ever mounted for the session being viewed (main pane
	// keyed by selectedSessionId, or the visible side chat); the one "mounted
	// but not looked at" case is a hidden app window, which skips the read and
	// catches up once when it becomes visible again (effect deps change).
	const docVisible = useDocumentVisible();
	const externalTick = external && docVisible ? meta?.updatedAt : undefined;
	useEffect(() => {
		if (externalTick === undefined) return;
		let cancelled = false;
		void refreshTranscript(true).then(() => {
			if (!cancelled) loadTurns();
		});
		return () => {
			cancelled = true;
		};
	}, [externalTick, refreshTranscript, loadTurns]);

	// Esc while generating aborts the turn — but only when nothing else claims
	// the key: the composer's slash/@ menus and the selection bubble call
	// claimEscape, floating layers stop propagation, modals and foreign text
	// fields own their Esc. Bubble phase so those handlers run first.
	// Only the main (non-compact) view owns the shortcut to avoid double-aborting.
	useEffect(() => {
		if (!streaming || compact) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || isComposing(e) || isEscapeClaimed(e)) return;
			if (document.querySelector(MODAL_SELECTOR)) return;
			const el = e.target instanceof Element ? e.target : null;
			if (el?.closest('input, [contenteditable="true"]')) return;
			if (el?.tagName === "TEXTAREA" && el.getAttribute("data-composer") !== sessionId) return;
			claimEscape(e);
			abortTurn(sessionId)
				.then(() => toast.info(t("chatView.sessionView.generationAborted")))
				.catch((err) => toast.error(t("chatView.sessionView.abortFailed", { error: errMsg(err) })));
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [streaming, compact, sessionId]);

	// Share-as-image selection mode replaces the Composer; leaving the session ends it.
	const sharing = useShareSelection((s) => s.sessionId === sessionId);
	useEffect(
		() => () => {
			if (useShareSelection.getState().sessionId === sessionId) {
				useShareSelection.getState().cancel();
			}
		},
		[sessionId],
	);

	// Find is scoped to one session: leaving it clears the bar and highlights.
	useFindHighlights(compact ? NO_REF : scrollRef, sessionId);
	useEffect(
		() => () => {
			if (!compact && useThreadFind.getState().sessionId === sessionId) {
				useThreadFind.getState().close();
			}
		},
		[sessionId, compact],
	);

	return (
		<div
			data-session-view=""
			className="relative @container flex h-full min-h-0 flex-col overflow-hidden"
		>
			{centered && <div className="min-h-[24px] flex-[0.95]" aria-hidden="true" />}
			{centered && <StartGlow />}
					<div className={`relative @container ${centered ? "min-h-0 flex-none" : "mt-1 mb-2 flex min-h-0 flex-1 flex-col"}`}>
						{!compact && <TopCapsule />}
						{!compact && (
							<ChatTrace sessionId={sessionId} scrollRef={scrollRef} />
						)}
						{!compact && <ThreadFindBar sessionId={sessionId} />}
						<div
							ref={scrollRef}
							className={`relative overflow-y-auto overflow-x-clip ${centered ? "h-full" : "min-h-0 flex-1"}`}
						>
							<MessageList
								sessionId={sessionId}
								scrollRef={scrollRef}
								traceGutter={!compact}
								onScrollState={setScrollPill}
								isLoadingTranscript={isLoadingTranscript}
								transcriptError={transcriptError}
								onRetryTranscript={loadTranscript}
								onHoldTimeout={handleHoldTimeout}
								onLoadOlderHistory={loadOlderHistory}
								onLoadNewerHistory={loadNewerHistory}
								onTrimHistoryWindow={trimHistoryWindow}
								onJumpToLatestHistory={jumpToLatestHistory}
								onLoadAllHistory={loadAllHistory}
								scrollToBottomRef={scrollToBottomRef}
								turns={turns}
								sessionCwd={meta?.cwd ?? ""}
								sessionFile={sessionFile}
								sessionWorking={status === "working"}
								onTurnsChange={loadTurns}
								onEmptyChange={setEmptyState}
							/>
							<SelectionToolbar
								sessionId={sessionId}
								containerRef={scrollRef}
								compact={compact}
							/>
							<AnnotationMarkers sessionId={sessionId} containerRef={scrollRef} />
						</div>
						{/* Viewport-pinned scroll-to-bottom (ZCode DWt: circular
							icon button anchored outside the scrolled content). */}
						{!scrollPill.nearBottom && (
							<button
								type="button"
								aria-label={t("chatView.sessionView.scrollToBottom")}
								title={t("chatView.sessionView.scrollToBottom")}
								onClick={() => {
									if (scrollToBottomRef.current) {
										scrollToBottomRef.current();
										return;
									}
									const el = scrollRef.current;
									if (el)
										el.scrollTo({
											top: el.scrollHeight,
											behavior: scrollBehavior(),
										});
								}}
								className="group vibrancy-popover shadow-apple-modal hairline absolute bottom-3 left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full text-[var(--text-60)] transition-[background-color,color] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
							>
								<ArrowDown size={16} className="transition-transform duration-150 ease-[var(--ease-out)] group-active:scale-[0.9]" />
								{scrollPill.hasNewMessages && (
									<span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border-2 border-[var(--bg-panel)] bg-[var(--text-40)]" />
								)}
							</button>
						)}
					</div>

					{/* Pending dialogs at the stream bottom. */}
					<div
						className={
							ask.route && !canUseAside
								? centered
									? "mx-auto w-full max-w-[780px] shrink-0 px-6"
									: "mx-auto w-full max-w-3xl shrink-0"
								: centered
									? "mx-auto max-h-[min(56vh,520px)] w-full max-w-[780px] shrink-0 overflow-y-auto px-6"
									: "mx-auto max-h-[min(56vh,520px)] w-full max-w-3xl shrink-0 overflow-y-auto"
						}
					>
						{otherPendingUi.length > 0 && (
							<div className="shrink-0 border-t border-[var(--line)] px-3 pb-1">
								{otherPendingUi.map((req, i) => (
									<PendingUiCard
										key={`${(req.request as { id?: string }).id ?? i}`}
										sessionId={sessionId}
										req={req}
									/>
								))}
							</div>
						)}
						{canUseAside ? (
							askActive && (!rightOpen || rightTab !== "ask") && (
								<div className="flex items-center gap-2 border-t border-[var(--border-divider)] px-3 py-2 text-xs text-[var(--text-60)]">
									<span className="min-w-0 flex-1 truncate">{t("ask.pendingQuestion")}</span>
									<button type="button" disabled={!ask.route || ask.awaiting} onClick={ask.cancel} className="shrink-0 whitespace-nowrap hover:text-[var(--text)] disabled:opacity-50">{t("ask.skip")}</button>
									<button type="button" onClick={() => useUi.getState().setRightTab("ask")} className="shrink-0 whitespace-nowrap font-medium text-[var(--text)]">{t("ask.openInRightPanel")}</button>
								</div>
							)
						) : ask.route ? (
							<div className="shrink-0 px-3">
								<AskPanel
									key={`${sessionId}:${ask.route.spec.toolCallId}`}
									sessionId={sessionId}
									variant="dock"
									compact={compact}
									spec={ask.route.spec}
									startIndex={ask.route.match.qIndex}
									busy={ask.route.resolution.kind === "auto" || ask.route.resolution.kind === "autoForm"}
									hasComposerDraft={hasAskDraft}
									onSubmit={ask.submit}
									onCancel={ask.cancel}
								/>
							</div>
						) : (
							ask.awaiting && (
								<div className="flex shrink-0 items-center gap-2 px-5 py-3 text-[12px] text-[var(--text-40)]">
									<Loader2 size={12} className="animate-spin" />
									{t("chatView.sessionView.submittingAnswer")}
								</div>
							)
						)}
					</div>

					<div className={centered
						? "mx-auto w-full max-w-[780px] shrink-0 px-6"
						: "mx-auto w-full max-w-3xl shrink-0"}
					>
						{/* Queued messages are grey "排队中" bubbles in the thread (QueuedBubbles).
						    Post-turn manual bar: edit/merge/reorder; with auto-send on the queue is
						    already drained (a failed send restores its item here). */}
						{interruption && (
							<div className="px-3 pb-2">
								<Notice tone="warning">
									{t(interruption === "restart" ? "chatView.streamRestore.restarted" : interruption === "stop" ? "chatView.streamRestore.stopped" : "chatView.streamRestore.disconnected")}
								</Notice>
							</div>
						)}
						<StopTimeoutBanner sessionId={sessionId} />
						{sharing ? (
							<ShareSelectionBar sessionId={sessionId} />
						) : (
							<div className={hideComposer ? "hidden" : centered ? "start-rise" : undefined}>
								<TreeResendBanner sessionId={sessionId} />
								<Composer
									key={sessionId}
									sessionId={sessionId}
									readonly={external}
									compact={compact}
								/>
								{centered && <HomeRecentSessions sessionId={sessionId} />}
							</div>
						)}
					</div>
			{centered && <div className="min-h-[24px] flex-[1.05]" aria-hidden="true" />}
		</div>
	);
}
