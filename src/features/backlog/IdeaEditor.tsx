import { openPath } from "@tauri-apps/plugin-opener";
import { errMsg } from "../../lib/dialogs";
import { toast } from "../../lib/toast";
import { ChevronDown, Paperclip } from "lucide-react";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { exceedsLines, useLineClampOverflow } from "../../lib/useLineClamp";
import { COMPOSER_TEXT_METRICS_STYLE } from "../chat/composerTextTokens";
import { adjacentAttachmentToken, getImageTokenPalette } from "../chat/imageTokens";
import { imageTokenRegex, splitTokens, storedToDoc, type TokenDoc } from "./ideaTokens";
import { claimEscape } from "../../lib/escapeClaim";
import { isComposing } from "../../lib/hooks";
import { useT, tNow } from "../../stores/language";
export interface IdeaEditorHandle {
	/** Current caret offset in the text (end of text when unfocused). */
	caret(): number;
	focus(): void;
	/** Focus and place the caret at `pos` once the next doc update has rendered. */
	placeCaret(pos: number): void;
}

const previewImages = (images: string[]) =>
	images.map((path, i) => ({ path, marker: tNow("backlog.imageMarker", { index: i + 1 }) }));

interface ImageMark {
	index: number;
	isFile?: boolean;
	left: number;
	top: number;
	width: number;
	height: number;
}

const MARK_EPSILON = 0.05;

function sameImageMarks(a: readonly ImageMark[], b: readonly ImageMark[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (
			a[i].index !== b[i].index ||
			Boolean(a[i].isFile) !== Boolean(b[i].isFile) ||
			Math.abs(a[i].left - b[i].left) > MARK_EPSILON ||
			Math.abs(a[i].top - b[i].top) > MARK_EPSILON ||
			Math.abs(a[i].width - b[i].width) > MARK_EPSILON ||
			Math.abs(a[i].height - b[i].height) > MARK_EPSILON
		) {
			return false;
		}
	}
	return true;
}

/**
 * Auto-growing native textarea. A single plain-text mirror measures image ranges;
 * only per-range decorations (a clipped `#N` glyph tint + matching underline) are
 * painted. The native control always draws the text, selection, caret and IME
 * preedit at its own wrap positions.
 */
export const IdeaEditor = forwardRef<
	IdeaEditorHandle,
	{
		doc: TokenDoc;
		onChange: (doc: TokenDoc) => void;
		placeholder?: string;
		ariaLabel?: string;
		autoFocus?: boolean;
		minHeight: number;
		maxHeight: number;
		rows?: number;
		onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
		onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
		onBlur?: (e: React.FocusEvent<HTMLTextAreaElement>) => void;
		onFocus?: () => void;
		/** Applied to both layers so glyph metrics and wrapping stay identical. */
		boxClass?: string;
		/** Font size / line height for the control and its layout mirror (default 12px / 20px). */
		textClass?: string;
		/** Textarea background (default `bg-[var(--bg)]`). */
		bgClass?: string;
	}
