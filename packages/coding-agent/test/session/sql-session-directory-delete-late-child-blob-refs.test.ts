/**
 * A child another store commits under a session's artifacts directory during a directory delete keeps its
 * row, bytes and blob references. The hook injects the child after the delete's session statements and
 * immediately before its reference read, recognizing both keyed reads and the legacy directory read.
 * PostgreSQL from OMP_TEST_SQL_POSTGRES_URL.
 */
import { expect, it } from "bun:test";
import { openLeaseDb } from "./sql-session-lease-fixture";
import { recordingClient } from "./sql-statement-recorder";

const PG = process.env.OMP_TEST_SQL_POSTGRES_URL;
const header = (id: string): string => `${JSON.stringify({ type: "session", version: 3, id, cwd: "/dir-delete" })}\n`;
const line = (text: string): string =>
	`${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: text } })}\n`;

it.skipIf(!PG)(
	"BASEREFS postgres: a child committed under the directory during a directory delete keeps its references",
	async () => {
		await using db = await openLeaseDb("postgres", PG as string);
		let hook: (() => Promise<void>) | undefined;
		const deleter = await db.open({
			claims: false,
			wrap: client =>
				recordingClient(client, [], {
					before: query => {
						// The delete's reference read: the new child must not join the already-locked session paths.
						if (!hook || !/^SELECT sha256, path FROM \S+_refs WHERE (?:substr|path IN)/.test(query))
							return undefined;
						const run = hook;
						hook = undefined;
						return run();
					},
				}),
		});
		const writer = await db.open({ claims: false });
		const image = Buffer.alloc(2048, 7);
		const hash = new Bun.SHA256().update(image).digest("hex");
		writer.blobTier.store(hash, image, "image/png");
		await writer.drain();
		await writer.writeText("/sessions/--k--/keeper.jsonl", `${header("k")}${line(`blob:sha256:${hash} keep`)}`);
		const P = "/sessions/--p--/2026-12-05T00-00-00-001Z_01a1f600-0000-7000-8000-00000000000a.jsonl";
		const LATE = `${P.slice(0, -".jsonl".length)}/Late.jsonl`;
		await deleter.writeText(P, `${header("a")}${line("a")}`);
		await deleter.drain();
		await writer.drain();
		let fired = false;
		hook = async () => {
			fired = true;
			await writer.writeText(LATE, `${header("late")}${line(`blob:sha256:${hash} late`)}`);
			await writer.drain();
		};
		await deleter.deleteSessionWithArtifacts(P);
		await deleter.drain();
		const stored = await db.row(LATE);
		const refs = (await db.sql(`SELECT sha256 FROM ${db.table}_refs WHERE path = $1`, [LATE])).map(row =>
			String(row.sha256),
		);
		console.log(
			"BASEREFS",
			JSON.stringify({
				fired,
				stored: stored ? { byteLen: stored.byteLen, length: Buffer.byteLength(stored.content) } : null,
				refs: refs.length,
			}),
		);
		expect({ fired, kept: stored !== undefined, refs }).toEqual({ fired: true, kept: true, refs: [hash] });
	},
);
