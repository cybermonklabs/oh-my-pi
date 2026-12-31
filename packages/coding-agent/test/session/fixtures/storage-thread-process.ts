/**
 * A process whose session store is a session storage thread, as the CLI's is on PostgreSQL or MySQL/MariaDB. It
 * opens the thread on `STORAGE_THREAD_DSN`, writes a session of three flushed turns, prints `FILE <path>` and
 * `SESSION <id>`, then by `STORAGE_THREAD_MODE`:
 * - `death`: ends the storage thread as a crash would and waits; the death watch must end the process non-zero.
 *   A process still running 15 s later prints `STILL-ALIVE` and exits 0, which the test reads as the failure.
 * - `exit`: writes two more turns without waiting for them and quits through postmortem: the exit coordinator must
 *   drain them and release the session's claim before the process ends 0.
 * - `death-sync`: a worker client spins on synchronous calls, so one is held open when the thread dies (as `death`
 *   ends it). Main's loop never answers that call: only the death word, read on each slice of the wait, wakes it.
 *   Prints `DIED-AT <ms>` before the death and `WAKE <ms after it>` (or `WAKE none` after 3 s) before the process
 *   ends.
 * Used by `sql-storage-thread.test.ts`.
 */
import { postmortem } from "@oh-my-pi/pi-utils";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { createAssistantMessage } from "../../helpers/agent-session-setup";

function turn(text: string) {
	return { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() };
}

const dsn = process.env.STORAGE_THREAD_DSN ?? "";
const mode = process.env.STORAGE_THREAD_MODE ?? "";
const dir = process.env.STORAGE_THREAD_DIR ?? "";
postmortem.installProcessHandlers();
const host = await StorageThreadHost.start({
	dsn,
	poolMax: 2,
	idleTimeoutSeconds: 20,
	createTable: true,
	openOnFirstUse: false,
	source: "OMP_SESSION_SQL_DSN_FILE",
	dsnFile: "the row's own database",
});
setDefaultSessionStorage(host.main);
const manager = SessionManager.create(`${dir}/project`, `${dir}/sessions`, host.main);
for (let i = 0; i < 3; i++) manager.appendMessage(turn(`flushed turn ${i}`));
// A session gets its file at its first assistant message (`#shouldHaveSessionFile`).
manager.appendMessage(createAssistantMessage("flushed reply"));
await manager.flush();
process.stdout.write(`FILE ${manager.getSessionFile()}\nSESSION ${manager.getSessionId()}\n`);
if (mode === "death") {
	host.thread.terminate();
	await Bun.sleep(15_000);
	process.stdout.write("STILL-ALIVE\n");
	process.exit(0);
} else if (mode === "exit") {
	for (let i = 0; i < 2; i++) manager.appendMessage(turn(`unflushed turn ${i}`));
	await postmortem.quit(0);
} else if (mode === "death-sync") {
	// Three slots: the wake, the death the test caused, and a failure before that death (see the client fixture).
	const woke = new Float64Array(new SharedArrayBuffer(24));
	const worker = new Worker(new URL("./storage-thread-client.ts", import.meta.url).href, { type: "module" });
	const spinning = Promise.withResolvers<void>();
	worker.addEventListener("message", (event: MessageEvent) => {
		const data: unknown = event.data;
		if (typeof data === "object" && data !== null && "type" in data && data.type === "spinning") spinning.resolve();
	});
	const { ends, transfer } = host.clientEnds("w-spin");
	worker.postMessage(
		{ type: "spin", ends, capabilities: host.capabilities, path: manager.getSessionFile(), woke: woke.buffer },
		transfer,
	);
	await spinning.promise;
	await Bun.sleep(200);
	const diedAt = Date.now();
	// The spinning client reads this: a call that fails before it is set is no death wake.
	woke[1] = diedAt;
	let reported = false;
	const report = (): void => {
		if (reported) return;
		reported = true;
		process.stdout.write(`WAKE ${woke[0] === 0 ? "none" : woke[0] - diedAt}\n`);
		process.stdout.write(`EARLY ${woke[2] === 0 ? "none" : woke[2] - diedAt}\n`);
	};
	// The death's fatal path ends the process: report the wake from its cleanup, waiting at most 3 s for it.
	postmortem.register("death-sync-wake", async () => {
		const end = Date.now() + 3_000;
		while (woke[0] === 0 && Date.now() < end) await Bun.sleep(20);
		report();
	});
	process.stdout.write(`DIED-AT ${diedAt}\n`);
	host.thread.terminate();
	const end = Date.now() + 15_000;
	while (Date.now() < end) {
		if (woke[0] !== 0) report();
		await Bun.sleep(20);
	}
	report();
	process.stdout.write("STILL-ALIVE\n");
	process.exit(0);
}
