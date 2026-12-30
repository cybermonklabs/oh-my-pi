import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { RedisClient, SQL } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { copyTranscript } from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const prefix = '{"type":"session","id":"session"}\n{"type":"custom","id":"parent","data":"original"}\n';
const original = '{"type":"compaction","id":"handoff","parentId":"parent","summary":"resume �"}\n';
const evalSnapshot = '{"type":"custom_message","id":"eval","parentId":"handoff","customType":"eval-state-context"}\n';
const redisUrl = Bun.env.OMP_TEST_HANDOFF_REDIS_URL;
const backends = ["file", "sqlite", "redis indexed", "redis unindexed"] as const;
type Backend = (typeof backends)[number];

async function useJournal(
	backend: Backend,
	test: (fixture: {
		storage: SessionStorage;
		file: string;
		moved: string;
		holdReply: { reached: Promise<void>; arm(): void; release(): void };
	}) => Promise<void>,
) {
	await using temp = TempDir.createSync("pi-journal-publication-");
	const sqlite = backend === "sqlite" ? new SQL({ adapter: "sqlite", filename: temp.join("journals.db") }) : undefined;
	const redis = backend.startsWith("redis") ? new RedisClient(redisUrl) : undefined;
	const namespace = `test-journal:${crypto.randomUUID()}:`;
	const file = temp.join("journal.jsonl");
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = false;
	let restore: (() => void) | undefined;
	const hold = async () => {
		if (!armed) return;
		armed = false;
		reached.resolve();
		await release.promise;
	};
	try {
		let storage: SessionStorage;
		if (redis) {
			if (backend === "redis indexed")
				await RedisSessionStorage.enablePathIndex({ client: redis, prefix: namespace });
			const send = redis.send.bind(redis);
			let replyHeld = false;
			const spy = vi.spyOn(redis, "send").mockImplementation(async (command, args) => {
				if (replyHeld) await release.promise;
				const reply = await send(command, args);
				if (command === "EVAL" && args[0]?.startsWith("-- OMP_APPEND") && armed) {
					replyHeld = true;
					try {
						await hold();
					} finally {
						replyHeld = false;
					}
				}
				return reply;
			});
			restore = () => spy.mockRestore();
			storage = await RedisSessionStorage.create({ client: redis, prefix: namespace });
		} else if (sqlite) {
			storage = await SqlSessionStorage.create({
				client: {
					options: sqlite.options,
					unsafe: async (query, values) => {
						const result = await sqlite.unsafe(query, values);
						if (query === "COMMIT") await hold();
						return result;
					},
					transaction: callback => sqlite.transaction(callback),
				},
			});
		} else {
			const local = new FileSessionStorage();
			const append = local.appendJournal.bind(local);
			local.appendJournal = (...args) => {
				const receipt = append(...args);
				return {
					...receipt,
					result: receipt.result.then(async outcome => {
						if (outcome.kind === "committed") await hold();
						return outcome;
					}),
				};
			};
			storage = local;
		}
		await storage.writeText(file, prefix);
		await test({
			storage,
			file,
			moved: temp.join("moved.jsonl"),
			holdReply: {
				reached: reached.promise,
				arm: () => {
					armed = true;
				},
				release: release.resolve,
			},
		});
	} finally {
		release.resolve();
		restore?.();
		if (sqlite) await sqlite.end();
		redis?.close();
	}
}

