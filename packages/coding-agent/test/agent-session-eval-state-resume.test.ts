import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isEvalStateContext } from "@oh-my-pi/pi-coding-agent/eval/state";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();
const sessionDir = () => path.join(harness.cwd, "sessions");

/** Records one call of tool `name`, as a process that started it would persist it. */
function appendToolCall(manager: SessionManager, id: string, name: string, args: Record<string, unknown>): void {
	const call = { type: "toolCall" as const, id, name, arguments: args };
	manager.appendMessage(assistantMessage([call], { stopReason: "toolUse" }));
}

/** Records one call of tool `name` and its result, as a process that ran it would persist them. */
function appendToolTurn(
	manager: SessionManager,
	id: string,
	name: string,
	args: Record<string, unknown>,
	output: string,
): void {
	appendToolCall(manager, id, name, args);
	manager.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: Date.now(),
	});
}

/** Records one `eval` call and its result, as a process that ran eval would persist them. */
function appendEval(manager: SessionManager, id: string): void {
	appendToolTurn(manager, id, "eval", { code: "print(6*7)" }, "42");
}

/** Flushes `seed` to its session file and closes it; returns the file. */
async function persistSeed(seed: SessionManager): Promise<string> {
	await seed.flush();
	const file = seed.getSessionFile();
	if (!file) throw new Error("Expected a persisted session");
	await seed.close();
	return file;
}

/** Persists a session with one user message and an `eval` call; returns its file. */
async function seedSession(content: UserMessage["content"] = "use eval"): Promise<string> {
	const seed = SessionManager.create(harness.cwd, sessionDir());
	seed.appendMessage(userMessage(content));
	appendEval(seed, "eval-1");
	return persistSeed(seed);
}

/** One omp process on the session file: reopen it and wire an eval-capable session. */
async function openProcess(file: string, label: string) {
	const manager = await SessionManager.open(file, sessionDir());
	const { session, mock } = harness.create({
		mock: { provider: "anthropic", handler: { content: ["OK"] } },
		sessionManager: manager,
		messages: manager.buildSessionContext().messages,
		agent: { convertToLlm },
		config: {
			evalToolSession: {
				cwd: harness.cwd,
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => file,
				getSessionSpawns: () => null,
				getEvalSessionId: () => `eval-resume-${label}`,
			},
		},
	});
	const prompt = async (text: string): Promise<Message[]> => {
		await session.prompt(text);
		await session.waitForIdle();
		await manager.flush();
		return structuredClone(mock.calls.at(-1)!.context.messages);
	};
	return { session, manager, prompt };
}

function expectPrefix(request: Message[], previous: Message[]): void {
	const strip = (messages: Message[]) => messages.map(message => ({ role: message.role, content: message.content }));
	expect(strip(request).slice(0, previous.length)).toEqual(strip(previous));
}

// #15736: each process resuming `eval` history must resend the previous process's request as a prefix, or the prompt
// cache misses from the eval-state-context slot on. That includes a snapshot an in-process history rewrite (shake,
// prune, dropping images) appended; eval run after the last snapshot still gets a fresh one.
it("keeps every process's request as the next resumed request's prefix", async () => {
	const file = await seedSession([
		{ type: "text", text: "use eval on this screenshot" },
		{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
	]);
	const live = await openProcess(file, "live");
	await live.prompt("Reply OK 1.");
	appendEval(live.manager, "eval-2");
	expect((await live.session.dropImages()).removed).toBe(1);
	const liveRequest = await live.prompt("Reply OK 2.");
	const snapshot = liveRequest.findIndex(
		(message, index) => index > 0 && liveRequest[index - 1]?.role === "toolResult" && message.role === "developer",
	);
	expect(snapshot).toBeGreaterThan(0);
	await live.manager.close();

	// One `omp -p --continue` process: prompt once, optionally record an eval call.
	const runProcess = async (label: string, evalCallId?: string): Promise<Message[]> => {
		const proc = await openProcess(file, label);
		const request = await proc.prompt(`Reply OK ${label}.`);
		if (evalCallId) appendEval(proc.manager, evalCallId);
		await proc.manager.flush();
		await proc.manager.close();
		return request;
	};
	const third = await runProcess("3", "eval-3");
	const fourth = await runProcess("4");
	const fifth = await runProcess("5");
	expectPrefix(third, liveRequest);
	expectPrefix(fourth, third);
	expectPrefix(fifth, fourth);
	const evalResult = fourth.findIndex(message => message.role === "toolResult" && message.toolCallId === "eval-3");
	expect(fourth[evalResult + 1]?.role).toBe("developer");
});

// Tree navigation persists the snapshot its rebuild appends; revisiting a node must reuse that entry, not add
// another hidden sibling and move the leaf onto it.
it("adds no snapshot entries when the tree revisits a node", async () => {
	const live = await openProcess(await seedSession(), "tree");
	await live.prompt("Reply OK 1.");
	const entries = live.manager.getEntries();
	const evalResult = entries.find(entry => entry.type === "message" && entry.message.role === "toolResult")!;
	const prompt = entries.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
	const snapshotEntries = () =>
		live.manager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "eval-state-context");
	const before = snapshotEntries().length;

	for (let visit = 0; visit < 3; visit++) {
		await live.session.navigateTree(prompt.id);
		await live.session.navigateTree(evalResult.id);
	}
	expect(snapshotEntries()).toHaveLength(before);
	expect(snapshotEntries().map(entry => entry.id)).toContain(live.manager.getLeafId() ?? "");
});

