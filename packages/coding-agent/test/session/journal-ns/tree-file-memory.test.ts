/**
 * The tree ledger's core rows on the file and memory stores (build plan Task 10): the shared list in
 * `test/helpers/journal-ns-tree-rows.ts` (records, admission, capture and retention, coverage, payment, retarget, fork,
 * mark retirement and exact spend), key identity, and the file adapter's multi-scope intent recovery.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	appendOwned,
	bindWriter,
	commitJournalMutation,
	type GateToken,
	isRefusal,
	JournalNsUsageError,
	type NsRefusal,
	placeOrPay,
	type ProducerCapability,
	proofOfBytes,
	releaseStage,
	releaseWriter,
	replaceOwned,
	resolveTreeBinding,
	resolveTreeIntents,
	settleProducer,
	tryWithGates,
	type Unknown,
	withGatesResolving,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { MemorySessionStorage } from "../../../src/session/session-storage";
import {
	decisionRecordOf,
	mutableFamily,
	type NsChild,
	reserved,
	runNsChildSync,
	sealedStage,
	spawnNsChild,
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
import { admitted, begin, bound, owed, treeLedgerRows } from "../../helpers/journal-ns-tree-rows";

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
	const childKey = path.join(stem(rootKey), "child.jsonl");
	const capability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p-child");
	const published = await fx.publishChild(childKey, header("child"), capability);
	if (!("receipt" in published)) throw new Error(`child not published: ${JSON.stringify(published)}`);
	await fx.nest(childKey);
	const grandchild = fx.scopeOf(path.join(stem(childKey), "grandchild.jsonl")) as ManagedChild;
	const child = spawnNsChild(`
nsHooks.__setJournalNsHooksForTests({
	treeStep(step: string) {
		if (step !== ${JSON.stringify(step)}) return;
		say({ step });
		holdUntilFile("/nonexistent/never");
	},
});
const family = ns.resolveFamily(${JSON.stringify(path.join(stem(childKey), "grandchild.jsonl"))}, "mutate");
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
	const c1 = path.join(stem(rootKey), "c1.jsonl");
	const capability = await admitted(fx.scopeOf(c1) as ManagedChild, "p1");
	publishedChild(await fx.publishChild(c1, header("c1"), capability));
	const c2 = path.join(stem(rootKey), "c2.jsonl");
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
	const childKey = path.join(stem(rootKey), "child.jsonl");
	const childCapability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p-child");
	publishedChild(await fx.publishChild(childKey, header("child"), childCapability));
	await fx.nest(childKey);
	const grandchildKey = path.join(stem(childKey), "grandchild.jsonl");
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
						expect(isRefusal(retried)).toBe(false);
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
						expect({ step, refused: isRefusal(outcome) }).toEqual({ step, refused: false });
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
		const sibling = path.join(stem(tree.childKey), "sibling.jsonl");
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
				expect(isRefusal(tryWithGates([mutableFamily(tree.grandchildKey)], replace))).toBe(false);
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