for (const backend of backends) {
	const test = it.skipIf(backend.startsWith("redis") && !redisUrl);
	test(`${backend}: pending dispatch and held acknowledgement have distinct outcomes`, async () => {
		await useJournal(backend, async ({ storage, file, holdReply }) => {
			const view = await storage.readJournalSnapshot!(file);
			expect(view?.bytes.toString()).toBe(prefix);
			let submissions = 0;
			holdReply.arm();
			let settled = false;
			const receipt = storage.appendJournal!(file, view!, [original, evalSnapshot], {
				entryId: "handoff",
				signal: new AbortController().signal,
				beforeSubmit: () => {
					submissions++;
				},
			});
			void receipt.result.then(() => {
				settled = true;
			});
			try {
				expect(receipt.view()).toEqual({ kind: "unresolved" });
				expect((await receipt.check()).kind).toBe("unresolved");
				await withTimeout(holdReply.reached, 2_000, "real backend did not commit the batch");
				expect(settled).toBe(false);
				const checked = await withTimeout(
					receipt.reconcile(),
					1_000,
					"readback waited behind the reply to its own write",
				);
				expect(checked).toMatchObject({ kind: "committed", read: { start: Buffer.byteLength(prefix) } });
				if (checked.kind !== "committed" || !checked.read)
					throw new Error("readback did not return the committed journal");
				expect(settled).toBe(false);
				expect(checked.read.journal.bytes.toString()).toBe(prefix + original + evalSnapshot);
				expect(receipt.view()).toEqual({ kind: "committed" });
			} finally {
				holdReply.release();
				await withTimeout(receipt.result, 2_000, "backend did not release its acknowledgement");
			}
			expect((await receipt.result).kind).toBe("committed");
			expect(submissions).toBe(1);
		});
	});

	test(`${backend}: acknowledgement settles without a read and updates stored size`, async () => {
		await useJournal(backend, async ({ storage, file }) => {
			const source = (await storage.withJournalSnapshot!(file, snapshot => snapshot))!;
			const receipt = storage.appendJournal!(file, source, [original], {
				entryId: "handoff",
				signal: new AbortController().signal,
				beforeSubmit() {},
			});
			expect(await receipt.result).toEqual({ kind: "committed" });
			const read = vi.spyOn(storage, "readJournalSnapshot");
			try {
				expect(receipt.view()).toEqual({ kind: "committed" });
				expect(read).not.toHaveBeenCalled();
			} finally {
				read.mockRestore();
			}
			expect(storage.statSync(file).size).toBe(Buffer.byteLength(prefix + original));
		});
	});

	for (const change of ["delete", "move", "equal-size rewrite", "rewrite with shifted offsets"] as const) {
		test(`${backend}: production ${change} invalidates the loaded journal revision`, async () => {
			await useJournal(backend, async ({ storage, file, moved }) => {
				const view = (await storage.readJournalSnapshot!(file))!;
				const modified = prefix.replace("original", change === "equal-size rewrite" ? "modified" : "short");
				if (change === "delete") await storage.unlink(file);
				else if (change === "move") await storage.rename(file, moved);
				else await storage.writeLinesAtomic!(file, [modified]);
				let submissions = 0;
				const receipt = storage.appendJournal!(file, view, [original], {
					entryId: "handoff",
					signal: new AbortController().signal,
					beforeSubmit: () => {
						submissions++;
					},
				});
				expect((await receipt.result).kind).toBe("refused");
				expect(submissions).toBe(backend.startsWith("redis") ? 1 : 0);
				expect(receipt.view().kind).toBe("refused");
				expect((await storage.readJournalSnapshot!(file))?.bytes.toString() ?? null).toBe(
					change === "move" || change === "delete" ? null : modified,
				);
				if (change === "move") expect((await storage.readJournalSnapshot!(moved))?.bytes.toString()).toBe(prefix);
			});
		});
	}
}

it("file: refuses a snapshot from a different backend instance before submitting", async () => {
	await useJournal("file", async ({ storage, file }) => {
		const other = new FileSessionStorage();
		const source = (await other.readJournalSnapshot(file))!;
		const beforeSubmit = vi.fn();
		const receipt = storage.appendJournal!(file, source, [original], {
			entryId: "handoff",
			signal: new AbortController().signal,
			beforeSubmit,
		});
		expect((await receipt.result).kind).toBe("refused");
		expect(beforeSubmit).not.toHaveBeenCalled();
		expect(await Bun.file(file).text()).toBe(prefix);
	});
});

it("file: a delete racing a submitted append leaves the journal deleted", async () => {
	await useJournal("file", async ({ storage, file }) => {
		const source = (await storage.readJournalSnapshot!(file))!;
		const targetPath = await fs.realpath(file);
		const submitted = Promise.withResolvers<void>();
		const rename = fs.rename.bind(fs);
		const release = Promise.withResolvers<void>();
		const hold = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
			if (args[1] === targetPath) {
				submitted.resolve();
				await release.promise;
			}
			return rename(...args);
		});
		const unlink = vi.spyOn(fs, "unlink");
		const receipt = storage.appendJournal!(file, source, [original], {
			entryId: "handoff",
			signal: new AbortController().signal,
			beforeSubmit() {},
		});
		try {
			await withTimeout(
				Promise.race([
					submitted.promise,
					receipt.result.then(outcome => {
						throw new Error(`append settled before the hold: ${outcome.kind}`);
					}),
				]),
				1_000,
				"append did not reach its publication point",
			);
			const deletion = storage.unlink(file);
			if (unlink.mock.calls.some(([target]) => target === file)) await deletion;
			release.resolve();
			await deletion;
			expect(await receipt.result).toEqual({ kind: "committed" });
			expect(await storage.readJournalSnapshot!(file)).toBeNull();
			expect(await receipt.check()).toEqual({ kind: "committed" });
		} finally {
			release.resolve();
			await receipt.result;
			hold.mockRestore();
			unlink.mockRestore();
		}
	});
});

