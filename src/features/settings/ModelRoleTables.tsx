/**
 * [D] Settings ▸ 模型角色: the single 「角色分配」 table. One collapsed line per
 * role or sub-agent (final model + thinking level); expanding a row shows the two
 * ways to configure it — 1 专属模型, 2 复用角色模型 — and an ⓘ panel with the exact
 * config fields and the priority order.
 *
 * Only the scope in `ctx.scope` is written. Choosing a value saves at once to that
 * single scope; each control shows pending / saved / error beside it, and a failed
 * write leaves the stored value as it was. Complex stored values (candidate lists,
 * `@role:level`, unknown) are shown verbatim and never rewritten unless picked over.
 */
import { Check, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../stores/language";
import { richT } from "./modelRoleScope";
import { ModelSelect } from "../../components/ModelSelect";
import { parseSelection } from "../../components/modelSelectLogic";
import { NativeSelect } from "../../components/NativeSelect";
import { errMsg } from "../../lib/dialogs";
import type { ModelOption } from "../../lib/models";
import { toast } from "../../lib/toast";
import type { ModelRoleDefinitionChange, ModelRoleDefinitionPreview } from "../../lib/ipc";
import { isServiceModelRole, modelRoleCompatibility, useModelKindCatalog } from "../../stores/modelKinds";
import {
	type AssignmentRow,
	type AssignmentScope,
	type AssignmentTable,
	checkAssignmentValue,
	matchesQuery,
	type PriorityStep,
	resolveRoleValue,
} from "./agentModelAssignments";
import { splitRoleValue } from "./modelRoles";
import { Button, Chip, MODEL_PICKER_BUTTON_CLASS } from "./ui";
import { ServiceRoleModelSelect } from "./ServiceRoleModelSelect";
import { RoleDefinitionActions } from "./RoleDefinitionActions";
import { useSettingsNav } from "./settingsNav";

/** Shared state and actions for the table (owned by AgentModelAssignmentsPanel). */
export interface AssignmentContext {
	/** The one scope shown and written by every control. */
	scope: AssignmentScope;
	/** Model catalog for the pickers; null while it is still loading. */
	models: ModelOption[] | null;
	/** Display name of the configured project (empty when none). */
	projectName: string;
	/** A session is selected (its model is the last priority level). */
	sessionSelected: boolean;
	/** Config file paths shown in the ⓘ panel. */
	globalPath: string;
	projectPath: string | null;
	/** Selected project directory, retained even while the global scope is active. */
	projectCwd: string | null;
	/** A backend write is queued or running; every control is locked. */
	busy: boolean;
	write: (scope: AssignmentScope, table: AssignmentTable, name: string, value: string | null) => Promise<void>;
	previewDefinition: (name: string, expected: string, change: ModelRoleDefinitionChange) => Promise<ModelRoleDefinitionPreview>;
	changeDefinition: (name: string, expected: string, change: ModelRoleDefinitionChange, token: string) => Promise<void>;
	/** Role map for the shown scope (global, or project merged over global). */
	roles: Record<string, string>;
	/** Callers of each role in the shown scope (`roleUsers`): agents, other roles, `cycleOrder`. */
	roleUsers: ReadonlyMap<string, readonly string[]>;
}

const THINKING_ZH: Record<string, string> = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
	auto: "auto",
};

const isLiteral = (v: string | null): boolean => v !== null && !v.startsWith("@");

function scopeLabelOf(ctx: AssignmentContext, t: (k: string) => string): string {
	return ctx.scope === "global" ? t("settingsModels.scopeGlobal") : ctx.projectName || t("settingsModels.scopeProject");
}

type SaveState = { status: "idle" } | { status: "pending" } | { status: "saved"; text: string } | { status: "error"; text: string };

