import { Gauge, RefreshCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, errorMessage } from "../../core/api";
import {
	isEmptyResetStock, resetCredit, resetIdentityContradicts, resetInventoryStock,
	type ResetAccount, type ResetIdentity, type ResetList, type ResetOutcome, type ResetStock,
} from "../../../src/lib/quotaResets";
import { BottomSheet, Button, EmptyState, IconButton, PageHeader, PullToRefresh, Spinner } from "../../ui";
import {
	computePercentage,
	formatCountdown,
	formatQuotaDate,
	formatQuotaQuantity,
	formatRelativeTime,
	formatWindowLabel,
	normalizeQuotaData,
	quotaOrganization,
	resolveBrand,
	type QuotaAccount,
	type QuotaLimit,
	type QuotaProvider,
	type QuotaResponse,
} from "./quotaTypes";

function pct(n: number): string {
	if (n > 0 && n < 0.1) return "<0.1";
	if (n > 99.9 && n < 100) return ">99.9";
	return String(Math.round(n * 10) / 10);
}

function LimitRow({ limit, now }: { limit: QuotaLimit; now: number }) {
	const { usedPct, remainingPct } = computePercentage(limit);
	const label = formatWindowLabel(limit.name);
	const countdown = formatCountdown(limit.resetAt, now, limit.resetLabel);
	const throttled = limit.resetLabel === "retry-after";
	const status = limit.status === "exhausted" ? (throttled ? "暂受限" : "已用尽")
		: limit.status === "warning" ? "供应商提示" : limit.status === "ok" && !throttled ? "可用" : null;
	const fill = limit.status === "exhausted" ? "bg-m-danger"
		: limit.status === "warning" || (usedPct !== undefined && usedPct >= 80) ? "bg-m-warn" : "bg-m-accent";
	const { used, total, remaining, unit } = limit;
	const amounts: string[] = [];
	if (unit !== "percent") {
		if (limit.balance) {
			if (remaining !== undefined) amounts.push(`余额 ${formatQuotaQuantity(remaining, unit)}`);
		} else if (used !== undefined && total !== undefined) {
			amounts.push(`已用 ${formatQuotaQuantity(used)} / ${formatQuotaQuantity(total, unit)}`);
		} else {
			if (used !== undefined) amounts.push(`已用 ${formatQuotaQuantity(used, unit)}`);
			if (total !== undefined) amounts.push(`上限 ${formatQuotaQuantity(total, unit)}`);
		}
		if (!limit.balance && remaining !== undefined) amounts.push(`剩余 ${formatQuotaQuantity(remaining, unit)}`);
	}
	const quantityText = amounts.join(" · ");
	const remainingText = remainingPct === undefined ? undefined
		: `${limit.balance ? "余额" : "剩余"} ${pct(remainingPct)}%`;
	const percentageText = usedPct === undefined ? remainingText
		: `已用 ${pct(usedPct)}%${remainingText ? ` · ${remainingText}` : ""}`;
	const width = usedPct === undefined ? undefined : Math.max(0, Math.min(100, usedPct));
	return (
		<div data-testid={`limit-${limit.name}`} className="min-w-0">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
				<span className="text-m-sm text-m-text [overflow-wrap:anywhere]">{label}</span>
				<span className="text-m-xs text-m-text-2 tabular-nums">
					{(percentageText ?? quantityText) || "暂无用量数据"}
				</span>
			</div>
			{width !== undefined && (
				<div
					role="progressbar"
					aria-label={label}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={width}
					className="mt-1.5 h-1.5 w-full overflow-hidden rounded-m-pill bg-m-surface-2"
				>
					<div className={`h-full rounded-m-pill motion-safe:transition-[width] duration-(--m-dur) ease-m ${fill}`} style={{ width: `${width}%` }} />
				</div>
			)}
			{(status || countdown || (percentageText && quantityText)) && (
				<div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-m-xs text-m-text-3 tabular-nums">
					{percentageText && quantityText && <span>{quantityText}</span>}
					{status && <span className={limit.status === "exhausted" ? "text-m-danger" : undefined}>{status}</span>}
					{countdown && <span>{countdown}</span>}
				</div>
			)}
		</div>
	);
}

interface AccountEmailGroup {
	count: number;
	workspaces?: Map<string, number>;
}

