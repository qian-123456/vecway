/**
 * Launches a Universal (`chat`) session with Space Builder mode activated
 * (`/space-action enable`), pre-seeding either a new-space starter or an
 * existing custom space's config summary for interactive redesign.
 */

import type { SpaceConfig } from "../../../lib/contracts";
import { createSession } from "../../../lib/createSession";
import { errMsg } from "../../../lib/dialogs";
import { toast } from "../../../lib/toast";
import { useComposer } from "../../../stores/composer";
import { useSessions } from "../../../stores/sessions";
import { useUi } from "../../../stores/ui";
import { GLOBAL_WORKSPACE_ID } from "../../sessions/modes";
import {
	buildNewSpaceBuilderStarter,
	buildSpaceRebuildDraft,
} from "../../settings/sections/spacePromptAi";
import { setSpaceBuilderModeAction } from "./spaceBuilderStatus";
import { useSpaceBuilder } from "./spaceBuilderStore";

export interface LaunchSpaceBuilderOpts {
	/** When refining an existing custom space, pre-seed its current configuration. */
	existingSpace?: SpaceConfig | null;
	/** Display language flag (`locale === "zh-CN"`). */
	zh: boolean;
}

export async function launchSpaceBuilderSession({
	existingSpace,
	zh,
}: LaunchSpaceBuilderOpts): Promise<string | null> {
	const workspaces = useSessions.getState().workspaces;
	const globalWs =
		workspaces.find((w) => w.kind === "global" || w.id === GLOBAL_WORKSPACE_ID) ??
		workspaces[0];

	if (!globalWs) {
		toast.error(
			zh
				? "未找到可用工作区，无法启动 AI 空间构造会话"
				: "No workspace available to launch Space Builder",
		);
		return null;
	}

	try {
		const { sessionId, stub } = await createSession({
			cwd: globalWs.path,
			workspaceId: globalWs.id,
			mode: globalWs.kind === "global" ? "chat" : globalWs.mode,
		});

		useSessions.getState().upsert([stub]);
		useSpaceBuilder
			.getState()
			.hydrateState(sessionId, { v: 1, mode: "active", drafts: [] }, { force: true });

		// Enable Space Builder mode in the live extension so `vecway_space` is active immediately.
		void setSpaceBuilderModeAction(sessionId, true);

		const composer = useComposer.getState();
		const draftText = existingSpace
			? buildSpaceRebuildDraft(existingSpace, zh)
			: buildNewSpaceBuilderStarter(zh);
		composer.setDraft(sessionId, draftText);
		composer.setPrefillHint(
			sessionId,
			existingSpace
				? zh
					? `空间构造模式已开启：补充对「${existingSpace.name}」的调整想法后发送，AI 将生成可一键更新的空间草案卡`
					: `Space Builder active: add your notes for "${existingSpace.name}" and send to generate an update draft card`
				: zh
					? "空间构造模式已开启：描述你的使用场景后发送，或直接发送让 AI 提问引导并生成空间草案卡"
					: "Space Builder active: describe your workflow and send, or send as-is to let AI guide you",
		);

		useUi.getState().closeSettings();
		useUi.getState().selectSession(sessionId);
		composer.focusComposer(sessionId);

		toast.success(
			existingSpace
				? zh
					? `已在 Universal 开启「${existingSpace.name}」空间重构会话`
					: `Opened Space Builder in Universal for "${existingSpace.name}"`
				: zh
					? "已在 Universal 开启 AI 空间构造会话，描述你的需求后发送即可"
					: "Opened AI Space Builder in Universal — describe your needs and send",
		);
		return sessionId;
	} catch (e) {
		toast.error(errMsg(e));
		return null;
	}
}
