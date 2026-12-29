/**
 * A staged transcript copy, and a transcript move, publish onto a free
 * destination only. A storage with a refusing rename (`renameNoReplace`) and
 * file storage, which links, say so themselves. Any other storage is held to
 * one step: it checks the destination and renames in one turn, which is one
 * step only while its rename moves within the call that made it. These cells
 * hold such a rename open, let a write land at the destination while it runs,
 * and then resume it: the copy keeps that write, and neither the copy nor the
 * move ever reports success over bytes it replaced.
 */
import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	copyTranscript,
	copyTranscriptTree,
	moveTranscriptTree,
} from "@oh-my-pi/pi-coding-agent/session/session-transcript-tree";
import { line, TIMESTAMP } from "./chunked-read-race";

const SOURCE = "/sessions/p/other.jsonl";
const FROM_DIR = "/sessions/p/owner";
const TO_DIR = "/sessions/q/owner";
const SOURCE_CHILD = `${FROM_DIR}/child.jsonl`;
const CHILD = `${TO_DIR}/child.jsonl`;
const SECOND_CHILD = `${TO_DIR}/second.jsonl`;

/** A transcript whose body names who wrote it, so a replaced destination is visible in its bytes. */
function transcript(id: string, body: string): string {
	return (
		line({ type: "session", version: 3, id, timestamp: TIMESTAMP, cwd: "/project" }) +
		line({ type: "custom", id: "c1", parentId: null, timestamp: TIMESTAMP, customType: "body", data: body })
	);
}

const SOURCE_BODY = transcript("01a1f000-0000-7000-8000-0000000000c2", "the copied source transcript");
const DESTINATION_BODY = transcript("01a1f000-0000-7000-8000-0000000000c1", "the destination write");

/**
 * In-memory storage whose rename does not move within its call: it holds every
 * rename onto `held` open until {@link HeldRenameStore.release}, as a store
 * that moves on a connection of its own does.
 */
class HeldRenameStore extends MemorySessionStorage {
	readonly entered = Promise.withResolvers<void>();
	readonly resumed = Promise.withResolvers<void>();
	readonly held: string;

	constructor(held: string) {
		super();
		this.held = held;
	}

	override async rename(from: string, to: string): Promise<void> {
		if (to === this.held) {
			this.entered.resolve();
			await this.resumed.promise;
		}
		await super.rename(from, to);
	}

	release(): void {
		this.resumed.resolve();
	}
}

/** The same held rename, under a storage that refuses a taken destination itself. */
class RefusingRenameStore extends HeldRenameStore {
	renames = 0;

	override async rename(from: string, to: string): Promise<void> {
		this.renames++;
		await super.rename(from, to);
	}

	async renameNoReplace(from: string, to: string): Promise<void> {
		if (to === this.held) {
			this.entered.resolve();
			await this.resumed.promise;
		}
		if (this.existsSync(to)) throw Object.assign(new Error(`EEXIST: ${to} is taken`), { code: "EEXIST" });
		await MemorySessionStorage.prototype.rename.call(this, from, to);
	}
}

function settled<T>(work: Promise<T>): Promise<T | NodeJS.ErrnoException> {
	return work.then(
		value => value,
		(err: NodeJS.ErrnoException) => err,
	);
}

it("keeps a destination write a store accepted while its rename was in flight, and drops the copy", async () => {
	const storage = new HeldRenameStore(CHILD);
	storage.writeTextSync(SOURCE, SOURCE_BODY);

	const copying = settled(copyTranscript(storage, SOURCE, CHILD));
	await storage.entered.promise;
	// Accepted at the destination while the move runs: the bytes this publish must not replace.
	storage.writeTextSync(CHILD, DESTINATION_BODY);
	storage.release();
	const outcome = await copying;

	expect(storage.readTextSync(CHILD)).toContain("the destination write");
	expect(outcome).toMatchObject({ code: "EEXIST" });
	expect(String(outcome)).toContain(CHILD);
});

