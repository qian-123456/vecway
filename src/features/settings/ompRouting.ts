/**
 * Lightweight OMP settings placement and visibility routing.
 *
 * Intentionally free of `ompConfigMeta.ts` (~257 KB) and `ompConfigDefaults.ts`
 * so the settings shell and navigation router can map any OMP config key to its
 * host page without pulling the full schema dictionary into the initial overlay
 * chunk. Full metadata/conditions remain in `ompPlacement.ts` and `ompConfigMeta.ts`.
 */

import { t as translate, type Locale } from "../../lib/i18n";
import { useLanguageStore } from "../../stores/language";
import type { OmpConfigEntry } from "../../lib/contracts";

export type OmpHostPage =
	| "general"
	| "privacy"
	| "about"
	| "providers"
	| "thinking"
	| "helper-models"
	| "model-fallback"
	| "context-window"
	| "sessions"
	| "agents-md"
	| "prompt-composition"
	| "tools"
	| "files"
	| "shell"
	| "subagents"
	| "memory"
	| "skills"
	| "mcp"
	| "plugins"
	| "web"
	| "advanced";

export interface OmpSectionDef {
	/** Stable id, e.g. "thinking.level". */
	id: string;
	page: OmpHostPage;
	/** Sub-tab inside a host page ("keys" | "quota" on providers). */
	slot?: string;
	/** TUI group label (English), shown muted next to the heading. */
	tui?: string;
	/** Optional one-line lead under the heading. */
	description?: string;
}

interface SectionRule extends OmpSectionDef {
	/** Exact keys in display order. */
	exact?: readonly string[];
	prefixes?: readonly string[];
}

const FALLBACK_ID = "advanced.other";

