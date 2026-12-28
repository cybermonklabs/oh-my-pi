/**
 * A reply from outside the agent's runs (an external event's `message_end`, as an extension hook emits one) is stamped
 * as such (`ReplyOutsideRuns`) before any write stores it, also when it arrives while a session transition holds the
 * session's agent events. The transition's pause keeps the event and later writes its message alone: to the journal
 * the session still holds at the pause's drain, back to the journal the session stays on at a rollback, to the journal
 * the transition left at its commit, and to the journal it started on at a disposal. A message written unstamped there
 * reads back as a run's reply: once the session is on that journal again, the run-only reader
 * (`getLastAssistantMessage({ runsOnly: true })`) returns it, and a task's outcome or a cancelled drive's salvage takes
 * it as the run's answer.
 *
 * Each row gives journal A a run's reply, emits one outside reply before or during a transition, and reads both ways
 * once the session is on A again: the reader without the option returns the outside reply, so it is in the context;
 * the run-only reader returns the run's reply, so the stamp is what skips the outside reply, and a reader that returned
 * nothing would fail too. Each row also reads A's file: the entry that stores the outside reply carries the stamp.
 * One more row holds the other side: a run's reply that the pause keeps is stored as the run's, with no stamp.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { A_WHOLE, B_TEXT, outcomeOf, writeJournal } from "../helpers/transition-journals";

/** The text of the run's reply journal A ends with: what the run-only reader must return once the session is on A. */
const RUN_REPLY = "RUN_REPLY the agent's own run gave";
/** The text of the reply from outside the agent's runs each row emits. */
const OUTSIDE = "OUTSIDE_REPLY emitted from outside the agent's runs";
/** The text of a run's reply that streams until a switch's abort ends it. */
const ABORTED_RUN_REPLY = "ABORTED_RUN_REPLY a run gave until the switch's abort ended it";

function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** How many times `text` is written in the journal `file`. */
async function writesIn(file: string, text: string): Promise<number> {
	if (!fs.existsSync(file)) return 0;
	return (await Bun.file(file).text()).split(text).length - 1;
}

/** For each entry of the journal `file` that stores an assistant reply saying `text`: whether the file stamps it. */
async function storedStamps(file: string, text: string): Promise<boolean[]> {
	const lines = (await Bun.file(file).text()).split("\n").filter(line => line.trim() !== "");
	return lines.flatMap(line => {
		const entry = JSON.parse(line) as { type?: string; message?: { role?: string; outsideRuns?: unknown } };
		const message = entry.message;
		if (entry.type !== "message" || message?.role !== "assistant") return [];
		return JSON.stringify(message).includes(text) ? [message.outsideRuns === true] : [];
	});
}

