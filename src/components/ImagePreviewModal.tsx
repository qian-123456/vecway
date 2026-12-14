import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z_LAYER } from "./FloatingLayer";
import { claimEscape } from "../lib/escapeClaim";
import { resolveLocalImage } from "../lib/ipc";
import { useT } from "../stores/language";
export interface PreviewImageItem {
	path?: string;
	src?: string;
	name?: string;
	marker?: string;
}

interface ImagePreviewModalProps {
	images: PreviewImageItem[];
	initialIndex?: number;
	onClose: () => void;
}

function previewSrc(image: PreviewImageItem) {
	return image.src ?? (image.path ? convertFileSrc(image.path) : undefined);
}

function usePreviewSrc(image: PreviewImageItem | undefined) {
	const path = image?.path && isTauri() ? image.path : undefined;
	const [resolved, setResolved] = useState<{ path: string; src: string | null }>();
	useEffect(() => {
		if (!path) return;
		let active = true;
		void resolveLocalImage(path).then(
			(canonical) => { if (active) setResolved({ path, src: convertFileSrc(canonical) }); },
			() => { if (active) setResolved({ path, src: null }); },
		);
		return () => { active = false; };
	}, [path]);

	if (path) return resolved?.path === path ? resolved.src : undefined;
	return image ? previewSrc(image) ?? null : null;
}

function PreviewStripThumb({ image, index }: { image: PreviewImageItem; index: number }) {
	const src = usePreviewSrc(image);
	return src ? (
		<img src={src} alt="" className="h-full w-full object-cover" />
	) : (
		<span className="text-xs text-white/60">{index + 1}</span>
	);
}

