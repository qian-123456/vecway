import type { ReactNode } from "react";
import { useT } from "../../stores/language";
import type { AssignmentRow } from "./agentModelAssignments";
import type { AssignmentContext } from "./ModelRoleTables";
import { splitRoleValue } from "./modelRoles";
import { Chip } from "./ui";

export function Summary({ row, ctx }: { row: AssignmentRow; ctx: AssignmentContext }) {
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
		<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
			<span className="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-[11px] text-[var(--text-muted)]">
				{final}
			</span>
			{hasMeta && (
				<div className="flex min-w-0 flex-wrap items-center gap-1.5">
					{row.thinking && <span className="whitespace-nowrap text-[11px] text-[var(--text-dim)]">{row.thinking}</span>}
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

