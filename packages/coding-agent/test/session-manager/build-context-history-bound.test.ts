/**
 * Contract: `transcriptHistoryMessages` bounds a full display transcript to the newest stored
 * history before the collapsed transcript's start. The bounded transcript is a suffix of the full
 * one (messages and cache-miss markers alike), opens on a person's turn start, or from twice the
 * limit on also on an agent's custom message that stands between no call and its result, and always
 * holds the whole collapsed transcript. A `task` call it skips whose background job still runs is
 * drawn ahead of it, the call alone and its result; the window does not move back for the job.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	type BuildSessionContextOptions,
	buildSessionContext,
	type SessionContext,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import { emptyMirrorState, RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";

const T = "2025-01-01T00:00:00Z";
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A linear path; each entry's parent is the one before it. */
class PathBuilder {
	readonly entries: SessionEntry[] = [];

	add(make: (id: string, parentId: string | null) => SessionEntry): string {
		const id = `e${this.entries.length}`;
		this.entries.push(make(id, this.entries.at(-1)?.id ?? null));
		return id;
	}

	/** A person's prompt and its reply from `model`; returns the prompt's id. */
	turn(label: string, model = "model-a"): string {
		const id = this.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: { role: "user", content: `${label}-prompt`, timestamp: 1 },
		}));
		this.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "assistant",
				content: [{ type: "text", text: `${label}-reply` }],
				api: "anthropic-messages",
				provider: "anthropic",
				model,
				usage,
				stopReason: "stop",
				timestamp: 1,
			} satisfies AssistantMessage,
		}));
		return id;
	}

	compaction(firstKeptEntryId: string): string {
		return this.add((id, parentId): CompactionEntry => ({
			type: "compaction",
			id,
			parentId,
			timestamp: T,
			summary: "compacted",
			firstKeptEntryId,
			tokensBefore: 1000,
		}));
	}

	modelChange(model: string): string {
		return this.add((id, parentId) => ({ type: "model_change", id, parentId, timestamp: T, model }));
	}

	agentNote(label: string): string {
		return this.add((id, parentId) => ({
			type: "custom_message",
			id,
			parentId,
			timestamp: T,
			customType: "advisor",
			content: `${label}-note`,
			display: true,
			attribution: "agent",
		}));
	}
}

function build(entries: SessionEntry[], options: BuildSessionContextOptions): SessionContext {
	return buildSessionContext(entries, undefined, undefined, { transcript: true, ...options });
}

function texts(context: SessionContext): string[] {
	return context.messages.map(message => {
		if (message.role === "compactionSummary") return `summary:${message.summary}`;
		if (message.role === "user") return typeof message.content === "string" ? message.content : "user";
		if (message.role === "assistant")
			return message.content.map(block => (block.type === "text" ? block.text : block.type)).join("|");
		if (message.role === "custom") return typeof message.content === "string" ? message.content : "custom";
		return message.role;
	});
}

/**
 * `bounded` is `heads` messages drawn ahead of its window, then a suffix of `full`, messages and cache-miss markers
 * alike.
 */
function expectHeadsThenSuffix(full: SessionContext, bounded: SessionContext, heads: number): void {
	const skipped = full.messages.length - (bounded.messages.length - heads);
	expect(skipped).toBeGreaterThan(heads);
	expect(bounded.messages.slice(heads)).toEqual(full.messages.slice(skipped));
	expect(bounded.cacheMissExplainedAt!.slice(heads)).toEqual(full.cacheMissExplainedAt!.slice(skipped));
	expect(bounded.nextCacheMissExplained).toBe(full.nextCacheMissExplained!);
}

/** The call `toolCallId` alone out of the reply that made it in `full`, with no usage, then its result. */
function callAndResult(full: SessionContext, toolCallId: string): SessionContext["messages"] {
	const at = full.messages.findIndex(message => message.role === "toolResult" && message.toolCallId === toolCallId);
	const reply = full.messages.slice(0, at).findLast(message => message.role === "assistant");
	if (reply?.role !== "assistant") throw new Error("expected the reply that made the call");
	const call = reply.content.filter(block => block.type === "toolCall" && block.id === toolCallId);
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const noUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost };
	return [{ ...reply, content: call, usage: noUsage }, full.messages[at]!];
}

