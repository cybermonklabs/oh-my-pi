/**
 * L1 at the storage boundary (build plan Task 10, D.6): a managed child is published only with a capability that
 * every scope of its re-derived chain still holds, checked inside the publishing commit, on file and memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	admitProducer,
	appendOwned,
	beginTreeOperation,
	bindWriter,
	commitJournalMutation,
	isRefusal,
	type NsRefusal,
	placeOrPay,
	type ProducerCapability,
	recordObservation,
	rebindProducer,
	releaseStage,
	releaseWriter,
	resolveTreeBinding,
	retargetTree,
	sealSourceScope,
	settleProducer,
	type TreeBinding,
	tryWithGates,
	type Unknown,
	type WriterBinding,
} from "../../../src/session/journal-ns";
import { __setJournalNsHooksForTests } from "../../../src/session/journal-ns/hooks";
import { publishAbsentForRebind } from "../../../src/session/journal-ns/publish";
import { prepareProducerRebind } from "../../../src/session/journal-ns/tree/ops";
import { __setTreeStoreFaultForTests } from "../../../src/session/journal-ns/tree/store";
import { allocationLines, mutableFamily, reserved, runNsChildSync, sealedStage } from "../../helpers/journal-ns";
import {
	capture,
	fileFixture,
	header,
	type ManagedChild,
	type PublishedChild,
	record,
	scopeDirRefs,
	stem,
	TREE_FIXTURES,
	type TreeFixture,
} from "../../helpers/journal-ns-tree";
import { admitted, bound } from "../../helpers/journal-ns-tree-rows";

function refusalOf(value: PublishedChild | NsRefusal | Unknown | unknown): NsRefusal {
	if (!isRefusal(value)) throw new Error(`expected a refusal: ${JSON.stringify(value)}`);
	return value;
}

function published(value: PublishedChild | NsRefusal | Unknown): PublishedChild {
	if (!("receipt" in value)) throw new Error(`not published: ${JSON.stringify(value)}`);
	return value;
}

async function rootWithRecord(fx: TreeFixture, name: string): Promise<TreeBinding> {
	const rootKey = fx.key(`${name}.jsonl`);
	const incarnation = await fx.put(rootKey, header(name));
	await fx.nest(rootKey);
	return bound(
		await beginTreeOperation(fx.store, {
			rootKey,
			rootIncarnation: incarnation,
			operationId: `begin-${name}`,
			kind: "carry",
			scopes: [],
		}),
	);
}

/** `<root>/<child>.jsonl` published under an admission, nested, and its grandchild's scope. */
async function nestedChain(fx: TreeFixture) {
	const root = await rootWithRecord(fx, "root");
	const rootKey = fx.key("root.jsonl");
	const childKey = path.join(stem(rootKey), "child.jsonl");
	const childCapability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p-child");
	published(await fx.publishChild(childKey, header("child"), childCapability));
	await fx.nest(childKey);
	const grandchildKey = path.join(stem(childKey), "grandchild.jsonl");
	return { root, rootKey, childKey, grandchildKey, scope: fx.scopeOf(grandchildKey) as ManagedChild };
}

