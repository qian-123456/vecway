import { isAnnotating, useValueFrozenWhileAnnotating } from "./annotationActive";
import { openImageOrExplain } from "./imageAvailability";
import { renderUserTextWithChips } from "./userTextChips";
import { stripImageMarkers } from "../../lib/transcriptPreview";
import { isHandbackPrompt, trimSideChatItems } from "./sideChatView";
/** [B] Virtualized message stream: turns + in-flight assistant
 * message + live tool cards. Every turn and step carries `id="msg-<itemId>"` so the
 * heatmap and jump navigators can scroll to it. */

import { measureElement, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import clsx from "clsx";
import { flushSync } from "react-dom";
import {
	Check,
	ChevronDown,
	Copy,
	Loader2,
	Pencil,
	RotateCcw,
	X,
} from "lucide-react";
import React, {
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type {
	ToolResultInfo,
	TranscriptItem,
	TurnCheckpoint,
} from "../../lib/contracts";
import { confirmDialog, copyTextWithImages, errMsg } from "../../lib/dialogs";
import { ensureLive, isResumeCancelled } from "../../lib/ensureLive";
import { rpcSend, takeoverExternal } from "../../lib/ipc";
import { isComposing } from "../../lib/hooks";
import { scrollBehavior } from "../../lib/motion";
import { hasToolPrivacyRestored } from "../../lib/privacy";
import { toast } from "../../lib/toast";
import { useT } from "../../stores/language";
import { withModelNotices } from "./modelChangeRows";
import { useDismissedTurnErrors } from "./dismissedTurnErrors";
import {
	clockTime,
	flowMetaOf,
	flowNoticeText,
	isFlowItem,
	persistedCompactionText,
	withFlowNotices,
} from "./flowNotice";
import { formatTokens } from "./sessionStats";
import { cancelCompaction, liveModelLabel, runCompaction, useCompaction } from "./slash/compaction";
import { QueuedBubbles } from "./QueuedBubbles";
import { collectUserImages, holdTranscript, imageMarkerPath, normalizedStreamingContent, queuedEchoIds, setTailScrollAnchor, useLive, type CommandOutputEntry, type FlowNotice, type LiveRequest, type LiveTool, type SessionLive, type UserEcho } from "../../stores/live";
import { useSessions } from "../../stores/sessions";
import { useComposer } from "../../stores/composer";
import { useTurnNav } from "../../stores/turnNav";
import { currentLocateId, useLocate } from "../../stores/locate";
import { LocatePill } from "./LocatePill";
import { useUi } from "../../stores/ui";
import { StartHero } from "../../components/StartHero";
import { openContextWindowForModel } from "../settings/settingsTargets";
import { ToolPrivacyRestored } from "./ActivityHeader";
import { AnswerFooter, AnswerFooterPlaceholder } from "./AnswerFooter";
import { ClampedProse } from "./ClampedProse";
import { TurnDiffCard } from "./TurnDiffCard";
import { AutomationTurnCard } from "./automation/AutomationTurnCard";
import { SpaceTurnCard } from "./spaceBuilder/SpaceTurnCard";
import { collectTurnDiffSummary } from "./turnDiffs";
import { isForkDraftId } from "../sessions/forkDraft";
import { filterToLeafPath, versionsByItem, type TreeVersions } from "./treePath";
import { startTreeResend, useTreeEditPending } from "./treeNav";
import { useTree } from "../../stores/tree";
import { isShareableAnswer, isShareableUser } from "./share/shareEntries";
import { useShareSelection } from "./share/shareStore";
import { useLineClampOverflow } from "../../lib/useLineClamp";
import { AttachmentThumb, FileChip } from "./ImageChips";
import { AutoGrowTextarea } from "./AutoGrowTextarea";
import { QuoteCards } from "./AnnotationQuote";
import { parseAnnotationQuotes } from "./annotationQuoteParse";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import {
	ANSWER_TEXT_CLASS,
	ANSWER_WRAP_CLASS,
	ExecutionDisclosure,
	TurnSteps,
	type StepShape,
	stepStats,
	USER_BUBBLE_CLASS,
	UserMessageBubble,
	LiveWaitingRow,
} from "./ExecutionDisclosure";
import type { ImageAttachment } from "../../lib/contracts";
import { useVisibleSecond } from "../../lib/visibleClock";
import { parseInlineFiles } from "./fileAttach";
import { Markdown } from "../../components/Markdown";
import { isContextOverflowError, splitModelRef } from "./contextOverflow";
import {
	buildToolResultsMap,
	filterVisibleItems,
	resolveToolStatus,
} from "./messageTrace";
import { abortTurn, sendPrompt } from "./send";
import { UnfinishedAnswerRow } from "./UnfinishedAnswerRow";
import { CommandOutputRow } from "./slash/CommandOutputRow";
import { RetryEpisodeRow, RetryNoticeList } from "./RetryNoticeList";
import type { RetryNotice } from "../../stores/retryNotice";
import { isRetryItem, withRetryEpisodes } from "./retryEpisodes";
import { isLocalRowItem, withLocalRows } from "./localRows";
import { AnswerStatsPlaceholder, RequestStatsLine } from "./RequestStatsLine";
import { mergeTurnRequestStats, uncoveredLiveRequests, type RequestStat, requestStatFromItem } from "./requestStats";
import {
	formatDurationCompact,
	formatMessageTimestamp,
	groupTurnBlocks,
	isBriefToolTransition,
	liveAnswerCandidate,
	noticeLabel,
	noticeSummary,
	requestAnchors,
	splitAroundSteers,
	splitInterimProseBySteer,
	splitInterimProseSlices,
	turnRequestItems,
	type HistoryTurnRow,
	type TurnBlock,
} from "./turnGrouping";
import {
	canDetachByGesture,
	detach,
	detectBlankViewport,
	hasWidthLayoutChanged,
	NEAR_BOTTOM_PX,
	initialFollowScroll,
	onScrollPosition,
	USER_INPUT_WINDOW_MS,
	onWroteBottom,
	shouldFollow,
	shouldCompensateResize,
	type FollowScrollState,
} from "./followScroll";
import { estimateBlockHeight } from "./blockEstimate";
import { clearEditDraft, getEditDraft, hasEditDraft, setEditDraft } from "./editDrafts";
import { buildHistoryRows, findRowIndexByItemId } from "./historyRows";
import {
	computePreloadMaxRows,
	planWindowTrim,
	shouldPreloadDirection,
	TRIM_IDLE_MS,
	TRIM_TRIGGER_TOTAL_SCREENS,
	type TrimPlan,
} from "./historyWindowPolicy";
import { useThreadFind } from "./find/threadFindStore";
import {
	calculateBlockCost,
	rowStaticMetrics,
	selectRenderIndexes,
	selectTailIndexes,
} from "./renderBudget";
import { claimEscape } from "../../lib/escapeClaim";
import { flashQuote, quoteAnswerPartHint } from "./annotationLocate";
import { answerPartAnchorId } from "./annotationAnchor";
import { useSessionSubagents } from "./subagents/useSessionSubagents";
import {
	collectSubagentFacts,
	durationWithSubagents,
	turnSubagentSpan,
} from "./turnSubagents";
import { captureReadingAnchor, restoreReadingAnchor, useScrollRetention, type ReadingAnchor } from "./useScrollRetention";
import { bookmarkTop, captureBookmark, resolveBookmark, type Bookmark } from "./readingBookmark";
import { readingPosition } from "../../stores/readingPosition";
import { recordReadingChange } from "../../lib/diagnostics";
import { subscribePaneResize } from "../../stores/paneResize";
import { snapshotInItems } from "./streamSnapshot";

type LiveHandoffEvidence = Parameters<typeof snapshotInItems>[0][];

const EMPTY_ITEMS: TranscriptItem[] = [];
/** Viewport height assumed before the scroll element has been measured. */
const DEFAULT_VIEWPORT_PX = 800;
/** Window after the live row was last painted in which the committed turn's
 *  first measurement counts as the live→committed hand-off. */
const HANDOFF_MEASURE_MS = 5000;
const EMPTY_ECHOES: UserEcho[] = [];
const EMPTY_OUTPUTS: CommandOutputEntry[] = [];

/** In-flight steer echo as an activity step (same shape as persisted). */
function steerStep(echo: UserEcho): StepShape {
	return {
		id: `steer-${echo.id}`,
		kind: "steer",
		item: echo,
		text: stripImageMarkers(echo.text ?? ""),
	};
}
const EMPTY_REQUESTS: LiveRequest[] = [];
const EMPTY_TOOLS: Record<string, LiveTool> = {};
const EMPTY_STEPS: readonly StepShape[] = [];
/** Grace window after tail content changes during which ResizeObserver may still pin to bottom. */
const TAIL_SETTLE_FOLLOW_MS = 800;
const MAX_BLANK_HEALS = 2;
/** Ignore passive involuntary scroll events right after detached handoff restoration. */
const HANDOFF_SCROLL_SUPPRESS_MS = 200;

/** Prose and steering do not own an execution disclosure. */
function isExecutionStep(step: StepShape): boolean {
	return step.kind !== "steer" && (
		(step.kind !== "text" && step.kind !== "narration") ||
		Boolean(step.item && step.item.kind !== "assistant")
	);
}

function turnRestoredPrivacy(
	steps: readonly StepShape[],
	results?: ReadonlyMap<string, ToolResultInfo>,
	liveTools?: Readonly<Record<string, LiveTool>>,
): boolean {
	return steps.some((step) => {
		if (step.kind !== "tool") return false;
		const result = step.result ?? results?.get(step.call.id);
		const live = liveTools?.[step.call.id];
		return resolveToolStatus(live?.status, result) === "done" &&
			hasToolPrivacyRestored(result?.details ?? live?.details);
	});
}

function steerTime(item: UserEcho | undefined, steerDeliveryTimes?: ReadonlyMap<number, number>): number | undefined {
	if (!item) return undefined;
	const deliveredAt = item.userSubmittedAt === undefined ? undefined : steerDeliveryTimes?.get(item.userSubmittedAt);
	const time = item.steerStartedAt ?? deliveredAt ?? Date.parse(item.ts ?? "");
	return Number.isFinite(time) ? time : undefined;
}

function segmentDuration(startedAt: number | undefined, endedAt: number | undefined) {
	return startedAt === undefined || endedAt === undefined ? undefined : Math.max(0, endedAt - startedAt);
}

/** Map persisted activity to its steer-delimited clock, across virtual slices. */
function persistedSegmentClocks(
	steps: readonly StepShape[],
	startedAt: number | undefined,
	endedAt: number | undefined,
	steerDeliveryTimes: ReadonlyMap<number, number> | undefined,
) {
	type Clock = { startedAt?: number; endedAt?: number; firstStepId?: string };
	const byStep = new Map<string, Clock>();
	let clock: Clock = { startedAt };
	for (const step of steps) {
		if (step.kind === "steer") {
			const boundary = steerTime(step.item, steerDeliveryTimes);
			clock.endedAt = boundary;
			clock = { startedAt: boundary };
		} else if (isExecutionStep(step)) {
			clock.firstStepId ??= step.id;
			byStep.set(step.id, clock);
		}
	}
	clock.endedAt = endedAt;
	return { byStep, current: clock };
}

const asObj = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

// Keep the trace rail clear at every width. The column adds back the extra
// 1.25rem per side so wide answers still align with the composer's px-3.
const TRACE_GUTTER_PAD = "px-8";

/** 20px-square ghost icon button, matching the AnswerFooter actions. */
const USER_ACTION_BTN =
	"flex h-5 w-5 items-center justify-center rounded text-[var(--text-30)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] active:scale-[0.97]";

/**
 * User message: right-aligned Codex bubble (70% max width, 22px radius,
 * --chat-user-bg). Long text collapses to a few lines behind 查看更多.
 * Image chips sit right-aligned above the bubble.
 */
export const UserRow = React.memo(function UserRow({
	sessionId,
	item,
	pending = false,
	uncommitted = false,
}: {
	sessionId: string;
	item: TranscriptItem;
	/** Session creation is pending; message actions have no real target yet. */
	pending?: boolean;
	/** A transport acknowledgement does not make the message editable history. */
	uncommitted?: boolean;
}) {
	const { t } = useT();
	const handbackSummaryPrompt = isHandbackPrompt(item);
	const rawText = handbackSummaryPrompt
		? t("sidechat.handbackPromptSummaryLabel")
		: (item.text ?? "");
	const deliveryPhase = (item as UserEcho).deliveryPhase;
	const messageTime = formatMessageTimestamp(item.ts);
	const userText = useMemo(() => stripImageMarkers(rawText), [rawText]);
	const quotes = useMemo(() => parseAnnotationQuotes(rawText), [rawText]);
	const images = useMemo(() => collectUserImages(rawText, item.images), [rawText, item.images]);
	// Presentation strips attachment markers; replay must retain the original payload.
	const replayText = rawText.trim() ? rawText : images.map((image, index) => image.marker || `[Image #${index + 1}]`).join(" ");
	const [expanded, setExpanded] = useState(false);
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	const textRef = useRef<HTMLDivElement>(null);
	const quoteWrapRef = useRef<HTMLDivElement>(null);
	const [quoteOverflowing, setQuoteOverflowing] = useState(false);
	const [editing, setEditing] = useState(() => hasEditDraft(item.id));
	const [draft, setDraft] = useState(() => getEditDraft(item.id) ?? "");
	const [resending, setResending] = useState(false);
	const pendingEdit = useTreeEditPending((s) => s.entries[sessionId]);
	const updateDraft = (v: string) => {
		setDraft(v);
		setEditDraft(item.id, v);
	};
	const closeEditor = () => {
		clearEditDraft(item.id);
		setEditing(false);
	};

	const resendEdited = async () => {
		const text = draft.trim();
		if (!text || resending) return;
		setResending(true);
		try {
			// Stop the in-flight turn first so the edited prompt starts fresh
			// instead of queueing behind the current generation.
			if (useLive.getState().sessions[sessionId]?.streaming) {
				await abortTurn(sessionId);
				await waitForIdle(sessionId);
			}
			await sendPrompt(sessionId, text, { images });
			closeEditor();
		} catch (e) {
			if (!isResumeCancelled(e)) toast.error(t("chat.message.resendFailed", { error: errMsg(e) }));
		} finally {
			setResending(false);
		}
	};

	const validImages = useMemo(
		() => images.filter((img): img is ImageAttachment & { path: string } => Boolean(img.path)),
		[images],
	);

	const textCollapsible = useLineClampOverflow(textRef, "line-clamp-4", 4, [userText, editing, Boolean(quotes)]);
	useLayoutEffect(() => {
		if (!quotes || editing) {
			setQuoteOverflowing(false);
			return;
		}
		const el = quoteWrapRef.current;
		if (!el) return;
		const measure = () => {
			setQuoteOverflowing(el.scrollHeight > 144);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [quotes, editing, rawText]);
	const collapsible = quotes ? quoteOverflowing : textCollapsible;
	const fileAttachments = useMemo(() => {
		const seen = new Set<string>();
		const out: Array<{ index: number; path: string }> = [];
		for (const t of parseInlineFiles(rawText)) {
			if (!t.path || seen.has(t.path)) continue;
			seen.add(t.path);
			out.push({ index: t.index, path: t.path });
		}
		return out;
	}, [rawText]);
	const editInComposer = async () => {
		if (!(await startTreeResend(sessionId, item.id, replayText))) return;
		if (images.length === 0 && fileAttachments.length === 0) return;
		// Rehydrate real paths into the existing composer contract. Normalize slots
		// after unresolved images are omitted so tokens cannot point at another file.
		const referenced = new Set<number>();
		let text = replayText.replace(
			/\[(?:Image|图片)\s*#(\d+)(?:,\s*\d+x\d+)?(?::\s*[^\]]+)?\]|\[图片:\s*([^\]]+)\]/gu,
			(_marker, number: string | undefined, path: string | undefined) => {
				const index = validImages.findIndex((image) => number
					? (image.marker?.match(/#(\d+)/u)?.[1] ?? String(images.indexOf(image) + 1)) === number
					: image.path === path?.trim());
				if (index < 0) return t("chatView.queue.attachmentPlaceholder");
				referenced.add(index);
				return `🖼️#${index + 1}`;
			},
		);
		for (let i = 0; i < validImages.length; i++) {
			if (!referenced.has(i)) text = `${text} 🖼️#${i + 1}`.trim();
		}
		for (const token of parseInlineFiles(text)) {
			const index = fileAttachments.findIndex((file) => file.path === token.path);
			if (index >= 0) text = text.replace(token.match, `📎#${index + 1}`);
		}
		const composer = useComposer.getState();
		composer.setImages(sessionId, validImages.map((image) => ({
			id: image.id, path: image.path, width: image.width ?? undefined, height: image.height ?? undefined,
		})));
		composer.setFiles(sessionId, fileAttachments.map((file) => ({ id: `replay-file-${file.index}`, path: file.path })));
		composer.setDraft(sessionId, text);
	};
	// File-attachment markers render as chips even when they're the only content.
	const hasFileMarkers = useMemo(() => parseInlineFiles(rawText).length > 0, [rawText]);
	const showBubble = userText.trim().length > 0 || hasFileMarkers;
	const showAttachmentPlaceholder = !showBubble && images.length > 0 && validImages.length === 0;
	return (
		<div
			id={`msg-${item.id}`}
			className="group/user-row relative flex w-full flex-col items-end gap-1.5 py-1"
		>
			{(validImages.length > 0 || fileAttachments.length > 0) && (
				<div className="flex max-w-[70%] flex-wrap items-start justify-end gap-1.5">
					{validImages.map((img) => {
						const galleryIndex = validImages.indexOf(img);
						return (
							<AttachmentThumb
								key={img.id}
								path={img.path}
								index={galleryIndex + 1}
								showIndex={validImages.length > 1}
								variant="bubble"
								onOpen={() => setPreviewIndex(galleryIndex)}
							/>
						);
					})}
					{fileAttachments.map((f) => (
						<FileChip key={`file-${f.path}`} path={f.path} index={f.index} variant="bubble" />
					))}
				</div>
			)}
			{previewIndex !== null && validImages.length > 0 && (
				<ImagePreviewModal
					images={validImages.map((img, idx) => ({
						path: img.path,
						marker: img.marker ?? t("chat.execution.imageMarker", { num: idx + 1 }),
					}))}
					initialIndex={previewIndex}
					onClose={() => setPreviewIndex(null)}
				/>
			)}
			{editing ? (
				<div className="flex w-full max-w-[70%] flex-col gap-2 rounded-[22px] bg-[var(--chat-user-bg)] px-4 py-2.5">
					<AutoGrowTextarea
						autoFocus
						value={draft}
						onChange={(e) => updateDraft(e.target.value)}
						onKeyDown={(e) => {
							if (isComposing(e)) return;
							if (e.key === "Escape") {
								claimEscape(e);
								e.stopPropagation();
								closeEditor();
							} else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								void resendEdited();
							}
						}}
						className="w-full resize-none bg-transparent text-[length:var(--chat-user-font-size)] leading-6 text-[var(--text)] outline-none"
					/>
					<div className="flex justify-end gap-1.5 text-[12px]">
						<button
							type="button"
							onClick={closeEditor}
							className="rounded-md px-2.5 py-1 text-[var(--text-60)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] active:scale-[0.97]"
						>
							{t("common.cancel")}
						</button>
						<button
							type="button"
							disabled={resending || !draft.trim()}
							onClick={() => void resendEdited()}
							className="rounded-md bg-[var(--text)] px-2.5 py-1 text-[var(--bg)] transition-[opacity,transform] duration-150 ease-[var(--ease-out)] hover:opacity-90 active:scale-[0.97] disabled:opacity-40 disabled:active:scale-100"
						>
							{resending ? t("chat.message.resending") : t("chat.message.resend")}
						</button>
					</div>
				</div>
			) : showBubble ? (
				<div className={USER_BUBBLE_CLASS}>
					{quotes ? (
						<div
							ref={quoteWrapRef}
							className={clsx(
								!expanded && quoteOverflowing && "max-h-[136px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_75%,transparent_100%)]",
							)}
						>
							<QuoteCards cards={quotes.cards}
								onOpenImageNum={(num) => void openImageOrExplain(images, num, setPreviewIndex)}
								resolveImageNum={(path) => { const idx = validImages.findIndex((img) => img.path === path || imageMarkerPath(img.marker) === path); return idx >= 0 ? idx + 1 : undefined; }}
								resolveFileNum={(path) => fileAttachments.find((file) => file.path === path)?.index}
							/>
							{quotes.body && (
								<div
									ref={textRef}
									className="mt-2 whitespace-pre-wrap break-words"
								>
									{renderUserTextWithChips(quotes.body, (num) => {
										void openImageOrExplain(
											images,
											num,
											setPreviewIndex,
										);
									})}
								</div>
							)}
						</div>
					) : (
						<div
							ref={textRef}
							className={clsx(
								"whitespace-pre-wrap break-words",
								!expanded && collapsible && "line-clamp-4",
							)}
						>
							{renderUserTextWithChips(rawText, (num) => {
								void openImageOrExplain(
									images,
									num,
									setPreviewIndex,
								);
							})}
						</div>
					)}
					{collapsible && (
						<button
							type="button"
							aria-expanded={expanded}
							onClick={() => setExpanded((v) => !v)}
							className="mt-1 inline-flex items-center gap-1 text-[12px] font-medium text-[var(--text-60)] transition-colors hover:text-[var(--text)] select-none focus-visible:outline-none focus-visible:underline"
						>
							<span>{expanded ? t("common.collapse") : t("chat.message.viewMore")}</span>
							<ChevronDown
								size={12}
								className={clsx(
									"shrink-0 transition-transform duration-150",
									expanded && "rotate-180",
								)}
								aria-hidden="true"
							/>
						</button>
					)}
				</div>
			) : showAttachmentPlaceholder ? (
				<div className={USER_BUBBLE_CLASS}>{t("chatView.queue.attachmentPlaceholder")}</div>
			) : null}
			{deliveryPhase && (
				<div role="status" className="flex items-center justify-end gap-1 whitespace-nowrap px-1 text-[11px] text-[var(--text-40)]">
					<Loader2 size={11} className="animate-spin" />
					<span>
						{deliveryPhase === "waking"
							? t("chatView.send.wakingSession")
							: t("chatView.send.sendingMessage")}
					</span>
				</div>
			)}
			{!pending && !handbackSummaryPrompt && <div className="flex items-center justify-end gap-1">
				<div
					className={clsx(
						"flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/user-row:opacity-100",
						pendingEdit === item.id && "opacity-100",
						(editing || isForkDraftId(sessionId)) && "hidden",
					)}
				>
					{!uncommitted && <button
						type="button"
						disabled={Boolean(pendingEdit)}
						onClick={() => {
							// Real sessions share the same branch edit, including
							// idle-suspended sessions that first need to resume.
							if (!isForkDraftId(sessionId)) {
								void editInComposer();
								return;
							}
							updateDraft(replayText);
							setEditing(true);
						}}
						className={USER_ACTION_BTN}
						title={t("chat.message.editAndResend")}
						aria-label={t("chat.message.editAndResend")}
					>
						{pendingEdit === item.id ? <Loader2 size={12} className="animate-spin" /> : <Pencil size={12} />}
					</button>}
					{pendingEdit === item.id && <span role="status" className="whitespace-nowrap text-xs text-[var(--text-60)]">{t("common.loading")}</span>}
					{!uncommitted && <button
						type="button"
						onClick={async () => {
							if (!replayText.trim()) return;
							const preview = userText || t("chatView.queue.attachmentPlaceholder");
							const ok = await confirmDialog(
								t("chat.message.confirmResend", { text: `${preview.slice(0, 100)}${preview.length > 100 ? "…" : ""}` }),
								{ okLabel: t("chat.message.resend") },
							);
							if (!ok) return;
							try {
								await sendPrompt(sessionId, replayText, { images });
								toast.success(t("chat.message.resendingToast"));
							} catch (e) {
								if (!isResumeCancelled(e))
									toast.error(t("chat.message.resendFailed", { error: errMsg(e) }));
							}
						}}
						className={USER_ACTION_BTN}
						title={t("chat.message.resendThisMessage")}
						aria-label={t("chat.message.resendThisMessage")}
					>
						<RotateCcw size={12} />
					</button>}
					<button
						type="button"
						onClick={async () => {
							try {
								await copyTextWithImages(
									userText,
									validImages.map((i) => i.path),
									rawText,
									fileAttachments.map((f) => f.path),
								);
								toast.success(
									validImages.length + fileAttachments.length > 0
										? t("chat.message.copiedWithImages", { count: validImages.length + fileAttachments.length })
										: t("chat.message.copiedUserMessage"),
								);
							} catch (e) {
								toast.error(t("chat.message.copyFailed", { error: errMsg(e) }));
							}
						}}
						className={USER_ACTION_BTN}
						title={t("chat.message.copyMessage")}
						aria-label={t("chat.message.copyMessage")}
					>
						<Copy size={12} />
					</button>
				</div>
				{messageTime && (
					<span className="px-1 text-[11px] leading-5 tabular-nums text-[var(--text-30)]">{messageTime}</span>
				)}
			</div>}
		</div>
	);
});

/** Resolve once the session's turn has stopped streaming (or after a timeout). */
function waitForIdle(sessionId: string, timeoutMs = 5000): Promise<void> {
	return new Promise((resolve) => {
		if (!useLive.getState().sessions[sessionId]?.streaming) return resolve();
		const timer = window.setTimeout(done, timeoutMs);
		const unsub = useLive.subscribe((s) => {
			if (!s.sessions[sessionId]?.streaming) done();
		});
		function done() {
			window.clearTimeout(timer);
			unsub();
			resolve();
		}
	});
}

const LONG_INSTRUCTIONS_CHARS = 90;

function formatElapsedShort(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function CompactionInstructionsPreview({ instructions }: { instructions: string }) {
	const { t } = useT();
	const isLong = instructions.includes("\n") || instructions.length > LONG_INSTRUCTIONS_CHARS;
	const [expanded, setExpanded] = useState(false);
	return (
		<div className="flex items-start gap-2">
			<span className="shrink-0 whitespace-nowrap pt-[1px] text-[10px] font-medium text-[var(--text-40)]">
				{t("chat.flow.instructionsLabel")}
			</span>
			<div
				className={clsx(
					"min-w-0 flex-1 select-text break-words leading-[1.45]",
					isLong && !expanded ? "line-clamp-1" : "whitespace-pre-wrap",
				)}
			>
				{instructions}
			</div>
			{isLong && (
				<button
					type="button"
					aria-expanded={expanded}
					onClick={() => setExpanded((v) => !v)}
					className="shrink-0 whitespace-nowrap text-[11px] text-[var(--text-40)] underline-offset-2 transition-colors hover:text-[var(--text)] hover:underline"
				>
					{expanded ? t("chat.flow.collapseInstructions") : t("chat.flow.expandInstructions")}
				</button>
			)}
		</div>
	);
}

function CompactionProtocolRow({
	sessionId,
	item,
	meta,
}: {
	sessionId: string;
	item: TranscriptItem;
	meta: FlowNotice;
}) {
	const { t } = useT();
	const status = isFlowItem(item) ? meta.status : "done";
	const now = useVisibleSecond(status === "running");
	const [cancelling, setCancelling] = useState(false);
	const [showDoneInstructions, setShowDoneInstructions] = useState(false);
	const [showError, setShowError] = useState(false);

	const streaming = useLive((s) => s.sessions[sessionId]?.streaming === true);
	const manualCompacting = useCompaction((s) => s.active[sessionId] === true);
	const autoCompacting = useLive(
		(s) =>
			s.sessions[sessionId]?.state?.isCompacting === true ||
			(s.sessions[sessionId]?.flowNotices?.some(
				(n) => n.kind === "compaction" && n.status === "running",
			) ??
				false),
	);
	const retryDisabled = streaming || manualCompacting || autoCompacting;

	if (status === "running") {
		const elapsedMs = Math.max(0, now - meta.startedAt);
		const isSlow = elapsedMs >= 60_000;
		const baseLabel = flowNoticeText(meta);
		const elapsedLabel = t("chat.flow.elapsed", { time: formatElapsedShort(elapsedMs) });
		const headerText = `${baseLabel} · ${elapsedLabel}`;
		return (
			<div id={`msg-${item.id}`} className="my-1.5 py-0.5">
				<div className="flex items-center gap-2">
					<div className="h-px flex-1 bg-[var(--line)]" />
					<span
						className="flex min-w-0 max-w-[85%] flex-wrap items-center justify-center gap-1.5 px-1 text-center text-[11px] text-[var(--text-30)]"
						title={headerText}
					>
						<span className="whitespace-pre-wrap break-words">{headerText}</span>
						<Loader2
							size={11}
							className="shrink-0 animate-spin"
							aria-label={t("chat.message.inProgress")}
						/>
						{isSlow && (
							<>
								<span className="whitespace-nowrap text-[var(--status-warning,#d97706)]">
									· {t("chat.flow.slowHint")}
								</span>
								<button
									type="button"
									disabled={cancelling}
									onClick={() => {
										setCancelling(true);
										void cancelCompaction(sessionId).finally(() => setCancelling(false));
									}}
									className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] leading-[14px] text-rose-500 transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
								>
									<X size={10} />
									<span>{t("chat.flow.cancel")}</span>
								</button>
							</>
						)}
					</span>
					<div className="h-px flex-1 bg-[var(--line)]" />
				</div>
				{meta.instructions && (
					<div className="mx-auto mt-1.5 w-full max-w-[640px] rounded-lg border border-[var(--line)] bg-[var(--well-bg)]/70 px-3 py-1.5 text-[11px] text-[var(--text-60)]">
						<CompactionInstructionsPreview instructions={meta.instructions} />
					</div>
				)}
			</div>
		);
	}

	if (status === "error") {
		const prefix = meta.timedOut
			? t("chat.flow.compactionTimedOut")
			: t("chat.flow.compactionFailed");
		const timeStr = meta.endedAt ? clockTime(meta.endedAt) : "";
		const headerText = timeStr ? `${prefix} · ${timeStr}` : prefix;
		const hasDiagnostics =
			meta.elapsedMs !== undefined ||
			meta.tokensBefore !== undefined ||
			Boolean(meta.modelLabel);
		return (
			<div id={`msg-${item.id}`} className="my-1.5 py-0.5">
				<div className="flex items-center gap-2">
					<div className="h-px flex-1 bg-[var(--line)]" />
					<button
						type="button"
						aria-expanded={showError}
						onClick={() => setShowError((open) => !open)}
						className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-1 text-[11px] text-[var(--status-error,var(--danger,#dc2626))] hover:bg-[var(--ghost-hover)]"
					>
						<span className="truncate">{headerText}</span>
						<ChevronDown size={12} className={showError ? "shrink-0 rotate-180" : "shrink-0"} />
					</button>
						<button
							type="button"
							disabled={retryDisabled}
							onClick={() => {
								void runCompaction({
									sessionId,
									retryOf: meta.id,
									instructions: meta.instructions,
									modelLabel: meta.modelLabel ?? liveModelLabel(sessionId),
									rpcSend: (command) => rpcSend(sessionId, command),
									ensureAlive: async () => {
										if (!useLive.getState().sessions[sessionId]?.alive) {
											await ensureLive(sessionId);
										}
									},
									errorText: (err) => (isResumeCancelled(err) ? null : errMsg(err)),
								});
							}}
							className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1 py-1 text-[11px] text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] disabled:cursor-not-allowed disabled:opacity-40"
						>
							<RotateCcw size={11} />
							<span>
								{meta.instructions
									? t("chat.flow.retryWithInstructions")
									: t("chat.flow.retryCompaction")}
							</span>
						</button>
					<button
						type="button"
						aria-label={t("common.close")}
						title={t("common.close")}
						onClick={() => useLive.getState().dismissFlowNotice(sessionId, meta.id)}
						className="shrink-0 rounded p-1 text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
					>
						<X size={13} />
					</button>
					<div className="h-px flex-1 bg-[var(--line)]" />
				</div>
				{showError && (
				<div className="mx-auto mt-1 max-w-[640px] px-3 py-1 text-[12px] [overflow-wrap:anywhere]">
					{meta.detail && (
						<div className="select-text whitespace-pre-wrap break-words leading-[1.5] text-[var(--text)]">
							{meta.detail}
						</div>
					)}
					{hasDiagnostics && (
						<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-40)]">
							{meta.elapsedMs !== undefined && (
								<span className="whitespace-nowrap">
									{t("chat.flow.diagDuration", {
										time: formatDurationCompact(meta.elapsedMs),
									})}
								</span>
							)}
							{meta.tokensBefore !== undefined && (
								<span className="whitespace-nowrap">
									{t("chat.flow.diagContext", {
										tokens: formatTokens(meta.tokensBefore),
									})}
								</span>
							)}
							{meta.modelLabel && (
								<span className="break-words">
									{t("chat.flow.diagModel", { model: meta.modelLabel })}
								</span>
							)}
						</div>
					)}
					{meta.instructions && (
						<div className="mt-1.5 border-t border-[var(--line)] pt-1.5 text-[11px] text-[var(--text-60)]">
							<CompactionInstructionsPreview instructions={meta.instructions} />
						</div>
					)}
				</div>
				)}
			</div>
		);
	}

	const doneText = isFlowItem(item) ? flowNoticeText(item.flow) : persistedCompactionText(item);
	return (
		<div id={`msg-${item.id}`} className="my-1.5 py-0.5">
			<div className="flex items-center gap-2">
				<div className="h-px flex-1 bg-[var(--line)]" />
				<span className="flex min-w-0 max-w-[85%] flex-wrap items-center justify-center gap-1.5 px-1 text-center text-[11px] text-[var(--text-30)]">
					<span className="whitespace-pre-wrap break-words" title={doneText}>
						{doneText}
					</span>
					{meta.instructions && (
						<button
							type="button"
							aria-expanded={showDoneInstructions}
							onClick={() => setShowDoneInstructions((v) => !v)}
							className="shrink-0 whitespace-nowrap text-[11px] text-[var(--text-40)] underline-offset-2 transition-colors hover:text-[var(--text)] hover:underline"
						>
							{showDoneInstructions
								? t("chat.flow.hideInstructions")
								: t("chat.flow.viewInstructions")}
						</button>
					)}
				</span>
				<div className="h-px flex-1 bg-[var(--line)]" />
			</div>
			{meta.instructions && showDoneInstructions && (
				<div className="mx-auto mt-1.5 w-full max-w-[640px] rounded-xl border border-[var(--line)] bg-[var(--well-bg)] px-3 py-2 text-[11px]">
					<div className="mb-1 text-[10px] font-medium text-[var(--text-40)]">
						{t("chat.flow.instructionsLabel")}
					</div>
					<div className="select-text whitespace-pre-wrap break-words leading-[1.5] text-[var(--text-60)]">
						{meta.instructions}
					</div>
				</div>
			)}
		</div>
	);
}

/**
 * Protocol row for system events (model change, compaction, …): centered
 * small tertiary text between hairlines — no pill, no icon tile.
 */
const ProtocolRow = React.memo(function ProtocolRow({
	sessionId,
	item,
}: {
	sessionId: string;
	item: TranscriptItem;
}) {
	const { t } = useT();
	if (isLocalRowItem(item)) {
		const row = item.localRow;
		return row.type === "echo" ? (
			<div id={`msg-${row.echo.id}`} className="opacity-90">
				<UserRow sessionId={sessionId} item={row.echo} />
			</div>
		) : (
			<div id={`msg-${item.id}`}>
				<CommandOutputRow sessionId={sessionId} entry={row.entry} />
			</div>
		);
	}
	if (isRetryItem(item)) return <RetryEpisodeRow sessionId={sessionId} episode={item.retry} />;
	const compactionMeta = item.kind === "compaction" ? flowMetaOf(item) : undefined;
	if (compactionMeta && compactionMeta.kind === "compaction") {
		return <CompactionProtocolRow sessionId={sessionId} item={item} meta={compactionMeta} />;
	}
	const label = noticeLabel(item);
	const summary = noticeSummary(item);
	const text = summary ? `${label} · ${summary}` : label;
	const running = isFlowItem(item) && item.flow.status === "running";

	return (
		<div
			id={`msg-${item.id}`}
			className="my-1.5 flex items-center gap-2 py-0.5"
		>
			<div className="h-px flex-1 bg-[var(--line)]" />
			<span
				className="flex min-w-0 max-w-[80%] flex-wrap items-center justify-center gap-1 whitespace-pre-wrap break-words px-1 text-center text-[11px] text-[var(--text-30)]"
				title={text}
			>
				{text}
				{running && <Loader2 size={11} className="animate-spin" aria-label={t("chat.message.inProgress")} />}
			</span>
			<div className="h-px flex-1 bg-[var(--line)]" />
		</div>
	);
});

/**
 * Share-selection wrapper: while selection mode is active it adds a left
 * checkbox gutter, makes the whole message a single click target and mutes the
 * message's own interactive content.
 */
function ShareSelectable({
	active,
	selected,
	onToggle,
	children,
}: {
	active: boolean;
	selected: boolean;
	onToggle: () => void;
	children: React.ReactNode;
}) {
	if (!active) return <>{children}</>;
	return (
		<div
			role="checkbox"
			aria-checked={selected}
			tabIndex={0}
			onClick={onToggle}
			onKeyDown={(e) => {
				if (e.key === " " || e.key === "Enter") {
					e.preventDefault();
					onToggle();
				}
			}}
			className={clsx(
				"relative -mx-2 cursor-pointer select-none rounded-xl py-0.5 pl-9 pr-2 transition-colors focus-visible:outline-none",
				selected ? "bg-[var(--bg-active-fill)]" : "hover:bg-[var(--ghost-hover)]",
			)}
		>
			<span
				aria-hidden
				className={clsx(
					"absolute left-2.5 top-3 flex h-4 w-4 items-center justify-center rounded-full border transition-colors",
					selected
						? "border-[var(--text)] bg-[var(--text)] text-[var(--bg-panel)]"
						: "border-[var(--text-30)] text-transparent",
				)}
			>
				<Check size={11} strokeWidth={3} />
			</span>
			<div className="pointer-events-none">{children}</div>
		</div>
	);
}

/**
 * A full turn in Codex style:
 * 1. Right-aligned user bubble
 * 2. Collapsed "已处理 …" divider over intermediate activity rows
 * 3. Plain assistant markdown answer (no bubble, no avatar)
 * 4. Hover-only ghost footer (copy/fork/meta)
 */
const TurnBlockRow = React.memo(function TurnBlockRow({
	sessionId,
	block,
	isLatestTurn,
	streamingThisTurn = false,
	nextSteerAt,
	steerDeliveryTimes,
	liveEndedAt,
	toolResultsByCallId,
	sessionCwd,
	sessionFile,
	subagentsRunning,
	subagentEndedAt,
	turnCheckpoint,
	turns,
	sessionWorking,
	onTurnsChange,
	highlightedId,
	versions,
	holdingLiveTurn = false,
	liveAnswerFolded = false,
	liveDisclosure,
	joinsNextAnswer = false,
}: {
	sessionId: string;
	/** One part of a turn (the whole turn when it is not split). */
	block: HistoryTurnRow;
	isLatestTurn?: boolean;
	streamingThisTurn?: boolean;
	/** The next delivered live steer already ended the last persisted stretch. */
	nextSteerAt?: number;
	steerDeliveryTimes?: ReadonlyMap<number, number>;
	liveEndedAt?: number;
	toolResultsByCallId?: Map<string, ToolResultInfo>;
	sessionCwd: string;
	sessionFile: string;
	turnCheckpoint?: TurnCheckpoint;
	turns?: TurnCheckpoint[];
	sessionWorking?: boolean;
	onTurnsChange?: () => void;
	highlightedId?: string | null;
	/** Sibling versions of this turn's answer (version switcher in the footer). */
	versions?: TreeVersions;
	/** A subagent this turn dispatched is still running after the parent finished. */
	subagentsRunning?: boolean;
	/** Latest end among the turn's finished subagents (epoch ms). */
	subagentEndedAt?: number;
	/** Live StreamingRow is still holding below this turn while transcript catches up. */
	holdingLiveTurn?: boolean;
	/** Persisted steps can fold once StreamingRow below begins streaming the final answer. */
	liveAnswerFolded?: boolean;
	liveDisclosure?: React.ComponentProps<typeof ExecutionDisclosure>["liveDisclosure"];
	/** The next virtual slice or the streaming row continues this answer. */
	joinsNextAnswer?: boolean;
}) {
	const { t } = useT();
	const [forceOpenSteps, setForceOpenSteps] = useState(false);
	const [continuingAnswer, setContinuingAnswer] = useState(false);
	const selecting = useShareSelection((s) => s.sessionId === sessionId);
	const userSelected = useShareSelection(
		(s) => !!block.userItem && s.selectedIds.includes(block.userItem.id),
	);
	const answerSelected = useShareSelection(
		(s) => !!block.answerItem && s.selectedIds.includes(block.answerItem.id),
	);
	const toggleShare = useShareSelection((s) => s.toggle);
	const userStartedAt = useMemo(() => {
		const ts = block.turn.userItem?.ts ? Date.parse(block.turn.userItem.ts) : Number.NaN;
		return Number.isNaN(ts) ? undefined : ts;
	}, [block.turn.userItem?.ts]);
	// The parent's turn can end while its subagents keep going; then the title
	// stays live and the final duration covers the subagents' span.
	const awaitingSubagents = subagentsRunning === true && (!streamingThisTurn || Boolean(block.turn.answerItem));
	// The in-flight turn ticks on the live store's clock, the same one the
	// streaming row used before this header took over.
	const liveTurnStartedAt = useLive((s) =>
		streamingThisTurn || holdingLiveTurn || (isLatestTurn === true && awaitingSubagents)
			? (s.sessions[sessionId]?.turnStartedAt ?? null)
			: null,
	);
	const turnStartedAt = liveTurnStartedAt ?? userStartedAt;
	const turnDurationMs = durationWithSubagents(
		block.durationMs,
		block.endedAtMs,
		subagentEndedAt,
	);
	// A long answer is cut across parts: render only this part's slice.
	const answerSource = block.answerSlice ?? block.answerItem?.text;
	const answerText = useMemo(() => {
		if (!answerSource) return "";
		return stripImageMarkers(answerSource);
	}, [answerSource]);
	const isAnswerContinuation = (block.answerSliceIndex ?? 0) > 0;
	// The footer copies the whole answer, not just the last slice.
	const fullAnswerText = useMemo(() => {
		if (block.answerSlice === undefined) return answerText;
		return block.answerItem?.text ? stripImageMarkers(block.answerItem.text) : "";
	}, [block.answerSlice, block.answerItem?.text, answerText]);
	const answerTime = formatMessageTimestamp(block.answerItem?.ts);
	const hasHighlightedStep = useMemo(() => {
		if (!highlightedId || block.intermediateSteps.length === 0) return false;
		return block.intermediateSteps.some(
			(s) =>
				s.id === highlightedId ||
				(s.kind === "tool" &&
					(s.call.id === highlightedId || s.result?.toolCallId === highlightedId)),
		);
	}, [highlightedId, block.intermediateSteps]);
	const segments = useMemo(
		() => splitInterimProseBySteer(block.intermediateSteps),
		[block.intermediateSteps],
	);
	const firstStepsSeg = block.ownsFirstFold
		? segments.findIndex((s) => s.type === "steps" && s.folded.length > 0)
		: -1;
	const segmentClocks = useMemo(() => {
		const steps = block.turn.intermediateSteps;
		return nextSteerAt !== undefined || steps.some((s) => s.kind === "steer")
			? persistedSegmentClocks(steps, turnStartedAt, nextSteerAt ?? liveEndedAt ?? (
				streamingThisTurn && !block.turn.answerItem ? undefined : block.turn.endedAtMs
			), steerDeliveryTimes)
			: undefined;
	}, [block.turn, turnStartedAt, nextSteerAt, liveEndedAt, streamingThisTurn, steerDeliveryTimes]);
	const inProgress = (streamingThisTurn || holdingLiveTurn) && !block.turn.answerItem;
	const clampBriefProse = useValueFrozenWhileAnnotating(!awaitingSubagents && (!streamingThisTurn || liveAnswerFolded));

	// One model request per assistant message in the turn; the answer's own
	// request renders under the answer body instead of inside the steps.
	const requests = useMemo(() => {
		const out: { id: string; stat: RequestStat }[] = [];
		for (const item of turnRequestItems(block.turn.intermediateSteps, block.turn.answerItem)) {
			const stat = requestStatFromItem(item);
			if (stat) out.push({ id: item.id, stat });
		}
		return out;
	}, [block.turn.intermediateSteps, block.turn.answerItem]);
	const answerRequestId = block.turn.answerItem?.id;
	const statsRows = useMemo(
		() => statsForSteps(block.turn.intermediateSteps, requests, answerRequestId),
		[block.turn.intermediateSteps, requests, answerRequestId],
	);
	const turnStats = useMemo<RequestStat[]>(
		() => requests.map((r) => r.stat),
		[requests],
	);
	const liveRequests = useLive((s) =>
		isLatestTurn && block.ownsFirstFold && !block.turn.answerItem && streamingThisTurn
			? (s.sessions[sessionId]?.liveRequests ?? EMPTY_REQUESTS)
			: EMPTY_REQUESTS,
	);
	const mergeLiveStats =
		isLatestTurn && block.ownsFirstFold && !block.turn.answerItem &&
		block.turn.intermediateSteps.length > 0 && (streamingThisTurn || holdingLiveTurn);
	const liveMergedTurnStats = useMemo(() => {
		if (!mergeLiveStats) return turnStats;
		const persistedCallIds = new Set<string>();
		for (const step of block.turn.intermediateSteps) {
			if (step.kind === "tool") persistedCallIds.add(step.call.id);
		}
		const persistedTimes = new Set<number>();
		for (const stat of turnStats) {
			if (stat.completedAt !== null) persistedTimes.add(stat.completedAt);
		}
		return mergeTurnRequestStats(turnStats, liveRequests, persistedCallIds, persistedTimes);
	}, [mergeLiveStats, turnStats, liveRequests, block.turn.intermediateSteps]);
	const holdingTurnStats = mergeLiveStats && holdingLiveTurn && !streamingThisTurn;
	const frozenTurnStatsRef = useRef(liveMergedTurnStats);
	useLayoutEffect(() => {
		if (!holdingTurnStats) frozenTurnStatsRef.current = liveMergedTurnStats;
	}, [holdingTurnStats, liveMergedTurnStats]);
	const effectiveTurnStats = holdingTurnStats ? frozenTurnStatsRef.current : liveMergedTurnStats;
	const answerStat = useMemo(() => {
		if (!answerRequestId) return null;
		return requests.find((r) => r.id === answerRequestId)?.stat ?? null;
	}, [requests, answerRequestId]);

	const isTurnSettled =
		block.isLastTurnPart && !streamingThisTurn && !awaitingSubagents && !holdingLiveTurn;
	const hasTurnDiff = useMemo(
		() =>
			block.isLastTurnPart &&
			collectTurnDiffSummary({
				steps: block.turn.intermediateSteps,
				toolResultsByCallId,
				turnCheckpoint,
				cwd: sessionCwd,
			}).files.length > 0,
		[block.isLastTurnPart, block.turn.intermediateSteps, toolResultsByCallId, turnCheckpoint, sessionCwd],
	);
	const answerIsError = block.answerItem?.stopReason === "error";
	const terminalErrorReason = useMemo(() => {
		if (answerIsError && block.answerItem) return answerStat?.error ?? t("chatView.stats.fallbackError");
		if (!block.answerItem && isTurnSettled) {
			const tailReq = requests[requests.length - 1];
			if (tailReq?.stat.error) return tailReq.stat.error;
		}
		return null;
	}, [answerIsError, block.answerItem, answerStat, isTurnSettled, requests, t]);
	const turnErrorKey =
		block.answerItem?.id ?? requests[requests.length - 1]?.id ?? block.turn.id;
	const errorDismissed = useDismissedTurnErrors(
		(s) => s.dismissedBySession[sessionId]?.includes(turnErrorKey) ?? false,
	);
	const dismissTurnError = useCallback(() => {
		useDismissedTurnErrors.getState().dismiss(sessionId, turnErrorKey);
	}, [sessionId, turnErrorKey]);
	const hasPartialErrorProse = Boolean(
		answerIsError &&
			block.answerItem?.errorMessage?.trim() &&
			answerText.trim() &&
			answerText.trim() !== block.answerItem.errorMessage.trim(),
	);
	const hasVisibleInterimProse = useMemo(
		() =>
			segments.some(
				(seg) =>
					seg.type === "steps" &&
					seg.prose.some(
						(step) =>
							(step.kind === "text" || step.kind === "narration") &&
							step.text.trim().length > 0,
					),
			),
		[segments],
	);
	const hasAskTool = useMemo(
		() =>
			block.turn.intermediateSteps.some(
				(step) => step.kind === "tool" && step.call.name === "ask",
			),
		[block.turn.intermediateSteps],
	);
	const showMissingFinalAnswerCard =
		isTurnSettled &&
		!terminalErrorReason &&
		block.answerItem?.stopReason !== "aborted" &&
		!answerText.trim() &&
		block.turn.intermediateSteps.length > 0 &&
		!hasVisibleInterimProse &&
		!hasAskTool;

	const canContinueAnswer = isLatestTurn && !isForkDraftId(sessionId);
	const continueDisabled = continuingAnswer || sessionWorking || !isTurnSettled;
	const continueAnswer = async () => {
		if (!canContinueAnswer || continueDisabled) return;
		setContinuingAnswer(true);
		try {
			if (useSessions.getState().sessions[sessionId]?.status === "external") {
				const confirmed = await confirmDialog(t("chatView.send.takeoverConfirm"), {
					danger: true,
					okLabel: t("chatView.send.takeoverAction"),
				});
				if (!confirmed) return;
				await takeoverExternal(sessionId);
			} else if (!useLive.getState().sessions[sessionId]?.alive) {
				await ensureLive(sessionId);
			}
			// OMP resume would interrupt a running answer, not queue behind it.
			const current = useLive.getState().sessions[sessionId];
			if (current?.streaming || current?.state?.isCompacting) return;
			await rpcSend(sessionId, { type: "resume" });
		} catch (err) {
			if (!isResumeCancelled(err)) {
				toast.error(t("chat.message.continueAnswerFailed", { error: errMsg(err) }));
			}
		} finally {
			setContinuingAnswer(false);
		}
	};

	const openComposerModelPicker = () => {
		const btn =
			document.querySelector<HTMLButtonElement>(
				`button[data-model-picker="${CSS.escape(sessionId)}"]`,
			) ?? document.querySelector<HTMLButtonElement>("button[data-model-picker]");
		if (btn) {
			btn.scrollIntoView({ block: "nearest" });
			btn.click();
		}
	};

	// Consecutive answer slices share the same paragraph gap as a single
	// streaming Markdown body. Only the outer edges need row padding.
	const continuesAnswer = (block.answerSliceIndex ?? 0) > 0;
	return (
		<div className={clsx("flex flex-col", !continuesAnswer && "pt-1", !joinsNextAnswer && "pb-1")}>
			{/* User query bubble (absent when the turn has no visible user message) */}
			{block.userItem && (
				<ShareSelectable
					active={selecting && isShareableUser(block.userItem)}
					selected={userSelected}
					onToggle={() => block.userItem && toggleShare(block.userItem.id)}
				>
					<UserRow sessionId={sessionId} item={block.userItem} />
				</ShareSelectable>
			)}

			{/* Collapsed intermediate steps under the worked-for divider; user
			    messages delivered mid-turn stay visible between the groups. */}
			{segments.map((seg, si) => {
				if (seg.type === "steer") {
					return (
						<div
							key={seg.step.id}
							id={`msg-${seg.step.id}`}
							className="flex flex-col items-end gap-1.5 py-1"
						>
							<UserMessageBubble
								text={seg.step.kind === "steer" ? (seg.step.item.text ?? seg.step.text) : ""}
								images={seg.step.kind === "steer" ? seg.step.item.images : undefined}
							/>
						</div>
					);
				}
				const isFirst = si === firstStepsSeg;
				const firstStep = seg.folded[0];
				const clock = firstStep && segmentClocks?.byStep.get(firstStep.id);
				const ownsSegmentHeader = clock ? clock.firstStepId === firstStep.id : isFirst;
				const currentSegment = !segmentClocks || (clock === segmentClocks.current && nextSteerAt === undefined);
				const liveOpen = inProgress && currentSegment && !liveAnswerFolded;
				const durationMs = clock
					? ownsSegmentHeader ? segmentDuration(clock.startedAt, clock.endedAt) : undefined
					: isFirst ? segmentDuration(turnStartedAt, liveEndedAt) ?? turnDurationMs : undefined;
				return (
					<React.Fragment key={`seg-${seg.folded[0]?.id ?? seg.prose[0]?.id ?? si}`}>
						{seg.folded.length > 0 && (
							<ExecutionDisclosure
								sessionId={sessionId}
								steps={seg.folded}
								durationMs={durationMs}
								isStreaming={streamingThisTurn && inProgress && currentSegment && ownsSegmentHeader}
								awaitingSubagents={isFirst && awaitingSubagents}
								liveOpen={liveOpen}
								liveDisclosure={liveDisclosure}
								hideHeader={liveOpen && !ownsSegmentHeader}
								startedAt={clock ? clock.startedAt : turnStartedAt}
								forceExpanded={hasHighlightedStep || forceOpenSteps ? true : null}
								toolResultsByCallId={toolResultsByCallId}
								highlightedStepId={hasHighlightedStep ? highlightedId : null}
								statsRows={statsRows}
								turnStats={isFirst ? effectiveTurnStats : undefined}
							/>
						)}
						{/* Interim assistant prose stays on the thread column right after
						    its own fold: it was readable while streaming and must not
						    vanish into the fold, nor land after the steer it preceded. */}
						{seg.prose.map((step) => {
							if (step.kind !== "text" && step.kind !== "narration") return null;
							const body = <Markdown text={stripImageMarkers(step.text)} sessionId={sessionId} />;
							const brief = clampBriefProse && isBriefToolTransition(step, segments.slice(si + 1));
							return (
								<div
									key={step.id}
									id={`msg-${step.id}`}
									className="py-1 text-[length:var(--chat-font-size)] text-[var(--text)]"
								>
									{brief ? <ClampedProse>{body}</ClampedProse> : body}
									{stepStats(statsRows, step.id)}
								</div>
							);
						})}
					</React.Fragment>
				);
			})}
			{/* Assistant answer — plain prose on the thread column */}
			{block.answerItem && (
				block.answerItem.stopReason === "aborted" && !answerText ? (
					<div
						id={block.renderAnswerAnchor ? `msg-${block.answerItem.id}` : undefined}
						className="py-1 text-[length:var(--chat-font-size)] text-[var(--text-30)]"
					>
						{block.durationMs ? t("chat.message.stoppedWithTime", { time: formatDurationCompact(block.durationMs) }) : t("chat.message.stopped")}
						{answerTime && (
							<span className="ml-2 tabular-nums text-[11px] text-[var(--text-30)]" title={t("chat.message.responseTime")}>
								{answerTime}
							</span>
						)}
						{isTurnSettled && hasTurnDiff && (
							<TurnDiffCard
								sessionId={sessionId}
								steps={block.turn.intermediateSteps}
								toolResultsByCallId={toolResultsByCallId}
								turnCheckpoint={turnCheckpoint}
								sessionCwd={sessionCwd}
								isLatestTurn={isLatestTurn}
							/>
						)}
						{block.isLastTurnPart && (
							<AutomationTurnCard
								sessionId={sessionId}
								steps={block.turn.intermediateSteps}
								toolResultsByCallId={toolResultsByCallId}
							/>
						)}
						{block.isLastTurnPart && (
							<SpaceTurnCard
								sessionId={sessionId}
								steps={block.turn.intermediateSteps}
								toolResultsByCallId={toolResultsByCallId}
							/>
						)}
						{/* Stopped turns still need undo / changed files / fork. */}
						{!selecting && !isForkDraftId(sessionId) && (
							<AnswerFooter
								compact
								hideChangedFiles={hasTurnDiff}
								sessionId={sessionId}
								cwd={sessionCwd}
								sessionFile={sessionFile}
								turnCheckpoint={turnCheckpoint}
								turns={turns}
								sessionWorking={sessionWorking}
								onDoneUndo={onTurnsChange}
								answerItemId={block.answerItem.id}
								versions={versions}
							/>
						)}
					</div>
				) : (
				<ShareSelectable
					active={selecting && isShareableAnswer(block.answerItem)}
					selected={answerSelected}
					onToggle={() => block.answerItem && toggleShare(block.answerItem.id)}
				>
				<div
					id={answerPartAnchorId(block.answerItem.id, block.answerSliceIndex)}
					data-message-item-id={block.answerItem.id}
					data-annotation-turn-id={block.turn.userItem?.id}
					data-answer-part={block.answerSliceIndex}
					className={ANSWER_WRAP_CLASS}
				>
					{(!answerIsError || hasPartialErrorProse) && !showMissingFinalAnswerCard && (
						<div className={ANSWER_TEXT_CLASS}>
							{answerText ? (
								<Markdown text={answerText} sessionId={sessionId} />
							) : isAnswerContinuation ? null : (
								<span className="italic text-[var(--text-40)]">{t("chat.message.emptyReply")}</span>
							)}
						</div>
					)}
					{block.isLastTurnPart && (!answerIsError || hasPartialErrorProse) && answerText.trim() &&
						turnRestoredPrivacy(block.turn.intermediateSteps, toolResultsByCallId) && <ToolPrivacyRestored standalone />}
					{block.isLastTurnPart && block.answerItem.stopReason === "aborted" && (
						<p className="py-1 text-[length:var(--chat-font-size)] text-[var(--text-30)]">
							{block.durationMs ? t("chat.message.stoppedWithTime", { time: formatDurationCompact(block.durationMs) }) : t("chat.message.stopped")}
						</p>
					)}
					{block.isLastTurnPart && answerIsError && terminalErrorReason && !errorDismissed && (
						<TurnErrorCard
							reason={terminalErrorReason}
							modelRef={block.answerItem.model ?? block.turn.userItem?.model}
							continueDisabled={continueDisabled}
							onContinue={canContinueAnswer ? continueAnswer : undefined}
							onSwitchModel={openComposerModelPicker}
							onDismiss={dismissTurnError}
						/>
					)}

					{isTurnSettled && hasTurnDiff && (
						<TurnDiffCard
							sessionId={sessionId}
							steps={block.turn.intermediateSteps}
							toolResultsByCallId={toolResultsByCallId}
							turnCheckpoint={turnCheckpoint}
							sessionCwd={sessionCwd}
							isLatestTurn={isLatestTurn}
						/>
					)}
					{block.isLastTurnPart && (
						<AutomationTurnCard
							sessionId={sessionId}
							steps={block.turn.intermediateSteps}
							toolResultsByCallId={toolResultsByCallId}
						/>
					)}
					{block.isLastTurnPart && (
						<SpaceTurnCard
							sessionId={sessionId}
							steps={block.turn.intermediateSteps}
							toolResultsByCallId={toolResultsByCallId}
						/>
					)}

					{/* The answer request's stats line sits above the footer and is
					    always visible, even when the steps above stay collapsed. */}
					{block.isLastTurnPart && answerStat && !answerStat.error && (
						<RequestStatsLine stat={answerStat} className="mt-0.5" omitTime />
					)}
					{/* Hover-only ghost footer */}
					{block.isLastTurnPart && !selecting && !isForkDraftId(sessionId) && (
						<AnswerFooter
							hideChangedFiles={hasTurnDiff}
							sessionId={sessionId}
							cwd={sessionCwd}
							sessionFile={sessionFile}
							turnCheckpoint={turnCheckpoint}
							turns={turns}
							sessionWorking={sessionWorking}
							answerTime={answerTime}
							onDoneUndo={onTurnsChange}
							answerText={fullAnswerText}
							answerItemId={block.answerItem.id}
							versions={versions}
						/>
					)}
				</div>
				</ShareSelectable>
				)
			)}
			{!block.answerItem && isTurnSettled && terminalErrorReason && !errorDismissed && (
				<TurnErrorCard
					reason={terminalErrorReason}
					modelRef={block.turn.userItem?.model}
					continueDisabled={continueDisabled}
					onContinue={canContinueAnswer ? continueAnswer : undefined}
					onSwitchModel={openComposerModelPicker}
					onDismiss={dismissTurnError}
				/>
			)}
			{showMissingFinalAnswerCard && (
				<div className="my-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--bg-panel)] px-3.5 py-2.5 text-[12px] text-[var(--text-60)]">
					<span>{t("chat.message.noFinalAnswerNotice")}</span>
					<div className="flex flex-wrap items-center gap-2">
						{!forceOpenSteps && (
							<button
								type="button"
								onClick={() => setForceOpenSteps(true)}
								className="rounded-full border border-[var(--line)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-60)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] active:scale-[0.97]"
							>
								{t("chat.message.expandStepsAction")}
							</button>
						)}
						{canContinueAnswer && (
							<button
								type="button"
								disabled={continueDisabled}
								onClick={continueAnswer}
								className="whitespace-nowrap rounded-full bg-[var(--text)] px-3 py-1 text-[11px] font-medium text-[var(--bg-panel)] transition-[opacity,transform] duration-150 ease-[var(--ease-out)] hover:opacity-85 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100"
							>
								{t("chat.message.continueAnswer")}
							</button>
						)}
					</div>
				</div>
			)}
			{!block.answerItem && isTurnSettled && hasTurnDiff && (
				<TurnDiffCard
					sessionId={sessionId}
					steps={block.turn.intermediateSteps}
					toolResultsByCallId={toolResultsByCallId}
					turnCheckpoint={turnCheckpoint}
					sessionCwd={sessionCwd}
					isLatestTurn={isLatestTurn}
				/>
			)}
			{!block.answerItem && block.isLastTurnPart && (
				<AutomationTurnCard
					sessionId={sessionId}
					steps={block.turn.intermediateSteps}
					toolResultsByCallId={toolResultsByCallId}
				/>
			)}
			{!block.answerItem && block.isLastTurnPart && (
				<SpaceTurnCard
					sessionId={sessionId}
					steps={block.turn.intermediateSteps}
					toolResultsByCallId={toolResultsByCallId}
				/>
			)}
		</div>
	);
});

/** Prominent inline card for an unrecovered terminal turn error, with full error text and recovery buttons. */
export function TurnErrorCard({
	reason,
	modelRef,
	continueDisabled,
	onContinue,
	onSwitchModel,
	onDismiss,
}: {
	reason: string;
	modelRef: string | null | undefined;
	continueDisabled?: boolean;
	onContinue?: () => void;
	onSwitchModel: () => void;
	onDismiss?: () => void;
}) {
	const { t } = useT();
	return (
		<div
			role="alert"
			className="my-1.5 flex w-full flex-col gap-2 rounded-xl border border-rose-500/30 bg-rose-500/8 px-3.5 py-3 text-[12px]"
		>
			<div className="flex items-start justify-between gap-2">
				<div className="font-medium text-rose-500">
					{t("chat.message.turnFailedTitle")}
				</div>
				{onDismiss && (
					<button
						type="button"
						onClick={onDismiss}
						aria-label={t("chat.message.dismissError")}
						title={t("chat.message.dismissError")}
						className="-mr-1 -mt-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-40)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-rose-500/12 hover:text-rose-500 active:scale-[0.97]"
					>
						<X className="h-3.5 w-3.5" aria-hidden="true" />
					</button>
				)}
			</div>
			<div className="select-text whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-[var(--text)]">
				{reason}
			</div>
			{isContextOverflowError(reason) && <ContextOverflowHint modelRef={modelRef} />}
			<div className="flex flex-wrap items-center gap-2 pt-0.5">
				{onContinue && (
					<button
						type="button"
						disabled={continueDisabled}
						onClick={onContinue}
						className="whitespace-nowrap rounded-full bg-[var(--text)] px-3 py-1 text-[11px] font-medium text-[var(--bg-panel)] transition-[opacity,transform] duration-150 ease-[var(--ease-out)] hover:opacity-85 active:scale-[0.97] disabled:opacity-50 disabled:active:scale-100"
					>
						{t("chat.message.continueAnswer")}
					</button>
				)}
				<button
					type="button"
					onClick={onSwitchModel}
					className="rounded-full border border-[var(--line)] bg-[var(--bg-panel)] px-3 py-1 text-[11px] font-medium text-[var(--text-60)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] active:scale-[0.97]"
				>
					{t("chat.message.switchModel")}
				</button>
			</div>
		</div>
	);
}

/** Hint under a context-overflow error: jump to the model's context-window row. */
function ContextOverflowHint({ modelRef }: { modelRef: string | null | undefined }) {
	const { t } = useT();
	const onClick = () => {
		const ref = splitModelRef(modelRef);
		if (ref) openContextWindowForModel(ref.providerId, ref.modelId);
		else useUi.getState().openSettings("context-window");
	};
	return (
		<div className="mt-1 text-[12px] text-[var(--text-60)]">
			{t("chat.message.contextTooLargeHint")}
			<button
				type="button"
				onClick={onClick}
				className="cursor-pointer text-[var(--link)] hover:text-[var(--link-hover)] hover:underline"
			>
				{t("chat.message.goToAdjust")}
			</button>
		</div>
	);
}

/**
 * Isolated StreamingRow: subscribes to streamingMessage directly so MessageList
 * does NOT re-render on every token. Renders the in-flight turn as Codex
 * activity rows (thinking / tools / text) via the shared TurnSteps list.
 */
type LivePseudoStep = StepShape;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/** Resolve once across all segments. A hidden owner is not a missing row:
 * only painting that step may paint the associated request line. */
function statsForSteps(
	steps: StepShape[],
	requests: readonly { id: string; stat: RequestStat }[],
	answerId?: string,
) {
	if (!requests.length || !steps.length) return undefined;
	const anchors = requestAnchors(steps);
	const rows = new Map<string, RequestStat>();
	for (const request of requests) {
		if (request.id === answerId) continue;
		const anchor = anchors.get(request.id);
		if (anchor) rows.set(anchor, request.stat);
	}
	return rows;
}

function makeLiveToolStep(
	id: string,
	args: unknown,
	name: string | undefined,
	liveTools: Record<string, LiveTool>,
	toolResultsByCallId: Map<string, ToolResultInfo> | undefined,
	requestOfCall: Map<string, string>,
): LivePseudoStep {
	const live = liveTools[id];
	return {
		id: `live-tool-${id}`,
		kind: "tool",
		call: {
			id,
			name: live?.toolName ?? name ?? "",
			args: live?.args ?? args ?? {},
			intent: live?.intent ?? null,
		},
		result: toolResultsByCallId?.get(id),
		requestId: requestOfCall.get(id),
	};
}

const StreamingRow = React.memo(function StreamingRow({
	sessionId,
	sessionCwd = "",
	toolResultsByCallId,
	onScrollRequest,
	showTimer,
	segmentStartedAt,
	pendingSteers,
	liveEndedAt,
	liveDisclosure,
	holding,
	joinPreviousRow,
	traceGutter,
	annotationTurnId,
	canWaitForModel,
	persistedCallIds,
	persistedSteps = EMPTY_STEPS,
	persistedRequestTimes,
	onLiveEvidence,
	onAnswerFoldChange,
}: {
	sessionId: string;
	sessionCwd?: string;
	toolResultsByCallId?: Map<string, ToolResultInfo>;
	onScrollRequest?: () => void;
	/** False when persisted steps already own the disclosure for the first stretch. */
	showTimer: boolean;
	segmentStartedAt?: number;
	pendingSteers: readonly UserEcho[];
	liveEndedAt?: number;
	liveDisclosure: { open: boolean; toggle: () => void };
	joinPreviousRow: boolean;
	traceGutter?: boolean;
	annotationTurnId?: string;
	canWaitForModel: boolean;
	/** The stream ended; the row paints its last snapshot until the committed
	 * turn replaces it. */
	holding: boolean;
	/** Tool-call ids the committed latest turn already shows (dedupe). */
	persistedCallIds: ReadonlySet<string>;
	/** Already-persisted intermediate steps of the latest turn while live. */
	persistedSteps?: readonly StepShape[];
	/** Completed request identities already present in the visible transcript. */
	persistedRequestTimes: ReadonlySet<number>;
	/** Last painted content that a new transcript page must fully cover. */
	onLiveEvidence: (evidence: LiveHandoffEvidence) => void;
	/** Notifies the parent when the streaming final answer folds persisted steps. */
	onAnswerFoldChange?: (folded: boolean) => void;
}) {
	const streamingMessage = useLive(
		(s) => s.sessions[sessionId]?.streamingMessage ?? null,
	);
	const selecting = useShareSelection((s) => s.sessionId === sessionId);
	// Step index each in-flight steer was sent at, scoped to the streaming
	// message it interrupted: the steer stays where persisted grouping will
	// later place it (after the steps already emitted when it was sent).
	const steerAnchors = useRef(
		new Map<string, { at: number }>(),
	);
	const liveTools = useLive(
		(s) => s.sessions[sessionId]?.tools ?? EMPTY_TOOLS,
	);
	const thinkingStartedAt = useLive(
		(s) => s.sessions[sessionId]?.thinkingStartedAt ?? null,
	);
	const thinkingEndedAt = useLive(
		(s) => s.sessions[sessionId]?.thinkingEndedAt ?? null,
	);
	const liveRequests = useLive(
		(s) => s.sessions[sessionId]?.liveRequests ?? EMPTY_REQUESTS,
	);
	const retryNotices = useLive((s) => s.sessions[sessionId]?.retryNotices);
	const retryFallback = useLive((s) => s.sessions[sessionId]?.retryFallback);
	// Index requests once at a message boundary. Streaming tokens must not
	// rescan every prior request once for each paragraph in the handoff.
	const { requestOfCall, requestById } = useMemo(() => {
		const requestOfCall = new Map<string, string>();
		const requestById = new Map<string, LiveRequest>();
		for (const req of liveRequests) {
			if (!requestById.has(req.id)) requestById.set(req.id, req);
			for (const callId of req.toolCallIds) requestOfCall.set(callId, req.id);
		}
		return { requestOfCall, requestById };
	}, [liveRequests]);
	// Use the same clock as the persisted disclosure, including a steer
	// which has already moved to the transcript.
	const [mountedAt] = useState(() => Date.now());
	const liveTurnStartedAt = useLive((s) => s.sessions[sessionId]?.turnStartedAt ?? null);
	const streamStartedAt = segmentStartedAt ?? liveTurnStartedAt ?? mountedAt;

	// Reuse the normalized content cached per streamingMessage snapshot so
	// re-renders triggered by unrelated state do not re-run think-tag parsing.
	const streamingContent = useMemo(
		() => normalizedStreamingContent(streamingMessage),
		[streamingMessage],
	);

	// Stable prefix: completed requests + retry rows. Memoized separately from
	// `streamingContent` so streaming text tokens never rebuild completed rows.
	const completedPrefix = useMemo(() => {
		const out: LivePseudoStep[] = [];
		const seenToolIds = new Set<string>();
		// Retry rows sit where they were raised: after the requests finished
		// by then, before whatever the retried request produces.
		const finished = liveRequests.length;
		const noticeGroups = new Map<number, RetryNotice[]>();
		for (const n of retryNotices ?? []) {
			const at = Math.min(n.anchor ?? finished, finished);
			const existing = noticeGroups.get(at);
			if (existing) existing.push(n);
			else noticeGroups.set(at, [n]);
		}
		let lastFallbackAt: number | undefined;
		for (const [at, g] of noticeGroups) {
			if (g.some((n) => n.kind === "fallback")) lastFallbackAt = at;
		}
		const pushRetry = (at: number) => {
			const group = noticeGroups.get(at);
			if (!group) return;
			out.push({
				id: `live-retry-${group[0].id}`,
				kind: "retry",
				notices: group,
				...(at === lastFallbackAt && retryFallback ? { fallback: retryFallback } : {}),
			});
		};
		// Finished requests first, in arrival order: their thinking / prose /
		// tool rows stay where they happened instead of collapsing to the top.
		pushRetry(0);
		const requestBoundaries = [out.length];
		liveRequests.forEach((req, reqIdx) => {
			// A failed request (retried by omp) produced nothing: show its
			// failure line right here, before the later requests' rows.
			if (req.stat.error && req.parts.length === 0 && req.toolCallIds.length === 0) {
				out.push({
					id: `live-failed-${req.id}`,
					kind: "request-failed",
					requestId: req.id,
				});
			}
			req.parts.forEach((part, partIdx) => {
				if (part.kind === "thinking") {
					out.push({
						id: `live-thinking-r${reqIdx}-${partIdx}`,
						kind: "thinking",
						thinking: part.text,
						durationMs: part.durationMs,
						requestId: req.id,
					});
				} else if (part.kind === "text" || part.kind === "narration") {
					out.push({
						id: `live-${part.kind}-r${reqIdx}-${partIdx}`,
						kind: part.kind,
						text: part.text,
						requestId: req.id,
					});
				} else if (!seenToolIds.has(part.id)) {
					seenToolIds.add(part.id);
					out.push(
						makeLiveToolStep(
							part.id,
							undefined,
							undefined,
							liveTools,
							toolResultsByCallId,
							requestOfCall,
						),
					);
				}
			});
			pushRetry(reqIdx + 1);
			requestBoundaries.push(out.length);
		});
		return { steps: out, seenToolIds, requestBoundaries };
	}, [
		liveRequests,
		retryNotices,
		retryFallback,
		liveTools,
		toolResultsByCallId,
		requestOfCall,
	]);

	// Live tail: only the currently streaming assistant message + orphan tools.
	const tailSteps = useMemo<LivePseudoStep[]>(() => {
		const out: LivePseudoStep[] = [];
		const seen = new Set<string>();
		const finished = liveRequests.length;
		// The in-flight message comes last; only its newest thinking part can
		// still be running, and it is the final row of the block.
		let lastThinkingIdx = -1;
		for (let i = 0; i < streamingContent.length; i++) {
			const o = asObj(streamingContent[i]);
			if ((o.type === "thinking" || o.type === "thought") && o.narration !== true) {
				lastThinkingIdx = i;
			}
		}
		// Same ids the finished request will give these rows (`r<finished>-<n>`,
		// n counting kept parts only) so message_end does not remount them.
		let keptIdx = -1;
		for (let ci = 0; ci < streamingContent.length; ci++) {
			const o = asObj(streamingContent[ci]);
			const t = o.type;
			const partIdx = ci + 1;
			if (t === "thinking" || t === "thought") {
				const thinking = String(o.thinking ?? o.text ?? "");
				if (!thinking) continue;
				keptIdx += 1;
				if (o.narration === true) {
					out.push({
						id: `live-narration-r${finished}-${keptIdx}`,
						kind: "narration",
						text: thinking,
						streaming: partIdx === streamingContent.length,
					});
					continue;
				}
				const isLast = partIdx - 1 === lastThinkingIdx;
				const running = isLast && !thinkingEndedAt;
				out.push({
					id: `live-thinking-r${finished}-${keptIdx}`,
					kind: "thinking",
					thinking,
					running,
					durationMs:
						isLast && thinkingStartedAt && thinkingEndedAt
							? thinkingEndedAt - thinkingStartedAt
							: undefined,
				});
			} else if (t === "tool_use" || t === "toolCall") {
				const id = String(o.id ?? "");
				if (!id) continue;
				keptIdx += 1;
				if (completedPrefix.seenToolIds.has(id) || seen.has(id)) continue;
				seen.add(id);
				out.push(
					makeLiveToolStep(
						id,
						o.input ?? o.arguments,
						String(o.name ?? ""),
						liveTools,
						toolResultsByCallId,
						requestOfCall,
					),
				);
			} else if (t === "text") {
				const txt = String(o.text ?? "");
				if (!txt.trim()) continue;
				keptIdx += 1;
				out.push({
					id: `live-${o.narration === true ? "narration" : "text"}-r${finished}-${keptIdx}`,
					kind: o.narration === true ? "narration" : "text",
					text: txt,
					// Only the part the model is writing right now is unfinished.
					streaming: partIdx === streamingContent.length,
				});
			}
		}
		// Live tools never declared in the streaming message still render.
		for (const id in liveTools) {
			if (!Object.prototype.hasOwnProperty.call(liveTools, id)) continue;
			if (completedPrefix.seenToolIds.has(id) || seen.has(id)) continue;
			const live = liveTools[id];
			out.push({
				id: `live-tool-${id}`,
				kind: "tool",
				call: {
					id,
					name: live.toolName,
					args: live.args,
					intent: live.intent,
				},
				result: toolResultsByCallId?.get(id),
				requestId: requestOfCall.get(id),
			});
		}
		return out;
	}, [
		streamingContent,
		completedPrefix.seenToolIds,
		liveRequests.length,
		liveTools,
		toolResultsByCallId,
		requestOfCall,
		thinkingStartedAt,
		thinkingEndedAt,
	]);

	// Coverage changes when a request finishes or history advances, not when
	// another token arrives. Preserve request indices and steer anchors.
	const coverage = useMemo(() => {
		if (!persistedCallIds.size && !persistedRequestTimes.size) return { requests: liveRequests, covered: EMPTY_STRING_SET };
		const uncovered = uncoveredLiveRequests(liveRequests, persistedCallIds, persistedRequestTimes);
		if (uncovered.length === liveRequests.length) return { requests: liveRequests, covered: EMPTY_STRING_SET };
		const covered = new Set(requestById.keys());
		for (const req of uncovered) covered.delete(req.id);
		return { requests: uncovered, covered };
	}, [persistedCallIds, persistedRequestTimes, liveRequests, requestById]);
	const filterCommitted = useCallback((rows: LivePseudoStep[]) => {
		if (!coverage.covered.size && !persistedCallIds.size) return rows;
		return rows.filter((s) => {
			if (s.kind === "tool" && persistedCallIds.has(s.call.id)) return false;
			return !("requestId" in s && s.requestId && coverage.covered.has(s.requestId));
		});
	}, [coverage, persistedCallIds]);
	const visiblePrefix = useMemo(() => filterCommitted(completedPrefix.steps), [completedPrefix.steps, filterCommitted]);

	const steps = useMemo<LivePseudoStep[]>(() => {
		const anchors = steerAnchors.current;
		const steers = pendingSteers;
		if (steers.length === 0) {
			if (anchors.size > 0) anchors.clear();
			if (!tailSteps.length) return visiblePrefix;
			const tail = filterCommitted(tailSteps);
			if (!visiblePrefix.length) return tail;
			return tail.length ? [...visiblePrefix, ...tail] : visiblePrefix;
		}
		const out = [...completedPrefix.steps, ...tailSteps];
		for (const id of anchors.keys()) {
			if (!steers.some((e) => e.id === id)) anchors.delete(id);
		}
		const placed = steers.map((echo) => {
			let anchor = anchors.get(echo.id);
			if (!anchor) {
				const at = echo.steerRequestCount === undefined
					? out.length
					: completedPrefix.requestBoundaries[echo.steerRequestCount] ?? out.length;
				anchor = { at };
				anchors.set(echo.id, anchor);
			}
			// Rows of finished requests keep their order, so the anchor stays
			// valid across message boundaries (a delivered steer must not jump).
			return { at: anchor.at, step: steerStep(echo) };
		});
		for (let i = placed.length - 1; i >= 0; i--) {
			const { at, step } = placed[i];
			out.splice(Math.min(at, out.length), 0, step);
		}
		return filterCommitted(out);
	}, [completedPrefix, tailSteps, pendingSteers, visiblePrefix, filterCommitted]);

	const liveVisible = useMemo(() => ({ visibleSteps: steps, requests: coverage.requests }), [steps, coverage.requests]);
	useLayoutEffect(() => {
		if (holding) return;
		const evidence: LiveHandoffEvidence = [];
		const proseByRequest = new Map<string | undefined, string[]>();
		for (const step of liveVisible.visibleSteps) {
			if (step.kind === "text" || step.kind === "narration") {
				const prose = proseByRequest.get(step.requestId) ?? [];
				prose.push(step.text);
				proseByRequest.set(step.requestId, prose);
			} else if (step.kind === "tool") {
				evidence.push({ answerText: "", toolIds: [step.call.id] });
			}
		}
		for (const [requestId, prose] of proseByRequest) {
			const request = requestId ? requestById.get(requestId) : undefined;
			const timing = request ? request.sourceTiming : streamingMessage;
			evidence.push({
				answerText: prose.join("\n\n"), toolIds: [],
				// Coverage needs the request clock, not the in-flight tool arguments.
				streamingMessage: timing && { timestamp: timing.timestamp, completedAt: timing.completedAt },
			});
		}
		onLiveEvidence(evidence);
	}, [holding, liveVisible, requestById, streamingMessage, onLiveEvidence]);

	// While `holding` (the stream ended, the transcript has not caught up) the
	// store is already cleared: keep painting the last live snapshot (already
	// deduped against the committed turn) so the turn does not blank out nor
	// repeat committed steps before the committed block replaces it.
	const frozenRef = useRef(liveVisible);
	if (!holding) frozenRef.current = liveVisible;
	const { visibleSteps, requests } = holding ? frozenRef.current : liveVisible;
	const liveTurnStats = useMemo(() => requests.map((r) => r.stat), [requests]);
	const frozenToolsRef = useRef(liveTools);
	if (!holding) frozenToolsRef.current = liveTools;
	const effectiveLiveTools = holding ? frozenToolsRef.current : liveTools;

	// Prose enters the same answer slot on its first token. If more work
	// follows, it becomes interim prose; agent_end alone never reclassifies it.
	const answer = liveAnswerCandidate(visibleSteps);
	const reserveAnswerFooter = answer !== null && !selecting && !isForkDraftId(sessionId);
	const candidateRequestId = answer?.kind === "text" ? answer.requestId : undefined;
	const candidateStat = candidateRequestId
		? requests.find((r) => r.id === candidateRequestId)?.stat
		: undefined;
	const answerStreaming = useValueFrozenWhileAnnotating(!holding && answer?.kind === "text" && Boolean(answer.streaming));
	const folded = useValueFrozenWhileAnnotating(answer !== null);
	useLayoutEffect(() => {
		onAnswerFoldChange?.(!showTimer && folded);
	}, [showTimer, folded, onAnswerFoldChange]);
	const activity = useMemo(
		() => answer ? visibleSteps.slice(0, -1) : visibleSteps,
		[visibleSteps, answer],
	);
	const statsRows = useMemo(
		() => statsForSteps(activity, requests, candidateRequestId),
		[activity, requests, candidateRequestId],
	);
	// Until the run ends, its trailing prose can still become interim prose.
	const heldAnswerSteps = useMemo(() => {
		if (!holding || !answer) return EMPTY_STEPS;
		if (persistedSteps.length === 0) return activity;
		return activity.length > 0 ? [...persistedSteps, ...activity] : persistedSteps;
	}, [holding, answer, persistedSteps, activity]);

	useEffect(() => {
		if (!holding) onScrollRequest?.();
	}, [visibleSteps.length, folded, holding, onScrollRequest]);

	const nodes: React.ReactNode[] = [];
	const stretches = splitAroundSteers(activity);
	let startedAt = streamStartedAt;
	let segmentId = "live-disclosure";
	let firstStretch = true;
	for (let i = 0; i < stretches.length; i++) {
		const stretch = stretches[i];
		if (stretch.type === "steer") {
			const step = stretch.step;
			if (step.kind !== "steer") continue;
			nodes.push(
				<div key={step.id} id={`msg-${step.id}`} className="flex flex-col items-end gap-1.5 py-1">
					<UserMessageBubble text={step.item?.text ?? step.text} images={step.item?.images} />
				</div>,
			);
			startedAt = steerTime(step.item) ?? startedAt;
			segmentId = `live-disclosure-${step.id}`;
			firstStretch = false;
			continue;
		}

		const next = stretches[i + 1];
		const nextSteer = next?.type === "steer" && next.step.kind === "steer" ? next.step : undefined;
		const endedAt = nextSteer ? steerTime(nextSteer.item) : liveEndedAt;
		const currentStretch = !nextSteer;
		const ownsHeader = !firstStretch || showTimer;
		const slices = folded ? splitInterimProseSlices(stretch.steps) : [{ folded: stretch.steps, prose: EMPTY_STEPS }];
		let firstFold = true;
		for (const slice of slices) {
			const steps = slice.folded;
			if (steps.some(isExecutionStep) && (ownsHeader || folded)) {
				const hasClock = firstFold && ownsHeader;
				nodes.push(
					<ExecutionDisclosure
						key={firstFold ? segmentId : `fold-${steps[0].id}`}
						sessionId={sessionId}
						steps={steps}
						liveOpen={!folded && currentStretch}
						liveDisclosure={liveDisclosure}
						isStreaming={hasClock && currentStretch && !holding}
						startedAt={startedAt}
						durationMs={hasClock ? segmentDuration(startedAt, endedAt) : undefined}
						toolResultsByCallId={toolResultsByCallId}
						statsRows={statsRows}
						turnStats={firstStretch && hasClock ? liveTurnStats : undefined}
					/>,
				);
				firstFold = false;
			} else if (steps.length > 0 && (liveDisclosure.open || !currentStretch)) {
				nodes.push(
					<TurnSteps
						key={`steps-${segmentId}`}
						sessionId={sessionId}
						steps={steps}
						toolResultsByCallId={toolResultsByCallId}
						statsRows={statsRows}
					/>,
				);
			}
			for (const step of slice.prose) {
				if (step.kind !== "text" && step.kind !== "narration") continue;
				nodes.push(
					<div key={step.id} id={`msg-${step.id}`} className="py-1 text-[length:var(--chat-font-size)] text-[var(--text)]">
						<Markdown text={stripImageMarkers(step.text)} sessionId={sessionId} />
						{stepStats(statsRows, step.id)}
					</div>,
				);
			}
		}
	}
	if (!folded) {
		// Between model moves nothing is running: keep a 「正在思考」 row at the
		// bottom, like Codex, so the turn never looks stalled.
		// A tool counts as running when omp says so, or when it is the trailing
		// call still being written (no live entry, no result yet). Older
		// result-less rows are finished history and must not hide the wait row.
		const tail = stretches[stretches.length - 1];
		const currentSteps = tail?.type === "steps" ? tail.steps : EMPTY_STEPS;
		const busy =
			Object.values(liveTools).some((t) => t.status === "running") ||
			currentSteps.some(
				(s, i) =>
					(s.kind === "thinking" && s.running) ||
					((s.kind === "text" || s.kind === "narration") && s.streaming) ||
					(s.kind === "tool" &&
						!s.result &&
						(liveTools[s.call.id]?.status === "running" ||
							(i === currentSteps.length - 1 && !liveTools[s.call.id]))),
			);
		if (liveDisclosure.open && !busy && !holding && !answer && (canWaitForModel || activity.length > 0)) {
			nodes.push(<LiveWaitingRow key="live-waiting" />);
		}
	}
	if (answer?.kind === "text") {
		const answerText = stripImageMarkers(answer.text);
		nodes.push(
			<div key="live-answer" id="msg-live-answer" data-annotation-turn-id={annotationTurnId} className={ANSWER_WRAP_CLASS}>
				<div className={ANSWER_TEXT_CLASS}>
					<Markdown
						text={answerText}
						sessionId={sessionId}
						streaming={answerStreaming}
					/>
				</div>
				{heldAnswerSteps.length > 0 && answerText.trim() &&
					turnRestoredPrivacy(heldAnswerSteps, toolResultsByCallId, effectiveLiveTools) && <ToolPrivacyRestored standalone />}
				{heldAnswerSteps.length > 0 && (
					<TurnDiffCard
						sessionId={sessionId}
						steps={heldAnswerSteps}
						toolResultsByCallId={toolResultsByCallId}
						liveTools={effectiveLiveTools}
						sessionCwd={sessionCwd}
						isLatestTurn
					/>
				)}
				{candidateStat && !candidateStat.error && (
					<RequestStatsLine stat={candidateStat} className="mt-0.5" omitTime />
				)}
				{!candidateStat && <AnswerStatsPlaceholder />}
				{reserveAnswerFooter && <AnswerFooterPlaceholder />}
			</div>,
		);
	}

	if (nodes.length === 0) return null;
	return (
		<div
			id="msg-live"
			className={clsx("w-full pb-1", !joinPreviousRow && "pt-1", traceGutter ? TRACE_GUTTER_PAD : "px-3")}
		>
			<div className={clsx("flex flex-col pb-1", !joinPreviousRow && "pt-1")}>{nodes}</div>
		</div>
	);
});

type MountedWindow = { first: string; last: string };

function mountedWindow(box: HTMLDivElement | null): MountedWindow | null {
	const rows = box?.querySelectorAll<HTMLElement>(":scope > [data-row-key]");
	const first = rows?.[0]?.dataset.rowKey;
	const last = rows?.[rows.length - 1]?.dataset.rowKey;
	return first && last ? { first, last } : null;
}

type PaneReadingPosition = {
	anchor: ReadingAnchor | null;
	window: MountedWindow | null;
	followBottom: boolean;
	released: boolean;
	interrupted: boolean;
	initialWidth: number;
	changedWidth: boolean;
};

function syncVirtualizerRect(v: Virtualizer<HTMLDivElement, Element>, scroller: HTMLDivElement): void {
	const height = Math.round(scroller.clientHeight);
	const width = Math.round(scroller.clientWidth);
	if (height > 0 && (!v.scrollRect || v.scrollRect.height !== height || v.scrollRect.width !== width)) {
		v.scrollRect = { width, height };
	}
}

export function MessageList({
	sessionId,
	scrollRef,
	traceGutter,
	onScrollState,
	isLoadingTranscript = false,
	transcriptError = null,
	onRetryTranscript,
	onHoldTimeout,
	onLoadOlderHistory,
	onLoadNewerHistory,
	onTrimHistoryWindow,
	onJumpToLatestHistory,
	onLoadAllHistory,
	scrollToBottomRef,
	turns = [],
	sessionCwd = "",
	sessionFile = "",
	sessionWorking = false,
	onTurnsChange,
	onEmptyChange,
}: {
	sessionId: string;
	scrollRef: React.RefObject<HTMLDivElement | null>;
	/** Reserve the left gutter for the ChatTrace dash strip. */
	traceGutter?: boolean;
	onScrollState?: (s: { nearBottom: boolean; hasNewMessages: boolean }) => void;
	isLoadingTranscript?: boolean;
	transcriptError?: string | null;
	onRetryTranscript?: () => void;
	onHoldTimeout?: () => void;
	onLoadOlderHistory?: (beforeApply: () => void, maxRows?: number) => Promise<boolean>;
	onLoadNewerHistory?: (maxRows?: number) => Promise<boolean>;
	onTrimHistoryWindow?: (plan: TrimPlan, beforeApply?: () => void) => boolean;
	onJumpToLatestHistory?: () => Promise<boolean>;
	onLoadAllHistory?: (reason?: "message") => Promise<boolean>;
	scrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
	turns?: TurnCheckpoint[];
	sessionCwd?: string;
	sessionFile?: string;
	sessionWorking?: boolean;
	onTurnsChange?: () => void;
	/** Fires when the "nothing to show yet" state toggles, so the parent can
	 * center the composer under the empty-state hero. */
	onEmptyChange?: (empty: boolean) => void;
}) {
	const { t } = useT();
	// Narrow subscriptions — NOT subscribing to whole session object!
	const rawItems = useLive((s) => s.sessions[sessionId]?.items ?? EMPTY_ITEMS);
	const liveTailId = useLive((s) => s.sessions[sessionId]?.tailId ?? null);
	const hasOlderHistory = useLive((s) => !!s.sessions[sessionId]?.historyWindow?.olderCursor);
	const hasNewerHistory = useLive((s) => !!s.sessions[sessionId]?.historyWindow?.newerCursor);
	const statsPending = useLive((s) => Boolean(s.sessions[sessionId]?.historyWindow?.statsPending));
	const prependVersion = useLive((s) => s.sessions[sessionId]?.historyWindow?.prependVersion ?? 0);
	const [loadingOlderFor, setLoadingOlderFor] = useState<string | null>(null);
	const [loadingNewerFor, setLoadingNewerFor] = useState<string | null>(null);
	const olderHistoryRequestRef = useRef<{ sessionId: string } | null>(null);
	const newerHistoryRequestRef = useRef<{ sessionId: string } | null>(null);
	const preloadCooldownUntilRef = useRef(0);
	const preloadChainCountRef = useRef(0);
	const preloadChainTimerRef = useRef(0);
	const lastUserScrollAtRef = useRef(0);
	const pointerDownRef = useRef(false);
	const trimTimerRef = useRef(0);
	const prependAnchorRef = useRef<{
		sessionId: string;
		version: number;
		firstItemId: string;
		window: MountedWindow | null;
		scrollTop: number;
		textAnchor: ReadingAnchor | null;
		rowKey: string | number | bigint;
		anchorItemId: string | null;
		answerItemId: string | null;
		answerSliceIndex: number | undefined;
		innerAnchorId: string | null;
		viewportOffset: number;
		visualTop: number | null;
		mode: "prepend" | "top-trim";
		itemCount: number;
	} | null>(null);
	const pendingDomSnapRef = useRef<{
		sessionId: string;
		textAnchor: ReadingAnchor | null;
		rowKey: string | number | bigint;
		innerAnchorId: string | null;
		visualTop: number;
		expiresAt: number;
		settled: boolean;
		expectedScrollTop: number;
	} | null>(null);
	const [prependRenderTick, rerenderAfterPrepend] = useState(0);
	useLayoutEffect(() => () => {
		if (olderHistoryRequestRef.current?.sessionId === sessionId) olderHistoryRequestRef.current = null;
		if (newerHistoryRequestRef.current?.sessionId === sessionId) newerHistoryRequestRef.current = null;
		if (prependAnchorRef.current?.sessionId === sessionId) prependAnchorRef.current = null;
		if (pendingDomSnapRef.current?.sessionId === sessionId) pendingDomSnapRef.current = null;
		window.clearTimeout(trimTimerRef.current);
		trimTimerRef.current = 0;
		window.clearTimeout(preloadChainTimerRef.current);
		preloadChainTimerRef.current = 0;
		preloadChainCountRef.current = 0;
	}, [sessionId]);
	const tailPreviewItems = useLive((s) => s.sessions[sessionId]?.tailPreviewItems ?? EMPTY_ITEMS);
	const isStreamingActive = useLive(
		(s) => Boolean(s.sessions[sessionId]?.streaming || s.sessions[sessionId]?.streamingMessage),
	);
	const lastPaintedPageRef = useRef(rawItems);
	const liveEvidenceRef = useRef<LiveHandoffEvidence>([]);
	const rememberLiveEvidence = useCallback((evidence: LiveHandoffEvidence) => {
		liveEvidenceRef.current = evidence;
	}, []);
	const [hold, setHold] = useState<{ page: TranscriptItem[]; endedAt: number } | null>(null);
	const [wasStreaming, setWasStreaming] = useState(isStreamingActive);
	const [holdSessionId, setHoldSessionId] = useState(sessionId);
	if (holdSessionId !== sessionId) {
		// A session switch is not a stream ending: never hold another session's frame.
		setHoldSessionId(sessionId);
		setWasStreaming(isStreamingActive);
		liveEvidenceRef.current = [];
		setHold(null);
	} else if (wasStreaming !== isStreamingActive) {
		setWasStreaming(isStreamingActive);
		setHold(isStreamingActive ? null : { page: lastPaintedPageRef.current, endedAt: Date.now() });
	}
	lastPaintedPageRef.current = rawItems;
	// The transcript file holds every sibling branch after a navigation; only
	// the root→leaf path is the live conversation. Unknown leaf (offline
	// session) → unfiltered, as before tree navigation existed.
	const treeLeafId = useTree((s) => s.leaf[sessionId] ?? null);
	// Sibling counts come from the raw (unfiltered) items: off-path branches
	// are exactly what the version switcher counts.
	const versions = useMemo(
		() => versionsByItem(rawItems, treeLeafId),
		[rawItems, treeLeafId],
	);
	// Side chats inherit the parent's history; show only their own turns, and
	// check handoff coverage against those scoped items so inherited parent
	// replies never prematurely release `holding` and swallow the side-chat reply.
	const isSideChat = useSessions((s) => (s.sessions[sessionId]?.forkDepth ?? 0) > 0);
	const awaitingSideChatOrigin = useLive((s) => s.sessions[sessionId]?.sideChatInheritedIds !== undefined);
	// D3 read-only tail preview: while full transcript hydration is in progress
	// for an evicted session (`rawItems` empty), paint the cached bottom screen
	// immediately (zero white flash) without ever passing partial items into
	// `versionsByItem` or mutating `live.items`.
	const usingTailPreview =
		rawItems.length === 0 &&
		tailPreviewItems.length > 0 &&
		isLoadingTranscript &&
		!transcriptError &&
		!isStreamingActive &&
		!(holdSessionId === sessionId && hold !== null);
	const candidateItems = useMemo(
		() =>
			usingTailPreview
				? [...tailPreviewItems]
				: isSideChat && awaitingSideChatOrigin
					? EMPTY_ITEMS
					: trimSideChatItems(filterToLeafPath(rawItems, treeLeafId), isSideChat),
		[usingTailPreview, tailPreviewItems, rawItems, treeLeafId, isSideChat, awaitingSideChatOrigin],
	);
	// A new page alone is not completion evidence: a short read may carry only
	// the beginning of the answer. Reuse snapshot coverage for every painted part.
	const historyReady = hold !== null && hold.page !== rawItems &&
		liveEvidenceRef.current.every((evidence) => snapshotInItems(evidence, candidateItems));
	const handoffCovered = useValueFrozenWhileAnnotating(historyReady);
	const holding = holdSessionId === sessionId && !isStreamingActive && hold !== null && !handoffCovered;
	useEffect(() => {
		if (handoffCovered && !isStreamingActive) {
			liveEvidenceRef.current = [];
			setHold(null);
		}
	}, [handoffCovered, isStreamingActive]);
	// Bounded re-poll when disk flush lags `agent_end`: ask the parent view to
	// re-read the committed transcript while NEVER dropping visible live prose
	// until committed items actually cover `liveEvidenceRef`.
	useEffect(() => {
		if (!holding || historyReady || transcriptError) return;
		const t1 = window.setTimeout(() => {
			onHoldTimeout?.();
			if (liveEvidenceRef.current.length === 0) {
				setHold(null);
			}
		}, 1500);
		const t2 = window.setTimeout(() => {
			onHoldTimeout?.();
		}, 4500);
		return () => {
			window.clearTimeout(t1);
			window.clearTimeout(t2);
		};
	}, [holding, historyReady, transcriptError, onHoldTimeout]);
	// Keep the previous committed page while its last visible live frame is held,
	// avoiding a partial new answer beside a second, complete copy of that answer.
	const visibleItems = holding && hold ? hold.page : rawItems;
	const items = useMemo(
		() =>
			visibleItems === rawItems
				? candidateItems
				: isSideChat && awaitingSideChatOrigin
					? EMPTY_ITEMS
					: trimSideChatItems(filterToLeafPath(visibleItems, treeLeafId), isSideChat),
		[visibleItems, rawItems, candidateItems, treeLeafId, isSideChat, awaitingSideChatOrigin],
	);
	const pendingEchoes = useLive(
		(s) => s.sessions[sessionId]?.pendingUserEchoes ?? EMPTY_ECHOES,
	);
	const ompQueue = useLive((s) => s.sessions[sessionId]?.ompQueue);
	const flowNotices = useLive((s) => s.sessions[sessionId]?.flowNotices);
	const modelNotices = useLive((s) => s.sessions[sessionId]?.modelNotices);
	const sentEchoes = useMemo(() => {
		const queued = ompQueue
			? queuedEchoIds({ pendingUserEchoes: pendingEchoes, ompQueue })
			: EMPTY_STRING_SET;
		return pendingEchoes.filter((e) => !queued.has(e.id));
	}, [pendingEchoes, ompQueue]);
	// Queued messages belong to QueuedBubbles; delivered steers belong between activity stretches.
	const pendingSteers = useMemo(() => sentEchoes.filter((e) => e.steer), [sentEchoes]);
	const bottomEchoes = useMemo(
		() => isStreamingActive || holding ? sentEchoes.filter((e) => !e.steer) : sentEchoes,
		[sentEchoes, isStreamingActive, holding],
	);
	const scrollRequest = useLive((s) => s.sessions[sessionId]?.scrollRequest);

	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	// The clear timer must outlive effect re-runs: the jump effects consume their
	// own request (re-triggering themselves), and a cleanup-bound timer would be
	// cancelled before it fires, leaving the row highlighted forever.
	const highlightTimerRef = useRef(0);
	const flashHighlight = useCallback((id: string, ms: number) => {
		window.clearTimeout(highlightTimerRef.current);
		setHighlightedId(id);
		highlightTimerRef.current = window.setTimeout(() => setHighlightedId(null), ms);
	}, []);
	useEffect(() => () => window.clearTimeout(highlightTimerRef.current), []);

	const followRef = useRef<FollowScrollState>(initialFollowScroll(Date.now()));
	const scrollTimerRef = useRef(0);
	const lastHandledScrollReq = useRef<number>(0);
	const containerRef = useRef<HTMLDivElement>(null);
	const listBoxRef = useRef<HTMLDivElement>(null);
	const handoffMinHeightRef = useRef<{ sessionId: string; height: number } | null>(null);
	const clearHandoffMinHeight = useCallback(() => {
		handoffMinHeightRef.current = null;
		if (listBoxRef.current) {
			listBoxRef.current.style.minHeight = "";
		}
	}, []);
	const liveVisibleRef = useRef(false);
	const recentTailFollowUntilRef = useRef(0);
	const observedViewportHeightRef = useRef(0);
	const suppressInvoluntaryScrollUntilRef = useRef(0);
	const inputSeqRef = useRef(0);
	const suppressedInputSeqRef = useRef(0);
	const markProgrammaticScroll = useCallback((now: number) => {
		suppressInvoluntaryScrollUntilRef.current = now + HANDOFF_SCROLL_SUPPRESS_MS;
		suppressedInputSeqRef.current = inputSeqRef.current;
	}, []);
	const liveViewportRef = useRef<{
		sessionId: string;
		scrollTop: number;
		scrollHeight: number;
		answerOffsetPx: number | null;
		answerTurnId: string | undefined;
	} | null>(null);
	const prevLiveStateRef = useRef<{ sessionId: string; liveVisible: boolean }>({
		sessionId,
		liveVisible: false,
	});
	const usingTailPreviewRef = useRef(usingTailPreview);
	usingTailPreviewRef.current = usingTailPreview;
	const prevPreviewStateRef = useRef<{ sessionId: string; active: boolean }>({
		sessionId,
		active: false,
	});
	const previewViewportRef = useRef<Bookmark | null>(null);
	const pendingRestoreAnchorRef = useRef<Bookmark | null>(null);
	const readingRef = useRef<(Bookmark & {
		// The moving row anchor never becomes part of the saved position.
		successor?: { node: Element; contentTop: number; adjustedTop?: number };
	}) | null>(null);
	// React can clear the parent ref before the child's layout cleanup.
	const boundScrollerRef = useRef<HTMLDivElement | null>(null);
	const readingTimer = useRef(0);
	const capturePreviewViewport = useCallback(() => {
		const el = scrollRef.current;
		if (el && usingTailPreviewRef.current && !pendingRestoreAnchorRef.current && !shouldFollow(followRef.current)) {
			previewViewportRef.current = captureBookmark(el);
		}
	}, [scrollRef]);
	// Capture once when scrolling settles, not on every streamed token. The
	// in-memory context disambiguates the handoff; only offsets survive closing.
	const currentBookmark = (el: HTMLDivElement) => {
		// The end of an older history page is not the end of the conversation.
		if (shouldFollow(followRef.current) ||
			(!hasNewerRef.current && el.scrollHeight - el.clientHeight - el.scrollTop <= 1)) return null;
		return captureBookmark(el);
	};
	const scheduleReadingCapture = useCallback(() => {
		window.clearTimeout(readingTimer.current);
		readingTimer.current = window.setTimeout(() => {
			readingTimer.current = 0;
			const el = scrollRef.current;
			if (!el || !el.clientHeight || pendingRestoreAnchorRef.current || usingTailPreviewRef.current) return;
			const bookmark = currentBookmark(el);
			readingRef.current = bookmark;
			setTailScrollAnchor(sessionId, bookmark ? { ...bookmark.position, savedAt: Date.now() } : null);
		}, 160);
	}, [sessionId, scrollRef]);
	const readingOwner = useCallback((el: HTMLDivElement) => {
		const bookmark = readingRef.current;
		if (!bookmark?.position.point && !bookmark?.successor) return;
		const snap = pendingDomSnapRef.current;
		if (snap && Date.now() > snap.expiresAt) pendingDomSnapRef.current = null;
		if (shouldFollow(followRef.current) || paneReadingRef.current || pendingRestoreAnchorRef.current ||
			pendingDomSnapRef.current || pointerDownRef.current || isAnnotating(el)) return;
		return bookmark;
	}, []);
	const retainReading = useCallback((el: HTMLDivElement) => {
		const bookmark = readingOwner(el);
		if (!bookmark) return;
		const { successor, position: { point } } = bookmark;
		const before = el.scrollTop;
		if (successor) {
			if (!el.contains(successor.node)) return;
			// A content coordinate changes with layout, not wheel momentum.
			const top = before + successor.node.getBoundingClientRect().top - el.getBoundingClientRect().top;
			const delta = top - successor.contentTop;
			if (Math.abs(delta) < 1) return;
			successor.contentTop = top;
			el.scrollTop = before + delta;
			successor.adjustedTop = el.scrollTop;
		} else if (bookmark.anchor && el.contains(bookmark.anchor.node)) {
			restoreReadingAnchor(el, bookmark.anchor);
		} else if (point) {
			const top = bookmarkTop(el, point);
			if (top === undefined || Math.abs(top - before) < 1) return;
			el.scrollTop = top;
		}
		if (before === el.scrollTop) return;
		if (!successor) markProgrammaticScroll(Date.now());
		if (virtualizerRef.current) virtualizerRef.current.scrollOffset = el.scrollTop;
		recordReadingChange(sessionId, "layout", before, el.scrollTop, false);
	}, [markProgrammaticScroll, readingOwner, sessionId]);
	const prevTailRef = useRef<{
		sessionId: string;
		rowsLen: number;
		echoesLen: number;
		liveVisible: boolean;
		lastTurnId: string | null;
		lastAnswerId: string | null;
		lastRowId: string | null;
	}>({
		sessionId,
		rowsLen: 0,
		echoesLen: 0,
		liveVisible: false,
		lastTurnId: null,
		lastAnswerId: null,
		lastRowId: null,
	});
	const [foldedSessionId, setFoldedSessionId] = useState<string | null>(null);
	const setLiveAnswerFolded = useCallback((folded: boolean) => {
		setFoldedSessionId(folded ? sessionId : null);
	}, [sessionId]);
	const captureLiveViewport = useCallback(() => {
		const el = scrollRef.current;
		if (!el || !liveVisibleRef.current) return;
		const liveAnswer = containerRef.current?.querySelector<HTMLElement>("#msg-live-answer");
		const answerRect = liveAnswer?.getBoundingClientRect();
		const viewport = el.getBoundingClientRect();
		const answerOffsetPx =
			answerRect && answerRect.bottom > viewport.top && answerRect.top < viewport.bottom
				? viewport.top - answerRect.top
				: null;
		liveViewportRef.current = {
			sessionId,
			scrollTop: el.scrollTop,
			scrollHeight: el.scrollHeight,
			answerOffsetPx,
			answerTurnId: liveAnswer?.dataset.annotationTurnId,
		};
	}, [scrollRef, sessionId]);
	const paneReadingRef = useRef<PaneReadingPosition | null>(null);
	const [, updatePaneWindow] = useState(0);
	const interruptPaneReading = useCallback(() => {
		// A new navigation or gesture supersedes every pending automatic correction.
		readingRef.current = null;
		pendingRestoreAnchorRef.current = null;
		previewViewportRef.current = null;
		pendingDomSnapRef.current = null;
		window.clearTimeout(jumpTimerRef.current);
		inputSeqRef.current += 1;
		const resize = paneReadingRef.current;
		if (!resize || resize.interrupted) return;
		resize.interrupted = true;
		resize.window = null;
		if (resize.released) paneReadingRef.current = null;
		const el = scrollRef.current;
		const v = virtualizerRef.current;
		if (el && v) syncVirtualizerRect(v, el);
		updatePaneWindow((version) => version + 1);
	}, [scrollRef]);
	useScrollRetention(scrollRef, sessionId, () => !paneReadingRef.current && !pendingRestoreAnchorRef.current &&
		!readingRef.current?.position.point && !readingRef.current?.successor && !shouldFollow(followRef.current));

	// Throttled scroll to bottom. Deliberately NOT requestAnimationFrame: an
	// off-screen/occluded WKWebView suspends rAF indefinitely, and a single
	// wedged callback used to leave scrollTimerRef non-zero forever — every
	// later bottom write silently dropped, so reopened sessions stayed at the
	// top. setTimeout(0) is never suspended and still coalesces bursts.
	const scrollToBottomThrottled = useCallback(() => {
		if (scrollTimerRef.current) return;
		scrollTimerRef.current = window.setTimeout(() => {
			scrollTimerRef.current = 0;
			const el = scrollRef.current;
			if (el && !paneReadingRef.current && shouldFollow(followRef.current) && !isAnnotating(el)) {
				clearHandoffMinHeight();
				el.scrollTop = el.scrollHeight;
				followRef.current = onWroteBottom(followRef.current, Date.now());
				const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
				emitScrollState({ nearBottom, hasNewMessages: nearBottom ? false : undefined });
			}
		}, 0);
	}, [scrollRef, clearHandoffMinHeight]);

	// Viewport pin state, mirrored to the host for the scroll-to-bottom pill.
	const scrollStateRef = useRef({ nearBottom: true, hasNewMessages: false });
	const onScrollStateRef = useRef(onScrollState);
	onScrollStateRef.current = onScrollState;
	const emitScrollState = (patch: {
		nearBottom?: boolean;
		hasNewMessages?: boolean;
	}) => {
		const cur = scrollStateRef.current;
		const next = {
			nearBottom: patch.nearBottom ?? cur.nearBottom,
			hasNewMessages: patch.hasNewMessages ?? cur.hasNewMessages,
		};
		if (
			next.nearBottom === cur.nearBottom &&
			next.hasNewMessages === cur.hasNewMessages
		) {
			return;
		}
		scrollStateRef.current = next;
		onScrollStateRef.current?.({ ...next });
	};

	// Viewport pin state is emitted from the scroll handler; the reopen
	// re-arm lives in a layout effect below (must run before paint).

	// Map of tool results by toolCallId
	const toolResultsByCallId = useMemo(
		() => buildToolResultsMap(items),
		[items],
	);

	// Compaction / handoff dividers sit in the flow right after the item that
	// was last when they started.
	const retryHistory = useLive((s) => s.sessions[sessionId]?.retryHistory);
	const hydrateRetryHistory = useLive((s) => s.hydrateRetryHistory);
	useEffect(() => hydrateRetryHistory(sessionId), [hydrateRetryHistory, sessionId]);
	const localEchoes = useLive((s) => s.sessions[sessionId]?.localEchoes);
	const commandOutputs = useLive((s) => s.sessions[sessionId]?.commandOutputs);
	const hydrateLocalRows = useLive((s) => s.hydrateLocalRows);
	// Own the hold where rows are actually read, including standalone fork views.
	useEffect(() => holdTranscript(sessionId), [sessionId]);
	useEffect(() => hydrateLocalRows(sessionId), [hydrateLocalRows, sessionId]);
	// Restored half-answer of an interrupted run (crash / app restart), if any.
	const hydrateStreamSnapshot = useLive((s) => s.hydrateStreamSnapshot);
	useEffect(() => hydrateStreamSnapshot(sessionId), [hydrateStreamSnapshot, sessionId]);
	const hasUnfinished = useLive((s) => s.sessions[sessionId]?.restoredUnfinished != null);
	const withNotices = useMemo(
		() => {
			const window = { hasOlderHistory, hasNewerHistory };
			const models = withModelNotices(items, modelNotices, window);
			const flows = withFlowNotices(models, flowNotices ?? [], window);
			const retries = withRetryEpisodes(flows, retryHistory ?? [], window);
			return withLocalRows(retries, localEchoes ?? EMPTY_ECHOES, commandOutputs ?? EMPTY_OUTPUTS, window);
		},
		[items, modelNotices, flowNotices, retryHistory, localEchoes, commandOutputs, hasOlderHistory, hasNewerHistory],
	);
	const visible = useMemo(() => filterVisibleItems(withNotices, false), [withNotices]);

	// Group visible items into TurnBlocks and ProtocolBlocks
	const steerDeliveryTimes = useLive((s) => s.sessions[sessionId]?.steerDeliveryTimes);
	const blocks = useMemo(() => groupTurnBlocks(visible, steerDeliveryTimes), [visible, steerDeliveryTimes]);
	// Virtualizer rows: long turns are split so no single row is huge.
	const rows = useMemo(() => buildHistoryRows(blocks), [blocks]);
	const showOlderHistory = Boolean(onLoadOlderHistory && hasOlderHistory && rows.length > 0);
	const olderHistoryHeight = showOlderHistory ? 40 : 0;
	const loadingOlder = loadingOlderFor === sessionId && olderHistoryRequestRef.current?.sessionId === sessionId;
	const loadingNewer = loadingNewerFor === sessionId && newerHistoryRequestRef.current?.sessionId === sessionId;
	const rowsRef = useRef(rows);
	rowsRef.current = rows;
	const rawItemsRef = useRef(rawItems);
	rawItemsRef.current = rawItems;
	const rowsLenRef = useRef(rows.length);
	rowsLenRef.current = rows.length;
	const hasOlderRef = useRef(hasOlderHistory);
	hasOlderRef.current = hasOlderHistory;
	const hasNewerRef = useRef(hasNewerHistory);
	hasNewerRef.current = hasNewerHistory;
	const onLoadOlderRef = useRef(onLoadOlderHistory);
	onLoadOlderRef.current = onLoadOlderHistory;
	const onLoadNewerRef = useRef(onLoadNewerHistory);
	onLoadNewerRef.current = onLoadNewerHistory;
	const onTrimHistoryRef = useRef(onTrimHistoryWindow);
	onTrimHistoryRef.current = onTrimHistoryWindow;
	const onJumpToLatestRef = useRef(onJumpToLatestHistory);
	onJumpToLatestRef.current = onJumpToLatestHistory;
	const isLoadingTranscriptRef = useRef(isLoadingTranscript);
	isLoadingTranscriptRef.current = isLoadingTranscript;
	const holdingRef = useRef(holding);
	holdingRef.current = holding;
	const pendingEchoesLenRef = useRef(pendingEchoes.length);
	pendingEchoesLenRef.current = pendingEchoes.length;
	const blankHealCountRef = useRef(0);
	useLayoutEffect(() => {
		blankHealCountRef.current = 0;
	}, [sessionId, rows.length]);

	// Subagents outlive the parent prompt turn: extend each turn's span to the
	// subagents it dispatched (running ones keep its title live).
	const { subagents: sessionSubagents, rows: subagentRows } = useSessionSubagents(sessionId);
	const subagentSpans = useMemo(() => {
		const facts = collectSubagentFacts(sessionSubagents, subagentRows);
		const spans = new Map<string, { running: boolean; endedAt?: number }>();
		if (facts.length === 0) return spans;
		const turns = blocks.filter((b): b is TurnBlock => b.type === "turn");
		turns.forEach((b, i) => {
			const start = b.userItem?.ts ? Date.parse(b.userItem.ts) : Number.NaN;
			if (Number.isNaN(start)) return;
			const next = turns[i + 1]?.userItem?.ts ? Date.parse(turns[i + 1].userItem?.ts ?? "") : Number.NaN;
			const toolCallIds = new Set<string>();
			for (const s of b.intermediateSteps) if (s.kind === "tool") toolCallIds.add(s.call.id);
			const span = turnSubagentSpan({
				turnStart: start,
				nextTurnStart: Number.isNaN(next) ? undefined : next,
				toolCallIds,
				subagents: facts,
			});
			if (span.running || span.endedAt !== undefined) spans.set(b.id, span);
		});
		return spans;
	}, [blocks, sessionSubagents, subagentRows]);

	// Map checkpoints by userItemId
	const checkpointByUserItem = useMemo(() => {
		const m = new Map<string, TurnCheckpoint>();
		for (const t of turns) {
			if (t.userItemId) {
				m.set(t.userItemId, t);
			}
		}
		return m;
	}, [turns]);

	const hasContent =
		blocks.length > 0 || pendingEchoes.length > 0 || isStreamingActive || holding || hasUnfinished;
	const isEmptyState = !isLoadingTranscript && !transcriptError && !hasContent;
	useEffect(() => {
		onEmptyChange?.(isEmptyState);
	}, [isEmptyState, onEmptyChange]);

	const lastTurnIdRef = useRef<unknown>(null);
	const liveSeenAtRef = useRef(0);
	const liveVisible = isStreamingActive || holding;
	if (liveVisible) liveSeenAtRef.current = Date.now();
	const jumpTimerRef = useRef(0);
	const virtualizerRef = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
	// An expensive row can exceed the overscan budget and remain a spacer
	// until its bottom edge enters the viewport on an upward scroll.
	const enteringRowKey = useRef<string | null>(null);
	// Row height as the virtualizer will lay it out: measured when mounted
	// before, else the content estimate.
	const rowHeightOf = (i: number): number => {
		const row = rows[i];
		if (!row) return 0;
		return virtualizerRef.current?.itemSizeCache.get(row.id) ?? estimateBlockHeight(row);
	};
	const rowCostOf = (i: number): number => {
		const row = rows[i];
		if (!row) return 0;
		return calculateBlockCost({ height: rowHeightOf(i), ...rowStaticMetrics(row) });
	};
	const rowIndexByKey = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows]);
	const getRowKey = useCallback((index: number) => rows[index]?.id ?? index, [rows]);
	const virtualizer = useVirtualizer({
		count: rows.length,
		paddingStart: olderHistoryHeight,
		// A measured row changes the spacer sizes. Do not feed that layout
		// change back into the same ResizeObserver delivery in WebKit.
		useAnimationFrameWithResizeObserver: true,
		getScrollElement: () => scrollRef.current,
		estimateSize: (index) => estimateBlockHeight(rows[index]),
		measureElement: (node, entry, instance) => {
			const size = measureElement(node, entry, instance);
			// A matching first observation skips the resize callback entirely.
			// Don't carry the correction over to a later expansion inside the row.
			if (
				entry && enteringRowKey.current !== null &&
				enteringRowKey.current === node.getAttribute("data-row-key") &&
				size === instance.measurementsCache[instance.indexFromElement(node)]?.size
			) {
				enteringRowKey.current = null;
			}
			return size;
		},
		// The render budget (not a fixed row count) decides how many neighbours mount.
		overscan: 0,
		// Cold open lands on the newest rows, never the oldest.
		initialOffset: () => Number.MAX_SAFE_INTEGER,
		rangeExtractor: (range) => {
			const win = {
				count: range.count,
				heightOf: rowHeightOf,
				costOf: rowCostOf,
			};
			// While pinned to the bottom the viewport is (about to be) at the
			// tail, whatever offset the virtualizer still holds from before the
			// transcript loaded: mount the newest rows, not the oldest. Once an
			// idle accordion expansion pushes the bottom far below the viewport,
			// render around the user's actual scrollOffset instead.
			const el = scrollRef.current;
			const dist = el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0;
			const pinTailRange =
				shouldFollow(followRef.current) &&
				(followRef.current.phase === "opening" ||
					// A replaced page can already have a much taller virtual range
					// before the layout effect below writes its new bottom offset.
					prevTailRef.current.rowsLen !== rows.length ||
					liveVisible ||
					liveVisibleRef.current ||
					Date.now() < recentTailFollowUntilRef.current ||
					dist < NEAR_BOTTOM_PX * 2);
			if (pinTailRange) {
				return selectTailIndexes({
					...win,
					viewportPx: el?.clientHeight || DEFAULT_VIEWPORT_PX,
				});
			}
			return selectRenderIndexes({
				...win,
				startIndex: range.startIndex,
				endIndex: range.endIndex,
			});
		},
		getItemKey: getRowKey,
	});
	useLayoutEffect(() => {
		// The virtualizer keeps measured sizes by key even after a window
		// drops those rows. Preserve overlap without retaining visited history.
		for (const key of virtualizer.itemSizeCache.keys()) {
			if (typeof key !== "string" || !rowIndexByKey.has(key)) {
				virtualizer.itemSizeCache.delete(key);
			}
		}
	}, [rowIndexByKey, virtualizer]);
	virtualizerRef.current = virtualizer;
	const measureRow = useCallback((node: HTMLDivElement | null) => {
		// A previously mounted successor at the fold is the reading anchor.
		// The scroll direction may already be idle by the time React attaches
		// the new row, and an idle measurement can run before layout effects.
		if (node && virtualizer.range?.startIndex === Number(node.dataset.index)) {
			const next = node.nextElementSibling?.getAttribute("data-row-key");
			enteringRowKey.current = next && virtualizer.elementsCache.get(next) === node.nextElementSibling
				? node.dataset.rowKey ?? null
				: null;
		}
		virtualizer.measureElement(node);
	}, [virtualizer]);

	const captureWindowShiftAnchor = useCallback(
		(mode: "prepend" | "top-trim", replacedPage?: SessionLive) => {
			const el = scrollRef.current;
			const currentVirtualizer = virtualizerRef.current;
			const live = replacedPage ?? useLive.getState().sessions[sessionId];
			const history = live?.historyWindow;
			const firstItemId = live?.items[0]?.id;
			if (!el || !currentVirtualizer || !history || !firstItemId) return;
			if (mode === "prepend" && !history.olderCursor) return;

			let rowKey: string | number | bigint | null = null;
			let anchorItemId: string | null = null;
			let answerItemId: string | null = null;
			let answerSliceIndex: number | undefined;
			let innerAnchorId: string | null = null;
			let visualTop: number | null = null;
			let viewportOffset = 0;

			// Prefer the exact visual DOM position of the top visible mounted row so
			// newly prepended unmeasured rows above the fold cannot introduce a 20–40 px jump.
			// When the top visible row is a headless partial boundary turn (user bubble
			// not loaded yet), prepending older items inserts its user bubble above the
			// answer inside the same row; anchor to its stable inner `#msg-<answerId>`
			// node (or the next complete visible row) so reading position stays at 0 px drift.
			const box = listBoxRef.current;
			if (box) {
				const vpRect = el.getBoundingClientRect();
				const mountedNodes = Array.from(box.querySelectorAll<HTMLElement>("[data-row-key]"));
				let fallbackCandidate: {
					rowKey: string;
					anchorItemId: string | null;
					answerItemId: string | null;
					answerSliceIndex: number | undefined;
					visualTop: number;
					viewportOffset: number;
				} | null = null;
				for (const node of mountedNodes) {
					const rect = node.getBoundingClientRect();
					if (rect.height <= 0 || rect.bottom <= vpRect.top + 1) continue;
					if (fallbackCandidate && rect.top >= vpRect.bottom - 1) break;
					const keyAttr = node.dataset.rowKey;
					if (!keyAttr) continue;
					const idxAttr = Number(node.dataset.index);
					const block =
						Number.isInteger(idxAttr) && idxAttr >= 0 ? rowsRef.current[idxAttr] : undefined;
					const vRow = currentVirtualizer.measurementsCache.find(
						(item) => String(item.key) === keyAttr,
					);
					const vOffset = vRow ? el.scrollTop - vRow.start : 0;
					const blockAnswerId = block?.type === "turn" ? (block.answerItem?.id ?? null) : null;
					const blockAnswerSliceIndex =
						block?.type === "turn" ? block.answerSliceIndex : undefined;
					const blockFallbackItemId =
						block?.allItemIds[0] ??
						(block?.type === "turn"
							? (block.answerItem?.id ??
								block.turn.answerItem?.id ??
								block.turn.userItem?.id ??
								block.turn.allItemIds[0] ??
								null)
							: null);
					const isHeadlessPartialTurn =
						mode === "prepend" &&
						block?.type === "turn" &&
						!block.turn.userItem &&
						block.isFirstTurnPart;
					if (isHeadlessPartialTurn) {
						let innerHit = false;
						const innerCandidates: Array<{
							el: HTMLElement;
							itemId: string;
							ansId: string | null;
							sliceIdx: number | undefined;
						}> = [];
						if (blockAnswerId) {
							const ansDomId = answerPartAnchorId(blockAnswerId, blockAnswerSliceIndex);
							const ansEl = node.querySelector<HTMLElement>(`#${CSS.escape(ansDomId)}`);
							if (ansEl) {
								innerCandidates.push({
									el: ansEl,
									itemId: blockAnswerId,
									ansId: blockAnswerId,
									sliceIdx: blockAnswerSliceIndex,
								});
							}
						}
						for (const msgEl of node.querySelectorAll<HTMLElement>("[id^='msg-']")) {
							if (innerCandidates.some((c) => c.el === msgEl)) continue;
							const itemId = msgEl.dataset.messageItemId ?? msgEl.id.slice(4);
							if (itemId) {
								const partAttr = msgEl.dataset.answerPart;
								const parsedPart =
									partAttr !== undefined && partAttr !== "" ? Number(partAttr) : undefined;
								innerCandidates.push({
									el: msgEl,
									itemId,
									ansId: msgEl.dataset.messageItemId ?? null,
									sliceIdx: Number.isInteger(parsedPart) ? parsedPart : undefined,
								});
							}
						}
						for (const cand of innerCandidates) {
							const candRect = cand.el.getBoundingClientRect();
							if (
								candRect.height > 0 &&
								candRect.bottom > vpRect.top + 1 &&
								candRect.top < vpRect.bottom
							) {
								rowKey = keyAttr;
								anchorItemId = cand.itemId;
								answerItemId = cand.ansId;
								answerSliceIndex = cand.sliceIdx;
								innerAnchorId = cand.el.id;
								visualTop = candRect.top - vpRect.top;
								viewportOffset = vOffset;
								innerHit = true;
								break;
							}
						}
						if (innerHit) break;
						if (!fallbackCandidate) {
							fallbackCandidate = {
								rowKey: keyAttr,
								anchorItemId:
									block.answerItem?.id ??
									block.intermediateSteps[0]?.item.id ??
									blockFallbackItemId,
								answerItemId: blockAnswerId,
								answerSliceIndex: blockAnswerSliceIndex,
								visualTop: rect.top - vpRect.top,
								viewportOffset: vOffset,
							};
						}
						continue;
					}
					rowKey = keyAttr;
					anchorItemId = blockFallbackItemId;
					answerItemId = blockAnswerId;
					answerSliceIndex = blockAnswerSliceIndex;
					if (mode === "prepend" && block?.type === "turn" && !block.turn.userItem && blockAnswerId) {
						const partDomId = answerPartAnchorId(blockAnswerId, blockAnswerSliceIndex);
						const partEl = node.querySelector<HTMLElement>(`#${CSS.escape(partDomId)}`);
						if (partEl) {
							const partRect = partEl.getBoundingClientRect();
							if (partRect.height > 0 && partRect.bottom > vpRect.top + 1) {
								innerAnchorId = partDomId;
								visualTop = partRect.top - vpRect.top;
								viewportOffset = vOffset;
								break;
							}
						}
					}
					visualTop = rect.top - vpRect.top;
					viewportOffset = vOffset;
					break;
				}
				if (rowKey === null && fallbackCandidate) {
					rowKey = fallbackCandidate.rowKey;
					anchorItemId = fallbackCandidate.anchorItemId;
					answerItemId = fallbackCandidate.answerItemId;
					answerSliceIndex = fallbackCandidate.answerSliceIndex;
					visualTop = fallbackCandidate.visualTop;
					viewportOffset = fallbackCandidate.viewportOffset;
				}
			}

			if (rowKey === null) {
				const row = currentVirtualizer.getVirtualItemForOffset(el.scrollTop);
				if (!row) return;
				const block = rowsRef.current[row.index];
				rowKey = row.key;
				anchorItemId =
					block?.allItemIds[0] ??
					(block?.type === "turn"
						? (block.answerItem?.id ?? block.turn.answerItem?.id ?? block.turn.userItem?.id ?? null)
						: null);
				answerItemId = block?.type === "turn" ? (block.answerItem?.id ?? null) : null;
				answerSliceIndex = block?.type === "turn" ? block.answerSliceIndex : undefined;
				viewportOffset = el.scrollTop - row.start;
			}

			prependAnchorRef.current = {
				sessionId,
				version: replacedPage ? 0 : history.prependVersion + 1,
				firstItemId,
				window: shouldFollow(followRef.current) ? null : mountedWindow(box),
				scrollTop: el.scrollTop,
				textAnchor: shouldFollow(followRef.current) ? null : captureReadingAnchor(el),
				rowKey,
				anchorItemId,
				answerItemId,
				answerSliceIndex,
				innerAnchorId,
				viewportOffset,
				visualTop,
				mode,
				itemCount: live.items.length,
			};
		},
		[scrollRef, sessionId],
	);

	// A full read can replace a partial page without going through loadOlderHistory.
	// Snapshot the old DOM synchronously, before the virtualizer uses the old pixel
	// offset to mount unrelated rows in the expanded history. Full reads drop the
	// paging metadata, so their destination version is zero.
	useLayoutEffect(() => {
		if (!hasOlderHistory) return;
		return useLive.subscribe((state, previous) => {
			const next = state.sessions[sessionId];
			if (!next || next.historyWindow || !next.items.length || next.scrollRequest || shouldFollow(followRef.current) ||
				pendingRestoreAnchorRef.current || paneReadingRef.current) return;
			const page = previous.sessions[sessionId];
			if (!page?.historyWindow?.olderCursor || next.items[0].id === page.items[0]?.id) return;
			captureWindowShiftAnchor("prepend", page);
		});
	}, [captureWindowShiftAnchor, hasOlderHistory, sessionId]);

	const snapToPendingDomAnchor = useCallback(
		(el: HTMLDivElement, v: Virtualizer<HTMLDivElement, Element>): boolean => {
			const snap = pendingDomSnapRef.current;
			if (!snap || snap.sessionId !== sessionId) return false;
			if (Date.now() > snap.expiresAt) {
				pendingDomSnapRef.current = null;
				return false;
			}
			// Once the initial post-mount settle has run, if scrollTop has moved away
			// (e.g. momentum scroll or scrollbar drag), cancel immediately so we never
			// yank the user backward.
			if (snap.settled && Math.abs(el.scrollTop - snap.expectedScrollTop) > 2) {
				pendingDomSnapRef.current = null;
				return false;
			}
			// An earlier row can change height inside the same turn. Keep the
			// character, not just the turn's outer edge, fixed through measurement.
			if (snap.textAnchor && el.contains(snap.textAnchor.node)) {
				if (restoreReadingAnchor(el, snap.textAnchor)) {
					v.scrollOffset = el.scrollTop;
					snap.settled = true;
					snap.expectedScrollTop = el.scrollTop;
					return true;
				}
			}
			const anchorEl = snap.innerAnchorId
				? listBoxRef.current?.querySelector<HTMLElement>(
						`#${CSS.escape(snap.innerAnchorId)}`,
					)
				: listBoxRef.current?.querySelector<HTMLElement>(
						`[data-row-key="${CSS.escape(String(snap.rowKey))}"]`,
					);
			if (!anchorEl) return false;
			const rect = anchorEl.getBoundingClientRect();
			const vpRect = el.getBoundingClientRect();
			if (rect.height <= 0) {
				pendingDomSnapRef.current = null;
				return false;
			}
			const drift = rect.top - vpRect.top - snap.visualTop;
			if (Math.abs(drift) >= 0.5) {
				markProgrammaticScroll(Date.now());
				el.scrollTop = Math.max(0, el.scrollTop + drift);
				v.scrollOffset = el.scrollTop;
			}
			snap.settled = true;
			snap.expectedScrollTop = el.scrollTop;
			return true;
		},
		[markProgrammaticScroll, sessionId],
	);

	const maybePreloadRef = useRef<() => void>(() => {});
	const scheduleChainedPreload = useCallback(
		(prevRawItems: readonly TranscriptItem[]) => {
			if (preloadChainCountRef.current >= 2) return;
			const curRaw = rawItemsRef.current;
			if (curRaw === prevRawItems || curRaw.length <= prevRawItems.length) return;
			window.clearTimeout(preloadChainTimerRef.current);
			const run = (attempts: number) => {
				preloadChainTimerRef.current = 0;
				const el = scrollRef.current;
				const v = virtualizerRef.current;
				if (!el || !v || shouldFollow(followRef.current)) return;
				const anchorBusy =
					prependAnchorRef.current?.sessionId === sessionId ||
					(pendingDomSnapRef.current?.sessionId === sessionId &&
						!pendingDomSnapRef.current.settled);
				if (anchorBusy) {
					if (attempts < 8) {
						preloadChainTimerRef.current = window.setTimeout(() => run(attempts + 1), 32);
					}
					return;
				}
				const viewport = Math.max(320, el.clientHeight || DEFAULT_VIEWPORT_PX);
				if (v.getTotalSize() >= TRIM_TRIGGER_TOTAL_SCREENS * viewport) return;
				preloadChainCountRef.current += 1;
				maybePreloadRef.current();
			};
			preloadChainTimerRef.current = window.setTimeout(() => run(0), 48);
		},
		[scrollRef, sessionId],
	);

	const loadOlderHistory = useCallback(
		(maxRows?: number) => {
			const handler = onLoadOlderRef.current;
			if (!handler || olderHistoryRequestRef.current?.sessionId === sessionId) return;
			const request = { sessionId };
			const prevRawItems = rawItemsRef.current;
			olderHistoryRequestRef.current = request;
			setLoadingOlderFor(sessionId);
			const finish = (applied: boolean) => {
				if (olderHistoryRequestRef.current !== request) return;
				olderHistoryRequestRef.current = null;
				if (!applied) {
					if (prependAnchorRef.current?.sessionId === sessionId) prependAnchorRef.current = null;
					preloadCooldownUntilRef.current = Date.now() + 1200;
				} else {
					scheduleChainedPreload(prevRawItems);
				}
				setLoadingOlderFor(null);
			};
			const beforeApply = () => {
				if (olderHistoryRequestRef.current !== request) return;
				captureWindowShiftAnchor("prepend");
			};
			const req = maxRows !== undefined ? handler(beforeApply, maxRows) : handler(beforeApply);
			void req.then(finish, () => finish(false));
		},
		[captureWindowShiftAnchor, scheduleChainedPreload, sessionId],
	);

	const loadNewerHistory = useCallback(
		(maxRows?: number) => {
			const handler = onLoadNewerRef.current;
			if (!handler || newerHistoryRequestRef.current?.sessionId === sessionId) return;
			const request = { sessionId };
			const prevRawItems = rawItemsRef.current;
			newerHistoryRequestRef.current = request;
			setLoadingNewerFor(sessionId);
			const finish = (applied: boolean) => {
				if (newerHistoryRequestRef.current !== request) return;
				newerHistoryRequestRef.current = null;
				if (!applied) {
					preloadCooldownUntilRef.current = Date.now() + 1200;
				} else {
					scheduleChainedPreload(prevRawItems);
				}
				setLoadingNewerFor(null);
			};
			void handler(maxRows).then(finish, () => finish(false));
		},
		[scheduleChainedPreload, sessionId],
	);

	const maybePreloadAroundViewport = useCallback(() => {
		const el = scrollRef.current;
		const v = virtualizerRef.current;
		if (!el || !v || paneReadingRef.current || isLoadingTranscriptRef.current || usingTailPreviewRef.current) return;
		if (
			prependAnchorRef.current?.sessionId === sessionId ||
			(pendingDomSnapRef.current?.sessionId === sessionId && !pendingDomSnapRef.current.settled)
		) {
			return;
		}
		if (Date.now() < preloadCooldownUntilRef.current) return;
		const direction = shouldPreloadDirection({
			scrollTop: el.scrollTop,
			clientHeight: el.clientHeight,
			scrollHeight: el.scrollHeight,
			hasOlder: hasOlderRef.current,
			hasNewer: hasNewerRef.current,
			following: shouldFollow(followRef.current),
		});
		if (!direction) return;
		const maxRows = computePreloadMaxRows({
			itemCount: rawItemsRef.current.length,
			totalHeightPx: v.getTotalSize(),
			viewportPx: el.clientHeight || DEFAULT_VIEWPORT_PX,
		});
		if (direction === "older") {
			loadOlderHistory(maxRows);
		} else {
			loadNewerHistory(maxRows);
		}
	}, [loadNewerHistory, loadOlderHistory, scrollRef]);
	maybePreloadRef.current = maybePreloadAroundViewport;

	const scheduleIdleTrim = useCallback(() => {
		window.clearTimeout(trimTimerRef.current);
		if (!onTrimHistoryRef.current) return;
		trimTimerRef.current = window.setTimeout(() => {
			trimTimerRef.current = 0;
			const trimHandler = onTrimHistoryRef.current;
			const el = scrollRef.current;
			const v = virtualizerRef.current;
			if (!trimHandler || !el || !v || (paneReadingRef.current && !paneReadingRef.current.released)) return;
			if (
				liveVisibleRef.current ||
				holdingRef.current ||
				pendingEchoesLenRef.current > 0 ||
				isLoadingTranscriptRef.current ||
				usingTailPreviewRef.current ||
				olderHistoryRequestRef.current?.sessionId === sessionId ||
				newerHistoryRequestRef.current?.sessionId === sessionId ||
				pointerDownRef.current ||
				Date.now() - lastUserScrollAtRef.current < TRIM_IDLE_MS ||
				isAnnotating(el)
			) {
				return;
			}
			const selection = window.getSelection?.();
			if (
				selection &&
				!selection.isCollapsed &&
				selection.anchorNode &&
				el.contains(selection.anchorNode)
			) {
				return;
			}
			const findState = useThreadFind.getState();
			if (findState.open && findState.sessionId === sessionId) return;
			if (useShareSelection.getState().sessionId === sessionId) return;

			const live = useLive.getState().sessions[sessionId];
			if (!live?.historyWindow || live.historyWindow.statsPending) return;
			const curRows = rowsRef.current;
			const curItems = rawItemsRef.current;
			const cache = v.measurementsCache;
			const viewportHeight = el.clientHeight;
			if (curRows.length < 3 || cache.length < curRows.length || viewportHeight <= 0 ||
				live.items !== curItems || v.getTotalSize() <= TRIM_TRIGGER_TOTAL_SCREENS * viewportHeight) return;
			// After handoff a large frame can still be resizing, and the estimated
			// cut can run right through the mounted passage. Wait for measurements
			// instead of asking the anchor restorer to find a discarded turn.
			const viewport = el.getBoundingClientRect();
			let first = -1;
			let last = -1;
			for (const node of listBoxRef.current?.querySelectorAll<HTMLElement>(":scope > [data-row-key]") ?? []) {
				const rect = node.getBoundingClientRect();
				if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
				const index = Number(node.dataset.index);
				if (curRows[index]?.id !== node.dataset.rowKey) return;
				if (first < 0) first = index;
				last = index;
			}
			if (first < 0) return;
			// The virtualizer already owns the spans. Only a stale trailing
			// range needs slicing; never clone every row on an idle scroll.
			const plan = planWindowTrim({
				rows: curRows,
				rowSpans: cache.length === curRows.length ? cache : cache.slice(0, curRows.length),
				totalHeightPx: v.getTotalSize(),
				scrollTop: el.scrollTop,
				clientHeight: viewportHeight,
				visibleRows: { first, last },
				following: shouldFollow(followRef.current),
				rawItems: curItems,
			});
			if (!plan) return;
			trimHandler(
				plan,
				plan.side === "top" ? () => captureWindowShiftAnchor("top-trim") : undefined,
			);
		}, TRIM_IDLE_MS);
	}, [captureWindowShiftAnchor, scrollRef, sessionId]);

	const remeasureMountedRows = (v: Virtualizer<HTMLDivElement, Element>) => {
		for (const node of listBoxRef.current?.querySelectorAll<HTMLElement>("[data-index]") ?? []) {
			v.measureElement(node);
		}
	};
	const healBlankViewport = () => {
		if (paneReadingRef.current) return;
		const el = scrollRef.current;
		const box = listBoxRef.current;
		const container = containerRef.current;
		const v = virtualizerRef.current;
		if (!el || !box || !v) return;
		const mountedNodes = box.querySelectorAll<HTMLElement>("[data-index]");
		const vpRect = el.getBoundingClientRect();
		let anyRowHasHeight = false;
		let anyContentVisible = false;
		for (const node of mountedNodes) {
			const r = node.getBoundingClientRect();
			if (r.height > 0) anyRowHasHeight = true;
			if (r.height > 0 && r.bottom > vpRect.top && r.top < vpRect.bottom) anyContentVisible = true;
		}
		if (!anyContentVisible && container) {
			for (const child of container.children) {
				if (child === box) continue;
				const r = child.getBoundingClientRect();
				if (r.height > 0 && r.bottom > vpRect.top && r.top < vpRect.bottom) {
					anyContentVisible = true;
					break;
				}
			}
		}
		const reason = detectBlankViewport({
			rowsCount: rowsLenRef.current,
			viewportHeight: el.clientHeight,
			viewportRectHeight: vpRect.height,
			mountedRowCount: mountedNodes.length,
			anyRowHasHeight,
			anyContentVisible,
		});
		if (!reason) {
			blankHealCountRef.current = 0;
			return;
		}
		if (blankHealCountRef.current >= MAX_BLANK_HEALS) return;
		blankHealCountRef.current += 1;
		syncVirtualizerRect(v, el);
		if (reason === "empty_range") {
			if (!shouldFollow(followRef.current)) v.scrollOffset = el.scrollTop;
			if (shouldFollow(followRef.current)) v.measure();
			else rerenderAfterPrepend((value) => value + 1);
			return;
		}
		if (shouldFollow(followRef.current)) {
			recentTailFollowUntilRef.current = Date.now() + TAIL_SETTLE_FOLLOW_MS;
			clearHandoffMinHeight();
			v.measure();
			remeasureMountedRows(v);
			if (!isAnnotating(el)) {
				el.scrollTop = el.scrollHeight;
				followRef.current = onWroteBottom(followRef.current, Date.now());
				const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
				emitScrollState({ nearBottom, hasNewMessages: nearBottom ? false : undefined });
			}
		} else {
			remeasureMountedRows(v);
			el.scrollTop = Math.max(0, Math.min(el.scrollTop, Math.max(0, el.scrollHeight - el.clientHeight)));
			v.scrollOffset = el.scrollTop;
			// Keep the known heights above the reader. Clearing them here
			// substitutes estimates for the entire prefix on the next render.
			rerenderAfterPrepend((value) => value + 1);
			emitScrollState({
				nearBottom: !hasNewerRef.current && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX,
			});
		}
	};
	// Above-fold size changes must be compensated in every scroll direction.
	// TanStack's default skips re-measurements during backward scroll, so a
	// row above the viewport that grows after mount (visualize iframe 240px →
	// real height) shifts the visible content. See shouldCompensateResize.
	virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (
		item,
		_delta,
		instance,
	) => {
		const entering = item.key === enteringRowKey.current;
		if (entering) enteringRowKey.current = null;
		if (paneReadingRef.current && !paneReadingRef.current.interrupted) return false;
		// A history shift is settled once against the still-mounted DOM below.
		// The pre-shift scroll offset is not a valid origin for size corrections.
		const shift = prependAnchorRef.current;
		if (shift?.sessionId === sessionId && shift.version === prependVersion && !holding) return false;
		const snap = pendingDomSnapRef.current;
		if (snap?.sessionId === sessionId && snap.textAnchor?.node.isConnected && Date.now() <= snap.expiresAt) {
			return false;
		}
		// The container observer restores this DOM position before the deferred
		// row measurement. Applying the cached size delta again would overshoot.
		const el = instance.scrollElement;
		if (el) {
			const reading = readingOwner(el);
			const anchor = reading?.successor ?? reading?.anchor;
			if (anchor && el.contains(anchor.node)) return false;
		}
		const viewportTop = (instance.scrollOffset ?? 0) + instance.scrollAdjustments;
		const firstMeasure = !instance.itemSizeCache.has(item.key);
		const row = rows[item.index];
		const rowTurnId = row?.type === "turn" ? row.turnId : row?.id;
		// Every split part of the committed turn replacing the live row is
		// measured for the first time here; its content was already laid out at
		// real height in #msg-live, so a bigger-than-estimated height must not
		// shift scrollTop under a reader mid-reply.
		if (
			firstMeasure &&
			rowTurnId !== undefined &&
			rowTurnId === lastTurnIdRef.current &&
			Date.now() - liveSeenAtRef.current < HANDOFF_MEASURE_MS
		) {
			return false;
		}
		// Anchor the visible successor, not the new row's top. Its old size
		// can be an estimate or a measurement from a different pane width.
		if (
			entering && !shouldFollow(followRef.current) &&
			item.start < viewportTop &&
			item.end <= viewportTop + (instance.scrollRect?.height ?? 0)
		) return true;
		return shouldCompensateResize(item, viewportTop, shouldFollow(followRef.current));
	};

	// Last turn block — its footer stays visible even without hover.
	const lastTurnBlock = useMemo(() => {
		for (let i = blocks.length - 1; i >= 0; i--) {
			const b = blocks[i];
			if (b.type === "turn") return b;
		}
		return null;
	}, [blocks]);
	const lastTurnId = lastTurnBlock?.id ?? null;
	lastTurnIdRef.current = lastTurnId;

	const liveTurnOwnsTail = liveVisible && bottomEchoes.length === 0 && lastTurnBlock !== null && !lastTurnBlock.answerItem;
	const nextSteerAt = liveTurnOwnsTail ? steerTime(pendingSteers[0]) : undefined;
	// Only persisted work after its latest steer can share the live row's first stretch.
	const persistedStretch = useMemo(() => {
		const steps = lastTurnBlock?.intermediateSteps ?? EMPTY_STEPS;
		let hasExecution = false;
		for (let i = steps.length - 1; i >= 0; i--) {
			const step = steps[i];
			if (step.kind === "steer") return { hasExecution, startedAt: steerTime(step.item, steerDeliveryTimes) };
			if (isExecutionStep(step)) hasExecution = true;
		}
		return { hasExecution, startedAt: undefined };
	}, [lastTurnBlock, steerDeliveryTimes]);
	const latestDisclosureOwnsStretch = liveTurnOwnsTail && persistedStretch.hasExecution;
	const latestDisclosureLive = latestDisclosureOwnsStretch && nextSteerAt === undefined;
	// Keep one choice across the handoff from live steps to transcript rows.
	const [collapsedSession, setCollapsedSession] = useState<string | null>(null);
	if (collapsedSession !== null && (!liveVisible || collapsedSession !== sessionId)) {
		setCollapsedSession(null);
	}
	const liveDisclosure = useMemo(() => ({
		open: collapsedSession !== sessionId,
		toggle: () => setCollapsedSession((current) => current === sessionId ? null : sessionId),
	}), [collapsedSession, sessionId]);
	const tailRow = rows[rows.length - 1];
	const joinedRowId = liveTurnOwnsTail && tailRow?.type === "turn" && tailRow.turnId === lastTurnId && !hasNewerHistory
		? tailRow.id
		: null;

	const persistedRequestTimes = useMemo(() => {
		const times = new Set<number>();
		for (const item of visible) {
			const completedAt = requestStatFromItem(item)?.completedAt;
			if (completedAt !== null && completedAt !== undefined) times.add(completedAt);
		}
		return times;
	}, [visible]);

	// Tool-call ids and intermediate steps the committed latest turn already renders.
	// While that turn shows its own live disclosure, StreamingRow drops whatever these cover.
	const latestPersistedSteps = useMemo(() => {
		if (!liveTurnOwnsTail) return EMPTY_STEPS;
		return lastTurnBlock.intermediateSteps;
	}, [lastTurnBlock, liveTurnOwnsTail]);
	const persistedCallIds = useMemo(() => {
		const ids = new Set<string>();
		for (const st of latestPersistedSteps) {
			if (st.kind === "tool") ids.add(st.call.id);
		}
		return ids;
	}, [latestPersistedSteps]);

	const settlePaneReading = useCallback(() => {
		const resize = paneReadingRef.current;
		const el = scrollRef.current;
		if (!resize || !el || resize.interrupted || isAnnotating(el)) return false;
		if (resize.followBottom) {
			const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
			if (Math.abs(el.scrollTop - bottom) > 0.5) el.scrollTop = bottom;
			return true;
		}
		return Boolean(resize.anchor && restoreReadingAnchor(el, resize.anchor));
	}, [scrollRef]);

	// Opening a tab is a shell commit, not a splitter drag. Correct its reflow
	// in that commit rather than waiting for the next ResizeObserver delivery.
	const rightOpen = useUi((s) => s.rightOpen);
	const sidebarOpen = useUi((s) => s.sidebarOpen);
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && !settlePaneReading()) retainReading(el);
	}, [rightOpen, sidebarOpen, scrollRef, retainReading, settlePaneReading]);

	// Listen to scroll/gesture activity to maintain the follow-bottom state
	// machine. `scroll` events are only trusted outside the opening/settle
	// windows — clamp events from collapsing content and the virtualizer's
	// scrollTop adjustments are involuntary and must never detach. Upward
	// wheel/key/touch gestures detach immediately so a user can interrupt the
	// initial stick or live following at any time.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		boundScrollerRef.current = el;
		let prevTop = el.scrollTop;
		// A scroll event with no user input behind it (virtualizer measurement
		// adjustments, clamps, late content growth) must never detach following:
		// at dispatch time the grown content makes it read as "far from bottom".
		let lastInputAt = 0;
		let pointerDown = false;
		const markInput = () => {
			interruptPaneReading();
			if (useLive.getState().sessions[sessionId]?.scrollRequest) {
				useLive.getState().clearScrollRequest(sessionId);
			}
			lastInputAt = Date.now();
			lastUserScrollAtRef.current = lastInputAt;
			preloadChainCountRef.current = 0;
			blankHealCountRef.current = 0;
		};
		const handleScroll = () => {
			const now = Date.now();
			const hasFreshInput = inputSeqRef.current > suppressedInputSeqRef.current;
			// Ignore only our own correction, not the next inertial scroll event.
			const adjustedTop = readingRef.current?.successor?.adjustedTop;
			const userActive = pointerDown || (hasFreshInput && now - lastInputAt < USER_INPUT_WINDOW_MS &&
				el.scrollTop !== adjustedTop);
			if (userActive) readingRef.current = null;
			if (!userActive && Math.abs(el.scrollTop - prevTop) >= el.clientHeight && el.clientHeight > 0) {
				recordReadingChange(sessionId, shouldFollow(followRef.current) ? "follow" : "jump",
					prevTop, el.scrollTop, shouldFollow(followRef.current));
			}
			if (userActive) {
				lastUserScrollAtRef.current = now;
				pendingDomSnapRef.current = null;
				blankHealCountRef.current = 0;
				clearHandoffMinHeight();
			} else if (
				now >= suppressInvoluntaryScrollUntilRef.current &&
				pendingDomSnapRef.current?.settled &&
				Math.abs(el.scrollTop - pendingDomSnapRef.current.expectedScrollTop) > 2
			) {
				pendingDomSnapRef.current = null;
			}
			const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
			const movedUp = el.scrollTop < (adjustedTop ?? prevTop);
			prevTop = el.scrollTop;
			if (!userActive && now < suppressInvoluntaryScrollUntilRef.current) {
				captureLiveViewport();
				capturePreviewViewport();
				return;
			}
			if (paneReadingRef.current && !paneReadingRef.current.interrupted) {
				if (paneReadingRef.current.released) settlePaneReading();
				captureLiveViewport();
				capturePreviewViewport();
				return;
			}
			const r = onScrollPosition(followRef.current, dist, now, movedUp, userActive);
			followRef.current = hasNewerRef.current ? detach(r.state) : r.state;
			if (r.trusted) {
				if (followRef.current.phase === "following") clearHandoffMinHeight();
				const nearBottom = !hasNewerRef.current && followRef.current.phase === "following";
				emitScrollState({
					nearBottom,
					hasNewMessages: nearBottom ? false : undefined,
				});
			}
			if (userActive || !shouldFollow(followRef.current)) {
				maybePreloadAroundViewport();
			}
			scheduleIdleTrim();
			if (userActive || (!shouldFollow(followRef.current) && !readingRef.current)) {
				if (userActive && !shouldFollow(followRef.current)) {
					// A session can switch before the idle capture runs.
					readingRef.current = { position: { atBottom: false, distanceFromBottom: Math.max(0, dist) } };
					const v = virtualizerRef.current;
					const first = movedUp && v?.getVirtualItemForOffset(el.scrollTop);
					const next = first && v?.measurementsCache[first.index + 1];
					const node = next && v?.elementsCache.get(next.key);
					if (first && node && el.contains(node)) {
						// A just-mounted row may already have displaced its successor.
						// Until its first measurement use the previous spacer's bottom.
						const entering = first.key === enteringRowKey.current && node.previousElementSibling;
						const top = entering ? entering.getBoundingClientRect().top + first.size : node.getBoundingClientRect().top;
						const inset = top - el.getBoundingClientRect().top;
						if (inset >= 0 && inset <= el.clientHeight / 2) {
							readingRef.current.successor = { node, contentTop: el.scrollTop + inset };
						}
					}
				}
				scheduleReadingCapture();
			}
			captureLiveViewport();
			capturePreviewViewport();
		};
		const gestureDetach = () => {
			followRef.current = detach(followRef.current);
		};
		const onWheel = (e: WheelEvent) => {
			// Sideways scrolling inside a table/code block isn't navigation.
			if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
			markInput();
			if (e.deltaY < 0 && canDetachByGesture(el, e.deltaX, e.deltaY)) gestureDetach();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			// Keys typed into an inline editor move its caret, not the scroller.
			const t = e.target as HTMLElement | null;
			if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
			if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) return;
			markInput();
			if (
				(e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") &&
				canDetachByGesture(el)
			) {
				gestureDetach();
			}
		};
		let touchY = 0;
		const onTouchStart = (e: TouchEvent) => {
			markInput();
			touchY = e.touches[0]?.clientY ?? 0;
		};
		const onTouchMove = (e: TouchEvent) => {
			markInput();
			const y = e.touches[0]?.clientY ?? touchY;
			if (y - touchY > 2 && canDetachByGesture(el)) gestureDetach(); // finger down = scroll toward top
			touchY = y;
		};
		// Scrollbar-pill drags and text-selection autoscroll inside the message
		// scroller hold a pointer down. Clicks outside (e.g. composer, sidebar,
		// top bar) must not mark the scroller as user-active.
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target instanceof Element ? e.target : null;
			if (!target) return;
			const insideScroller = el.contains(target);
			if (!insideScroller && !target.closest(".scroll-pill")) return;
			if (insideScroller && !liveVisibleRef.current) {
				// User is clicking directly on resting chat content (e.g. expanding
				// TurnDiffCard or ExecutionDisclosure): end initial settle auto-pin
				// immediately so expanding an accordion never yanks the clicked header.
				recentTailFollowUntilRef.current = 0;
				if (followRef.current.phase === "opening") {
					followRef.current = { phase: "following", suppressUntil: 0 };
				}
			}
			pointerDown = true;
			pointerDownRef.current = true;
			markInput();
		};
		const onPointerUp = () => {
			if (!pointerDown) return;
			pointerDown = false;
			pointerDownRef.current = false;
			markInput();
			scheduleReadingCapture();
			scheduleIdleTrim();
		};
		el.addEventListener("scroll", handleScroll, { passive: true });
		el.addEventListener("wheel", onWheel, { passive: true });
		el.addEventListener("keydown", onKeyDown);
		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: true });
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("pointerup", onPointerUp, true);
		window.addEventListener("pointercancel", onPointerUp, true);
		return () => {
			el.removeEventListener("scroll", handleScroll);
			el.removeEventListener("wheel", onWheel);
			el.removeEventListener("keydown", onKeyDown);
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("pointerup", onPointerUp, true);
			window.removeEventListener("pointercancel", onPointerUp, true);
		};
	}, [scrollRef, captureLiveViewport, capturePreviewViewport, interruptPaneReading, maybePreloadAroundViewport, scheduleIdleTrim, settlePaneReading, scheduleReadingCapture, sessionId]);

	useLayoutEffect(() => {
		let releaseFrame = 0;
		let previousRelease: PaneReadingPosition | null = null;
		const unsubscribe = subscribePaneResize((phase) => {
			const el = scrollRef.current;
			const v = virtualizerRef.current;
			if (!el || !v) return;
			if (phase === "start") {
				if (el.clientHeight <= 0) return;
				cancelAnimationFrame(releaseFrame);
				releaseFrame = 0;
				previousRelease = paneReadingRef.current?.released ? paneReadingRef.current : null;
				const followBottom =
					!hasNewerRef.current &&
					shouldFollow(followRef.current) &&
					el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
				paneReadingRef.current = {
					anchor: followBottom ? null : captureReadingAnchor(el, true) ?? previousRelease?.anchor ?? null,
					window: mountedWindow(listBoxRef.current),
					followBottom,
					released: false,
					interrupted: false,
					initialWidth: el.clientWidth,
					changedWidth: false,
				};
				return;
			}

			const resize = paneReadingRef.current;
			if (!resize) return;
			resize.changedWidth ||= el.clientWidth !== resize.initialWidth;
			if (phase === "end") {
				if (!resize.changedWidth || resize.interrupted) {
					paneReadingRef.current = resize.interrupted ? null : previousRelease;
					previousRelease = null;
					scheduleIdleTrim();
					return;
				}
				previousRelease = null;
				settlePaneReading();
				// Settle after the shell commits its final width. A detached reader
				// keeps the painted range until their next scroll or navigation:
				// replacing it now would mount rows with stale, pre-resize heights.
				releaseFrame = requestAnimationFrame(() => {
					if (paneReadingRef.current !== resize) return;
					if (!resize.interrupted) {
						settlePaneReading();
						v.scrollOffset = el.scrollTop;
						const now = Date.now();
						if (resize.followBottom) {
							recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
							followRef.current = onWroteBottom(followRef.current, now);
						} else {
							followRef.current = detach(followRef.current);
							if (resize.anchor && resize.window) {
								resize.released = true;
								scheduleIdleTrim();
								return;
							}
						}
					}
					syncVirtualizerRect(v, el);
					resize.window = null;
					flushSync(() => updatePaneWindow((version) => version + 1));
					settlePaneReading();
					v.scrollOffset = el.scrollTop;
					paneReadingRef.current = null;
					scheduleIdleTrim();
				});
				return;
			}
			if (!resize.changedWidth) return;
			settlePaneReading();
			if (resize.interrupted || !resize.window) return;
			const box = listBoxRef.current;
			const first = box?.querySelector<HTMLElement>(":scope > [data-index]");
			const last = box?.querySelector<HTMLElement>(":scope > [data-index]:last-child");
			if (!first || !last) return;
			const viewport = el.getBoundingClientRect();
			const firstIndex = Number(first.dataset.index);
			const lastIndex = Number(last.dataset.index);
			const currentRows = rowsRef.current;
			const gapAbove = first.getBoundingClientRect().top - viewport.top;
			const gapBelow = viewport.bottom - last.getBoundingClientRect().bottom;
			let start = firstIndex;
			let end = lastIndex;
			// Retained rows can get shorter after unwrapping. Grow only the edge
			// that risks exposing an estimated spacer. Keep the current rows mounted
			// until their neighbours have joined the same contiguous window.
			if (gapAbove > 0 && start > 0) {
				let budget = gapAbove + el.clientHeight / 2;
				while (start > 0 && budget > 0) budget -= estimateBlockHeight(currentRows[--start]);
			}
			// Live output follows the last committed row in normal flow.
			if (gapBelow > 0 && end < currentRows.length - 1) {
				let budget = gapBelow + el.clientHeight / 2;
				while (end < currentRows.length - 1 && budget > 0) budget -= estimateBlockHeight(currentRows[++end]);
			}
			if (start !== firstIndex || end !== lastIndex) {
				resize.window = { first: currentRows[start].id, last: currentRows[end].id };
				flushSync(() => updatePaneWindow((version) => version + 1));
				settlePaneReading();
			}
		});
		return () => {
			unsubscribe();
			cancelAnimationFrame(releaseFrame);
			paneReadingRef.current = null;
		};
	}, [scrollRef, sessionId, settlePaneReading, scheduleIdleTrim]);

	// ResizeObserver for dynamic content expansion during streaming and initial settle.
	// In an idle chat (after TAIL_SETTLE_FOLLOW_MS), expanding a diff card or
	// disclosure must NOT yank the viewport away from the clicked header.
	useEffect(() => {
		const el = scrollRef.current;
		const target = containerRef.current;
		if (!el || !target) return;
		observedViewportHeightRef.current = el.clientHeight;
		let prevWidth = Math.round(target.clientWidth);
		let blankVerifyTimer = 0;
		const ro = new ResizeObserver(() => {
			const el2 = scrollRef.current;
			const now = Date.now();
			const v = virtualizerRef.current;
			const height = el2?.clientHeight ?? 0;
			const viewportResized = height > 0 && observedViewportHeightRef.current > 0 &&
				height !== observedViewportHeightRef.current;
			if (height > 0) observedViewportHeightRef.current = height;
			if (el2 && v && paneReadingRef.current) {
				prevWidth = Math.round(target.clientWidth);
				clearTimeout(blankVerifyTimer);
				settlePaneReading();
				captureLiveViewport();
				return;
			}
			if (el2 && v) {
				const nextWidth = Math.round(target.clientWidth);
				if (hasWidthLayoutChanged(prevWidth, nextWidth)) {
					prevWidth = nextWidth;
					blankHealCountRef.current = 0;
					syncVirtualizerRect(v, el2);
					if (shouldFollow(followRef.current)) {
						recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
						v.measure();
					}
					// Detached readers retain above-fold cached sizes and their reading anchor.
					remeasureMountedRows(v);
					clearTimeout(blankVerifyTimer);
					blankVerifyTimer = window.setTimeout(() => {
						blankVerifyTimer = 0;
						healBlankViewport();
					}, 0);
				}
			}
			const allowAutoPin =
				!hasNewerRef.current &&
				(liveVisibleRef.current ||
					viewportResized ||
					followRef.current.phase === "opening" ||
					now < recentTailFollowUntilRef.current);
			if (el2 && v && pendingDomSnapRef.current?.sessionId === sessionId && snapToPendingDomAnchor(el2, v)) {
				captureLiveViewport();
				return;
			}
			if (el2) retainReading(el2);
			// Pin in the same frame the content grew (before paint). A deferred
			// write lets one frame paint at the old offset, which reads as the
			// output block jittering on every streamed line.
			if (el2 && shouldFollow(followRef.current) && allowAutoPin && !isAnnotating(el2)) {
				clearHandoffMinHeight();
				el2.scrollTop = el2.scrollHeight;
				followRef.current = onWroteBottom(followRef.current, now);
				const nearBottom = el2.scrollHeight - el2.scrollTop - el2.clientHeight < NEAR_BOTTOM_PX;
				emitScrollState({ nearBottom, hasNewMessages: nearBottom ? false : undefined });
			} else if (el2) {
				// Detached or idle expansion: report real distance so the
				// scroll-to-bottom pill reflects the new height.
				const dist = el2.scrollHeight - el2.scrollTop - el2.clientHeight;
				if (!allowAutoPin && shouldFollow(followRef.current) && dist >= NEAR_BOTTOM_PX) {
					followRef.current = detach(followRef.current);
				}
				emitScrollState({ nearBottom: !hasNewerRef.current && dist < NEAR_BOTTOM_PX });
			}
			captureLiveViewport();
		});
		ro.observe(target);
		ro.observe(el);
		return () => {
			ro.disconnect();
			clearTimeout(blankVerifyTimer);
			if (scrollTimerRef.current) {
				clearTimeout(scrollTimerRef.current);
				scrollTimerRef.current = 0;
			}
		};
	}, [scrollRef, scrollToBottomThrottled, captureLiveViewport, sessionId, snapToPendingDomAnchor, settlePaneReading, retainReading]);

	// Schedule quiet idle trimming after turns settle or new content lands
	// (same unified sliding-window policy when chatting at the bottom or browsing history).
	useEffect(() => {
		if (liveVisible || holding || statsPending) return;
		scheduleIdleTrim();
	}, [sessionId, rows.length, liveVisible, holding, statsPending, scheduleIdleTrim]);

	// Imperative "scroll to bottom" handler exposed to SessionView's floating ↓ button.
	// Re-arms follow-bottom so both bottom-trimmed jumps and tall virtualized threads
	// settle cleanly at the true bottom instead of stopping short as unmeasured rows expand.
	useEffect(() => {
		if (!scrollToBottomRef) return;
		scrollToBottomRef.current = () => {
			interruptPaneReading();
			setTailScrollAnchor(sessionId, null);
			const el = scrollRef.current;
			const now = Date.now();
			clearHandoffMinHeight();
			pendingDomSnapRef.current = null;
			followRef.current = initialFollowScroll(now);
			recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
			if (hasNewerRef.current) {
				const jump = onJumpToLatestRef.current;
				if (jump) {
					void jump().then((ok) => {
						if (!ok && hasNewerRef.current) {
							followRef.current = detach(followRef.current);
							emitScrollState({ nearBottom: false });
						}
					});
				}
				return;
			}
			emitScrollState({ nearBottom: true, hasNewMessages: false });
			if (!el) return;
			const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
			const viewport = Math.max(320, el.clientHeight || DEFAULT_VIEWPORT_PX);
			if (dist > viewport * 3) {
				suppressInvoluntaryScrollUntilRef.current = now + HANDOFF_SCROLL_SUPPRESS_MS;
				el.scrollTop = el.scrollHeight;
				if (virtualizerRef.current) {
					virtualizerRef.current.scrollOffset = el.scrollTop;
				}
				followRef.current = onWroteBottom(followRef.current, now);
				rerenderAfterPrepend((value) => value + 1);
			} else {
				el.scrollTo({
					top: el.scrollHeight,
					behavior: scrollBehavior(),
				});
			}
		};
		return () => {
			scrollToBottomRef.current = null;
		};
	}, [scrollToBottomRef, scrollRef, clearHandoffMinHeight, interruptPaneReading, sessionId]);

	// A session switch can reuse both the component and the scroller. Do not
	// sample the incoming session's DOM in the outgoing session's cleanup.
	useLayoutEffect(() => {
		const now = Date.now();
		const savedAnchor = readingPosition(sessionId, useLive.getState().sessions[sessionId]?.tailScrollAnchor);
		readingRef.current = null;
		previewViewportRef.current = null;
		paneReadingRef.current = null;
		const container = containerRef.current;
		clearHandoffMinHeight();
		liveViewportRef.current = null;
		if (savedAnchor) {
			followRef.current = detach(initialFollowScroll(now));
			recentTailFollowUntilRef.current = 0;
			suppressInvoluntaryScrollUntilRef.current = now + HANDOFF_SCROLL_SUPPRESS_MS;
			pendingRestoreAnchorRef.current = { position: savedAnchor };
			emitScrollState({
				nearBottom: savedAnchor.distanceFromBottom < NEAR_BOTTOM_PX,
				hasNewMessages: false,
			});
		} else {
			followRef.current = initialFollowScroll(now);
			recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
			suppressInvoluntaryScrollUntilRef.current = 0;
			previewViewportRef.current = null;
			pendingRestoreAnchorRef.current = null;
			emitScrollState({ nearBottom: true, hasNewMessages: false });
		}
		const save = () => {
			if (pendingRestoreAnchorRef.current || !useLive.getState().sessions[sessionId]) return;
			const el = scrollRef.current ?? boundScrollerRef.current;
			const sameView = el && el.clientHeight && container?.dataset.readingSession === sessionId;
			const bookmark = sameView ? currentBookmark(el) : shouldFollow(followRef.current)
				? null : readingRef.current ?? previewViewportRef.current;
			if (sameView || bookmark || shouldFollow(followRef.current)) {
				setTailScrollAnchor(sessionId, bookmark ? { ...bookmark.position, savedAt: Date.now() } : null);
			}
		};
		window.addEventListener("pagehide", save);
		return () => {
			window.removeEventListener("pagehide", save);
			window.clearTimeout(readingTimer.current);
			inputSeqRef.current += 1;
			save();
		};
	}, [sessionId, scrollRef]);

	const totalSize = virtualizer.getTotalSize();
	// A live reply becoming history is not navigation. Keep the regular
	// rendered range unless the live text itself is being split into rows.
	const handoffReading = prevLiveStateRef.current.sessionId === sessionId &&
		prevLiveStateRef.current.liveVisible && !liveVisible && !shouldFollow(followRef.current) &&
		readingRef.current?.position.point?.messageId === "msg-live-answer" ? readingRef.current : null;
	const restoring = pendingRestoreAnchorRef.current;
	const restoreTarget = restoring ? resolveBookmark(restoring, rows, rowIndexByKey) : undefined;
	const handoffTarget = handoffReading ? resolveBookmark(handoffReading, rows, rowIndexByKey) : undefined;
	// An offscreen question can be thousands of estimated row heights away.
	// Mount it directly; animating across those estimates can strand WebKit
	// between the old tail and a newly loaded, unmeasured prefix.
	const questionIndex = scrollRequest && !scrollRequest.quote && !usingTailPreview &&
		scrollRequest.timestamp !== lastHandledScrollReq.current
		? rows.findIndex((row) => row.type === "turn" && row.isFirstTurnPart &&
			row.turn.userItem?.id === scrollRequest.itemId)
		: -1;
	const mountQuestion = questionIndex >= 0 && !virtualizer.getVirtualItems().some((row) => row.index === questionIndex);
	const restoreIndex = restoreTarget?.index ?? handoffTarget?.index;
	const resize = paneReadingRef.current;
	// A prefix change invalidates the old pixel offset, not the mounted rows.
	// Keep them in the same commit so the old offset cannot first select a
	// different part of a long reply and tear down the reader's paragraph.
	const shift = prependAnchorRef.current;
	const shiftWindow = shift?.sessionId === sessionId && shift.version === prependVersion && !holding
		? shift.window : null;
	const retained = resize?.window ?? shiftWindow;
	const retainedFirst = retained ? rowIndexByKey.get(retained.first) : undefined;
	const retainedLast = retained
		? (resize?.followBottom ? rows.length - 1 : rowIndexByKey.get(retained.last))
		: undefined;
	// A transient zero-size viewport can make getVirtualItems() return an empty
	// range. The retained rows stay mounted from measurements.
	const virtualRows =
		mountQuestion
			? virtualizer.measurementsCache.slice(Math.max(0, questionIndex - 3), questionIndex + 4)
			: retainedFirst !== undefined && retainedLast !== undefined && retainedFirst <= retainedLast
				? virtualizer.measurementsCache.slice(retainedFirst, retainedLast + 1)
				: restoreIndex !== undefined && !usingTailPreview
					? virtualizer.measurementsCache.slice(Math.max(0, restoreIndex - 3), restoreIndex + 4)
					: virtualizer.getVirtualItems();
	const firstVirtualRow = virtualRows[0];
	const lastVirtualRow = virtualRows[virtualRows.length - 1];
	const firstVirtualStart = firstVirtualRow?.start ?? -1;
	const listPaddingTop = firstVirtualRow?.start ?? 0;
	const listPaddingBottom =
		!lastVirtualRow || lastVirtualRow.index >= rows.length - 1
			? 0
			: Math.max(0, totalSize - lastVirtualRow.end);
	const isDetachedHandoffRender =
		prevLiveStateRef.current.sessionId === sessionId &&
		prevLiveStateRef.current.liveVisible &&
		!liveVisible &&
		!shouldFollow(followRef.current);
	const activeHandoffMinHeight =
		!liveVisible && !shouldFollow(followRef.current)
			? isDetachedHandoffRender && liveViewportRef.current?.sessionId === sessionId
				? Math.max(totalSize, liveViewportRef.current.scrollHeight)
				: handoffMinHeightRef.current?.sessionId === sessionId
					? handoffMinHeightRef.current.height
					: 0
			: 0;

	// Synchronously settle viewport scrollTop before paint:
	// 1. When following: listBoxRef uses natural flow height with paddingBottom=0
	//    on the mounted tail, so el.scrollTop = el.scrollHeight lands at the true
	//    bottom on frame 0 (never jumping back to the turn start).
	// 2. At the live → committed replacement preserve a visible answer's
	//    viewport position instead of pinning to the new footer; detached
	//    readers outside that answer keep their prior scrollTop. Reserve a
	//    height floor only when removing the old layout would otherwise clamp.
	const lastAnswerId = lastTurnBlock?.answerItem?.id ?? null;
	const lastRowId = tailRow?.id ?? null;
	useLayoutEffect(() => {
		const now = Date.now();
		const prevLive = prevLiveStateRef.current;
		const isHandoffCommit =
			prevLive.sessionId === sessionId && prevLive.liveVisible && !liveVisible;
		prevLiveStateRef.current = { sessionId, liveVisible };
		liveVisibleRef.current = liveVisible;
		if (liveVisible) clearHandoffMinHeight();

		const prevPreview = prevPreviewStateRef.current;
		const isPreviewSwap =
			prevPreview.sessionId === sessionId && prevPreview.active && !usingTailPreview;
		prevPreviewStateRef.current = { sessionId, active: usingTailPreview };

		const el = scrollRef.current;
		const before = el?.scrollTop ?? 0;
		if (el && mountQuestion && scrollRequest && lastHandledScrollReq.current !== scrollRequest.timestamp) {
			const target = listBoxRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`msg-${scrollRequest.itemId}`)}`);
			if (target) {
				interruptPaneReading();
				followRef.current = detach(followRef.current);
				recentTailFollowUntilRef.current = 0;
				markProgrammaticScroll(now);
				el.scrollTop = Math.max(0, before + target.getBoundingClientRect().top - el.getBoundingClientRect().top);
				virtualizer.scrollOffset = el.scrollTop;
				lastHandledScrollReq.current = scrollRequest.timestamp;
				flashHighlight(scrollRequest.itemId, 3000);
				useLive.getState().clearScrollRequest(sessionId);
				emitScrollState({ nearBottom: !hasNewerHistory && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX });
				recordReadingChange(sessionId, "jump", before, el.scrollTop, false);
				scheduleReadingCapture();
				return;
			}
		}
		const measuredTotal = virtualizer.getTotalSize();
		const handoffSnap = isHandoffCommit && liveViewportRef.current?.sessionId === sessionId
			? liveViewportRef.current
			: null;
		let handoffAnswerTop: number | null = null;
		if (el && handoffReading && handoffTarget) {
			handoffAnswerTop = bookmarkTop(el, handoffTarget.point, handoffReading.context, handoffReading.inset) ?? null;
			readingRef.current = null;
			scheduleReadingCapture();
		} else if (el && handoffSnap?.answerOffsetPx != null && lastAnswerId) {
			const anchorId = answerPartAnchorId(lastAnswerId);
			const answer = containerRef.current?.querySelector<HTMLElement>(`#${CSS.escape(anchorId)}`);
			if (answer && (!handoffSnap.answerTurnId || answer.dataset.annotationTurnId === handoffSnap.answerTurnId)) {
				const rect = answer.getBoundingClientRect();
				if (rect.height > 0) {
					handoffAnswerTop = Math.max(0, el.scrollTop + rect.top - el.getBoundingClientRect().top + handoffSnap.answerOffsetPx);
				}
			}
		}
		const prepend = prependAnchorRef.current;
		let restoredPrepend = false;
		let awaitingPrependMount = false;
		if (el && !holding && prepend?.sessionId === sessionId && prepend.version === prependVersion) {
			prependAnchorRef.current = null;
			const shifted =
				prepend.mode === "prepend"
					? rawItems.findIndex((item) => item.id === prepend.firstItemId) > 0
					: rawItems[0]?.id !== prepend.firstItemId;
			if (shifted && prepend.mode === "top-trim" && shouldFollow(followRef.current) && !hasNewerHistory) {
				// Top-trimming while pinned at the bottom simply re-pins to the bottom with 0 visual shift.
				pendingDomSnapRef.current = null;
				clearHandoffMinHeight();
				markProgrammaticScroll(now);
				el.scrollTop = el.scrollHeight;
				virtualizer.scrollOffset = el.scrollTop;
				followRef.current = onWroteBottom(followRef.current, now);
				rerenderAfterPrepend((value) => value + 1);
				restoredPrepend = true;
			} else {
				// The key usually survives reindexing; if a boundary turn merged with
				// prepended items and changed its turnId or split part indices, fall
				// back to its exact answer slice or persisted item id.
				let anchorRow =
					shifted
						? virtualizer.measurementsCache.find((row) => String(row.key) === String(prepend.rowKey))
						: undefined;
				if (!anchorRow && shifted && prepend.answerItemId) {
					let sliceIdx = rows.findIndex(
						(r) =>
							r.type === "turn" &&
							r.answerItem?.id === prepend.answerItemId &&
							r.answerSliceIndex === prepend.answerSliceIndex,
					);
					if (sliceIdx < 0) {
						sliceIdx = rows.findIndex(
							(r) => r.type === "turn" && r.answerItem?.id === prepend.answerItemId,
						);
					}
					if (sliceIdx >= 0) {
						anchorRow = virtualizer.measurementsCache[sliceIdx];
					}
				}
				if (!anchorRow && shifted && prepend.anchorItemId) {
					const fallbackIdx = findRowIndexByItemId(rows, prepend.anchorItemId);
					if (fallbackIdx >= 0) {
						anchorRow = virtualizer.measurementsCache[fallbackIdx];
					}
				}
				if (anchorRow) {
					const resolvedKey = anchorRow.key;
					followRef.current = detach(followRef.current);
					recentTailFollowUntilRef.current = 0;
					markProgrammaticScroll(now);
					let snappedDirectly = false;
					if (prepend.visualTop !== null) {
						const mountedAnchor = listBoxRef.current?.querySelector<HTMLElement>(
							`[data-row-key="${CSS.escape(String(resolvedKey))}"]`,
						);
						const targetEl = prepend.innerAnchorId
							? listBoxRef.current?.querySelector<HTMLElement>(
									`#${CSS.escape(prepend.innerAnchorId)}`,
								)
							: mountedAnchor && Number(mountedAnchor.dataset.index) === anchorRow.index
								? mountedAnchor
								: null;
						if (targetEl) {
							const rect = targetEl.getBoundingClientRect();
							const vpRect = el.getBoundingClientRect();
							if (rect.height > 0) {
								const anchored = prepend.textAnchor && el.contains(prepend.textAnchor.node) &&
									restoreReadingAnchor(el, prepend.textAnchor);
								const drift = rect.top - vpRect.top - prepend.visualTop;
								if (!anchored && Math.abs(drift) >= 0.5) {
									el.scrollTop = Math.max(0, el.scrollTop + drift);
								}
								virtualizer.scrollOffset = el.scrollTop;
								pendingDomSnapRef.current = {
									sessionId,
									textAnchor: prepend.textAnchor,
									rowKey: resolvedKey,
									innerAnchorId: prepend.innerAnchorId,
									visualTop: prepend.visualTop,
									expiresAt: now + 400,
									settled: true,
									expectedScrollTop: el.scrollTop,
								};
								snappedDirectly = true;
							}
						}
					}
					if (!snappedDirectly) {
						el.scrollTop = Math.max(0, anchorRow.start + prepend.viewportOffset);
						virtualizer.scrollOffset = el.scrollTop;
						if (prepend.visualTop !== null) {
							pendingDomSnapRef.current = {
								sessionId,
								textAnchor: prepend.textAnchor,
								rowKey: resolvedKey,
								innerAnchorId: prepend.innerAnchorId,
								visualTop: prepend.visualTop,
								expiresAt: now + 400,
								settled: false,
								expectedScrollTop: el.scrollTop,
							};
						}
						awaitingPrependMount = true;
						rerenderAfterPrepend((value) => value + 1);
					}
					restoredPrepend = true;
				}
			}
		} else if (el && !holding && pendingDomSnapRef.current?.sessionId === sessionId) {
			if (snapToPendingDomAnchor(el, virtualizer)) {
				restoredPrepend = true;
			}
		}

		const prevTail = prevTailRef.current;
		const tailChanged =
			prevTail.sessionId !== sessionId ||
			prevTail.rowsLen !== rows.length ||
			prevTail.echoesLen < pendingEchoes.length ||
			prevTail.liveVisible !== liveVisible ||
			prevTail.lastTurnId !== lastTurnId ||
			prevTail.lastAnswerId !== lastAnswerId ||
			prevTail.lastRowId !== lastRowId;
		prevTailRef.current = {
			sessionId,
			rowsLen: rows.length,
			echoesLen: pendingEchoes.length,
			liveVisible,
			lastTurnId,
			lastAnswerId,
			lastRowId,
		};
		const viewportResized = el && el.clientHeight > 0 && observedViewportHeightRef.current > 0 &&
			el.clientHeight !== observedViewportHeightRef.current;
		const allowAutoPin =
			liveVisible ||
			isPreviewSwap ||
			viewportResized ||
			followRef.current.phase === "opening" ||
			tailChanged ||
			now < recentTailFollowUntilRef.current;

		// A reopened first turn can already fill the viewport before its first
		// history row arrives. Restore mounted live text before the first paint.
		const restoreSnap = !shouldFollow(followRef.current) && (rows.length > 0 || liveVisible)
			? pendingRestoreAnchorRef.current ?? (isPreviewSwap ? previewViewportRef.current : null)
			: null;

		if (el && restoredPrepend) {
			settlePaneReading();
			emitScrollState({
				nearBottom:
					!hasNewerHistory && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX,
			});
		} else if (el && settlePaneReading()) {
			// The splitter owns the current scroll position.
		} else if (el && handoffAnswerTop === null && !hasNewerHistory && shouldFollow(followRef.current) && allowAutoPin && !isAnnotating(el)) {
			if (tailChanged || liveVisible || isPreviewSwap) {
				recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
			}
			if (isPreviewSwap) {
				suppressInvoluntaryScrollUntilRef.current = now + HANDOFF_SCROLL_SUPPRESS_MS;
			}
			clearHandoffMinHeight();
			el.scrollTop = el.scrollHeight;
			followRef.current = onWroteBottom(followRef.current, now);
			const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
			emitScrollState({ nearBottom, hasNewMessages: nearBottom ? false : undefined });
		} else if (el && restoreSnap) {
			const { position } = restoreSnap;
			const target = restoreSnap === restoring ? restoreTarget : resolveBookmark(restoreSnap, rows, rowIndexByKey);
			const exactTop = target && bookmarkTop(el, target.point, restoreSnap.context, restoreSnap.inset);
			// A live-only viewport has no reliable fallback for a missing history target.
			if (!rows.length && exactTop === undefined) return;
			const row = target?.index !== undefined ? virtualizer.measurementsCache[target.index] : undefined;
			if (row && !usingTailPreview && exactTop === undefined && restoreIndex !== target?.index) {
				// The returning session was selected after this render chose its
				// virtual range. Mount the target before applying its text offset.
				pendingRestoreAnchorRef.current = restoreSnap;
				rerenderAfterPrepend((value) => value + 1);
				return;
			}
			const top = exactTop ?? (row && target ? row.start - target.point.top :
				handoffSnap?.scrollTop ?? el.scrollHeight - el.clientHeight - position.distanceFromBottom);
			if (Math.abs(el.scrollTop - top) > 0.5) {
				markProgrammaticScroll(now);
				el.scrollTop = Math.max(0, top);
			}
			virtualizer.scrollOffset = el.scrollTop;
			const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
			emitScrollState({ nearBottom: !hasNewerHistory && dist < NEAR_BOTTOM_PX });
			if (!usingTailPreview && !(isLoadingTranscript && position.anchorItemId && !row && exactTop === undefined)) {
				pendingRestoreAnchorRef.current = null;
				readingRef.current = target && exactTop !== undefined
					? { position: { ...position, point: target.point }, context: restoreSnap.context, inset: restoreSnap.inset } : null;
				if (target?.index !== undefined) rerenderAfterPrepend((value) => value + 1);
				scheduleReadingCapture();
			}
		} else if (el && isHandoffCommit && !isAnnotating(el)) {
			if (handoffSnap) {
				const targetTop = handoffAnswerTop ?? handoffSnap.scrollTop;
				// The replacement is not new output. Do not let a queued follow
				// write or the ResizeObserver repin to a newly mounted footer.
				window.clearTimeout(scrollTimerRef.current);
				scrollTimerRef.current = 0;
				recentTailFollowUntilRef.current = 0;
				if (listBoxRef.current) {
					listBoxRef.current.style.minHeight = "";
					if (el.clientHeight > 0 && el.scrollHeight < targetTop + el.clientHeight) {
						const floor = Math.max(measuredTotal, targetTop + el.clientHeight);
						handoffMinHeightRef.current = { sessionId, height: floor };
						listBoxRef.current.style.minHeight = `${floor}px`;
					} else {
						handoffMinHeightRef.current = null;
					}
				}
				if (Math.abs(el.scrollTop - targetTop) > 0.5) {
					markProgrammaticScroll(now);
					el.scrollTop = targetTop;
				}
				virtualizer.scrollOffset = el.scrollTop;
				const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
				emitScrollState({ nearBottom: !hasNewerHistory && dist < NEAR_BOTTOM_PX });
			} else {
				clearHandoffMinHeight();
			}
		} else if (el) {
			const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
			if (!allowAutoPin && shouldFollow(followRef.current) && dist >= NEAR_BOTTOM_PX) {
				followRef.current = detach(followRef.current);
			}
			emitScrollState({ nearBottom: !hasNewerHistory && dist < NEAR_BOTTOM_PX });
		}

		if (el && !restoreSnap && !restoredPrepend && !isHandoffCommit && before === el.scrollTop) retainReading(el);
		// WebKit may have clamped scrollTop before this effect ran.
		const windowChange = !holding && prepend?.sessionId === sessionId && prepend.version === prependVersion
			? prepend : null;
		const previousTop = windowChange?.scrollTop ?? before;
		if (el && (windowChange || Math.abs(el.scrollTop - previousTop) >= 1)) {
			recordReadingChange(sessionId, windowChange || restoredPrepend ? "history" : isHandoffCommit ? "stream" :
				restoreSnap ? "restore" : shouldFollow(followRef.current) ? "follow" : "layout",
				previousTop, el.scrollTop, shouldFollow(followRef.current), windowChange ? {
					windowChange: windowChange.version === 0 ? "full-read" : windowChange.mode,
					anchorKept: restoredPrepend && !awaitingPrependMount,
					removedRows: Math.max(0, windowChange.itemCount - rawItems.length),
				} : undefined);
		}
		if (liveVisible) {
			captureLiveViewport();
		} else if (isHandoffCommit) {
			liveViewportRef.current = null;
		}
		if (usingTailPreview) {
			capturePreviewViewport();
		} else if (isPreviewSwap) {
			previewViewportRef.current = null;
		}
		if (!isHandoffCommit && !awaitingPrependMount) healBlankViewport();
	}, [
		sessionId,
		isLoadingTranscript,
		rows,
		mountQuestion,
		scrollRequest,
		interruptPaneReading,
		flashHighlight,
		retainReading,
		scheduleReadingCapture,
		pendingEchoes.length,
		liveVisible,
		usingTailPreview,
		totalSize,
		virtualRows.length,
		firstVirtualStart,
		listPaddingBottom,
		lastAnswerId,
		lastRowId,
		prependVersion,
		prependRenderTick,
		holding,
		virtualizer,
		scrollRef,
		captureLiveViewport,
		capturePreviewViewport,
		clearHandoffMinHeight,
		hasNewerHistory,
		markProgrammaticScroll,
		settlePaneReading,
		snapToPendingDomAnchor,
	]);

	// Sending a message re-arms follow-bottom even after the viewport was left
	// above the stream (the user scrolling away). If the bottom was trimmed,
	// jump straight back to the latest window so the new prompt sits at the tail.
	const echoCountRef = useRef({ sessionId, count: pendingEchoes.length });
	useLayoutEffect(() => {
		const n = pendingEchoes.length;
		if (echoCountRef.current.sessionId === sessionId && n > echoCountRef.current.count) {
			interruptPaneReading();
			setTailScrollAnchor(sessionId, null);
			clearHandoffMinHeight();
			if (hasNewerRef.current) {
				void onJumpToLatestRef.current?.();
			}
			if (!shouldFollow(followRef.current)) {
				const now = Date.now();
				followRef.current = initialFollowScroll(now);
				recentTailFollowUntilRef.current = now + TAIL_SETTLE_FOLLOW_MS;
				emitScrollState({ nearBottom: true, hasNewMessages: false });
			}
		}
		echoCountRef.current = { sessionId, count: n };
	}, [sessionId, pendingEchoes.length, clearHandoffMinHeight, interruptPaneReading]);

	// Auto-scroll when new blocks arrive: the pin already ran pre-paint; this
	// passive pass coalesces the trailing write (handles heights that settle
	// after commit) and flags "new messages" while detached.
	const committedTailId = rawItems[rawItems.length - 1]?.id;
	const tailMarker = liveTailId ?? committedTailId;
	const previousActivity = useRef({ sessionId, prependVersion, tailMarker, echoes: pendingEchoes.length, liveVisible });
	useEffect(() => {
		const prev = previousActivity.current;
		const windowSlideOnly =
			prev.sessionId === sessionId &&
			prev.tailMarker === tailMarker &&
			prev.echoes === pendingEchoes.length &&
			(prependVersion > prev.prependVersion || hasNewerHistory || prev.tailMarker != null);
		// The held frame still owns the old page. Observe the prepended rows
		// only when the hold gives that viewport back to persisted history.
		if (windowSlideOnly && holding) return;
		previousActivity.current = { sessionId, prependVersion, tailMarker, echoes: pendingEchoes.length, liveVisible };
		// Layout already settled the live-to-transcript replacement against
		// its answer. The transcript refresh must not enqueue another bottom write.
		if (windowSlideOnly || (prev.sessionId === sessionId && prev.liveVisible && !liveVisible)) return;
		if (shouldFollow(followRef.current) && !hasNewerHistory) {
			scrollToBottomThrottled();
		} else if (blocks.length > 0 || pendingEchoes.length > 0) {
			emitScrollState({ hasNewMessages: true });
		}
	}, [sessionId, blocks.length, pendingEchoes.length, tailMarker, prependVersion, hasNewerHistory, holding, liveVisible, scrollToBottomThrottled]);

	const historyJumpAttempts = useRef<Partial<Record<"message" | "turn" | "tool", { sessionId: string; nonce: number }>>>({});
	const deferHistoryJump = useCallback((kind: "message" | "turn" | "tool", nonce: number): boolean => {
		const last = historyJumpAttempts.current[kind];
		const attempted = last?.sessionId === sessionId && last.nonce === nonce;
		if ((!hasOlderHistory && !hasNewerHistory) || !onLoadAllHistory) return attempted && holding;
		if (!attempted) {
			historyJumpAttempts.current[kind] = { sessionId, nonce };
			// A failed read cannot satisfy this jump. Never replay it on an
			// unrelated future refresh, or clear a newer click in the meantime.
			const clearFailedJump = () => {
				if (kind === "message" && useLive.getState().sessions[sessionId]?.scrollRequest?.timestamp === nonce) {
					useLive.getState().clearScrollRequest(sessionId);
				}
			};
			void onLoadAllHistory(kind === "message" ? kind : undefined).then((applied) => {
				if (!applied) clearFailedJump();
			}, clearFailedJump);
		}
		return true;
	}, [hasOlderHistory, hasNewerHistory, holding, onLoadAllHistory, sessionId]);

	// Handle scrollToIndex and highlight from live.scrollRequest
	useEffect(() => {
		if (!scrollRequest || scrollRequest.timestamp === lastHandledScrollReq.current)
			return;

		const targetId = scrollRequest.itemId;
		const answerPart = quoteAnswerPartHint(targetId, scrollRequest.quote);
		const targetIndex = rows.findIndex((b) => {
			if (answerPart !== undefined) {
				return b.type === "turn" && b.answerItem?.id === targetId &&
					(b.answerSliceIndex ?? 0) === answerPart;
			}
			if (b.allItemIds.includes(targetId)) return true;
			if (
				b.type === "turn" &&
				b.intermediateSteps.some(
					(s) =>
						s.id === targetId ||
						(s.kind === "tool" &&
							(s.call.id === targetId || s.result?.toolCallId === targetId)),
				)
			) {
				return true;
			}
			return false;
		});

		if (targetIndex >= 0) {
			lastHandledScrollReq.current = scrollRequest.timestamp;
			// Jump wins over follow-bottom for the duration of the smooth scroll.
			interruptPaneReading();
			followRef.current = detach(followRef.current);
			// Align the block's top: centering a turn taller than the viewport
			// would leave its question off-screen. A step target is refined below.
			virtualizer.scrollToIndex(targetIndex, {
				align: "start",
				behavior: scrollBehavior(),
			});
			const quote = scrollRequest.quote;
			const generation = inputSeqRef.current;
			const scrollToMessage = () => {
				if (generation !== inputSeqRef.current) return;
				const el = containerRef.current?.querySelector(`#${CSS.escape(`msg-${targetId}`)}, [data-tool-id="${CSS.escape(targetId)}"]`);
				if (el) {
					el.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
				}
			};
			if (quote) {
				// Highlight only the quoted text; whole-message flash is the fallback.
				void flashQuote(targetId, quote, 3000).then((found) => {
					if (found) return;
					flashHighlight(targetId, 3000);
					scrollToMessage();
				});
			} else {
				flashHighlight(targetId, 3000);
				// Not cleared by this effect's cleanup: it consumes its own request
				// below, which re-runs the effect and would cancel a bound timer.
				window.clearTimeout(jumpTimerRef.current);
				jumpTimerRef.current = window.setTimeout(scrollToMessage, 120);
			}
			useLive.getState().clearScrollRequest(sessionId);
		} else {
			// Trace entries can point at an optimistic user echo, which is rendered
			// below the virtualized rows and therefore has no row index.
			const el = containerRef.current?.querySelector(`#${CSS.escape(`msg-${targetId}`)}, [data-tool-id="${CSS.escape(targetId)}"]`);
			if (!el) {
				deferHistoryJump("message", scrollRequest.timestamp);
				return;
			}
			lastHandledScrollReq.current = scrollRequest.timestamp;
			interruptPaneReading();
			followRef.current = detach(followRef.current);
			el.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
			flashHighlight(targetId, 3000);
			useLive.getState().clearScrollRequest(sessionId);
		}
	}, [scrollRequest, rows, pendingEchoes, ompQueue, isStreamingActive, virtualizer, sessionId, flashHighlight, deferHistoryJump, interruptPaneReading]);
	useEffect(() => () => window.clearTimeout(jumpTimerRef.current), []);

	// Consume cross-feature "jump to chat turn" requests (git timeline → chat)
	const revealTurn = useTurnNav((s) => s.revealTurn);
	const lastHandledReveal = useRef(0);
	useEffect(() => {
		if (!revealTurn || revealTurn.sessionId !== sessionId) return;
		if (revealTurn.nonce === lastHandledReveal.current) return;
		if (isLoadingTranscript) return;

		const idx = findRowIndexByItemId(rows, revealTurn.userItemId);
		if (idx < 0 && deferHistoryJump("turn", revealTurn.nonce)) return;
		// Transcript not materialised yet (load not started): keep the target
		// pending instead of consuming it against an empty list.
		if (idx < 0 && rows.length === 0) return;
		lastHandledReveal.current = revealTurn.nonce;
		useTurnNav.getState().clearTurn();
		if (idx < 0) return;
		// Jump wins over follow-bottom for the duration of the smooth scroll.
		interruptPaneReading();
		followRef.current = detach(followRef.current);
		virtualizer.scrollToIndex(idx, { align: "start", behavior: scrollBehavior() });
		flashHighlight(revealTurn.userItemId, 2500);
		// A target deeper inside the turn (an assistant reply from a search hit):
		// refine to the message itself once its row has mounted.
		const blk = rows[idx];
		if (blk.type === "turn" && blk.turn.userItem?.id !== revealTurn.userItemId) {
			const targetId = revealTurn.userItemId;
			const generation = inputSeqRef.current;
			for (const delay of [150, 450, 900]) {
				window.setTimeout(() => {
					if (generation !== inputSeqRef.current) return;
					containerRef.current?.querySelector(`#${CSS.escape(`msg-${targetId}`)}`)
						?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
				}, delay);
			}
		}
	}, [revealTurn, rows, virtualizer, sessionId, isLoadingTranscript, flashHighlight, deferHistoryJump, interruptPaneReading]);

	// Consume Token-panel "locate this tool call" targets: scroll to the call's
	// turn, flash it (the turn's fold / group / card mount or force open while
	// the flash is active), and retry the precise scroll as the rows grow open.
	const locateTarget = useLocate((s) => (s.target?.sessionId === sessionId ? s.target : null));
	const lastHandledLocate = useRef(0);
	useEffect(() => {
		if (!locateTarget || locateTarget.nonce === lastHandledLocate.current) return;
		if (isLoadingTranscript) return;
		const callId = currentLocateId(locateTarget);
		if (!callId) return;
		const idx = rows.findIndex(
			(b) =>
				b.type === "turn" &&
				b.intermediateSteps.some(
					(s) =>
						s.kind === "tool" &&
						(s.call.id === callId || s.result?.toolCallId === callId),
				),
		);
		if (idx < 0 && deferHistoryJump("tool", locateTarget.nonce)) return;
		lastHandledLocate.current = locateTarget.nonce;
		if (idx < 0) {
			toast.info(t("chat.message.callNotFoundInChat"));
			return;
		}
		interruptPaneReading();
		followRef.current = detach(followRef.current);
		virtualizer.scrollToIndex(idx, { align: "start", behavior: "smooth" });
		flashHighlight(callId, 2000);
		const generation = inputSeqRef.current;
		for (const delay of [150, 450, 900]) {
			window.setTimeout(() => {
				if (generation !== inputSeqRef.current) return;
				containerRef.current?.querySelector(`[data-tool-id="${CSS.escape(callId)}"]`)
					?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
			}, delay);
		}
	}, [locateTarget, rows, virtualizer, isLoadingTranscript, flashHighlight, t, deferHistoryJump, interruptPaneReading]);
	// Anchor the pill to the (non-scrolling) scroll container, not the list root
	// that moves with scrollTop.
	const [locateHost, setLocateHost] = useState<HTMLElement | null>(null);
	useEffect(() => setLocateHost(scrollRef.current), [scrollRef]);
	return (
		<div className="relative flex h-full flex-col overflow-x-clip">
			<LocatePill sessionId={sessionId} host={locateHost} />

			{/* Loading transcript affordance */}
			{isLoadingTranscript && !hasContent && (
				<div className="flex h-full flex-col items-center justify-center p-6 text-center">
					<span className="shimmer-text text-[13px]">{t("chat.message.loadingTranscript")}</span>
				</div>
			)}

			{/* Error state with retry affordance — plain status text, no tile */}
			{!isLoadingTranscript && transcriptError && (
				<div role="alert" className={clsx("flex shrink-0 flex-col items-center text-center", hasContent ? "px-6 py-3" : "h-full justify-center p-6")}>
					<p className="text-[13px] font-medium text-[var(--text-60)]">
						{t("chat.message.loadTranscriptFailed")}
					</p>
					<p className="mt-1 max-w-full whitespace-pre-wrap break-words text-[12px] leading-normal text-[var(--status-error)]">
						{transcriptError}
					</p>
					{onRetryTranscript && (
						<button
							type="button"
							onClick={onRetryTranscript}
							className="mt-3 flex items-center gap-1 rounded px-2 py-1 text-[12px] text-[var(--text-40)] transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] active:scale-[0.97]"
						>
							<RotateCcw size={12} />
							<span>{t("chat.message.retryLoading")}</span>
						</button>
					)}
				</div>
			)}

			{/* Empty state hero — the parent centers the composer right under it.
			    Side chats never show it: their stream stays empty while the first
			    prompt is in flight, and a "good evening" headline there is noise. */}
			{isEmptyState && !isSideChat && <StartHero sessionId={sessionId} />}

			{/* Stream list */}
			<div className="relative min-h-0 flex-1">
				<div
					ref={containerRef}
					data-reading-session={sessionId}
					className={clsx("relative mx-auto w-full pb-8", traceGutter ? "max-w-[calc(var(--container-3xl)+2.5rem)]" : "max-w-3xl")}
				>
					{/* The selected range is contiguous. Position mounted rows with
					    paddingTop/paddingBottom in normal flow so actual DOM heights
					    never leave a trailing gap or overlap #msg-live. */}
					{rows.length > 0 && (
						<div
							ref={listBoxRef}
							style={{
								paddingTop: listPaddingTop,
								paddingBottom: listPaddingBottom,
								minHeight: activeHandoffMinHeight || undefined,
							}}
							className="relative w-full"
						>
								{showOlderHistory && (
									<div className="absolute inset-x-0 top-0 flex items-center justify-center" style={{ height: olderHistoryHeight }}>
										<button
											type="button"
											className="whitespace-nowrap rounded px-2 py-1 text-[12px] text-[var(--text-40)] hover:bg-[var(--ghost-hover)] disabled:cursor-default"
											onClick={() => {
												interruptPaneReading();
												loadOlderHistory();
											}}
											disabled={loadingOlder}
										>
											{t(loadingOlder ? "chatView.sessionView.loadingOlderHistory" : "chatView.sessionView.loadOlderHistory")}
										</button>
									</div>
								)}
							{virtualRows.map((row) => {
								const block = rows[row.index];
								if (!block) return null;
								const joinsNextAnswer = block.id === joinedRowId ||
									(block.type === "turn" && !!block.answerItem && !block.isLastTurnPart);
								const isHighlighted = block.allItemIds.includes(
									highlightedId ?? "",
								);

								const cp =
									block.type === "turn" && block.turn.userItem
										? checkpointByUserItem.get(block.turn.userItem.id)
										: undefined;

								return (
									<div
										key={row.key}
										data-index={row.index}
										data-row-key={String(row.key)}
										data-turn-id={block.type === "turn" ? block.turnId : block.id}
										ref={measureRow}
										className={clsx(
											"relative flow-root w-full transition-colors duration-300",
											block.type === "turn" && block.isContinuation ? "pt-0" : "pt-1",
											!joinsNextAnswer && "pb-1",
											traceGutter ? TRACE_GUTTER_PAD : "px-3",
											isHighlighted &&
												"rounded-[10px] bg-[var(--ghost-hover)]",
										)}
									>
										{block.type === "turn" ? (
											<TurnBlockRow
												sessionId={sessionId}
												block={block}
												isLatestTurn={block.turnId === lastTurnId}
												streamingThisTurn={isStreamingActive && bottomEchoes.length === 0 && block.turnId === lastTurnId}
												nextSteerAt={block.turnId === lastTurnId ? nextSteerAt : undefined}
												steerDeliveryTimes={steerDeliveryTimes}
												liveEndedAt={holding && liveTurnOwnsTail && block.turnId === lastTurnId ? hold?.endedAt : undefined}
												toolResultsByCallId={toolResultsByCallId}
												versions={block.answerItem ? versions.get(block.answerItem.id) : undefined}
												sessionCwd={sessionCwd}
												sessionFile={sessionFile}
												turnCheckpoint={cp}
												turns={turns}
												sessionWorking={sessionWorking}
												subagentsRunning={subagentSpans.get(block.turnId)?.running}
												subagentEndedAt={subagentSpans.get(block.turnId)?.endedAt}
												holdingLiveTurn={liveTurnOwnsTail && block.turnId === lastTurnId}
												joinsNextAnswer={joinsNextAnswer}
												liveAnswerFolded={latestDisclosureLive && block.turnId === lastTurnId && foldedSessionId === sessionId}
												liveDisclosure={liveTurnOwnsTail && block.turnId === lastTurnId ? liveDisclosure : undefined}
												onTurnsChange={onTurnsChange}
												highlightedId={highlightedId}
											/>
										) : (
											<ProtocolRow sessionId={sessionId} item={block.item} />
										)}
									</div>
								);
							})}
						</div>
					)}

					{loadingNewer && hasNewerHistory && (
						<div className="flex items-center justify-center py-2 text-[12px] text-[var(--text-40)]">
							<Loader2 size={12} className="mr-1.5 animate-spin" />
							<span className="whitespace-nowrap">{t("common.loading")}</span>
						</div>
					)}

					{/* Restored half-answer of an interrupted run. Only while idle:
						during streaming (and the live→committed hold) the frames own
						the thread, so the row must not duplicate the live turn. */}
					{!hasNewerHistory && !liveVisible && <UnfinishedAnswerRow sessionId={sessionId} />}

					{/* In-flight / pending user bubbles */}
					{!hasNewerHistory && bottomEchoes.length > 0 && (
						<div className="w-full">
							{bottomEchoes.map((echo) => (
								<div
									key={echo.id}
									id={`msg-${echo.id}`}
									className={clsx(
										isSideChat && !traceGutter ? "w-full py-2" : "w-full py-1 opacity-90",
										traceGutter ? TRACE_GUTTER_PAD : "px-3",
									)}
								>
									<UserRow sessionId={sessionId} item={echo} uncommitted />
								</div>
							))}
						</div>
					)}

					{/* In-flight assistant streaming row */}
					{!hasNewerHistory && liveVisible && (
						<StreamingRow
							key={sessionId}
							sessionId={sessionId}
							sessionCwd={sessionCwd}
							toolResultsByCallId={toolResultsByCallId}
							onScrollRequest={scrollToBottomThrottled}
							showTimer={!latestDisclosureOwnsStretch}
							segmentStartedAt={liveTurnOwnsTail ? persistedStretch.startedAt : undefined}
							pendingSteers={pendingSteers}
							liveEndedAt={holding ? hold?.endedAt : undefined}
							liveDisclosure={liveDisclosure}
							holding={holding}
							joinPreviousRow={joinedRowId !== null}
							traceGutter={traceGutter}
							annotationTurnId={liveTurnOwnsTail ? lastTurnBlock.userItem?.id : undefined}
							canWaitForModel={!lastTurnBlock?.answerItem || bottomEchoes.length > 0}
							persistedCallIds={persistedCallIds}
							persistedSteps={latestPersistedSteps}
							persistedRequestTimes={persistedRequestTimes}
							onLiveEvidence={rememberLiveEvidence}
							onAnswerFoldChange={setLiveAnswerFolded}
						/>
					)}

					{/* Queued user messages: not yet sent into a model request */}
					{!hasNewerHistory && (
						<QueuedBubbles
							sessionId={sessionId}
							className={clsx("w-full", traceGutter ? TRACE_GUTTER_PAD : "px-3")}
						/>
					)}

					{/* Inline slash-command output (omp command_output / app-local results) */}
					<div
						className={clsx(
							"w-full",
							traceGutter ? TRACE_GUTTER_PAD : "px-3",
						)}
					>
						{!hasNewerHistory && !liveVisible && <RetryNoticeList sessionId={sessionId} />}
					</div>
				</div>
			</div>
		</div>
	);
}
