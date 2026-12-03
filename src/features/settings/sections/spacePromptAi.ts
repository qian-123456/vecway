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

export type SpacePromptTarget = "header" | "footer";

/**
 * Build a prefilled (never auto-sent) prompt for 「让 AI 帮我改」 on a space's
 * editable header or general footer.
 */
export function buildSpacePromptAssistDraft(
	space: SpaceConfig,
	target: SpacePromptTarget,
	zh: boolean,
): string {
	const currentText =
		target === "header" ? space.promptHeader.trim() : space.promptFooter.trim();

	if (zh) {
		const partLabel =
			target === "header" ? "头部（角色定位与工作原则）" : "尾部（通用交付底线）";
		return [
			`请帮我优化 Vecway「${space.name}」空间的${partLabel}系统提示词。`,
			"",
			"【要求】",
			"- 保持英文输出（与底层工具骨架语言一致，避免切换界面语言时变化）。",
			"- 表述简洁、正向、可执行，不要写多余的反向否定。",
			"- 先问清楚我最想调整的方向，或者直接给出 1~2 个精炼的改写版本并说明改动点。",
			"",
			`## 当前${partLabel}`,
			"```text",
			currentText || "(当前为空)",
			"```",
			"",
			"## 我想调整的方向（补充你的想法后发送）",
			"",
		].join("\n");
	}

	const partLabel =
		target === "header"
			? "Header (Role & Working Principles)"
			: "Footer (General Delivery Principles)";
	return [
		`Help me refine the ${partLabel} system prompt for the "${space.name}" space in Vecway.`,
		"",
		"Guidelines:",
		"- Keep the final prompt in concise, direct English so it matches the locked tool skeleton.",
		"- Focus on positive, actionable principles without unnecessary boilerplate.",
		"- Propose 1–2 concise revisions and briefly explain the trade-offs.",
		"",
		`## Current ${partLabel}`,
		"```text",
		currentText || "(empty)",
		"```",
		"",
		"## What I want to change (add your notes before sending)",
		"",
	].join("\n");
}