export function ImagePreviewModal({
	images,
	initialIndex = 0,
	onClose,
}: ImagePreviewModalProps) {
	const { t } = useT();
	const [index, setIndex] = useState(
		Math.max(0, Math.min(initialIndex, images.length - 1)),
	);
	const touchStartX = useRef<number | null>(null);
	const touchDeltaX = useRef<number>(0);
	const wheelCooldown = useRef<number>(0);
	const [failedIndex, setFailedIndex] = useState<number | null>(null);

	const count = images.length;
	const current = images[index];
	const src = usePreviewSrc(current);

	const prev = () => {
		setFailedIndex(null);
		setIndex((i) => (i > 0 ? i - 1 : count - 1));
	};

	const next = () => {
		setFailedIndex(null);
		setIndex((i) => (i < count - 1 ? i + 1 : 0));
	};

	// Keyboard navigation
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				// Capture phase + stop: the lightbox is the topmost layer, so editors/panels
				// underneath (React handlers at the root, window listeners) must not also see this Esc.
				e.stopImmediatePropagation();
				claimEscape(e);
				onClose();
			} else if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") {
				if (count > 1) {
					e.preventDefault();
					prev();
				}
			} else if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") {
				if (count > 1) {
					e.preventDefault();
					next();
				}
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [count, onClose]);

	if (!current || count === 0) return null;

	const handleWheel = (e: React.WheelEvent) => {
		if (count <= 1) return;
		const now = Date.now();
		if (now - wheelCooldown.current < 250) return;
		if (Math.abs(e.deltaX) > 30) {
			wheelCooldown.current = now;
			if (e.deltaX > 0) {
				next();
			} else {
				prev();
			}
		}
	};

	const onTouchStart = (e: React.TouchEvent) => {
		touchStartX.current = e.touches[0].clientX;
		touchDeltaX.current = 0;
	};

	const onTouchMove = (e: React.TouchEvent) => {
		if (touchStartX.current !== null) {
			touchDeltaX.current = e.touches[0].clientX - touchStartX.current;
		}
	};

	const onTouchEnd = () => {
		if (touchStartX.current !== null && count > 1) {
			if (touchDeltaX.current < -50) {
				next();
			} else if (touchDeltaX.current > 50) {
				prev();
			}
		}
		touchStartX.current = null;
		touchDeltaX.current = 0;
	};

	return createPortal(
		<div
			data-layer="lightbox"
			role="dialog"
			aria-label={current.name ?? t("components.imageIndex", { index: index + 1 })}
			aria-modal="true"
			className="apple-modal-backdrop fixed inset-0 flex items-center justify-center bg-[var(--overlay)] p-4 select-none"
			style={{ zIndex: Z_LAYER.lightbox }}
			onClick={onClose}
			onWheel={handleWheel}
			onTouchStart={onTouchStart}
			onTouchMove={onTouchMove}
			onTouchEnd={onTouchEnd}
		>
			{/* Top Bar: Counter & Close */}
			<div className="absolute top-4 left-0 right-0 z-20 flex items-center justify-between px-6 pointer-events-none">
				{/* Image indicator pill */}
				<div className="flex items-center gap-2 rounded-full bg-black/85 px-3 py-1 text-xs font-mono font-medium text-white/90 border border-white/10 shadow-sm pointer-events-auto">
					<span>🖼️</span>
					<span>
						{index + 1} / {count}
					</span>
					{current.marker && (
						<span className="text-white/40">({current.marker})</span>
					)}
				</div>

				{/* Close button */}
				<button
					type="button"
					onClick={onClose}
					className="apple-hover-lift pointer-events-auto flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-white/10 bg-black/85 text-white/80 shadow-sm transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-black hover:text-white"
					title={t("components.closeEsc")}
					aria-label={t("components.closeEsc")}
				>
					<X size={18} strokeWidth={2} />
				</button>
			</div>

			{/* Left Arrow Button */}
			{count > 1 && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						prev();
					}}
					className="apple-hover-lift group absolute left-6 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/10 bg-black/80 text-white/80 shadow-lg transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-black/95 hover:text-white"
					title={t("components.prevImage")}
					aria-label={t("components.prevImage")}
				>
					<ChevronLeft
						size={24}
						strokeWidth={2.5}
						className="transition-[translate,transform] duration-150 ease-[var(--ease-out)] group-hover:-translate-x-0.5"
					/>
				</button>
			)}

			{/* Main Image Container */}
			<div
				className="apple-modal-panel relative flex min-h-[240px] min-w-[320px] max-h-[85vh] max-w-[85vw] items-center justify-center overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--bg-panel)] p-2 shadow-apple-modal"
				onClick={(e) => e.stopPropagation()}
			>
				{src === undefined ? null : !src || failedIndex === index ? (
					<div className="flex min-h-[224px] min-w-[304px] max-w-full flex-col items-center justify-center gap-1 px-6 py-8 text-center text-[13px] text-[var(--text-60)]">
						<span>{t("components.imageLoadFailed")}</span>
						{current.path && (
							<span className="select-text break-all text-[12px] text-[var(--text-40)]">
								{current.path}
							</span>
						)}
					</div>
				) : (
					<img
						key={index}
						src={src}
						alt={current.name ?? t("components.imageIndex", { index: index + 1 })}
						onError={() => setFailedIndex(index)}
						className="apple-lightbox-img max-h-[78vh] max-w-full rounded-xl object-contain"
					/>
				)}
			</div>

			{/* Right Arrow Button */}
			{count > 1 && (
				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						next();
					}}
					className="apple-hover-lift group absolute right-6 top-1/2 z-20 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/10 bg-black/80 text-white/80 shadow-lg transition-[background-color,color,transform] duration-150 ease-[var(--ease-out)] hover:bg-black/95 hover:text-white"
					title={t("components.nextImage")}
					aria-label={t("components.nextImage")}
				>
					<ChevronRight
						size={24}
						strokeWidth={2.5}
						className="transition-[translate,transform] duration-150 ease-[var(--ease-out)] group-hover:translate-x-0.5"
					/>
				</button>
			)}

			{/* Bottom Thumbnail Strip (if > 1 image) */}
			{count > 1 && (
				<div
					className="absolute bottom-5 left-1/2 -translate-x-1/2 z-20 flex max-w-[calc(100%_-_2rem)] items-center gap-2 overflow-x-auto rounded-2xl bg-black/85 p-2 border border-white/10 shadow-lg"
					onClick={(e) => e.stopPropagation()}
				>
					{images.map((img, i) => (
						<button
							key={i}
							type="button"
							onClick={() => {
								setFailedIndex(null);
								setIndex(i);
							}}
							className={`relative h-12 w-12 shrink-0 cursor-pointer overflow-hidden rounded-lg border transition-[border-color,opacity,transform] duration-150 ease-[var(--ease-out)] active:scale-[0.96] ${
								i === index
									? "border-amber-400 scale-105 shadow-md ring-2 ring-amber-400/30"
									: "border-white/10 opacity-60 hover:opacity-100"
							}`}
							aria-label={t("components.jumpToImage", { index: i + 1 })}
						>
							<PreviewStripThumb image={img} index={i} />
						</button>
					))}
				</div>
			)}
		</div>,
		document.body,
	);
}
