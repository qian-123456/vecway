import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { BacklogExportAsset, BacklogItem, SessionMeta, Settings } from "../../lib/contracts";
import { copyText, errMsg } from "../../lib/dialogs";
import { backlogExportMarkdown } from "../../lib/ipc";
import { sessionDisplayName } from "../../lib/sessionName";
import { toast } from "../../lib/toast";
import { tNow } from "../../stores/language";
import { useSettings } from "../settings/store";
import { groupIdeasByProject, projectDisplayName, projectRoot } from "./ideasLogic";
import { refImagePaths } from "./ideaTokens";

const EXPORT_TOAST_TTL_MS = 6000;
const STORED_IMAGE_TAG = /\[图片:\s*([^\]]+?)\s*\]/g;

export interface IdeasExportTarget {
	/** Resolved target directory, or null when no project or custom directory is available. */
	dir: string | null;
	fileName: string;
	/** Default path passed to the save dialog or used directly when `directSave` is true. */
	defaultPath: string;
	/** True when a custom export directory is configured and "ask before saving" is off. */
	directSave: boolean;
}

export interface BuiltIdeasMarkdown {
	markdown: string;
	assets: BacklogExportAsset[];
}

function formatDateStamp(now: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function slugifyFileName(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[\\/:*?"<>|\s]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 48);
	return cleaned || "ideas";
}

function stripTrailingSlashes(dir: string): string {
	const trimmed = dir.trim();
	if (trimmed === "/" || trimmed === "~" || trimmed === "~/") return trimmed.replace(/\/+$/, "") || "/";
	return trimmed.replace(/\/+$/, "");
}

function joinPath(dir: string, fileName: string): string {
	const clean = stripTrailingSlashes(dir);
	return clean === "/" ? `/${fileName}` : `${clean}/${fileName}`;
}

function markdownTarget(path: string): string {
	return /[\s()]/.test(path) ? `<${path}>` : path;
}

function baseFileName(path: string, fallback: string): string {
	const seg = path.split(/[/\\]/).filter(Boolean).pop() ?? "";
	return seg || fallback;
}

/**
 * Determine the target directory, suggested filename, and whether to save
 * directly without a dialog based on the items, current project, and settings.
 */
export function resolveIdeasExportTarget(
	items: readonly BacklogItem[],
	currentProject: string | null,
	settings: Pick<Settings, "ideasExportDir"> | null | undefined,
	now: Date = new Date(),
): IdeasExportTarget {
	const roots = [...new Set(items.map((i) => projectRoot(i.projectDir)).filter((p): p is string => Boolean(p)))];
	const configured = settings?.ideasExportDir?.trim() ? stripTrailingSlashes(settings.ideasExportDir) : null;
	const fallbackDir = roots.length === 1 ? roots[0] : (projectRoot(currentProject) ?? currentProject ?? null);
	const dir = configured ?? fallbackDir;

	const date = formatDateStamp(now);
	const noun = items.length === 1 ? "idea" : "ideas";
	const fileName =
		roots.length === 1
			? `${slugifyFileName(projectDisplayName(roots[0]))}-${noun}-${date}.md`
			: `${noun}-${date}.md`;
	const defaultPath = dir ? joinPath(dir, fileName) : fileName;
	const directSave = Boolean(configured);

	return { dir, fileName, defaultPath, directSave };
}

/**
 * Render one or more backlog items into an agent-ready Markdown document.
 * Image tags resolve inline to their local disk paths so local coding agents can read them directly.
 */
export function buildIdeasMarkdown(
	items: readonly BacklogItem[],
	sessions: Record<string, SessionMeta>,
	now: Date = new Date(),
): BuiltIdeasMarkdown {
	const assets: BacklogExportAsset[] = [];
	let imgIndex = 0;

	const resolveImageLink = (rawPath: string): string => {
		const path = rawPath.trim();
		imgIndex += 1;
		const label = tNow("backlog.imageMarker", { index: imgIndex });
		return `![${label}](${markdownTarget(path)})`;
	};

	const renderBody = (item: BacklogItem): string => {
		const seen = new Set<string>();
		let body = item.text.replace(STORED_IMAGE_TAG, (_m, p: string) => {
			const clean = p.trim();
			seen.add(clean);
			return resolveImageLink(clean);
		});
		const legacyImages = refImagePaths(item.refs).filter((p) => !seen.has(p.trim()));
		if (legacyImages.length > 0) {
			const tail = legacyImages.map((p) => resolveImageLink(p)).join(" ");
			body = body.trim().length > 0 ? `${body.trimEnd()} ${tail}` : tail;
		}
		return body.replace(/\[(?:文件|File)(?:\s*#\d+)?:\s*([^\]]+?)\s*\]/gu, (_m, raw: string) => {
			const path = raw.trim();
			const label = baseFileName(path, path).replace(/[\[\]\\]/g, "\\$&");
			return `[${label}](${markdownTarget(path)})`;
		}).trim();
	};

	const renderContextLines = (item: BacklogItem, indent: string): string[] => {
		const out: string[] = [];
		for (const r of item.refs) {
			if (r.kind === "image") continue;
			if (r.kind === "session" && r.sessionId) {
				const meta = sessions[r.sessionId];
				if (meta) {
					const title = sessionDisplayName(meta);
					out.push(
						`${indent}- ${tNow("backlog.exportContextSession", { title, file: meta.file })}`,
					);
				} else {
					out.push(`${indent}- ${tNow("backlog.exportContextSessionFallback", { id: r.sessionId })}`);
				}
			} else if (r.kind === "file" && r.path) {
				out.push(
					`${indent}- ${
						r.lines
							? tNow("backlog.exportContextFileLines", { path: r.path, lines: r.lines })
							: tNow("backlog.exportContextFile", { path: r.path })
					}`,
				);
			} else if (r.text?.trim()) {
				const source = r.path
					? r.lines
						? ` (\`${r.path}\` L${r.lines})`
						: ` (\`${r.path}\`)`
					: "";
				const quote = r.text.trim().replace(/\n/g, `\n${indent}  > `);
				out.push(`${indent}- ${tNow("backlog.exportContextQuote", { source })}\n${indent}  > ${quote}`);
			}
		}
		return out;
	};

	const date = formatDateStamp(now);
	const kindLabel = (kind: BacklogItem["kind"]) => tNow(kind === "bug" ? "backlog.kindBug" : "backlog.kindIdea");

	if (items.length === 1) {
		const it = items[0];
		const lines: string[] = [
			`# ${tNow("backlog.exportSingleHeading", { kind: kindLabel(it.kind) })}`,
			"",
		];
		const proj = projectRoot(it.projectDir) ?? it.projectDir;
		if (proj) lines.push(`- ${tNow("backlog.exportMetaProject", { path: proj })}`);
		lines.push(`- ${tNow("backlog.exportMetaDate", { date })}`);
		lines.push("", tNow("backlog.exportSingleGuide"), "", renderBody(it));
		const ctx = renderContextLines(it, "");
		if (ctx.length > 0) {
			lines.push("", `## ${tNow("backlog.exportContextHeading")}`, ...ctx);
		}
		return { markdown: `${lines.join("\n").trimEnd()}\n`, assets };
	}

	const distinctProjects = [...new Set(items.map((i) => projectRoot(i.projectDir)))];
	const multiProject = distinctProjects.length > 1;
	const lines: string[] = [
		`# ${tNow("backlog.exportBatchHeading", { count: items.length })}`,
		"",
	];
	if (!multiProject && distinctProjects[0]) {
		lines.push(`- ${tNow("backlog.exportMetaProject", { path: distinctProjects[0] })}`);
	}
	lines.push(`- ${tNow("backlog.exportMetaDate", { date })}`, "", tNow("backlog.exportBatchGuide"));

	const groups = multiProject
		? groupIdeasByProject([...items], null)
		: [{ project: distinctProjects[0] ?? null, label: "", isCurrent: false, items: [...items] }];

	let seq = 0;
	for (const group of groups) {
		if (multiProject) {
			lines.push(
				"",
				`## ${
					group.project
						? tNow("backlog.exportProjectHeadingWithPath", { label: group.label, path: group.project })
						: tNow("backlog.exportProjectHeadingGlobal", { label: group.label })
				}`,
			);
		}
		for (const it of group.items) {
			seq += 1;
			const bodyLines = renderBody(it).split("\n");
			const first = bodyLines[0] ?? "";
			lines.push("", `- [ ] **${seq}. 【${kindLabel(it.kind)}】** ${first}`.trimEnd());
			for (const extra of bodyLines.slice(1)) {
				lines.push(extra.length > 0 ? `  ${extra}` : "");
			}
			const ctx = renderContextLines(it, "  ");
			if (ctx.length > 0) lines.push(...ctx);
		}
	}

	return { markdown: `${lines.join("\n").trimEnd()}\n`, assets };
}

/**
 * Export one or more backlog items to a Markdown file and surface a toast with
 * a one-click "Copy path" action. Never mutates item status.
 * Returns true when a file was written, false if the user cancelled or failed.
 */
export async function exportIdeasToMarkdown(
	items: readonly BacklogItem[],
	opts: {
		currentProject: string | null;
		sessions: Record<string, SessionMeta>;
	},
): Promise<boolean> {
	if (items.length === 0) return false;
	try {
		if (!useSettings.getState().settings) {
			await useSettings.getState().load();
		}
		const settings = useSettings.getState().settings;
		const target = resolveIdeasExportTarget(items, opts.currentProject, settings);
		const { markdown, assets } = buildIdeasMarkdown(items, opts.sessions);

		let savePath: string | null = null;
		let overwrite = false;
		if (target.directSave) {
			savePath = target.defaultPath;
			overwrite = false;
		} else {
			savePath = await saveDialog({
				title: tNow("backlog.exportDialogTitle"),
				defaultPath: target.defaultPath,
				filters: [{ name: "Markdown", extensions: ["md"] }],
			});
			overwrite = true;
		}
		if (!savePath) return false;

		const result = await backlogExportMarkdown(savePath, markdown, overwrite, assets);
		const savedName = baseFileName(result.path, target.fileName);
		const message =
			result.missingImages > 0
				? tNow("backlog.exportSuccessMissingImages", { name: savedName, missing: result.missingImages })
				: result.copiedImages > 0
					? tNow("backlog.exportSuccessWithImages", { name: savedName, images: result.copiedImages })
					: tNow("backlog.exportSuccess", { name: savedName });

		toast.success(message, EXPORT_TOAST_TTL_MS, {
			label: tNow("backlog.copyExportPath"),
			onClick: () => {
				void copyText(result.path, { label: tNow("backlog.copiedExportPath") }).catch((e: unknown) => {
					toast.error(tNow("backlog.exportFailed", { error: errMsg(e) }));
				});
			},
		});
		return true;
	} catch (err) {
		toast.error(tNow("backlog.exportFailed", { error: errMsg(err) }));
		return false;
	}
}
