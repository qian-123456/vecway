/** Read-only projection of `omp usage reset --json`. No usage-row matching. */
export interface ResetCredit {
	id: string;
	title?: string;
	status?: string;
	program?: string;
	remainingCount?: number;
	usable?: boolean;
	requiresLimit?: boolean;
	clears?: string[];
	blocking?: string[];
	grantedAt?: string;
	expiresAt?: string;
}

export interface ResetAccount {
	provider: string;
	credentialId: number;
	email?: string;
	accountId?: string;
	orgId?: string;
	orgName?: string;
	availableCount?: number;
	redeemableCount?: number;
	nextCreditId?: string;
	soonestExpiry?: string;
	unavailableReason?: string;
	error?: string;
	credits: ResetCredit[];
	/** Includes the earliest available Codex credit when there is no provider pin. */
	selectedCreditId?: string;
	/** Opaque, short-lived, single use; absent when the backend cannot authorize this offer. */
	token?: string;
	blocked?: "identity" | "offer" | "busy" | "unknown";
}

export type ResetStock = Pick<ResetAccount, "availableCount" | "redeemableCount">;

export function resetInventoryStock(account?: ResetAccount | null): ResetStock | undefined {
	return account && account.error == null && account.blocked !== "identity" ? account : undefined;
}

export function isEmptyResetStock(stock?: ResetStock): boolean {
	return stock?.availableCount === 0;
}

export interface ResetList {
	generatedAt: number;
	accounts: ResetAccount[];
}

export interface ResetOutcome {
	status: "applied" | "refused" | "unknown" | "stale" | "busy" | "notSubmitted";
	message?: string;
}

export function resetCredit(account: ResetAccount): ResetCredit | undefined {
	const id = account.selectedCreditId ?? account.nextCreditId;
	return account.credits.find((credit) => credit.id === id);
}

export interface ResetIdentity {
	email?: string | null;
	accountId?: string;
	orgId?: string;
}

export function resetIdentityContradicts(left: ResetIdentity, right: ResetIdentity): boolean {
	for (const key of ["accountId", "orgId", "email"] as const) {
		const before = left[key]?.trim().toLowerCase();
		const after = right[key]?.trim().toLowerCase();
		if (before && after && before !== after) return true;
	}
	return false;
}
