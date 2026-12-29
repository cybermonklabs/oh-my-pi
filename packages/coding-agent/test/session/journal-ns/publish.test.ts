import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createGunzip, gzipSync } from "node:zlib";
import {
	admitProducer,
	beginTreeOperation,
	type BindingReceipt,
	classifySlotScope,
	createInitializedDirectory,
	createStage,
	type FamilyRef,
	type FileIdentity,
	type IdReservation,
	isRefusal,
	NS_DIR,
	type NsRefusal,
	proofOfBytes,
	type PublishIntent,
	type PublishReceipt,
	publishAbsent,
	recoverPublishReceipt,
	releaseStage,
	releaseWriter,
	resolveBinding,
	type SealedStage,
	sealStage,
	treeStoreFor,
	tryWithGates,
	type Unknown,
	updateBindingDecision,
	withGatesRetrying,
} from "../../../src/session/journal-ns";
import { allocateSlot, bodyOf, type DecisionRecord } from "../../../src/session/journal-ns/decision-record";
import { domainUnderGate } from "../../../src/session/journal-ns/gates";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { __setJournalNsNativeForTests, defaultJournalNsNative } from "../../../src/session/journal-ns/native";
import { stagePathOf } from "../../../src/session/journal-ns/stage";
import { FileSessionStorage, SESSION_HEADER_PREFIX_BYTES } from "../../../src/session/session-storage";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import {
	allocationLines,
	decisionRecordOf,
	mutableFamily,
	publishJournal,
	replacePublished,
	reserved,
	runNsChildSync,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	testAnchor,
	type TmpDomain,
	tmpDomain,
} from "../../helpers/journal-ns";

type JournalIntent = Extract<PublishIntent, { readonly kind: "journal" }>;

function journal(sessionId: string, reservation: IdReservation): JournalIntent {
	return { kind: "journal", sessionId, reservation, reason: "create" };
}

/** A session header line for `sessionId`, padded so that its newline is its `bytes`th byte. */
function headerEndingAt(sessionId: string, bytes: number): string {
	const bare = JSON.stringify({ type: "session", id: sessionId, pad: "" });
	const line = JSON.stringify({ type: "session", id: sessionId, pad: "x".repeat(bytes - 1 - bare.length) });
	expect(Buffer.byteLength(line) + 1).toBe(bytes);
	return `${line}\n`;
}

function published(value: PublishReceipt | NsRefusal | Unknown): PublishReceipt {
	if (isRefusal(value) || "kind" in value) throw new Error(`not published: ${JSON.stringify(value)}`);
	return value;
}

function failWith(code: string, what: string): never {
	throw Object.assign(new Error(`${what}: injected ${code}`), { code });
}

function identityOf(file: string): FileIdentity {
	const found = defaultJournalNsNative.identity(file, false);
	if (!found) throw new Error(`${file} is absent`);
	return { volume: found.volume, fileId: found.fileId };
}

function message(n: number): string {
	return `${JSON.stringify({ type: "message", n })}\n`;
}

/** A stage next to `target` holding the gzip of `bytes`, sealed with `decode: "gzip"`. */
async function gzipStage(target: FamilyRef | { readonly dir: string }, bytes: string): Promise<SealedStage> {
	const stage = createStage(target);
	if (isRefusal(stage)) throw new Error(`no stage: ${JSON.stringify(stage)}`);
	const gz = gzipSync(Buffer.from(bytes));
	fs.writeSync(stage.fd, gz, 0, gz.length, 0);
	const sealed = await sealStage(stage, { decode: "gzip" });
	if (isRefusal(sealed)) throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
	return sealed;
}

/** The binding receipt of an active journal (the maintenance binding of Task 7 returns the same receipt). */
async function boundReceipt(file: string): Promise<BindingReceipt> {
	const resolution = await resolveBinding(mutableFamily(file));
	if (resolution.kind !== "active") throw new Error(`${file} is not active: ${JSON.stringify(resolution)}`);
	return resolution.receipt;
}

function expectationOf(record: DecisionRecord) {
	return { decisionId: record.decisionId, revision: record.revision, disposition: record.disposition };
}

/** The owner's append, at decision level: new bytes on the live file and the confirmed version moved to them. */
function advance(receipt: BindingReceipt, bytes: string, more: string): void {
	const file = receipt.family.path;
	fs.chmodSync(file, 0o600);
	fs.appendFileSync(file, more);
	const { record } = decisionRecordOf(receipt.family.dir, receipt.family.slotKey);
	const next = { ...bodyOf(record), version: proofOfBytes(Buffer.from(bytes + more)) };
	const moved = tryWithGates([receipt.family], gates =>
		updateBindingDecision(gates, receipt.family, expectationOf(record), next, randomUUID()),
	);
	expect(moved).toMatchObject({ kind: "committed" });
}

interface ContenderResult {
	readonly id: string;
	readonly kind: string;
	readonly bytes: string;
	readonly stageBytes: string | null;
}

