import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchOmpChangelogEntries, fetchOmpChangelogRange, resetOmpChangelogCache } from "./ompChangelog";

const upstream = `# Changelog
## [Unreleased]
- Not shipped
## [19.4.9] - 2026-12-08
### Fixed
- Latest fix
## [19.4.8] - 2026-12-07
- Intermediate fix
## [19.4.7] - 2026-12-06
- Older fix`;
const fetchMock = vi.fn();
const textResponse = (text = upstream) => new Response(text, { status: 200 });

beforeEach(() => {
	resetOmpChangelogCache();
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("omp upstream changelog", () => {
	it("skips Unreleased and includes every shipped version in the requested range", async () => {
		fetchMock.mockResolvedValue(textResponse());
		const result = await fetchOmpChangelogRange("19.4.7", "19.4.9");
		expect(result?.entries.map((entry) => entry.version)).toEqual(["19.4.9", "19.4.8"]);
		expect(result?.entries[0].date).toBe("2026-12-08");
		expect(result?.markdown).toContain("Latest fix");
		expect(result?.markdown).toContain("Intermediate fix");
		expect(result?.markdown).not.toContain("Not shipped");
		expect(result?.markdown).not.toContain("Older fix");
	});

	it("deduplicates concurrent requests and reuses the cached full changelog until TTL expires", async () => {
		vi.useFakeTimers();
		fetchMock.mockImplementation(async () => textResponse());
		const [first, second] = await Promise.all([fetchOmpChangelogEntries(), fetchOmpChangelogEntries()]);
		expect(first).toBe(second);
		await fetchOmpChangelogEntries();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(15 * 60 * 1000 + 1);
		await fetchOmpChangelogEntries();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		await fetchOmpChangelogEntries({ force: true });
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("falls back to release tag markdown when the primary request fails", async () => {
		fetchMock.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(new Response(JSON.stringify({ body: "### Fixed\n- Release fix" })));
		const result = await fetchOmpChangelogRange("19.4.8", "v19.4.9");
		expect(fetchMock.mock.calls[1][0]).toBe("https://api.github.com/repos/can1357/oh-my-pi/releases/tags/v19.4.9");
		expect(result?.markdown).toBe("## v19.4.9\n\n### Fixed\n- Release fix");
	});

	it("falls back when the target is missing even if older range entries exist", async () => {
		fetchMock.mockResolvedValueOnce(textResponse(upstream.replace("19.4.9", "19.4.8")))
			.mockResolvedValueOnce(new Response(JSON.stringify({ body: "Newest release" })));
		expect((await fetchOmpChangelogRange("19.4.7", "19.4.9"))?.markdown).toContain("Newest release");
	});

	it("returns null when both sources fail or the release body is empty", async () => {
		fetchMock.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(new Response(JSON.stringify({ body: "  " })));
		expect(await fetchOmpChangelogRange("19.4.8", "19.4.9")).toBeNull();
	});

	it("aborts timed out requests and clears their timer after completion", async () => {
		vi.useFakeTimers();
		fetchMock.mockImplementation((_url, { signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(new Error("aborted")));
		}));
		const failed = expect(fetchOmpChangelogEntries()).rejects.toThrow("aborted");
		await vi.advanceTimersByTimeAsync(6000);
		await failed;
		expect(vi.getTimerCount()).toBe(0);
		fetchMock.mockResolvedValueOnce(textResponse());
		expect((await fetchOmpChangelogEntries()).length).toBe(3);
		expect(vi.getTimerCount()).toBe(0);
	});
});