/** Section table in display order (pages are interleaved by nav order, not grouped). */
const RULES: readonly SectionRule[] = [
	{ id: "general.system", page: "general", tui: "Power", exact: ["power.sleepPrevention"] },
	{ id: "privacy.omp", page: "privacy", tui: "Privacy", exact: ["secrets.enabled", "telemetry.otlpExportEnabled"] },
	{ id: "about.update", page: "about", tui: "Startup & Updates", exact: ["update.channel"] },
	{
		id: "providers.catalog",
		page: "providers",
		slot: "keys",
		tui: "Model",
		exact: ["enabledModels", "enabledProviders", "disabledProviders", "modelProviderOrder", "modelTags", "modelPresets"],
	},
	{
		id: "providers.advanced",
		page: "providers",
		slot: "keys",
		tui: "Protocol",
		exact: [
			"providers.antigravityEndpoint",
			"providers.fireworksTier",
			"providers.kimiApiFormat",
			"providers.muse-code.storeResponses",
			"providers.ollama-cloud.maxConcurrency",
			"providers.openaiLiveSteering",
			"providers.openaiWebsockets",
			"providers.openrouterVariant",
			"providers.anthropic.slowMode",
			"providers.cacheRetention",
			"providers.cacheWarming",
			"provider.appendOnlyContext",
		],
		prefixes: ["providers.", "provider.", "auth."],
	},
	{ id: "providers.resets", page: "providers", slot: "quota", tui: "Services", prefixes: ["codexResets.", "claudeResets."] },
	{
		id: "thinking.level",
		page: "thinking",
		tui: "Thinking",
		exact: [
			"defaultThinkingLevel",
			"providers.autoThinkingMaxEffort",
			"externalThinking",
			"omitThinking",
			"thinkingBudgets.minimal",
			"thinkingBudgets.low",
			"thinkingBudgets.medium",
			"thinkingBudgets.high",
			"thinkingBudgets.xhigh",
			"thinkingBudgets.max",
		],
	},
	{ id: "thinking.sampling", page: "thinking", tui: "Sampling", exact: ["temperature", "topP", "topK", "minP", "presencePenalty", "repetitionPenalty"] },
	{ id: "thinking.style", page: "thinking", tui: "Prompt", exact: ["personality", "textVerbosity"] },
	{ id: "thinking.tier", page: "thinking", tui: "Sampling", prefixes: ["tier."] },
	{ id: "helper.advisor", page: "helper-models", tui: "Advisor", prefixes: ["advisor."] },
	{ id: "helper.prewalk", page: "helper-models", tui: "Prewalk", prefixes: ["prewalk."] },
	{ id: "helper.images", page: "helper-models", tui: "Vision", prefixes: ["images."] },
	{ id: "helper.tiny", page: "helper-models", tui: "Tiny Model", exact: ["providers.tinyModelDevice", "providers.tinyModelDtype"] },
	{ id: "fallback.retry", page: "model-fallback", tui: "Retry & Fallback", exact: ["providers.anthropic.serverSideFallback"], prefixes: ["retry."] },
	{
		id: "fallback.timeouts",
		page: "model-fallback",
		tui: "Timeouts",
		exact: ["providers.streamFirstEventTimeoutSeconds", "providers.streamIdleTimeoutSeconds", "providers.maxInFlightRequests"],
	},
	{
		id: "fallback.guard",
		page: "model-fallback",
		tui: "Thinking",
		exact: ["features.unexpectedStopDetection"],
		prefixes: ["model.loopGuard.", "model.toolCallLoopGuard."],
	},
	{ id: "context.snapcompact", page: "context-window", tui: "Experimental", prefixes: ["snapcompact."] },
	{ id: "sessions.queue", page: "sessions", tui: "Input", exact: ["steeringMode", "followUpMode", "interruptMode"] },
	{ id: "sessions.ask", page: "sessions", tui: "Notifications", exact: ["ask.enabled", "ask.timeout"] },
	{ id: "sessions.modes", page: "sessions", tui: "Modes", prefixes: ["plan.", "goal."] },
	{ id: "sessions.keywords", page: "sessions", tui: "Magic Keywords", prefixes: ["magicKeywords."] },
	{ id: "sessions.title", page: "sessions", tui: "Modes", prefixes: ["title."] },
	{ id: "sessions.share", page: "sessions", tui: "Collab", prefixes: ["share."] },
	{ id: "rules.ttsr", page: "agents-md", tui: "Rules (TTSR)", prefixes: ["ttsr."] },
	{
		id: "prompt.contents",
		page: "prompt-composition",
		tui: "Prompt",
		exact: ["includeModelInPrompt", "includeWorkspaceTree", "inlineToolDescriptors", "skillful"],
		prefixes: ["contextFiles.", "workspace."],
	},
	{
		id: "tools.available",
		page: "tools",
		tui: "Available Tools",
		exact: [
			"archive.enabled",
			"astEdit.enabled",
			"astGrep.enabled",
			"checkpoint.enabled",
			"debug.enabled",
			"find.enabled",
			"generate_image.enabled",
			"glob.enabled",
			"grep.enabled",
			"launch.enabled",
			"ratchet.enabled",
			"security.enabled",
			"vault.enabled",
		],
	},
	{ id: "tools.approval", page: "tools", tui: "Approvals", exact: ["tools.approval"] },
	{ id: "tools.todo", page: "tools", tui: "Todos", prefixes: ["todo."] },
	{ id: "tools.search", page: "tools", tui: "Grep & Browser", prefixes: ["grep.", "astGrep."] },
	{ id: "tools.browser", page: "tools", tui: "Grep & Browser", prefixes: ["browser."] },
	{ id: "tools.computer", page: "tools", tui: "Computer", prefixes: ["computer."] },
	{ id: "tools.speech", page: "tools", tui: "Services", prefixes: ["speechgen.", "tts."] },
	{ id: "tools.github", page: "tools", tui: "GitHub", prefixes: ["github."] },
	{ id: "tools.ida", page: "tools", tui: "IDA Pro", prefixes: ["ida."] },
	{
		id: "tools.output",
		page: "tools",
		tui: "Output Limits",
		exact: [
			"tools.artifactHeadBytes",
			"tools.artifactMaxBytes",
			"tools.artifactSpillThreshold",
			"tools.artifactTailBytes",
			"tools.artifactTailLines",
			"tools.outputMaxColumns",
		],
	},
	{
		id: "tools.execution",
		page: "tools",
		tui: "Execution",
		exact: ["images.questionTimeoutMs", "tools.abortOnFabricatedResult", "tools.intentTracing", "tools.maxTimeout", "tools.format"],
		prefixes: ["async.", "tools.speculativeExecution."],
	},
	{ id: "tools.other", page: "tools", tui: "Available Tools", prefixes: ["tools."] },
	{ id: "files.edit", page: "files", tui: "Editing", prefixes: ["edit."] },
	{ id: "files.read", page: "files", tui: "Reading", exact: ["readLineNumbers"], prefixes: ["read."] },
	{ id: "files.summary", page: "files", tui: "Read Summaries", prefixes: ["read.summarize."] },
	{ id: "files.lsp", page: "files", tui: "LSP", prefixes: ["lsp."] },
	{ id: "shell.bash", page: "shell", tui: "Bash", exact: ["shellPath"], prefixes: ["bash.", "bashInterceptor."] },
	{ id: "shell.minimizer", page: "shell", tui: "Bash", prefixes: ["shellMinimizer."] },
	{ id: "shell.eval", page: "shell", tui: "Eval & Runtimes", prefixes: ["eval.", "python."] },
	{
		id: "subagents.behavior",
		page: "subagents",
		tui: "Subagents",
		// Ordered by importance × how often users touch it; unlisted keys sort after.
		exact: [
			"task.maxConcurrency",
			"task.eager",
			"task.maxRuntimeMs",
			"task.maxRecursionDepth",
			"task.maxEffort",
			"task.enableEffort",
			"task.disabledAgents",
			"task.softRequestBudget",
			"task.softRequestBudgetNotice",
			"task.batch",
			"task.enableLsp",
			"task.completionProbe",
			"task.showResolvedModelBadge",
			"task.prewalk",
			"task.speculativeLaunch",
			"task.structured",
			"task.agentIdleTtlMs",
			"tasks.todoClearDelay",
			"task.agentSoftRequestBudget",
			"task.agentPrewalk",
			"task.agentAdvisor",
			"task.agentCompactionThresholdOverrides",
			"task.agentServiceTierOverrides",
			"task.agentAccountPools",
			"task.agentModelOverrides",
		],
		prefixes: ["task.", "tasks."],
	},
	{
		id: "subagents.isolation",
		page: "subagents",
		tui: "Isolation",
		exact: [
			"task.isolation.enabled",
			"task.isolation.apply",
			"task.isolation.merge",
			"task.isolation.commits",
			"worktree.clone",
			"worktree.base",
			"worktree.cleanSource",
			"isolation.backend",
		],
		prefixes: ["task.isolation.", "isolation.", "worktree."],
	},
	{ id: "memory.general", page: "memory", tui: "General", exact: ["memory.backend"] },
	{ id: "memory.autolearn", page: "memory", tui: "Auto-Learn", prefixes: ["autolearn."] },
	{ id: "memory.local", page: "memory", tui: "General", prefixes: ["memories."] },
	{ id: "memory.hindsight", page: "memory", tui: "Hindsight", prefixes: ["hindsight."] },
	{ id: "memory.mnemopi", page: "memory", tui: "Mnemopi", prefixes: ["mnemopi."] },
	{ id: "memory.sharpshooter", page: "memory", tui: "Sharpshooter", prefixes: ["sharpshooter."] },
	{ id: "skills.skills", page: "skills", tui: "Skills", prefixes: ["skills."] },
	{ id: "skills.commands", page: "skills", tui: "Commands & Skills", prefixes: ["commands."] },
	{ id: "mcp.runtime", page: "mcp", tui: "Discovery & MCP", prefixes: ["mcp."] },
	{ id: "mcp.xdev", page: "mcp", tui: "Discovery & MCP", exact: ["tools.xdev", "tools.xdevDocs", "tools.xdevInlineDevices"] },
	{
		id: "plugins.extensions",
		page: "plugins",
		tui: "Extensions",
		exact: ["extensions", "disabledExtensions", "marketplace.autoUpdate"],
		prefixes: ["extensionHandlers."],
	},
	{
		id: "web.tools",
		page: "web",
		tui: "Available Tools",
		exact: ["web_search.enabled", "fetch.enabled", "providers.fetch", "providers.webSearchTimeoutSeconds"],
	},
	{ id: "web.exa", page: "web", tui: "Services", prefixes: ["exa."] },
	{ id: "web.searxng", page: "web", tui: "Services", prefixes: ["searxng."] },
	{ id: "advanced.autoqa", page: "advanced", tui: "Developer", prefixes: ["dev."] },
	{ id: FALLBACK_ID, page: "advanced" },
];

