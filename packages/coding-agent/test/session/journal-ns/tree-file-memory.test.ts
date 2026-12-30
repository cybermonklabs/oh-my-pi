/**
 * The tree ledger's core rows on the file and memory stores (build plan Task 10): the shared list in
 * `test/helpers/journal-ns-tree-rows.ts` (records, admission, capture and retention, coverage, payment, retarget, fork,
 * mark retirement and exact spend), key identity, and the file adapter's multi-scope intent recovery.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	admitProducer,
	appendOwned,
	beginTreeOperation,
	bindWriter,
	checkCoverage,
	classifySlotScope,
	commitJournalMutation,
	createInitializedDirectory,
	type FamilyRef,
	type GateToken,
	isRefusal,
	JournalNsUsageError,
	type NsRefusal,
	placeOrPay,
	type ProducerCapability,
	proofOfBytes,
	readTreeScope,
	recordObservation,
	releaseStage,
	releaseWriter,
	replaceOwned,
	reserveCapture,
	resolveFamily,
	resolveTreeBinding,
	resolveTreeIntents,
	retainFrontier,
	type RetainedRef,
	retireOwned,
	sealSourceScope,
	selectForDelete,
	settleProducer,
	type TreeBinding,
	type TreeStore,
	treeStoreFor,
	tryWithGates,
	type Unknown,
	updateTitleOwned,
	withGatesResolving,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import {
	__setJournalNsNativeForTests,
	defaultJournalNsNative,
	journalNsNative,
} from "../../../src/session/journal-ns/native";
import { heldCaptureToken } from "../../../src/session/journal-ns/tree/ops";
import { __setTreeStoreFaultForTests, adapterOf } from "../../../src/session/journal-ns/tree/store";
import { FileSessionStorage, MemorySessionStorage } from "../../../src/session/session-storage";
import { serializeTitleSlot } from "../../../src/session/session-title-slot";
import {
	decisionRecordOf,
	mutableFamily,
	type NsChild,
	publishJournal,
	reserved,
	runNsChildSync,
	sealedStage,
	sessionHeader,
	spawnNsChild,
	tmpDomain,
} from "../../helpers/journal-ns";
import {
	capture,
	fileFixture,
	header,
	intentCopies,
	type ManagedChild,
	memoryFixture,
	type PublishedChild,
	record,
	stem,
	type TreeFixture,
} from "../../helpers/journal-ns-tree";
import { admitted, begin, bound, obligation, owed, treeIdOf, treeLedgerRows } from "../../helpers/journal-ns-tree-rows";

treeLedgerRows("file", async () => fileFixture(), { publishes: true });
treeLedgerRows("memory", async () => memoryFixture(), { publishes: true });

describe("journal-ns tree ledger: key identity", () => {
	it("exact spellings of keys are distinct trees", async () => {
		const fx = memoryFixture();
		const plain = "bucket/Nested/Worker.jsonl";
		const dotted = "./bucket/Nested/Worker.jsonl";
		const a = await begin(fx, plain, await fx.put(plain, header("w1")));
		const b = await begin(fx, dotted, await fx.put(dotted, header("w2")));
		expect(a.record.treeId).not.toBe(b.record.treeId);
		expect(bound(await resolveTreeBinding(fx.store, plain)).record.treeId).toBe(a.record.treeId);
		expect(bound(await resolveTreeBinding(fx.store, dotted)).record.treeId).toBe(b.record.treeId);
	});

	it("two memory stores at one path are independent", async () => {
		const first = memoryFixture(new MemorySessionStorage());
		const second = memoryFixture(new MemorySessionStorage());
		const key = "bucket/root.jsonl";
		await begin(first, key, await first.put(key, header("root")));
		await second.put(key, header("root"));
		expect(await resolveTreeBinding(second.store, key)).toEqual({ kind: "no-record" });
	});

	it("a file alias to one journal shares one record", async () => {
		const fx = fileFixture();
		try {
			const rootKey = fx.key("root.jsonl");
			const binding = await begin(fx, rootKey, await fx.put(rootKey, header("root")));
			const alias = path.join(path.dirname(path.dirname(rootKey)), "alias.jsonl");
			fs.symlinkSync(rootKey, alias);
			const viaAlias = bound(await resolveTreeBinding(fx.store, alias));
			expect(viaAlias.record.treeId).toBe(binding.record.treeId);
			expect(viaAlias.rootKey).toBe(binding.rootKey);
		} finally {
			await fx.remove();
		}
	});
});

/**
 * A child process admits a grandchild producer into `<root>/<child>/<grandchild>.jsonl` and is SIGKILLed at the
 * first occurrence of tree step `step`.
 */
async function killedAdmission(step: string) {
	const fx = fileFixture();
	const rootKey = fx.key("root.jsonl");
	await fx.put(rootKey, header("root"));
	await fx.nest(rootKey);
	const childKey = `${stem(rootKey)}/child.jsonl`;
	const capability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p-child");
	const published = await fx.publishChild(childKey, header("child"), capability);
	if (!("receipt" in published)) throw new Error(`child not published: ${JSON.stringify(published)}`);
	await fx.nest(childKey);
	const grandchild = fx.scopeOf(`${stem(childKey)}/grandchild.jsonl`) as ManagedChild;
	const child = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({
	treeStep(step: string) {
		if (step !== ${JSON.stringify(step)}) return;
		say({ step });
		holdUntilFile("/nonexistent/never");
	},
});
const family = ns.resolveFamily(${JSON.stringify(`${stem(childKey)}/grandchild.jsonl`)}, "mutate");
say({ admitted: await ns.admitProducer(ns.classifySlotScope(family), { producerId: "p-grandchild" }) });
`);
	const first = (await child.next()) as { step?: string };
	expect(first.step).toBe(step);
	await child.kill();
	return { fx, dir: path.dirname(rootKey), rootKey, childKey, grandchildKey: grandchild.childKey };
}

describe("journal-ns tree ledger: multi-scope intent recovery on file", () => {
	const rollBack = ["intent-copy", "intent-copies"];
	const rollForward = ["intent-commit", "intent-update", "intent-cleanup"];
	for (const step of [...rollBack, ...rollForward]) {
		const outcome = rollBack.includes(step) ? "rolled back" : "rolled forward";
		it(`a nested admission killed at ${step} is ${outcome} before any scope answers`, async () => {
			const { fx, dir, rootKey, childKey, grandchildKey } = await killedAdmission(step);
			try {
				const holds = (binding: unknown) =>
					bound(binding).record.producers.some(producer => producer.childKey === grandchildKey);
				const outer = await resolveTreeBinding(fx.store, rootKey);
				expect(intentCopies(dir)).toEqual([]);
				const inner = await resolveTreeBinding(fx.store, childKey);
				expect(intentCopies(dir)).toEqual([]);
				expect(intentCopies(stem(rootKey))).toEqual([]);
				if (rollBack.includes(step)) {
					expect(holds(outer)).toBe(false);
					expect(inner).toEqual({ kind: "no-record" });
				} else {
					expect(holds(outer)).toBe(true);
					expect(holds(inner)).toBe(true);
				}
			} finally {
				await fx.remove();
			}
		});
	}
});

function publishedChild(value: PublishedChild | NsRefusal | Unknown): PublishedChild {
	if (!("receipt" in value)) throw new Error(`not published: ${JSON.stringify(value)}`);
	return value;
}

/** The decision record of the slot `key` names, read from disk. */
function slotRecord(key: string) {
	return decisionRecordOf(path.dirname(key), path.basename(key)).record;
}

/** Each directory once, by its real path (a mark's `dirs` are compared as a set). */
function realDirs(dirs: readonly string[]): string[] {
	return [...new Set(dirs.map(dir => fs.realpathSync(dir)))].sort();
}

/** Run `body` with a writer bound to `key` (header `sessionId`), then release it and its reservation. */
async function withWriter<T>(
	key: string,
	sessionId: string,
	body: (writer: WriterBinding) => Promise<T>,
	admission?: ProducerCapability,
): Promise<T> {
	const reservation = reserved(sessionId);
	try {
		const writer = await bindWriter({
			path: key,
			sessionId,
			reservation,
			mode: "owner",
			...(admission ? { admission } : {}),
		});
		if (isRefusal(writer)) throw new Error(`${key} not bound: ${JSON.stringify(writer)}`);
		try {
			return await body(writer);
		} finally {
			releaseWriter(writer);
		}
	} finally {
		reservation.release();
	}
}

/**
 * A second process runs `op` (a tree commit; it sees `scopeOf(key)`) and is SIGKILLed at the first tree step `step`
 * whose detail ends with `detail`.
 */
async function killedTreeCommit(op: string, step: string, detail = ""): Promise<void> {
	const child = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({
	treeStep(step: string, detail: string) {
		if (step !== ${JSON.stringify(step)} || !detail.endsWith(${JSON.stringify(detail)})) return;
		say({ step });
		holdUntilFile("/nonexistent/never");
	},
});
const scopeOf = (key: string) => ns.classifySlotScope(ns.resolveFamily(key, "mutate"));
void scopeOf;
${op}
say({ finished: true });
`);
	expect(await child.next()).toEqual({ step });
	await child.kill();
}