function AccountBlock({ account, index, provider, now, updatedAt, emailGroup, resetAction }: {
	account: QuotaAccount; index: number; provider: string; now: number; updatedAt?: number; emailGroup?: AccountEmailGroup;
	resetAction?: ReactNode;
}) {
	const org = quotaOrganization(provider, account.orgName, account.orgId);
	const isCodex = provider === "openai-codex";
	const repeatedEmail = !!emailGroup && emailGroup.count > 1;
	const workspace = isCodex && repeatedEmail ? account.orgId : undefined;
	const ambiguousWorkspace = !workspace || (emailGroup?.workspaces?.get(workspace) ?? 0) > 1;
	const loginPlan = isCodex && !account.plan ? account.orgName : undefined;
	const planEnd = formatQuotaDate(account.planEnd);
	return (
		<div className="flex min-w-0 flex-col gap-2.5">
			<div className="m-selectable flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-m-xs text-m-text-3 [overflow-wrap:anywhere]">
				<span className="text-m-sm font-medium text-m-text">{account.email || account.accountLabel || `账号 ${index + 1}`}</span>
				{repeatedEmail && !org && ambiguousWorkspace && <span>{(!isCodex && account.accountLabel) || `账号 ${index + 1}`}</span>}
				{account.plan && <span>套餐：{account.plan}</span>}
				{loginPlan && <span>登录时套餐：{loginPlan}</span>}
				{org && <span>组织：{org}</span>}
				{workspace && <span className="w-full">工作区 ID：{workspace}</span>}
				{account.projectId && <span>项目：{account.projectId}</span>}
				{planEnd && <span>账期结束：{planEnd}</span>}
				{account.overageBalanceUsd !== undefined && <span>超额余额：{formatQuotaQuantity(account.overageBalanceUsd, "usd")}</span>}
				{account.fetchedAt !== undefined && (updatedAt === undefined || Math.abs(updatedAt - account.fetchedAt) >= 60_000) && (
					<span>{formatRelativeTime(account.fetchedAt, now)}</span>
				)}
				{resetAction}
			</div>
			{account.limits.length === 0 ? (
				<p className={`text-m-xs ${account.usageAuthRejected === undefined ? "text-m-text-3" : "text-m-danger"}`}>
					{account.usageAuthRejected === undefined ? "已连接 · 暂无用量" : "需重新登录"}
				</p>
			) : (
				account.limits.map((lim, i) => <LimitRow key={`${lim.name}-${i}`} limit={lim} now={now} />)
			)}
		</div>
	);
}

const RESET_PROVIDERS = ["openai-codex", "anthropic", "stencil"] as const;
type ResetProvider = (typeof RESET_PROVIDERS)[number];
const isResetProvider = (id: string): id is ResetProvider => RESET_PROVIDERS.some((provider) => provider === id);
const RESET_PATH = "/quota/resets";
const RESET_BLOCKED = {
	identity: "无法确认该账号身份，不能使用。",
	offer: "无法确认可用券的覆盖范围一致，不能安全使用。",
	busy: "正在处理，暂不可用。",
	unknown: "上次使用结果未确认，请勿重试。",
} as const;
const RESET_OUTCOME = {
	applied: "已使用 1 张重置券。",
	refused: "未执行本次额度重置。可查询最新状态。",
	stale: "状态已变化，本次额度未重置。请重新查看。",
	busy: "已有操作正在处理，请先查询状态。",
	notSubmitted: "未提交重置请求。请检查连接后查询最新状态。",
	unknown: "使用结果未确认。请勿重试，可查看库存和用量核对。",
} as const;

function resetAccountKey(provider: string, credentialId: number): string {
	return `${provider}/${credentialId}`;
}

function hasUnknownAttempt(attempts: ReadonlyMap<string, ResetAccount>, provider: ResetProvider, credentialId: number, identity: ResetIdentity): boolean {
	if (attempts.size === 0) return false;
	const exact = attempts.get(resetAccountKey(provider, credentialId));
	if (exact && !resetIdentityContradicts(exact, identity)) return true;
	// Only a verified account ID can carry a warning to another credential;
	// different accounts can share an email address.
	const accountId = identity.accountId?.trim().toLowerCase();
	if (accountId) {
		const orgId = identity.orgId?.trim().toLowerCase();
		for (const account of attempts.values()) {
			if (account.provider === provider && account.accountId?.trim().toLowerCase() === accountId
				&& account.orgId?.trim().toLowerCase() === orgId) return true;
		}
	}
	return false;
}

function knownUnsent(error: unknown): boolean {
	if (!(error instanceof ApiError)) return false;
	// Authentication, routing and request validation run before the reset handler.
	// Keep timeouts, upstream 5xx and generic network failures ambiguous.
	return error.requestNotSent
		|| [400, 401, 403, 404, 405, 413, 415, 422].includes(error.status)
		|| (error.status === 503 && error.data?.error === "无法使用重置券");
}

function resetAccountScopeLabel(account: ResetAccount): string | undefined {
	if (account.provider === "openai-codex") return account.orgId && `工作区 ID：${account.orgId}`;
	const org = quotaOrganization(account.provider, account.orgName, account.orgId);
	return org && `组织：${org}`;
}

