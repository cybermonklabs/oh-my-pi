/**
 * A switch or an open adopts only a read of what the path holds when it adopts it. Another writer replaces a root
 * (publishes another file over it, rewrites it in place, appends to it, or writes its title) before, during or right
 * after the read a switch or an open loads it from, on every store: the session adopted, its working directory and
 * the parent of its next append must be those of what the store holds afterwards. A store that names revisions (file
 * storage) is checked by its revision; one that names none (SQL, Redis) by reading the head and the bytes read again
 * after the last await, and a strict open judges the session id only of a read the path still holds.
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
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { generateSession, KiB, MiB, pathSince } from "./resume-tail-fixture";
import { type LeaseDb, openLeaseDb } from "./sql-session-lease-fixture";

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

/** The reader (`storage`) and another writer of the same store, and the store's own bytes and title of a path. */
interface Stores {
	writer: SessionStorage;
	storage: SessionStorage;
	publish(file: string, text: string): Promise<void>;
	stored(file: string): Promise<{ text: string; title: string | undefined }>;
}

async function openStores(kind: StoreKind, url: string | undefined, cleanup: AsyncDisposableStack): Promise<Stores> {
	if (kind === "file") {
		const writer = new FileSessionStorage();
		return {
			writer,
			storage: new FileSessionStorage(),
			publish: async (file, text) => {
				fs.writeFileSync(`${file}.next`, text);
				fs.renameSync(`${file}.next`, file);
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
		open = () => lease.open({ claims: false });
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
	const saved: [string, PropertyDescriptor | undefined][] = [];
	const race = {
		into: false,
		after: false,
		reads: 0,
		[Symbol.dispose]() {
			for (const [name, descriptor] of saved) {
				if (descriptor) Object.defineProperty(storage, name, descriptor);
				else Reflect.deleteProperty(storage, name);
			}
		},
	};
	const wrap = (
		name: string,
		make: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
	) => {
		const original = Reflect.get(storage, name) as ((...args: unknown[]) => unknown) | undefined;
		if (typeof original !== "function") return;
		saved.push([name, Object.getOwnPropertyDescriptor(storage, name)]);
		Object.defineProperty(storage, name, { configurable: true, writable: true, value: make(original) });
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
	 * A title written once the cut read ended, before the switch adopts it: a store that names no revision keeps the
	 * title beside the bytes, which the head the switch reads again covers, so the switch adopts the stored title. File
	 * storage keeps its title in place in the head and is checked by its revision, which names the change time the
	 * kernel keeps: before Linux 6.13 two writes in one clock tick can keep one change time, so it has no such row.
	 */
	for (const store of STORES.filter(
		each => each.kind === "sqlite" || each.kind === "postgres" || each.kind === "mysql",
	)) {
		it.skipIf(!store.url)(
			`${store.kind}: a switch whose cut read is followed by a title write adopts the stored title`,
			async () => {
				await using cleanup = new AsyncDisposableStack();
				using dir = TempDir.createSync("@omp-current-read-title-");
				const stores = await openStores(store.kind, store.url, cleanup);
				const root = await seedRoot(stores.writer, dir.path(), dir.join("sessions"), "cut");
				using raced = raceReads(stores.storage, root, "open", {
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
					}).toEqual({ raced: { into: true, after: true }, adopted: "the new title", stored: "the new title" });
				} finally {
					await manager.close();
				}
			},
			90_000,
		);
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