/** Seal epoch 1 of `rootKey`'s tree, reached through the store of the managed child `childKey`. */
function sealOp(rootKey: string, childKey: string): string {
	return `
const binding = await ns.resolveTreeBinding(scopeOf(${JSON.stringify(childKey)}).store, ${JSON.stringify(rootKey)});
await ns.sealSourceScope(binding, 1);`;
}

/** A process that holds the gate of `dir` until `release` exists. */
function gateHolder(dir: string, release: string): NsChild {
	return spawnNsChild(`
ns.tryWithGates([ns.resolveDirectory(${JSON.stringify(dir)}, "mutate")], () => {
	say("held");
	holdUntilFile(${JSON.stringify(release)});
});
say("released");
`);
}

describe("journal-ns tree ledger on file: writer receipts and owned placement", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		__setJournalNsHooksForTests(undefined);
		await fx.remove();
	});

	it("commitJournalMutation on file is appendOwned's receipt", async () => {
		const key = fx.key("solo.jsonl");
		const text = header("solo");
		await fx.put(key, text);
		const bytes = record("a") + record("b");
		await withWriter(key, "solo", async writer => {
			const pending: string[] = [];
			__setJournalNsHooksForTests({
				afterWritePending(file) {
					const write = slotRecord(file).write;
					if (write) pending.push(write.operationId);
				},
			});
			const receipt = await commitJournalMutation(fx.store, key, Buffer.from(bytes), writer);
			__setJournalNsHooksForTests(undefined);
			if ("kind" in receipt) throw new Error(`not committed: ${JSON.stringify(receipt)}`);
			// The same mutation: the pending write record named this ID, and the boundary is the appended record's end.
			expect(pending).toEqual([receipt.mutationId]);
			expect(receipt.predecessor).toEqual(proofOfBytes(Buffer.from(text)));
			expect(receipt.committed).toEqual(proofOfBytes(Buffer.from(text + bytes)));
			expect(receipt.recordBoundary).toBe(Buffer.byteLength(text + bytes));
			expect(await fx.read(key)).toBe(text + bytes);
			expect(appendOwned(writer, Buffer.from(record("c")))).toMatchObject({ predecessor: receipt.committed });
		});
		const capability: ProducerCapability = {
			__brand: "ProducerCapability",
			producerId: "p",
			capabilityId: "c",
			childKey: key,
			scopes: [],
		};
		expect(await commitJournalMutation(fx.store, key, Buffer.from(record("x")), capability)).toMatchObject({
			kind: "unsupported",
		});
		expect(await fx.read(key)).toBe(text + bytes + record("c"));
	});

	it("placeOrPay extend-owned appends the owed suffix through the writer, then pays by coverage", async () => {
		const { rootKey, binding, text } = await owed(fx);
		const diverged = fx.key("diverged.jsonl");
		await fx.put(diverged, header("s1") + record("x"));
		await withWriter(diverged, "s1", async writer => {
			expect(await placeOrPay(binding, "ob1", { kind: "extend-owned", writer })).toMatchObject({
				kind: "divergent",
			});
		});
		expect(await fx.read(diverged)).toBe(header("s1") + record("x"));
		const target = fx.key("t1.jsonl");
		await fx.put(target, header("s1") + record("a"));
		await withWriter(target, "s1", async writer => {
			expect((await placeOrPay(binding, "ob1", { kind: "extend-owned", writer })).kind).toBe("paid");
		});
		expect(await fx.read(target)).toBe(text);
		expect(bound(await resolveTreeBinding(fx.store, rootKey)).record.obligations[0]!.status).toBe("paid");
	});
});

interface ChildTree {
	readonly rootKey: string;
	readonly c1: string;
	readonly c2: string;
	readonly capability: ProducerCapability;
}

/** A root with a record, a published managed child `c1` (producer `p1`) and a published `c2` whose `p2` settled. */
async function childTree(fx: TreeFixture): Promise<ChildTree> {
	const rootKey = fx.key("root.jsonl");
	const incarnation = await fx.put(rootKey, header("root"));
	await fx.nest(rootKey);
	await begin(fx, rootKey, incarnation);
	const c1 = `${stem(rootKey)}/c1.jsonl`;
	const capability = await admitted(fx.scopeOf(c1) as ManagedChild, "p1");
	publishedChild(await fx.publishChild(c1, header("c1"), capability));
	const c2 = `${stem(rootKey)}/c2.jsonl`;
	const holder = await admitted(fx.scopeOf(c2) as ManagedChild, "p2");
	const first = publishedChild(await fx.publishChild(c2, header("c2"), holder));
	const frontier = await capture(fx, c2, first.incarnation, header("c2"));
	expect(await settleProducer(holder, { kind: "published", receipt: first.receipt, frontier })).toEqual({
		kind: "settled",
	});
	return { rootKey, c1, c2, capability };
}

describe("journal-ns tree ledger on file: child write after an interrupted tree commit", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		await fx.remove();
	});

	/** `c1`'s writer is bound first; after `kill`, its `appendOwned` is the first operation of this process. */
	async function firstAppend(tree: ChildTree, kill: () => Promise<void>) {
		return withWriter(
			tree.c1,
			"c1",
			async writer => {
				await kill();
				return appendOwned(writer, Buffer.from(record("after")));
			},
			tree.capability,
		);
	}

	function noCopyOrMark(tree: ChildTree): void {
		expect(intentCopies(path.dirname(tree.rootKey))).toEqual([]);
		expect(slotRecord(tree.c1).pendingTreeIntent).toBeUndefined();
		expect(slotRecord(tree.c2).pendingTreeIntent).toBeUndefined();
	}

	const revokeOp = (tree: ChildTree) => `
const recovered = await ns.admitProducer(scopeOf(${JSON.stringify(tree.c1)}), { producerId: "p1" });
await ns.rebindProducer(recovered.capability, scopeOf(${JSON.stringify(tree.c2)}));`;

	it("child write after an interrupted tree commit: seal case refuses sealed-epoch", async () => {
		const tree = await childTree(fx);
		const outcome = await firstAppend(tree, () => killedTreeCommit(sealOp(tree.rootKey, tree.c1), "intent-commit"));
		expect(outcome).toMatchObject({ kind: "not-admitted", reason: "sealed-epoch" });
		expect(await fx.read(tree.c1)).toBe(header("c1"));
		noCopyOrMark(tree);
	});

	it("child write after an interrupted tree commit: revoke case refuses revoked", async () => {
		const tree = await childTree(fx);
		const outcome = await firstAppend(tree, () => killedTreeCommit(revokeOp(tree), "intent-commit"));
		expect(outcome).toMatchObject({ kind: "not-admitted", reason: "revoked" });
		expect(await fx.read(tree.c1)).toBe(header("c1"));
		noCopyOrMark(tree);
	});

	it("child write after an interrupted tree commit: killed after the marks, before the rename, the append succeeds", async () => {
		const tree = await childTree(fx);
		for (const op of [sealOp(tree.rootKey, tree.c1), revokeOp(tree)]) {
			const before = (await fx.read(tree.c1))!;
			const outcome = await firstAppend(tree, () => killedTreeCommit(op, "intent-marks"));
			expect(isRefusal(outcome)).toBe(false);
			expect(await fx.read(tree.c1)).toBe(before + record("after"));
			expect(slotRecord(tree.c1).capability).toMatchObject({ producerId: "p1", state: "admitted" });
			noCopyOrMark(tree);
		}
	});

	it("child write after an interrupted tree commit: a held named gate makes the append busy", async () => {
		const tree = await childTree(fx);
		const release = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-release-")), "release");
		let holder: NsChild | undefined;
		try {
			const outcome = await firstAppend(tree, async () => {
				await killedTreeCommit(sealOp(tree.rootKey, tree.c1), "intent-commit");
				// The root's directory is named by the mark, not by the child's route.
				holder = gateHolder(path.dirname(tree.rootKey), release);
				expect(await holder.next()).toBe("held");
			});
			expect(outcome).toMatchObject({ kind: "busy" });
			expect(await fx.read(tree.c1)).toBe(header("c1"));
			expect(slotRecord(tree.c1).pendingTreeIntent).toBeDefined();
		} finally {
			fs.writeFileSync(release, "");
			if (holder) {
				expect(await holder.next()).toBe("released");
				await holder.finish();
			}
			fs.rmSync(path.dirname(release), { recursive: true, force: true });
		}
	});
});

