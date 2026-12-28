/**
 * The tree ledger's shared rows (build plan Task 10's list), registered for one store: the file and memory stores in
 * `tree-file-memory.test.ts`, the keyed stores in `tree-keyed.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	admitProducer,
	beginTreeOperation,
	bindWriter,
	certifyTreeSpend,
	checkCoverage,
	forkTree,
	isRefusal,
	moveOwnedNoReplace,
	type NsRefusal,
	type Obligation,
	placeOrPay,
	readTreeScope,
	recordObservation,
	releaseWriter,
	resolveTreeBinding,
	retargetTree,
	retireMark,
	sealSourceScope,
	settleProducer,
	type TreeBinding,
	type TreeRecord,
	type Unknown,
} from "../../src/session/journal-ns";
import { obligationHolder, releaseRetained, retireRetained } from "../../src/session/journal-ns/tree/ops";
import { __setTreeStoreFaultForTests, adapterOf, freshRecord } from "../../src/session/journal-ns/tree/store";
import { reserved } from "./journal-ns";
import {
	capture,
	header,
	type ManagedChild,
	type PublishedChild,
	record,
	stem,
	type TreeFixture,
} from "./journal-ns-tree";

export function bound(value: unknown): TreeBinding {
	if (typeof value !== "object" || value === null || !("record" in value)) {
		throw new Error(`no binding: ${JSON.stringify(value)}`);
	}
	return value as TreeBinding;
}

/** A binding's tree ID, or the whole reply when it is not a binding. */
export function treeIdOf(value: unknown): string {
	if (typeof value === "object" && value !== null && "record" in value) return (value as TreeBinding).record.treeId;
	return JSON.stringify(value);
}

export function published(value: PublishedChild | NsRefusal | Unknown): PublishedChild {
	if (!("receipt" in value)) throw new Error(`not published: ${JSON.stringify(value)}`);
	return value;
}

export async function begin(
	fx: TreeFixture,
	rootKey: string,
	incarnation: string,
	extra: object = {},
): Promise<TreeBinding> {
	return bound(
		await beginTreeOperation(fx.store, {
			rootKey,
			rootIncarnation: incarnation,
			operationId: `op-${Math.random().toString(16).slice(2)}`,
			kind: "copy",
			scopes: [],
			...extra,
		}),
	);
}

export function obligation(
	id: string,
	sourceKey: string,
	frontier: Obligation["frontier"],
	extra: Partial<Obligation> = {},
) {
	return {
		obligationId: id,
		originSlot: sourceKey,
		sourceKey,
		frontier,
		destinationRoute: `dest/${id}.jsonl`,
		ancestors: [],
		retainedPaths: [],
		...extra,
	};
}

/** A root with a record and one obligation over a captured source of two records. */
export async function owed(fx: TreeFixture, name = "s1") {
	const rootKey = fx.key("root.jsonl");
	const rootInc = await fx.put(rootKey, header("root"));
	const sourceKey = fx.key(`${name}.jsonl`);
	const text = header(name) + record("a") + record("b");
	const sourceInc = await fx.put(sourceKey, text);
	const frontier = await capture(fx, sourceKey, sourceInc, text);
	const binding = bound(
		await recordObservation(await begin(fx, rootKey, rootInc), [obligation("ob1", sourceKey, frontier)]),
	);
	return { rootKey, rootInc, sourceKey, text, frontier, binding };
}

export async function admitted(scope: ManagedChild, producerId: string) {
	const result = await admitProducer(scope, { producerId });
	if (result.kind !== "admitted") throw new Error(`not admitted: ${JSON.stringify(result)}`);
	return result.capability;
}

export interface TreeRowOptions {
	/** Whether the store commits a managed child's first publication (SQL waits for its revision base, C1e). */
	readonly publishes: boolean;
}

