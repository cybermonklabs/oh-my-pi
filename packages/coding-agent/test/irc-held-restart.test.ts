/**
 * A peer's IRC message that reaches a finished subagent while its turn runs, so the subagent's IRC bridge queues it
 * as an interrupt; the turn ends on a `model_cooldown` route stop without answering it; then the omp process ends,
 * as its exit tears the agents down (`AgentLifecycleManager.dispose`) or by SIGKILL, and a new process reopens the
 * subagent's transcript. Each process is a run of test/fixtures/irc-held-restart.ts.
 *
 * When the subagent hands the queued message back to the IRC bus after the route stop, its session first writes it
 * into its transcript without a turn, as a dispose does, so the revived subagent's next turn has the message even when
 * no dispose runs. Nothing re-delivers it and the IRC bus keeps nothing across processes: in the new process no agent
 * owes the sender a reply, and the sender's `wait` says so at once.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = path.join(import.meta.dir, "fixtures/irc-held-restart.ts");
/** The text of every reply-wait result that finds no agent owing one. */
const NOTHING_OWED = "no agent you messaged this run owes a reply";

/** What the subagent's live session and the bus say about the peer's messages (the fixture's `Owed`). */
const owed = type({
	ircWakesPending: "boolean",
	queuedFromPeer: "boolean",
	queuedSenders: "string[]",
	unansweredByPeer: "string[]",
	busHolds: "boolean | null",
	mailbox: "number",
});
const peerWait = type({ text: "string", useless: "boolean", ms: "number" });
/** The first process's report: the message reached the subagent, the process ended, and where the message is now. */
const holdReport = type({
	pid: "number",
	journal: "string",
	receipts: "string[]",
	stop: "string | null",
	secondInRequests: "boolean",
	beforeExit: owed,
	waitBeforeExit: peerWait,
	journalAtExit: { entries: "string[]" },
});
/** The new process's report: the transcript it read, the revived subagent, the peer's wait and a fresh message's turn. */
const reopenReport = type({
	pid: "number",
	journalAtOpen: { entries: "string[]" },
	contextHasSecond: "boolean",
	afterRevive: owed,
	requestsAfterRevive: "number",
	wait: peerWait,
	fresh: { receipt: "string", requests: "number", sawSecond: "boolean", sawFresh: "boolean" },
});

/**
 * Runs one fixture process under `root` and returns its JSON line. The process exits with code 0, or, when `killed`,
 * ends by SIGKILL (the fixture's `kill` exit).
 */
async function phase(root: string, args: string[], killed = false): Promise<unknown> {
	const child = Bun.spawn([process.execPath, fixture, ...args], {
		cwd: path.join(import.meta.dir, "../../.."),
		env: { ...process.env, HOME: path.join(root, "home"), PI_CODING_AGENT_DIR: path.join(root, "home/.omp/agent") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (killed) expect(child.signalCode, stderr.slice(-4_000)).toBe("SIGKILL");
	else expect(code, stderr.slice(-4_000)).toBe(0);
	return JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
}

/** The process the message reached, ended by `exit` (the fixture's), then the process that reopens the transcript. */
async function restart(root: string, exit: "release" | "kill" = "release") {
	const hold = holdReport.assert(await phase(root, ["hold", root, "stop", exit], exit === "kill"));
	// The scenario: the second message reached the running turn as an interrupt, and the turn ended on its stop.
	expect(hold.receipts).toEqual(["woken", "injected"]);
	expect(hold.stop).toBe("model_cooldown");
	expect(hold.secondInRequests).toBe(false);
	const reopen = reopenReport.assert(await phase(root, ["reopen", root, hold.journal]));
	expect(reopen.pid).not.toBe(hold.pid);
	return { hold, reopen };
}

describe("a peer message queued in a subagent whose turn ended on a route stop, across a process restart", () => {
	// If this regresses, the message lives only in the old process's memory: the new process has no trace of it, and
	// the subagent never answers it, even when it runs again.
	it("is in the subagent's transcript, and the revived subagent's next turn has it", async () => {
		using temp = TempDir.createSync("@irc-held-restart-kept-");
		const { hold, reopen } = await restart(temp.path());

		expect(hold.journalAtExit.entries.length).toBeGreaterThan(0);
		expect(reopen.journalAtOpen.entries.length).toBeGreaterThan(0);
		expect(reopen.contextHasSecond).toBe(true);
		expect(reopen.fresh).toMatchObject({ receipt: "woken", sawFresh: true, sawSecond: true });
	}, 120_000);

	// If this regresses, a crash (SIGKILL, an out-of-memory kill) loses the message: no exit runs a dispose that would
	// write it, so only the record the hand-back to the bus wrote keeps it.
	it("is in the subagent's transcript after a SIGKILL, and the revived subagent's next turn has it", async () => {
		using temp = TempDir.createSync("@irc-held-restart-kill-");
		const { hold, reopen } = await restart(temp.path(), "kill");

		expect(hold.journalAtExit.entries.length).toBeGreaterThan(0);
		expect(reopen.journalAtOpen.entries.length).toBeGreaterThan(0);
		expect(reopen.contextHasSecond).toBe(true);
		expect(reopen.fresh).toMatchObject({ receipt: "woken", sawFresh: true, sawSecond: true });
	}, 120_000);

	// If this regresses, the sender's `wait` in the new process waits for a reply that cannot come: nothing there
	// delivers the old question again, so nobody answers it.
	it("leaves nothing in the new process that says the old question still waits for a reply", async () => {
		using temp = TempDir.createSync("@irc-held-restart-owed-");
		const { hold, reopen } = await restart(temp.path());

		// The same readings in the first process, before its exit, name the question: they can see one.
		expect(hold.beforeExit.unansweredByPeer).toEqual(["Sub"]);
		expect(hold.waitBeforeExit.text).not.toContain(NOTHING_OWED);

		expect(reopen.wait.text).toStartWith("Nothing to wait for:");
		expect(reopen.wait.text).toContain(NOTHING_OWED);
		// Well under the wait ladder's first window (5 s): the wait returned without blocking.
		expect(reopen.wait.ms).toBeLessThan(2_000);
		expect(reopen.afterRevive).toMatchObject({
			ircWakesPending: false,
			queuedFromPeer: false,
			queuedSenders: [],
			unansweredByPeer: [],
			mailbox: 0,
		});
		expect(reopen.afterRevive.busHolds).not.toBe(true);
		expect(reopen.requestsAfterRevive).toBe(0);
	}, 120_000);
});
