import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VALUE = "synthetic-secret-value-0001";
const PLACEHOLDER = "⟦SECRET_ab12⟧";
const CUTOFF = 1_800_000_000_000;
interface SnapshotEntry {
	placeholders: string[];
	current: string;
	value: string;
	track: boolean;
	wholeWord: boolean;
	cutoffs: Record<string, number>;
}
const entry = (track = true, cutoffs: Record<string, number> = {}): SnapshotEntry => ({
	placeholders: [PLACEHOLDER], current: PLACEHOLDER, value: VALUE,
	track, wholeWord: false, cutoffs,
});
type Handler = (event: Record<string, unknown>, ctx: { sessionManager?: { getSessionId?: () => string } }) => Promise<unknown>;
let dir: string;
let file: string;
let revision: number;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ompws-privacy-consumer-"));
	file = join(dir, "secrets.json");
	revision = CUTOFF;
	vi.stubEnv("OMPWS_PRIVACY_FILE", file);
	vi.resetModules();
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	vi.unstubAllEnvs();
	vi.resetModules();
});

function snapshot(entries: SnapshotEntry[], nativeHash: string) {
	writeFileSync(file, JSON.stringify({ entries, nativeHash }));
	const time = new Date(++revision);
	utimesSync(file, time, time);
}
async function hooks(spawnHash: string) {
	vi.stubEnv("OMPWS_PRIVACY_NATIVE_HASH", spawnHash);
	// Module loading is under test: its file path is captured from each fixture's env at import time.
	const extension = (await import("../../extension/vecway-privacy")).default;
	const handlers: Record<string, Handler> = {};
	extension({ on: (name, handler) => { handlers[name] = handler; } });
	return handlers;
}

const session = { sessionManager: { getSessionId: () => "s1" } };
const history = () => [
	{ role: "user", content: `old ${VALUE}`, timestamp: CUTOFF - 1 },
	{ role: "user", content: `new ${VALUE}`, timestamp: CUTOFF + 1 },
];

describe("privacy placeholder tool use", () => {
	it("keeps one independent instruction at first use across replies, later turns, and resumed sessions", async () => {
		const alias = "⟦OLD_0001⟧";
		snapshot([{ ...entry(), placeholders: [PLACEHOLDER, alias] }], "covered-H");
		const h = await hooks("covered-H");
		const earlier = { role: "user", content: "An ordinary turn" };
		expect(await h.context({ messages: [earlier] }, session)).toBeUndefined();
		const a = { role: "user", content: [{ type: "text", text: `Use ${alias}` }], timestamp: CUTOFF };
		const first = await h.context({ messages: [earlier, a] }, session) as { messages: unknown[] };
		const notice = first.messages[1];
		expect(notice).toMatchObject({
			role: "developer", attribution: "agent", timestamp: CUTOFF,
			content: expect.stringContaining("Pass ⟦…⟧ placeholders exactly as shown"),
		});
		expect(first.messages).toEqual([earlier, notice, a]);
		expect(first.messages[2]).toBe(a);
		const reply = { role: "assistant", content: [{ type: "text", text: "Done" }] };
		const b = { role: "user", content: "Next question" };
		expect(await h.context({ messages: [earlier, a, reply, b] }, session)).toEqual({
			messages: [...first.messages, reply, b],
		});
		const c = { role: "user", content: `Reuse ${PLACEHOLDER}` };
		const resumed = await hooks("covered-H");
		const next = await resumed.context({ messages: [earlier, a, reply, b, c] }, session);
		expect(next).toEqual({ messages: [...first.messages, reply, b, c] });
		expect(await h.context({ messages: [...first.messages, reply, b] }, session)).toBeUndefined();

		expect(await h.tool_call({ toolName: "bash", input: { nested: [`${PLACEHOLDER} and ${alias}`] } }, session)).toEqual({
			input: { nested: [`${VALUE} and ${VALUE}`] },
			additionalContext: expect.stringContaining("restored locally for a successful tool call"),
		});
	});

	it("does not mistake unknown placeholders or unsupported calls for restored values", async () => {
		snapshot([entry()], "covered-H");
		const h = await hooks("covered-H");
		const unknown = "⟦UNKNOWN_ffff⟧";
		expect(await h.context({ messages: [{ role: "user", content: unknown }] }, session)).toBeUndefined();
		expect(await h.tool_call({ toolName: "bash", input: { command: unknown } }, session)).toBeUndefined();
		expect(await h.tool_call({ toolName: "computer", input: { actions: [{ text: PLACEHOLDER }] } }, session)).toBeUndefined();
	});

	it("waits for the full tool-result batch when it first introduces a placeholder", async () => {
		snapshot([entry()], "covered-H");
		const h = await hooks("covered-H");
		const user = { role: "user", content: "Run both tools" };
		const first = { role: "toolResult", toolCallId: "a", content: [{ type: "text", text: VALUE }] };
		const second = { role: "toolResult", toolCallId: "b", content: [{ type: "text", text: "No private output" }] };
		const next = { role: "user", content: "Continue" };
		expect(await h.context({ messages: [user, first, second, next] }, session)).toEqual({
			messages: [user, { ...first, content: [{ type: "text", text: PLACEHOLDER }] }, second,
				expect.objectContaining({ role: "developer", attribution: "agent" }), next],
		});
	});

	it("preserves the pre-cutoff prefix while explaining values masked on a new turn", async () => {
		snapshot([entry(true, { s1: CUTOFF })], "");
		const h = await hooks("");
		const older = { role: "user", content: `Previous ${VALUE} and ${PLACEHOLDER}`, timestamp: CUTOFF - 1 };
		expect(await h.context({ messages: [older] }, session)).toBeUndefined();
		const user = { role: "user", content: `Use ${VALUE}`, timestamp: CUTOFF };
		expect(await h.context({ messages: [older, user] }, session)).toEqual({
			messages: [older, expect.objectContaining({ role: "developer" }), { ...user, content: `Use ${PLACEHOLDER}` }],
		});
	});

	it("explains already-marked one-off placeholders without auto-masking other occurrences", async () => {
		snapshot([entry(false)], "");
		const h = await hooks("");
		const user = { role: "user", content: `Marked ${PLACEHOLDER} and unmarked ${VALUE}` };
		expect(await h.context({ messages: [user] }, session)).toEqual({
			messages: [expect.objectContaining({ role: "developer" }), user],
		});
	});
});

