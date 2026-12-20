import {
	Bot,
	CircleAlert,
	ChevronRight,
	Check,
	FilePen,
	FileText,
	Globe,
	ListChecks,
	Lock,
	Search,
	SquareTerminal,
	Wrench,
	type LucideIcon,
} from "lucide-react";
import { memo, useState } from "react";
import type { ToolOutputImage } from "../../../../src/lib/contracts";
import toolsMessages from "../../../../src/lib/i18n/messages/tools";
import { inlineToolImageSrc } from "../../../../src/lib/toolOutputImages";
import { apiUrl } from "../../../core/api";
import { copyText } from "../../../core/lib/format";
import type { ToolItem } from "../../../core/types";
import { Button, CodeBlock, DiffView, looksLikeDiff, openImage, Spinner, toast } from "../../../ui";
import { prettyArgs, toolLine, type ToolKind } from "../lib/turns";
import { ImageThumb } from "./ImageThumb";

/** Open state survives remounts of the row. */
const openKeys = new Set<string>();
/** Very long results render in steps; 「显示全部」 always reveals the rest. */
const RESULT_CAP = 8000;
const TOOL_THUMB_LIMIT = 6;

export type ToolState = "run" | "ok" | "bad" | "none";

/** A persisted call without a result is only "running" while its turn is; otherwise it shows no state. */
export function toolState(t: ToolItem, turnRunning: boolean): ToolState {
	if (t.status === "error") return "bad";
	if (t.status === "running") return turnRunning ? "run" : "none";
	return "ok";
}

export function hasToolPrivacyReceipt(tool: ToolItem): boolean {
	return tool.status === "done" && tool.details?.vecwayPrivacyRestored === true;
}

export function ToolPrivacyReceipt() {
	return (
		<span className="inline-flex min-w-0 max-w-full items-start gap-1 text-[11px] leading-4 text-m-text-quiet">
			<Lock size={11} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
			<span className="min-w-0 [overflow-wrap:anywhere]">
				{toolsMessages[document.documentElement.lang === "en-US" ? "en-US" : "zh-CN"].privacyRestored}
			</span>
		</span>
	);
}

const KIND_ICON: Record<ToolKind, LucideIcon> = {
	shell: SquareTerminal,
	read: FileText,
	edit: FilePen,
	search: Search,
	web: Globe,
	agent: Bot,
	todo: ListChecks,
	other: Wrench,
};

function StateMark({ state }: { state: ToolState }) {
	if (state === "run") return <Spinner size={12} className="text-m-text-quiet" />;
	if (state === "bad")
		return (
			<span className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] text-m-danger">
				<CircleAlert size={13} strokeWidth={1.75} aria-hidden />
				失败
			</span>
		);
	if (state === "ok") return <Check size={13} strokeWidth={1.75} aria-label="完成" className="text-m-text-faint" />;
	return null;
}

function TruncatedNotice({
	total,
	expanded,
	onExpand,
}: {
	total: number;
	expanded: boolean;
	onExpand: () => void;
}) {
	if (expanded || total <= RESULT_CAP) return null;
	return (
		<button
			type="button"
			onClick={onExpand}
			className="mt-2 min-h-11 min-w-11 whitespace-nowrap rounded-m-pill bg-m-surface-2 px-4 text-m-xs text-m-text-2 active:opacity-80"
		>
			显示全部（共 {total} 字）
		</button>
	);
}

/** Monospace block: wraps (full text, no sideways scrolling for prose output). */
function Pre({ text, err }: { text: string; err?: boolean }) {
	const [all, setAll] = useState(false);
	const cut = !all && text.length > RESULT_CAP;
	return (
		<>
			<pre
				className={`m-selectable m-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-m-mono text-m-xs leading-5 ${err ? "text-m-danger" : "text-m-text-2"}`}
			>
				{cut ? text.slice(0, RESULT_CAP) : text}
			</pre>
			<TruncatedNotice total={text.length} expanded={all} onExpand={() => setAll(true)} />
		</>
	);
}

const CODE_LANGUAGES: Record<string, string> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	py: "python",
	rs: "rust",
	json: "json",
	sh: "bash",
	css: "css",
	html: "html",
	yaml: "yaml",
	yml: "yaml",
	sql: "sql",
};

/** Only structured or explicitly identified code uses CodeBlock; prose stays intact and bounded. */
function Result({ text, tool }: { text: string; tool: ToolItem }) {
	const [all, setAll] = useState(false);
	if (tool.status === "error") return <Pre text={text} err />;
	let lang = "";
	const trimmed = text.trimStart();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			const value: unknown = JSON.parse(text);
			if (value !== null && typeof value === "object") lang = "json";
		} catch {
			/* Non-JSON output remains plain unless the source identifies code. */
		}
	}
	if (!lang && /^(read|read_file)$/.test(tool.name) && tool.args && typeof tool.args === "object") {
		const args = tool.args as Record<string, unknown>;
		const path = String(args.path ?? args.file_path ?? args.file ?? args.filePath ?? "");
		const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
		if (ext) lang = CODE_LANGUAGES[ext] ?? "";
	}
	if (!lang) return <Pre text={text} />;
	const cut = !all && text.length > RESULT_CAP;
	const shown = cut ? text.slice(0, RESULT_CAP) : text;
	return (
		<>
			<CodeBlock code={shown} lang={lang} />
			<TruncatedNotice total={text.length} expanded={all} onExpand={() => setAll(true)} />
		</>
	);
}

