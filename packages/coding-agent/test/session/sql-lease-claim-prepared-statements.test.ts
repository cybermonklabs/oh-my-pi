/**
 * A MySQL or MariaDB claim attempt sends each statement of its transaction with a token of its own in the text (see
 * `SqlSessionStorageBackend.#mysqlClaimRow`). A statement sent with parameters is prepared on its connection and
 * stays on the server while that connection lives, and the server's `max_prepared_stmt_count` counts every
 * connection's: a pooled connection that sent each attempt's lease statements with parameters kept two more for
 * every claim, until the server refused the next prepare of every client. The attempt sends them over the text
 * protocol, which prepares nothing, and gives its connection back to the pool.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { SESSION_SQL_POOL_MAX } from "@oh-my-pi/pi-coding-agent/session/session-storage-config";
import type { SqlSessionStorageTransaction } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { LEASE_BACKENDS, type LeaseDb, openLeaseDb, reserveWrapped, STILL } from "./sql-session-lease-fixture";

const url = LEASE_BACKENDS.find(backend => backend.adapter === "mysql")?.url;
const HELD_ID = "01a1f000-0000-7000-8000-0000000005a0";
/** How many claims, and how many refused claims, the case counts over. */
const CLAIMS = 40;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
}

/** The id of the `index`th session the case claims. */
function claimedId(index: number): string {
	return `01a1f000-0000-7000-8000-${(0x5b0 + index).toString(16).padStart(12, "0")}`;
}

it.skipIf(!url)(
	"keeps the server's prepared statements flat over 40 claims and 40 refused claims on one pooled connection (mysql)",
	async () => {
		// If this regresses, each claim attempt leaves its lease statements prepared on the pooled connection it ran on,
		// and the server's count grows with every claim until it refuses its clients' prepares.
		await using db = await openLeaseDb("mysql", url ?? "");
		let attempts = 0;
		const counted = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			unsafe(query, values) {
				if (/^START TRANSACTION \/\* omp-claim-[0-9a-f]+ \*\/$/.test(query)) attempts++;
				return executor.unsafe(query, values);
			},
		});
		// One connection in the store's pool, so every claim attempt runs on that same pooled connection.
		const store = await db.open({
			lease: STILL,
			poolMax: 1,
			wrap: client => ({
				options: client.options,
				unsafe: (query, values) => client.unsafe(query, values),
				transaction: callback => client.transaction(callback),
				end: () => client.end?.() ?? Promise.resolve(),
				...reserveWrapped(client, counted),
			}),
		});
		const holder = await db.open({ lease: STILL, poolMax: SESSION_SQL_POOL_MAX });
		const outside = new SQL(url ?? "", { max: 1 });
		const count = async (): Promise<number> =>
			Number(
				((await outside.unsafe("SHOW GLOBAL STATUS LIKE 'Prepared_stmt_count'")) as Array<{ Value: unknown }>)[0]
					?.Value,
			);
		const releases: Array<() => void> = [];
		try {
			const release = await holder.acquireSessionClaim?.(HELD_ID, sessionFile(db, HELD_ID));
			if (!release) throw new Error("UNKNOWN: the holder did not take its session");
			releases.push(release);
			// One claim and one refused claim first, so each statement whose text no attempt changes is prepared once
			// before the count.
			const first = await store.acquireSessionClaim?.(claimedId(0), sessionFile(db, claimedId(0)));
			if (!first) throw new Error("UNKNOWN: the store did not take a free session");
			releases.push(first);
			if (await store.acquireSessionClaim?.(HELD_ID, sessionFile(db, HELD_ID), { waitMs: 50 })) {
				throw new Error("UNKNOWN: the store took a session another store holds");
			}
			attempts = 0;
			const before = await count();
			for (let i = 1; i <= CLAIMS; i++) {
				const claimed = await store.acquireSessionClaim?.(claimedId(i), sessionFile(db, claimedId(i)));
				if (!claimed) throw new Error(`UNKNOWN: the store did not take free session ${i}`);
				releases.push(claimed);
				if (await store.acquireSessionClaim?.(HELD_ID, sessionFile(db, HELD_ID), { waitMs: 50 })) {
					throw new Error("UNKNOWN: the store took a session another store holds");
				}
			}
			const after = await count();
			// The controls, on a connection of their own: 40 texts with parameters add about 40, one text 40 times
			// about 1.
			const probe = new SQL(url ?? "", { max: 1 });
			let texts = 0;
			let oneText = 0;
			try {
				const p0 = await count();
				for (let i = 0; i < 40; i++) await probe.unsafe(`SELECT /* t${7000 + i} */ ? AS x`, [i]);
				const p1 = await count();
				for (let i = 0; i < 40; i++) await probe.unsafe("SELECT ? AS y", [i]);
				texts = p1 - p0;
				oneText = (await count()) - p1;
			} finally {
				await probe.close({ timeout: 0 });
			}
			console.log(
				`prepared statements over ${attempts} claim attempts: ${before} -> ${after}; 40 texts added ${texts}, one text 40 times added ${oneText}`,
			);
			if (texts < 35) throw new Error(`UNKNOWN: 40 texts on one connection moved the server's count by ${texts}`);
			if (oneText > 2) throw new Error(`UNKNOWN: one text sent 40 times moved the server's count by ${oneText}`);
			if (attempts < 2 * CLAIMS) {
				throw new Error(
					`UNKNOWN: ${2 * CLAIMS} claims sent only ${attempts} claim attempts on a reserved connection`,
				);
			}
			expect({ added: after - before <= 2 ? "flat" : `${after - before} more` }).toEqual({ added: "flat" });
		} finally {
			await outside.close({ timeout: 0 });
			for (const release of releases) release();
			await store.drain();
			await holder.drain();
		}
	},
	120_000,
);
