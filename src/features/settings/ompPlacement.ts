/**
 * [D] Where each omp config key lives in the desktop settings (one place per key),
 * plus TUI visibility conditions and rich search metadata.
 *
 * Pure placement/visibility routing lives in `ompRouting.ts` (re-exported here)
 * so the settings shell can route keys without pulling `ompConfigMeta.ts` (~257 KB)
 * into the initial overlay bundle.
 */

import { t as translate, type Locale } from "../../lib/i18n";
import { useLanguageStore } from "../../stores/language";
import { OMP_CONFIG_DEFAULTS } from "./ompConfigDefaults";
import {
	OMP_CONFIG_META,
	ompConfigDescription,
	ompConfigTitle,
} from "./ompConfigMeta";
import { ompSectionFor, ompSectionTitle } from "./ompRouting";

export {
	OMP_SECTIONS,
	groupEntriesForPage,
	isDesktopRelevant,
	isKnownRoutedOmpKey,
	ompSectionFor,
	ompSectionTitle,
	ompSectionsForPage,
	type OmpHostPage,
	type OmpSectionDef,
} from "./ompRouting";

const currentLocale = (): Locale => useLanguageStore.getState().locale;

// ---------------------------------------------------------------------------
// TUI conditions
// ---------------------------------------------------------------------------

type ValueOf = (key: string) => unknown;

interface Condition {
	met(v: ValueOf): boolean;
}

const MEMORY_BACKEND = "memory.backend";

function backendIs(backend: string): (v: ValueOf) => boolean {
	return (v) => v(MEMORY_BACKEND) === backend;
}

/** Conditions by omp `ui.condition` id (omp config/settings-ui.ts CONDITIONS). */
const CONDITIONS: Readonly<Record<string, Condition>> = {
	advisorEnabled: { met: (v) => v("advisor.enabled") === true },
	hindsightActive: { met: backendIs("hindsight") },
	mnemopiActive: { met: backendIs("mnemopi") },
	sharpshooterActive: { met: backendIs("sharpshooter") },
	localMemoryActive: { met: backendIs("local") },
	autolearnActive: { met: (v) => v("autolearn.enabled") === true },
	autoThinkingActive: { met: (v) => v("defaultThinkingLevel") === "auto" },
	usageAwareFallbackEnabled: { met: (v) => v("retry.usageAwareFallback") === true },
	planModeEnabled: { met: (v) => v("plan.enabled") !== false },
	planAutosaveEnabled: { met: (v) => v("plan.enabled") !== false && v("plan.autosave") === true },
	vimModeEnabled: { met: (v) => v("tui.vimMode") === true },
};

/** Conditions that cannot gate a desktop row (terminal capability, platform, provenance): always met. */
const ALWAYS_MET: Readonly<Record<string, true>> = {
	macOS: true,
	hasImageProtocol: true,
	nativeRendering: true,
	contextFilesExtraNotProject: true,
};

/** Condition id for a key: omp's `ui.condition`, else its settings family. */
function conditionIdFor(key: string): string | null {
	const declared = OMP_CONFIG_META[key]?.condition;
	if (declared) return declared;
	if (key.startsWith("hindsight.")) return "hindsightActive";
	if (key.startsWith("mnemopi.")) return "mnemopiActive";
	if (key.startsWith("sharpshooter.")) return "sharpshooterActive";
	if (key.startsWith("memories.") && key !== "memories.enabled") return "localMemoryActive";
	if (key.startsWith("advisor.") && key !== "advisor.enabled") return "advisorEnabled";
	if (key.startsWith("autolearn.") && key !== "autolearn.enabled") return "autolearnActive";
	if (key === "providers.autoThinkingMaxEffort") return "autoThinkingActive";
	if (key === "plan.autosaveDir") return "planAutosaveEnabled";
	if (key.startsWith("plan.") && key !== "plan.enabled") return "planModeEnabled";
	return null;
}

function conditionFor(key: string): Condition | null {
	const id = conditionIdFor(key);
	if (!id || ALWAYS_MET[id]) return null;
	return CONDITIONS[id] ?? null;
}

/** True when the row should be shown given the current config (unset values use schema defaults). */
export function ompConditionMet(key: string, valueOf: (key: string) => unknown): boolean {
	const condition = conditionFor(key);
	if (!condition) return true;
	return condition.met((k) => {
		const value = valueOf(k);
		return value === undefined || value === null ? OMP_CONFIG_DEFAULTS[k] : value;
	});
}

/** Hint explaining why a conditional row is hidden, or null for unconditional keys. */
export function ompConditionHint(key: string, locale: Locale = currentLocale()): string | null {
	const id = conditionIdFor(key);
	if (!id || ALWAYS_MET[id]) return null;
	if (!CONDITIONS[id]) return null;
	return translate(`settingsCore.ompCondition.${id}`, undefined, locale);
}

// ---------------------------------------------------------------------------
// TUI location + search
// ---------------------------------------------------------------------------

const TUI_TAB_LABELS: Readonly<Record<string, string>> = {
	appearance: "Appearance",
	model: "Model",
	interaction: "Interaction",
	context: "Context",
	memory: "Memory",
	files: "Files",
	shell: "Shell",
	tools: "Tools",
	tasks: "Tasks",
	providers: "Providers",
};

/** Where the same setting lives in omp's terminal /settings, e.g. 「终端 /settings › Model › Thinking · Default Thinking Level」. */
export function ompTuiLocation(key: string, locale: Locale = currentLocale()): string | null {
	const meta = OMP_CONFIG_META[key];
	if (!meta?.tab) return null;
	const parts = [translate("settingsCore.ompCondition.terminalPrefix", undefined, locale), TUI_TAB_LABELS[meta.tab] ?? meta.tab];
	if (meta.group) parts.push(meta.group);
	const where = parts.join(" › ");
	return meta.label ? `${where} · ${meta.label}` : where;
}

/** Search haystack: key, title, English TUI label, description, section title, TUI group. */
export function ompSearchTerms(key: string, locale: Locale = currentLocale()): string[] {
	const meta = OMP_CONFIG_META[key];
	const section = ompSectionFor(key);
	const secTitle = ompSectionTitle(section, locale);
	const terms = [
		key,
		ompConfigTitle(key, locale),
		meta?.label,
		ompConfigDescription(key, undefined, locale),
		secTitle,
		ompSectionTitle(section, "zh-CN"),
		section.tui,
	];
	return terms.filter((t): t is string => typeof t === "string" && t.length > 0);
}
