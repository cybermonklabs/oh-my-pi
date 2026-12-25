/**
 * A subagent revive whose ownership lease cannot be taken is refused, not started under a new session id.
 *
 * A revive reopens the parked transcript and, before `createAgentSession` claims the session for writing (the
 * point the SDK judges a resume), rewrites the reopened header's workspace roots (`buildSubagentSession`). On
 * file storage, whose ownership lease is an OS lock in a directory this user owns, a lease the lock call cannot
 * take counts as held, so that rewrite finds the session owned elsewhere, moves it to a sibling journal, and the
 * build would start the agent under a new id — leaving the journal the revive abandoned open for a second
 * process to write. The revive takes the writer claim before that first write, so an unavailable lease stops it
 * with nothing written: the stored transcript is unchanged and no sibling is made.
 *
 * This drives the production revive path (`reopenParkedSubagent` + `buildSubagentSession`) through a real
 * spawn/park/warm-revive. A root only the reopened header holds (one the revive's own policy and settings do not
 * reproduce) makes the revive rewrite its roots, which is the write that would divert to a sibling; the lease
 * directory is made unusable before the revive.
 *
 * The claim that revive takes lives exactly as long as the build. The last two cases fail a build at a step
 * before `createAgentSession` and at one after it, and ask the same question of each: once the revive has
 * failed, can a second writer take the journal? A claim a failed build left behind would send the next revive
 * of that transcript to a sibling file under a new id.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, SessionLeaseUnavailableError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createEvalCustomTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { isRecord, postmortem } from "@oh-my-pi/pi-utils";
import {
	editSessionRecords,
	fixtureAgent,
	LOOKUP_TOOL,
	openReviveEnv,
	type ReviveEnv,
	spawnerOptions,
} from "./revive-harness";

const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";
let env: ReviveEnv;
let ownersBefore: string | undefined;
let ownersRoot: string;
let owners: string;

beforeEach(async () => {
	// A private owners directory for this file's leases, so making it unusable never touches another test's.
	ownersBefore = process.env[OWNERS_ENV];
	ownersRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-revive-owners-"));
	owners = path.join(ownersRoot, "owners");
	process.env[OWNERS_ENV] = owners;
	env = await openReviveEnv();
});

afterEach(async () => {
	await env.close();
	if (ownersBefore === undefined) delete process.env[OWNERS_ENV];
	else process.env[OWNERS_ENV] = ownersBefore;
	fs.rmSync(ownersRoot, { recursive: true, force: true });
});

/**
 * Make the session ownership lease directory one this user cannot use: a symlink, as another user's directory or a
 * non-private one is. The lock call then fails for a reason other than another holder, which is the leaseless case.
 */
function makeOwnersUnusable(): void {
	const moved = `${owners}.moved`;
	if (fs.existsSync(owners)) fs.renameSync(owners, moved);
	else fs.mkdirSync(moved, { recursive: true, mode: 0o700 });
	fs.symlinkSync(moved, owners);
}

it("refuses a subagent revive whose ownership lease cannot be taken, and starts no new session", async () => {
	const root = env.createLiveParent();
	env.installColdReviver(root);
	const spawned = await env.spawn({
		...spawnerOptions(root.toolSession),
		...env.subagentInputs("UnleasedRevive", fixtureAgent()),
		parentToolCallId: "call-unleased-revive",
	});
	await env.park(spawned.id);

	// A root only the reopened header holds. The revive's roots (its policy's and settings', here none) drop it, so
	// the revive rewrites the header — the write that, under an unavailable lease, would divert to a sibling journal.
	const ghostRoot = path.join(ownersRoot, "ghost-root");
	fs.mkdirSync(ghostRoot, { recursive: true });
	const headersEdited = await editSessionRecords(spawned.sessionFile, record => {
		if (record.type !== "session") return false;
		record.additionalDirectories = [ghostRoot];
		return true;
	});
	expect(headersEdited).toBe(1);

	const dir = path.dirname(spawned.sessionFile);
	const before = fs.readFileSync(spawned.sessionFile, "utf8");
	const siblingsBefore = fs.readdirSync(dir).sort();

	makeOwnersUnusable();

	let error: unknown;
	try {
		await env.revive(spawned.id);
	} catch (caught) {
		error = caught;
	}
	// The revive is refused, with the lease error that names the reason, rather than resolving to a new session.
	expect(error).toBeInstanceOf(SessionLeaseUnavailableError);
	expect((error as Error).message).toContain("cannot be resumed: its ownership lease cannot be taken");

	// Nothing was written to the journal, and no sibling was made: the refusal came before the first revive write.
	expect(fs.readFileSync(spawned.sessionFile, "utf8")).toBe(before);
	expect(fs.readdirSync(dir).sort()).toEqual(siblingsBefore);
});

