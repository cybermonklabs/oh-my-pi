/**
 * A subagent worker thread that hosts two sessions whose last entries a full disk refused (ENOSPC), under the folder
 * `OMP_TEST_LATE_ROOT` names: `a` with one small entry, `b` with 60 MB of them. When the main thread's exit asks it
 * to keep their records, it is busy until 25 ms before the deadline, so it keeps `a` in time, runs past the deadline
 * on `b`, and answers after it. It says `unsent` on stdout once both sessions are unsent.
 */
import * as path from "node:path";
import { parentPort } from "node:worker_threads";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { assistant, installFullDisk } from "../helpers/refusing-session-stores";

const root = process.env.OMP_TEST_LATE_ROOT ?? "";
const held: SessionManager[] = [];

async function openUnsent(): Promise<void> {
	const sessions = path.join(root, "sessions");
	const disk = installFullDisk(fpath => fpath.startsWith(`${sessions}${path.sep}`), false);
	disk.dirs = false;
	const managers = ["a", "b"].map(name =>
		SessionManager.create(root, path.join(sessions, name), new FileSessionStorage(), { suppressBreadcrumb: true }),
	);
	for (const [index, manager] of managers.entries()) {
		manager.appendMessage(assistant(`${"ab"[index]}: first answer`));
		await manager.ensureOnDisk();
		await manager.flush();
		held.push(manager);
	}
	disk.full = true;
	const [a, b] = managers as [SessionManager, SessionManager];
	a.appendMessage(assistant("a: refused entry"));
	for (let index = 0; index < 60; index++) b.appendMessage(assistant(`b: refused ${index} ${"x".repeat(1_000_000)}`));
	await Promise.all(managers.map(manager => manager.flush().catch(() => undefined)));
	process.stdout.write("unsent\n");
}

// Evaluated before the real entry, so this listener sees each message first.
parentPort?.on("message", (message: unknown) => {
	if (typeof message !== "object" || message === null) return;
	const type = Reflect.get(message, "type");
	if (type === "subagent-worker-init") setTimeout(() => void openUnsent(), 0);
	if (type === "subagent-worker-keep-unsent") {
		const deadline = Reflect.get(message, "deadline") as number;
		while (Date.now() < deadline - 25) {}
	}
});
