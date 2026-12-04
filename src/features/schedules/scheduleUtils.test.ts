import { describe, expect, it } from "vitest";
import type { AttachedIdeaItem, Schedule } from "../../lib/contracts";
import {
	buildDraft,
	cadenceToModel,
	dateValueToEndOfDay,
	defaultForm,
	deriveName,
	draftFromSchedule,
	formFromSchedule,
	formFromTemplate,
	isRecentRun,
	lifecycleOf,
	presetOfForm,
	renameDraft,
	toLocalInputValue,
	validateForm,
} from "./scheduleUtils";

function futureLocalInput(hoursAhead = 2): string {
	return toLocalInputValue(
		new Date(Date.now() + hoursAhead * 3600_000).toISOString(),
	);
}

describe("lifecycleOf", () => {
	it("derives from enabled when lifecycle is missing", () => {
		expect(lifecycleOf({ enabled: true })).toBe("active");
		expect(lifecycleOf({ enabled: false })).toBe("paused");
	});
	it("prefers the backend lifecycle when present", () => {
		expect(lifecycleOf({ enabled: false, lifecycle: "completed" })).toBe(
			"completed",
		);
		expect(lifecycleOf({ enabled: true, lifecycle: "paused" })).toBe("paused");
	});
});

describe("cadenceToModel", () => {
	it("maps each cadence kind onto the 每 N unit model", () => {
		expect(cadenceToModel({ kind: "interval", minutes: 45 })).toEqual({
			every: 45,
			unit: "minute",
		});
		expect(cadenceToModel({ kind: "interval", minutes: 120 })).toEqual({
			every: 2,
			unit: "hour",
		});
		expect(cadenceToModel({ kind: "daily", time: "09:00" })).toEqual({
			every: 1,
			unit: "day",
		});
		expect(
			cadenceToModel({ kind: "daily", time: "09:00", every: 3 }),
		).toEqual({ every: 3, unit: "day" });
		expect(
			cadenceToModel({
				kind: "daily",
				time: "09:00",
				weekdays: [1, 3],
				every: 2,
			}),
		).toEqual({ every: 2, unit: "week" });
		expect(
			cadenceToModel({ kind: "monthly", day: 15, time: "09:00", every: 2 }),
		).toEqual({ every: 2, unit: "month" });
	});
});

describe("presetOfForm", () => {
	const base = { repeat: "recur" as const, weekdays: [5] };

	it("detects each named preset", () => {
		expect(presetOfForm({ ...base, every: 1, unit: "hour" })).toBe("hourly");
		expect(presetOfForm({ ...base, every: 1, unit: "day" })).toBe("daily");
		expect(
			presetOfForm({ ...base, every: 1, unit: "week", weekdays: [1, 2, 3, 4, 5] }),
		).toBe("weekdays");
		expect(
			presetOfForm({ ...base, every: 1, unit: "week", weekdays: [1, 3] }),
		).toBe("weekly");
		expect(presetOfForm({ ...base, every: 1, unit: "month" })).toBe("monthly");
	});

	it("returns custom for every>1, minute unit, and once", () => {
		expect(presetOfForm({ ...base, every: 2, unit: "hour" })).toBe("custom");
		expect(presetOfForm({ ...base, every: 30, unit: "minute" })).toBe(
			"custom",
		);
		expect(presetOfForm({ ...base, every: 1, unit: "day" })).toBe("daily");
		expect(
			presetOfForm({ ...base, repeat: "once", every: 1, unit: "day" }),
		).toBe("once");
	});
});

