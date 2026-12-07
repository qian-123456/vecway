/**
 * Pure helpers for Settings ▸ 空间: dynamic template-field reference and
 * 「让 AI 帮我改」 prefilled session drafts (mirrors PromptCompositionSection / NewAgentForm).
 */

import type { SpaceConfig } from "../../../lib/contracts";

export interface TemplateFieldDoc {
	token: string;
	zh: string;
	en: string;
}

export const TEMPLATE_FIELD_DOCS: readonly TemplateFieldDoc[] = [
	{
		token: "{{ ... }}",
		zh: "动态占位符：启动会话时替换为实时内容（如工具名、技能列表），不会原样发给模型。",
		en: "Dynamic placeholder: replaced with live session data (tool names, skills, etc.) before sending to the model.",
	},
	{
		token: "{% if ... %} ... {% endif %}",
		zh: "条件开关：只有满足条件时，中间的规则才会拼进系统提示词。",
		en: "Conditional block: included in the system prompt only when the condition holds.",
	},
	{
		token: "subagent",
		zh: "当前会话是否为子代理（主代理为 false，子代理为 true）。",
		en: "Whether the current session is a spawned subagent (false for main session).",
	},
	{
		token: "tools / toolRefs.*",
		zh: "当前会话真实启用的工具列表与工具调用名。",
		en: "Active tool list and resolved tool names available in this session.",
	},
	{
		token: "skills / rules",
		zh: "当前工作目录下自动发现的技能与规则文件。",
		en: "Skills and rule files discovered for the active workspace.",
	},
	{
		token: "browserEnabled / computerEnabled",
		zh: "当前是否启用了浏览器或桌面控制工具。",
		en: "Whether browser or native desktop automation tools are enabled.",
	},
];

export type SpacePromptTarget =
	| "header"
	| "middle"
	| "engineeringFooter"
	| "footer"
	| "subagentHandoff";

const TARGET_LABELS: Record<SpacePromptTarget, { zh: string; en: string; isTemplate: boolean }> = {
	header: {
		zh: "头部（角色定位与工作原则）",
		en: "Header (Role & Working Principles)",
		isTemplate: false,
	},
	middle: {
		zh: "中部（工具、技能与子代理骨架）",
		en: "Middle (Tools, Skills & Subagents Skeleton)",
		isTemplate: true,
	},
	engineeringFooter: {
		zh: "尾部（软件工程验证与交付模板）",
		en: "Footer (Engineering Verification Template)",
		isTemplate: true,
	},
	footer: {
		zh: "尾部（通用交付底线）",
		en: "Footer (General Delivery Principles)",
		isTemplate: false,
	},
	subagentHandoff: {
		zh: "尾部附带的子代理交接分支",
		en: "Subagent Hand-off Branch",
		isTemplate: true,
	},
};

function resolveTargetText(space: SpaceConfig, target: SpacePromptTarget): string {
	switch (target) {
		case "header":
			return space.promptHeader.trim();
		case "middle":
			return (space.promptMiddle ?? "").trim();
		case "engineeringFooter":
			return (space.promptEngineeringFooter ?? "").trim();
		case "footer":
			return space.promptFooter.trim();
		case "subagentHandoff":
			return (space.promptSubagentHandoff ?? "").trim();
	}
}

/**
 * Build a prefilled (never auto-sent) prompt for 「让 AI 帮我改」 on any section
 * of a space's 3-part system prompt.
 */
