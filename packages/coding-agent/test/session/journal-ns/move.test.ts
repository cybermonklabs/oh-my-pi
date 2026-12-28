import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendOwned,
	bindWriter,
	isRefusal,
	type MoveHooks,
	type MoveSettlement,
	moveOwnedNoReplace,
	type NsRefusal,
	releaseWriter,
	resolveBinding,
	tryWithGates,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import {
	type DecisionBody,
	type DecisionRecord,
	readDecision,
	writeDecision,
} from "../../../src/session/journal-ns/decision-record";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import type { IdReservation } from "../../../src/session/journal-ns/reservation";
import {
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	reserved,
	runNsChildSync,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function bytes(text: string): Uint8Array {
	return Buffer.from(text);
}

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

function errno(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function inode(file: string): string {
	const found = defaultJournalNsNative.identity(file, false);
	if (!found) throw new Error(`${file} is absent`);
	return `${found.volume}:${found.fileId}`;
}

describe("journal-ns move", () => {
	let scratch: TmpDomain;
	let other: string;
	let never: string;
	const cleanups: (() => void)[] = [];

	beforeEach(() => {
		scratch = tmpDomain();
		other = scratch.domain("other").dir;
		never = path.join(scratch.root, "never");
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		scratch.remove();
	});

	function live(file: string) {
		const sessionId = randomUUID();
		const initial = sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, initial);
		return { sessionId, file, initial };
	}

	function reservation(sessionId: string): IdReservation {
		const held = reserved(sessionId);
		cleanups.push(() => held.release());
		return held;
	}

	async function bound(file: string, sessionId: string, held = reservation(sessionId)): Promise<WriterBinding> {
		const writer = ok(await bindWriter({ path: file, sessionId, reservation: held, mode: "owner" }));
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	function recordOf(file: string): DecisionRecord {
		return decisionRecordOf(path.dirname(file), path.basename(file)).record;
	}

	/** Replace `file`'s decision record body under its directory's gate (a state a stopped flow leaves). */
	function rewriteRecord(file: string, body: (record: DecisionRecord) => DecisionBody): void {
		const family = mutableFamily(file);
		ok(
			tryWithGates([family], gates => {
				const domain = domainUnderGate(gates, family);
				const slot = domain.slots.get(family.slotKey)!;
				const record = readDecision(domain, slot);
				if (isRefusal(record)) return record;
				return writeDecision(domain, slot, record, body(record), randomUUID());
			}),
		);
	}

	async function move(
		writer: WriterBinding,
		destination: string,
		held: IdReservation,
		hooks?: MoveHooks,
		drain: () => Promise<void> = async () => {},
	): Promise<MoveSettlement> {
		const settled = await moveOwnedNoReplace({ writer, destination, reservation: held, drainAtSource: drain, hooks });
		if (settled.binding !== "unresolved" && settled.binding !== writer) {
			const moved = settled.binding;
			cleanups.push(() => releaseWriter(moved));
		}
		return settled;
	}

	it("moves by an independent stage and never links the writable source", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const sourceInode = inode(file);
		const calls: string[] = [];
		__setJournalNsNativeForTests({
			renameNoReplace: (from, to) => {
				calls.push(`rename ${from} ${to}`);
				defaultJournalNsNative.renameNoReplace(from, to);
			},
			link: (from, to) => {
				calls.push(`link ${from} ${to}`);
				defaultJournalNsNative.link(from, to);
			},
		});
		const seenAtPublish: string[] = [];
		const settled = await move(writer, destination, held, {
			afterPublish: () => seenAtPublish.push(inode(file), inode(destination)),
		});
		expect(settled).toMatchObject({ disposition: "moved", retained: [] });
		// One publication, of the private stage: the writable source was never linked or renamed.
		expect(calls).toHaveLength(1);
		expect(calls[0]).toStartWith("rename ");
		expect(calls[0]).toContain(".omp-ns");
		expect(calls[0]).toEndWith(` ${destination}`);
		expect(calls.join("\n")).not.toContain(file);
		expect(seenAtPublish[0]).toBe(sourceInode);
		expect(seenAtPublish[1]).not.toBe(sourceInode);
		expect(fs.readFileSync(destination, "utf8")).toBe(initial);
		expect(fs.statSync(destination).nlink).toBe(1);
		// The source is retired by W2; the destination is the active binding and the old one gains nothing.
		expect(fs.existsSync(file)).toBe(false);
		expect(recordOf(file)).toMatchObject({ disposition: "retired", retired: { reason: "move-cleanup" } });
		expect(recordOf(destination)).toMatchObject({
			disposition: "active",
			move: { operationId: settled.moveId, phase: "destination-active" },
		});
		const moved = settled.binding as WriterBinding;
		expect(appendOwned(writer, bytes(message(2)))).toMatchObject({ kind: "changed" });
		ok(appendOwned(moved, bytes(message(3))));
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(3));
	});

	it("an occupied destination refuses and the source stays writable", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const occupied = path.join(other, "taken.jsonl");
		fs.writeFileSync(occupied, "foreign\n");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		let drained = 0;
		const first = await move(writer, occupied, held, undefined, async () => {
			drained++;
		});
		expect(first).toMatchObject({ disposition: "refused", binding: writer });
		expect(first.diagnostics.join("\n")).toContain("occupied");
		// Refused before anything was recorded or drained.
		expect(drained).toBe(0);
		expect(recordOf(file).move).toBeUndefined();
		// A name that appears after staging is refused by the kernel's no-replace publication.
		const late = path.join(other, "late.jsonl");
		const second = await move(writer, late, held, { afterStage: () => fs.writeFileSync(late, "late\n") });
		expect(second).toMatchObject({ disposition: "refused", binding: writer });
		expect(fs.readFileSync(occupied, "utf8")).toBe("foreign\n");
		expect(fs.readFileSync(late, "utf8")).toBe("late\n");
		expect(recordOf(late).move).toBeUndefined();
		expect(recordOf(file).move).toBeUndefined();
		ok(appendOwned(writer, bytes(message(2))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
	});

	it("stage-link cleanup refused after publication returns published-read-only with the source binding", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		__setJournalNsNativeForTests({
			renameNoReplace: () => {
				throw errno("ENOTSUP");
			},
		});
		__setJournalNsHooksForTests({
			stageLinkUnlink: () => {
				throw errno("EPERM");
			},
		});
		const settled = await move(writer, destination, held);
		expect(settled).toMatchObject({ disposition: "published-read-only", binding: writer, retained: [destination] });
		expect(settled.destinationReceipt?.path).toBe(destination);
		expect(fs.statSync(destination).nlink).toBe(2);
		expect(fs.readFileSync(destination, "utf8")).toBe(initial);
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		expect(await resolveBinding(mutableFamily(destination))).toMatchObject({
			kind: "read-only",
			why: "published-read-only",
		});
		expect(recordOf(destination).move).toMatchObject({ operationId: settled.moveId, phase: "source-active" });
		expect(recordOf(file).move).toMatchObject({ operationId: settled.moveId, phase: "source-active" });
		ok(appendOwned(writer, bytes(message(2))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2));
		expect(await bindWriter({ path: destination, sessionId, reservation: held, mode: "owner" })).toMatchObject({
			kind: "changed",
		});
	});

	it("a denied source unlink returns moved-source-retained with the destination binding", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		__setJournalNsHooksForTests({
			retireUnlink: target => {
				if (target === file) throw errno("EPERM");
			},
		});
		const settled = await move(writer, destination, held);
		expect(settled).toMatchObject({ disposition: "moved-source-retained", retained: [file] });
		const moved = settled.binding as WriterBinding;
		expect(moved).not.toBe(writer);
		ok(appendOwned(moved, bytes(message(2))));
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(2));
		expect(appendOwned(writer, bytes(message(3)))).toMatchObject({ kind: "changed" });
		expect(fs.readFileSync(file, "utf8")).toBe(initial);
		__setJournalNsHooksForTests(undefined);
		expect(await resolveBinding(mutableFamily(file))).toEqual({
			kind: "read-only",
			why: "source-retained",
			path: file,
		});
		expect(recordOf(file).move).toMatchObject({ phase: "destination-active", retained: true });
	});

	describe("stops", () => {
		type StopPoint = keyof MoveHooks | "afterRetireUnlink";

		/** A child that binds `from`, moves it to `to` and stops at `hook` (a move hook, or the source retirement's). */
		function stoppedMove(from: string, to: string, sessionId: string, hook: StopPoint) {
			const stop = `() => { say("stopped"); holdUntilFile(${JSON.stringify(never)}); }`;
			const retirement = hook === "afterRetireUnlink";
			return spawnNsChild(`
const reservation = reserveOrStop(${JSON.stringify(sessionId)});
const writer = await ns.bindWriter({ path: ${JSON.stringify(from)}, sessionId: ${JSON.stringify(sessionId)}, reservation, mode: "owner" });
if (ns.isRefusal(writer)) { say({ refused: writer }); process.exit(0); }
${retirement ? `nsHooks.__setJournalNsHooksForTests({ afterRetireUnlink: ${stop} });` : ""}
const settled = await ns.moveOwnedNoReplace({
	writer, destination: ${JSON.stringify(to)}, reservation, drainAtSource: async () => {},
	hooks: { ${retirement ? "" : `${hook}: ${stop}`} },
});
say({ settled: settled.disposition, diagnostics: settled.diagnostics });`);
		}

		const before = ["afterStage", "beforeActivate"] as const;
		const after = ["afterActivate", "beforeSourceRetire", "afterRetireUnlink"] as const;

		it("a stop before destination-active recovers the source; after it, the destination", async () => {
			for (const direction of ["forward", "reverse"] as const) {
				for (const hook of [...before, ...after]) {
					const a = path.join(scratch.dir, `${direction}-${hook}.jsonl`);
					const b = path.join(other, `${direction}-${hook}.jsonl`);
					const { sessionId, initial } = live(a);
					let [from, to] = [a, b];
					if (direction === "reverse") {
						const held = reserved(sessionId);
						const writer = ok(await bindWriter({ path: a, sessionId, reservation: held, mode: "owner" }));
						const forward = await moveOwnedNoReplace({
							writer,
							destination: b,
							reservation: held,
							drainAtSource: async () => {},
						});
						expect(forward.disposition).toBe("moved");
						releaseWriter(forward.binding as WriterBinding);
						held.release();
						[from, to] = [b, a];
					}
					const child = stoppedMove(from, to, sessionId, hook);
					expect(await child.next()).toBe("stopped");
					await child.kill();
					const stoppedBefore = (before as readonly string[]).includes(hook);
					const [winner, loser] = stoppedBefore ? [from, to] : [to, from];
					const label = `${direction} ${hook}`;
					expect({ label, resolution: await resolveBinding(mutableFamily(winner)) }).toMatchObject({
						label,
						resolution: { kind: "active" },
					});
					const lost = await resolveBinding(mutableFamily(loser));
					if (stoppedBefore && hook === "afterStage") {
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "vacant" } });
						expect({ label, move: recordOf(loser).move }).toEqual({ label, move: undefined });
					} else if (hook === "afterRetireUnlink") {
						// The source's pending move cleanup finalizes from the committed move record.
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "vacant", why: "retired" } });
						expect({ label, exists: fs.existsSync(loser) }).toEqual({ label, exists: false });
					} else {
						const why = stoppedBefore ? "published-read-only" : "source-retained";
						expect({ label, lost }).toMatchObject({ label, lost: { kind: "read-only", why } });
					}
					// Only the winner binds and appends; the other name refuses a binding.
					const held = reservation(sessionId);
					expect({
						label,
						bind: await bindWriter({ path: loser, sessionId, reservation: held, mode: "owner" }),
					}).toMatchObject({ label, bind: { kind: "changed" } });
					const writer = await bound(winner, sessionId, held);
					ok(appendOwned(writer, bytes(message(9))));
					expect(fs.readFileSync(winner, "utf8")).toBe(initial + message(9));
					releaseWriter(writer);
				}
			}
		});

		it("the destination record rolls forward from the source record's destination-active commit", async () => {
			const a = path.join(scratch.dir, "roll.jsonl");
			const b = path.join(other, "roll.jsonl");
			const { sessionId, initial } = live(a);
			const child = stoppedMove(a, b, sessionId, "beforeActivate");
			expect(await child.next()).toBe("stopped");
			await child.kill();
			// A stop between the two writes of the destination-active commit: the source record (the commit point) is
			// written, the destination record is still the read-only snapshot.
			rewriteRecord(a, record => ({ ...record, move: { ...record.move!, phase: "destination-active" } }));
			expect(recordOf(b)).toMatchObject({ disposition: "read-only", move: { phase: "prepared" } });
			expect(await resolveBinding(mutableFamily(b))).toMatchObject({ kind: "active" });
			expect(recordOf(b)).toMatchObject({ disposition: "active", move: { phase: "destination-active" } });
			expect(await resolveBinding(mutableFamily(a))).toMatchObject({ kind: "read-only", why: "source-retained" });
			const writer = await bound(b, sessionId);
			ok(appendOwned(writer, bytes(message(2))));
			expect(fs.readFileSync(b, "utf8")).toBe(initial + message(2));
		});
	});

	it("an outdated stage is rejected when the source advanced", async () => {
		const { file, sessionId, initial } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const settled = await move(writer, destination, held, {
			afterStage: () => {
				ok(appendOwned(writer, bytes(message(2))));
			},
		});
		expect(settled).toMatchObject({ disposition: "refused", binding: writer });
		expect(settled.diagnostics.join("\n")).toContain("outdated-stage");
		expect(fs.existsSync(destination)).toBe(false);
		expect(recordOf(destination)).toMatchObject({ disposition: "vacant" });
		expect(recordOf(destination).move).toBeUndefined();
		expect(recordOf(file).move).toBeUndefined();
		ok(appendOwned(writer, bytes(message(3))));
		expect(fs.readFileSync(file, "utf8")).toBe(initial + message(2) + message(3));
		// A retry stages the current version and moves.
		const retried = await move(writer, destination, held);
		expect(retried.disposition).toBe("moved");
		expect(fs.readFileSync(destination, "utf8")).toBe(initial + message(2) + message(3));
	});

	it("the ID reservation is held across the move with no release window", async () => {
		const { file, sessionId } = live(path.join(scratch.dir, "a.jsonl"));
		const destination = path.join(other, "b.jsonl");
		const held = reservation(sessionId);
		const writer = await bound(file, sessionId, held);
		const probes: unknown[] = [];
		const probe = (point: string) => () => {
			const [seen] = runNsChildSync(`
const probed = nsReservation.probeSessionId(${JSON.stringify(sessionId)});
const taken = ns.reserveSessionId(${JSON.stringify(sessionId)});
say({ probed, taken: ns.isRefusal(taken) ? taken.kind : "reserved" });`);
			probes.push({ point, seen });
		};
		const hooks: MoveHooks = {
			afterStage: probe("afterStage"),
			afterPublish: probe("afterPublish"),
			beforeActivate: probe("beforeActivate"),
			afterActivate: probe("afterActivate"),
			beforeSourceRetire: probe("beforeSourceRetire"),
		};
		const settled = await move(writer, destination, held, hooks, async () => probe("drainAtSource")());
		expect(settled.disposition).toBe("moved");
		const points = [
			"drainAtSource",
			"afterStage",
			"afterPublish",
			"beforeActivate",
			"afterActivate",
			"beforeSourceRetire",
		];
		expect(probes).toEqual(points.map(point => ({ point, seen: { probed: "held", taken: "busy" } })));
		expect(held.held).toBe(true);
		probe("after")();
		expect(probes.at(-1)).toEqual({ point: "after", seen: { probed: "held", taken: "busy" } });
		ok(appendOwned(settled.binding as WriterBinding, bytes(message(2))));
		// A move under a released reservation refuses before anything is recorded.
		const next = path.join(scratch.dir, "c.jsonl");
		const second = live(next);
		const secondHeld = reserved(second.sessionId);
		const secondWriter = await bound(next, second.sessionId, secondHeld);
		secondHeld.release();
		let drained = 0;
		const refused = await move(secondWriter, path.join(other, "d.jsonl"), secondHeld, undefined, async () => {
			drained++;
		});
		expect(refused).toMatchObject({ disposition: "refused", binding: secondWriter });
		expect(drained).toBe(0);
		expect(fs.existsSync(path.join(other, "d.jsonl"))).toBe(false);
		expect(recordOf(next).move).toBeUndefined();
	});
});