interface GrandchildTree {
	readonly rootKey: string;
	readonly childKey: string;
	readonly grandchildKey: string;
	readonly capability: ProducerCapability;
	readonly text: string;
	readonly dirs: readonly string[];
}

/**
 * `<root>/<child>/<grandchild>.jsonl`: the child published with producer `p-child`, the grandchild with
 * `p-grandchild`. A seal of `<root>`'s epoch marks both child slots; its intent names the root's directory (the scope
 * record), `<root>/` (the child's slot) and `<root>/<child>/` (the grandchild's slot).
 */
async function grandchildTree(fx: TreeFixture): Promise<GrandchildTree> {
	const rootKey = fx.key("root.jsonl");
	const incarnation = await fx.put(rootKey, header("root"));
	await fx.nest(rootKey);
	await begin(fx, rootKey, incarnation);
	const childKey = `${stem(rootKey)}/child.jsonl`;
	const childCapability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p-child");
	publishedChild(await fx.publishChild(childKey, header("child"), childCapability));
	await fx.nest(childKey);
	const grandchildKey = `${stem(childKey)}/grandchild.jsonl`;
	const capability = await admitted(fx.scopeOf(grandchildKey) as ManagedChild, "p-grandchild");
	const text = header("grandchild") + record("a");
	publishedChild(await fx.publishChild(grandchildKey, text, capability));
	const dirs = [path.dirname(rootKey), stem(rootKey), stem(childKey)];
	return { rootKey, childKey, grandchildKey, capability, text, dirs };
}

describe("journal-ns tree ledger on file: marked replacement through the gated entry point", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		await fx.remove();
	});

	/** Bind the grandchild, kill the second process with `kill`, then run `body` with a successor stage. */
	async function replacing(
		tree: GrandchildTree,
		kill: () => Promise<void>,
		body: (replace: (gates: GateToken) => unknown, writer: WriterBinding) => Promise<void>,
	): Promise<void> {
		await withWriter(
			tree.grandchildKey,
			"grandchild",
			async writer => {
				await kill();
				const stage = sealedStage(mutableFamily(tree.grandchildKey), tree.text + record("replaced"));
				try {
					await body(gates => replaceOwned(gates, writer, stage, proofOfBytes(Buffer.from(tree.text))), writer);
				} finally {
					releaseStage(stage);
				}
			},
			tree.capability,
		);
	}

	function noCopyOrMark(tree: GrandchildTree): void {
		for (const dir of tree.dirs) expect({ dir, copies: intentCopies(dir) }).toEqual({ dir, copies: [] });
		expect(slotRecord(tree.grandchildKey).pendingTreeIntent).toBeUndefined();
		expect(slotRecord(tree.childKey).pendingTreeIntent).toBeUndefined();
	}

	async function epochState(tree: GrandchildTree): Promise<string | undefined> {
		const binding = bound(await resolveTreeBinding(fx.store, tree.rootKey));
		return binding.record.epochs.find(entry => entry.epoch === 1)?.state;
	}

	const marked = [
		["(c)", "after the marks", "intent-marks", ""],
		["(d)", "after the commit rename", "intent-commit", ""],
		["(e)", "after the first record update", "intent-update", "root.jsonl"],
	] as const;
	for (const [label, point, step, detail] of marked) {
		const forward = step !== "intent-marks";
		it(`marked replacement case ${label}: killed ${point}, the gated commit never runs and resolution ${forward ? "rolls forward" : "rolls back"}`, async () => {
			const tree = await grandchildTree(fx);
			const family = mutableFamily(tree.grandchildKey);
			await replacing(
				tree,
				() => killedTreeCommit(sealOp(tree.rootKey, tree.grandchildKey), step, detail),
				async replace => {
					const version = slotRecord(tree.grandchildKey).version;
					let ran = false;
					const refused = tryWithGates([family], gates => {
						ran = true;
						return replace(gates);
					});
					expect(ran).toBe(false);
					if (!isRefusal(refused) || refused.kind !== "pending-tree-intent") {
						throw new Error(`not pending: ${JSON.stringify(refused)}`);
					}
					expect(realDirs(refused.dirs)).toEqual(realDirs(tree.dirs));
					expect(await fx.read(tree.grandchildKey)).toBe(tree.text);
					expect(slotRecord(tree.grandchildKey).version).toEqual(version);
					// Every gate was released: a third process takes them all.
					const took = runNsChildSync(`
say(ns.tryWithGates(${JSON.stringify(tree.dirs)}.map((dir: string) => ns.resolveDirectory(dir, "mutate")), () => "took"));`);
					expect(took).toEqual(["took"]);
					const retried = withGatesResolving([family], replace);
					if (forward) {
						expect(retried).toMatchObject({ kind: "not-admitted", reason: "sealed-epoch" });
						expect(await fx.read(tree.grandchildKey)).toBe(tree.text);
					} else {
						expect(isRefusal(retried) ? retried : "replaced").toBe("replaced");
						expect(await fx.read(tree.grandchildKey)).toBe(tree.text + record("replaced"));
					}
				},
			);
			noCopyOrMark(tree);
			expect(await epochState(tree)).toBe(forward ? "sealed" : "open");
		});
	}

	it("marked replacement cases (a) and (f): no mark, the replacement runs at once, and the root's next read resolves the copy", async () => {
		for (const [step, detail, sealed] of [
			["intent-copy", "", false],
			["intent-update", "grandchild.jsonl", true],
		] as const) {
			const tree = await grandchildTree(fx);
			await replacing(
				tree,
				() => killedTreeCommit(sealOp(tree.rootKey, tree.grandchildKey), step, detail),
				async replace => {
					expect(slotRecord(tree.grandchildKey).pendingTreeIntent).toBeUndefined();
					const outcome = tryWithGates([mutableFamily(tree.grandchildKey)], replace);
					if (sealed) {
						expect({ step, outcome }).toMatchObject({
							step,
							outcome: { kind: "not-admitted", reason: "sealed-epoch" },
						});
					} else {
						expect({ step, outcome: isRefusal(outcome) ? outcome : "replaced" }).toEqual({
							step,
							outcome: "replaced",
						});
					}
				},
			);
			expect(intentCopies(path.dirname(tree.rootKey)).length).toBe(1);
			expect(await epochState(tree)).toBe(sealed ? "sealed" : "open");
			noCopyOrMark(tree);
			await fx.remove();
			fx = fileFixture();
		}
	});

	it("marked replacement case (b): a two-scope intent killed after its other copy leaves no mark; the root's next read rolls it back", async () => {
		// A seal changes one scope record, so it has one copy; a nested admission writes the root's and the child's
		// records, so it has the innermost copy and one other.
		const tree = await grandchildTree(fx);
		const sibling = `${stem(tree.childKey)}/sibling.jsonl`;
		await replacing(
			tree,
			() =>
				killedTreeCommit(
					`await ns.admitProducer(scopeOf(${JSON.stringify(sibling)}), { producerId: "p-sibling" });`,
					"intent-copies",
				),
			async replace => {
				expect(intentCopies(path.dirname(tree.rootKey)).length + intentCopies(stem(tree.rootKey)).length).toBe(2);
				expect(slotRecord(tree.grandchildKey).pendingTreeIntent).toBeUndefined();
				const outcome = tryWithGates([mutableFamily(tree.grandchildKey)], replace);
				expect(isRefusal(outcome) ? outcome : "replaced").toBe("replaced");
			},
		);
		const outer = bound(await resolveTreeBinding(fx.store, tree.rootKey));
		expect(outer.record.producers.some(producer => producer.producerId === "p-sibling")).toBe(false);
		noCopyOrMark(tree);
		expect(await fx.read(tree.grandchildKey)).toBe(tree.text + record("replaced"));
	});

	it("marked replacement version case: an append between the resolution and the retry makes the retry refuse changed", async () => {
		const tree = await grandchildTree(fx);
		const family = mutableFamily(tree.grandchildKey);
		await replacing(
			tree,
			() => killedTreeCommit(sealOp(tree.rootKey, tree.grandchildKey), "intent-marks"),
			async (replace, writer) => {
				expect(tryWithGates([family], replace)).toMatchObject({ kind: "pending-tree-intent" });
				expect(resolveTreeIntents([family])).toBe("resolved");
				// The seam: the journal advances after the resolution, before the retry.
				expect(isRefusal(appendOwned(writer, Buffer.from(record("moved"))))).toBe(false);
				expect(tryWithGates([family], replace)).toMatchObject({ kind: "changed" });
			},
		);
		expect(await fx.read(tree.grandchildKey)).toBe(tree.text + record("moved"));
		noCopyOrMark(tree);
	});

	it("marked replacement contention case: a third process holding the root's gate makes resolution busy", async () => {
		const tree = await grandchildTree(fx);
		const family = mutableFamily(tree.grandchildKey);
		const release = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "omp-ns-release-")), "release");
		await replacing(
			tree,
			() => killedTreeCommit(sealOp(tree.rootKey, tree.grandchildKey), "intent-commit"),
			async () => {
				const held = gateHolder(path.dirname(tree.rootKey), release);
				try {
					expect(await held.next()).toBe("held");
					expect(resolveTreeIntents([family])).toMatchObject({ kind: "busy" });
					expect(slotRecord(tree.grandchildKey).pendingTreeIntent).toBeDefined();
					expect(slotRecord(tree.childKey).pendingTreeIntent).toBeDefined();
					expect(intentCopies(path.dirname(tree.rootKey)).length).toBe(1);
				} finally {
					fs.writeFileSync(release, "");
					expect(await held.next()).toBe("released");
					await held.finish();
				}
			},
		);
		expect(resolveTreeIntents([family])).toBe("resolved");
		noCopyOrMark(tree);
		fs.rmSync(path.dirname(release), { recursive: true, force: true });
	});

	it("marked replacement broken-route case: a mark without its innermost copy, or whose copy omits its record, is needs-recovery", async () => {
		for (const broken of ["missing", "unlisted"] as const) {
			const tree = await grandchildTree(fx);
			const family = mutableFamily(tree.grandchildKey);
			await replacing(
				tree,
				() => killedTreeCommit(sealOp(tree.rootKey, tree.grandchildKey), "intent-marks"),
				async replace => {
					const intentPath = slotRecord(tree.grandchildKey).pendingTreeIntent!.intentPath;
					if (broken === "missing") {
						fs.rmSync(intentPath);
					} else {
						const copy = JSON.parse(fs.readFileSync(intentPath, "utf8")) as { children: { name: string }[] };
						copy.children = copy.children.filter(child => child.name !== "grandchild.jsonl");
						fs.writeFileSync(intentPath, `${JSON.stringify(copy)}\n`);
					}
					const reason = broken === "missing" ? "innermost copy is missing" : "does not list this record";
					expect({ broken, resolved: resolveTreeIntents([family]) }).toMatchObject({
						broken,
						resolved: { kind: "needs-recovery", reason: expect.stringContaining(reason) },
					});
					expect({ broken, retried: withGatesResolving([family], replace) }).toMatchObject({
						broken,
						retried: { kind: "needs-recovery" },
					});
				},
			);
			expect(await fx.read(tree.grandchildKey)).toBe(tree.text);
			await fx.remove();
			fx = fileFixture();
		}
	});

	it("marked replacement usage case: resolveTreeIntents inside a gated commit is a usage error", async () => {
		const tree = await grandchildTree(fx);
		const family = mutableFamily(tree.grandchildKey);
		expect(() => tryWithGates([family], () => resolveTreeIntents([family]))).toThrow(JournalNsUsageError);
	});
});