function StatusLine({ state }: { state: SaveState }) {
	const { t } = useT();
	if (state.status === "pending") {
		return (
			<span role="status" className="flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
				<Loader2 className="h-3 w-3 animate-spin" aria-hidden />
				{t("settingsModels.saving")}
			</span>
		);
	}
	if (state.status === "saved") {
		return (
			<span role="status" className="flex items-center gap-1 text-[11px] text-[var(--status-success)]">
				<Check className="h-3 w-3" aria-hidden />
				{state.text}
			</span>
		);
	}
	if (state.status === "error") {
		return (
			<span role="alert" className="break-all text-[11px] text-[var(--status-error)]">
				{state.text}
			</span>
		);
	}
	return null;
}

/**
 * Always-mounted status slot under a control. Reserving a fixed-height line keeps the row
 * (and the dialog scroll height) identical whether the save status is shown or not.
 */
function StatusSlot({ state }: { state: SaveState }) {
	return (
		<div className="flex min-h-4 items-center">
			<StatusLine state={state} />
		</div>
	);
}

/** Pending / saved / error feedback for one control; `run` performs one write in ctx.scope. */
function useSave(ctx: AssignmentContext, table: AssignmentTable, name: string) {
	const { t } = useT();
	const [state, setState] = useState<SaveState>({ status: "idle" });
	const mounted = useRef(true);
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			window.clearTimeout(timer.current);
		};
	}, []);
	const locked = ctx.busy || state.status === "pending";
	const scopeLabel = scopeLabelOf(ctx, t);

	const run = async (value: string | null, doneText: string) => {
		setState({ status: "pending" });
		window.clearTimeout(timer.current);
		try {
			await ctx.write(ctx.scope, table, name, value);
			if (!mounted.current) return;
			setState({ status: "saved", text: doneText });
			timer.current = window.setTimeout(() => {
				if (mounted.current) setState({ status: "idle" });
			}, 2400);
		} catch (e) {
			const msg = errMsg(e);
			toast.error(t("settingsModels.saveRoleFailedToast", { name, error: msg }));
			if (mounted.current) setState({ status: "error", text: t("settingsModels.saveFailedKeepOld", { error: msg }) });
		}
	};
	return { state, locked, run, scopeLabel };
}

/** One of the two ways to set a row; the one in use is tinted and tagged, the other stays muted. */
function Step({ win, label, children }: { win: boolean; label: string; children: ReactNode }) {
	const { t } = useT();
	return (
		<div
			data-in-use={win ? "true" : undefined}
			className={`flex flex-wrap items-center gap-2.5 rounded-lg px-3 py-2 ${
				win ? "bg-[color-mix(in_srgb,var(--status-success)_8%,transparent)]" : "bg-[var(--well-bg)]/50"
			}`}
		>
			<span className={`w-24 shrink-0 text-xs font-medium ${win ? "text-[var(--text)]" : "text-[var(--text-muted)]"}`}>{label}</span>
			{children}
			{win && <Chip tone="success">{t("settingsModels.inUseBadge")}</Chip>}
		</div>
	);
}

interface RoleChoice {
	name: string;
	model: string | null;
}

