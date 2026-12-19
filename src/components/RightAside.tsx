import React, { Suspense, lazy } from "react";
import { type RightTab, useUi } from "../stores/ui";
import { useTabBadges } from "../features/sessions/useTabBadges";
import { RightPanelHeader } from "./RightPanelHeader";
import { RightPanelEmptyState } from "./RightPanelEmptyState";
import { tNow } from "../stores/language";
import { useFilePreview } from "../stores/filePreview";
import { ShellErrorBoundary } from "./ShellErrorBoundary";
// Only the active tab is mounted, so each panel (xterm, git, …) loads on first open.
const RightAskPanel = lazy(() =>
	import("../features/chat/ask/AskPanel").then((m) => ({ default: m.RightAskPanel })),
);
const FileExplorer = lazy(() =>
	import("../features/explorer/FileExplorer").then((m) => ({ default: m.FileExplorer })),
);
const SideChatPanel = lazy(() =>
	import("../features/sidechat/SideChatPanel").then((m) => ({ default: m.SideChatPanel })),
);
const HeatmapPanel = lazy(() =>
	import("../features/heatmap/HeatmapPanel").then((m) => ({ default: m.HeatmapPanel })),
);
const GitPanel = lazy(() =>
	import("../features/git/GitPanel").then((m) => ({ default: m.GitPanel })),
);
const ServicesPanel = lazy(() =>
	import("../features/services/ServicesPanel").then((m) => ({ default: m.ServicesPanel })),
);
const CommandTerminalPanel = lazy(() =>
	import("../features/terminal/CommandTerminalPanel").then((m) => ({ default: m.CommandTerminalPanel })),
);
const PlanPanel = lazy(() =>
	import("../features/chat/PlanPanel").then((m) => ({ default: m.PlanPanel })),
);
const AutomationDraftsPanel = lazy(() =>
	import("../features/chat/automation/AutomationDraftsPanel").then((m) => ({
		default: m.AutomationDraftsPanel,
	})),
);
const SpaceDraftsPanel = lazy(() =>
	import("../features/chat/spaceBuilder/SpaceDraftsPanel").then((m) => ({
		default: m.SpaceDraftsPanel,
	})),
);
const FilePreviewPanel = lazy(() =>
	import("../features/files/FilePreviewPanel").then((m) => ({ default: m.FilePreviewPanel })),
);

function RightPanelBody({ tab }: { tab: RightTab }) {
	switch (tab) {
		case "explorer":
			return <FileExplorer />;
		case "sidechat":
			return <SideChatPanel />;
		case "heatmap":
			return <HeatmapPanel />;
		case "git":
			return <GitPanel />;
		case "services":
			return <ServicesPanel />;
		case "terminal":
			return <CommandTerminalPanel />;
		case "plan":
			return <PlanPanel />;
		case "automation":
			return <AutomationDraftsPanel />;
		case "space":
			return <SpaceDraftsPanel />;
		case "ask":
			return <RightAskPanel />;
		case "files":
			return <FilePreviewPanel />;
	}
}

export const RightAside = React.memo(function RightAside({
	width,
	maximized = false,
	centerResetKey,
}: {
	width?: number;
	maximized?: boolean;
	centerResetKey: string;
}) {
	const rightTab = useUi((s) => s.rightTab);
	const storedRightWidth = useUi((s) => s.rightWidth);
	const rightWidth = width ?? storedRightWidth;
	const selectedSessionId = useUi((s) => s.selectedSessionId);
	const tabBadges = useTabBadges(selectedSessionId);
	const filePath = useFilePreview((s) => rightTab === "files" ? s.activePath : null);

	return (
		<aside
			style={maximized ? undefined : { width: rightWidth }}
			className={
				maximized
					? "@container flex min-w-0 flex-1 flex-col overflow-hidden vibrancy-chrome"
					: "@container flex shrink-0 flex-col overflow-hidden vibrancy-chrome"
			}
		>
			{rightTab ? (
				<>
					<RightPanelHeader activeTab={rightTab} tabBadges={tabBadges} />
					<div className={rightTab === "ask" ? "min-h-0 flex-1 overflow-hidden flex flex-col" : "min-h-0 flex-1 overflow-y-auto"}>
						<ShellErrorBoundary
							label={tNow("rightPanel.panelTitle")}
							resetKey={JSON.stringify([rightTab, centerResetKey, selectedSessionId, filePath])}
							source="aside_boundary"
						>
							<Suspense fallback={null}>
								<RightPanelBody tab={rightTab} />
							</Suspense>
						</ShellErrorBoundary>
					</div>
				</>
			) : (
				<RightPanelEmptyState tabBadges={tabBadges} />
			)}
		</aside>
	);
});