>(function IdeaEditor(
	{ doc, onChange, placeholder, ariaLabel, autoFocus, minHeight, maxHeight, rows = 1, onKeyDown, onPaste, onBlur, onFocus, boxClass = "", textClass = "text-xs leading-5", bgClass = "bg-[var(--bg)]" },
	ref,
) {
	const { t } = useT();
	const taRef = useRef<HTMLTextAreaElement>(null);
	const mirrorRef = useRef<HTMLDivElement>(null);
	const marksRef = useRef<HTMLDivElement>(null);
	const pendingCaret = useRef<number | null>(null);
	const initialText = useRef(doc.text);
	const publishedText = useRef(doc.text);
	const composing = useRef(false);
	const [preedit, setPreedit] = useState<string | null>(null);
	const [scrollTop, setScrollTop] = useState(0);
	const [preview, setPreview] = useState<number | null>(null);
	const [marks, setMarks] = useState<ImageMark[]>([]);
	const [tints, setTints] = useState<ImageMark[]>([]);
	const text = preedit ?? doc.text;

	const syncText = (textarea: HTMLTextAreaElement) => {
		if (textarea.value === publishedText.current) return;
		publishedText.current = textarea.value;
		onChange({ text: textarea.value, images: doc.images, ...(doc.files ? { files: doc.files } : {}) });
	};
	const endComposition = (textarea: HTMLTextAreaElement) => {
		composing.current = false;
		syncText(textarea);
		setPreedit(null);
	};

	const markAt = (e: MouseEvent<HTMLTextAreaElement>): HTMLElement | undefined => {
		if (e.currentTarget.selectionStart !== e.currentTarget.selectionEnd) return;
		for (const child of marksRef.current?.children ?? []) {
			const rect = child.getBoundingClientRect();
			if (e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY < rect.bottom) {
				return child as HTMLElement;
			}
		}
	};

	useImperativeHandle(
		ref,
		() => ({
			focus: () => taRef.current?.focus(),
			caret: () => taRef.current?.selectionStart ?? doc.text.length,
			placeCaret: (pos) => {
				pendingCaret.current = pos;
			},
		}),
		[doc.text.length],
	);

	useLayoutEffect(() => {
		const ta = taRef.current;
		if (!ta || composing.current) return;
		// Only external edits write into the control. Echoing a native edit back into
		// .value can reset the undo stack and the caret's affinity at a soft wrap.
		if (ta.value !== doc.text) ta.value = doc.text;
		publishedText.current = doc.text;
		if (pendingCaret.current !== null) {
			const pos = Math.min(pendingCaret.current, ta.value.length);
			pendingCaret.current = null;
			ta.focus();
			ta.setSelectionRange(pos, pos);
		}
	}, [doc.text]);

	const hasAttachments = doc.images.length > 0 || (doc.files?.length ?? 0) > 0;
	const measureMarksRef = useRef<() => void>(() => {});
	measureMarksRef.current = () => {
		const mirror = mirrorRef.current;
		const node = mirror?.firstChild;
		if (!mirror || !node || !hasAttachments) {
			setMarks((previous) => (previous.length > 0 ? [] : previous));
			setTints((previous) => (previous.length > 0 ? [] : previous));
			return;
		}
		const matches = [...text.matchAll(/(🖼️|📎)\s*#(\d+)/gu)].filter((match) => (match[1] === "📎" ? doc.files : doc.images)?.[Number(match[2]) - 1]);
		if (matches.length === 0) {
			setMarks((previous) => (previous.length > 0 ? [] : previous));
			setTints((previous) => (previous.length > 0 ? [] : previous));
			return;
		}
		const range = document.createRange();
		if (typeof range.getClientRects !== "function") return;
		const { left, top, width } = mirror.getBoundingClientRect();
		// Range rectangles are in viewport pixels, while styles below use local CSS pixels.
		const scale = width / parseFloat(getComputedStyle(mirror).width) || 1;
		const nextMarks: ImageMark[] = [];
		const nextTints: ImageMark[] = [];
		const collectRects = (index: number, start: number, end: number, out: ImageMark[], isFile: boolean) => {
			range.setStart(node, start);
			range.setEnd(node, end);
			for (const rect of range.getClientRects()) {
				if (rect.width > 0 && rect.height > 0) {
					out.push({
						index,
						isFile,
						left: (rect.left - left) / scale,
						top: (rect.top - top) / scale,
						width: rect.width / scale,
						height: rect.height / scale,
					});
				}
			}
		};
		for (const match of matches) {
			const index = Number(match[2]);
			const start = match.index;
			const end = start + match[0].length;
			collectRects(index, start, end, nextMarks, match[1] === "📎");
			// The suffix is always `#` followed by the captured digits. Leave the emoji in its native colors.
			collectRects(index, end - match[2].length - 1, end, nextTints, match[1] === "📎");
		}
		setMarks((previous) => (sameImageMarks(previous, nextMarks) ? previous : nextMarks));
		setTints((previous) => (sameImageMarks(previous, nextTints) ? previous : nextTints));
		const nextScrollTop = taRef.current?.scrollTop ?? 0;
		setScrollTop((previous) => (previous === nextScrollTop ? previous : nextScrollTop));
	};

	useLayoutEffect(() => {
		measureMarksRef.current();
	}, [text, doc.images, doc.files, textClass, boxClass, hasAttachments]);

	// Keep ResizeObserver stable across keystrokes and IME preedit updates.
	useEffect(() => {
		if (!hasAttachments) return;
		const mirror = mirrorRef.current;
		if (!mirror) return;
		const observer = new ResizeObserver(() => {
			measureMarksRef.current();
		});
		observer.observe(mirror);
		return () => observer.disconnect();
	}, [hasAttachments]);

	const base = `w-full whitespace-pre-wrap break-words border px-2.5 py-1.5 font-sans ${textClass} ${boxClass}`;
	const slots = preview === null ? null : new Set([...text.matchAll(imageTokenRegex())].map(([, index]) => Number(index)));
	const gallery = slots ? previewImages(doc.images).filter((_, i) => slots.has(i + 1)) : [];
	const activePreview = preview === null ? -1 : gallery.findIndex((image) => image.path === doc.images[preview]);

	return (
		<div className="relative">
			<div ref={mirrorRef} aria-hidden data-idea-editor-layout className={`${base} invisible overflow-hidden`} style={{ ...COMPOSER_TEXT_METRICS_STYLE, minHeight, maxHeight }}>
				{text.endsWith("\n") ? `${text}\u200b` : text}
			</div>
			<textarea
				ref={taRef}
				defaultValue={initialText.current}
				autoFocus={autoFocus}
				spellCheck={false}
				rows={rows}
				placeholder={placeholder}
				aria-label={ariaLabel}
				onChange={(e) => {
					if (composing.current) setPreedit(e.currentTarget.value);
					else syncText(e.currentTarget);
				}}
				onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
				onKeyDown={(e) => {
					// IME owns candidate confirmation, cancellation and deletion; do not let
					// token shortcuts or the caller's Enter/Escape handlers consume them.
					if (composing.current || isComposing(e)) return;
					if (e.key === "Escape" && preview !== null) {
						e.stopPropagation();
						claimEscape(e);
						setPreview(null);
						taRef.current?.focus();
						return;
					}
					const ta = e.currentTarget;
					if ((e.key === "Backspace" || e.key === "Delete") && !e.shiftKey && !e.metaKey && !e.altKey && !e.ctrlKey && ta.selectionStart === ta.selectionEnd) {
						const token = adjacentAttachmentToken(ta.value, ta.selectionStart, e.key);
						if (token) {
							// Let the native deletion replace this selection and create the undo entry.
							ta.setSelectionRange(token.start, token.end);
						}
					}
					onKeyDown?.(e);
				}}
				onPaste={onPaste}
				onCompositionStart={() => { composing.current = true; }}
				onCompositionEnd={(e) => endComposition(e.currentTarget)}
				onBlur={(e) => {
					endComposition(e.currentTarget);
					onBlur?.(e);
				}}
				onMouseMove={(e) => {
					const mark = e.buttons === 0 ? markAt(e) : undefined;
					e.currentTarget.title = mark?.title ?? "";
					e.currentTarget.style.cursor = mark ? "pointer" : "";
				}}
				onMouseLeave={(e) => {
					e.currentTarget.title = "";
					e.currentTarget.style.cursor = "";
				}}
				onClick={(e) => {
					if (e.detail !== 1 || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || composing.current) return;
					const mark = markAt(e);
					const index = mark?.dataset.imageIndex;
					if (index === undefined) return;
					if (mark?.dataset.file === "true") {
						const path = doc.files?.[Number(index) - 1];
						if (path) void openPath(path).catch((err: unknown) => toast.error(t("backlog.openFileFailed", { error: errMsg(err) })));
					} else setPreview(Number(index) - 1);
				}}
				onFocus={onFocus}
				className={`${base} absolute inset-0 block resize-none overflow-auto ${bgClass} text-[var(--text)] caret-[var(--text)] placeholder:text-[var(--text-30,var(--text-dim))] [scrollbar-width:none] focus:outline-none [&::-webkit-scrollbar]:hidden`}
				style={{ ...COMPOSER_TEXT_METRICS_STYLE, minHeight, height: minHeight === maxHeight ? minHeight : "100%" }}
			/>
			{/* Blend only the number ink against the native control. Clip the layer inside the textarea border when scrolling. */}
			{tints.length > 0 && (
				<div aria-hidden className="pointer-events-none absolute inset-0 mix-blend-lighten [clip-path:inset(1px)] dark:mix-blend-darken">
					{tints.map(({ index, isFile: _isFile, top, ...rect }, i) => (
						<span
							key={i}
							className="absolute bg-[color-mix(in_srgb,var(--idea-mark-color)_88%,black)] dark:bg-[color:var(--idea-mark-color)]"
							style={{ ...rect, top: top - scrollTop, "--idea-mark-color": getImageTokenPalette(index).hex } as CSSProperties}
						/>
					))}
				</div>
			)}
			<div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
				<div ref={marksRef} style={{ transform: `translateY(${-scrollTop}px)` }}>
					{marks.map(({ index, isFile, ...rect }, i) => {
						const path = (isFile ? doc.files : doc.images)?.[index - 1];
						if (!path) return null;
						const hex = getImageTokenPalette(index).hex;
						return (
							<span
								key={i}
								data-image-index={index}
								data-file={isFile}
								className="absolute border-b-2 border-[color-mix(in_srgb,var(--idea-mark-color)_88%,black)] dark:border-[color:var(--idea-mark-color)]"
								style={{ ...rect, "--idea-mark-color": hex } as CSSProperties}
								title={t(isFile ? "backlog.clickToOpenFile" : "backlog.clickToPreview", { path })}
							/>
						);
					})}
				</div>
			</div>
			{activePreview >= 0 && (
				<ImagePreviewModal
					images={gallery}
					initialIndex={activePreview}
					onClose={() => {
						setPreview(null);
						taRef.current?.focus();
					}}
				/>
			)}
		</div>
	);
});

/** `text` cut to at most `n` characters, never inside an image token. */
function cutText(text: string, n: number): string {
	let acc = 0;
	let out = "";
	for (const s of splitTokens(text)) {
		const raw = s.kind === "text" ? s.value : s.raw;
		if (acc + raw.length > n) return s.kind === "text" ? out + raw.slice(0, n - acc) : out;
		out += raw;
		acc += raw.length;
	}
	return out;
}

/** Read-only rendering of stored idea text: image tags become coloured paperclip chips. */
export function IdeaTextView({
	stored,
	refImages,
	className = "",
	expanded: expandedProp,
	onToggle,
	onOverflowChange,
}: {
	stored: string;
	refImages: readonly string[];
	className?: string;
	/** Controlled expansion: when given, the built-in 展开 button is hidden and the parent renders its own. */
	expanded?: boolean;
	/**
	 * With `expanded`: collapsed overflowing text is cut so "…" plus a chevron button end the
	 * last line right after the visible text; expanded text ends with the chevron too.
	 */
	onToggle?: () => void;
	/** Reports whether the text exceeds the 3-line clamp. */
	onOverflowChange?: (overflowing: boolean) => void;
}) {
	const { t } = useT();
	const doc = useMemo(() => storedToDoc(stored, refImages), [stored, refImages]);
	const [preview, setPreview] = useState<number | null>(null);
	const [localExpanded, setLocalExpanded] = useState(false);
	const controlled = expandedProp !== undefined;
	const expanded = controlled ? expandedProp : localExpanded;
	const inline = controlled && onToggle !== undefined;
	const wrapRef = useRef<HTMLDivElement>(null);
	const pRef = useRef<HTMLParagraphElement>(null);
	const probeRef = useRef<HTMLParagraphElement>(null);
	const visRef = useRef<HTMLParagraphElement>(null);
	const [width, setWidth] = useState(0);
	const [cut, setCut] = useState<number | null>(null);
	// Measured unclamped and re-measured on resize; a block that fits is never clamped, so no
	// ellipsis appears without hidden text behind it.
	const overflowing = useLineClampOverflow(pRef, "line-clamp-3", 3, [doc.text]);
	const truncate = inline && overflowing && !expanded;
	useEffect(() => {
		onOverflowChange?.(overflowing);
	}, [overflowing, onOverflowChange]);
	useLayoutEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const ro = new ResizeObserver(() => setWidth(Math.round(el.clientWidth)));
		ro.observe(el);
		setWidth(Math.round(el.clientWidth));
		return () => ro.disconnect();
	}, []);
	// Largest prefix whose "…" + chevron slot still fits in 3 lines (probe mirrors the visible <p>).
	// biome-ignore lint/correctness/useExhaustiveDependencies: width retriggers on resize
	useLayoutEffect(() => {
		const probe = probeRef.current;
		if (!truncate || !probe) {
			setCut(null);
			return;
		}
		const lh = Number.parseFloat(getComputedStyle(probe).lineHeight) || 20;
		const fits = (n: number) => {
			probe.textContent = `${cutText(doc.text, n).trimEnd()}…\u2003\u2002`;
			return !exceedsLines(probe.scrollHeight, lh, 3);
		};
		let lo = 0;
		let hi = doc.text.length;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			if (fits(mid)) lo = mid;
			else hi = mid - 1;
		}
		setCut(lo);
	}, [truncate, doc.text, width]);
	// Chips are wider than the probe's raw token text: shrink until the real render fits.
	useLayoutEffect(() => {
		const vis = visRef.current;
		if (!truncate || cut === null || cut === 0 || !vis) return;
		const lh = Number.parseFloat(getComputedStyle(vis).lineHeight) || 20;
		if (exceedsLines(vis.scrollHeight, lh, 3)) setCut(cut - 1);
	}, [truncate, cut]);
	const toggle = (
		<button
			type="button"
			onClick={onToggle}
			className="ml-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full align-middle text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
			title={expanded ? t("common.collapse") : t("backlog.expandAll")}
			aria-label={expanded ? t("common.collapse") : t("backlog.expandAll")}
		>
			<ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`} />
		</button>
	);
	const renderSegments = (text: string) =>
		splitTokens(text).map((s, i) => {
			if (s.kind === "text") return <span key={`t${i}-${s.value.length}`}>{s.value}</span>;
			const path = (s.kind === "file" ? doc.files : doc.images)?.[s.index - 1];
			if (!path) return null;
			const hex = getImageTokenPalette(s.index).hex;
			return (
				<button
					key={`i${i}-${s.index}`}
					type="button"
					onClick={() => {
						if (s.kind === "file") void openPath(path).catch((err: unknown) => toast.error(t("backlog.openFileFailed", { error: errMsg(err) })));
						else setPreview(s.index - 1);
					}}
					title={t(s.kind === "file" ? "backlog.clickToOpenFile" : "backlog.clickToPreview", { path })}
					className="mx-0.5 inline-flex items-center gap-0.5 rounded px-1 align-baseline text-[11px] font-medium hover:brightness-125"
					style={{ color: hex, backgroundColor: `${hex}22` }}
				>
					<Paperclip className="h-3 w-3" />#{s.index}
				</button>
			);
		});
	const base = "whitespace-pre-wrap break-words";
	return (
		<div ref={wrapRef} className="relative">
			{/* Full text: the visible block, or (while truncated) an invisible natural-height measurer. */}
			<p
				ref={pRef}
				className={`${base} ${
					truncate
						? "pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden"
						: !expanded && overflowing && !inline
							? "line-clamp-3"
							: ""
				} ${className}`}
				aria-hidden={truncate || undefined}
			>
				{renderSegments(doc.text)}
				{inline && overflowing && expanded ? toggle : null}
			</p>
			{inline && (
				<p
					ref={probeRef}
					aria-hidden
					className={`${base} pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden ${className}`}
				/>
			)}
			{truncate && cut !== null && (
				<p ref={visRef} className={`${base} ${className}`}>
					{renderSegments(cutText(doc.text, cut).trimEnd())}…{toggle}
				</p>
			)}
			{overflowing && !controlled && (
				<button
					type="button"
					onClick={() => setLocalExpanded((v) => !v)}
					className="mt-0.5 text-[10px] text-sky-400 hover:underline"
				>
					{expanded ? t("common.collapse") : t("backlog.expandAll")}
				</button>
			)}
			{preview !== null && (
				<ImagePreviewModal images={previewImages(doc.images)} initialIndex={preview} onClose={() => setPreview(null)} />
			)}
		</div>
	);
}
