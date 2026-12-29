// Probe, not for the line: an entry recorded while /new saves the session it leaves.
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SqlSessionStorageAdapter, SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { LEASE_BACKENDS, LeaseProcess, openLeaseDb, STILL, transcript } from "./sql-session-lease-fixture";

const holds = (values: unknown[] | undefined, text: string): boolean =>
	(values ?? []).some(value =>
		typeof value === "string"
			? value.includes(text)
			: value instanceof Uint8Array
				? Buffer.from(value).toString("utf8").includes(text)
				: false,
	);

/** `trigger`: the text whose statement is under way when the late entry is recorded. `late`: what the store does with it. */
async function probe(adapter: SqlSessionStorageAdapter, url: string, trigger: "EDITED" | "EARLY", late: "slow" | "refused") {
	await using db = await openLeaseDb(adapter, url);
	const plain = await db.open({ lease: STILL });
	const id = Bun.randomUUIDv7();
	const own = path.join(db.dir.path(), "sessions", "-project-", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	await plain.writeText(own, transcript(id, "FIRST"));
	await plain.drain();
	const live: { manager?: SessionManager } = {};
	const gate = Promise.withResolvers<void>();
	const events: string[] = [];
	let refuseEdit = false;
	let armed = false;
	let accepts = false;
	type Unsafe = (query: string, values?: unknown[]) => Promise<unknown>;
	const watched =
		(unsafe: Unsafe): Unsafe =>
		async (query, values) => {
			if (refuseEdit && holds(values, "EDITED")) throw new Error("probe: the store refuses the edit");
			if (armed && holds(values, trigger) && !holds(values, "LATE")) {
				armed = false;
				events.push(`${trigger} is being stored, LATE is recorded`);
				live.manager?.appendMessage({ role: "user", content: "LATE", timestamp: 3 });
			}
			if (!holds(values, "LATE")) return unsafe(query, values);
			if (late === "refused" && !accepts) {
				events.push("LATE refused");
				throw new Error("probe: the store refuses the late entry");
			}
			await gate.promise;
			const result = await unsafe(query, values);
			events.push("LATE stored");
			return result;
		};
	// SQLite sends its statements through the client, MySQL through a transaction, PostgreSQL through a reserved connection.
	const watch = <T extends object>(executor: T): T =>
		new Proxy(executor, {
			get(target, property) {
				const value: unknown = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				if (property === "unsafe") return watched(value.bind(target) as Unsafe);
				if (property === "transaction")
					return (callback: (transaction: object) => Promise<void>) =>
						value.call(target, (transaction: object) => callback(watch(transaction)));
				if (property === "reserve") return async () => watch((await value.call(target)) as object);
				return value.bind(target);
			},
		});
	const store = await db.open({ lease: STILL, wrap: (client: SqlSessionStorageClient) => watch(client) });
	const manager = await SessionManager.open(own, path.dirname(own), store, { suppressBreadcrumb: true });
	live.manager = manager;
	await manager.claimOpenedSession();
	manager.onPersistenceError?.((error: unknown) => events.push(`told: ${String(error)}`));
	if (trigger === "EDITED") {
		refuseEdit = true;
		manager.updateEntryBody("m1", entry => {
			if (entry.type === "message" && entry.message.role === "user") entry.message.content = "EDITED";
		});
		await manager.rewriteEntries().catch(error => events.push(`edit: ${error instanceof Error ? error.message : error}`));
		refuseEdit = false;
	}
	await using other = await LeaseProcess.start(
		{ dsn: db.dsn, table: db.table, leaseTable: db.leaseTable, lease: STILL },
		db.dir.join("other-home"),
	);
	const claimElsewhere = async (when: string): Promise<void> => {
		const report = (await other.run({ op: "claim", sessionId: id, path: own })) as { held?: boolean; error?: string };
		events.push(`${when}: another process ${report.held ? "GETS" : "is refused"} the session${report.error ? ` (${report.error})` : ""}`);
		if (report.held) await other.run({ op: "release", sessionId: id });
	};
	await claimElsewhere("control, before /new");
	armed = true;
	if (trigger === "EARLY") manager.appendMessage({ role: "user", content: "EARLY", timestamp: 2 });
	let returned = false;
	const leaving = manager.newSession().then(
		() => {
			returned = true;
			events.push(`newSession returned, ${manager.getSessionFile() === own ? "stayed" : "left"}`);
		},
		error => {
			returned = true;
			events.push(
				`newSession rejected (${error instanceof Error ? error.message : error}), ${manager.getSessionFile() === own ? "stayed" : "left"}, LATE in memory: ${JSON.stringify(manager.getEntries()).includes("LATE")}`,
			);
			if (process.env.PROBE_STACK) console.log((error as Error).stack);
		},
	);
	await Promise.race([leaving, Bun.sleep(2500)]);
	if (!returned) events.push("newSession still waits after 2.5 s");
	await claimElsewhere(late === "slow" ? "while LATE is on its way" : "after the refusal");
	gate.resolve();
	await leaving;
	accepts = true;
	if (manager.getSessionFile() === own) {
		await manager.newSession().then(
			() => events.push(`second newSession returned, ${manager.getSessionFile() === own ? "stayed" : "left"}`),
			error => events.push(`second newSession rejected (${error instanceof Error ? error.message : error})`),
		);
	}
	await manager.close().catch(error => events.push(`close: ${error}`));
	const content = (await db.row(own))?.content ?? "";
	events.push(`stored at the end: ${["FIRST", "EDITED", "EARLY", "LATE"].filter(text => content.includes(text)).join(" ")}`);
	return events;
}

for (const { adapter, url } of LEASE_BACKENDS) {
	if (!url) continue;
	describe(`probe on ${adapter}`, () => {
		for (const trigger of ["EDITED", "EARLY"] as const) {
			for (const late of ["slow", "refused"] as const) {
				it(`${trigger} ${late}`, async () => {
					const events = await probe(adapter, url, trigger, late);
					console.log(`CASE ${adapter}, ${trigger}, late entry ${late}:\n   ${events.join("\n   ")}`);
					expect(events.length).toBeGreaterThan(0);
				}, 60_000);
			}
		}
	});
}