/** Register the shared rows for the store `make` opens, one fresh fixture per row. */
export function treeLedgerRows(kind: string, make: () => Promise<TreeFixture>, options: TreeRowOptions): void {
	describe(`journal-ns tree ledger on ${kind}`, () => {
		let fx: TreeFixture;
		beforeEach(async () => {
			fx = await make();
		});
		afterEach(async () => {
			__setTreeStoreFaultForTests(undefined);
			await fx.remove();
		});

		it("a missing tree record is no-record, a failed read is unknown, never empty", async () => {
			const rootKey = fx.key("r1.jsonl");
			const inc = await fx.put(rootKey, header("r1"));
			expect(await resolveTreeBinding(fx.store, rootKey)).toEqual({ kind: "no-record" });
			const binding = await begin(fx, rootKey, inc);
			await fx.breakRecord(rootKey);
			expect(await resolveTreeBinding(fx.store, rootKey)).toMatchObject({ kind: "unknown" });
			expect((await readTreeScope(binding, { dirs: [stem(rootKey)], exactKeys: [rootKey] })).kind).toBe("unknown");
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).toBe("unknown");
		});

		it("begin persists intent before anything publishes, and a failed write refuses", async () => {
			const rootKey = fx.key("r1.jsonl");
			const inc = await fx.put(rootKey, header("r1"));
			const binding = await begin(fx, rootKey, inc, { operationId: "op-1" });
			const reread = bound(await resolveTreeBinding(fx.store, rootKey));
			expect(reread.record.operations).toEqual([{ operationId: "op-1", kind: "copy", state: "pending" }]);
			expect(reread.record.revision).toBe(binding.record.revision);
			const other = fx.key("r2.jsonl");
			const otherInc = await fx.put(other, header("r2"));
			__setTreeStoreFaultForTests({ write: () => true });
			const failed = await beginTreeOperation(fx.store, {
				rootKey: other,
				rootIncarnation: otherInc,
				operationId: "op-2",
				kind: "copy",
				scopes: [],
			});
			__setTreeStoreFaultForTests(undefined);
			expect(failed).toMatchObject({ kind: "unknown" });
			expect(await resolveTreeBinding(fx.store, other)).toEqual({ kind: "no-record" });
		});

		it("admission after seal returns sealed and no capability", async () => {
			const rootKey = fx.key("r1.jsonl");
			const inc = await fx.put(rootKey, header("r1"));
			await fx.nest(rootKey);
			const binding = await begin(fx, rootKey, inc);
			const sealed = await sealSourceScope(binding, 1);
			expect(sealed.kind).toBe("sealed");
			const scope = fx.scopeOf(path.join(stem(rootKey), "c1.jsonl")) as ManagedChild;
			const result = await admitProducer(scope, { producerId: "p1" });
			expect(result).toEqual({ kind: "sealed", rootKey: scope.chain[0]!.rootKey });
			expect(bound(await resolveTreeBinding(fx.store, rootKey)).record.producers).toEqual([]);
		});

		it("a lost admission acknowledgement is recovered by the same producer ID; a second ID cannot take the slot", async () => {
			const rootKey = fx.key("r1.jsonl");
			await fx.put(rootKey, header("r1"));
			await fx.nest(rootKey);
			const scope = fx.scopeOf(path.join(stem(rootKey), "c1.jsonl")) as ManagedChild;
			expect(scope.kind).toBe("managed-child");
			const first = await admitted(scope, "p1");
			const again = await admitted(scope, "p1");
			expect(again.capabilityId).toBe(first.capabilityId);
			expect(await admitProducer(scope, { producerId: "p2" })).toEqual({ kind: "busy", path: scope.childKey });
			const producers = bound(await resolveTreeBinding(fx.store, rootKey)).record.producers;
			expect(producers.map(producer => producer.producerId)).toEqual(["p1"]);
		});

		it.skipIf(!options.publishes)("settle needs a verified publication or a proven cancellation", async () => {
			const rootKey = fx.key("r1.jsonl");
			await fx.put(rootKey, header("r1"));
			await fx.nest(rootKey);
			const absent = fx.scopeOf(path.join(stem(rootKey), "c1.jsonl")) as ManagedChild;
			const cancelled = await admitted(absent, "p1");
			expect(await settleProducer(cancelled, { kind: "cancelled" })).toEqual({ kind: "settled" });
			const childKey = path.join(stem(rootKey), "c2.jsonl");
			const scope = fx.scopeOf(childKey) as ManagedChild;
			const capability = await admitted(scope, "p2");
			const text = header("c2") + record("x");
			const published = await fx.publishChild(childKey, text, capability);
			if (!("receipt" in published)) throw new Error(`not published: ${JSON.stringify(published)}`);
			expect((await settleProducer(capability, { kind: "cancelled" })).kind).toBe("changed");
			const frontier = await capture(fx, scope.childKey, published.incarnation, text);
			const forged = { ...published.receipt, committed: { ...published.receipt.committed, length: 3 } };
			expect((await settleProducer(capability, { kind: "published", receipt: forged, frontier })).kind).toBe(
				"changed",
			);
			expect(await settleProducer(capability, { kind: "published", receipt: published.receipt, frontier })).toEqual({
				kind: "settled",
			});
			const states = bound(await resolveTreeBinding(fx.store, rootKey)).record.producers.map(p => [
				p.producerId,
				p.state,
			]);
			expect(states).toEqual([
				["p1", "cancelled"],
				["p2", "settled"],
			]);
		});

		it("a frontier cannot be acknowledged without retained bytes", async () => {
			const { rootKey, sourceKey, frontier, binding } = await owed(fx);
			const missing = { ...frontier, objectId: "0".repeat(32) };
			const refused = await recordObservation(binding, [obligation("ob2", sourceKey, missing)]);
			expect(isRefusal(refused) && refused.kind).toBe("changed");
			expect(bound(await resolveTreeBinding(fx.store, rootKey)).record.revision).toBe(binding.record.revision);
		});

		it("the last retained copy cannot be retired while referenced", async () => {
			const { frontier, binding } = await owed(fx);
			const refused = await retireRetained(fx.store, frontier);
			expect(isRefusal(refused) && refused.kind).toBe("changed");
			expect(await releaseRetained(fx.store, frontier, obligationHolder(binding.record.treeId, "ob1"))).toBe(
				"removed",
			);
			expect(await retireRetained(fx.store, frontier)).toBe("retired");
		});

		it("coverage: header-only, torn tail, equal-length divergence and shorter prefix do not pay; equal and longer-with-prefix pay", async () => {
			const { text, binding } = await owed(fx);
			const target = async (name: string, body: string) => {
				const key = fx.key(`${name}.jsonl`);
				await fx.put(key, body);
				return key;
			};
			const cases: [string, string, string][] = [
				["header-only", header("s1"), "short"],
				["torn", header("s1") + record("a") + record("b") + '{"type":"mes', "unknown"],
				["diverged", header("s1") + record("a") + record("c"), "divergent"],
				["shorter", header("s1") + record("a"), "short"],
				["equal", text, "covered"],
				["longer", text + record("c"), "covered"],
			];
			for (const [name, body, expected] of cases) {
				const result = await checkCoverage(binding, "ob1", await target(name, body));
				expect([name, result.kind]).toEqual([name, expected]);
			}
			const shorter = await checkCoverage(binding, "ob1", fx.key("shorter.jsonl"));
			expect(shorter).toEqual({ kind: "short", missingFromRecord: 1 });
		});

		it("one target cannot pay two origin slots", async () => {
			const { rootKey, text, binding } = await owed(fx);
			const otherSource = fx.key("s1-copy.jsonl");
			const otherInc = await fx.put(otherSource, text);
			const otherFrontier = await capture(fx, otherSource, otherInc, text);
			const two = bound(await recordObservation(binding, [obligation("ob2", otherSource, otherFrontier)]));
			const targetKey = fx.key("target.jsonl");
			await fx.put(targetKey, text);
			const paid = await placeOrPay(two, "ob1", { kind: "verify-existing", targetKey });
			if (paid.kind !== "paid") throw new Error(`not paid: ${JSON.stringify(paid)}`);
			const second = await placeOrPay(paid.binding, "ob2", { kind: "verify-existing", targetKey });
			expect(second.kind).toBe("occupied");
			const after = bound(await resolveTreeBinding(fx.store, rootKey)).record.obligations;
			expect(after.map(ob => [ob.obligationId, ob.status])).toEqual([
				["ob1", "paid"],
				["ob2", "pending"],
			]);
		});

		it("retarget keeps obligations and paid receipts; a stale job cannot settle the moved tree", async () => {
			const { rootKey, text, binding } = await owed(fx);
			const targetKey = fx.key("target.jsonl");
			await fx.put(targetKey, text);
			const paid = await placeOrPay(binding, "ob1", { kind: "verify-existing", targetKey });
			if (paid.kind !== "paid") throw new Error(`not paid: ${JSON.stringify(paid)}`);
			const movedKey = fx.key("moved.jsonl");
			const movedInc = await fx.put(movedKey, header("root"));
			const moved = bound(
				await retargetTree(paid.binding, { rootKey: movedKey, incarnation: movedInc, moveId: "m1" }),
			);
			expect(moved.record.treeId).toBe(binding.record.treeId);
			expect(moved.record.obligations).toEqual(paid.binding.record.obligations);
			expect(moved.record.redirects).toEqual([
				{ fromKey: paid.binding.rootKey, toKey: moved.rootKey, moveId: "m1" },
			]);
			expect(await resolveTreeBinding(fx.store, rootKey)).toEqual({ kind: "no-record" });
			const stale = await sealSourceScope(paid.binding, 1);
			expect(isRefusal(stale) && stale.kind).toBe("changed");
			const staleObservation = await recordObservation(paid.binding, [obligation("ob9", rootKey, undefined)]);
			expect(isRefusal(staleObservation) && staleObservation.kind).toBe("changed");
			expect(bound(await resolveTreeBinding(fx.store, movedKey)).record).toEqual(moved.record);
		});

		it("fork copies obligations and references before its root", async () => {
			const { frontier, binding } = await owed(fx);
			const forkKey = fx.key("fork.jsonl");
			const forkInc = await fx.put(forkKey, header("fork"));
			__setTreeStoreFaultForTests({ write: (_namespace, what) => what === "fork-fail" });
			const failed = await forkTree(binding, {
				rootKey: forkKey,
				rootIncarnation: forkInc,
				operationId: "fork-fail",
			});
			__setTreeStoreFaultForTests(undefined);
			expect(failed).toMatchObject({ kind: "unknown" });
			expect(await resolveTreeBinding(fx.store, forkKey)).toEqual({ kind: "no-record" });
			const fork = bound(
				await forkTree(binding, { rootKey: forkKey, rootIncarnation: forkInc, operationId: "fork-1" }),
			);
			expect(fork.record.treeId).not.toBe(binding.record.treeId);
			expect(fork.record.obligations.map(ob => [ob.obligationId, ob.frontier])).toEqual([["ob1", frontier]]);
			await releaseRetained(fx.store, frontier, obligationHolder(binding.record.treeId, "ob1"));
			const refused = await retireRetained(fx.store, frontier);
			expect(isRefusal(refused) && refused.kind).toBe("changed");
		});

		it("retireMark retires only the paid mark", async () => {
			const rootKey = fx.key("root.jsonl");
			const rootInc = await fx.put(rootKey, header("root"));
			const m1 = { kind: "uncopied-mark" as const, markPath: fx.key("m1.uncopied") };
			const m2 = { kind: "uncopied-mark" as const, markPath: fx.key("m2.uncopied") };
			const text = header("s1") + record("a");
			const sourceKey = fx.key("s1.jsonl");
			const frontier = await capture(fx, sourceKey, await fx.put(sourceKey, text), text);
			const otherKey = fx.key("s2.jsonl");
			const otherText = header("s2") + record("b");
			const otherFrontier = await capture(fx, otherKey, await fx.put(otherKey, otherText), otherText);
			const started = await begin(fx, rootKey, rootInc, { legacy: [m1, m2] });
			expect(started.record.legacy.state).toBe("legacy-unknown");
			const binding = bound(
				await recordObservation(started, [
					obligation("ob1", sourceKey, frontier, { cause: m1.markPath }),
					obligation("ob2", otherKey, otherFrontier, { cause: m2.markPath }),
				]),
			);
			const targetKey = fx.key("t1.jsonl");
			await fx.put(targetKey, text);
			const paid = await placeOrPay(binding, "ob1", { kind: "verify-existing", targetKey });
			if (paid.kind !== "paid") throw new Error(`not paid: ${JSON.stringify(paid)}`);
			const wrong = await retireMark(paid.binding, m2, paid.receipt);
			expect(isRefusal(wrong) && wrong.kind).toBe("changed");
			const noMark = await retireMark(paid.binding, { kind: "no-mark" }, paid.receipt);
			expect(isRefusal(noMark) && noMark.kind).toBe("changed");
			const retired = bound(await retireMark(paid.binding, m1, paid.receipt));
			expect(retired.record.legacy).toEqual({ state: "legacy-unknown", causes: [m2] });
		});

		it("certifyTreeSpend is exact only for a complete scope with no debt and matching summaries; partial otherwise", async () => {
			const rootKey = fx.key("root.jsonl");
			const rootInc = await fx.put(rootKey, header("root") + record("a"));
			await fx.setSpend(rootKey, 5);
			const binding = await begin(fx, rootKey, rootInc);
			const exact = await certifyTreeSpend(fx.store, rootKey, fx.storage);
			expect(exact).toMatchObject({ kind: "exact", total: 5, treeRevision: binding.record.revision });
			const source = { namespace: fx.store.namespace, rootKey, prefixes: [], exactKeys: [] };
			const scoped = await begin(fx, rootKey, rootInc, { scopes: [source] });
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).toBe("partial");
			const sealed = await sealSourceScope(scoped, 1);
			if (sealed.kind !== "sealed") throw new Error(`not sealed: ${JSON.stringify(sealed)}`);
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).toBe("exact");
			await fx.appendRaw(rootKey, record("b"));
			const stale = await certifyTreeSpend(fx.store, rootKey, fx.storage);
			expect(stale.kind).toBe("partial");
			await fx.setSpend(rootKey, 7);
			expect(await certifyTreeSpend(fx.store, rootKey, fx.storage)).toMatchObject({ kind: "exact", total: 7 });
			const text = header("s1") + record("a");
			const sourceKey = fx.key("s1.jsonl");
			const frontier = await capture(fx, sourceKey, await fx.put(sourceKey, text), text);
			await recordObservation(sealed.binding, [obligation("ob1", sourceKey, frontier)]);
			const owing = await certifyTreeSpend(fx.store, rootKey, fx.storage);
			expect(owing).toMatchObject({ kind: "partial", subtotal: 7 });
		});

		it("legacy-unknown survives adopt, move and fork", async () => {
			const rootKey = fx.key("root.jsonl");
			const rootInc = await fx.put(rootKey, header("root"));
			const adopted = await begin(fx, rootKey, rootInc, { legacy: [{ kind: "no-mark" }] });
			expect(adopted.record.legacy.state).toBe("legacy-unknown");
			const again = await begin(fx, rootKey, rootInc);
			expect(again.record.legacy.state).toBe("legacy-unknown");
			const movedKey = fx.key("moved.jsonl");
			const moved = bound(
				await retargetTree(again, {
					rootKey: movedKey,
					incarnation: await fx.put(movedKey, header("root")),
					moveId: "m1",
				}),
			);
			expect(moved.record.legacy).toEqual(adopted.record.legacy);
			const forkKey = fx.key("fork.jsonl");
			const fork = bound(
				await forkTree(moved, {
					rootKey: forkKey,
					rootIncarnation: await fx.put(forkKey, header("fork")),
					operationId: "f1",
				}),
			);
			expect(fork.record.legacy).toEqual(adopted.record.legacy);
		});

		it("a concurrent insertion conflicts at commit instead of escaping a prior empty read", async () => {
			const adapter = adapterOf(fx.store);
			if (isRefusal(adapter)) throw new Error("the fixture's store has no adapter");
			const rootKey = adapter.canonicalKey(fx.key("r1.jsonl"));
			if (isRefusal(rootKey)) throw new Error(`no key: ${JSON.stringify(rootKey)}`);
			const incarnation = await fx.put(rootKey, header("r1"));
			expect(await adapter.readTree(rootKey)).toBeUndefined();
			const winner = freshRecord(rootKey, incarnation);
			const loser = freshRecord(rootKey, incarnation);
			const insert = (operationId: string, next: TreeRecord) =>
				adapter.commit({ operationId, trees: [{ rootKey, expected: 0, next }] });
			expect(await insert("insert-1", winner)).toBe("committed");
			expect(await insert("insert-2", loser)).toMatchObject({ kind: "changed" });
			expect(bound(await resolveTreeBinding(fx.store, rootKey)).record.treeId).toBe(winner.treeId);
		});

		it("a stale binding cannot overwrite the new tree at a moved root's old key", async () => {
			const old = fx.key("original.jsonl");
			const moved = fx.key("moved.jsonl");
			const originalId = "original";
			const original = await begin(fx, old, await fx.put(old, header(originalId)));
			if (fx.kind === "file") {
				const reservation = reserved(originalId);
				try {
					const writer = await bindWriter({ path: old, sessionId: originalId, reservation, mode: "owner" });
					if (isRefusal(writer)) throw new Error(JSON.stringify(writer));
					const result = await moveOwnedNoReplace({
						writer,
						destination: moved,
						reservation,
						drainAtSource: async () => {},
					});
					expect(result).toMatchObject({ disposition: "moved", diagnostics: [] });
					if (result.binding !== "unresolved") releaseWriter(result.binding);
				} finally {
					reservation.release();
				}
			} else {
				await fx.storage.rename(old, moved);
				const adapter = adapterOf(fx.store);
				if (isRefusal(adapter)) throw new Error(JSON.stringify(adapter));
				const incarnation = await adapter.incarnationOf(moved);
				if (typeof incarnation !== "string") throw new Error(JSON.stringify(incarnation));
				bound(await retargetTree(original, { rootKey: moved, incarnation, moveId: "move-original" }));
			}
			expect(await resolveTreeBinding(fx.store, old)).toMatchObject({ kind: "no-record" });
			expect(await resolveTreeBinding(fx.store, moved)).toMatchObject({
				record: { treeId: original.record.treeId },
			});
			expect(await sealSourceScope(original, 1)).toMatchObject({ kind: "changed" });
			const replacement = await begin(fx, old, await fx.put(old, header("replacement")));
			expect(replacement.record.root.incarnation).not.toBe(original.record.root.incarnation);
			expect(replacement.record.treeId).not.toBe(original.record.treeId);
			expect(replacement.record.revision).toBe(original.record.revision);
			const reply = await sealSourceScope(original, 1);
			const current = bound(await resolveTreeBinding(fx.store, old));
			const got = { kind: reply.kind, treeId: current.record.treeId, incarnation: current.record.root.incarnation };
			const { treeId, root } = replacement.record;
			expect(got).toEqual({ kind: "changed", treeId, incarnation: root.incarnation });
		});

		it("a journal published at a deleted root's key does not resolve to the old tree; begin starts a new one", async () => {
			const rootKey = fx.key("root.jsonl");
			const inc = await fx.put(rootKey, header("first") + record("a"));
			const old = await begin(fx, rootKey, inc);
			await fx.removeJournal(rootKey, "first");
			expect(await fx.read(rootKey)).toBeUndefined();
			const next = await fx.put(rootKey, header("second"));
			expect(next).not.toBe(inc);
			expect(treeIdOf(await resolveTreeBinding(fx.store, rootKey))).not.toBe(old.record.treeId);
			const started = await begin(fx, rootKey, next);
			expect(started.record.treeId).not.toBe(old.record.treeId);
			expect(started.record.root.incarnation).toBe(next);
			expect(bound(await resolveTreeBinding(fx.store, rootKey)).record.treeId).toBe(started.record.treeId);
		});

		it("a journal at a reused root key is never bound to an earlier tree that still owes, nor replaces it", async () => {
			const { rootKey, binding } = await owed(fx);
			await fx.removeJournal(rootKey, "root");
			const next = await fx.put(rootKey, header("second"));
			expect(treeIdOf(await resolveTreeBinding(fx.store, rootKey))).not.toBe(binding.record.treeId);
			const started = await beginTreeOperation(fx.store, {
				rootKey,
				rootIncarnation: next,
				operationId: "op-second",
				kind: "copy",
				scopes: [],
			});
			expect(treeIdOf(started)).not.toBe(binding.record.treeId);
			// The earlier tree's debt stays where it was: no fresh record replaced it.
			expect("record" in started).toBe(false);
			const adapter = adapterOf(fx.store);
			if (isRefusal(adapter)) throw new Error(JSON.stringify(adapter));
			expect(await adapter.readTree(binding.rootKey)).toEqual(binding.record);
		});

		it("a fork of a stale binding refuses or still carries the obligation recorded since", async () => {
			const rootKey = fx.key("root.jsonl");
			const rootInc = await fx.put(rootKey, header("root"));
			const stale = await begin(fx, rootKey, rootInc);
			const sourceKey = fx.key("s1.jsonl");
			const text = header("s1") + record("a");
			const frontier = await capture(fx, sourceKey, await fx.put(sourceKey, text), text);
			bound(await recordObservation(stale, [obligation("ob1", sourceKey, frontier)]));
			const forkKey = fx.key("fork.jsonl");
			const fork = await forkTree(stale, {
				rootKey: forkKey,
				rootIncarnation: await fx.put(forkKey, header("fork")),
				operationId: "f1",
			});
			const carried = "record" in fork ? fork.record.obligations.map(ob => ob.obligationId) : "refused";
			expect(carried === "refused" || carried.includes("ob1")).toBe(true);
		});

		/** A fork of `binding` whose root holds a journal with a matching summary of 3. */
		async function forkOf(binding: TreeBinding): Promise<string> {
			const forkKey = fx.key("fork.jsonl");
			const forkInc = await fx.put(forkKey, header("fork") + record("f"));
			await fx.setSpend(forkKey, 3);
			bound(await forkTree(binding, { rootKey: forkKey, rootIncarnation: forkInc, operationId: "f1" }));
			return forkKey;
		}

		/** A root with an open source scope, a live producer, or both; the source is not exact. */
		async function inFlight(work: { scope: boolean; producer: boolean }): Promise<TreeBinding> {
			const rootKey = fx.key("root.jsonl");
			const rootInc = await fx.put(rootKey, header("root"));
			await fx.nest(rootKey);
			const source = { namespace: fx.store.namespace, rootKey, prefixes: [], exactKeys: [] };
			await begin(fx, rootKey, rootInc, { scopes: work.scope ? [source] : [] });
			if (work.producer) await admitted(fx.scopeOf(path.join(stem(rootKey), "c1.jsonl")) as ManagedChild, "p1");
			const current = bound(await resolveTreeBinding(fx.store, rootKey));
			expect(current.record.scopes.map(scope => scope.state)).toEqual(work.scope ? ["open"] : []);
			expect(current.record.producers.map(producer => producer.producerId)).toEqual(work.producer ? ["p1"] : []);
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).not.toBe("exact");
			return current;
		}

		it("a fork of a source with an open scope and an admitted producer is not exact", async () => {
			const forkKey = await forkOf(await inFlight({ scope: true, producer: true }));
			expect((await certifyTreeSpend(fx.store, forkKey, fx.storage)).kind).not.toBe("exact");
		});

		it("a fork of a source with an open scope and no producer is not exact", async () => {
			const forkKey = await forkOf(await inFlight({ scope: true, producer: false }));
			expect((await certifyTreeSpend(fx.store, forkKey, fx.storage)).kind).not.toBe("exact");
		});

		it("a fork of a source with an admitted producer and no open scope is not exact", async () => {
			const forkKey = await forkOf(await inFlight({ scope: false, producer: true }));
			expect((await certifyTreeSpend(fx.store, forkKey, fx.storage)).kind).not.toBe("exact");
		});

		it("after the paying target is deleted, the tree is not exact and the target pays no more", async () => {
			const { rootKey, text, binding } = await owed(fx);
			await fx.setSpend(rootKey, 5);
			const targetKey = fx.key("target.jsonl");
			const targetSession = "s1";
			await fx.put(targetKey, text);
			const paid = await placeOrPay(binding, "ob1", { kind: "verify-existing", targetKey });
			if (paid.kind !== "paid") throw new Error(`not paid: ${JSON.stringify(paid)}`);
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).toBe("exact");
			await fx.removeJournal(targetKey, targetSession);
			expect(await fx.read(targetKey)).toBeUndefined();
			expect((await certifyTreeSpend(fx.store, rootKey, fx.storage)).kind).not.toBe("exact");
			const again = await placeOrPay(paid.binding, "ob1", { kind: "verify-existing", targetKey });
			expect(again.kind).not.toBe("paid");
		});

		it.skipIf(!options.publishes)(
			"a producer whose published journal was then deleted is not settled as a proven no-publication",
			async () => {
				const rootKey = fx.key("root.jsonl");
				await begin(fx, rootKey, await fx.put(rootKey, header("root")));
				await fx.nest(rootKey);
				const key = path.join(stem(rootKey), "c1.jsonl");
				const capability = await admitted(fx.scopeOf(key) as ManagedChild, "p1");
				published(await fx.publishChild(key, header("c1"), capability));
				await fx.removeJournal(key, "c1", capability);
				expect(await fx.read(key)).toBeUndefined();
				expect(await settleProducer(capability, { kind: "cancelled" })).not.toEqual({ kind: "settled" });
			},
		);

		for (const fresh of [false, true]) {
			const which = fresh ? "the current binding" : "the binding that recorded the obligation";
			it.skipIf(!options.publishes)(
				`placeOrPay with a capability for another slot is refused not-admitted at ${which} and pays nothing`,
				async () => {
					const { rootKey, text, binding } = await owed(fx);
					await fx.nest(rootKey);
					const targetKey = path.join(stem(rootKey), "t.jsonl");
					const own = await admitted(fx.scopeOf(targetKey) as ManagedChild, "p-target");
					published(await fx.publishChild(targetKey, text, own));
					// A capability admitted for another slot, presented for the occupied target.
					const otherKey = path.join(stem(rootKey), "other.jsonl");
					const foreign = await admitted(fx.scopeOf(otherKey) as ManagedChild, "p-other");
					const at = fresh ? bound(await resolveTreeBinding(fx.store, rootKey)) : binding;
					const result = await placeOrPay(at, "ob1", { kind: "publish", targetKey, admission: foreign });
					const after = bound(await resolveTreeBinding(fx.store, rootKey)).record.obligations[0]!;
					expect({ result: result.kind, status: after.status, producerId: after.producerId ?? null }).toEqual({
						result: "not-admitted",
						status: "pending",
						producerId: null,
					});
				},
			);
		}
	});
}