describe("validateForm", () => {
	const base = defaultForm("/tmp/proj");
	base.prompt = "do something";
	base.hasSchedule = true;

	it("builds a daily cadence", () => {
		const { cadence, errors } = validateForm(base);
		expect(errors).toEqual({});
		expect(cadence).toEqual({ kind: "daily", time: "09:00", weekdays: [] });
	});

	it("rejects a past or empty once time with the backend message", () => {
		const empty = validateForm({ ...base, repeat: "once", onceAt: "" });
		expect(empty.errors.cadence).toBe("请选择未来的时间");

		const past = validateForm({
			...base,
			repeat: "once",
			onceAt: "2020-01-01T09:00",
		});
		expect(past.errors.cadence).toBe("请选择未来的时间");

		const ok = validateForm({
			...base,
			repeat: "once",
			onceAt: futureLocalInput(),
		});
		expect(ok.cadence?.kind).toBe("once");
		expect(ok.errors.cadence).toBeUndefined();
	});

	it("requires a schedule to be picked on fresh forms", () => {
		const f = defaultForm("/tmp/proj");
		f.prompt = "do something";
		expect(f.hasSchedule).toBe(false);
		const { cadence, errors } = validateForm(f);
		expect(cadence).toBeNull();
		expect(errors.cadence).toBe("请添加计划");
	});

	it("ignores a stray end date while the schedule is still empty", () => {
		const f = {
			...defaultForm("/tmp/proj"),
			prompt: "x",
			endMode: "date" as const,
			endDate: "2020-01-01",
		};
		const { endAt, errors } = validateForm(f);
		expect(errors.cadence).toBe("请添加计划");
		expect(errors.endAt).toBeUndefined();
		expect(endAt).toBeNull();
	});

	it("lets an unchanged past once time pass when editing", () => {
		const { errors, cadence } = validateForm(
			{ ...base, repeat: "once", onceAt: "2020-01-01T09:00" },
			{ onceAtUnchanged: true },
		);
		expect(errors.cadence).toBeUndefined();
		expect(cadence?.kind).toBe("once");
	});

	it("validates week unit needs at least one day", () => {
		const { errors } = validateForm({
			...base,
			unit: "week",
			weekdays: [],
		});
		expect(errors.cadence).toBe("请至少选择一天");
	});

	it("maps every-2-days to daily every=2", () => {
		const { cadence } = validateForm({ ...base, every: 2, unit: "day" });
		expect(cadence).toEqual({
			kind: "daily",
			time: "09:00",
			weekdays: [],
			every: 2,
		});
	});

	it("maps every-3-weeks to daily weekdays every=3", () => {
		const { cadence } = validateForm({
			...base,
			every: 3,
			unit: "week",
			weekdays: [1, 3],
		});
		expect(cadence).toEqual({
			kind: "daily",
			time: "09:00",
			weekdays: [1, 3],
			every: 3,
		});
	});

	it("accepts intervals from one minute and rejects shorter intervals", () => {
		const bad = validateForm({ ...base, every: 0, unit: "minute" });
		expect(bad.errors.cadence).toBe("间隔至少 1 分钟");
		for (const minutes of [1, 4, 5]) {
			const ok = validateForm({ ...base, every: minutes, unit: "minute" });
			expect(ok.cadence).toEqual({ kind: "interval", minutes });
		}
	});

	it("maps every-2-hours to interval minutes", () => {
		const { cadence } = validateForm({ ...base, every: 2, unit: "hour" });
		expect(cadence).toEqual({ kind: "interval", minutes: 120 });
	});

	it("rejects non-positive N for other units", () => {
		const bad = validateForm({ ...base, every: 0, unit: "day" });
		expect(bad.errors.cadence).toBe("间隔需为不小于 1 的整数");
	});

	it("builds monthly cadence with every=3", () => {
		const { cadence } = validateForm({
			...base,
			every: 3,
			unit: "month",
			monthDay: 31,
			time: "08:30",
		});
		expect(cadence).toEqual({
			kind: "monthly",
			day: 31,
			time: "08:30",
			every: 3,
		});
	});

	it("validates end date must be in the future", () => {
		const past = validateForm({
			...base,
			endMode: "date",
			endDate: "2020-01-01",
		});
		expect(past.errors.endAt).toBe("结束时间需晚于现在");

		const future = validateForm({
			...base,
			endMode: "date",
			endDate: "2999-12-31",
		});
		expect(future.errors.endAt).toBeUndefined();
		expect(future.endAt).not.toBeNull();
	});

	it("maps 重复 N 次后 to maxRuns", () => {
		const { maxRuns, errors } = validateForm({
			...base,
			endMode: "count",
			endRuns: 10,
		});
		expect(errors.maxRuns).toBeUndefined();
		expect(maxRuns).toBe(10);

		const bad = validateForm({ ...base, endMode: "count", endRuns: 0 });
		expect(bad.errors.maxRuns).toBe("次数需为不小于 1 的整数");
		expect(bad.maxRuns).toBeNull();
	});

	it("ignores end conditions for once cadences", () => {
		const { endAt, maxRuns, errors } = validateForm({
			...base,
			repeat: "once",
			onceAt: futureLocalInput(),
			endMode: "date",
			endDate: "2020-01-01",
		});
		expect(errors.endAt).toBeUndefined();
		expect(errors.maxRuns).toBeUndefined();
		expect(endAt).toBeNull();
		expect(maxRuns).toBeNull();
	});

	it("requires prompt or attachedIdeas for always, and cwd", () => {
		const { errors } = validateForm({ ...base, prompt: "  ", cwd: "" });
		expect(errors.prompt).toBe("请填写自动化指令或附加待处理事项");
		expect(errors.cwd).toBe("请选择项目目录");

		const attachedOnly = validateForm({
			...base,
			prompt: "",
			attachedIdeas: [
				{ id: "idea-1", kind: "bug", text: "修复导出乱码", images: [] },
			],
		});
		expect(attachedOnly.errors).toEqual({});
	});

	it("allows empty prompt for on_signal when probe is set, and never requires only probe", () => {
		const sigEmpty = validateForm({
			...base,
			agentTrigger: "on_signal",
			probeCommand: "",
			prompt: "",
		});
		expect(sigEmpty.errors.probe).toBe("请填写本地脚本或命令");
		expect(sigEmpty.errors.prompt).toBeUndefined();

		const sigProbeOnlyOk = validateForm({
			...base,
			agentTrigger: "on_signal",
			probeCommand: "git status --porcelain",
			prompt: "",
		});
		expect(sigProbeOnlyOk.errors).toEqual({});

		const scriptOnlyOk = validateForm({
			...base,
			agentTrigger: "never",
			probeCommand: "echo ok",
			prompt: "",
		});
		expect(scriptOnlyOk.errors).toEqual({});
	});
});

