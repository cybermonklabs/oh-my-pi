/**
 * Rows saved after a turn that a recovery drops by moving the stored branch back past it
 * (`TurnRecovery.discardAssistantTurn`) stay where the live context keeps them, on each path that drops a turn that
 * way: the recovery of a failed or stopped turn (here the empty `length` stop the next prompt retries, after which a
 * workspace notice an extension saved at the relaunch was lost, and a cut-off turn whose recovery compacts), the empty-stop retry
 * (`#handleEmptyAssistantStop`, made durable with a branch marker) and the length-retry cap
 * (`SessionMaintenance.checkCompaction`, durable too). On each path: a reopened session sends what the live requests
 * sent, a dropped turn that is the branch's last entry writes no copy, and a row that refers to a kept row (a label on
 * it) still refers to it on the branch. A row saved after a turn the session holds in the live context is saved as an
 * idle `pi.sendMessage` saves it (`agent.appendMessage` and `appendCustomMessageEntry`), right after the turn is stored.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionStats } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import {
	SELECTOR_FALLBACK_SERVED_ENTRY_TYPE,
	type SessionEntry,
	type UsageStatistics,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { assistantMsg } from "../utilities";
import {
	answer,
	firstPromptDifference,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
	withoutCacheControl,
} from "../helpers/anthropic-gateway";

const LENGTH_STOPPED_TASK = "Plan the next step.";
const RECREATED_PROMPTS = ["Go on in the recreated workspace.", "Go on once more."] as const;
const RELAUNCHED_PROMPT = "Go on after the relaunch.";
const NEXT_PROMPT = "Next.";

/** The extension's custom message type for the notice, and the notice's text and id. */
const NOTICE_TYPE = "workspace-recreated";
const NOTICE = "Your workspace was recreated since this session last ran: re-read the files you rely on.";
const NOTICE_ID = "notice-1";
/** The label a person puts on the notice: a row that refers to it by its entry id. */
const NOTICE_LABEL = "workspace notice";

/**
 * The gateway's reply cut at its output limit before any content: an Anthropic stream with no content block whose
 * `stop_reason` is `max_tokens`, reporting no output token, which Oh My Pi reads as an empty `length` stop. With
 * `noUsage` it reports no token at all, so it neither costs anything nor reads or writes the prompt cache.
 */
function emptyLengthStop(turn: number, { noUsage = false }: { noUsage?: boolean } = {}): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: noUsage ? 0 : 5,
					output_tokens: 0,
					cache_read_input_tokens: noUsage ? 0 : 4096,
					cache_creation_input_tokens: noUsage ? 0 : 256,
				},
			},
		},
		{ type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A reply that only thought, without a signature, and stopped: an empty stop, which the session stores and then
 * drops durably before it retries (`#handleEmptyAssistantStop`). An Anthropic stream with no content block at all is
 * retried before the session stores it.
 */
function thinkingOnlyStop(turn: number): Response {
	return streamedAnswer(
		turn,
		{ type: "thinking", thinking: "" },
		[{ type: "thinking_delta", thinking: "I should inspect the next file." }],
		"end_turn",
	);
}

/** Whether `value`, a branch entry or a context message, is a copy of the notice. */
function isNotice(value: unknown, kind: "entry" | "message"): boolean {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	const typed = kind === "entry" ? record.type === "custom_message" : record.role === "custom";
	const details = record.details as Record<string, unknown> | undefined;
	return typed && record.customType === NOTICE_TYPE && details?.id === NOTICE_ID;
}

/**
 * A workspace notice as an extension handles it: saved at `session_start` as a steer that starts no turn, when the
 * launcher found the workspace recreated (`recreated`). With `resends`, the extension's two compensations too: the run's
 * `before_agent_start` sends it again when the branch holds no copy of it, and each request then keeps only its last
 * copy (its `context` hook).
 */
function recreatedNotice(recreated: boolean, resends: boolean): ExtensionFactory {
	return pi => {
		let owed = recreated;
		let resent = false;
		const message = { customType: NOTICE_TYPE, content: NOTICE, display: true, details: { id: NOTICE_ID } };
		pi.on("session_start", async () => {
			if (owed) void pi.sendMessage(message, { deliverAs: "steer", triggerTurn: false });
		});
		pi.on("agent_start", async () => {
			owed = false;
		});
		if (!resends) return;
		pi.on("before_agent_start", async (_event, context) => {
			if (!owed) return undefined;
			if (context.sessionManager.getBranch().some(entry => isNotice(entry, "entry"))) return undefined;
			resent = true;
			return { message };
		});
		pi.on("context", async event => {
			if (!resent) return undefined;
			const last = event.messages.findLastIndex(entry => isNotice(entry, "message"));
			return { messages: event.messages.filter((entry, index) => index >= last || !isNotice(entry, "message")) };
		});
	};
}

/** An extension that adds nothing. */
const noExtension: ExtensionFactory = () => {};

/** Each text block of `request`'s messages, in order. */
function texts(request: MessagesRequest): string[] {
	return request.messages.flatMap(message =>
		typeof message.content === "string"
			? [message.content]
			: (message.content as Array<Record<string, unknown>>).flatMap(block =>
					typeof block.text === "string" ? [block.text] : [],
				),
	);
}

/** The text before each copy of the notice in `request`: where the request places the notice. */
function noticePlaces(request: MessagesRequest): string[] {
	const all = texts(request);
	return all.flatMap((text, at) => (text === NOTICE ? [all[at - 1] ?? ""] : []));
}

/** An entry without the fields a copy gets fresh or adds: what two copies of one row share. */
function entryBody(entry: SessionEntry): string {
	const { id: _id, parentId: _parentId, runtime: _runtime, copyOf: _copyOf, ...body } = entry;
	return JSON.stringify(body);
}

/** How many entries of the session file `file` copy an earlier entry ({@link SessionManager.appendEntryCopies}). */
async function copiedEntries(file: string): Promise<number> {
	const manager = await SessionManager.open(file);
	try {
		const bodies = manager.getEntries().map(entryBody);
		return bodies.length - new Set(bodies).size;
	} finally {
		await manager.close();
	}
}

/** Whether `entry` is the marker a durable discard writes under the dropped turn's parent. */
function isDiscardMarker(entry: SessionEntry | undefined): boolean {
	return (
		entry?.type === "branch_summary" &&
		typeof entry.details === "object" &&
		entry.details !== null &&
		(entry.details as Record<string, unknown>).kind === "discarded-entry-branch"
	);
}

/** The branch of the session file `file`, and the label each notice entry on it carries. */
async function storedBranch(file: string): Promise<{ branch: SessionEntry[]; noticeLabels: (string | undefined)[] }> {
	const manager = await SessionManager.open(file);
	try {
		const branch = manager.getBranch();
		return {
			branch,
			noticeLabels: branch.flatMap(entry => (isNotice(entry, "entry") ? [manager.getLabel(entry.id)] : [])),
		};
	} finally {
		await manager.close();
	}
}

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** One process on the session file (a new session without one) with `extension` bound, as the CLI binds it. */
async function runProcess(
	dir: TempDir,
	sessionFile: string | undefined,
	extension: ExtensionFactory,
	steps: (session: AgentSession) => Promise<void>,
	{ reply, settings }: { reply?: (turn: number) => Response; settings?: Record<string, unknown> } = {},
): Promise<{ requests: MessagesRequest[]; sessionFile: string }> {
	const { requests, restore } = mockGatewayFetch(turn => reply?.(turn) ?? answer(turn, { cacheWriteTokens: 100 }));
	cleanups.push(restore);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's anthropic/claude-opus-5-5");
	const sessionManager = sessionFile
		? await SessionManager.open(sessionFile)
		: SessionManager.create(dir.path(), dir.join("sessions"));
	const { session } = await createAgentSession({
		...gatewaySessionOptions(dir),
		sessionManager,
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "providers.cacheRetention": "long", ...settings }),
		model,
		toolNames: ["read", "bash"],
		contextFiles: [{ path: dir.join("AGENTS.md"), content: "Build with make." }],
		skills: [],
		extensions: [extension],
	});
	try {
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		await steps(session);
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return { requests, sessionFile: file };
	} finally {
		await session.dispose();
		authStorage.close();
	}
}