function InfoPanel({ row, ctx }: { row: AssignmentRow; ctx: AssignmentContext }) {
	const { t } = useT();
	const code = (text: string) => <code className="rounded bg-[var(--well-bg)] px-1 font-mono text-[11px]">{text}</code>;
	const where = (path: string | null, layer: "global" | "project") =>
		t("settingsModels.configLayerTitle", { layer: layer === "global" ? t("settingsModels.scopeGlobal") : t("settingsModels.scopeProject"), path: path ? t("settingsModels.pathSuffix", { path }) : "" });

	if (row.kind === "role") {
		const roleField = `modelRoles.${row.name}`;
		const layers: { layer: "global" | "project"; value: string | null; path: string | null }[] = [
			{ layer: "global", value: row.globalValue, path: ctx.globalPath },
		];
		if (ctx.scope === "project") layers.push({ layer: "project", value: row.projectValue, path: ctx.projectPath });
		return (
			<div className="mt-2 space-y-1.5 rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs text-[var(--text)]">
				<div className="font-medium">{richT(t, "settingsModels.readWriteField", { field: code(roleField) })}</div>
				{layers.map((l) => (
					<div key={l.layer} className="text-[var(--text-muted)]">
						{t("settingsModels.currentValueLine", { where: where(l.path, l.layer) })}
						{l.value ? code(l.value) : <span className="text-[var(--text-dim)]">{t("settingsModels.notSet")}</span>}
					</div>
				))}
				<div className="text-[var(--text-dim)]">
					{richT(t, "settingsModels.roleFieldExplainer", { role: code(t("settingsModels.roleRefExample")) })}
					{row.name === "task" && t("settingsModels.taskRoleExplainer")}
				</div>
				{row.group === "custom" && <CustomRoleUsage name={row.name} users={ctx.roleUsers.get(row.name) ?? []} code={code} />}
			</div>
		);
	}

	const stepWhere = (s: PriorityStep): string => {
		if (s.level === 1 || s.level === 3) {
			if (s.layer) return where(s.layer === "global" ? ctx.globalPath : ctx.projectPath, s.layer);
			return s.level === 1
				? `${where(ctx.globalPath, "global")}${ctx.scope === "project" ? ` / ${where(ctx.projectPath, "project")}` : ""}`
				: where(ctx.globalPath, "global");
		}
		if (s.level === 2) return row.agentSource === "builtin" ? t("settingsModels.agentSourceBuiltin") : t("settingsModels.agentSourceCustom");
		return t("settingsModels.noConfigNeeded");
	};
	const stepValue = (s: PriorityStep): ReactNode => {
		if (s.error) {
			return (
				<span className="text-[var(--status-error)]">
					{s.value}{t("settingsModels.parenWrap", { text: s.error })}
				</span>
			);
		}
		if (s.value === null) return s.level === 4 && !ctx.sessionSelected ? t("settingsModels.sessionNotSelected") : t("settingsModels.notSet");
		if (s.value.startsWith("@")) return s.model ? `${s.value} → ${s.model}` : s.value;
		return s.value;
	};
	return (
		<div className="mt-2 space-y-1.5 rounded-lg hairline bg-[var(--well-bg)] p-3 text-xs text-[var(--text)]">
			<div className="font-medium">{t("settingsModels.whichModelTitle", { name: row.name })}</div>
			<ol className="list-decimal space-y-1 pl-5 text-[var(--text-muted)]">
				{row.steps.map((s) => (
					<li key={s.level} className={row.effective.level === s.level ? "text-[var(--text)]" : ""}>
						{code(s.field)} = {stepValue(s)} <span className="text-[var(--text-dim)]">{t("settingsModels.parenWrap", { text: stepWhere(s) })}</span>
						{s.level === 1 && row.projectShadowed && (
							<div className="text-[var(--status-warning)]">
								{richT(t, "settingsModels.projectShadowedNote", { value: code(row.projectOverride ?? ""), where: where(ctx.projectPath, "project") })}
							</div>
						)}
						{row.effective.level === s.level && <span className="ml-2 font-semibold text-[var(--status-success)]">{t("settingsModels.inUseCheck")}</span>}
					</li>
				))}
			</ol>
			<div className="text-[var(--text-dim)]">
				{richT(t, "settingsModels.layer1WriteExplainer", { field: code(`task.agentModelOverrides.${row.name}`), role: code(t("settingsModels.roleRefExample")) })}
			</div>
		</div>
	);
}

/** How a custom role gets called: OMP never runs it on its own, only through `@name` references. */
function CustomRoleUsage({ name, users, code }: { name: string; users: readonly string[]; code: (text: string) => ReactNode }) {
	const { t } = useT();
	return (
		<div className="space-y-1 border-t border-[var(--border-divider)] pt-1.5">
			<div className="font-medium">{t("settingsModels.customRoleWhenUsed")}</div>
			{users.length > 0 ? (
				<div className="text-[var(--text-muted)]">{t("settingsModels.customRoleUsersList", { users: users.join(t("settingsModels.listSep")) })}</div>
			) : (
				<div className="text-[var(--text-muted)]">{t("settingsModels.customRoleNoUsers")}</div>
			)}
			<div className="text-[var(--text-dim)]">
				{richT(t, "settingsModels.customRoleUsageExplainer", { role: code(`@${name}`), model: code(`model: "@${name}"`) })}
			</div>
		</div>
	);
}

