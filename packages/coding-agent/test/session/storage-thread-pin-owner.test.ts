/**
 * The pin API of a SQL store (`SessionStorage.comparesTags`: `readStoredRevision`, `pinRevision`, `unpinRevision`,
 * `holdsPin`, `dropRecoveredRefusal`, and the `pinOwner` of a write's options) through a storage thread client
 * (`session/remote-session-storage.ts`), against the direct store it fronts.
 *
 * A pin owner is the caller's own object (a `SessionManager`), which cannot cross the port: a client that sends it
 * fails the call with `RpcEncodeError`, and a client that drops it sends no pin, so a write the store must refuse
 * lands. Each row runs the same calls on the thread's client and on a direct store of the same database, one after
 * the other (one holder of the database at a time), and states what the direct store answers, so two blanks
 * cannot agree.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { RemoteSessionStorage } from "@oh-my-pi/pi-coding-agent/session/remote-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { StorageThreadHost } from "@oh-my-pi/pi-coding-agent/session/storage-thread-host";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { cliDatabase, ROW_LEASE_BACKENDS } from "./sql-session-lease-fixture";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const stop of cleanups.splice(0).reverse()) await stop();
});

const BODY = `${JSON.stringify({ type: "session", version: 3, id: "pin", cwd: "/pin" })}\n`;
const OTHER = `${BODY}${JSON.stringify({ type: "custom", id: "b", parentId: null, customType: "other" })}\n`;
const OWN = `${BODY}${JSON.stringify({ type: "custom", id: "c", parentId: null, customType: "own" })}\n`;
const LINE = `${JSON.stringify({ type: "custom", id: "d", parentId: null, customType: "append" })}\n`;
const TITLE: SessionTitleUpdate = { title: "pinned", source: "user", updatedAt: "2026-12-31T00:00:00.000Z" };

/**
 * A pin owner as a session's manager is one: an instance of a class, which no port can copy. A plain record would
 * cross as a new copy at each call, so it could not show a client that sends the owner itself.
 */
class Owner {
	constructor(readonly name: string) {}
}

