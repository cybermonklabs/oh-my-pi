/**
 * The TTSR tool inspector caches one inspection per tool call, keyed by the call's arguments object, so the deltas of
 * a streaming call reuse it. The session keeps every message, and with it every arguments object, for its life: an
 * inspection the inspector still holds when its turn ends stays as long, with what it cached (the tool's matcher
 * entries, which hold reconstructed file text for an edit). The built-in edit tool also memoizes its native inspection
 * per args object. Each row runs judged turns of one `edit` call, keeps every message as a session does, and counts
 * the inspections still held through the matcher entries each one caches: the tool returns a new entries array per
 * call, and the row keeps a WeakRef to each.
 */
import { describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { Agent, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Judge, JudgmentRequest, NoulAnswer } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { collectGarbage } from "./helpers/heap-snapshot";
import { fileToolSession } from "./helpers/Ucodingagen24";

const TURNS = 200;
const HAS_TODO = "Does the text leave a TODO for later?";

/** Judge answering every question with a yes-probability of 0. */
const judge = {
	label: "fake",
	judge: async (request: JudgmentRequest) => {
		const answers: Record<string, NoulAnswer> = {};
		for (const id in request.questions) answers[id] = { type: "noul", noul: 0 };
		return { api: "fake", provider: "fake", model: "fake", answers, usage: {} };
	},
} as unknown as Judge;

/** `stub`: a tool whose entries only the inspector holds; `builtin`: the edit tool, which memoizes its inspection. */
type EditKind = "stub" | "builtin";

function editTool(kind: EditKind, entries: WeakRef<object>[]): AgentTool {
	if (kind === "builtin") {
		const builtin = new EditTool(fileToolSession(os.tmpdir(), Settings.isolated({})), "patch");
		return {
			name: "edit",
			matcherEntries: (args: unknown) => {
				const made = builtin.matcherEntries(args);
				if (made) entries.push(new WeakRef(made));
				return made;
			},
		} as unknown as AgentTool;
	}
	return {
		name: "edit",
		// A new array per call, as an edit tool's reconstruction makes one.
		matcherEntries: (args: Record<string, unknown>) => {
			const made = [{ path: String(args.path), digest: `${String(args.path)}: the edited text` }];
			entries.push(new WeakRef(made));
			return made;
		},
	} as unknown as AgentTool;
}

function setup(kind: EditKind) {
	const entries: WeakRef<object>[] = [];
	const edit = editTool(kind, entries);
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 0,
	});
	const rule: Rule = {
		name: "no-todo",
		path: "/rules/no-todo.md",
		content: "no-todo guidance",
		question: HAS_TODO,
		scope: ["tool:edit"],
		_source: { provider: "test", providerName: "test", path: "/rules/no-todo.md", level: "project" },
	};
	expect(manager.addRule(rule)).toBe(true);
	const host = {
		agent: { state: { messages: [], tools: [edit] }, abort: vi.fn() } as unknown as Agent,
		sessionManager: { getCwd: () => "/work", appendTtsrInjection: vi.fn() } as unknown as SessionManager,
		settings: {} as Settings,
		emitSessionEvent: async () => {},
		schedulePostPromptTask: vi.fn(),
		scheduleAgentContinue: vi.fn(),
		promptGeneration: () => 0,
		ruleJudge: () => judge,
		deliverRuleWarning: async () => {},
		sessionGeneration: () => 0,
		persistAppendedMessage: vi.fn(),
		messagesStored: vi.fn(async () => {}),
		recordDroppedTurn: vi.fn(),
	} satisfies TtsrCoordinatorHost;
	return { coordinator: new TtsrCoordinator(host, manager), entries };
}

/** Runs judged turns of one `edit` call each, keeping every message; ends each turn when `endTurns`. */
async function runTurns(endTurns: boolean, kind: EditKind = "stub") {
	const { coordinator, entries } = setup(kind);
	const kept: AssistantMessage[] = [];
	for (let index = 0; index < TURNS; index++) {
		const path = `src/file-${index}.ts`;
		const args = { path, edits: [{ op: "update", diff: `@@\n-old\n+edited ${index}` }] };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: `call-${index}`, name: "edit", arguments: args }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		kept.push(message);
		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		coordinator.onAssistantMessageEnd(message);
		await coordinator.settleJudgments();
		if (endTurns) coordinator.onTurnEnd();
	}
	// Each collection from a fresh macrotask turn: a WeakRef made in this job keeps its target alive until the job ends.
	await collectGarbage();
	const held = entries.filter(ref => ref.deref() !== undefined).length;
	// Every message and the coordinator stay reachable through the count, as a session holds them.
	expect(kept).toHaveLength(TURNS);
	expect(coordinator.manager).toBeDefined();
	return { made: entries.length, held };
}

describe("TTSR tool inspections", () => {
	// Control: the counter sees an inspection the inspector holds. A turn that has not ended keeps its calls'
	// inspections, which its later deltas and checks reuse.
	it("are held while their turn runs", async () => {
		const { made, held } = await runTurns(false);
		expect(made).toBe(TURNS);
		expect(held).toBe(TURNS);
	});

	it("are let go when their turn ends, though the session keeps the calls' arguments", async () => {
		const { made, held } = await runTurns(true);
		expect(made).toBe(TURNS);
		expect(held, `inspections held after ${TURNS} ended turns`).toBeLessThan(TURNS / 4);
	});

	it("of the built-in edit tool are held while their turn runs", async () => {
		const { made, held } = await runTurns(false, "builtin");
		expect(made).toBe(TURNS);
		expect(held).toBe(TURNS);
	});

	it("of the built-in edit tool are let go when their turn ends, though it memoizes them", async () => {
		const { made, held } = await runTurns(true, "builtin");
		expect(made).toBe(TURNS);
		expect(held, `edit inspections held after ${TURNS} ended turns`).toBeLessThan(TURNS / 4);
	});
});
