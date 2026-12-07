import { describe, expect, it } from "vitest";
import type { ProviderRow } from "../../lib/contracts";
import { defaultEnvVarForId, envSecretToSend, findEnvVarOwners, initialEnvName, initialKeyInputMode, isEnvName, keyInputProblem, keyToSend, normalizeEnvNameInput, resolveUniqueEnvVar, uniqueDefaultEnvVarForId } from "./keyInput";

const envRow = { key: { kind: "envVar", envVar: "FOO_KEY", envSet: false } } as Pick<ProviderRow, "key">;
const plainRow = { key: { kind: "plaintext", envVar: null, envSet: null } } as Pick<ProviderRow, "key">;

describe("env variable name rules", () => {
	it.each(["OPENAI_API_KEY", "_X", "A1"])("accepts %s", (name) => expect(isEnvName(name)).toBe(true));
	it.each(["", "1ABC", "my-key", "sk-abc", "lower", "A B"])("rejects %j", (name) => expect(isEnvName(name)).toBe(false));
	it("normalizes input without filtering out invalid characters", () => {
		expect(normalizeEnvNameInput("  my-api-key  ")).toBe("MY_API_KEY");
		expect(isEnvName(normalizeEnvNameInput("1-bad"))).toBe(false);
		expect(isEnvName(normalizeEnvNameInput("bad-$"))).toBe(false);
	});
});

describe("defaultEnvVarForId", () => {
	it("derives valid uppercase env var names from provider ids", () => {
		expect(defaultEnvVarForId("subQ")).toBe("SUBQ_API_KEY");
		expect(defaultEnvVarForId("my-gateway")).toBe("MY_GATEWAY_API_KEY");
		expect(defaultEnvVarForId("123proxy")).toBe("P_123PROXY_API_KEY");
		expect(defaultEnvVarForId("中文")).toBe("PROVIDER_API_KEY");
		expect(defaultEnvVarForId("OPENAI_API_KEY")).toBe("OPENAI_API_KEY");
		expect(defaultEnvVarForId("   ")).toBe("");
	});
});

describe("env var collision avoidance", () => {
	const makeRow = (id: string, envVar: string | null, envSet: boolean | null = true): ProviderRow =>
		({
			id,
			displayName: id,
			key: envVar ? { kind: "envVar", envVar, envSet } : { kind: "plaintext", envVar: null, envSet: null },
		}) as unknown as ProviderRow;

	it("auto-suffixes colliding derived names and skips already occupied suffixes", () => {
		const existing = [
			makeRow("my_api", "MY_API_API_KEY"),
			makeRow("my_api_2", "MY_API_API_KEY_2"),
			makeRow("plain", null),
		];
		const res = uniqueDefaultEnvVarForId("my-api", existing);
		expect(res.baseName).toBe("MY_API_API_KEY");
		expect(res.name).toBe("MY_API_API_KEY_3");
		expect(res.conflictedWith.map((r) => r.id)).toEqual(["my_api"]);
	});

	it("does not conflict with itself when editing an existing provider", () => {
		const existing = [makeRow("my_api", "MY_API_API_KEY")];
		const res = resolveUniqueEnvVar("MY_API_API_KEY", existing, "my_api");
		expect(res.name).toBe("MY_API_API_KEY");
		expect(res.conflictedWith).toEqual([]);
		expect(findEnvVarOwners(existing, "MY_API_API_KEY", "my_api")).toEqual([]);
	});
});

describe("mode and name preselection", () => {
	it("envVar rows open in env mode with their name; others in plain mode", () => {
		expect(initialKeyInputMode(envRow)).toBe("env");
		expect(initialKeyInputMode(plainRow)).toBe("plain");
		expect(initialKeyInputMode(null)).toBe("plain");
		expect(initialEnvName(envRow, "PRESET_KEY")).toBe("FOO_KEY");
		expect(initialEnvName(plainRow, "PRESET_KEY")).toBe("PRESET_KEY");
		expect(initialEnvName(null)).toBe("");
	});
});

describe("keyInputProblem / keyToSend", () => {
	it("env mode needs a valid name and optionally requires a secret", () => {
		expect(keyInputProblem({ mode: "env", envName: "", plainKey: "" })).toBe("envEmpty");
		expect(keyInputProblem({ mode: "env", envName: "my-key", plainKey: "" })).toBe("envInvalid");
		expect(keyInputProblem({ mode: "env", envName: "MY_KEY", plainKey: "" })).toBeNull();
		expect(keyInputProblem({ mode: "env", envName: "MY_KEY", plainKey: " ", requireEnvSecret: true })).toBe("envSecretRequired");
		expect(keyInputProblem({ mode: "env", envName: "MY_KEY", plainKey: "sk-1", requireEnvSecret: true })).toBeNull();
		expect(keyToSend({ mode: "env", envName: " MY_KEY ", plainKey: "sk-x" })).toBe("MY_KEY");
		expect(envSecretToSend({ mode: "env", plainKey: " sk-x " })).toBe("sk-x");
		expect(envSecretToSend({ mode: "env", plainKey: "   " })).toBeNull();
	});
	it("plain mode blocks name-like keys, keeps a blank key unless one is required", () => {
		expect(keyInputProblem({ mode: "plain", envName: "", plainKey: "OPENAI_API_KEY" })).toBe("plainLooksLikeName");
		expect(keyInputProblem({ mode: "plain", envName: "", plainKey: "sk-abc123" })).toBeNull();
		expect(keyInputProblem({ mode: "plain", envName: "", plainKey: "" })).toBeNull();
		expect(keyInputProblem({ mode: "plain", envName: "", plainKey: " ", requirePlainKey: true })).toBe("plainRequired");
		expect(keyToSend({ mode: "plain", envName: "X", plainKey: "  " })).toBeNull();
		expect(keyToSend({ mode: "plain", envName: "X", plainKey: " sk-1 " })).toBe("sk-1");
		expect(envSecretToSend({ mode: "plain", plainKey: "sk-1" })).toBeNull();
	});
});
