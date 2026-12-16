import { describe, expect, it } from "vitest";
import { configuredFallbackChain, withFallbackChain } from "../../lib/fallbackChains";
import {
	BUILTIN_ROLES,
	buildWildcard,
	classifyChainEntry,
	classifyChainKey,
	customRoles,
	formatChainEntry,
	parseChain,
	parseWildcard,
	roleValue,
	ruleKeys,
	splitChainEntry,
	splitRoleValue,
	validateChainEntry,
	validateChainKey,
} from "./modelRoles";

describe("BUILTIN_ROLES", () => {
	it("covers all documented chat and model-kind roles", () => {
		const chat = BUILTIN_ROLES.filter((r) => r.kind === "chat").map((r) => r.id);
		const modelKind = BUILTIN_ROLES.filter((r) => r.kind === "modelKind").map(
			(r) => r.id,
		);
		expect(chat).toEqual([
			"default",
			"smol",
			"slow",
			"vision",
			"plan",
			"commit",
			"tiny",
			"memory",
			"task",
			"advisor",
			"widget",
		]);
		expect(modelKind).toEqual([
			"image",
			"web",
			"speech",
			"dictation",
			"judge",
		]);
	});
});

describe("splitRoleValue", () => {
	it("splits a selector with a thinking suffix", () => {
		expect(splitRoleValue("anthropic/claude-opus-4-5:high")).toEqual({
			selector: "anthropic/claude-opus-4-5",
			thinkingSuffix: "high",
		});
		expect(splitRoleValue("devin/swe-2:xhigh")).toEqual({
			selector: "devin/swe-2",
			thinkingSuffix: "xhigh",
		});
	});

	it("splits the bare-level and :auto suffixes", () => {
		expect(splitRoleValue("openai/gpt-5.6:max")).toEqual({
			selector: "openai/gpt-5.6",
			thinkingSuffix: "max",
		});
		expect(splitRoleValue("agnes-free/agnes-2.5-flash:auto")).toEqual({
			selector: "agnes-free/agnes-2.5-flash",
			thinkingSuffix: "auto",
		});
	});

	it("splits the :off and :inherit suffixes", () => {
		expect(splitRoleValue("agnes-free/agnes-3.0-flash:off")).toEqual({
			selector: "agnes-free/agnes-3.0-flash",
			thinkingSuffix: "off",
		});
		expect(splitRoleValue("openai/gpt-5:inherit")).toEqual({
			selector: "openai/gpt-5",
			thinkingSuffix: "inherit",
		});
	});

	it("returns the whole string as selector when there is no suffix", () => {
		expect(splitRoleValue("openai/gpt-4.1-mini")).toEqual({
			selector: "openai/gpt-4.1-mini",
			thinkingSuffix: null,
		});
		expect(splitRoleValue("web/duckduckgo")).toEqual({
			selector: "web/duckduckgo",
			thinkingSuffix: null,
		});
	});

	it("keeps non-level colons inside the selector", () => {
		expect(splitRoleValue("localhost:11434/llama3")).toEqual({
			selector: "localhost:11434/llama3",
			thinkingSuffix: null,
		});
		// "@smol" has no colon at all.
		expect(splitRoleValue("@smol")).toEqual({
			selector: "@smol",
			thinkingSuffix: null,
		});
	});

	it("treats an unknown trailing word as part of the selector", () => {
		expect(splitRoleValue("openai/gpt-4:turbo")).toEqual({
			selector: "openai/gpt-4:turbo",
			thinkingSuffix: null,
		});
	});
});

describe("customRoles", () => {
	it("returns role ids not in the builtin catalog", () => {
		expect(
			customRoles({
				default: "openai/gpt-4.1-mini",
				designer: "google/gemini-3.8-flash:high",
				reviewer: "openai/gpt-5.6",
			}),
		).toEqual(["designer", "reviewer"]);
	});

	it("returns [] for an empty or all-builtin record", () => {
		expect(customRoles({})).toEqual([]);
		expect(customRoles({ smol: "openai/x", judge: "typesafe/jev" })).toEqual(
			[],
		);
	});
});

describe("roleValue", () => {
	it("returns the trimmed selector or null when unset", () => {
		expect(roleValue({ smol: " openai/x " }, "smol")).toBe("openai/x");
		expect(roleValue({}, "smol")).toBeNull();
		expect(roleValue({ smol: 42 }, "smol")).toBeNull();
		expect(roleValue({ smol: "  " }, "smol")).toBeNull();
	});
});