function ok<T extends object>(value: T | NsRefusal | Unknown): T {
	if (isRefusal(value) || ("kind" in value && value.kind === "unknown")) {
		throw new Error(`refused: ${JSON.stringify(value)}`);
	}
	return value as T;
}

for (const [kind, factory] of [
	["file", fileFixture],
	["memory", memoryFixture],
] as const) {
	describe(`journal-ns tree ledger on ${kind}: a cancellation is proven inside its commit (design L1.4)`, () => {
		let fx: TreeFixture;
		beforeEach(() => {
			fx = factory();
		});
		afterEach(async () => {
			__setTreeStoreFaultForTests(undefined);
			await fx.remove();
		});

		it("a first publication landing between the cancellation's check and its commit is not settled cancelled", async () => {
			const rootKey = fx.key("r1.jsonl");
			await fx.put(rootKey, header("r1"));
			await fx.nest(rootKey);
			const childKey = `${stem(rootKey)}/c1.jsonl`;
			const scope = fx.scopeOf(childKey) as ManagedChild;
			const capability = await admitted(scope, "p1");
			const text = header("c1") + record("x");
			let raced: unknown;
			let racing: Promise<unknown> | undefined;
			let armed = true;
			if (fx.kind === "memory") {
				// The producer's own first write runs while the cancellation awaits its tree read.
				__setTreeStoreFaultForTests({
					read: (_namespace, what) => {
						if (armed && what === scope.chain[0]!.rootKey) {
							armed = false;
							racing = fx.publishChild(childKey, text, capability);
						}
						return false;
					},
				});
			} else {
				// The producer (another process, same producer ID) publishes before the cancellation takes its gates.
				__setTreeStoreFaultForTests({
					write: () => {
						if (!armed) return false;
						armed = false;
						raced = runNsChildSync(`
const family = ns.resolveFamily(${JSON.stringify(childKey)}, "mutate");
const scope = ns.classifySlotScope(family);
const again = await ns.admitProducer(scope, { producerId: "p1" });
if (again.kind !== "admitted") { say({ again }); process.exit(0); }
const reservation = reserveOrStop("c1");
const stage = ns.createStage(family);
const bytes = Buffer.from(${JSON.stringify(text)});
fs.writeSync(stage.fd, bytes, 0, bytes.length, 0);
const sealed = ns.sealStageSync(stage);
const dirs = scope.chain.map((entry: { rootKey: string }) => ns.resolveDirectory(path.dirname(entry.rootKey), "mutate"));
const published = ns.tryWithGates([family, ...dirs], (gates: unknown) =>
	ns.publishAbsent(gates, family, sealed, { kind: "journal", sessionId: "c1", reservation, reason: "carry", admission: again.capability }),
);
say(ns.isRefusal(published) ? { refused: published } : "published");`);
						return false;
					},
				});
			}
			const settled = await settleProducer(capability, { kind: "cancelled" });
			__setTreeStoreFaultForTests(undefined);
			if (racing) raced = await racing;
			expect(armed).toBe(false);
			expect(await fx.read(childKey)).toBe(text);
			expect({ settled: settled.kind, raced }).not.toMatchObject({ settled: "settled" });
		});
	});
}

describe("journal-ns tree ledger on memory: another session's journal at a key is a new journal (design I)", () => {
	it("another session's journal written over the key gets a new incarnation", async () => {
		const fx = memoryFixture();
		const rootKey = fx.key("root.jsonl");
		const inc = await fx.put(rootKey, header("first") + record("a"));
		expect(await fx.put(rootKey, header("second"))).not.toBe(inc);
		// The same session's rewrite keeps it.
		const same = await fx.put(rootKey, header("second") + record("b"));
		expect(await fx.put(rootKey, header("second") + record("c"))).toBe(same);
	});

	it("beginTreeOperation for another session's journal at the key does not return the old tree", async () => {
		const fx = memoryFixture();
		const rootKey = fx.key("root.jsonl");
		const inc = await fx.put(rootKey, header("first") + record("a"));
		const old = await begin(fx, rootKey, inc);
		const next = await fx.put(rootKey, header("second"));
		const started = await beginTreeOperation(fx.store, {
			rootKey,
			rootIncarnation: next,
			operationId: "op-second",
			kind: "copy",
			scopes: [],
		});
		expect(treeIdOf(started)).not.toBe(old.record.treeId);
	});
});

