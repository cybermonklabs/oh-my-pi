/**
 * A restore brings an archived session back only under a writer lease its store confirmed: the lease a fresh session
 * gets when its claim holds no ownership lease (`fresh-unleased`) may write that new session, never restore one.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { restoreArchivedSession } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { FileSessionStorage, markUnleasedClaim } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { confirmWriterClaim, type WriterLease } from "@oh-my-pi/pi-coding-agent/session/writer-lease";
import { getAgentDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";

const SESSION_ID = "01a18630-42ae-7117-ba7c-029b1eee0f4b";

let root: string;
let originalAgentDir: string;
let sessionFile: string;
let archiveFile: string;
let transcript: string;

beforeEach(async () => {
	originalAgentDir = getAgentDir();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-archive-lease-basis-"));
	setAgentDir(root);
	sessionFile = path.join(getSessionsDir(root), "--work--", `2026-01-01T00-00-00-000Z_${SESSION_ID}.jsonl`);
	archiveFile = path.join(root, "archive", "sessions", "--work--", `${path.basename(sessionFile)}.gz`);
	transcript = `${[
		JSON.stringify({ type: "session", version: 3, id: SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "the archived session" } }),
	].join("\n")}\n`;
	await fs.mkdir(path.dirname(archiveFile), { recursive: true });
	await Bun.write(archiveFile, gzipSync(transcript));
	await Bun.write(path.join(archiveFile.slice(0, -".jsonl.gz".length), "tool.log"), "tool output");
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	await fs.rm(root, { recursive: true, force: true });
});

/** Restore the archive under a writer lease on the session at its live path; `unleased` marks the claim leaseless. */
async function restoreUnder(unleased: boolean): Promise<{ basis: WriterLease["basis"]; error: unknown }> {
	const storage = new FileSessionStorage();
	const claimed = storage.claimSession(SESSION_ID, sessionFile, { writer: true });
	if (!claimed) throw new Error("the writer claim was refused");
	const release = unleased
		? markUnleasedClaim(claimed, SESSION_ID, new Error("the lease directory cannot be written"))
		: claimed;
	try {
		const lease = await confirmWriterClaim(
			storage,
			{ sessionId: SESSION_ID, file: sessionFile, release },
			{ fresh: unleased },
		);
		const error = await restoreArchivedSession(lease, archiveFile, root).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		return { basis: lease.basis, error };
	} finally {
		release();
	}
}

test("a restore under a fresh session's unleased lease publishes nothing and keeps the archive", async () => {
	const { basis, error } = await restoreUnder(true);

	expect(basis).toBe("fresh-unleased");
	expect(String(error)).toContain(`Session ${SESSION_ID} cannot be resumed: its ownership lease cannot be taken`);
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