describe("journal-ns publication", () => {
	let scratch: TmpDomain;
	let archive: string;

	beforeEach(() => {
		scratch = tmpDomain();
		archive = scratch.domain("archive", "archive").dir;
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		scratch.remove();
	});

	it("the first publication wins and the loser changes nothing", async () => {
		const target = path.join(scratch.dir, "race.jsonl");
		const contender = (id: string) =>
			spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const reservation = reserveOrStop(${JSON.stringify(id)});
const bytes = ${JSON.stringify(sessionHeader(id) + message(1))};
const stage = ns.createStage(fam);
// Each setup step reports its refusal instead of racing with it.
const setup = [fam, stage].find(step => ns.isRefusal(step));
if (setup) {
	say({ setup });
	process.exit(0);
}
fs.writeSync(stage.fd, bytes);
const sealed = ns.sealStageSync(stage);
say("ready");
await waitLine();
// The winner's commit makes several fsyncs; wait for its gate longer than the default retry budget.
const result = await ns.withGatesRetrying(
	[fam],
	gates =>
		ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(id)}, reservation, reason: "create" }),
	{ attempts: 10_000, delayMs: 2 },
);
const stageFile = nsStage.stagePathOf(sealed);
say({
	id: ${JSON.stringify(id)},
	kind: ns.isRefusal(result) ? result.kind : "published",
	refusal: ns.isRefusal(result) ? result : null,
	bytes,
	stageBytes: fs.existsSync(stageFile) ? fs.readFileSync(stageFile, "utf8") : null,
});
await waitLine();
ns.releaseStage(sealed);`);
		const children = [randomUUID(), randomUUID()].map(contender);
		try {
			for (const child of children) expect(await child.next()).toBe("ready");
			for (const child of children) child.send("go");
			const results = (await Promise.all(children.map(child => child.next()))) as ContenderResult[];
			// Anything but one publication and one `occupied` fails here with the whole refusal, reason included.
			expect(results.filter(result => result.kind !== "published" && result.kind !== "occupied")).toEqual([]);
			expect(results.map(result => result.kind).sort()).toEqual(["occupied", "published"]);
			const winners = results.filter(result => result.kind === "published");
			const losers = results.filter(result => result.kind === "occupied");
			expect(fs.readFileSync(target, "utf8")).toBe(winners[0]!.bytes);
			// The winner's stage became the journal; the loser's stage still holds the loser's bytes for its owner.
			expect(winners[0]!.stageBytes).toBeNull();
			expect(losers[0]!.stageBytes).toBe(losers[0]!.bytes);
			expect(decisionRecordOf(scratch.dir, "race.jsonl").record).toMatchObject({
				disposition: "active",
				sessionId: winners[0]!.id,
			});
		} finally {
			for (const child of children) child.send("done");
			for (const child of children) expect(await child.finish()).toBe(0);
		}
	});

	it("a child whose reservation is refused because the anchor gate stayed held stops and publishes nothing", async () => {
		const anchor = testAnchor();
		const release = path.join(scratch.root, "release");
		const target = path.join(scratch.dir, "refused.jsonl");
		const id = randomUUID();
		const holder = spawnNsChild(`
const handle = nsNative.journalNsNative().openDirectory(${JSON.stringify(anchor)});
say(handle.tryLockGate() ? "holding" : "not held");
holdUntilFile(${JSON.stringify(release)});
handle.close();`);
		try {
			expect(await holder.next()).toBe("holding");
			// The publisher waits 300 ms for the anchor's gate (the bound, shortened), is refused, and must stop there.
			const said = runNsChildSync(`
nsHooks.__setJournalNsHooksForTests({ anchorGateWaitMs: () => 300 });
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const reservation = reserveOrStop(${JSON.stringify(id)});
const stage = ns.createStage(fam);
fs.writeSync(stage.fd, ${JSON.stringify(sessionHeader(id))});
const sealed = ns.sealStageSync(stage);
const result = ns.tryWithGates([fam], gates =>
	ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(id)}, reservation, reason: "create" }),
);
say({ published: result });`);
			expect(said).toEqual([
				{
					refused: {
						kind: "lock-domain-unavailable",
						dir: expect.any(String),
						reason: "the reservation anchor's gate stayed held for 300 ms; the ID's state is unknown",
					},
				},
			]);
		} finally {
			fs.writeFileSync(release, "");
			expect(await holder.finish()).toBe(0);
		}
		// Nothing was published, staged or allocated for the refused session.
		expect(fs.existsSync(target)).toBe(false);
		expect(allocationLines(scratch.dir).filter(line => line.includes("refused.jsonl"))).toEqual([]);
		const stageRoot = path.join(scratch.dir, NS_DIR, "stage");
		expect(fs.existsSync(stageRoot) ? fs.readdirSync(stageRoot) : []).toEqual([]);
	});

	it("the kernel decides: a writer outside the gate that creates the name after the intent keeps it", async () => {
		const target = path.join(scratch.dir, "kernel.jsonl");
		const go = path.join(scratch.root, "go");
		const id = randomUUID();
		const publisher = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({ afterIntent: () => { say("intent"); holdUntilFile(${JSON.stringify(go)}); } });
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const reservation = reserveOrStop(${JSON.stringify(id)});
const stage = ns.createStage(fam);
fs.writeSync(stage.fd, ${JSON.stringify(sessionHeader(id))});
const sealed = ns.sealStageSync(stage);
const result = ns.tryWithGates([fam], gates =>
	ns.publishAbsent(gates, fam, sealed, { kind: "journal", sessionId: ${JSON.stringify(id)}, reservation, reason: "create" }),
);
const stageFile = nsStage.stagePathOf(sealed);
say({ result, stageBytes: fs.existsSync(stageFile) ? fs.readFileSync(stageFile, "utf8") : null });
ns.releaseStage(sealed);`);
		const theirs = sessionHeader("theirs") + message(1);
		try {
			expect(await publisher.next()).toBe("intent");
			// An older writer that takes no gate creates the name between the intent and the kernel publication.
			fs.writeFileSync(target, theirs, { flag: "wx" });
			fs.writeFileSync(go, "");
			expect(await publisher.next()).toEqual({
				result: { kind: "occupied", path: target },
				stageBytes: sessionHeader(id),
			});
		} finally {
			fs.writeFileSync(go, "");
			expect(await publisher.finish()).toBe(0);
		}
		expect(fs.readFileSync(target, "utf8")).toBe(theirs);
		expect(decisionRecordOf(scratch.dir, "kernel.jsonl").record).toMatchObject({ disposition: "vacant" });
	});

	it("publishes no journal over a zero-byte marker or a dangling symlink", () => {
		const id = randomUUID();
		const marker = path.join(scratch.dir, "empty.jsonl");
		fs.writeFileSync(marker, "");
		const markerFamily = mutableFamily(marker);
		const dangling = path.join(scratch.dir, "dangling.jsonl");
		const referent = path.join(scratch.root, "nowhere.jsonl");
		// Resolved while absent; the link appears before the publication.
		const danglingFamily = mutableFamily(dangling);
		fs.symlinkSync(referent, dangling);
		const reservation = reserved(id);
		try {
			for (const family of [markerFamily, danglingFamily]) {
				const sealed = sealedStage(family, sessionHeader(id));
				expect(
					tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation))),
				).toEqual({
					kind: "occupied",
					path: family.path,
				});
				expect(fs.readFileSync(stagePathOf(sealed), "utf8")).toBe(sessionHeader(id));
				releaseStage(sealed);
			}
		} finally {
			reservation.release();
		}
		expect(fs.statSync(marker).size).toBe(0);
		expect(fs.lstatSync(dangling).isSymbolicLink()).toBe(true);
		expect(fs.existsSync(referent)).toBe(false);
	});

	it("checks the alternate .jsonl.gz before publishing .jsonl and the reverse", async () => {
		const id = randomUUID();
		const foreignArchive = path.join(scratch.dir, "alt.jsonl.gz");
		fs.writeFileSync(foreignArchive, gzipSync(Buffer.from(sessionHeader(id))));
		const journalFamily = mutableFamily(path.join(scratch.dir, "alt.jsonl"));
		const reservation = reserved(id);
		try {
			const stage = sealedStage(journalFamily, sessionHeader(id));
			expect(
				tryWithGates([journalFamily], gates =>
					publishAbsent(gates, journalFamily, stage, journal(id, reservation)),
				),
			).toEqual({ kind: "occupied", path: foreignArchive });
			expect(fs.existsSync(journalFamily.path)).toBe(false);
			releaseStage(stage);

			// The reverse: a foreign live journal blocks an archive of the same stem.
			const other = randomUUID();
			const foreignLive = path.join(scratch.dir, "rev.jsonl");
			fs.writeFileSync(foreignLive, sessionHeader(other));
			const archiveFamily = mutableFamily(path.join(scratch.dir, "rev.jsonl.gz"));
			const gz = await gzipStage(archiveFamily, sessionHeader(other));
			const strip = {
				kind: "archive",
				sessionId: other,
				reason: "strip",
				source: proofOfBytes(Buffer.from(sessionHeader(other))),
			} as const;
			expect(tryWithGates([archiveFamily], gates => publishAbsent(gates, archiveFamily, gz, strip))).toEqual({
				kind: "occupied",
				path: foreignLive,
			});
			expect(fs.existsSync(archiveFamily.path)).toBe(false);
			releaseStage(gz);

			// Control: with the alternate gone, the same journal publishes.
			fs.unlinkSync(foreignArchive);
			const control = sealedStage(journalFamily, sessionHeader(id));
			expect(
				tryWithGates([journalFamily], gates =>
					publishAbsent(gates, journalFamily, control, journal(id, reservation)),
				),
			).toMatchObject({ path: journalFamily.path });
			releaseStage(control);
		} finally {
			reservation.release();
		}
	});

	it("refuses a new root whose artifact directory already holds protected descendants", () => {
		const id = randomUUID();
		const artifacts = path.join(scratch.dir, "stem");
		fs.mkdirSync(path.join(artifacts, "sub"), { recursive: true });
		fs.writeFileSync(path.join(artifacts, "child.jsonl"), sessionHeader("child"));
		fs.writeFileSync(path.join(artifacts, "sub", "deep.jsonl.gz"), "");
		const family = mutableFamily(path.join(scratch.dir, "stem.jsonl"));
		const reservation = reserved(id);
		try {
			const sealed = sealedStage(family, sessionHeader(id));
			expect(
				tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation))),
			).toEqual({
				kind: "needs-recovery",
				path: artifacts,
				reason: "the artifact directory of a vacant stem holds protected descendants",
				evidence: [path.join(artifacts, "child.jsonl"), path.join(artifacts, "sub", "deep.jsonl.gz")],
			});
			expect(fs.existsSync(family.path)).toBe(false);
			releaseStage(sealed);
		} finally {
			reservation.release();
		}
		// Control: an ordinary file in the artifact directory does not block the root.
		fs.mkdirSync(path.join(scratch.dir, "plain"));
		fs.writeFileSync(path.join(scratch.dir, "plain", "notes.txt"), "notes");
		expect(publishJournal(path.join(scratch.dir, "plain.jsonl"), randomUUID())).toMatchObject({
			path: path.join(scratch.dir, "plain.jsonl"),
		});
	});

	it("an exclusive marker is visible at once", () => {
		const family = mutableFamily(path.join(scratch.dir, "kid.jsonl.tombstone"));
		expect(family.entry).toBe("lifecycle-mark");
		const bytes = Buffer.from('{"killed":true}\n');
		const seen = tryWithGates([family], gates => ({
			result: publishAbsent(gates, family, null, { kind: "marker", bytes }),
			// Another process reads it while this process still holds the gate.
			other: runNsChildSync(`say(fs.readFileSync(${JSON.stringify(family.path)}, "utf8"));`),
		}));
		expect(seen).toMatchObject({
			result: { path: family.path, proof: proofOfBytes(bytes) },
			other: ['{"killed":true}\n'],
		});
		const again = Buffer.from("other");
		expect(
			tryWithGates([family], gates => publishAbsent(gates, family, null, { kind: "marker", bytes: again })),
		).toEqual({ kind: "occupied", path: family.path });
		expect(fs.readFileSync(family.path, "utf8")).toBe('{"killed":true}\n');
	});

	it("link fallback when no-replace rename is unsupported, and the stage link is removed under the gate", () => {
		let renames = 0;
		__setJournalNsNativeForTests({
			renameNoReplace: () => {
				renames++;
				failWith("ENOTSUP", "rename no-replace");
			},
		});
		const id = randomUUID();
		const family = mutableFamily(path.join(scratch.dir, "linked.jsonl"));
		const reservation = reserved(id);
		const sealed = sealedStage(family, sessionHeader(id));
		const stageFile = stagePathOf(sealed);
		const result = tryWithGates([family], gates => ({
			receipt: publishAbsent(gates, family, sealed, journal(id, reservation)),
			stageLeft: fs.existsSync(stageFile),
		}));
		reservation.release();
		releaseStage(sealed);
		expect(result).toMatchObject({ receipt: { path: family.path, identity: sealed.identity }, stageLeft: false });
		expect(renames).toBe(1);
		expect(fs.readFileSync(family.path, "utf8")).toBe(sessionHeader(id));
		expect(fs.statSync(family.path).nlink).toBe(1);
	});

	it("no copy fallback: when neither no-replace rename nor link is supported, publication refuses and creates no public name", () => {
		for (const code of ["ENOTSUP", "EPERM"]) {
			__setJournalNsNativeForTests({
				renameNoReplace: () => failWith("ENOTSUP", "rename no-replace"),
				link: () => failWith(code, "link"),
			});
			const id = randomUUID();
			const family = mutableFamily(path.join(scratch.dir, `nocopy-${code}.jsonl`));
			const reservation = reserved(id);
			const sealed = sealedStage(family, sessionHeader(id));
			expect(
				tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation))),
			).toMatchObject({ kind: "lock-domain-unavailable", dir: scratch.dir });
			expect(fs.existsSync(family.path)).toBe(false);
			// The stage stays the caller's, with its bytes.
			expect(fs.readFileSync(stagePathOf(sealed), "utf8")).toBe(sessionHeader(id));
			expect(decisionRecordOf(scratch.dir, family.slotKey).record).toMatchObject({ disposition: "vacant" });
			releaseStage(sealed);
			reservation.release();
			__setJournalNsNativeForTests(undefined);
		}
	});

	it("a failure after the kernel publication never removes the public name", () => {
		const id = randomUUID();
		const bytes = sessionHeader(id) + message(1);
		const family = mutableFamily(path.join(scratch.dir, "unverified.jsonl"));
		// The post-publication verification reads another identity at the name.
		__setJournalNsNativeForTests({
			identity: (file, follow) => {
				const real = defaultJournalNsNative.identity(file, follow);
				return file === family.path && real ? { ...real, fileId: "0" } : real;
			},
		});
		const reservation = reserved(id);
		const sealed = sealedStage(family, bytes);
		const result = tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation)));
		__setJournalNsNativeForTests(undefined);
		reservation.release();
		expect(result).toMatchObject({ kind: "needs-recovery", path: family.path });
		expect(fs.readFileSync(family.path, "utf8")).toBe(bytes);
		// Only the stage is discarded.
		releaseStage(sealed);
		expect(fs.readFileSync(family.path, "utf8")).toBe(bytes);
		expect(fs.readdirSync(path.join(scratch.dir, NS_DIR, "stage"))).toEqual([]);
	});

	it("a competing writer that wins the name during a failed publication keeps it", () => {
		const id = randomUUID();
		const family = mutableFamily(path.join(scratch.dir, "contested.jsonl"));
		const theirs = sessionHeader("theirs") + message(1);
		__setJournalNsNativeForTests({
			renameNoReplace: () => {
				runNsChildSync(
					`fs.writeFileSync(${JSON.stringify(family.path)}, ${JSON.stringify(theirs)}, { flag: "wx" });`,
				);
				failWith("EIO", "rename no-replace");
			},
		});
		const reservation = reserved(id);
		const sealed = sealedStage(family, sessionHeader(id));
		const result = tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation)));
		__setJournalNsNativeForTests(undefined);
		reservation.release();
		expect(result).toMatchObject({ kind: "io", code: "EIO" });
		expect(fs.readFileSync(family.path, "utf8")).toBe(theirs);
		releaseStage(sealed);
		expect(fs.readFileSync(family.path, "utf8")).toBe(theirs);
		expect(decisionRecordOf(scratch.dir, family.slotKey).record).toMatchObject({ disposition: "vacant" });
	});

	it("a journal publication refuses a stage whose header names another session ID", () => {
		const [ours, theirs] = [randomUUID(), randomUUID()];
		const family = mutableFamily(path.join(scratch.dir, "header.jsonl"));
		const reservation = reserved(ours);
		const sealed = sealedStage(family, sessionHeader(theirs));
		expect(tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(ours, reservation)))).toEqual(
			{
				kind: "changed",
				path: family.path,
				reason: `the stage header names session ${theirs}, not ${ours}`,
			},
		);
		reservation.release();
		releaseStage(sealed);
		expect(fs.existsSync(family.path)).toBe(false);
	});

	/** Publish `bytes` as journal `id` at a fresh name: the refusal's kind and reason or "published", and the name. */
	function publishBody(name: string, id: string, bytes: string) {
		const family = mutableFamily(path.join(scratch.dir, name));
		const reservation = reserved(id);
		const sealed = sealedStage(family, bytes);
		const outcome = tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(id, reservation)));
		reservation.release();
		releaseStage(sealed);
		const reason = isRefusal(outcome) && "reason" in outcome ? outcome.reason : "";
		const result = isRefusal(outcome) ? { kind: outcome.kind, reason } : "published";
		return { result, present: fs.existsSync(family.path) };
	}

	it("a stage that starts with a title slot publishes by the header on its second line", () => {
		const id = randomUUID();
		const updatedAt = new Date(0).toISOString();
		const slot = serializeTitleSlot({ title: "a title", source: "user", updatedAt });
		expect(Buffer.byteLength(slot)).toBe(256);
		expect(publishBody("slotted.jsonl", id, slot + sessionHeader(id) + message(1))).toEqual({
			result: "published",
			present: true,
		});
		// The stores accept a title slot of any length on line 1 (parseTitleSlotLine), not only the 256-byte form.
		const short = `${JSON.stringify({ type: "title", v: 1, title: "t", updatedAt, pad: "" })}\n`;
		const other = randomUUID();
		expect(publishBody("short-slot.jsonl", other, short + sessionHeader(other))).toEqual({
			result: "published",
			present: true,
		});
	});

	it("a stage header is read only where the stores read it: line 1, or line 2 after a slot, within the prefix", () => {
		const updatedAt = new Date(0).toISOString();
		const slot = serializeTitleSlot({ title: "a title", updatedAt });
		const notHeader = { kind: "changed", reason: "the stage does not start with a session header" };
		const noLine = { kind: "changed", reason: "the stage has no header line within its first bytes" };
		// A header line whose newline is byte SESSION_HEADER_PREFIX_BYTES + 1 is past the prefix; byte N is inside.
		const last = SESSION_HEADER_PREFIX_BYTES;
		const cases: [string, (id: string) => string, unknown][] = [
			["first line neither slot nor header", id => message(0) + sessionHeader(id), notHeader],
			["header on line 3", id => slot + slot + sessionHeader(id), notHeader],
			["header newline past the prefix", id => headerEndingAt(id, last + 1), noLine],
			["header newline on the last prefix byte", id => headerEndingAt(id, last), "published"],
			["slot then header past the prefix", id => slot + headerEndingAt(id, last + 1 - 256), noLine],
			["slot then header on the last prefix byte", id => slot + headerEndingAt(id, last - 256), "published"],
		];
		for (const [index, [label, body, expected]] of cases.entries()) {
			const id = randomUUID();
			const { result, present } = publishBody(`case-${index}.jsonl`, id, body(id));
			const actual: unknown = { label, result, present };
			expect(actual).toEqual({ label, result: expected, present: expected === "published" });
		}
	});

	it("a journal publication refuses without a held reservation for its session ID", () => {
		const [ours, other] = [randomUUID(), randomUUID()];
		const family = mutableFamily(path.join(scratch.dir, "unreserved.jsonl"));
		const released = reserved(ours);
		released.release();
		const elsewhere = reserved(other);
		const sealed = sealedStage(family, sessionHeader(ours));
		// A caller that ignores a refused reservation and passes the refusal on still publishes nothing.
		const refusal = { kind: "busy", path: family.path } as unknown as IdReservation;
		for (const reservation of [released, elsewhere, refusal]) {
			expect(
				tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(ours, reservation))),
			).toEqual({
				kind: "changed",
				path: family.path,
				reason: `the reservation for ${ours} is not held`,
			});
		}
		elsewhere.release();
		releaseStage(sealed);
		expect(fs.existsSync(family.path)).toBe(false);
	});

	it("publishAbsent with bind returns a writer bound in the same commit", async () => {
		const target = path.join(scratch.dir, "bound.jsonl");
		const tryBind = `
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const look = () => ns.tryWithGates([fam], gates => {
	if (!fs.existsSync(fam.path)) return { seen: "absent" };
	const lease = nsSlots.acquireSlotLease(gates, fam);
	if (ns.isRefusal(lease)) return { seen: lease.kind };
	lease.release();
	return { seen: "bound" };
});`;
		// The watcher takes the slot lease the first time it sees the name, if it can.
		const watcher = spawnNsChild(`${tryBind}
say("watching");
for (;;) {
	const result = look();
	if ("kind" in result || result.seen === "absent") { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); continue; }
	say(result.seen);
	break;
}`);
		const id = randomUUID();
		const family = mutableFamily(target);
		const reservation = reserved(id);
		const sealed = sealedStage(family, sessionHeader(id));
		let settled = false;
		try {
			expect(await watcher.next()).toBe("watching");
			// The watcher polls the same directory gate, so this publication waits out its brief holds.
			const receipt = published(
				await withGatesRetrying(
					[family],
					gates => publishAbsent(gates, family, sealed, { ...journal(id, reservation), bind: "owner" }),
					{ attempts: 10_000, delayMs: 1 },
				),
			);
			expect(await watcher.next()).toBe("busy");
			expect(receipt.writer).toMatchObject({
				mode: "owner",
				state: "writable",
				receipt: { sessionId: id, installation: receipt.installation, version: receipt.proof },
			});
			releaseWriter(receipt.writer!);
			expect(receipt.writer!.state).toBe("revoked");
			settled = true;
		} finally {
			// A failure above leaves the watcher polling forever: stop it so the failure is reported, not a timeout.
			if (settled) expect(await watcher.finish()).toBe(0);
			else await watcher.kill();
			releaseStage(sealed);
			reservation.release();
		}
		// Control: once the writer is released, another process can take the lease.
		expect(runNsChildSync(`${tryBind}\nsay(look().seen);`)).toEqual(["bound"]);
	});

	it("publishAbsent with bind refuses and publishes nothing when the slot lease is held", async () => {
		const target = path.join(scratch.dir, "held.jsonl");
		const holder = spawnNsChild(`
const fam = ns.resolveFamily(${JSON.stringify(target)}, "mutate");
const lease = ns.tryWithGates([fam], gates => nsSlots.acquireSlotLease(gates, fam));
say(ns.isRefusal(lease) ? lease : "held");
await waitLine();
lease.release();`);
		const id = randomUUID();
		const family = mutableFamily(target);
		const reservation = reserved(id);
		const sealed = sealedStage(family, sessionHeader(id));
		const bind = { ...journal(id, reservation), bind: "owner" } as const;
		try {
			expect(await holder.next()).toBe("held");
			expect(tryWithGates([family], gates => publishAbsent(gates, family, sealed, bind))).toEqual({
				kind: "busy",
				path: target,
			});
			expect(fs.existsSync(target)).toBe(false);
			expect(decisionRecordOf(scratch.dir, "held.jsonl").record).toMatchObject({ disposition: "vacant" });
		} finally {
			holder.send("done");
			expect(await holder.finish()).toBe(0);
		}
		// Control: with the lease free, the same publication binds.
		const receipt = published(tryWithGates([family], gates => publishAbsent(gates, family, sealed, bind)));
		expect(receipt.writer).toMatchObject({ state: "writable" });
		releaseWriter(receipt.writer!);
		releaseStage(sealed);
		reservation.release();
	});
});