/** The kind of a module delete's refusal, or "retired"; `admission` binds a managed child. */
async function deleteKind(file: string, sessionId: string, admission?: ProducerCapability): Promise<string> {
	const selection = await selectForDelete(file, sessionId);
	if (isRefusal(selection)) return selection.kind;
	const held = reserved(sessionId);
	try {
		const writer = await bindWriter({
			path: file,
			sessionId,
			reservation: held,
			mode: "maintenance",
			...(admission ? { admission } : {}),
		});
		if (isRefusal(writer)) return writer.kind;
		const retired = tryWithGates([mutableFamily(file)], gates =>
			retireOwned(gates, writer, { kind: "delete", selection }),
		);
		if (!isRefusal(retired)) return "retired";
		// A refused delete keeps the binding: release it, so a later delete of the same file can bind again.
		releaseWriter(writer);
		return retired.kind;
	} finally {
		held.release();
	}
}

describe("journal-ns tree ledger on file: retirement of a child the tree still owes (design L1.2, C1.3)", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		await fx.remove();
	});

	it("a child in a sealed cut with no captured frontier does not delete", async () => {
		const rootKey = fx.key("root.jsonl");
		await begin(fx, rootKey, await fx.put(rootKey, header("root")));
		await fx.nest(rootKey);
		const key = `${stem(rootKey)}/c1.jsonl`;
		const capability = await admitted(fx.scopeOf(key) as ManagedChild, "p1");
		publishedChild(await fx.publishChild(key, header("c1"), capability));
		// The maintenance binding is taken before the seal, with the capability current then.
		const selection = ok(await selectForDelete(key, "c1"));
		const held = reserved("c1");
		try {
			const writer = ok(
				await bindWriter({
					path: key,
					sessionId: "c1",
					reservation: held,
					mode: "maintenance",
					admission: capability,
				}),
			);
			const sealed = await sealSourceScope(bound(await resolveTreeBinding(fx.store, rootKey)), 1);
			expect(sealed.kind === "sealed" && sealed.inCut).toEqual(["p1"]);
			const retired = tryWithGates([mutableFamily(key)], gates =>
				retireOwned(gates, writer, { kind: "delete", selection }),
			);
			const deleted = isRefusal(retired) ? retired.kind : "retired";
			// A refused retirement leaves the binding live: release it.
			if (isRefusal(retired)) releaseWriter(writer);
			expect({ deleted, kept: await fx.read(key) }).not.toEqual({ deleted: "retired", kept: undefined });
		} finally {
			held.release();
		}
	});

	it("an admitted child that the tree does not yet owe deletes", async () => {
		const rootKey = fx.key("root.jsonl");
		await begin(fx, rootKey, await fx.put(rootKey, header("root")));
		await fx.nest(rootKey);
		const key = `${stem(rootKey)}/c2.jsonl`;
		const capability = await admitted(fx.scopeOf(key) as ManagedChild, "p2");
		publishedChild(await fx.publishChild(key, header("c2"), capability));
		expect(await deleteKind(key, "c2", capability)).toBe("retired");
		expect(await fx.read(key)).toBeUndefined();
	});
});

/** A title slot line (256 bytes) holding `title`. */
function titleSlot(title: string): string {
	return serializeTitleSlot({ title, source: "user", updatedAt: new Date(0).toISOString() });
}

