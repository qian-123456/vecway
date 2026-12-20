/** [B] Codex-style tool row: leading muted kind icon, verb-first Chinese
 * label, dimmer object, and a trailing chevron that fades in on hover and
 * rotates when open. The body expands below, indented ps-6. */

import {
	Bot,
	ExternalLink,
	FileText,
	FolderOpen,
	Globe,
	Hourglass,
	Image as ImageIcon,
	ListTodo,
	type LucideIcon,
	MessageCircleQuestion,
	Pencil,
	Search,
	Terminal,
	Wrench,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { ToolOutputImage } from "../../lib/contracts";
import { useHomeDir } from "../../lib/hooks";
import { hasToolPrivacyRestored } from "../../lib/privacy";
import { openFileLink } from "../../stores/filePreview";
import { useSessions } from "../../stores/sessions";
import { diffCounts, DiffView, parseDiff } from "./DiffView";
import { toolFilePaths } from "./turnGrouping";
import { CopyButton } from "../../components/CopyButton";
import { errMsg } from "../../lib/dialogs";
import { toast } from "../../lib/toast";
import { PrivacyText } from "../privacy/SecretChip";
import { askResultSummary } from "./ask/askDriver";
import { ActivityHeader, ToolPrivacyRestored } from "./ActivityHeader";
import { isToolCardOpen, setToolCardOpen } from "./toolCardState";
import { ToolOutputGallery } from "./ToolOutputGallery";
import { useT, tNow } from "../../stores/language";
import type { ToolDetail } from "../../lib/contracts";
import { getToolDetail } from "../../lib/ipc";

export type ToolStatus = "running" | "done" | "error" | "called";

const asObj = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

const pick = (args: unknown, keys: string[]): string | undefined => {
	const o = asObj(args);
	for (const k of keys) {
		if (typeof o[k] === "string" && o[k]) return o[k] as string;
	}
	return undefined;
};

const FILE_KEYS = ["path", "file", "filePath", "target_file"];
const QUERY_KEYS = ["pattern", "query", "q", "regex", "search_query"];
const DIR_KEYS = ["dir", "folder", "directory", "root"];

type ToolFamily =
	| "read"
	| "search"
	| "find"
	| "list"
	| "run"
	| "edit"
	| "write"
	| "todo"
	| "web"
	| "task"
	| "wait"
	| "ask"
	| "other";

const TOOL_FAMILY: Record<string, ToolFamily> = {
	read: "read",
	read_file: "read",
	grep: "search",
	search: "search",
	search_files: "search",
	rg: "search",
	ast_grep: "search",
	glob: "find",
	find: "find",
	fd: "find",
	list: "list",
	ls: "list",
	list_files: "list",
	bash: "run",
	shell: "run",
	exec: "run",
	run: "run",
	command: "run",
	eval: "run",
	edit: "edit",
	edit_file: "edit",
	ast_edit: "edit",
	write: "write",
	write_file: "write",
	todo: "todo",
	todo_write: "todo",
	todowrite: "todo",
	webfetch: "web",
	web_fetch: "web",
	web_search: "web",
	task: "task",
	agent: "task",
	wait: "wait",
	wait_threads: "wait",
	await: "wait",
	ask: "ask",
};

/** Verb-first labels per status, Codex-style ("正在读取" / "已读取" / "运行失败"). */
const VERBS: Record<ToolFamily, { readonly doing: string; readonly did: string; readonly base: string }> = {
	read: {
		get doing() { return tNow("tools.verbs.readDoing"); },
		get did() { return tNow("tools.verbs.readDid"); },
		get base() { return tNow("tools.verbs.readBase"); },
	},
	search: {
		get doing() { return tNow("tools.verbs.searchDoing"); },
		get did() { return tNow("tools.verbs.searchDid"); },
		get base() { return tNow("tools.verbs.searchBase"); },
	},
	find: {
		get doing() { return tNow("tools.verbs.findDoing"); },
		get did() { return tNow("tools.verbs.findDid"); },
		get base() { return tNow("tools.verbs.findBase"); },
	},
	list: {
		get doing() { return tNow("tools.verbs.listDoing"); },
		get did() { return tNow("tools.verbs.listDid"); },
		get base() { return tNow("tools.verbs.listBase"); },
	},
	run: {
		get doing() { return tNow("tools.verbs.runDoing"); },
		get did() { return tNow("tools.verbs.runDid"); },
		get base() { return tNow("tools.verbs.runBase"); },
	},
	edit: {
		get doing() { return tNow("tools.verbs.editDoing"); },
		get did() { return tNow("tools.verbs.editDid"); },
		get base() { return tNow("tools.verbs.editBase"); },
	},
	write: {
		get doing() { return tNow("tools.verbs.writeDoing"); },
		get did() { return tNow("tools.verbs.writeDid"); },
		get base() { return tNow("tools.verbs.writeBase"); },
	},
	todo: {
		get doing() { return tNow("tools.verbs.todoDoing"); },
		get did() { return tNow("tools.verbs.todoDid"); },
		get base() { return tNow("tools.verbs.todoBase"); },
	},
	web: {
		get doing() { return tNow("tools.verbs.webDoing"); },
		get did() { return tNow("tools.verbs.webDid"); },
		get base() { return tNow("tools.verbs.webBase"); },
	},
	task: {
		get doing() { return tNow("tools.verbs.taskDoing"); },
		get did() { return tNow("tools.verbs.taskDid"); },
		get base() { return tNow("tools.verbs.taskBase"); },
	},
	wait: {
		get doing() { return tNow("tools.verbs.waitDoing"); },
		get did() { return tNow("tools.verbs.waitDid"); },
		get base() { return tNow("tools.verbs.waitBase"); },
	},
	ask: {
		get doing() { return tNow("tools.verbs.askDoing"); },
		get did() { return tNow("tools.verbs.askDid"); },
		get base() { return tNow("tools.verbs.askBase"); },
	},
	other: {
		get doing() { return tNow("tools.verbs.otherDoing"); },
		get did() { return tNow("tools.verbs.otherDid"); },
		get base() { return tNow("tools.verbs.otherBase"); },
	},
};

function toolFamily(name: string): ToolFamily {
	return TOOL_FAMILY[name.toLowerCase()] ?? "other";
}

/** Leading kind icon per tool family (Codex `agent-activity` icons). */
const FAMILY_ICON: Record<ToolFamily, LucideIcon> = {
	read: FileText,
	search: Search,
	find: Search,
	list: FolderOpen,
	run: Terminal,
	edit: Pencil,
	write: Pencil,
	todo: ListTodo,
	web: Globe,
	task: Bot,
	wait: Hourglass,
	ask: MessageCircleQuestion,
	other: Wrench,
};

export function toolIcon(name: string): LucideIcon {
	return FAMILY_ICON[toolFamily(name)];
}

/** Human-readable detail (the dimmed object after the verb). */
function toolDetail(
	family: ToolFamily,
	name: string,
	args: unknown,
	intent: string | null,
): string {
	if (intent) return intent;
	switch (family) {
		case "run":
			return pick(args, ["command", "cmd"]) ?? "";
		case "search":
			return (
				pick(args, QUERY_KEYS) ??
				pick(args, [...FILE_KEYS, ...DIR_KEYS]) ??
				""
			);
		case "find":
		case "list":
			return (
				pick(args, [...QUERY_KEYS, ...FILE_KEYS, ...DIR_KEYS]) ?? ""
			);
		case "read":
		case "edit":
		case "write":
			return pick(args, FILE_KEYS) ?? "";
		case "web":
			return pick(args, ["url", "uri", "query"]) ?? "";
		case "todo":
		case "wait":
		case "ask":
			return "";
		case "task": {
			const desc = pick(args, ["task", "description", "name"]);
			return desc ?? "";
		}
		default: {
			const first = pick(args, [...FILE_KEYS, ...QUERY_KEYS]);
			if (first) return first;
			const json = JSON.stringify(args);
			if (!json || json === "{}") return "";
			return json.length > 60 ? `${json.slice(0, 60)}…` : name;
		}
	}
}

/** +/- line counts of a tool diff; same parse (and numbers) as the DiffView body. */
function diffStat(diff: string | null): { adds: number; dels: number } | null {
	if (!diff) return null;
	const { adds, dels } = diffCounts(parseDiff(diff));
	return adds + dels > 0 ? { adds, dels } : null;
}

/** Only real filesystem paths get an open button; `proc://…` style URIs don't. */
function openableFile(path: string): boolean {
	return !/^(?!file:)[a-z][a-z0-9+.-]*:\/\//i.test(path);
}

// OMP's loadInMemoryImageInput + formatDimensionNote describe the model input.
// Match complete protocol lines only: an error or any other output is still useful.
const READ_IMAGE_NOTE = /^Read (?:image|SVG) file \[image\/[\w.+-]+\](?: \(displayed as image\/[\w.+-]+\))?\r?(?:\n|$)/gm;
const IMAGE_SCALE_NOTE = /^\[Image: original \d+x\d+, displayed at \d+x\d+(?:\. Multiply coordinates by \d+\.\d+ to map to original image\.| with padding\. Subtract padding offset \(\d+, \d+\), then multiply x by \d+\.\d+ and y by \d+\.\d+ to map to original image coordinates\.)\]\r?(?:\n|$)/gm;

const EMPTY_SPLIT_ARGS = {
	restArgs: {} as Record<string, unknown>,
	longFields: [] as [string, string][],
};

/** Multi-line / long string args become their own mono blocks. */
function splitArgs(args: unknown, omitFile: boolean): {
	restArgs: Record<string, unknown>;
	longFields: [string, string][];
} {
	const restArgs: Record<string, unknown> = {};
	const longFields: [string, string][] = [];
	for (const [k, v] of Object.entries(asObj(args))) {
		if (omitFile && FILE_KEYS.includes(k)) continue;
		if (typeof v === "string" && (v.includes("\n") || v.length > 120)) longFields.push([k, v]);
		else restArgs[k] = v;
	}
	return { restArgs, longFields };
}

/** Hover-only ghost copy affordance for quiet blocks. */
function CopyGhostButton({ text, label }: { text: string; label: string }) {
	return (
		<CopyButton
			text={text}
			size={11}
			title={label}
			className="flex items-center gap-1 rounded px-1 py-0.5 text-[10px] text-[var(--text-30)] opacity-0 transition-opacity hover:text-[var(--text)] focus:opacity-100 group-hover/copy:opacity-100"
		/>
	);
}

/** Quiet bordered mono block used for command lines, output and payloads. */
function QuietMonoBlock({
	header,
	headerCopyText,
	headerCopyLabel,
	body,
	copyText: copyValue,
	copyLabel,
}: {
	header?: string;
	/** When set, the header has its own copy button for this text. */
	headerCopyText?: string;
	headerCopyLabel?: string;
	body: string;
	copyText?: string;
	copyLabel: string;
}) {
	const ownHeaderCopy = headerCopyText !== undefined;
	const bodyCopy = copyValue ?? body;
	return (
		<div className="group/copy overflow-hidden rounded-[10px] border border-[var(--line)] bg-[var(--well-bg)]">
			{header !== undefined && (
				<div
					className={clsx(
						"flex items-start justify-between gap-2 px-2.5 py-1",
						body !== "" && "border-b border-[var(--line)]",
					)}
				>
					<span className="max-h-32 min-w-0 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--text-40)]">
						<PrivacyText text={header} matchValues />
					</span>
					<CopyGhostButton
						text={ownHeaderCopy ? headerCopyText : bodyCopy}
						label={ownHeaderCopy ? (headerCopyLabel ?? copyLabel) : copyLabel}
					/>
				</div>
			)}
			{body !== "" && (
				<div className="relative">
					{(header === undefined || ownHeaderCopy) && bodyCopy.trim() !== "" && (
						<div className="absolute right-1 top-1">
							<CopyGhostButton text={bodyCopy} label={copyLabel} />
						</div>
					)}
					<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-2.5 py-1.5 font-mono text-[11px] leading-5 text-[var(--text-60)]">
						<PrivacyText text={body} matchValues />
					</pre>
				</div>
			)}
		</div>
	);
}

export function toolActivityLabel(
	name: string,
	args: unknown,
	intent: string | null,
	status: ToolStatus,
): { verb: string; object: string; objectIsCode: boolean } {
	const family = toolFamily(name);
	const verbs = VERBS[family];
	const verb =
		status === "error"
			? tNow("tools.verbs.failed")
			: status === "running"
				? verbs.doing
				: status === "done"
					? verbs.did
					: verbs.base;
	// omp intents are natural-language ("Checking port 1422"); raw paths and
	// commands read better in mono.
	return {
		verb,
		object: toolDetail(family, name, args, intent),
		objectIsCode: !intent,
	};
}

/** `ask` results render as a compact Q→A summary instead of raw output. */
export const ToolCard = memo(function ToolCard(
	props: Parameters<typeof ToolCardBodyImpl>[0],
) {
	const qa = props.name === "ask" ? askResultSummary(props.details) : null;
	if (!qa) return <ToolCardBody {...props} />;
	const privacyRestored = props.status === "done" && hasToolPrivacyRestored(props.details);
	return (
		<div className="my-px flex flex-col">
			{qa.map((p, i) => (
				<ActivityHeader
					key={`${i}:${p.question}`}
					icon={MessageCircleQuestion}
					label={tNow("tools.ask.asked")}
					object={`${p.question} → ${p.answer || tNow("tools.ask.unanswered")}`}
					accessory={i === 0 && privacyRestored ? <ToolPrivacyRestored /> : undefined}
				/>
			))}
		</div>
	);
});

function ToolCardBodyImpl({
	sessionId,
	name,
	args: initialArgs,
	intent,
	status,
	output: initialOutput,
	details: initialDetails,
	images: initialImages,
	bodyOmitted,
	argsOmitted,
	textChars,
	diffAdds,
	diffDels,
	imageCount,
	detailRevision,
	expanded,
	callId,
	startedAt: _startedAt,
	endedAt: _endedAt,
}: {
	sessionId: string;
	name: string;
	args?: unknown;
	intent?: string | null;
	status: ToolStatus;
	output?: string;
	details?: unknown;
	images?: ToolOutputImage[];
	bodyOmitted?: boolean;
	argsOmitted?: boolean;
	textChars?: number;
	diffAdds?: number;
	diffDels?: number;
	imageCount?: number;
	detailRevision?: number;
	expanded?: boolean;
	/** Stable call id; keys the remembered open state. */
	callId?: string;
	startedAt?: number;
	endedAt?: number;
}) {
	const { t } = useT();
	// Codex keeps every tool row collapsed to one line; failures show via the
	// header's error tone, not by dumping the body open mid-run.
	const openKey = callId ? `${sessionId}:${callId}` : undefined;
	const [open, setOpen] = useState(
		expanded === true || (openKey !== undefined && isToolCardOpen(openKey)),
	);
	const [detail, setDetail] = useState<ToolDetail | null>(null);
	const [loading, setLoading] = useState(false);
	const [detailError, setDetailError] = useState<string | null>(null);
	const lastFetchAt = useRef(0);
	useEffect(() => {
		if (!open) {
			setDetail(null);
			setDetailError(null);
			setLoading(false);
			return;
		}
		if (!(bodyOmitted || argsOmitted) || !callId) return;
		let cancelled = false;
		const fetchDetail = () => {
			lastFetchAt.current = Date.now();
			setLoading(true);
			getToolDetail(sessionId, callId).then((value) => {
				if (!cancelled) { setDetail(value); setDetailError(null); }
			}).catch((error) => {
				if (!cancelled) setDetailError(errMsg(error));
			}).finally(() => {
				if (!cancelled) setLoading(false);
			});
		};
		const delay = status === "running" ? Math.max(0, 400 - (Date.now() - lastFetchAt.current)) : 0;
		const timer = setTimeout(fetchDetail, delay);
		return () => { cancelled = true; clearTimeout(timer); };
	}, [open, bodyOmitted, argsOmitted, sessionId, callId, textChars, imageCount, detailRevision, status]);
	const args = detail?.args ?? initialArgs;
	const output = detail ? detail.text : initialOutput;
	const details = detail ? detail.details : initialDetails;
	const images = detail ? detail.images : initialImages;
	const count = imageCount ?? images?.length ?? 0;
	const cwd = useSessions((s) => s.sessions[sessionId]?.cwd ?? null);
	const home = useHomeDir();

	useEffect(() => {
		if (expanded !== undefined) {
			setOpen(expanded);
		}
	}, [expanded]);

	// Remember the open state per call: a lone card can be remounted when its
	// neighbours fold into a group, and must come back as the user left it.
	useEffect(() => {
		if (openKey === undefined) return;
		setToolCardOpen(openKey, open);
	}, [open, openKey]);

	const det = asObj(details);
	const diff = typeof det.diff === "string" ? det.diff : null;
	const files = toolFilePaths(args);
	const family = toolFamily(name);
	const readImages = family === "read" && Boolean(images?.length) && status !== "error";
	const file = files[0];
	const command = pick(args, ["command", "cmd"]);
	const { verb, object, objectIsCode } = toolActivityLabel(
		name,
		args,
		intent ?? null,
		status,
	);
	const stat = useMemo(() => diff ? diffStat(diff) : diffAdds || diffDels ? { adds: diffAdds ?? 0, dels: diffDels ?? 0 } : null, [diff, diffAdds, diffDels]);
	// Only the expanded body needs the split; skip it while collapsed.
	const { restArgs, longFields } = useMemo(
		() => (open ? splitArgs(args, readImages && files.length > 0) : EMPTY_SPLIT_ARGS),
		[args, open, readImages, files.length],
	);
	// An empty `{}` payload is noise, and a wait call has nothing to show but
	// its description.
	const hasArgsBody =
		args !== undefined &&
		family !== "wait" &&
		!(typeof args === "object" && args !== null && Object.keys(args).length === 0);

	const hasBody = Boolean(
		bodyOmitted || argsOmitted || (textChars ?? 0) > 0 || count > 0 ||
		command ||
			file ||
			diff ||
			output ||
			images?.length ||
			(name === "write" && typeof asObj(args).content === "string") ||
			hasArgsBody,
	);

	const renderResult = (previewsAvailable: boolean) => {
		const previewRead = readImages && previewsAvailable;
		const text = previewRead ? output?.replace(READ_IMAGE_NOTE, "").replace(IMAGE_SCALE_NOTE, "") : output;
		return (
			<>
				{!command && files.map((f) => previewRead && object === f ? null : (
					<div
						key={f}
						className="group/copy flex items-start justify-between gap-2 rounded-[10px] border border-[var(--line)] bg-[var(--well-bg)] px-2.5 py-1"
					>
						<span className="min-w-0 whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--text-60)]">
							{f}
						</span>
						{openableFile(f) && (
							<button
								type="button"
								onClick={async () => {
									try {
										await openFileLink(f, { cwd, home });
									} catch (e) {
										toast.error(t("tools.file.openFailed", { error: errMsg(e) }));
									}
								}}
								className="flex shrink-0 items-center rounded px-1 py-0.5 text-[var(--text-30)] opacity-0 transition-opacity hover:text-[var(--text)] focus:opacity-100 group-hover/copy:opacity-100"
								title={t("tools.file.open")}
								aria-label={t("tools.file.open")}
							>
								<ExternalLink size={11} />
							</button>
						)}
					</div>
				))}
				{diff && <DiffView diff={diff} file={file} sessionId={sessionId} />}
				{!command && text && (!previewRead || text.trim()) && (
					<QuietMonoBlock body={text} copyLabel={t("tools.copy.output")} />
				)}
			</>
		);
	};

	return (
		<div className="my-px">
			<ActivityHeader
				icon={FAMILY_ICON[family]}
				label={verb}
				labelTitle={name}
				object={object}
				objectIsCode={objectIsCode}
				running={status === "running"}
				error={status === "error"}
				expandable={hasBody}
				open={open}
				onToggle={() => { if (open) setDetail(null); setOpen(!open); }}
				accessory={
					<>
						{count > 0 && (
							<span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-[var(--text-50)]">
								<ImageIcon size={12} aria-hidden />
								{t("tools.images.count", { count })}
							</span>
						)}
						{stat && status === "done" && (
							<span className="shrink-0 font-mono text-[11px] tabular-nums">
								<span className="text-[var(--status-success)]">+{stat.adds}</span>{" "}
								<span className="text-[var(--status-error)]">−{stat.dels}</span>
							</span>
						)}
						{status === "done" && hasToolPrivacyRestored(initialDetails) && <ToolPrivacyRestored />}
					</>
				}
			/>

			{open && hasBody && (
				<div className="flex flex-col gap-1.5 ps-6 pb-1 pt-0.5">
					{loading && <div className="text-[11px] text-[var(--text-40)]">正在加载</div>}
					{detailError && <div className="whitespace-pre-wrap break-words text-[var(--status-error)]">{detailError}</div>}
					{command && (
						<QuietMonoBlock
							header={`$ ${command}`}
							headerCopyText={command}
							headerCopyLabel={t("tools.copy.command")}
							body={output?.trim() ? output : loading || detailError || status === "running" || images?.length ? "" : t("tools.copy.noOutput")}
							copyText={output}
							copyLabel={t("tools.copy.output")}
						/>
					)}

					{images?.length ? (
						<ToolOutputGallery images={images} renderDetails={renderResult} />
					) : renderResult(false)}

					{name === "write" &&
						typeof asObj(args).content === "string" &&
						!output && (
							<QuietMonoBlock
								body={String(asObj(args).content)}
								copyLabel={t("tools.copy.writeContent")}
							/>
						)}

					{hasArgsBody &&
						!command &&
						name !== "write" &&
						!diff &&
						(files.length === 0 || longFields.length > 0) && (
							<>
								{Object.keys(restArgs).length > 0 && (
									<QuietMonoBlock
										body={JSON.stringify(restArgs, null, 2)}
										copyLabel={t("tools.copy.args")}
									/>
								)}
								{longFields.map(([key, value]) => (
									<QuietMonoBlock
										key={key}
										header={key}
										body={value}
										copyLabel={t("tools.copy.field", { field: key })}
									/>
								))}
							</>
						)}
				</div>
			)}
		</div>
	);
}

const ToolCardBody = memo(ToolCardBodyImpl);
