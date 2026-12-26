/**
 * Contract: what a transcript replay reads of a call it draws equals the walks over the session's entries. Its start is
 * the newest marker that names a time on the branch from the replay's first entry on (`toolExecutionStartTimes` over
 * that part of the branch), found by a walk back from the branch's end that stops once every call it asks for has one;
 * it asks only for the calls the index the session keeps (`ToolFactsIndex`) holds a marker of, and the index holds
 * every call id named by a marker with a valid time. The call's newest settled job frame (`jobResults`, over every
 * entry or the file from that entry on) comes from the same index. Both hold whatever the order the session wrote
 * them in and whatever changed them since: a retry that runs a call again under its id (its earlier job frame stays
 * the newest, as the walk keeps it), a frame written on another branch after a `/tree` move, a marker written turns
 * before its reply, a time that does not parse, a journal that holds a child before its parent, entries cold in the
 * store, and in-place edits announced through `updateEntryBody` or a change notice that names no target, an entry of
 * another kind turned into a marker or a frame among them. The index keeps no Object or Array per start marker of a
 * call that ran no background job, and less than a Set's slot for each call a marker names; it answers an absent
 * frame, and whether a call started, without a read, at any size. A manager built before the transcript's modules load
 * (a `--resume` opens its session before the UI is imported) keeps the index too: the session manager's own imports
 * register its kind.
 */
import { describe, expect, it } from "bun:test";
import { heapStats } from "bun:jsc";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { isColdEntry } from "@oh-my-pi/pi-coding-agent/session/cold-entries";
import * as exitDiagnosticsModule from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	ToolFactsIndex,
	toolExecutionStartTimes,
	toolFactsIndex,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import {
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type SessionEntry,
	type SessionHeader,
	type WritableEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { JOB_RESULT_CUSTOM_TYPE, jobResults } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "../helpers/agent-session-9";

/**
 * The branch walk a replay dates its calls by, looked up as it is called: the file's other tests, the retention one
 * among them, also run against a build of the module that lacks it.
 */
const toolStartTimesOnBranch = (
	branch: readonly SessionEntry[],
	from: number,
	ids: Iterable<string>,
): Map<string, number> => Reflect.get(exitDiagnosticsModule, "toolStartTimesOnBranch")(branch, from, ids);

const T0 = Date.parse("2026-12-01T08:00:00.000Z");
let clock = 0;

function prompt(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: T0 + clock++ };
}

function call(id: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: `run ${id}` } }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		timestamp: T0 + clock++,
	};
}

function result(id: string, running = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: running ? "started" : "ok" }],
		...(running ? { details: { async: { state: "running", jobId: `job-${id}`, type: "bash" } } } : {}),
		isError: false,
		timestamp: T0 + clock++,
	};
}

function start(manager: SessionManager, id: string, startedAt?: string, intent?: string): string {
	return manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: id,
		toolName: "bash",
		...(startedAt === undefined ? {} : { startedAt }),
		...(intent === undefined ? {} : { intent }),
	});
}

function frame(manager: SessionManager, id: string, text: string): string {
	return manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
		toolCallId: id,
		toolName: "bash",
		result: { content: [{ type: "text", text }], details: { async: { state: "completed" } }, isError: false },
	});
}

/** One round: a prompt, a reply calling `id`, its start marker, its result. Returns the marker's entry id. */
function round(manager: SessionManager, id: string, running = false): string {
	manager.appendMessage(prompt(`run ${id}`));
	manager.appendMessage(call(id));
	const marker = start(manager, id, new Date(T0 + clock++ * 1_000).toISOString());
	manager.appendMessage(result(id, running));
	return marker;
}

/** Every call id the session's entries name. */
function callIds(entries: readonly SessionEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "toolResult") ids.add(message.toolCallId);
			else if (message.role === "assistant")
				for (const block of message.content) if (block.type === "toolCall") ids.add(block.id);
		} else if (
			entry.type === "custom" &&
			entry.data &&
			typeof entry.data === "object" &&
			"toolCallId" in entry.data
		) {
			ids.add(String(entry.data.toolCallId));
		}
	}
	return ids;
}

