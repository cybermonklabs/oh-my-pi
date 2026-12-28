/**
 * An opt-in to resume a session on a store that takes no ownership lease (Redis) is for the session, by the id its
 * header named when the opt-in was given, not for its key. Another omp process may store a different session at that
 * key afterwards: every write this process makes through the opt-in (the live manager's own entries and title, a
 * path-aimed rename or custom-entry append) re-checks that the key still holds that session, and is refused, with
 * nothing written and no move to a sibling, when it does not.
 *
 * The tree's consent (a subagent transcript under a journal this thread holds) covers, at each key in the tree, only
 * the session a writer of this thread created there: a key another process stored a session at, or one whose
 * session was replaced since, is refused as any resume without the opt-in is.
 *
 * One process; a second Redis store under the same prefix stands for the other omp process.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import * as path from "node:path";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	beginLeaseMove,
	confirmWriterClaim,
	journalWrite,
	type WriterLease,
} from "@oh-my-pi/pi-coding-agent/session/writer-lease";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { cleanupRedisPrefix } from "../helpers/redis-session-fixture";
import { transcript } from "./sql-session-lease-fixture";

setDefaultTimeout(60_000);

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function refusal(id: string): string {
	return (
		`Session ${id} cannot be resumed: its session store takes no ownership lease, so another omp process could ` +
		`write the same session. To open it anyway, pass --allow-unleased-resume to the command that opens ` +
		`it, or set allowUnleasedResume to true in the RPC command, the ACP request's _meta or the SDK call. ` +
		`Each command that opens a session names the flag in its own help.`
	);
}

/**
 * A store under `prefix` on a client of its own, which `capture` is handed. Its cleanup deletes every key under
 * `prefix`, so the last of a prefix's stores to close leaves none.
 */
async function sharedStore(prefix: string, capture?: (client: RedisClient) => void): Promise<RedisSessionStorage> {
	const client = new RedisClient(REDIS_URL);
	const storage = await RedisSessionStorage.create({ client, prefix });
	capture?.(client);
	cleanups.push(async () => {
		await storage.drain().catch(() => undefined);
		await cleanupRedisPrefix(client, prefix);
	});
	return storage;
}

/** What a fresh reader of the store holds at `key` now. */
async function freshRead(prefix: string, key: string): Promise<string | null> {
	const client = new RedisClient(REDIS_URL);
	try {
		const reader = await RedisSessionStorage.create({ client, prefix });
		await reader.refresh?.();
		return (await reader.exists(key)) ? await reader.readText(key) : null;
	} finally {
		client.close();
	}
}

/**
 * Session A stored on Redis (`head`, its transcript, then `tail`), resumed by a writer manager of this thread with the
 * opt-in for A, the client of its store, and a second store (`elsewhere`) under the same prefix for the other process.
 */
