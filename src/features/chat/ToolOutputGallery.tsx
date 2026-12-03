import { convertFileSrc } from "@tauri-apps/api/core";
import { ImageOff } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import type { ToolOutputImage } from "../../lib/contracts";
import { inlineToolImageSrc } from "../../lib/toolOutputImages";
import { useT } from "../../stores/language";

function OutputThumbnail({ src, label, onOpen, onError }: {
	src?: string; label: string; onOpen: () => void; onError: () => void;
}) {
	const { t } = useT();
	return (
		<button
			type="button"
			onClick={onOpen}
			aria-label={label}
			aria-haspopup="dialog"
			className="flex h-20 w-28 cursor-pointer items-center justify-center overflow-hidden rounded-md bg-[var(--well-bg)] text-[var(--text-50)] outline-offset-2 hover:bg-[var(--ghost-hover)] hover:text-[var(--text)]"
		>
			{!src ? (
				<span className="flex flex-col items-center gap-1 px-1 text-center text-[11px]">
					<ImageOff size={16} aria-hidden />
					{t("components.imageLoadFailed")}
				</span>
			) : (
				<img
					src={src}
					alt=""
					loading="lazy"
					decoding="async"
					onError={onError}
					className="h-full w-full object-contain"
				/>
			)}
		</button>
	);
}

export function ToolOutputGallery({ images, renderDetails }: {
	images: ToolOutputImage[];
	renderDetails?: (previewsAvailable: boolean) => ReactNode;
}) {
	const { t } = useT();
	const [index, setIndex] = useState<number | null>(null);
	const [failed, setFailed] = useState<ReadonlyMap<number, string>>();
	const closePreview = useCallback(() => setIndex(null), []);
	const items = useMemo(() => images.map((image, i) => ({
		path: image.path,
		src: image.path ? convertFileSrc(image.path) : inlineToolImageSrc(image),
		name: t("tools.images.preview", { index: i + 1 }),
	})), [images, t]);
	return (
		<>
			{renderDetails?.(items.every(({ src }, i) => Boolean(src) && failed?.get(i) !== src))}
			<div className="flex flex-wrap gap-2">
				{items.map(({ src, name }, i) => (
					<OutputThumbnail
						key={i}
						src={failed?.get(i) === src ? undefined : src}
						label={name}
						onOpen={() => setIndex(i)}
						onError={() => src && setFailed((prev) => new Map(prev).set(i, src))}
					/>
				))}
				{index !== null && <ImagePreviewModal images={items} initialIndex={index} onClose={closePreview} />}
			</div>
		</>
	);
}