describe("buildSessionContext transcriptHistoryMessages", () => {
	it.each([
		// Turn 35 answers from another model than turn 34: its reply is a cache miss only through the skipped replies.
		{ name: "a model switch at the cut", switchAt: 35, modelChangeAt: undefined, firstKeptReplyMiss: true },
		// A model change before turn 31 is settled by turn 31's reply: no reset is pending at the cut.
		{ name: "a reset settled before the cut", switchAt: undefined, modelChangeAt: 31, firstKeptReplyMiss: false },
		// A model change just before turn 35 is still pending at the cut: only the skipped entries explain the miss.
		{ name: "a model change pending at the cut", switchAt: undefined, modelChangeAt: 35, firstKeptReplyMiss: true },
	])(
		"emits a suffix of the full transcript, cache-miss markers included, from a person's turn ($name)",
		({ switchAt, modelChangeAt, firstKeptReplyMiss }) => {
			const path = new PathBuilder();
			const model = (index: number) => (switchAt !== undefined && index >= switchAt ? "model-b" : "model-a");
			for (let index = 0; index < 40; index++) {
				if (index === modelChangeAt) path.modelChange("model-a");
				path.turn(`old${index}`, model(index));
			}
			const firstKept = path.turn("kept0", model(40));
			path.turn("kept1", model(41));
			path.compaction(firstKept);
			path.turn("after0", "model-a");
			path.turn("after1", "model-a");

			const full = build(path.entries, {});
			const bounded = build(path.entries, { transcriptHistoryMessages: 10 });
			const skipped = full.messages.length - bounded.messages.length;

			expect(skipped).toBeGreaterThan(0);
			expect(texts(bounded)).toEqual(texts(full).slice(skipped));
			expect(texts(bounded).slice(0, 2)).toEqual(["old35-prompt", "old35-reply"]);
			expect(texts(bounded).indexOf("kept0-prompt")).toBe(10);
			expect(full.cacheMissExplainedAt?.[skipped + 1]).toBe(firstKeptReplyMiss);
			expect(bounded.cacheMissExplainedAt).toEqual(full.cacheMissExplainedAt!.slice(skipped));
			expect(bounded.nextCacheMissExplained).toBe(full.nextCacheMissExplained!);
		},
	);

	it("keeps the whole collapsed transcript when its kept region alone holds more than the limit", () => {
		const path = new PathBuilder();
		for (let index = 0; index < 6; index++) path.turn(`old${index}`);
		const firstKept = path.turn("kept0");
		for (let index = 1; index < 4; index++) path.turn(`kept${index}`);
		path.compaction(firstKept);
		path.turn("after0");

		const collapsed = build(path.entries, { collapseCompactedHistory: true });
		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expect(texts(bounded)).toEqual(["old5-prompt", "old5-reply", ...texts(collapsed)]);
	});

	it("opens only on a turn start, not on an agent's message", () => {
		const path = new PathBuilder();
		path.turn("old0");
		path.turn("old1");
		path.agentNote("old1");
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "old1-followup" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "model-a",
				usage,
				stopReason: "stop",
				timestamp: 1,
			},
		}));
		const firstKept = path.turn("kept0");
		path.compaction(firstKept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expect(texts(bounded).slice(0, 4)).toEqual(["old1-prompt", "old1-reply", "old1-note", "old1-followup"]);
	});

	it("starts its count after a /clear that follows the latest compaction", () => {
		const path = new PathBuilder();
		path.turn("old0");
		const firstKept = path.turn("kept0");
		path.compaction(firstKept);
		path.turn("after0");
		path.turn("after1");
		path.add((id, parentId) => ({ type: "reset_boundary", id, parentId, timestamp: T }));
		path.turn("cleared0");

		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expect(texts(bounded)).toEqual(["after1-prompt", "after1-reply", "cleared0-prompt", "cleared0-reply"]);
	});

	it("changes nothing for a collapsed transcript, a path without compaction, or a limit of 0", () => {
		const compacted = new PathBuilder();
		for (let index = 0; index < 8; index++) compacted.turn(`old${index}`);
		const firstKept = compacted.turn("kept0");
		compacted.compaction(firstKept);
		compacted.turn("after0");
		const plain = new PathBuilder();
		for (let index = 0; index < 8; index++) plain.turn(`turn${index}`);

		expect(texts(build(compacted.entries, { collapseCompactedHistory: true, transcriptHistoryMessages: 2 }))).toEqual(
			texts(build(compacted.entries, { collapseCompactedHistory: true })),
		);
		expect(texts(build(plain.entries, { transcriptHistoryMessages: 2 }))).toEqual(texts(build(plain.entries, {})));
		expect(texts(build(compacted.entries, { transcriptHistoryMessages: 0 }))).toEqual(
			texts(build(compacted.entries, {})),
		);
	});
});