/** The session id the transcript's own header carries, which its ownership lease is taken under. */
function storedSessionId(sessionFile: string): string {
	for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		const record: unknown = JSON.parse(line);
		if (!isRecord(record) || record.type !== "session") continue;
		const id = record.id;
		if (typeof id !== "string") throw new Error(`${sessionFile} has a session header with no id`);
		return id;
	}
	throw new Error(`${sessionFile} holds no session header`);
}

/** Whether a second writer can take `sessionFile` now; it gives the claim straight back. */
function journalIsFree(sessionFile: string): boolean {
	const release = new FileSessionStorage().claimSession(storedSessionId(sessionFile), sessionFile, { writer: true });
	release?.();
	return release !== null;
}

/** A parked subagent of its own live parent, with the cold reviver installed. */
async function parkedSubagent(id: string): Promise<{ id: string; sessionFile: string }> {
	const root = env.createLiveParent();
	env.installColdReviver(root);
	const spawned = await env.spawn({
		...spawnerOptions(root.toolSession),
		...env.subagentInputs(id, fixtureAgent()),
		parentToolCallId: `call-${id}`,
	});
	await env.park(spawned.id);
	// Nothing holds the parked transcript: the control for the two cases below, which ask the same question
	// after a failed revive.
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
	return spawned;
}

it("frees the journal when a revive fails before its session is created", async () => {
	const spawned = await parkedSubagent("ReviveFailsEarly");
	// The workspace-root rewrite is the revive's first write, between the claim and `createAgentSession`.
	vi.spyOn(SessionManager.prototype, "setAdditionalDirectories").mockRejectedValue(
		new Error("workspace roots refused by the test"),
	);
	await expect(env.revive(spawned.id)).rejects.toThrow("workspace roots refused by the test");
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
});

it("frees the journal when a revive fails after its session is created", async () => {
	const spawned = await parkedSubagent("ReviveFailsLate");
	// A step the build runs after `createAgentSession` has returned the session, which holds the claim by then.
	vi.spyOn(AgentSession.prototype, "applyPendingPrompt").mockRejectedValue(
		new Error("pending prompt refused by the test"),
	);
	await expect(env.revive(spawned.id)).rejects.toThrow("pending prompt refused by the test");
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
});

