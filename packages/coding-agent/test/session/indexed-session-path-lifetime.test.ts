import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultSessionStorage, setDefaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage-errors";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { assistant, RefusingSqlClient, storedSqlContent } from "../helpers/refusing-session-stores";
import { heldDriverText } from "../helpers/driver-text";
import { useAgentDir } from "../helpers/settings-test-state";
import {
	type GatedClient,
	LEASE_BACKENDS,
	gatedClient,
	openLeaseDb,
	STILL,
	transcript,
	userTurn,
	until,
} from "./sql-session-lease-fixture";

const ID = "01a1f100-0000-7000-8000-0000000000c1";

for (const { adapter, url } of LEASE_BACKENDS) {
	it.skipIf(!url)(`a rejected open leaves no key hold (${adapter})`, async () => {
		await using db = await openLeaseDb(adapter, url!);
		const storage = await db.open({ claims: false, load: false });
		const file = db.dir.join("invalid.jsonl");
		await storage.writeText(file, '{"type":"message","id":"bad"}\n');
		await expect(SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true })).rejects.toThrow(
			"header",
		);
		expect(storage.isLoaded(file)).toBe(false);
		await storage.writeText(file, transcript(ID, "valid now"));
		const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
		await manager.close();
		expect(storage.isLoaded(file)).toBe(false);
	});

	it.skipIf(!url)(`fresh create and newSession release both key scopes on close (${adapter})`, async () => {
		await using db = await openLeaseDb(adapter, url!);
		const storage = await db.open({ claims: false, load: false });
		const manager = SessionManager.create(db.dir.path(), db.dir.join("sessions"), storage, {
			suppressBreadcrumb: true,
		});
		const first = manager.getSessionFile()!;
		manager.appendMessage(userTurn("first session"));
		manager.appendMessage(assistant("first reply"));
		await manager.flush();
		await manager.newSession();
		const second = manager.getSessionFile()!;
		expect(second).not.toBe(first);
		manager.appendMessage(userTurn("second session"));
		manager.appendMessage(assistant("second reply"));
		await manager.flush();
		expect(storage.isLoaded(first)).toBe(true);
		expect(storage.isLoaded(second)).toBe(true);
		await manager.close();
		expect([storage.isLoaded(first), storage.isLoaded(second)]).toEqual([false, false]);
		expect((await db.row(first))?.content).toContain("first session");
		expect((await db.row(second))?.content).toContain("second session");
	});

	it.skipIf(!url)(`a last release waits for an open writer, then evicts (${adapter})`, async () => {
		await using db = await openLeaseDb(adapter, url!);
		const storage = await db.open({ claims: false, load: false });
		const file = db.dir.join("writer.jsonl");
		await storage.writeText(file, transcript(ID, "before"));
		storage.holdPath(file);
		const writer = storage.openWriter(file);
		storage.releasePath(file);
		expect(storage.existsSync(file)).toBe(true);
		await writer.append('{"type":"custom","id":"written"}\n');
		await writer.close();
		await storage.drain();
		expect(storage.isLoaded(file)).toBe(false);
		expect(() => storage.statSync(file)).toThrow(SessionIndexScopeError);
		expect((await db.row(file))?.content).toContain('"id":"written"');
	});

	for (const sync of [false, true]) {
		it.skipIf(!url)(
			`a last release waits for ${sync ? "queued sync" : "in-flight async"} work, then evicts (${adapter})`,
			async () => {
				await using db = await openLeaseDb(adapter, url!);
				let gate!: GatedClient;
				const paused = Promise.withResolvers<void>();
				const resume = Promise.withResolvers<void>();
				let holding = false;
				const storage = await db.open({
					claims: false,
					load: false,
					wrap: client => {
						gate = gatedClient(client, /INSERT INTO/, "before");
						if (adapter !== "sqlite") return gate.client;
						return {
							...gate.client,
							async unsafe(query, values) {
								if (holding && /INSERT INTO/.test(query)) {
									paused.resolve();
									await resume.promise;
								}
								return client.unsafe(query, values);
							},
						};
					},
				});
				const file = db.dir.join("queued.jsonl");
				await storage.load({ paths: [file] });
				storage.holdPath(file);
				gate.close();
				holding = true;
				const content = transcript(ID, "queued content");
				const writing = sync
					? (storage.writeTextSync(file, content), storage.drain())
					: storage.writeText(file, content);
				try {
					await (adapter === "sqlite" ? paused.promise : gate.paused());
					storage.releasePath(file);
					expect(storage.isLoaded(file)).toBe(true);
				} finally {
					gate.open();
					resume.resolve();
				}
				await writing;
				await storage.drain();
				expect(storage.isLoaded(file)).toBe(false);
				expect((await db.row(file))?.content).toContain("queued content");
			},
		);
	}

	it.skipIf(!url)(`renameSessionTitle evicts after its outer claim releases (${adapter})`, async () => {
		await using db = await openLeaseDb(adapter, url!);
		await using cleanup = new AsyncDisposableStack();
		useAgentDir(cleanup, db.dir.join("agent"));
		const previous = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previous));
		const storage = await db.open({ load: false, lease: STILL });
		const file = db.dir.join(`2026-12-05T00-00-00-001Z_${ID}.jsonl`);
		await storage.writeText(file, transcript(ID, "rename this"));
		setDefaultSessionStorage(storage);
		expect(await SessionManager.renameSessionTitle(file, "renamed title")).toBe("renamed title");
		await storage.drain();
		expect(storage.isLoaded(file)).toBe(false);
		expect((await db.row(file))?.title).toBe("renamed title");
	});

	for (const coverage of ["directory", "prefix", "whole"] as const) {
		it.skipIf(!url)(`close preserves ${coverage} load completeness (${adapter})`, async () => {
			await using db = await openLeaseDb(adapter, url!);
			const storage = await db.open({ claims: false, load: false });
			const file = db.dir.join("covered", "session.jsonl");
			await storage.writeText(file, transcript(ID, "keep listed"));
			if (coverage === "whole") await storage.refresh();
			else
				await storage.load(
					coverage === "directory" ? { dirs: [path.dirname(file)] } : { prefixes: [file.slice(0, -6)] },
				);
			const manager = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true });
			await manager.close();
			expect(storage.isLoaded(file)).toBe(true);
			const listed =
				coverage === "prefix"
					? storage.listPrefixSync(file.slice(0, -6))
					: storage.listFilesSync(path.dirname(file), "*.jsonl");
			expect(listed).toEqual([file]);
		});
	}
}

