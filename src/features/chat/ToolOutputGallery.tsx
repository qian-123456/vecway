import { convertFileSrc } from "@tauri-apps/api/core";
import { ImageOff } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useState } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import type { ToolOutputImage } from "../../lib/contracts";
import { inlineToolImageSrc } from "../../lib/toolOutputImages";
import { useT } from "../../stores/language";
import { useImageThumbnail } from "./useImageThumbnail";

function OutputThumbnail({ image, label, onOpen, reportFailure }: {
	image: ToolOutputImage; label: string; onOpen: () => void; reportFailure: () => () => void;
}) {
	const { t } = useT();
	const thumbnail = useImageThumbnail(image.path, 320);
	const src = image.path ? thumbnail : inlineToolImageSrc(image) ?? "";
	const [failedSrc, setFailedSrc] = useState<string>();
	const failed = src === "" || (src !== undefined && failedSrc === src);
	// Restore the original result in the same paint as the unavailable preview.
	useLayoutEffect(() => failed ? reportFailure() : undefined, [failed, reportFailure]);
	return (
		<button type="button" onClick={onOpen} aria-label={label} aria-haspopup="dialog"
			className="flex h-20 w-28 cursor-pointer items-center justify-center overflow-hidden rounded-md bg-[var(--well-bg)] text-[var(--text-50)] outline-offset-2 hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]">
			{failed ? (
				<span className="flex flex-col items-center gap-1 px-1 text-center text-[11px]"><ImageOff size={16} aria-hidden />{t("components.imageLoadFailed")}</span>
			) : src ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} className="h-full w-full object-contain" /> : null}
		</button>
	);
}

export function ToolOutputGallery({ images, renderDetails }: {
	images: ToolOutputImage[];
	renderDetails?: (previewsAvailable: boolean) => ReactNode;
}) {
	const { t } = useT();
	const [index, setIndex] = useState<number | null>(null);
	const [failureCount, setFailureCount] = useState(0);
	const closePreview = useCallback(() => setIndex(null), []);
	const reportFailure = useCallback(() => {
		setFailureCount((count) => count + 1);
		return () => setFailureCount((count) => count - 1);
	}, []);
	return <>
		{renderDetails?.(failureCount === 0 && images.every((image) => Boolean(image.path || inlineToolImageSrc(image))))}
		<div className="flex flex-wrap gap-2">
			{images.map((image, i) => <OutputThumbnail key={`${i}:${image.path ?? ""}`} image={image} label={t("tools.images.preview", { index: i + 1 })} onOpen={() => setIndex(i)} reportFailure={reportFailure} />)}
			{index !== null && <ImagePreviewModal images={images.map((image, i) => ({ path: image.path, src: image.path ? convertFileSrc(image.path) : inlineToolImageSrc(image), name: t("tools.images.preview", { index: i + 1 }) }))} initialIndex={index} onClose={closePreview} />}
		</div>
	</>;
}
