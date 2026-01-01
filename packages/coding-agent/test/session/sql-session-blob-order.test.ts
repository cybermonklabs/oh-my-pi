/**
 * A session's images go to the SQL blob table in that session's turn, one write at a time with its other image writes,
 * whichever route hands them to the store's blob tier: a session manager's own images (its blob store hands the tier
 * its session file), the images a session's open writes back, the ones a fork's load writes back for the fork's file
 * its caller named, and the ones a write-conflict recovery or a fork's reconcile writes back for the session that takes
 * another writer's entries in. Each case holds an insert of the session's turn and shows that no other image insert of
 * that session starts meanwhile, or, for a session another lease fences, that one does. Runs against PostgreSQL and
 * MySQL (or MariaDB) when `OMP_TEST_SQL_POSTGRES_URL` / `OMP_TEST_SQL_MYSQL_URL` name a database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type {
	SqlSessionStorage,
	SqlSessionStorageClient,
	SqlSessionStorageTransaction,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getBlobsDir } from "@oh-my-pi/pi-utils";
import {
	type GatedClient,
	gatedClient,
	type LeaseDb,
	openLeaseDb,
	ROW_LEASE_BACKENDS,
	reserveWrapped,
	STILL,
	transcript,
	until,
	userTurn,
} from "./sql-session-lease-fixture";

// The waits are real: the store talks to a database server, which no fake timer reaches.

const PARENT = "01a1f000-0000-7000-8000-0000000000f1";
const SOURCE = "01a1f000-0000-7000-8000-0000000000f2";
const CHILD = "01a1f000-0000-7000-8000-0000000000f3";
const RESUMED = "01a1f000-0000-7000-8000-0000000000f4";
const ADOPTING = "01a1f000-0000-7000-8000-0000000000f5";
const LEAVING = "01a1f000-0000-7000-8000-0000000000f6";
const STAMP = "2026-11-17T00-00-00-000Z";
const TIMESTAMP = "2026-11-17T00:00:00.000Z";
/** A blob row's insert (not start-up's privilege probe, `INSERT … SELECT … WHERE 1 = 0`), whatever the dialect quotes its table name with. */
const BLOB_INSERT = /^INSERT INTO \S*_blobs \([^)]*\) VALUES/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** How long a case looks for an insert that must not start: a land that does not wait starts it within milliseconds. */
const OVERLAP_MS = 1_500;

function sessionFile(db: LeaseDb, id: string): string {
	return path.join(db.dir.path(), "sessions", "-project-", `${STAMP}_${id}.jsonl`);
}

function sha256(data: Buffer): string {
	return new Bun.SHA256().update(data).digest("hex");
}

function imageBytes(seed: number, size = 4096): Buffer {
	const data = Buffer.alloc(size);
	for (let index = 0; index < size; index++) data[index] = (index * 31 + seed * 17) % 251;
	return data;
}

/** An image only this machine's blob store holds: the table lacks it, as one written before the table or by an older omp. */
function localImage(seed: string): { hash: string; ref: string } {
	return new BlobStore(getBlobsDir()).putSync(Buffer.from(`${seed}: an image the table lacks. `.repeat(80)), {
		extension: "png",
	});
}

/** A transcript line: a user turn, with id `id`, that names the image `ref`. */
function imageTurnLine(id: string, ref: string): string {
	const message = { role: "user", timestamp: 1, content: [{ type: "image", data: ref, mimeType: "image/png" }] };
	return `${JSON.stringify({ type: "message", id, parentId: null, timestamp: TIMESTAMP, message })}\n`;
}

/** A transcript line: a text user turn another writer appends, a root of the tree as an older build's turns are. */
function racingTurnLine(index: number): string {
	const message = { role: "user", content: `racing turn ${index}`, timestamp: 1 };
	return `${JSON.stringify({ type: "message", id: `race${index}`, parentId: null, timestamp: TIMESTAMP, message })}\n`;
}

/** As an older build, which claims nothing, does: append `line` to the session at `file`. */
async function appendAsOlderBuild(db: LeaseDb, file: string, line: string): Promise<void> {
	const older = await db.open({ claims: false });
	const writer = older.openWriter(file);
	await writer.append(line);
	await writer.close();
	await older.drain();
}

function assistant(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: 2,
	};
}

/** A store whose blob tier records each image it is handed, with the session whose turn it lands in. */
interface WatchedStore {
	store: SqlSessionStorage;
	gate: GatedClient;
	/** Once the gate closes, holds the insert of {@link held} before it runs. */
	held: { hash: string; data: Buffer };
	/** Each image whose insert started, in order. */
	inserted: string[];
	/** Each image the blob tier was handed, with the session path it was handed with. */
	handed: Array<{ hash: string; sessionPath: string | undefined }>;
}

