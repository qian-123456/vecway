import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BUILTIN_ROLES } from "../../../../src/features/settings/modelRoles";
import type { FallbackChainSnapshot } from "../../../../src/lib/contracts";
import { configuredFallbackChain, withFallbackChain } from "../../../../src/lib/fallbackChains";
import { api, errorMessage } from "../../../core/api";
import { baseName } from "../../../core/lib/format";
import type { PageProps } from "../../../core/nav";
import { BottomSheet, Button, IconButton, ListGroup, ListRow, toast } from "../../../ui";
import { ModelPicker, type PickerModel } from "../../../ui/ModelPicker";
import { OmpSettingsGroup, type Omp } from "../OmpSettings";
import {
	chainHas,
	moveItem,
	removeAt,
	type CatalogModel,
	type DiffRow,
	type RolesResponse,
} from "./logic";
import { ConfirmDiffSheet, SettingsPageFrame, SheetFooter, useLoader } from "./shared";

interface Loaded extends FallbackChainSnapshot {
	models: CatalogModel[];
}

const SMALL = { size: 18, strokeWidth: 1.75 } as const;
const RETRY_KEYS = ["retry.enabled", "retry.maxRetries", "retry.maxDelayMs", "retry.waitForUsageReset"] as const;

const KIND_ROLES = new Set(BUILTIN_ROLES.filter((r) => r.kind === "modelKind").map((r) => r.id));
const EMPTY_CHAINS: Record<string, string[]> = {};
const listText = (chain: string[] | undefined): string =>
	chain === undefined ? "未设置（继承）" : chain.length ? chain.map((e, i) => `${i + 1}. ${e}`).join("\n") : "不回退";

export function SettingsFallbacksPage({ route }: PageProps) {
	const cwd = route.query.cwd || null;
	return <FallbacksPage key={cwd ?? ""} cwd={cwd} />;
}

