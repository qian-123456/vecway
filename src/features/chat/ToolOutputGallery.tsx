import { convertFileSrc } from "@tauri-apps/api/core";
import { ImageOff } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import type { ToolOutputImage } from "../../lib/contracts";
import { getImageThumbnail } from "../../lib/ipc";
import { inlineToolImageSrc } from "../../lib/toolOutputImages";
import { useT } from "../../stores/language";

/** No full-resolution fallback: a failed thumbnail must not decode the original. */
export function useImageThumbnail(path: string | undefined, maxDim: number): string | undefined {
	const [thumbnail, setThumbnail] = useState<{ path: string; src: string } | null>(null);
	useEffect(() => {
		setThumbnail(null);
		if (!path) return;
		let cancelled = false;
		getImageThumbnail(path, maxDim).then((value) => {
			if (!cancelled) setThumbnail({ path, src: convertFileSrc(value) });
		}).catch(() => { if (!cancelled) setThumbnail({ path, src: "" }); });
		return () => { cancelled = true; };
	}, [path, maxDim]);
	return thumbnail?.path === path ? thumbnail?.src : undefined;
}

function OutputThumbnail({ image, label, onOpen, onError }: {
	image: ToolOutputImage; label: string; onOpen: () => void; onError: () => void;
}) {
	const { t } = useT();
	const thumbnail = useImageThumbnail(image.path, 320);
	const src = image.path ? thumbnail : inlineToolImageSrc(image);
	const [failed, setFailed] = useState(false);
	useEffect(() => { setFailed(false); }, [src]);
	useEffect(() => { if (src === "") onError(); }, [src, onError]);
	return (
		<button type="button" onClick={onOpen} aria-label={label} aria-haspopup="dialog"
			className="flex h-20 w-28 cursor-pointer items-center justify-center overflow-hidden rounded-md bg-[var(--well-bg)] text-[var(--text-50)] outline-offset-2 hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]">
			{failed || src === "" ? (
				<span className="flex flex-col items-center gap-1 px-1 text-center text-[11px]"><ImageOff size={16} aria-hidden />{t("components.imageLoadFailed")}</span>
			) : src ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => { setFailed(true); onError(); }} className="h-full w-full object-contain" /> : null}
		</button>
	);
}

export function ToolOutputGallery({ images, renderDetails }: {
	images: ToolOutputImage[];
	renderDetails?: (previewsAvailable: boolean) => ReactNode;
}) {
	const { t } = useT();
	const [index, setIndex] = useState<number | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => { setFailed(false); }, [images]);
	const closePreview = useCallback(() => setIndex(null), []);
	const onError = useCallback(() => setFailed(true), []);
	return <>
		{renderDetails?.(!failed && images.every((image) => Boolean(image.path || inlineToolImageSrc(image))))}
		<div className="flex flex-wrap gap-2">
			{images.map((image, i) => <OutputThumbnail key={image.path ?? i} image={image} label={t("tools.images.preview", { index: i + 1 })} onOpen={() => setIndex(i)} onError={onError} />)}
			{index !== null && <ImagePreviewModal images={images.map((image, i) => ({ path: image.path, src: image.path ? convertFileSrc(image.path) : inlineToolImageSrc(image), name: t("tools.images.preview", { index: i + 1 }) }))} initialIndex={index} onClose={closePreview} />}
		</div>
	</>;
}
