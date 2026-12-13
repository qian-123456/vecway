import { openPath } from "@tauri-apps/plugin-opener";
import { errMsg } from "../../lib/dialogs";
import { toast } from "../../lib/toast";
import { getImageTokenPalette } from "../chat/imageTokens";
import clsx from "clsx";
import { Check, ChevronDown, ChevronUp, Paperclip, Pencil, Settings as SettingsIcon, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { FloatingLayer, LIGHTBOX_SELECTOR, MODAL_SELECTOR } from "../../components/FloatingLayer";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import type { AttachedIdeaItem, BacklogKind, IdeaDispatchPreset } from "../../lib/contracts";
import { getDispatchPresetLabel } from "./dispatchPresets";
import { claimEscape, isEscapeClaimed } from "../../lib/escapeClaim";
import { isComposing } from "../../lib/hooks";
import { useT } from "../../stores/language";
import { AttachmentThumb } from "../chat/ImageChips";
import { renderHighlightedText, type HighlightImageOpen } from "../chat/composerTextTokens";
import { IdeaEditor, type IdeaEditorHandle } from "./IdeaEditor";
import { AddImageButton, IdeaAttachmentStrip, useIdeaAttach } from "./IdeaImages";
import { CHIP, KIND_META } from "./ideaStyles";
import { ensureTokens, insertAttachments, reconcileDoc, splitTokens, type TokenDoc } from "./ideaTokens";
import {
	collectAttachedIdeaImages,
	remapIdeaTextTokensForDisplay,
	removeImagePathFromIdea,
} from "./attachedIdeaUtils";

function AttachedIdeaText({ text, item, image }: { text: string; item: AttachedIdeaItem; image: HighlightImageOpen }) {
	const { t } = useT();
	return splitTokens(text).map((segment, i) => {
		if (segment.kind !== "file") return <Fragment key={i}>{renderHighlightedText(segment.kind === "text" ? segment.value : segment.raw, image, false)}</Fragment>;
		const path = item.files?.[segment.index - 1];
		if (!path) return null;
		const hex = getImageTokenPalette(segment.index).hex;
		return <button key={i} type="button" title={t("backlog.clickToOpenFile", { path })}
			className="mx-0.5 inline-flex items-center gap-0.5 whitespace-nowrap rounded px-1 align-baseline text-[11px] font-medium hover:brightness-125"
			style={{ color: hex, backgroundColor: `${hex}22` }}
			onClick={() => { void openPath(path).catch((err: unknown) => toast.error(t("backlog.openFileFailed", { error: errMsg(err) }))); }}>
			<Paperclip className="h-3 w-3" />#{segment.index}
		</button>;
	});
}

const EMPTY_SLOT_MAP: ReadonlyMap<string, number> = new Map();

/** Compact round icon button matching IdeaRow.tsx. */
const ICON_BTN =
	"inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]";

/** Kind badge matching IdeaRow in the Ideas popup. */
function KindChip({ kind }: { kind: BacklogKind }) {
	const { t } = useT();
	const meta = KIND_META[kind];
	const KindIcon = meta.icon;
	return (
		<span className={clsx(CHIP, meta.tone, "whitespace-nowrap")}>
			<KindIcon className="h-3 w-3 shrink-0" />
			{t(meta.labelKey)}
		</span>
	);
}

function hasOpenOverlayAbove(root: HTMLElement | null): boolean {
	if (document.querySelector(LIGHTBOX_SELECTOR)) return true;
	const ownModal = root?.closest(MODAL_SELECTOR) ?? null;
	for (const el of document.querySelectorAll(MODAL_SELECTOR)) {
		if (el === ownModal || (root && el.contains(root))) continue;
		if (!ownModal || (ownModal.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
			return true;
		}
	}
	return false;
}

export interface AttachedIdeasDispatchPresetControl {
	presets: readonly IdeaDispatchPreset[];
	activeId: string | null;
	resolvedPreset: IdeaDispatchPreset;
	followGlobalLabel?: string;
	onSelectPreset: (presetId: string | null) => void;
	onOpenSettings: () => void;
}

export interface AttachedIdeasListProps {
	items: readonly AttachedIdeaItem[];
	title?: string;
	subtitle?: string;
	defaultVisibleCount?: number;
	removedNotice?: string | null;
	onUndoRemove?: () => void;
	onDismissUndo?: () => void;
	onUpdate: (id: string, next: AttachedIdeaItem) => void;
	onRemove: (id: string, index: number) => void;
	compact?: boolean;
	/** When true, parent (Composer) renders the unified thumbnail strip & ImagePreviewModal externally. */
	externalImages?: boolean;
	/** Unified 1-based slot map used to remap inline `🖼️ #N` tokens when `externalImages` is true. */
	imageSlotByPath?: ReadonlyMap<string, number>;
	/** Total unified image count (for clickable inline token validation when `externalImages` is true). */
	externalImageCount?: number;
	/** Opens parent's unified ImagePreviewModal at 0-based image index when an inline token is clicked. */
	onOpenExternalImage?: (index0Based: number) => void;
	/** Optional compact preset switcher + Settings gear icon rendered in the header. */
	dispatchPresetControl?: AttachedIdeasDispatchPresetControl;
}

interface PreviewState {
	images: string[];
	index: number;
}

function AttachedIdeaEditRow({
	item,
	index,
	onSave,
	onCancel,
}: {
	item: AttachedIdeaItem;
	index: number;
	onSave: (next: AttachedIdeaItem) => void;
	onCancel: () => void;
}) {
	const { t } = useT();
	const [doc, setDoc] = useState<TokenDoc>(() =>
		ensureTokens({ text: item.text, images: [...item.images], ...(item.files ? { files: [...item.files] } : {}) }),
	);
	const docRef = useRef<TokenDoc>(doc);
	const boxRef = useRef<HTMLDivElement>(null);
	const editorRef = useRef<IdeaEditorHandle>(null);

	const updateDoc = (next: TokenDoc) => {
		docRef.current = next;
		setDoc(next);
	};

	const attach = useIdeaAttach((added) => {
		const current = docRef.current;
		const caret = editorRef.current?.caret() ?? current.text.length;
		const inserted = insertAttachments(current, caret, added);
		editorRef.current?.placeCaret(inserted.caret);
		updateDoc(inserted.doc);
	});

	const cleaned = reconcileDoc(doc);
	const canSave = cleaned.text.trim().length > 0 || cleaned.images.length > 0 || (cleaned.files?.length ?? 0) > 0;

	const commitSave = () => {
		const latest = reconcileDoc(docRef.current);
		const text = latest.text.trim();
		if (!text && latest.images.length === 0 && !latest.files?.length) return;
		onSave({
			...item,
			text,
			images: latest.images,
			files: latest.files,
		});
	};

	return (
		<div ref={boxRef} data-owns-escape className="space-y-1.5">
			<div
				{...attach.dropProps}
				className={clsx(
					"rounded-lg",
					attach.dragging && "outline-dashed outline-1 outline-[var(--accent)]",
				)}
			>
				<IdeaAttachmentStrip doc={doc} onChange={updateDoc} />
				<IdeaEditor
					ref={editorRef}
					doc={doc}
					autoFocus
					rows={2}
					minHeight={54}
					maxHeight={140}
					placeholder={t("backlog.capturePlaceholder")}
					onChange={updateDoc}
					onPaste={attach.onPaste}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							if (isEscapeClaimed(e.nativeEvent) || isEscapeClaimed(e as unknown as Event)) return;
							if (hasOpenOverlayAbove(boxRef.current)) return;
							e.stopPropagation();
							claimEscape(e);
							onCancel();
							return;
						}
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							e.stopPropagation();
							if (!isComposing(e)) commitSave();
						}
					}}
					boxClass="rounded-lg border-[var(--accent)]"
				/>
			</div>


			<div className="flex items-center justify-between gap-2">
				<div className="flex items-center gap-1.5">
					<span className="shrink-0 whitespace-nowrap text-[11px] font-medium tabular-nums text-[var(--text-dim)]">
						{index}.
					</span>
					<KindChip kind={item.kind} />
					<AddImageButton
						onClick={attach.pick}
						className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
					/>

				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<button
						type="button"
						onClick={onCancel}
						className="whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
					>
						{t("backlog.cancelAttachedEdit")}
					</button>
					<button
						type="button"
						disabled={!canSave}
						onClick={commitSave}
						className="whitespace-nowrap rounded-md bg-[var(--accent)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-fg)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
					>
						{t("backlog.saveAttachedEdit")}
					</button>
				</div>
			</div>
		</div>
	);
}