async function watchedStore(db: LeaseDb, heldSeed: string): Promise<WatchedStore> {
	const data = Buffer.from(`${heldSeed}: the session's image, held at its insert`);
	const held = { hash: sha256(data), data };
	const inserted: string[] = [];
	let gate: GatedClient | undefined;
	const store = await db.open({
		lease: STILL,
		wrap: client => {
			gate = gatedClient(
				client,
				(query, values) => {
					if (!BLOB_INSERT.test(query)) return false;
					const bound = values ?? [];
					for (const value of bound) if (typeof value === "string" && SHA256_HEX.test(value)) inserted.push(value);
					return bound.includes(held.hash);
				},
				"before",
			);
			return gate.client;
		},
	});
	if (!gate) throw new Error("the store's client was not gated");
	const tier = store.blobTier;
	if (!tier) throw new Error("the store has no blob tier");
	const handed: WatchedStore["handed"] = [];
	const handToTier = tier.store.bind(tier);
	tier.store = (hash, bytes, mimeType, sessionPath) => {
		handed.push({ hash, sessionPath });
		handToTier(hash, bytes, mimeType, sessionPath);
	};
	return { store, gate, held, inserted, handed };
}

/** Hold the insert of `watched`'s held image, handed to the tier for the session at `file`: that session's image writes wait behind it. */
function holdImageOf(watched: WatchedStore, file: string): void {
	watched.gate.close();
	watched.store.blobTier.store(watched.held.hash, watched.held.data, "image/png", file);
}

/** Whether an insert of `hash` starts within {@link OVERLAP_MS}. */
function insertStarts(watched: WatchedStore, hash: string): Promise<boolean> {
	return until(() => watched.inserted.includes(hash), OVERLAP_MS).then(
		() => true,
		() => false,
	);
}

/** Wait until the tier was handed `hash`, and answer the session path it was handed with. */
async function handedWith(watched: WatchedStore, hash: string, what: string): Promise<string | undefined> {
	await until(() => watched.handed.some(call => call.hash === hash), 30_000, { what });
	return watched.handed.find(call => call.hash === hash)?.sessionPath;
}

