/**
 * The collab drawer's poll loop with a host that projects each window: the host applies a window's own records to its
 * entries (as `applyRecordsForReader` with `window: true`), sends `projectionRevision`, and puts the next offset in
 * `nextByte`, while `newSize` stays the file's size. Each row compares the rows the loop shows with those of one read
 * of the whole transcript: the loop follows `nextByte`, reads again from byte 0 when the revision changes or the
 * transcript gets shorter than what was read (a replacement), shows the rows of that read even when there are none,
 * and reads again from byte 0 when a later window brings an entry with the id of an entry a record of its own window
 * named; when that would come back to the same reply, it reports the ids it leaves (`onUnrestored`), which the drawer
 * shows under the transcript, until the next read from byte 0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { applyRecordsForReader } from "@oh-my-pi/pi-coding-agent/session/withheld";
import type { SessionEntry } from "@oh-my-pi/pi-wire";
import type { TranscriptResult } from "../../../collab-web/src/lib/client";
import { startTranscriptPolling } from "../../../collab-web/src/lib/transcript-poll";

const NOTICE = "prune notice";
const timestamp = "2025-01-01T00:00:00.000Z";
const INTERVAL_MS = 1_000;

function call(id: string, parentId: string, toolCallId: string): FileEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: toolCallId } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		},
	};
}

function result(id: string, parentId: string, toolCallId: string, text: string): FileEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text }],
		},
	};
}

/**
 * The transcript up to the prune of the first result, and what a later window brings: a second result, with the
 * first result's id `result` or, for `secondId`, its own.
 */
function transcript(secondId = "result"): { first: FileEntry[]; second: FileEntry[] } {
	return {
		first: [
			{
				type: "session",
				id: "01a1f900-0000-7000-8000-0000000000e9",
				version: CURRENT_SESSION_VERSION,
				cwd: "/w",
				timestamp,
			},
			{
				type: "message",
				id: "prompt",
				parentId: null,
				timestamp,
				message: { role: "user", content: "go", timestamp: 0 },
			},
			call("call-1", "prompt", "tool-use-1"),
			result("result", "call-1", "tool-use-1", "first output"),
			{
				type: "custom",
				customType: "tool_result_prune",
				id: "prune",
				parentId: "result",
				timestamp,
				data: { results: [{ entryId: "result", notice: NOTICE, prunedAt: 3 }] },
			},
		],
		second: [call("call-2", "prune", "tool-use-2"), result(secondId, "call-2", "tool-use-2", "second output")],
	};
}

const lines = (entries: readonly FileEntry[]) => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");

/**
 * A host that serves `entries()` projected: a reply from byte `fromByte` covers the lines up to the next of `ends()`
 * past it (or the end), with that window's records applied and the ids `withheld()` names left out, and the
 * revision `revision()` (by default `revision-1`; `undefined` for a transcript the host does not project). Asked from
 * past the end, it replies as the collab host does (`#handleFetchTranscript`): no text, the size as `newSize`, and no
 * revision.
 */
function projectingHost(
	entries: () => readonly FileEntry[],
	options: {
		ends?: () => readonly number[];
		revision?: () => string | undefined;
		withheld?: () => ReadonlySet<string>;
	} = {},
) {
	const reads: number[] = [];
	let lastRead: Promise<TranscriptResult | null> = Promise.resolve(null);
	const fetch = (fromByte: number): Promise<TranscriptResult | null> => {
		reads.push(fromByte);
		const all = entries();
		const size = Buffer.byteLength(lines(all));
		if (fromByte > size) {
			lastRead = Promise.resolve({ kind: "rows", text: "", newSize: size });
			return lastRead;
		}
		const end = options.ends?.().find(at => at > fromByte) ?? size;
		const window: FileEntry[] = [];
		let at = 0;
		for (const entry of all) {
			if (at >= fromByte && at < end) window.push(structuredClone(entry));
			at += Buffer.byteLength(`${JSON.stringify(entry)}\n`);
		}
		const withheld = options.withheld?.() ?? new Set<string>();
		const projected = applyRecordsForReader(window, { window: true }).filter(entry => !withheld.has(entry.id));
		lastRead = Promise.resolve({
			kind: "rows",
			text: lines(projected),
			newSize: size,
			nextByte: end,
			projectionRevision: options.revision ? options.revision() : "revision-1",
		});
		return lastRead;
	};
	return { reads, fetch, settle: () => lastRead };
}

