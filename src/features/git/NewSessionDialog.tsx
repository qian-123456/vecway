/** [C] New-session dialog (docs/ARCHITECTURE.md §11 C). */

import { open } from "@tauri-apps/plugin-dialog";
import clsx from "clsx";
import { Modal } from "../../components/Modal";
import { AlertTriangle, FolderOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createSession, sendFirstPrompt } from "../../lib/createSession";
import { errMsg } from "../../lib/dialogs";
import { isComposing } from "../../lib/hooks";
import {
	appPaths,
	deleteSession,
	gitBadge,
	gitCreateWorktree,
	gitListBranches,
	gitRepoRoot,
	rpcListLive,
	rpcSend,
	validatePath,
} from "../../lib/ipc";
import {
	type ModelOption,
	parseModels,
	toModelKey,
} from "../../lib/models";
import { useModelCatalog, useModelOptions } from "../../stores/modelCatalog";
import { ModelSelect } from "../../components/ModelSelect";
import { NativeSelect } from "../../components/NativeSelect";
import {
	ProjectPicker,
	type ProjectPickerItem,
	type ProjectPickerSpecialOption,
} from "../../components/ProjectPicker";
import { computeProjectActivityMap } from "../../lib/projectSort";
import { toast } from "../../lib/toast";
import { useComposer } from "../../stores/composer";
import { useSessions } from "../../stores/sessions";
import { useUi } from "../../stores/ui";
import { useWorktrees } from "../../stores/worktrees";
import { useT } from "../../stores/language";
import { useSidebarStore } from "../sessions/sidebarStore";
import { useSettings } from "../settings/store";
import { defaultSlug, runningInRepo } from "./helpers";

const CUSTOM = "__custom";
const isMac =
	typeof navigator !== "undefined" &&
	/Macintosh|Mac OS X|macOS/i.test(navigator.userAgent);

const INPUT_CLASS =
	"w-full rounded-lg hairline bg-[var(--bg)] px-2.5 py-1.5 text-xs text-neutral-200 outline-none focus:ring-1 focus:ring-[color-mix(in_srgb,var(--accent)_50%,transparent)] transition-colors";

/**
 * Always mounted; opened via `ui.openModal("new-session",
 * {workspaceId?, cwd?, branch?, useWorktree?})`.
 * - `useWorktree: true` → 「新建工作树会话」: fixed repo `cwd`, base branch
 *   (prefilled from `branch`), branch prefix and worktree dir only.
 * - otherwise → generic form: workspace/cwd picker, model, optional isolated
 *   worktree and first prompt.
 * Approval mode is not a per-session choice here — it follows Settings.
 */
export function NewSessionDialog() {
	const modal = useUi((s) => s.modal);
	if (modal?.name !== "new-session") return null;
	if (modal.props.useWorktree === true && typeof modal.props.cwd === "string") {
		return <WorktreeSessionForm props={modal.props} />;
	}
	return <NewSessionForm props={modal.props} />;
}

