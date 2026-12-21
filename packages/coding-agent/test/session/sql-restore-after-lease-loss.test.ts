/**
 * A session on claims-on SQL storage loses its lease and moves to a sibling; another store then takes the session
 * over, appends a turn and closes. A restore of a snapshot taken before the loss (a switch that fails rolls the
 * session back so) brings the manager back to the file it moved off. Its next whole write there meets the other
 * store's turn: the recovery reads the file back and publishes there, keeping that turn, and the flush settles. A
 * SQLite file always; PostgreSQL when `OMP_TEST_SQL_POSTGRES_URL` names a database.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionClaimOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue, useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./sql-session-lease-fixture";

let cleanup: AsyncDisposableStack;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	const testDir = cleanup.adopt(TempDir.createSync("@omp-sql-restore-after-lease-loss-"), dir => dir.removeSync());
	useAgentDir(cleanup, testDir.join("agent"));
	const exclusive = process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => restoreEnvValue("OMP_SESSION_EXCLUSIVE", exclusive));
	delete process.env.OMP_SESSION_EXCLUSIVE;
	cleanup.defer(() => vi.restoreAllMocks());
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

/** The most whole publishes a recovery makes before it moves the session off as contested, and the one after. */
const PUBLISH_BOUND = 4;

for (const { adapter, url } of LEASE_BACKENDS.filter(backend => backend.adapter !== "mysql")) {
	it.skipIf(!url)(
		`writes the session at the file a restore brought it back to after a lost lease, keeping the turn another store appended there (${adapter})`,
		async () => {
			const db = await openLeaseDb(adapter, url ?? "");
			cleanup.defer(() => db[Symbol.asyncDispose]());
			const ours = await db.open({ lease: STILL });
			const losses: Array<() => void> = [];
			const claimSession = ours.claimSession?.bind(ours);
			if (!claimSession) throw new Error("expected a store that claims sessions");
			spyOn(ours, "claimSession").mockImplementation((id: string, file: string, options?: SessionClaimOptions) => {
				if (options?.onLost) losses.push(options.onLost);
				return claimSession(id, file, options);
			});
			const manager = SessionManager.create("/project", path.join(db.dir.path(), "sessions", "-project-"), ours);
			await manager.ensureOnDisk();
			manager.appendMessage({ role: "user", content: "question", timestamp: Date.now() });
			await manager.flush();
			const source = manager.getSessionFile();
			const loseLease = losses.at(-1);
			if (!source || !loseLease) throw new Error("expected a claimed session file");
			const snapshot = manager.captureState();

			// A heartbeat that finds another holder: the session moves to a sibling and publishes it there.
			loseLease();
			const sibling = manager.getSessionFile();
			if (!sibling || sibling === source) throw new Error("expected the session to move to a sibling");
			await ours.confirmWrites(sibling);
			// Another store takes the session over, appends a turn and lets it go.
			const other = await SessionManager.open(source, path.dirname(source), await db.open({ lease: STILL }));
			const theirTurn = other.appendMessage({ role: "user", content: "theirs", timestamp: Date.now() });
			await other.close();

			// A recovery that retries the same refused write forever would never let the flush settle: past the bound, the
			// store refuses outright, which ends it.
			const writeLinesAtomic = ours.writeLinesAtomic.bind(ours);
			let atomicPublishes = 0;
			spyOn(ours, "writeLinesAtomic").mockImplementation(async (file, lines, options) => {
				if (++atomicPublishes > PUBLISH_BOUND) throw new Error("EIO: the session kept publishing a refused write");
				await writeLinesAtomic(file, lines, options);
			});

			manager.restoreState(snapshot);
			const ourTurn = manager.appendMessage({
				role: "user",
				content: "ours, after the restore",
				timestamp: Date.now(),
			});
			const flushed = await manager.flush().then(
				() => "settled",
				(error: unknown) => String(error),
			);
			await manager.close().catch(() => undefined);
			const row = await db.row(source);
			const stored = row ? parseSessionContent(row.content).entries.map(entry => entry.id) : [];

			expect({
				flushed,
				bounded: atomicPublishes <= PUBLISH_BOUND,
				sessionFile: manager.getSessionFile(),
				stored: [theirTurn, ourTurn].filter(id => stored.includes(id)),
			}).toEqual({ flushed: "settled", bounded: true, sessionFile: source, stored: [theirTurn, ourTurn] });
		},
		60_000,
	);
}
