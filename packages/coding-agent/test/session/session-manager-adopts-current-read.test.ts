/**
 * A switch or an open adopts only a read of what the path holds when it adopts it. Another writer replaces a root
 * (publishes another file over it, of the same size or another, rewrites it in place, appends to it, or writes its
 * title) before, during or right after the read a switch or an open loads it from, or once it returned and before its
 * claim, on every store: the session adopted, its working directory and the parent of its next append must be those
 * of what the store holds afterwards. A store that names revisions (file storage) is checked by its revision; one that
 * names none (SQL, Redis) by the head and the bytes it holds after the last await, and a strict open judges the
 * session id only of a read the path still holds. A root that changes after every read fails the switch or the open
 * as raced after a bounded number of reads.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionStorageChunk } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	readSessionCut,
	readSessionHead,
	SESSION_TAIL_FIRST_WINDOW_BYTES,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionReadConflictError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { generateSession, KiB, MiB, pathSince } from "./resume-tail-fixture";
import { type LeaseDb, openLeaseDb, transcript, userTurn } from "./sql-session-lease-fixture";

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Over 1 MiB with a compaction for `cut` (read from its cut), about 120 KiB for `whole` (read whole). */
async function seedRoot(storage: SessionStorage, cwd: string, sessionDir: string, read: "cut" | "whole") {
	const manager = SessionManager.create(cwd, sessionDir, storage, { suppressBreadcrumb: true });
	await manager.ensureOnDisk();
	manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
	manager.appendMessage(reply("planned"));
	const padded: string[] = [];
	for (let n = 0; n < (read === "cut" ? 400 : 40); n++) {
		const text = `p${n} `.repeat(KiB).slice(0, 3 * KiB);
		padded.push(
			manager.appendMessage(n % 2 === 0 ? { role: "user", content: text, timestamp: Date.now() } : reply(text)),
		);
	}
	manager.appendCompaction("summary", undefined, padded.at(-24)!, 1000);
	manager.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
	manager.appendMessage(reply("the last answer"));
	const file = manager.getSessionFile()!;
	await manager.close();
	await storage.drain?.();
	return file;
}

type StoreKind = "file" | "sqlite" | "postgres" | "mysql" | "redis";
const STORES: { kind: StoreKind; url: string | undefined }[] = [
	{ kind: "file", url: "file" },
	{ kind: "sqlite", url: "sqlite" },
	{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	{ kind: "redis", url: process.env.OMP_TEST_REDIS_URL },
];
const SQL_STORES = STORES.filter(each => each.kind === "sqlite" || each.kind === "postgres" || each.kind === "mysql");
const REDIS_URL = STORES.find(each => each.kind === "redis")?.url;

/**
 * The reader (`storage`) and another writer of the same store, and the store's own bytes and title of a path.
 * `append` writes a line at the end of a path as another writer does: a store of its own, its view of the path read
 * afresh first.
 */
interface Stores {
	writer: SessionStorage;
	storage: SessionStorage;
	publish(file: string, text: string): Promise<void>;
	/** `publish` by a writer that takes no claim (a store with claims off; the file store takes none at a publish). */
	publishUnclaimed(file: string, text: string): Promise<void>;
	append(file: string, line: string): Promise<void>;
	stored(file: string): Promise<{ text: string; title: string | undefined }>;
}

/** `claims`: the SQL stores claim sessions (off unless named). */
async function openStores(
	kind: StoreKind,
	url: string | undefined,
	cleanup: AsyncDisposableStack,
	options: { claims?: boolean } = {},
): Promise<Stores> {
	if (kind === "file") {
		const writer = new FileSessionStorage();
		return {
			writer,
			storage: new FileSessionStorage(),
			publish: async (file, text) => {
				fs.writeFileSync(`${file}.next`, text);
				fs.renameSync(`${file}.next`, file);
			},
			publishUnclaimed: async (file, text) => {
				fs.writeFileSync(`${file}.next`, text);
				fs.renameSync(`${file}.next`, file);
			},
			append: async (file, line) => {
				fs.appendFileSync(file, line);
			},
			stored: async file => {
				const text = fs.readFileSync(file, "utf8");
				return { text, title: /"title":"([^"]*)"/.exec(text.split("\n")[0] ?? "")?.[1] };
			},
		};
	}
	let open: () => Promise<SessionStorage>;
	let db: LeaseDb | undefined;
	if (kind === "redis") {
		const client = new RedisClient(url ?? "");
		const prefix = `omp-current-read:${crypto.randomUUID()}:`;
		cleanup.defer(() => client.close());
		cleanup.defer(async () => {
			const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
			if (keys.length > 0) await client.send("DEL", keys);
		});
		open = () => RedisSessionStorage.create({ client, prefix });
	} else {
		const lease = await openLeaseDb(kind, url ?? "");
		db = lease;
		cleanup.defer(() => lease[Symbol.asyncDispose]());
		open = () => lease.open({ claims: options.claims ?? false });
	}
	const writer = await open();
	const storage = await open();
	const check = await open();
	cleanup.defer(async () => {
		await storage.drain?.();
		await writer.drain?.();
		await check.drain?.();
	});
	return {
		writer,
		storage,
		publish: async (file, text) => {
			await writer.writeText(file, text);
			await writer.drain?.();
		},
		publishUnclaimed: async (file, text) => {
			const other = db ? await db.open({ claims: false }) : await open();
			try {
				await other.writeText(file, text);
			} finally {
				await other.drain?.();
			}
		},
		append: async (file, line) => {
			const other = await open();
			try {
				await other.refresh?.({ paths: [file] });
				const handle = other.openWriter(file);
				try {
					await handle.append(line);
				} finally {
					await handle.close();
				}
			} finally {
				await other.drain?.();
			}
		},
		stored: async file => {
			if (db) {
				const row = await db.row(file);
				return { text: row?.content ?? "", title: row?.title ?? undefined };
			}
			await check.refresh?.({ paths: [file] });
			const read = await check.readText(file, "stored");
			return typeof read === "string"
				? { text: read, title: undefined }
				: { text: read.text, title: read.title?.title };
		},
	};
}

/**
 * A settled claim or flush as a row reads it: `cannot leave` where the session could not leave a journal another
 * writer replaced, `rewritten` where the entries before its cut no longer match the cut's record, else as settled.
 */
function outcome(settledAs: string): string {
	if (settledAs.includes("cannot leave")) return "cannot leave";
	if (settledAs.includes("the session was rewritten since it was read")) return "rewritten";
	return settledAs;
}

type Method = (...args: unknown[]) => unknown;

/**
 * Wrap methods of `storage` by name, each as `make(original)`, where the store has one; dispose puts each back as it
 * was (an own property, or none in front of its class's method).
 */
function wrapMethods(
	storage: SessionStorage,
): Disposable & { wrap: (name: string, make: (original: Method) => Method) => void } {
	const saved: [string, PropertyDescriptor | undefined][] = [];
	return {
		wrap: (name, make) => {
			const original = Reflect.get(storage, name) as Method | undefined;
			if (typeof original !== "function") return;
			saved.push([name, Object.getOwnPropertyDescriptor(storage, name)]);
			Object.defineProperty(storage, name, { configurable: true, writable: true, value: make(original) });
		},
		[Symbol.dispose]() {
			for (const [name, descriptor] of saved.splice(0).reverse()) {
				if (descriptor) Object.defineProperty(storage, name, descriptor);
				else Reflect.deleteProperty(storage, name);
			}
		},
	};
}

/**
 * Run `steps.into` once and `steps.after` once around the read of `root` a resume loads from. `at: "open"`: into
 * right before the read of the cut opens; `at: "head"`: once that read gave its first item, its head; `at: "whole"`:
 * around the whole read (a stored whole-text read, or a refreshing read on a store that reads its rows afresh).
 * `after` runs once the read ended, failed or was closed. Each read of a cut counts in `reads`.
 */