async function resumedWithOptIn(tail = "", head = "") {
	const dir = TempDir.createSync("@omp-consent-key-");
	cleanups.push(() => dir.remove());
	const prefix = `omp-consent-key:${crypto.randomUUID()}:`;
	const clients: RedisClient[] = [];
	const storage = await sharedStore(prefix, value => clients.push(value));
	const elsewhere = await sharedStore(prefix);
	const storageBefore = defaultSessionStorage();
	cleanups.push(() => setDefaultSessionStorage(storageBefore));
	setDefaultSessionStorage(storage);
	const id = Bun.randomUUIDv7();
	const file = path.join(dir.path(), "sessions", `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	storage.ensureDirSync(path.dirname(file));
	await storage.writeText(file, head + transcript(id, "stored", dir.path()) + tail);
	await storage.drain();
	const consent = { allowUnleasedResume: id, entryPoint: true };
	const manager = await SessionManager.open(file, path.dirname(file), storage, {
		suppressBreadcrumb: true,
		...consent,
	});
	cleanups.push(() => manager.close().catch(() => undefined));
	manager.claimForWriting(consent);
	expect(manager.resumedWithUnleasedConsent()).toBe(true);
	/**
	 * Store session `other` (`head`, then its transcript with the message `text`) at `key` from the other process;
	 * returns the bytes it stored.
	 */
	const storeElsewhere = async (key: string, other = Bun.randomUUIDv7(), text = "new writer", head = "") => {
		const body = head + transcript(other, text, dir.path());
		elsewhere.ensureDirSync(path.dirname(key));
		await elsewhere.writeText(key, body);
		await elsewhere.drain();
		return { other, body };
	};
	return { dir, prefix, storage, client: clients[0], id, file, manager, storeElsewhere };
}

/** A turn with an answer, so the session is kept (a session with only a draft is dropped at a close). */
async function appendTurn(manager: SessionManager): Promise<void> {
	manager.appendMessage({ role: "user", content: "a turn", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "an answer" }],
		api: "openai-completions",
		provider: "loopback",
		model: "default-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
}

/** The keys the store holds under `dir`. */
async function keysUnder(prefix: string, dir: string): Promise<string[]> {
	const client = new RedisClient(REDIS_URL);
	try {
		const reader = await RedisSessionStorage.create({ client, prefix });
		await reader.refresh?.({ dirs: [dir] });
		return reader.listFilesSync(dir, "*.jsonl").sort();
	} finally {
		client.close();
	}
}

describe.skipIf(!REDIS_URL)("writes through an opt-in, once another process stored a session at the key", () => {
	it("goes on while the key still holds the session the opt-in named", async () => {
		// The control: the check lets this process's own writes through, so a refusal below is the key's.
		const { prefix, file, manager } = await resumedWithOptIn();
		expect(await manager.setSessionName("own title", "user")).toBe(true);
		manager.appendCustomEntry("own-entry", {});
		await manager.flush();
		const stored = (await freshRead(prefix, file)) ?? "";
		expect(stored).toContain("own title");
		expect(stored).toContain("own-entry");
	});

	it("refuses a path-aimed title rename, and writes nothing", async () => {
		const { prefix, file, storeElsewhere } = await resumedWithOptIn();
		const { body } = await storeElsewhere(file);
		expect(await SessionManager.renameSessionTitle(file, "a title for A only")).toBeNull();
		expect(await freshRead(prefix, file)).toBe(body);
	});

	it("refuses a path-aimed custom-entry append, and writes nothing", async () => {
		const { prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const { other, body } = await storeElsewhere(file);
		expect(
			await SessionManager.appendCustomEntriesToFile(other, file, [{ customType: "probe", data: {} }], storage),
		).toBe("refused");
		expect(await freshRead(prefix, file)).toBe(body);
	});

	it("refuses the live manager's title, writes nothing, and moves the session nowhere", async () => {
		const { prefix, id, file, manager, storeElsewhere } = await resumedWithOptIn();
		const keysBefore = await keysUnder(prefix, path.dirname(file));
		const { body } = await storeElsewhere(file);
		const failure = await manager
			.setSessionName("a title for A only", "user")
			.then(() => manager.flush())
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(await freshRead(prefix, file)).toBe(body);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id, file });
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
		// The close still makes the writes the refusal left owed; they go through the same opt-in, and are refused.
		await manager.close().catch(() => undefined);
		expect(await freshRead(prefix, file)).toBe(body);
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
	});

	it("refuses the live manager's next entry, writes nothing, and moves the session nowhere", async () => {
		const { prefix, id, file, manager, storeElsewhere } = await resumedWithOptIn();
		const keysBefore = await keysUnder(prefix, path.dirname(file));
		const { body } = await storeElsewhere(file);
		manager.appendCustomEntry("for-A-only", {});
		const failure = await manager.flush().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(await freshRead(prefix, file)).toBe(body);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id, file });
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
		await manager.close().catch(() => undefined);
		expect(await freshRead(prefix, file)).toBe(body);
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
	});

	it("refuses the whole rewrite a torn record asks for, writes nothing, and moves the session nowhere", async () => {
		// A torn last record (a write cut short) makes the next write publish the whole journal again, not append to
		// it. The other process's session is exactly as long as what the key held: the store's size check alone lets
		// that rewrite through, so only the check of the key's session refuses it.
		const { dir, prefix, id, file, manager, storeElsewhere } = await resumedWithOptIn('{"type":"message","id":"m2"');
		expect(manager.loadedMalformedRecords).toBe(1);
		const keysBefore = await keysUnder(prefix, path.dirname(file));
		const stored = (await freshRead(prefix, file)) ?? "";
		const other = Bun.randomUUIDv7();
		const text = "t".repeat(Buffer.byteLength(stored) - Buffer.byteLength(transcript(other, "", dir.path())));
		const { body } = await storeElsewhere(file, other, text);
		expect(Buffer.byteLength(body)).toBe(Buffer.byteLength(stored));
		manager.appendCustomEntry("for-A-only", {});
		const failure = await manager.flush().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(await freshRead(prefix, file)).toBe(body);
		expect({ id: manager.getSessionId(), file: manager.getSessionFile() }).toEqual({ id, file });
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
		await manager.close().catch(() => undefined);
		expect(await freshRead(prefix, file)).toBe(body);
		expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
	});
});

/**
 * Run `before`, the other process's write, just before `client` sends the first EVAL of a script whose marker line
 * names one of `tags` and, with `marker`, one of whose arguments holds it; that EVAL then goes on as it was sent. The
 * record names the script `before` ran at, once it has.
 */
function beforeScript(client: RedisClient, tags: readonly string[], before: () => Promise<void>, marker?: string) {
	const hit: { tag?: string; guard?: string } = {};
	const send = client.send.bind(client);
	const spy = spyOn(client, "send").mockImplementation(async (command: string, args: string[]) => {
		const tag =
			command === "EVAL" && hit.tag === undefined
				? tags.find(name => args[0].startsWith(`-- ${name}\n`))
				: undefined;
		if (tag && (marker === undefined || args.some(arg => arg.includes(marker)))) {
			hit.tag = tag;
			// The session the script's key guard asks the key to hold (`=<id>`), the next-to-last argument.
			hit.guard = args.at(-2);
			await before();
		}
		return send(command, args);
	});
	cleanups.push(() => spy.mockRestore());
	return hit;
}

/** A transcript of a new session exactly as long, in bytes, as `stored`, so no size check tells the two apart. */
function sameSizeSession(stored: string, cwd: string): string {
	const other = Bun.randomUUIDv7();
	const shortest = transcript(other, "", cwd);
	return transcript(other, "t".repeat(Buffer.byteLength(stored) - Buffer.byteLength(shortest)), cwd);
}

/** The staging keys of streamed whole writes under `prefix` that are still stored. */
async function stagingKeys(prefix: string): Promise<string[]> {
	const client = new RedisClient(REDIS_URL);
	try {
		return (await client.send("KEYS", [`${prefix}staging:*`])) as string[];
	} finally {
		client.close();
	}
}

/** Session A on Redis at `file`, written by a store whose writes to `file` are checked for A. */
interface GuardedStore {
	prefix: string;
	storage: RedisSessionStorage;
	/** The client of `storage`. */
	client: RedisClient;
	file: string;
	/** The bytes A was stored with. */
	stored: string;
	/** A's journal written again, one turn longer. */
	rewritten: string;
	/** A's header line alone, which may start A again on a key a truncation emptied. */
	header: string;
	/** Where a rename of `file` goes; nothing is stored there first. */
	moved: string;
	/** A's id. */
	id: string;
	/** A writer lease of A at `file`, minted with the opt-in for A, as the manager's resume with the opt-in takes. */
	lease: WriterLease;
	/** Store a session B as long as A at `file` from the other process; returns the bytes it stored. */
	storeElsewhere(): Promise<string>;
}

/**
 * Session A stored on Redis at `file`, a writer lease of A there whose consent is A (each write under it is checked
 * for A, as the manager's writes for a resume with the opt-in are), and a second store under the same prefix for the
 * other process.
 */
async function guardedStore(): Promise<GuardedStore> {
	const dir = TempDir.createSync("@omp-consent-key-");
	cleanups.push(() => dir.remove());
	const prefix = `omp-consent-key:${crypto.randomUUID()}:`;
	const clients: RedisClient[] = [];
	const storage = await sharedStore(prefix, value => clients.push(value));
	const elsewhere = await sharedStore(prefix);
	const id = Bun.randomUUIDv7();
	const sessions = path.join(dir.path(), "sessions");
	const file = path.join(sessions, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	const stored = transcript(id, "stored", dir.path());
	storage.ensureDirSync(sessions);
	elsewhere.ensureDirSync(sessions);
	await storage.writeText(file, stored);
	await storage.drain();
	const lease = await confirmWriterClaim(
		storage,
		{ sessionId: id, file, release: undefined },
		{ allowUnleasedResume: id },
	);
	const turn = { type: "message", id: "m2", parentId: "m1", timestamp: "2026-11-17T00:00:01.000Z" };
	return {
		prefix,
		storage,
		client: clients[0],
		file,
		stored,
		rewritten: `${stored}${JSON.stringify({ ...turn, message: { role: "user", content: "rewritten", timestamp: 2 } })}\n`,
		header: `${stored.split("\n")[0]}\n`,
		moved: path.join(sessions, "moved.jsonl"),
		id,
		lease,
		storeElsewhere: async () => {
			const body = sameSizeSession(stored, dir.path());
			await elsewhere.writeText(file, body);
			await elsewhere.drain();
			return body;
		},
	};
}

/**
 * A write of the live manager the race below covers: the script `tag` makes it, on a session stored as `head`, its
 * transcript, then `tail`; the other process's session there starts with `head` too.
 */
interface ManagerSite {
	site: string;
	tag: string;
	head?: string;
	tail?: string;
	write: (manager: SessionManager) => unknown;
}

/** A journal write under the guarded store's lease the race below covers, the script `tag` that makes it, and what it leaves. */
interface StorageSite {
	site: string;
	tag: string;
	write: (guarded: GuardedStore) => Promise<unknown>;
	landed: (guarded: GuardedStore) => Promise<void>;
}

describe.skipIf(!REDIS_URL)("a session another process stores at the key just before the write's script", () => {
	// The check of the key runs inside the script that writes, so a session another process stores at the key after
	// this process queued the write, and before its script runs (here, just before the script is sent), is found
	// there: the write is refused, and writes nothing. The other session is as long as the key's own, so no size
	// check refuses in the check's place. Each control makes the same write, at the same point, with the key as it was.
	const MARKER = "for-A-only-marker";
	const TORN = '{"type":"message","id":"m2"';
	const SLOT = serializeTitleSlot({ updatedAt: "2026-11-17T00:00:00.000Z" });
	const managerSites: ManagerSite[] = [
		{
			// The title's `title_change` entry goes first, appended as any entry is.
			site: "the live manager's title change entry",
			tag: "OMP_APPEND",
			write: manager => manager.setSessionName(MARKER, "user"),
		},
		{
			// On a session that has a title slot, the title then goes into it in place, as the key's title metadata.
			site: "the live manager's title, in its title slot",
			tag: "OMP_UPDATE_TITLE",
			head: SLOT,
			write: manager => manager.setSessionName(MARKER, "user"),
		},
		{
			site: "the live manager's next entry",
			tag: "OMP_APPEND",
			write: manager => manager.appendCustomEntry(MARKER, {}),
		},
		{
			// A torn last record makes the next entry publish the whole journal again, by a streamed write.
			site: "the whole rewrite a torn record asks for",
			tag: "OMP_WRITE_STAGED",
			tail: TORN,
			write: manager => manager.appendCustomEntry(MARKER, {}),
		},
	];
	for (const { site, tag, head = "", tail, write } of managerSites) {
		for (const replace of [false, true]) {
			const name = replace
				? `${site}: refused, writing nothing and moving nowhere, when another session lands just before the script`
				: `${site}: control, the same write lands while the key holds the session`;
			it(name, async () => {
				const { dir, prefix, client, file, manager, storeElsewhere } = await resumedWithOptIn(tail, head);
				const stored = (await freshRead(prefix, file)) ?? "";
				const keysBefore = await keysUnder(prefix, path.dirname(file));
				const other = Bun.randomUUIDv7();
				const shortest = head + transcript(other, "", dir.path());
				const text = "t".repeat(Buffer.byteLength(stored) - Buffer.byteLength(shortest));
				let body: string | undefined;
				const hit = beforeScript(
					client,
					[tag],
					async () => {
						if (replace) ({ body } = await storeElsewhere(file, other, text, head));
					},
					tag === "OMP_WRITE_STAGED" ? undefined : MARKER,
				);
				const failure = await Promise.resolve()
					.then(() => write(manager))
					.then(() => manager.flush())
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				expect(hit.tag).toBe(tag);
				const after = (await freshRead(prefix, file)) ?? "";
				if (!replace) {
					expect(failure).toBeUndefined();
					expect(after).toContain(MARKER);
					return;
				}
				// What the key holds first: a write that landed in B shows here, whatever it answered.
				expect(after).toBe(body ?? "B was not stored");
				expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
				expect(await keysUnder(prefix, path.dirname(file))).toEqual(keysBefore);
				expect(await stagingKeys(prefix)).toEqual([]);
			});
		}
	}
	const storageSites: StorageSite[] = [
		{
			site: "a whole write",
			tag: "OMP_WRITE_FULL",
			write: async ({ storage, lease, id, file, rewritten }) => {
				await journalWrite(lease, id, file, { kind: "text", content: rewritten });
				await storage.drain();
			},
			landed: async ({ prefix, file, rewritten }) => expect(await freshRead(prefix, file)).toBe(rewritten),
		},
		{
			// A synchronous whole write returns before its publish; the publish's refusal comes with the drain.
			site: "a synchronous whole write",
			tag: "OMP_WRITE_FULL",
			write: async ({ storage, lease, id, file, rewritten }) => {
				journalWrite(lease, id, file, { kind: "text-sync", content: rewritten });
				await storage.drain();
			},
			landed: async ({ prefix, file, rewritten }) => expect(await freshRead(prefix, file)).toBe(rewritten),
		},
		{
			site: "a staged whole write",
			tag: "OMP_WRITE_STAGED",
			write: ({ lease, id, file, rewritten }) =>
				journalWrite(lease, id, file, { kind: "lines-atomic", lines: rewritten.split(/(?<=\n)/) }),
			landed: async ({ prefix, file, rewritten }) => expect(await freshRead(prefix, file)).toBe(rewritten),
		},
		{
			site: "a truncation",
			tag: "OMP_WRITE_FULL",
			write: ({ lease, id, file }) =>
				journalWrite(lease, id, file, { kind: "open-writer", options: { flags: "w" } }).close(),
			landed: async ({ prefix, file }) => expect((await freshRead(prefix, file)) ?? "").toBe(""),
		},
		{
			// The key a truncation emptied may take the append of the session's own header, and nothing else.
			site: "the header append after a truncation",
			tag: "OMP_APPEND",
			write: async ({ lease, id, file, header }) => {
				const writer = journalWrite(lease, id, file, { kind: "open-writer", options: { flags: "w" } });
				try {
					await writer.append(header);
				} finally {
					await writer.close();
				}
			},
			landed: async ({ prefix, file, header }) => expect(await freshRead(prefix, file)).toBe(header),
		},
		{
			site: "a rename, at its source key",
			tag: "OMP_MOVE",
			// A journal's rename goes only inside its lease's move to the destination.
			write: async ({ lease, id, file, moved }) => {
				const settle = beginLeaseMove(lease, moved);
				let landed = false;
				try {
					await journalWrite(lease, id, file, { kind: "rename", to: moved, noReplace: false });
					landed = true;
				} finally {
					settle(landed);
				}
			},
			landed: async ({ prefix, file, moved, stored }) =>
				expect({ file: await freshRead(prefix, file), moved: await freshRead(prefix, moved) }).toEqual({
					file: null,
					moved: stored,
				}),
		},
		{
			site: "a delete with its artifacts",
			tag: "OMP_REMOVE",
			write: ({ lease, id, file }) => journalWrite(lease, id, file, { kind: "delete" }),
			landed: async ({ prefix, file }) => expect(await freshRead(prefix, file)).toBeNull(),
		},
	];
	for (const { site, tag, write, landed } of storageSites) {
		for (const replace of [false, true]) {
			const name = replace
				? `${site}: refused, writing nothing, when another session lands just before the script`
				: `${site}: control, the same write lands while the key holds the session`;
			it(name, async () => {
				const guarded = await guardedStore();
				let body: string | undefined;
				const hit = beforeScript(guarded.client, [tag], async () => {
					if (replace) body = await guarded.storeElsewhere();
				});
				const failure = await write(guarded).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(hit.tag).toBe(tag);
				if (!replace) {
					expect(failure).toBeUndefined();
					await landed(guarded);
					return;
				}
				expect(await freshRead(guarded.prefix, guarded.file)).toBe(body ?? "B was not stored");
				expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
				expect(await freshRead(guarded.prefix, guarded.moved)).toBeNull();
				expect(await stagingKeys(guarded.prefix)).toEqual([]);
			});
		}
	}
});

describe.skipIf(!REDIS_URL)("a transcript under a tree resumed with an opt-in", () => {
	/** A subagent transcript a writer of this thread creates under the held tree, written and closed. */
	async function createdChild(storage: SessionStorage, cwd: string, childDir: string) {
		const child = SessionManager.create(cwd, childDir, storage);
		child.claimForWriting({ entryPoint: true });
		await appendTurn(child);
		const created = { id: child.getSessionId(), file: child.getSessionFile() ?? "" };
		await child.close();
		return created;
	}

	it("revives a transcript this thread created there, and refuses it once another process replaced it", async () => {
		// The control for the rows below: the tree still vouches for this thread's own transcript.
		const { dir, prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const childDir = file.slice(0, -".jsonl".length);
		const own = await createdChild(storage, dir.path(), childDir);
		const revived = await SessionManager.open(own.file, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => revived.close().catch(() => undefined));
		expect(() => revived.claimForWriting({ entryPoint: true })).not.toThrow();
		revived.appendCustomEntry("revived-turn", {});
		await revived.flush();
		expect((await freshRead(prefix, own.file)) ?? "").toContain("revived-turn");

		// Another process stores a session at that key: the revived manager's next write is refused, and so is a
		// path-aimed append for the session now there.
		const { other, body } = await storeElsewhere(own.file);
		revived.appendCustomEntry("for-the-child-only", {});
		const failure = await revived.flush().then(
			() => undefined,
			(error: unknown) => error,
		);
		expect((failure as Error | undefined)?.name).toBe("SessionKeyReplacedError");
		expect(
			await SessionManager.appendCustomEntriesToFile(other, own.file, [{ customType: "probe", data: {} }], storage),
		).toBe("refused");
		expect(await freshRead(prefix, own.file)).toBe(body);
		await revived.close().catch(() => undefined);

		// A later revive of the key finds another session than the one created there: refused.
		const again = await SessionManager.open(own.file, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => again.close().catch(() => undefined));
		expect(() => again.claimForWriting({ entryPoint: true })).toThrow(refusal(other));
	});

	it("refuses a switch onto a key another process stored a session at", async () => {
		const { dir, prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const target = `${file.slice(0, -".jsonl".length)}/child.jsonl`;
		const { other, body } = await storeElsewhere(target);
		const second = SessionManager.create(dir.path(), path.dirname(file), storage);
		cleanups.push(() => second.close().catch(() => undefined));
		second.claimForWriting({ entryPoint: true });
		await expect(second.setSessionFile(target, { entryPoint: true })).rejects.toThrow(refusal(other));
		expect(second.getSessionId()).not.toBe(other);
		expect(await freshRead(prefix, target)).toBe(body);
	});

	it("refuses an open of a key another process stored a session at", async () => {
		const { prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const target = `${file.slice(0, -".jsonl".length)}/child.jsonl`;
		const { other, body } = await storeElsewhere(target);
		const opened = await SessionManager.open(target, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => opened.close().catch(() => undefined));
		expect(() => opened.claimForWriting({ entryPoint: true })).toThrow(refusal(other));
		expect(await freshRead(prefix, target)).toBe(body);
	});

	it("refuses a path-aimed append to a key another process stored a session at", async () => {
		const { prefix, storage, file, storeElsewhere } = await resumedWithOptIn();
		const target = `${file.slice(0, -".jsonl".length)}/child.jsonl`;
		const { other, body } = await storeElsewhere(target);
		expect(
			await SessionManager.appendCustomEntriesToFile(other, target, [{ customType: "probe", data: {} }], storage),
		).toBe("refused");
		expect(await freshRead(prefix, target)).toBe(body);
	});

	it("refuses an open of such a key after the root's manager closed", async () => {
		const { prefix, storage, file, manager, storeElsewhere } = await resumedWithOptIn();
		const target = `${file.slice(0, -".jsonl".length)}/child.jsonl`;
		const { other, body } = await storeElsewhere(target);
		await manager.close();
		const opened = await SessionManager.open(target, undefined, storage, { suppressBreadcrumb: true });
		cleanups.push(() => opened.close().catch(() => undefined));
		expect(() => opened.claimForWriting({ entryPoint: true })).toThrow(refusal(other));
		expect(await freshRead(prefix, target)).toBe(body);
	});
});

describe.skipIf(!REDIS_URL)("independently consented Redis managers on one storage instance", () => {
	// Manager A resumed A with the opt-in; manager B, on the same storage instance, resumed B at the same key with an
	// opt-in for B after the other process stored B there. Each write is checked against the consent of the lease it
	// goes under: B's append asks the key to hold B, whatever A is doing, so the other process putting A back at the
	// key just before B's script refuses B's append. With A sealed and closed first, the control.
	for (const olderLive of [false, true]) {
		it(`checks B's append for B, not A, when A is put back at the key before its script (A live: ${olderLive})`, async () => {
			const fx = await resumedWithOptIn();
			if (!olderLive) {
				fx.manager.seal();
				await fx.manager.close();
			}
			const b = await fx.storeElsewhere(fx.file, Bun.randomUUIDv7(), "body B");
			const consent = { allowUnleasedResume: b.other, entryPoint: true };
			const bManager = await SessionManager.open(fx.file, path.dirname(fx.file), fx.storage, {
				suppressBreadcrumb: true,
				...consent,
			});
			cleanups.push(() => bManager.close().catch(() => undefined));
			bManager.claimForWriting(consent);
			expect({ id: bManager.getSessionId(), consent: bManager.resumedWithUnleasedConsent() }).toEqual({
				id: b.other,
				consent: true,
			});
			const marker = "B-only-entry";
			let replacement: string | undefined;
			const hit = beforeScript(
				fx.client,
				["OMP_APPEND"],
				async () => {
					replacement = (await fx.storeElsewhere(fx.file, fx.id, "body A")).body;
				},
				marker,
			);
			const rejected = await Promise.resolve()
				.then(() => bManager.appendCustomEntry(marker, {}))
				.then(() => bManager.flush())
				.then(
					() => false,
					(error: unknown) => error instanceof Error && error.name === "SessionKeyReplacedError",
				);
			expect(hit.tag).toBe("OMP_APPEND");
			const after = await freshRead(fx.prefix, fx.file);
			expect({
				guard: hit.guard,
				rejected,
				untouched: after === replacement,
				markerLanded: after?.includes(marker),
			}).toEqual({ guard: `=${b.other}`, rejected: true, untouched: true, markerLanded: false });
		});
	}
});