function resetAccountLabel(account: ResetAccount): string {
	return account.email ?? account.accountId ?? `账号 #${account.credentialId}`;
}

function resetAccountDetails(account: ResetAccount): string {
	return [account.email && account.accountId, `凭据 #${account.credentialId}`, resetAccountScopeLabel(account)]
		.filter(Boolean).join(" · ");
}

function resetCountLabel(stock?: ResetStock): string {
	return `库存 ${stock?.availableCount ?? "未知"} · 当前可用 ${stock?.redeemableCount ?? "未知"}`;
}

function ResetOutcomeWarning() {
	return <p role="alert" className="text-m-xs text-m-danger">{RESET_OUTCOME.unknown}</p>;
}

function ResetAccountButton({ label, credentialId, stock, onClick }: {
	label: string; credentialId?: number; stock?: ResetStock; onClick: () => void;
}) {
	return (
		<Button variant="ghost" size="sm" className="max-w-full" onClick={onClick}>
			<span className="sr-only">{label}{credentialId === undefined ? "" : ` · 凭据 #${credentialId}`} · </span>
			<span className="whitespace-normal [overflow-wrap:anywhere]">重置券 · {resetCountLabel(stock)}</span>
		</Button>
	);
}

type ReadyResetInventory = {
	status: "ready";
	accounts: ReadonlyMap<number, ResetAccount | null>;
	ambiguous: boolean;
	generatedAt: number;
};
type ResetInventory =
	| { status: "loading"; previous?: ReadyResetInventory }
	| { status: "error"; message: string; previous?: ReadyResetInventory }
	| ReadyResetInventory;

function latestInventory(inventory?: ResetInventory): ReadyResetInventory | undefined {
	return inventory?.status === "ready" ? inventory : inventory?.previous;
}

function latestUsageInventory(usage: QuotaAccount, inventory?: ResetInventory): ReadyResetInventory | undefined {
	const latest = latestInventory(inventory);
	// A newer report only supersedes live stock when it actually reports banked stock.
	return latest && usage.resetCredits?.availableCount != null && usage.fetchedAt !== undefined
		&& latest.generatedAt < usage.fetchedAt ? undefined : latest;
}

function usageResetStock(usage: QuotaAccount, credentialId: number, inventory?: ResetInventory): ResetStock | undefined {
	const latest = latestUsageInventory(usage, inventory);
	const entry = latest?.accounts.get(credentialId);
	const stock = !latest || (entry === undefined && isEmptyResetStock(usage.resetCredits))
		? usage.resetCredits
		: entry && !resetIdentityConflicts(usage, entry) ? resetInventoryStock(entry) : undefined;
	return inventory?.status !== "error" || isEmptyResetStock(stock) ? stock : undefined;
}

interface ResetTarget {
	provider: ResetProvider;
	credentialId?: number;
	label: string;
	usage?: QuotaAccount;
	identity?: ResetIdentity;
}

function resetIdentityConflicts(usage: QuotaAccount, inventory: ResetAccount): boolean {
	const email = inventory.email?.trim().toLowerCase();
	const accountId = inventory.accountId?.trim();
	const orgId = inventory.orgId?.trim();
	return (!!usage.email && !!email && usage.email.toLowerCase() !== email)
		|| (!!usage.accountId && !!accountId && usage.accountId !== accountId)
		|| (!!usage.orgId && usage.orgId !== orgId);
}

function indexResetAccounts(list: ResetList, provider: ResetProvider): ReadyResetInventory {
	const byId = new Map<number, ResetAccount | null>();
	let ambiguous = false;
	for (const account of list.accounts) {
		if (account?.provider !== provider || !Number.isSafeInteger(account.credentialId) || account.credentialId <= 0) {
			ambiguous = true;
			continue;
		}
		if (byId.has(account.credentialId)) {
			byId.set(account.credentialId, null);
			ambiguous = true;
		} else {
			byId.set(account.credentialId, account);
		}
	}
	return { status: "ready", accounts: byId, ambiguous, generatedAt: list.generatedAt };
}

