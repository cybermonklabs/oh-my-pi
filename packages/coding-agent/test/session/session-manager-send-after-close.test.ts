/**
 * A session whose write the store refused waits for another session's write to land, which chooses it for one
 * more send. A plain `close()` does not seal the manager, so the close keeps every send off the session's file once
 * it has landed: it waits for a send already chosen, and no landed write chooses the session while the close runs.
 * A close that fails holds the transcript for such a send, also when the close's teardown throws.
 */
import { describe, expect, it } from "bun:test";
import type { CustomEntry, WritableEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	type SessionStorageWriteOptions,
	type WriteTextAtomicOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { assistant, fsError, heldIds, nextTurn, storedIds } from "../helpers/refusing-session-stores";

/**
 * A memory store (a queue of its own) that records the path of every atomic write, refuses the next `refuseAtomic`
 * of them as a full disk does, and parks the next drain once `parkNextDrain` is set, until {@link releaseDrain}, and
 * the next atomic write to `parkAtomicAt` before it publishes, until {@link releaseAtomic}.
 */
class GatedStorage extends MemorySessionStorage {
	refuseAtomic = 0;
	parkNextDrain = false;
	parkAtomicAt: string | undefined;
	readonly atomicWrites: string[] = [];
	readonly drainParked = Promise.withResolvers<void>();
	readonly #drainRelease = Promise.withResolvers<void>();
	readonly #atomicRelease = Promise.withResolvers<void>();

	releaseDrain(): void {
		this.#drainRelease.resolve();
	}

	releaseAtomic(): void {
		this.#atomicRelease.resolve();
	}

	override async writeTextAtomic(path: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		this.atomicWrites.push(path);
		if (this.refuseAtomic > 0) {
			this.refuseAtomic--;
			throw fsError("ENOSPC", "ENOSPC: no space left on device, write");
		}
		if (this.parkAtomicAt === path) {
			this.parkAtomicAt = undefined;
			await this.#atomicRelease.promise;
		}
		await super.writeTextAtomic(path, content, options);
	}

	override async drain(): Promise<void> {
		if (this.parkNextDrain) {
			this.parkNextDrain = false;
			this.drainParked.resolve();
			await this.#drainRelease.promise;
		}
		await super.drain();
	}
}

/** A session on `storage` with two stored entries, whose content-only rewrite of the second the store refused. */
async function refusedRewrite(storage: GatedStorage): Promise<{ child: SessionManager; file: string }> {
	const child = SessionManager.create("/cwd", "/sessions/child", storage);
	child.appendMessage(assistant("Child: first answer"));
	const target = child.appendCustomEntry("edit-target", { text: "stored" });
	await child.flush();
	const entry = child.getEntries().find(candidate => candidate.id === target);
	if (entry?.type !== "custom") throw new Error("Expected the custom entry");
	(entry as WritableEntry<CustomEntry>).data = { text: "edited" };
	storage.refuseAtomic = 1;
	// Refused for an outage: every entry is stored, and the session waits in the store's queue.
	await expect(child.rewriteEntries()).rejects.toMatchObject({ code: "ENOSPC" });
	return { child, file: child.getSessionFile() as string };
}

/** Memory storage does no I/O, so whatever a step starts reaches its next wait within these turns. */
async function settleTurns(): Promise<void> {
	for (let turn = 0; turn < 3; turn++) await nextTurn();
}

describe("a send of a closing session", () => {
	// If this regresses, a send chosen while the session was open rewrites its file after the close has landed.
	it("lands before the close when the store chose it before the close began", async () => {
		const storage = new GatedStorage();
		const { child, file } = await refusedRewrite(storage);

		// A repair holds the session's persistence lock, parked at its drain; its publish is refused, so the
		// failure stays latched for the send.
		storage.parkNextDrain = true;
		storage.refuseAtomic = 1;
		const repair = child.recoverPersistenceFromCurrentState();
		await storage.drainParked.promise;

		// Another session's write lands and chooses the child's send, which waits for the lock.
		const parent = SessionManager.create("/cwd", "/sessions/parent", storage);
		parent.appendMessage(assistant("the parent's write lands"));
		await settleTurns();

		let landed = false;
		const closing = child.close().then(() => {
			landed = true;
		});
		await settleTurns();
		const landedWhileSendWaits = landed;

		storage.releaseDrain();
		await repair.catch(() => undefined);
		await closing;
		const closed = storage.readTextSync(file);
		await settleTurns();

		// The send makes only the write the session's next append would. No entry is missing, so it writes nothing,
		// and the refused content-only rewrite waits for the next full rewrite, its failure latched.
		expect({
			landedWhileSendWaits,
			stored: storage.readTextSync(file),
			editedBeforeClose: closed.includes('"edited"'),
			latched: child.hasPersistenceFailure(),
		}).toEqual({ landedWhileSendWaits: false, stored: closed, editedBeforeClose: false, latched: true });
		await parent.close();
	});

	// If this regresses, a write that lands during the close starts a send that publishes after the close.
	it("is not chosen by a write that lands while the close runs", async () => {
		const storage = new GatedStorage();
		const { child, file } = await refusedRewrite(storage);

		storage.parkNextDrain = true;
		const closing = child.close();
		await storage.drainParked.promise;
		const writesBeforeLanding = storage.atomicWrites.length;

		// Another session's write lands while the close waits at its drain. A send it chose would park right
		// before storage publishes, past the close.
		storage.parkAtomicAt = file;
		const parent = SessionManager.create("/cwd", "/sessions/parent", storage);
		parent.appendMessage(assistant("the parent's write lands"));
		await settleTurns();

		storage.releaseDrain();
		await closing;
		const closed = storage.readTextSync(file);
		storage.releaseAtomic();
		await settleTurns();

		expect({
			sends: storage.atomicWrites.slice(writesBeforeLanding).filter(path => path === file).length,
			stored: storage.readTextSync(file),
			editedBeforeClose: closed.includes('"edited"'),
			latched: child.hasPersistenceFailure(),
		}).toEqual({ sends: 0, stored: closed, editedBeforeClose: false, latched: true });
		await parent.close();
	});
});

/**
 * A memory store (a queue of its own) that claims sessions and refuses every write while `full` is set, as a full
 * disk does. It counts claim releases; once `releaseError` is set, the next claim release throws it. While
 * `drainFails` answers true, every drain throws `drainError` instead of returning a promise.
 */
class ClaimingFullStorage extends MemorySessionStorage {
	full = false;
	releases = 0;
	releaseError: Error | undefined;
	drainError = new Error("the drain failed");
	drainFails: () => boolean = () => false;

	claimSession(): () => void {
		return () => {
			this.releases++;
			const releaseError = this.releaseError;
			this.releaseError = undefined;
			if (releaseError) throw releaseError;
		};
	}

	override appendSync(path: string, chunk: string): void {
		if (this.full) throw fsError("ENOSPC", "ENOSPC: no space left on device, write");
		super.appendSync(path, chunk);
	}

	override writeTextSync(path: string, content: string, options?: SessionStorageWriteOptions): void {
		if (this.full) throw fsError("ENOSPC", "ENOSPC: no space left on device, write");
		super.writeTextSync(path, content, options);
	}

	override drain(): Promise<void> {
		if (this.drainFails()) throw this.drainError;
		return super.drain();
	}
}

/** A session on `storage` whose second answer the store refused, and still refuses: its close fails and holds. */
async function refusedAnswer(storage: ClaimingFullStorage): Promise<{ child: SessionManager; file: string }> {
	const child = SessionManager.create("/cwd", "/sessions/child", storage);
	child.appendMessage(assistant("Child: first answer"));
	await child.flush();
	storage.full = true;
	child.appendMessage(assistant("Child: refused answer"));
	return { child, file: child.getSessionFile() as string };
}

/** The store accepts writes again, and another session's write lands; its close waits for the sends it starts. */
async function landAnotherSession(storage: ClaimingFullStorage): Promise<void> {
	storage.full = false;
	const parent = SessionManager.create("/cwd", "/sessions/parent", storage);
	parent.appendMessage(assistant("the parent's write lands"));
	await parent.close();
}

describe("a close that holds the transcript while its teardown throws", () => {
	// If this regresses, a storage whose claim release throws stops the held send or leaves the hold, so the
	// transcript a refused close kept never reaches the store. A refused close keeps the session's claim while it
	// holds the transcript, so the release runs once the held send has landed, not in the close.
	it("still sends the held transcript, and ends the hold, when the storage's claim release throws", async () => {
		const storage = new ClaimingFullStorage();
		const { child, file } = await refusedAnswer(storage);
		const held = heldIds(child);
		storage.releaseError = new Error("the claim release failed");
		await expect(child.close()).rejects.toMatchObject({ code: "ENOSPC" });
		expect({ holds: child.holdsTranscript(), releases: storage.releases }).toEqual({ holds: true, releases: 0 });

		await landAnotherSession(storage);

		expect({ stored: storedIds(storage.readTextSync(file)), holds: child.holdsTranscript() }).toEqual({
			stored: held,
			holds: false,
		});
	});

	// If this regresses, a storage whose drain throws instead of rejecting leaves the manager counted as closing for
	// good: no landed write or close sends its held transcript again.
	it("still lets a later landed write send it when the storage's drain throws synchronously", async () => {
		const storage = new ClaimingFullStorage();
		const { child, file } = await refusedAnswer(storage);
		const held = heldIds(child);
		// The close's first drain once it holds the transcript is its teardown's, after the claims.
		storage.drainFails = () => child.holdsTranscript();
		await expect(child.close()).rejects.toBe(storage.drainError);
		storage.drainFails = () => false;
		expect(child.holdsTranscript()).toBe(true);

		await landAnotherSession(storage);

		expect(storedIds(storage.readTextSync(file))).toEqual(held);
	});
});