describe("buildSessionContext transcriptHistoryMessages at rewinds, idle markers and running jobs", () => {
	const branchSummary = (path: PathBuilder, summary: string) =>
		path.add((id, parentId) => ({
			type: "branch_summary",
			id,
			parentId,
			timestamp: T,
			summary,
			fromId: parentId ?? "root",
		}));

	const note = (path: PathBuilder, customType: string, content: string, details?: unknown) =>
		path.add((id, parentId) => ({
			type: "custom_message",
			id,
			parentId,
			timestamp: T,
			customType,
			content,
			details,
			display: customType !== "rewind-report",
			attribution: "agent",
		}));

	function expectSuffix(full: SessionContext, bounded: SessionContext): void {
		const skipped = full.messages.length - bounded.messages.length;
		expect(skipped).toBeGreaterThan(0);
		expect(bounded.messages).toEqual(full.messages.slice(skipped));
		expect(bounded.cacheMissExplainedAt).toEqual(full.cacheMissExplainedAt!.slice(skipped));
		expect(bounded.nextCacheMissExplained).toBe(full.nextCacheMissExplained!);
	}

	/** A person's prompt, a `toolName` call that started background job `job-0`, its running result, a reply. */
	function backgroundTurn(path: PathBuilder, toolName: string): void {
		const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
			({
				role: "assistant",
				content,
				api: "anthropic-messages",
				provider: "anthropic",
				model: "model-a",
				usage,
				stopReason,
				timestamp: 1,
			}) satisfies AssistantMessage;
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: { role: "user", content: "background-prompt", timestamp: 1 },
		}));
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: reply([{ type: "toolCall", id: "call-0", name: toolName, arguments: {} }], "toolUse"),
		}));
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "toolResult",
				toolCallId: "call-0",
				toolName,
				content: [{ type: "text", text: "running" }],
				details: { async: { state: "running", jobId: "job-0" } },
				isError: false,
				timestamp: 1,
			},
		}));
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: reply([{ type: "text", text: "background-reply" }], "stop"),
		}));
	}

	it("may open on a rewind's branch summary, a turn start, and stays a suffix of the full transcript", () => {
		const path = new PathBuilder();
		path.turn("earlier");
		path.turn("human-request");
		branchSummary(path, "rewind report");
		note(path, "rewind-report", "hidden model report");
		path.agentNote("continued");
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded).slice(0, 3)).toEqual(["branchSummary", "hidden model report", "continued-note"]);
	});

	it("folds a legacy idle marker into the compaction summary before it, as the full transcript does", () => {
		const path = new PathBuilder();
		const old = path.turn("earlier");
		path.turn("human-request");
		path.compaction(old);
		note(path, IDLE_COMPACTION_MARKER_MESSAGE_TYPE, "legacy idle divider", {
			method: "soft",
			trigger: "idle-timer",
			tokensBefore: 1000,
		});
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 1 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded)[0]).toBe("human-request-prompt");
		expect(bounded.messages.find(message => message.role === "compactionSummary")).toMatchObject({
			idle: { trigger: "idle-timer" },
		});
		expect(texts(bounded)).not.toContain("legacy idle divider");
	});

	it.each([
		{ name: "the call that started it", toolName: "task", callIds: ["call-0"], heads: 2 },
		{ name: "another call only", toolName: "task", callIds: ["call-1"], heads: 0 },
		{ name: "a bash job, which does not park everywhere", toolName: "bash", callIds: ["call-0"], heads: 0 },
	])(
		"draws a task call whose job still runs and its result ahead of a window that does not move ($name)",
		({ toolName, callIds, heads }) => {
			const path = new PathBuilder();
			path.turn("oldest");
			backgroundTurn(path, toolName);
			for (let index = 0; index < 10; index++) path.turn(`old${index}`);
			const kept = path.turn("kept");
			path.compaction(kept);
			path.turn("after");
			const running = { callIds: new Set(callIds) };
			const full = build(path.entries, {});

			const bounded = build(path.entries, { transcriptHistoryMessages: 2, transcriptRunningJobs: running });

			expectHeadsThenSuffix(full, bounded, heads);
			expect(texts(bounded)[heads]).toBe("old9-prompt");
			expect(bounded.messages.length).toBe(
				build(path.entries, { transcriptHistoryMessages: 2 }).messages.length + heads,
			);
			if (heads > 0) expect(bounded.messages.slice(0, heads)).toEqual(callAndResult(full, "call-0"));
		},
	);

	it("draws only the running call out of a reply that also speaks and calls other tools", () => {
		const path = new PathBuilder();
		path.turn("oldest");
		const reply = (content: AssistantMessage["content"]) =>
			({
				role: "assistant",
				content,
				api: "anthropic-messages",
				provider: "anthropic",
				model: "model-a",
				usage,
				stopReason: "toolUse",
				timestamp: 1,
			}) satisfies AssistantMessage;
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: reply([
				{ type: "text", text: "starting work" },
				{ type: "toolCall", id: "call-read", name: "read", arguments: {} },
				{ type: "toolCall", id: "call-0", name: "task", arguments: {} },
			]),
		}));
		for (const [toolCallId, toolName, details] of [
			["call-read", "read", {}],
			["call-0", "task", { async: { state: "running", jobId: "job-0" } }],
		] as const) {
			path.add((id, parentId) => ({
				type: "message",
				id,
				parentId,
				timestamp: T,
				message: {
					role: "toolResult",
					toolCallId,
					toolName,
					content: [{ type: "text", text: `${toolCallId}-result` }],
					details,
					isError: false,
					timestamp: 1,
				},
			}));
		}
		for (let index = 0; index < 10; index++) path.turn(`old${index}`);
		const kept = path.turn("kept");
		path.compaction(kept);
		const full = build(path.entries, {});

		const bounded = build(path.entries, {
			transcriptHistoryMessages: 2,
			transcriptRunningJobs: { callIds: new Set(["call-0"]) },
		});

		expectHeadsThenSuffix(full, bounded, 2);
		expect(texts(bounded).slice(0, 3)).toEqual(["toolCall", "toolResult", "old9-prompt"]);
		expect(bounded.messages.slice(0, 2)).toEqual(callAndResult(full, "call-0"));
	});

	it("reads the details of no task result whose call started no running job", () => {
		const path = new PathBuilder();
		path.turn("oldest");
		// An older task call whose saved result still says "running": its agent's job ended, or runs in another process.
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "toolResult",
				toolCallId: "call-old",
				toolName: "task",
				content: [{ type: "text", text: "running" }],
				details: { async: { state: "running", jobId: "job-old" } },
				isError: false,
				timestamp: 1,
			},
		}));
		const old = path.entries.at(-1)!;
		backgroundTurn(path, "task");
		for (let index = 0; index < 10; index++) path.turn(`old${index}`);
		const kept = path.turn("kept");
		path.compaction(kept);
		path.turn("after");
		// A stowed result keeps its call id and tool name in memory; its details are a record read back from the store.
		if (old.type !== "message") throw new Error("expected a stored message");
		Object.defineProperty(old.message, "details", {
			get: () => {
				throw new Error("read cold details");
			},
		});

		const bounded = build(path.entries, {
			transcriptHistoryMessages: 2,
			transcriptRunningJobs: { callIds: new Set(["call-0"]) },
		});

		expect(texts(bounded).slice(0, 3)).toEqual(["toolCall", "toolResult", "old9-prompt"]);
	});

	it("builds the same bounded transcript on main's mirror of a worker-homed session", () => {
		const path = new PathBuilder();
		path.turn("oldest");
		backgroundTurn(path, "task");
		for (let index = 0; index < 10; index++) path.turn(`old${index}`);
		const kept = path.turn("kept");
		path.compaction(kept);
		path.turn("after");
		const remote = new RemoteAgentSession({
			key: "remote-1",
			home: "w1",
			agentId: "agent-1",
			host: {} as never,
			state: emptyMirrorState() as never,
			messages: [],
		});
		remote.applyEntries({ kind: "replace", entries: path.entries });
		remote.applyViewPatch({ leafId: path.entries.at(-1)!.id });
		const running = { callIds: new Set(["call-0"]) };

		for (const [options, first] of [
			[{ transcriptHistoryMessages: 2 }, "old9-prompt"],
			[{ transcriptHistoryMessages: 2, transcriptRunningJobs: running }, "toolCall"],
		] as const) {
			const mirrored = remote.buildTranscriptSessionContext(options);
			expect(texts(mirrored)).toEqual(texts(build(path.entries, options)));
			expect(texts(mirrored)[0]).toBe(first);
		}
	});

	it("counts an agent's custom messages toward the limit", () => {
		const path = new PathBuilder();
		path.turn("old0");
		path.turn("old1");
		path.agentNote("old1-a");
		path.agentNote("old1-b");
		const kept = path.turn("kept");
		path.compaction(kept);

		expect(texts(build(path.entries, { transcriptHistoryMessages: 3 })).slice(0, 4)).toEqual([
			"old1-prompt",
			"old1-reply",
			"old1-a-note",
			"old1-b-note",
		]);
	});

	it("starts the count at the Anthropic empty-tail snapshot and keeps the head the collapsed transcript trims", () => {
		const path = new PathBuilder();
		path.turn("oldest");
		path.turn("pre-snapshot");
		const snapshot = path.entries.at(-1)!.id;
		path.agentNote("untrimmed-head");
		path.turn("kept");
		path.add((id, parentId): CompactionEntry => ({
			type: "compaction",
			id,
			parentId,
			timestamp: T,
			summary: "snapshot",
			firstKeptEntryId: "",
			tokensBefore: 4000,
			providerReplayThroughEntryId: snapshot,
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "native summary" } },
		}));

		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded)).toEqual([
			"pre-snapshot-prompt",
			"pre-snapshot-reply",
			"untrimmed-head-note",
			...texts(build(path.entries, { collapseCompactedHistory: true })),
		]);
	});

	it("reads no cold payload of a message it skips", () => {
		const path = new PathBuilder();
		path.turn("cold");
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "toolResult",
				toolCallId: "cold-tool",
				toolName: "read",
				content: [],
				details: {},
				isError: false,
				timestamp: 1,
			},
		}));
		path.turn("bounded");
		const kept = path.turn("kept");
		path.compaction(kept);
		for (const entry of path.entries.slice(0, 3)) {
			if (entry.type !== "message") throw new Error("expected a stored message");
			for (const key of ["content", "details", "providerPayload"]) {
				Object.defineProperty(entry.message, key, {
					get: () => {
						throw new Error(`read cold ${key}`);
					},
				});
			}
		}

		expect(() => build(path.entries, {})).toThrow("read cold content");
		expect(texts(build(path.entries, { transcriptHistoryMessages: 2 }))).toEqual([
			"bounded-prompt",
			"bounded-reply",
			"kept-prompt",
			"kept-reply",
			"summary:compacted",
		]);
	});
});