/** What a replay of the whole branch reads of each of `ids` it asks for: the newest start on the branch. */
function startsOnBranch(manager: SessionManager, ids: Iterable<string>): Map<string, number> {
	const index = manager.entryIndex(toolFactsIndex);
	return toolStartTimesOnBranch(
		manager.getLoadedBranch(),
		0,
		[...ids].filter(id => index.started(id)),
	);
}

/**
 * For every call id, the starts a replay of the branch reads answer what the walk over the branch answers, and the
 * index's frames what the walk over every entry answers. The index holds every call id named by a marker with a valid
 * time.
 */
function expectTodaysAnswers(manager: SessionManager, step: string): void {
	const index = manager.entryIndex(toolFactsIndex);
	const entries = manager.getEntries();
	const ids = callIds(entries);
	const unmarked = [...toolExecutionStartTimes(entries).keys()].filter(id => !index.started(id));
	expect({ step, unmarked }).toEqual({ step, unmarked: [] });
	const read = startsOnBranch(manager, ids);
	const starts = toolExecutionStartTimes(manager.getBranch());
	const jobs = jobResults(entries);
	for (const id of ids) {
		expect({ step, id, start: read.get(id), job: index.job(id) }).toEqual({
			step,
			id,
			start: starts.get(id),
			job: jobs.get(id),
		});
	}
}

/**
 * The answers of a replay from `fromId` on equal the walks member `ba88dd5f` makes: starts over the branch from
 * `fromId` on, in branch order, frames over the file from `fromId` on. The replay starts at the branch position the
 * manager keeps for `fromId` (`getLoadedBranchFacts`).
 */
function expectRangedAnswers(manager: SessionManager, fromId: string): void {
	const index = manager.entryIndex(toolFactsIndex);
	const entries = manager.getEntries();
	const branch = manager.getBranch();
	const branchStart = branch.findIndex(entry => entry.id === fromId);
	const firstShown = entries.findIndex(entry => entry.id === fromId);
	const starts = toolExecutionStartTimes(branchStart > 0 ? branch.slice(branchStart) : branch);
	const jobs = jobResults(firstShown > 0 ? entries.slice(firstShown) : entries);
	const drawnFrom = manager.getLoadedBranchFacts().positions.get(fromId) ?? 0;
	const ids = callIds(entries);
	const read = toolStartTimesOnBranch(
		manager.getLoadedBranch(),
		drawnFrom,
		[...ids].filter(id => index.started(id)),
	);
	for (const id of ids) {
		expect({ fromId, id, start: read.get(id), job: index.job(id, Math.max(firstShown, 0)) }).toEqual({
			fromId,
			id,
			start: starts.get(id),
			job: jobs.get(id),
		});
	}
}

/** The objects and arrays `build` leaves held once a full collection ran, beside what it built. */
function objectsHeldBy<T>(build: () => T): { built: T; held: number } {
	const counted = (): number => {
		Bun.gc(true);
		const counts = heapStats().objectTypeCounts;
		return (counts.Object ?? 0) + (counts.Array ?? 0);
	};
	const before = counted();
	const built = build();
	return { built, held: counted() - before };
}

const SRC = path.resolve(import.meta.dir, "../../src");

/**
 * What a fresh process prints for `script` run after its session manager module alone is loaded. The script imports
 * dynamically, in order, because the order modules load in is what it checks; this process has loaded them all.
 */