function raceReads(
	storage: SessionStorage,
	root: string,
	at: "open" | "head" | "whole",
	steps: { into?: () => Promise<void> | void; after?: () => Promise<void> | void },
): Disposable & { into: boolean; after: boolean; reads: number } {
	const methods = wrapMethods(storage);
	const wrap = methods.wrap;
	const race = {
		into: false,
		after: false,
		reads: 0,
		[Symbol.dispose]() {
			methods[Symbol.dispose]();
		},
	};
	const enter = async () => {
		if (race.into) return;
		race.into = true;
		await steps.into?.();
	};
	const leave = async () => {
		if (!race.into || race.after) return;
		race.after = true;
		await steps.after?.();
	};
	const iterate = (read: () => AsyncIterable<unknown>, enterFirst: boolean) =>
		(async function* () {
			if (enterFirst) await enter();
			try {
				for await (const item of read()) {
					yield item;
					await enter();
				}
			} finally {
				await leave();
			}
		})();
	if (at === "whole") {
		for (const name of ["readText", "readTextRefreshing", "readTextRefreshingCapped"]) {
			wrap(name, original => async (...args: unknown[]) => {
				if (race.into || args[0] !== root || args.at(-1) !== "stored") return original.apply(storage, args);
				await enter();
				try {
					return await original.apply(storage, args);
				} finally {
					await leave();
				}
			});
		}
		wrap("readChunksRefreshing", original => (...args: unknown[]) => {
			if (race.into || args[0] !== root) return original.apply(storage, args);
			return iterate(() => original.apply(storage, args) as AsyncIterable<unknown>, true);
		});
		return race;
	}
	for (const name of ["readChunksWithHead", "readChunks"]) {
		const oneRead = name === "readChunksWithHead";
		wrap(name, original => (...args: unknown[]) => {
			const suffix = oneRead || Number(args[1]) > 0;
			if (args[0] !== root || !suffix) return original.apply(storage, args);
			race.reads++;
			if (race.into) return original.apply(storage, args);
			return iterate(() => original.apply(storage, args) as AsyncIterable<unknown>, at === "open" || !oneRead);
		});
	}
	return race;
}

function lines(text: string): { id?: string; parentId?: string | null }[] {
	const rows: { id?: string; parentId?: string | null }[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row: unknown = JSON.parse(line);
			if (isRecord(row)) rows.push(row as { id?: string; parentId?: string | null });
		} catch {}
	}
	return rows;
}

/**
 * After each read of `root` ends (a stream from any byte, or a whole-text read, whatever its other arguments), run
 * `next`, at most `cap` times, so that no read of the root is of what the store holds once it ended. `reads` names
 * each read and the byte it started from; `publishes` counts the runs of `next`.
 */
function raceEveryRead(
	storage: SessionStorage,
	root: string,
	next: () => Promise<void>,
	cap: number,
): Disposable & { reads: string[]; publishes: number } {
	const methods = wrapMethods(storage);
	const race = {
		reads: [] as string[],
		publishes: 0,
		[Symbol.dispose]() {
			methods[Symbol.dispose]();
		},
	};
	const ended = async (read: string) => {
		race.reads.push(read);
		if (race.publishes >= cap) return;
		race.publishes++;
		await next();
	};
	for (const name of ["readChunks", "readChunksWithHead", "readChunksRefreshing"]) {
		methods.wrap(name, original => (...args: unknown[]) => {
			if (args[0] !== root) return original.apply(storage, args);
			const source = original.apply(storage, args) as AsyncIterable<unknown>;
			return (async function* () {
				try {
					yield* source;
				} finally {
					await ended(`${name}@${String(args[1] ?? 0)}`);
				}
			})();
		});
	}
	for (const name of ["readText", "readTextRefreshing", "readTextRefreshingCapped"]) {
		methods.wrap(name, original => async (...args: unknown[]) => {
			if (args[0] !== root) return original.apply(storage, args);
			try {
				return await original.apply(storage, args);
			} finally {
				await ended(name);
			}
		});
	}
	return race;
}

/** What `work` came to: "resolved", or its error's name and message. */
function settled(work: Promise<unknown> | undefined): Promise<string> {
	return Promise.resolve(work).then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)),
	);
}

/**
 * What another writer puts at the path of a root A ({@link seedRoot}): B, another session (its cwd `projectB`, another
 * last entry id and answer), of A's size, longer than A or shorter than A; and a line appended to A, an answer that
 * follows A's leaf. `holdsOf` names which of them a text holds, `leafOf` which of them an entry id is the leaf of.
 */
function revisionsOf(A: string, projectA: string, projectB: string) {
	const last: unknown = JSON.parse(A.split("\n").find(line => line.includes("the last answer")) ?? "null");
	if (!isRecord(last) || typeof last.id !== "string") throw new Error("the last answer has no id");
	const leafA = last.id;
	const leafB = "b".repeat(leafA.length);
	const appendedId = "c".repeat(leafA.length);
	const B = A.replace(`"id":${JSON.stringify(leafA)}`, `"id":${JSON.stringify(leafB)}`)
		.replace(`"cwd":${JSON.stringify(projectA)}`, `"cwd":${JSON.stringify(projectB)}`)
		.replace("the last answer", "the answer of B");
	const longerB = B.replace("the answer of B", `the answer of B${" and more".repeat(20)}`);
	const shorterB = B.replace('"the last request"', '"B"');
	const appended = `${JSON.stringify({ ...last, id: appendedId, parentId: leafA }).replace("the last answer", "the appended answer")}\n`;
	const others = [B, longerB, shorterB];
	expect({
		sizes: others.map(text => Math.sign(Buffer.byteLength(text) - Buffer.byteLength(A))),
		leaves: others.map(text =>
			lines(text)
				.filter(row => row.id === leafA || row.id === leafB)
				.map(row => row.id),
		),
		cwd: others.map(text => text.includes(`"cwd":${JSON.stringify(projectB)}`)),
	}).toEqual({ sizes: [0, 1, -1], leaves: [[leafB], [leafB], [leafB]], cwd: [true, true, true] });
	return {
		leafA,
		leafB,
		B,
		longerB,
		shorterB,
		appended,
		holdsOf: (text: string) =>
			text.includes("the appended answer")
				? "A+"
				: text.includes("the answer of B")
					? "B"
					: text.includes("the last answer")
						? "A"
						: "another",
		leafOf: (id: string | null | undefined) =>
			id === appendedId ? "A+" : id === leafB ? "B" : id === leafA ? "A" : `another: ${String(id)}`,
	};
}

