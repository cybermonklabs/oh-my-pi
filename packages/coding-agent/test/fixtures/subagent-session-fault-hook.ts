// Evaluated before the real entry. Faults a test posts on the channel for the subagent homed on this worker whose
// transcript is `file`, each answered on the channel:
// - "owe-edit": the session owes the rewrite of an in-place edit, as a store that refused the rewrite leaves it; then
//   this worker's file storage refuses the next `refusals` whole writes, or, with `crash`, stops the worker at the
//   whole write of `file` that the session's owed write (`writeOwedTranscript`, a park's pre-write) makes, its exit
//   record getting as far as `crash` says (`ExitRecordOrder`).
// - "rewrite-crash": the session rewrites its entries whole (`rewriteEntries`, a write the session makes on its own,
//   not the owed write), and this worker stops at that rewrite's whole write of `file`, its exit record getting as far
//   as `exitRecord` says. With `edit`, the session first edits its last answer in place to `edit`, which that rewrite
//   is the first to carry. Nothing answers: the worker is gone.
// - "compact": the session's transcript grows past the size a resume reads from its newest compaction's cut, and ends
//   with a compaction, so a revive reads it from that cut on. With `copilotReply`, the entries before the cut start
//   with a GitHub Copilot reply holding replay history, which a read of them strips and so owes a rewrite.
// - "history": the session's appends reach its file; the answer says whether it holds the entries before its newest
//   compaction's cut.
// - "load-history": the session reads the entries before its newest compaction's cut.
// - "owe-header": a header change the session owes, whose rewrite could not read the entries before the cut.
// - "dispose": main's next dispose of the session hangs, stops the worker (`crash`), or blocks this thread for
//   `stallMs` (STALL_MS unless given) as it arrives and then hangs (`stall`), as a thread busy in a native call is: it
//   answers nothing meanwhile, and a terminate takes effect only after the block. It creates `<file>.stalled` once the
//   block has started. With `hold`, the dispose waits for "release-dispose" and then runs. With `slow-write`, the
//   dispose runs, and its first append to `file` blocks this thread for `stallMs` the same way, after the session took
//   the entry and before storage has it (`SessionManager.holdsUnsavedChange` is set meanwhile).
// - "release-dispose": the dispose a "dispose" with `hold` holds runs now.
// - "owed-write": main's later calls of the session's owed write (`writeOwedTranscript`) get no answer.
// - "hold-write": the next whole write waits for "release-write", then fails, as does every whole write after it
//   (`refuse`), stops the worker (`crash`), or goes through (`write`).
// - "self-dispose": this worker begins its own dispose of the session.
// - "begin-dispose": this worker marks the session disposing (`beginDispose`) and asks for no dispose.
// - "block": this thread blocks for `stallMs` now, as a thread busy in a native call is, creating `<file>.stalled` once
//   the block has started. With `edit`, the session first edits its last answer in place to `edit` and starts the
//   rewrite that persists it ("edit-rewrite") in that same task: the block keeps the rewrite from landing.
// - "stop-stall": main's next abort or dispose of the session, whichever comes first, blocks this thread as "dispose"
//   with `stall` does and then hangs; with `edit`, the session first edits and starts its rewrite in that same task,
//   as "block" does.
// - "relay-observation": the session emits an IRC relay observation, an event that changes nothing it stores.
// - "refuse-writes": every later append to `file`, and every later whole write, fails as a full disk does.
// - "edit-rewrite": the session edits its last answer in place to `edit` and rewrites its entries whole, and the
//   answer comes without waiting for that rewrite (a "hold-write" holds its whole write).
// - "move": the session moves (`AgentSession.moveSession`) to `cwd`, its transcript into `dir`, and the answer comes
//   once the move's whole write began (a "hold-write" holds it) or the move ended.
// - "allow-writes": the appends and whole writes "refuse-writes" refused go through again.
// - "adopt-hung-release": this worker adopts agent `id` with a release hook that never answers, as a run on this
//   worker adopts its agent with the cleanup it holds (an isolated run's merge); with `crash`, the hook stops the
//   worker instead.
// Every answer also counts main's calls of that owed write, and of the session's dispose, for `file` so far.
// Tests import this module's types only: importing it would patch their own thread.
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { SESSION_HOST_SERVE } from "../../src/thread/session-publisher";