describe("journal-ns archive publication and receipt recovery", () => {
	let scratch: TmpDomain;
	let archive: string;

	beforeEach(() => {
		scratch = tmpDomain();
		archive = scratch.domain("archive", "archive").dir;
	});

	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		scratch.remove();
	});

	interface Live {
		readonly sessionId: string;
		readonly file: string;
		readonly bytes: string;
		readonly binding: BindingReceipt;
		readonly archiveFamily: FamilyRef;
	}

	/** A live journal and the family of its archive name. */
	async function live(name: string): Promise<Live> {
		const sessionId = randomUUID();
		const file = path.join(scratch.dir, `${name}.jsonl`);
		const bytes = sessionHeader(sessionId) + message(1);
		publishJournal(file, sessionId, bytes);
		const binding = await boundReceipt(file);
		return { sessionId, file, bytes, binding, archiveFamily: mutableFamily(path.join(archive, `${name}.jsonl.gz`)) };
	}

	function archiveIntent(source: Live): PublishIntent {
		const { sessionId, binding } = source;
		return { kind: "archive", sessionId, reason: "archive", source: binding.version, binding };
	}

	async function archived(source: Live): Promise<PublishReceipt> {
		const sealed = await gzipStage(source.archiveFamily, source.bytes);
		const result = tryWithGates([source.archiveFamily, source.binding.family], gates =>
			publishAbsent(gates, source.archiveFamily, sealed, archiveIntent(source)),
		);
		releaseStage(sealed);
		return published(result);
	}

	it("an archive publication records its live root's binding and returns the link", async () => {
		const root = await live("arch");
		const receipt = await archived(root);
		const onDisk = fs.readFileSync(root.archiveFamily.path);
		expect(receipt).toMatchObject({
			path: root.archiveFamily.path,
			proof: proofOfBytes(onDisk),
			sourceProof: proofOfBytes(Buffer.from(root.bytes)),
			link: {
				sourceSlot: "arch.jsonl",
				sourceIncarnation: root.binding.incarnation,
				sourceInstallation: root.binding.installation,
				destinationPath: root.archiveFamily.path,
				destinationInstallation: receipt.installation,
			},
		});
		expect(gzipSync(Buffer.from(root.bytes)).equals(onDisk)).toBe(true);
		expect(decisionRecordOf(archive, "arch.jsonl.gz").record).toMatchObject({
			disposition: "read-only",
			installation: { kind: "archive", source: { slotKey: "arch.jsonl", version: root.binding.version } },
		});
	});

	it("an archive of a live root that advanced after its binding receipt refuses changed", async () => {
		const root = await live("moved");
		advance(root.binding, root.bytes, message(2));
		const sealed = await gzipStage(root.archiveFamily, root.bytes);
		expect(
			tryWithGates([root.archiveFamily, root.binding.family], gates =>
				publishAbsent(gates, root.archiveFamily, sealed, archiveIntent(root)),
			),
		).toMatchObject({ kind: "changed", reason: expect.stringContaining("source-moved") });
		releaseStage(sealed);
		expect(fs.existsSync(root.archiveFamily.path)).toBe(false);
	});

	it("recoverPublishReceipt in a fresh process returns the archive's receipt without republishing it", async () => {
		const root = await live("fresh");
		const archiver = spawnNsChild(`
import { gzipSync } from "node:zlib";
const live = ns.resolveFamily(${JSON.stringify(root.file)}, "mutate");
const arch = ns.resolveFamily(${JSON.stringify(root.archiveFamily.path)}, "mutate");
const resolution = await ns.resolveBinding(live);
const stage = ns.createStage(arch);
const gz = gzipSync(Buffer.from(${JSON.stringify(root.bytes)}));
fs.writeSync(stage.fd, gz, 0, gz.length, 0);
const sealed = await ns.sealStage(stage, { decode: "gzip" });
const binding = resolution.receipt;
const receipt = ns.tryWithGates([arch, live], gates =>
	ns.publishAbsent(gates, arch, sealed, { kind: "archive", sessionId: binding.sessionId, reason: "archive", source: binding.version, binding }),
);
say(receipt);
// Stopped before its retirement of the live root.
process.kill(process.pid, "SIGKILL");`);
		const first = (await archiver.next()) as PublishReceipt;
		expect(await archiver.finish()).not.toBe(0);
		const before = decisionRecordOf(archive, "fresh.jsonl.gz").record;
		const bytes = fs.readFileSync(root.archiveFamily.path);
		const identity = identityOf(root.archiveFamily.path);
		const recovered = await recoverPublishReceipt(root.archiveFamily, {
			kind: "archive",
			sessionId: root.sessionId,
			sourceProof: proofOfBytes(Buffer.from(root.bytes)),
		});
		expect(recovered).toMatchObject({
			path: root.archiveFamily.path,
			proof: first.proof,
			sourceProof: proofOfBytes(Buffer.from(root.bytes)),
			installation: first.installation,
			decisionRevision: first.decisionRevision,
			link: first.link,
		});
		expect(decisionRecordOf(archive, "fresh.jsonl.gz").record).toEqual(before);
		expect(allocationLines(archive)).toHaveLength(1);
		expect(fs.readFileSync(root.archiveFamily.path).equals(bytes)).toBe(true);
		expect(identityOf(root.archiveFamily.path)).toEqual(identity);
	});

	it("publishAbsent refuses an archive whose decoded bytes differ from source", async () => {
		const root = await live("differs");
		const sealed = await gzipStage(root.archiveFamily, sessionHeader(root.sessionId) + message(9));
		expect(
			tryWithGates([root.archiveFamily, root.binding.family], gates =>
				publishAbsent(gates, root.archiveFamily, sealed, archiveIntent(root)),
			),
		).toEqual({
			kind: "changed",
			path: root.archiveFamily.path,
			reason: "the archive's decoded bytes differ from its source",
		});
		releaseStage(sealed);
		expect(fs.existsSync(root.archiveFamily.path)).toBe(false);
	});

	it("publishAbsent refuses an archive stage sealed without decode", async () => {
		const root = await live("undecoded");
		const sealed = sealedStage(root.archiveFamily, gzipSync(Buffer.from(root.bytes)));
		expect(
			tryWithGates([root.archiveFamily, root.binding.family], gates =>
				publishAbsent(gates, root.archiveFamily, sealed, archiveIntent(root)),
			),
		).toEqual({
			kind: "changed",
			path: root.archiveFamily.path,
			reason: "an archive stage must be sealed with decode gzip",
		});
		releaseStage(sealed);
		expect(fs.existsSync(root.archiveFamily.path)).toBe(false);
	});

	it("publishAbsent decodes nothing under the gate", async () => {
		const root = await live("decodes");
		let calls = 0;
		let inGate = false;
		let callsInGate = 0;
		__setJournalNsHooksForTests({
			gunzip: () => {
				calls++;
				if (inGate) callsInGate++;
				return createGunzip();
			},
		});
		const sealed = await gzipStage(root.archiveFamily, root.bytes);
		expect(calls).toBeGreaterThan(0);
		const result = tryWithGates([root.archiveFamily, root.binding.family], gates => {
			inGate = true;
			try {
				return publishAbsent(gates, root.archiveFamily, sealed, archiveIntent(root));
			} finally {
				inGate = false;
			}
		});
		releaseStage(sealed);
		expect(result).toMatchObject({ path: root.archiveFamily.path });
		expect(callsInGate).toBe(0);
	});

	it("a stage file changed after sealing is refused", async () => {
		const root = await live("swapped");
		const sealed = await gzipStage(root.archiveFamily, root.bytes);
		const file = stagePathOf(sealed);
		// The same bytes in a new file: another identity.
		fs.unlinkSync(file);
		fs.writeFileSync(file, gzipSync(Buffer.from(root.bytes)), { mode: 0o400 });
		expect(
			tryWithGates([root.archiveFamily, root.binding.family], gates =>
				publishAbsent(gates, root.archiveFamily, sealed, archiveIntent(root)),
			),
		).toEqual({ kind: "changed", path: file, reason: "the stage file changed after sealing" });
		releaseStage(sealed);
		expect(fs.existsSync(root.archiveFamily.path)).toBe(false);
	});

	it("recoverPublishReceipt refuses a substituted or rewritten archive, a file it never published, and other expected proofs", async () => {
		const sourceProofOf = (root: Live) => proofOfBytes(Buffer.from(root.bytes));
		// A different file substituted at the archive name.
		const substituted = await live("substituted");
		await archived(substituted);
		fs.unlinkSync(substituted.archiveFamily.path);
		fs.writeFileSync(substituted.archiveFamily.path, gzipSync(Buffer.from(substituted.bytes)));
		expect(
			await recoverPublishReceipt(substituted.archiveFamily, { kind: "archive", sessionId: substituted.sessionId }),
		).toEqual({ kind: "changed", path: substituted.archiveFamily.path, reason: "a different file is at the name" });

		// The installed file rewritten in place: same identity and length, other bytes.
		const rewritten = await live("rewritten");
		const receipt = await archived(rewritten);
		fs.chmodSync(rewritten.archiveFamily.path, 0o600);
		const fd = fs.openSync(rewritten.archiveFamily.path, "r+");
		fs.writeSync(fd, Buffer.from([0xff]), 0, 1, receipt.proof.length - 1);
		fs.closeSync(fd);
		expect(
			await recoverPublishReceipt(rewritten.archiveFamily, { kind: "archive", sessionId: rewritten.sessionId }),
		).toEqual({
			kind: "changed",
			path: rewritten.archiveFamily.path,
			reason: "the installed bytes differ from the recorded proof",
		});

		// A file at the name that the module never published.
		const stray = path.join(archive, "stray.jsonl.gz");
		fs.writeFileSync(stray, gzipSync(Buffer.from(sessionHeader("stray"))));
		expect(await recoverPublishReceipt(mutableFamily(stray), { kind: "archive", sessionId: "stray" })).toMatchObject({
			kind: "needs-recovery",
			path: stray,
		});
		expect(fs.existsSync(stray)).toBe(true);

		// Other expected proofs; the control with the recorded ones returns the receipt.
		const exact = await live("exact");
		const exactReceipt = await archived(exact);
		const family = exact.archiveFamily;
		const other = proofOfBytes(Buffer.from("other"));
		const expectation = { kind: "archive", sessionId: exact.sessionId } as const;
		expect(await recoverPublishReceipt(family, { ...expectation, installedProof: other })).toMatchObject({
			kind: "changed",
			reason: "the installed proof is not the expected one",
		});
		expect(await recoverPublishReceipt(family, { ...expectation, sourceProof: other })).toMatchObject({
			kind: "changed",
			reason: "the recorded source proof is not the expected one",
		});
		expect(
			await recoverPublishReceipt(family, {
				...expectation,
				installedProof: exactReceipt.proof,
				sourceProof: sourceProofOf(exact),
			}),
		).toEqual(exactReceipt);
	});
});

