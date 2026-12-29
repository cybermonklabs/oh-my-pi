/**
 * `omp gc`: a write whose statement ran before the backfill's write position and whose commit came after the
 * backfill listed. A write's record is its statement's time on SQLite (the trigger's clock), MySQL and MariaDB
 * (`CURRENT_TIMESTAMP(6)`), and its transaction's id on PostgreSQL (`xmin`). Held longer than the clock's
 * allowance (five minutes), such a write was recorded before the marked sweep's window and its blob deleted,
 * both copies, on SQLite, MySQL and MariaDB. The position is now taken at or before the start of every open write
 * (MySQL: the oldest `INNODB_TRX` start; SQLite: read holding the write lock, which waits for the writer's COMMIT;
 * PostgreSQL: the oldest running transaction, as before). Real time on purpose: the allowance is the database's
 * clock against itself, and the hold has to pass it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectGcErrors, type GcResult, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import {
	blobPair,
	escapedTranscript,
	heldWrite,
	image,
	KEPT,
	recorded,
	referencedBy,
	sessionFile,
	sweepOutcome,
	useStore,
} from "./helpers/gc-held-writes";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb } from "./session/sql-session-lease-fixture";

/** Past the five-minute allowance a marked sweep gives the database's clock, by half a minute. */
const PAST_ALLOWANCE_MS = 5 * 60_000 + 30_000;
/** SQLite: the writer commits this long into the backfill, inside the store's busy wait (5 s). */
const SQLITE_COMMIT_AFTER_MS = 3_000;

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let resolveSpy: { mockRestore(): void } | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-late-commit-"));
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	resolveSpy?.mockRestore();
	resolveSpy = undefined;
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

describe("omp gc and a write committed after the backfill listed", () => {
	for (const { adapter, url } of LEASE_BACKENDS) {
		for (const holdMs of [PAST_ALLOWANCE_MS, 3_000]) {
			const kind =
				holdMs > 300_000 ? "statement past the allowance before the backfill" : "control, statement 3 s before";
			test.skipIf(!url)(
				`${kind}: the marked sweep keeps both copies of the blob the late-committed transcript names, on ${adapter}`,
				async () => {
					await using db = await openLeaseDb(adapter, url ?? "");
					const store = await db.open({ claims: false });
					resolveSpy = useStore(store);
					const label = `late commit ${adapter} ${holdMs}`;
					const pair = await blobPair(db, root, label);
					const file = sessionFile(root, `late-${holdMs}`);
					const held = await heldWrite(
						db,
						root,
						file,
						escapedTranscript(root, "late", image(`blob:sha256:${pair.hash}`)),
					);
					await Bun.sleep(holdMs);
					const reads = spyOn(store, "readChunks");
					let backfill: GcResult;
					if (adapter === "sqlite") {
						// The writer commits while the backfill waits for its lock, before the position is read.
						const committed = held.commit(SQLITE_COMMIT_AFTER_MS);
						backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
						await committed;
					} else {
						backfill = await runGcCommand({ flags: { agentDir: root, backfillRefs: true, apply: true } });
						await held.commit();
					}
					const readFile = reads.mock.calls.some(call => String(call[0]) === file);
					reads.mockRestore();
					const mark = await store.blobTier.referencesMark?.();
					const record = await recorded(db, file);
					expect(
						{
							errors: collectGcErrors(backfill),
							marked: backfill.backfillRefs?.marked,
							committed: record !== undefined,
						},
						"premise: the backfill marked the store, and the write committed",
					).toEqual({ errors: [], marked: true, committed: true });
					const refs = await referencedBy(db, file);
					expect(await sweepOutcome(db, root, label, pair), "both copies of the named blob survive").toEqual(KEPT);
					// How: the control's write is in the allowance whatever the position; past it, the position must be
					// at or before the write's record.
					if (holdMs <= 300_000) return;
					if (adapter === "sqlite") {
						// Under the write lock: the write committed before the position (the listing after it read the
						// transcript), or its record is at or after the position. Never neither.
						expect(
							readFile || record! >= mark!.position,
							`the write is committed before the position or recorded after it (record ${record}, position ${mark?.position})`,
						).toBe(true);
					} else {
						expect({ readFile, refs }, "the backfill saw no part of the held write").toEqual({
							readFile: false,
							refs: [],
						});
						// The position is at or before the open write's start: its record is at or after the position.
						expect(
							record! >= mark!.position,
							`the open write is recorded at or after the position (record ${record}, position ${mark?.position})`,
						).toBe(true);
					}
				},
				holdMs + 180_000,
			);
		}
	}
});
