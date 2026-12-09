/** [B] Floating bubble on text selection inside the message stream:
 * direct action buttons (批注 / 批注到辅助对话, plus 发到主对话 when enabled)
 * open an inline multi-line comment box targeted at the chosen chat;
 * dismissing it with a non-empty comment silently stages that comment as an
 * annotation — Esc is the only explicit discard. */

import clsx from "clsx";
import { ArrowUp, CornerUpLeft, MessageSquareQuote, PanelRight } from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LIGHTBOX_SELECTOR } from "../../components/FloatingLayer";
import { SelectionBubble } from "../../components/SelectionBubble";
import { isComposing } from "../../lib/hooks";
import { type AnnotationTarget, useComposer } from "../../stores/composer";
import { AnnotationAddButton, AnnotationAttachmentStrip, useAnnotationAttachments } from "./AnnotationImages";
import { IdeaEditor, type IdeaEditorHandle } from "../backlog/IdeaEditor";
import { type TokenDoc, insertAttachments, reconcileDoc, removeImage, removeFile, imageTokenRegex, fileTokenRegex } from "../backlog/ideaTokens";
import { useSessions } from "../../stores/sessions";
import { resolveAnnotationKey, revealSideChatFor } from "../sidechat/annotationRoute";
import { MAX_SIDE_CHAT_DEPTH } from "../sidechat/depth";
import { useSideChatView } from "../sidechat/viewStore";
import { decideEnterKey } from "./sendKeys";
import { showSendToMainBubbleAction } from "../sidechat/handbackLogic";
import { stageInParent } from "../sidechat/sideChatActions";
import { useDisplayPrefs } from "../../stores/displayPrefs";
import { claimEscape } from "../../lib/escapeClaim";
import { collectTextSegments, quoteOccurrence, segmentOffset } from "./annotationAnchor";

import { useT } from "../../stores/language";
import { RangeHighlightOverlay } from "./rangeHighlightGeometry";

/** Tallest the comment box grows before it scrolls instead of expanding. */
const COMMENT_MAX_HEIGHT = 160;
const EMPTY_RANGES: readonly Range[] = [];