/** A switch that rolls back must leave the target session's journal as it found it. */
it("writes no snapshot into the target of a failed session switch", async () => {
	const targetFile = await seedSession();
	const before = await Bun.file(targetFile).text();
	const live = await openProcess(await seedSession("other"), "switch");
	spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
		new Error("forced switch failure"),
	);

	await expect(live.session.switchSession(targetFile, { onCwdChange: async () => true })).rejects.toThrow(
		"forced switch failure",
	);
	expect(await Bun.file(targetFile).text()).toBe(before);
});

/** Larger than any value a cold entry keeps in memory. */
const BODY = "x".repeat(4096);

/**
 * Tool turns before the cut: more than the cold store's cache of read records holds (8), so a walk that reads each
 * turn's body reads records back from the store however often it ran before.
 */
const COLD_TURNS = 12;

/** The tool call that ends a seeded history before its cut. */
type LastCall = "eval" | "interrupted-eval" | "read";

/**
 * Seeds a session file whose history before its compaction's cut holds {@link COLD_TURNS} turns with large bodies
 * and then one tool call: `eval` and its result, `eval` without one (its process died while the call ran), or `read`.
 */
async function seedColdHistory(last: LastCall): Promise<string> {
	const seed = SessionManager.create(harness.cwd, sessionDir());
	for (let turn = 0; turn < COLD_TURNS; turn++) {
		seed.appendMessage(userMessage(`question ${turn} ${BODY}`));
		appendToolTurn(seed, `read-${turn}`, "read", { path: `file-${turn}.ts` }, `contents ${turn} ${BODY}`);
	}
	if (last === "eval") appendEval(seed, "eval-cold");
	else if (last === "interrupted-eval") appendToolCall(seed, "eval-cold", "eval", { code: "print(6*7)" });
	else appendToolTurn(seed, "read-last", "read", { path: "last.ts" }, `contents ${BODY}`);
	const keep = seed.appendMessage(userMessage("keep"));
	seed.appendCompaction(`summary ${BODY}`, undefined, keep, 1000);
	return persistSeed(seed);
}

/**
 * A resumed session holds its history before the compaction's cut cold, in the store. Whether that history ran
 * `eval` (a fresh process then says the eval state was not restored) is checked at every display-context rebuild and
 * twice per compaction; a call whose process died while it ran left no result, so only the call tells it. If this
 * regresses, each check reads back every cold assistant turn, and a long session's memory climbs at each compaction;
 * or a resumed session whose last process died in an `eval` call tells the model nothing of the state it lost.
 */
for (const [last, history] of [
	["eval", "with an eval call"],
	["interrupted-eval", "with an interrupted eval call that left no result"],
	["read", "without an eval call"],
] as const) {
	it(`tells cold history ${history} apart without reading a cold record back`, async () => {
		const proc = await openProcess(await seedColdHistory(last), `cold-${last}`);
		const lastCall = proc.manager
			.getBranchView()
			.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
		expect(lastCall !== undefined && isColdEntry(lastCall)).toBe(true);

		const before = proc.manager.coldStoreStats().materializations;
		const snapshot = proc.session.buildDisplaySessionContext().messages.find(isEvalStateContext);
		expect(proc.manager.coldStoreStats().materializations).toBe(before);
		if (last === "read") expect(snapshot).toBeUndefined();
		else expect(snapshot?.content).toContain("were not restored");
	});
}