export function buildSpacePromptAssistDraft(
	space: SpaceConfig,
	target: SpacePromptTarget,
	zh: boolean,
): string {
	const currentText = resolveTargetText(space, target);
	const meta = TARGET_LABELS[target];

	if (zh) {
		return [
			`请帮我优化 Vecway「${space.name}」空间的${meta.zh}系统提示词。`,
			"",
			"【要求】",
			"- 保持英文输出（与底层工具骨架语言一致，避免切换界面语言时变化）。",
			...(meta.isTemplate
				? ["- 保留并正确使用原有的 `{{...}}` 与 `{% if ... %}` 动态模板语法，不要破坏条件分支和变量占位符。"]
				: []),
			"- 表述简洁、正向、可执行，不要写多余的反向否定。",
			"- 先问清楚我最想调整的方向，或者直接给出 1~2 个精炼的改写版本并说明改动点。",
			"",
			`## 当前${meta.zh}`,
			meta.isTemplate ? "```jinja2" : "```text",
			currentText || "(当前为空)",
			"```",
			"",
			"## 我想调整的方向（补充你的想法后发送）",
			"",
		].join("\n");
	}

	return [
		`Help me refine the ${meta.en} system prompt for the "${space.name}" space in Vecway.`,
		"",
		"Guidelines:",
		"- Keep the final prompt in concise, direct English so it matches the underlying template language.",
		...(meta.isTemplate
			? ["- Preserve valid Jinja `{{...}}` variables and `{% if ... %}` blocks so dynamic runtime injections keep working."]
			: []),
		"- Focus on positive, actionable principles without unnecessary boilerplate.",
		"- Propose 1–2 concise revisions and briefly explain the trade-offs.",
		"",
		`## Current ${meta.en}`,
		meta.isTemplate ? "```jinja2" : "```text",
		currentText || "(empty)",
		"```",
		"",
		"## What I want to change (add your notes before sending)",
		"",
	].join("\n");
}

/**
 * Build a prefilled (never auto-sent) prompt for 「让 AI 重新构造整个空间」
 * in Space Builder mode when refining an existing custom space.
 */
export function buildSpaceRebuildDraft(space: SpaceConfig, zh: boolean): string {
	const defaultsSummary = [
		space.defaultModel ? `model=${space.defaultModel}` : null,
		space.defaultThinking ? `thinking=${space.defaultThinking}` : null,
		space.defaultApprovalMode ? `approval=${space.defaultApprovalMode}` : null,
	]
		.filter(Boolean)
		.join(", ");

	if (zh) {
		return [
			`请帮我重新构造现有的自定义空间「${space.name}」（space id: \`${space.id}\`），并通过 \`vecway_space\` 提出更新后的空间草案卡（保留 \`draft.id: "${space.id}"\`）。`,
			"",
			"## 当前空间配置",
			`- 名称：${space.name}`,
			`- 图标：${space.icon}`,
			`- 形态：${space.hasProjects ? "包含项目目录" : "无项目"}`,
			`- 工程验证尾部：${space.engineeringFooter ? "开启" : "关闭"}`,
			...(defaultsSummary ? [`- 默认偏好：${defaultsSummary}`] : []),
			"",
			"### 当前头部提示词",
			"```text",
			space.promptHeader.trim() || "(当前为空)",
			"```",
			...(space.promptFooter.trim()
				? ["", "### 当前尾部提示词", "```text", space.promptFooter.trim(), "```"]
				: []),
			"",
			"## 我想调整的方向（补充你的想法后发送，或直接发送让 AI 先提问）",
			"",
		].join("\n");
	}

	return [
		`Help me redesign my existing custom space "${space.name}" (space id: \`${space.id}\`) and propose an updated Space Draft Card via \`vecway_space\` (keeping \`draft.id: "${space.id}"\`).`,
		"",
		"## Current Space Config",
		`- Name: ${space.name}`,
		`- Icon: ${space.icon}`,
		`- Layout: ${space.hasProjects ? "With Projects" : "No Projects"}`,
		`- Engineering Footer: ${space.engineeringFooter ? "Enabled" : "Disabled"}`,
		...(defaultsSummary ? [`- Defaults: ${defaultsSummary}`] : []),
		"",
		"### Current Header Prompt",
		"```text",
		space.promptHeader.trim() || "(empty)",
		"```",
		...(space.promptFooter.trim()
			? ["", "### Current Footer Prompt", "```text", space.promptFooter.trim(), "```"]
			: []),
		"",
		"## What I want to improve (add your notes or send as-is for clarifying questions)",
		"",
	].join("\n");
}

/** Starter prompt for creating a brand-new space in Space Builder mode. */
export function buildNewSpaceBuilderStarter(zh: boolean): string {
	return zh
		? "/space-builder 我想构造一个新的自定义空间，主要用来："
		: "/space-builder I want to build a new custom space focused on: ";
}