/** The two numbered steps of one expanded row plus the ⓘ toggle. */
function RowEditor({
	row,
	ctx,
	choices,
	infoOpen,
	onInfo,
}: {
	row: AssignmentRow;
	ctx: AssignmentContext;
	choices: RoleChoice[];
	infoOpen: boolean;
	onInfo: () => void;
}) {
	const { t } = useT();
	const isAgent = row.kind === "agent";
	const serviceRole = !isAgent && isServiceModelRole(row.name) ? row.name : null;
	const catalogEntries = useModelKindCatalog((s) => s.entries);
	const aliasCatalogUnavailable = serviceRole !== null && catalogEntries === null;
	const incompatible = (value: string | null): boolean => {
		if (serviceRole === null || value === null) return false;
		const entry = catalogEntries?.find((candidate) => candidate.selector === parseSelection(value).selector);
		return modelRoleCompatibility(entry, serviceRole) === "incompatible";
	};
	const table: AssignmentTable = isAgent ? "agentModelOverrides" : "modelRoles";
	const project = ctx.scope === "project";
	const committed = isAgent ? (project ? row.projectOverride : row.globalOverride) : project ? row.projectValue : row.globalValue;
	const shown = isAgent ? (row.steps[0]?.value ?? null) : project ? row.projectValue : row.globalValue;
	const pinned = isLiteral(shown);
	const selected = isAgent ? committed : shown;
	const alias = selected?.startsWith("@") ? selected : "";
	// The global override survives clearing the project layer. Otherwise use the same
	// resolved priority steps as the collapsed row, starting at the agent declaration.
	const fallThrough = isAgent ? row.steps.find((step) =>
		(step.level !== 1 || (project && step.layer === "global")) &&
		(step.model !== null || step.error !== null || step.level === 4)
	) : undefined;
	const activeOverride = row.steps[0];
	const explicitRoleActive = alias !== "" && row.effective.level === 1 && activeOverride?.layer === ctx.scope;
	const fallbackRoleActive = alias === "" && row.effective.level === fallThrough?.level &&
		(fallThrough?.level === 3 || row.effective.via !== null);
	const usesRole = isAgent
		? !pinned && row.effective.model !== null && (explicitRoleActive || fallbackRoleActive)
		: shown !== null && !pinned;

	const literal = useSave(ctx, table, row.name);
	const reuse = useSave(ctx, table, row.name);

	const pickModel = (raw: string) => {
		if (literal.locked || !raw.trim()) return;
		const check = checkAssignmentValue(raw);
		if (!check.ok) {
			toast.error(check.error);
			return;
		}
		if (check.value === committed) return;
		if (incompatible(check.value)) {
			toast.error(t("settingsModels.servicePickerIncompatibleError"));
			return;
		}
		void literal.run(check.value, t("settingsModels.savedWithScope", { scope: literal.scopeLabel }));
	};

	const pickRole = (v: string) => {
		if (reuse.locked) return;
		const next = v === "" ? null : v;
		if (next === committed) return;
		if (!isAgent && next === null) return;
		// Missing catalog data cannot establish that a new alias is safe for a service runner.
		// Existing aliases remain visible and built-in roles can still be reset.
		if (next !== null && aliasCatalogUnavailable) return;
		if (next !== null && incompatible(choices.find((choice) => `@${choice.name}` === next)?.model ?? null)) {
			toast.error(t("settingsModels.servicePickerIncompatibleError"));
			return;
		}
		void reuse.run(next, next === null ? t("settingsModels.clearedToast") : t("settingsModels.savedWithScope", { scope: reuse.scopeLabel }));
	};

	const roleChoices = choices.filter((c) => (c.name !== row.name || isAgent) && !incompatible(c.model));
	const verbatim = alias !== "" && !roleChoices.some((choice) => `@${choice.name}` === alias);
	let noneLabel = project ? t("settingsModels.noneInheritGlobal") : t("common.none");
	if (fallThrough) {
		const { level, value, model, error } = fallThrough;
		const resolved = error ?? model ?? t("settingsModels.notSet");
		const detail = value && value !== resolved ? `${value} → ${resolved}` : resolved;
		if (level === 1) noneLabel = t("settingsModels.agentFallbackGlobal", { detail });
		else if (level === 2) noneLabel = t("settingsModels.agentFallbackDeclared", { detail });
		else if (level === 3) noneLabel = t("settingsModels.agentFallbackTask", { detail: error ?? model ?? detail });
		else noneLabel = model ? t("settingsModels.followSessionModel", { model }) : t(ctx.sessionSelected ? "settingsModels.followSessionUnset" : "settingsModels.followSessionNoSession");
	}
	const scopeLabel = scopeLabelOf(ctx, t);
	const subject = isAgent ? t("settingsModels.subjectAgent", { name: row.name }) : t("settingsModels.subjectRole", { name: row.name });

	return (
		<div className="space-y-1.5">
			<Step win={pinned && (!isAgent || row.effective.level === 1)} label={t("settingsModels.stepDedicated")}>
				<div className="min-w-0 max-w-full flex-1">
					<div className="flex min-w-0 flex-wrap items-center gap-1.5">
						{serviceRole !== null ? (
							<ServiceRoleModelSelect
								role={serviceRole}
								scope={ctx.scope}
								projectCwd={ctx.projectCwd}
								currentValue={pinned ? (shown ?? "") : ""}
								effectiveValue={row.effective.model}
								disabled={literal.locked}
								onSelect={pickModel}
							/>
						) : (
							<ModelSelect
								catalogManaged
								roles={ctx.roles}
								disabled={literal.locked}
								closeOnSelect
								direction="down"
								align="start"
								widthClass="w-[360px] max-w-[calc(100vw-2rem)]"
								label={pinned ? parseSelection(shown ?? "").selector : t("settingsModels.selectModelBtn")}
								buttonClass={`${MODEL_PICKER_BUTTON_CLASS} ${pinned ? "" : "italic text-[var(--text-muted)]"}`}
								models={ctx.models}
								currentValue={pinned ? (shown ?? "") : ""}
								thinking
								allowCustom
								onSelect={pickModel}
							/>
						)}
						{isAgent && isLiteral(committed) && (
							<Button
								variant="ghost"
								size="sm"
								disabled={literal.locked}
								onClick={() => void literal.run(null, t("settingsModels.clearedToast"))}
								aria-label={t("settingsModels.clearDedicatedAria", { subject, scope: scopeLabel })}
							>
								{t("settingsModels.clearDedicatedBtn")}
							</Button>
						)}
					</div>
					<StatusSlot state={literal.state} />
				</div>
			</Step>
			<Step win={usesRole} label={t("settingsModels.stepReuse")}>
				<div className="min-w-0 max-w-full flex-1">
					<div className="flex min-w-0 flex-wrap items-center gap-1.5">
						<NativeSelect
							aria-label={t("settingsModels.reuseRoleAria", { subject, scope: scopeLabel })}
							value={alias}
							disabled={reuse.locked}
							onChange={(e) => pickRole(e.target.value)}
							className="text-[11px]"
							containerClassName="w-full max-w-[340px]"
						>
							<option value="" disabled={!isAgent}>{noneLabel}</option>
							{roleChoices.map((c) => {
								const v = `@${c.name}`;
								return (
									<option key={c.name} value={v} disabled={aliasCatalogUnavailable && v !== alias}>
										{v} → {c.model ?? t("settingsModels.notSet")}
									</option>
								);
							})}
							{verbatim && (
								<option value={alias}>
									{alias}{alias === shown && (!isAgent || row.effective.level === 1) && row.effective.model ? ` → ${row.effective.model}` : ""}
								</option>
							)}
						</NativeSelect>
					</div>
					<StatusSlot state={reuse.state} />
				</div>
				<button
					type="button"
					onClick={onInfo}
					aria-expanded={infoOpen}
					aria-label={t("settingsModels.infoBtnAria", { subject })}
					title={t("settingsModels.infoBtnTitle")}
					className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border font-serif text-[11px] font-semibold ${
						infoOpen
							? "border-[var(--text)] bg-[var(--text)] text-[var(--bg-panel)]"
							: "border-[var(--border-divider)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
					}`}
				>
					i
				</button>
			</Step>
			{infoOpen && <InfoPanel row={row} ctx={ctx} />}
			{!isAgent && committed !== null && (
				<RoleDefinitionActions
					key={`${ctx.scope}:${ctx.projectPath ?? ""}:${ctx.projectCwd ?? ""}:${row.name}`}
					subject={subject}
					name={row.name}
					builtin={row.group !== "custom"}
					inherits={project && row.globalValue !== null}
					scopeLabel={scopeLabel}
					locked={literal.locked || reuse.locked}
					choices={roleChoices.filter((choice) => choice.model !== null)}
					expected={committed}
					preview={(op, expected) => ctx.previewDefinition(row.name, expected, op)}
					change={(op, expected, token) => ctx.changeDefinition(row.name, expected, op, token)}
				/>
			)}
		</div>
	);
}

/** Collapsed line: final model (or follow-session hint), `@via`, inherited badge, thinking level. */
function Summary({ row, ctx }: { row: AssignmentRow; ctx: AssignmentContext }) {
	const { t } = useT();
	const e = row.effective;
	let final: ReactNode;
	if (e.error) {
		final = <span className="text-[var(--status-error)]">{e.error}</span>;
	} else if (e.level === 4) {
		final = (
			<span className="text-[var(--text-dim)]">
				{e.model ? t("settingsModels.followSessionModel", { model: e.model }) : ctx.sessionSelected ? t("settingsModels.followSessionUnset") : t("settingsModels.followSessionNoSession")}
			</span>
		);
	} else if (e.model) {
		final = (
			<>
				{splitRoleValue(e.model).selector}
				{e.via && <small className="ml-1.5 text-[var(--text-dim)]">{e.via}</small>}
			</>
		);
	} else {
		final = <span className="text-[var(--text-dim)]">{t("settingsModels.notSet")}</span>;
	}
	const hasMeta =
		Boolean(row.thinking) ||
		(row.kind === "agent" && row.projectShadowed) ||
		(ctx.scope === "project" && e.inherited) ||
		row.group === "custom";
	return (
		<div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1 @[560px]:flex-nowrap">
			<span className="min-w-[140px] flex-1 break-words [overflow-wrap:anywhere] font-mono text-[12px] text-[var(--text)]">
				{final}
			</span>
			{hasMeta && (
				<div className="flex shrink-0 flex-wrap items-center gap-1.5">
					<span
						className="whitespace-nowrap text-[11px] text-[var(--text-dim)] @[560px]:w-12"
						title={row.thinking ?? undefined}
					>
						{row.thinking ? (THINKING_ZH[row.thinking] ?? row.thinking) : ""}
					</span>
					{row.kind === "agent" && row.projectShadowed && (
						<span className="shrink-0 whitespace-nowrap text-[11px] text-[var(--status-warning)]" title={t("settingsModels.globalShadowedBadgeTitle")}>
							{t("settingsModels.globalShadowedBadge")}
						</span>
					)}
					{ctx.scope === "project" && e.inherited && (
						<Chip>{t("settingsModels.inheritGlobalChip")}</Chip>
					)}
					{row.group === "custom" && <UsageChip users={ctx.roleUsers.get(row.name) ?? []} />}
				</div>
			)}
		</div>
	);
}

/** Collapsed custom-role badge summarizes the references visible in this view. */
function UsageChip({ users }: { users: readonly string[] }) {
	const { t } = useT();
	if (users.length === 0) {
		return (
			<Chip title={t("settingsModels.unreferencedRoleTitle")}>
				{t("settingsModels.unreferencedRoleBadge")}
			</Chip>
		);
	}
	return <Chip title={users.join(t("settingsModels.listSep"))}>{t("settingsModels.usedByCountBadge", { count: users.length })}</Chip>;
}

/** One 「角色分配」 table: roles and sub-agents in one list, filtered by `query`. */
export function RoleAssignmentTable({ rows, query, ctx }: { rows: AssignmentRow[]; query: string; ctx: AssignmentContext }) {
	const { t } = useT();
	const { focusKey, focusRequest } = useSettingsNav();
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [infoOpen, setInfoOpen] = useState<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const role = focusKey?.startsWith("modelRole:") ? focusKey.slice("modelRole:".length) : null;
		if (role && isServiceModelRole(role)) setOpen((previous) => new Set(previous).add(`role:${role}`));
	}, [focusKey, focusRequest]);
	const toggle = (set: ReadonlySet<string>, key: string): Set<string> => {
		const next = new Set(set);
		if (!next.delete(key)) next.add(key);
		return next;
	};

	const choices = useMemo<RoleChoice[]>(
		() =>
			rows
				.filter((r) => r.kind === "role")
				.map((r) => {
					const res = resolveRoleValue(r.name, [ctx.roles]);
					return { name: r.name, model: res.status === "model" ? res.selector : null };
				}),
		[rows, ctx.roles],
	);

	const visible = rows.filter((r) =>
		matchesQuery(query, [
			r.name,
			r.label,
			r.globalValue,
			r.projectValue,
			r.declared,
			r.globalOverride,
			r.projectOverride,
			r.effective.model,
		]),
	);
	if (visible.length === 0) {
		return <p className="px-4 py-6 text-center text-xs text-[var(--text-dim)]">{t("settingsModels.noMatchingRolesOrAgents", { query })}</p>;
	}

	return (
		// Rows only: the card, its divider and its clipping belong to the panel.
		<div data-testid="role-table" data-scope={ctx.scope} className="@container">
			{visible.map((r, i) => {
				const key = `${r.kind}:${r.name}`;
				const isOpen = open.has(key);
				const gap = i > 0 && visible[i - 1].group !== r.group;
				return (
					<div key={key} data-row-kind={r.kind} data-row-name={r.name} data-field-id={r.kind === "role" ? `modelRole:${r.name}` : undefined}>
						<div
							role="button"
							tabIndex={0}
							aria-expanded={isOpen}
							onClick={() => setOpen((s) => toggle(s, key))}
							onKeyDown={(e) => {
								if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
									e.preventDefault();
									setOpen((s) => toggle(s, key));
								}
							}}
							className={`flex cursor-pointer items-start @[560px]:items-center gap-2.5 @[560px]:gap-3 px-3.5 @[560px]:px-4 py-2.5 hover:bg-[var(--bg-hover)] ${
								i === 0 ? "" : gap ? "border-t-[6px] border-[var(--well-bg)]" : "border-t border-[var(--border-divider)]"
							}`}
						>
							{isOpen ? (
								<ChevronDown className="mt-1 @[560px]:mt-0 h-3 w-3 shrink-0 text-[var(--text-dim)]" />
							) : (
								<ChevronRight className="mt-1 @[560px]:mt-0 h-3 w-3 shrink-0 text-[var(--text-dim)]" />
							)}
							<div className="flex min-w-0 flex-1 flex-col gap-1 @[560px]:flex-row @[560px]:items-center @[560px]:gap-3">
								<span className="min-w-0 @[560px]:w-36 @[560px]:shrink-0">
									<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
										<span className="truncate font-mono text-[12px] font-semibold text-[var(--text)]">{r.name}</span>
										<span className="text-[10px] text-[var(--text-dim)]">{t(r.kind === "agent" ? "settingsModels.subjectAgentBadge" : "settingsModels.subjectRoleBadge")}</span>
									</span>
									{r.label && isOpen && <span className="block truncate text-[11px] text-[var(--text-dim)]">{r.label}</span>}
								</span>
								<Summary row={r} ctx={ctx} />
							</div>
						</div>
						{isOpen && (
							<div className="bg-[var(--well-bg)]/40 py-1 pl-4 pr-3 @[560px]:pl-10 @[560px]:pr-4 pb-3.5">
								<RowEditor
									row={r}
									ctx={ctx}
									choices={choices}
									infoOpen={infoOpen.has(key)}
									onInfo={() => setInfoOpen((s) => toggle(s, key))}
								/>
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}