describe("buildSessionContext transcriptHistoryMessages on a session agents' cards drive", () => {
	const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
		({
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "model-a",
			usage,
			stopReason,
			timestamp: 1,
		}) satisfies AssistantMessage;

	/** An agent's card a run took as its input; `excluded` keeps it out of the model's context. */
	const card = (path: PathBuilder, label: string, excluded = false) =>
		path.add((id, parentId) => ({
			type: "custom_message",
			id,
			parentId,
			timestamp: T,
			customType: "envoy-message",
			content: `${label}-card`,
			display: true,
			attribution: "agent",
			startedTurn: true,
			...(excluded && { excludeFromContext: true }),
		}));

	/** A reply that calls the tools `ids`, each named `name`. */
	const call = (path: PathBuilder, ids: string[], name = "read") =>
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: assistant(
				ids.map(callId => ({ type: "toolCall" as const, id: callId, name, arguments: {} })),
				"toolUse",
			),
		}));

	/** The result of tool call `toolCallId`; `details` defaults to a finished call's. */
	const result = (path: PathBuilder, toolCallId: string, toolName = "read", details: unknown = {}) =>
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text: `${toolCallId}-result` }],
				details,
				isError: false,
				timestamp: 1,
			},
		}));

	const reply = (path: PathBuilder, label: string) =>
		path.add((id, parentId) => ({
			type: "message",
			id,
			parentId,
			timestamp: T,
			message: assistant([{ type: "text", text: `${label}-reply` }], "stop"),
		}));

	/**
	 * One run that never ends with a final reply, as an agent that works for days does: each step is a card that
	 * arrived after a tool result, a call and its result.
	 */
	function longRun(path: PathBuilder, steps: number): void {
		for (let index = 0; index < steps; index++) {
			card(path, `s${index}`);
			call(path, [`c${index}`]);
			result(path, `c${index}`);
		}
	}

	function expectSuffix(full: SessionContext, bounded: SessionContext): void {
		const skipped = full.messages.length - bounded.messages.length;
		expect(skipped).toBeGreaterThan(0);
		expect(bounded.messages).toEqual(full.messages.slice(skipped));
	}

	it("opens at a card near twice the limit when no person's prompt comes up, also inside a run", () => {
		const path = new PathBuilder();
		path.turn("human");
		longRun(path, 10);
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 2 });

		expectSuffix(build(path.entries, {}), bounded);
		// s9 lies 3 messages back, inside twice the limit; s8 lies 6 back.
		expect(texts(bounded).slice(0, 4)).toEqual(["s8-card", "toolCall", "toolResult", "s9-card"]);
	});

	it("takes a person's prompt between the limit and twice the limit over a nearer card", () => {
		const path = new PathBuilder();
		path.turn("oldest");
		longRun(path, 2);
		path.turn("human");
		card(path, "late");
		reply(path, "late");
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 3 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded).slice(0, 4)).toEqual(["human-prompt", "human-reply", "late-card", "late-reply"]);
	});

	it.each([
		{ name: "", developer: false },
		{ name: " and a developer message", developer: true },
	])("opens at no card between the first and the second result of a call with two tools$name", ({ developer }) => {
		const path = new PathBuilder();
		path.turn("human");
		card(path, "open");
		call(path, ["a1", "a2"]);
		result(path, "a1");
		card(path, "first");
		card(path, "second");
		if (developer) {
			path.add((id, parentId) => ({
				type: "message",
				id,
				parentId,
				timestamp: T,
				message: { role: "developer", content: "reminder", timestamp: 1 },
			}));
		}
		result(path, "a2");
		reply(path, "done");
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 1 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded)[0]).toBe("open-card");
	});

	it("passes over a card between a call and its result, and a card out of the model's context", () => {
		const path = new PathBuilder();
		path.turn("human");
		card(path, "open");
		call(path, ["b1"]);
		card(path, "between");
		result(path, "b1");
		card(path, "hidden", true);
		reply(path, "done");
		const kept = path.turn("kept");
		path.compaction(kept);

		const bounded = build(path.entries, { transcriptHistoryMessages: 1 });

		expectSuffix(build(path.entries, {}), bounded);
		expect(texts(bounded)[0]).toBe("open-card");
	});

	it.each([
		{ name: "its call", callIds: ["call-0"], heads: 2 },
		{ name: "another call only", callIds: ["call-1"], heads: 0 },
	])(
		"keeps the window at its card and draws a task call whose job still runs ahead of it ($name)",
		({ callIds, heads }) => {
			const path = new PathBuilder();
			path.turn("human");
			card(path, "bg");
			call(path, ["call-0"], "task");
			result(path, "call-0", "task", { async: { state: "running", jobId: "job-0" } });
			longRun(path, 10);
			const kept = path.turn("kept");
			path.compaction(kept);
			path.turn("after");
			const running = { callIds: new Set(callIds) };

			const full = build(path.entries, {});

			const bounded = build(path.entries, { transcriptHistoryMessages: 2, transcriptRunningJobs: running });

			expectHeadsThenSuffix(full, bounded, heads);
			expect(texts(bounded)[heads]).toBe("s8-card");
			if (heads > 0) expect(bounded.messages.slice(0, heads)).toEqual(callAndResult(full, "call-0"));
			// s8 follows a tool result of a run, with or without the job.
			expect(bounded.clipped).toBe(true);
		},
	);

	it("marks the transcript clipped only when it opens at a card inside a run", () => {
		const midRun = new PathBuilder();
		midRun.turn("human");
		longRun(midRun, 10);
		const kept = midRun.turn("kept");
		midRun.compaction(kept);
		const afterReply = new PathBuilder();
		afterReply.turn("human");
		card(afterReply, "a");
		reply(afterReply, "a");
		card(afterReply, "b");
		reply(afterReply, "b");
		afterReply.compaction(afterReply.turn("kept"));

		const inside = build(midRun.entries, { transcriptHistoryMessages: 2 });
		const atPrompt = build(midRun.entries, { transcriptHistoryMessages: 20 });
		const afterRun = build(afterReply.entries, { transcriptHistoryMessages: 1 });

		expect([texts(inside)[0], inside.clipped]).toEqual(["s8-card", true]);
		expect([texts(atPrompt)[0], atPrompt.clipped]).toEqual(["human-prompt", undefined]);
		expect([texts(afterRun)[0], afterRun.clipped]).toEqual(["b-card", undefined]);
		expect(build(midRun.entries, {}).clipped).toBeUndefined();
	});

	it("reads no payload of a card it walks past to find where to open", () => {
		const path = new PathBuilder();
		path.turn("human");
		longRun(path, 10);
		const kept = path.turn("kept");
		path.compaction(kept);
		const start = path.entries.findIndex(entry => entry.type === "custom_message" && entry.content === "s8-card");
		for (const entry of path.entries.slice(0, start)) {
			if (entry.type !== "custom_message") continue;
			for (const key of ["content", "details"]) {
				Object.defineProperty(entry, key, {
					get: () => {
						throw new Error(`read cold ${key}`);
					},
				});
			}
		}
		// A call that ran nowhere on the path makes the walk for its result pass the whole path before the window too.
		const running = { callIds: new Set(["call-elsewhere"]) };

		expect(() => build(path.entries, {})).toThrow("read cold content");
		expect(texts(build(path.entries, { transcriptHistoryMessages: 2, transcriptRunningJobs: running }))[0]).toBe(
			"s8-card",
		);
	});
});
