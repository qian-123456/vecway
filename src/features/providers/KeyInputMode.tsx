import { AlertTriangle, ArrowLeftRight, Info, Shield } from "lucide-react";
import type { ReactNode } from "react";
import { InfoTip } from "../../components/InfoTip";
import { isComposing } from "../../lib/hooks";
import { useT } from "../../stores/language";
import { MODELS_YML_PATH } from "./keyState";
import { type KeyInputMode as Mode, type KeyInputProblem, normalizeEnvNameInput } from "./keyInput";


export type EnvVarNoticeTone = "info" | "share" | "warning";

/** Compact inline notice for env-var auto-deduplication or cross-provider sharing. */
export function EnvVarConflictNotice({
	tone,
	message,
	actionLabel,
	onAction,
}: {
	tone: EnvVarNoticeTone;
	message: string;
	actionLabel?: string;
	onAction?: () => void;
}) {
	const isWarn = tone === "warning";
	const Icon = isWarn ? AlertTriangle : tone === "share" ? ArrowLeftRight : Info;
	return (
		<div
			role={isWarn ? "alert" : "status"}
			className={`mt-1.5 flex items-start gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] leading-relaxed ${
				isWarn
					? "border-[color-mix(in_srgb,var(--status-warning)_38%,transparent)] bg-[color-mix(in_srgb,var(--status-warning)_10%,transparent)] text-[var(--text)]"
					: "border-[color-mix(in_srgb,var(--accent)_30%,transparent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] text-[var(--text)]"
			}`}
		>
			<Icon
				className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${isWarn ? "text-[var(--status-warning)]" : "text-[var(--accent)]"}`}
				aria-hidden="true"
			/>
			<div className="min-w-0 flex-1 break-words">
				<span>{message}</span>
				{actionLabel && onAction && (
					<button
						type="button"
						onClick={onAction}
						className="ml-1.5 inline whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-hover)]"
					>
						{actionLabel}
					</button>
				)}
			</div>
		</div>
	);
}
/** 密钥怎么提供: plain text in models.yml, or a reference to an environment variable. Shared by the add/edit form, 设置密钥 and service config. */
export function KeyInputMode({
	name,
	mode,
	onModeChange,
	envName,
	onEnvNameChange,
	problem,
	attempted,
	current,
	plainNote,
	onSubmit,
	notice,
	children,
}: {
	/** Radio group name / id prefix; unique per dialog. */
	name: string;
	mode: Mode;
	onModeChange: (next: Mode) => void;
	envName: string;
	onEnvNameChange: (next: string) => void;
	problem: KeyInputProblem | null;
	/** Save was tried once: also show the "empty" problems. */
	attempted: boolean;
	/** Live state of the variable currently saved for this provider, shown when the typed name matches. */
	current?: { name: string; set: boolean | null } | null;
	/** Overrides the default plain-text note. */
	plainNote?: string;
	onSubmit?: () => void;
	/** Optional inline conflict/sharing notice rendered beneath the env-var input. */
	notice?: ReactNode;
	/** The dialog's own plain-key input. */
	children: ReactNode;
}) {
	const { t } = useT();
	const options: { value: Mode; label: string; hint: string }[] = [
		{ value: "plain", label: t("providers.keyInputModePlain"), hint: t("providers.keyInputModePlainHint", { path: MODELS_YML_PATH }) },
		{ value: "env", label: t("providers.keyInputModeEnv"), hint: t("providers.keyInputModeEnvHint") },
	];
	const showProblem =
		problem !== null &&
		(attempted || (problem !== "envEmpty" && problem !== "plainRequired" && problem !== "envSecretRequired"));
	const problemKey: Record<KeyInputProblem, string> = {
		envEmpty: "providers.envNameEmpty",
		envInvalid: "providers.envNameInvalid",
		envSecretRequired: "providers.envSecretRequired",
		plainLooksLikeName: "providers.plainLooksLikeName",
		plainRequired: "providers.errorEmptyKey",
	};
	const shownName = envName.trim();
	const status = current && current.name === shownName ? current.set : undefined;

	return (
		<div className="space-y-3">
			<fieldset>
				<legend className="text-xs font-medium text-neutral-200">{t("providers.keyInputLegend")}</legend>
				<div role="radiogroup" aria-label={t("providers.keyInputLegend")} className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
					{options.map((o) => (
						<label
							key={o.value}
							className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 text-xs transition-colors ${
								mode === o.value
									? "border-[color-mix(in_srgb,var(--accent)_60%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-neutral-100"
									: "hairline bg-[var(--well-bg)] text-neutral-300 hover:bg-[var(--bg-hover)]"
							}`}
						>
							<input
								type="radio"
								name={name}
								value={o.value}
								checked={mode === o.value}
								onChange={() => onModeChange(o.value)}
								className="mt-0.5 accent-[var(--accent)]"
							/>
							<span className="min-w-0">
								<span className="block font-medium">{o.label}</span>
								<span className="block break-words text-[11px] text-neutral-500">{o.hint}</span>
							</span>
						</label>
					))}
				</div>
			</fieldset>

			{children}

			{mode === "plain" ? (
				<p className="text-[11px] leading-relaxed text-neutral-500">{plainNote ?? t("providers.keyPlainNote", { path: MODELS_YML_PATH })}</p>
			) : (
				<div className="space-y-1.5">
					<div className="flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-400">
						<Shield className="h-3.5 w-3.5 shrink-0 text-emerald-400/90" aria-hidden="true" />
						<label htmlFor={`${name}-env-name`} className="whitespace-nowrap font-medium text-neutral-300">
							{t("providers.envNameLabel")}
						</label>
						<input
							id={`${name}-env-name`}
							type="text"
							value={envName}
							onChange={(e) => onEnvNameChange(normalizeEnvNameInput(e.target.value))}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !isComposing(e)) onSubmit?.();
							}}
							spellCheck={false}
							autoCapitalize="characters"
							autoComplete="off"
							aria-invalid={showProblem && (problem === "envEmpty" || problem === "envInvalid")}
							placeholder={t("providers.envNamePlaceholder")}
							className="min-w-[140px] flex-1 rounded-md hairline bg-[var(--well-bg)] px-2.5 py-1 font-mono text-xs text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)]"
						/>
						<InfoTip text={t("providers.envProtectedInfo")} label={t("providers.envHowShow")} />
					</div>
					{status !== undefined && (
						<div className={`text-[11px] ${status === true ? "text-emerald-400" : "text-amber-400"}`}>
							{status === true ? t("providers.envStatusSet", { name: shownName }) : t("providers.envStatusUnset", { name: shownName })}
						</div>
					)}
					{notice}
				</div>
			)}

			{showProblem && problem && (
				<div role="alert" className="select-text break-words text-[11px] text-rose-300">
					{t(problemKey[problem])}
				</div>
			)}
		</div>
	);
}