function useResetInventory() {
	const [inventories, setInventories] = useState<Partial<Record<ResetProvider, ResetInventory>>>({});
	const requests = useRef(new Map<ResetProvider, AbortController>());
	const queried = useRef(new Set<ResetProvider>());
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		const active = requests.current;
		return () => {
			mounted.current = false;
			for (const request of active.values()) request.abort();
			active.clear();
		};
	}, []);

	const query = useCallback((provider: ResetProvider) => {
		if (!mounted.current || requests.current.has(provider)) return;
		const controller = new AbortController();
		requests.current.set(provider, controller);
		queried.current.add(provider);
		setInventories((current) => ({
			...current, [provider]: { status: "loading", previous: latestInventory(current[provider]) },
		}));
		const save = (inventory: ReadyResetInventory | { status: "error"; message: string }) => {
			if (controller.signal.aborted) return;
			requests.current.delete(provider);
			setInventories((current) => ({
				...current, [provider]: inventory.status === "error"
					? { ...inventory, previous: latestInventory(current[provider]) }
					: inventory,
			}));
		};
		void api<ResetList>("GET", `${RESET_PATH}?provider=${encodeURIComponent(provider)}`, undefined, {
			signal: controller.signal,
			timeoutMs: 50_000,
		}).then((result) => {
			save(Array.isArray(result?.accounts) ? indexResetAccounts(result, provider)
				: { status: "error", message: "无法查询重置券" });
		}, (e: unknown) => {
			save({ status: "error", message: errorMessage(e, "无法查询重置券") });
		});
	}, []);
	const refreshQueried = useCallback(() => {
		for (const provider of queried.current) query(provider);
	}, [query]);
	return { inventories, query, refreshQueried };
}