describe("parseChain", () => {
	it("treats absent keys as unset", () => {
		expect(parseChain(undefined)).toEqual({ state: "unset", items: [] });
		expect(parseChain(null)).toEqual({ state: "unset", items: [] });
	});

	it("treats an explicit empty array as empty (no fallback)", () => {
		expect(parseChain([])).toEqual({ state: "empty", items: [] });
	});

	it("parses ordered selector lists including @role aliases", () => {
		expect(
			parseChain(["typesafe/jev-preview", "@tiny", "@smol", "@default"]),
		).toEqual({
			state: "list",
			items: ["typesafe/jev-preview", "@tiny", "@smol", "@default"],
		});
	});

	it("drops non-string entries and falls back to empty when nothing remains", () => {
		expect(parseChain(["openai/x", 3, null])).toEqual({
			state: "list",
			items: ["openai/x"],
		});
		expect(parseChain([3, null])).toEqual({ state: "empty", items: [] });
	});

	it("accepts a bare string as a one-item chain", () => {
		expect(parseChain("openai/x")).toEqual({
			state: "list",
			items: ["openai/x"],
		});
	});
});

describe("configured fallback chain", () => {
	it("keeps the global named chain ahead of the project default until an explicit project entry exists", () => {
		const global = { backend: ["global/astra:high"], default: ["global/default"] };
		const project = { default: ["project/default"] };
		const roles = ["backend", "frontend"];
		const snapshot = { global, project, roles };
		expect(configuredFallbackChain(snapshot, "backend", true)).toEqual({ scope: "global", key: "backend", items: global.backend });
		expect(configuredFallbackChain(snapshot, "frontend", true)).toEqual({ scope: "project", key: "default", items: project.default });
		const local = { ...snapshot, project: withFallbackChain(project, "backend", ["project/sol:high"]) };
		expect(configuredFallbackChain(local, "backend", true)).toEqual({ scope: "project", key: "backend", items: ["project/sol:high"] });
		const disabled = { ...local, project: withFallbackChain(local.project, "backend", []) };
		expect(configuredFallbackChain(disabled, "backend", true)).toEqual({ scope: "project", key: "backend", items: [] });
		expect(configuredFallbackChain({ ...disabled, project: withFallbackChain(disabled.project, "backend", null) }, "backend", true))
			.toEqual({ scope: "global", key: "backend", items: global.backend });
	});

	it("does not inherit the default for an unmatched provider rule or functional role", () => {
		const snapshot = { global: { default: ["global/backup"] }, project: {}, roles: ["web"] };
		expect(configuredFallbackChain(snapshot, "p/*", false)).toBeNull();
		expect(configuredFallbackChain(snapshot, "web", false)).toBeNull();
	});
});

describe("withFallbackChain key preservation", () => {
	it("keeps model/provider rule keys and their order on role writes", () => {
		const chains = {
			"openai/gpt-5": ["anthropic/x:high"],
			default: ["@smol"],
			"openrouter/google/*": [],
			"anthropic/*": ["openrouter/*"],
		};
		const next = withFallbackChain(chains, "default", ["@web"]);
		expect(Object.keys(next)).toEqual(["openai/gpt-5", "default", "openrouter/google/*", "anthropic/*"]);
		expect(next["openrouter/google/*"]).toEqual([]);
		expect(Object.keys(withFallbackChain(chains, "default", null))).toEqual([
			"openai/gpt-5",
			"openrouter/google/*",
			"anthropic/*",
		]);
	});
});

describe("splitChainEntry / formatChainEntry", () => {
	it("splits only real thinking levels", () => {
		expect(splitChainEntry("openai/gpt-5:high")).toEqual({ selector: "openai/gpt-5", level: "high" });
		expect(splitChainEntry("ollama/qwen:7b")).toEqual({ selector: "ollama/qwen:7b", level: null });
		expect(splitChainEntry("localhost:11434/x:max")).toEqual({ selector: "localhost:11434/x", level: "max" });
		expect(splitChainEntry("openai/x:auto")).toEqual({ selector: "openai/x:auto", level: null });
	});
	it("round-trips through formatChainEntry", () => {
		expect(formatChainEntry("openai/x", "low")).toBe("openai/x:low");
		expect(formatChainEntry(" openai/x ", null)).toBe("openai/x");
	});
});

