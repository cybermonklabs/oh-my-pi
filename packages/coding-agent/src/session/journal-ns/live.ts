/**
 * The live-entry probe of one directory (D.3), for the whole-directory mutations that must not run while module
 * state is live there: held slot leases, live stage owners, pending decision intents and tree intents. It probes
 * leases without taking them and never settles anything.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type DecisionRecord, readDecision } from "./decision-record";
import { readDomainUnderGate, sameIdentity } from "./domain";
import { errorCode, isRefusal, JournalNsUsageError, type NsRefusal } from "./errors";
import { type GateToken, gateCovers, resolveDirectory } from "./gates";
import { NS_DIR, nsPath } from "./names";
import { type FileIdentity, journalNsNative } from "./native";
import { probeSlotLease } from "./slots";
import { stageOwnerWindowsKey } from "./stage";
import { type WriterBinding, writerSlot } from "./writer";

export interface LiveEntry {
	readonly path: string;
	readonly why: "slot-lease" | "stage-owner" | "pending-intent" | "tree-intent";
	readonly state: "held" | "unknown";
	readonly operationId?: string;
}

/**
 * C3's `assertNoLiveTree` probe of `dir` under `gates`, which must cover it (else a usage error). Every allocated slot
 * lease and every stage owner lease is probed (never taken); every decision record is read for a pending create,
 * write, unfinished move, retirement or recovery and for a tree mark; `.omp-ns/tree-intents/` is listed. A lease a
 * binding in `exclude` holds is not live. An unreadable record, log or lease is an entry in state "unknown". A
 * directory without `.omp-ns` is idle.
 */
export function probeLiveEntries(
	gates: GateToken,
	dir: string,
	exclude: readonly WriterBinding[] = [],
): { readonly kind: "idle" } | { readonly kind: "live"; readonly entries: readonly LiveEntry[] } | NsRefusal {
	const ref = resolveDirectory(dir, "read");
	if (isRefusal(ref)) return ref;
	if (!gateCovers(gates, ref)) throw new JournalNsUsageError(`the gate token does not cover ${ref.path}`);
	const abs = ref.path;
	let nsStat: fs.Stats | undefined;
	try {
		nsStat = fs.lstatSync(path.join(abs, NS_DIR), { throwIfNoEntry: false });
	} catch {
		return { kind: "live", entries: [{ path: path.join(abs, NS_DIR), why: "slot-lease", state: "unknown" }] };
	}
	if (!nsStat) return { kind: "idle" };
	const entries: LiveEntry[] = [];
	const domain = readDomainUnderGate(abs, ref.dirIdentity);
	if (isRefusal(domain)) {
		entries.push({ path: nsPath(abs, "allocations"), why: "slot-lease", state: "unknown" });
	} else {
		const excluded = new Set(
			exclude.flatMap(writer => {
				const held = writerSlot(writer);
				return held && sameIdentity(held.dirIdentity, ref.dirIdentity) ? [held.slotId] : [];
			}),
		);
		for (const slot of [...domain.slots.values()].sort((a, b) => a.seq - b.seq)) {
			const file = path.join(abs, slot.slotKey);
			if (!excluded.has(slot.slotId)) {
				const lease = probeSlotLease(domain, slot);
				if (lease === "held") entries.push({ path: file, why: "slot-lease", state: "held" });
				else if (lease === "absent") entries.push({ path: file, why: "slot-lease", state: "unknown" });
			}
			const record = readDecision(domain, slot);
			if (isRefusal(record)) {
				entries.push({ path: file, why: "pending-intent", state: "unknown" });
				continue;
			}
			const pending =
				record.intent?.operationId ??
				record.write?.operationId ??
				// An unfinished move and an unsettled backup recovery are pending intents too (D.3).
				unfinishedMove(record) ??
				record.recovery?.operationId ??
				(record.disposition === "retire-pending" || record.disposition === "recovery-pending"
					? record.operationId
					: undefined);
			if (pending) entries.push({ path: file, why: "pending-intent", state: "held", operationId: pending });
			const mark = record.pendingTreeIntent;
			if (mark) entries.push({ path: file, why: "tree-intent", state: "held", operationId: mark.operationId });
		}
	}
	entries.push(...stageOwners(abs, ref.dirIdentity));
	entries.push(...treeIntents(abs));
	return entries.length === 0 ? { kind: "idle" } : { kind: "live", entries };
}

/**
 * The operation ID of a move this slot still owes a step to, else `undefined` (D.3). A record is a pending intent
 * exactly while something is still owed on it, so a completed move leaves no directory live for ever. A `prepared`
 * move owes its commit or its cancellation; an attempt left at `source-active` owes its retained snapshot, which a
 * retry may still activate (design M.3). A `destination-active` record owes nothing at the destination, which the
 * commit made authoritative. At the source it stays pending until the source is `retired` or the move kept it as a
 * snapshot (`retained`): the commit alone does not end the move, its source cleanup is still owed.
 */
function unfinishedMove(record: DecisionRecord): string | undefined {
	const move = record.move;
	if (!move) return undefined;
	const owesNothing =
		move.phase === "destination-active" &&
		(move.role === "destination" || record.disposition === "retired" || move.retained === true);
	return owesNothing ? undefined : move.operationId;
}

/** Every stage of `dir` whose owner lease is held, or whose owner cannot be probed. */
function stageOwners(dir: string, dirIdentity: FileIdentity): LiveEntry[] {
	const root = nsPath(dir, "stage");
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch (error) {
		return errorCode(error) === "ENOENT" ? [] : [{ path: root, why: "stage-owner", state: "unknown" }];
	}
	const rids = [...new Set(names.map(name => (name.endsWith(".owner") ? name.slice(0, -".owner".length) : name)))];
	const entries: LiveEntry[] = [];
	for (const rid of rids.sort()) {
		const stageDir = path.join(root, rid);
		let owner: "held" | "free" | "absent";
		try {
			owner = journalNsNative().probeLease(path.join(root, `${rid}.owner`), stageOwnerWindowsKey(dirIdentity, rid));
		} catch {
			owner = "absent";
		}
		if (owner === "held") entries.push({ path: stageDir, why: "stage-owner", state: "held" });
		else if (owner === "absent") entries.push({ path: stageDir, why: "stage-owner", state: "unknown" });
	}
	return entries;
}

/** Every multi-scope tree intent copy in `dir`'s `.omp-ns/tree-intents/`. */
function treeIntents(dir: string): LiveEntry[] {
	const root = nsPath(dir, "tree-intents");
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch (error) {
		return errorCode(error) === "ENOENT" ? [] : [{ path: root, why: "tree-intent", state: "unknown" }];
	}
	return names.sort().map((name): LiveEntry => ({
		path: path.join(root, name),
		why: "tree-intent",
		state: "held",
		operationId: name,
	}));
}
