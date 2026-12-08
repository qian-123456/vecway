/** [B] Per-annotation surfaces anchored at a message marker / annotated text:
 * the editable note popover (click) and the read-only hover card (hover). */

import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Anchor, FloatingLayer, LIGHTBOX_SELECTOR } from "../../components/FloatingLayer";
import { claimEscape } from "../../lib/escapeClaim";
import { isComposing } from "../../lib/hooks";
import { type Annotation, useComposer } from "../../stores/composer";
import { useT } from "../../stores/language";
import { IdeaEditor, type IdeaEditorHandle } from "../backlog/IdeaEditor";
import { type TokenDoc, ensureTokens, insertAttachments, reconcileDoc, removeImage, removeFile, imageTokenRegex, fileTokenRegex } from "../backlog/ideaTokens";
import { AnnotationAddButton, AnnotationAttachmentStrip, useAnnotationAttachments } from "./AnnotationImages";
import { renderUserTextWithChips } from "./userTextChips";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { QuoteBlock } from "./AnnotationQuote";

const CARD_CLASS =
	"w-[min(360px,calc(100vw-2rem))] !bg-[var(--bg-panel)] text-[12px] p-3";
const QUOTE_CLASS =
	"max-h-40 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-[var(--text-60,var(--text-muted))]";

/**
 * Edits one annotation in place. Outside pointerdown or a scroll of `scrollTarget`
 * saves the note and closes; Escape discards and closes; unmounting (session
 * switch) saves what was typed.
 */
export function AnnotationNotePopover({
	anchor,
	storeKey,
	annotation,
	n,
	scrollTarget,
	onClose,
}: {
	anchor: Anchor;
	/** Composer-store key of the list holding the annotation (session id or `sidechat:<id>`). */
	storeKey: string;
	annotation: Annotation;
	n: number;
	scrollTarget?: HTMLElement | null;
	onClose: () => void;
}) {
	const { t } = useT();
	const [doc, setDoc] = useState<TokenDoc>(() => ensureTokens({ text: annotation.comment ?? "", images: annotation.images ?? [], files: annotation.files ?? [] }));
	const docRef = useRef(doc);
	const editorRef = useRef<IdeaEditorHandle>(null);
	const setDocSynced = useCallback((next: TokenDoc) => { docRef.current = next; setDoc(next); }, []);
	const activeImageSlots = new Set([...doc.text.matchAll(imageTokenRegex())].map((m) => Number(m[1])));
	const activeFileSlots = new Set([...doc.text.matchAll(fileTokenRegex())].map((m) => Number(m[1])));
	const activeImages = doc.images.flatMap((path, i) => activeImageSlots.has(i + 1) ? [{ path, index: i + 1 }] : []);
	const activeFiles = (doc.files ?? []).flatMap((path, i) => activeFileSlots.has(i + 1) ? [{ path, index: i + 1 }] : []);

	const settled = useRef(false);
	const mounted = useRef(true);
	const closeWhenIdle = useRef(false);
	const popRef = useRef<HTMLDivElement>(null);
	const id = annotation.id;
	const imageInput = useAnnotationAttachments(
		(added) => {
			const result = insertAttachments(docRef.current, editorRef.current?.caret() ?? docRef.current.text.length, added);
			setDocSynced(result.doc);
			editorRef.current?.placeCaret(result.caret);
			if (!mounted.current) {
				const reconciled = reconcileDoc(result.doc);
				useComposer.getState().updateAnnotation(storeKey, id, {
					comment: reconciled.text.trim() || undefined,
					images: reconciled.images.length ? reconciled.images : undefined,
					files: reconciled.files?.length ? reconciled.files : undefined,
				});
			}
		},
		() => {
			if (closeWhenIdle.current) finish.current(true);
		},
	);

	const finish = useRef((_save: boolean) => {});
	finish.current = (save: boolean) => {
		if (settled.current) return;
		// An image is still being saved: stay open and save once it landed.
		if (save && imageInput.pendingRef.current > 0) {
			closeWhenIdle.current = true;
			return;
		}
		settled.current = true;
		// Discard (Esc) or done: pending results must not touch this annotation afterwards.
		if (!save) imageInput.invalidate();
		if (save) {
			const reconciled = reconcileDoc(docRef.current);
			useComposer.getState().updateAnnotation(storeKey, id, {
				comment: reconciled.text.trim() || undefined,
				images: reconciled.images.length ? reconciled.images : undefined,
				files: reconciled.files?.length ? reconciled.files : undefined,
			});
		}
		onClose();
	};

	useEffect(() => {
		// `popRef` is the actual (portaled) popover element, so containment holds
		// even though it lives outside the anchor's DOM subtree. Pointerdown (not
		// click) on window capture: it fires first and nothing can swallow it.
		const onDown = (e: Event) => {
			if (e.target instanceof Element && e.target.closest(LIGHTBOX_SELECTOR)) return;
			if (popRef.current?.contains(e.target as Node)) return;
			finish.current(true);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || isComposing(e)) return;
			if (document.querySelector(LIGHTBOX_SELECTOR)) return;
			claimEscape(e);
			e.stopPropagation();
			finish.current(false);
		};
		const onScroll = () => finish.current(true);
		window.addEventListener("pointerdown", onDown, true);
		document.addEventListener("keydown", onKey, true);
		scrollTarget?.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			window.removeEventListener("pointerdown", onDown, true);
			document.removeEventListener("keydown", onKey, true);
			scrollTarget?.removeEventListener("scroll", onScroll);
		};
	}, [scrollTarget]);

	// Unmount without an explicit close (session switch): keep the typed note.
	// Must not touch `settled`: this cleanup also runs on StrictMode's simulated
	// unmount, and a latched flag would turn every later close path into a no-op.
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			if (settled.current) return;
			const reconciled = reconcileDoc(docRef.current);
			useComposer.getState().updateAnnotation(storeKey, id, {
				comment: reconciled.text.trim() || undefined,
				images: reconciled.images.length ? reconciled.images : undefined,
				files: reconciled.files?.length ? reconciled.files : undefined,
			});
		};
	}, [storeKey, id]);

	return (
		<FloatingLayer anchor={anchor} placement="bottom-start" className={CARD_CLASS}>
			<div ref={popRef} data-testid="annotation-note-popover">
				<div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-40,var(--text-dim))]">
					<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[10px] leading-none tabular-nums text-[var(--accent-fg)]">
						{n}
					</span>
					<span className="whitespace-nowrap">{t("chat.annotation.sourceMessage")}</span>
				</div>
				<QuoteBlock text={annotation.text ?? ""} scrollWhenExpanded className="mt-1.5" />
				<div className="mt-2.5 rounded-xl border border-[var(--line,var(--border))] bg-[var(--bg)] p-1.5 transition-shadow focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[color-mix(in_oklab,var(--accent)_28%,transparent)]" {...imageInput.dropProps}>
				<AnnotationAttachmentStrip images={activeImages} files={activeFiles} onRemoveImage={(n) => setDocSynced(removeImage(docRef.current, n))} onRemoveFile={(n) => setDocSynced(removeFile(docRef.current, n))} className="px-1 pb-1.5" />
				<IdeaEditor
					ref={editorRef} doc={doc} autoFocus minHeight={48} maxHeight={160}
					placeholder={t("chat.annotation.notePlaceholder")}
					onChange={setDocSynced}
					onPaste={imageInput.onPaste}
					onKeyDown={(e) => {
						if (isComposing(e)) return;
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							e.stopPropagation();
							finish.current(true);
						}
					}}
					bgClass="bg-transparent" boxClass="border-transparent !px-1 !py-0.5" textClass="text-[12px] leading-relaxed"
				/></div>
				<div className="mt-1 text-[10px] leading-snug text-[var(--text-30,var(--text-dim))]">
					{t("chat.annotation.keyHint")}
				</div>
				<div className="mt-2 flex items-center justify-between gap-2">
					<div className="flex items-center gap-1">
					<AnnotationAddButton onClick={imageInput.pick} busy={imageInput.busy} />
					<button
						type="button"
						onClick={() => {
							settled.current = true;
							useComposer.getState().removeAnnotation(storeKey, id);
							onClose();
						}}
						className="inline-flex items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-[12px] text-[var(--text-60,var(--text-muted))] transition-colors hover:bg-[color-mix(in_oklab,var(--status-error)_14%,transparent)] hover:text-[var(--status-error)]"
					>
						<Trash2 size={12} />
						{t("common.delete")}
					</button>
					</div>
					<button
						type="button"
						aria-label={t("chatView.selection.confirmAnnotationAria")}
						title={t("chatView.selection.confirmAnnotationTitle")}
						onClick={() => finish.current(true)}
						className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--text)] px-3 py-1 text-[12px] font-medium text-[var(--bg-panel)] transition-opacity hover:opacity-85"
					>
						{t("chat.annotation.confirm")}
						<kbd className="font-sans text-[11px] opacity-60">↵</kbd>
					</button>
				</div>
			</div>
		</FloatingLayer>
	);
}