it("sqlite: the issued batch and its byte offsets survive mutation of the caller's array", async () => {
	await useJournal("sqlite", async ({ storage, file }) => {
		const source = (await storage.readJournalSnapshot!(file))!;
		const rows = [original, evalSnapshot];
		const receipt = storage.appendJournal!(file, source, rows, {
			entryId: "handoff",
			signal: new AbortController().signal,
			beforeSubmit() {},
		});
		rows.splice(0, rows.length, original.replace("resume", "forged"));
		expect(await receipt.result).toEqual({ kind: "committed" });
		expect(await storage.readText(file)).toBe(prefix + original + evalSnapshot);
		expect(receipt.attempt).toMatchObject({
			path: file,
			identity: source.identity,
			revision: source.revision,
			rows: [
				{ id: "handoff", start: Buffer.byteLength(prefix), serialized: original },
				{ id: "eval", start: Buffer.byteLength(prefix + original), serialized: evalSnapshot },
			],
		});
		expect(Object.isFrozen(receipt.attempt)).toBe(true);
		expect(Object.isFrozen(receipt.attempt.rows)).toBe(true);
		expect(receipt.attempt.rows.every(Object.isFrozen)).toBe(true);
	});
});

it("file: readback refuses an exact row copied onto the live path after rotation", async () => {
	await useJournal("file", async ({ storage, file, moved }) => {
		const source = (await storage.readJournalSnapshot!(file))!;
		const receipt = storage.appendJournal!(file, source, [original], {
			entryId: "handoff",
			signal: new AbortController().signal,
			beforeSubmit() {},
		});
		expect((await receipt.result).kind).toBe("committed");
		const published = (await storage.readJournalSnapshot!(file))!;
		await storage.rename(file, moved);
		await storage.writeLinesAtomic!(file, [prefix, original]);
		const replacement = (await storage.readJournalSnapshot!(file))!;
		expect(replacement.identity).not.toBe(published.identity);
		expect(replacement.bytes).toEqual(published.bytes);
		expect(await receipt.check()).toEqual({ kind: "committed" });
	});
});

for (const changed of ["prefix", "same-id row", "row offset"] as const) {
	it(`file: readback refuses an in-place transcript copy changing the ${changed}`, async () => {
		await useJournal("file", async ({ storage, file, moved }) => {
			const source = (await storage.readJournalSnapshot!(file))!;
			const receipt = storage.appendJournal!(file, source, [original], {
				entryId: "handoff",
				signal: new AbortController().signal,
				beforeSubmit() {},
			});
			expect((await receipt.result).kind).toBe("committed");
			const published = (await storage.readJournalSnapshot!(file))!;
			const changedPrefix = changed === "prefix" ? prefix.replace("original", "modified") : prefix;
			const row = changed === "same-id row" ? original.replace("resume", "forged") : original;
			const lines = changed === "row offset" ? [changedPrefix, evalSnapshot, row] : [changedPrefix, row];
			await storage.writeLinesAtomic!(moved, lines);
			expect(await copyTranscript(storage, moved, file)).toBe(true);
			const replacement = (await storage.readJournalSnapshot!(file))!;
			expect(replacement.identity).toBe(published.identity);
			expect(replacement.bytes.toString()).toBe(lines.join(""));
			expect(await receipt.check()).toEqual({ kind: "committed" });
		});
	});
}

it("memory: rejects a stale revision and a mismatched first row id", async () => {
	const storage = new MemorySessionStorage();
	const file = "/sessions/handoff.jsonl";
	await storage.writeText(file, prefix);
	const expected = (await storage.readJournalSnapshot(file))!;
	const options = { entryId: "handoff", signal: new AbortController().signal, beforeSubmit() {} };
	expect(() => storage.appendJournal(file, expected, [evalSnapshot], options)).toThrow("its first row");
	const modified = prefix.replace("original", "modified");
	await storage.writeTextAtomic(file, modified);
	const stale = storage.appendJournal(file, expected, [original], options);
	expect((await stale.result).kind).toBe("refused");
	expect((await storage.readJournalSnapshot(file))?.bytes.toString()).toBe(modified);
});