it("runs the reopened manager's close once however many callers close it", async () => {
	const spawned = await parkedSubagent("ReviveClosedTwice");
	// Two callers close one reopened manager whenever `createAgentSession` fails after allocating its session: the
	// SDK disposes the session it made, which closes this manager, and the builder's own cleanup closes it too,
	// having received no session. Two calls are fine; two runs of the close body are one refactor away from the
	// second undoing what the first did, so the second call waits on the first instead of repeating it.
	const reopened = await SessionManager.open(spawned.sessionFile, undefined, undefined, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	reopened.claimForWriting();
	const first = reopened.close();
	const second = reopened.close();
	expect(second).toBe(first);
	await first;
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
});

/**
 * A parked subagent whose record names a custom tool, revived in a process whose kernel serves none: the cold
 * revive then has an unavailable-tools notice to send, which is a step after the builder handed the session over
 * and set `handedOver`, so the build's own cleanup no longer covers it. `onNotice` runs in place of that notice.
 */
async function parkedSubagentFailingAtTheNotice(
	id: string,
	onNotice: (session: AgentSession) => never,
): Promise<{ id: string; sessionFile: string }> {
	const spawner = env.createLiveParent();
	env.kernels.define(spawner.toolSession, [LOOKUP_TOOL]);
	env.installColdReviver(spawner);
	const spawned = await env.spawn({
		...spawnerOptions(spawner.toolSession),
		...env.subagentInputs(id, fixtureAgent()),
		parentToolCallId: `call-${id}`,
		customTools: createEvalCustomTools(spawner.toolSession, [LOOKUP_TOOL]),
	});
	await env.park(spawned.id);
	// Nothing holds the parked transcript: the control for the question each case below asks after its revive.
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
	env.restart(env.createLiveParent());
	const sendCustomMessage = AgentSession.prototype.sendCustomMessage;
	vi.spyOn(AgentSession.prototype, "sendCustomMessage").mockImplementation(
		async function (this: AgentSession, message, options) {
			// The payload is generic over its custom type; only the notice's own type is answered with a failure.
			const notice =
				typeof message === "object" && "customType" in message && message.customType === "unavailable-custom-tools";
			if (!notice) return sendCustomMessage.call(this, message, options);
			onNotice(this);
		},
	);
	return spawned;
}

it("frees the journal when the cold revive fails after the builder handed the session over", async () => {
	let built: AgentSession | undefined;
	const spawned = await parkedSubagentFailingAtTheNotice("ReviveFailsAfterHandover", session => {
		built = session;
		throw new Error("unavailable-tools notice refused by the test");
	});

	await expect(env.revive(spawned.id)).rejects.toThrow("unavailable-tools notice refused by the test");

	// The notice really ran: without it the journal question below would be asked of a revive that never
	// reached the step this case is about.
	expect(built).toBeDefined();
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
});

it("frees the journal when the failed revive's own disposal fails, and keeps the failure that ended it", async () => {
	// A disposer registered during the dispose runs in a later pass of the drain, so this one throws from inside
	// the disposal the cleanup region starts. The release of the claim must not depend on that chain finishing.
	const spawned = await parkedSubagentFailingAtTheNotice("ReviveDisposalFails", session => {
		session.addDisposer(() =>
			session.addDisposer(() => {
				throw new Error("nested teardown failed");
			}),
		);
		throw new Error("unavailable-tools notice refused by the test");
	});

	// The caller is told what ended the revive, not what went wrong clearing up after it.
	await expect(env.revive(spawned.id)).rejects.toThrow("unavailable-tools notice refused by the test");

	expect(journalIsFree(spawned.sessionFile)).toBe(true);
	// Freeing the claim is not enough on its own. The failed disposal skipped the cancel of the session's exit
	// callback, so this process still has that session's exit record to write; a journal that was closed but not
	// sealed takes the claim back when it lands. Nothing of this revive may write to that journal again.
	const transcript = fs.readFileSync(spawned.sessionFile, "utf8");
	await postmortem.cleanup();
	expect({
		free: journalIsFree(spawned.sessionFile),
		unchanged: fs.readFileSync(spawned.sessionFile, "utf8") === transcript,
	}).toEqual({ free: true, unchanged: true });
});

it("judges the revive as an entry point before it writes, so a leaseless store gets to judge it", async () => {
	const spawned = await parkedSubagent("ReviveClaimsAtEntry");
	// The leaseless-store rule reaches a revive only when its lease confirmation says it is an entry point, and no
	// subagent build can pass `allowUnleasedResume` instead (`task/spawn-spec.ts` records it as "N").
	// `createAgentSession` confirms an entry-point lease of its own LATER, so this asserts the FIRST confirmation on
	// this journal, which is the builder's own before its first write: a filter over every confirmation would pass
	// with the flag dropped here. What the flag then decides is covered on a real leaseless store in
	// `test/session/leaseless-store-resume.test.ts`.
	const seen: Array<{ file: string | undefined; options: unknown }> = [];
	const confirmWriterLease = SessionManager.prototype.confirmWriterLease;
	vi.spyOn(SessionManager.prototype, "confirmWriterLease").mockImplementation(function (
		this: SessionManager,
		options?: Parameters<SessionManager["confirmWriterLease"]>[0],
	) {
		seen.push({ file: this.getSessionFile(), options });
		return confirmWriterLease.call(this, options);
	});
	await env.revive(spawned.id);
	const onThisJournal = seen.filter(claim => claim.file === spawned.sessionFile);
	expect(onThisJournal.length).toBeGreaterThan(0);
	expect(onThisJournal[0]?.options).toMatchObject({ entryPoint: true });
});
