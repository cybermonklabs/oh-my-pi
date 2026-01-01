/**
 * A print- or RPC-mode process whose disposal rejects with one error that carries three failures. The journals of
 * two conversations the session left, A and B, are each replaced by another process and refuse the reply parked for
 * them, and the session's own writer, on C, fails too: with the store failure the mode heard and still holds latched
 * (`latched`: C's disk is full), or with an `OMP_SESSION_EXCLUSIVE=1` stop as it closes (`stop`). The mode's exit path
 * runs as in production; the `dispose()` it calls builds that state first, so the mode is subscribed when C's write
 * fails.
 *
 * Usage: `bun disposal-refusal-exit-process.ts <print|rpc> <latched|stop>`, from an empty working directory, which it
 * fills. Before the rejection reaches the mode it writes a {@link DisposalRefusalWitness} to `witness.json` there, so
 * a test can tell an exit that dropped the journals from a disposal that never refused them. An exit that lets the
 * rejection escape ends the process 71. Run by disposal-refusal-exit.test.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import type { ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposalFailures } from "@oh-my-pi/pi-coding-agent/modes/persistence-failure";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionExclusiveStopError, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { installFullDisk } from "../helpers/refusing-session-stores";
import { A_WHOLE, B_TEXT, C_TEXT, outcomeOf, writeJournal } from "../helpers/transition-journals";

/** What the disposal rejected with, read before the mode saw it. */
export interface DisposalRefusalWitness {
	/** Journals A and B, which refused the replies parked for them. */
	journals: string[];
	/** Whether the rejection is an `AggregateError` carrying more than one failure. */
	aggregated: boolean;
	/** The message of the failure the exit recognizes inside it: the latched store failure, or the stop. */
	recognized: string;
	/** Whether the rejection holds that very failure, at any depth (`disposalFailures`). */
	holdsRecognized: boolean;
	/** The rejection's own message. */
	message: string;
}

const [mode, failure] = process.argv.slice(2);
if ((mode !== "print" && mode !== "rpc") || (failure !== "latched" && failure !== "stop")) {
	throw new Error(`usage: disposal-refusal-exit-process.ts <print|rpc> <latched|stop>, not ${mode} ${failure}`);
}
const cwd = process.cwd();
const a = await writeJournal(path.join(cwd, "a"), cwd, A_WHOLE);
const b = await writeJournal(path.join(cwd, "b"), cwd, [B_TEXT]);
const c = await writeJournal(path.join(cwd, "c"), cwd, [C_TEXT]);
// C's disk fills only once the mode is subscribed, so the mode hears C's failure as it would in production.
const disk = installFullDisk(fpath => fpath === c, false);

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
// The switch into C waits in its `session_switch` hook while the disposal runs: the replies stay parked until it ends.
const switchHeld = Promise.withResolvers<void>();
const releaseSwitch = Promise.withResolvers<void>();
let holdSwitch = false;
const { session } = await createAgentSession({
	cwd,
	agentDir: cwd,
	authStorage,
	modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
	sessionManager: await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	}),
	settings: Settings.isolated(),
	disableExtensionDiscovery: true,
	extensions: [
		pi =>
			pi.on("session_switch", async () => {
				if (!holdSwitch) return;
				switchHeld.resolve();
				await releaseSwitch.promise;
			}),
	],
	skills: [],
	contextFiles: [],
	promptTemplates: [],
	slashCommands: [],
	enableMCP: false,
	enableLsp: false,
	skipPythonPreflight: true,
});