export const SUBAGENT_SESSION_FAULT_CHANNEL = "omp-test-subagent-session-fault";
/** How long a "stall" dispose fault blocks the worker's thread unless the fault gives `stallMs`. */
export const STALL_MS = 1_500;

/**
 * How far the exit record of a crashed worker's session gets: a synchronous write its thread makes as it ends, which
 * carries every change the session owes. Main stops the thread as soon as it hears of the crash, so each can happen:
 * - "unwritten": main stops the thread before the record is written.
 * - "written": storage took the record, and the session knows it, before main hears of the crash.
 * - "unconfirmed": the file holds the record, and main stops the thread before the session knows it.
 */
export type ExitRecordOrder = "unwritten" | "written" | "unconfirmed";

export type SubagentSessionFault =
	| { kind: "owe-edit"; file: string; edit: string; refusals: number; crash?: ExitRecordOrder }
	| { kind: "compact"; file: string; copilotReply?: boolean }
	| { kind: "history"; file: string }
	| { kind: "load-history"; file: string }
	| { kind: "owe-header"; file: string; key: string }
	| { kind: "dispose"; file: string; fault: "hang" | "crash" | "stall" | "hold" | "slow-write"; stallMs?: number }
	| { kind: "release-dispose"; file: string }
	| { kind: "owed-write"; file: string }
	| { kind: "hold-write"; file: string; after: "refuse" | "crash" | "write" }
	| { kind: "release-write"; file: string }
	| { kind: "self-dispose"; file: string }
	| { kind: "begin-dispose"; file: string }
	| { kind: "block"; file: string; stallMs: number; edit?: string }
	| { kind: "stop-stall"; file: string; stallMs?: number; edit?: string }
	| { kind: "adopt-hung-release"; file: string; id: string; crash?: boolean }
	| { kind: "rewrite-crash"; file: string; edit?: string; exitRecord?: ExitRecordOrder }
	| { kind: "relay-observation"; file: string }
	| { kind: "refuse-writes"; file: string }
	| { kind: "allow-writes"; file: string }
	| { kind: "edit-rewrite"; file: string; edit: string }
	| { kind: "move"; file: string; cwd: string; dir: string };

export interface SubagentSessionFaultAnswer {
	/** The session owes a rewrite a close writes (`SessionManager.closeOwesRewrite`). */
	owed?: boolean;
	/** The session holds every entry of its transcript (`SessionManager.isHistoryLoaded`). */
	historyLoaded?: boolean;
	/** "load-history" only: the session's file does not hold what it wants written, a debt only a load owes included. */
	debt?: boolean;
	/** How many times main asked this worker to write what the session owes. */
	owedWrites: number;
	/** How many times main asked this worker to dispose the session. */
	disposes: number;
}

const managers: WeakRef<SessionManager>[] = [];
const appendMessage = SessionManager.prototype.appendMessage;
SessionManager.prototype.appendMessage = function (this: SessionManager, ...args) {
	if (!managers.some(ref => ref.deref() === this)) managers.push(new WeakRef(this));
	return appendMessage.apply(this, args);
};

/** The newest manager of `file`: a revive opens another one for the same transcript. */
function managerOf(file: string): SessionManager | undefined {
	return managers.map(ref => ref.deref()).findLast(held => held?.getSessionFile() === file);
}

const sessions: WeakRef<AgentSession>[] = [];
const addDisposer = AgentSession.prototype.addDisposer;
AgentSession.prototype.addDisposer = function (this: AgentSession, ...args) {
	if (!sessions.some(ref => ref.deref() === this)) sessions.push(new WeakRef(this));
	return addDisposer.apply(this, args);
};

/** The newest session of `file`. */
function sessionOf(file: string): AgentSession | undefined {
	return sessions.map(ref => ref.deref()).findLast(held => held?.sessionManager.getSessionFile() === file);
}