describe("wildcards", () => {
	it("parses provider and prefixed wildcards", () => {
		expect(parseWildcard("My Provider/*")).toEqual({ provider: "My Provider", prefix: "" });
		expect(parseWildcard("My Provider/google/*")).toEqual({ provider: "My Provider", prefix: "google" });
		expect(parseWildcard("My Provider/a/b/*")).toEqual({ provider: "My Provider", prefix: "a/b" });
	});
	it("rejects malformed wildcards", () => {
		expect(parseWildcard("/*")).toBeNull();
		expect(parseWildcard("openai/gpt-*")).toBeNull();
		expect(parseWildcard("a/*/b/*")).toBeNull();
		expect(parseWildcard("openai")).toBeNull();
		expect(parseWildcard("a//*")).toBeNull();
	});
	it.each([" My Provider/*", "My Provider /*", "My\tProvider/*", "My\nProvider/*", "My\u00a0Provider/*", "My Provider/a b/*"])(
		"rejects whitespace outside the provider's internal ASCII spaces: %j",
		(selector) => expect(parseWildcard(selector)).toBeNull(),
	);
	it("builds wildcards and trims stray slashes/stars", () => {
		expect(buildWildcard("openai")).toBe("openai/*");
		expect(buildWildcard("openrouter", "google")).toBe("openrouter/google/*");
		expect(buildWildcard("openrouter", "/google/*")).toBe("openrouter/google/*");
		expect(buildWildcard(" openrouter ", "  ")).toBe("openrouter/*");
	});
});

describe("chain entry validation", () => {
	it("classifies entry kinds", () => {
		expect(classifyChainEntry("My Provider/gpt-5:high")).toBe("model");
		expect(classifyChainEntry("@smol")).toBe("role");
		expect(classifyChainEntry("My Provider/*")).toBe("wildcard");
		expect(classifyChainEntry("My Provider/google/*")).toBe("wildcard");
		expect(classifyChainEntry("gpt-5")).toBe("invalid");
		expect(classifyChainEntry("")).toBe("invalid");
	});
	it("flags bad shapes", () => {
		expect(validateChainEntry("openai/")).not.toBeNull();
		expect(validateChainEntry("/x")).not.toBeNull();
		expect(validateChainEntry("@")).not.toBeNull();
		expect(validateChainEntry("@a/b")).not.toBeNull();
		expect(validateChainEntry("My Provider/*:high")).not.toBeNull();
		expect(validateChainEntry("openai/gp*")).not.toBeNull();
		expect(validateChainEntry("ollama/qwen:7b")).toBeNull();
	});
});

describe("chain key validation", () => {
	it("classifies keys", () => {
		expect(classifyChainKey("default")).toBe("role");
		expect(classifyChainKey("My Provider/gpt-5")).toBe("model");
		expect(classifyChainKey("My Provider/*")).toBe("provider");
		expect(classifyChainKey("My Provider/google/*")).toBe("prefix");
		expect(classifyChainKey("a/gp*")).toBe("invalid");
		expect(classifyChainKey("agent:x")).toBe("invalid");
	});
	it("rejects empty and suffixed keys", () => {
		expect(validateChainKey("")).not.toBeNull();
		expect(validateChainKey("My Provider/x:high")).not.toBeNull();
		expect(validateChainKey("ollama/qwen:7b")).toBeNull();
	});
	it("ruleKeys picks only slash keys", () => {
		expect(ruleKeys({ smol: [], "a/b": [], "a/*": [] })).toEqual(["a/b", "a/*"]);
	});
});

describe("fallback selector whitespace", () => {
	it.each([
		" My Provider/x",
		"My Provider /x",
		"My Provider/ x",
		"My Provider/x ",
		"My Provider/a/b c",
		"My Provider/a b/*",
		"My\tProvider/x",
		"My\nProvider/x",
		"My\u00a0Provider/x",
	])("rejects invalid qualified entries and rule keys: %j", (selector) => {
		expect(validateChainEntry(selector)).not.toBeNull();
		expect(validateChainKey(selector)).not.toBeNull();
	});

	it("does not allow spaces in role aliases or role keys", () => {
		expect(validateChainEntry("@my role:high")).not.toBeNull();
		expect(validateChainKey("my role")).not.toBeNull();
	});
});
