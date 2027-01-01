import * as path from "node:path";
import { expect, it, spyOn } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID, gateCommit, mustObserve } from "./sql-lease-commit-gate";
import { ROW_LEASE_BACKENDS, openLeaseDb, transcript } from "./sql-session-lease-fixture";

// LEASE_RELEASE_BOUND_MS + LEASE_RELEASE_GRACE_MS in sql-session-storage.ts is 2.25 s: the bound a drain
// waits under. An unrelated session's close waits for no late delete at all, so it is far below this.
const RELEASE_BOUND_MS = 2_000;
const otherId = Bun.randomUUIDv7();
const otherFile = `/sessions/probe/2026-01-01T00-00-00-000Z_${otherId}.jsonl`;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: a stalled lease reply cannot stop an unrelated session from closing`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const gate = gateCommit(db.leaseTable);
			let armed = false;
			const storage = await db.open({
				wrap: client => {
					const intercepted = gate.wrap(client);
					return {
						...intercepted,
						transaction: work => (armed ? intercepted.transaction(work) : client.transaction(work)),
						reserve: () => (armed ? intercepted.reserve!() : client.reserve!()),
					};
				},
			});
			await storage.writeText(otherFile, transcript(otherId, "unrelated transcript already persisted"));
			const clean = await SessionManager.open(otherFile, path.dirname(otherFile), storage, {
				suppressBreadcrumb: true,
			});
			await clean.close();
			const unrelated = await SessionManager.open(otherFile, path.dirname(otherFile), storage, {
				suppressBreadcrumb: true,
			});
			armed = true;
			const release = storage.claimSession?.(ID, FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			const write = storage.writeText(FILE, HEADER).then(
				() => "written",
				(err: Error) => err.message,
			);
			let closed: Promise<string> | undefined;
			let wholeDrain: Promise<void> | undefined;
			const warnings = spyOn(logger, "warn");
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				expect((await db.leases(ID)).length).toBe(1);
				expect(await write).toContain("did not answer within its bound");
				release();
				const closeStartedAt = performance.now();
				let closeMs = Number.POSITIVE_INFINITY;
				const timed = (outcome: string): string => {
					closeMs = performance.now() - closeStartedAt;
					return outcome;
				};
				closed = unrelated.close().then(
					() => timed("closed"),
					(error: Error) => timed(error.message),
				);
				let drainMs = Number.POSITIVE_INFINITY;
				// The claim's write refusal has already been asserted. This observes whether drain settles.
				wholeDrain = storage
					.drain()
					.finally(() => {
						drainMs = performance.now() - closeStartedAt;
					})
					.catch(() => undefined);
				const cleanup = storage.releaseHeldClaims?.();
				if (!cleanup) throw new Error("UNKNOWN: explicit exit release is unavailable");
				// Keep the real SQL reply withheld across the real shutdown budget.
				// The watchdog bounds the observation while the database and Bun timers run on the platform clock.
				const [beforeReply, exitRelease] = await Promise.all([
					Promise.race([closed, Bun.sleep(5_000).then(() => "still waiting for the other session's reply")]),
					Promise.race([cleanup.then(() => "settled"), Bun.sleep(5_000).then(() => "timed out")]),
				]);
				expect(exitRelease).toBe("settled");
				expect((await db.leases(ID)).length, "the committed row remained at the exit release bound").toBe(1);
				const said = (part: string): boolean =>
					warnings.mock.calls.some(
						([message, fields]) =>
							String(message).includes(part) && (fields as { sessionId?: string } | undefined)?.sessionId === ID,
					);
				expect(said("outlasted the exit"), "the exit release named the session it left").toBe(true);
				// The drain's release bound starts when it first waits for the releases, after the store's queued writes
				// (the unrelated close's among them) and the released claim's fenced writes. So it can end after the exit
				// release, whose bound starts at once, by as long as those writes took: less than the close, which must
				// take under 2 s. The reply stays withheld through this wait: a drain with no bound is still waiting at
				// its end.
				const drained = await Promise.race([
					wholeDrain.then(() => "returned"),
					Bun.sleep(5_000).then(() => "still waiting for the withheld reply"),
				]);
				console.info(`STALLED-REPLY ${adapter} ${JSON.stringify({ closeMs, drainMs })}`);
				expect(drained, "the whole-store drain returns at its release bound as well").toBe("returned");
				expect(said("drained with a session lease"), "the drain named the session it left waiting").toBe(true);
				gate.deliver.resolve();
				await mustObserve(gate.deleting.promise, "holder-scoped delete after the reply");
				expect(await closed).toBe("closed");
				await wholeDrain;
				// The delete the drain left behind runs on: the row goes without another caller waiting for it.
				const until = performance.now() + 5_000;
				while ((await db.leases(ID)).length > 0 && performance.now() < until) await Bun.sleep(100);
				expect(await db.leases(ID)).toEqual([]);
				expect({
					beforeReply,
					// Not even under the bound of a wait that is not this session's: its path holds no late delete.
					promptly: closeMs < RELEASE_BOUND_MS,
				}).toEqual({ beforeReply: "closed", promptly: true });
			} finally {
				gate.deliver.resolve();
				release();
				await write;
				await closed;
				await wholeDrain;
				warnings.mockRestore();
			}
		},
		30_000,
	);
}

// A reply that never comes: the delete that waits for the attempt stops at the lease's expiry, since from then
// another store claims the session over the row anyway, and the line it leaves says whose row it is.
for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	it.skipIf(!url)(
		`${adapter}: the wait for a claim attempt that never ends stops at the lease's expiry`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const gate = gateCommit(db.leaseTable);
			const expiryMs = 4000;
			const storage = await db.open({ wrap: gate.wrap, lease: { expiryMs, heartbeatMs: 1000 } });
			const release = storage.claimSession?.(ID, FILE);
			if (!release) throw new Error("UNKNOWN: an optimistic lease was not registered");
			const write = storage.writeText(FILE, HEADER).then(
				() => "written",
				(err: Error) => err.message,
			);
			const warnings = spyOn(logger, "warn");
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				expect((await db.leases(ID)).length).toBe(1);
				expect(await write).toContain("did not answer within its bound");
				const startedAt = performance.now();
				release();
				const gaveUp = (): boolean =>
					warnings.mock.calls.some(
						([message, fields]) =>
							String(message).includes("left a session lease of a claim attempt that has not ended") &&
							(fields as { sessionId?: string } | undefined)?.sessionId === ID,
					);
				while (!gaveUp() && performance.now() - startedAt < expiryMs * 4) await Bun.sleep(100);
				expect({
					saidWhichSession: gaveUp(),
					notBeforeTheExpiry: performance.now() - startedAt >= expiryMs,
					rowsLeft: (await db.leases(ID)).length,
				}).toEqual({ saidWhichSession: true, notBeforeTheExpiry: true, rowsLeft: 1 });
			} finally {
				gate.deliver.resolve();
				release();
				await write;
				warnings.mockRestore();
				await storage.drain().catch(() => undefined);
			}
		},
		40_000,
	);
}