export const OMP_SECTIONS: readonly OmpSectionDef[] = RULES.map(({ id, page, slot, tui, description }) => {
	const def: OmpSectionDef = { id, page };
	if (slot) def.slot = slot;
	if (tui) def.tui = tui;
	if (description) def.description = description;
	return def;
});

const currentLocale = (): Locale => useLanguageStore.getState().locale;

/** Localized section heading (messages `settingsCore.ompSection.<id>`). */
export function ompSectionTitle(section: OmpSectionDef, locale: Locale = currentLocale()): string {
	return translate(`settingsCore.ompSection.${section.id}`, undefined, locale);
}

/** Terminal-only prefixes (TUI chrome, CLI-only commands): never shown. Trailing dot on purpose. */
const HIDDEN_PREFIXES: readonly string[] = [
	"theme.",
	"statusLine.",
	"composer.",
	"tui.",
	"display.",
	"terminal.",
	"startup.",
	"keybindings.",
	"paste.",
	"speech.",
	"stt.",
	"live.",
	"spelling.",
	"loop.",
	"gc.",
	"stream.",
	"collab.",
	"recap.",
	"commit.",
];

/** Individual terminal-only keys and keys the desktop owns natively. */
const HIDDEN_KEYS: Readonly<Record<string, true>> = {
	"symbolPreset": true,
	"colorBlindMode": true,
	"showHardwareCursor": true,
	"autocompleteMaxVisible": true,
	"emojiAutocomplete": true,
	"doubleEscapeAction": true,
	"treeFilterMode": true,
	"autoResume": true,
	"completion.notify": true,
	"error.notify": true,
	"read.toolResultPreview": true,
	"setupVersion": true,
	"hideThinkingBlock": true,
	"proseOnlyThinking": true,
	"expandThinkingBlocks": true,
	"branchSummary.enabled": true,
	"branchSummary.reserveTokens": true,
	"ask.notify": true,
	"git.enabled": true,
	"goal.statusInFooter": true,
	"read.renderMarkdown": true,
	"mcp.renderMarkdownResults": true,
	"task.showResolvedModelBadge": true,
	"tasks.todoClearDelay": true,
	"dev.autoqaConsent": true,
	"input.bareExitOnEmptySession": true,
	"input.bareSlashCommands": true,
	"worktree.onStart": true,
	"worktree.onExit": true,
	"memories.enabled": true,
	// The desktop passes --approval-mode on every spawn; 通用 ▸ 审批模式 is the real control.
	"tools.approvalMode": true,
};