for (const indexed of [false, true]) {
	it.skipIf(!redisUrl)(
		`lost acknowledgement Redis indexed=${indexed}: an invalid reply cannot prove the mutation was refused`,
		async () => {
			const client = new RedisClient(redisUrl);
			const peer = new RedisClient(redisUrl);
			const prefixKey = `review-ack:${crypto.randomUUID()}:`;
			try {
				if (indexed) await RedisSessionStorage.enablePathIndex({ client, prefix: prefixKey });
				const storage = await RedisSessionStorage.create({ client, prefix: prefixKey });
				const reader = await RedisSessionStorage.create({ client: peer, prefix: prefixKey });
				const file = "/review/journal.jsonl";
				await storage.writeText(file, prefix);
				const snapshot = (await storage.readJournalSnapshot(file))!;
				const send = client.send.bind(client);
				const trap = vi.spyOn(client, "send").mockImplementation(async (command, args) => {
					const response = await send(command, args);
					if (command === "EVAL" && args[0]?.startsWith("-- OMP_APPEND")) return null;
					return response;
				});
				try {
					const receipt = storage.appendJournal(file, snapshot, [original], {
						entryId: "handoff",
						signal: new AbortController().signal,
						beforeSubmit() {},
					});
					const outcome = await receipt.result;
					const stored = (await reader.readJournalSnapshot(file))?.bytes.toString();
					expect(stored).toBe(prefix + original);
					const afterRead = await receipt.reconcile();
					console.info(
						JSON.stringify({ indexed, stored: true, receipt: outcome.kind, afterRead: afterRead.kind }),
					);
					expect(afterRead.kind).toBe("committed");
					expect(outcome.kind).not.toBe("refused");
				} finally {
					trap.mockRestore();
				}
			} finally {
				client.close();
				peer.close();
			}
		},
	);
}

it("lost acknowledgement file: an I/O error after the rename cannot prove the mutation was refused", async () => {
	await useJournal("file", async ({ storage, file }) => {
		const snapshot = (await storage.readJournalSnapshot!(file))!;
		const realRename = fs.rename.bind(fs);
		const target = await fs.realpath(file);
		let injected = false;
		const trap = vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
			await realRename(...args);
			if (args[1] === target) {
				injected = true;
				throw Object.assign(new Error("simulated filesystem lost acknowledgement"), { code: "EIO" });
			}
		});
		try {
			const receipt = storage.appendJournal!(file, snapshot, [original], {
				entryId: "handoff",
				signal: new AbortController().signal,
				beforeSubmit() {},
			});
			const result = await receipt.result;
			expect(injected).toBe(true);
			expect(await Bun.file(file).text()).toBe(prefix + original);
			const checked = await receipt.reconcile();
			console.info(
				JSON.stringify({
					backend: "file",
					stored: true,
					simulated: "EIO after real rename",
					receipt: result.kind,
					afterRead: checked.kind,
				}),
			);
			expect(checked.kind).toBe("committed");
			expect(result.kind).not.toBe("refused");
		} finally {
			trap.mockRestore();
		}
	});
});

for (const direction of ["outgoing", "incoming"] as const) {
	it(`fresh final fence: ${direction} file move waits for a reader holding the active journal`, async () => {
		using temp = TempDir.createSync("@pi-journal-move-");
		const storage = new FileSessionStorage();
		const peer = new FileSessionStorage();
		const file = temp.join("active.jsonl");
		const other = temp.join("other.jsonl");
		await storage.writeText(file, prefix + original);
		await peer.writeText(other, prefix);
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const read = storage.readJournalSnapshot.bind(storage);
		const hold = vi.spyOn(storage, "readJournalSnapshot").mockImplementation(async path => {
			const snapshot = await read(path);
			reading.resolve();
			await release.promise;
			return snapshot;
		});
		const fenced = storage.withJournalSnapshot(file, snapshot => snapshot?.bytes.toString());
		let moving: Promise<void> | undefined;
		try {
			await withTimeout(reading.promise, 2_000, "the active journal was not read");
			moving = direction === "incoming" ? peer.rename(other, file) : peer.rename(file, other);
			const during = await Promise.race([moving.then(() => "moved"), Bun.sleep(100).then(() => "held")]);
			expect(during).toBe("held");
			expect(await Bun.file(file).text()).toBe(prefix + original);
			release.resolve();
			expect(await fenced).toBe(prefix + original);
			await moving;
			if (direction === "incoming") expect(await Bun.file(file).text()).toBe(prefix);
			else expect(await Bun.file(other).text()).toBe(prefix + original);
		} finally {
			release.resolve();
			await Promise.allSettled([fenced, moving]);
			hold.mockRestore();
		}
	});
}

