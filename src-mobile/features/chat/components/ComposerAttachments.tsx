import { FileText, ImageOff, RotateCcw, X } from "lucide-react";
import { toDataUrl } from "../../../core/lib/images";
import { openImage, Spinner, type ViewerImage } from "../../../ui";
import type { Attachment } from "../chatStore";

/** Home and chat share the same controls. Removal never sits on the preview/retry target. */
export function ComposerAttachments({
	attachments,
	onRemove,
	onRetry,
	disabled = false,
	numberedLabels = false,
}: {
	attachments: readonly Attachment[];
	onRemove: (id: number) => void;
	onRetry: (id: number) => void;
	disabled?: boolean;
	numberedLabels?: boolean;
}) {
	const gallery: ViewerImage[] = [];
	const images = attachments.filter((a) => a.isImage).map((item, index) => {
		const src = item.url || (item.image ? toDataUrl(item.image) : "");
		const galleryIndex = gallery.length;
		if (src) gallery.push({ src, alt: item.name || `图片 #${index + 1}` });
		return { item, src, galleryIndex };
	});
	const files = attachments.filter((a) => !a.isImage);

	const removeButton = (item: Attachment) => (
		<button
			type="button"
			disabled={disabled}
			aria-label="移除附件"
			aria-description={item.name}
			onClick={() => onRemove(item.id)}
			className="m-press flex size-11 shrink-0 items-center justify-center rounded-m-md text-m-text-2 active:bg-m-surface-hover disabled:opacity-40"
		>
			<X size={17} strokeWidth={1.85} aria-hidden />
		</button>
	);

	return (
		<div className="flex flex-col gap-2 px-1 pb-1">
			{images.length > 0 && (
				<div className="m-noscrollbar flex gap-2 overflow-x-auto overscroll-x-contain" aria-label="图片附件" role="group">
					{images.map(({ item, src, galleryIndex }, idx) => {
						const failed = item.status === "err";
						return (
							<div key={item.id} className="flex shrink-0 items-center rounded-m-md bg-m-surface-2">
								<button
									type="button"
									disabled={disabled || (!failed && !src)}
									aria-label={failed ? `重试上传 ${item.name}` : `预览图片 ${numberedLabels ? idx + 1 : item.name}`}
									aria-description={failed ? item.err : undefined}
									title={failed ? item.err : item.name}
									onClick={() => failed ? onRetry(item.id) : openImage(gallery[galleryIndex], gallery, galleryIndex)}
									className="m-press relative flex size-13 shrink-0 items-center justify-center overflow-hidden rounded-m-md text-m-text-3 active:opacity-80"
								>
									{src ? <img src={src} alt="" className="size-full object-cover" /> : <ImageOff size={18} aria-hidden />}
									<span aria-hidden className="absolute top-1 left-1 flex h-4 min-w-4 items-center justify-center rounded-m-sm bg-m-bg-elev/90 px-1 text-[10px] font-semibold text-m-text tabular-nums">
										{idx + 1}
									</span>
									{item.status === "up" && (
										<span className="absolute inset-0 flex items-center justify-center bg-m-scrim/60 text-m-text">
											<Spinner size={15} />
										</span>
									)}
									{failed && (
										<span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 bg-m-danger-bg/90 text-m-danger">
											<RotateCcw size={15} aria-hidden />
											<span className="text-m-xs font-medium whitespace-nowrap">重试</span>
										</span>
									)}
								</button>
								{removeButton(item)}
							</div>
						);
					})}
				</div>
			)}
			{files.map((item) => (
				<div key={item.id} className="flex min-w-0 items-center gap-2 rounded-m-md bg-m-surface-2 pl-2">
					<FileText size={17} className="shrink-0 text-m-text-2" aria-hidden />
					<div className="min-w-0 flex-1 py-1 text-m-xs text-m-text [overflow-wrap:anywhere]">
						<span>{item.name}</span>
						{item.status === "up" && (
							<span className="flex items-center gap-1 text-m-text-3"><Spinner size={12} />上传中</span>
						)}
						{item.status === "err" && (
							<>
								{item.err && <p className="m-selectable text-m-danger">{item.err}</p>}
								<button
									type="button"
									disabled={disabled}
									aria-label={`重试上传 ${item.name}`}
									onClick={() => onRetry(item.id)}
									className="flex min-h-11 items-center gap-1 font-medium text-m-danger active:opacity-75 disabled:opacity-40"
								>
									<RotateCcw size={14} aria-hidden />
									<span>上传失败，点击重试</span>
								</button>
							</>
						)}
					</div>
					{removeButton(item)}
				</div>
			))}
		</div>
	);
}
