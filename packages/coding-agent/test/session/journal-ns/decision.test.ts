import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
	createStage,
	isRefusal,
	proofOfBytes,
	publishAbsent,
	releaseStage,
	resolveBinding,
	sealStage,
	tryWithGates,
	updateBindingDecision,
} from "../../../src/session/journal-ns";
import { writeSlotMark } from "../../../src/session/journal-ns/decision";
import { bodyOf, type DecisionRecord } from "../../../src/session/journal-ns/decision-record";
import {
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	sessionHeader,
	spawnNsChild,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

function expectationOf(record: DecisionRecord) {
	return { decisionId: record.decisionId, revision: record.revision, disposition: record.disposition };
}

describe("journal-ns decisions: W1 restart controls", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		scratch.remove();
	});

	/** A second process publishes `bytes` as journal `id` at `target` and is SIGKILLed at `hook`. */
	async function stopAt(hook: "afterIntent" | "afterRename", target: string, id: string, bytes: string) {
		const child = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({ ${hook}: () => process.kill(process.pid, "SIGKILL") });
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const reservation = ns.reserveSessionId(${JSON.stringify(id)});
const stage = ns.createStage(fam);
fs.writeSync(stage.fd, ${JSON.stringify(bytes)});
const sealed = ns.sealStageSync(stage);
say(ns.tryWithGates([fam], gates =>
	ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(id)}, reservation, reason: "create" }),
));`);
		expect(await child.finish()).not.toBe(0);
	}

	it("a stop after the create intent and before the rename cancels to vacant", async () => {
		const id = randomUUID();
		const target = path.join(scratch.dir, "intent.jsonl");
		const bytes = sessionHeader(id) + message(1);
		await stopAt("afterIntent", target, id, bytes);
		expect(decisionRecordOf(scratch.dir, "intent.jsonl").record).toMatchObject({
			disposition: "create-pending",
			intent: { previous: "vacant", sessionId: id },
		});
		expect(fs.existsSync(target)).toBe(false);
		expect(await resolveBinding(mutableFamily(target))).toEqual({ kind: "vacant", why: "never-bound" });
		const after = decisionRecordOf(scratch.dir, "intent.jsonl").record;
		expect(after.disposition).toBe("vacant");
		expect(after.intent).toBeUndefined();
		// The slot publishes again.
		expect(publishJournal(target, id, bytes)).toMatchObject({ path: target });
	});

	it("a stop after the rename and before settlement settles from the exact file", async () => {
		const id = randomUUID();
		const target = path.join(scratch.dir, "renamed.jsonl");
		const bytes = sessionHeader(id) + message(1);
		await stopAt("afterRename", target, id, bytes);
		const pending = decisionRecordOf(scratch.dir, "renamed.jsonl").record;
		expect(pending.disposition).toBe("create-pending");
		expect(fs.readFileSync(target, "utf8")).toBe(bytes);
		const resolution = await resolveBinding(mutableFamily(target));
		expect(resolution).toMatchObject({
			kind: "active",
			receipt: {
				sessionId: id,
				version: proofOfBytes(Buffer.from(bytes)),
				incarnation: pending.intent!.incarnation,
				installation: pending.intent!.installation.id,
			},
		});
		expect(decisionRecordOf(scratch.dir, "renamed.jsonl").record).toMatchObject({
			disposition: "active",
			installation: { id: pending.intent!.installation.id },
		});
		expect(fs.readFileSync(target, "utf8")).toBe(bytes);
	});

	it("another file at the name after a stop is left untouched and reported needs-recovery", async () => {
		const cases = {
			// The publication never happened; a foreign writer created the name.
			"foreign after the intent": async (target: string) => fs.writeFileSync(target, sessionHeader("foreign")),
			// The successor was published, then replaced by another file of the same length.
			"replaced after the rename": async (target: string) => {
				const length = fs.statSync(target).size;
				fs.unlinkSync(target);
				fs.writeFileSync(target, "x".repeat(length));
			},
			// The successor's own file rewritten in place: its identity and length, other bytes.
			"rewritten in place after the rename": async (target: string) => {
				fs.chmodSync(target, 0o600);
				const fd = fs.openSync(target, "r+");
				fs.writeSync(fd, "X", 0);
				fs.closeSync(fd);
			},
		};
		for (const [name, disturb] of Object.entries(cases)) {
			const id = randomUUID();
			const target = path.join(scratch.dir, `${name.replaceAll(" ", "-")}.jsonl`);
			await stopAt(name.endsWith("intent") ? "afterIntent" : "afterRename", target, id, sessionHeader(id));
			await disturb(target);
			const left = fs.readFileSync(target);
			const pending = decisionRecordOf(scratch.dir, path.basename(target)).record;
			expect(await resolveBinding(mutableFamily(target))).toMatchObject({ kind: "needs-recovery", path: target });
			expect(fs.readFileSync(target).equals(left)).toBe(true);
			expect(decisionRecordOf(scratch.dir, path.basename(target)).record).toEqual(pending);
		}
	});

	it("a lost acknowledgement is resolved by reading the committed operation", async () => {
		const id = randomUUID();
		const target = path.join(scratch.dir, "ack.jsonl");
		const bytes = sessionHeader(id) + message(1);
		publishJournal(target, id, bytes);
		const { file, record } = decisionRecordOf(scratch.dir, "ack.jsonl");
		const expectation = expectationOf(record);
		const next = { ...bodyOf(record), version: proofOfBytes(Buffer.from(bytes + message(2))) };
		const operationId = randomUUID();
		// The update commits in another process, which is stopped before it can acknowledge.
		const child = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({ afterDecisionCommit: () => process.kill(process.pid, "SIGKILL") });
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
say(ns.tryWithGates([fam], gates =>
	ns.updateBindingDecision(gates, fam, ${JSON.stringify(expectation)}, ${JSON.stringify(next)}, ${JSON.stringify(operationId)}),
));`);
		expect(await child.finish()).not.toBe(0);
		const committed = fs.readFileSync(file, "utf8");
		expect(JSON.parse(committed)).toMatchObject({
			revision: record.revision + 1,
			operationId,
			version: next.version,
		});

		const family = mutableFamily(target);
		expect(
			tryWithGates([family], gates => updateBindingDecision(gates, family, expectation, next, operationId)),
		).toEqual({ kind: "committed", revision: record.revision + 1 });
		expect(fs.readFileSync(file, "utf8")).toBe(committed);
		// Control: another operation with the same stale expectation is refused.
		expect(
			tryWithGates([family], gates => updateBindingDecision(gates, family, expectation, next, randomUUID())),
		).toMatchObject({ kind: "changed", reason: expect.stringContaining("decision-moved") });
		expect(fs.readFileSync(file, "utf8")).toBe(committed);
	});

	it("a revision mismatch refuses and writes nothing", () => {
		const id = randomUUID();
		const target = path.join(scratch.dir, "revision.jsonl");
		publishJournal(target, id);
		const { file, record } = decisionRecordOf(scratch.dir, "revision.jsonl");
		const before = fs.readFileSync(file, "utf8");
		const family = mutableFamily(target);
		const next = { ...bodyOf(record), version: proofOfBytes(Buffer.from(sessionHeader(id) + message(2))) };
		for (const expectation of [
			{ ...expectationOf(record), revision: record.revision - 1 },
			{ ...expectationOf(record), decisionId: randomUUID() },
			{ ...expectationOf(record), disposition: "vacant" },
		]) {
			expect(
				tryWithGates([family], gates => updateBindingDecision(gates, family, expectation, next, randomUUID())),
			).toMatchObject({ kind: "changed", path: file, reason: expect.stringContaining("decision-moved") });
			expect(fs.readFileSync(file, "utf8")).toBe(before);
		}
		// Control: the current expectation commits.
		expect(
			tryWithGates([family], gates =>
				updateBindingDecision(gates, family, expectationOf(record), next, randomUUID()),
			),
		).toEqual({ kind: "committed", revision: record.revision + 1 });
	});

	it("a missing decision record of an allocated slot blocks both slots with needs-recovery", async () => {
		const id = randomUUID();
		const target = path.join(scratch.dir, "lost.jsonl");
		const bytes = sessionHeader(id) + message(1);
		publishJournal(target, id, bytes);
		const { file } = decisionRecordOf(scratch.dir, "lost.jsonl");
		fs.unlinkSync(file);
		const family = mutableFamily(target);
		// The slot itself: no gated commit runs, and the restart lookup blocks.
		let ran = false;
		expect(
			tryWithGates([family], () => {
				ran = true;
			}),
		).toMatchObject({ kind: "needs-recovery", path: file });
		expect(ran).toBe(false);
		expect(await resolveBinding(family)).toMatchObject({ kind: "needs-recovery", path: file });
		// Its alternate: an archive of the same stem refuses on the missing record.
		const alternate = mutableFamily(`${target}.gz`);
		const stage = createStage(alternate);
		if (isRefusal(stage)) throw new Error(JSON.stringify(stage));
		const gz = gzipSync(Buffer.from(bytes));
		fs.writeSync(stage.fd, gz, 0, gz.length, 0);
		const sealed = await sealStage(stage, { decode: "gzip" });
		if (isRefusal(sealed)) throw new Error(JSON.stringify(sealed));
		const strip = {
			kind: "archive",
			sessionId: id,
			reason: "strip",
			source: proofOfBytes(Buffer.from(bytes)),
		} as const;
		expect(tryWithGates([alternate], gates => publishAbsent(gates, alternate, sealed, strip))).toMatchObject({
			kind: "needs-recovery",
			path: file,
		});
		releaseStage(sealed);
		expect(fs.existsSync(alternate.path)).toBe(false);
		// Nothing recreated the record.
		expect(fs.existsSync(file)).toBe(false);
	});

	it("a marked record makes tryWithGates refuse pending-tree-intent before the commit runs", () => {
		const target = path.join(scratch.dir, "marked.jsonl");
		publishJournal(target, randomUUID());
		const other = path.join(scratch.dir, "unmarked.jsonl");
		publishJournal(other, randomUUID());
		const { record } = decisionRecordOf(scratch.dir, "marked.jsonl");
		const family = mutableFamily(target);
		const mark = { operationId: randomUUID(), intentPath: path.join(scratch.root, "intent"), dirs: [scratch.dir] };
		expect(tryWithGates([family], gates => writeSlotMark(gates, family, record.revision, mark))).toMatchObject({
			pendingTreeIntent: mark,
		});
		let ran = false;
		expect(
			tryWithGates([family], () => {
				ran = true;
			}),
		).toEqual({ kind: "pending-tree-intent", path: target, operationId: mark.operationId, dirs: mark.dirs });
		expect(ran).toBe(false);
		// Control: another slot of the same directory is not marked.
		expect(tryWithGates([mutableFamily(other)], () => "ran")).toBe("ran");
	});
});
