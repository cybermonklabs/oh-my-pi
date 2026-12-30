/**
 * A transcript a refused close held is published by the next write that lands on the store: with every held entry,
 * with the spend summary of the body it published, and with one settlement notification
 * (`SessionManager.onJournalSettled`), which a reader of the journal's spend refreshes on. A hold that ends by a drop
 * notifies too, and a hold that ends while its close still runs notifies once. Real SQLite behind the SQL store
 * (RefusingSqlClient refuses as a read-only PostgreSQL pooler does).
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { heldIds, RefusingSqlClient, storedIds, storedSqlContent } from "../helpers/refusing-session-stores";
import { assistant, usage } from "./resume-tail-fixture";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const done of cleanup.splice(0).reverse()) await done();
});

function reply(text: string, cost: number) {
	return { ...assistant(text, "anthropic", "claude-sonnet-4-5"), usage: usage(10, cost) };
}

/** A child session whose first reply (cost 0.25) is stored, and the settlements said of any journal since. */
async function setup(name: string) {
	const client = new RefusingSqlClient(new SQL("sqlite::memory:"));
	cleanup.push(() => client.end());
	const storage = await SqlSessionStorage.create({ client });
	const settled: string[] = [];
	cleanup.push(SessionManager.onJournalSettled(file => settled.push(file)));
	const child = await SessionManager.open(path.resolve(`/sessions/parent/${name}.jsonl`), undefined, storage, {
		initialCwd: "/cwd",
	});
	cleanup.push(() => child.close().catch(() => undefined));
	child.appendMessage(reply(`${name}: first answer`, 0.25));
	await storage.drain();
	const file = child.getSessionFile() as string;
	return { client, storage, settled, child, file };
}

/** A write of another session that lands on `storage`: its close sends every session the store refused. */
async function landWrite(storage: SqlSessionStorage, dir: string): Promise<void> {
	const parent = SessionManager.create("/cwd", path.resolve(dir), storage);
	cleanup.push(() => parent.close().catch(() => undefined));
	parent.appendMessage(reply("the parent's write lands", 1));
	await parent.close();
}

describe("a held transcript's send settles its journal and publishes the spend of what it sent", () => {
	it("publishes every held entry with the body's whole spend, and notifies settlement once, after the send", async () => {
		// If this regresses, a reader of the child's spend keeps 0.25 for a journal that cost 0.75: the send publishes
		// no summary, or never says the journal settled.
		const { client, storage, settled, child, file } = await setup("Held");
		expect((await storage.readSpend!([file])).get(file)).toBe(0.25);

		client.refusal = "read-only";
		child.appendMessage(reply("Held: refused answer", 0.5));
		const ids = heldIds(child);
		child.seal({ keepEntries: true });
		await expect(child.close()).rejects.toThrow();
		expect(child.holdsTranscript()).toBe(true);
		// Held: no settlement yet, and the published summary still names the bytes the store holds.
		expect(settled.filter(f => f === file)).toEqual([]);
		client.refusal = undefined;
		expect((await storage.readSpend!([file])).get(file)).toBe(0.25);

		await landWrite(storage, "/sessions/main");
		await storage.drain();

		expect(child.holdsTranscript()).toBe(false);
		expect(storedIds(await storedSqlContent(client, file))).toEqual(ids);
		expect({
			spend: (await storage.readSpend!([file])).get(file),
			settled: settled.filter(f => f === file).length,
		}).toEqual({ spend: 0.75, settled: 1 });
	});

	it("notifies settlement when the hold ends because another writer changed the stored transcript", async () => {
		// If this regresses, a reader of the child's spend never reads the journal again after the hold ends.
		const { client, storage, settled, child, file } = await setup("Dropped");
		using _warn = spyOn(logger, "warn").mockImplementation(() => {});
		client.refusal = "read-only";
		child.appendMessage(reply("Dropped: refused answer", 0.5));
		child.seal({ keepEntries: true });
		await expect(child.close()).rejects.toThrow();
		expect(child.holdsTranscript()).toBe(true);
		client.refusal = undefined;
		expect(settled.filter(f => f === file)).toEqual([]);

		// Another writer replaces the stored transcript with bytes that are not this session's.
		const other = await SqlSessionStorage.create({ client, claims: false });
		const foreign = (await other.readText(file)).replace("Dropped: first answer", "Dropped: other writer!");
		await other.writeTextAtomic(file, foreign);
		await other.drain();

		await landWrite(storage, "/sessions/main");
		await storage.drain();

		expect({
			held: child.holdsTranscript(),
			stored: await storedSqlContent(client, file),
			settled: settled.filter(f => f === file).length,
		}).toEqual({ held: false, stored: foreign, settled: 1 });
	});

	it("notifies settlement once when another session's write sends the held transcript while its close still drains", async () => {
		// If this regresses, the close says again what the send already said, and a reader reads the journal twice.
		const { client, storage, settled, child, file } = await setup("Raced");
		client.refusal = "read-only";
		child.appendMessage(reply("Raced: refused answer", 0.5));
		const ids = heldIds(child);
		child.seal({ keepEntries: true });
		// The refused close holds the transcript and waits for its last drain. Before that drain returns, the store
		// accepts writes again, and another session's write lands and sends the held transcript.
		const drain = storage.drain.bind(storage);
		let raced = false;
		using _drain = spyOn(storage, "drain").mockImplementation(async (target?: string) => {
			if (target === file && !raced && child.holdsTranscript()) {
				raced = true;
				client.refusal = undefined;
				await landWrite(storage, "/sessions/main");
			}
			await drain(target);
		});
		await expect(child.close()).rejects.toThrow();

		expect({
			raced,
			held: child.holdsTranscript(),
			stored: storedIds(await storedSqlContent(client, file)),
			spend: (await storage.readSpend!([file])).get(file),
			settled: settled.filter(f => f === file).length,
		}).toEqual({ raced: true, held: false, stored: ids, spend: 0.75, settled: 1 });
	});
});
