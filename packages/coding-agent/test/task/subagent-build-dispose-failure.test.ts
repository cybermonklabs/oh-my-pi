/**
 * A revive build that fails after `createAgentSession` returned its session gives the journal's claim back through
 * that session's dispose (`buildSubagentSession`'s cleanup). The dispose must give the claim back also when it fails
 * itself: a disposer registered during the dispose runs in the teardown's last drain, just before the seal and the
 * close of the session manager, and its throw must not skip them. The journal is then free for the next revive, and
 * the failure of the teardown is still reported (logged by the build, whose own failure is the one the caller sees).
 *
 * The control is the same failure with a dispose that succeeds.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { fixtureAgent, openReviveEnv, type ReviveEnv, spawnerOptions } from "./revive-harness";

const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";
let env: ReviveEnv;
let ownersBefore: string | undefined;
let ownersRoot: string;

beforeEach(async () => {
	// A private owners directory for this file's leases.
	ownersBefore = process.env[OWNERS_ENV];
	ownersRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-build-dispose-owners-"));
	process.env[OWNERS_ENV] = path.join(ownersRoot, "owners");
	env = await openReviveEnv();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await env.close();
	if (ownersBefore === undefined) delete process.env[OWNERS_ENV];
	else process.env[OWNERS_ENV] = ownersBefore;
	fs.rmSync(ownersRoot, { recursive: true, force: true });
});

/** The session id the transcript's own header carries, which its ownership lease is taken under. */
function storedSessionId(sessionFile: string): string {
	for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		const record: unknown = JSON.parse(line);
		if (!isRecord(record) || record.type !== "session") continue;
		if (typeof record.id !== "string") throw new Error(`${sessionFile} has a session header with no id`);
		return record.id;
	}
	throw new Error(`${sessionFile} holds no session header`);
}

/** Whether a second writer can take `sessionFile` now; it gives the claim straight back. */
function journalIsFree(sessionFile: string): boolean {
	const release = new FileSessionStorage().claimSession(storedSessionId(sessionFile), sessionFile, { writer: true });
	release?.();
	return release !== null;
}

/** A parked subagent of its own live parent, with the cold reviver installed; nothing holds its transcript. */
async function parkedSubagent(id: string): Promise<{ id: string; sessionFile: string }> {
	const root = env.createLiveParent();
	env.installColdReviver(root);
	const spawned = await env.spawn({
		...spawnerOptions(root.toolSession),
		...env.subagentInputs(id, fixtureAgent()),
		parentToolCallId: `call-${id}`,
	});
	await env.park(spawned.id);
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
	return spawned;
}

it("control: a build that fails after createAgentSession, with a dispose that succeeds, frees the journal", async () => {
	const spawned = await parkedSubagent("BuildFailsDisposeLands");
	vi.spyOn(AgentSession.prototype, "applyPendingPrompt").mockRejectedValue(new Error("pending prompt refused"));
	await expect(env.revive(spawned.id)).rejects.toThrow("pending prompt refused");
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
});

it("frees the journal when a build fails after createAgentSession and the session's dispose throws", async () => {
	const spawned = await parkedSubagent("BuildFailsDisposeThrows");
	const failure = vi.spyOn(logger, "error");
	let ran = false;
	vi.spyOn(AgentSession.prototype, "applyPendingPrompt").mockImplementation(async function (this: AgentSession) {
		ran = true;
		// Registered during the dispose's first drain, so it runs in the teardown's last one, just before the seal.
		this.addDisposer(() =>
			this.addDisposer(() => {
				throw new Error("nested teardown failed");
			}),
		);
		throw new Error("pending prompt refused");
	});
	// The caller is told what ended the build, not what went wrong clearing up after it.
	await expect(env.revive(spawned.id)).rejects.toThrow("pending prompt refused");
	expect(ran).toBe(true);
	expect(journalIsFree(spawned.sessionFile)).toBe(true);
	// The dispose rejected with the disposer's failure, which the build logs.
	const released = failure.mock.calls.filter(
		([message]) => message === "Failed to release a revived subagent's journal after its build failed",
	);
	expect(released.map(([, fields]) => (isRecord(fields) ? fields.error : undefined))).toEqual([
		"Error: nested teardown failed",
	]);
});
