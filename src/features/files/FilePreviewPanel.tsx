/**
 * Right-panel file preview: one tab per opened file (see `stores/filePreview`).
 * Text files open read-only in 预览 and can switch to 编辑 (CodeMirror, ⌘S);
 * Images and videos render inline. Markdown previews reuse the chat renderer, so paths
 * inside the document stay clickable.
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { ExternalLink, FileText, FolderOpen, Maximize2, Minimize2, RefreshCw, Save } from "lucide-react";
import React, { Suspense, useEffect, useRef, useState } from "react";
import { importImageFile, prepareVideoPreview, validatePath } from "../../lib/ipc";
import { copyText, errMsg } from "../../lib/dialogs";
import { basename, shortPath } from "../../lib/paths";
import { useHomeDir } from "../../lib/hooks";
import { toast } from "../../lib/toast";
import { previewKind } from "../../lib/fileLinks";
import { type FileTab, useFilePreview } from "../../stores/filePreview";
import { useUi } from "../../stores/ui";
import { SelectionToolbar } from "../chat/SelectionToolbar";
import { AnnotationMarkers } from "../chat/AnnotationMarkers";
import { Segmented } from "../../components/Segmented";
import { Markdown } from "../../components/Markdown";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { MermaidBlock } from "../chat/MermaidBlock";
import { useFileBuffer } from "../editor/useFileBuffer";
import { useT } from "../../stores/language";
import { buildHtmlPreviewDoc, HTML_PREVIEW_SANDBOX, isHtmlPreviewPath, relayedExternalUrl } from "./htmlPreview";

const FileEditor = React.lazy(() => import("./FileEditor"));

function ExternalActions({ path, isHtml }: { path: string; isHtml?: boolean }) {
	const { t } = useT();
	const run = (fn: () => Promise<void>, what: string) => {
		void fn().catch((e: unknown) => toast.error(t("files.actionFailed", { action: what, error: errMsg(e) })));
	};
	const openLabel = isHtml ? t("files.openInBrowser") : t("files.systemOpen");
	return (
		<>
			<button
				type="button"
				onClick={() => run(() => openPath(path), t("files.actionOpen"))}
				title={isHtml ? t("files.openInBrowser") : t("files.openWithSystemDefault")}
				aria-label={openLabel}
				className="flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
			>
				<ExternalLink size={13} className="shrink-0" />
				<span className="hidden @[440px]:inline">{openLabel}</span>
			</button>
			<button
				type="button"
				onClick={() => run(() => revealItemInDir(path), t("files.actionReveal"))}
				title={t("files.actionReveal")}
				aria-label={t("files.finder")}
				className="flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
			>
				<FolderOpen size={13} className="shrink-0" />
				<span className="hidden @[440px]:inline">{t("files.finder")}</span>
			</button>
		</>
	);
}

function PathCopyButton({ path, displayPath }: { path: string; displayPath: string }) {
	const { t } = useT();
	return (
		<button
			type="button"
			onClick={() =>
				void copyText(path, { label: t("files.copiedPath") }).catch((e: unknown) =>
					toast.error(errMsg(e)),
				)
			}
			title={path}
			className="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left font-mono text-[11px] text-[var(--text-40)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
		>
			{displayPath}
		</button>
	);
}

function MaximizeToggleButton() {
	const { t } = useT();
	const rightMaximized = useUi((s) => s.rightMaximized);
	const toggleRightMaximized = useUi((s) => s.toggleRightMaximized);
	const label = rightMaximized ? t("rightPanel.restorePanel") : t("rightPanel.maximizePanel");
	return (
		<button
			type="button"
			onClick={toggleRightMaximized}
			title={label}
			aria-label={label}
			className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
		>
			{rightMaximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
		</button>
	);
}

function ImageBody({ path }: { path: string }) {
	const { t } = useT();
	const home = useHomeDir();
	const resolved = path.startsWith("~/") && home ? `${home.replace(/\/+$/, "")}${path.slice(1)}` : path;
	const [imagePath, setImagePath] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const [previewOpen, setPreviewOpen] = useState(false);
	useEffect(() => {
		if (path.startsWith("~/") && !home) return;
		let cancelled = false;
		setImagePath(null);
		setFailed(false);
		void importImageFile(resolved).then((stored) => {
			if (!cancelled) setImagePath(stored);
		}).catch(() => {
			if (!cancelled) setFailed(true);
		});
		return () => {
			cancelled = true;
		};
	}, [home, path, resolved]);
	const src = imagePath ? convertFileSrc(imagePath) : null;
	const name = basename(path);
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-divider)] px-2.5 py-1 text-[11px]">
				<PathCopyButton path={resolved} displayPath={shortPath(resolved, home)} />
				<div className="flex shrink-0 items-center gap-0.5">
					<MaximizeToggleButton />
					<ExternalActions path={resolved} />
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-auto p-3">
				{path.startsWith("~/") && !home ? (
					<div className="text-xs text-[var(--text-60)]">{t("files.cannotResolveTildePath", { path })}</div>
				) : failed ? (
					<div className="flex min-h-32 flex-col items-center justify-center gap-1 text-center text-xs text-[var(--text-60)]">
						<span>{t("components.imageLoadFailed")}</span>
						<span className="select-text break-all text-[var(--text-40)]">{resolved}</span>
					</div>
				) : !src ? (
					<div className="flex min-h-32 items-center justify-center text-xs text-[var(--text-60)]">{t("files.loading")}</div>
				) : (
					<button type="button" onClick={() => setPreviewOpen(true)} title={t("components.imageFullscreen")} className="mx-auto block max-w-full cursor-zoom-in rounded-lg">
						<img
							src={src}
							alt={name}
							draggable={false}
							onError={() => setFailed(true)}
							className="max-w-full rounded-lg border border-[var(--line)] object-contain"
						/>
					</button>
				)}
			</div>
			{previewOpen && src && !failed && <ImagePreviewModal images={[{ src, name }]} onClose={() => setPreviewOpen(false)} />}
		</div>
	);
}

function VideoPlayer({ src, name, onError }: { src: string; name: string; onError: () => void }) {
	const ref = useRef<HTMLVideoElement>(null);
	const maximized = useUi((s) => s.rightMaximized);
	const enlarge = (event: React.MouseEvent<HTMLVideoElement>) => {
		const video = event.currentTarget;
		if (event.defaultPrevented || document.fullscreenElement) return;
		// WebKit retargets clicks on its closed shadow controls to the video.
		// Keep both the bottom toolbar and the initial 60px Play button native.
		const rect = video.getBoundingClientRect();
		if (event.clientY >= rect.bottom - 48) return;
		if (video.currentTime === 0 && !video.played.length &&
			Math.abs(event.clientX - rect.left - rect.width / 2) <= 30 &&
			Math.abs(event.clientY - rect.top - rect.height / 2) <= 30) return;
		event.preventDefault();
		useUi.getState().setRightMaximized(true);
	};
	useEffect(() => {
		const video = ref.current;
		if (!video) return;
		video.src = src;
		return () => {
			video.pause();
			video.removeAttribute("src");
			video.load();
		};
	}, [src]);
	return (
		// biome-ignore lint/a11y/useMediaCaption: arbitrary local videos may not have caption tracks
		<video
			ref={ref}
			controls
			playsInline
			preload="none"
			aria-label={name}
			onError={onError}
			onClick={maximized ? undefined : enlarge}
			className={`max-h-full w-full rounded-lg bg-black${maximized ? "" : " cursor-zoom-in"}`}
		/>
	);
}

function VideoBody({ path }: { path: string }) {
	const { t } = useT();
	const home = useHomeDir();
	const resolved = path.startsWith("~/") && home ? `${home.replace(/\/+$/, "")}${path.slice(1)}` : path;
	const [prepared, setPrepared] = useState<{ path: string; src: string } | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (resolved.startsWith("~/")) return;
		let cancelled = false;
		void prepareVideoPreview(resolved)
			.then((allowedPath) => {
				if (!cancelled) setPrepared({ path: allowedPath, src: convertFileSrc(allowedPath) });
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [resolved]);

	const reveal = () => {
		void revealItemInDir(prepared?.path ?? resolved).catch((error: unknown) => {
			toast.error(t("files.actionFailed", { action: t("files.actionReveal"), error: errMsg(error) }));
		});
	};

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-divider)] px-2.5 py-1 text-[11px]">
				<PathCopyButton path={resolved} displayPath={shortPath(resolved, home)} />
				<MaximizeToggleButton />
			</div>
			<div className="flex min-h-32 flex-1 items-center justify-center p-3 text-center text-xs text-[var(--text-60)]">
				{resolved.startsWith("~/") ? (
					<span>{t("files.cannotResolveTildePath", { path })}</span>
				) : failed ? (
					<div className="flex flex-col items-center gap-2">
						<span role="status">{t("files.videoPreviewFailed")}</span>
						<button type="button" onClick={reveal} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[var(--text)] hover:bg-[var(--bg-hover)]">
							<FolderOpen size={13} aria-hidden />
							{t("files.actionReveal")}
						</button>
					</div>
				) : prepared ? (
					<VideoPlayer src={prepared.src} name={basename(path)} onError={() => setFailed(true)} />
				) : (
					<span>{t("files.loading")}</span>
				)}
			</div>
		</div>
	);
}

function TextBody({ tab }: { tab: FileTab }) {
	const { t } = useT();
	const buffer = useFileBuffer(tab.path);
	const { saved, draft, setDraft, error, external, saving, dirty } = buffer;
	const setMode = useFilePreview((s) => s.setMode);
	const home = useHomeDir();
	const sessionId = useUi((s) => s.selectedSessionId);
	const previewRef = useRef<HTMLDivElement>(null);
	const isMarkdown = /\.(md|markdown|mdx)$/i.test(tab.path);
	const isMermaid = /\.mmd$/i.test(tab.path);
	const isHtml = isHtmlPreviewPath(tab.path);
	const iframeRef = useRef<HTMLIFrameElement>(null);

	// Links clicked inside the opaque-origin preview are relayed here; only
	// http(s) from this frame is opened, in the system browser.
	useEffect(() => {
		if (!isHtml || tab.mode !== "preview") return;
		const onMessage = (e: MessageEvent) => {
			if (e.source !== iframeRef.current?.contentWindow) return;
			const url = relayedExternalUrl(e.data);
			if (url) void openUrl(url).catch((err: unknown) => toast.error(errMsg(err)));
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [isHtml, tab.mode]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				void buffer.save();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [buffer]);

	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-divider)] px-2.5 py-1 text-[11px]">
				<div className="flex shrink-0 items-center gap-1.5">
					<Segmented
						size="sm"
						aria-label={t("files.viewMode")}
						value={tab.mode}
						onChange={(mode) => setMode(tab.path, mode)}
						options={[
							{ value: "preview", label: t("files.tabPreview") },
							{ value: "edit", label: t("files.tabEdit") },
						]}
					/>
					{dirty && (
						<span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
							{t("files.unsaved")}
						</span>
					)}
				</div>
				<PathCopyButton path={tab.path} displayPath={shortPath(tab.path, home)} />
				<div className="flex shrink-0 items-center gap-0.5">
					<button
						type="button"
						title={t("files.saveShortcut")}
						aria-label={t("common.save")}
						disabled={!dirty || saving}
						onClick={() => void buffer.save()}
						className={
							dirty || tab.mode === "edit"
								? `flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 transition-colors disabled:opacity-40 ${
										dirty && !saving
											? "bg-[var(--accent)]/15 text-[var(--accent)] hover:bg-[var(--accent)]/25"
											: "text-neutral-300 hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
									}`
								: "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-40"
						}
					>
						<Save size={13} className="shrink-0" />
						{(dirty || tab.mode === "edit") && <span>{t("common.save")}</span>}
					</button>
					<button
						type="button"
						title={t("files.reloadFromDisk")}
						aria-label={t("editor.reload")}
						onClick={() => void buffer.reload()}
						className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-300 transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
					>
						<RefreshCw size={13} />
					</button>
					<MaximizeToggleButton />
					<ExternalActions path={tab.path} isHtml={isHtml} />
				</div>
			</div>

			{error && (
				<div className="shrink-0 select-text whitespace-pre-wrap break-words border-b border-[var(--border-divider)] px-3 py-2 text-xs text-rose-400">
					{error}
				</div>
			)}
			{external && (
				<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-800/60 bg-amber-950/40 px-3 py-1.5 text-xs text-amber-200">
					<span className="flex-1">{t("files.fileModifiedOnDisk")}</span>
					<button type="button" onClick={() => void buffer.reload()} className="rounded bg-amber-800/60 px-2 py-0.5 hover:bg-amber-700/60">
						{t("editor.reload")}
					</button>
					<button type="button" onClick={buffer.dismissExternal} className="px-1.5 text-amber-300/80">
						{t("files.keepMyChanges")}
					</button>
				</div>
			)}

			{saved === null && !error ? (
				<div className="py-6 text-center text-xs text-[var(--text-40)]">{t("files.loading")}</div>
			) : tab.mode === "edit" ? (
				<div className="min-h-0 flex-1 overflow-hidden [&_.cm-editor]:h-full [&_.cm-editor]:bg-neutral-950 [&_.cm-scroller]:font-mono [&_.cm-scroller]:text-xs">
					<Suspense fallback={<div className="py-6 text-center text-xs text-[var(--text-40)]">{t("files.loadingEditor")}</div>}>
						<FileEditor path={tab.path} value={draft} onChange={setDraft} />
					</Suspense>
				</div>
			) : (
                <div ref={previewRef} className={`${isHtml ? "min-h-0 flex-1 overflow-hidden" : "min-h-0 flex-1 overflow-auto px-4 py-3"} relative`}>
					{isMarkdown ? (
						<Markdown text={draft} cwd={tab.cwd ?? tab.path.replace(/\/[^/]*$/, "")} />
					) : isMermaid ? (
						<MermaidBlock source={draft} />
					) : isHtml ? (
						<iframe
							ref={iframeRef}
							title={basename(tab.path)}
							srcDoc={buildHtmlPreviewDoc(tab.path, draft)}
							sandbox={HTML_PREVIEW_SANDBOX}
							referrerPolicy="no-referrer"
							className="h-full w-full border-0 bg-white"
						/>
					) : (
						<pre className="select-text whitespace-pre-wrap break-words font-mono text-[12px] leading-5 text-[var(--text-60)]">
							{draft}
						</pre>
					)}
                    {sessionId && <AnnotationMarkers sessionId={sessionId} containerRef={previewRef} docFile={tab.path} />}
                    {sessionId && <SelectionToolbar sessionId={sessionId} containerRef={previewRef} docFile={tab.path} />}
				</div>
			)}
		</div>
	);
}

function SniffedFileBody({ tab }: { tab: FileTab }) {
	const [isImage, setIsImage] = useState<boolean | null>(tab.isImage ?? null);
	useEffect(() => {
		if (tab.isImage !== undefined) {
			setIsImage(tab.isImage);
			return;
		}
		let cancelled = false;
		void validatePath(tab.path)
			.then((c) => {
				if (!cancelled) setIsImage(!!c.isImage);
			})
			.catch(() => {
				if (!cancelled) setIsImage(false);
			});
		return () => {
			cancelled = true;
		};
	}, [tab.path, tab.isImage]);

	if (isImage === null) return null;
	return isImage ? <ImageBody path={tab.path} /> : <TextBody tab={tab} />;
}

export function FilePreviewPanel() {
	const { t } = useT();
	const tabs = useFilePreview((s) => s.tabs);
	const activePath = useFilePreview((s) => s.activePath);
	const active = tabs.find((t) => t.path === activePath) ?? tabs[0] ?? null;

	if (!active) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-40)]">
				<FileText size={20} className="text-neutral-500" />
				<div>{t("files.noOpenFile")}</div>
				<div className="text-[11px]">{t("files.clickPathToPreview")}</div>
			</div>
		);
	}

	const kind = previewKind(active.path);
	const isImageByExt = kind === "image" && !isHtmlPreviewPath(active.path);
	return (
		<React.Fragment key={active.path}>
			{kind === "video" ? (
				<VideoBody path={active.path} />
			) : isImageByExt || active.isImage ? (
				<ImageBody path={active.path} />
			) : kind === "external" ? (
				<SniffedFileBody tab={active} />
			) : (
				<TextBody tab={active} />
			)}
		</React.Fragment>
	);
}