let refusals = 0;
/** Transcripts whose owed write stops this worker at its whole write ("owe-edit" with `crash`). */
const owedWriteCrashes = new Map<string, ExitRecordOrder>();
/** The transcript whose whole write stops this worker: one in {@link owedWriteCrashes}, while its owed write runs. */
let crashAtWriteOf: string | undefined;
/** The transcript whose whole write stops this worker while its "rewrite-crash" rewrite runs, and in which order. */
let crashAtRewriteOf: { file: string; exitRecord: ExitRecordOrder | undefined } | undefined;
let heldWrite: { released: Promise<void>; reached: () => void; after: "refuse" | "crash" | "write" } | undefined;
/** Settles once the whole write the last "hold-write" holds began. */
let heldWriteReached: Promise<void> | undefined;
let releaseHeldWrite: (() => void) | undefined;
/** The transcript whose appends fail ("refuse-writes"). */
let refuseAppendsTo: string | undefined;
/** How long the next append to a transcript blocks this thread before it writes ("dispose" with `slow-write`). */
const slowAppends = new Map<string, number>();
const openWriter = FileSessionStorage.prototype.openWriter;
FileSessionStorage.prototype.openWriter = function (this: FileSessionStorage, ...args) {
	const writer = openWriter.apply(this, args);
	const appendSync = writer.appendSync?.bind(writer);
	if (appendSync) {
		writer.appendSync = chunk => {
			if (args[0] === refuseAppendsTo) {
				throw Object.assign(new Error("ENOSPC: synthetic append failure"), { code: "ENOSPC" });
			}
			const slowMs = slowAppends.get(args[0]);
			if (slowMs !== undefined) {
				slowAppends.delete(args[0]);
				block(args[0], slowMs);
			}
			appendSync(chunk);
		};
	}
	return writer;
};
const writeLinesAtomic = FileSessionStorage.prototype.writeLinesAtomic;
FileSessionStorage.prototype.writeLinesAtomic = async function (this: FileSessionStorage, ...args) {
	const held = heldWrite;
	if (held) {
		heldWrite = undefined;
		held.reached();
		await held.released;
		if (held.after === "crash") return crash("a held whole write");
		if (held.after === "refuse") refusals = Number.POSITIVE_INFINITY;
	}
	if (crashAtWriteOf !== undefined && args[0] === crashAtWriteOf) {
		return crash("an owed write's whole write", owedWriteCrashes.get(crashAtWriteOf));
	}
	if (args[0] === crashAtRewriteOf?.file) return crash("a rewrite's whole write", crashAtRewriteOf.exitRecord);
	if (refusals > 0) {
		refusals--;
		throw Object.assign(new Error("ENOSPC: synthetic publish failure"), { code: "ENOSPC" });
	}
	return writeLinesAtomic.apply(this, args);
};

/** The error this thread reports inside its next publish, once the body is in place; main then stops the thread there. */
let crashInPublish: Error | undefined;
const renameSync = FileSessionStorage.prototype.renameSync;
FileSessionStorage.prototype.renameSync = function (this: FileSessionStorage, ...args) {
	renameSync.apply(this, args);
	if (crashInPublish) {
		reportError(crashInPublish);
		holdUntilStopped();
	}
};

const disposeFaults = new Map<string, { fault: "hang" | "crash" | "stall" | "hold" | "slow-write"; stallMs: number }>();
const disposeCalls = new Map<string, number>();
/** The disposes a "dispose" with `hold` holds, by transcript. */
const heldDisposes = new Map<string, PromiseWithResolvers<void>>();
const dispose = SESSION_HOST_SERVE.dispose;
SESSION_HOST_SERVE.dispose = (publisher, ...args) => {
	const file = publisher.session.sessionManager.getSessionFile() ?? "";
	disposeCalls.set(file, (disposeCalls.get(file) ?? 0) + 1);
	const armed = disposeFaults.get(file);
	if (armed?.fault === "crash") return crash("a dispose");
	if (armed?.fault === "hold") {
		disposeFaults.delete(file);
		const held = Promise.withResolvers<void>();
		heldDisposes.set(file, held);
		return held.promise.then(() => dispose(publisher, ...args));
	}
	if (armed?.fault === "slow-write") {
		disposeFaults.delete(file);
		slowAppends.set(file, armed.stallMs);
		return dispose(publisher, ...args);
	}
	if (armed?.fault === "stall") block(file, armed.stallMs);
	if (armed) return Promise.withResolvers<void>().promise;
	return stopStall(publisher) ?? dispose(publisher, ...args);
};

const stopStalls = new Map<string, { stallMs: number; edit?: string }>();
const abort = SESSION_HOST_SERVE.abort;
SESSION_HOST_SERVE.abort = (publisher, ...args) => stopStall(publisher) ?? abort(publisher, ...args);

