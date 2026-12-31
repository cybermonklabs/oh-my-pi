/**
 * Child process of session-close-own-files.test.ts: a write of session B is held, and the process ends the normal way
 * (`postmortem.exitAfterCleanup`, as `/exit` and the end of a `-p` run do), where a mode's teardown closes session A,
 * which knows nothing of B.
 *
 * Usage: bun session-close-exit-child.ts DIR HOLD_MS VARIANT
 * B's last entry names a stored blob; its write is held before it reaches SQLite until HOLD_MS after the exit
 * started. Writes `DIR/files.json` with A's session file and the file B's last entry goes to, then exits through
 * postmortem. VARIANT:
 * - `close-in-flight`: B's close is in flight when the exit starts.
 * - `no-claims`: the store takes no claims, and nothing closes B.
 * - `raw-child`: B closed before; its last entry is a subagent transcript written to the store directly, under no
 *   claim, beside B's file.
 * - `late-close`: the store takes no claims, and a cleanup callback starts B's close 50 ms into the exit, after an
 *   earlier close of the process has already settled.
 */
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { SessionManager } from "../../src/session/session-manager";
import { SqlSessionStorage } from "../../src/session/sql-session-storage";

const [dir, holdMsText, variant] = process.argv.slice(2);
const userTurn = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });

const storage = await SqlSessionStorage.create({
	client: new SQL(`sqlite://${path.join(dir, "sessions.db")}`),
	table: "exit_sessions",
	leaseTable: "exit_sessions_leases",
	claims: variant !== "no-claims" && variant !== "late-close",
});
await storage.refresh();

const data = Buffer.from(`a session image ${crypto.randomUUID()}`);
const hash = new Bun.SHA256().update(data).digest("hex");
const tier = storage.blobTier as unknown as {
	store(hash: string, data: Buffer, mimeType: string | undefined): void;
	land(hashes?: Iterable<string>): Promise<void>;
};
tier.store(hash, data, "image/png");
await tier.land([hash]);
const land = tier.land.bind(tier);
const gate = Promise.withResolvers<void>();
const reached = Promise.withResolvers<void>();
tier.land = async hashes => {
	const named = hashes === undefined ? [] : [...hashes];
	if (named.includes(hash)) {
		reached.resolve();
		await gate.promise;
	}
	return land(hashes === undefined ? undefined : named);
};

const sessions = path.join(dir, "sessions");
const a = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
a.appendMessage(userTurn("A: the session the mode closes"));
await a.ensureOnDisk();
await a.flush();
const b = SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true });
b.appendMessage(userTurn("B: first entry"));
await b.ensureOnDisk();
await b.flush();
if (variant === "late-close") {
	// A close of the process that settled before the exit starts.
	await SessionManager.create(dir, sessions, storage, { suppressBreadcrumb: true }).close();
}
const bFile = b.getSessionFile() as string;
const worker = path.join(bFile.slice(0, -".jsonl".length), "Worker.jsonl");
const last = `B: LAST ENTRY with blob:sha256:${hash}`;
await Bun.write(
	path.join(dir, "files.json"),
	JSON.stringify({ a: a.getSessionFile(), b: variant === "raw-child" ? worker : bFile }),
);

if (variant === "raw-child") {
	await b.close();
	const now = new Date().toISOString();
	const header = { type: "session", version: 3, id: crypto.randomUUID(), cwd: dir, timestamp: now };
	const entry = { type: "message", id: "worker-last", parentId: null, timestamp: now, message: userTurn(last) };
	storage.writeTextSync(worker, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
} else {
	b.appendMessage(userTurn(last));
}
await reached.promise;
if (variant === "close-in-flight") void b.close().catch(() => undefined);
if (variant === "late-close") {
	postmortem.register("late-close", async () => {
		await Bun.sleep(50);
		void b.close().catch(() => undefined);
	});
}
postmortem.register("mode-session", () => a.close());
// The held write goes on a while after the exit started, as a slow store write does. A timer, since nothing in this
// process may wait for it: the exit must.
setTimeout(gate.resolve, Number(holdMsText));
await postmortem.exitAfterCleanup(0);