it("drops that copy from a tree copy, leaving the destination write and the other children", async () => {
	const storage = new HeldRenameStore(CHILD);
	storage.writeTextSync(SOURCE_CHILD, SOURCE_BODY);
	storage.writeTextSync(`${FROM_DIR}/second.jsonl`, SOURCE_BODY);

	const copying = settled(copyTranscriptTree(storage, FROM_DIR, TO_DIR));
	await storage.entered.promise;
	storage.writeTextSync(CHILD, DESTINATION_BODY);
	storage.release();
	const copied = await copying;

	expect(storage.readTextSync(CHILD)).toContain("the destination write");
	expect(storage.existsSync(SECOND_CHILD)).toBe(true);
	expect(copied).toEqual([{ from: `${FROM_DIR}/second.jsonl`, to: SECOND_CHILD }]);
});

it("withdraws the staged copy and names renameNoReplace when nothing took the destination", async () => {
	const storage = new HeldRenameStore(CHILD);
	storage.writeTextSync(SOURCE, SOURCE_BODY);

	const copying = settled(copyTranscript(storage, SOURCE, CHILD));
	await storage.entered.promise;
	storage.release();
	const outcome = await copying;

	expect(String(outcome)).toContain("renameNoReplace");
	expect(String(outcome)).toContain(CHILD);
	// Nothing published, nothing staged, and the source untouched.
	expect(storage.listAllSync().sort()).toEqual([SOURCE]);
});

it("publishes through a storage's own refusing rename, which keeps the destination write itself", async () => {
	const storage = new RefusingRenameStore(CHILD);
	storage.writeTextSync(SOURCE, SOURCE_BODY);

	const copying = settled(copyTranscript(storage, SOURCE, CHILD));
	await storage.entered.promise;
	storage.writeTextSync(CHILD, DESTINATION_BODY);
	storage.release();
	const outcome = await copying;

	expect(storage.readTextSync(CHILD)).toContain("the destination write");
	expect(outcome).toMatchObject({ code: "EEXIST" });
	// The publish went through `renameNoReplace` alone.
	expect(storage.renames).toBe(0);
});

it("copies a tree through a storage whose rename moves within its call, keeping a destination taken before it", async () => {
	const storage = new MemorySessionStorage();
	storage.writeTextSync(SOURCE_CHILD, SOURCE_BODY);
	storage.writeTextSync(`${FROM_DIR}/second.jsonl`, SOURCE_BODY);
	storage.writeTextSync(CHILD, DESTINATION_BODY);

	const copied = await copyTranscriptTree(storage, FROM_DIR, TO_DIR);

	expect(copied).toEqual([{ from: `${FROM_DIR}/second.jsonl`, to: SECOND_CHILD }]);
	expect(storage.readTextSync(CHILD)).toContain("the destination write");
	expect(storage.readTextSync(SECOND_CHILD)).toContain("the copied source transcript");
});

it("reports a move whose rename was in flight instead of replacing the destination silently", async () => {
	const storage = new HeldRenameStore(CHILD);
	storage.writeTextSync(SOURCE_CHILD, SOURCE_BODY);

	const moving = settled(moveTranscriptTree(storage, FROM_DIR, TO_DIR));
	await storage.entered.promise;
	storage.writeTextSync(CHILD, DESTINATION_BODY);
	storage.release();
	const outcome = await moving;

	expect(String(outcome)).toContain("renameNoReplace");
	expect(String(outcome)).toContain(CHILD);
});

it("keeps a transcript written at a move's destination after its look, under file storage", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-move-race-"));
	try {
		const fromDir = path.join(root, "p", "owner");
		const toDir = path.join(root, "q", "owner");
		fs.mkdirSync(fromDir, { recursive: true });
		fs.mkdirSync(toDir, { recursive: true });
		const source = path.join(fromDir, "child.jsonl");
		const destination = path.join(toDir, "child.jsonl");
		fs.writeFileSync(source, SOURCE_BODY);
		const storage = new FileSessionStorage();
		// Accepted after the move looked for a destination and before it moves: `rename(2)` would replace it.
		const look = spyOn(storage, "exists").mockImplementation(async (file: string) => {
			if (file === destination) fs.writeFileSync(destination, DESTINATION_BODY);
			return false;
		});

		const moved = await moveTranscriptTree(storage, fromDir, toDir);

		expect(fs.readFileSync(destination, "utf8")).toContain("the destination write");
		expect(fs.readFileSync(source, "utf8")).toContain("the copied source transcript");
		expect(moved).toEqual([]);
		look.mockRestore();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
