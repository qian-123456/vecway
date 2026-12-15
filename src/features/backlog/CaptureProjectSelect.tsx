import { Check, ChevronDown, Folder } from "lucide-react";
import { useEffect, useState } from "react";
import { FloatingLayer } from "../../components/FloatingLayer";
import { useSessions } from "../../stores/sessions";
import { useT } from "../../stores/language";
import { useBacklog } from "./backlogStore";
import {
	CAPTURE_PROJECT_NONE,
	captureProjectOptions,
	projectDisplayName,
	resolveCaptureProject,
} from "./ideasLogic";

const AUTO = "__auto__";

interface PickerRow {
	value: string;
	label: string;
}

/** 「归属项目」 pill (folder + name + chevron) with its option popover; shared by capture and edit. */
function ProjectPickerPill({
	label,
	title,
	value,
	followLabel,
	onPick,
	className = "",
	showIcon = true,
}: {
	label: string;
	title: string;
	value: string;
	followLabel?: string;
	onPick: (value: string) => void;
	className?: string;
	showIcon?: boolean;
}) {
	const { t } = useT();
	// Freeze the option order for this opening, even if the backlog refreshes underneath it.
	const [menu, setMenu] = useState<{ anchor: HTMLElement; rows: PickerRow[] } | null>(null);
	const anchor = menu?.anchor ?? null;
	const toggleMenu = (trigger: HTMLElement) => {
		if (menu) {
			setMenu(null);
			return;
		}
		const options = captureProjectOptions(
			useSessions.getState().workspaces,
			useBacklog.getState().items,
			value === AUTO ? null : value,
		);
		setMenu({
			anchor: trigger,
			rows: [
				...(followLabel ? [{ value: AUTO, label: followLabel }] : []),
				...options.map((o) => ({ value: o.path, label: o.name })),
				{ value: CAPTURE_PROJECT_NONE, label: t("backlog.noProjectAssigned") },
			],
		});
	};
	return (
		<>
			<button
				type="button"
				onMouseDown={(e) => e.preventDefault()}
				onClick={(e) => toggleMenu(e.currentTarget)}
				title={title}
				aria-label={t("backlog.assignProjectAria", { label })}
				aria-haspopup="listbox"
				aria-expanded={anchor !== null}
				className={`inline-flex h-7 min-w-0 max-w-[220px] items-center gap-1 rounded-full border border-[var(--border-divider)] px-2.5 text-[12px] text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)] ${className}`}
			>
				{showIcon && <Folder className="h-3.5 w-3.5 shrink-0" />}
				<span className="min-w-0 truncate">{label}</span>
				<ChevronDown className="h-3 w-3 shrink-0" />
			</button>
			<FloatingLayer
				anchor={anchor}
				placement="bottom-start"
				layer="popover"
				ignoreRefs={[{ current: anchor }]}
				onDismiss={() => setMenu(null)}
				role="listbox"
				aria-label={t("backlog.assignProject")}
				className="w-max min-w-[140px] max-w-[240px] !bg-[var(--bg-panel)] py-1"
			>
				{menu?.rows.map((r) => (
					<button
						key={r.value}
						type="button"
						role="option"
						aria-selected={value === r.value}
						onMouseDown={(e) => e.preventDefault()}
						onClick={() => {
							onPick(r.value);
							setMenu(null);
						}}
						className={`flex w-full items-start justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-[var(--bg-hover)] ${
							value === r.value ? "text-[var(--text)]" : "text-[var(--text-muted)]"
						}`}
					>
						<span className="min-w-0 break-words">{r.label}</span>
						{value === r.value && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
					</button>
				))}
			</FloatingLayer>
		</>
	);
}

/** 「归属项目」 pill for new ideas; the resolved choice is what `backlogAdd` persists. */
export function CaptureProjectSelect({
	currentProject,
	className = "",
	showIcon = true,
}: {
	currentProject: string | null;
	className?: string;
	showIcon?: boolean;
}) {
	const { t } = useT();
	const pick = useBacklog((s) => s.captureProject);
	const setPick = useBacklog((s) => s.setCaptureProject);
	const isStalePick = useSessions(
		(s) =>
			s.hasLoaded &&
			pick !== null &&
			pick !== CAPTURE_PROJECT_NONE &&
			!s.workspaces.some((w) => w.kind === "project" && w.path === pick),
	);

	useEffect(() => {
		if (isStalePick) setPick(null);
	}, [isStalePick, setPick]);

	const effectivePick = isStalePick ? null : pick;
	const resolved = resolveCaptureProject(effectivePick, currentProject);
	const label = resolved ? projectDisplayName(resolved) : t("backlog.noProject");
	const autoName = currentProject ? projectDisplayName(currentProject) : t("backlog.noProject");
	const value = effectivePick === null ? AUTO : effectivePick;

	return (
		<ProjectPickerPill
			label={label}
			title={resolved ?? t("backlog.noProjectAssignedTitle")}
			value={value}
			followLabel={t("backlog.followCurrentSession", { name: autoName })}
			onPick={(v) => setPick(v === AUTO ? null : v)}
			className={className}
			showIcon={showIcon}
		/>
	);
}

/** 「归属项目」 pill while editing an existing idea; `value` is a project dir, `CAPTURE_PROJECT_NONE` = none. */
export function EditProjectSelect({ value, onChange }: { value: string; onChange: (dir: string) => void }) {
	const { t } = useT();
	return (
		<ProjectPickerPill
			label={value ? projectDisplayName(value) : t("backlog.noProject")}
			title={value || t("backlog.noProjectAssignedTitle")}
			value={value}
			onPick={onChange}
		/>
	);
}