const redisOnly = it.skipIf(!redisUrl);
const secondRow = '{"type":"custom","id":"later","parentId":"handoff"}\n';
for (const indexed of [false, true]) {
	for (const intervening of [false, true]) {
		redisOnly(`fresh Redis receipt: indexed=${indexed} later conditional append=${intervening}`, async () => {
			const writer = new RedisClient(redisUrl);
			const peer = new RedisClient(redisUrl);
			const ns = `fresh-receipt:${crypto.randomUUID()}:`;
			const file = "/fresh/journal.jsonl";
			const send = writer.send.bind(writer);
			let injected = false;
			try {
				if (indexed) await RedisSessionStorage.enablePathIndex({ client: peer, prefix: ns });
				const first = await RedisSessionStorage.create({ client: writer, prefix: ns });
				const next = await RedisSessionStorage.create({ client: peer, prefix: ns });
				await first.writeText(file, prefix);
				const source = (await first.readJournalSnapshot(file))!;
				vi.spyOn(writer, "send").mockImplementation(async (command, argv) => {
					const response = await send(command, argv);
					if (command === "EVAL" && argv[0]?.startsWith("-- OMP_APPEND")) {
						expect(Array.isArray(response) && response[0]).toBe(1);
						injected = true;
						return null;
					}
					return response;
				});
				const initial = first.appendJournal(file, source, [original], {
					entryId: "handoff",
					signal: new AbortController().signal,
					beforeSubmit() {},
				});
				expect((await initial.result).kind).toBe("unresolved");
				expect(injected).toBe(true);
				const afterFirst = (await next.readJournalSnapshot(file))!;
				expect(afterFirst.bytes.toString()).toBe(prefix + original);
				expect(afterFirst.partMutations?.get(Buffer.byteLength(prefix))).toBe(initial.attempt.mutation?.value);
				if (intervening) {
					const later = next.appendJournal(file, afterFirst, [secondRow], {
						entryId: "later",
						signal: new AbortController().signal,
						beforeSubmit() {},
					});
					expect((await later.result).kind).toBe("committed");
				}
				const live = (await next.readJournalSnapshot(file))!;
				expect(live.bytes.toString()).toBe(prefix + original + (intervening ? secondRow : ""));
				const outcome = await initial.reconcile();
				console.info(
					"prior-redis-witness",
					JSON.stringify({
						indexed,
						intervening,
						ownRowStillPresent: true,
						originalToken: initial.attempt.mutation?.value,
						currentToken: live.partMutations?.get(Buffer.byteLength(prefix)),
						outcome: outcome.kind,
					}),
				);
				expect(outcome.kind).toBe("committed");
			} finally {
				writer.close();
				peer.close();
			}
		});
	}

	redisOnly(`fresh Redis receipt: foreign writer wins with identical bytes indexed=${indexed}`, async () => {
		const writer = new RedisClient(redisUrl);
		const peer = new RedisClient(redisUrl);
		const ns = `fresh-foreign:${crypto.randomUUID()}:`;
		const file = "/fresh/journal.jsonl";
		const send = writer.send.bind(writer);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			if (indexed) await RedisSessionStorage.enablePathIndex({ client: peer, prefix: ns });
			const first = await RedisSessionStorage.create({ client: writer, prefix: ns });
			const other = await RedisSessionStorage.create({ client: peer, prefix: ns });
			await first.writeText(file, prefix);
			const firstSource = (await first.readJournalSnapshot(file))!;
			const otherSource = (await other.readJournalSnapshot(file))!;
			vi.spyOn(writer, "send").mockImplementation(async (command, argv) => {
				if (command === "EVAL" && argv[0]?.startsWith("-- OMP_APPEND")) {
					entered.resolve();
					await release.promise;
				}
				return send(command, argv);
			});
			const options = { entryId: "handoff", signal: new AbortController().signal, beforeSubmit() {} };
			const originalReceipt = first.appendJournal(file, firstSource, [original], options);
			await withTimeout(entered.promise, 1200, "first writer never reached dispatch");
			const foreignReceipt = other.appendJournal(file, otherSource, [original], options);
			expect((await foreignReceipt.result).kind).toBe("committed");
			const live = (await other.readJournalSnapshot(file))!;
			expect(live.bytes.toString()).toBe(prefix + original);
			const during = (await originalReceipt.reconcile()).kind;
			release.resolve();
			const final = (await originalReceipt.result).kind;
			console.info("foreign-redis-witness", JSON.stringify({ indexed, during, final, identicalBytes: true }));
			expect(during).toBe("unresolved");
			expect(final).toBe("refused");
		} finally {
			release.resolve();
			writer.close();
			peer.close();
		}
	});
}