describe("an outside reply a transition's pause keeps is stamped before any write stores it", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];
	let replies = 0;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-paused-outside-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/** The agent's real session on `file`, built as `omp --resume` builds one, with `extensions` loaded. */
	async function open(tempDir: TempDir, file: string, extensions?: ExtensionFactory[]): Promise<AgentSession> {
		const sessionManager = await SessionManager.open(file, path.dirname(file), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
			extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return session;
	}

	/** A reply on the session's model with its own timestamp: no two replies share the key the journal reads. */
	function reply(session: AgentSession, text: string): AssistantMessage {
		const model = session.model;
		if (!model) throw new Error("Expected the session's model");
		return {
			...createAssistantMessage(text),
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now() + ++replies,
		};
	}

	/** Emits the outside reply on `session` as an extension hook does: an external event's `message_end`. */
	function emitOutside(session: AgentSession): void {
		session.agent.emitExternalEvent({ type: "message_end", message: reply(session, OUTSIDE) });
	}

	/** Journal A (both A turns, then a run's reply), journal B (B's turn), and the session running A. */
	async function runA(tempDir: TempDir, extensions?: ExtensionFactory[]) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
		const session = await open(tempDir, a, extensions);
		const runReply = reply(session, RUN_REPLY);
		session.agent.appendMessage(runReply);
		session.sessionManager.appendMessage(runReply);
		await session.sessionManager.flush();
		return { a, b, session };
	}

	/** Waits until every write the session queued has landed. */
	async function settle(session: AgentSession): Promise<void> {
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	/** What the session's reader answers without the option and with it. */
	function reads(session: AgentSession) {
		return {
			anyReply: textOf(session.getLastAssistantMessage()),
			runsOnly: textOf(session.getLastAssistantMessage({ runsOnly: true })),
		};
	}

	it.each(["before", "during"] as const)(
		"an outside reply emitted %s a switch away from A is stored stamped in A and stays outside the runs back on A",
		async when => {
			using tempDir = TempDir.createSync("@omp-paused-outside-switch-");
			const hooked: { session?: AgentSession; armed: boolean } = { armed: false };
			let hookEmits = 0;
			// The hook runs while the switch holds the session's agent events: the manager is on B by then, and the
			// switch's commit writes the kept reply to A, the journal it left, through a manager of its own.
			const hook: ExtensionFactory = pi => {
				pi.on("session_switch", async () => {
					if (!hooked.armed || !hooked.session) return;
					hooked.armed = false;
					hookEmits++;
					emitOutside(hooked.session);
				});
			};
			const { a, b, session } = await runA(tempDir, [hook]);
			hooked.session = session;
			// The control: emitted on A with no transition running, the reply reaches the subscription's handler.
			if (when === "before") {
				emitOutside(session);
				await settle(session);
			}
			hooked.armed = when === "during";
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			await settle(session);
			const stored = { a: await storedStamps(a, OUTSIDE), b: await writesIn(b, OUTSIDE) };
			expect(await outcomeOf(session.switchSession(a))).toBe("ran: true");
			expect({ hookEmits, stored, ...reads(session) }).toEqual({
				hookEmits: when === "during" ? 1 : 0,
				stored: { a: [true], b: 0 },
				anyReply: OUTSIDE,
				runsOnly: RUN_REPLY,
			});
		},
		30_000,
	);

	it("a run's reply that the switch's abort ends is stored in A without the stamp", async () => {
		using tempDir = TempDir.createSync("@omp-paused-run-reply-");
		const { a, b, session } = await runA(tempDir);
		// The run's reply streams until the switch's abort ends it: its message_end arrives while the switch holds the
		// session's agent events, with its run's order, and the pause writes it to A. The switch starts once the agent
		// has sent the reply's message_start, so the abort ends a reply that holds the text. Stamped, the stored reply
		// would read back as no run's: the run-only reader would skip it and answer with an older run's reply.
		const started = Promise.withResolvers<void>();
		const stopListening = session.agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") started.resolve();
		});
		session.agent.streamFn = (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			const partial = reply(session, ABORTED_RUN_REPLY);
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
				{ once: true },
			);
			queueMicrotask(() => stream.push({ type: "start", partial }));
			return stream;
		};
		const prompting = session.prompt("go").catch(() => {});
		await started.promise;
		stopListening();
		expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
		await prompting;
		await settle(session);
		expect({ a: await storedStamps(a, ABORTED_RUN_REPLY), b: await writesIn(b, ABORTED_RUN_REPLY) }).toEqual({
			a: [false],
			b: 0,
		});
	}, 30_000);

	it("an outside reply emitted before a switch drains what its pause kept is stored stamped in A", async () => {
		using tempDir = TempDir.createSync("@omp-paused-outside-drain-");
		const { a, b, session } = await runA(tempDir);
		let reconcilerEmits = 0;
		// The before-switch reconciler runs inside the pause, before its drain: the drain writes the kept reply to A,
		// the journal the session's manager still holds.
		session.setSessionBeforeSwitchReconciler(async () => {
			reconcilerEmits++;
			emitOutside(session);
		});
		expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
		session.setSessionBeforeSwitchReconciler(null);
		await settle(session);
		const stored = { a: await storedStamps(a, OUTSIDE), b: await writesIn(b, OUTSIDE) };
		expect(await outcomeOf(session.switchSession(a))).toBe("ran: true");
		expect({ reconcilerEmits, stored, ...reads(session) }).toEqual({
			reconcilerEmits: 1,
			stored: { a: [true], b: 0 },
			anyReply: OUTSIDE,
			runsOnly: RUN_REPLY,
		});
	}, 30_000);

	it("an outside reply emitted before a switch fails is stored stamped in A, which the session stays on", async () => {
		using tempDir = TempDir.createSync("@omp-paused-outside-rollback-");
		const { a, b, session } = await runA(tempDir);
		// The before-switch reconciler emits the reply inside the pause, then fails the switch before its drain: the
		// rollback gives the kept reply back to the session, which writes it to A.
		session.setSessionBeforeSwitchReconciler(async () => {
			emitOutside(session);
			throw new Error("injected: the before-switch reconciler fails");
		});
		const outcome = await outcomeOf(session.switchSession(b));
		session.setSessionBeforeSwitchReconciler(null);
		await settle(session);
		const live = reads(session);
		const stored = { a: await storedStamps(a, OUTSIDE), b: await writesIn(b, OUTSIDE) };
		// Away to B and back: the context on A is read back from A's file.
		expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
		expect(await outcomeOf(session.switchSession(a))).toBe("ran: true");
		expect({ outcome, live, stored, back: reads(session) }).toEqual({
			outcome: "failed: injected: the before-switch reconciler fails",
			live: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
			stored: { a: [true], b: 0 },
			back: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
		});
	}, 30_000);

	it("an outside reply kept by a switch that its session's disposal ends is stored stamped in A", async () => {
		using tempDir = TempDir.createSync("@omp-paused-outside-dispose-");
		const hooked: { session?: AgentSession } = {};
		const held = Promise.withResolvers<void>();
		const reached = Promise.withResolvers<void>();
		// The hook emits the reply while the switch holds the session's agent events, then holds the switch while the
		// session is disposed: the disposal writes what the pause kept to A, the journal the switch started on.
		const hook: ExtensionFactory = pi => {
			pi.on("session_switch", async () => {
				const session = hooked.session;
				if (!session) return;
				hooked.session = undefined;
				emitOutside(session);
				reached.resolve();
				await held.promise;
			});
		};
		const { a, b, session } = await runA(tempDir, [hook]);
		hooked.session = session;
		const switching = outcomeOf(session.switchSession(b));
		await reached.promise;
		await session.dispose();
		held.resolve();
		const outcome = await switching;
		openSessions.splice(openSessions.indexOf(session), 1);
		for (const manager of openManagers.splice(0)) await manager.close();
		const stored = { a: await storedStamps(a, OUTSIDE), b: await writesIn(b, OUTSIDE) };
		// A new session that resumes A reads the context back from A's file.
		const resumed = await open(tempDir, a);
		expect({ outcome, stored, ...reads(resumed) }).toEqual({
			outcome: "failed: The session was disposed while a session transition ran: the transition goes no further.",
			stored: { a: [true], b: 0 },
			anyReply: OUTSIDE,
			runsOnly: RUN_REPLY,
		});
	}, 30_000);
});