function NewSessionForm({ props }: { props: Record<string, unknown> }) {
	const { t } = useT();
	const dialogRef = useRef<HTMLDivElement>(null);
	const workspaces = useSessions((s) => s.workspaces);
	const sessions = useSessions((s) => s.sessions);
	const upsert = useSessions((s) => s.upsert);
	const closeModal = useUi((s) => s.closeModal);
	const selectSession = useUi((s) => s.selectSession);
	const defaultModel = useSettings((s) => s.settings?.newSessionModel);
	// Spaces are isolated: the dialog only offers the active mode's workspaces.
	const activeMode = useSidebarStore((s) => s.activeMode);
	const modeWorkspaces = useMemo(
		() => workspaces.filter((w) => w.mode === activeMode),
		[workspaces, activeMode],
	);


	useEffect(() => {
		const previous = document.activeElement;
		(dialogRef.current?.querySelector<HTMLElement>('[role="combobox"], select, input, textarea')
			?? dialogRef.current?.querySelector<HTMLElement>("button"))?.focus();
		return () => {
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
		};
	}, []);

	const propCwd = typeof props.cwd === "string" ? props.cwd : "";
	const propWs = typeof props.workspaceId === "string" ? props.workspaceId : "";

	const [wsSel, setWsSel] = useState(() => {
		if (propWs && workspaces.some((w) => w.id === propWs)) return propWs;
		const match = modeWorkspaces.find((w) => w.path === propCwd);
		if (match) return match.id;
		if (propCwd) return CUSTOM;
		return modeWorkspaces[0]?.id ?? CUSTOM;
	});
	const [customCwd, setCustomCwd] = useState(propCwd);
	const activityMap = useMemo(
		() => computeProjectActivityMap(sessions, modeWorkspaces),
		[sessions, modeWorkspaces],
	);
	const currentWsId = useMemo(() => {
		if (propWs && modeWorkspaces.some((w) => w.id === propWs && w.kind !== "global")) return propWs;
		if (propCwd) {
			const match = modeWorkspaces.find((w) => w.kind !== "global" && w.path === propCwd);
			if (match) return match.id;
		}
		return null;
	}, [propWs, propCwd, modeWorkspaces]);
	const hasUnmatchedPropCwd = Boolean(propCwd && !modeWorkspaces.some((w) => w.path === propCwd));
	const pinnedTop = useMemo<ProjectPickerSpecialOption[]>(
		() =>
			modeWorkspaces
				.filter((w) => w.kind === "global")
				.map((w) => {
					const label = `${!w.name.startsWith("🌐") ? "🌐 " : ""}${w.name}`;
					return {
						value: w.id,
						label,
						description: w.path,
						triggerLabel: label,
					};
				}),
		[modeWorkspaces],
	);
	const pickerProjects = useMemo<ProjectPickerItem[]>(
		() =>
			modeWorkspaces
				.filter((w) => w.kind !== "global")
				.map((w) => ({
					value: w.id,
					name: w.name,
					path: w.path,
					activityMs: activityMap.get(w.id) ?? activityMap.get(w.path) ?? 0,
					isCurrent: w.id === currentWsId,
				})),
		[modeWorkspaces, activityMap, currentWsId],
	);
	const pinnedBottom = useMemo<ProjectPickerSpecialOption[]>(() => {
		const label = t("git.newSession.customPathDots");
		if (hasUnmatchedPropCwd) {
			const isUsingPropCwd = customCwd.trim() === propCwd.trim();
			return [
				{
					value: CUSTOM,
					label,
					description: customCwd.trim() || propCwd,
					triggerLabel: isUsingPropCwd
						? t("git.newSession.passedCwd", { cwd: propCwd })
						: label,
				},
			];
		}
		return [{ value: CUSTOM, label }];
	}, [t, hasUnmatchedPropCwd, propCwd, customCwd]);
	const [globalDir, setGlobalDir] = useState("");
	const catalogModels = useModelOptions();
	// rpc `get_available_models` fallback, used only while the catalog is empty.
	const [rpcModels, setRpcModels] = useState<ModelOption[]>([]);
	const availableModels =
		catalogModels && catalogModels.length > 0 ? catalogModels : rpcModels;
	const [modelSel, setModelSel] = useState("");
	const [planYolo, setPlanYolo] = useState(false);
	const [useWorktree, setUseWorktree] = useState(Boolean(props.useWorktree));
	const [wtName, setWtName] = useState("");
	const [customCwdError, setCustomCwdError] = useState<string | null>(null);
	const [branches, setBranches] = useState<string[]>([]);
	const [baseBranch, setBaseBranch] = useState("");
	const [branchPrefix, setBranchPrefix] = useState("omp/");
	const [prompt, setPrompt] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [repoProbe, setRepoProbe] = useState<
		| { cwd: string; status: "repo" }
		| { cwd: string; status: "not_repo" }
		| { cwd: string; status: "error"; error: string }
		| null
	>(null);
	const [probeRetryTick, setProbeRetryTick] = useState(0);
	const /** Linked-worktree name when `cwd` already is one (null = main checkout). */
		[linkedWt, setLinkedWt] = useState<string | null>(null);
	const [retrySessionId, setRetrySessionId] = useState<string | null>(null);
	const repoCheck = useRef(0);
	const probePromiseRef = useRef<{
		cwd: string;
		promise: Promise<
			| { cwd: string; status: "repo" }
			| { cwd: string; status: "not_repo" }
			| { cwd: string; status: "error"; error: string }
		>;
	} | null>(null);
	const backgroundRef = useRef(false);
	const createdWorktreeRef = useRef<{ key: string; path: string } | null>(null);
	const createdSessionRef = useRef<string | null>(null);
	const lastSavedFailureDraftRef = useRef<string | null>(null);
	useEffect(() => {
		appPaths()
			.then((p) => setGlobalDir(p.globalDir))
			.catch(() => {});

		void useModelCatalog
			.getState()
			.refresh("if-stale")
			.then(() => {
				if ((useModelCatalog.getState().models?.length ?? 0) > 0) return;
				const liveSession = Object.values(useSessions.getState().sessions).find(
					(s) => s.live,
				);
				if (!liveSession) {
					toast.error(t("git.newSession.fetchModelsFailed"));
					return;
				}
				rpcSend(liveSession.id, { type: "get_available_models" })
					.then((resp) => {
						const data =
							resp && typeof resp === "object" && "data" in resp
								? resp.data
								: resp;
						const m = parseModels(data);
						if (m.length > 0) setRpcModels(m);
						else toast.error(t("git.newSession.fetchModelsFailed"));
					})
					.catch((err) => {
						toast.error(t("git.newSession.fetchModelsFailedDetail", { error: errMsg(err) }));
					});
			});
	}, []);

	// Debounced validatePath on custom cwd
	useEffect(() => {
		if (wsSel !== CUSTOM || !customCwd.trim()) {
			setCustomCwdError(null);
			return;
		}
		let cancelled = false;
		const timer = setTimeout(() => {
			validatePath(customCwd.trim())
				.then((res) => {
					if (cancelled) return;
					if (!res.exists) {
						setCustomCwdError(t("git.newSession.pathNotExist"));
					} else if (!res.isDir) {
						setCustomCwdError(t("git.newSession.pathNotDir"));
					} else {
						setCustomCwdError(null);
					}
				})
				.catch((err) => {
					if (!cancelled) setCustomCwdError(errMsg(err));
				});
		}, 250);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [wsSel, customCwd]);

	const cwd = useMemo(() => {
		if (wsSel === CUSTOM) return customCwd.trim();
		const w = modeWorkspaces.find((x) => x.id === wsSel);
		if (!w) return customCwd.trim();
		return w.kind === "global" ? globalDir : w.path;
	}, [wsSel, modeWorkspaces, customCwd, globalDir]);

	const activeProbe = repoProbe && repoProbe.cwd === cwd ? repoProbe : null;
	const isRepo =
		activeProbe === null
			? null
			: activeProbe.status === "repo"
				? true
				: activeProbe.status === "not_repo"
					? false
					: null;
	const probeError = activeProbe?.status === "error" ? activeProbe.error : null;
	const probeRepo = (targetCwd: string) =>
		gitRepoRoot(targetCwd)
			.then((root) =>
				({
					cwd: targetCwd,
					status: root !== null ? "repo" : "not_repo",
				}) as const,
			)
			.catch((err) =>
				({
					cwd: targetCwd,
					status: "error",
					error: errMsg(err),
				}) as const,
			);
	// Detect whether the chosen cwd is inside a git repo (gates the worktree option).
	useEffect(() => {
		setLinkedWt(null);
		setBaseBranch("");
		if (!cwd) {
			setRepoProbe(null);
			probePromiseRef.current = null;
			return;
		}
		const targetCwd = cwd;
		const seq = ++repoCheck.current;
		const promise = probeRepo(targetCwd).then((res) => {
			if (seq === repoCheck.current) setRepoProbe(res);
			return res;
		});
		probePromiseRef.current = { cwd: targetCwd, promise };
		gitBadge(targetCwd)
			.then((b) => {
				if (seq === repoCheck.current) setLinkedWt(b?.worktree ?? null);
			})
			.catch(() => {});
	}, [cwd, probeRetryTick]);
	// Fetch branches when selected cwd is a git repo
	useEffect(() => {
		if (isRepo && cwd) {
			gitListBranches(cwd)
				.then((list) => {
					if (Array.isArray(list) && list.length > 0) {
						setBranches(list);
						setBaseBranch((prev) =>
							prev && list.includes(prev) ? prev : list[0],
						);
					}
				})
				.catch((err) => {
					toast.error(t("git.newSession.fetchBranchesFailed", { error: errMsg(err) }));
				});
		} else {
			setBranches([]);
		}
	}, [isRepo, cwd]);


	// Sessions already running in the same checkout (same worktree of the
	// same repo) → suggest a worktree. Other worktrees don't conflict.
	const running = useMemo(
		() =>
			runningInRepo(Object.values(sessions), cwd).filter(
				(s) => (s.git?.worktree ?? null) === linkedWt,
			),
		[sessions, cwd, linkedWt],
	);

	// Never derive the name from the cwd path: that yields slugs like
	// `users-<name>-documents-<repo>`. Timestamp fallback when nothing typed.
	const effectiveUseWorktree = useWorktree && isRepo === true;
	const slug = defaultSlug(wtName || prompt);
	const canSubmit =
		!!cwd &&
		!busy &&
		!(useWorktree && probeError !== null) &&
		(wsSel !== CUSTOM || !customCwdError);
	const handleBrowse = async () => {
		try {
			const selected = await open({
				directory: true,
				multiple: false,
				title: t("git.newSession.selectDirTitle"),
				defaultPath: customCwd || propCwd || undefined,
			});
			if (selected && typeof selected === "string") {
				setWsSel(CUSTOM);
				setCustomCwd(selected);
			}
		} catch (e) {
			toast.error(errMsg(e));
		}
	};

	const handleClose = () => {
		if (busy) backgroundRef.current = true;
		closeModal();
	};

	const retrySendFirstPrompt = async (sessionId: string, text: string) => {
		backgroundRef.current = false;
		setBusy(true);
		setError(null);
		try {
			await sendFirstPrompt(sessionId, text);
			const currentDraft = useComposer.getState().drafts[sessionId];
			if (
				currentDraft === text ||
				(lastSavedFailureDraftRef.current !== null &&
					currentDraft === lastSavedFailureDraftRef.current)
			) {
				useComposer.getState().clearDraft(sessionId);
			}
			lastSavedFailureDraftRef.current = null;
			createdSessionRef.current = null;
			createdWorktreeRef.current = null;
			setRetrySessionId(null);
			if (backgroundRef.current) {
				toast.success(t("git.newSession.createdInBackgroundToast"), 6000, {
					label: t("git.newSession.openSession"),
					onClick: () => selectSession(sessionId),
				});
			} else {
				selectSession(sessionId);
				closeModal();
			}
		} catch (promptErr) {
			if (text.trim()) {
				useComposer.getState().setDraft(sessionId, text);
				lastSavedFailureDraftRef.current = text;
			}
			const msg = t("git.newSession.sessionCreatedSendFailed", { error: errMsg(promptErr) });
			if (backgroundRef.current) {
				toast.error(msg, 8000, {
					label: t("git.newSession.openSession"),
					onClick: () => selectSession(sessionId),
				});
			} else {
				setError(msg);
			}
		} finally {
			setBusy(false);
		}
	};

	const submit = async () => {
		if (!cwd || !canSubmit) return;
		if (createdSessionRef.current) {
			await retrySendFirstPrompt(createdSessionRef.current, prompt);
			return;
		}
		const targetCwd = cwd;
		backgroundRef.current = false;
		setBusy(true);
		setError(null);
		let createdSessionId: string | null = null;
		try {
			let resolvedProbe = repoProbe?.cwd === targetCwd ? repoProbe : null;
			if (useWorktree && !resolvedProbe) {
				if (probePromiseRef.current?.cwd === targetCwd) {
					resolvedProbe = await probePromiseRef.current.promise;
				} else {
					resolvedProbe = await probeRepo(targetCwd);
					if (probePromiseRef.current?.cwd === targetCwd) {
						setRepoProbe(resolvedProbe);
					}
				}
			}
			if (useWorktree && resolvedProbe?.status === "error") {
				setError(t("git.newSession.probeRepoFailed", { error: resolvedProbe.error }));
				return;
			}
			const submitUseWorktree = useWorktree && resolvedProbe?.status === "repo";
			let target = targetCwd;
			if (submitUseWorktree) {
				const resolvedName = wtName.trim() || slug;
				const resolvedBranch = `${branchPrefix}${resolvedName}`;
				const wtKey = JSON.stringify([targetCwd, resolvedName, resolvedBranch, baseBranch || ""]);
				if (createdWorktreeRef.current?.key === wtKey) {
					target = createdWorktreeRef.current.path;
				} else {
					const wt = await gitCreateWorktree(targetCwd, resolvedName, {
						branch: resolvedBranch,
						base: baseBranch || undefined,
					});
					createdWorktreeRef.current = { key: wtKey, path: wt.path };
					await useWorktrees.getState().refresh().catch(() => {});
					target = wt.path;
				}
			}
			const { sessionId, stub } = await createSession({
				cwd: target,
				model: modelSel || defaultModel || null,
				approvalMode: null, // per-session approval removed — Settings owns it
				workspaceId: wsSel === CUSTOM ? null : wsSel,
				mode: activeMode,
				planYolo: planYolo || null,
				prompt,
			});
			createdSessionId = sessionId;
			upsert([stub]);
			try {
				await sendFirstPrompt(sessionId, prompt);
			} catch (promptErr) {
				let isLive = false;
				try {
					const liveList = await rpcListLive();
					isLive = liveList.some((s) => s.sessionId === sessionId);
				} catch {
					isLive = false;
				}

				if (isLive) {
					if (prompt.trim()) {
						useComposer.getState().setDraft(sessionId, prompt);
						lastSavedFailureDraftRef.current = prompt;
					}
					createdSessionRef.current = sessionId;
					setRetrySessionId(sessionId);
					const msg = t("git.newSession.sessionCreatedSendFailed", { error: errMsg(promptErr) });
					if (backgroundRef.current) {
						const savedPrompt = prompt;
						toast.error(msg, 8000, {
							label: t("git.newSession.retrySend"),
							onClick: () => {
								void sendFirstPrompt(sessionId, savedPrompt)
									.then(() => {
										if (useComposer.getState().drafts[sessionId] === savedPrompt) {
											useComposer.getState().clearDraft(sessionId);
										}
										toast.success(t("git.newSession.createdInBackgroundToast"), 6000, {
											label: t("git.newSession.openSession"),
											onClick: () => selectSession(sessionId),
										});
									})
									.catch((retryErr) => {
										toast.error(
											t("git.newSession.sessionCreatedSendFailed", { error: errMsg(retryErr) }),
											8000,
											{
												label: t("git.newSession.openSession"),
												onClick: () => selectSession(sessionId),
											},
										);
									});
							},
						});
					} else {
						setError(msg);
					}
					return;
				}

				useSessions.getState().remove([sessionId]);
				await deleteSession(sessionId).catch(() => {});
				const failMsg = t("git.newSession.sendInitialFailed", { error: errMsg(promptErr) });
				if (backgroundRef.current) {
					toast.error(failMsg);
				} else {
					setError(failMsg);
				}
				return;
			}
			createdWorktreeRef.current = null;
			createdSessionRef.current = null;
			setRetrySessionId(null);
			if (backgroundRef.current) {
				toast.success(t("git.newSession.createdInBackgroundToast"), 6000, {
					label: t("git.newSession.openSession"),
					onClick: () => selectSession(sessionId),
				});
			} else {
				selectSession(sessionId);
				closeModal();
			}
		} catch (e) {
			if (createdSessionId) {
				useSessions.getState().remove([createdSessionId]);
				await deleteSession(createdSessionId).catch(() => {});
			}
			const msg = errMsg(e);
			if (backgroundRef.current) {
				toast.error(msg);
			} else {
				setError(msg);
			}
		} finally {
			setBusy(false);
		}
	};

	const input = INPUT_CLASS;

	return (
		<Modal
			onClose={handleClose}
			title={t("git.newSession.title")}
			size="none"
			className="w-[500px] max-w-[calc(100vw-2rem)]"
		>
			<div
				ref={dialogRef}
				className="flex min-h-0 flex-1 flex-col p-5 pt-3 text-neutral-300"
				onKeyDown={(e) => handleDialogKeyDown(e, canSubmit ? submit : null)}
			>

				<div className="flex-1 min-h-0 overflow-y-auto pr-1">
				<div className="mb-1 flex items-center justify-between">
					<label className="text-[11px] text-neutral-400">{t("git.newSession.workspaceOrDir")}</label>
					<button
						type="button"
						onClick={handleBrowse}
						className="press-scale flex items-center gap-1 whitespace-nowrap text-[11px] text-[var(--accent)] hover:opacity-80 transition-colors"
					>
						<FolderOpen size={12} />
						<span>{t("git.newSession.browseSystemDir")}</span>
					</button>
				</div>
				<ProjectPicker
					autoFocus
					aria-label={t("git.newSession.workspaceOrDir")}
					value={wsSel}
					onChange={setWsSel}
					pinnedTop={pinnedTop}
					projects={pickerProjects}
					pinnedBottom={pinnedBottom}
					containerClassName="mb-2"
				/>
				{wsSel === CUSTOM && (
					<div className="mb-2">
						<div className="flex gap-1.5">
							<input
								value={customCwd}
								onChange={(e) => setCustomCwd(e.target.value)}
								placeholder={t("git.newSession.customPathPlaceholder")}
								className={clsx(
									input,
									"font-mono flex-1",
									customCwdError &&
										"border-rose-500 text-rose-200 focus:border-rose-500 ring-1 ring-rose-500/50",
								)}
							/>
							<button
								type="button"
								onClick={handleBrowse}
								className="press-scale flex shrink-0 items-center gap-1 rounded-lg hairline bg-[var(--bg-active-fill)] px-2.5 py-1.5 text-xs text-neutral-300 hover:bg-[var(--bg-hover)] hover:text-neutral-100 transition-colors"
								title={t("git.newSession.browseTitle")}
								aria-label={t("git.newSession.browseSystemDir")}
							>
								<FolderOpen size={13} />
								<span>{t("git.newSession.browse")}</span>
							</button>
						</div>
						{customCwdError && (
							<div className="mt-1 text-[11px] text-rose-400">
								{customCwdError}
							</div>
						)}
					</div>
				)}

				<div className="mb-2">
					<label className="mb-1 block text-[11px] text-neutral-400">
						{t("git.newSession.modelOptional")}
					</label>
					<ModelSelect
						catalogManaged
						direction="down"
						align="start"
						widthClass="w-full"
						icon={false}
						label={
							modelSel
									? (availableModels.find(
											(m) => toModelKey(m.provider, m.id) === modelSel,
										)?.id ?? modelSel)
									: (defaultModel || t("git.newSession.defaultFollowSettings"))
						}
						buttonClass={`${input} flex items-center justify-between text-left`}
						models={availableModels.length > 0 ? availableModels : []}
						currentValue={modelSel}
						extras={[
							{ value: "", label: t("git.newSession.defaultFollowSettings") },
						]}
						allowCustom
						onSelect={(v: string) => setModelSel(v.trim())}
					/>
				</div>

				{/* Approval mode intentionally not in the primary dialog — it
				    lives in Settings (会话管理 → 默认审批模式) and applies via
				    `approvalMode: null` (follow default). */}

				<label className="mb-2 flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
					<input
						type="checkbox"
						checked={planYolo}
						onChange={(e) => setPlanYolo(e.target.checked)}
					/>
					<span>{t("git.newSession.planMode")}</span>
					<span className="text-[10px] text-neutral-400">{t("git.newSession.planModeDesc")}</span>
				</label>

				{isRepo === true && (
					<>
						<label className="mb-2 flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
							<input
								type="checkbox"
								checked={effectiveUseWorktree}
								onChange={(e) => setUseWorktree(e.target.checked)}
							/>
							{linkedWt ? t("git.newSession.createAnotherWorktree") : t("git.newSession.runInIsolatedWorktree")}
							<span className="text-[10px] text-neutral-500">{t("git.newSession.isolatedFolderDesc")}</span>
						</label>
						{linkedWt && !effectiveUseWorktree && (
							<div className="mb-2 text-[11px] text-emerald-300/90">
								{t("git.newSession.alreadyLinkedWorktreeDesc", { worktree: linkedWt })}
							</div>
						)}
						{effectiveUseWorktree && (
							<div className="mb-2.5 rounded-xl hairline bg-[var(--bg)]/60 p-3">
								<WorktreeFields
									branches={branches}
									baseBranch={baseBranch}
									setBaseBranch={setBaseBranch}
									branchPrefix={branchPrefix}
									setBranchPrefix={setBranchPrefix}
									wtName={wtName}
									setWtName={setWtName}
									slug={slug}
								/>
							</div>
						)}
						{running.length > 0 && !effectiveUseWorktree && (
							<div className="mb-2 flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
								<AlertTriangle size={12} className="shrink-0" />
								{t("git.newSession.runningSessionsWarning", { count: running.length })}
							</div>
						)}
					</>
				)}
				{useWorktree && probeError && (
					<div
						role="alert"
						className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-2 text-xs text-rose-300"
					>
						<span className="min-w-0 flex-1 break-words">
							{t("git.newSession.probeRepoFailed", { error: probeError })}
						</span>
						<button
							type="button"
							onClick={() => {
								setError(null);
								setRepoProbe((prev) => (prev?.cwd === cwd ? null : prev));
								setProbeRetryTick((n) => n + 1);
							}}
							className="shrink-0 whitespace-nowrap rounded-md border border-rose-400/30 bg-rose-500/15 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25"
						>
							{t("git.newSession.retryProbe")}
						</button>
					</div>
				)}

				<label className="mb-1 block text-[11px] text-neutral-400">{t("git.newSession.firstMessageOptional")}</label>
				<textarea
					value={prompt}
					onChange={(e) => setPrompt(e.target.value)}
					rows={3}
					placeholder={t("git.newSession.firstMessagePlaceholder", { shortcut: isMac ? "Cmd+Enter" : "Ctrl+Enter" })}
					className={clsx(input, "mb-3 resize-none")}
				/>

				{error && (
					<div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-2 text-xs text-rose-300">
						<span className="min-w-0 flex-1 break-words">{error}</span>
						{retrySessionId && (
							<div className="flex shrink-0 items-center gap-1.5">
								<button
									type="button"
									disabled={busy}
									onClick={() => void retrySendFirstPrompt(retrySessionId, prompt)}
									className="whitespace-nowrap rounded-md border border-rose-400/30 bg-rose-500/15 px-2 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-40"
								>
									{t("git.newSession.retrySend")}
								</button>
								<button
									type="button"
									onClick={() => {
										const sid = retrySessionId;
										if (prompt.trim()) {
											useComposer.getState().setDraft(sid, prompt);
										} else {
											useComposer.getState().clearDraft(sid);
										}
										lastSavedFailureDraftRef.current = null;
										createdSessionRef.current = null;
										setRetrySessionId(null);
										selectSession(sid);
										closeModal();
									}}
								>
									{t("git.newSession.openSession")}
								</button>
							</div>
						)}
					</div>
				)}

				</div>

				<div className="flex items-center justify-between shrink-0 pt-3 border-t border-[var(--border-divider)] mt-2">
					<span className="text-[11px] text-neutral-400">{t("git.newSession.shortcutHint", { shortcut: isMac ? "Cmd+Enter" : "Ctrl+Enter" })}</span>
					<div className="flex gap-2">
						<button
							type="button"
							onClick={handleClose}
							className="press-scale whitespace-nowrap rounded-lg px-3 py-1.5 text-xs text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-200 transition-colors"
						>
							{busy ? t("git.newSession.continueInBackground") : t("common.cancel")}
						</button>
						<button
							type="button"
							disabled={!canSubmit}
							onClick={submit}
							className="press-scale whitespace-nowrap rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:opacity-90 disabled:opacity-40 transition-colors"
						>
							{busy
								? t("git.newSession.creating")
								: retrySessionId
									? t("git.newSession.retrySend")
									: t("git.newSession.createSession")}
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}

/** Cmd/Ctrl+Enter submits; Tab cycles focus inside the dialog. */
function handleDialogKeyDown(
	e: React.KeyboardEvent<HTMLDivElement>,
	submit: (() => Promise<void>) | null,
) {
	if (isComposing(e)) return;
	if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
		e.preventDefault();
		if (submit) void submit();
		return;
	}
	if (e.key !== "Tab") return;
	const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
		'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
	)).filter((el) => el.offsetParent !== null || el.getClientRects().length > 0);
	if (controls.length === 0) return;
	const first = controls[0];
	const last = controls[controls.length - 1];
	const active = document.activeElement as HTMLElement;
	if (e.shiftKey && (active === first || !controls.includes(active))) {
		e.preventDefault();
		last?.focus();
	} else if (!e.shiftKey && (active === last || !controls.includes(active))) {
		e.preventDefault();
		first?.focus();
	}
}

