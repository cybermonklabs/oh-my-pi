/**
 * `publishAbsent` with `bind: "owner"` (D.4, N1): a reservation binds one family, so binding owner for a session
 * this process already binds at another name refuses `occupied` before any write, and no second name exists.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendOwned,
	bindWriter,
	isRefusal,
	type NsRefusal,
	proofOfBytes,
	type PublishReceipt,
	publishAbsent,
	releaseStage,
	releaseWriter,
	resolveBinding,
	tryWithGates,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
	mutableFamily,
	publishJournal,
	reserved,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

describe("journal-ns publishAbsent bind owner", () => {
	let scratch: TmpDomain;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	async function bound(file: string, sessionId: string): Promise<WriterBinding> {
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const writer = ok(await bindWriter({ path: file, sessionId, reservation, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	function publishOwner(file: string, sessionId: string) {
		const family = mutableFamily(file);
		const reservation = reserved(sessionId);
		cleanups.push(() => reservation.release());
		const sealed = sealedStage(family, sessionHeader(sessionId));
		cleanups.push(() => releaseStage(sealed));
		return tryWithGates([family], gates =>
			publishAbsent(gates, family, sealed, {
				kind: "journal",
				sessionId,
				reservation,
				reason: "create",
				bind: "owner",
			}),
		);
	}

	it("bind owner for a session this process already binds at another name refuses occupied and publishes nothing", async () => {
		const sessionId = randomUUID();
		const a = path.join(scratch.dir, "a.jsonl");
		publishJournal(a, sessionId, sessionHeader(sessionId) + message(1));
		await bound(a, sessionId);
		const b = path.join(scratch.dir, "b.jsonl");
		const result = publishOwner(b, sessionId);
		if (!isRefusal(result) && result.writer) cleanups.push(() => releaseWriter(result.writer!));
		expect(result).toMatchObject({ kind: "occupied" });
		expect(fs.existsSync(b)).toBe(false);
	});

	it("bind owner for a session bound nowhere publishes and returns a writable writer", () => {
		const sessionId = randomUUID();
		const b = path.join(scratch.dir, "b.jsonl");
		const receipt = ok(publishOwner(b, sessionId));
		expect(receipt.writer?.state).toBe("writable");
		releaseWriter(receipt.writer!);
	});

	it("a stop right after the bind-owner publication (before settlement) resumes at the published journal", async () => {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, "stopped.jsonl");
		const child = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(file)}, "mutate");
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const stage = ns.createStage(fam);
const header = Buffer.from(${JSON.stringify(sessionHeader(sessionId))});
fs.writeSync(stage.fd, header, 0, header.length, 0);
const sealed = ns.sealStageSync(stage);
nsHooks.__setJournalNsHooksForTests({ afterRename: () => { say("published"); holdUntilFile(${JSON.stringify(never)}); } });
ns.tryWithGates([fam], gates => ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(sessionId)}, reservation, reason: "create", bind: "owner" }));`);
		expect(await child.next()).toBe("published");
		await child.kill();
		expect(fs.readFileSync(file, "utf8")).toBe(sessionHeader(sessionId));
		expect(await resolveBinding(mutableFamily(file))).toMatchObject({
			kind: "active",
			receipt: { version: proofOfBytes(Buffer.from(sessionHeader(sessionId))) },
		});
		// The stopped publisher's lease died with it: this process binds and appends.
		const writer = await bound(file, sessionId);
		ok(appendOwned(writer, Buffer.from(message(1))));
		expect(fs.readFileSync(file, "utf8")).toBe(sessionHeader(sessionId) + message(1));
	});

	it("an owner publication that settled but cannot bind names the bind's error and keeps the name", () => {
		const sessionId = randomUUID();
		const b = path.join(scratch.dir, "unbound.jsonl");
		let published = false;
		__setJournalNsHooksForTests({
			afterRename: () => {
				published = true;
			},
		});
		// After the kernel publication, the binding's first open of the name (its pin) fails.
		const realOpen = fs.openSync.bind(fs);
		let faults = 0;
		const open = spyOn(fs, "openSync").mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
			if (published && faults === 0 && path.resolve(target.toString()) === path.resolve(b)) {
				faults++;
				throw Object.assign(new Error("the fixture's open failed"), { code: "EIO" });
			}
			return Reflect.apply(realOpen, fs, [target, ...rest]);
		}) as typeof fs.openSync);
		let result: PublishReceipt | NsRefusal;
		try {
			result = publishOwner(b, sessionId);
		} finally {
			open.mockRestore();
		}
		if (!isRefusal(result) && result.writer) cleanups.push(() => releaseWriter(result.writer!));
		expect({
			faults,
			kind: isRefusal(result) ? result.kind : "receipt",
			reason: isRefusal(result) && "reason" in result ? result.reason : undefined,
			name: fs.existsSync(b),
		}).toEqual({
			faults: 1,
			kind: "needs-recovery",
			reason: expect.stringMatching(
				/^the journal was published but not bound \(io at .*unbound\.jsonl: EIO the fixture's open failed\)$/,
			),
			name: true,
		});
	});
});
