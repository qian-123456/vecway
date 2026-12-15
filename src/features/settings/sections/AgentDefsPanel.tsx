/**
 * Settings ▸ 子代理 ▸ 子代理提示词与定义:
 * Browse, configure and edit prompt definitions for built-in and custom subagents (scout, task, reviewer, etc.)
 * in ~/.omp/agent/agents/<name>.md or <project>/.omp/agents/<name>.md.
 *
 * The header states how OMP picks a definition (project → global → built-in, whole-file, first wins)
 * and every row says which version is actually in use, so users never have to work that out themselves.
 */

import clsx from "clsx";
import { ChevronDown, ChevronRight, FilePlus2, Plus, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../../stores/language";
import { useHomeDir } from "../../../lib/hooks";
import { type DefinitionChange, fsReadDir, ompAgentDefinitionChange, ompAgentDirs, ompAgentRead, ompAgentWrite } from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { formatTokenEstimate } from "../../../lib/tokenEstimate";
import { FileEditor } from "../FileEditor";
import { describeFileCommandError } from "../fileEditorLogic";
import { DefinitionActions } from "../DefinitionActions";
import { RoleScopeBar, useRoleScope } from "../modelRoleScope";
import { scopeDisplayName } from "../modelTemplates/logic";
import { Notice } from "../../../components/Notice";
import { Button, Chip, SectionHeader, SettingsCard } from "../ui";
import { useOmpConfigStore } from "../ompConfigStore";
import {
	getAgentLayerLabel,
	type AgentContents,
	type AgentEntry,
	type AgentScope,
	buildAgentEntries,
	extractFrontmatterSummary,
	isAgentFileName,
	resolveAgentLayer,
} from "./agentDefs";
import { NewAgentForm } from "./NewAgentForm";

async function listAgentFiles(dir: string | null): Promise<string[]> {
	if (!dir) return [];
	return fsReadDir(dir).then(
		(list) => list.filter((d) => !d.isDir && isAgentFileName(d.name)).map((d) => d.name),
		() => [],
	);
}

export function AgentDefsPanel() {
	const { t } = useT();
	const roleScope = useRoleScope();
	/**
	 * Project whose `.omp/agents` is listed or checked for shadowing: the picked project on the 项目 tab,
	 * otherwise the session's project (the picker is hidden on 全局, so nothing else would be visible).
	 */
	const cwd = roleScope.scope === "project" ? roleScope.pick : roleScope.sessionCwd;
	const projectName = cwd === null ? "" : scopeDisplayName(cwd, roleScope.projects);
	const home = useHomeDir();

	const effectiveScope: AgentScope = roleScope.scope === "project" && cwd ? "project" : "global";
	const [contents, setContents] = useState<AgentContents>({});
	const [stamps, setStamps] = useState<Record<string, string | null>>({});
	const [dirs, setDirs] = useState<{ cwd: string | null; global: string; project: string | null } | null>(null);
	const latest = useRef({ cwd, effectiveScope });
	latest.current = { cwd, effectiveScope };
	const refreshId = useRef(0);
	/** File names per layer; null while loading. */
	const [globalNames, setGlobalNames] = useState<string[] | null>(null);
	const [projectNames, setProjectNames] = useState<string[] | null>(null);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [creatingCustom, setCreatingCustom] = useState(false);
	const editorRef = useRef<HTMLDivElement | null>(null);

	const globalDir = dirs?.cwd === cwd ? dirs.global : null;
	const projectDir = dirs?.cwd === cwd ? dirs.project : null;
	const dir = effectiveScope === "global" ? globalDir : projectDir;
	const hereNames = effectiveScope === "global" ? globalNames : projectNames;
	const entries = useMemo(() => (dir ? buildAgentEntries(dir,
		effectiveScope === "project" ? [...(hereNames ?? []), ...(globalNames ?? [])] : hereNames ?? [], t) : []),
		[dir, hereNames, globalNames, effectiveScope, t]);
	const expanded = entries.find((e) => e.id === expandedId) ?? null;
	const expandedFile = expanded ? `${expanded.name}.md` : null;
	const previewPath = expandedFile && effectiveScope === "project" && globalDir &&
		!projectNames?.includes(expandedFile) && globalNames?.includes(expandedFile)
		? `${globalDir}/${expandedFile}` : null;
	const editorPath = previewPath ?? expanded?.path ?? "";

	const refresh = useCallback(async () => {
		if (latest.current.cwd !== cwd || latest.current.effectiveScope !== effectiveScope) return;
		const id = ++refreshId.current;
		const current = () => id === refreshId.current && latest.current.cwd === cwd && latest.current.effectiveScope === effectiveScope;
		try {
			const paths = await ompAgentDirs(cwd);
			if (!current()) return;
			const [g, p] = await Promise.all([listAgentFiles(paths.global), listAgentFiles(paths.project)]);
			const currentDir = effectiveScope === "global" ? paths.global : paths.project;
			const local = effectiveScope === "global" ? g : p;
			const reads = await Promise.all(currentDir ? local.map(async (name) => {
				const path = `${currentDir}/${name}`;
				return [path, await ompAgentRead(path)] as const;
			}) : []);
			if (!current()) return;
			setDirs({ cwd, ...paths });
			setGlobalNames(g);
			setProjectNames(p);
			setContents(Object.fromEntries(reads.map(([path, read]) => [path, read.content])));
			setStamps(Object.fromEntries(reads.map(([path, read]) => [path, read.stamp])));
			setError(null);
		} catch (e) {
			if (current()) setError(describeFileCommandError(e));
		}
	}, [cwd, effectiveScope]);

	useEffect(() => {
		setContents({});
		setGlobalNames(null);
		setProjectNames(null);
		setStamps({});
		setExpandedId(null);
		setCreatingCustom(false);
		void refresh();
	}, [refresh]);

	useEffect(() => {
		if (!expandedId) return;
		const frame = requestAnimationFrame(() => {
			editorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
		});
		return () => cancelAnimationFrame(frame);
	}, [expandedId]);

	const layerWord = getAgentLayerLabel(effectiveScope, t);

	const handleCreate = async (entry: AgentEntry) => {
		try {
			const inherited = effectiveScope === "project" && globalDir && globalNames?.includes(`${entry.name}.md`)
				? (await ompAgentRead(`${globalDir}/${entry.name}.md`)).content
				: null;
			await ompAgentWrite(entry.path, inherited ?? entry.starter, null);
			await refresh();
			if (latest.current.cwd === cwd && latest.current.effectiveScope === effectiveScope) setExpandedId(entry.id);
			toast.success(t("agentDefs.rows.createdSuccess", { name: entry.name, layer: layerWord }));
		} catch (e) {
			toast.error(t("agentDefs.rows.createFailed", { error: describeFileCommandError(e) }));
		}
	};

	const handleCreatedCustom = async (name: string) => {
		setCreatingCustom(false);
		await refresh();
		if (latest.current.cwd === cwd && latest.current.effectiveScope === effectiveScope) setExpandedId(name);
		toast.success(t("agentDefs.rows.customCreatedSuccess", { name }));
	};
	const takenNames = useMemo(() => new Set(entries.map((e) => e.name)), [entries]);
	/** 「让 AI 帮我写」 runs where the file goes: the project, else the session's project, else home. */
	const aiCwd = effectiveScope === "project" ? cwd : (roleScope.sessionCwd ?? home);

	const load = useCallback(() => ompAgentRead(editorPath), [editorPath]);
	const save = useCallback(
		(content: string, stamp: string | null) => ompAgentWrite(expanded?.path ?? "", content, stamp),
		[expanded?.path],
	);
	const changeDefinition = async (entry: AgentEntry, stamp: string, change: DefinitionChange) => {
		await ompAgentDefinitionChange(cwd, effectiveScope, entry.name, stamp, change);
		useOmpConfigStore.getState().invalidate();
		if (latest.current.cwd !== cwd || latest.current.effectiveScope !== effectiveScope) return;
		await refresh();
		if (change.action === "rename" && latest.current.cwd === cwd && latest.current.effectiveScope === effectiveScope) {
			setExpandedId(change.to);
		}
	};

	const renderRow = (e: AgentEntry) => {
		const loading = globalNames === null || projectNames === null;
		const filename = `${e.name}.md`;
		const layer = resolveAgentLayer({
			isBuiltin: e.isBuiltin,
			scope: effectiveScope,
			inGlobal: globalNames?.includes(filename) ?? false,
			inProject: projectNames?.includes(filename) ?? false,
			hasProject: cwd !== null,
		});
		const open = e.id === expandedId;
		const text = contents[e.path];
		const meta = typeof text === "string" ? extractFrontmatterSummary(text) : {};

		const inherited = effectiveScope === "project" && !layer.hereExists && layer.active === "global";
		const expandable = layer.hereExists || inherited || open;
		const canCreate = !loading && !layer.hereExists;
		const stamp = stamps[e.path];

		const summary = (
			<span className="min-w-0 flex-1">
				<span className="flex flex-wrap items-center gap-2">
					<code className="font-mono text-xs font-semibold text-[var(--text)]">{e.name}</code>
					{!e.isBuiltin && <Chip tone="neutral">{t("agentDefs.rows.customTag")}</Chip>}
					{!loading && layer.active && (
						<Chip
							tone={layer.active === effectiveScope ? "success" : "neutral"}
							title={t("agentDefs.rows.inUseHint")}
						>
							{t("agentDefs.rows.usingLayer", { layer: getAgentLayerLabel(layer.active, t) })}
						</Chip>
					)}
					{meta.model && (
						<Chip tone="neutral" title={t("agentDefs.rows.modelHint")}>
							{meta.model}
						</Chip>
					)}
					{meta.thinkingLevel && (
						<Chip tone="neutral" title={t("agentDefs.rows.modelHint")}>
							{t("agentDefs.rows.thinkingTag", { level: meta.thinkingLevel })}
						</Chip>
					)}
					{typeof text === "string" && text.trim() !== "" && <Chip>{formatTokenEstimate(text)}</Chip>}
				</span>
				<span className="mt-1 block text-[11px] text-[var(--text-muted)]">{meta.description || e.description}</span>
				{layer.shadowedBy && (
					<span className="mt-1 block text-[11px] text-[var(--status-warning)]">
						{t("agentDefs.rows.shadowedWarning", { project: projectName, layer: getAgentLayerLabel(layer.shadowedBy, t) })}
					</span>
				)}
			</span>
		);

		return (
			<div key={e.id} data-agent-row={e.id} data-testid={`agent-row-${e.id}`}>
				<div className="flex items-start">
					{expandable ? (
						<button
							type="button"
							onClick={() => setExpandedId(open ? null : e.id)}
							aria-expanded={open}
							aria-controls={open ? `agent-editor-${e.id}` : undefined}
							aria-label={open ? t("agentDefs.rows.collapseAria", { name: e.name }) : t(inherited ? "agentDefs.rows.viewInheritedAria" : "agentDefs.rows.viewAndEditAria", { name: e.name })}
							title={open ? t("agentDefs.rows.collapseAria", { name: e.name }) : inherited ? t("agentDefs.rows.viewInheritedAria", { name: e.name }) : t("agentDefs.rows.viewAndEditTitle", { name: e.name, path: e.path })}
							className={clsx(
								"flex min-w-0 flex-1 items-start gap-2 px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color-mix(in_srgb,var(--accent)_45%,transparent)]",
								open && "bg-[var(--bg-active-fill)] hover:bg-[var(--bg-active-fill)]",
							)}
						>
							{open ? (
								<ChevronDown size={13} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
							) : (
								<ChevronRight size={13} className="mt-0.5 shrink-0 text-[var(--text-muted)]" />
							)}
							{summary}
							<span className="hairline shrink-0 whitespace-nowrap rounded-lg bg-[var(--bg-active-fill)] px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
								{t(open ? "agentDefs.rows.collapse" : inherited ? "agentDefs.rows.viewInherited" : "agentDefs.rows.viewAndEdit")}
							</span>
						</button>
					) : (
						<div className="flex min-w-0 flex-1 items-start gap-2 px-4 py-2.5">{summary}</div>
					)}
					{canCreate && (
						<div className="py-2.5 pr-4">
							<Button
								icon={FilePlus2}
								aria-label={t("agentDefs.rows.createLayerAria", { name: e.name, layer: layerWord })}
								title={
									effectiveScope === "global"
										? t("agentDefs.rows.createLayerTitleGlobal", { path: e.path })
										: t("agentDefs.rows.createLayerTitleProject", { path: e.path, project: projectName })
								}
								onClick={() => void handleCreate(e)}
							>
								{t("agentDefs.rows.createLayer", { layer: layerWord })}
							</Button>
						</div>
					)}
				</div>
				{!open && layer.hereExists && stamp && (
					<div className="px-4 pb-2">
						<DefinitionActions
							key={`${effectiveScope}:${e.path}`}
							subject={t("settingsModels.subjectAgent", { name: e.name })}
							name={e.name}
							builtin={e.isBuiltin}
							inherits={effectiveScope === "project" && (globalNames?.includes(filename) ?? false)}
							change={(op) => changeDefinition(e, stamp, op)}
						/>
					</div>
				)}
				{open && (
					<div
						id={`agent-editor-${e.id}`}
						ref={editorRef}
						className="border-t border-[var(--border-divider)] bg-[var(--bg-panel)] pb-3 pt-3"
					>
						<FileEditor
							key={previewPath ? `agent:preview:${previewPath}` : `agent:${editorPath}`}
							fileKey={previewPath ? `agent:preview:${previewPath}` : `agent:${editorPath}`}
							path={editorPath}
							load={load}
							save={save}
							readOnly={inherited}
							bare
							createContent={inherited ? undefined : e.starter}
							savedToast={t("agentDefs.rows.editorSavedToast")}
							statusText={(loaded) => (loaded === null ? t("agentDefs.rows.statusMissing") : t("agentDefs.rows.statusExists", { layer: inherited ? getAgentLayerLabel("global", t) : layerWord }))}
							onChanged={() => void refresh()}
						/>
					</div>
				)}
			</div>
		);
	};

	return (
		<div data-jump={t("agentDefs.title")} className="scroll-mt-4 space-y-4">
			<SectionHeader
				title={t("agentDefs.title")}
				infoTip={t("agentDefs.desc")}
			/>

			<RoleScopeBar
				roleScope={roleScope}
				label={t("agentDefs.configScope")}
				projectTitle={t("agentDefs.projectVersionTitle")}
				description={null}
			/>

			{error && <Notice tone="danger">{error}</Notice>}

			<SettingsCard fieldId="subagentsList" clip>
				<div className="flex items-center justify-between gap-3 border-b border-[var(--border-divider)] px-4 py-2.5 bg-[var(--bg-card-subtle)]">
					<div className="flex min-w-0 items-center gap-2">
						<Sparkles size={14} className="shrink-0 text-[var(--text-muted)]" />
						<span className="text-xs font-medium text-[var(--text)]">{t("agentDefs.listTitle", { layer: layerWord })}</span>
					</div>
					{!creatingCustom && (
						<Button size="sm" variant="primary" icon={Plus} disabled={!dir} title={!dir ? t("agentDefs.workspaceDirNotDetermined") : undefined} onClick={() => setCreatingCustom(true)}>
							{t("agentDefs.newSubagent")}
						</Button>
					)}
				</div>
				{creatingCustom && dir && (
					<NewAgentForm
						dir={dir}
						scopeLabel={effectiveScope === "global" ? t("agentDefs.globalScopeLabel") : t("agentDefs.projectScopeLabel", { project: projectName })}
						taken={takenNames}
						aiCwd={aiCwd}
						onCreated={(name) => void handleCreatedCustom(name)}
						onCancel={() => setCreatingCustom(false)}
					/>
				)}

				<div className="divide-y divide-[var(--border-divider)]">{entries.map(renderRow)}</div>
			</SettingsCard>
		</div>
	);
}