function isInteractiveInput(node: EventTarget | null): boolean {
	if (!(node instanceof Element)) return false;
	return (
		node instanceof HTMLInputElement ||
		node instanceof HTMLTextAreaElement ||
		(node instanceof HTMLElement && node.isContentEditable) ||
		Boolean(node.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [data-composer]'))
	);
}

function isSelectionInsideContainer(s: Selection | null, container: HTMLElement | null): boolean {
	if (!s || s.isCollapsed || s.rangeCount === 0 || !container) return false;
	const range = s.getRangeAt(0);
	const ancestor = range.commonAncestorContainer;
	if (!container.contains(ancestor)) return false;
	const el = ancestor instanceof Element ? ancestor : ancestor.parentElement;
	if (el && isInteractiveInput(el)) return false;
	return true;
}

interface Sel {
	text: string;
	itemId?: string;
	answerPart?: number;
	/** Optional free-form source label (e.g. an automation draft card name). */
	label?: string;
	/** Which repeated match of `text` inside the message was selected (see quoteOccurrence). */
	occurrence?: number;
	/** Viewport-space bounding rect of the selection; re-measured on scroll while commenting. */
	rect: DOMRect;
	/** Detached copy of the selected range: the browser selection moves into the comment input. */
	range: Range;
}

function BubbleAction({
	icon,
	label,
	onClick,
	primary = false,
}: {
	icon: ReactNode;
	label: string;
	onClick: () => void;
	primary?: boolean;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={clsx(
				"press-scale flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium transition-colors cursor-pointer select-none",
				primary
					? "text-[var(--text)] hover:bg-[var(--ghost-hover)]"
					: "text-[var(--text-60)] hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]",
			)}
		>
			<span className={clsx("shrink-0", primary ? "opacity-90" : "opacity-70")}>{icon}</span>
			{label}
		</button>
	);
}

/** Wraps the message stream; renders the floating bubble when text is selected. */
export const SelectionToolbar = memo(function SelectionToolbar({
	sessionId,
	containerRef,
	compact = false,
	docFile,
}: {
	sessionId: string;
	containerRef: React.RefObject<HTMLElement | null>;
	/** Rendered inside the right-hand side-chat panel: no target choice, annotations stay in this chat. */
	compact?: boolean;
	/** Selection is inside a file preview: annotations quote that file (source "doc") instead of a message. */
	docFile?: string;
}) {
	const { t } = useT();
	const [sel, setSel] = useState<Sel | null>(null);
	const [commenting, setCommenting] = useState(false);
	const [doc, setDoc] = useState<TokenDoc>({ text: "", images: [], files: [] });
	const addAnnotation = useComposer((s) => s.addAnnotation);
	const focusComposer = useComposer((s) => s.focusComposer);
	const setAnnotationTarget = useComposer((s) => s.setAnnotationTarget);
	// Where the text was selected decides whether side-chat targeting is offered:
	// the right-panel side chat stays in its own composer; the main area offers both targets.
	const inSideChat = compact;
	const isSideKind = useSessions((s) => s.sessions[sessionId]?.kind === "side");
	const tooDeep = useSessions(
		(s) => (s.sessions[sessionId]?.forkDepth ?? 0) >= MAX_SIDE_CHAT_DEPTH,
	);
	const handbackMode = useDisplayPrefs((s) => s.sideChatHandback);
	const showSendToMain = showSendToMainBubbleAction(handbackMode, isSideKind);
	const boxRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<IdeaEditorHandle>(null);
	const selRef = useRef<Sel | null>(null);
	selRef.current = sel;
	// Dismissal runs from native listeners; refs give it the latest snapshot
	// even when it fires inside the same event that just updated the draft.
	const docRef = useRef(doc);
	const setDocSynced = useCallback((next: TokenDoc) => { docRef.current = next; setDoc(next); }, []);
	const commentingRef = useRef(commenting);
	commentingRef.current = commenting;
	const activeTargetRef = useRef<AnnotationTarget>("main");
	const activeImageSlots = new Set([...doc.text.matchAll(imageTokenRegex())].map((m) => Number(m[1])));
	const activeFileSlots = new Set([...doc.text.matchAll(fileTokenRegex())].map((m) => Number(m[1])));
	const activeImages = doc.images.flatMap((path, i) => activeImageSlots.has(i + 1) ? [{ path, index: i + 1 }] : []);
	const activeFiles = (doc.files ?? []).flatMap((path, i) => activeFileSlots.has(i + 1) ? [{ path, index: i + 1 }] : []);
	const pendingActionRef = useRef<"submit" | "stage" | null>(null);
	const needsInitialFocusRef = useRef(false);
	const nativeRangeRef = useRef<Range | null>(null);
	const [nativeRangeVersion, setNativeRangeVersion] = useState(0);
	const clearNativeRange = useCallback(() => {
		if (!nativeRangeRef.current) return;
		nativeRangeRef.current = null;
		setNativeRangeVersion((version) => version + 1);
	}, []);
	const idleRef = useRef<() => void>(() => {});
	const attach = useAnnotationAttachments((added) => {
		const result = insertAttachments(docRef.current, editorRef.current?.caret() ?? docRef.current.text.length, added);
		setDocSynced(result.doc);
		editorRef.current?.placeCaret(result.caret);
	}, () => idleRef.current());
	const { pendingRef, invalidate: invalidateImages } = attach;

	const clearSel = useCallback(() => {
		// Snapshot-clear synchronously: a second dismiss in the same event (e.g.
		// send's click followed by mouseup) must see "nothing open" and no-op.
		selRef.current = null;
		docRef.current = { text: "", images: [], files: [] };
		commentingRef.current = false;
		activeTargetRef.current = "main";
		pendingActionRef.current = null;
		needsInitialFocusRef.current = false;
		// Pending image results belonged to this draft: drop them so they never reach the next one.
		invalidateImages();
		setSel(null);
		setCommenting(false);
		setDoc(docRef.current);
	}, [invalidateImages]);

	const destKey = useCallback(
		() =>
			resolveAnnotationKey({
				sessionId,
				inSideChat,
				target: tooDeep ? "main" : activeTargetRef.current,
				view: useSideChatView.getState(),
			}),
		[sessionId, inSideChat, tooDeep],
	);


	const quoteSource = useCallback(
		(s: Sel) =>
			docFile
				? { source: "doc" as const, file: docFile, text: s.text }
				: {
						source: "message" as const,
						text: s.text,
						itemId: s.itemId,
						answerPart: s.answerPart,
						occurrence: s.occurrence,
						...(s.label ? { label: s.label } : {}),
					},
		[docFile],
	);

	/** Quote + typed comment staged into the composer (no focus side-effects). */
	const stageDraft = useCallback(() => {
		const sel = selRef.current;
		const reconciled = reconcileDoc(docRef.current);
		const comment = reconciled.text.trim();
		const { images, files = [] } = reconciled;
		if (!sel || !commentingRef.current || (!comment && !images.length && !files.length)) return;
		const body = {
			...quoteSource(sel),
			comment: comment || undefined,
			...(images.length > 0 ? { images } : {}),
			...(files.length ? { files } : {}),
		};
		const dest = destKey();
		useComposer.getState().addAnnotation(dest, body);
		if (dest !== sessionId) revealSideChatFor(sessionId);
	}, [destKey, sessionId, quoteSource]);

	/**
	 * Close the bubble. `mode` = "discard" never stages (Esc, send, capture);
	 * "stage" (any other dismissal while a non-empty comment box was open)
	 * silently keeps the typed comment as an annotation.
	 */
	const dismiss = useCallback(
		(mode: "stage" | "discard" = "stage") => {
			// Click-away while an image is pending: stay open, stage once it landed.
			if (mode === "stage" && commentingRef.current && pendingRef.current > 0) {
				if (pendingActionRef.current !== "submit") pendingActionRef.current = "stage";
				return;
			}
			if (mode === "stage") stageDraft();
			clearSel();
			clearNativeRange();
			const cur = window.getSelection();
			if (isSelectionInsideContainer(cur, containerRef.current)) {
				cur?.removeAllRanges();
			}
		},
		[clearSel, clearNativeRange, stageDraft, containerRef, pendingRef],
	);

	const startComment = (chosenTarget: AnnotationTarget) => {
		const effective: AnnotationTarget = inSideChat || tooDeep ? "main" : chosenTarget;
		activeTargetRef.current = effective;
		if (!inSideChat) setAnnotationTarget(effective);
		needsInitialFocusRef.current = true;
		setDocSynced({ text: "", images: [], files: [] });
		editorRef.current?.focus();
		setCommenting(true);
	};

	const submitQuote = () => {
		if (!sel) return;
		// Enter / confirm while an image is still being saved: finish as soon as it lands.
		if (pendingRef.current > 0) {
			pendingActionRef.current = "submit";
			return;
		}
		const reconciled = reconcileDoc(docRef.current);
		const comment = reconciled.text.trim();
		const body = {
			...quoteSource(sel),
			comment: comment || undefined,
			...(reconciled.images.length ? { images: reconciled.images } : {}),
			...(reconciled.files?.length ? { files: reconciled.files } : {}),
		};
		// Main chat: the remembered target; inside a side chat: always its own composer.
		const dest = destKey();
		addAnnotation(dest, body);
		if (dest !== sessionId) revealSideChatFor(sessionId);
		focusComposer(dest);
		dismiss("discard");
		// Staged into another chat's composer: that panel focuses itself via focusNonce.
		if (dest !== sessionId) return;
		setTimeout(() => {
			const ta =
				document.querySelector<HTMLTextAreaElement>(
					`textarea[data-composer="${sessionId}"]`,
				) ?? document.querySelector<HTMLTextAreaElement>("textarea");
			ta?.focus();
		}, 0);
	};
	// Runs when the last pending image addition ends: finish the submit/click-away that was waiting for it.
	idleRef.current = () => {
		const action = pendingActionRef.current;
		pendingActionRef.current = null;
		if (action === "submit") submitQuote();
		else if (action === "stage") dismiss("stage");
	};
	// Move focus into the local comment input immediately once it opens so the
	// first typed character goes directly into it, without stealing focus on rerenders.
	useLayoutEffect(() => {
		if (!commenting || !needsInitialFocusRef.current) return;
		if (!editorRef.current) return;
		needsInitialFocusRef.current = false;
		editorRef.current.focus();
	}, [commenting]);

	const pendingRange = commenting ? (sel?.range ?? null) : null;
	useEffect(() => {
		let raf = 0;
		const syncSelection = () => {
			raf = 0;
			const root = containerRef.current;
			const selection = window.getSelection();
			if (commenting || !root || !selection || selection.isCollapsed || selection.rangeCount === 0) {
				clearNativeRange();
				return;
			}
			const range = selection.getRangeAt(0);
			if (!root.contains(range.commonAncestorContainer)) {
				clearNativeRange();
				return;
			}
			nativeRangeRef.current = range.cloneRange();
			setNativeRangeVersion((version) => version + 1);
		};
		const onSelectionChange = () => {
			if (raf) return;
			raf = requestAnimationFrame(syncSelection);
		};
		document.addEventListener("selectionchange", onSelectionChange);
		return () => {
			if (raf) cancelAnimationFrame(raf);
			document.removeEventListener("selectionchange", onSelectionChange);
		};
	}, [clearNativeRange, commenting, containerRef]);


	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		let pressStartedOutside = false;
		const onUp = (e: MouseEvent) => {
			if (isInteractiveInput(e.target)) {
				pressStartedOutside = false;
				return;
			}
			// An image is still being read/imported for the open draft: keep it as is (a
			// new selection would swap the owner underneath the pending result).
			if (pendingRef.current > 0) return;
			// Focusing the comment input moves the browser selection into it; that
			// must not re-derive (or clear) the captured selection.
			if (boxRef.current?.contains(e.target as Node)) return;
			if (boxRef.current?.contains(document.activeElement)) return;
			// A press that began outside the stream is never a new stream selection.
			// If the browser kept the old selection anyway, drop it now.
			if (pressStartedOutside) {
				pressStartedOutside = false;
				const cur = window.getSelection();
				if (isSelectionInsideContainer(cur, container)) {
					cur?.removeAllRanges();
				}
				if (selRef.current || nativeRangeRef.current) dismiss("stage");
				return;
			}
			const s = window.getSelection();
			const text = s?.toString().trim() ?? "";
			if (!text || !s || s.rangeCount === 0) {
				if (selRef.current || nativeRangeRef.current) dismiss("stage");
				return;
			}
			const range = s.getRangeAt(0);
			if (!container.contains(range.commonAncestorContainer)) {
				if (selRef.current || nativeRangeRef.current) dismiss("stage");
				return;
			}
			const rect = range.getBoundingClientRect();
			const node = range.commonAncestorContainer;
			const anchorEl = node instanceof Element ? node : node.parentElement;
			if (isInteractiveInput(anchorEl)) {
				if (selRef.current || nativeRangeRef.current) dismiss("stage");
				return;
			}
			const msgEl = anchorEl?.closest<HTMLElement>('[data-message-item-id], [id^="msg-"]');
			const rawItemId = msgEl?.dataset.messageItemId ?? (msgEl?.id.startsWith("msg-") ? msgEl.id.slice(4) : undefined);
			const itemId = rawItemId && rawItemId !== "live" && rawItemId !== "live-answer" ? rawItemId : undefined;
			const answerPart = msgEl?.dataset.answerPart === undefined ? undefined : Number(msgEl.dataset.answerPart);
			const label = anchorEl?.closest<HTMLElement>("[data-annotation-label]")?.dataset.annotationLabel || undefined;
			// Remember which repeated match was selected so the marker/locate land on it.
			let occurrence: number | undefined;
			if (msgEl && itemId) {
				const { text: full, segments } = collectTextSegments(msgEl);
				const start = segmentOffset(segments, range.startContainer, range.startOffset);
				if (start !== null) occurrence = quoteOccurrence(full, text, start);
			}
			setSel({ text, itemId, answerPart, label, occurrence, rect, range: range.cloneRange() });
		};
		const onDown = (e: Event) => {
			if (e.target instanceof Element && e.target.closest(LIGHTBOX_SELECTOR)) return;
			const inBox = boxRef.current?.contains(e.target as Node) ?? false;
			if (inBox) return;
			pressStartedOutside = !container.contains(e.target as Node);
			// A click on non-selectable blank space or an outside control (such as the
			// main Composer) leaves the old selection in place (and the following mouseup
			// could re-show the bubble for it). Clear only a selection owned by this
			// container; never touch selections in unrelated scopes or inputs.
			const s = window.getSelection();
			if (isSelectionInsideContainer(s, container)) {
				s?.removeAllRanges();
			}
			if (selRef.current || nativeRangeRef.current) {
				dismiss("stage");
			}
		};
		let scrollRaf = 0;
		const syncScrollRect = () => {
			scrollRaf = 0;
			const cur = selRef.current;
			if (!cur) return;
			if (!boxRef.current?.contains(document.activeElement)) return;
			// The virtualizer may have unmounted the row: the live range then collapses
			// into the list and measures as an empty rect. Keep the last good position.
			const rect = cur.range.getBoundingClientRect();
			if (cur.range.collapsed || (rect.width === 0 && rect.height === 0)) return;
			if (
				rect.left === cur.rect.left &&
				rect.top === cur.rect.top &&
				rect.width === cur.rect.width &&
				rect.height === cur.rect.height
			) {
				return;
			}
			setSel((prev) => (prev === cur ? { ...cur, rect } : prev));
		};
		const onScroll = () => {
			const cur = selRef.current;
			if (!cur) return;
			// Never close while the comment is being typed: re-anchor to the moved text.
			if (boxRef.current?.contains(document.activeElement)) {
				if (!scrollRaf) scrollRaf = requestAnimationFrame(syncScrollRect);
				return;
			}
			dismiss("stage");
		};
		// Capture on window: runs before any element (or React handler) can stop
		// propagation, so no kind of blank area can swallow the dismissal.
		document.addEventListener("mouseup", onUp);
		window.addEventListener("mousedown", onDown, true);
		container.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			if (scrollRaf) cancelAnimationFrame(scrollRaf);
			document.removeEventListener("mouseup", onUp);
			window.removeEventListener("mousedown", onDown, true);
			container.removeEventListener("scroll", onScroll);
		};
	}, [containerRef, dismiss]);

	const hasSel = sel !== null;
	useLayoutEffect(() => {
		if (!hasSel) return;
		const onFocusChange = (e: FocusEvent) => {
			const cur = selRef.current;
			if (!cur) return;
			const target = e.target;
			if (!(target instanceof Element)) return;
			if (target.closest(LIGHTBOX_SELECTOR)) return;
			if (boxRef.current?.contains(target)) return;
			const container = containerRef.current;
			if (
				!commentingRef.current &&
				container?.contains(target) &&
				!isInteractiveInput(target) &&
				target.contains(cur.range.commonAncestorContainer)
			) {
				return;
			}
			dismiss("stage");
		};
		const onInputOutside = (e: Event) => {
			if (!selRef.current) return;
			const target = e.target;
			if (!(target instanceof Element)) return;
			if (target.closest(LIGHTBOX_SELECTOR)) return;
			if (boxRef.current?.contains(target)) return;
			dismiss("stage");
		};
		document.addEventListener("focusin", onFocusChange, true);
		document.addEventListener("focus", onFocusChange, true);
		document.addEventListener("input", onInputOutside, true);
		return () => {
			document.removeEventListener("focusin", onFocusChange, true);
			document.removeEventListener("focus", onFocusChange, true);
			document.removeEventListener("input", onInputOutside, true);
		};
	}, [hasSel, containerRef, dismiss]);

	useEffect(() => {
		if (!hasSel) return;
		const onKey = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape" || isComposing({ nativeEvent: e, key: e.key })) return;
			if (document.querySelector(LIGHTBOX_SELECTOR)) return;
			// Claim the key so it does not also abort a running turn.
			claimEscape(e);
			// Esc is an explicit discard: a typed comment is dropped, not staged.
			dismiss("discard");
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [hasSel, dismiss]);
	const nativeRange = !commenting && nativeRangeVersion > 0 ? nativeRangeRef.current : null;
	const hasNativeRange = Boolean(nativeRange);
	const nativeRanges = useMemo(
		() => (nativeRange ? [nativeRange] : EMPTY_RANGES),
		[nativeRange, nativeRangeVersion],
	);
	const pendingRanges = useMemo(
		() => (pendingRange ? [pendingRange] : EMPTY_RANGES),
		[pendingRange],
	);
	useEffect(() => {
		const root = containerRef.current;
		if (!root || !hasNativeRange) return;
		root.setAttribute("data-native-overlay-active", "");
		return () => root.removeAttribute("data-native-overlay-active");
	}, [containerRef, hasNativeRange]);

	return (
		<>
			<RangeHighlightOverlay rootRef={containerRef} ranges={nativeRanges} tone="native" />
			<RangeHighlightOverlay rootRef={containerRef} ranges={pendingRanges} tone="pending" />
            {sel && (
                <SelectionBubble anchor={sel.rect} ref={boxRef} className={commenting ? "!rounded-[20px] !p-1.5" : undefined}>
			{/* Read by MessageList: no auto-scroll while the annotation bubble is open. */}
			<div data-selection-toolbar-active="true" className="contents">
			{commenting ? (
				<div className={clsx("flex w-[240px] max-w-[calc(100vw-2rem)] flex-col gap-1.5", attach.dragging && "rounded-[14px] outline-dashed outline-1 outline-[var(--accent)]")} {...attach.dropProps}>
				<AnnotationAttachmentStrip images={activeImages} files={activeFiles} onRemoveImage={(n) => setDocSynced(removeImage(docRef.current, n))} onRemoveFile={(n) => setDocSynced(removeFile(docRef.current, n))} className="px-1 pt-0.5" />
				<div className="flex items-end gap-1.5">
					<AnnotationAddButton onClick={attach.pick} busy={attach.busy} />
					<div className="min-w-0 flex-1"><IdeaEditor
						ref={editorRef}
						doc={doc}
						onChange={setDocSynced}
						onKeyDown={(e) => {
							if (e.key !== "Enter") return;
							// Same keys as the main Composer's "enter" mode: Enter sends,
							// Shift+Enter stays a newline.
							const decision = decideEnterKey(
								{
									key: e.key,
									shiftKey: e.shiftKey,
									metaKey: e.metaKey,
									ctrlKey: e.ctrlKey,
									altKey: e.altKey,
									isComposing: isComposing(e),
									repeat: e.repeat,
								},
								"enter",
							);
							if (decision === "send" || decision === "send-alternate") {
								e.preventDefault();
								submitQuote();
							} else if (decision === "ignore" && !e.shiftKey) {
								e.preventDefault();
							}
						}}
						onPaste={attach.onPaste}
						placeholder={t("chatView.selection.annotateAria")}
						ariaLabel={t("chatView.selection.annotateAria")}
						minHeight={28} maxHeight={COMMENT_MAX_HEIGHT}
						textClass="text-[12.5px] leading-[18px]" bgClass="bg-transparent" boxClass="border-transparent !px-1 !py-[5px]"
					/></div>
						<button
							type="button"
							aria-label={t("chatView.selection.confirmAnnotationAria")}
							title={t("chatView.selection.confirmAnnotationTitle")}
							onClick={submitQuote}
							className="press-scale flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--text)] text-[var(--bg-panel)] transition-opacity hover:opacity-80"
						>
							<ArrowUp size={14} strokeWidth={2.4} />
						</button>
				</div>
				</div>
			) : (
				<>
					<BubbleAction
						icon={<MessageSquareQuote size={13} />}
						label={t("chatView.selection.actionAnnotate")}
						onClick={() => startComment("main")}
						primary
					/>
					{!inSideChat && !tooDeep && (
						<>
							<span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--line,var(--border))]" />
							<BubbleAction
								icon={<PanelRight size={13} />}
								label={t("chatView.selection.actionAnnotateToSideChat")}
								onClick={() => startComment("sidechat")}
							/>
						</>
					)}
					{showSendToMain && (
						<>
							<span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-[var(--line,var(--border))]" />
							<BubbleAction
								icon={<CornerUpLeft size={13} />}
								label={t("chatView.selection.actionSendToMain")}
								onClick={() => {
									stageInParent(sessionId, sel.text);
									dismiss("discard");
								}}
							/>
						</>
					)}
				</>
			)}
			</div>
		</SelectionBubble>
            )}
        </>
	);
});