/** How a call ended: `written`, or the refusal's class and whether the store refused it for a pin. */
function outcome(err: unknown): unknown {
	if (err instanceof SessionWriteConflictError) return { refused: err.name, pinned: err.pinned };
	return { failed: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
}

async function settle(work: () => Promise<unknown>): Promise<unknown> {
	try {
		await work();
		return "written";
	} catch (err) {
		return outcome(err);
	}
}

/** `store`'s revision of `path`, pinned for `owner`; the size it read, or why there is none. */
async function pinRead(store: SessionStorage, path: string, owner: object): Promise<unknown> {
	const read = await store.readStoredRevision?.(path);
	if (read === undefined) return "no readStoredRevision";
	if (read === "absent") return "absent";
	store.pinRevision?.(path, read, owner);
	return read.size;
}

/** One append of a writer `owner` opens on `path`: its refusal, as the writer's call or its `onError` gave it. */
async function ownerAppend(
	store: SessionStorage,
	path: string,
	owner: object,
): Promise<{ result: unknown; refusal: unknown }> {
	const reported: Error[] = [];
	let writer: ReturnType<SessionStorage["openWriter"]>;
	try {
		writer = store.openWriter(path, { flags: "a", pinOwner: owner, onError: err => reported.push(err) });
	} catch (err) {
		return { result: outcome(err), refusal: err };
	}
	let refusal: unknown;
	const appended = await writer.append(LINE).then(
		() => "written",
		(err: unknown) => {
			refusal = err;
			return outcome(err);
		},
	);
	const flushed = await writer.flush().then(
		() => "written",
		(err: unknown) => {
			refusal ??= err;
			return outcome(err);
		},
	);
	await writer.close().catch(() => undefined);
	refusal ??= reported[0];
	return { result: { appended, flushed }, refusal };
}

/** Every write that takes a `pinOwner`, made with an owner that holds no pin: each lands. */
async function ownerCrossing(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const owner = new Owner("no pin");
	const file = (name: string): string => `${dir}/${name}.jsonl`;
	store.ensureDirSync(dir);
	for (const name of ["atomic", "lines", "title", "rename", "renameNoReplace", "delete"]) {
		await store.writeText(file(name), BODY);
	}
	await store.drain();
	await store.refresh?.({ dirs: [dir] });
	const read: Record<string, unknown> = {
		writeTextAtomic: await settle(() => store.writeTextAtomic(file("atomic"), OWN, { pinOwner: owner })),
		writeLinesAtomic: await settle(async () =>
			store.writeLinesAtomic?.(file("lines"), [OWN.slice(0, -1)], { pinOwner: owner }),
		),
		openWriter: (await ownerAppend(store, file("writer"), owner)).result,
		updateSessionTitle: await settle(() => store.updateSessionTitle(file("title"), TITLE, { pinOwner: owner })),
		rename: await settle(() => store.rename(file("rename"), file("renamed"), { pinOwner: owner })),
		renameNoReplace: await settle(async () =>
			store.renameNoReplace?.(file("renameNoReplace"), file("renamedNoReplace"), { pinOwner: owner }),
		),
		deleteSessionWithArtifacts: await settle(() =>
			store.deleteSessionWithArtifacts(file("delete"), { pinOwner: owner }),
		),
	};
	await store.drain().catch(() => undefined);
	read.stored = {
		atomic: await store.readText(file("atomic")),
		writer: await store.readText(file("writer")),
		renamed: store.existsSync(file("renamed")),
		deleted: !store.existsSync(file("delete")),
	};
	return read;
}

/**
 * One owner's pin through each member: the read it pins, the writes of another owner (which send no pin) and of the
 * owner (which send it), the release, and the refusal the owner recovered from, which `drain` no longer reports.
 */
async function pinSurface(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const first = new Owner("first");
	const second = new Owner("second");
	const file = (name: string): string => `${dir}/${name}.jsonl`;
	store.ensureDirSync(dir);
	for (const name of ["pinned", "kept", "dropped"]) await store.writeText(file(name), BODY);
	await store.drain();
	await store.refresh?.({ dirs: [dir] });

	const read: Record<string, unknown> = {
		comparesTags: store.comparesTags === true,
		pinnedSize: await pinRead(store, file("pinned"), first),
	};
	read.held = { first: store.holdsPin?.(file("pinned"), first), second: store.holdsPin?.(file("pinned"), second) };
	read.otherWrite = await settle(() => store.writeTextAtomic(file("pinned"), OTHER, { pinOwner: second }));
	read.heldAfterOther = store.holdsPin?.(file("pinned"), first);
	// The owner's writes send its pin, which the other owner's write left behind: each is refused, and keeps it.
	read.ownAtomic = await settle(() => store.writeTextAtomic(file("pinned"), OWN, { pinOwner: first }));
	read.ownTitle = await settle(() => store.updateSessionTitle(file("pinned"), TITLE, { pinOwner: first }));
	read.ownRename = await settle(() => store.rename(file("pinned"), file("pinned-moved"), { pinOwner: first }));
	read.heldAfterRefusals = store.holdsPin?.(file("pinned"), first);
	store.unpinRevision?.(file("pinned"), first);
	read.heldAfterUnpin = store.holdsPin?.(file("pinned"), first);
	read.ownAfterUnpin = await settle(() => store.writeTextAtomic(file("pinned"), OWN, { pinOwner: first }));
	await store.drain(file("pinned")).catch(() => undefined);

	// Two refusals of the owner's appends: the store forgets the one the owner recovered from, and only that one.
	const pins = [await pinRead(store, file("kept"), first), await pinRead(store, file("dropped"), first)];
	for (const name of ["kept", "dropped"]) {
		await store.writeTextAtomic(file(name), OTHER, { pinOwner: second });
	}
	const kept = await ownerAppend(store, file("kept"), first);
	const dropped = await ownerAppend(store, file("dropped"), first);
	if (dropped.refusal instanceof SessionWriteConflictError) store.dropRecoveredRefusal?.(dropped.refusal);
	read.recovery = {
		pins,
		kept: kept.result,
		dropped: dropped.result,
		drainKept: await settle(() => store.drain(file("kept"))),
		drainDropped: await settle(() => store.drain(file("dropped"))),
	};
	read.stored = { pinned: await store.readText(file("pinned")), moved: store.existsSync(file("pinned-moved")) };
	return read;
}

/** Two owners of one path: each pin is its owner's alone. */
async function twoOwners(store: SessionStorage, dir: string): Promise<Record<string, unknown>> {
	const first = new Owner("first");
	const second = new Owner("second");
	const file = `${dir}/shared.jsonl`;
	store.ensureDirSync(dir);
	await store.writeText(file, BODY);
	await store.drain();
	await store.refresh?.({ dirs: [dir] });
	const read: Record<string, unknown> = { firstPin: await pinRead(store, file, first) };
	read.afterFirstPin = { first: store.holdsPin?.(file, first), second: store.holdsPin?.(file, second) };
	read.secondPin = await pinRead(store, file, second);
	read.afterSecondPin = { first: store.holdsPin?.(file, first), second: store.holdsPin?.(file, second) };
	// The first owner's write matches its pin and lands: its pin goes, the second's stays on the read it made.
	read.firstWrite = await settle(() => store.writeTextAtomic(file, OWN, { pinOwner: first }));
	read.afterFirstWrite = { first: store.holdsPin?.(file, first), second: store.holdsPin?.(file, second) };
	read.secondWrite = await settle(() => store.writeTextAtomic(file, OTHER, { pinOwner: second }));
	read.stored = await store.readText(file);
	return read;
}

async function viaThread<T>(dsn: string, probe: (store: SessionStorage, host: StorageThreadHost) => Promise<T>) {
	const host = await StorageThreadHost.start({
		dsn,
		poolMax: 2,
		idleTimeoutSeconds: 20,
		createTable: true,
		source: "OMP_SESSION_SQL_DSN_FILE",
		dsnFile: "(test)",
		openOnFirstUse: false,
	});
	try {
		return await probe(host.main, host);
	} finally {
		await host.shutdown();
	}
}

async function directly<T>(dsn: string, probe: (store: SessionStorage) => Promise<T>): Promise<T> {
	const client = new SQL(dsn, { max: 2 });
	try {
		const store = await SqlSessionStorage.create({ client, claims: true, createTable: true });
		const read = await probe(store);
		await store.releaseHeldClaims?.();
		return read;
	} finally {
		await client.end();
	}
}

const PINNED = { refused: "SessionWriteConflictError", pinned: true };

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a pin owner through a storage thread client on ${adapter}`, () => {
		it("crosses the thread in every write that names it, and a session writes its transcript", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-pin-");
			cleanups.push(() => dir.remove());
			const transcript = async (storage: SessionStorage, project: string): Promise<string[]> => {
				const manager = SessionManager.create(dir.join(project), dir.join(`${project}-sessions`), storage);
				manager.appendMessage({ role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 });
				manager.appendMessage(createAssistantMessage("two"));
				await manager.flush();
				const text = await storage.readText(String(manager.getSessionFile()));
				await manager.close();
				return text
					.split("\n")
					.filter(line => line.length > 0)
					.map(line => String((JSON.parse(line) as { type?: unknown }).type));
			};

			const fromThread = await viaThread(db.dsn, async store => ({
				calls: await ownerCrossing(store, dir.join("thread")),
				transcript: await transcript(store, "thread-project"),
			}));
			const fromDirect = await directly(db.dsn, async store => ({
				calls: await ownerCrossing(store, dir.join("direct")),
				transcript: await transcript(store, "direct-project"),
			}));

			expect(fromDirect).toEqual({
				calls: {
					writeTextAtomic: "written",
					writeLinesAtomic: "written",
					openWriter: { appended: "written", flushed: "written" },
					updateSessionTitle: "written",
					rename: "written",
					renameNoReplace: "written",
					deleteSessionWithArtifacts: "written",
					stored: { atomic: OWN, writer: LINE, renamed: true, deleted: true },
				},
				transcript: ["title", "session", "message", "message"],
			});
			expect(fromThread).toEqual(fromDirect);
		}, 180_000);

		it("answers pin, unpin, holdsPin, readStoredRevision and dropRecoveredRefusal as the direct store does", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-pin-");
			cleanups.push(() => dir.remove());

			const fromThread = await viaThread(db.dsn, store => pinSurface(store, dir.join("thread")));
			const fromDirect = await directly(db.dsn, store => pinSurface(store, dir.join("direct")));

			const size = Buffer.byteLength(BODY);
			expect(fromDirect).toEqual({
				comparesTags: true,
				pinnedSize: size,
				held: { first: true, second: false },
				otherWrite: "written",
				heldAfterOther: true,
				ownAtomic: PINNED,
				ownTitle: PINNED,
				ownRename: PINNED,
				heldAfterRefusals: true,
				heldAfterUnpin: false,
				ownAfterUnpin: "written",
				recovery: {
					pins: [size, size],
					kept: { appended: PINNED, flushed: PINNED },
					dropped: { appended: PINNED, flushed: PINNED },
					drainKept: PINNED,
					drainDropped: "written",
				},
				stored: { pinned: OWN, moved: false },
			});
			expect(fromThread).toEqual(fromDirect);
		}, 180_000);

		it("keeps two owners' pins apart, and one client's owner apart from another client's", async () => {
			await using db = await cliDatabase(adapter, url ?? "");
			const dir = TempDir.createSync("@omp-thread-pin-");
			cleanups.push(() => dir.remove());

			let otherClient: unknown;
			const fromThread = await viaThread(db.dsn, async (store, host) => {
				// Each client numbers its owners from 1: the worker's first owner and main's first owner have one number,
				// and only the worker's holds a pin.
				const { ends } = host.clientEnds("w-pin");
				const worker = new RemoteSessionStorage(ends, host.capabilities, { onSyncFailure: err => err });
				const file = `${dir.join("thread")}/worker.jsonl`;
				worker.ensureDirSync(dir.join("thread"));
				await worker.writeText(file, BODY);
				await worker.drain();
				await worker.refresh?.({ dirs: [dir.join("thread")] });
				const workerOwner = new Owner("worker");
				const mainOwner = new Owner("main");
				const pinned = await pinRead(worker, file, workerOwner);
				const main = store.holdsPin?.(file, mainOwner);
				store.unpinRevision?.(file, mainOwner);
				otherClient = {
					pinned,
					worker: worker.holdsPin?.(file, workerOwner),
					main,
					workerAfterMainUnpin: worker.holdsPin?.(file, workerOwner),
				};
				host.clientClosed("w-pin");
				worker.close("the row ended");
				ends.framePort.close();
				ends.replyPort.close();
				return twoOwners(store, dir.join("thread"));
			});
			const fromDirect = await directly(db.dsn, store => twoOwners(store, dir.join("direct")));

			const size = Buffer.byteLength(BODY);
			expect(fromDirect).toEqual({
				firstPin: size,
				afterFirstPin: { first: true, second: false },
				secondPin: size,
				afterSecondPin: { first: true, second: true },
				firstWrite: "written",
				afterFirstWrite: { first: false, second: true },
				secondWrite: PINNED,
				stored: OWN,
			});
			expect(fromThread).toEqual(fromDirect);
			expect(otherClient).toEqual({ pinned: size, worker: true, main: false, workerAfterMainUnpin: true });
		}, 180_000);
	});
}