describe("journal-ns tree ledger on file: a capture reservation protects the source version (design C1.1)", () => {
	let fx: TreeFixture;
	/** The reservations the cases hold: a reservation whose holder drops it releases itself (C1.1). */
	let kept: object[] = [];
	beforeEach(() => {
		fx = fileFixture();
		kept = [];
	});
	afterEach(async () => {
		await fx.remove();
	});

	/** A journal at `s1.jsonl` and a capture of it reserved, not yet retained and held by the case. */
	async function reservedSource(text: (sessionId: string) => string) {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const bytes = text(sessionId);
		const incarnation = publishJournal(key, sessionId, bytes).incarnation!;
		const version = proofOfBytes(Buffer.from(bytes));
		kept.push(ok(await reserveCapture(fx.store, { key, incarnation, version })) as object);
		return { sessionId, key, text: bytes };
	}

	/** Run `body` with an owner binding of `key`. */
	async function owning<T>(key: string, sessionId: string, body: (writer: WriterBinding) => T): Promise<T> {
		const held = reserved(sessionId);
		try {
			const writer = ok(await bindWriter({ path: key, sessionId, reservation: held, mode: "owner" }));
			try {
				return body(writer);
			} finally {
				releaseWriter(writer);
			}
		} finally {
			held.release();
		}
	}

	it("with no capture reservation the source deletes", async () => {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		await fx.put(key, header(sessionId) + record("a"));
		expect(await deleteKind(key, sessionId)).toBe("retired");
		expect(fs.existsSync(key)).toBe(false);
	});

	it("a reserved, not yet retained capture makes the source's delete refuse", async () => {
		const { sessionId, key } = await reservedSource(id => header(id) + record("a"));
		const deleted = await deleteKind(key, sessionId);
		expect({ deleted, present: fs.existsSync(key) }).not.toEqual({ deleted: "retired", present: false });
	});

	it("a capture whose directory flush fails holds nothing: the source's next retirement proceeds", async () => {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const bytes = header(sessionId) + record("a");
		const incarnation = publishJournal(key, sessionId, bytes).incarnation!;
		const version = proofOfBytes(Buffer.from(bytes));
		__setJournalNsHooksForTests({
			treeStep(step) {
				if (step !== "capture-flush") return;
				throw Object.assign(new Error("the directory flush failed"), { code: "EIO" });
			},
		});
		let answer: unknown;
		try {
			answer = await reserveCapture(fx.store, { key, incarnation, version });
		} finally {
			__setJournalNsHooksForTests(undefined);
		}
		expect(isRefusal(answer) ? "refused" : JSON.stringify(answer)).toBe("refused");
		expect(reservationsBeside(key)).toEqual([]);
		expect(await deleteKind(key, sessionId)).toBe("retired");
		expect(fs.existsSync(key)).toBe(false);
	});

	it("a capture reservation its caller drops releases itself: the source's delete proceeds", async () => {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const bytes = header(sessionId) + record("a");
		const incarnation = publishJournal(key, sessionId, bytes).incarnation!;
		const version = proofOfBytes(Buffer.from(bytes));
		// The handle never leaves this call, so nothing holds it once the call returns.
		await (async () => {
			ok(await reserveCapture(fx.store, { key, incarnation, version }));
		})();
		// Control: the reservation was recorded, so the check below can fail.
		expect(reservationsBeside(key)).toHaveLength(1);
		// No fake clock drives a collection: the loop waits on the reservation going, not on a duration.
		const deadline = Date.now() + 20_000;
		while (reservationsBeside(key).length > 0 && Date.now() < deadline) {
			Bun.gc(true);
			await Bun.sleep(10);
		}
		expect(reservationsBeside(key)).toEqual([]);
		expect(await deleteKind(key, sessionId)).toBe("retired");
		expect(fs.existsSync(key)).toBe(false);
	});

	it("a reserved, not yet retained capture makes the source's replacement refuse", async () => {
		const { sessionId, key, text } = await reservedSource(id => header(id) + record("a"));
		const replaced = await owning(key, sessionId, writer => {
			const stage = sealedStage(mutableFamily(key), text + record("b"));
			try {
				return tryWithGates([mutableFamily(key)], gates =>
					replaceOwned(gates, writer, stage, writer.receipt.version),
				);
			} finally {
				releaseStage(stage);
			}
		});
		const outcome = isRefusal(replaced) ? replaced.kind : "replaced";
		expect({ outcome, text: fs.readFileSync(key, "utf8") }).toEqual({ outcome: "changed", text });
	});

	it("a reserved, not yet retained capture makes the source's title edit refuse", async () => {
		const { sessionId, key, text } = await reservedSource(id => titleSlot("old") + sessionHeader(id) + record("a"));
		const edited = await owning(key, sessionId, writer =>
			updateTitleOwned(writer, { offset: 0, bytes: Buffer.from(titleSlot("new")) }),
		);
		const outcome = isRefusal(edited) ? edited.kind : "edited";
		expect({ outcome, text: fs.readFileSync(key, "utf8") }).toEqual({ outcome: "changed", text });
	});

	it("a retained capture releases its reservation: the source's replacement proceeds", async () => {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const text = header(sessionId) + record("a");
		await capture(fx, key, await fx.put(key, text), text);
		const replaced = await owning(key, sessionId, writer => {
			const stage = sealedStage(mutableFamily(key), text + record("b"));
			try {
				return tryWithGates([mutableFamily(key)], gates =>
					replaceOwned(gates, writer, stage, writer.receipt.version),
				);
			} finally {
				releaseStage(stage);
			}
		});
		expect(isRefusal(replaced) ? replaced : "replaced").toBe("replaced");
		expect(fs.readFileSync(key, "utf8")).toBe(text + record("b"));
	});

	/** A published journal, a capture of it reserved and held by the case, and the bytes it captured. */
	async function capturedSource() {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const text = header(sessionId) + record("a");
		const incarnation = publishJournal(key, sessionId, text).incarnation!;
		const capture = ok(
			await reserveCapture(fx.store, { key, incarnation, version: proofOfBytes(Buffer.from(text)) }),
		);
		kept.push(capture as object);
		return { sessionId, key, text, incarnation, capture };
	}

	async function* bytesOf(text: string) {
		yield Buffer.from(text);
	}

	it("a live capture retains exactly its recorded bytes (control)", async () => {
		const { key, text, incarnation, capture } = await capturedSource();
		const ref = await retainFrontier(capture, bytesOf(text));
		expect(ref).toMatchObject({ originKey: key, incarnation, proof: proofOfBytes(Buffer.from(text)) });
	});

	it("a capture a refused retention spent is refused when it is replayed after the source is deleted", async () => {
		const { sessionId, key, text, capture } = await capturedSource();
		// The first call spends the capture: its reservation is released whether it retained or refused.
		const first = await retainFrontier(capture, bytesOf("bytes that are not the captured version"));
		expect(isRefusal(first) ? first.kind : "retained").toBe("changed");
		expect(await deleteKind(key, sessionId)).toBe("retired");
		const replay = await retainFrontier(capture, bytesOf(text));
		expect({
			source: fs.existsSync(key),
			replay: isRefusal(replay) ? replay.kind : "retained",
			reason: isRefusal(replay) && "reason" in replay ? replay.reason : "",
		}).toEqual({
			source: false,
			replay: "changed",
			reason: "the capture was already retained or refused: capture the source again",
		});
	});

	it("a capture a retention spent is refused when it is replayed while its source is still there", async () => {
		const { key, text, capture } = await capturedSource();
		const ref = await retainFrontier(capture, bytesOf(text));
		expect(isRefusal(ref) ? ref.kind : "retained").toBe("retained");
		const replay = await retainFrontier(capture, bytesOf(text));
		expect({ source: fs.existsSync(key), replay: isRefusal(replay) ? replay.kind : "retained" }).toEqual({
			source: true,
			replay: "changed",
		});
	});

	// The second layer, called directly: no caller of the module reaches it with a missing token, because
	// `retainFrontier` refuses a spent handle first and only it removes a token.
	it("the token layer refuses a capture this process holds no token for, and passes a live token (control)", async () => {
		const sessionId = randomUUID();
		const text = header(sessionId) + record("a");
		const published = fx.key("s1.jsonl");
		const incarnation = publishJournal(published, sessionId, text).incarnation!;
		const adapter = adapterOf(fx.store);
		if (isRefusal(adapter)) throw new Error(`UNKNOWN: no adapter: ${JSON.stringify(adapter)}`);
		const key = adapter.canonicalKey(published);
		if (isRefusal(key)) throw new Error(`UNKNOWN: no canonical key: ${JSON.stringify(key)}`);
		const token = await adapter.reserveCapture({ key, incarnation, version: proofOfBytes(Buffer.from(text)) });
		if (typeof token !== "string") throw new Error(`UNKNOWN: no reservation: ${JSON.stringify(token)}`);
		try {
			expect({
				live: heldCaptureToken(adapter, key, token),
				missing: heldCaptureToken(adapter, key, undefined),
			}).toEqual({
				live: token,
				missing: {
					kind: "changed",
					path: key,
					reason: "the capture reservation is no longer held by this process",
				},
			});
		} finally {
			await adapter.releaseCapture(token);
		}
	});

	/** The capture reservation files of the directory holding `key`, each parsed. */
	function reservationsBeside(key: string): { file: string; value: { owner?: { pid?: unknown; lease?: unknown } } }[] {
		const dir = path.join(path.dirname(key), ".omp-ns", "receipts");
		return fs
			.readdirSync(dir)
			.filter(name => name.startsWith("capture."))
			.map(name => {
				const file = path.join(dir, name);
				return { file, value: JSON.parse(fs.readFileSync(file, "utf8")) };
			});
	}

	it("a reservation records its owner: the reserving process and the lease it holds on the reservation", async () => {
		const { key } = await reservedSource(id => header(id) + record("a"));
		const [found, ...more] = reservationsBeside(key);
		expect(more).toEqual([]);
		expect(found?.value.owner?.pid).toBe(process.pid);
		const lease = found?.value.owner?.lease;
		expect(typeof lease).toBe("string");
		expect(journalNsNative().probeLease(found!.file, lease as string)).toBe("held");
	});

	it("a reservation whose reserver died is reclaimable: the source's delete proceeds and removes it", async () => {
		const sessionId = randomUUID();
		const key = fx.key("s1.jsonl");
		const text = header(sessionId) + record("a");
		const incarnation = await fx.put(key, text);
		const sessionStorage = path.resolve(import.meta.dir, "../../../src/session/session-storage.ts");
		const reserver = spawnNsChild(`
import { FileSessionStorage } from ${JSON.stringify(sessionStorage)};
const store = ns.treeStoreFor(new FileSessionStorage());
const version = ns.proofOfBytes(Buffer.from(${JSON.stringify(text)}));
const reserved = await ns.reserveCapture(store, { key: ${JSON.stringify(key)}, incarnation: ${JSON.stringify(incarnation)}, version });
// Held while this process lives: a reservation its holder drops releases itself (C1.1).
globalThis.capture = reserved;
say({ reserved: "__brand" in reserved ? "reserved" : reserved });
await waitLine();
`);
		try {
			expect(await reserver.next()).toEqual({ reserved: "reserved" });
			// While its reserver lives, another process's reservation holds the source.
			expect(await deleteKind(key, sessionId)).not.toBe("retired");
			expect(fs.existsSync(key)).toBe(true);
		} finally {
			await reserver.kill();
		}
		expect(await deleteKind(key, sessionId)).toBe("retired");
		expect({ source: fs.existsSync(key), reservations: reservationsBeside(key) }).toEqual({
			source: false,
			reservations: [],
		});
	});
});

describe("journal-ns tree ledger on file: coverage compares stored record bytes (design C)", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		await fx.remove();
	});

	async function captureBytes(store: TreeStore, key: string, incarnation: string, bytes: Uint8Array) {
		const reservation = await reserveCapture(store, { key, incarnation, version: proofOfBytes(bytes) });
		if (!("__brand" in reservation)) throw new Error(`no capture: ${JSON.stringify(reservation)}`);
		const ref = await retainFrontier(
			reservation,
			(async function* () {
				yield bytes;
			})(),
		);
		if (isRefusal(ref)) throw new Error(`not retained: ${JSON.stringify(ref)}`);
		return ref as RetainedRef;
	}

	async function setup() {
		const rootKey = fx.key("root.jsonl");
		const rootInc = await fx.put(rootKey, header("root"));
		const sourceKey = fx.key("s1.jsonl");
		const prefix = Buffer.from(`${header("s1")}{"type":"message","text":"`);
		const suffix = Buffer.from(`"}\n`);
		const source = Buffer.concat([prefix, Buffer.from([0xff]), suffix]);
		const sourceInc = publishJournal(sourceKey, "s1", source as unknown as string).incarnation!;
		const frontier = await captureBytes(fx.store, sourceKey, sourceInc, source);
		const binding = bound(
			await recordObservation(await begin(fx, rootKey, rootInc), [obligation("ob1", sourceKey, frontier)]),
		);
		const target = async (name: string, middle: Uint8Array) => {
			const key = fx.key(`${name}.jsonl`);
			publishJournal(key, "s1", Buffer.concat([prefix, middle, suffix]) as unknown as string);
			return key;
		};
		return { binding, target };
	}

	it("the same bytes cover; a different ASCII byte diverges", async () => {
		const { binding, target } = await setup();
		expect((await checkCoverage(binding, "ob1", await target("same", Buffer.from([0xff])))).kind).toBe("covered");
		expect((await checkCoverage(binding, "ob1", await target("other", Buffer.from("x")))).kind).toBe("divergent");
	});

	it("a record whose stored bytes differ (U+FFFD for an invalid 0xFF) does not cover", async () => {
		const { binding, target } = await setup();
		const replaced = await target("replaced", Buffer.from([0xef, 0xbf, 0xbd]));
		expect((await checkCoverage(binding, "ob1", replaced)).kind).not.toBe("covered");
	});
});

