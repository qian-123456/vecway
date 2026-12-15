import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { ChevronLeft, ChevronRight, Minus, Plus, X } from "lucide-react";
import { type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Z_LAYER } from "./FloatingLayer";
import { claimEscape } from "../lib/escapeClaim";
import { resolveLocalImage } from "../lib/ipc";
import { useT } from "../stores/language";
import { acquireRootInert } from "./Modal";

export interface PreviewImageItem {
	path?: string;
	src?: string;
	name?: string;
	marker?: string;
	intrinsicSize?: Size;
	themeBackground?: boolean;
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

type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Preset = "fit" | "actual";
type MagnifyEvent = Event & { scale: number; clientX: number; clientY: number };
type Geometry = Size & {
	node: HTMLImageElement;
	box: DOMRect;
	fit: number;
	scale: number;
	x: number;
	y: number;
	vector: boolean;
	preset: Preset | null;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const buttonClass = "inline-flex h-9 min-w-9 shrink-0 items-center justify-center rounded-full px-2 text-white/90 hover:bg-white/15 disabled:opacity-40 disabled:hover:bg-transparent aria-pressed:bg-white/20";

function ImageViewport({ image, alt, onClose, step }: {
	image: PreviewImageItem;
	alt: string;
	onClose: () => void;
	step?: (direction: number, wheelAt?: number) => void;
}) {
	const { t } = useT();
	const src = usePreviewSrc(image);
	const viewport = useRef<HTMLDivElement>(null);
	const geometry = useRef<Geometry | null>(null);
	const pointers = useRef(new Map<number, Point>());
	const pointerPosition = useRef<Point | undefined>(undefined);
	const drag = useRef<{ start: Point; background: boolean; moved: boolean; pinched: boolean } | null>(null);
	const [failed, setFailed] = useState(false);
	const [zoom, setZoom] = useState<Pick<Geometry, "scale" | "fit" | "preset"> | null>(null);

	function paint(g: Geometry, updateZoom = true) {
		const { node, width, height, scale, vector, x, y, fit, preset } = g;
		if (updateZoom) {
			// Give SVGs their final layout size so WebKit paints detail at the new zoom.
			if (vector) {
				node.style.width = `${width * scale}px`;
				node.style.height = `${height * scale}px`;
			}
			setZoom({ scale, fit, preset });
		}
		node.style.transform = `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) scale(${vector ? 1 : scale})`;
	}

	function constrain(g: Geometry) {
		const limitX = Math.abs(g.box.width - g.width * g.scale) / 2;
		const limitY = Math.abs(g.box.height - g.height * g.scale) / 2;
		g.x = clamp(g.x, -limitX, limitX);
		g.y = clamp(g.y, -limitY, limitY);
	}

	function setPreset(g: Geometry, preset: Preset) {
		g.preset = preset;
		g.scale = preset === "fit" ? g.fit : 1;
		g.x = g.y = 0;
		paint(g);
	}

	function changeScale(g: Geometry, target: number, from?: Point, to = from) {
		const { box } = g;
		const next = clamp(target, Math.min(g.fit, 1), Math.max(g.fit * 2, 8));
		const ratio = next / g.scale;
		if (from && to) {
			const cx = box.left + box.width / 2;
			const cy = box.top + box.height / 2;
			g.x = to.x - cx - (from.x - cx - g.x) * ratio;
			g.y = to.y - cy - (from.y - cy - g.y) * ratio;
		} else {
			g.x *= ratio;
			g.y *= ratio;
		}
		const changed = next !== g.scale;
		g.scale = next;
		if (changed) g.preset = null;
		constrain(g);
		paint(g, changed);
	}

	function measure(g: Geometry, box: DOMRect) {
		g.box = box;
		if (!box.width || !box.height) return;
		g.fit = Math.min(box.width / g.width, box.height / g.height);
		if (g.preset) setPreset(g, g.preset);
		else {
			g.scale = clamp(g.scale, Math.min(g.fit, 1), Math.max(g.fit * 2, 8));
			constrain(g);
			paint(g);
		}
	}

	useEffect(() => {
		const node = viewport.current;
		if (!node) return;
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
			const g = geometry.current;
			if (g) measure(g, node.getBoundingClientRect());
		});
		observer?.observe(node);
		let gestureScale: number | null = null;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const g = geometry.current;
			if (!g || gestureScale !== null) return;
			if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
				if (step && g.preset === "fit" && Math.abs(e.deltaX) > 30) step(Math.sign(e.deltaX), e.timeStamp);
				return;
			}
			const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? g.box.height : 1);
			changeScale(g, g.scale * Math.exp(-pixels * (e.ctrlKey ? 0.012 : 0.002)), { x: e.clientX, y: e.clientY });
		};
		// WKWebView's trackpad pinch uses the non-standard Safari gesture events.
		const onGestureStart = (e: Event) => {
			e.preventDefault();
			gestureScale = 1;
		};
		const onGestureChange = (event: Event) => {
			const e = event as MagnifyEvent;
			e.preventDefault();
			const g = geometry.current;
			if (!g || gestureScale === null || !(e.scale > 0)) return;
			changeScale(g, g.scale * e.scale / gestureScale,
				Number.isFinite(e.clientX) && Number.isFinite(e.clientY) ? { x: e.clientX, y: e.clientY } : pointerPosition.current);
			gestureScale = e.scale;
		};
		const onGestureEnd = (e: Event) => {
			e.preventDefault();
			gestureScale = null;
		};
		node.addEventListener("wheel", onWheel, { passive: false });
		node.addEventListener("gesturestart", onGestureStart, { passive: false });
		node.addEventListener("gesturechange", onGestureChange, { passive: false });
		node.addEventListener("gestureend", onGestureEnd, { passive: false });
		return () => {
			observer?.disconnect();
			node.removeEventListener("wheel", onWheel);
			node.removeEventListener("gesturestart", onGestureStart);
			node.removeEventListener("gesturechange", onGestureChange);
			node.removeEventListener("gestureend", onGestureEnd);
		};
	}, [step]);

	function onDown(e: PointerEvent<HTMLDivElement>) {
		const active = pointers.current;
		if (e.button !== 0 || active.size >= 2) return;
		const point = { x: e.clientX, y: e.clientY };
		pointerPosition.current = point;
		(e.target as Element).setPointerCapture(e.pointerId);
		if (active.size === 0) drag.current = { start: point, background: e.target === e.currentTarget, moved: false, pinched: false };
		else if (drag.current) drag.current.pinched = true;
		active.set(e.pointerId, point);
	}

	function onMove(e: PointerEvent<HTMLDivElement>) {
		const after = { x: e.clientX, y: e.clientY };
		pointerPosition.current = after;
		const active = pointers.current;
		const before = active.get(e.pointerId);
		const session = drag.current;
		if (!before || !session) return;
		active.set(e.pointerId, after);
		const dx = after.x - session.start.x;
		const dy = after.y - session.start.y;
		if (!session.moved && Math.hypot(dx, dy) > 4) session.moved = true;
		const g = geometry.current;
		if (!g) return;
		if (active.size === 2) {
			const points = active.values();
			const first = points.next().value!;
			const second = points.next().value!;
			const other = first === after ? second : first;
			const previousDistance = Math.hypot(before.x - other.x, before.y - other.y);
			if (previousDistance === 0) return;
			changeScale(g, g.scale * Math.hypot(after.x - other.x, after.y - other.y) / previousDistance,
				{ x: (before.x + other.x) / 2, y: (before.y + other.y) / 2 },
				{ x: (after.x + other.x) / 2, y: (after.y + other.y) / 2 });
		} else if (g.preset !== "fit") {
			g.x += after.x - before.x;
			g.y += after.y - before.y;
			constrain(g);
			paint(g, false);
		}
	}

	function onUp(e: PointerEvent<HTMLDivElement>) {
		if (!pointers.current.delete(e.pointerId) || pointers.current.size) return;
		const session = drag.current;
		drag.current = null;
		if (!session || session.pinched || e.type !== "pointerup") return;
		if (!session.moved && session.background && e.target === e.currentTarget) onClose();
		else if (step && e.pointerType === "touch" && geometry.current?.preset === "fit") {
			const dx = e.clientX - session.start.x;
			if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(e.clientY - session.start.y)) step(-Math.sign(dx));
		}
	}

	return (
		<>
			<div className="relative min-h-0 flex-1">
				<div
					ref={viewport}
					className="absolute inset-0 overflow-hidden touch-none"
					onPointerDown={onDown}
					onPointerMove={onMove}
					onPointerUp={onUp}
					onPointerCancel={onUp}
					onLostPointerCapture={onUp}
				>
					{src === undefined ? null : !src || failed ? (
						<div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 px-6 text-center text-[13px] text-white/80">
							<span>{t("components.imageLoadFailed")}</span>
							{image.path && <span className="break-all text-xs text-white/60">{image.path}</span>}
						</div>
					) : (
						<img
							src={src}
							alt={alt}
							draggable={false}
							referrerPolicy="no-referrer"
							onError={() => { geometry.current = null; setFailed(true); setZoom(null); }}
							onLoad={(e) => {
								const node = e.currentTarget;
								const width = image.intrinsicSize?.width ?? node.naturalWidth;
								const height = image.intrinsicSize?.height ?? node.naturalHeight;
								if (!width || !height) { setFailed(true); return; }
								const vector = /^data:image\/svg\+xml[;,]|\.svg(?:$|[?#])/i.test(src);
								if (!vector) {
									node.style.width = `${width}px`;
									node.style.height = `${height}px`;
								}
								const box = viewport.current!.getBoundingClientRect();
								const g: Geometry = { node, width, height, box, vector, fit: 1, scale: 1, x: 0, y: 0, preset: "fit" };
								geometry.current = g;
								measure(g, box);
							}}
							onDoubleClick={(e) => {
								const g = geometry.current;
								if (!g) return;
								if (g.preset !== "fit") setPreset(g, "fit");
								else changeScale(g, g.fit < 1 ? 1 : g.fit * 2, { x: e.clientX, y: e.clientY });
							}}
							className={`absolute top-1/2 left-1/2 max-w-none ${image.themeBackground ? "bg-[var(--well-bg)]" : ""} ${zoom ? zoom.preset === "fit" ? "cursor-zoom-in" : "cursor-grab active:cursor-grabbing" : "opacity-0"}`}
						/>
					)}
				</div>
				{step && (
					<>
						<button type="button" className={`${buttonClass} absolute left-3 top-1/2 -translate-y-1/2 bg-black/75`} onClick={() => step(-1)} aria-label={t("components.prevImage")} title={t("components.prevImage")}><ChevronLeft size={22} /></button>
						<button type="button" className={`${buttonClass} absolute right-3 top-1/2 -translate-y-1/2 bg-black/75`} onClick={() => step(1)} aria-label={t("components.nextImage")} title={t("components.nextImage")}><ChevronRight size={22} /></button>
					</>
				)}
			</div>
			<div className="flex shrink-0 items-center justify-center gap-1 px-2 py-2 text-xs">
				<button type="button" className={buttonClass} onClick={() => setPreset(geometry.current!, "fit")} disabled={!zoom} aria-pressed={zoom?.preset === "fit"}>{t("components.imageFit")}</button>
				<button type="button" className={buttonClass} onClick={() => setPreset(geometry.current!, "actual")} disabled={!zoom} aria-pressed={zoom?.preset === "actual"}>{t("components.imageActualSize")}</button>
				<button type="button" className={buttonClass} onClick={() => { const g = geometry.current!; changeScale(g, g.scale / 1.25); }} disabled={!zoom || zoom.scale <= Math.min(zoom.fit, 1)} aria-label={t("components.imageZoomOut")} title={t("components.imageZoomOut")}><Minus size={16} /></button>
				<output aria-live="off" className="min-w-12 text-center tabular-nums text-white/80">{zoom ? `${Math.round(zoom.scale * 100)}%` : "—"}</output>
				<button type="button" className={buttonClass} onClick={() => { const g = geometry.current!; changeScale(g, g.scale * 1.25); }} disabled={!zoom || zoom.scale >= Math.max(zoom.fit * 2, 8)} aria-label={t("components.imageZoomIn")} title={t("components.imageZoomIn")}><Plus size={16} /></button>
			</div>
		</>
	);
}

export function ImagePreviewModal({ images, initialIndex = 0, onClose }: ImagePreviewModalProps) {
	const { t } = useT();
	const count = images.length;
	const [selected, setIndex] = useState(initialIndex);
	const index = clamp(selected, 0, Math.max(0, count - 1));
	const current = images[index];
	// Reset gestures on source changes without turning a potentially large data URL into a key.
	const path = current?.path;
	const src = current?.src;
	const [identity, setIdentity] = useState(() => ({ index, path, src, revision: 0 }));
	if (identity.index !== index || identity.path !== path || identity.src !== src) {
		setIdentity({ index, path, src, revision: identity.revision + 1 });
	}
	const dialog = useRef<HTMLDivElement>(null);
	const closeButton = useRef<HTMLButtonElement>(null);
	const lastGalleryWheel = useRef(-Infinity);
	const step = useCallback((direction: number, wheelAt?: number) => {
		if (wheelAt !== undefined) {
			if (wheelAt - lastGalleryWheel.current <= 250) return;
			lastGalleryWheel.current = wheelAt;
		}
		setIndex((i) => (clamp(i, 0, count - 1) + direction + count) % count);
	}, [count]);
	const visible = !!current;
	useLayoutEffect(() => {
		if (!visible) return;
		const previous = document.activeElement;
		const release = acquireRootInert();
		closeButton.current?.focus({ preventScroll: true });
		return () => {
			release();
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
		};
	}, [visible]);

	useEffect(() => {
		if (!visible) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.stopImmediatePropagation();
				claimEscape(e);
				onClose();
			} else if (e.key === "Tab") {
				const buttons = dialog.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
				if (!buttons?.length) return;
				const first = buttons[0];
				const last = buttons[buttons.length - 1];
				const focused = document.activeElement;
				if (!dialog.current?.contains(focused) || focused === (e.shiftKey ? first : last)) {
					e.preventDefault();
					(e.shiftKey ? last : first).focus();
				}
			} else if (count > 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
				const key = e.key.toLowerCase();
				if (key === "arrowleft" || key === "a" || key === "arrowright" || key === "d") {
					e.preventDefault();
					e.stopPropagation();
					step(key === "arrowleft" || key === "a" ? -1 : 1);
				}
			}
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [visible, count, onClose, step]);

	if (!current) return null;
	const alt = current.name ?? t("components.imageIndex", { index: index + 1 });
	return createPortal(
		<div
			ref={dialog}
			data-layer="lightbox"
			role="dialog"
			aria-label={alt}
			aria-modal="true"
			className="apple-modal-backdrop fixed inset-0 flex select-none flex-col overflow-hidden bg-[var(--overlay)]"
			style={{ zIndex: Z_LAYER.lightbox }}
			onClick={(e) => e.stopPropagation()}
		>
			<div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2">
				<div className="min-w-0 truncate rounded-full bg-black/80 px-3 py-1 text-xs text-white/90" title={alt}>
					{alt}{count > 1 && <span className="ml-2 tabular-nums text-white/70">{index + 1} / {count}</span>}
					{current.marker && <span className="ml-2 text-white/70">({current.marker})</span>}
				</div>
				<button ref={closeButton} type="button" className={`${buttonClass} bg-black/80`} onClick={onClose} aria-label={t("components.closeEsc")} title={t("components.closeEsc")}><X size={18} /></button>
			</div>
			<ImageViewport key={identity.revision} image={current} alt={alt} onClose={onClose} step={count > 1 ? step : undefined} />
			{count > 1 && (
				<div className="mx-auto mb-2 flex max-w-[calc(100%_-_1.5rem)] shrink-0 items-center gap-2 overflow-x-auto rounded-xl bg-black/80 p-2">
					{images.map((image, i) => (
						<button
							key={i}
							type="button"
							onClick={() => setIndex(i)}
							aria-current={i === index ? "true" : undefined}
							aria-label={t("components.jumpToImage", { index: i + 1 })}
							className="h-11 w-11 shrink-0 overflow-hidden rounded-lg border border-white/10 opacity-60 hover:opacity-100 aria-current:border-amber-400 aria-current:opacity-100"
						>
							<PreviewStripThumb image={image} index={i} />
						</button>
					))}
				</div>
			)}
		</div>,
		document.body,
	);
}
