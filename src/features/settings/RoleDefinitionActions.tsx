import { useEffect, useRef, useState } from "react";
import { NativeSelect } from "../../components/NativeSelect";
import { errMsg } from "../../lib/dialogs";
import { isComposing } from "../../lib/hooks";
import type { ModelRoleDefinitionChange, ModelRoleDefinitionPreview } from "../../lib/ipc";
import { useT } from "../../stores/language";
import { checkName } from "./agentModelAssignments";
import { Button, INPUT_CLASS } from "./ui";

type PreviewState = { op: ModelRoleDefinitionChange } & (
	| { status: "loading" }
	| { status: "ready" | "saving"; expected: string; result: ModelRoleDefinitionPreview }
	| { status: "error"; error: string }
);

export function RoleDefinitionActions({ subject, name, builtin, inherits, scopeLabel, locked, choices, expected, preview, change }: {
	subject: string;
	name: string;
	builtin: boolean;
	inherits: boolean;
	scopeLabel: string;
	locked: boolean;
	choices: readonly { name: string }[];
	expected: string;
	preview: (op: ModelRoleDefinitionChange, expected: string) => Promise<ModelRoleDefinitionPreview>;
	change: (op: ModelRoleDefinitionChange, expected: string, token: string) => Promise<void>;
}) {
	const { t } = useT();
	const [draft, setDraft] = useState<string | null>(null);
	const [nameError, setNameError] = useState<string | null>(null);
	const [replacement, setReplacement] = useState("");
	const [plan, setPlan] = useState<PreviewState | null>(null);
	const request = useRef(0);
	const previewHeading = useRef<HTMLParagraphElement>(null);
	const renameButton = useRef<HTMLButtonElement>(null);
	const removeButton = useRef<HTMLButtonElement>(null);
	const returnFocus = useRef<"rename" | "remove" | null>(null);
	useEffect(() => {
		if (plan && plan.status !== "saving") previewHeading.current?.focus();
		if (!plan && draft === null && returnFocus.current !== null) {
			const button = returnFocus.current === "rename" ? renameButton : removeButton;
			button.current?.focus();
			returnFocus.current = null;
		}
	}, [plan, draft]);

	const removeLabel = inherits ? t("settingsModels.definitionInherit") : builtin ? t("settingsCore.ompList.restoreDefault") : t("common.delete");
	const previewOperation = async (op: ModelRoleDefinitionChange) => {
		const id = ++request.current;
		setPlan({ status: "loading", op });
		try {
			const result = await preview(op, expected);
			if (request.current === id) setPlan({ status: "ready", op, expected, result });
		} catch (e) {
			if (request.current === id) setPlan({ status: "error", op, error: errMsg(e) });
		}
	};
	const close = (focus: "rename" | "remove") => {
		request.current += 1;
		returnFocus.current = focus;
		setPlan(null);
		setDraft(null);
		setNameError(null);
		setReplacement("");
	};
	const confirm = async () => {
		if (locked || plan?.status !== "ready" || plan.expected !== expected || plan.result.blockers.length > 0) return;
		setPlan({ ...plan, status: "saving" });
		try {
			await change(plan.op, plan.expected, plan.result.token);
			close(plan.op.action === "rename" ? "rename" : "remove");
		} catch (e) {
			setPlan({ status: "error", op: plan.op, error: errMsg(e) });
		}
	};

	if (plan) {
		const { op } = plan;
		const result = plan.status === "ready" || plan.status === "saving" ? plan.result : null;
		const stale = plan.status === "ready" && plan.expected !== expected;
		const target = op.action === "delete" ? op.replacement : undefined;
		const deleting = op.action === "delete" && !inherits;
		const disabled = locked || plan.status === "loading" || plan.status === "saving";
		const showReplacement = deleting && result?.canReplace && choices.length > 0;
		const replacementSelected = choices.some((choice) => choice.name === replacement);
		let summary: string;
		if (op.action === "rename") summary = t("settingsModels.roleChangeRename", { name, to: op.to });
		else if (target) summary = t("settingsModels.roleChangeReplace", { name, to: target });
		else if (inherits) summary = t("settingsModels.definitionInheritConfirm", { subject });
		else if (op.action === "reset") summary = t("settingsModels.definitionResetConfirm", { subject });
		else summary = t("settingsModels.roleChangeDelete", { name });
		return (
			<div className="space-y-2 py-1 text-xs">
				<div>
					<p ref={previewHeading} tabIndex={-1} className="font-medium text-[var(--text)]">{summary}</p>
					<p className="text-[var(--text-muted)]">{t("settingsModels.roleChangeScope", { scope: scopeLabel })}</p>
				</div>
				{plan.status === "loading" && <p role="status" className="text-[var(--text-muted)]">{t("settingsModels.roleChangePreviewing")}</p>}
				{!!result?.files.length && (
					<div className="space-y-1 text-[var(--text-muted)]">
						<p className="font-medium text-[var(--text)]">{t("settingsModels.roleChangeFiles")}</p>
						<ul className="space-y-1.5">
							{result.files.map(({ path, changes }) => (
								<li key={path} className="select-text [overflow-wrap:anywhere]">
									<code className="text-[var(--text)]">{path}</code>
									{changes.length > 0 && <ul className="list-disc pl-4">{changes.map((detail, i) => <li key={i}>{detail}</li>)}</ul>}
								</li>
							))}
						</ul>
					</div>
				)}
				{!!result?.blockers.length && (
					<div className="space-y-1 text-[var(--status-warning)]">
						<p className="font-medium">{t("settingsModels.roleChangeBlocked")}</p>
						<ul className="list-disc select-text pl-4 [overflow-wrap:anywhere]">
							{result.blockers.map((blocker, i) => <li key={i}>{blocker}</li>)}
						</ul>
					</div>
				)}
				{(stale || plan.status === "error") && (
					<p role="alert" className="select-text text-[var(--status-error)] [overflow-wrap:anywhere]">
						{plan.status === "error" ? plan.error : t("settingsModels.roleChangeStale")}
					</p>
				)}
				{showReplacement && (
					<label className="flex flex-wrap items-center gap-2 text-[var(--text-muted)]">
						{t("settingsModels.roleChangeReplacement")}
						<NativeSelect containerClassName="w-48 max-w-full" value={replacementSelected ? replacement : ""} disabled={disabled} onChange={(e) => setReplacement(e.target.value)}>
							<option value="" disabled>{t("settingsModels.roleChangeChooseRole")}</option>
							{choices.map((choice) => <option value={choice.name} key={choice.name}>@{choice.name}</option>)}
						</NativeSelect>
					</label>
				)}
				{deleting && result?.canReplace && choices.length === 0 && (
					<p className="text-[var(--text-muted)]">{t("settingsModels.roleChangeNoReplacement")}</p>
				)}
				<div className="flex flex-wrap items-center gap-2">
					{(stale || plan.status === "error") ? (
						<Button size="sm" disabled={disabled} onClick={() => void previewOperation(op)}>{t("settingsModels.roleChangeRetry")}</Button>
					) : showReplacement ? (
						<Button size="sm" disabled={disabled || !replacementSelected || replacement === target} onClick={() => void previewOperation({ action: "delete", replacement })}>
							{t("settingsModels.roleChangePreview")}
						</Button>
					) : result && result.blockers.length === 0 && (
						<Button variant={deleting ? "danger" : "primary"} size="sm" disabled={disabled} loading={plan.status === "saving"} onClick={() => void confirm()}>
							{t(deleting ? "settingsModels.roleChangeConfirmDelete" : "settingsModels.roleChangeConfirm")}
						</Button>
					)}
					{(op.action === "rename" || target) && (
						<Button variant="ghost" size="sm" disabled={disabled} onClick={() => {
							if (op.action === "rename") setPlan(null);
							else void previewOperation({ action: "delete" });
						}}>{t("common.back")}</Button>
					)}
					<Button variant="ghost" size="sm" disabled={plan.status === "saving"} onClick={() => close(op.action === "rename" ? "rename" : "remove")}>
						{t("common.cancel")}
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-wrap items-center gap-2">
			{!builtin && (draft === null ? (
				<Button ref={renameButton} variant="ghost" size="sm" disabled={locked} onClick={() => setDraft(name)}>{t("settingsModels.definitionRename")}</Button>
			) : (
				<form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(e) => {
					e.preventDefault();
					if (locked || draft.trim() === name) return;
					const checked = checkName(draft);
					if (checked.ok) void previewOperation({ action: "rename", to: checked.name });
					else setNameError(checked.error);
				}}>
					<input
						className={`${INPUT_CLASS} w-40 max-w-full`}
						aria-label={t("settingsModels.definitionNewName", { subject })}
						value={draft}
						maxLength={128}
						disabled={locked}
						autoFocus
						spellCheck={false}
						onChange={(e) => { setDraft(e.target.value); setNameError(null); }}
						onKeyDown={(e) => { if (e.key === "Enter" && isComposing(e)) e.preventDefault(); }}
					/>
					<Button type="submit" size="sm" disabled={locked || !draft.trim() || draft.trim() === name}>{t("settingsModels.roleChangePreview")}</Button>
					<Button variant="ghost" size="sm" onClick={() => close("rename")}>{t("common.cancel")}</Button>
					{nameError && <p role="alert" className="basis-full text-[var(--status-error)]">{nameError}</p>}
				</form>
			))}
			{draft === null && (
				<Button ref={removeButton} variant="ghost" size="sm" disabled={locked} onClick={() => void previewOperation({ action: builtin ? "reset" : "delete" })}>
					{removeLabel}
				</Button>
			)}
		</div>
	);
}