describe("privacy extension remark contract (finding44)", () => {
	it("masks prior history after all clears the selected session cutoff", async () => {
		snapshot([entry(true, { s1: CUTOFF })], "");
		const h = await hooks("");
		const [older, newer] = history();
		expect(await h.context({ messages: [older, newer] }, session)).toEqual({
			messages: [older, expect.objectContaining({ role: "developer" }), { ...newer, content: `new ${PLACEHOLDER}` }],
		});
		expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
		// Rust mark(scope=all) publishes the same entry without this cutoff.
		snapshot([entry()], "covered-H");
		expect(await h.context({ messages: [older, newer] }, session)).toEqual({
			messages: [expect.objectContaining({ role: "developer" }), { ...older, content: `old ${PLACEHOLDER}` },
				{ ...newer, content: `new ${PLACEHOLDER}` }],
		});
		// The live process still needs restart to load the newly native entry.
		expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
		const restarted = await hooks("covered-H");
		expect(await restarted.session_before_compact({}, session)).toBeUndefined();
	});

	it("resumes masking when a remark restores requested tracking", async () => {
		snapshot([entry(false)], "");
		const h = await hooks("");
		expect(await h.context({ messages: history() }, session)).toBeUndefined();
		snapshot([entry(true)], "covered-H");
		const [older, newer] = history();
		expect(await h.context({ messages: [older, newer] }, session)).toEqual({
			messages: [expect.objectContaining({ role: "developer" }), { ...older, content: `old ${PLACEHOLDER}` },
				{ ...newer, content: `new ${PLACEHOLDER}` }],
		});
	});
});

describe("privacy extension startup coverage (finding45)", () => {
	it("rejects an unprotected spawn both before and after identical-content recovery", async () => {
		snapshot([entry()], "unprotected:H");
		const failedSpawn = await hooks("unprotected:H");
		expect(await failedSpawn.session_before_compact({}, session)).toEqual({ cancel: true });
		snapshot([entry()], "H");
		expect(await failedSpawn.session_before_compact({}, session)).toEqual({ cancel: true });
		const recoveredSpawn = await hooks("H");
		expect(await recoveredSpawn.session_before_compact({}, session)).toBeUndefined();
		// Registering a new consumer cannot upgrade the old process's captured coverage.
		expect(await failedSpawn.session_before_compact({}, session)).toEqual({ cancel: true });
	});

	it("rejects matching failed publication markers from a previously protected process", async () => {
		snapshot([entry()], "H");
		const h = await hooks("H");
		expect(await h.session_before_compact({}, session)).toBeUndefined();
		snapshot([entry()], "unprotected:H");
		expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
	});

	it("rejects native snapshots with a cutoff in any session", async () => {
		snapshot([entry(true, { another: CUTOFF })], "H");
		const h = await hooks("H");
		expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
	});

	it("cancels compaction when the privacy file disappears", async () => {
		snapshot([entry()], "H");
		const h = await hooks("H");
		unlinkSync(file);
		expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
	});

	it.each(["{", "{}", '{"nativeHash":"","entries":[{}]}'])(
		"cancels compaction for unreadable coverage metadata: %s",
		async (contents) => {
			writeFileSync(file, contents);
			const h = await hooks("");
			expect(await h.session_before_compact({}, session)).toEqual({ cancel: true });
		},
	);

	it("permits a valid empty snapshot without native tracked entries", async () => {
		snapshot([], "");
		const h = await hooks("");
		expect(await h.session_before_compact({}, session)).toBeUndefined();
	});
});
