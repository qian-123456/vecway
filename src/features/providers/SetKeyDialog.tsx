import { Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import type { ProviderRow } from "../../lib/contracts";
import { errMsg } from "../../lib/dialogs";
import { isComposing } from "../../lib/hooks";
import { useT } from "../../stores/language";
import { defaultEnvVarForId, envSecretToSend, findEnvVarOwners, formatProviderOwnerNames, initialEnvName, initialKeyInputMode, type KeyInputMode as Mode, keyInputProblem, keyToSend, resolveUniqueEnvVar, toastKeySaved } from "./keyInput";
import { EnvVarConflictNotice, KeyInputMode } from "./KeyInputMode";
import { presetById } from "./presets";
import { useProviders } from "./store";
/** 设置密钥: give any provider row a key, either typed in (plain text in models.yml) or as an environment variable name. */
export function SetKeyDialog({ row, onClose }: { row: ProviderRow; onClose: () => void }) {
	const { t } = useT();
	const rows = useProviders((s) => s.rows);
	const setKey = useProviders((s) => s.setKey);
	const [mode, setMode] = useState<Mode>(() => initialKeyInputMode(row));
	const baseEnv = presetById(row.id)?.envVar ?? defaultEnvVarForId(row.id);
	const autoEnvResolution = useMemo(() => resolveUniqueEnvVar(baseEnv, rows, row.id), [baseEnv, rows, row.id]);
	const [envName, setEnvName] = useState(() => initialEnvName(row, autoEnvResolution.name));
	const [envNameCustomized, setEnvNameCustomized] = useState(() => Boolean(row.key.kind === "envVar" && row.key.envVar));
	const [attempted, setAttempted] = useState(false);
	const [apiKey, setApiKey] = useState("");
	const [show, setShow] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	const shownEnvName = envName.trim();
	const sharedEnvOwners = useMemo(
		() => (mode === "env" ? findEnvVarOwners(rows, shownEnvName, row.id) : []),
		[mode, rows, shownEnvName, row.id],
	);
	const sharedEnvSet = sharedEnvOwners.some((r) => r.key.envSet === true);
	const sharedOwnerNames = formatProviderOwnerNames(sharedEnvOwners, t("providers.fieldListSeparator"));
	const autoConflictOwnerNames = formatProviderOwnerNames(autoEnvResolution.conflictedWith, t("providers.fieldListSeparator"));
	const envConflictNotice =
		mode !== "env"
			? null
			: sharedEnvOwners.length > 0
				? apiKey.trim().length > 0
					? {
						tone: "warning" as const,
						message: t("providers.envSharedOverwriteNotice", { name: shownEnvName, owners: sharedOwnerNames }),
						actionLabel: t("providers.envUseIndependentBtn"),
						onAction: () => {
							setEnvName(resolveUniqueEnvVar(baseEnv || shownEnvName, rows, row.id).name);
							setEnvNameCustomized(false);
						},
					}
					: {
						tone: "share" as const,
						message: sharedEnvSet
							? t("providers.envSharedReuseNotice", { name: shownEnvName, owners: sharedOwnerNames })
							: t("providers.envSharedUnsetNotice", { name: shownEnvName, owners: sharedOwnerNames }),
						actionLabel: t("providers.envRestoreIndependentBtn"),
						onAction: () => {
							setEnvName(resolveUniqueEnvVar(baseEnv || shownEnvName, rows, row.id).name);
							setEnvNameCustomized(false);
						},
					}
				: !envNameCustomized &&
						autoEnvResolution.conflictedWith.length > 0 &&
						shownEnvName === autoEnvResolution.name &&
						shownEnvName !== autoEnvResolution.baseName
					? {
						tone: "info" as const,
						message: t("providers.envAutoSuffixedNotice", {
							base: autoEnvResolution.baseName,
							owners: autoConflictOwnerNames,
							next: autoEnvResolution.name,
						}),
						actionLabel: t("providers.envShareOriginalBtn"),
						onAction: () => {
							setEnvName(autoEnvResolution.baseName);
							setEnvNameCustomized(true);
						},
					}
					: null;
	const problem = keyInputProblem({ mode, envName, plainKey: apiKey, requirePlainKey: true });

	const save = async () => {
		if (problem) {
			setAttempted(true);
			return;
		}
		const key = keyToSend({ mode, envName, plainKey: apiKey });
		if (!key) return;
		setSaving(true);
		setError(null);
		try {
			const envSecret = envSecretToSend({ mode, plainKey: apiKey });
			const saved = envSecret ? await setKey(row.id, key, envSecret) : await setKey(row.id, key);
			toastKeySaved(saved, mode, t("providers.keySavedToast"));
			onClose();
		} catch (err) {
			setError(errMsg(err));
			setSaving(false);
		}
	};

	return (
		<Modal onClose={onClose} size="sm" title={t("providers.setKeyTitle", { name: row.displayName ?? row.id })}>
			<div className="space-y-3 p-4">
					<KeyInputMode
						name="set-key"
						mode={mode}
						onModeChange={(next) => {
							setMode(next);
							if (next === "env" && !envNameCustomized) {
								setEnvName(autoEnvResolution.name);
							}
						}}
						envName={envName}
						onEnvNameChange={(next) => {
							setEnvName(next);
							setEnvNameCustomized(true);
						}}
						problem={problem}
						attempted={attempted}
						current={
							row.key.kind === "envVar" && row.key.envVar === shownEnvName
								? { name: row.key.envVar, set: row.key.envSet }
								: sharedEnvOwners.length > 0 && sharedEnvSet
									? { name: shownEnvName, set: true }
									: null
						}
						notice={
							envConflictNotice ? (
								<EnvVarConflictNotice
									tone={envConflictNotice.tone}
									message={envConflictNotice.message}
									actionLabel={envConflictNotice.actionLabel}
									onAction={envConflictNotice.onAction}
								/>
							) : null
						}
						onSubmit={() => void save()}
					>
					<div>
						<label htmlFor="set-key-input" className="block text-xs font-medium text-neutral-200">
							{t("providers.apiKeyLabel")}
						</label>
						<div className="relative">
							<input
								id="set-key-input"
								ref={inputRef}
								type={show ? "text" : "password"}
								value={apiKey}
								onChange={(e) => setApiKey(e.target.value)}
								onKeyDown={(e) => {
									if (isComposing(e)) return;
									if (e.key === "Enter" && !saving) void save();
								}}
								autoComplete="new-password"
								spellCheck={false}
								placeholder={
									mode === "env" && sharedEnvOwners.length > 0 && sharedEnvSet
										? t("providers.keepSharedEnvPlaceholder", { names: sharedOwnerNames })
										: mode === "env" && row.key.kind === "envVar" && row.key.envVar === shownEnvName && row.key.envSet === true
											? t("providers.keepUnchangedPlaceholder")
											: "sk-xxx"
								}
								className="mt-1.5 w-full rounded-lg hairline bg-[var(--well-bg)] py-1.5 pl-3 pr-9 text-xs text-neutral-200 placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)]"
							/>
							<button
								type="button"
								onClick={() => setShow((v) => !v)}
								title={show ? t("providers.hideKey") : t("providers.showKey")}
								aria-label={show ? t("providers.hideKey") : t("providers.showKey")}
								className="absolute right-2 top-1/2 mt-0.5 -translate-y-1/2 rounded p-1 text-neutral-500 hover:text-neutral-200"
							>
								{show ? <EyeOff size={14} /> : <Eye size={14} />}
							</button>
						</div>
					</div>
					</KeyInputMode>
					{error && (
						<div role="alert" className="select-text break-words text-[11px] text-rose-300">
							{error}
						</div>
					)}
				</div>
				<div className="flex items-center justify-end gap-2 border-t border-[var(--border-divider)] px-4 py-3">
					<button
						type="button"
						onClick={onClose}
						className="rounded-lg px-3 py-1.5 text-xs text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-200"
					>
						{t("common.cancel")}
					</button>
					<button
						type="button"
						disabled={saving}
						onClick={() => void save()}
						className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-40"
					>
						{saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						<span>{t("common.save")}</span>
					</button>
				</div>
		</Modal>
	);
}
