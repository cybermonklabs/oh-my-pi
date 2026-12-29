import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Answer } from "@oh-my-pi/pi-ai";
import { COUPLED_AT, planFromAnswers, segmentRequest } from "@oh-my-pi/pi-coding-agent/auto-parallel/planner";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AutoParallelCoordinator } from "@oh-my-pi/pi-coding-agent/session/auto-parallel";
import { cfgTaskAutoParallel } from "@oh-my-pi/pi-coding-agent/task/settings";

type Role = "context" | "task" | "wrapup";

const role = (choice: Role): Answer => ({
	type: "choice",
	choice,
	probabilities: { context: 0, task: 0, wrapup: 0, [choice]: 1 },
	confidence: 1,
});

/** Answers for `roles`, every pair at `base` P(coupled) except the 1-based `pairs` overrides (`"1_3": 0.9`). */
function answers(roles: Role[], pairs: Record<string, number> = {}, base = 0.05) {
	const out: Record<string, Answer> = {};
	for (let a = 1; a <= roles.length; a++) {
		out[`role_${a}`] = role(roles[a - 1]);
		for (let b = a + 1; b <= roles.length; b++)
			out[`coupled_${a}_${b}`] = { type: "noul", noul: pairs[`${a}_${b}`] ?? base };
	}
	return out;
}

describe("segmentRequest", () => {
	it("keeps leads separate and folds continuation lines, nested items and fences into their task", () => {
		const request = [
			"Build widgets:",
			"1. editor mode",
			"   include controls",
			"   - cap results at 50",
			"```ts",
			"- not an item",
			"```",
			"2. default widgets",
		].join("\n");
		expect(segmentRequest(request)).toEqual([
			"Build widgets:",
			"editor mode\ninclude controls\n- cap results at 50\n```ts\n- not an item\n```",
			"default widgets",
		]);
	});
});

describe("planFromAnswers", () => {
	const items = ["lead-in", "a", "b", "c", "run the tests"];

	it("joins task items transitively and keeps context and wrap-up out of every subtask", () => {
		// a–b and b–c coupled: one subtask, though a–c alone is not; context/wrap-up pairs are ignored.
		const plan = planFromAnswers(
			items,
			answers(["context", "task", "task", "task", "wrapup"], { "2_3": 0.9, "3_4": 0.9, "1_2": 0.99, "4_5": 0.99 }),
		);
		expect(plan).toEqual({ items, context: [0], wrapup: [4], subtasks: [[1, 2, 3]] });
	});

	it("splits at the coupling threshold, not below it", () => {
		const roles: Role[] = ["task", "task", "task"];
		expect(planFromAnswers(["a", "b", "c"], answers(roles, { "1_2": COUPLED_AT })).subtasks).toEqual([[0, 1], [2]]);
		expect(planFromAnswers(["a", "b", "c"], answers(roles, { "1_2": COUPLED_AT - 0.01 })).subtasks).toEqual([
			[0],
			[1],
			[2],
		]);
	});

	it("rejects a missing or out-of-range answer instead of splitting on it", () => {
		const missing = answers(["task", "task"]);
		delete missing.coupled_1_2;
		expect(() => planFromAnswers(["a", "b"], missing)).toThrow("coupled_1_2");
		expect(() => planFromAnswers(["a", "b"], answers(["task", "task"], { "1_2": 1.5 }))).toThrow("coupled_1_2");
	});
});

describe("auto-parallel input-owned preparation", () => {
	const plan = { items: ["first task", "second task"], context: [], wrapup: [], subtasks: [[0], [1]] };
	function fixture(mode: "on" | "suggest" = "suggest") {
		const settings = Settings.isolated({ "task.autoParallel": mode });
		const notices: string[] = [];
		let enabled = true;
		let planning = false;
		const task: AgentTool = {
			name: "task",
			label: "Task",
			description: "Delegate a task",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "done" }] }),
		};
		const registry = new Map([["task", task]]);
		const coordinator = new AutoParallelCoordinator({
			settings,
			planModeEnabled: () => planning,
			getEnabledToolNames: () => (enabled ? ["task"] : []),
			toolRegistry: () => registry,
			emitNotice: (_level, text) => {
				notices.push(text);
			},
			planParallel: async () => plan,
		});
		return {
			settings,
			notices,
			coordinator,
			setEnabled: (value: boolean) => {
				enabled = value;
			},
			setPlanning: (value: boolean) => {
				planning = value;
			},
			setWireName: (name: string) => {
				registry.set("task", { ...task, customWireName: name });
			},
		};
	}

	it("publishes only the accepted suggestion, exactly once", () => {
		const { coordinator, notices } = fixture();
		const withdrawn = coordinator.prepare(plan);
		const accepted = coordinator.prepare(plan);
		expect(withdrawn?.message).toBeUndefined();
		expect(accepted).toBeDefined();
		expect(notices).toEqual([]);
		accepted!.commit();
		accepted!.commit();
		expect(notices).toEqual(["Auto-parallel: 2 subtasks: first task | second task"]);
	});

	it.each(["mode", "plan mode", "task removal", "wire name"] as const)(
		"invalidates an unaccepted hint after a change to %s",
		change => {
			const f = fixture("on");
			const prepared = f.coordinator.prepare(plan);
			expect(prepared?.isCurrent()).toBe(true);
			if (change === "mode") cfgTaskAutoParallel.override(f.settings, "suggest");
			else if (change === "plan mode") f.setPlanning(true);
			else if (change === "task removal") f.setEnabled(false);
			else f.setWireName("delegate_task");
			expect(prepared?.isCurrent()).toBe(false);
			prepared!.commit();
			expect(f.notices).toEqual([]);
			const rebuilt = f.coordinator.prepare(plan);
			expect(rebuilt?.isCurrent()).toBe(true);
			rebuilt!.commit();
			if (change === "mode") expect(f.notices).toEqual(["Auto-parallel: 2 subtasks: first task | second task"]);
			else expect(f.notices).toEqual([]);
			if (change === "wire name")
				expect(rebuilt?.message).toMatchObject({
					content: expect.stringContaining("delegate_task"),
				});
			else expect(rebuilt?.message).toBeUndefined();
		},
	);

	it("keeps the ordinary one-step suggestion and no-split behavior", () => {
		const f = fixture("on");
		const single = { ...plan, subtasks: [[0, 1]] };
		expect(f.coordinator.apply(single)).toBeUndefined();
		expect(f.notices).toEqual([]);
		cfgTaskAutoParallel.override(f.settings, "suggest");
		expect(f.coordinator.apply(single)).toBeUndefined();
		expect(f.notices).toEqual(["Auto-parallel: no split"]);
	});
});