async function inFreshProcess(script: string): Promise<string> {
	const managerModule = JSON.stringify(path.join(SRC, "session/session-manager.ts"));
	const cmd = [process.execPath, "--eval", `const { SessionManager } = await import(${managerModule});\n${script}`];
	const child = Bun.spawn(cmd, { cwd: SRC, env: Bun.env, stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout.trim();
}

/**
 * What a fresh process holds for an index of `calls` start markers once a full collection ran, as heap bytes with
 * typed-array storage, their times parsing when `timed`, and how many of the calls the index names as started.
 * Disposable markers of other ids are indexed first, the same in either run.
 */
async function heldByIndexOf(calls: number, timed: boolean): Promise<{ held: number; started: number }> {
	const exitDiagnostics = JSON.stringify(path.join(SRC, "session/exit-diagnostics.ts"));
	const script = [
		'const { heapStats } = await import("bun:jsc");',
		`const { ToolFactsIndex, TOOL_EXECUTION_START_CUSTOM_TYPE } = await import(${exitDiagnostics});`,
		`const at = ${JSON.stringify(new Date(T0).toISOString())};`,
		// Flat id strings: a rope the index resolved as it read an id would count against it.
		"const markers = (prefix, startedAt) =>",
		`	JSON.parse(JSON.stringify(Array.from({ length: ${calls} }, (_, n) => prefix + n))).map((toolCallId, n) => ({`,
		'		type: "custom",',
		'		id: prefix + "s" + n,',
		'		parentId: n === 0 ? null : prefix + "s" + (n - 1),',
		"		timestamp: at,",
		"		customType: TOOL_EXECUTION_START_CUSTOM_TYPE,",
		'		data: { toolCallId, toolName: "bash", startedAt },',
		"	}));",
		// Warm both paths to reduce first-build compilation noise.
		'ToolFactsIndex.of(markers("w", at));',
		'ToolFactsIndex.of(markers("w", "not a time"));',
		`const entries = markers("c", ${timed ? "at" : JSON.stringify("not a time")});`,
		"const measured = () => {",
		"	Bun.gc(true);",
		"	return heapStats().heapSize;",
		"};",
		"const before = measured();",
		"const index = ToolFactsIndex.of(entries);",
		"const held = measured() - before;",
		"const started = entries.filter(entry => index.started(entry.data.toolCallId)).length;",
		"console.log(JSON.stringify({ held, started }));",
	].join("\n");
	return JSON.parse(await inFreshProcess(script));
}

describe("the tool facts index", () => {
	it("is kept by a manager built before the transcript's modules load", async () => {
		const uiHelpers = JSON.stringify(path.join(SRC, "modes/utils/ui-helpers.ts"));
		const exitDiagnostics = JSON.stringify(path.join(SRC, "session/exit-diagnostics.ts"));
		const content = [{ type: "text", text: "built" }];
		const printed = await inFreshProcess(
			[
				"const manager = SessionManager.inMemory(process.cwd());",
				`manager.appendCustomEntry(${JSON.stringify(JOB_RESULT_CUSTOM_TYPE)}, { toolCallId: "c1", toolName: "bash", result: { content: ${JSON.stringify(content)}, details: {}, isError: false } });`,
				`await import(${uiHelpers});`,
				`const { toolFactsIndex } = await import(${exitDiagnostics});`,
				`console.log(JSON.stringify(manager.entryIndex(toolFactsIndex).job("c1")?.result.content));`,
			].join("\n"),
		);
		expect(printed).toBe(JSON.stringify(content));
	});

	it("keeps an earlier attempt's frame as the newest for a call id a retry ran again, as the walks do", () => {
		const manager = SessionManager.inMemory(process.cwd());
		round(manager, "x", true);
		frame(manager, "x", "first attempt's output");
		round(manager, "x", true);
		expectTodaysAnswers(manager, "retry");
		expect(manager.entryIndex(toolFactsIndex).job("x")?.result.content).toEqual([
			{ type: "text", text: "first attempt's output" },
		]);
	});

	it("finds a frame written on the branch the session moved to while the job ran", () => {
		const manager = SessionManager.inMemory(process.cwd());
		round(manager, "a");
		const fork = manager.getLeafId()!;
		round(manager, "b", true);
		const background = manager.getLeafId()!;
		manager.branch(fork);
		round(manager, "c");
		round(manager, "d");
		frame(manager, "b", "built on the other branch");
		expectTodaysAnswers(manager, "frame on another branch");
		manager.branch(background);
		expectTodaysAnswers(manager, "back on the call's branch");
		expectRangedAnswers(manager, fork);
	});

	it("finds a marker written turns before its reply, and an older time behind one that does not parse", () => {
		const manager = SessionManager.inMemory(process.cwd());
		round(manager, "a");
		start(manager, "late", new Date(T0).toISOString());
		for (const id of ["b", "c", "d", "e"]) round(manager, id);
		manager.appendMessage(prompt("run late"));
		manager.appendMessage(call("late"));
		start(manager, "late", "not a time");
		manager.appendMessage(result("late"));
		expectTodaysAnswers(manager, "lag and an unparsable time");
		expect(startsOnBranch(manager, ["late"]).get("late")).toBe(T0);
		const entries = manager.getEntries();
		for (const entry of entries) if (entry.type === "message") expectRangedAnswers(manager, entry.id);
	});

	it("reads no entry to answer an absent frame or whether a call started, at 200 rounds as at 2,000", () => {
		const reads: number[] = [];
		for (const rounds of [200, 2_000]) {
			const manager = SessionManager.inMemory(process.cwd());
			for (let n = 0; n < rounds; n++) round(manager, `c${n}`, n % 5 === 0);
			for (let n = 0; n < rounds; n += 10) frame(manager, `c${n}`, "built");
			const index = manager.entryIndex(toolFactsIndex);
			let read = 0;
			for (const entry of manager.getEntriesView()) {
				if (entry.type !== "custom") continue;
				const value = entry.data;
				Object.defineProperty(entry, "data", {
					get() {
						read++;
						return value;
					},
					configurable: true,
					enumerable: true,
				});
			}
			expect(index.job(`c${rounds - 1}`)).toBeUndefined();
			expect(index.job("never-called")).toBeUndefined();
			expect(index.started(`c${rounds - 1}`)).toBe(true);
			expect(index.started("never-called")).toBe(false);
			reads.push(read);
		}
		expect(reads).toEqual([0, 0]);
	});

	it("keeps no Object or Array per start marker for calls without background jobs", () => {
		const calls = 20_000;
		const at = new Date(T0).toISOString();
		const entries: SessionEntry[] = [];
		let parentId: string | null = null;
		for (let n = 0; n < calls; n++) {
			const marker: CustomEntry = {
				type: "custom",
				id: `s${n}`,
				parentId,
				timestamp: at,
				customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
				data: { toolCallId: `c${n}`, toolName: "bash", startedAt: at },
			};
			const done: SessionEntry = {
				type: "message",
				id: `r${n}`,
				parentId: marker.id,
				timestamp: at,
				message: result(`c${n}`),
			};
			entries.push(marker, done);
			parentId = done.id;
		}
		// An index that keeps a start per call holds an object or more for each of them.
		const { built: index, held } = objectsHeldBy(() => ToolFactsIndex.of(entries));
		expect(held).toBeLessThan(calls / 20);
		expect(index.job("c0")).toBeUndefined();
	});

	it("keeps less than a Set's slot for each call a start marker names", async () => {
		const calls = 40_000;
		const [timed, untimed] = await Promise.all([heldByIndexOf(calls, true), heldByIndexOf(calls, false)]);
		expect(timed.started).toBe(calls);
		expect(untimed.started).toBe(0);
		// The two runs differ only in whether their markers' times parse, so the difference is what the index keeps for
		// the calls it names as started: about 13 bytes for a 64-bit key at this size, a slot of 40 bytes or more in a Set.
		expect((timed.held - untimed.held) / calls).toBeLessThan(24);
	}, 60_000);

	it("reads the branch back only as far as the newest start of each call it reads, at 200 rounds as at 2,000", () => {
		const reads: number[] = [];
		for (const rounds of [200, 2_000]) {
			const manager = SessionManager.inMemory(process.cwd());
			// A call id a retry ran again: an older marker at the branch's start, the newest among the drawn rounds.
			round(manager, "retried");
			for (let n = 0; n < rounds; n++) round(manager, `c${n}`);
			round(manager, "retried");
			const branch = manager.getLoadedBranch();
			const read = new Set<SessionEntry>();
			const counted = branch.map(
				entry =>
					new Proxy(entry, {
						get(target, key, receiver) {
							read.add(target);
							return Reflect.get(target, key, receiver);
						},
					}),
			);
			const drawn = ["retried", `c${rounds - 1}`, `c${rounds - 2}`];
			const walked = toolExecutionStartTimes(branch);
			expect(toolStartTimesOnBranch(counted, 0, drawn)).toEqual(new Map(drawn.map(id => [id, walked.get(id)!])));
			reads.push(read.size);
		}
		expect(reads[1]).toBe(reads[0]);
		expect(reads[0]).toBeLessThanOrEqual(12);
	});

	it("indexes, at its place, an entry an in-place change turns into a start marker or a job frame", () => {
		const manager = SessionManager.inMemory(process.cwd());
		round(manager, "a", true);
		const prompts = [
			manager.appendMessage(prompt("becomes m's start")),
			manager.appendMessage(prompt("becomes a's")),
		];
		const metadata = [manager.appendThinkingLevelChange("high"), manager.appendThinkingLevelChange("low")];
		// Newer facts of `a`: an entry turned into one of `a`'s above them stays older.
		start(manager, "a", new Date(T0 + 9_000).toISOString());
		frame(manager, "a", "a's newer output");
		round(manager, "b");
		const becomes = (id: string, customType: string, data: object): void => {
			manager.updateEntryBody(id, entry => {
				const fields = entry as unknown as Record<string, unknown>;
				for (const key of ["message", "thinkingLevel", "configured"]) delete fields[key];
				Object.assign(fields, { type: "custom", customType, data });
			});
		};
		const startOf = (id: string, at: number) => ({
			toolCallId: id,
			toolName: "bash",
			startedAt: new Date(at).toISOString(),
		});
		const frameOf = (id: string, text: string) => ({
			toolCallId: id,
			toolName: "bash",
			result: { content: [{ type: "text", text }], details: {}, isError: false },
		});
		becomes(prompts[0]!, TOOL_EXECUTION_START_CUSTOM_TYPE, startOf("m", T0 + 7));
		expectTodaysAnswers(manager, "a prompt turned into the only start marker of m");
		expect(startsOnBranch(manager, ["m"]).get("m")).toBe(T0 + 7);
		becomes(metadata[0]!, JOB_RESULT_CUSTOM_TYPE, frameOf("j", "j's output"));
		expectTodaysAnswers(manager, "a thinking-level change turned into the only job frame of j");
		expect(manager.entryIndex(toolFactsIndex).job("j")?.result.content).toEqual([
			{ type: "text", text: "j's output" },
		]);
		becomes(prompts[1]!, TOOL_EXECUTION_START_CUSTOM_TYPE, startOf("a", T0 + 8));
		expectTodaysAnswers(manager, "a prompt turned into an older start marker of a");
		expect(startsOnBranch(manager, ["a"]).get("a")).toBe(T0 + 9_000);
		becomes(metadata[1]!, JOB_RESULT_CUSTOM_TYPE, frameOf("a", "a's older output"));
		expectTodaysAnswers(manager, "a thinking-level change turned into an older job frame of a");
		expect(manager.entryIndex(toolFactsIndex).job("a")?.result.content).toEqual([
			{ type: "text", text: "a's newer output" },
		]);
	});

	it("follows in-place edits announced by updateEntryBody or by a change notice naming no target", async () => {
		const manager = SessionManager.inMemory(process.cwd());
		round(manager, "a", true);
		const frameA = frame(manager, "a", "a's output");
		const markerB = round(manager, "b");
		const markerC = round(manager, "c");
		expectTodaysAnswers(manager, "before edits");

		manager.updateEntryBody(markerB, entry => {
			if (entry.type === "custom")
				entry.data = { toolCallId: "b", toolName: "bash", startedAt: new Date(T0 - 5_000).toISOString() };
		});
		expectTodaysAnswers(manager, "updateEntryBody: a marker's time");

		manager.updateEntryBody(frameA, entry => {
			if (entry.type === "custom") entry.customType = "not-a-job-frame";
		});
		expectTodaysAnswers(manager, "updateEntryBody: a frame's customType");

		const directly = manager.getEntry(markerC)!;
		if (directly.type === "custom")
			(directly as WritableEntry<CustomEntry>).data = {
				toolCallId: "c2",
				toolName: "bash",
				startedAt: new Date(T0).toISOString(),
			};
		manager.notifyBodyMutated();
		expectTodaysAnswers(manager, "direct write of a marker's data, then notifyBodyMutated");

		const job = manager.getEntry(frameA)!;
		if (job.type === "custom") (job as WritableEntry<CustomEntry>).customType = JOB_RESULT_CUSTOM_TYPE;
		manager.notifyBodyMutated();
		expectTodaysAnswers(manager, "direct write of a frame's customType, then notifyBodyMutated");

		// A marker without its own start time is dated by its entry's timestamp.
		const marker = manager.getEntry(start(manager, "d"))!;
		marker.timestamp = new Date(T0 + 99_000).toISOString();
		await manager.rewriteEntries();
		expectTodaysAnswers(manager, "direct write of a marker's timestamp, then rewriteEntries");
	});

	it("takes a call's start in branch order, as L's fold does, when the journal holds a child before its parent", async () => {
		using dir = TempDir.createSync("@omp-tool-facts-order-");
		const file = path.join(dir.path(), "sessions", "2026-12-01T08-00-00-000Z_tool-facts-order.jsonl");
		const at = (seconds: number) => new Date(T0 + seconds * 1_000).toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "tool-facts-order",
			timestamp: at(0),
			cwd: dir.path(),
		};
		const marker = (id: string, parentId: string, seconds: number) => ({
			type: "custom",
			id,
			parentId,
			timestamp: at(seconds),
			customType: TOOL_EXECUTION_START_CUSTOM_TYPE,
			data: { toolCallId: "x", toolName: "bash", startedAt: at(seconds) },
		});
		// File order U, D, P, R; branch order U, P, D, R: D (a child of P) is written before its parent.
		const lines = [
			header,
			{ type: "message", id: "a0000001", parentId: null, timestamp: at(1), message: prompt("run x") },
			marker("a0000003", "a0000002", 3),
			marker("a0000002", "a0000001", 2),
			{ type: "message", id: "a0000004", parentId: "a0000003", timestamp: at(4), message: result("x") },
		];
		await Bun.write(file, lines.map(line => `${JSON.stringify(line)}\n`).join(""));
		const manager = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(manager.getBranch().map(entry => entry.id)).toEqual(["a0000001", "a0000002", "a0000003", "a0000004"]);
			expect(toolExecutionStartTimes(manager.getBranch()).get("x")).toBe(Date.parse(at(3)));
			expectTodaysAnswers(manager, "a child before its parent");
			for (const entry of manager.getBranch()) expectRangedAnswers(manager, entry.id);
		} finally {
			await manager.close();
		}
	});

	it("answers as the walks over a reopened session whose older entries are cold", async () => {
		using dir = TempDir.createSync("@omp-tool-facts-");
		const file = path.join(dir.path(), "sessions", "2026-12-01T08-00-00-000Z_tool-facts.jsonl");
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "tool-facts",
			timestamp: new Date(T0).toISOString(),
			cwd: dir.path(),
		};
		await Bun.write(file, `${JSON.stringify(header)}\n`);
		const writer = await SessionManager.open(file, undefined, new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			let kept = "";
			for (let n = 0; n < 40; n++) {
				const opening = writer.appendMessage(prompt(`run c${n}`));
				if (n === 30) kept = opening;
				writer.appendMessage(call(`c${n}`));
				// Every fifth start carries an intent longer than a cold mark keeps, so its record is read back.
				start(writer, `c${n}`, new Date(T0 + n * 1_000).toISOString(), n % 5 === 0 ? "x".repeat(2_000) : undefined);
				writer.appendMessage(result(`c${n}`, n % 3 === 0));
				if (n % 3 === 0) frame(writer, `c${n}`, `built ${n}`);
				if (n === 20) round(writer, "c0", true);
			}
			await writer.flush();
			writer.appendCompaction("summary so far", undefined, kept, 40_000);
			await writer.flush();
		} finally {
			await writer.close();
		}

		const reader = await SessionManager.open(file, undefined, new FileSessionStorage(), {
			suppressBreadcrumb: true,
			coldStore: true,
		});
		if (!reader.isHistoryLoaded()) await reader.loadHistory();
		try {
			expect(reader.getEntries().some(isColdEntry)).toBe(true);
			expectTodaysAnswers(reader, "reopened, cold");
			const cold = reader
				.getEntries()
				.find(e => isColdEntry(e) && e.type === "custom" && e.customType === TOOL_EXECUTION_START_CUSTOM_TYPE)!;
			reader.updateEntryBody(cold.id, entry => {
				if (entry.type === "custom")
					entry.data = { toolCallId: "c7", toolName: "bash", startedAt: new Date(T0 - 1).toISOString() };
			});
			expectTodaysAnswers(reader, "updateEntryBody on a cold marker");
		} finally {
			await reader.close();
		}
	});
});