function ResetCredits({ target, inventory, matched, empty, accessDenied, resetOutcomeUnknown, currentIdentity, identityConflict, onClose, onQuery, onApplied, onUnknown }: {
	target: ResetTarget | null;
	inventory?: ResetInventory;
	matched?: ResetAccount;
	empty: boolean;
	accessDenied: boolean;
	resetOutcomeUnknown?: boolean;
	currentIdentity?: ResetIdentity;
	identityConflict: boolean;
	onClose: () => void;
	onQuery: (provider: ResetProvider) => void;
	onApplied: () => void;
	onUnknown: (account: ResetAccount) => void;
}) {
	const [selection, setSelection] = useState<ResetAccount | null>(null);
	const [outcome, setOutcome] = useState<{ key: string; account: ResetAccount; result: ResetOutcome } | null>(null);
	const submittedTokens = useRef(new Set<string>());
	const [submitting, setSubmitting] = useState(false);
	const pending = useRef(false);
	const key = target?.credentialId !== undefined && resetAccountKey(target.provider, target.credentialId);
	const unresolved = resetOutcomeUnknown || matched?.blocked === "unknown";
	const identity = currentIdentity ?? matched ?? target?.identity;
	const notice = key && outcome?.key === key && identity && !identityConflict
		&& !resetIdentityContradicts(outcome.account, identity) ? outcome.result : undefined;
	const knownUnknownOutcome = notice?.status === "unknown" || unresolved;
	const dismissEmpty = empty && !notice && !unresolved && !submitting;
	const dismiss = accessDenied || dismissEmpty;
	useEffect(() => {
		if (!dismiss) return;
		setSelection(null);
		onClose();
	}, [dismiss, onClose]);
	// A normal close animates a snapshot of the sheet; do not retain that content on rejection.
	if (accessDenied) return null;
	const candidate = !empty && matched ? resetCredit(matched) : undefined;
	const canRedeem = !!matched?.token && !submittedTokens.current.has(matched.token)
		&& !!candidate && !matched.blocked && !matched.error && !unresolved;
	const confirmation = canRedeem && selection === matched ? selection : null;
	const close = () => {
		if (pending.current) return;
		setSelection(null);
		onClose();
	};
	const redeem = async () => {
		if (!confirmation?.token || !key || pending.current || submittedTokens.current.has(confirmation.token)) return;
		pending.current = true;
		setSubmitting(true);
		let result: ResetOutcome;
		try {
			const response = await api<ResetOutcome>("POST", `${RESET_PATH}/redeem`, {
				token: confirmation.token,
				confirmed: true,
			}, { timeoutMs: 130_000 });
			result = response?.status && Object.prototype.hasOwnProperty.call(RESET_OUTCOME, response.status)
				? response : { status: "unknown" };
		} catch (error) {
			result = { status: knownUnsent(error) ? "notSubmitted" : "unknown" };
		}
		submittedTokens.current.add(confirmation.token);
		pending.current = false;
		setSubmitting(false);
		setOutcome({ key, account: confirmation, result });
		if (result.status === "unknown") onUnknown(confirmation);
		setSelection(null);
		if (target) onQuery(target.provider);
		if (result.status === "applied") onApplied();
	};
	const coverage = candidate?.clears?.map(formatWindowLabel).join("、");
	const reason = unresolved ? RESET_BLOCKED.unknown
		: matched?.error ?? (matched?.blocked ? RESET_BLOCKED[matched.blocked] : undefined)
			?? matched?.unavailableReason ?? "当前无法确认可用重置券";
	const credits = !empty && matched ? matched.credits.filter((credit) => credit.status !== "expired" && credit.status !== "redeemed") : [];
	return (
		<BottomSheet
			open={target !== null && !dismissEmpty}
			onClose={close}
			title={confirmation ? "确认使用 1 张重置券" : empty ? "使用结果" : "重置券"}
			subtitle={target && `${resolveBrand(target.provider).name} · ${matched ? resetAccountLabel(matched) : target.label}`}
			footer={confirmation ? (
				<div className="flex flex-wrap justify-end gap-2">
					<Button variant="ghost" disabled={submitting} onClick={() => setSelection(null)}>取消</Button>
					<Button variant="danger" busy={submitting} onClick={() => void redeem()}>确认使用</Button>
				</div>
			) : (
				<div className="flex flex-wrap justify-end gap-2">
					<Button variant="ghost" disabled={submitting} onClick={close}>关闭</Button>
					{target?.credentialId !== undefined && (!empty || knownUnknownOutcome) && (
						<Button variant="ghost" disabled={submitting || inventory?.status === "loading"} onClick={() => onQuery(target.provider)}>查询最新状态</Button>
					)}
				</div>
			)}
		>
			<div className="space-y-2 px-5 py-2 text-m-sm [overflow-wrap:anywhere]">
				{confirmation && (
					<section aria-label="本次使用详情" className="space-y-2">
						<p className="font-medium">{resetAccountLabel(confirmation)}</p>
						<p className="text-m-xs text-m-text-3">{resetAccountDetails(confirmation)}</p>
						<p>确认后，OMP 会在执行时为此账号选择一张重置券并立即使用，不能指定哪张。</p>
						<p>当前库存：{confirmation.availableCount ?? "未知"} · 当前可用：{confirmation.redeemableCount ?? "未知"}</p>
						<p>当前查询的覆盖范围：{coverage || "供应商未说明"}</p>
						<p>当前最早到期：{formatQuotaDate(confirmation.soonestExpiry) ?? "未知"}</p>
						<p className="text-m-xs text-m-text-3">以上是查询时的信息，不保证实际使用的券、到期时间或重置窗口。</p>
						<p className="text-m-danger">
							{coverage ? "提前重置可能会放弃这些窗口内尚未使用的额度。" : "供应商未说明将重置哪些窗口，提前使用仍可能损失尚未使用的额度。"}
							等待自然恢复不会消耗重置券。
						</p>
					</section>
				)}
				<div hidden={confirmation !== null}>
					{notice && <p role={notice.status === "applied" ? "status" : "alert"} className={notice.status === "applied" ? undefined : "text-m-danger"}>
						{empty && notice.status === "applied" ? "额度重置已完成。" : RESET_OUTCOME[notice.status]}
					</p>}
					{empty ? (
						unresolved && notice?.status !== "unknown" && <ResetOutcomeWarning />
					) : target?.credentialId === undefined ? (
						<p className="text-m-text-3">无法将重置券与此账号可靠匹配，不能查看或使用其券。可在配额页查询独立列出的重置券账号。</p>
					) : inventory?.status === "error" ? (
						<p role="alert" className="text-m-danger">{inventory.message}</p>
					) : !inventory || inventory.status === "loading" ? (
						<div className="flex justify-center py-4"><Spinner /></div>
					) : identityConflict ? (
						<p className="text-m-text-3">用量账号与重置券账号的身份信息不一致，券数量未知，不能从这条用量记录使用。可查询独立列出的重置券账号。</p>
					) : !matched ? (
						<p className="text-m-text-3">未找到与此账号凭据唯一匹配的重置券记录，券数量未知，不能使用。</p>
					) : (
						<section aria-label="此账号的重置券" className="space-y-1 py-2">
							<div className="font-medium">{resetAccountLabel(matched)}</div>
							<div className="text-m-xs text-m-text-3">{resetAccountDetails(matched)}</div>
							<div>{resetCountLabel(resetInventoryStock(matched))}</div>
							<div>最早到期：{formatQuotaDate(matched.soonestExpiry) ?? "未知"}</div>
							{credits.length > 0 && <ul className="space-y-1.5 text-m-xs text-m-text-3">
								{credits.map((credit, index) => (
									<li key={credit.id}>
										{credit.title ?? `重置券 ${index + 1}`} · {credit.usable === undefined ? "可用状态未知" : credit.usable ? "可用" : "当前不可用"}
										{credit.remainingCount !== undefined && ` · 剩余 ${credit.remainingCount} 次`}
										<br />券到期：{formatQuotaDate(credit.expiresAt) ?? "未知"} · 覆盖范围：{credit.clears?.length ? credit.clears.map(formatWindowLabel).join("、") : "供应商未说明"}
										{!!credit.blocking?.length && <><br />尚不满足：{credit.blocking.map(formatWindowLabel).join("、")}</>}
										{credit.requiresLimit && !credit.blocking?.length && <><br />需符合供应商的额度条件</>}
									</li>
								))}
							</ul>}
							{canRedeem ? <Button variant="ghost" size="sm" onClick={() => setSelection(matched)}>使用 1 张</Button>
								: <p className="text-m-xs text-m-text-3">{reason}</p>}
						</section>
					)}
				</div>
			</div>
		</BottomSheet>
	);
}

