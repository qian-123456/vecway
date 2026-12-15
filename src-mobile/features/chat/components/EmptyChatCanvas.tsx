import { ChevronDown, FolderOpen, FolderPlus, History } from "lucide-react";
import { relTime, sessionName } from "../../../core/lib/format";
import { nav, paths } from "../../../core/nav";
import type { MobileSession } from "../../../core/types";
import { AppMark } from "../../../ui/AppMark";

/** Shared by Home and an empty chat. The parent owns scrolling and keyboard clearance. */
export function EmptyChatCanvas({
	dirName,
	dirSub,
	hasDirectory = true,
	directoryPath,
	onPickDirectory,
	recentSessions,
	error,
}: {
	dirName: string;
	dirSub: string;
	hasDirectory?: boolean;
	directoryPath?: string | null;
	onPickDirectory?: () => void;
	recentSessions?: readonly MobileSession[];
	error?: string | null;
}) {
	const DirectoryIcon = hasDirectory ? FolderOpen : FolderPlus;
	return (
		<div className="relative mx-auto my-auto w-full max-w-[464px] shrink-0 px-5 py-4">
			<div className="text-center">
				<AppMark size={44} className="m-starter-mark mx-auto mb-3" />
				<h1 className="flex items-center justify-center gap-1.5 text-m-lg font-medium text-m-text">
					{hasDirectory && <span className="shrink-0">在</span>}
					<button
						type="button"
						disabled={!onPickDirectory}
						aria-label={directoryPath ? `当前目录：${directoryPath}，点击切换` : "选择当前目录"}
						aria-haspopup={onPickDirectory ? "dialog" : undefined}
						onClick={onPickDirectory}
						className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 py-1 font-semibold text-m-accent active:opacity-70 disabled:cursor-default"
					>
						<DirectoryIcon size={19} strokeWidth={1.85} className="shrink-0" aria-hidden />
						<span className="min-w-0 [overflow-wrap:anywhere]">{dirName}</span>
						{onPickDirectory && <ChevronDown size={16} className="shrink-0 text-m-text-2" aria-hidden />}
					</button>
					{hasDirectory && <span className="shrink-0 whitespace-nowrap">中开始</span>}
				</h1>
				<p className={`text-m-xs text-m-text-3 [overflow-wrap:anywhere] ${directoryPath ? "m-selectable font-m-mono" : ""}`}>
					{dirSub}
				</p>
				{error && <p role="alert" className="m-selectable mt-2 text-m-sm text-m-danger [overflow-wrap:anywhere]">{error}</p>}
			</div>
			{recentSessions && recentSessions.length > 0 && (
				<section className="mx-auto mt-7 w-full max-w-[360px] border-t border-m-border pt-3">
					<h2 className="pb-1 text-m-xs font-medium text-m-text-3">继续最近对话</h2>
					{recentSessions.map((item) => (
						<button
							key={item.id}
							type="button"
							onClick={() => nav.push(paths.chat(item.id))}
							className="flex min-h-12 w-full items-center gap-2 py-2 text-left text-m-sm text-m-text active:opacity-65"
						>
							<History size={16} strokeWidth={1.75} className="shrink-0 text-m-text-3" aria-hidden />
							<span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]">{sessionName(item)}</span>
							<span className="shrink-0 text-m-xs whitespace-nowrap text-m-text-3 tabular-nums">{relTime(item.updatedAt)}</span>
						</button>
					))}
				</section>
			)}
		</div>
	);
}
