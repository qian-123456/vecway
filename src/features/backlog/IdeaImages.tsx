import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileChip } from "../chat/ImageChips";
import { imageTokenRegex, fileTokenRegex, removeImage, removeFile, type TokenDoc } from "./ideaTokens";
import { convertFileSrc } from "@tauri-apps/api/core";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { errMsg } from "../../lib/dialogs";
import { clipboardFilePaths, importImageFile, saveClipboardImage } from "../../lib/ipc";
import { toast } from "../../lib/toast";
import { useT, tNow } from "../../stores/language";

function fileToBase64(file: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const result = reader.result as string;
			const comma = result.indexOf(",");
			resolve(comma !== -1 ? result.slice(comma + 1) : result);
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

/** Native attachment picker and clipboard image/file handling. */
export function useIdeaAttach(onAdd: (added: { images: string[]; files: string[] }) => void) {
	const [dragging, setDragging] = useState(false);
	const report = (err: unknown) => toast.error(tNow("backlog.processAttachmentFailed", { error: errMsg(err) }));
	const addPaths = async (paths: string[]) => {
		const added = { images: [] as string[], files: [] as string[] };
		for (const path of paths) {
			try {
				if (/\.(?:png|jpe?g|gif|webp)$/iu.test(path)) added.images.push(await importImageFile(path));
				else added.files.push(path);
			} catch (err) { report(err); }
		}
		if (added.images.length || added.files.length) onAdd(added);
	};
	const save = async (blobs: Blob[]) => {
		const images: string[] = [];
		for (const blob of blobs) {
			try { images.push(await saveClipboardImage(await fileToBase64(blob))); }
			catch (err) { report(err); }
		}
		if (images.length) onAdd({ images, files: [] });
	};
	return {
		dragging,
		pick: async () => {
			try {
				const selected = await openDialog({ multiple: true, directory: false, title: tNow("backlog.pickAttachmentTitle") });
				if (selected) await addPaths(Array.isArray(selected) ? selected : [selected]);
			} catch (err) { report(err); }
		},
		onPaste: (e: React.ClipboardEvent) => {
			const data = e.clipboardData;
			const blobs = [...(data?.items ?? [])].filter((it) => it.type.startsWith("image/")).flatMap((it) => { const f = it.getAsFile(); return f ? [f] : []; });
			if (![...(data?.types ?? [])].includes("Files") && !blobs.length) return;
			e.preventDefault();
			void (async () => {
				try {
					const paths = [...(data?.types ?? [])].includes("Files") ? await clipboardFilePaths() : [];
					if (paths.length) await addPaths(paths);
					else await save(blobs);
				} catch (err) { report(err); }
			})();
		},
		dropProps: {
			onDragOver: (e: React.DragEvent) => { if (![...e.dataTransfer.types].includes("Files")) return; e.preventDefault(); setDragging(true); },
			onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
			onDrop: (e: React.DragEvent) => {
				setDragging(false);
				if (!e.dataTransfer.files.length) return;
				e.preventDefault();
				const images = [...e.dataTransfer.files].filter((file) => file.type.startsWith("image/"));
				if (images.length) void save(images);
				else toast.error(tNow("backlog.onlyImageFilesSupported"));
			},
		},
	};
}

export function useImageAttach(onAdd: (paths: string[]) => void) {
	return useIdeaAttach(({ images }) => { if (images.length) onAdd(images); });
}

export function IdeaAttachmentStrip({ doc, onChange }: { doc: TokenDoc; onChange: (doc: TokenDoc) => void }) {
	const usedImages = new Set([...doc.text.matchAll(imageTokenRegex())].map((m) => Number(m[1])));
	const usedFiles = new Set([...doc.text.matchAll(fileTokenRegex())].map((m) => Number(m[1])));
	const images = doc.images.flatMap((path, i) => usedImages.has(i + 1) ? [{ path, index: i + 1 }] : []);
	const files = (doc.files ?? []).flatMap((path, i) => usedFiles.has(i + 1) ? [{ path, index: i + 1 }] : []);
	if (!images.length && !files.length) return null;
	return <div className="mb-2 flex flex-wrap items-center gap-1.5" data-idea-attachments>
		<ImageThumbs images={images} onRemove={(path) => onChange(removeImage(doc, doc.images.indexOf(path) + 1))} />
		{files.map(({ path, index }) => <FileChip key={`${path}-${index}`} path={path} index={index} variant="inline" onRemove={() => onChange(removeFile(doc, index))} />)}
	</div>;
}

export function AddImageButton({ onClick, className }: { onClick: () => void; className?: string }) {
	const { t } = useT();
	return (
		<button type="button" onClick={onClick} className={className} title={t("backlog.addAttachmentTitle")}>
			<Plus className="h-3.5 w-3.5" />
			<span>{t("backlog.addAttachment")}</span>
		</button>
	);
}

/** Thumbnails; click opens a full-size preview. `onRemove` adds an X per image. */
export function ImageThumbs({
	images,
	onRemove,
	size = "h-12 w-12",
}: {
	images: readonly { path: string; index: number }[];
	onRemove?: (path: string) => void;
	size?: string;
}) {
	const { t } = useT();
	const [previewPath, setPreviewPath] = useState<string | null>(null);
	const previewIndex = images.findIndex(({ path }) => path === previewPath);
	if (images.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-1.5">
			{images.map(({ path: p }) => (
				<div key={p} className={`group relative ${size} shrink-0`}>
					<button
						type="button"
						onClick={() => setPreviewPath(p)}
						className="h-full w-full overflow-hidden rounded-md border border-[var(--border-divider)] bg-[var(--bg)]"
						title={p}
					>
						<img src={convertFileSrc(p)} alt="" className="h-full w-full object-cover" />
					</button>
					{onRemove && (
						<button
							type="button"
							onClick={() => onRemove(p)}
							className="absolute -right-1 -top-1 rounded-full bg-neutral-900 p-0.5 text-neutral-300 hover:text-rose-400"
							title={t("backlog.removeImage")}
						>
							<X className="h-2.5 w-2.5" />
						</button>
					)}
				</div>
			))}
			{previewIndex >= 0 && (
				<ImagePreviewModal
					images={images.map(({ path, index }) => ({ path, marker: t("backlog.imageMarker", { index }) }))}
					initialIndex={previewIndex}
					onClose={() => setPreviewPath(null)}
				/>
			)}
		</div>
	);
}