describe("journal-ns archive members", () => {
	let scratch: TmpDomain;
	let archive: string;

	beforeEach(() => {
		scratch = tmpDomain();
		archive = scratch.domain("archive", "archive").dir;
	});

	afterEach(() => {
		scratch.remove();
	});

	interface Tree {
		readonly childId: string;
		readonly childBytes: string;
		readonly child: BindingReceipt;
		readonly destination: PublishReceipt;
		readonly destinationFamily: FamilyRef;
		readonly memberFamily: FamilyRef;
	}

	/**
	 * A live root with one live child (a managed child, published under its admission into the root's tree), the
	 * root's archive, and the family of the child's archive copy.
	 */
	async function tree(): Promise<Tree> {
		const rootId = randomUUID();
		const childId = randomUUID();
		const rootFile = path.join(scratch.dir, "tree.jsonl");
		const rootBytes = sessionHeader(rootId) + message(1);
		const rootIncarnation = publishJournal(rootFile, rootId, rootBytes).incarnation!;
		const liveArtifacts = createInitializedDirectory(path.join(scratch.dir, "tree"), "sessions");
		if (isRefusal(liveArtifacts)) throw new Error(JSON.stringify(liveArtifacts));
		const store = treeStoreFor(new FileSessionStorage());
		if (isRefusal(store)) throw new Error(JSON.stringify(store));
		const begun = await beginTreeOperation(store, {
			rootKey: rootFile,
			rootIncarnation,
			operationId: "tree",
			kind: "carry",
			scopes: [],
		});
		if (!("record" in begun)) throw new Error(JSON.stringify(begun));
		const kidFile = path.join(scratch.dir, "tree", "kid.jsonl");
		const scope = classifySlotScope(mutableFamily(kidFile));
		if (isRefusal(scope) || scope.kind !== "managed-child") throw new Error(JSON.stringify(scope));
		const admission = await admitProducer(scope, { producerId: "kid" });
		if (admission.kind !== "admitted") throw new Error(JSON.stringify(admission));
		const childBytes = sessionHeader(childId) + message(2);
		publishJournal(kidFile, childId, childBytes, admission.capability);
		const root = await boundReceipt(rootFile);
		const child = await boundReceipt(path.join(scratch.dir, "tree", "kid.jsonl"));
		const destinationFamily = mutableFamily(path.join(archive, "tree.jsonl.gz"));
		const gz = await gzipStage(destinationFamily, rootBytes);
		const destination = published(
			tryWithGates([destinationFamily, root.family], gates =>
				publishAbsent(gates, destinationFamily, gz, {
					kind: "archive",
					sessionId: rootId,
					reason: "archive",
					source: root.version,
					binding: root,
				}),
			),
		);
		releaseStage(gz);
		const archiveArtifacts = createInitializedDirectory(path.join(archive, "tree"), "archive");
		if (isRefusal(archiveArtifacts)) throw new Error(JSON.stringify(archiveArtifacts));
		const memberFamily = mutableFamily(path.join(archive, "tree", "kid.jsonl"));
		return { childId, childBytes, child, destination, destinationFamily, memberFamily };
	}

	function publishMember(t: Tree, target: FamilyRef, sealed: SealedStage): PublishReceipt | NsRefusal {
		return tryWithGates([target, t.child.family, t.destinationFamily], gates =>
			publishAbsent(gates, target, sealed, {
				kind: "archive-member",
				sessionId: t.childId,
				source: t.child,
				destination: t.destination,
			}),
		);
	}

	it("an archive member publishes a plain sealed copy of the bound source version, with no reservation or admission, under the destination archive's artifact directory", async () => {
		const t = await tree();
		const sealed = sealedStage(t.memberFamily, t.childBytes);
		const member = published(publishMember(t, t.memberFamily, sealed));
		releaseStage(sealed);
		expect(member).toMatchObject({
			path: t.memberFamily.path,
			proof: proofOfBytes(Buffer.from(t.childBytes)),
			sourceProof: t.child.version,
			link: {
				sourceSlot: "kid.jsonl",
				sourceIncarnation: t.child.incarnation,
				sourceInstallation: t.child.installation,
				destinationPath: t.destinationFamily.path,
				destinationInstallation: t.destination.installation,
			},
		});
		expect(member.writer).toBeUndefined();
		expect(fs.readFileSync(t.memberFamily.path, "utf8")).toBe(t.childBytes);
		expect(decisionRecordOf(path.join(archive, "tree"), "kid.jsonl").record).toMatchObject({
			disposition: "read-only",
			sessionId: t.childId,
			installation: {
				kind: "archive-member",
				source: { slotKey: "kid.jsonl", incarnation: t.child.incarnation, installation: t.child.installation },
				destination: { path: t.destinationFamily.path, installation: t.destination.installation },
			},
		});
		// The live child is unchanged.
		expect(fs.readFileSync(t.child.family.path, "utf8")).toBe(t.childBytes);
	});

	it("an archive member whose stage proof differs from source.version refuses changed and publishes nothing", async () => {
		const t = await tree();
		const sealed = sealedStage(t.memberFamily, t.childBytes + message(3));
		expect(publishMember(t, t.memberFamily, sealed)).toEqual({
			kind: "changed",
			path: t.memberFamily.path,
			reason: "the archive member's stage proof differs from its source version",
		});
		releaseStage(sealed);
		expect(fs.existsSync(t.memberFamily.path)).toBe(false);
	});

	it("a source child that advanced after its binding receipt refuses changed", async () => {
		const t = await tree();
		advance(t.child, t.childBytes, message(3));
		const sealed = sealedStage(t.memberFamily, t.childBytes);
		expect(publishMember(t, t.memberFamily, sealed)).toMatchObject({
			kind: "changed",
			path: t.child.family.path,
			reason: expect.stringContaining("source-moved"),
		});
		releaseStage(sealed);
		expect(fs.existsSync(t.memberFamily.path)).toBe(false);
	});

	it("a target directory that is not the destination's artifact directory, or a destination archive replaced since its receipt, refuses changed", async () => {
		const t = await tree();
		const elsewhere = createInitializedDirectory(path.join(archive, "elsewhere"), "archive");
		if (isRefusal(elsewhere)) throw new Error(JSON.stringify(elsewhere));
		const stray = mutableFamily(path.join(archive, "elsewhere", "kid.jsonl"));
		const strayStage = sealedStage(stray, t.childBytes);
		expect(publishMember(t, stray, strayStage)).toEqual({
			kind: "changed",
			path: path.join(archive, "elsewhere"),
			reason: "the target directory is not the destination archive's artifact directory",
		});
		releaseStage(strayStage);
		expect(fs.existsSync(stray.path)).toBe(false);

		// Another file renamed over the archive name (written first, so the file system cannot reuse the inode).
		const replacement = path.join(scratch.root, "replacement.gz");
		fs.writeFileSync(replacement, gzipSync(Buffer.from(sessionHeader("replaced"))));
		replacePublished(replacement, t.destinationFamily.path);
		const sealed = sealedStage(t.memberFamily, t.childBytes);
		expect(publishMember(t, t.memberFamily, sealed)).toEqual({
			kind: "changed",
			path: t.destinationFamily.path,
			reason: "the destination archive was replaced since its receipt",
		});
		releaseStage(sealed);
		expect(fs.existsSync(t.memberFamily.path)).toBe(false);
	});

	it("recoverPublishReceipt returns an archive member's receipt with its sourceProof and link", async () => {
		const t = await tree();
		const sealed = sealedStage(t.memberFamily, t.childBytes);
		const member = published(publishMember(t, t.memberFamily, sealed));
		releaseStage(sealed);
		expect(await recoverPublishReceipt(t.memberFamily, { kind: "archive-member", sessionId: t.childId })).toEqual(
			member,
		);
	});
});

