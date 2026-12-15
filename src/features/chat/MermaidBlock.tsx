/** Renders a closed ```mermaid fence as a diagram in the same framed card as
 * code blocks, with a 图表/源码 switch and a copy button for the source. */

import clsx from "clsx";
import React, { useEffect, useState } from "react";
import { CopyButton } from "../../components/CopyButton";
import { ImagePreviewModal } from "../../components/ImagePreviewModal";
import { useT } from "../../stores/language";
import { currentMermaidMode, renderMermaidSvg, svgViewBoxSize } from "./mermaidRender";

type RenderState =
	| { status: "loading" }
	| { status: "ready"; src: string; size: { width: number; height: number } | null }
	| { status: "error"; message: string };

/** Re-renders when the app switches between light and dark. */
function useColorMode(): "dark" | "light" {
	const [mode, setMode] = useState(currentMermaidMode);
	useEffect(() => {
		const obs = new MutationObserver(() => setMode(currentMermaidMode()));
		obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
		return () => obs.disconnect();
	}, []);
	return mode;
}

export const MermaidBlock = React.memo(function MermaidBlock({ source }: { source: string }) {
	const { t } = useT();
	const mode = useColorMode();
	const [state, setState] = useState<RenderState>({ status: "loading" });
	const [showSource, setShowSource] = useState(false);
	const [previewOpen, setPreviewOpen] = useState(false);

	useEffect(() => {
		let cancelled = false;
		setState((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
		renderMermaidSvg(source, mode).then(
			(svg) => {
				if (cancelled) return;
				setState({
					status: "ready",
					src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
					size: svgViewBoxSize(svg),
				});
			},
			(err: unknown) => {
				if (cancelled) return;
				setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [source, mode]);

	const sourceVisible = showSource || state.status === "error";
	const tab = (active: boolean) =>
		clsx(
			"whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] transition-colors",
			active
				? "border-[var(--line)] bg-[var(--ghost-hover)] text-[var(--text)]"
				: "border-transparent text-[var(--text-40)] hover:text-[var(--text)]",
		);

	return (
		<div className="group/codeblock my-2 overflow-hidden rounded-[10px] border border-[var(--line)] bg-[var(--well-bg)] text-[12px]">
			<div className="flex h-7 items-center justify-between border-b border-[var(--line)] px-3 font-mono text-[11px] text-[var(--text-40)]">
				<span className="truncate">mermaid</span>
				<div className="flex items-center gap-1">
					{state.status !== "error" && (
						<>
							<button type="button" aria-pressed={!showSource} className={tab(!showSource)} onClick={() => setShowSource(false)}>
								{t("chat.mermaid.diagram")}
							</button>
							<button type="button" aria-pressed={showSource} className={tab(showSource)} onClick={() => setShowSource(true)}>
								{t("chat.mermaid.source")}
							</button>
						</>
					)}
					<CopyButton
						text={source}
						label={t("common.copy")}
						copiedLabel={t("common.copied")}
						title={t("chat.mermaid.copySource")}
						resetMs={2000}
						className="flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-[var(--text-40)] opacity-0 transition-opacity hover:text-[var(--text)] focus:opacity-100 group-hover/codeblock:opacity-100"
					/>
				</div>
			</div>
			{state.status === "error" && (
				<div
					role="alert"
					className="select-text whitespace-pre-wrap break-words border-b border-[var(--line)] px-3 py-2 text-[12px] text-[var(--status-error)]"
				>
					{t("chat.mermaid.renderFailed", { message: state.message })}
				</div>
			)}
			{sourceVisible ? (
				<pre className="overflow-x-auto p-3 font-mono text-[12px] leading-5">
					<code>{source}</code>
				</pre>
			) : state.status === "ready" ? (
				<div className="overflow-x-auto p-3">
					<button type="button" onClick={() => setPreviewOpen(true)} title={t("components.imageFullscreen")} className="mx-auto block max-w-full cursor-zoom-in">
						<img
							src={state.src}
							alt={t("chat.mermaid.alt")}
							draggable={false}
							onError={() =>
								setState((prev) =>
									prev.status === "ready" && prev.src === state.src
										? { status: "error", message: t("chat.mermaid.imageLoadFailed") }
										: prev,
								)
							}
							style={{ width: state.size?.width, maxWidth: "100%" }}
							className="block h-auto"
						/>
					</button>
				</div>
			) : (
				<div className="px-3 py-4 text-center text-[12px] text-[var(--text-40)]">{t("chat.mermaid.rendering")}</div>
			)}
			{previewOpen && state.status === "ready" && (
				<ImagePreviewModal images={[{ src: state.src, name: t("chat.mermaid.alt"), intrinsicSize: state.size ?? undefined, themeBackground: true }]} onClose={() => setPreviewOpen(false)} />
			)}
		</div>
	);
});