describe("journal-ns tree ledger on file: a root's artifact directory replaced by a link (design I, L1 route)", () => {
	it("the scope listing and the slot classification agree on a child behind the link", async () => {
		const scratch = tmpDomain();
		try {
			const store = treeStoreFor(new FileSessionStorage());
			if (isRefusal(store)) throw new Error(JSON.stringify(store));
			const rootKey = path.join(scratch.dir, "root.jsonl");
			const rootSession = randomUUID();
			const receipt = publishJournal(rootKey, rootSession, sessionHeader(rootSession) + record("a"));
			const binding = ok(
				await beginTreeOperation(store, {
					rootKey,
					rootIncarnation: receipt.incarnation!,
					operationId: randomUUID(),
					kind: "carry",
					scopes: [],
				}),
			) as TreeBinding;
			const elsewhere = scratch.domain("elsewhere").dir;
			const sessionId = randomUUID();
			publishJournal(path.join(elsewhere, "c.jsonl"), sessionId, sessionHeader(sessionId));
			const artifacts = path.join(scratch.dir, "root");
			fs.symlinkSync(elsewhere, artifacts);
			const certificate = await readTreeScope(binding, { dirs: [artifacts] });
			if (certificate.kind !== "certified") throw new Error(JSON.stringify(certificate));
			const listed = certificate.members.map(member => path.basename(member.key)).includes("c.jsonl");
			const family = resolveFamily(path.join(artifacts, "c.jsonl"), "mutate");
			const scope = isRefusal(family) ? family : classifySlotScope(family);
			// A child the scope lists is a managed child; a standalone journal is not listed as one, and the scope
			// reports the linked directory it did not walk.
			const standalone = scope.kind === "standalone";
			expect({ listed, standalone }).toEqual({ listed: !standalone, standalone });
			expect(certificate.unreadable).toContain(artifacts);
		} finally {
			scratch.remove();
		}
	});
});

/** A path argument of an `fs` call, resolved; anything else (a descriptor) is undefined. */
function pathArg(value: unknown): string | undefined {
	return typeof value === "string" || value instanceof URL || Buffer.isBuffer(value)
		? path.resolve(value.toString())
		: undefined;
}

/**
 * Spy on `fs[method]`: the `nth` call `matches` accepts throws EIO with `message` (a message that does not name the
 * code); every other call runs.
 */
function failNthCall(
	method: "openSync" | "readdirSync" | "lstatSync" | "renameSync",
	nth: number,
	matches: (args: unknown[]) => boolean,
	message: string,
): { readonly faults: () => number; restore(): void } {
	const real = Reflect.get(fs, method) as (...args: unknown[]) => unknown;
	let seen = 0;
	let faults = 0;
	const spy = spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
		if (faults === 0 && matches(args) && ++seen === nth) {
			faults++;
			throw Object.assign(new Error(message), { code: "EIO" });
		}
		return Reflect.apply(real, fs, args);
	}) as never);
	return { faults: () => faults, restore: () => spy.mockRestore() };
}