for (const [kind, make] of TREE_FIXTURES) {
	describe(`journal-ns L1 admission on ${kind}`, () => {
		let fx: TreeFixture;
		beforeEach(async () => {
			fx = await make();
		});
		afterEach(async () => {
			__setJournalNsHooksForTests(undefined);
			__setTreeStoreFaultForTests(undefined);
			await fx.remove();
		});

		it("a managed child cannot be published without a capability", async () => {
			await rootWithRecord(fx, "root");
			const childKey = path.join(stem(fx.key("root.jsonl")), "child.jsonl");
			expect(fx.scopeOf(childKey).kind).toBe("managed-child");
			const refused = refusalOf(await fx.publishChild(childKey, header("child"), undefined));
			expect(refused.kind).toBe("not-admitted");
			expect(await fx.read(childKey)).toBeUndefined();
			if (fx.kind === "file") expect(allocationLines(stem(fx.key("root.jsonl")))).toEqual([]);
		});

		it("a managed child under a root with no tree record is not standalone", async () => {
			const rootKey = fx.key("root.jsonl");
			await fx.put(rootKey, header("root"));
			await fx.nest(rootKey);
			const childKey = path.join(stem(rootKey), "child.jsonl");
			const scope = fx.scopeOf(childKey);
			expect(scope.kind).toBe("managed-child");
			expect((scope as ManagedChild).chain.map(entry => entry.treeId)).toEqual([undefined]);
			const refused = refusalOf(await fx.publishChild(childKey, header("child"), undefined));
			expect(refused).toMatchObject({ kind: "not-admitted", reason: "missing" });
			expect(await fx.read(childKey)).toBeUndefined();
		});

		it("a current capability publishes, and the same producer ID recovers a lost acknowledgement", async () => {
			await rootWithRecord(fx, "root");
			const childKey = path.join(stem(fx.key("root.jsonl")), "child.jsonl");
			const scope = fx.scopeOf(childKey) as ManagedChild;
			const first = await admitted(scope, "p1");
			const recovered = await admitted(scope, "p1");
			expect(recovered.capabilityId).toBe(first.capabilityId);
			const text = header("child") + record("a");
			published(await fx.publishChild(childKey, text, recovered));
			expect(await fx.read(childKey)).toBe(text);
		});

		it("a revoked, settled, rebound-elsewhere or sealed-epoch capability refuses at publish", async () => {
			const root = await rootWithRecord(fx, "root");
			const childKey = (name: string) => path.join(stem(root.rootKey), `${name}.jsonl`);
			// Revoked: a proven cancellation.
			const cancelled = await admitted(fx.scopeOf(childKey("c1")) as ManagedChild, "p1");
			expect(await settleProducer(cancelled, { kind: "cancelled" })).toEqual({ kind: "settled" });
			expect(refusalOf(await fx.publishChild(childKey("c1"), header("c1"), cancelled))).toMatchObject({
				kind: "not-admitted",
				reason: "revoked",
			});
			// Settled: a verified publication; a second publication with it refuses before the name is looked at.
			const c2 = fx.scopeOf(childKey("c2")) as ManagedChild;
			const settledCap = await admitted(c2, "p2");
			const text = header("c2") + record("a");
			const first = published(await fx.publishChild(childKey("c2"), text, settledCap));
			const frontier = await capture(fx, c2.childKey, first.incarnation, text);
			expect(await settleProducer(settledCap, { kind: "published", receipt: first.receipt, frontier })).toEqual({
				kind: "settled",
			});
			expect(refusalOf(await fx.publishChild(childKey("c2"), text, settledCap))).toMatchObject({
				kind: "not-admitted",
				reason: "settled",
			});
			// Rebound elsewhere: the producer moved to a slot whose binding exists; its old capability is revoked.
			const moving = await admitted(fx.scopeOf(childKey("c3")) as ManagedChild, "p3");
			const rebound = await rebindProducer(moving, c2);
			expect(rebound.kind).toBe("rebound");
			expect(refusalOf(await fx.publishChild(childKey("c3"), header("c3"), moving))).toMatchObject({
				kind: "not-admitted",
				reason: "revoked",
			});
			// Sealed epoch: the root sealed the epoch the producer was admitted into.
			const late = await admitted(fx.scopeOf(childKey("c4")) as ManagedChild, "p4");
			const current = bound(await resolveTreeBinding(fx.store, root.rootKey));
			expect((await sealSourceScope(current, 1)).kind).toBe("sealed");
			expect(refusalOf(await fx.publishChild(childKey("c4"), header("c4"), late))).toMatchObject({
				kind: "not-admitted",
				reason: "sealed-epoch",
			});
			for (const name of ["c1", "c3", "c4"]) expect(await fx.read(childKey(name))).toBeUndefined();
		});

		it("a check that passed before the commit is repeated inside it", async () => {
			const root = await rootWithRecord(fx, "root");
			const childKey = path.join(stem(root.rootKey), "child.jsonl");
			const capability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p1");
			const before = bound(await resolveTreeBinding(fx.store, root.rootKey));
			expect(before.record.producers.find(p => p.producerId === "p1")?.state).toBe("admitted");
			// The seam: revoked after the caller's check, before its gated commit.
			expect(await settleProducer(capability, { kind: "cancelled" })).toEqual({ kind: "settled" });
			expect(refusalOf(await fx.publishChild(childKey, header("child"), capability))).toMatchObject({
				kind: "not-admitted",
				reason: "revoked",
			});
			expect(await fx.read(childKey)).toBeUndefined();
		});

		it("a standalone session needs no capability", async () => {
			const solo = fx.key("solo.jsonl");
			expect(fx.scopeOf(solo).kind).toBe("standalone");
			published(await fx.publishChild(solo, header("solo"), undefined));
			expect(await fx.read(solo)).toBe(header("solo"));
		});

		it("a nested producer enters every enclosing scope in one admission", async () => {
			const { rootKey, childKey, scope } = await nestedChain(fx);
			if (fx.kind === "file") {
				__setJournalNsHooksForTests({
					treeStep(step) {
						if (step === "intent-copies") throw new Error("stopped between the intent copies");
					},
				});
			} else {
				__setTreeStoreFaultForTests({ write: () => true });
			}
			const stopped = await admitProducer(scope, { producerId: "p-grandchild" });
			__setJournalNsHooksForTests(undefined);
			__setTreeStoreFaultForTests(undefined);
			expect(stopped.kind === "admitted").toBe(false);
			const holds = (binding: unknown) =>
				"record" in (binding as object) &&
				bound(binding).record.producers.some(producer => producer.childKey === scope.childKey);
			expect(holds(await resolveTreeBinding(fx.store, rootKey))).toBe(false);
			expect(await resolveTreeBinding(fx.store, childKey)).toEqual({ kind: "no-record" });
			const capability = await admitted(scope, "p-grandchild");
			expect(capability.scopes.map(entry => entry.rootKey)).toEqual(scope.chain.map(entry => entry.rootKey));
			expect(holds(await resolveTreeBinding(fx.store, rootKey))).toBe(true);
			expect(holds(await resolveTreeBinding(fx.store, childKey))).toBe(true);
		});

		it("sealing an enclosing scope refuses a new nested admission and fails the nested writer's next write", async () => {
			const { root, childKey, scope } = await nestedChain(fx);
			const inCut = await admitted(scope, "p-before");
			const current = bound(await resolveTreeBinding(fx.store, root.rootKey));
			const sealed = await sealSourceScope(current, 1);
			if (sealed.kind !== "sealed") throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
			expect(sealed.inCut).toContain("p-before");
			const late = fx.scopeOf(path.join(stem(childKey), "late.jsonl")) as ManagedChild;
			expect(await admitProducer(late, { producerId: "p-late" })).toEqual({
				kind: "sealed",
				rootKey: late.chain[1]!.rootKey,
			});
			const refused = refusalOf(
				await fx.publishChild(path.join(stem(childKey), "grandchild.jsonl"), header("g"), inCut),
			);
			expect(refused).toMatchObject({ kind: "not-admitted", reason: "sealed-epoch" });
		});

		it("a capability for another tree is refused even when the path lies under its prefix", async () => {
			await rootWithRecord(fx, "root");
			await rootWithRecord(fx, "root2");
			const foreign = await admitted(
				fx.scopeOf(path.join(stem(fx.key("root2.jsonl")), "child.jsonl")) as ManagedChild,
				"p1",
			);
			const childKey = path.join(stem(fx.key("root.jsonl")), "child.jsonl");
			expect(refusalOf(await fx.publishChild(childKey, header("child"), foreign))).toMatchObject({
				kind: "not-admitted",
				reason: "other-scope",
			});
			expect(await fx.read(childKey)).toBeUndefined();
		});

		it("a chain that changed since admission is refused", async () => {
			const { childKey, grandchildKey, scope } = await nestedChain(fx);
			const capability = await admitted(scope, "p-grandchild");
			const inner = bound(await resolveTreeBinding(fx.store, childKey));
			const moved = await retargetTree(inner, {
				rootKey: path.join(path.dirname(childKey), "elsewhere.jsonl"),
				incarnation: "moved",
				moveId: "move-1",
			});
			expect("record" in moved).toBe(true);
			expect(refusalOf(await fx.publishChild(grandchildKey, header("g"), capability)).kind).toBe("changed");
			expect(await fx.read(grandchildKey)).toBeUndefined();
		});

		it("placeOrPay publish validates its admission in the publishing commit", async () => {
			const root = await rootWithRecord(fx, "root");
			const sourceKey = fx.key("s1.jsonl");
			const text = header("s1") + record("a") + record("b");
			const frontier = await capture(fx, sourceKey, await fx.put(sourceKey, text), text);
			// Each admission advances the root's record, so every placement starts from the record as it is now.
			const current = async () => bound(await resolveTreeBinding(fx.store, root.rootKey));
			bound(
				await recordObservation(root, [
					{
						obligationId: "ob1",
						originSlot: sourceKey,
						sourceKey,
						frontier,
						destinationRoute: "s1.jsonl",
						ancestors: [],
						retainedPaths: [],
					},
				]),
			);
			const targetKey = path.join(stem(root.rootKey), "s1.jsonl");
			const target = fx.scopeOf(targetKey) as ManagedChild;
			const otherSlot = await admitted(
				fx.scopeOf(path.join(stem(root.rootKey), "other.jsonl")) as ManagedChild,
				"p-other",
			);
			expect(
				refusalOf(await placeOrPay(await current(), "ob1", { kind: "publish", targetKey, admission: otherSlot })),
			).toMatchObject({ kind: "not-admitted", reason: "other-slot" });
			const revoked = await admitted(target, "p-revoked");
			expect(await settleProducer(revoked, { kind: "cancelled" })).toEqual({ kind: "settled" });
			expect(
				refusalOf(await placeOrPay(await current(), "ob1", { kind: "publish", targetKey, admission: revoked })),
			).toMatchObject({
				kind: "not-admitted",
				reason: "revoked",
			});
			expect(await fx.read(targetKey)).toBeUndefined();
			expect((await current()).record.obligations[0]!.producerId).toBeUndefined();
			if (fx.kind === "file") {
				// Another process revokes the capability after every check before the gates, before the commit.
				const raced = await admitted(target, "p-raced");
				let revocation: unknown[] = [];
				__setJournalNsHooksForTests({
					treeStep(step) {
						if (step !== "placement-gates") return;
						__setJournalNsHooksForTests(undefined);
						revocation = runNsChildSync(`
const scope = ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(targetKey)}, "mutate"));
const again = await ns.admitProducer(scope, { producerId: "p-raced" });
say({ revoked: await ns.settleProducer(again.capability, { kind: "cancelled" }) });
`);
					},
				});
				const placed = await placeOrPay(await current(), "ob1", { kind: "publish", targetKey, admission: raced });
				__setJournalNsHooksForTests(undefined);
				expect(revocation).toEqual([{ revoked: { kind: "settled" } }]);
				expect(refusalOf(placed)).toMatchObject({ kind: "not-admitted", reason: "revoked" });
				expect(await fx.read(targetKey)).toBeUndefined();
			}
			// A stop after the publication, before the payment: recovery re-admits with the recorded producer ID.
			const placing = await admitted(target, "p-place");
			__setJournalNsHooksForTests({
				treeStep(step) {
					if (step === "placement-published") throw new Error("stopped before payment");
				},
			});
			const before = await current();
			await expect(placeOrPay(before, "ob1", { kind: "publish", targetKey, admission: placing })).rejects.toThrow(
				"stopped before payment",
			);
			__setJournalNsHooksForTests(undefined);
			expect(await fx.read(targetKey)).toBe(text);
			const pending = (await current()).record.obligations[0]!;
			expect([pending.status, pending.producerId]).toEqual(["pending", "p-place"]);
			const again = await admitted(target, pending.producerId!);
			expect(again.capabilityId).toBe(placing.capabilityId);
			const paid = await placeOrPay(await current(), "ob1", { kind: "publish", targetKey, admission: again });
			expect(paid.kind).toBe("paid");
			const after = bound(await resolveTreeBinding(fx.store, root.rootKey)).record.obligations[0]!;
			expect([after.status, after.producerId]).toEqual(["paid", "p-place"]);
		});

		it("an ordinary publication with a rebinding entry refuses not-admitted reason prepared", async () => {
			const root = await rootWithRecord(fx, "root");
			const source = await admitted(fx.scopeOf(path.join(stem(root.rootKey), "c1.jsonl")) as ManagedChild, "p1");
			const destinationKey = path.join(stem(root.rootKey), "c2.jsonl");
			const prepared = await prepareProducerRebind(source, fx.scopeOf(destinationKey) as ManagedChild, "move-1");
			if (prepared.kind !== "rebound") throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
			expect(refusalOf(await fx.publishChild(destinationKey, header("c2"), prepared.capability))).toMatchObject({
				kind: "not-admitted",
				reason: "prepared",
			});
			const states = bound(await resolveTreeBinding(fx.store, root.rootKey)).record.producers.map(p => p.state);
			expect(states).toEqual(["admitted", "rebinding"]);
		});

		if (kind === "memory") {
			it("a capability revoked by another client fails the next write, bytes unchanged", async () => {
				const root = await rootWithRecord(fx, "root");
				const childKey = path.join(stem(root.rootKey), "c1.jsonl");
				const capability = await admitted(fx.scopeOf(childKey) as ManagedChild, "p1");
				published(await fx.publishChild(childKey, header("c1"), capability));
				const other = path.join(stem(root.rootKey), "c2.jsonl");
				const holder = await admitted(fx.scopeOf(other) as ManagedChild, "p2");
				const otherText = header("c2");
				const first = published(await fx.publishChild(other, otherText, holder));
				const frontier = await capture(fx, other, first.incarnation, otherText);
				await settleProducer(holder, { kind: "published", receipt: first.receipt, frontier });
				expect((await rebindProducer(capability, fx.scopeOf(other) as ManagedChild)).kind).toBe("rebound");
				const refused = await commitJournalMutation(fx.store, childKey, Buffer.from(record("late")), capability);
				expect(refused).toMatchObject({ kind: "not-admitted", reason: "revoked" });
				expect(await fx.read(childKey)).toBe(header("c1"));
			});
		}
	});
}

