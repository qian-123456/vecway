import { useState } from "react";
import { confirmDialog, errMsg } from "../../lib/dialogs";
import type { DefinitionChange } from "../../lib/ipc";
import { useT } from "../../stores/language";
import { Button, INPUT_CLASS } from "./ui";

export function DefinitionActions({ subject, name, builtin, inherits, locked = false, change }: {
	subject: string;
	name: string;
	builtin: boolean;
	inherits: boolean;
	locked?: boolean;
	change: (op: DefinitionChange) => Promise<void>;
}) {
	const { t } = useT();
	const [draft, setDraft] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const disabled = pending || locked;
	const removeLabel = inherits ? t("settingsModels.definitionInherit") : builtin ? t("settingsCore.ompList.restoreDefault") : t("common.delete");
	const run = async (op: DefinitionChange) => {
		setPending(true);
		setError(null);
		try {
			if (op.action !== "rename" && !(await confirmDialog(
				t(inherits ? "settingsModels.definitionInheritConfirm" : builtin ? "settingsModels.definitionResetConfirm" : "settingsModels.definitionDeleteConfirm", { subject }),
				{ danger: true, okLabel: removeLabel },
			))) return;
			await change(op);
			setDraft(null);
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setPending(false);
		}
	};
	return (
		<div className="flex flex-wrap items-center gap-2">
			{!builtin && (draft === null ? (
				<Button variant="ghost" size="sm" disabled={disabled} onClick={() => setDraft(name)}>{t("settingsModels.definitionRename")}</Button>
			) : (
				<form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(e) => {
					e.preventDefault();
					const to = draft.trim();
					if (!disabled && to && to !== name) void run({ action: "rename", to });
				}}>
					<input className={`${INPUT_CLASS} w-40 max-w-full`} aria-label={t("settingsModels.definitionNewName", { subject })} value={draft} maxLength={128} disabled={disabled} onChange={(e) => setDraft(e.target.value)} />
					<Button type="submit" size="sm" disabled={disabled || !draft.trim() || draft.trim() === name}>{t("settingsModels.definitionRename")}</Button>
					<Button variant="ghost" size="sm" disabled={disabled} onClick={() => { setDraft(null); setError(null); }}>{t("common.cancel")}</Button>
				</form>
			))}
			<Button variant="ghost" size="sm" disabled={disabled} onClick={() => void run({ action: builtin ? "reset" : "delete" })}>{removeLabel}</Button>
			{error && <span role="alert" className="basis-full break-words text-[11px] text-[var(--status-error)]">{error}</span>}
		</div>
	);
}