describe("journal-ns tree ledger on file: a refusal inside a scope read keeps its error", () => {
	let scratch: ReturnType<typeof tmpDomain>;
	beforeEach(() => {
		scratch = tmpDomain();
	});
	afterEach(() => {
		__setJournalNsHooksForTests(undefined);
		__setJournalNsNativeForTests(undefined);
		scratch.remove();
	});

	/** A read-only open of `file`: the allocation log's read under a gate. */
	const readOnlyOpenOf =
		(file: string) =>
		(args: unknown[]): boolean =>
			pathArg(args[0]) === file &&
			typeof args[1] === "number" &&
			(args[1] & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;

	/** `tree.jsonl` published, its artifact directory `tree/` initialized, and the family of `tree/kid.jsonl`. */
	function managedFamily(): FamilyRef {
		const id = randomUUID();
		publishJournal(path.join(scratch.dir, "tree.jsonl"), id, sessionHeader(id));
		const artifacts = createInitializedDirectory(path.join(scratch.dir, "tree"), "sessions");
		if (isRefusal(artifacts)) throw new Error(JSON.stringify(artifacts));
		const family = resolveFamily(path.join(scratch.dir, "tree", "kid.jsonl"), "mutate");
		if (isRefusal(family)) throw new Error(JSON.stringify(family));
		return family;
	}

	// The parent's allocation log is opened first by the route walk, then by the tree ID read of the scope it found.
	for (const [open, what] of [
		[1, "the route walk"],
		[2, "the tree ID read"],
	] as const) {
		it(`a parent domain that ${what} cannot read names the error in the scope's unknown`, () => {
			const family = managedFamily();
			const parent = fs.realpathSync(scratch.dir);
			const seam = failNthCall(
				"openSync",
				open,
				readOnlyOpenOf(path.join(parent, ".omp-ns", "allocations")),
				"the fixture's open failed",
			);
			let scope: unknown;
			try {
				scope = classifySlotScope(family);
			} finally {
				seam.restore();
			}
			expect({ faults: seam.faults(), scope }).toEqual({
				faults: 1,
				scope: {
					kind: "unknown",
					reason: `the domain of ${parent} cannot be read (lock-domain-unavailable at ${parent}: the allocation log cannot be opened: EIO)`,
					scope: open === 1 ? family.dir : path.join(parent, "tree.jsonl"),
				},
			});
		});
	}

	/** A tree record at `root.jsonl` and its binding. */
	async function rootBinding(): Promise<{ rootKey: string; binding: TreeBinding }> {
		const store = treeStoreFor(new FileSessionStorage());
		if (isRefusal(store)) throw new Error(JSON.stringify(store));
		const rootKey = path.join(scratch.dir, "root.jsonl");
		const rootSession = randomUUID();
		const receipt = publishJournal(rootKey, rootSession, sessionHeader(rootSession) + record("a"));
		const binding = ok(
			await beginTreeOperation(store, {
				rootKey,
				rootIncarnation: receipt.incarnation!,
				operationId: randomUUID(),
				kind: "carry",
				scopes: [],
			}),
		) as TreeBinding;
		return { rootKey, binding };
	}

	it("a scope directory that cannot be listed names the error in the scope's unknown", async () => {
		const { binding } = await rootBinding();
		const artifacts = path.join(scratch.dir, "root");
		fs.mkdirSync(artifacts);
		const seam = failNthCall(
			"readdirSync",
			1,
			args =>
				pathArg(args[0]) === artifacts &&
				typeof args[1] === "object" &&
				args[1] !== null &&
				"withFileTypes" in args[1] &&
				args[1].withFileTypes === true,
			"the fixture's listing failed",
		);
		let certificate: unknown;
		try {
			certificate = await readTreeScope(binding, { dirs: [artifacts] });
		} finally {
			seam.restore();
		}
		expect({ faults: seam.faults(), certificate }).toEqual({
			faults: 1,
			certificate: {
				kind: "unknown",
				reason: `the scope ${artifacts} could not be listed (io at ${artifacts}: EIO the fixture's listing failed)`,
				scope: artifacts,
			},
		});
	});

	it("an exact key that cannot be read names the error in the scope's unknown", async () => {
		const { binding } = await rootBinding();
		const key = path.join(scratch.dir, "x.jsonl");
		const seam = failNthCall(
			"lstatSync",
			1,
			args =>
				pathArg(args[0]) === key &&
				typeof args[1] === "object" &&
				args[1] !== null &&
				"bigint" in args[1] &&
				args[1].bigint === true,
			"the fixture's read failed",
		);
		let certificate: unknown;
		try {
			certificate = await readTreeScope(binding, { exactKeys: [key] });
		} finally {
			seam.restore();
		}
		expect({ faults: seam.faults(), certificate }).toEqual({
			faults: 1,
			certificate: {
				kind: "unknown",
				reason: `${key} could not be read (io at ${key}: EIO the fixture's read failed)`,
				scope: key,
			},
		});
	});

	it("a tree record read the store refused names the refusal's path and error in the scope's unknown", async () => {
		const { rootKey, binding } = await rootBinding();
		const dir = path.resolve(scratch.dir);
		let faults = 0;
		__setJournalNsNativeForTests({
			openDirectory: target => {
				if (faults === 0 && path.resolve(target) === dir) {
					faults++;
					throw Object.assign(new Error("the fixture's directory open failed"), { code: "EIO" });
				}
				return defaultJournalNsNative.openDirectory(target);
			},
		});
		let certificate: unknown;
		try {
			certificate = await readTreeScope(binding, { exactKeys: [rootKey] });
		} finally {
			__setJournalNsNativeForTests(undefined);
		}
		expect({ faults, certificate }).toEqual({
			faults: 1,
			certificate: {
				kind: "unknown",
				reason: `io at ${dir}: EIO the fixture's directory open failed`,
				scope: rootKey,
			},
		});
	});
});

describe("journal-ns tree ledger on file: a child mark that cannot be written", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		__setJournalNsHooksForTests(undefined);
		await fx.remove();
	});

	it("a seal whose child mark write fails rolls back and names the write's error", async () => {
		const tree = await grandchildTree(fx);
		const decisions = [stem(tree.rootKey), stem(tree.childKey)].map(dir =>
			path.resolve(fs.realpathSync(dir), ".omp-ns", "decisions"),
		);
		let armed = false;
		__setJournalNsHooksForTests({
			treeStep: step => {
				if (step === "intent-copy") armed = true;
			},
		});
		const binding = bound(await resolveTreeBinding(fx.store, tree.rootKey));
		const seam = failNthCall(
			"renameSync",
			1,
			args => {
				const to = pathArg(args[1]);
				return armed && to !== undefined && decisions.includes(path.dirname(to));
			},
			"the fixture's write failed",
		);
		let sealed: unknown;
		try {
			sealed = await sealSourceScope(binding, 1);
		} finally {
			seam.restore();
			__setJournalNsHooksForTests(undefined);
		}
		expect({ faults: seam.faults(), sealed }).toMatchObject({
			faults: 1,
			sealed: {
				kind: "changed",
				reason: expect.stringMatching(
					/^a child record could not be marked \(io at .*: EIO the fixture's write failed\)$/,
				),
			},
		});
		for (const dir of tree.dirs) expect({ dir, copies: intentCopies(dir) }).toEqual({ dir, copies: [] });
		expect(slotRecord(tree.grandchildKey).pendingTreeIntent).toBeUndefined();
		expect(slotRecord(tree.childKey).pendingTreeIntent).toBeUndefined();
		const after = bound(await resolveTreeBinding(fx.store, tree.rootKey));
		expect(after.record.epochs.find(entry => entry.epoch === 1)?.state).toBe("open");
	});

	// The second child's mark fails (EDQUOT) after the first child was marked; the rollback then clears the first mark.
	// When that rename fails too (ENOSPC), the answer names both errors, the mark's first, and the record each hit.
	for (const rollbackFails of [false, true]) {
		it(
			rollbackFails
				? "a failed mark whose rollback also fails is needs-recovery naming both errors, the mark's first"
				: "control: a failed mark whose rollback clears the earlier mark is changed naming the mark's error",
			async () => {
				const tree = await grandchildTree(fx);
				const decisions = [stem(tree.rootKey), stem(tree.childKey)].map(dir =>
					path.resolve(fs.realpathSync(dir), ".omp-ns", "decisions"),
				);
				const binding = bound(await resolveTreeBinding(fx.store, tree.rootKey));
				let armed = false;
				__setJournalNsHooksForTests({
					treeStep: step => {
						if (step === "intent-copy") armed = true;
					},
				});
				const realRename = fs.renameSync.bind(fs);
				const marked: string[] = [];
				let markFailedAt: string | undefined;
				let rollbackFailedAt: string | undefined;
				const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
					const file = path.resolve(to.toString());
					if (armed && decisions.includes(path.dirname(file))) {
						const next = JSON.parse(fs.readFileSync(from, "utf8")) as { pendingTreeIntent?: unknown };
						if (next.pendingTreeIntent && marked.length === 1 && !markFailedAt) {
							markFailedAt = file;
							throw Object.assign(new Error("the second child mark failed"), { code: "EDQUOT" });
						}
						if (next.pendingTreeIntent) marked.push(file);
						if (rollbackFails && markFailedAt && file === marked[0] && !next.pendingTreeIntent) {
							rollbackFailedAt = file;
							throw Object.assign(new Error("the earlier mark's rollback failed"), { code: "ENOSPC" });
						}
					}
					return realRename(from, to);
				});
				let sealed: unknown;
				try {
					sealed = await sealSourceScope(binding, 1);
				} finally {
					rename.mockRestore();
					__setJournalNsHooksForTests(undefined);
				}
				expect({ marked: marked.length, failed: markFailedAt !== undefined && markFailedAt !== marked[0] }).toEqual(
					{
						marked: 1,
						failed: true,
					},
				);
				const first = JSON.parse(fs.readFileSync(marked[0]!, "utf8")) as { pendingTreeIntent?: unknown };
				const mark = `io at ${markFailedAt}: EDQUOT the second child mark failed`;
				if (!rollbackFails) {
					expect({ rollbackFailedAt, firstMark: first.pendingTreeIntent, sealed }).toMatchObject({
						rollbackFailedAt: undefined,
						firstMark: undefined,
						sealed: { kind: "changed", reason: `a child record could not be marked (${mark})` },
					});
					return;
				}
				const rollback = `io at ${marked[0]}: ENOSPC the earlier mark's rollback failed`;
				expect({ rollbackFailedAt, firstMarked: first.pendingTreeIntent !== undefined, sealed }).toMatchObject({
					rollbackFailedAt: marked[0],
					firstMarked: true,
					sealed: {
						kind: "needs-recovery",
						reason: expect.stringContaining(
							`a child record could not be marked (${mark}), and the rollback of its prepared intent failed (${rollback})`,
						),
					},
				});
				// The intent is left prepared for its next resolution, which the copies still name.
				expect(tree.dirs.some(dir => intentCopies(dir).length > 0)).toBe(true);
			},
		);
	}
});

describe("journal-ns tree ledger on file: a child directory that cannot be read is its refusal, never nothing", () => {
	let fx: TreeFixture;
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		__setJournalNsNativeForTests(undefined);
		await fx.remove();
	});

	/** The first open of `dir` that `frame` makes through `inspectDirectory` throws EIO. */
	function failInspection(dir: string, frame: string): { faults(): number } {
		let faults = 0;
		__setJournalNsNativeForTests({
			openDirectory: target => {
				const stack = new Error().stack ?? "";
				if (
					faults === 0 &&
					path.resolve(target) === dir &&
					stack.includes("inspectDirectory") &&
					stack.includes(frame)
				) {
					faults++;
					throw Object.assign(new Error("the fixture's directory open failed"), { code: "EIO" });
				}
				return defaultJournalNsNative.openDirectory(target);
			},
		});
		return { faults: () => faults };
	}

	/** A root journal with a ready artifact directory, and the key of a child slot in it. */
	async function rootWithChildSlot(): Promise<{ childKey: string; dir: string }> {
		const rootKey = fx.key("root.jsonl");
		await fx.put(rootKey, header(randomUUID()));
		await fx.nest(rootKey);
		const childKey = path.join(stem(rootKey), "kid.jsonl");
		return { childKey, dir: path.resolve(stem(rootKey)) };
	}

	for (const fail of [false, true]) {
		it(
			fail
				? "an admission whose child directory cannot be inspected returns the open's error"
				: "control: an admission whose child directory can be inspected is admitted",
			async () => {
				const { childKey, dir } = await rootWithChildSlot();
				const seam = fail ? failInspection(dir, "locateChild") : undefined;
				const admitted = await admitProducer(fx.scopeOf(childKey) as ManagedChild, { producerId: "p1" });
				__setJournalNsNativeForTests(undefined);
				if (!seam) {
					expect(admitted.kind).toBe("admitted");
					return;
				}
				expect({ faults: seam.faults(), admitted }).toEqual({
					faults: 1,
					admitted: { kind: "io", path: dir, code: "EIO", message: "the fixture's directory open failed" },
				});
			},
		);
	}

	for (const fail of [false, true]) {
		it(
			fail
				? "a capability read whose child directory cannot be inspected returns the open's error"
				: "control: a capability read of a child slot with no capability is nothing",
			async () => {
				const { childKey, dir } = await rootWithChildSlot();
				const adapter = adapterOf(fx.store);
				if (isRefusal(adapter)) throw new Error("the file store has no adapter");
				const seam = fail ? failInspection(dir, "readCapability") : undefined;
				const capability = await adapter.readCapability(childKey);
				__setJournalNsNativeForTests(undefined);
				expect({ faults: seam?.faults() ?? 0, capability }).toEqual({
					faults: fail ? 1 : 0,
					capability: fail
						? { kind: "io", path: dir, code: "EIO", message: "the fixture's directory open failed" }
						: undefined,
				});
			},
		);
	}
});