/** Keys owned by dedicated desktop editors (model roles, fallback chain, context window). */
const EDITOR_KEYS: Readonly<Record<string, true>> = {
	"modelRoles": true,
	"task.agentModelOverrides": true,
	"retry.fallbackChains": true,
	"retry.modelFallback": true,
	"retry.fallbackOn": true,
	"retry.fallbackRevertPolicy": true,
	"retry.usageAwareFallback": true,
	"retry.usageReservePct": true,
	"retry.usageReservePolicy": true,
	"cycleOrder": true,
	"modelRoleStorage": true,
	"extendedContext": true,
};
const EDITOR_PREFIXES: readonly string[] = ["compaction.", "contextPromotion."];

/** False for terminal-only keys and keys rendered by dedicated editors. */
export function isDesktopRelevant(key: string): boolean {
	if (HIDDEN_KEYS[key] || EDITOR_KEYS[key]) return false;
	return !HIDDEN_PREFIXES.some((p) => key.startsWith(p)) && !EDITOR_PREFIXES.some((p) => key.startsWith(p));
}

const SECTION_INDEX = new Map(RULES.map((r, i) => [r.id, i]));
const EXACT = new Map<string, { rule: SectionRule; order: number }>();
const PREFIXES: { prefix: string; rule: SectionRule }[] = [];
for (const rule of RULES) {
	rule.exact?.forEach((key, order) => {
		if (EXACT.has(key)) throw new Error(`duplicate exact placement for ${key}`);
		EXACT.set(key, { rule, order });
	});
	for (const prefix of rule.prefixes ?? []) PREFIXES.push({ prefix, rule });
}
PREFIXES.sort((a, b) => b.prefix.length - a.prefix.length);
const TOOL_SWITCH = /^[^.]+\.enabled$/;
const TOOLS_AVAILABLE = RULES.find((r) => r.id === "tools.available") as SectionRule;
const FALLBACK = RULES.find((r) => r.id === FALLBACK_ID) as SectionRule;