/** A reply whose journal write waits for its request capture, with one tool call; `release` ends the capture. */
function pendingReply(text: string, callId: string) {
	const model = session.model;
	if (!model) throw new Error("Expected the session's model");
	const entered = Promise.withResolvers<void>();
	const go = Promise.withResolvers<ProviderRequestCapture>();
	class HeldCapture extends ProviderRequestCaptureTurn {
		override finish(): Promise<ProviderRequestCapture> {
			entered.resolve();
			return go.promise;
		}
	}
	const reply = { ...createAssistantMessage(text), api: model.api, provider: model.provider, model: model.id };
	reply.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "fixture" } });
	reply.stopReason = "toolUse";
	pendingRequestCaptures.set(reply, new HeldCapture(session.sessionManager, ""));
	session.agent.emitExternalEvent({ type: "message_end", message: reply });
	return {
		entered: entered.promise,
		release: () => go.resolve({ status: "UNCAPTURED", reason: "the fixture ended the capture" }),
	};
}

/** Another process replaces `file` with a journal of a session of its own, so this session no longer holds it. */
async function replaceJournal(file: string): Promise<void> {
	const foreign = { type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd };
	const writer = Bun.spawn(
		[
			process.execPath,
			"--eval",
			"await Bun.write(process.argv[1], process.argv[2] + '\\n')",
			file,
			JSON.stringify(foreign),
		],
		{ stderr: "inherit", signal: AbortSignal.timeout(10_000) },
	);
	if ((await writer.exited) !== 0) throw new Error(`The process replacing ${file} failed`);
}

const dispose = session.dispose.bind(session);

/** Build the state the case is about, then dispose: the mode calls this as its session's `dispose()`. */
async function disposeWithRefusals(): Promise<void> {
	const first = pendingReply("MARK_REPLY_PARKED_FOR_A", "call_parked_for_a");
	await first.entered;
	if (!(await session.switchSession(b))) throw new Error("The switch into B was cancelled");
	const second = pendingReply("MARK_REPLY_PARKED_FOR_B", "call_parked_for_b");
	holdSwitch = true;
	const switching = outcomeOf(session.switchSession(c));
	try {
		await Promise.race([
			switchHeld.promise,
			switching.then(outcome => {
				throw new Error(`The switch into C ended before its hook: ${outcome}`);
			}),
		]);
		// Both captures end while the switch into C runs, so each reply parks for the journal its run wrote.
		first.release();
		second.release();
		await session.settleInFlightMessagePersistence();
		await replaceJournal(a);
		await replaceJournal(b);
		const manager = session.sessionManager;
		const stop =
			failure === "stop"
				? new SessionExclusiveStopError(manager.getSessionId(), "contested", "another writer took the journal")
				: undefined;
		if (stop) {
			const close = manager.close.bind(manager);
			manager.close = async () => {
				await close();
				throw stop;
			};
		} else {
			disk.full = true;
			manager.appendMessage({ role: "user", content: "MARK_UNSAVED_ON_C", timestamp: Date.now() });
			await manager.flush().catch(() => {});
		}
		try {
			await dispose({ drainTimeoutMs: 50 });
		} catch (error) {
			// The latch holds the latest failure, which is the one the exit asks about.
			const recognized = stop ?? manager.getPersistenceFailure();
			const witness: DisposalRefusalWitness = {
				journals: [a, b],
				aggregated: error instanceof AggregateError,
				recognized: recognized?.message ?? "",
				holdsRecognized: recognized !== undefined && disposalFailures(error).includes(recognized),
				message: error instanceof Error ? error.message : String(error),
			};
			fs.writeFileSync(path.join(cwd, "witness.json"), JSON.stringify(witness));
			throw error;
		}
		throw new Error("The disposal did not fail");
	} finally {
		releaseSwitch.resolve();
	}
}

let disposal: Promise<void> | undefined;
session.dispose = () => {
	disposal ??= disposeWithRefusals();
	return disposal;
};
try {
	if (mode === "print") {
		// No turn runs: the exit path is what is under test.
		session.prompt = async () => true;
		process.exit(await runPrintMode(session, { mode: "text", initialMessage: "probe" }));
	}
	// Standard input is closed, so the RPC loop ends at once and leaves through its exit path, which ends the process.
	await runRpcMode(session);
} catch (error) {
	console.error(error);
	process.exit(71);
}