/** `client`, whose every insert of the blob `hash` fails as a reset connection does; `attempts` counts them. */
function failingBlob(
	client: SqlSessionStorageClient,
	hash: string,
	attempts: { count: number },
): SqlSessionStorageClient {
	const wrap = (executor: SqlSessionStorageTransaction): SqlSessionStorageTransaction => ({
		async unsafe(query, values) {
			if (BLOB_INSERT.test(query) && (values ?? []).includes(hash)) {
				attempts.count++;
				throw new Error("Connection reset by peer (injected)");
			}
			return executor.unsafe(query, values);
		},
	});
	return {
		options: client.options,
		unsafe: (query, values) => client.unsafe(query, values),
		transaction: callback => client.transaction(transaction => callback(wrap(transaction))),
		end: () => client.end?.() ?? Promise.resolve(),
		...reserveWrapped(client, wrap),
	};
}

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a session's image writes in that session's turn (${adapter})`, () => {
		it("a session manager hands the tier its session file: no insert of its failing image starts while the next one is held", async () => {
			// If this regresses, the images a session manager's own writes name land in the turn of no session's: a user
			// turn naming two new images, A then B, with every insert of A failing, has the turn's own land try A again
			// while B's insert is held, so one session's image writes no longer go one at a time.
			await using db = await openLeaseDb(adapter, url ?? "");
			const a = imageBytes(31);
			const b = imageBytes(32);
			const [aHash, bHash] = [sha256(a), sha256(b)];
			const attempts = { count: 0 };
			let gate: GatedClient | undefined;
			const store = await db.open({
				lease: STILL,
				wrap: client => {
					gate = gatedClient(
						failingBlob(client, aHash, attempts),
						(query, values) => BLOB_INSERT.test(query) && (values ?? []).includes(bHash),
						"before",
					);
					return gate.client;
				},
			});
			if (!gate) throw new Error("the store's client was not gated");
			const manager = SessionManager.create(db.dir.join("project"), db.dir.join("sessions"), store);
			manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			manager.appendMessage(assistant("hi"));
			await manager.flush();
			await store.drain();
			gate.close();
			manager.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: a.toString("base64"), mimeType: "image/png" },
					{ type: "image", data: b.toString("base64"), mimeType: "image/png" },
				],
				timestamp: 3,
			});
			manager.appendMessage(assistant("seen"));
			const flushed = manager.flush().catch((err: unknown) => err);
			await gate.paused();
			const beforeHold = attempts.count;
			let outcome: unknown;
			try {
				const overlap = await until(() => attempts.count > beforeHold, 2_500).then(
					() => "an insert of A started while B's insert was held",
					() => "none",
				);
				outcome = { overlap, aTriedBeforeTheHold: beforeHold > 0 };
			} finally {
				gate.open();
				await flushed;
			}
			await manager.close().catch(() => undefined);
			expect(outcome).toEqual({ overlap: "none", aTriedBeforeTheHold: true });
		}, 90_000);

		it("a session's open writes an image back in the session's turn", async () => {
			// If this regresses, an open writes the images the table lacks back in the turn of no session's, beside the
			// session's own image writes.
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db, RESUMED);
			const image = localImage(`resumed ${adapter}`);
			const watched = await watchedStore(db, `resumed ${adapter}`);
			const { store } = watched;
			await store.writeText(file, transcript(RESUMED, "before") + imageTurnLine("image1", image.ref));
			await store.drain();
			expect(await store.blobTier.sizes([image.hash])).toEqual(new Map());
			holdImageOf(watched, file);
			await watched.gate.paused();
			const opening = SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true }).then(
				manager => manager,
				(err: unknown) => err,
			);
			let writeBack: string | undefined;
			let overlap: boolean | undefined;
			try {
				writeBack = await handedWith(watched, image.hash, "the open's write-back of the session's image");
				overlap = await insertStarts(watched, image.hash);
			} finally {
				watched.gate.open();
			}
			const manager = await opening;
			if (!(manager instanceof SessionManager)) throw manager;
			await manager.close();
			await store.drain();
			expect({ writeBack, overlap }).toEqual({ writeBack: file, overlap: false });
			expect((await store.blobTier.sizes([image.hash])).has(image.hash)).toBe(true);
		});

		for (const underParent of [true, false]) {
			it(
				underParent
					? "a fork's load writes an image back in the turn of the lease that fences the fork's file"
					: "a fork's load writes an image back while an unrelated session's image is held",
				async () => {
					// If this regresses, a fork whose caller named its file writes the source's images back in the turn of
					// no session's: a fork under its parent's artifacts directory (a tan clone, a seance) starts an insert
					// while an insert under the parent's lease is held.
					await using db = await openLeaseDb(adapter, url ?? "");
					const dir = db.dir.path();
					const parentStem = path.join(dir, `${STAMP}_${PARENT}`);
					const sourcePath = path.join(dir, `${STAMP}_${SOURCE}.jsonl`);
					const forkPath = path.join(underParent ? parentStem : dir, `${STAMP}_${CHILD}.jsonl`);
					const image = localImage(`fork ${adapter} ${underParent}`);
					const watched = await watchedStore(db, `fork ${adapter} ${underParent}`);
					const { store } = watched;
					const header = { type: "session", version: 3, id: SOURCE, timestamp: TIMESTAMP, cwd: dir };
					await store.writeText(sourcePath, `${JSON.stringify(header)}\n${imageTurnLine("image1", image.ref)}`);
					await store.drain();
					expect(await store.blobTier.sizes([image.hash])).toEqual(new Map());
					holdImageOf(watched, `${parentStem}.jsonl`);
					await watched.gate.paused();
					const forking = SessionManager.forkFrom(sourcePath, dir, dir, store, {
						sessionFile: forkPath,
						copyArtifacts: false,
						suppressBreadcrumb: true,
						coldStore: false,
					}).then(
						manager => manager,
						(err: unknown) => err,
					);
					let writeBack: string | undefined;
					let overlap: boolean | undefined;
					try {
						writeBack = await handedWith(watched, image.hash, "the fork's write-back of the source's image");
						overlap = await insertStarts(watched, image.hash);
					} finally {
						watched.gate.open();
					}
					const fork = await forking;
					if (!(fork instanceof SessionManager)) throw fork;
					await fork.close();
					await store.drain();
					expect({ writeBack, overlap }).toEqual({ writeBack: forkPath, overlap: !underParent });
					expect((await db.row(forkPath))?.content).toContain(image.ref);
					expect((await store.blobTier.sizes([image.hash])).has(image.hash)).toBe(true);
				},
			);
		}

		it("a recovery writes the image of another writer's entries back in the turn of the session that takes them in", async () => {
			// If this regresses, a session whose write met another writer's append writes the images of the entries it
			// takes in back in the turn of no session's, beside the session's own image writes.
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db, ADOPTING);
			const image = localImage(`adopted ${adapter}`);
			const watched = await watchedStore(db, `adopted ${adapter}`);
			const { store } = watched;
			await store.writeText(file, transcript(ADOPTING, "before"));
			await store.drain();
			const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
			await manager.claimOpenedSession();
			manager.appendMessage(userTurn("mine before the change"));
			await manager.flush();
			// An older build, which claims nothing, appends a turn naming an image only this machine holds.
			await appendAsOlderBuild(db, file, imageTurnLine("older1", image.ref));
			expect(await store.blobTier.sizes([image.hash])).toEqual(new Map());
			holdImageOf(watched, file);
			await watched.gate.paused();
			// The append meets the changed file: the recovery takes the older build's turn in and writes its image back.
			manager.appendMessage(userTurn("mine after the change"));
			const flushed = manager.flush().then(
				() => "resolved",
				(err: unknown) => String(err),
			);
			let writeBack: string | undefined;
			let overlap: boolean | undefined;
			try {
				writeBack = await handedWith(watched, image.hash, "the recovery's write-back of the older build's image");
				overlap = await insertStarts(watched, image.hash);
			} finally {
				watched.gate.open();
			}
			expect(await flushed).toBe("resolved");
			expect({ writeBack, overlap }).toEqual({ writeBack: file, overlap: false });
			expect((await db.row(file))?.content).toContain(image.ref);
			expect((await store.blobTier.sizes([image.hash])).has(image.hash)).toBe(true);
			await manager.close();
		});

		it("a fork's reconcile writes the image of the entries it takes in back in the sibling's turn", async () => {
			// If this regresses, a session that left a contested journal for a sibling writes the images of the entries
			// its reconcile takes in from that journal back in the turn of no session's, beside the sibling's own image
			// writes.
			await using db = await openLeaseDb(adapter, url ?? "");
			const file = sessionFile(db, LEAVING);
			const image = localImage(`reconciled ${adapter}`);
			const watched = await watchedStore(db, `reconciled ${adapter}`);
			const { store } = watched;
			await store.writeText(file, transcript(LEAVING, "before"));
			await store.drain();
			const manager = await SessionManager.open(file, path.dirname(file), store, { suppressBreadcrumb: true });
			await manager.claimOpenedSession();
			let sibling: string | undefined;
			manager.onPersistenceNotice(notice => {
				if (notice.reason !== "contested" || sibling !== undefined) return;
				sibling = notice.to;
				// The sibling's first image write, held: its later image writes wait behind it.
				holdImageOf(watched, notice.to);
			});
			// The older build appends after each read of the file up to the move, so every publish is refused and the
			// recovery past the bound leaves the journal for a sibling. Right before the first read after the move (the
			// reconcile's), it appends a turn naming the image: only that read finds it.
			const storage: SessionStorage = store;
			const readChunks = storage.readChunks?.bind(storage);
			if (!readChunks) throw new Error("the storage has no chunked read");
			let reads = 0;
			let imageAppended = false;
			storage.readChunks = async function* (filePath: string, ...rest: unknown[]) {
				if (filePath !== file) {
					yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
					return;
				}
				const read = ++reads;
				if (sibling !== undefined && !imageAppended) {
					imageAppended = true;
					await appendAsOlderBuild(db, file, imageTurnLine("older-image", image.ref));
				}
				yield* Reflect.apply(readChunks, storage, [filePath, ...rest]);
				if (sibling === undefined && read <= 4) await appendAsOlderBuild(db, file, racingTurnLine(read));
			};
			await appendAsOlderBuild(db, file, racingTurnLine(0));
			manager.appendMessage(userTurn("mine after the race"));
			const flushed = manager.flush().then(
				() => "resolved",
				(err: unknown) => String(err),
			);
			let writeBack: string | undefined;
			let overlap: boolean | undefined;
			try {
				writeBack = await handedWith(watched, image.hash, "the reconcile's write-back of the older build's image");
				await watched.gate.paused();
				overlap = await insertStarts(watched, image.hash);
			} finally {
				watched.gate.open();
			}
			await flushed;
			manager.appendMessage(userTurn("mine once the race ended"));
			await manager.flush();
			expect({ moved: sibling !== undefined, writeBack, overlap }).toEqual({
				moved: true,
				writeBack: sibling,
				overlap: false,
			});
			expect((await db.row(sibling ?? ""))?.content).toContain(image.ref);
			expect((await store.blobTier.sizes([image.hash])).has(image.hash)).toBe(true);
			await manager.close();
		});
	});
}