/** The tool results' texts and the ids of the rows the loop showed last. */
function shownRows(shown: readonly (readonly SessionEntry[])[]): { ids: string[]; results: string[] } {
	const rows = shown.at(-1) ?? [];
	const results: string[] = [];
	for (const row of rows) {
		if (row.type !== "message" || row.message.role !== "toolResult") continue;
		const part = row.message.content[0];
		results.push(part?.type === "text" ? part.text : "?");
	}
	return { ids: rows.map(row => row.id), results };
}

/** Start the drawer's loop on `host`, and let it poll `polls` more times. */
async function pollDrawer(host: ReturnType<typeof projectingHost>) {
	const shown: (readonly SessionEntry[])[] = [];
	const errors: string[] = [];
	const unrestored: (readonly string[])[] = [];
	const poller = startTranscriptPolling({
		fetch: host.fetch,
		onRows: rows => shown.push(rows),
		onError: message => errors.push(message),
		onUnrestored: ids => unrestored.push(ids),
		quiescent: () => false,
		intervalMs: INTERVAL_MS,
		idlePollsBeforeStop: 2,
	});
	await host.settle();
	return {
		shown,
		errors,
		unrestored,
		poller,
		async poll(polls: number) {
			for (let poll = 0; poll < polls; poll++) {
				vi.advanceTimersByTime(INTERVAL_MS);
				await host.settle();
			}
		},
	};
}