function ProviderCard({ provider, now, updatedAt, resetAction }: {
	provider: QuotaProvider; now: number; updatedAt?: number; resetAction: (account: QuotaAccount, index: number) => ReactNode;
}) {
	const emailGroups = useMemo(() => {
		const emails = new Map<string, AccountEmailGroup>();
		for (const { email, orgId } of provider.accounts) {
			if (!email) continue;
			const normalizedEmail = email.toLowerCase();
			let group = emails.get(normalizedEmail);
			if (!group) emails.set(normalizedEmail, group = { count: 0 });
			group.count++;
			if (provider.id === "openai-codex" && orgId) {
				const workspaces = group.workspaces ??= new Map();
				workspaces.set(orgId, (workspaces.get(orgId) ?? 0) + 1);
			}
		}
		return emails;
	}, [provider.accounts, provider.id]);
	return (
		<section className="mx-4 border-b border-m-border pb-3" data-testid={`provider-card-${provider.id}`}>
			<header className="flex min-h-11 items-center justify-between gap-2">
				<h2 className="text-m-lg font-medium [overflow-wrap:anywhere]">{provider.name}</h2>
			</header>
			{provider.accounts.length === 0 ? (
				<p className="text-m-sm text-m-text-3">暂无账号信息</p>
			) : (
				<div className="flex flex-col gap-3">
					{provider.accounts.map((account, idx) => (
						<AccountBlock key={`${account.id}-${idx}`} account={account} index={idx} provider={provider.id}
							now={now} updatedAt={updatedAt} emailGroup={account.email ? emailGroups.get(account.email.toLowerCase()) : undefined}
							resetAction={resetAction(account, idx)} />
					))}
				</div>
			)}
		</section>
	);
}

