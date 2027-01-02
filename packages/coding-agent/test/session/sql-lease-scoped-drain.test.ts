// A drain of one path waits for that path's lease work and for no other: an unrelated session's close
// skips a stalled claim release of another session, a timed-out drain of the claim's own path reports it
// and holds the row against a peer, and a scoped drain still waits for a transcript write queued on it.
import * as path from "node:path";
import { expect, it, spyOn } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { FILE, HEADER, ID, gateCommit, mustObserve } from "./sql-lease-commit-gate";
import {
	ROW_LEASE_BACKENDS,
	gatedClient,
	openLeaseDb,
	transcript,
	type GatedClient,
} from "./sql-session-lease-fixture";

const otherId = Bun.randomUUIDv7();
const otherFile = `/sessions/probe/2026-01-01T00-00-00-000Z_${otherId}.jsonl`;

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	for (const hold of [false, true]) {
		it.skipIf(!url)(
			`${adapter}: an unrelated close ${hold ? "with" : "without"} a pre-deadline stalled claim release`,
			async () => {
				await using db = await openLeaseDb(adapter, url ?? "");
				const gate = gateCommit(db.leaseTable, hold);
				let armed = false;
				const owner = await db.open({
					wrap(client) {
						const intercepted = gate.wrap(client);
						return {
							...intercepted,
							transaction: work => (armed ? intercepted.transaction(work) : client.transaction(work)),
							reserve: () => (armed ? intercepted.reserve!() : client.reserve!()),
						};
					},
				});
				await owner.writeText(otherFile, transcript(otherId, "already persisted"));
				const unrelated = await SessionManager.open(otherFile, path.dirname(otherFile), owner, {
					suppressBreadcrumb: true,
				});
				armed = true;
				const release = owner.claimSession?.(ID, FILE);
				if (!release) throw new Error("UNKNOWN: the optimistic claim did not start");
				const warnings = spyOn(logger, "warn");
				let close: Promise<string> | undefined;
				try {
					await mustObserve(gate.committed.promise, "real server COMMIT");
					expect(await db.leases(ID)).toHaveLength(1);
					// No write was queued for FILE. Only the claim release can keep the other path's close waiting.
					release();
					const started = performance.now();
					close = unrelated.close().then(
						() => "closed",
						(error: unknown) => String(error),
					);
					// Observe the real release timer without changing the database driver's clock.
					const early = await Promise.race([close, Bun.sleep(1_500).then(() => "waiting")]);
					const outcome = await close;
					const elapsed = Math.round(performance.now() - started);
					// The same warning the own-path drain below must emit for this session (its control).
					const named = warnings.mock.calls.flatMap(([message, fields]) =>
						String(message).includes("drained with a session lease") &&
						(fields as { sessionId?: string } | undefined)?.sessionId === ID
							? [fields]
							: [],
					);
					const stillHeld = (await db.leases(ID)).length;
					console.log("HV-CLOSE", JSON.stringify({ adapter, hold, elapsed, early, outcome, named, stillHeld }));
					gate.deliver.resolve();
					await owner.drain();
					expect(await db.leases(ID)).toEqual([]);
					expect({ early, outcome, named }, "the unrelated close must skip this other lease release").toEqual({
						early: "closed",
						outcome: "closed",
						named: [],
					});
				} finally {
					gate.deliver.resolve();
					release();
					await close;
					await owner.drain();
					warnings.mockRestore();
				}
			},
			40_000,
		);
	}

	it.skipIf(!url)(
		`${adapter}: a timed-out own release is reported and a peer cannot claim the live lease`,
		async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const gate = gateCommit(db.leaseTable);
			const owner = await db.open({ wrap: gate.wrap });
			const peer = await db.open();
			const release = owner.claimSession?.(ID, FILE);
			if (!release) throw new Error("UNKNOWN: no optimistic claim");
			const write = owner.writeText(FILE, HEADER).then(
				() => "written",
				(error: Error) => error.message,
			);
			const warnings = spyOn(logger, "warn");
			try {
				await mustObserve(gate.committed.promise, "server COMMIT");
				const [old] = await db.leases(ID);
				if (!old) throw new Error("UNKNOWN: no live lease to drain");
				expect(await write).toContain("did not answer within its bound");
				release();
				const started = performance.now();
				await owner.drain(FILE);
				const drainMs = performance.now() - started;
				expect(drainMs).toBeGreaterThanOrEqual(2_000);
				expect(drainMs).toBeLessThan(5_000);
				expect((await db.leases(ID)).map(row => row.holder)).toEqual([old.holder]);
				expect(
					warnings.mock.calls.some(
						([message, fields]) =>
							String(message).includes("drained with a session lease") &&
							(fields as { sessionId?: string } | undefined)?.sessionId === ID,
					),
				).toBe(true);
				const blocked = await peer.acquireSessionClaim?.(ID, FILE, { waitMs: 200 }).catch(() => null);
				blocked?.();
				expect(blocked).toBeNull();
				gate.deliver.resolve();
				await mustObserve(gate.deleting.promise, "holder-scoped delete");
				await owner.drain(FILE);
				expect(await db.leases(ID)).toEqual([]);
				const next = await peer.acquireSessionClaim?.(ID, FILE, { waitMs: 500 });
				expect(typeof next).toBe("function");
				next?.();
				await peer.drain(FILE);
			} finally {
				gate.deliver.resolve();
				release();
				await write;
				warnings.mockRestore();
			}
		},
		35_000,
	);
}