describe("collab drawer with a host that projects each window", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	it("control: one reply of the whole transcript shows the first result as written and the second pruned", async () => {
		const { first, second } = transcript();
		const host = projectingHost(() => [...first, ...second]);
		const drawer = await pollDrawer(host);
		await drawer.poll(2);
		drawer.poller.dispose();
		expect(drawer.errors).toEqual([]);
		expect(shownRows(drawer.shown).results).toEqual(["first output", NOTICE]);
		expect(drawer.unrestored).toEqual([]);
	});

	it("a later reply with an entry of a pruned result's id makes the loop read again from byte 0", async () => {
		const { first, second } = transcript();
		let entries = first;
		const host = projectingHost(() => entries);
		const drawer = await pollDrawer(host);
		expect(shownRows(drawer.shown).results).toEqual([NOTICE]);
		const firstEnd = Buffer.byteLength(lines(first));
		entries = [...first, ...second];
		await drawer.poll(3);
		drawer.poller.dispose();
		expect(host.reads.slice(0, 3)).toEqual([0, firstEnd, 0]);
		expect(shownRows(drawer.shown).results).toEqual(["first output", NOTICE]);
		expect(shownRows(drawer.shown).ids).toEqual(["prompt", "call-1", "result", "call-2", "result"]);
	});

	it("the loop reads on from nextByte, not from newSize, when a reply ends before the file does", async () => {
		const { first, second } = transcript("result-2");
		const firstEnd = Buffer.byteLength(lines(first));
		const host = projectingHost(() => [...first, ...second], { ends: () => [firstEnd] });
		const drawer = await pollDrawer(host);
		await drawer.poll(2);
		drawer.poller.dispose();
		expect(host.reads.slice(0, 2)).toEqual([0, firstEnd]);
		expect(shownRows(drawer.shown).results).toEqual([NOTICE, "second output"]);
	});

	it("a reply with another projection revision makes the loop read again from byte 0", async () => {
		const { first, second } = transcript("result-2");
		let entries = first;
		let revision = "revision-1";
		let withheld = new Set<string>();
		const host = projectingHost(() => entries, { revision: () => revision, withheld: () => withheld });
		const drawer = await pollDrawer(host);
		expect(shownRows(drawer.shown).ids).toEqual(["prompt", "call-1", "result"]);
		// The host now withholds the prompt: the rows of the first reply no longer apply.
		entries = [...first, ...second];
		revision = "revision-2";
		withheld = new Set(["prompt"]);
		await drawer.poll(3);
		drawer.poller.dispose();
		expect(host.reads.slice(0, 3)).toEqual([0, Buffer.byteLength(lines(first)), 0]);
		expect(shownRows(drawer.shown).ids).toEqual(["call-1", "result", "call-2", "result-2"]);
	});

	it("when reading again would come back to the same reply, the loop reads again once and logs the id", async () => {
		const { first, second } = transcript();
		const firstEnd = Buffer.byteLength(lines(first));
		const size = Buffer.byteLength(lines([...first, ...second]));
		const host = projectingHost(() => [...first, ...second], { ends: () => [firstEnd] });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const drawer = await pollDrawer(host);
			await drawer.poll(6);
			drawer.poller.dispose();
			expect(host.reads.slice(0, 5)).toEqual([0, firstEnd, 0, firstEnd, size]);
			expect(host.reads.slice(5).every(at => at === size)).toBe(true);
			const logged = warn.mock.calls.filter(([message]) => String(message).startsWith("collab: earlier rows"));
			expect(logged.map(([, ids]) => ids)).toEqual([["result"]]);
			// The drawer shows the id under the transcript (`TranscriptNotices`).
			expect(drawer.unrestored).toEqual([["result"]]);
		} finally {
			warn.mockRestore();
		}
	});

	it("the ids left with the records' fields are cleared when the loop reads again from byte 0", async () => {
		const { first, second } = transcript();
		const firstEnd = Buffer.byteLength(lines(first));
		let revision = "revision-1";
		const host = projectingHost(() => [...first, ...second], { ends: () => [firstEnd], revision: () => revision });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const drawer = await pollDrawer(host);
			await drawer.poll(6);
			expect(drawer.unrestored).toEqual([["result"]]);
			// The host now projects otherwise: the loop reads again from byte 0, and the ids no longer apply.
			revision = "revision-2";
			await drawer.poll(2);
			drawer.poller.dispose();
			expect(drawer.unrestored).toEqual([["result"], []]);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("collab drawer when the host's transcript is replaced by a shorter one", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
	});

	const header = (): FileEntry => transcript().first[0]!;
	const replacementRow: FileEntry = {
		type: "message",
		id: "replacement",
		parentId: null,
		timestamp,
		message: { role: "user", content: "new body", timestamp: 0 },
	};

	// A projected transcript, replaced as the collab host serves it: asked from past the new end, the host sends no
	// revision, and a replacement with no records is not projected. The row with one visible entry is the control.
	it.each([
		{ shape: "a header only", replacement: (): FileEntry[] => [header()], shown: [] as string[] },
		{ shape: "nothing", replacement: (): FileEntry[] => [], shown: [] as string[] },
		{
			shape: "a header and one visible row (control)",
			replacement: (): FileEntry[] => [header(), replacementRow],
			shown: ["replacement"] as string[],
		},
	])("a projected transcript replaced by $shape shows the replacement's rows", async ({ replacement, shown }) => {
		const { first, second } = transcript("result-2");
		let entries: readonly FileEntry[] = [...first, ...second];
		let revision: string | undefined = "revision-1";
		const host = projectingHost(() => entries, { revision: () => revision });
		const drawer = await pollDrawer(host);
		const size = Buffer.byteLength(lines(entries));
		expect(shownRows(drawer.shown).ids).toEqual(["prompt", "call-1", "result", "call-2", "result-2"]);
		entries = replacement();
		revision = undefined;
		await drawer.poll(3);
		drawer.poller.dispose();
		expect(drawer.errors).toEqual([]);
		expect(host.reads.slice(0, 3)).toEqual([0, size, 0]);
		expect(shownRows(drawer.shown).ids).toEqual(shown);
	});

	// With no projection at all (no revision before or after), only the shorter size says the transcript was replaced.
	it("a transcript the host does not project, replaced by a header only, shows no row", async () => {
		let entries: readonly FileEntry[] = [header(), replacementRow, { ...replacementRow, id: "second-row" }];
		const host = projectingHost(() => entries, { revision: () => undefined });
		const drawer = await pollDrawer(host);
		const size = Buffer.byteLength(lines(entries));
		expect(shownRows(drawer.shown).ids).toEqual(["replacement", "second-row"]);
		entries = [header()];
		await drawer.poll(3);
		drawer.poller.dispose();
		expect(drawer.errors).toEqual([]);
		expect(host.reads.slice(0, 3)).toEqual([0, size, 0]);
		expect(shownRows(drawer.shown).ids).toEqual([]);
	});
});