function WorktreeFields({
	branches,
	baseBranch,
	setBaseBranch,
	branchPrefix,
	setBranchPrefix,
	wtName,
	setWtName,
	slug,
	checkoutBranch,
}: {
	branches: string[];
	baseBranch: string;
	setBaseBranch: (v: string) => void;
	branchPrefix: string;
	setBranchPrefix: (v: string) => void;
	wtName: string;
	setWtName: (v: string) => void;
	slug: string;
	/** Existing branch to check out; hides base-branch and prefix inputs. */
	checkoutBranch?: string;
}) {
	const { t } = useT();
	return (
		<div className="space-y-2.5">
			{!checkoutBranch && (
			<div className="grid grid-cols-2 gap-2">
				<div>
					<label className="text-[10px] text-neutral-400 block mb-1">
						{t("git.newSession.branchForkFrom")}
					</label>
					<NativeSelect
						value={baseBranch}
						onChange={(e) => setBaseBranch(e.target.value)}
					>
						{branches.length > 0 ? (
							branches.map((b) => (
								<option key={b} value={b}>
									{b}
								</option>
							))
						) : (
							<option value="">{t("git.newSession.currentHeadVersion")}</option>
						)}
					</NativeSelect>
				</div>
				<div>
					<label className="text-[10px] text-neutral-400 block mb-1">
						{t("git.newSession.newBranchPrefix")}
					</label>
					<input
						type="text"
						value={branchPrefix}
						onChange={(e) => setBranchPrefix(e.target.value)}
						placeholder={t("git.newSession.branchPrefixPlaceholder")}
						className={clsx(INPUT_CLASS, "font-mono")}
					/>
				</div>
			</div>
			)}

			<div>
				<label className="text-[10px] text-neutral-400 block mb-1">
					{t("git.newSession.worktreeDirName")}
				</label>
				<input
					value={wtName}
					onChange={(e) => setWtName(e.target.value)}
					placeholder={t("git.newSession.worktreeDirPlaceholder", { slug })}
					className={clsx(INPUT_CLASS, "font-mono")}
				/>
			</div>

			<div className="text-[11px] text-neutral-400">
				{checkoutBranch ? (
					<>
						{t("git.newSession.willCheckoutExisting")}
						<span className="font-mono text-[var(--accent)] ml-1">{checkoutBranch}</span>
					</>
				) : (
					<>
						{t("git.newSession.willCreateNewBranch")}
						<span className="font-mono text-[var(--accent)] ml-1">
							{branchPrefix}
							{wtName.trim() || slug}
						</span>
						{baseBranch && (
							<span className="text-neutral-500 ml-1">{t("git.newSession.forkFromBranch", { branch: baseBranch })}</span>
						)}
					</>
				)}
			</div>
		</div>
	);
}