describe("journal-ns L1 admission on file: routes and prepared rebinds", () => {
	it("a managed child reached through a directory link is still managed", async () => {
		const fx = fileFixture();
		try {
			const rootKey = fx.key("root.jsonl");
			await fx.put(rootKey, header("root"));
			await fx.nest(rootKey);
			const link = path.join(path.dirname(path.dirname(rootKey)), "linked");
			fs.symlinkSync(stem(rootKey), link);
			const viaLink = path.join(link, "child.jsonl");
			const scope = fx.scopeOf(mutableFamily(viaLink).path);
			expect(scope.kind).toBe("managed-child");
			expect(refusalOf(await fx.publishChild(viaLink, header("child"), undefined))).toMatchObject({
				kind: "not-admitted",
				reason: "missing",
			});
			expect(fs.existsSync(path.join(stem(rootKey), "child.jsonl"))).toBe(false);
		} finally {
			await fx.remove();
		}
	});

	it("only the move whose operation ID the entry names publishes with it", async () => {
		const fx = fileFixture();
		try {
			const root = await rootWithRecord(fx, "root");
			const source = await admitted(fx.scopeOf(path.join(stem(root.rootKey), "c1.jsonl")) as ManagedChild, "p1");
			const destinationKey = path.join(stem(root.rootKey), "c2.jsonl");
			const prepared = await prepareProducerRebind(source, fx.scopeOf(destinationKey) as ManagedChild, "move-1");
			if (prepared.kind !== "rebound") throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
			expect(
				refusalOf(await fx.publishChild(destinationKey, header("c2"), prepared.capability, "move-2")),
			).toMatchObject({ kind: "not-admitted", reason: "prepared" });
			expect(fs.existsSync(destinationKey)).toBe(false);
			published(await fx.publishChild(destinationKey, header("c2"), prepared.capability, "move-1"));
			expect(fs.readFileSync(destinationKey, "utf8")).toBe(header("c2"));
		} finally {
			await fx.remove();
		}
	});
});