/** Run the "stop-stall" armed for `publisher`'s session, if any: an answer that never comes. */
function stopStall(publisher: Parameters<typeof abort>[0]): Promise<never> | undefined {
	const manager = publisher.session.sessionManager;
	const file = manager.getSessionFile() ?? "";
	const stall = stopStalls.get(file);
	if (!stall) return undefined;
	stopStalls.delete(file);
	if (stall.edit !== undefined) editAndRewrite(manager, stall.edit);
	block(file, stall.stallMs);
	return Promise.withResolvers<never>().promise;
}

const owedWriteHangs = new Set<string>();
const owedWriteCalls = new Map<string, number>();
const writeOwedTranscript = SESSION_HOST_SERVE.writeOwedTranscript;
SESSION_HOST_SERVE.writeOwedTranscript = publisher => {
	const file = publisher.session.sessionManager.getSessionFile() ?? "";
	owedWriteCalls.set(file, (owedWriteCalls.get(file) ?? 0) + 1);
	if (owedWriteHangs.has(file)) return Promise.withResolvers<void>().promise;
	if (!owedWriteCrashes.has(file)) return writeOwedTranscript(publisher);
	crashAtWriteOf = file;
	return Promise.resolve(writeOwedTranscript(publisher)).finally(() => {
		crashAtWriteOf = undefined;
	});
};

/**
 * Block this thread for `ms` in a native call, and create `<file>.stalled` once it is blocked. A terminate asked for
 * before a thread enters a blocking call skips that call, so the notice comes from inside the block: the child process
 * the call waits on creates the file.
 */
function block(file: string, ms: number): void {
	Bun.spawnSync(["sh", "-c", ': > "$0" && exec sleep "$1"', `${file}.stalled`, String(ms / 1_000)]);
}

/** Keep this thread here until main stops it, which takes effect between two turns of the loop. */
function holdUntilStopped(): never {
	for (;;) Bun.sleepSync(10);
}

/** Stop this worker with an uncaught error; what it was doing never settles. */
function crash(during: string, exitRecord: ExitRecordOrder = "unwritten"): Promise<never> {
	setTimeout(() => {
		const error = new Error(`fixture crash during ${during}`);
		if (exitRecord === "unconfirmed") crashInPublish = error;
		if (exitRecord === "unwritten") process.prependListener("exit", holdUntilStopped);
		else process.emit("exit", 1);
		throw error;
	}, 0);
	return Promise.withResolvers<never>().promise;
}

