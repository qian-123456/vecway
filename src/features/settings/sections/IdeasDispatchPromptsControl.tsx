import clsx from "clsx";
import { Check, ChevronUp, Pencil, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import type { IdeaDispatchPreset, Settings } from "../../../lib/contracts";
import { useT } from "../../../stores/language";
import {
	defaultDispatchPreset,
	getDispatchPresetLabel,
	isBuiltinDispatchPresetId,
	normalizeDispatchPresets,
} from "../../backlog/dispatchPresets";
import { Button, INPUT_CLASS } from "../ui";

interface IdeasDispatchPromptsControlProps {
	settings: Settings | null;
	save: (patch: Partial<Settings>) => Promise<unknown>;
	onStatus?: (run: () => Promise<unknown>) => Promise<unknown>;
}

const TEXTAREA_CLASS =
	"w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-xs leading-5 text-[var(--text)] placeholder:text-[var(--text-dim)] focus:border-[var(--accent)] focus:outline-none";

export function IdeasDispatchPromptsControl({
	settings,
	save,
	onStatus,
}: IdeasDispatchPromptsControlProps) {
	const { t, locale } = useT();
	const { presets, activeId } = normalizeDispatchPresets(
		settings?.ideasDispatchPresets,
		settings?.ideasDispatchPresetId,
	);

	const [editingId, setEditingId] = useState<string | null>(null);
	const [labelDraft, setLabelDraft] = useState("");
	const [prefixDraft, setPrefixDraft] = useState("");
	const [suffixDraft, setSuffixDraft] = useState("");

	const commit = (patch: Partial<Settings>) => {
		const op = () => save(patch);
		return onStatus ? onStatus(op) : op();
	};

	const openEditor = (preset: IdeaDispatchPreset) => {
		setEditingId(preset.id);
		setLabelDraft(getDispatchPresetLabel(preset, locale));
		setPrefixDraft(preset.prefix);
		setSuffixDraft(preset.suffix);
	};

	const handleSelectDefault = (id: string) => {
		void commit({ ideasDispatchPresetId: id });
	};

	const handleAddPreset = () => {
		const baseSlug = `custom-${Date.now().toString(36)}`;
		const nextId = presets.some((p) => p.id === baseSlug) ? `${baseSlug}-1` : baseSlug;
		const created: IdeaDispatchPreset = {
			id: nextId,
			label: t("settingsSections.general.ideasDispatchNewPresetDefaultName"),
			prefix: "",
			suffix: "",
			builtin: false,
		};
		const nextList = [...presets, created];
		void commit({ ideasDispatchPresets: nextList });
		setEditingId(nextId);
		setLabelDraft(created.label);
		setPrefixDraft("");
		setSuffixDraft("");
	};

	const handleSaveEdit = (preset: IdeaDispatchPreset) => {
		const trimmedLabel = labelDraft.trim() || getDispatchPresetLabel(preset, locale);
		const nextList = presets.map((p) =>
			p.id === preset.id
				? {
						...p,
						label: trimmedLabel,
						prefix: prefixDraft,
						suffix: suffixDraft,
					}
				: p,
		);
		void commit({ ideasDispatchPresets: nextList });
		setEditingId(null);
	};

	const handleResetBuiltin = (preset: IdeaDispatchPreset) => {
		if (!isBuiltinDispatchPresetId(preset.id)) return;
		const def = defaultDispatchPreset(preset.id);
		const nextList = presets.map((p) => (p.id === preset.id ? def : p));
		void commit({ ideasDispatchPresets: nextList });
		if (editingId === preset.id) {
			setLabelDraft(getDispatchPresetLabel(def, locale));
			setPrefixDraft(def.prefix);
			setSuffixDraft(def.suffix);
		}
	};

	const handleDeleteCustom = (preset: IdeaDispatchPreset) => {
		if (preset.builtin || isBuiltinDispatchPresetId(preset.id)) return;
		const nextList = presets.filter((p) => p.id !== preset.id);
		const nextActive = activeId === preset.id ? "confirm" : activeId;
		void commit({
			ideasDispatchPresets: nextList,
			...(nextActive !== activeId ? { ideasDispatchPresetId: nextActive } : {}),
		});
		if (editingId === preset.id) {
			setEditingId(null);
		}
	};

	return (
		<div className="w-full space-y-2.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-xs text-[var(--text-muted)]">
					{t("settingsSections.general.ideasDispatchDesc")}
				</span>
				<Button size="sm" icon={Plus} disabled={!settings} onClick={handleAddPreset}>
					<span className="whitespace-nowrap">
						{t("settingsSections.general.ideasDispatchAddPreset")}
					</span>
				</Button>
			</div>

			<div className="divide-y divide-[var(--border)]/60 overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg)]/60">
				{presets.map((preset) => {
					const isActive = preset.id === activeId;
					const isEditing = editingId === preset.id;
					const isBuiltin = preset.builtin || isBuiltinDispatchPresetId(preset.id);
					const displayLabel = getDispatchPresetLabel(preset, locale);
					const defBuiltin = isBuiltinDispatchPresetId(preset.id)
						? defaultDispatchPreset(preset.id)
						: null;
					const builtinModified = Boolean(
						defBuiltin &&
							(preset.prefix !== defBuiltin.prefix ||
								preset.suffix !== defBuiltin.suffix ||
								preset.label !== defBuiltin.label),
					);
					const previewText =
						preset.prefix.trim() ||
						preset.suffix.trim() ||
						t("backlog.dispatchPromptPlainHint");

					const dirty =
						isEditing &&
						(labelDraft.trim() !== displayLabel ||
							prefixDraft !== preset.prefix ||
							suffixDraft !== preset.suffix);

					return (
						<div key={preset.id} className="px-3 py-2.5">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<button
									type="button"
									onClick={() => handleSelectDefault(preset.id)}
									className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
								>
									<span
										aria-hidden="true"
										className={clsx(
											"mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
											isActive
												? "border-[var(--accent)] bg-[var(--accent)] text-white"
												: "border-[var(--border-strong,var(--border))] bg-[var(--bg)]",
										)}
									>
										{isActive && <Check size={10} strokeWidth={3} />}
									</span>
									<span className="min-w-0 flex-1">
										<span className="flex flex-wrap items-center gap-1.5">
											<span className="text-[12.5px] font-medium text-[var(--text)]">
												{displayLabel}
											</span>
											<span className="shrink-0 whitespace-nowrap rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
												{isBuiltin
													? t("settingsSections.general.ideasDispatchBuiltinTag")
													: t("settingsSections.general.ideasDispatchCustomTag")}
											</span>
											{isActive && (
												<span className="shrink-0 whitespace-nowrap rounded bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
													{t("settingsSections.general.ideasDispatchDefaultBadge")}
												</span>
											)}
										</span>
										{!isEditing && (
											<span className="mt-0.5 block truncate text-[11px] text-[var(--text-dim)]">
												{previewText}
											</span>
										)}
									</span>
								</button>

								<div className="flex shrink-0 items-center gap-1">
									{builtinModified && (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => handleResetBuiltin(preset)}
										>
											<RotateCcw size={12} />
											<span className="whitespace-nowrap">
												{t("settingsSections.general.ideasDispatchResetBtn")}
											</span>
										</Button>
									)}
									{!isBuiltin && (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => handleDeleteCustom(preset)}
										>
											<Trash2 size={12} />
											<span className="whitespace-nowrap">
												{t("settingsSections.general.ideasDispatchDeleteBtn")}
											</span>
										</Button>
									)}
									{isEditing ? (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => setEditingId(null)}
										>
											<ChevronUp size={12} />
											<span className="whitespace-nowrap">
												{t("settingsSections.general.ideasDispatchCollapseBtn")}
											</span>
										</Button>
									) : (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => openEditor(preset)}
										>
											<Pencil size={12} />
											<span className="whitespace-nowrap">
												{t("settingsSections.general.ideasDispatchEditBtn")}
											</span>
										</Button>
									)}
								</div>
							</div>

							{isEditing && (
								<div className="mt-2.5 space-y-2 border-t border-[var(--border)]/50 pt-2.5">
									<label className="block space-y-1">
										<span className="text-[11px] font-medium text-[var(--text-muted)]">
											{t("settingsSections.general.ideasDispatchPresetNameLabel")}
										</span>
										<input
											type="text"
											value={labelDraft}
											onChange={(e) => setLabelDraft(e.target.value)}
											maxLength={64}
											className={clsx(INPUT_CLASS, "w-full")}
										/>
									</label>
									<label className="block space-y-1">
										<span className="text-[11px] font-medium text-[var(--text-muted)]">
											{t("settingsSections.general.ideasDispatchPrefixLabel")}
										</span>
										<textarea
											rows={2}
											value={prefixDraft}
											onChange={(e) => setPrefixDraft(e.target.value)}
											className={TEXTAREA_CLASS}
										/>
									</label>
									<label className="block space-y-1">
										<span className="text-[11px] font-medium text-[var(--text-muted)]">
											{t("settingsSections.general.ideasDispatchSuffixLabel")}
										</span>
										<textarea
											rows={2}
											value={suffixDraft}
											onChange={(e) => setSuffixDraft(e.target.value)}
											className={TEXTAREA_CLASS}
										/>
									</label>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<span className="text-[11px] text-[var(--text-dim)]">
											{t("settingsSections.general.ideasDispatchEmptyHint")}
										</span>
										<Button
											size="sm"
											variant="primary"
											disabled={!dirty && labelDraft.trim() === displayLabel}
											onClick={() => handleSaveEdit(preset)}
										>
											<span className="whitespace-nowrap">
												{t("settingsSections.general.ideasDispatchSaveBtn")}
											</span>
										</Button>
									</div>
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}
