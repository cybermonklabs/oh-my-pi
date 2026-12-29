import { afterEach, expect, test, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { plainTurnAbortReason } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { EffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { TASK_LAUNCH_DISCARDED_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/task/speculative-launch";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { WorkPool, WorkPoolRegistry } from "@oh-my-pi/pi-coding-agent/task/workpool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import { transcript } from "./sql-session-lease-fixture";

const A = "01a1f000-0000-7000-8000-0000000000a1";

/** A map-backed store whose read of one key waits until the test opens the gate. */
class GateReadBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly reached = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	held: string | undefined;

	async #gate(file: string): Promise<void> {
		if (file !== this.held) return;
		this.held = undefined;
		this.reached.resolve();
		await this.release.promise;
	}
	async init(): Promise<void> {}
	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Array.from(this.files, ([file, text]) => ({
			path: file,
			size: Buffer.byteLength(text),
			mtimeMs: Date.now(),
		}));
	}
	async readFull(file: string): Promise<{ text: string; title: undefined } | null> {
		await this.#gate(file);
		const text = this.files.get(file);
		return text === undefined ? null : { text, title: undefined };
	}
	async readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]> {
		await this.#gate(file);
		const bytes = Buffer.from(this.files.get(file) ?? "");
		return [bytes.subarray(0, prefix).toString(), suffix > 0 ? bytes.subarray(-suffix).toString() : "", undefined];
	}
	async writeFull(file: string, content: string): Promise<void> {
		this.files.set(file, content);
	}
	async append(file: string, line: string): Promise<void> {
		this.files.set(file, (this.files.get(file) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}
	async remove(files: readonly string[], prefix?: string): Promise<void> {
		for (const file of files) this.files.delete(file);
		if (prefix !== undefined)
			for (const file of this.files.keys()) if (file.startsWith(prefix)) this.files.delete(file);
	}
	async move(from: string, to: string): Promise<void> {
		const text = this.files.get(from);
		if (text !== undefined) this.files.set(to, text);
		this.files.delete(from);
	}
}

// TWO RECORDERS WRITE ONE DEPARTURE, AND THEY OWN DIFFERENT CALL PATHS.
// - session-manager.ts, in #setSessionFile at the assignment of the new file: it records the file the manager
//   stands at WHEN THE NEW ONE IS ASSIGNED, so a failure between the assignment and the end of the switch still
//   leaves a record, though setSessionFile never reaches its own recorder. It owns every ordinary switch, the
//   same-ID one included, which is why reverting the recorder below alone reddens no cell of this tree.
// - session-manager.ts, in setSessionFile after the switch is through: it records the session the switch LEFT,
//   read from the switch's own report, and keyed by the file. It owns what the assignment cannot see: the file
//   the manager held when the switch began is no longer the file the assignment finds. The cell below is that
//   case: a drop ends the current file while the switch loads its new one, so at the assignment there is no file
//   to record (leavingFile is undefined) and the dropped path would be in no close's wait. It also replaces the
//   assignment's guessed id with the id the switch read.
// Reverting it to the pristine guard `this.#sessionId !== left.id` reddens this cell and nothing else: both
// files carry one session id, so that guard records nothing.
test("a drop while a same-ID switch loads its new file records the dropped file as left", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "left-session-record-"));
	try {
		const backend = new GateReadBackend();
		const store = new IndexedSessionStorage(backend);
		await store.initialize();
		const first = path.join(dir, "current.jsonl");
		const second = path.join(dir, "alternate.jsonl");
		await store.writeText(first, transcript(A, "A in the original path", dir));
		await store.writeText(second, transcript(A, "A in an alternate path", dir));
		const owner = await SessionManager.open(first, undefined, store, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		expect(owner.getSessionFile()).toBe(first);
		backend.held = second;
		const switching = owner.setSessionFile(second);
		await backend.reached.promise;
		await owner.dropSession(first);
		backend.release.resolve();
		await switching;
		expect({ file: owner.getSessionFile(), id: owner.getSessionId() }).toEqual({ file: second, id: A });
		expect(owner.getLeftSessions()).toEqual([{ file: first, id: A }]);
		await owner.close();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 20_000);

const AGENT: AgentDefinition = {
	name: "scout",
	description: "Test scout",
	systemPrompt: "Do the work.",
	source: "bundled",
};

const POLICY = {
	discovery: { agents: [AGENT], projectAgentsDir: null },
	agentName: "scout",
	agent: AGENT,
	effectiveAgent: AGENT,
	structured: true,
	schema: { schema: undefined, source: "none", mode: "permissive", outputSchemaOverridesAgent: false },
	planMode: false,
	isIsolated: false,
	mergeMode: "patch",
	applyChanges: true,
	enableLsp: false,
	enableIrc: true,
} satisfies EffectiveSubagentPolicy;

const jobManagers = new Set<AsyncJobManager>();

afterEach(async () => {
	for (const manager of jobManagers) await manager.dispose();
	jobManagers.clear();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	WorkPoolRegistry.resetForTests();
});

function workerResult(id: string): structured.StructuredSubagentResult {
	const result: SingleResult = {
		index: 0,
		id,
		agent: "scout",
		agentSource: "bundled",
		task: "pool batch",
		exitCode: 0,
		output: `done ${id}`,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 1,
		requests: 1,
	};
	return {
		result,
		policy: POLICY,
		mergeSummary: "",
		changesApplied: null,
		artifactsDir: "/tmp",
		temporaryArtifacts: true,
	};
}

/** The pool's discard records in the transcript this manager holds now. */
function discardsIn(manager: SessionManager): number {
	return manager
		.getEntries()
		.filter(entry => entry.type === "custom" && entry.customType === TASK_LAUNCH_DISCARDED_CUSTOM_TYPE).length;
}

async function until(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 10_000; attempt++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("condition did not become true");
}

// THE FILTER THAT CARRIES THE SAFETY ARGUMENT FOR THE RECORD ABOVE: workpool.ts, in #recordDiscards,
// `.filter(left => left.id !== liveId)`. Every departure record this member adds that did not exist before
// carries the LIVE session id (a switch between two files of one session, a rename of the live session), and a
// work pool stopped after such a change would otherwise write its discard records a second time, into the file
// the switch left.
// MEASURED, with that filter removed and nothing else: the write is attempted AND LANDS (writesToLeftSessions 1,
// discardsInLeftFile 1). The two gates behind it do not hold on their own here, and cannot: `holding` passes
// because the file the switch left holds the pool's own spawn records, and the id re-check in
// appendCustomEntriesToFile passes because the header there names the live session. One session at two files is
// exactly the case both gates read as legitimate. That one filter is the only wall; it is not defence in depth.
test("a stopped work pool writes no discard into the file a same-ID switch left", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "left-session-discards-"));
	const jobs = new AsyncJobManager({ retentionMs: 0 });
	jobManagers.add(jobs);
	try {
		const backend = new GateReadBackend();
		const store = new IndexedSessionStorage(backend);
		await store.initialize();
		const first = path.join(dir, "current.jsonl");
		const second = path.join(dir, "alternate.jsonl");
		await store.writeText(first, transcript(A, "A in the original path", dir));
		const manager = await SessionManager.open(first, undefined, store, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		const session = {
			cwd: dir,
			hasUI: false,
			settings: Settings.isolated({
				"task.maxConcurrency": 1,
				"task.maxRuntimeMs": 0,
				"launch.enabled": false,
			}),
			asyncJobManager: jobs,
			sessionManager: manager,
			getAgentId: () => "Main",
			getSessionFile: () => manager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			getArtifactsDir: () => null,
		} satisfies ToolSession;
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			status: "idle",
			session: null,
		});
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<unknown>();
		vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async request => {
			const signal = request.signal;
			if (!signal) throw new Error("Expected the batch job's signal");
			signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
			started.resolve();
			await aborted.promise;
			return workerResult(request.identity?.id ?? "missing");
		});
		const workpool = new WorkPool(session, { name: "discards", policy: POLICY });
		workpool.push(["running"]);
		await started.promise;
		// The pool's spawn record is on disk now. The alternate file is this same session, byte for byte, so it
		// holds that record too: the strongest case for a second write, and the one the filter must stop.
		await manager.flush();
		await store.writeText(second, backend.files.get(first) ?? "");
		const mark = manager.getLeftSessionsMark();
		await manager.setSessionFile(second);
		// The control for the assertion below: the departure record this member adds exists, and it carries the
		// LIVE session id, which is the whole reason `#recordDiscards` may not write to it.
		expect({ id: manager.getSessionId(), left: manager.getLeftSessions(mark) }).toEqual({
			id: A,
			left: [{ file: first, id: A }],
		});
		// Call through, and keep each attempt, so a run that does write waits for the write before it reads the
		// file below: a count taken while the append was still in flight would read 0 for a write that lands.
		const attempts: Array<Promise<unknown>> = [];
		const append = manager.appendCustomEntriesToSession.bind(manager);
		const writes = vi
			.spyOn(manager, "appendCustomEntriesToSession")
			.mockImplementation((...args: Parameters<typeof append>) => {
				const attempt = append(...args);
				attempts.push(attempt.catch(() => undefined));
				return attempt;
			});
		expect(jobs.cancel(workpool.name, { ownerId: "Main" }, plainTurnAbortReason("stop"))).toBe(true);
		// `#recordDiscards` runs in one turn: the live append (workpool.ts:325) and the decision about the
		// sessions left (327) happen before any await, so the live entry proves the decision was taken.
		await until(() => discardsIn(manager) > 0);
		await Promise.allSettled(attempts);
		await manager.flush();
		const storedLeft = backend.files.get(first) ?? "";
		expect({
			writesToLeftSessions: writes.mock.calls.length,
			discardsInLeftFile: storedLeft.split(TASK_LAUNCH_DISCARDED_CUSTOM_TYPE).length - 1,
			discardsInLiveSession: discardsIn(manager),
		}).toEqual({ writesToLeftSessions: 0, discardsInLeftFile: 0, discardsInLiveSession: 1 });
		await manager.close();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 30_000);