/** The next chunked read of `storage` fails with an I/O error; the reads after it go through. */
function failNextRead(storage: FileSessionStorage): void {
	const readChunks = storage.readChunks.bind(storage);
	let failNext = true;
	storage.readChunks = ((...args: Parameters<typeof readChunks>) => {
		if (failNext) {
			failNext = false;
			throw new Error("EIO: i/o error, read");
		}
		return readChunks(...args);
	}) as typeof readChunks;
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		provider: "anthropic",
		model: "claude-3-7-sonnet",
		content: [{ type: "text", text }],
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** Edit the last answer `manager` holds in place to `text`, which only a whole write carries; false with no answer. */
function editLastAnswer(manager: SessionManager, text: string): boolean {
	const answer = manager
		.getEntries()
		.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
	if (!answer) return false;
	manager.updateEntryBody(answer.id, entry => {
		if (entry.type === "message" && entry.message.role === "assistant") {
			entry.message.content = [{ type: "text", text }];
		}
	});
	return true;
}

/** "edit-rewrite": edit the last answer in place and start the rewrite that persists it, without waiting for it. */
function editAndRewrite(manager: SessionManager, text: string): void {
	if (editLastAnswer(manager, text)) void manager.rewriteEntries().catch(() => {});
}

async function apply(fault: SubagentSessionFault): Promise<void> {
	const manager = managerOf(fault.file);
	switch (fault.kind) {
		case "owe-edit": {
			if (!manager || !editLastAnswer(manager, fault.edit)) return;
			refusals = 1;
			await manager.rewriteEntries().catch(() => {});
			refusals = fault.refusals;
			if (fault.crash) owedWriteCrashes.set(fault.file, fault.crash);
			return;
		}
		case "compact": {
			if (!manager) return;
			if (fault.copilotReply) {
				manager.appendMessage({
					...assistant("a Copilot answer"),
					provider: "github-copilot",
					providerPayload: { type: "openaiResponsesHistory", items: [] },
				});
			}
			const padded: string[] = [];
			for (let n = 0; n < 320; n++) {
				padded.push(
					manager.appendMessage(
						n % 2 === 0
							? { role: "user", content: `request ${n} ${"r".repeat(3800)}`, timestamp: Date.now() }
							: assistant(`answer ${n} ${"a".repeat(3700)}`),
					),
				);
			}
			manager.appendCompaction("summary", undefined, padded.at(-10)!, 1000);
			manager.appendMessage({ role: "user", content: "the last request", timestamp: Date.now() });
			manager.appendMessage(assistant("the last answer"));
			await manager.flush();
			return;
		}
		case "history":
			await manager?.flush().catch(() => {});
			return;
		case "load-history":
			await manager?.loadHistory();
			return;
		case "owe-header":
			if (!manager) return;
			failNextRead(manager.getStorage() as FileSessionStorage);
			await manager.setTaskPromptCacheKey(fault.key).catch(() => {});
			return;
		case "dispose":
			disposeFaults.set(fault.file, { fault: fault.fault, stallMs: fault.stallMs ?? STALL_MS });
			return;
		case "release-dispose":
			heldDisposes.get(fault.file)?.resolve();
			heldDisposes.delete(fault.file);
			return;
		case "owed-write":
			owedWriteHangs.add(fault.file);
			return;
		case "hold-write": {
			const gate = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			heldWrite = { released: gate.promise, reached: reached.resolve, after: fault.after };
			heldWriteReached = reached.promise;
			releaseHeldWrite = gate.resolve;
			return;
		}
		case "release-write":
			releaseHeldWrite?.();
			releaseHeldWrite = undefined;
			return;
		case "self-dispose":
			void sessionOf(fault.file)
				?.dispose()
				.catch(() => {});
			return;
		case "rewrite-crash":
			if (!manager) return;
			if (fault.edit !== undefined) editLastAnswer(manager, fault.edit);
			crashAtRewriteOf = { file: fault.file, exitRecord: fault.exitRecord };
			await manager.rewriteEntries();
			return;
		case "refuse-writes":
			refuseAppendsTo = fault.file;
			refusals = Number.POSITIVE_INFINITY;
			return;
		case "allow-writes":
			refuseAppendsTo = undefined;
			refusals = 0;
			return;
		case "edit-rewrite":
			if (manager) editAndRewrite(manager, fault.edit);
			return;
		case "move": {
			const moving = sessionOf(fault.file)
				?.moveSession(fault.cwd, fault.dir)
				.catch(() => {});
			if (moving) await Promise.race([moving, heldWriteReached ?? moving]);
			return;
		}
		case "relay-observation":
			sessionOf(fault.file)?.emitIrcRelayObservation({
				role: "custom",
				customType: "irc:relay",
				content: "a relayed answer",
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			});
			return;
		case "begin-dispose":
			sessionOf(fault.file)?.beginDispose();
			return;
		case "block":
			if (fault.edit !== undefined && manager) editAndRewrite(manager, fault.edit);
			block(fault.file, fault.stallMs);
			return;
		case "stop-stall":
			stopStalls.set(fault.file, { stallMs: fault.stallMs ?? STALL_MS, edit: fault.edit });
			return;
		case "adopt-hung-release":
			AgentLifecycleManager.global().adopt(fault.id, {
				idleTtlMs: 0,
				onRelease: () => (fault.crash ? crash("a release hook") : Promise.withResolvers<void>().promise),
			});
			return;
	}
}

const channel = new BroadcastChannel(SUBAGENT_SESSION_FAULT_CHANNEL);
channel.addEventListener("message", event => {
	const fault = (event as MessageEvent<SubagentSessionFault>).data;
	void (async () => {
		await apply(fault);
		const manager = managerOf(fault.file);
		channel.postMessage({
			owed: manager?.closeOwesRewrite(),
			historyLoaded: manager?.isHistoryLoaded(),
			debt: fault.kind === "load-history" && manager ? !manager.captureState().owedNothing : undefined,
			owedWrites: owedWriteCalls.get(fault.file) ?? 0,
			disposes: disposeCalls.get(fault.file) ?? 0,
		} satisfies SubagentSessionFaultAnswer);
	})();
});