/** Sends `text` and waits until the session is idle. */
async function promptAndSettle(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
}

/**
 * Records in `before` the ids of the branch entries before the `nth` reply that wrote no text and no tool call, when
 * the session stores it. With `notice`, saves the notice right after that reply, in the live context and on the
 * branch, as a message saved after a turn is kept in both (the reply is the turn the path under test then drops);
 * with `label`, a person's label on the notice too.
 */
function watchEmptyReply(
	session: AgentSession,
	nth: number,
	{ notice, label, before }: { notice: boolean; label: boolean; before: string[] },
): void {
	const sessionManager = session.sessionManager;
	const append = sessionManager.appendMessage.bind(sessionManager);
	let seen = 0;
	const spy = vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
		const empty =
			message.role === "assistant" &&
			!message.content.some(block => block.type === "text" || block.type === "toolCall") &&
			++seen === nth;
		if (empty) before.push(...sessionManager.getBranch().map(entry => entry.id));
		const id = append(message);
		if (empty && notice) {
			const saved: AgentMessage = {
				role: "custom",
				customType: NOTICE_TYPE,
				content: NOTICE,
				display: true,
				details: { id: NOTICE_ID },
				timestamp: Date.now(),
			};
			session.agent.appendMessage(saved);
			const noticeId = sessionManager.appendCustomMessageEntry(
				NOTICE_TYPE,
				NOTICE,
				true,
				{ id: NOTICE_ID },
				undefined,
				saved.timestamp,
			);
			if (label) sessionManager.appendLabelChange(noticeId, NOTICE_LABEL);
		}
		return id;
	});
	cleanups.push(() => spy.mockRestore());
}

/**
 * The reopened request continues the live one: the same tools, system prompt and messages, then the reply to the
 * live request and the reopened prompt.
 */
function expectReopenedContinues(lastLive: MessagesRequest, firstReopened: MessagesRequest): void {
	expect(firstPromptDifference(lastLive, firstReopened)).toBeUndefined();
	expect(withoutCacheControl(firstReopened.messages.slice(0, lastLive.messages.length))).toBe(
		withoutCacheControl(lastLive.messages),
	);
	expect(firstReopened.messages).toHaveLength(lastLive.messages.length + 2);
}

/**
 * The opening of the empty-stop retry's reminder: a hidden message the live context holds after the dropped stop,
 * which a reopened session sends in the same place only when the session stored it.
 */
const EMPTY_STOP_REMINDER = "<system-injection>\nStopped without actionable output";

/** The tool call of the turn {@link storeCutOffTurn} stores with `toolCall`. */
const CUT_OFF_CALL = "toolu_cut";

/** Whether `message` is the turn {@link storeCutOffTurn} stores. */
function isCutOffTurn(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason === "length" && message.usage.input === 190_000;
}

/**
 * A session file whose last turn is a reply cut off at its output limit by a request that filled a 200k window, so
 * the next prompt's recovery compacts, dropping the turn first. With `toolCall`, the reply called a tool before the
 * cut and the loop wrote the skipped result for that call, as a process lost while its continuation ran leaves it.
 * With `text`, the reply wrote that text before the cut. `toolCall` ignores `text`.
 */
async function storeCutOffTurn(
	dir: TempDir,
	{ toolCall, text }: { toolCall: boolean; text?: string },
): Promise<string> {
	await Bun.write(dir.join("models.yml"), gatewayModelsYml(200_000));
	const stored = SessionManager.create(dir.path(), dir.join("sessions"));
	const now = Date.now();
	stored.appendMessage({ role: "user", content: LENGTH_STOPPED_TASK, timestamp: now });
	stored.appendMessage({
		role: "assistant",
		content: toolCall
			? [{ type: "toolCall", id: CUT_OFF_CALL, name: "read", arguments: { path: "notes.md" } }]
			: text
				? [{ type: "text", text }]
				: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 190_000,
			output: 128,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 190_128,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "length",
		timestamp: now + 1,
	});
	if (toolCall) {
		stored.appendMessage({
			role: "toolResult",
			toolCallId: CUT_OFF_CALL,
			toolName: "read",
			content: [{ type: "text", text: "Skipped: the reply stopped at its output limit." }],
			isError: true,
			timestamp: now + 2,
		});
	}
	const sessionFile = stored.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session");
	await stored.ensureOnDisk();
	await stored.flush();
	await stored.close();
	return sessionFile;
}