describe("deriveName", () => {
	it("uses the first line, clipped", () => {
		expect(deriveName("总结昨天的提交\n更多细节")).toBe("总结昨天的提交");
		const long = "a".repeat(40);
		expect(deriveName(long)).toBe(`${"a".repeat(24)}…`);
	});
	it("falls back to first attached idea, then probe description, then the default name", () => {
		const attached: AttachedIdeaItem[] = [
			{ id: "i1", kind: "idea", text: "🖼️ #1 检查夜间构建失败原因\n更多细节", images: ["/a.png"] },
		];
		expect(deriveName("   ", "检查错误日志", attached)).toBe("检查夜间构建失败原因");
		expect(deriveName("   ", "检查错误日志", [])).toBe("检查错误日志");
		expect(deriveName("   ", "检查错误日志")).toBe("检查错误日志");
		expect(deriveName("   ")).toBe("未命名自动化");
	});
});

describe("buildDraft", () => {
	const form = {
		...defaultForm("/tmp/x"),
		prompt: "run tests",
		modelSel: "openai/gpt-5:high",
	};
	it("splits the model selector into model + thinking", () => {
		const d = buildDraft(
			form,
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.model).toBe("openai/gpt-5");
		expect(d.thinking).toBe("high");
		expect(d.name).toBe("run tests");
	});
	it("passes null model for the default while preserving explicit thinking", () => {
		const d = buildDraft(
			{ ...form, modelSel: "" },
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.model).toBeNull();
		expect(d.thinking).toBeNull();

		const dThinking = buildDraft(
			{ ...form, modelSel: ":high" },
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(dThinking.model).toBeNull();
		expect(dThinking.thinking).toBe("high");
		expect(
			formFromTemplate(
				{ model: null, thinking: "high", prompt: "x", cwd: "/tmp/p" },
				"/tmp/p",
			).modelSel,
		).toBe(":high");
	});
	it("clears endAt and maxRuns for once cadences", () => {
		const d = buildDraft(
			form,
			{ kind: "once", at: new Date(Date.now() + 3600_000).toISOString() },
			"2999-01-01T00:00:00.000Z",
			10,
		);
		expect(d.endAt).toBeNull();
		expect(d.maxRuns).toBeNull();
	});
	it("passes through maxRuns for recurring cadences", () => {
		const d = buildDraft(
			form,
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
			10,
		);
		expect(d.maxRuns).toBe(10);
	});
	it("passes through notify and newChatEachRun", () => {
		const d = buildDraft(
			{ ...form, notify: "important", newChatEachRun: false },
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.notify).toBe("important");
		expect(d.newChatEachRun).toBe(false);
	});
	it("carries probe fields and agentTrigger", () => {
		const d = buildDraft(
			{
				...form,
				prompt: "",
				probeCommand: "npm test",
				probeDescription: "跑单测",
				agentTrigger: "never",
			},
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.name).toBe("跑单测");
		expect(d.probeCommand).toBe("npm test");
		expect(d.probeDescription).toBe("跑单测");
		expect(d.agentTrigger).toBe("never");
	});
	it("clears probeCommand and probeDescription when agentTrigger is always", () => {
		const d = buildDraft(
			{
				...form,
				probeCommand: "git status --porcelain",
				probeDescription: "检查工作区",
				agentTrigger: "always",
			},
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.probeCommand).toBeNull();
		expect(d.probeDescription).toBeNull();
		expect(d.agentTrigger).toBe("always");
	});
	it("forces runMode to local when agentTrigger is never", () => {
		const d = buildDraft(
			{
				...form,
				prompt: "",
				runMode: "worktree",
				probeCommand: "npm test",
				agentTrigger: "never",
			},
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.runMode).toBe("local");
		expect(d.agentTrigger).toBe("never");
	});
	it("emits empty prompt with attachedIdeas and derives name from the first attached idea", () => {
		const attachedIdeas: AttachedIdeaItem[] = [
			{ id: "idea-1", kind: "bug", text: "修复构建脚本超时", images: ["/shot.png"] },
		];
		const d = buildDraft(
			{
				...form,
				name: "",
				prompt: "   ",
				agentTrigger: "always",
				attachedIdeas,
			},
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.prompt).toBe("");
		expect(d.attachedIdeas).toEqual(attachedIdeas);
		expect(d.name).toBe("修复构建脚本超时");
	});
	it("allows on_signal draft with probe command and empty prompt", () => {
		const d = buildDraft(
			{
				...form,
				name: "",
				prompt: "",
				probeCommand: "git diff --stat",
				probeDescription: "检查代码改动",
				agentTrigger: "on_signal",
				attachedIdeas: [],
			},
			{ kind: "daily", time: "09:00", weekdays: [] },
			null,
		);
		expect(d.prompt).toBe("");
		expect(d.probeCommand).toBe("git diff --stat");
		expect(d.name).toBe("检查代码改动");
		expect(d.attachedIdeas).toEqual([]);
	});
});

describe("formFromSchedule", () => {
	const sched = {
		id: "s1",
		name: "n",
		prompt: "p",
		cwd: "/x",
		mode: "code",
		runMode: "worktree",
		cadence: { kind: "monthly", day: 15, time: "10:30" },
		model: "openai/gpt-5",
		thinking: "high",
		approvalMode: "yolo",
		enabled: true,
		nextRunAt: null,
		lastRunAt: null,
		lastRunStatus: null,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		endAt: "2999-10-31T23:59:00Z",
		maxRuns: null,
		runsDone: 0,
		lifecycle: "active",
		notify: "none",
		newChatEachRun: false,
	} satisfies Schedule;

	it("does not propagate legacy per-task policies through edit, copy, rename or templates", () => {
		const schedule = { ...sched, overlapPolicy: "parallel" };
		const form = formFromSchedule(schedule);
		expect(defaultForm("/x")).not.toHaveProperty("overlapPolicy");
		expect(form).not.toHaveProperty("overlapPolicy");
		expect(buildDraft(form, sched.cadence, null)).not.toHaveProperty("overlapPolicy");
		expect(draftFromSchedule(schedule)).not.toHaveProperty("overlapPolicy");
		expect(renameDraft(schedule, "renamed")).not.toHaveProperty("overlapPolicy");
		expect(formFromTemplate(schedule, "/x")).not.toHaveProperty("overlapPolicy");
	});

	it("round-trips monthly + end date", () => {
		const f = formFromSchedule(sched);
		expect(f.repeat).toBe("recur");
		expect(f.unit).toBe("month");
		expect(f.every).toBe(1);
		expect(f.monthDay).toBe(15);
		expect(f.time).toBe("10:30");
		expect(f.endMode).toBe("date");
		expect(f.endDate).toBe(toLocalInputValue(sched.endAt).slice(0, 10));
		expect(f.modelSel).toBe("openai/gpt-5:high");
	});

	it("round-trips every-N and maxRuns through validateForm", () => {
		const f = formFromSchedule({
			...sched,
			cadence: { kind: "daily", time: "08:00", weekdays: [1, 3], every: 2 },
			endAt: null,
			maxRuns: 10,
		});
		expect(f.unit).toBe("week");
		expect(f.every).toBe(2);
		expect(f.weekdays).toEqual([1, 3]);
		expect(f.endMode).toBe("count");
		expect(f.endRuns).toBe(10);

		const { cadence, maxRuns, errors } = validateForm(f);
		expect(errors).toEqual({});
		expect(cadence).toEqual({
			kind: "daily",
			time: "08:00",
			weekdays: [1, 3],
			every: 2,
		});
		expect(maxRuns).toBe(10);
	});

	it("carries notify/newChatEachRun and marks the schedule set", () => {
		const f = formFromSchedule(sched);
		expect(f.hasSchedule).toBe(true);
		expect(f.notify).toBe("none");
		expect(f.newChatEachRun).toBe(false);
	});

	it("renameDraft updates the same schedule, changing only its name", () => {
		const paused = { ...sched, enabled: false };
		const d = renameDraft(paused, "AOCI 维护");
		expect(d.id).toBe("s1");
		expect(d.name).toBe("AOCI 维护");
		// A paused task must not be re-enabled by a rename.
		expect(d.enabled).toBe(false);
		expect(d.cadence).toEqual(sched.cadence);
		expect(d.endAt).toBe(sched.endAt);
		expect(d.prompt).toBe("p");
	});
	it("round-trips attachedIdeas through formFromSchedule and draftFromSchedule, while formFromTemplate starts empty", () => {
		const attachedIdeas: AttachedIdeaItem[] = [
			{ id: "i-1", kind: "idea", text: "补齐边界单测", images: ["/img.png"] },
		];
		const withIdeas: Schedule = { ...sched, attachedIdeas };
		const form = formFromSchedule(withIdeas);
		expect(form.attachedIdeas).toEqual(attachedIdeas);
		expect(draftFromSchedule(withIdeas).attachedIdeas).toEqual(attachedIdeas);
		expect(renameDraft(withIdeas, "新名称").attachedIdeas).toEqual(attachedIdeas);
		expect(formFromTemplate(withIdeas, "/x").attachedIdeas).toEqual([]);
		const withPreset: Schedule = { ...withIdeas, ideasDispatchPresetId: "execute" };
		const presetForm = formFromSchedule(withPreset);
		expect(presetForm.ideasDispatchPresetId).toBe("execute");
		expect(buildDraft(presetForm, withPreset.cadence, null, undefined, withPreset.id).ideasDispatchPresetId).toBe("execute");
		expect(draftFromSchedule(withPreset).ideasDispatchPresetId).toBe("execute");
		expect(formFromTemplate(withPreset, "/x").ideasDispatchPresetId).toBe("execute");
	});
});

describe("isRecentRun", () => {
	const run = {
		id: "r1",
		scheduleId: "s1",
		sessionId: null,
		status: "ok",
		startedAt: new Date(Date.now() - 1000).toISOString(),
		finishedAt: new Date().toISOString(),
		summary: null,
	} as const;

	it("is recent within 24h after finishing", () => {
		expect(isRecentRun(run)).toBe(true);
		expect(
			isRecentRun({ ...run, status: "error" as const }),
		).toBe(true);
	});
	it("is not recent for running/skipped, old runs, or probe_quiet runs", () => {
		expect(isRecentRun({ ...run, status: "running" as const })).toBe(false);
		expect(isRecentRun({ ...run, phase: "probe_quiet" as const })).toBe(false);
		expect(
			isRecentRun({
				...run,
				finishedAt: new Date(Date.now() - 25 * 3600_000).toISOString(),
			}),
		).toBe(false);
		expect(isRecentRun(null)).toBe(false);
	});
});

describe("dateValueToEndOfDay", () => {
	it("parses YYYY-MM-DD to local end of day", () => {
		const d = dateValueToEndOfDay("2026-10-31");
		expect(d?.getHours()).toBe(23);
		expect(d?.getMinutes()).toBe(59);
		expect(dateValueToEndOfDay("bogus")).toBeNull();
	});
});