export function QuotaPage() {
	const [data, setData] = useState<QuotaResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const mounted = useRef(true);
	const [resetTarget, setResetTarget] = useState<ResetTarget | null>(null);
	const [unknownAttempts, setUnknownAttempts] = useState(() => new Map<string, ResetAccount>());
	const [discovering, setDiscovering] = useState(false);
	const { inventories, query: queryResets, refreshQueried } = useResetInventory();
	const request = useRef<{ controller: AbortController; refresh: boolean; promise: Promise<void> } | null>(null);

	// Keep countdowns current.
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 10_000);
		return () => clearInterval(t);
	}, []);

	const load = useCallback((refresh: boolean): Promise<void> => {
		if (!mounted.current) return Promise.resolve();
		const current = request.current;
		if (current) {
			return refresh && !current.refresh ? current.promise.then(() => load(true)) : current.promise;
		}
		if (refresh) setRefreshing(true);
		else setLoading(true);
		const controller = new AbortController();
		const promise = (async () => {
			try {
				const result = await api<unknown>("GET", refresh ? "/quota?refresh=true" : "/quota", undefined, { signal: controller.signal });
				if (controller.signal.aborted) return;
				setData(normalizeQuotaData(result));
				setError(null);
				setNow(Date.now());
				if (refresh) refreshQueried();
			} catch (e) {
				if (!controller.signal.aborted) setError(errorMessage(e, "获取用量配额失败"));
			} finally {
				if (request.current?.controller === controller) request.current = null;
				if (!controller.signal.aborted) { setLoading(false); setRefreshing(false); }
			}
		})();
		request.current = { controller, refresh, promise };
		return promise;
	}, [refreshQueried]);

	useEffect(() => {
		mounted.current = true;
		void load(false);
		return () => {
			mounted.current = false;
			request.current?.controller.abort();
			request.current = null;
		};
	}, [load]);

	const { credentialUsage, rejectedCredentials } = useMemo(() => {
		// Aggregate members claim a reference but never define an exact usage owner.
		const usage = new Map<string, QuotaAccount | null>();
		const rejected = new Set<string>();
		for (const provider of data?.providers ?? []) {
			for (const account of provider.accounts) {
				if (account.credentialId === undefined && !account.credentialIds?.length) continue;
				const ids = new Set(account.credentialIds);
				if (account.credentialId !== undefined) ids.add(account.credentialId);
				for (const id of ids) {
					const key = resetAccountKey(provider.id, id);
					usage.set(key, usage.has(key) ? null : account);
					if (account.usageAuthRejected !== undefined) rejected.add(key);
				}
			}
		}
		return { credentialUsage: usage, rejectedCredentials: rejected };
	}, [data]);
	const openReset = (target: ResetTarget) => {
		setResetTarget(target);
		if (target.credentialId !== undefined) queryResets(target.provider);
	};
	const closeReset = useCallback(() => setResetTarget(null), []);
	const rememberUnknown = (account: ResetAccount) => {
		setUnknownAttempts((previous) => new Map(previous).set(resetAccountKey(account.provider, account.credentialId), account));
	};
	const activeInventory = resetTarget ? inventories[resetTarget.provider] : undefined;
	const activeCredential = resetTarget?.credentialId;
	const targetCredential = activeCredential ?? resetTarget?.usage?.credentialId;
	const accessDenied = resetTarget !== null && (targetCredential !== undefined
		? rejectedCredentials.has(resetAccountKey(resetTarget.provider, targetCredential))
		: (resetTarget.usage?.credentialIds?.some((id) => rejectedCredentials.has(resetAccountKey(resetTarget.provider, id))) ?? false));
	const readyInventory = activeInventory?.status === "ready" ? activeInventory : undefined;
	const activeEntry = activeCredential !== undefined ? readyInventory?.accounts.get(activeCredential) ?? undefined : undefined;
	const activeUsage = resetTarget && activeCredential !== undefined
		? credentialUsage.get(resetAccountKey(resetTarget.provider, activeCredential)) : undefined;
	const identityConflict = !!activeEntry && (
		(!!resetTarget?.usage && (
			resetIdentityConflicts(resetTarget.usage, activeEntry) || (!!activeUsage && resetIdentityConflicts(activeUsage, activeEntry))
		))
		|| (!!resetTarget?.identity && resetIdentityContradicts(resetTarget.identity, activeEntry))
	);
	const exactUsage = activeUsage && activeUsage.credentialId === activeCredential ? activeUsage : undefined;
	const matched = !identityConflict && (!resetTarget?.usage || (exactUsage && latestUsageInventory(exactUsage, readyInventory)))
		? activeEntry : undefined;
	const currentIdentity = matched ?? resetTarget?.identity ?? exactUsage;
	const localUnknown = resetTarget && activeCredential !== undefined && currentIdentity
		&& !identityConflict && hasUnknownAttempt(unknownAttempts, resetTarget.provider, activeCredential, currentIdentity);
	const activeStock = resetTarget?.usage
		? exactUsage && activeCredential !== undefined ? usageResetStock(exactUsage, activeCredential, activeInventory) : undefined
		: resetInventoryStock(activeCredential === undefined ? undefined : latestInventory(activeInventory)?.accounts.get(activeCredential));

	const accounts = data?.providers.reduce((sum, p) => sum + p.accounts.length, 0) ?? 0;
	const summary = data && data.providers.length > 0
		? [`${accounts} 个账号`, formatRelativeTime(data.updatedAt, now)].filter(Boolean).join(" · ")
		: undefined;

	return (
		<div className="flex h-full min-h-0 flex-col bg-m-bg-elev text-m-text">
			<PageHeader
				title="订阅与配额"
				subtitle={summary}
				large
				className="bg-m-bg-elev"
				right={
					<IconButton
						variant="filled"
						icon={<RefreshCw size={20} strokeWidth={1.75} className={refreshing ? "animate-spin" : undefined} />}
						label="刷新配额"
						disabled={loading || refreshing}
						onClick={() => void load(true)}
					/>
				}
			/>

			<PullToRefresh onRefresh={() => load(true)} className="m-noscrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain">
				<div className="flex flex-col gap-3 pt-1 pb-[calc(var(--m-safe-bottom)+24px)]">
					{!loading && (
						<section aria-label="未关联用量的重置券账号" className="mx-4 space-y-2">
							<Button variant="ghost" size="sm"
								busy={discovering && RESET_PROVIDERS.some((provider) => inventories[provider]?.status === "loading")}
								onClick={() => {
									setDiscovering(true);
									for (const provider of RESET_PROVIDERS) queryResets(provider);
								}}>
								查询未关联用量的重置券账号
							</Button>
							{discovering && <>
								<p className="text-m-xs text-m-text-3">这些账号由重置券查询单独列出，未与下方用量记录关联。</p>
								{RESET_PROVIDERS.map((provider) => {
									const inventory = inventories[provider];
									const providerName = resolveBrand(provider).name;
									if (!inventory || inventory.status === "loading") return null;
									if (inventory.status === "error") return <p key={provider} role="alert" className="text-m-xs text-m-danger">{providerName}：{inventory.message}</p>;
									const unlinked = [];
									for (const account of inventory.accounts.values()) {
										if (!account) continue;
										const key = resetAccountKey(provider, account.credentialId);
										if (rejectedCredentials.has(key)) continue;
										const usage = credentialUsage.get(key);
										if (usage && usage.credentialId === account.credentialId && !resetIdentityConflicts(usage, account)) continue;
										const stock = resetInventoryStock(account);
										const warn = account.blocked === "unknown"
											|| hasUnknownAttempt(unknownAttempts, provider, account.credentialId, account);
										if (!isEmptyResetStock(stock) || warn) unlinked.push({ account, stock, warn });
									}
									return (
										<div key={provider} className="space-y-1 text-m-xs text-m-text-3">
											<p>{providerName}{unlinked.length === 0 && "：未找到可单独列出的账号"}</p>
											{inventory.ambiguous && <p>有重置券记录缺少唯一凭据，无法查看或使用。</p>}
											{unlinked.map(({ account, stock, warn }) => (
												<div key={account.credentialId} className="flex flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
													<span className="text-m-text">{resetAccountLabel(account)}</span>
													<span>{resetAccountDetails(account)}</span>
													{warn && <ResetOutcomeWarning />}
													{!isEmptyResetStock(stock) && (
														<ResetAccountButton label={resetAccountLabel(account)} credentialId={account.credentialId}
															stock={stock}
															onClick={() => openReset({ provider, credentialId: account.credentialId, label: resetAccountLabel(account), identity: account })} />
													)}
												</div>
											))}
										</div>
									);
								})}
							</>}
						</section>
					)}
					{loading && !data && (
						<div className="flex justify-center py-20">
							<Spinner />
						</div>
					)}

					{error && !data && (
						<EmptyState
							icon={<WifiOff size={24} strokeWidth={1.75} />}
							title="加载失败"
							hint={<span className="m-selectable whitespace-pre-wrap break-words">{error}</span>}
							action={
								<Button variant="tonal" onClick={() => void load(false)}>
									重试
								</Button>
							}
						/>
					)}
					{error && data && (
						<div role="alert" className="mx-4 rounded-m-lg bg-m-danger-bg px-4 py-3 text-m-sm break-words text-m-danger">
							<div className="font-medium">刷新失败，当前显示上次获取的数据</div>
							<div className="m-selectable mt-1 whitespace-pre-wrap break-words">{error}</div>
							<Button size="sm" variant="tonal" className="mt-2" disabled={refreshing || loading} onClick={() => void load(true)}>重试刷新</Button>
						</div>
					)}

					{data && data.providers.length === 0 && !loading && !error && (
						<EmptyState
							icon={<Gauge size={24} strokeWidth={1.75} />}
							title="暂无订阅或配额"
							hint="没有可显示的用量记录。你可以查询未关联用量的重置券账号，或在电脑上用 omp login 登录。"
						/>
					)}

					{data?.providers.map((p) => (
						<ProviderCard key={p.id} provider={p} now={now} updatedAt={data.updatedAt} resetAction={(account, index) => {
							const provider = p.id;
							if (!isResetProvider(provider) || account.usageAuthRejected !== undefined) return null;
							const id = account.credentialId;
							const credentialId = id !== undefined && credentialUsage.get(resetAccountKey(provider, id)) === account ? id : undefined;
							const inventory = inventories[provider];
							const stock = credentialId === undefined ? undefined : usageResetStock(account, credentialId, inventory);
							const entry = credentialId === undefined ? undefined : latestInventory(inventory)?.accounts.get(credentialId);
							const matchingEntry = entry && !resetIdentityConflicts(account, entry) ? entry : undefined;
							const warn = credentialId !== undefined && (
								account.resetOutcomeUnknown || matchingEntry?.blocked === "unknown"
								|| hasUnknownAttempt(unknownAttempts, provider, credentialId, matchingEntry ?? account)
							);
							if (isEmptyResetStock(stock)) return warn ? <ResetOutcomeWarning /> : null;
							const label = account.email || account.accountLabel || `账号 ${index + 1}`;
							return <>
								{warn && <ResetOutcomeWarning />}
								<ResetAccountButton label={label} credentialId={credentialId} stock={stock}
									onClick={() => openReset({ provider, credentialId, label, usage: account })} />
							</>;
						}} />
					))}
				</div>
			</PullToRefresh>
			<ResetCredits target={resetTarget} inventory={activeInventory} matched={matched} empty={isEmptyResetStock(activeStock)} accessDenied={accessDenied}
				resetOutcomeUnknown={!!(localUnknown || (resetTarget?.usage && exactUsage?.resetOutcomeUnknown))}
				currentIdentity={currentIdentity} identityConflict={identityConflict} onUnknown={rememberUnknown}
				onClose={closeReset} onQuery={queryResets} onApplied={() => void load(true)} />
		</div>
	);
}