/** Read-only quote + note, shown while hovering a marker or its annotated text. */
export function AnnotationHoverCard({
	anchor,
	annotation,
	n,
}: {
	anchor: Anchor;
	annotation: Annotation;
	n: number;
}) {
	const { t } = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	return (
		<FloatingLayer
			anchor={anchor}
			layer="hovercard"
			placement="bottom-start"
			className={`${CARD_CLASS} pointer-events-none`}
		>
			<div data-testid="annotation-hover-card">
				<div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-40,var(--text-dim))]">
					<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[10px] leading-none tabular-nums text-[var(--accent-fg)]">
						{n}
					</span>
					<span className="whitespace-nowrap">{t("chat.annotation.sourceMessage")}</span>
				</div>
				<div className={`mt-1.5 border-l-2 border-[var(--text-30)] pl-2.5 ${QUOTE_CLASS}`}>{annotation.text}</div>
				<AnnotationAttachmentStrip images={annotation.images?.map((path, i) => ({ path, index: i + 1 }))} files={annotation.files?.map((path, i) => ({ path, index: i + 1 }))} className="mt-1.5 border-l-2 border-transparent pl-2.5" />
				{annotation.comment && (
					<div className="mt-1.5 whitespace-pre-wrap break-words border-l-2 border-transparent pl-2.5 text-[12px] text-[var(--text)]">
						{renderUserTextWithChips(annotation.comment, (n) => setPreviewIndex(n - 1))}
					</div>
				)}
				{previewIndex !== null && annotation.images?.[previewIndex] && <ImagePreviewModal images={annotation.images.map((path, i) => ({ path, marker: `#${i + 1}` }))} initialIndex={previewIndex} onClose={() => setPreviewIndex(null)} />}
			</div>
		</FloatingLayer>
	);
}
