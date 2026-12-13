import { homeDir } from "@tauri-apps/api/path";
import { Sparkles } from "lucide-react";
import { useState } from "react";
import { createSession } from "../../../lib/createSession";
import { errMsg } from "../../../lib/dialogs";
import type { LidConfig, LidSnapshot } from "../../../lib/ipc";
import { toast } from "../../../lib/toast";
import { useComposer } from "../../../stores/composer";
import { type Translate, useT } from "../../../stores/language";
import { useSessions } from "../../../stores/sessions";
import { useUi } from "../../../stores/ui";
import { GLOBAL_WORKSPACE_ID } from "../../sessions/modes";
import { Button, SettingRow } from "../ui";
import { useSettingsScopeSessionId } from "../useAppSettings";

type AdvisorProps = { apps: LidSnapshot["apps"]; config: LidConfig };

function reasonKey({ reason, protected: isProtected }: LidSnapshot["apps"][number]) {
	switch (reason) {
		case "System or background application": return "lidAppAdvisor.reason.system";
		case "Kept by your allowlist": return "lidAppAdvisor.reason.allowlist";
		case "Agent, terminal, or network service": return "lidAppAdvisor.reason.service";
		default: return isProtected ? "lidAppAdvisor.reason.otherProtected" : "lidAppAdvisor.reason.unknown";
	}
}

function buildDraft({ apps, config }: AdvisorProps, t: Translate): string {
	const ruledIds = new Set<string>();
	for (const id of config.keep) ruledIds.add(id.toLowerCase());
	for (const id of config.pause) ruledIds.add(id.toLowerCase());
	const detected: string[] = [];
	for (const app of apps) {
		const reason = reasonKey(app);
		if (reason === "lidAppAdvisor.reason.system" && !ruledIds.has(app.id.toLowerCase())) continue;
		detected.push(`- ${JSON.stringify(app.name)} (${JSON.stringify(app.id)}): ${t(reason)}`);
	}
	return [
		t("lidAppAdvisor.prompt"),
		"",
		t("lidAppAdvisor.detected"),
		...(detected.length ? detected : [t("lidAppAdvisor.noneDetected")]),
		"",
		t("lidAppAdvisor.currentRules"),
		t("lidAppAdvisor.keep", { ids: JSON.stringify(config.keep) }),
		t("lidAppAdvisor.pause", { ids: JSON.stringify(config.pause) }),
		t(config.aggressive ? "lidAppAdvisor.aggressiveOn" : "lidAppAdvisor.aggressiveOff"),
	].join("\n");
}

export function LidAppAdvisor({ apps, config }: AdvisorProps) {
	const { t } = useT();
	const scopeSessionId = useSettingsScopeSessionId();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const askAi = async () => {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			const draft = buildDraft({ apps, config }, t);
			const { sessions, workspaces, upsert } = useSessions.getState();
			const session = scopeSessionId ? sessions[scopeSessionId] : undefined;
			const workspace = session
				? workspaces.find((w) => w.id === session.workspaceId)
					?? workspaces.find((w) => w.path === session.cwd && w.mode === session.mode)
				: workspaces.find((w) => w.id === GLOBAL_WORKSPACE_ID);
			const cwd = session?.cwd || workspace?.path || (await homeDir().catch(() => null)) || ".";
			const { sessionId, stub } = await createSession({ cwd, workspaceId: workspace?.id ?? null, mode: session?.mode });
			upsert([stub]);
			useComposer.getState().setDraft(sessionId, draft);
			useUi.getState().selectSession(sessionId);
			toast.success(t("lidAppAdvisor.created"));
		} catch (e) {
			setError(t("lidAppAdvisor.failed", { error: errMsg(e) }));
		} finally {
			setPending(false);
		}
	};

	return (
		<SettingRow label={t("lidAppAdvisor.label")} description={t("lidAppAdvisor.title")} control={(
			<Button icon={Sparkles} loading={pending} onClick={() => void askAi()}>
				{t("lidAppAdvisor.button")}
			</Button>
		)}>
			{error && <p role="alert" className="select-text [overflow-wrap:anywhere] text-xs text-[var(--status-error)]">{error}</p>}
		</SettingRow>
	);
}
