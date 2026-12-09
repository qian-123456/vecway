/** Image attach controls shared by the annotation comment inputs: paste handler,
 * file-picker button and the removable thumbnail strip. */

import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Image as ImageIcon, ImageOff, Plus, X } from "lucide-react";
import { type ClipboardEvent, type DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { errMsg } from "../../lib/dialogs";
import * as ipc from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { imageFileToBase64 } from "../sidechat/sideChatAttachments";
import { tNow, useT } from "../../stores/language";

import { FileChip } from "./ImageChips";
import { getImageTokenPalette } from "./imageTokens";
/** Formats the canonical image converter accepts (bmp/avif/heic are rejected there). */
const SUPPORTED_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"];
const SUPPORTED_PATH_RE = new RegExp(`\\.(?:${SUPPORTED_EXTENSIONS.join("|")})$`, "iu");

/** Settle every job: keep the paths that worked, report the first failure (no silent fallback to the source path). */
async function settleAll(jobs: Promise<string>[]): Promise<string[]> {
	const results = await Promise.allSettled(jobs);
	const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
	if (failed) toast.error(tNow("chat.annotation.imageFailed", { error: errMsg(failed.reason) }));
	return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

/** Concurrent additions belong to the current draft generation; invalidation drops late results. */
export function useAnnotationAttachments(
	onAdd: (added: { images: string[]; files: string[] }) => void,
	onIdle?: () => void,
) {
	const [pending, setPending] = useState(0);
	const pendingRef = useRef(0);
	const genRef = useRef(0);
	const addRef = useRef(onAdd);
	addRef.current = onAdd;
	const [dragging, setDragging] = useState(false);
	const dragDepth = useRef(0);
	const onIdleRef = useRef(onIdle);
	onIdleRef.current = onIdle;


	const run = useCallback(
		async (work: () => Promise<{ images: string[]; files: string[] }>) => {
			const gen = genRef.current;
			pendingRef.current += 1;
			setPending(pendingRef.current);
			try {
				const added = await work();
				// Discarded/replaced draft: the result belongs to nobody.
				if (gen === genRef.current && (added.images.length || added.files.length)) addRef.current(added);
			} catch (err) {
				if (gen === genRef.current) {
					toast.error(tNow("chat.annotation.imageFailed", { error: errMsg(err) }));
				}
			} finally {
				// An invalidated run was already written off by invalidate(); never double-count it.
				if (gen === genRef.current) {
					pendingRef.current -= 1;
					setPending(pendingRef.current);
					if (pendingRef.current === 0) onIdleRef.current?.();
				}
			}
		},
		[],
	);

	const invalidate = useCallback(() => {
		genRef.current += 1;
		pendingRef.current = 0;
		setPending(0);
		dragDepth.current = 0;
		setDragging(false);
	}, []);

	const importPaths = async (paths: string[]) => ({
		images: await settleAll(paths.filter((p) => SUPPORTED_PATH_RE.test(p)).map((p) => ipc.importImageFile(p))),
		files: paths.filter((p) => !SUPPORTED_PATH_RE.test(p)),
	});

	const onPaste = useCallback(
		(e: ClipboardEvent<HTMLElement>) => {
			const data = e.clipboardData;
			if (!data) return;
			const imageFiles: File[] = [];
			let hasNonImageFile = false;
			for (const item of Array.from(data.items ?? [])) {
				if (item.kind !== "file") continue;
				const f = item.getAsFile();
				if (f?.type.startsWith("image/")) imageFiles.push(f);
				else hasNonImageFile = true;
			}
			if (imageFiles.length === 0 && !hasNonImageFile && data.files?.length) {
				for (const f of Array.from(data.files)) {
					if (f.type.startsWith("image/")) imageFiles.push(f);
					else hasNonImageFile = true;
				}
			}
			const hasFiles = data.types.includes("Files");
			if (imageFiles.length === 0 && !hasFiles) return; // plain text paste
			// Suppress before any await so a filename never lands in the comment.
			e.preventDefault();
			// Pure screenshot / direct image clipboard data has image File items without
			// Finder's text/plain filename list or non-image files: skip the osascript
			// clipboardFilePaths() roundtrip (~150-400ms stall).
			const needsNativePaths =
				hasFiles &&
				(imageFiles.length === 0 || hasNonImageFile || data.types.includes("text/plain"));
			void run(async () => {
				if (needsNativePaths) {
					const native = await ipc.clipboardFilePaths().catch(() => [] as string[]);
					if (native.length > 0) return importPaths(native);
				}
				return {
					images: await settleAll(
						imageFiles.map(async (f) => ipc.saveClipboardImage(await imageFileToBase64(f))),
					),
					files: [],
				};
			});
		},
		[run],
	);

	const pick = useCallback(() => {
		void run(async () => {
			const selected = await openDialog({
				multiple: true,
				directory: false,
				title: tNow("chat.annotation.pickAttachmentTitle"),
			});
			const list = Array.isArray(selected) ? selected : selected ? [selected] : [];
			return importPaths(list);
		});
	}, [run]);

	const hasDropImages = (e: DragEvent<HTMLElement>) => Array.from(e.dataTransfer.items).some((item) => item.kind === "file" && item.type.startsWith("image/"));
	const dropProps = {
		onDragEnter: (e: DragEvent<HTMLElement>) => {
			if (!hasDropImages(e)) return;
			e.preventDefault();
			dragDepth.current += 1;
			setDragging(true);
		},
		onDragOver: (e: DragEvent<HTMLElement>) => {
			if (!hasDropImages(e)) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = "copy";
		},
		onDragLeave: () => {
			dragDepth.current = Math.max(0, dragDepth.current - 1);
			if (!dragDepth.current) setDragging(false);
		},
		onDrop: (e: DragEvent<HTMLElement>) => {
			const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
			dragDepth.current = 0;
			setDragging(false);
			if (!files.length) return;
			e.preventDefault();
			void run(async () => ({ images: await settleAll(files.map(async (f) => ipc.saveClipboardImage(await imageFileToBase64(f)))), files: [] }));
		},
	};
	return { busy: pending > 0, pendingRef, invalidate, onPaste, pick, dragging, dropProps };
}

/** The shared add control keeps editor focus during attachment operations. */
export function AnnotationAddButton({ onClick, busy }: { onClick: () => void; busy?: boolean }) {
	const { t } = useT();
	return (
		<button
			type="button"
			aria-label={t("chat.annotation.addAttachment")}
			title={t("chat.annotation.addAttachmentTitle")}
			// Overlapping additions are supported; the button stays usable while one is pending.
			aria-busy={busy || undefined}
			onClick={onClick}
			className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-40)] transition-colors hover:bg-[var(--ghost-hover)] hover:text-[var(--text)] aria-busy:opacity-50"
			// Keep focus in the comment input (its blur may save/close the editor).
			onMouseDown={(e) => e.preventDefault()}
		>
			<Plus size={15} />
		</button>
	);
}

