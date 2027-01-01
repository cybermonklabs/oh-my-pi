/**
 * Which statements of the store write a session id into their text, and whether the settings audit says so.
 *
 * The audit exempts `backslash_quote` and `standard_conforming_strings` because no string literal the store
 * sends holds a backslash. That reason has to name every statement that writes a value in rather than binding
 * it, or a later reader cannot check it: the lease heartbeat's one message does, and so does the lease fence
 * of every write, whatever its session id: an id the plain-literal pattern takes goes in as itself, any other as
 * its UTF-8 bytes in hex, which hold no quote and no backslash. A fence binds its values only for an id with a
 * NUL, which no lease row can hold.
 *
 * PostgreSQL only, as `OMP_TEST_SQL_POSTGRES_URL` names it: the inline fence is PostgreSQL's.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { PG_SESSION_SETTINGS } from "@oh-my-pi/pi-coding-agent/session/sql-session-postgres-settings";
import type {
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { openLeaseDb, reserveWrapped, transcript } from "./sql-session-lease-fixture";

const URL_ENV = process.env.OMP_TEST_SQL_POSTGRES_URL;
const CANONICAL = "01a2a555-4043-7000-8000-0000000008a0";
const NONCANONICAL = "noncanonical-'\\id";

it.skipIf(!URL_ENV)("the settings reason names every statement that writes a session id in", async () => {
	await using db = await openLeaseDb("postgres", URL_ENV ?? "");
	const statements: { plain: boolean; hex: boolean; bound: boolean }[] = [];
	let active: string | undefined;
	const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (active !== undefined && /FOR (?:KEY )?SHARE/.test(query) && query.includes(db.leaseTable)) {
				const hex = Buffer.from(active, "utf8").toString("hex");
				statements.push({
					plain: query.includes(`'${active}'`),
					hex: query.includes(`pg_catalog.decode('${hex}', 'hex')`),
					bound: values?.includes(active) ?? false,
				});
			}
			return connection.unsafe(query, values);
		},
	});
	const store = await db.open({
		wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
			options: base.options,
			unsafe: (query, values) => base.unsafe(query, values),
			transaction: work => base.transaction(work),
			end: () => base.end?.() ?? Promise.resolve(),
			...reserveWrapped(base, wrap),
		}),
	});
	const releases: (() => void)[] = [];
	try {
		for (const [index, id] of [CANONICAL, NONCANONICAL].entries()) {
			const file = path.join(db.dir.path(), "sessions", `${index}.jsonl`);
			const release = await store.acquireSessionClaim?.(id, file);
			if (typeof release !== "function") throw new Error("UNKNOWN: the lease was not acquired");
			releases.push(release);
			await store.writeText(file, transcript(id, "warm"));
			active = id;
			const writer = store.openWriter(file, { flags: "a" });
			await writer.append(`${JSON.stringify({ type: "message", id: "m2" })}\n`);
			await writer.close();
			active = undefined;
		}
		const exemption = PG_SESSION_SETTINGS.find(setting => setting.name === "backslash_quote")?.kind;
		if (exemption?.kind !== "exempt") throw new Error("UNKNOWN: backslash_quote carries no exemption to read");
		console.log(JSON.stringify({ statements, reason: exemption.reason }));
		// Seen nothing is not a pass: each fence wrote its id in, the canonical one as itself, the other in hex.
		expect(statements).toEqual([
			{ plain: true, hex: false, bound: false },
			{ plain: false, hex: true, bound: false },
		]);
		expect(exemption.reason).toContain("lease heartbeat");
		expect(exemption.reason).toContain("lease fence");
	} finally {
		for (const release of releases) release();
		await store.drain();
	}
});

/** Ids a plain literal admits that hold the fence template's markers: each must be written in once, as itself. */
const MARKER_IDS = ["marker@holder", "@holder", "marker@sid@holder"];

it.skipIf(!URL_ENV)(
	"writes in an id that holds a marker of the fence's template as itself, so its writes land",
	async () => {
		await using db = await openLeaseDb("postgres", URL_ENV ?? "");
		/** The ids a fence wrote in as their own literal, its holder's literal after it. */
		const inline = new Set<string>();
		const wrap = (connection: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
			async unsafe(query, values) {
				for (const id of MARKER_IDS) if (query.includes(`session_id = '${id}' AND holder = '`)) inline.add(id);
				return connection.unsafe(query, values);
			},
		});
		const store = await db.open({
			wrap: (base: SqlSessionStorageClient): SqlSessionStorageClient => ({
				options: base.options,
				unsafe: (query, values) => base.unsafe(query, values),
				transaction: work => base.transaction(work),
				end: () => base.end?.() ?? Promise.resolve(),
				...reserveWrapped(base, wrap),
			}),
		});
		const releases: (() => void)[] = [];
		const results: Record<string, { written: string; appended: boolean; inline: boolean; lost: boolean }> = {};
		try {
			for (const [index, id] of MARKER_IDS.entries()) {
				const file = path.join(db.dir.path(), "sessions", `marker-${index}.jsonl`);
				const release = await store.acquireSessionClaim?.(id, file);
				if (typeof release !== "function") throw new Error(`UNKNOWN: the lease of ${id} was not acquired`);
				releases.push(release);
				// A write and an append: the whole-file write and the append each send the fence of a claimed session.
				const written = await store.writeText(file, transcript(id, "first")).then(
					() => "landed",
					(err: unknown) => `failed: ${err instanceof Error ? err.message : String(err)}`,
				);
				const writer = store.openWriter(file, { flags: "a" });
				await writer.append(`${JSON.stringify({ type: "message", id: "m2" })}\n`);
				await writer.close().catch(() => undefined);
				const content = (await db.row(file))?.content ?? "";
				results[id] = {
					written,
					appended: content.includes('"id":"m2"'),
					inline: inline.has(id),
					lost: store.sessionClaimLost?.(id) ?? false,
				};
			}
			console.log(JSON.stringify(results));
			const expected = { written: "landed", appended: true, inline: true, lost: false };
			expect(results).toEqual(Object.fromEntries(MARKER_IDS.map(id => [id, expected])));
		} finally {
			for (const release of releases) release();
			await store.drain().catch(() => undefined);
		}
	},
);