/**
 * 「新建工作树会话」: creates `prefix + name` from the chosen base branch in a
 * new worktree of the fixed repo `cwd`, opens a session there (model follows
 * the Settings default) and focuses its composer.
 */
function WorktreeSessionForm({ props }: { props: Record<string, unknown> }) {
	const dialogRef = useRef<HTMLDivElement>(null);
	const closeModal = useUi((s) => s.closeModal);
	const defaultModel = useSettings((s) => s.settings?.newSessionModel);
	const { t } = useT();
	const repo = props.cwd as string;
	const propWs = typeof props.workspaceId === "string" ? props.workspaceId : null;
	const propBranch =
		typeof props.branch === "string" && props.branch.trim() ? props.branch.trim() : "";
	const repoName = repo.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || repo;

	const [branches, setBranches] = useState<string[]>([]);
	const [baseBranch, setBaseBranch] = useState("");
	const [branchPrefix, setBranchPrefix] = useState("omp/");
	const [wtName, setWtName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);


	useEffect(() => {
		const previous = document.activeElement;
		dialogRef.current?.querySelector<HTMLElement>("select, input")?.focus();
		return () => {
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
		};
	}, []);

	useEffect(() => {
		if (propBranch) return; // existing-branch mode needs no base branch
		let cancelled = false;
		gitListBranches(repo)
			.then((list) => {
				if (cancelled || !Array.isArray(list)) return;
				setBranches(list);
				setBaseBranch((prev) => (prev && list.includes(prev) ? prev : (list[0] ?? "")));
			})
			.catch((err) => {
				if (!cancelled) toast.error(t("git.newSession.fetchBranchesFailed", { error: errMsg(err) }));
			});
		return () => {
			cancelled = true;
		};
	}, [repo, propBranch]);

	// Never derive the name from the cwd path; timestamp fallback when empty.
	const slug = useMemo(() => defaultSlug(wtName || propBranch), [wtName, propBranch]);
	const canSubmit = !busy;

	const submit = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			const name = wtName.trim() || slug;
			const wt = await gitCreateWorktree(repo, name, {
				// Existing-branch mode checks that branch out; otherwise create
				// `prefix + name` from `baseBranch`.
				branch: propBranch || `${branchPrefix}${name}`,
				base: propBranch || !baseBranch ? undefined : baseBranch,
			});
			await useWorktrees.getState().refresh().catch(() => {});
			const { sessionId, stub } = await createSession({
				cwd: wt.path,
				model: defaultModel || null,
				workspaceId: propWs,
			});
			useSessions.getState().upsert([stub]);
			useUi.getState().selectSession(sessionId);
			closeModal();
			useComposer.getState().focusComposer(sessionId);
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<Modal
			onClose={closeModal}
			title={t("git.newSession.worktreeSessionTitle")}
			size="none"
			className="w-[500px] max-w-[calc(100vw-2rem)]"
		>
			<div
				ref={dialogRef}
				className="flex min-h-0 flex-1 flex-col p-5 pt-3 text-neutral-300"
				onKeyDown={(e) => handleDialogKeyDown(e, canSubmit ? submit : null)}
			>

				<div className="mb-3 truncate text-[11px] text-neutral-400" title={repo}>
					<span className="text-neutral-200">{repoName}</span>
					<span className="mx-1">·</span>
					<span className="font-mono">{repo}</span>
				</div>

				<WorktreeFields
					branches={branches}
					baseBranch={baseBranch}
					setBaseBranch={setBaseBranch}
					branchPrefix={branchPrefix}
					setBranchPrefix={setBranchPrefix}
					wtName={wtName}
					setWtName={setWtName}
					slug={slug}
					checkoutBranch={propBranch}
				/>

				{error && <div className="mt-2 text-xs text-rose-400">{error}</div>}

				<div className="flex items-center justify-between shrink-0 pt-3 border-t border-[var(--border-divider)] mt-3">
					<span className="text-[11px] text-neutral-400">{t("git.newSession.shortcutHint", { shortcut: isMac ? "Cmd+Enter" : "Ctrl+Enter" })}</span>
					<div className="flex gap-2">
						<button
							type="button"
							onClick={closeModal}
							className="press-scale rounded-lg px-3 py-1.5 text-xs text-neutral-400 hover:bg-[var(--bg-hover)] hover:text-neutral-200 transition-colors"
						>
							{t("common.cancel")}
						</button>
						<button
							type="button"
							disabled={!canSubmit}
							onClick={submit}
							className="press-scale whitespace-nowrap rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:opacity-90 disabled:opacity-40 transition-colors"
						>
							{busy ? t("git.newSession.creating") : t("git.newSession.create")}
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