describe("journal-ns backup recovery publication", () => {
	let scratch: TmpDomain;

	beforeEach(() => {
		scratch = tmpDomain();
	});

	afterEach(() => {
		scratch.remove();
	});

	interface Lost {
		readonly sessionId: string;
		readonly primary: string;
		readonly bytes: string;
		readonly backup: string;
		readonly identity: FileIdentity;
	}

	/** A published journal whose primary moved to a `.bak` name: an active slot whose installation is absent. */
	function lost(name: string): Lost {
		const sessionId = randomUUID();
		const primary = path.join(scratch.dir, `${name}.jsonl`);
		const bytes = sessionHeader(sessionId) + message(1);
		publishJournal(primary, sessionId, bytes);
		const backup = `${primary}.1.bak`;
		fs.renameSync(primary, backup);
		return { sessionId, primary, bytes, backup, identity: identityOf(backup) };
	}

	function recoveryIntent(l: Lost, reservation: IdReservation, provenance: "recorded" | "unproven"): JournalIntent {
		const backup = { path: l.backup, provenance, identity: l.identity, proof: proofOfBytes(Buffer.from(l.bytes)) };
		return { kind: "journal", sessionId: l.sessionId, reservation, reason: "backup-recovery", backup };
	}

	function recoveryRecord(l: Lost, incarnation: string) {
		const proof = proofOfBytes(Buffer.from(l.bytes));
		return { operationId: randomUUID(), backup: { path: l.backup, identity: l.identity, proof }, incarnation };
	}

	function update(family: FamilyRef, record: DecisionRecord, next: object): void {
		const result = tryWithGates([family], gates =>
			updateBindingDecision(gates, family, expectationOf(record), next, randomUUID()),
		);
		expect(result).toMatchObject({ kind: "committed" });
	}

	it("backup-recovery publishes nothing for an unproven candidate, or without a recovery record naming it", () => {
		const l = lost("prim");
		const family = mutableFamily(l.primary);
		const reservation = reserved(l.sessionId);
		try {
			for (const provenance of ["unproven", "recorded"] as const) {
				const sealed = sealedStage(family, l.bytes);
				expect(
					tryWithGates([family], gates =>
						publishAbsent(gates, family, sealed, recoveryIntent(l, reservation, provenance)),
					),
				).toEqual({
					kind: "changed",
					path: l.primary,
					reason: "no unsettled recovery record of this slot names this backup",
				});
				releaseStage(sealed);
			}
			// An ordinary publication at the absent primary is refused too: the slot lost its file without a retirement.
			const sealed = sealedStage(family, l.bytes);
			expect(
				tryWithGates([family], gates => publishAbsent(gates, family, sealed, journal(l.sessionId, reservation))),
			).toMatchObject({ kind: "needs-recovery", path: l.primary });
			releaseStage(sealed);
		} finally {
			reservation.release();
		}
		expect(fs.existsSync(l.primary)).toBe(false);
		expect(fs.readFileSync(l.backup, "utf8")).toBe(l.bytes);
	});

	it("backup-recovery settles an active slot that lost its file when its recovery record names the candidate", () => {
		const l = lost("active");
		const family = mutableFamily(l.primary);
		const { record } = decisionRecordOf(scratch.dir, "active.jsonl");
		update(family, record, { ...bodyOf(record), recovery: recoveryRecord(l, record.incarnation!) });
		const reservation = reserved(l.sessionId);
		const sealed = sealedStage(family, l.bytes);
		const receipt = published(
			tryWithGates([family], gates =>
				publishAbsent(gates, family, sealed, recoveryIntent(l, reservation, "recorded")),
			),
		);
		releaseStage(sealed);
		reservation.release();
		expect(receipt).toMatchObject({ path: l.primary, incarnation: record.incarnation });
		expect(receipt.installation).not.toBe(record.installation!.id);
		const after = decisionRecordOf(scratch.dir, "active.jsonl").record;
		expect(after).toMatchObject({ disposition: "active", incarnation: record.incarnation });
		expect(after.recovery).toBeUndefined();
		expect(fs.readFileSync(l.primary, "utf8")).toBe(l.bytes);
		expect(fs.readFileSync(l.backup, "utf8")).toBe(l.bytes);
	});

	it("a recovery-pending slot refuses ordinary publication and settles through its backup recovery", () => {
		const l = lost("source");
		// The recovery targets a never-allocated primary, allocated with its recovery record.
		const primary = path.join(scratch.dir, "never.jsonl");
		const target: Lost = { ...l, primary };
		const family = mutableFamily(primary);
		const slot = tryWithGates([family], gates => allocateSlot(domainUnderGate(gates, family), family.slotKey));
		expect(slot).toMatchObject({ slotKey: "never.jsonl" });
		const { record } = decisionRecordOf(scratch.dir, "never.jsonl");
		const incarnation = randomUUID();
		update(family, record, {
			disposition: "recovery-pending",
			sessionId: l.sessionId,
			incarnation,
			recovery: recoveryRecord(target, incarnation),
		});
		const reservation = reserved(l.sessionId);
		try {
			const ordinary = sealedStage(family, l.bytes);
			expect(
				tryWithGates([family], gates => publishAbsent(gates, family, ordinary, journal(l.sessionId, reservation))),
			).toMatchObject({ kind: "needs-recovery", reason: "a backup recovery is pending at this slot" });
			releaseStage(ordinary);
			expect(fs.existsSync(primary)).toBe(false);

			const sealed = sealedStage(family, l.bytes);
			const receipt = published(
				tryWithGates([family], gates =>
					publishAbsent(gates, family, sealed, recoveryIntent(target, reservation, "recorded")),
				),
			);
			releaseStage(sealed);
			expect(receipt).toMatchObject({ path: primary, incarnation });
		} finally {
			reservation.release();
		}
		const after = decisionRecordOf(scratch.dir, "never.jsonl").record;
		expect(after).toMatchObject({ disposition: "active", incarnation, sessionId: l.sessionId });
		expect(after.recovery).toBeUndefined();
		expect(fs.readFileSync(primary, "utf8")).toBe(l.bytes);
		expect(fs.readFileSync(l.backup, "utf8")).toBe(l.bytes);
	});
});
