/**
 * A session on SQL storage that claims sessions, whose stored transcript an older build (a writer that claims nothing)
 * appends to before every whole publish of it. The store refuses each publish by its size check, and the refusal goes
 * to the queued recovery, which reads the transcript again and publishes once more. The recovery's read and the reads
 * of the rewrites it starts count against one bound, so the session moves to a sibling as contested after three reads
 * in all, not three more per rewrite.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import {
	SessionManager,
	type SessionPersistenceNotice,
	WRITE_CONFLICT_READ,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { appendAsOlderBuild, openLeaseDb } from "./sql-session-lease-fixture";

let cleanup: AsyncDisposableStack;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	const testDir = cleanup.adopt(TempDir.createSync("@omp-sql-queued-recovery-budget-"), dir => dir.removeSync());
	useAgentDir(cleanup, testDir.join("agent"));
	const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive));
	delete process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => vi.restoreAllMocks());
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

it("moves to a sibling as contested after three reads in all when an older build appends before every whole publish", async () => {
	const db = await openLeaseDb("sqlite", "sqlite");
	cleanup.defer(() => db[Symbol.asyncDispose]());
	const storage = await db.open();
	const manager = SessionManager.create("/project", path.join(db.dir.path(), "sessions", "-project-"), storage);
	const notices: SessionPersistenceNotice[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
	manager.appendMessage({ role: "user", content: "follow-up", timestamp: Date.now() });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("expected a session file");

	let races = 0;
	const writeLinesAtomic = storage.writeLinesAtomic.bind(storage);
	vi.spyOn(storage, "writeLinesAtomic").mockImplementation(async (target, lines, options) => {
		// Well past the bound of three reads: a session that never moves off fails here instead of spinning.
		if (target === file && races < 8) {
			const race = races++;
			await appendAsOlderBuild(db, file, `older-${race}`, `the older build's turn ${race}`);
		}
		await writeLinesAtomic(target, lines, options);
	});
	const reads = SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0;

	const rewrite = await manager.rewriteEntries().then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : "rejected"),
	);
	const sibling = manager.getSessionFile();
	if (!sibling) throw new Error("expected a session file");

	expect({
		rewrite,
		races,
		reads: (SessionManager.historyFallbacks[WRITE_CONFLICT_READ] ?? 0) - reads,
		notices,
	}).toEqual({
		rewrite: "resolved",
		races: 4,
		reads: 3,
		notices: [{ reason: "contested", from: file, to: sibling }],
	});
	await manager.close();
});