describe("the recovery of a stopped turn that the next prompt retries (L7)", () => {
	/** The three processes of L7, each with the notice extension; `resends` as {@link recreatedNotice} takes it. */
	async function relaunches(resends: boolean, { label = false }: { label?: boolean } = {}) {
		using dir = TempDir.createSync("@pi-l7-length-stop-notice-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const first = await runProcess(
			dir,
			undefined,
			recreatedNotice(false, resends),
			session => promptAndSettle(session, LENGTH_STOPPED_TASK),
			{
				reply: turn => (turn === 1 ? emptyLengthStop(turn) : answer(turn)),
				settings: { "compaction.enabled": false },
			},
		);
		// The last turn on the branch the first process leaves: the stopped one.
		const stopped = await SessionManager.open(first.sessionFile);
		const stoppedLast = stopped.getBranch().findLast(entry => entry.type === "message");
		await stopped.close();
		const recreated = await runProcess(dir, first.sessionFile, recreatedNotice(true, resends), async session => {
			if (label) {
				const notice = session.sessionManager.getBranch().findLast(entry => isNotice(entry, "entry"));
				if (!notice) throw new Error("Expected the notice saved at session_start");
				session.sessionManager.appendLabelChange(notice.id, NOTICE_LABEL);
			}
			for (const prompt of RECREATED_PROMPTS) await promptAndSettle(session, prompt);
		});
		const afterRecreated = await storedBranch(recreated.sessionFile);
		const relaunched = await runProcess(dir, recreated.sessionFile, recreatedNotice(false, resends), session =>
			promptAndSettle(session, RELAUNCHED_PROMPT),
		);
		const lastLive = recreated.requests.at(-1);
		const firstReopened = relaunched.requests[0];
		if (!lastLive || !firstReopened) throw new Error("Expected a request from each relaunched process");
		return {
			firstRequests: first.requests.length,
			stoppedLast:
				stoppedLast?.type === "message" && stoppedLast.message.role === "assistant"
					? stoppedLast.message.stopReason
					: undefined,
			recreatedRequests: recreated.requests.length,
			afterRecreated,
			lastLive,
			firstReopened,
		};
	}

	it("with the extension's resend and dedupe, the reopened first request continues the last live request", async () => {
		const run = await relaunches(true);
		const { lastLive, firstReopened } = run;
		expect({
			firstRequests: run.firstRequests,
			stoppedLast: run.stoppedLast,
			recreatedRequests: run.recreatedRequests,
			branchNotices: run.afterRecreated.noticeLabels.length,
			firstDifference: firstPromptDifference(lastLive, firstReopened),
			noticeCopiesLive: noticePlaces(lastLive).length,
			noticeReopened: noticePlaces(firstReopened),
			reopenedTail: texts(firstReopened).slice(-1),
		}).toEqual({
			firstRequests: 1,
			stoppedLast: "length",
			recreatedRequests: 2,
			branchNotices: 1,
			firstDifference: undefined,
			noticeCopiesLive: 1,
			// Wherever the live request placed its one copy, the reopened request places it there too.
			noticeReopened: noticePlaces(lastLive),
			reopenedTail: [RELAUNCHED_PROMPT],
		});
		expectReopenedContinues(lastLive, firstReopened);
	}, 60_000);

	it("with only the notice saved at session_start, the reopened first request continues the last live request", async () => {
		const run = await relaunches(false);
		const { lastLive, firstReopened } = run;
		expect({
			firstRequests: run.firstRequests,
			stoppedLast: run.stoppedLast,
			recreatedRequests: run.recreatedRequests,
			branchNotices: run.afterRecreated.noticeLabels.length,
			firstDifference: firstPromptDifference(lastLive, firstReopened),
			noticeLive: noticePlaces(lastLive),
			noticeReopened: noticePlaces(firstReopened),
			reopenedTail: texts(firstReopened).slice(-1),
		}).toEqual({
			firstRequests: 1,
			stoppedLast: "length",
			recreatedRequests: 2,
			branchNotices: 1,
			firstDifference: undefined,
			noticeLive: [LENGTH_STOPPED_TASK],
			noticeReopened: [LENGTH_STOPPED_TASK],
			reopenedTail: [RELAUNCHED_PROMPT],
		});
		expectReopenedContinues(lastLive, firstReopened);
	}, 60_000);

	it("a label on the notice still marks the notice the branch keeps", async () => {
		const run = await relaunches(false, { label: true });
		expect(run.afterRecreated.noticeLabels).toEqual([NOTICE_LABEL]);
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("a stopped turn that is the branch's last entry is dropped with no copy written", async () => {
		const run = await liveThenReopened("length-stop-last", turn => (turn === 1 ? emptyLengthStop(turn) : undefined), {
			nth: 1,
			notice: false,
		});
		expect(run.live.requests).toHaveLength(3);
		expectBranchKeptWithoutCopies(run, { marker: false });
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("the results of a dropped turn's tool calls leave with it, and the rows after them stay", async () => {
		using dir = TempDir.createSync("@pi-length-stop-tool-pair-");
		const sessionFile = await storeCutOffTurn(dir, { toolCall: true });
		const live = await runProcess(dir, sessionFile, recreatedNotice(true, false), session =>
			promptAndSettle(session, RECREATED_PROMPTS[0]),
		);
		const { branch, noticeLabels } = await storedBranch(live.sessionFile);
		const calls = new Set(
			branch.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant"
					? entry.message.content.flatMap(block => (block.type === "toolCall" ? [block.id] : []))
					: [],
			),
		);
		const reopened = await runProcess(dir, live.sessionFile, noExtension, session =>
			promptAndSettle(session, RELAUNCHED_PROMPT),
		);
		expect({
			resultsWithoutCall: branch.filter(
				entry =>
					entry.type === "message" && entry.message.role === "toolResult" && !calls.has(entry.message.toolCallId),
			).length,
			branchNotices: noticeLabels.length,
		}).toEqual({ resultsWithoutCall: 0, branchNotices: 1 });
		const lastLive = live.requests.at(-1);
		const firstReopened = reopened.requests[0];
		if (!lastLive || !firstReopened) throw new Error("Expected a request from each process");
		expectReopenedContinues(lastLive, firstReopened);
	}, 60_000);

	it("a recovery compaction that rolls back restores the turn once, after the rows saved after it", async () => {
		using dir = TempDir.createSync("@pi-length-stop-rollback-");
		const sessionFile = await storeCutOffTurn(dir, { toolCall: false });
		// The notice, and a hook that vetoes the recovery's compaction: the recovery restores the dropped turn.
		const noticeVetoingCompaction: ExtensionFactory = pi => {
			recreatedNotice(true, false)(pi);
			pi.on("session_before_compact", async () => ({ cancel: true }));
		};
		let liveTurns = -1;
		const live = await runProcess(dir, sessionFile, noticeVetoingCompaction, async session => {
			await promptAndSettle(session, RECREATED_PROMPTS[0]);
			liveTurns = session.agent.state.messages.filter(isCutOffTurn).length;
		});
		const { branch, noticeLabels } = await storedBranch(live.sessionFile);
		const manager = await SessionManager.open(live.sessionFile);
		const rebuilt = manager.buildSessionContext().messages;
		await manager.close();
		const reopened = await runProcess(dir, live.sessionFile, noExtension, session =>
			promptAndSettle(session, RELAUNCHED_PROMPT),
		);
		const turnAt = branch.findIndex(entry => entry.type === "message" && isCutOffTurn(entry.message));
		const noticeAt = branch.findIndex(entry => isNotice(entry, "entry"));
		expect({
			liveTurns,
			branchTurns: branch.filter(entry => entry.type === "message" && isCutOffTurn(entry.message)).length,
			rebuiltTurns: rebuilt.filter(isCutOffTurn).length,
			branchNotices: noticeLabels.length,
			turnAfterNotice: turnAt > noticeAt,
		}).toEqual({ liveTurns: 1, branchTurns: 1, rebuiltTurns: 1, branchNotices: 1, turnAfterNotice: true });
		const lastLive = live.requests.at(-1);
		const firstReopened = reopened.requests[0];
		if (!lastLive || !firstReopened) throw new Error("Expected a request from each process");
		expectReopenedContinues(lastLive, firstReopened);
	}, 60_000);
});

/**
 * One process whose first prompt gets `replies` (then text replies), with {@link watchEmptyReply} watching the `nth`
 * reply that wrote nothing, and a second prompt; then a reopened process and its prompt.
 */
async function liveThenReopened(
	name: string,
	replies: (turn: number) => Response | undefined,
	{ nth, notice, label = false }: { nth: number; notice: boolean; label?: boolean },
) {
	using dir = TempDir.createSync(`@pi-${name}-`);
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const before: string[] = [];
	const live = await runProcess(
		dir,
		undefined,
		noExtension,
		async session => {
			watchEmptyReply(session, nth, { notice, label, before });
			await promptAndSettle(session, LENGTH_STOPPED_TASK);
			await promptAndSettle(session, NEXT_PROMPT);
		},
		{ reply: turn => replies(turn) ?? answer(turn) },
	);
	const stored = await storedBranch(live.sessionFile);
	const copies = await copiedEntries(live.sessionFile);
	const reopened = await runProcess(dir, live.sessionFile, noExtension, session =>
		promptAndSettle(session, RELAUNCHED_PROMPT),
	);
	const lastLive = live.requests.at(-1);
	const firstReopened = reopened.requests[0];
	if (!lastLive || !firstReopened) throw new Error("Expected a request from each process");
	return { live, stored, copies, before, lastLive, firstReopened };
}

/**
 * A dropped turn that was the branch's last entry: the session file holds no copy of any entry, and the branch keeps
 * every entry before the turn, followed by the discard marker on a durable path and by no marker otherwise.
 */
function expectBranchKeptWithoutCopies(
	run: { copies: number; before: string[]; stored: { branch: SessionEntry[] } },
	{ marker }: { marker: boolean },
): void {
	const { branch } = run.stored;
	expect({
		copies: run.copies,
		kept: branch.slice(0, run.before.length).map(entry => entry.id),
		marker: isDiscardMarker(branch[run.before.length]),
	}).toEqual({ copies: 0, kept: run.before, marker });
}

describe("the empty-stop retry, which drops the empty stop durably", () => {
	const emptyStopThenText = (turn: number) => (turn === 1 ? thinkingOnlyStop(turn) : undefined);

	it("a row saved after the empty stop stays where the live context keeps it", async () => {
		const run = await liveThenReopened("empty-stop-row", emptyStopThenText, { nth: 1, notice: true });
		expect({
			branchNotices: run.stored.noticeLabels.length,
			noticeLive: noticePlaces(run.lastLive),
			noticeReopened: noticePlaces(run.firstReopened),
		}).toEqual({ branchNotices: 1, noticeLive: [LENGTH_STOPPED_TASK], noticeReopened: [LENGTH_STOPPED_TASK] });
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("an empty stop that is the branch's last entry gets the marker and no copy, and its retry reminder is stored", async () => {
		const run = await liveThenReopened("empty-stop-last", emptyStopThenText, { nth: 1, notice: false });
		expectBranchKeptWithoutCopies(run, { marker: true });
		expect(texts(run.firstReopened).filter(text => text.startsWith(EMPTY_STOP_REMINDER))).toHaveLength(1);
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("a label on a row saved after the empty stop still marks the row the branch keeps", async () => {
		const run = await liveThenReopened("empty-stop-label", emptyStopThenText, {
			nth: 1,
			notice: true,
			label: true,
		});
		expect(run.stored.noticeLabels).toEqual([NOTICE_LABEL]);
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);
});

describe("the length-retry cap, which drops the last of four empty length stops durably", () => {
	const fourEmptyLengthStops = (turn: number) => (turn <= 4 ? emptyLengthStop(turn) : undefined);

	it("a row saved after the capped stop stays where the live context keeps it", async () => {
		const run = await liveThenReopened("length-cap-row", fourEmptyLengthStops, { nth: 4, notice: true });
		expect({
			requests: run.live.requests.length,
			branchNotices: run.stored.noticeLabels.length,
			noticeLive: noticePlaces(run.lastLive),
			noticeReopened: noticePlaces(run.firstReopened),
		}).toEqual({
			requests: 5,
			branchNotices: 1,
			noticeLive: [LENGTH_STOPPED_TASK],
			noticeReopened: [LENGTH_STOPPED_TASK],
		});
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("a capped stop that is the branch's last entry gets the marker and no copy", async () => {
		const run = await liveThenReopened("length-cap-last", fourEmptyLengthStops, { nth: 4, notice: false });
		expect(run.live.requests).toHaveLength(5);
		expectBranchKeptWithoutCopies(run, { marker: true });
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);

	it("a label on a row saved after the capped stop still marks the row the branch keeps", async () => {
		const run = await liveThenReopened("length-cap-label", fourEmptyLengthStops, {
			nth: 4,
			notice: true,
			label: true,
		});
		expect(run.stored.noticeLabels).toEqual([NOTICE_LABEL]);
		expectReopenedContinues(run.lastLive, run.firstReopened);
	}, 60_000);
});

/**
 * No recovery drops a turn that a compaction entry follows (each drop either checks that the turn is newer than the
 * branch's latest compaction, or runs at the end of the run that wrote the turn, before any compaction), so these
 * rows move the branch past a stopped turn and copy the rows after it as the recoveries do, on a session file that
 * holds a compaction after the turn. A copied compaction keeps the region it kept: the reopened session builds what
 * the session built before the move, without the dropped turn.
 */
describe("a compaction entry among the rows copied past a dropped turn", () => {
	/** What a message carries into the context, for comparing two contexts. */
	function describeMessage(message: AgentMessage): string {
		if (message.role === "compactionSummary") return `summary:${message.summary}`;
		if (message.role === "assistant") return `assistant:${message.stopReason}`;
		if (message.role === "custom") return `custom:${message.customType}`;
		if (message.role === "user") return `user:${typeof message.content === "string" ? message.content : ""}`;
		return message.role;
	}

	/**
	 * A session file holding a prompt, a stopped turn, the notice and a compaction whose kept region `keep` names (for
	 * `replayThroughTurn`, a native Anthropic summary that replayed through the turn, whose kept region starts after
	 * it): the context built before and after the branch moves past the stopped turn and copies the notice and the
	 * compaction.
	 */
	async function copiedPastStoppedTurn(keep: "notice" | "turn" | "replayThroughTurn") {
		using dir = TempDir.createSync("@pi-copied-compaction-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		const now = Date.now();
		const promptId = manager.appendMessage({ role: "user", content: LENGTH_STOPPED_TASK, timestamp: now });
		const turnId = manager.appendMessage({
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 5,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "length",
			timestamp: now + 1,
		});
		const noticeId = manager.appendCustomMessageEntry(
			NOTICE_TYPE,
			NOTICE,
			true,
			{ id: NOTICE_ID },
			undefined,
			now + 2,
		);
		manager.appendCompaction(
			"The plan so far.",
			undefined,
			keep === "notice" ? noticeId : keep === "turn" ? turnId : "",
			1000,
			keep === "replayThroughTurn"
				? {
						providerReplayThroughEntryId: turnId,
						preserveData: { anthropicCompaction: { provider: "anthropic", content: "The plan so far." } },
					}
				: {},
		);
		const before = manager.buildSessionContext().messages.map(describeMessage);
		const rows = manager.getBranch().slice(-2);
		manager.branch(promptId);
		manager.appendEntryCopies(rows);
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const reopened = await SessionManager.open(file);
		const after = reopened.buildSessionContext().messages.map(describeMessage);
		await reopened.close();
		await manager.close();
		return { before, after };
	}

	it("a copied compaction that kept the copied notice keeps the notice's copy", async () => {
		const { before, after } = await copiedPastStoppedTurn("notice");
		expect(after).toEqual(before);
		expect(after).toContain(`custom:${NOTICE_TYPE}`);
	}, 60_000);

	it("a copied compaction that kept from the dropped turn keeps from the first row after it", async () => {
		const { before, after } = await copiedPastStoppedTurn("turn");
		expect(after).toEqual(before.filter(message => message !== "assistant:length"));
		expect(after).toContain(`custom:${NOTICE_TYPE}`);
	}, 60_000);

	it("a copied compaction that replayed through the dropped turn replays through the entry before it", async () => {
		const { before, after } = await copiedPastStoppedTurn("replayThroughTurn");
		expect(after).toEqual(before);
		expect(after).toContain(`custom:${NOTICE_TYPE}`);
	}, 60_000);
});

/** A shake record names the entries it shortens by id, so its copy on the branch names their copies. */
describe("a shake among the rows copied past a dropped turn", () => {
	const OUTPUT = "full output ".repeat(100);

	it("shortens the copies, keeps shortening a row the branch kept, and leaves the originals as they were", async () => {
		using dir = TempDir.createSync("@pi-copied-shake-");
		const open = { suppressBreadcrumb: true };
		const manager = SessionManager.create(dir.path(), dir.join("sessions"), undefined, open);
		const reply = (call: string, path = call) => ({
			...assistantMsg(""),
			content: [{ type: "toolCall" as const, id: call, name: "read", arguments: { path } }],
			stopReason: "toolUse" as const,
		});
		const result = (call: string) => ({
			role: "toolResult" as const,
			toolCallId: call,
			toolName: "read",
			content: [{ type: "text" as const, text: OUTPUT }],
			isError: false,
			timestamp: 2,
		});
		manager.appendMessage(reply("kept"));
		const keptResult = manager.appendMessage(result("kept"));
		const dropped = manager.appendMessage({ ...assistantMsg("cut off"), stopReason: "length" });
		const firstReply = manager.appendMessage(reply("first", OUTPUT));
		const firstResult = manager.appendMessage(result("first"));
		const lastReply = manager.appendMessage(reply("last"));
		const lastResult = manager.appendMessage(result("last"));
		await manager.appendShakeDelta({
			at: 5,
			ops: [
				{ kind: "prune", entryId: keptResult, toolCallId: "kept", notice: "kept: pruned" },
				{
					kind: "toolExchange",
					entryId: firstResult,
					assistantId: firstReply,
					toolCallId: "first",
					toolName: "read",
					callTokens: 40,
					level: "elide",
					replacement: "first: collapsed",
					replacementTokens: 2,
				},
				{
					kind: "toolResult",
					entryId: lastResult,
					toolCallId: "last",
					digest: Bun.hash.wyhash(OUTPUT, 0n).toString(16),
					level: "elide",
					replacement: "last: elided",
					replacementTokens: 2,
				},
			],
			anchor: {
				entryId: lastReply,
				tokensRemoved: 70,
				contextSnapshot: { promptTokens: 900, nonMessageTokens: 100 },
			},
		});
		const shaken = manager.getLeafId()!;
		const record = JSON.stringify(manager.getEntry(shaken));
		const before = manager.buildSessionContext().messages.filter(message => message.role !== "user");

		await manager.discardEntryDurably(dropped, manager.getBranch().slice(3));
		const after = manager.buildSessionContext().messages;
		expect(after).toEqual(before.filter(message => message.role !== "assistant" || message.stopReason !== "length"));
		expect(JSON.stringify(after)).not.toContain(OUTPUT);
		expect(JSON.stringify(manager.getEntry(shaken))).toBe(record);
		await manager.close();

		const reopened = await SessionManager.open(manager.getSessionFile()!, undefined, undefined, open);
		expect(JSON.parse(JSON.stringify(reopened.buildSessionContext().messages))).toEqual(
			JSON.parse(JSON.stringify(after)),
		);
		await reopened.close();
	});
});

/** The record of the first answer a selector's fallback gave names its model change by id, so its copy names the copy. */
it("a copied model change stays the one its copied record says a fallback served", () => {
	const manager = SessionManager.inMemory();
	const prompt = manager.appendMessage({ role: "user", content: "go", timestamp: 1 });
	const change = manager.appendModelChange("provider/model", "default");
	const served = manager.appendCustomEntry(SELECTOR_FALLBACK_SERVED_ENTRY_TYPE, { entryId: change });
	expect(manager.getAfterLastModelChange()).toEqual({ served: true, noticed: false });

	const rows = manager.getBranch().slice(1);
	manager.branch(prompt);
	manager.appendEntryCopies(rows);
	expect(manager.getAfterLastModelChange()).toEqual({ served: true, noticed: false });
	expect(manager.getEntry(served)).toMatchObject({ data: { entryId: change } });
});

/** The usage a cache refresh records (`model_usage` with `cacheRefresh`): it read the cached prompt. */
const REFRESH_USAGE = {
	input: 3,
	output: 1,
	cacheRead: 4096,
	cacheWrite: 0,
	totalTokens: 4100,
	cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0, total: 0.06 },
};

/**
 * Saves a cache refresh's record after the session's leaf, as the cache warmer does after a refresh that read the
 * cached prompt (`AgentSession`'s `#recordCacheWarmUsage`), sent at `sentAt`; returns its id.
 */
function saveCacheRefresh(
	sessionManager: SessionManager,
	model: { api: string; provider: string; id: string },
	sentAt: number,
): string {
	const id = sessionManager.appendModelUsage(
		{
			purpose: "cache-warm",
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: REFRESH_USAGE,
			stopReason: "stop",
			cacheRefresh: { sentAt, hit: true },
		},
		{ sessionId: sessionManager.getSessionId(), parentId: sessionManager.getLeafId() },
	);
	if (!id) throw new Error("Expected the cache refresh's record");
	return id;
}

/** `total` less `usage`, the usage of a reply sent after the copy: what the total held before that reply. */
function withoutReply(
	total: UsageStatistics,
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } },
) {
	return {
		input: total.input - usage.input,
		output: total.output - usage.output,
		cacheRead: total.cacheRead - usage.cacheRead,
		cacheWrite: total.cacheWrite - usage.cacheWrite,
		cost: total.cost - usage.cost.total,
	};
}

/** The token and cost fields of `total`, to compare with {@link withoutReply}. */
function tokensAndCost(total: UsageStatistics) {
	return {
		input: total.input,
		output: total.output,
		cacheRead: total.cacheRead,
		cacheWrite: total.cacheWrite,
		cost: total.cost,
	};
}

interface CacheTouch {
	touchedAt: number | undefined;
	refreshMissed: boolean;
}

/** What the prompt cache status reads from the branch: when the cached prompt was last touched, and whether a refresh missed. */
function cacheTouch(session: AgentSession): CacheTouch | undefined {
	const status = session.getPromptCacheStatus();
	return status && { touchedAt: status.touchedAt, refreshMissed: status.reason?.kind === "refresh-missed" };
}

/**
 * A copy of a row that carries usage (a cache refresh's `model_usage` record) keeps that usage, so the cache reader
 * reads the refresh from the branch as before, and names its original (`copyOf`), so the session's usage totals
 * count the call once: before the drop, after it and after a reopen.
 */
describe("a usage row copied past a dropped turn", () => {
	it("a rolled-back recovery compaction counts the restored non-empty turn once, including after a reopen", async () => {
		using dir = TempDir.createSync("@pi-restored-turn-usage-");
		const sessionFile = await storeCutOffTurn(dir, { toolCall: false, text: "I started the plan." });
		let current: AgentSession | undefined;
		let before: UsageStatistics | undefined;
		let atDrop: UsageStatistics | undefined;
		let restored: UsageStatistics | undefined;
		let reopened: UsageStatistics | undefined;
		let reopenedTurn: SessionEntry | undefined;
		let active: SessionStats | undefined;
		let compactions = 0;
		let turnAbsentDuringCompaction = false;
		const vetoCompaction: ExtensionFactory = pi => {
			recreatedNotice(true, false)(pi);
			pi.on("session_before_compact", async () => ({ cancel: true }));
			pi.on("before_provider_request", async () => {
				if (!current) throw new Error("Expected the session before its request");
				// Read the restored branch before another reply can add its own usage.
				restored = current.sessionManager.getUsageStatistics();
				active = current.getSessionStats();
				await current.sessionManager.flush();
				const file = current.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected the restored session's file");
				const reloaded = await SessionManager.open(file);
				try {
					reopened = reloaded.getUsageStatistics();
					reopenedTurn = reloaded
						.getBranch()
						.find(entry => entry.type === "message" && isCutOffTurn(entry.message));
				} finally {
					await reloaded.close();
				}
			});
		};
		await runProcess(dir, sessionFile, vetoCompaction, async session => {
			current = session;
			before = session.sessionManager.getUsageStatistics();
			session.subscribe(event => {
				if (event.type !== "auto_compaction_start" || event.reason !== "incomplete") return;
				compactions++;
				atDrop = session.sessionManager.getUsageStatistics();
				turnAbsentDuringCompaction = !session.sessionManager
					.getBranch()
					.some(entry => entry.type === "message" && isCutOffTurn(entry.message));
			});
			const original = session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && isCutOffTurn(entry.message));
			if (original?.type !== "message") throw new Error("Expected the stopped turn");
			await promptAndSettle(session, RECREATED_PROMPTS[0]);
			expect({ compactions, turnAbsentDuringCompaction }).toEqual({
				compactions: 1,
				turnAbsentDuringCompaction: true,
			});
			expect(before).toMatchObject({ input: 190_000, output: 128, totalTokens: 190_128 });
			expect({ atDrop, restored, reopened }).toEqual({ atDrop: before, restored: before, reopened: before });
			expect(active).toMatchObject({
				assistantMessages: 1,
				tokens: { input: 190_000, output: 128, total: 190_128 },
			});
			const copy = session.sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && isCutOffTurn(entry.message));
			expect(copy?.copyOf).toBe(original.copyOf ?? original.id);
			expect(JSON.stringify(copy?.type === "message" ? copy.message : undefined)).toBe(
				JSON.stringify(original.message),
			);
			expect(reopenedTurn?.copyOf).toBe(original.copyOf ?? original.id);
			expect(reopenedTurn?.type === "message" ? reopenedTurn.message : undefined).toEqual(original.message);
		});
	}, 60_000);

	it("on the recovery of a stopped turn: the totals and the cache refresh's touch hold across the drop and a reopen", async () => {
		using dir = TempDir.createSync("@pi-copied-usage-recovery-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		let sentAt = 0;
		let refreshId = "";
		const first = await runProcess(
			dir,
			undefined,
			noExtension,
			async session => {
				await promptAndSettle(session, NEXT_PROMPT);
				await promptAndSettle(session, LENGTH_STOPPED_TASK);
				const model = session.model;
				if (!model) throw new Error("Expected the session's model");
				sentAt = Date.now();
				refreshId = saveCacheRefresh(session.sessionManager, model, sentAt);
			},
			{
				// The first reply writes the prompt cache; the second stops empty at its limit and reports no token.
				reply: turn =>
					turn === 1 ? answer(turn, { cacheWriteTokens: 100 }) : emptyLengthStop(turn, { noUsage: true }),
				settings: { "compaction.enabled": false },
			},
		);
		let current: AgentSession | undefined;
		let atDrop: { usage: UsageStatistics; stats: SessionStats["tokens"]; cost: number } | undefined;
		let before:
			| { usage: UsageStatistics; stats: SessionStats["tokens"]; cost: number; cache: CacheTouch | undefined }
			| undefined;
		let liveEnd: UsageStatistics | undefined;
		let reply: AgentMessage | undefined;
		await runProcess(
			dir,
			first.sessionFile,
			noExtension,
			async session => {
				current = session;
				const stats = session.getSessionStats();
				before = {
					usage: session.sessionManager.getUsageStatistics(),
					stats: stats.tokens,
					cost: stats.cost,
					cache: cacheTouch(session),
				};
				// The prompt's recovery drops the stopped turn and copies the refresh's record after its parent.
				await promptAndSettle(session, RECREATED_PROMPTS[0]);
				liveEnd = session.sessionManager.getUsageStatistics();
				reply = session.agent.state.messages.at(-1);
			},
			{
				// The prompt's request goes out after the drop: what the totals held then, before its reply.
				reply: turn => {
					if (current) {
						const stats = current.getSessionStats();
						atDrop = {
							usage: current.sessionManager.getUsageStatistics(),
							stats: stats.tokens,
							cost: stats.cost,
						};
					}
					return answer(turn);
				},
			},
		);
		let after: CacheTouch | undefined;
		let reopened: UsageStatistics | undefined;
		const relaunched = await runProcess(dir, first.sessionFile, noExtension, async session => {
			after = cacheTouch(session);
			reopened = session.sessionManager.getUsageStatistics();
		});
		const stored = await SessionManager.open(relaunched.sessionFile);
		try {
			const copies = stored.getBranch().filter(entry => entry.type === "model_usage" && entry.copyOf !== undefined);
			if (!before || !atDrop || !liveEnd || !reopened || reply?.role !== "assistant") {
				throw new Error("Expected each reading");
			}
			expect({
				copies: copies.map(entry => entry.copyOf),
				originalOffBranch:
					stored.getEntries().some(entry => entry.id === refreshId) &&
					!stored.getBranch().some(entry => entry.id === refreshId),
				usageAtDrop: atDrop.usage,
				statsAtDrop: { tokens: atDrop.stats, cost: atDrop.cost },
				reopened,
				cacheBefore: before.cache,
				cacheAfter: after,
			}).toEqual({
				copies: [refreshId],
				originalOffBranch: true,
				usageAtDrop: before.usage,
				// The branch window holds the copy, not the original: the session stats count it once too.
				statsAtDrop: { tokens: before.stats, cost: before.cost },
				reopened: liveEnd,
				cacheBefore: { touchedAt: sentAt, refreshMissed: false },
				cacheAfter: { touchedAt: sentAt, refreshMissed: false },
			});
			// The one active refresh read 4096 cached tokens: neither zero nor two requests may count.
			expect(atDrop.stats.cacheRead).toBe(4096);
			const beforeReply = withoutReply(reopened, reply.usage);
			expect({ ...beforeReply, cost: undefined }).toEqual({ ...tokensAndCost(before.usage), cost: undefined });
			expect(beforeReply.cost).toBeCloseTo(before.usage.cost, 10);
		} finally {
			await stored.close();
		}
	}, 60_000);

	it("a copy of a copy names the first original, and a branched session that holds only a copy counts it once", async () => {
		using dir = TempDir.createSync("@pi-copied-usage-repeat-");
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		let reopened: SessionManager | undefined;
		let fork: SessionManager | undefined;
		let reopenedFork: SessionManager | undefined;
		let forkOfFork: SessionManager | undefined;
		try {
			const now = Date.now();
			const promptId = manager.appendMessage({ role: "user", content: LENGTH_STOPPED_TASK, timestamp: now });
			manager.appendMessage({
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "length",
				timestamp: now + 1,
			});
			const refreshId = saveCacheRefresh(
				manager,
				{ api: "anthropic-messages", provider: "anthropic", id: "claude-opus-5-5" },
				now + 2,
			);
			const total = manager.getUsageStatistics();
			// A recovery moves the branch back past the turn and copies the refresh's record; a later one copies that copy.
			const copyOnce = (id: string): SessionEntry => {
				const entry = manager.getEntry(id);
				if (!entry) throw new Error(`Expected entry ${id}`);
				manager.branch(promptId);
				manager.appendEntryCopies([entry]);
				const copy = manager.getEntry(manager.getLeafId() ?? "");
				if (!copy) throw new Error("Expected the copy");
				return copy;
			};
			const first = copyOnce(refreshId);
			const second = copyOnce(first.id);
			const live = manager.getUsageStatistics();
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			reopened = await SessionManager.open(file);
			// A branched session (`/fork` from the second copy) holds the copy and not its original.
			fork = await SessionManager.open(file);
			fork.createBranchedSession(second.id);
			await fork.ensureOnDisk();
			await fork.flush();
			const forkFile = fork.getSessionFile();
			if (!forkFile || forkFile === file) throw new Error("Expected the branched session's own file");
			reopenedFork = await SessionManager.open(forkFile);
			const forkUsage = tokensAndCost(reopenedFork.getUsageStatistics());
			reopenedFork.createBranchedSession(second.id);
			await reopenedFork.ensureOnDisk();
			await reopenedFork.flush();
			const forkOfForkFile = reopenedFork.getSessionFile();
			if (!forkOfForkFile) throw new Error("Expected the second fork");
			forkOfFork = await SessionManager.open(forkOfForkFile);
			expect({
				marks: [first.copyOf, second.copyOf],
				storedMarks: [reopened.getEntry(first.id)?.copyOf, reopened.getEntry(second.id)?.copyOf],
				live,
				reopened: reopened.getUsageStatistics(),
				forkHoldsOriginal: reopenedFork.getEntry(refreshId) !== undefined,
				fork: forkUsage,
				forkOfFork: tokensAndCost(forkOfFork.getUsageStatistics()),
			}).toEqual({
				marks: [refreshId, refreshId],
				storedMarks: [refreshId, refreshId],
				live: total,
				reopened: total,
				forkHoldsOriginal: false,
				fork: { input: 3, output: 1, cacheRead: 4096, cacheWrite: 0, cost: 0.06 },
				forkOfFork: { input: 3, output: 1, cacheRead: 4096, cacheWrite: 0, cost: 0.06 },
			});
		} finally {
			await forkOfFork?.close();
			await reopenedFork?.close();
			await fork?.close();
			await reopened?.close();
			await manager.close();
		}
	}, 60_000);

	it("does not count an orphaned fork copy again when a later recovery copies it", async () => {
		using dir = TempDir.createSync("@pi-copied-usage-orphan-");
		await Bun.write(dir.join("models.yml"), gatewayModelsYml());
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		try {
			const now = Date.now();
			manager.appendMessage({ role: "user", content: LENGTH_STOPPED_TASK, timestamp: now });
			const stoppedId = manager.appendMessage({
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "length",
				timestamp: now + 1,
			});
			manager.appendCustomEntry("later-turn");
			const originalId = saveCacheRefresh(
				manager,
				{ api: "anthropic-messages", provider: "anthropic", id: "claude-opus-5-5" },
				now + 2,
			);
			const original = manager.getEntry(originalId);
			if (!original) throw new Error("Expected the usage entry");
			// A previous drop keeps the earlier stopped turn, then copies the refresh after it.
			manager.branch(stoppedId);
			manager.appendEntryCopies([original]);
			const copyId = manager.getLeafId();
			if (!copyId) throw new Error("Expected the first copy");
			await manager.ensureOnDisk();
			await manager.flush();
			manager.createBranchedSession(copyId);
			await manager.ensureOnDisk();
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected the fork file");
			const before = manager.getUsageStatistics();
			let atDrop = before;
			let current: AgentSession | undefined;
			const live = await runProcess(
				dir,
				file,
				noExtension,
				async session => {
					current = session;
					await promptAndSettle(session, RECREATED_PROMPTS[0]);
				},
				{
					reply: turn => {
						if (current) atDrop = current.sessionManager.getUsageStatistics();
						return answer(turn);
					},
				},
			);
			const reopened = await SessionManager.open(live.sessionFile);
			try {
				expect({
					originalAbsent: reopened.getEntry(originalId) === undefined,
					before: before.cost,
					after: atDrop.cost,
				}).toEqual({
					originalAbsent: true,
					before: 0.06,
					after: 0.06,
				});
			} finally {
				await reopened.close();
			}
		} finally {
			await manager.close();
		}
	}, 60_000);
});