describe("journal-ns L1 admission on file: writer bindings and appends", () => {
	let fx: TreeFixture;
	const cleanups: (() => void)[] = [];
	beforeEach(() => {
		fx = fileFixture();
	});
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		await fx.remove();
	});

	/** `bindWriter` of a child whose header names `path.basename(key, ".jsonl")`; a refusal releases the reservation. */
	async function bindChild(key: string, admission?: ProducerCapability): Promise<WriterBinding | NsRefusal> {
		const sessionId = path.basename(key, ".jsonl");
		const reservation = reserved(sessionId);
		const writer = await bindWriter({
			path: key,
			sessionId,
			reservation,
			mode: "owner",
			...(admission ? { admission } : {}),
		});
		if (isRefusal(writer)) {
			reservation.release();
			return writer;
		}
		cleanups.push(() => reservation.release());
		cleanups.push(() => releaseWriter(writer));
		return writer;
	}

	function writerOf(value: WriterBinding | NsRefusal): WriterBinding {
		if (isRefusal(value)) throw new Error(`not bound: ${JSON.stringify(value)}`);
		return value;
	}

	function childKeyOf(root: TreeBinding, name: string): string {
		return path.join(stem(root.rootKey), `${name}.jsonl`);
	}

	it("a current capability binds, and the same producer ID recovers it; a managed child binds only with one", async () => {
		const root = await rootWithRecord(fx, "root");
		const key = childKeyOf(root, "c1");
		const capability = await admitted(fx.scopeOf(key) as ManagedChild, "p1");
		published(await fx.publishChild(key, header("c1"), capability));
		expect(refusalOf(await bindChild(key))).toMatchObject({ kind: "not-admitted", reason: "missing" });
		const recovered = await admitted(fx.scopeOf(key) as ManagedChild, "p1");
		expect(recovered.capabilityId).toBe(capability.capabilityId);
		const writer = writerOf(await bindChild(key, recovered));
		expect("kind" in appendOwned(writer, Buffer.from(record("a")))).toBe(false);
		expect(await fx.read(key)).toBe(header("c1") + record("a"));
	});

	it("a revoked, settled, rebound-elsewhere or sealed-epoch capability refuses at bind", async () => {
		const root = await rootWithRecord(fx, "root");
		const scope = (name: string) => fx.scopeOf(childKeyOf(root, name)) as ManagedChild;
		// Revoked: a proven cancellation; another producer published the slot afterwards.
		const cancelled = await admitted(scope("c1"), "p0");
		expect(await settleProducer(cancelled, { kind: "cancelled" })).toEqual({ kind: "settled" });
		published(await fx.publishChild(childKeyOf(root, "c1"), header("c1"), await admitted(scope("c1"), "p1")));
		expect(refusalOf(await bindChild(childKeyOf(root, "c1"), cancelled))).toMatchObject({
			kind: "not-admitted",
			reason: "revoked",
		});
		// Settled: a verified publication.
		const settledCap = await admitted(scope("c2"), "p2");
		const first = published(await fx.publishChild(childKeyOf(root, "c2"), header("c2"), settledCap));
		const frontier = await capture(fx, childKeyOf(root, "c2"), first.incarnation, header("c2"));
		expect(await settleProducer(settledCap, { kind: "published", receipt: first.receipt, frontier })).toEqual({
			kind: "settled",
		});
		expect(refusalOf(await bindChild(childKeyOf(root, "c2"), settledCap))).toMatchObject({
			kind: "not-admitted",
			reason: "settled",
		});
		// Rebound elsewhere: the producer moved to a slot whose binding exists.
		const moving = await admitted(scope("c3"), "p3");
		published(await fx.publishChild(childKeyOf(root, "c3"), header("c3"), moving));
		expect((await rebindProducer(moving, scope("c2"))).kind).toBe("rebound");
		expect(refusalOf(await bindChild(childKeyOf(root, "c3"), moving))).toMatchObject({
			kind: "not-admitted",
			reason: "revoked",
		});
		// Sealed epoch: the root sealed the epoch the producer was admitted into.
		const late = await admitted(scope("c4"), "p4");
		published(await fx.publishChild(childKeyOf(root, "c4"), header("c4"), late));
		const current = bound(await resolveTreeBinding(fx.store, root.rootKey));
		expect((await sealSourceScope(current, 1)).kind).toBe("sealed");
		expect(refusalOf(await bindChild(childKeyOf(root, "c4"), late))).toMatchObject({
			kind: "not-admitted",
			reason: "sealed-epoch",
		});
		for (const name of ["c1", "c2", "c3", "c4"]) expect(await fx.read(childKeyOf(root, name))).toBe(header(name));
	});

	it("a capability revoked in another process fails the writer's next append, bytes unchanged", async () => {
		const root = await rootWithRecord(fx, "root");
		const key = childKeyOf(root, "c1");
		const capability = await admitted(fx.scopeOf(key) as ManagedChild, "p1");
		published(await fx.publishChild(key, header("c1"), capability));
		// The slot the producer is rebound to: published, its own producer settled.
		const other = childKeyOf(root, "c2");
		const holder = await admitted(fx.scopeOf(other) as ManagedChild, "p2");
		const first = published(await fx.publishChild(other, header("c2"), holder));
		const frontier = await capture(fx, other, first.incarnation, header("c2"));
		await settleProducer(holder, { kind: "published", receipt: first.receipt, frontier });
		const writer = writerOf(await bindChild(key, capability));
		expect("kind" in appendOwned(writer, Buffer.from(record("a")))).toBe(false);
		const said = runNsChildSync(`
const scope = ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(key)}, "mutate"));
const recovered = await ns.admitProducer(scope, { producerId: "p1" });
if (recovered.kind !== "admitted") { say({ recovered }); process.exit(0); }
const to = ns.classifySlotScope(ns.resolveFamily(${JSON.stringify(other)}, "mutate"));
say({ rebound: (await ns.rebindProducer(recovered.capability, to)).kind });
`);
		expect(said).toEqual([{ rebound: "rebound" }]);
		expect(appendOwned(writer, Buffer.from(record("late")))).toMatchObject({
			kind: "not-admitted",
			reason: "revoked",
		});
		expect(await fx.read(key)).toBe(header("c1") + record("a"));
	});

	it("bindWriter and appendOwned refuse a rebinding entry", async () => {
		const root = await rootWithRecord(fx, "root");
		const source = await admitted(fx.scopeOf(childKeyOf(root, "c1")) as ManagedChild, "p1");
		const key = childKeyOf(root, "c2");
		const scope = fx.scopeOf(key) as ManagedChild;
		const prepared = await prepareProducerRebind(source, scope, "move-1");
		if (prepared.kind !== "rebound") throw new Error(`not prepared: ${JSON.stringify(prepared)}`);
		// The move's own publication binds in its commit; the entry is still `rebinding` until destination-active.
		const family = mutableFamily(key);
		const reservation = reserved("c2");
		const sealed = sealedStage(family, header("c2"));
		let writer: WriterBinding | undefined;
		try {
			const receipt = tryWithGates([family, ...scopeDirRefs(scope)], gates =>
				publishAbsentForRebind(
					gates,
					family,
					sealed,
					{
						kind: "journal",
						sessionId: "c2",
						reservation,
						reason: "carry",
						admission: prepared.capability,
						bind: "owner",
					},
					"move-1",
				),
			);
			if (isRefusal(receipt) || !receipt.writer) throw new Error(`not published: ${JSON.stringify(receipt)}`);
			writer = receipt.writer;
			expect(appendOwned(writer, Buffer.from(record("a")))).toMatchObject({
				kind: "not-admitted",
				reason: "prepared",
			});
		} finally {
			releaseStage(sealed);
			if (writer) releaseWriter(writer);
			reservation.release();
		}
		expect(refusalOf(await bindChild(key, prepared.capability))).toMatchObject({
			kind: "not-admitted",
			reason: "prepared",
		});
		expect(await fx.read(key)).toBe(header("c2"));
	});
});
