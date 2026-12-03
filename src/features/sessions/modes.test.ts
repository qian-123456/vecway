import { describe, expect, it } from "vitest";
import type { SpaceConfig, Workspace } from "../../lib/contracts";
import {
	getConfiguredSpaces,
	getSpaceMeta,
	isSpaceMode,
	modeGlobalWorkspace,
	modeHasProjects,
	resolveNewSessionTargetWorkspace,
} from "./modes";

const customProjectSpace: SpaceConfig = {
	id: "custom-quant-1a2b3",
	name: "Quant",
	icon: "compass",
	builtin: false,
	hasProjects: true,
	useDefaultPrompt: false,
	promptHeader: "Quant header",
	engineeringFooter: false,
	promptFooter: "General footer",
	defaultModel: null,
	defaultThinking: null,
	defaultApprovalMode: null,
};

const customLooseSpace: SpaceConfig = {
	...customProjectSpace,
	id: "custom-notes-4c5d6",
	name: "Scratchpad",
	hasProjects: false,
};

describe("spaces helpers", () => {
	it("resolves built-in and custom space metadata and project capability", () => {
		const spaces = [...getConfiguredSpaces(), customProjectSpace, customLooseSpace];
		expect(getSpaceMeta("custom-quant-1a2b3", spaces).label).toBe("Quant");
		expect(modeHasProjects("custom-quant-1a2b3", spaces)).toBe(true);
		expect(modeHasProjects("custom-notes-4c5d6", spaces)).toBe(false);
		expect(modeHasProjects("chat", spaces)).toBe(false);
		expect(isSpaceMode("custom-quant-1a2b3", spaces)).toBe(true);
		expect(isSpaceMode("missing-space", spaces)).toBe(false);
	});

	it("routes project-less custom spaces to the global workspace row", () => {
		const spaces = [...getConfiguredSpaces(), customLooseSpace];
		const globalWs: Workspace = {
			id: "global",
			path: "/tmp/global",
			name: "Universal",
			kind: "global",
			sort: 0,
			mode: "chat",
		};
		expect(modeGlobalWorkspace([globalWs], "custom-notes-4c5d6", spaces)).toEqual(globalWs);
		expect(
			resolveNewSessionTargetWorkspace("custom-notes-4c5d6", null, [], [globalWs], spaces),
		).toEqual(globalWs);
	});
});