const THUMB_MAX_DIM = 96;
const THUMB_CACHE_LIMIT = 200;
const thumbSrcCache = new Map<string, string>();

function cacheThumbSrc(path: string, src: string): void {
	if (thumbSrcCache.size >= THUMB_CACHE_LIMIT) {
		const oldest = thumbSrcCache.keys().next().value;
		if (oldest !== undefined) thumbSrcCache.delete(oldest);
	}
	thumbSrcCache.set(path, src);
}

function resolveThumbnailApi(): ((path: string, maxDim?: number) => Promise<string>) | null {
	try {
		return typeof ipc.getImageThumbnail === "function" ? ipc.getImageThumbnail : null;
	} catch {
		return null;
	}
}

function AnnotationThumbTile({
	path,
	index,
	alt,
	removeLabel,
	cannotPreviewTitle,
	onOpen,
	onRemove,
}: {
	path: string;
	index: number;
	alt: string;
	removeLabel: string;
	cannotPreviewTitle: string;
	onOpen: () => void;
	onRemove?: () => void;
}) {
	const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
	const [imgSrc, setImgSrc] = useState<string | null>(() => {
		const cached = thumbSrcCache.get(path);
		if (cached) return cached;
		return resolveThumbnailApi() ? null : convertFileSrc(path);
	});
	useEffect(() => {
		setStatus("loading");
		const cached = thumbSrcCache.get(path);
		if (cached) {
			setImgSrc(cached);
			return;
		}
		const getThumb = resolveThumbnailApi();
		if (!getThumb) {
			setImgSrc(convertFileSrc(path));
			return;
		}
		let cancelled = false;
		setImgSrc(null);
		getThumb(path, THUMB_MAX_DIM)
			.then((thumbPath) => {
				if (cancelled) return;
				const src = convertFileSrc(thumbPath);
				cacheThumbSrc(path, src);
				setImgSrc(src);
			})
			.catch(() => {
				if (!cancelled) setImgSrc(convertFileSrc(path));
			});
		return () => {
			cancelled = true;
		};
	}, [path]);

	return (
		<div
			className="group/thumb relative h-10 w-10 shrink-0 overflow-hidden rounded-md border border-[var(--line,var(--border))] bg-[var(--well-bg)]"
			title={status === "error" ? cannotPreviewTitle : path}
		>
			<button
				type="button"
				onMouseDown={(e) => e.preventDefault()}
				onClick={(e) => {
					e.stopPropagation();
					onOpen();
				}}
				aria-label={alt}
				className="relative flex h-full w-full cursor-pointer items-center justify-center focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
			>
				{status === "error" ? (
					<ImageOff size={14} className="text-[var(--text-40)]" aria-hidden="true" />
				) : (
					<>
						{status === "loading" && (
							<ImageIcon size={14} className="absolute text-[var(--text-30)]" aria-hidden="true" />
						)}
						{imgSrc && (
							<img
								src={imgSrc}
								alt={alt}
								loading="lazy"
								decoding="async"
								onLoad={() => setStatus("loaded")}
								onError={() => setStatus("error")}
								className={`h-full w-full object-cover transition-opacity duration-150 ${status === "loaded" ? "opacity-100" : "opacity-0"}`}
								draggable={false}
							/>
						)}
					</>
				)}
				<div className="pointer-events-none absolute inset-0 bg-white/10 opacity-0 transition-opacity duration-150 group-hover/thumb:opacity-100" />
			</button>
			<span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-[var(--bg-panel)] px-0.5 text-[9px] font-semibold leading-3" style={{ color: getImageTokenPalette(index).hex }}>#{index}</span>
			{onRemove && (
				<button
					type="button"
					aria-label={removeLabel}
					title={removeLabel}
					// Keep focus in the comment input (blur would otherwise save/close).
					onMouseDown={(e) => e.preventDefault()}
					onClick={(e) => {
						e.stopPropagation();
						onRemove();
					}}
					className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white opacity-0 transition-opacity group-hover/thumb:opacity-100 group-focus-within/thumb:opacity-100 hover:bg-black/80"
				>
					<X size={10} />
				</button>
			)}
		</div>
	);
}

