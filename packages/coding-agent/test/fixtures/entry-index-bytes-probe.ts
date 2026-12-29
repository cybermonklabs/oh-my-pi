/**
 * Child process for "the bytes the tool facts and cold-mark indexes hold" in test/session/entry-index-lists.test.ts.
 * It counts the bytes of the whole heap before and after it lets something go, so everything else freed in between
 * counts too. In a process that ran other test files the engine drops their compiled code at any later collection, more
 * than the bound allows; here nothing else ran. It prints one JSON line: the entries of the branch, the heap's bytes
 * with and without an array of a slot per entry, and with and without the two indexes the appends fed.
 */
import { heapStats } from "bun:jsc";
import { coldMarkChanges } from "@oh-my-pi/pi-coding-agent/session/cold-mark-changes";
import { toolFactsIndex } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionEntryIndexHooks } from "@oh-my-pi/pi-coding-agent/session/session-entry-indexes";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { collectGarbage } from "../helpers/heap-snapshot";

const entries = Number(process.argv[2]);
if (!Number.isInteger(entries) || entries <= 0) throw new Error("usage: entry-index-bytes-probe.ts <entries>");

/**
 * What a count of the heap holds alive through the collections before it. A module binding stays rooted across every
 * await; a local the probe no longer reads need not, as the engine saves across a suspension only the locals read
 * after it.
 */
const held: {
	manager?: SessionManager;
	indexes?: readonly SessionEntryIndexHooks[];
	copy?: readonly SessionEntry[];
} = {};

async function settledBytes(): Promise<number> {
	await collectGarbage();
	return heapStats().heapSize;
}

/**
 * Full collections until every target of `refs` is gone, at most 20; whether they all went. Each round starts in a
 * fresh task ({@link collectGarbage}): a target a round finds alive stays alive to the end of the task that read it.
 */
async function collected(refs: readonly WeakRef<object>[]): Promise<boolean> {
	for (let round = 0; round < 20; round++) {
		await collectGarbage(1);
		if (refs.every(ref => ref.deref() === undefined)) return true;
	}
	return false;
}

/**
 * An array of a slot per entry of `list`, built by appends as an index keeping one would, held in `held.copy`. Built
 * in a call that returns only a weak reference, so once `held` lets go nothing else holds it.
 */
function holdCopyOf(list: readonly SessionEntry[]): WeakRef<object> {
	const copy: SessionEntry[] = [];
	for (let position = 0; position < list.length; position++) copy[position] = list[position]!;
	held.copy = copy;
	return new WeakRef(copy);
}

/** The session's tool facts and cold-mark indexes, held in `held.indexes`; weak references to them, as for a copy. */
function holdIndexesOf(manager: SessionManager): WeakRef<object>[] {
	const indexes = [manager.entryIndex(toolFactsIndex), manager.entryIndex(coldMarkChanges)];
	held.indexes = indexes;
	return indexes.map(index => new WeakRef(index));
}

const manager = SessionManager.inMemory(process.cwd());
held.manager = manager;
for (let n = 0; n < entries; n++) manager.appendCustomEntry("test.entry-index-bytes.step");

const copy = holdCopyOf(manager.getEntriesView());
const withCopy = await settledBytes();
held.copy = undefined;
const copyGone = await collected([copy]);
const withoutCopy = await settledBytes();

// The instances the appends fed. A change naming no entry replaces them, and then only `held` holds them.
const indexes = holdIndexesOf(manager);
manager.notifyBodyMutated();
const replaced =
	!held.indexes?.includes(manager.entryIndex(toolFactsIndex)) &&
	!held.indexes?.includes(manager.entryIndex(coldMarkChanges));
const withIndexes = await settledBytes();
held.indexes = undefined;
const indexesGone = await collected(indexes);
const withoutIndexes = await settledBytes();

process.stdout.write(
	`${JSON.stringify({
		entries: manager.getLoadedBranch().length,
		withCopy,
		copyGone,
		withoutCopy,
		replaced,
		withIndexes,
		indexesGone,
		withoutIndexes,
	})}\n`,
);
