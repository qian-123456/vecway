/**
 * Live git worktrees per project workspace (§10). Filled by
 * `git_list_worktrees` on demand: the sidebar refreshes it when the workspace
 * list changes, on window focus, and when a session lands in an unknown
 * worktree dir; git-panel create/cleanup flows call `refresh()` too.
 */

import { create } from "zustand";
import type { WorktreeInfo, Workspace } from "../lib/contracts";
import { gitListWorktrees } from "../lib/ipc";
import { useSessions } from "./sessions";

export interface WorktreesState {
	/** WorktreeInfo[] keyed by workspace id; absent while never fetched. */
	byWorkspace: Record<string, WorktreeInfo[]>;
	/**
	 * Refresh `byWorkspace` for the given project workspaces (defaults to the
	 * sessions store list). Non-repos and failures store `[]`. Background
	 * observers may join a pending read. After mutations always request a
	 * fresh snapshot, coalescing overlapping writes into one trailing read.
	 */
	refresh(workspaces?: Workspace[], mode?: "join" | "fresh"): Promise<void>;
}

export class WorkspaceRefreshRunner {
	private active: { path: string; promise: Promise<WorktreeInfo[]> } | null = null;
	private queued: { path: string; promise: Promise<WorktreeInfo[]> } | null = null;

	request(
		wsId: string,
		wsPath: string,
		onResult: (id: string, list: WorktreeInfo[]) => void,
		mode: "join" | "fresh" = "fresh",
	): Promise<WorktreeInfo[]> {
		if (this.queued) {
			this.queued.path = wsPath;
			return this.queued.promise;
		}
		if (this.active) {
			if (mode === "join" && this.active.path === wsPath) return this.active.promise;
			const start = () => {
				const path = this.queued!.path;
				this.queued = null;
				return this.request(wsId, path, onResult);
			};
			const promise = this.active.promise.then(start, start);
			this.queued = { path: wsPath, promise };
			return promise;
		}

		const fetch = async () => {
			let list: WorktreeInfo[];
			try {
				list = await gitListWorktrees(wsPath);
			} catch {
				list = [];
			}
			onResult(wsId, list);
			return list;
		};
		const promise = fetch().finally(() => {
			this.active = null;
		});
		this.active = { path: wsPath, promise };
		return promise;
	}
}

const runners = new Map<string, WorkspaceRefreshRunner>();

function getRunner(wsId: string): WorkspaceRefreshRunner {
	let runner = runners.get(wsId);
	if (!runner) {
		runner = new WorkspaceRefreshRunner();
		runners.set(wsId, runner);
	}
	return runner;
}

export const useWorktrees = create<WorktreesState>((set) => ({
	byWorkspace: {},
	refresh: async (workspaces, mode) => {
		const list = (workspaces ?? useSessions.getState().workspaces).filter(
			(ws) => ws.kind !== "global",
		);
		const onResult = (wsId: string, list: WorktreeInfo[]) => {
			set((s) => ({ byWorkspace: { ...s.byWorkspace, [wsId]: list } }));
		};
		await Promise.all(
			list.map((ws) => getRunner(ws.id).request(ws.id, ws.path, onResult, mode)),
		);
	},
}));