it("a failed close retains its key until a later successful store write sends the held transcript", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	await using cleanup = new AsyncDisposableStack();
	useAgentDir(cleanup, db.dir.join("agent"));
	const client = new RefusingSqlClient(new SQL(db.dsn));
	try {
		const storage = await SqlSessionStorage.create({ client });
		const manager = SessionManager.create(db.dir.path(), db.dir.join("held"), storage, { suppressBreadcrumb: true });
		manager.appendMessage(userTurn("before refusal"));
		manager.appendMessage(assistant("before reply"));
		await manager.flush();
		const file = manager.getSessionFile()!;
		client.refusal = "connection";
		manager.appendMessage(userTurn("during refusal"));
		manager.appendMessage(assistant("held reply"));
		await expect(manager.flush()).rejects.toThrow();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(true);
		expect(storage.isLoaded(file)).toBe(true);
		client.refusal = undefined;
		const other = SessionManager.create(db.dir.path(), db.dir.join("other"), storage, { suppressBreadcrumb: true });
		other.appendMessage(userTurn("store is back"));
		other.appendMessage(assistant("other reply"));
		await other.flush();
		await other.close();
		expect(manager.holdsTranscript()).toBe(false);
		expect(storage.isLoaded(file)).toBe(false);
		expect(await storedSqlContent(client, file)).toContain("held reply");
	} finally {
		client.refusal = undefined;
		await client.end();
	}
});

for (const present of [false, true]) {
	it(`an outage on an unknown ${present ? "existing" : "missing"} path rejects without publishing a new session`, async () => {
		await using db = await openLeaseDb("sqlite", "sqlite");
		const writer = await db.open({ claims: false, load: false });
		const file = db.dir.join("unknown.jsonl");
		const original = transcript(ID, "hidden existing transcript");
		if (present) await writer.writeText(file, original);
		const client = new RefusingSqlClient(new SQL(db.dsn));
		try {
			const storage = await SqlSessionStorage.create({ client, table: db.table });
			expect(storage.isLoaded(file)).toBe(false);
			client.refusal = "connection";
			// The client's refusal reaches the caller held: its words are the held error's `driverError`.
			const refused = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true }).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(heldDriverText(refused)).toContain("Failed to connect");
			client.refusal = undefined;
			expect((await db.row(file))?.content).toBe(present ? original : undefined);
		} finally {
			client.refusal = undefined;
			await client.end();
		}
	});
}

it("a cached absent path is still refreshed before open and an outage is not treated as a first-write refusal", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	const client = new RefusingSqlClient(new SQL(db.dsn));
	try {
		const storage = await SqlSessionStorage.create({ client });
		const file = db.dir.join("cached-absent.jsonl");
		await storage.load({ paths: [file] });
		expect(storage.existsSync(file)).toBe(false);
		const refresh = spyOn(storage, "refresh");
		try {
			client.refusal = "connection";
			// The client's refusal reaches the caller held: its words are the held error's `driverError`.
			const refused = await SessionManager.open(file, undefined, storage, { suppressBreadcrumb: true }).then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(heldDriverText(refused)).toContain("Failed to connect");
			expect(refresh.mock.calls).toEqual([[{ paths: [file] }]]);
		} finally {
			refresh.mockRestore();
		}
	} finally {
		client.refusal = undefined;
		await client.end();
	}
});

it("terminal entry release ends a plain failed close's key hold, after preserving it through the failure", async () => {
	await using db = await openLeaseDb("sqlite", "sqlite");
	await using cleanup = new AsyncDisposableStack();
	useAgentDir(cleanup, db.dir.join("agent"));
	const client = new RefusingSqlClient(new SQL(db.dsn));
	try {
		const storage = await SqlSessionStorage.create({ client });
		const manager = SessionManager.create(db.dir.path(), db.dir.join("discarded"), storage, {
			suppressBreadcrumb: true,
		});
		manager.appendMessage(userTurn("before refusal"));
		manager.appendMessage(assistant("before reply"));
		await manager.flush();
		const file = manager.getSessionFile()!;
		client.refusal = "permission";
		manager.appendMessage(userTurn("discard this"));
		manager.appendMessage(assistant("discarded reply"));
		await expect(manager.flush()).rejects.toThrow();
		await expect(manager.close()).rejects.toThrow();
		expect(manager.holdsTranscript()).toBe(false);
		expect(storage.isLoaded(file)).toBe(true);
		manager.releaseRetainedEntries();
		client.refusal = undefined;
		await until(() => !storage.isLoaded(file), 1_000, { what: "terminal key-scope release" });
		expect(await storedSqlContent(client, file)).toContain("before reply");
		expect(await storedSqlContent(client, file)).not.toContain("discarded reply");
	} finally {
		client.refusal = undefined;
		await client.end();
	}
});