describe("a switch or an open adopts only a read the path still holds", () => {
	let tempDir: TempDir;
	beforeAll(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@omp-current-read-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});
	afterAll(() => {
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/**
	 * B (another cwd, another last entry id and answer, the same size) or C (A's header, another answer) is published
	 * over the root A, or a line appended to it, at the read's open, after its head, or once it ended. A store that
	 * reads its rows afresh on a switch (Redis) reads a root whole, so it takes the whole-read rows only.
	 */
	type Holds = "A" | "B" | "C" | "A+";
	const RACES: {
		name: string;
		read: "cut" | "whole";
		at: "open" | "head" | "whole";
		into?: string;
		after?: string;
		holds: Holds;
		fileOnly?: boolean;
	}[] = [
		{ name: "nothing (the control)", read: "cut", at: "open", holds: "A" },
		{ name: "B before the cut read (the control)", read: "cut", at: "open", into: "B", holds: "B" },
		{ name: "B before the cut read, then C after it", read: "cut", at: "open", into: "B", after: "C", holds: "C" },
		{
			name: "B before the cut read, then a copy of A after it",
			read: "cut",
			at: "open",
			into: "B",
			after: "A",
			holds: "A",
		},
		{ name: "B after the head, then C after the read", read: "cut", at: "head", into: "B", after: "C", holds: "C" },
		{ name: "an append after the head", read: "cut", at: "head", into: "append", holds: "A+", fileOnly: true },
		{ name: "B after the cut read", read: "cut", at: "open", after: "B", holds: "B" },
		{ name: "whole read: nothing (the control)", read: "whole", at: "whole", holds: "A" },
		{ name: "whole read: B after it", read: "whole", at: "whole", after: "B", holds: "B" },
		{
			name: "whole read: B before it, then C after it",
			read: "whole",
			at: "whole",
			into: "B",
			after: "C",
			holds: "C",
		},
	];
	for (const store of STORES) {
		for (const how of ["a switch", "a default open", "a strict open"] as const) {
			for (const race of RACES) {
				if (race.fileOnly && store.kind !== "file") continue;
				if (store.kind === "redis" && race.read === "cut") continue;
				it.skipIf(!store.url)(
					`${store.kind}: ${how}: ${race.name}`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-current-read-race-");
						const stores = await openStores(store.kind, store.url, cleanup);
						const projectA = dir.join("project-a");
						const projectB = dir.join("project-b");
						fs.mkdirSync(projectA);
						fs.mkdirSync(projectB);
						const root = await seedRoot(stores.writer, projectA, dir.join("sessions"), race.read);
						const A = (await stores.stored(root)).text;
						const lastLine: unknown = JSON.parse(A.split("\n").find(line => line.includes("the last answer"))!);
						if (!isRecord(lastLine) || typeof lastLine.id !== "string")
							throw new Error("the last answer has no id");
						const lastId = lastLine.id;
						const B = A.replace(lastId, "b".repeat(lastId.length))
							.replace(`"cwd":${JSON.stringify(projectA)}`, `"cwd":${JSON.stringify(projectB)}`)
							.replace("the last answer", "the answer of B");
						const C = A.replace("the last answer", "the answer of C");
						expect(Buffer.byteLength(B)).toBe(Buffer.byteLength(A));
						expect(Buffer.byteLength(C)).toBe(Buffer.byteLength(A));
						const appendedLine = `${JSON.stringify({ ...lastLine, id: "c".repeat(lastId.length), parentId: lastId }).replace("the last answer", "the appended answer")}\n`;
						const step = async (name: string | undefined) => {
							if (name === "B") await stores.publish(root, B);
							else if (name === "C") await stores.publish(root, C);
							else if (name === "A") await stores.publish(root, A);
							else if (name === "append") fs.appendFileSync(root, appendedLine);
						};
						using raced = raceReads(stores.storage, root, race.at, {
							into: () => step(race.into),
							after: () => step(race.after),
						});
						let manager: SessionManager | undefined;
						try {
							if (how === "a switch") {
								manager = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
									suppressBreadcrumb: true,
								});
								await manager.setSessionFile(root, { admit: true });
							} else {
								manager = await SessionManager.open(root, undefined, stores.storage, {
									throwIfMissing: how === "a strict open",
									suppressBreadcrumb: true,
								});
							}
							const before = (await stores.stored(root)).text;
							const tail = JSON.stringify(
								manager.getBranchFromCut().findLast(entry => entry.type === "message"),
							);
							const added = manager.appendMessage({
								role: "user",
								content: "the next turn",
								timestamp: Date.now(),
							});
							const flushed = await manager.flush().then(
								() => "resolved",
								(error: unknown) => (error instanceof Error ? error.message : String(error)),
							);
							await stores.storage.drain?.();
							const after = (await stores.stored(root)).text;
							const stored = lines(after);
							const entry = stored.find(row => row.id === added);
							const holdsOf = (text: string) =>
								text.includes("the appended answer")
									? "A+"
									: text.includes("the answer of B")
										? "B"
										: text.includes("the answer of C")
											? "C"
											: text.includes("the last answer")
												? "A"
												: "another";
							const seen = {
								raced: { into: raced.into, after: raced.after },
								disk: holdsOf(before),
								adopted: holdsOf(tail),
								recorded: path.basename(manager.getRecordedCwd() ?? ""),
								runtime: path.basename(manager.getCwd()),
								flushed,
								appended: entry !== undefined,
								parentInFile: entry !== undefined && stored.some(row => row.id === entry.parentId),
								diskAfter: holdsOf(after),
							};
							const project = race.holds === "B" ? "project-b" : "project-a";
							expect(seen, JSON.stringify(seen)).toEqual({
								// The control that the race landed in the read the switch or the open loads from.
								raced: { into: true, after: true },
								disk: race.holds,
								adopted: race.holds,
								recorded: project,
								runtime: project,
								flushed: "resolved",
								appended: true,
								parentInFile: true,
								diskAfter: race.holds,
							});
						} finally {
							await manager?.close();
						}
					},
					90_000,
				);
			}
		}
	}

	/**
	 * A title written once the cut read or the whole read ended, before the switch adopts it: a store that names no
	 * revision keeps the title beside the bytes, which the check of the read before the adoption covers, so the switch
	 * adopts the stored title. File storage keeps its title in place in the head and is checked by its revision, which
	 * names the change time the kernel keeps: before Linux 6.13 two writes in one clock tick can keep one change time,
	 * so it has no such row.
	 */
	for (const store of SQL_STORES) {
		for (const read of ["cut", "whole"] as const) {
			it.skipIf(!store.url)(
				`${store.kind}: a switch whose ${read} read is followed by a title write adopts the stored title`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					using dir = TempDir.createSync("@omp-current-read-title-");
					const stores = await openStores(store.kind, store.url, cleanup);
					const root = await seedRoot(stores.writer, dir.path(), dir.join("sessions"), read);
					using raced = raceReads(stores.storage, root, read === "cut" ? "open" : "whole", {
						after: async () => {
							await stores.writer.updateSessionTitle(root, {
								title: "the new title",
								updatedAt: new Date().toISOString(),
							});
							await stores.writer.drain?.();
						},
					});
					const manager = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
						suppressBreadcrumb: true,
					});
					try {
						await manager.setSessionFile(root, { admit: true });
						expect({
							raced: { into: raced.into, after: raced.after },
							adopted: manager.getSessionName(),
							stored: (await stores.stored(root)).title,
						}).toEqual({
							raced: { into: true, after: true },
							adopted: "the new title",
							stored: "the new title",
						});
					} finally {
						await manager.close();
					}
				},
				90_000,
			);
		}
	}

	/**
	 * Redis names the bytes of a session a generation names by its generation token, which a title write keeps: a read
	 * of such a session by chunks (a switch reads a root of 8 MiB or more whole that way) is covered by the token, and
	 * the check before the adoption compares the title the store holds beside it as well. Another writer writes the
	 * title once that read ended: the switch adopts the stored title. The controls: the read was covered by the token
	 * alone, the title write kept the token, and the check asked the store by the token.
	 */
	it.skipIf(!REDIS_URL)(
		"redis: a switch whose whole read the generation token covers, followed by a title write that keeps the token, adopts the stored title",
		async () => {
			await using cleanup = new AsyncDisposableStack();
			using dir = TempDir.createSync("@omp-current-read-title-token-");
			const stores = await openStores("redis", REDIS_URL, cleanup);
			const { file } = await generateSession(dir.path(), 9 * MiB);
			const root = dir.join("sessions", "token-root.jsonl");
			await stores.publish(root, fs.readFileSync(file, "utf8"));
			const kinds = (cover: unknown): string[] =>
				isRecord(cover) && Array.isArray(cover.items)
					? cover.items.map(item => (isRecord(item) ? String(item.kind) : "?"))
					: [];
			const tokenOf = (cover: unknown): string | undefined =>
				isRecord(cover) && Array.isArray(cover.items) && isRecord(cover.items[0])
					? String(cover.items[0].digest)
					: undefined;
			const seen = {
				read: [] as string[],
				token: { before: undefined as string | undefined, after: undefined as string | undefined },
				checks: [] as { byRevision: unknown; kinds: string[]; title: unknown }[],
			};
			using methods = wrapMethods(stores.storage);
			let raced = false;
			methods.wrap("readChunksRefreshing", original => (...args: unknown[]) => {
				if (raced || args[0] !== root) return original.apply(stores.storage, args);
				raced = true;
				const source = original.apply(stores.storage, args) as AsyncIterable<unknown>;
				return (async function* () {
					let cover: unknown;
					try {
						for await (const item of source) {
							if (cover === undefined && isRecord(item) && "cover" in item) cover = item.cover;
							yield item;
						}
					} finally {
						seen.read = kinds(cover);
						const check = stores.writer.readStoredCover?.bind(stores.writer);
						seen.token.before = tokenOf(await check?.(root, 0, 0, true));
						await stores.writer.updateSessionTitle(root, {
							title: "the new title",
							updatedAt: new Date().toISOString(),
						});
						await stores.writer.drain?.();
						seen.token.after = tokenOf(await check?.(root, 0, 0, true));
					}
				})();
			});
			methods.wrap("readStoredCover", original => async (...args: unknown[]) => {
				const stored = (await original.apply(stores.storage, args)) as unknown;
				seen.checks.push({
					byRevision: args[3],
					kinds: kinds(stored),
					title: isRecord(stored) && isRecord(stored.title) ? stored.title.title : undefined,
				});
				return stored;
			});
			const manager = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
				suppressBreadcrumb: true,
			});
			try {
				await manager.setSessionFile(root, { admit: true });
				expect({
					read: seen.read,
					sameToken: seen.token.before !== undefined && seen.token.before === seen.token.after,
					firstCheck: seen.checks[0],
					adopted: manager.getSessionName(),
					stored: (await stores.stored(root)).title,
				}).toEqual({
					read: ["v"],
					sameToken: true,
					firstCheck: { byRevision: true, kinds: ["v"], title: "the new title" },
					adopted: "the new title",
					stored: "the new title",
				});
			} finally {
				await manager.close();
			}
		},
		120_000,
	);

	/**
	 * Another writer changes the size of the root around the read a switch or an open loads it from: it publishes B
	 * longer or shorter than A before or after the read, or appends a line to A after the read or after its head. The
	 * session adopted, its leaf, its working directory and the size its next append is checked against must be those
	 * of what the store holds, so that append follows the adopted leaf in the stored transcript, and the flush, the
	 * store's drain and the close resolve.
	 */
	type Resize = "longer B" | "shorter B" | "append";
	const RESIZES: {
		name: string;
		read: "cut" | "whole";
		at: "open" | "head" | "whole";
		into?: Resize;
		after?: Resize;
		holds: "B" | "A+";
	}[] = [
		{ name: "a longer B before the cut read", read: "cut", at: "open", into: "longer B", holds: "B" },
		{ name: "a longer B after the cut read", read: "cut", at: "open", after: "longer B", holds: "B" },
		{ name: "a shorter B before the cut read", read: "cut", at: "open", into: "shorter B", holds: "B" },
		{ name: "a shorter B after the cut read", read: "cut", at: "open", after: "shorter B", holds: "B" },
		{ name: "an append after the cut read", read: "cut", at: "open", after: "append", holds: "A+" },
		{ name: "an append after the head of the cut read", read: "cut", at: "head", into: "append", holds: "A+" },
		{ name: "whole read: a longer B before it", read: "whole", at: "whole", into: "longer B", holds: "B" },
		{ name: "whole read: a longer B after it", read: "whole", at: "whole", after: "longer B", holds: "B" },
		{ name: "whole read: a shorter B before it", read: "whole", at: "whole", into: "shorter B", holds: "B" },
		{ name: "whole read: a shorter B after it", read: "whole", at: "whole", after: "shorter B", holds: "B" },
		{ name: "whole read: an append after it", read: "whole", at: "whole", after: "append", holds: "A+" },
	];
	for (const store of STORES) {
		for (const how of ["a switch", "a default open", "a strict open"] as const) {
			for (const race of RESIZES) {
				if (store.kind === "redis" && race.read === "cut") continue;
				it.skipIf(!store.url)(
					`${store.kind}: ${how}: ${race.name}`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-current-read-size-");
						const stores = await openStores(store.kind, store.url, cleanup);
						const projectA = dir.join("project-a");
						const projectB = dir.join("project-b");
						fs.mkdirSync(projectA);
						fs.mkdirSync(projectB);
						const root = await seedRoot(stores.writer, projectA, dir.join("sessions"), race.read);
						const revisions = revisionsOf((await stores.stored(root)).text, projectA, projectB);
						const step = async (name: Resize | undefined) => {
							if (name === "longer B") await stores.publish(root, revisions.longerB);
							else if (name === "shorter B") await stores.publish(root, revisions.shorterB);
							else if (name === "append") await stores.append(root, revisions.appended);
						};
						using raced = raceReads(stores.storage, root, race.at, {
							into: () => step(race.into),
							after: () => step(race.after),
						});
						let manager: SessionManager | undefined;
						try {
							if (how === "a switch") {
								manager = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
									suppressBreadcrumb: true,
								});
								await manager.setSessionFile(root, { admit: true });
							} else {
								manager = await SessionManager.open(root, undefined, stores.storage, {
									throwIfMissing: how === "a strict open",
									suppressBreadcrumb: true,
								});
							}
							const before = (await stores.stored(root)).text;
							const tail = JSON.stringify(
								manager.getBranchFromCut().findLast(entry => entry.type === "message"),
							);
							const leaf = revisions.leafOf(manager.getLeafId());
							const recorded = path.basename(manager.getRecordedCwd() ?? "");
							const added = manager.appendMessage({
								role: "user",
								content: "the next turn",
								timestamp: Date.now(),
							});
							const flushed = await settled(manager.flush());
							const drained = await settled(stores.storage.drain?.());
							const closing = manager;
							manager = undefined;
							const closed = await settled(closing.close());
							const after = (await stores.stored(root)).text;
							const stored = lines(after);
							const entry = stored.find(row => row.id === added);
							const seen = {
								raced: { into: raced.into, after: raced.after },
								disk: revisions.holdsOf(before),
								adopted: revisions.holdsOf(tail),
								leaf,
								recorded,
								flushed,
								drained,
								closed,
								parent: entry ? revisions.leafOf(entry.parentId) : "no appended entry",
								parentInFile: entry !== undefined && stored.some(row => row.id === entry.parentId),
								diskAfter: revisions.holdsOf(after),
							};
							expect(seen, JSON.stringify(seen)).toEqual({
								// The control that the race landed in the read the switch or the open loads from.
								raced: { into: true, after: true },
								disk: race.holds,
								adopted: race.holds,
								leaf: race.holds,
								recorded: race.holds === "B" ? "project-b" : "project-a",
								flushed: "resolved",
								drained: "resolved",
								closed: "resolved",
								parent: race.holds,
								parentInFile: true,
								diskAfter: race.holds,
							});
						} finally {
							await manager?.close();
						}
					},
					90_000,
				);
			}
		}
	}

	/**
	 * Another writer publishes a new revision of the root after every read of it ends (a stream from any byte, a whole
	 * read, or a check of a read): no read is ever of what the store holds. The switch and the opens fail as raced
	 * (`SessionReadConflictError`) after a bounded number of reads, writing nothing to the root, and the manager that
	 * switched keeps its own session, which its next append reaches.
	 */
	const EVERY_READ_CAP = 40;
	for (const store of STORES) {
		for (const read of ["cut", "whole"] as const) {
			if (store.kind === "redis" && read === "cut") continue;
			for (const how of ["a switch", "a default open", "a strict open"] as const) {
				it.skipIf(!store.url)(
					`${store.kind}: ${how}: a new revision after every read of a ${read} root fails as raced, adopting nothing`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-current-read-every-");
						const stores = await openStores(store.kind, store.url, cleanup);
						const root = await seedRoot(stores.writer, dir.path(), dir.join("sessions"), read);
						const A = (await stores.stored(root)).text;
						expect(A).toContain("the last answer");
						const revision = (n: number) =>
							A.replace("the last answer", `last answer #${String(n).padStart(2, "0")}`);
						let prior: SessionManager | undefined;
						let opened: SessionManager | undefined;
						try {
							let priorFile: string | undefined;
							if (how === "a switch") {
								prior = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
									suppressBreadcrumb: true,
								});
								await prior.ensureOnDisk();
								prior.appendMessage({ role: "user", content: "prior turn", timestamp: Date.now() });
								await prior.flush();
								priorFile = prior.getSessionFile();
							}
							let version = 0;
							using racer = raceEveryRead(
								stores.storage,
								root,
								async () => {
									version++;
									await stores.publish(root, revision(version));
								},
								EVERY_READ_CAP,
							);
							let outcome: string;
							try {
								if (prior) await prior.setSessionFile(root, { admit: true });
								else {
									opened = await SessionManager.open(root, undefined, stores.storage, {
										throwIfMissing: how === "a strict open",
										suppressBreadcrumb: true,
									});
								}
								outcome = "adopted";
							} catch (error) {
								outcome = error instanceof SessionReadConflictError ? "raced" : String(error);
							}
							const reads = [...racer.reads];
							const publishes = racer.publishes;
							racer[Symbol.dispose]();
							const storedAfter = (await stores.stored(root)).text;
							let priorAppend: { file: boolean; flushed: string; landed: boolean } | undefined;
							if (prior) {
								const added = prior.appendMessage({
									role: "user",
									content: "after the failed switch",
									timestamp: Date.now(),
								});
								const flushed = await settled(prior.flush());
								await stores.storage.drain?.();
								const priorText = priorFile ? (await stores.stored(priorFile)).text : "";
								priorAppend = {
									file: prior.getSessionFile() === priorFile,
									flushed,
									landed: lines(priorText).some(row => row.id === added),
								};
							}
							expect(
								{
									outcome,
									raced: publishes > 0,
									bounded: publishes < EVERY_READ_CAP,
									rootUntouched: storedAfter === revision(version),
									priorAppend,
								},
								JSON.stringify({ publishes, reads }),
							).toEqual({
								outcome: "raced",
								raced: true,
								bounded: true,
								rootUntouched: true,
								priorAppend: prior ? { file: true, flushed: "resolved", landed: true } : undefined,
							});
						} finally {
							await prior?.close();
							await opened?.close();
						}
					},
					180_000,
				);
			}
		}
	}

	/**
	 * Another writer's revision published once a switch or an open returned, before it claims the session (SQL storage
	 * that claims sessions): once it holds the claim, the manager compares what the store holds with what it wrote, by
	 * content and not only by size. B, of A's size or another, replaced A's last entry, and another session's journal
	 * replaced A: the manager leaves the journal as `replaced`, untouched, and goes on in a sibling that holds A and its
	 * next turn after A's leaf, with a notice; a session read from its cut whose journal now holds another session
	 * cannot read its entries before the cut, so its turn stays unsaved and its flush says why. A line another holder
	 * appended to A is taken in as a side branch: the turn stays after A's leaf, in the journal. No publish is the
	 * control. The claim is the open's (`claimOpenedSession`) or the first write's, which runs the same check before
	 * that write lands.
	 */
	for (const store of SQL_STORES) {
		for (const read of ["cut", "whole"] as const) {
			for (const how of ["a switch", "a default open"] as const) {
				for (const publish of [
					"nothing (the control)",
					"B of A's size",
					"B of another size",
					"another session",
					"a line appended to A",
				] as const) {
					for (const claim of ["its claim", "its first write's claim"] as const) {
						it.skipIf(!store.url)(
							`${store.kind}: ${how} of a ${read} root, then ${publish} before ${claim}: the claim never merges a replaced session`,
							async () => {
								await using cleanup = new AsyncDisposableStack();
								using dir = TempDir.createSync("@omp-current-read-claim-");
								const stores = await openStores(store.kind, store.url, cleanup, { claims: true });
								const projectA = dir.join("project-a");
								const projectB = dir.join("project-b");
								fs.mkdirSync(projectA);
								fs.mkdirSync(projectB);
								const root = await seedRoot(stores.writer, projectA, dir.join("sessions"), read);
								const A = (await stores.stored(root)).text;
								const revisions = revisionsOf(A, projectA, projectB);
								const header: unknown = JSON.parse(
									A.split("\n").find(line => line.includes('"type":"session"'))!,
								);
								if (!isRecord(header) || typeof header.id !== "string")
									throw new Error("A has no session header");
								const published =
									publish === "B of A's size"
										? revisions.B
										: publish === "B of another size"
											? revisions.longerB
											: publish === "another session"
												? revisions.B.replace(`"id":"${header.id}"`, `"id":"${crypto.randomUUID()}"`)
												: publish === "a line appended to A"
													? `${A}${revisions.appended}`
													: undefined;
								const replaced = publish === "B of A's size" || publish === "B of another size";
								const another = publish === "another session";
								let manager: SessionManager | undefined;
								try {
									if (how === "a switch") {
										manager = SessionManager.create(dir.path(), dir.join("sessions"), stores.storage, {
											suppressBreadcrumb: true,
										});
										await manager.setSessionFile(root, { admit: true });
									} else {
										manager = await SessionManager.open(root, undefined, stores.storage, {
											suppressBreadcrumb: true,
										});
									}
									const notices: string[] = [];
									manager.onPersistenceNotice(notice => notices.push(notice.reason));
									const opened = revisions.leafOf(manager.getLeafId());
									if (published !== undefined) await stores.publish(root, published);
									const disk = (await stores.stored(root)).text;
									const claimed =
										claim === "its claim" ? await settled(manager.claimOpenedSession()) : "no claim";
									const added = manager.appendMessage({
										role: "user",
										content: "the next turn",
										timestamp: Date.now(),
									});
									const flushed = await settled(manager.flush());
									await stores.storage.drain?.();
									const file = manager.getSessionFile()!;
									const journal = (await stores.stored(root)).text;
									const written = file === root ? journal : (await stores.stored(file)).text;
									const entry = lines(written).find(row => row.id === added);
									const seen = {
										opened,
										disk: disk === (published ?? A),
										claimed: outcome(claimed),
										flushed: outcome(flushed),
										notices,
										file: file === root,
										leaf: revisions.leafOf(manager.getEntry(added)?.parentId),
										recorded: path.basename(manager.getRecordedCwd() ?? ""),
										journal:
											journal === published
												? "untouched"
												: lines(journal).some(row => row.id === added)
													? "holds the turn"
													: "changed",
										parent: entry ? revisions.leafOf(entry.parentId) : "no appended entry",
										parentInFile:
											entry !== undefined && lines(written).some(row => row.id === entry.parentId),
										lastAnswer: written.includes("the last answer"),
										appendedKept: journal.includes("the appended answer"),
										// The seed's first turn, which lies before the newest compaction's cut of a cut read.
										firstTurn: written.includes('"content":"start"'),
									};
									// A journal that holds another session is refused by the store's own claim: the session
									// leaves it as `open-elsewhere`, and one read from its cut cannot read the entries
									// before the cut there any more, so it saves nothing and says why.
									const unsaved = another && read === "cut";
									const adopted = publish === "a line appended to A" && claim === "its claim";
									expect(seen, JSON.stringify(seen)).toEqual({
										// The controls that the switch or the open adopted A, and that the publish landed before the claim.
										opened: "A",
										disk: true,
										claimed: claim === "its claim" ? (unsaved ? "rewritten" : "resolved") : "no claim",
										flushed: unsaved ? "rewritten" : "resolved",
										notices: unsaved ? [] : replaced ? ["replaced"] : another ? ["open-elsewhere"] : [],
										file: !(replaced || another) || unsaved,
										// A line another holder appended before the claim is taken in, so a turn recorded
										// after that stands on it; one recorded before the check keeps the leaf it was
										// recorded at, and what another holder wrote stays a side branch.
										leaf: adopted ? "A+" : "A",
										recorded: "project-a",
										journal: unsaved || replaced || another ? "untouched" : "holds the turn",
										parent: unsaved ? "no appended entry" : adopted ? "A+" : "A",
										parentInFile: !unsaved,
										lastAnswer: !unsaved,
										appendedKept: publish === "a line appended to A",
										// A sibling of a session read from its cut starts at the cut: the journal left no longer
										// proves the entries before it are this session's.
										firstTurn: !(replaced && read === "cut"),
									});
								} finally {
									await settled(manager?.close());
								}
							},
							90_000,
						);
					}
				}
			}
		}
	}

	/**
	 * A writer that takes no claim puts another session's journal at A's path once the manager holds A's claim, before
	 * the check that claim runs: the store held A when it answered the claim, so only the check sees the other
	 * session. The manager never becomes that session: it leaves that journal untouched as `replaced` and goes on in a
	 * sibling, under a new id, that holds A and its next turn after A's leaf, with a notice. A session read from its
	 * cut never read its entries before the cut, which the journal no longer holds: its sibling starts at the cut,
	 * holding none of the other session's entries, and the notice counts the entries it does not keep.
	 */
	for (const store of SQL_STORES) {
		for (const read of ["cut", "whole"] as const) {
			for (const claim of ["its claim", "its first write's claim"] as const) {
				it.skipIf(!store.url)(
					`${store.kind}: another session's journal put at a ${read} root once ${claim} is held stays untouched, and the session never becomes it`,
					async () => {
						await using cleanup = new AsyncDisposableStack();
						using dir = TempDir.createSync("@omp-current-read-claim-foreign-");
						const stores = await openStores(store.kind, store.url, cleanup, { claims: true });
						const projectA = dir.join("project-a");
						const projectB = dir.join("project-b");
						fs.mkdirSync(projectA);
						fs.mkdirSync(projectB);
						const root = await seedRoot(stores.writer, projectA, dir.join("sessions"), read);
						const A = (await stores.stored(root)).text;
						const revisions = revisionsOf(A, projectA, projectB);
						const manager = await SessionManager.open(root, undefined, stores.storage, {
							suppressBreadcrumb: true,
						});
						const sessionId = manager.getSessionId();
						const foreignId = crypto.randomUUID();
						const foreign = revisions.longerB.replace(`"id":"${sessionId}"`, `"id":"${foreignId}"`);
						using methods = wrapMethods(stores.storage);
						let put = false;
						methods.wrap("acquireSessionClaim", original => async (...args: unknown[]) => {
							const answer = await original(...args);
							if (answer && !put) {
								put = true;
								await stores.publishUnclaimed(root, foreign);
							}
							return answer;
						});
						const notices: string[] = [];
						const notKept: (number | undefined)[] = [];
						manager.onPersistenceNotice(notice => {
							notices.push(notice.reason);
							notKept.push(notice.notKept?.entries);
						});
						try {
							const claimed = claim === "its claim" ? await settled(manager.claimOpenedSession()) : "no claim";
							const added = manager.appendMessage(userTurn("the next turn"));
							const flushed = await settled(manager.flush());
							await stores.storage.drain?.();
							const file = manager.getSessionFile()!;
							const journal = (await stores.stored(root)).text;
							const written = file === root ? "" : (await stores.stored(file)).text;
							const entry = lines(written).find(row => row.id === added);
							const seen = {
								foreignDiffers: foreign !== revisions.longerB,
								put,
								claimed: outcome(claimed),
								flushed: outcome(flushed),
								session:
									manager.getSessionId() === foreignId
										? "the other session"
										: manager.getSessionId() === sessionId
											? "A"
											: "a sibling",
								notices,
								file: file === root,
								journal: journal === foreign ? "untouched" : "changed",
								parent: entry ? revisions.leafOf(entry.parentId) : "no appended entry",
								lastAnswer: written.includes("the last answer"),
								otherSessionAnswer: written.includes("the answer of B"),
								// The seed's first turn, which lies before the newest compaction's cut of a cut read.
								firstTurn: written.includes('"content":"start"'),
								notKept: notKept.map(count =>
									count === undefined ? "all kept" : count > 0 ? "counted" : count,
								),
							};
							expect(seen, JSON.stringify(seen)).toEqual({
								// The controls that the other session's id differs from A's and that it landed under the claim.
								foreignDiffers: true,
								put: true,
								claimed: claim === "its claim" ? "resolved" : "no claim",
								flushed: "resolved",
								session: "a sibling",
								notices: ["replaced"],
								file: false,
								journal: "untouched",
								parent: "A",
								lastAnswer: true,
								otherSessionAnswer: false,
								firstTurn: read === "whole",
								notKept: [read === "cut" ? "counted" : "all kept"],
							});
						} finally {
							await settled(manager.close());
						}
					},
					90_000,
				);
			}
		}
	}

	/**
	 * The claim rows above at their smallest: A, and B of A's size whose leaf has another id (`m2` for `m1`), published
	 * once the open returned. Whichever claim the manager takes first, the open's (`claimOpenedSession`) or the first
	 * append's own, the manager leaves B untouched as `replaced` and the append lands in a sibling after A's leaf. File
	 * storage claims only at a write, so there the append's claim is the only one.
	 */
	for (const store of STORES.filter(each => each.kind !== "redis")) {
		for (const claim of ["the open's claim", "the first append's claim"] as const) {
			// File storage claims only at a write: there the append's claim is the only one.
			if (store.kind === "file" && claim === "the open's claim") continue;
			it.skipIf(!store.url)(
				`${store.kind}: the first append after ${claim} leaves B, of A's size, published before it, for a sibling after A's leaf`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					using dir = TempDir.createSync("@omp-current-read-first-append-");
					const stores = await openStores(store.kind, store.url, cleanup, { claims: true });
					const sid = "a1234567-1234-1234-1234-123456789abc";
					fs.mkdirSync(dir.join("sessions"));
					const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
					const a = transcript(sid, "AAAA", dir.path());
					const b = transcript(sid, "BBBB", dir.path()).replace('"id":"m1"', '"id":"m2"');
					await stores.publish(file, a);
					const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
					const notices: string[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice.reason));
					try {
						const opened = manager.getLeafId();
						await stores.publish(file, b);
						const disk = (await stores.stored(file)).text;
						if (claim === "the open's claim") await manager.claimOpenedSession();
						const added = manager.appendMessage(userTurn("the next turn"));
						const flushed = await settled(manager.flush());
						await stores.storage.drain?.();
						const sibling = manager.getSessionFile()!;
						const stored = sibling === file ? [] : lines((await stores.stored(sibling)).text);
						const seen = {
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							opened,
							disk: disk === b,
							flushed,
							notices,
							file: sibling === file,
							journal: (await stores.stored(file)).text === b ? "untouched" : "changed",
							parent: stored.find(row => row.id === added)?.parentId,
							keptA: stored.some(row => row.id === "m1"),
						};
						expect(seen, JSON.stringify(seen)).toEqual({
							// The controls that B is of A's size, that the open adopted A, and that B landed before the claim.
							sameSize: true,
							opened: "m1",
							disk: true,
							flushed: "resolved",
							notices: ["replaced"],
							file: false,
							journal: "untouched",
							parent: "m1",
							keptA: true,
						});
					} finally {
						await manager.close();
					}
				},
				45_000,
			);
		}
	}

	/**
	 * The rows above with a step between B and the first append: a restore of the state captured before B (as a
	 * failed switch rolls back), a move, a repair (`recoverPersistenceFromCurrentState`), or a branch asked for while
	 * the append waits for the check. B stays untouched where it is, and the append lands after A's leaf in the sibling
	 * the session leaves for, with A's entries; the branch is refused until the check has run.
	 */
	for (const store of STORES.filter(each => each.kind !== "redis")) {
		for (const step of ["a restore", "a move", "a repair", "a branch"] as const) {
			it.skipIf(!store.url)(
				`${store.kind}: the first append after ${step} leaves B, of A's size, published before it, for a sibling after A's leaf`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					using dir = TempDir.createSync("@omp-current-read-first-append-step-");
					const stores = await openStores(store.kind, store.url, cleanup, { claims: true });
					const sid = "a1234567-1234-1234-1234-123456789abc";
					for (const each of ["sessions", "moved", "elsewhere"]) fs.mkdirSync(dir.join(each));
					const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
					const a = transcript(sid, "AAAA", dir.path());
					const b = transcript(sid, "BBBB", dir.path()).replace('"id":"m1"', '"id":"m2"');
					await stores.publish(file, a);
					const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
					const notices: string[] = [];
					manager.onPersistenceNotice(notice => notices.push(notice.reason));
					try {
						const checkpoint = manager.captureRestorableState();
						await stores.publish(file, b);
						const disk = (await stores.stored(file)).text;
						let stepped = "resolved";
						if (step === "a restore") manager.restoreState(checkpoint);
						if (step === "a move") {
							stepped = await settled(manager.moveTo(dir.join("elsewhere"), dir.join("moved")));
						}
						if (step === "a repair") stepped = await settled(manager.recoverPersistenceFromCurrentState());
						const added = manager.appendMessage(userTurn("the next turn"));
						if (step === "a branch") {
							try {
								manager.createBranchedSession(added);
							} catch (error) {
								stepped = error instanceof Error ? error.message : String(error);
							}
						}
						const flushed = await settled(manager.flush());
						await stores.storage.drain?.();
						const sibling = manager.getSessionFile()!;
						const stored = lines((await stores.stored(sibling)).text);
						const copies = await Promise.all(
							[file, dir.join("moved", path.basename(file))].map(async each => {
								try {
									return (await stores.stored(each)).text;
								} catch {
									return "";
								}
							}),
						);
						const seen = {
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							disk: disk === b,
							stepped,
							flushed,
							notices,
							left: sibling !== file && path.basename(sibling) !== path.basename(file),
							bUntouched: copies.some(text => text === b),
							parent: stored.find(row => row.id === added)?.parentId,
							keptA: stored.some(row => row.id === "m1"),
							mergedB: stored.some(row => row.id === "m2"),
						};
						expect(seen, JSON.stringify({ ...seen, sibling, file })).toEqual({
							// The controls that B is of A's size and that B landed before the step.
							sameSize: true,
							disk: true,
							stepped:
								step === "a branch"
									? `Cannot branch session "${file}" yet: its entries wait for the check of what the store holds. Flush it first.`
									: step === "a move"
										? `SessionMoveRefusedError: Cannot move session "${file}": another writer took it over, and this session went on in "${sibling}". Nothing was moved.`
										: "resolved",
							flushed: "resolved",
							notices: ["replaced"],
							left: true,
							bUntouched: true,
							parent: "m1",
							keptA: true,
							mergedB: false,
						});
					} finally {
						await manager.close();
					}
				},
				45_000,
			);
		}
	}

	/**
	 * The rows above where the check fails: once B is published, every read of the session's path the store serves
	 * fails. A repair (`recoverPersistenceFromCurrentState`) and close() then write nothing there: B stays as it is.
	 */
	for (const store of STORES.filter(each => each.kind !== "redis")) {
		for (const step of ["a repair", "close"] as const) {
			it.skipIf(!store.url)(
				`${store.kind}: ${step} after the check of the read failed keeps B, of A's size, published before the append`,
				async () => {
					await using cleanup = new AsyncDisposableStack();
					using dir = TempDir.createSync("@omp-current-read-check-fails-");
					const stores = await openStores(store.kind, store.url, cleanup, { claims: true });
					const sid = "a1234567-1234-1234-1234-123456789abc";
					fs.mkdirSync(dir.join("sessions"));
					const file = dir.join("sessions", `2026-11-17T00-00-00-000Z_${sid}.jsonl`);
					const a = transcript(sid, "AAAA", dir.path());
					const b = transcript(sid, "BBBB", dir.path()).replace('"id":"m1"', '"id":"m2"');
					await stores.publish(file, a);
					const manager = await SessionManager.open(file, undefined, stores.storage, { suppressBreadcrumb: true });
					const failing = wrapMethods(stores.storage);
					try {
						await stores.publish(file, b);
						const disk = (await stores.stored(file)).text;
						const refused = new Error("the store refused the read");
						for (const name of [
							"readText",
							"readTextRefreshing",
							"readTextRefreshingCapped",
							"readTextSlices",
							"readStoredSlices",
							"readTextFrom",
							"readBytesRange",
							"readStoredCover",
							"readStoredSize",
						]) {
							failing.wrap(name, original => (...args: unknown[]) => {
								if (args[0] === file) return Promise.reject(refused);
								return original.apply(stores.storage, args);
							});
						}
						for (const name of ["readChunks", "readChunksWithHead", "readChunksRefreshing"]) {
							failing.wrap(name, original => (...args: unknown[]) => {
								if (args[0] !== file) return original.apply(stores.storage, args);
								return (async function* () {
									yield* [];
									throw refused;
								})();
							});
						}
						manager.appendMessage(userTurn("the next turn"));
						const flushed = await settled(manager.flush());
						const stepped = await settled(
							step === "a repair" ? manager.recoverPersistenceFromCurrentState() : manager.close(),
						);
						const stored = (await stores.stored(file)).text;
						const seen = {
							sameSize: Buffer.byteLength(b) === Buffer.byteLength(a),
							disk: disk === b,
							stepped: stepped !== "resolved",
							kept: stored === b,
						};
						expect(seen, JSON.stringify({ ...seen, flushed, stepped })).toEqual({
							// The controls that B is of A's size and that B landed before the append.
							sameSize: true,
							disk: true,
							stepped: true,
							kept: true,
						});
					} finally {
						failing[Symbol.dispose]();
						await settled(manager.close());
					}
				},
				45_000,
			);
		}
	}

	/**
	 * A strict open of A (`expectedSessionId`) whose cut read meets B, another session, at the path: B published right
	 * before the read and kept (a lasting B, refused), or B published right before it and A's bytes published back once
	 * it ended (A restored, opened from a read made again). The id is judged only of a read the path still holds.
	 */
	for (const replacement of ["stable", "lasting", "restored"] as const) {
		it(`a strict open judges the pinned session id of what the path holds: ${replacement}`, async () => {
			using dir = TempDir.createSync("@omp-current-read-pinned-");
			const a = dir.join("project-a");
			const b = dir.join("project-b");
			fs.mkdirSync(a);
			fs.mkdirSync(b);
			const old = await generateSession(a, 2 * MiB, { lastBefore: 32 * KiB });
			const other = await generateSession(b, 2 * MiB, { lastBefore: 32 * KiB });
			const first = fs.readFileSync(old.file);
			const second = fs.readFileSync(other.file);
			const sessionId = (bytes: Buffer): string => {
				const header = bytes
					.toString()
					.split("\n")
					.find(line => line.startsWith('{"type":"session"'));
				const parsed: unknown = header ? JSON.parse(header) : undefined;
				if (!isRecord(parsed) || typeof parsed.id !== "string") throw new Error("the fixture has no header");
				return parsed.id;
			};
			const expectedId = sessionId(first);
			expect(sessionId(second)).not.toBe(expectedId);
			const storage = new FileSessionStorage();
			const backingRead = storage.readChunksWithHead.bind(storage);
			const events: string[] = [];
			const publish = (label: string, bytes: Buffer) => {
				fs.writeFileSync(`${old.file}.stage`, bytes);
				fs.renameSync(`${old.file}.stage`, old.file);
				events.push(`published ${label}`);
			};
			let entered = false;
			storage.readChunksWithHead = async function* (file, from, head) {
				const inject = file === old.file && !entered;
				if (inject) {
					entered = true;
					if (replacement !== "stable") publish("B", second);
				}
				for await (const item of backingRead(file, from, head)) {
					if (file === old.file && !(item instanceof Uint8Array) && item.head) {
						events.push(`read ${sessionId(Buffer.from(item.head)) === expectedId ? "A" : "B"}`);
					}
					yield item;
				}
				if (inject && replacement === "restored") publish("A", first);
			};
			let manager: SessionManager | undefined;
			let opened: string;
			try {
				try {
					manager = await SessionManager.open(old.file, undefined, storage, {
						expectedSessionId: expectedId,
						throwIfMissing: true,
						suppressBreadcrumb: true,
					});
					opened = manager.getSessionId() === expectedId ? "opened A" : "opened another";
				} catch (error) {
					opened =
						error instanceof Error && error.message.includes("no longer holds journal")
							? "identity refusal"
							: String(error);
				}
				expect(fs.readFileSync(old.file).equals(replacement === "lasting" ? second : first)).toBe(true);
				expect({ events, opened }).toEqual(
					replacement === "stable"
						? { events: ["read A"], opened: "opened A" }
						: replacement === "lasting"
							? { events: ["published B", "read B"], opened: "identity refusal" }
							: { events: ["published B", "read B", "published A", "read A"], opened: "opened A" },
				);
			} finally {
				await manager?.close();
			}
		}, 120_000);
	}

	/**
	 * A strict open whose cut read meets a revision published over the path: right before the read, after its head
	 * (by a rename, or by a write of the same size into the same file, whose bytes the open file then reads with no
	 * conflict, so only the revision checked before the adoption tells), or after the heads of two reads. The open
	 * holds the last revision, its header and entries together, and its next append follows that revision's leaf.
	 */
	class ObservedStorage extends FileSessionStorage {
		readonly events: string[] = [];
		replacement: (() => void) | undefined;
		constructor(readonly target: string) {
			super();
		}

		override async readTextSlices(file: string, prefix: number, suffix: number, keepBom?: boolean) {
			if (file === this.target) this.events.push("probe");
			return super.readTextSlices(file, prefix, suffix, keepBom);
		}

		override async *readChunksWithHead(
			file: string,
			from: number,
			head: number,
		): AsyncGenerator<SessionStorageChunk> {
			for await (const part of super.readChunksWithHead(file, from, head)) {
				yield part;
				if (file === this.target && !(part instanceof Uint8Array)) {
					this.events.push("cut head");
					this.replacement?.();
				}
			}
		}
	}
	for (const schedule of [
		"before the read",
		"after the first head",
		"after two heads",
		"in place, the same size, after the first head",
	] as const) {
		it(`a strict open holds the revision the path holds: published ${schedule}`, async () => {
			using dir = TempDir.createSync("@omp-current-read-cut-");
			const projects = ["project-a", "project-b", "project-c"].map(name => dir.join(name));
			for (const project of projects) fs.mkdirSync(project);
			const { file } = await generateSession(projects[0]!, 2 * MiB, { lastBefore: 32 * KiB });
			const original = fs.readFileSync(file, "utf8");
			const last = original.trimEnd().lastIndexOf("\n") + 1;
			const revisions = projects.map((project, revision) => {
				const text = original.replace(JSON.stringify(projects[0]), JSON.stringify(project));
				const end = JSON.parse(text.slice(last)) as { id: string };
				end.id = `race000${revision}`;
				const next = `${text.slice(0, last)}${JSON.stringify(end)}\n`;
				expect(Buffer.byteLength(next)).toBe(Buffer.byteLength(original));
				return next;
			});
			fs.writeFileSync(file, revisions[0]!);
			const storage = new ObservedStorage(file);
			const inPlace = schedule === "in place, the same size, after the first head";
			const publish = (revision: number) => {
				if (inPlace) {
					const inode = fs.statSync(file).ino;
					fs.writeFileSync(file, revisions[revision]!);
					expect(fs.statSync(file).ino).toBe(inode);
				} else {
					fs.writeFileSync(dir.join(`revision-${revision}.jsonl`), revisions[revision]!);
					fs.renameSync(dir.join(`revision-${revision}.jsonl`), file);
				}
				storage.events.push(`published ${revision}`);
			};
			const afterHeads = schedule === "before the read" ? 0 : schedule === "after two heads" ? 2 : 1;
			let published = 0;
			if (afterHeads === 0) {
				const headRead = storage.readChunksWithHead.bind(storage);
				storage.readChunksWithHead = (target, from, head) => {
					if (target === file && published === 0) publish(++published);
					return headRead(target, from, head);
				};
			} else {
				storage.replacement = () => {
					if (published < afterHeads) publish(++published);
				};
			}
			let manager: SessionManager | undefined;
			try {
				manager = await SessionManager.open(file, undefined, storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				const holds = Math.max(1, afterHeads);
				expect({
					events: storage.events,
					recordedCwd: manager.getRecordedCwd(),
					cwd: manager.getCwd(),
					leaf: manager.getLeafId(),
				}).toEqual({
					events:
						afterHeads === 0
							? ["probe", "published 1", "cut head"]
							: afterHeads === 1
								? ["probe", "cut head", "published 1", "cut head"]
								: ["probe", "cut head", "published 1", "cut head", "published 2"],
					recordedCwd: projects[holds],
					cwd: projects[holds],
					leaf: `race000${holds}`,
				});
				const child = manager.appendCustomEntry("current-read", { schedule });
				await manager.flush();
				const stored = fs.readFileSync(file, "utf8");
				expect(stored.startsWith(revisions[holds]!)).toBe(true);
				expect(JSON.parse(stored.trimEnd().split("\n").at(-1)!)).toMatchObject({
					id: child,
					parentId: `race000${holds}`,
				});
			} finally {
				await manager?.close();
			}
		}, 120_000);
	}

	/**
	 * The head a cut read gives on SQL storage is the session's first 4096 bytes from one statement: the row's own
	 * content and every part they reach, a prefix written in several appends included. A malformed line right after
	 * the header lies inside it, so the head refuses the cut and the switch reads the session whole, as it does for
	 * the same bytes written at once (the control).
	 */
	for (const db of [
		{ kind: "sqlite", url: "sqlite" },
		{ kind: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
		{ kind: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
	] as const) {
		for (const layout of ["one write (the control)", "separate appends"] as const) {
			it.skipIf(!db.url)(
				`${db.kind}: a cut reads the whole head of a prefix in ${layout}`,
				async () => {
					using dir = TempDir.createSync("@omp-current-read-prefix-");
					await using connection = await openLeaseDb(db.kind, db.url ?? "");
					const storage = await connection.open({ claims: false });
					const { file } = await generateSession(dir.path(), 2 * MiB, { lastBefore: 32 * KiB });
					const original = fs.readFileSync(file, "utf8");
					const headEnd = original.indexOf("\n", original.indexOf('{"type":"session"')) + 1;
					expect(headEnd).toBeGreaterThan(0);
					expect(headEnd).toBeLessThan(4096);
					const prefix = original.slice(0, headEnd);
					const junk = "malformed after header\n";
					const suffix = original.slice(headEnd);
					const expected = Buffer.from(prefix + junk + suffix);
					if (layout === "separate appends") {
						await storage.writeText(file, prefix);
						const writer = storage.openWriter(file);
						try {
							await writer.append(junk);
							await writer.append(suffix);
						} finally {
							await writer.close();
						}
					} else {
						await storage.writeText(file, expected.toString());
					}
					await storage.drain?.();
					await storage.refresh?.({ paths: [file] });
					const size = storage.statSync(file).size;
					expect(size).toBe(expected.length);
					const from = size - SESSION_TAIL_FIRST_WINDOW_BYTES;
					const head = await readSessionHead(file, storage, size);
					const cut = await readSessionCut(file, storage, from, () => {});
					const chunks = storage.readChunksWithHead!(file, from, 4096)[Symbol.asyncIterator]();
					let headBytes: Buffer;
					try {
						const first = await chunks.next();
						if (first.done || first.value instanceof Uint8Array || !first.value.head)
							throw new Error("no stored head");
						headBytes = Buffer.from(first.value.head);
					} finally {
						await chunks.return?.();
					}
					const before = { ...SessionManager.transcriptLoads };
					const manager = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
					try {
						await manager.setSessionFile(file);
						expect({
							head,
							headBytes: headBytes.length,
							prefixMatches: headBytes.equals(expected.subarray(0, 4096)),
							cutHasHeader: cut?.head !== undefined,
							readPath: pathSince(before),
							loaded: manager.isHistoryLoaded(),
							malformed: manager.loadedMalformedRecords,
						}).toEqual({
							head: undefined,
							headBytes: 4096,
							prefixMatches: true,
							cutHasHeader: false,
							readPath: "full",
							loaded: true,
							malformed: 1,
						});
					} finally {
						await manager.close();
					}
				},
				120_000,
			);
		}
	}
});