function FallbacksPage({ cwd }: { cwd: string | null }) {
	const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
	const { data, error, loading, reload } = useLoader<Loaded>(async () => {
		const [fb, roles] = await Promise.all([
			api<FallbackChainSnapshot>("GET", `/left/fallbacks${q}`),
			api<RolesResponse>("GET", `/left/roles${q}`),
		]);
		return {
			...fb,
			models: roles.models ?? [],
		};
	});

	const [draft, setDraft] = useState<Record<string, string[]> | null>(null);
	const [adding, setAdding] = useState<string | null>(null);
	const [pick, setPick] = useState<PickerModel | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	// Retry settings come from a separate endpoint; a failure only hides that group.
	const [omp, setOmp] = useState<Omp | undefined>(undefined);
	useEffect(() => {
		if (cwd) return;
		const ctl = new AbortController();
		api<{ omp?: Omp }>("GET", "/left/settings")
			.then((r) => {
				if (!ctl.signal.aborted) setOmp(r.omp);
			})
			.catch(() => {});
		return () => ctl.abort();
	}, [cwd]);

	const saved = cwd ? data?.project : data?.global;
	const chains = draft ?? saved ?? EMPTY_CHAINS;
	const preview = data && draft ? { ...data, ...(cwd ? { project: draft } : { global: draft }) } : data;
	const roles = useMemo(() => {
		if (!data) return [];
		return [...new Set(["default", ...data.roles, ...Object.keys(data.global), ...Object.keys(chains)])];
	}, [data, chains]);

	const { rows, changes } = useMemo(() => {
		const rows: DiffRow[] = [];
		const updates: [string, string[] | null][] = [];
		if (draft && saved) {
			for (const key of new Set([...Object.keys(saved), ...Object.keys(draft)])) {
				const before = Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : undefined;
				const after = Object.prototype.hasOwnProperty.call(draft, key) ? draft[key] : undefined;
				if (before === after || (before && after && before.length === after.length && before.every((entry, i) => entry === after[i]))) continue;
				rows.push({ label: `${key} 备用链`, before: listText(before), after: listText(after) });
				updates.push([key, after ?? null]);
			}
		}
		return { rows, changes: Object.fromEntries(updates) };
	}, [draft, saved]);

	const edit = (role: string, next: string[] | null) => {
		setDraft((current) => withFallbackChain(current ?? chains, role, next));
	};

	const save = async () => {
		if (rows.length === 0 || busy) return;
		setBusy(true);
		setSaveError(null);
		try {
			await api("POST", "/left/fallbacks/set", { cwd, changes });
			toast("备用链已更新", { kind: "success" });
			setConfirming(false);
			setDraft(null);
			reload();
		} catch (e) {
			setSaveError(errorMessage(e, "保存失败"));
		} finally {
			setBusy(false);
		}
	};

	const closeAdd = () => {
		setAdding(null);
		setPick(null);
	};

	return (
		<SettingsPageFrame
			title="备用模型与重试"
			subtitle={cwd ? `项目配置 · ${baseName(cwd)}` : "全局配置"}
			loading={loading && !data}
			error={error}
			onRetry={reload}
		>
			{data && !error && cwd && (
				<p className="mx-4 text-m-xs text-m-text-2">
					项目链只覆盖同名条目。只改主模型仍会继承全局链；修改后请启动新会话及子代理。
				</p>
			)}
			{preview && !error &&
				roles.map((role) => {
					const hasOwn = Object.prototype.hasOwnProperty.call(chains, role);
					const chain = hasOwn ? chains[role] : [];
					const inherited = !hasOwn
						? configuredFallbackChain(
							preview,
							role,
							!role.includes("/") && !KIND_ROLES.has(role),
						)
						: null;
					return (
						<ListGroup
							key={role}
							title={<span className="whitespace-normal break-all">{role === "default" ? "主力模型（default）备用链" : `${role} 备用链`}</span>}
						>
							{!hasOwn && (
								<ListRow
									title={inherited ? `继承${inherited.scope === "project" ? "项目" : "全局"} ${inherited.key}` : "未设置备用链"}
									subtitle={inherited ? <span className="whitespace-pre-line break-all">{listText(inherited.items)}</span> : undefined}
								/>
							)}
							{hasOwn && chain.length === 0 && <ListRow title="不回退" subtitle="此条目不继承备用模型" />}
							{chain.map((entry, idx) => (
								<ListRow
									key={`${idx}:${entry}`}
									title={<span className="m-selectable break-all font-m-mono text-m-sm">{entry}</span>}
									subtitle={`第 ${idx + 1} 顺位`}
									right={
										<span className="flex shrink-0 items-center gap-1">
											<IconButton
												size="sm"
												variant="filled"
												label="上移"
												icon={<ArrowUp {...SMALL} />}
												disabled={idx === 0}
												onClick={() => edit(role, moveItem(chain, idx, -1))}
											/>
											<IconButton
												size="sm"
												variant="filled"
												label="下移"
												icon={<ArrowDown {...SMALL} />}
												disabled={idx === chain.length - 1}
												onClick={() => edit(role, moveItem(chain, idx, 1))}
											/>
											<IconButton
												size="sm"
												variant="filled"
												label="移除"
												icon={<X {...SMALL} className="text-m-danger" />}
												onClick={() => edit(role, removeAt(chain, idx))}
											/>
										</span>
									}
								/>
							))}
							<ListRow
								icon={<Plus size={22} strokeWidth={1.75} className="text-m-accent" />}
								title={<span className="text-m-accent">添加备用模型</span>}
								chevron={false}
								onClick={() => setAdding(role)}
							/>
							{(!hasOwn || chain.length > 0) && (
								<ListRow title="禁用备用模型" chevron={false} onClick={() => edit(role, [])} />
							)}
							{hasOwn && (
								<ListRow title={cwd ? "恢复继承" : "删除链条目"} chevron={false} onClick={() => edit(role, null)} />
							)}
						</ListGroup>
					);
				})}

			{data && !cwd && (
				<OmpSettingsGroup
					title="出错重试"
					keys={RETRY_KEYS}
					omp={omp}
					onValue={(k, v) => setOmp((o) => ({ ...o, [k]: v }))}
				/>
			)}

			{draft && !error && (
				<div
					className="sticky bottom-[calc(var(--m-safe-bottom)+12px)] mx-4 mt-4 flex items-center gap-2 rounded-m-pill bg-m-card py-2 pr-2 pl-5 shadow-m-pop"
					role="region"
					aria-label="未保存的更改"
				>
					<span className="min-w-0 flex-1 text-m-sm whitespace-nowrap text-m-text-2">未保存</span>
					<Button size="sm" variant="tonal" onClick={() => setDraft(null)}>
						还原
					</Button>
					<Button
						size="sm"
						variant="primary"
						disabled={rows.length === 0}
						onClick={() => {
							setSaveError(null);
							setConfirming(true);
						}}
					>
						保存
					</Button>
				</div>
			)}

			<BottomSheet
				open={adding != null}
				onClose={closeAdd}
				fullHeight
				title="添加备用模型"
				footer={
					<SheetFooter
						onCancel={closeAdd}
						saveText="添加"
						saveDisabled={
							!pick || (adding != null && chainHas(chains[adding] ?? [], pick.provider, pick.id))
						}
						onSave={() => {
							if (adding && pick) edit(adding, [...(chains[adding] ?? []), `${pick.provider}/${pick.id}`]);
							closeAdd();
						}}
					/>
				}
			>
				<div className="h-[calc(var(--m-vh,100dvh)*0.6)] px-4">
					<ModelPicker
						className="h-full"
						models={data?.models ?? []}
						value={pick ? { provider: pick.provider, modelId: pick.id } : null}
						onChange={setPick}
					/>
					{pick && adding && chainHas(chains[adding] ?? [], pick.provider, pick.id) && (
						<div className="pt-2 text-m-xs text-m-warn">该模型已在这条备用链中</div>
					)}
				</div>
			</BottomSheet>

			<ConfirmDiffSheet
				open={confirming}
				title={cwd ? "确认修改项目备用链" : "确认修改备用链"}
				rows={rows}
				busy={busy}
				error={saveError}
				onCancel={() => setConfirming(false)}
				onConfirm={save}
			/>
		</SettingsPageFrame>
	);
}