/**
 * Quiet discrete list of attached backlog ideas/bugs for Composer and Automation drafts.
 * Reuses IdeaRow icon controls and Composer image tokens/thumbnail strips.
 */
export function AttachedIdeasList({
	items,
	title,
	subtitle,
	defaultVisibleCount,
	removedNotice,
	onUndoRemove,
	onDismissUndo,
	onUpdate,
	onRemove,
	compact = false,
	externalImages = false,
	imageSlotByPath,
	externalImageCount,
	onOpenExternalImage,
	dispatchPresetControl,
}: AttachedIdeasListProps) {
	const { t, locale } = useT();
	const [expanded, setExpanded] = useState(false);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [preview, setPreview] = useState<PreviewState | null>(null);
	const [presetMenuOpen, setPresetMenuOpen] = useState(false);
	const presetBtnRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (editingId && !items.some((item) => item.id === editingId)) {
			setEditingId(null);
		}
	}, [editingId, items]);

	const internalIndex = useMemo(
		() => (externalImages ? null : collectAttachedIdeaImages(items)),
		[externalImages, items],
	);

	if (items.length === 0 && !removedNotice) return null;

	const hasCap = defaultVisibleCount !== undefined && defaultVisibleCount > 0 && items.length > defaultVisibleCount;
	const visibleItems = hasCap && !expanded ? items.slice(0, defaultVisibleCount) : items;
	const activeSlotByPath = externalImages
		? (imageSlotByPath ?? EMPTY_SLOT_MAP)
		: (internalIndex?.slotByPath ?? EMPTY_SLOT_MAP);
	const activeImageCount = externalImages
		? (externalImageCount ?? 0)
		: (internalIndex?.allImages.length ?? 0);

	const openPreview = (images: string[], index: number) => {
		if (images.length === 0) return;
		const clamped = Math.max(0, Math.min(index, images.length - 1));
		setPreview({ images, index: clamped });
	};

	const handleRemoveUnifiedImage = (path: string) => {
		for (const item of items) {
			const updated = removeImagePathFromIdea(item, path);
			if (updated) onUpdate(updated.id, updated);
		}
	};
	const toggleExpanded = () => {
		if (expanded && hasCap && editingId) {
			const stillVisible = items.slice(0, defaultVisibleCount).some((i) => i.id === editingId);
			if (!stillVisible) setEditingId(null);
		}
		setExpanded((v) => !v);
	};

	return (
		<section className={clsx("min-w-0", compact ? "space-y-1" : "space-y-1.5")}>
			{items.length > 0 && (
				<div className="flex min-w-0 items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5">
						<span className="shrink-0 text-[11px] font-medium text-[var(--text-muted)]">
							{title ?? t("backlog.attachedIdeasTitle")}
						</span>
						<span className="shrink-0 text-[11px] tabular-nums text-[var(--text-dim)]">
							{items.length}
						</span>
						{subtitle && (
							<span className="min-w-0 truncate text-[11px] text-[var(--text-dim)]">
								{subtitle}
							</span>
						)}
					</div>
					{dispatchPresetControl && (
						<button
							ref={presetBtnRef}
							type="button"
							onClick={() => setPresetMenuOpen((v) => !v)}
							aria-haspopup="menu"
							aria-expanded={presetMenuOpen}
							title={t("backlog.dispatchPromptTitle")}
							className="inline-flex max-w-[280px] min-w-0 shrink items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
						>
							<span className="truncate">
								{dispatchPresetControl.followGlobalLabel && dispatchPresetControl.activeId == null
									? dispatchPresetControl.followGlobalLabel
									: getDispatchPresetLabel(dispatchPresetControl.resolvedPreset, locale)}
							</span>
							<ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
						</button>
					)}
				</div>
			)}

			{dispatchPresetControl && presetMenuOpen && presetBtnRef.current && (
				<FloatingLayer
					anchor={presetBtnRef.current}
					placement="top-end"
					offset={4}
					layer="popover"
					ignoreRefs={[presetBtnRef]}
					onDismiss={() => setPresetMenuOpen(false)}
					className="max-h-[60vh] w-[280px] max-w-[calc(100vw-1rem)] overflow-y-auto p-1.5 text-xs"
				>
					<div role="menu" aria-label={t("backlog.dispatchPromptTitle")}>
						<div className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.02em] text-neutral-500 whitespace-nowrap">
							<span>{t("backlog.dispatchPromptTitle")}</span>
							<button
								type="button"
								title={t("backlog.dispatchPromptManage")}
								aria-label={t("backlog.dispatchPromptManage")}
								onClick={() => {
									setPresetMenuOpen(false);
									dispatchPresetControl.onOpenSettings();
								}}
								className="inline-flex h-5 w-5 items-center justify-center rounded text-neutral-400/80 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
							>
								<SettingsIcon size={12} />
							</button>
						</div>
						{dispatchPresetControl.followGlobalLabel && (
							<button
								type="button"
								role="menuitemradio"
								aria-checked={dispatchPresetControl.activeId == null}
								onClick={() => {
									dispatchPresetControl.onSelectPreset(null);
									setPresetMenuOpen(false);
								}}
								className={clsx(
									"flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
									dispatchPresetControl.activeId == null
										? "bg-[var(--bg-hover)] font-medium text-[var(--text)]"
										: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text)]",
								)}
							>
								<span className="truncate">{dispatchPresetControl.followGlobalLabel}</span>
								{dispatchPresetControl.activeId == null && (
									<Check size={13} className="shrink-0 text-[var(--accent)]" />
								)}
							</button>
						)}
						{dispatchPresetControl.presets.map((preset) => {
							const selected = dispatchPresetControl.followGlobalLabel
								? dispatchPresetControl.activeId === preset.id
								: dispatchPresetControl.resolvedPreset.id === preset.id;
							const preview =
								preset.prefix.trim() ||
								preset.suffix.trim() ||
								t("backlog.dispatchPromptPlainHint");
							return (
								<button
									key={preset.id}
									type="button"
									role="menuitemradio"
									aria-checked={selected}
									onClick={() => {
										dispatchPresetControl.onSelectPreset(preset.id);
										setPresetMenuOpen(false);
									}}
									className={clsx(
										"flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
										selected
											? "bg-[var(--bg-hover)] font-medium text-[var(--text)]"
											: "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text)]",
									)}
								>
									<span className="min-w-0 flex-1">
										<span className="block truncate">{getDispatchPresetLabel(preset, locale)}</span>
										<span className="line-clamp-2 whitespace-normal break-words text-[10.5px] font-normal text-[var(--text-dim)]">
											{preview}
										</span>
									</span>
									{selected && (
										<Check size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
									)}
								</button>
							);
						})}
					</div>
				</FloatingLayer>
			)}

			{removedNotice && (
				<div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-hover)] px-2.5 py-1 text-[11px] text-[var(--text-muted)]">
					<div className="flex min-w-0 items-center gap-1.5">
						<span className="truncate">{removedNotice}</span>
						{onUndoRemove && (
							<>
								<span aria-hidden="true">·</span>
								<button
									type="button"
									onClick={onUndoRemove}
									className="shrink-0 font-medium text-[var(--accent)] hover:underline"
								>
									{t("backlog.undoRemoveAttached")}
								</button>
							</>
						)}
					</div>
					{onDismissUndo && (
						<button
							type="button"
							onClick={onDismissUndo}
							className={ICON_BTN}
							title={t("backlog.dismissUndoAttached")}
							aria-label={t("backlog.dismissUndoAttached")}
						>
							<X className="h-3 w-3" />
						</button>
					)}
				</div>
			)}

			{!externalImages && internalIndex && internalIndex.allImages.length > 0 && (
				<div className="flex max-h-[112px] flex-wrap items-center gap-1.5 overflow-y-auto">
					{internalIndex.allImages.map((path, imgIdx) => (
						<AttachmentThumb
							key={`${path}-${imgIdx}`}
							path={path}
							index={imgIdx + 1}
							showIndex
							variant="strip"
							onOpen={() => openPreview(internalIndex.allImages, imgIdx)}
							onRemove={() => handleRemoveUnifiedImage(path)}
						/>
					))}
				</div>
			)}

			{visibleItems.length > 0 && (
				<div className="divide-y divide-[var(--line)]">
					{visibleItems.map((item, index) => (
						<div key={item.id} className={clsx("min-w-0", compact ? "py-1.5" : "py-2")}>
							{editingId === item.id ? (
								<AttachedIdeaEditRow
									item={item}
									index={index + 1}
									onSave={(next) => {
										onUpdate(item.id, next);
										setEditingId(null);
									}}
									onCancel={() => setEditingId(null)}
								/>
							) : (
								<div className="flex items-start gap-2">
									<div className="min-w-0 flex-1">
										<div className="flex items-start gap-1.5">
											<span className="shrink-0 whitespace-nowrap text-[11px] font-medium leading-[19px] tabular-nums text-[var(--text-dim)]">
												{index + 1}.
											</span>
											<KindChip kind={item.kind} />
											<div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] leading-[19px] text-[var(--text)]">
												{<AttachedIdeaText
													text={remapIdeaTextTokensForDisplay(item, activeSlotByPath)}
													item={item}
													image={{
														onOpen: (n) =>
															externalImages
																? onOpenExternalImage?.(n - 1)
																: openPreview(internalIndex?.allImages ?? [], n - 1),
														label: t("chat.clickToZoom"),
														count: activeImageCount,
													}}
												/>}
											</div>
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-0.5">
										<button
											type="button"
											onClick={() => setEditingId(item.id)}
											className={ICON_BTN}
											title={t("common.edit")}
											aria-label={t("common.edit")}
										>
											<Pencil className="h-3.5 w-3.5" />
										</button>
										<button
											type="button"
											onClick={() => onRemove(item.id, index)}
											className={ICON_BTN}
											title={t("backlog.removeAttachedIdea")}
											aria-label={t("backlog.removeAttachedIdea")}
										>
											<X className="h-3.5 w-3.5" />
										</button>
									</div>
								</div>
							)}
						</div>
					))}
				</div>
			)}
			{hasCap && (
				<div className={clsx("border-t border-[var(--line)]", compact ? "pt-1" : "pt-1.5")}>
					<button
						type="button"
						onClick={toggleExpanded}
						aria-expanded={expanded}
						className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text)]"
					>
						{expanded
							? t("backlog.collapseAttached")
							: t("backlog.expandAllAttached", { count: items.length })}
						{expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
					</button>
				</div>
			)}

			{!externalImages && preview && (
				<ImagePreviewModal
					images={preview.images.map((path, i) => ({
						path,
						marker: t("backlog.imageMarker", { index: i + 1 }),
					}))}
					initialIndex={preview.index}
					onClose={() => setPreview(null)}
				/>
			)}
		</section>
	);
}