function resolve(key: string): { rule: SectionRule; rank: number } {
	const exact = EXACT.get(key);
	if (exact) return { rule: exact.rule, rank: exact.order };
	const hit = PREFIXES.find((p) => key.startsWith(p.prefix));
	if (hit) return { rule: hit.rule, rank: TOOL_SWITCH.test(key) ? 1_000 : 1_001 };
	if (TOOL_SWITCH.test(key)) return { rule: TOOLS_AVAILABLE, rank: 1_000 };
	return { rule: FALLBACK, rank: 1_001 };
}

function toDef(rule: SectionRule): OmpSectionDef {
	return OMP_SECTIONS[SECTION_INDEX.get(rule.id) as number];
}

/** True when `key` matches a desktop-relevant explicit OMP placement rule (exact, prefix, or `*.enabled`). */
export function isKnownRoutedOmpKey(key: string): boolean {
	if (!isDesktopRelevant(key)) return false;
	return EXACT.has(key) || PREFIXES.some((p) => key.startsWith(p.prefix)) || TOOL_SWITCH.test(key);
}

/** Placement for a key (callers filter with isDesktopRelevant first). */
export function ompSectionFor(key: string): OmpSectionDef {
	return toDef(resolve(key).rule);
}

/** Sections of a host page in display order; `slot` narrows to one sub-tab. */
export function ompSectionsForPage(page: OmpHostPage, slot?: string): readonly OmpSectionDef[] {
	return OMP_SECTIONS.filter((s) => s.page === page && (slot === undefined || s.slot === slot));
}

/** Desktop-relevant entries of a page grouped by section, rows ordered per the section table. */
export function groupEntriesForPage(
	entries: readonly OmpConfigEntry[],
	page: OmpHostPage,
	slot?: string,
): { section: OmpSectionDef; entries: OmpConfigEntry[] }[] {
	const buckets = new Map<string, { entry: OmpConfigEntry; rank: number }[]>();
	for (const entry of entries) {
		if (!isDesktopRelevant(entry.key)) continue;
		const { rule, rank } = resolve(entry.key);
		if (rule.page !== page || (slot !== undefined && rule.slot !== slot)) continue;
		let list = buckets.get(rule.id);
		if (!list) buckets.set(rule.id, (list = []));
		list.push({ entry, rank });
	}
	const out: { section: OmpSectionDef; entries: OmpConfigEntry[] }[] = [];
	for (const section of ompSectionsForPage(page, slot)) {
		const list = buckets.get(section.id);
		if (!list) continue;
		list.sort((a, b) => a.rank - b.rank || (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0));
		out.push({ section, entries: list.map((x) => x.entry) });
	}
	return out;
}