const ToolImages = memo(function ToolImages({ images, sessionId }: { images: ToolOutputImage[]; sessionId: string }) {
	const srcFor = (image: ToolOutputImage) => image.path
		? apiUrl(`/sessions/${encodeURIComponent(sessionId)}/image?path=${encodeURIComponent(image.path)}`)
		: inlineToolImageSrc(image) ?? "";
	const openAt = (index: number) => {
		const gallery = images.map((image, i) => ({ src: srcFor(image), alt: `#${i + 1}` }));
		openImage(gallery[index], gallery, index);
	};
	return (
		<div className="flex flex-wrap items-center gap-1.5" data-no-longpress>
			{images.slice(0, TOOL_THUMB_LIMIT).map((image, i) => (
				<ImageThumb
					key={i}
					src={srcFor(image)}
					label={`#${i + 1}`}
					badge={images.length > 1 ? i + 1 : undefined}
					onOpen={() => openAt(i)}
					openOnError
				/>
			))}
			{images.length > TOOL_THUMB_LIMIT && (
				<Button size="sm" variant="ghost" onClick={() => openAt(TOOL_THUMB_LIMIT)}>
					查看其余 {images.length - TOOL_THUMB_LIMIT} 张图片
				</Button>
			)}
		</div>
	);
});

/**
 * One tool call inside an expanded 「已运行 N 个步骤」 group: icon, verb + target in a readable line and a quiet
 * status. Tap reveals arguments and result in an 18-radius surface block.
 */
export const ToolCard = memo(function ToolCard({
	id,
	sessionId,
	tool,
	state,
}: { id: string; sessionId: string; tool: ToolItem; state: ToolState }) {
	const openKey = `${sessionId}:${id}`;
	const [open, setOpen] = useState(openKeys.has(openKey));
	const toggle = () => {
		setOpen((o) => {
			if (o) openKeys.delete(openKey);
			else openKeys.add(openKey);
			return !o;
		});
	};
	const line = toolLine(tool.name, tool.args);
	const Icon = KIND_ICON[line.kind];
	const args = prettyArgs(tool.args);
	const imageCount = tool.images?.length ?? 0;
	const hasTextResult = !!tool.result || !!tool.diff || (!imageCount && tool.status !== "running");
	const hasResult = hasTextResult || imageCount > 0;
	const isError = state === "bad";
	const isRunning = state === "run";
	const privacyRestored = hasToolPrivacyReceipt(tool);
	const isCodeTarget = line.kind === "shell" || line.kind === "read" || line.kind === "edit";
	return (
		<div>
			<button
				type="button"
				onClick={toggle}
				aria-expanded={open}
				className="-mx-1.5 flex min-h-8 w-[calc(100%+12px)] items-center gap-1.5 rounded-m-sm px-1.5 py-1 text-left transition-colors duration-(--m-dur-fast) active:bg-m-surface-hover"
			>
				<Icon
					size={14}
					strokeWidth={1.75}
					aria-hidden
					className={`shrink-0 ${isError ? "text-m-danger" : "text-m-text-quiet"}`}
				/>
				<span className={`min-w-0 flex-1 ${privacyRestored ? "flex flex-wrap items-center gap-x-2" : ""}`}>
					<span className={`block min-w-0 truncate text-[13.5px] leading-6 ${isRunning ? "m-shimmer" : ""}`}>
						<span className={isError ? "text-m-danger" : "text-m-text-2"}>{line.verb}</span>
						{line.target && (
							<span
								className={`ml-1.5 text-m-text-quiet ${
									isCodeTarget ? "font-m-mono text-[12px]" : ""
								}`}
							>
								{line.target}
							</span>
						)}
					</span>
					{privacyRestored && <ToolPrivacyReceipt />}
				</span>
				{imageCount > 0 && <span className="shrink-0 whitespace-nowrap text-[11px] text-m-text-quiet">{imageCount} 张图片</span>}
				<span className="flex shrink-0 items-center">
					<StateMark state={state} />
				</span>
				<ChevronRight
					size={12}
					strokeWidth={1.75}
					aria-hidden
					className={`shrink-0 text-m-text-faint transition-transform duration-(--m-dur-fast) ${open ? "rotate-90" : ""}`}
				/>
			</button>
			{open && (
				<div className="mt-1 mb-2 space-y-2.5 rounded-m-md border border-m-border bg-m-card p-3 shadow-m-card">
					<div className="whitespace-nowrap font-m-mono text-[11px] text-m-text-quiet">{tool.name}</div>
					{args && (
						<div>
							<div className="mb-1 text-[11px] text-m-text-quiet">参数</div>
							<Pre text={args} />
						</div>
					)}
					{hasResult && (
						<div>
							<div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-m-text-quiet">
								<span>{tool.status === "error" ? "错误" : "结果"}</span>
								{hasTextResult && (
									<Button size="sm" variant="ghost" onClick={() => void copyText(tool.result || tool.diff || "").then((ok) => toast(ok ? "已复制" : "复制失败", { kind: ok ? "success" : "error" }))}>复制完整输出</Button>
								)}
							</div>
							{tool.diff ? (
								<div className="space-y-2">
									<DiffView diff={tool.diff} />
									{tool.result && tool.result.trim() !== tool.diff.trim() && !looksLikeDiff(tool.result) && (
										<Result text={tool.result} tool={tool} />
									)}
								</div>
							) : tool.result && looksLikeDiff(tool.result) ? (
								<DiffView diff={tool.result} />
							) : hasTextResult ? (
								<Result text={tool.result || "（无输出）"} tool={tool} />
							) : null}
							{tool.images && imageCount > 0 && (
								<div className={hasTextResult ? "mt-2" : undefined}>
									<ToolImages images={tool.images} sessionId={sessionId} />
								</div>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
});
