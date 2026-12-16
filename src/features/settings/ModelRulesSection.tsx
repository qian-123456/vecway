/**
 * [D] Settings ▸ 回退链与切换: rules keyed by a specific model, a provider
 * wildcard (`provider/*`) or a prefixed wildcard (`openrouter/google/*`). They
 * live in the same `retry.fallbackChains` record as role chains; role-chain
 * writes preserve them and this section preserves everything else.
 */
import { ChevronDown, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { ModelSelect } from "../../components/ModelSelect";
import { PopoverSelect } from "../../components/PopoverSelect";
import { Segmented } from "../../components/Segmented";
import { confirmDialog, errMsg } from "../../lib/dialogs";
import { tNow, useT } from "../../stores/language";
import type { ModelOption } from "../../lib/models";
import { toast } from "../../lib/toast";
import { FallbackChainEditor, PICKER_BUTTON_CLASS } from "./FallbackChainEditor";
import { buildWildcard, classifyChainKey, parseChain, ruleKeys, validateChainKey } from "./modelRoles";
import { Button, Chip, SettingsCard, type ChipTone } from "./ui";

const KEY_CHIP: Record<string, { label: string; tone: ChipTone }> = {
	get model() {
		return { label: tNow("settingsModels.kindModel"), tone: "neutral" as const };
	},
	get provider() {
		return { label: tNow("settingsModels.kindProvider"), tone: "accent" as const };
	},
	get prefix() {
		return { label: tNow("settingsModels.kindPrefix"), tone: "warning" as const };
	},
	get invalid() {
		return { label: tNow("settingsModels.kindInvalid"), tone: "danger" as const };
	},
};

/** Whether a rule key matches a search needle (key text or its Chinese/English kind label). */
export function ruleMatchesQuery(key: string, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const kind = classifyChainKey(key);
	const zhKind =
		kind === "model" ? "模型" : kind === "provider" ? "供应商" : kind === "prefix" ? "前缀通配符" : "格式有误";
	return (
		key.toLowerCase().includes(needle) ||
		KEY_CHIP[kind].label.toLowerCase().includes(needle) ||
		zhKind.includes(needle) ||
		kind.includes(needle)
	);
}

function RuleRow({
	ruleKey,
	isDraft,
	defaultOpen,
	value,
	inheritedValue,
	models,
	roleIds,
	busy,
	onWrite,
	onDelete,
}: {
	ruleKey: string;
	isDraft: boolean;
	defaultOpen: boolean;
	value: string[] | undefined;
	inheritedValue: string[] | undefined;
	models: ModelOption[];
	roleIds: string[];
	busy: boolean;
	onWrite: (key: string, value: string[] | null) => Promise<void>;
	onDelete: () => void;
}) {
	const { t } = useT();
	const [open, setOpen] = useState(defaultOpen);
	const chain = useMemo(() => parseChain(value), [value]);
	const kind = KEY_CHIP[classifyChainKey(ruleKey)];
	const preview = isDraft
		? t("settingsModels.draftPreview")
		: chain.state === "list"
			? chain.items.join(" → ")
			: chain.state === "empty"
				? t("settingsModels.noFallbackStop")
				: inheritedValue
					? t("settingsModels.fallbackInheritedGlobal", {
						key: ruleKey,
						items: inheritedValue.join(" → ") || t("settingsModels.noFallbackStop"),
					})
					: "";

	return (
		<div>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				title={preview ? `${ruleKey}\n${preview}` : ruleKey}
				className="flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
			>
				<span className="min-w-0 flex-1">
					<span className="flex flex-wrap items-center gap-1.5">
						<Chip tone={kind.tone}>{kind.label}</Chip>
						<span className="min-w-0 break-all font-mono text-xs font-semibold text-[var(--text)]">{ruleKey}</span>
					</span>
					{preview && (
						<span className="mt-1 block break-all font-mono text-[11px] leading-[1.45] text-[var(--text-dim)]">{preview}</span>
					)}
				</span>
				<Chip tone={isDraft ? "neutral" : chain.state === "empty" ? "warning" : chain.state === "list" ? "success" : "neutral"}>
					{isDraft ? t("settingsModels.draftBadge") : chain.state === "empty" ? t("settingsModels.stateEmpty") : chain.state === "unset" ? t("settingsModels.stateUnset") : t("settingsModels.stateCount", { count: chain.items.length })}
				</Chip>
				<ChevronDown className={`mt-1 h-3 w-3 shrink-0 text-[var(--text-dim)] transition-transform ${open ? "rotate-180" : ""}`} />
			</button>
			{open && (
				<div className="space-y-2 px-4 pb-3">
					<FallbackChainEditor
						chainKey={ruleKey}
						value={value}
						models={models}
						roleIds={roleIds}
						onWrite={onWrite}
						onCollapse={() => setOpen(false)}
						unsetTitle={inheritedValue ? t("settingsModels.fallbackProjectUnsetTitle") : t("settingsModels.unsetRuleTitle")}
						emptyTitle={t("settingsModels.emptyRuleTitle")}
					/>
					{(isDraft || value !== undefined) && (
						<Button variant="danger" size="sm" icon={Trash2} disabled={busy} onClick={onDelete}>
							{t("settingsModels.deleteRuleBtn")}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}

/** Model / provider rules card: list, add flow, delete. */
export function ModelRulesSection({
	chains,
	inherited,
	models,
	roleIds,
	query,
	onWrite,
}: {
	chains: Record<string, string[]>;
	inherited: Record<string, string[]> | null;
	models: ModelOption[];
	roleIds: string[];
	query: string;
	onWrite: (key: string, value: string[] | null) => Promise<void>;
}) {
	const { t } = useT();
	const [drafts, setDrafts] = useState<string[]>([]);
	const [justAdded, setJustAdded] = useState<string | null>(null);
	const [addMode, setAddMode] = useState<"model" | "provider">("model");
	const [provider, setProvider] = useState("");
	const [prefix, setPrefix] = useState("");
	const [busy, setBusy] = useState(false);

	const providers = useMemo(() => [...new Set(models.map((m) => m.provider))].sort(), [models]);
	const saved = new Set([...ruleKeys(chains), ...(inherited ? ruleKeys(inherited) : [])]);
	const pending = drafts.filter((k) => !saved.has(k));
	const visible = [...saved, ...pending].filter((k) => ruleMatchesQuery(k, query));
	const searching = query.trim() !== "";
	if (searching && visible.length === 0) return null;

	const addRule = (key: string) => {
		const problem = validateChainKey(key);
		if (problem) {
			toast.error(t("settingsModels.ruleKeyProblem", { key, problem }));
			return;
		}
		if (!key.includes("/")) {
			toast.error(t("settingsModels.ruleFormatError"));
			return;
		}
		if (saved.has(key) || drafts.includes(key)) {
			toast.error(t("settingsModels.ruleAlreadyExists", { key }));
			setJustAdded(key);
			return;
		}
		setDrafts([...drafts, key]);
		setJustAdded(key);
	};

	const writeRule = async (key: string, value: string[] | null) => {
		await onWrite(key, value);
		setDrafts((existing) => existing.includes(key) ? existing.filter((draft) => draft !== key) : existing);
	};

	const removeRule = async (key: string) => {
		const ok = await confirmDialog(t("settingsModels.deleteRuleConfirmText", { key }), {
			title: t("settingsModels.deleteRuleConfirmTitle"),
			danger: true,
			okLabel: t("common.delete"),
		});
		if (!ok) return;
		setDrafts(drafts.filter((k) => k !== key));
		if (!Object.prototype.hasOwnProperty.call(chains, key)) return;
		setBusy(true);
		try {
			await onWrite(key, null);
		} catch (e) {
			toast.error(t("settingsModels.deleteRuleFailed", { error: errMsg(e) }));
		} finally {
			setBusy(false);
		}
	};

	return (
		<SettingsCard
			title={t("settingsModels.modelRulesTitle")}
			jump={t("settingsModels.modelRulesJump")}
			aside={t("settingsModels.rulesCountAside", { count: visible.length })}
			infoTip={t("settingsModels.modelRulesDesc")}
			clip
		>
			{visible.length === 0 ? (
				<p className="px-4 py-3 text-xs leading-5 text-[var(--text-dim)]">
					{t("settingsModels.emptyRulesText")}
				</p>
			) : (
				visible.map((k) => (
					<RuleRow
						key={k}
						ruleKey={k}
						isDraft={!saved.has(k)}
						defaultOpen={k === justAdded}
						value={chains[k]}
						inheritedValue={inherited?.[k]}
						models={models}
						roleIds={roleIds}
						busy={busy}
						onWrite={writeRule}
						onDelete={() => void removeRule(k)}
					/>
				))
			)}
			{!searching && (
				<div className="space-y-2 px-4 py-3">
					<div className="flex flex-wrap items-center gap-2">
						<span className="text-xs font-semibold text-[var(--text)]">{t("settingsModels.addRuleTitle")}</span>
						<Segmented
							size="sm"
							value={addMode}
							onChange={(m) => setAddMode(m === "provider" ? "provider" : "model")}
							options={[
								{ value: "model", label: t("settingsModels.ruleTypeModel") },
								{ value: "provider", label: t("settingsModels.ruleTypeProvider") },
							]}
						/>
					</div>
					{addMode === "model" ? (
						<ModelSelect
							catalogManaged
							closeOnSelect
							allowCustom
							direction="down"
							align="start"
							widthClass="w-[380px] max-w-[calc(100vw-2rem)]"
							label={t("settingsModels.selectModelForRule")}
							buttonClass={PICKER_BUTTON_CLASS}
							models={models}
							currentValue=""
							onSelect={(v) => {
								if (v) addRule(v);
							}}
						/>
					) : (
						<div className="flex flex-wrap items-center gap-1.5">
							<PopoverSelect
								aria-label={t("settingsModels.selectProviderOption")}
								value={provider}
								placeholder={t("settingsModels.selectProviderOption")}
								disabled={providers.length === 0}
								containerClassName="w-40"
								onChange={setProvider}
								options={providers.map((p) => ({ value: p, label: p }))}
							/>
							<input
								type="text"
								value={prefix}
								onChange={(e) => setPrefix(e.target.value)}
								spellCheck={false}
								placeholder={t("settingsModels.prefixPlaceholder")}
								title={t("settingsModels.prefixTitle")}
								className="w-40 rounded-lg hairline bg-[var(--well-bg)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text)] focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_40%,transparent)] focus:outline-none transition-all"
							/>
							<Button
								variant="primary"
								disabled={!provider}
								onClick={() => {
									addRule(buildWildcard(provider, prefix));
									setPrefix("");
								}}
							>
								{t("settingsModels.addRuleBtn")}
							</Button>
						</div>
					)}
				</div>
			)}
		</SettingsCard>
	);
}
