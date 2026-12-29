/**
 * A restore brings an archived session back only under a writer lease its store confirmed: the provisional lease a
 * fresh session gets while its claim holds no ownership lease (`fresh-attempt`) may write that new session, never
 * restore one.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { restoreArchivedSession } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	beginSessionCreation,
	confirmWriterClaim,
	type SessionCreationAttempt,
	type WriterLease,
} from "@oh-my-pi/pi-coding-agent/session/writer-lease";
import { getAgentDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";

let root: string;
let originalAgentDir: string;
let originalOwners: string | undefined;
let creation: SessionCreationAttempt;
let sessionId: string;
let sessionFile: string;
let archiveFile: string;
let transcript: string;

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	originalOwners = process.env[OWNERS_ENV];
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-lease-basis-"));
	setAgentDir(root);
	// The session is one this process is creating now, so its id is one only this process can name.
	creation = beginSessionCreation();
	sessionId = creation.sessionId;
	sessionFile = path.join(getSessionsDir(root), "--work--", `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
	archiveFile = path.join(root, "archive", "sessions", "--work--", `${path.basename(sessionFile)}.gz`);
	transcript = `${[
		JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "the archived session" } }),
	].join("\n")}\n`;
	await fs.mkdir(path.dirname(archiveFile), { recursive: true });
	await Bun.write(archiveFile, gzipSync(transcript));
	await Bun.write(path.join(archiveFile.slice(0, -".jsonl.gz".length), "tool.log"), "tool output");
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	if (originalOwners === undefined) delete process.env[OWNERS_ENV];
	else process.env[OWNERS_ENV] = originalOwners;
	await fs.rm(root, { recursive: true, force: true });
});

/**
 * Restore the archive under a writer lease on the session at its live path. With `unleased` the owners directory
 * cannot answer at all (a symlink is no private directory this user owns), so the claim holds no ownership lease
 * and the lease rests on the attempt that minted the id.
 */
async function restoreUnder(unleased: boolean): Promise<{ basis: WriterLease["basis"]; error: unknown }> {
	const owners = path.join(root, "owners");
	if (unleased) {
		await fs.mkdir(path.join(root, "outside-owners"), { recursive: true, mode: 0o700 });
		await fs.symlink(path.join(root, "outside-owners"), owners);
	} else {
		await fs.mkdir(owners, { recursive: true, mode: 0o700 });
	}
	process.env[OWNERS_ENV] = owners;
	const storage = new FileSessionStorage();
	const release = storage.claimSession(sessionId, sessionFile, { writer: true });
	if (!release) throw new Error("the writer claim was refused");
	try {
		const lease = await confirmWriterClaim(storage, { sessionId, file: sessionFile, release }, { attempt: creation });
		const error = await restoreArchivedSession(lease, archiveFile, root).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		return { basis: lease.basis, error };
	} finally {
		release();
	}
}

test("a restore under a fresh session's provisional lease publishes nothing and keeps the archive", async () => {
	const { basis, error } = await restoreUnder(true);

	expect(basis).toBe("fresh-attempt");
	expect(String(error)).toContain(`Session ${sessionId} cannot be resumed: its ownership lease cannot be taken`);
	expect(await Bun.file(sessionFile).exists()).toBe(false);
	expect(await Bun.file(path.join(sessionFile.slice(0, -".jsonl".length), "tool.log")).exists()).toBe(false);
	expect(await Bun.file(archiveFile).exists()).toBe(true);
});

test("control: the same restore under a confirmed lease publishes the session and drops the archive", async () => {
	const { basis, error } = await restoreUnder(false);

	expect(basis).toBe("confirmed");
	expect(error).toBeUndefined();
	expect(await Bun.file(sessionFile).text()).toBe(transcript);
	expect(await Bun.file(archiveFile).exists()).toBe(false);
});