/** Shared top strip; indices always refer to the inline tokens, not the filtered gallery. */
export function AnnotationAttachmentStrip({
	images = [], files = [], onRemoveImage, onRemoveFile, className = "",
}: {
	images?: readonly { path: string; index: number }[];
	files?: readonly { path: string; index: number }[];
	onRemoveImage?: (index: number) => void;
	onRemoveFile?: (index: number) => void;
	className?: string;
}) {
	const { t } = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	if (!images.length && !files.length) return null;
	return (
		<>
			<div className={`flex gap-1.5 overflow-x-auto ${className}`}>
				{images.map(({ path: p, index }, i) => (
					<AnnotationThumbTile
						key={`${index}:${p}`}
						path={p}
						index={index}
						alt={t("chat.annotation.imageAlt")}
						removeLabel={t("chat.annotation.removeImage")}
						cannotPreviewTitle={t("chat.cannotPreview", { path: p })}
						onOpen={() => setPreviewIndex(i)}
						onRemove={onRemoveImage ? () => onRemoveImage(index) : undefined}
					/>
				))}
				{files.map((f) => <div key={`${f.index}:${f.path}`} onMouseDown={(e) => e.preventDefault()}><FileChip path={f.path} index={f.index} variant="inline" onRemove={onRemoveFile ? () => onRemoveFile(f.index) : undefined} /></div>)}
			</div>
			{previewIndex !== null && (
				<ImagePreviewModal
					images={images.map(({ path, index }) => ({
						path,
						marker: t("chat.execution.imageMarker", { num: index }),
					}))}
					initialIndex={previewIndex}
					onClose={() => setPreviewIndex(null)}
				/>
			)}
		</>
	);
}
