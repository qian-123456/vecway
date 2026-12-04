import type { IdeaDispatchPreset, Settings } from "../../lib/contracts";
import type { Locale } from "../../lib/i18n";

export const BUILTIN_DISPATCH_PRESET_IDS = ["confirm", "execute", "plain"] as const;
export type BuiltinDispatchPresetId = (typeof BUILTIN_DISPATCH_PRESET_IDS)[number];

const BUILTIN_LABELS: Record<Locale, Record<BuiltinDispatchPresetId, string>> = {
	"zh-CN": {
		confirm: "先确认再动手",
		execute: "直接做完汇报",
		plain: "不加要求",
	},
	"en-US": {
		confirm: "Confirm first",
		execute: "Do & report",
		plain: "No extra prompt",
	},
};

export function defaultDispatchPreset(id: BuiltinDispatchPresetId): IdeaDispatchPreset {
	switch (id) {
		case "confirm":
			return {
				id: "confirm",
				label: BUILTIN_LABELS["zh-CN"].confirm,
				prefix: "请先阅读以下待办条目，与我确认你的理解、方案与关键细节，确认后再动手修改。",
				suffix: "",
				builtin: true,
			};
		case "execute":
			return {
				id: "execute",
				label: BUILTIN_LABELS["zh-CN"].execute,
				prefix: "请按顺序处理以下待办条目：",
				suffix: "完成后请简要汇报改动内容与验证方式。",
				builtin: true,
			};
		case "plain":
			return {
				id: "plain",
				label: BUILTIN_LABELS["zh-CN"].plain,
				prefix: "",
				suffix: "",
				builtin: true,
			};
	}
}

export function defaultDispatchPresets(): IdeaDispatchPreset[] {
	return BUILTIN_DISPATCH_PRESET_IDS.map((id) => defaultDispatchPreset(id));
}

export function isBuiltinDispatchPresetId(id: string): id is BuiltinDispatchPresetId {
	return (BUILTIN_DISPATCH_PRESET_IDS as readonly string[]).includes(id);
}

/** Normalize preset list so built-in presets always exist (preserving user edits) and `activeId` is valid. */
export function normalizeDispatchPresets(
	rawPresets: readonly IdeaDispatchPreset[] | null | undefined,
	activeId: string | null | undefined,
): { presets: IdeaDispatchPreset[]; activeId: string } {
	const seen = new Set<string>();
	const byId = new Map<string, IdeaDispatchPreset>();
	const custom: IdeaDispatchPreset[] = [];

	for (const item of rawPresets ?? []) {
		const id = item.id?.trim() ?? "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const label = item.label?.trim() ?? "";
		if (isBuiltinDispatchPresetId(id)) {
			const def = defaultDispatchPreset(id);
			byId.set(id, {
				id,
				label: label || def.label,
				prefix: item.prefix ?? "",
				suffix: item.suffix ?? "",
				builtin: true,
			});
		} else if (label) {
			custom.push({
				id,
				label,
				prefix: item.prefix ?? "",
				suffix: item.suffix ?? "",
				builtin: false,
			});
		}
	}

	const presets: IdeaDispatchPreset[] = [];
	for (const id of BUILTIN_DISPATCH_PRESET_IDS) {
		presets.push(byId.get(id) ?? defaultDispatchPreset(id));
	}
	presets.push(...custom);

	const trimmedActive = activeId?.trim() ?? "";
	const resolvedActive = presets.some((p) => p.id === trimmedActive) ? trimmedActive : "confirm";
	return { presets, activeId: resolvedActive };
}

/** Resolve active preset given optional per-session or per-automation override. */
export function resolveDispatchPreset(
	settings: Pick<Settings, "ideasDispatchPresetId" | "ideasDispatchPresets"> | null | undefined,
	overrideId?: string | null,
): IdeaDispatchPreset {
	const { presets, activeId } = normalizeDispatchPresets(
		settings?.ideasDispatchPresets,
		settings?.ideasDispatchPresetId,
	);
	const trimmedOverride = overrideId?.trim();
	if (trimmedOverride) {
		const hit = presets.find((p) => p.id === trimmedOverride);
		if (hit) return hit;
	}
	return presets.find((p) => p.id === activeId) ?? presets[0];
}

/** Localized display label for untouched built-in labels; user-renamed labels show verbatim. */
export function getDispatchPresetLabel(preset: IdeaDispatchPreset, locale: Locale): string {
	if (isBuiltinDispatchPresetId(preset.id)) {
		const zhLabel = BUILTIN_LABELS["zh-CN"][preset.id];
		if (!preset.label.trim() || preset.label.trim() === zhLabel) {
			return BUILTIN_LABELS[locale][preset.id];
		}
	}
	return preset.label;
}

/** Wrap a formatted attached-ideas body with a preset's non-empty prefix and suffix. */
export function applyDispatchPreset(
	body: string,
	preset: Pick<IdeaDispatchPreset, "prefix" | "suffix"> | null | undefined,
): string {
	const trimmedBody = body.trim();
	if (!preset) return trimmedBody;
	const parts: string[] = [];
	const prefix = preset.prefix.trim();
	if (prefix) parts.push(prefix);
	if (trimmedBody) parts.push(trimmedBody);
	const suffix = preset.suffix.trim();
	if (suffix) parts.push(suffix);
	return parts.join("\n\n");
}
