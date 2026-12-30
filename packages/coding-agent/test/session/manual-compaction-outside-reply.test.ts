/**
 * A manual compaction holds the session away from its agent's events from before it aborts the live turn until its
 * pass ends. A reply from outside the agent's runs (an external event's `message_end`, as an extension hook emits
 * one) that arrives in that window gets no `message_end` handling from the session: no stamp (`ReplyOutsideRuns`) and
 * no journal write. The agent keeps it in its list, so it is lost once a committed compaction rebuilds the context
 * from the journal, and it reads back as a run's reply while a pass that commits nothing leaves it there.
 *
 * Each row gives journal A a run's reply, emits one outside reply before or during a manual compaction, and reads both
 * ways, on the live session and on a new session that resumes A: the reader without the option returns the outside
 * reply, so it is in the context; the run-only reader (`getLastAssistantMessage({ runsOnly: true })`) returns the
 * run's reply, so the stamp is what skips the outside reply, and a reader that returned nothing would fail too. Each
 * row also reads A's file: exactly one entry stores the outside reply, and it carries the stamp. One more row holds
 * the other side: a run's reply that the compaction's abort ends is stored once, as the run's, with no stamp.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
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
import { A_WHOLE, bounded, outcomeOf, writeJournal } from "../helpers/transition-journals";

/** The text of the run's reply journal A ends with: what the run-only reader must return. */
const RUN_REPLY = "RUN_REPLY the agent's own run gave";
/** The text of the reply from outside the agent's runs each row emits. */
const OUTSIDE = "OUTSIDE_REPLY emitted from outside the agent's runs";
/** The text of a run's reply that streams until the compaction's abort ends it. */
const ABORTED_RUN_REPLY = "ABORTED_RUN_REPLY a run gave until the compaction's abort ended it";
/** The summary each compaction commits, given by the hook, so no summary request goes out. */
const SUMMARY = "SUMMARY the compaction hook gave";

function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** An entry of a journal, as far as these rows read it. */
interface JournalEntry {
	type?: string;
	message?: { role?: string; outsideRuns?: unknown };
}

/** The entries of the journal `file`, parsed. */
async function entriesIn(file: string): Promise<JournalEntry[]> {
	const lines = (await Bun.file(file).text()).split("\n").filter(line => line.trim() !== "");
	return lines.map(line => JSON.parse(line) as JournalEntry);
}

/** For each entry of the journal `file` that stores an assistant reply saying `text`: whether the file stamps it. */
async function storedStamps(file: string, text: string): Promise<boolean[]> {
	return (await entriesIn(file)).flatMap(entry => {
		const message = entry.message;
		if (entry.type !== "message" || message?.role !== "assistant") return [];
		return JSON.stringify(message).includes(text) ? [message.outsideRuns === true] : [];
	});
}

/** What a row's `session_before_compact` hook does: see `compactionHook`. */
interface CompactionHookState {
	session?: AgentSession;
	during?: (session: AgentSession) => void;
	answer: "compact" | "cancel";
}

describe("an outside reply emitted while a manual compaction holds the agent's events is journaled once, stamped", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];
	let replies = 0;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-compaction-outside-shared-");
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

	/**
	 * The agent's real session on `file`, built as `omp --resume` builds one, with `extensions` loaded. A manual
	 * compaction keeps a tail, summarizes in the soft method (the hook's summary stands in for its request), and does
	 * not resume the turn it interrupted: a resumed turn would stream again.
	 */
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
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 1,
				"compaction.experimentalContextManagement": false,
				"compaction.methodOrder": ["soft"],
				"compaction.autoContinue": false,
			}),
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

	/** A new session that resumes `file` once `session` is disposed: it reads the context back from the file. */
	async function resume(tempDir: TempDir, session: AgentSession, file: string): Promise<AgentSession> {
		await session.dispose();
		openSessions.splice(openSessions.indexOf(session), 1);
		for (const manager of openManagers.splice(0)) await manager.close();
		return open(tempDir, file);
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

	/**
	 * A `session_before_compact` hook, which runs while the manual compaction holds the agent's events. It calls
	 * `during` (unless the row left it out), then answers with `answer`: the compaction itself, which keeps the
	 * journal from the run's reply on, or a cancel.
	 */
	function compactionHook(hooked: CompactionHookState): ExtensionFactory {
		return pi => {
			pi.on("session_before_compact", async event => {
				const session = hooked.session;
				if (session) hooked.during?.(session);
				if (hooked.answer === "cancel") return { cancel: true };
				const kept = event.branchEntries.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						JSON.stringify(entry.message).includes(RUN_REPLY),
				);
				if (!kept) throw new Error("Expected the run's reply on the branch");
				return {
					compaction: {
						summary: SUMMARY,
						firstKeptEntryId: kept.id,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		};
	}

	/** Journal A (both A turns, then a run's reply), and the session running A. */
	async function runA(tempDir: TempDir, extensions?: ExtensionFactory[]) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const session = await open(tempDir, a, extensions);
		const runReply = reply(session, RUN_REPLY);
		session.agent.appendMessage(runReply);
		session.sessionManager.appendMessage(runReply);
		await session.sessionManager.flush();
		return { a, session };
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
		"an outside reply emitted %s a committed manual compaction is stored once, stamped, and stays outside the runs",
		async when => {
			using tempDir = TempDir.createSync("@omp-compaction-outside-commit-");
			let hookEmits = 0;
			const hooked: CompactionHookState = { answer: "compact" };
			const { a, session } = await runA(tempDir, [compactionHook(hooked)]);
			// The control: emitted with no compaction running, the reply reaches the subscription's handler.
			if (when === "before") {
				emitOutside(session);
				await settle(session);
			} else {
				hooked.session = session;
				hooked.during = target => {
					hookEmits++;
					emitOutside(target);
				};
			}
			const outcome = await outcomeOf(session.compact().then(result => result.summary));
			await settle(session);
			const live = reads(session);
			const stored = await storedStamps(a, OUTSIDE);
			const compactions = (await entriesIn(a)).filter(entry => entry.type === "compaction").length;
			const resumed = await resume(tempDir, session, a);
			expect({ outcome, hookEmits, compactions, stored, live, resumed: reads(resumed) }).toEqual({
				outcome: `ran: ${SUMMARY}`,
				hookEmits: when === "during" ? 1 : 0,
				compactions: 1,
				stored: [true],
				live: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
				resumed: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
			});
		},
		30_000,
	);

	it("an outside reply emitted during a manual compaction its hook cancels is stored once, stamped", async () => {
		using tempDir = TempDir.createSync("@omp-compaction-outside-cancel-");
		let hookEmits = 0;
		// The pass commits nothing, so nothing rebuilds the context: the agent's list keeps the reply it appended.
		const hooked: CompactionHookState = {
			answer: "cancel",
			during: target => {
				hookEmits++;
				emitOutside(target);
			},
		};
		const { a, session } = await runA(tempDir, [compactionHook(hooked)]);
		hooked.session = session;
		const outcome = await outcomeOf(session.compact());
		await settle(session);
		const live = reads(session);
		const stored = await storedStamps(a, OUTSIDE);
		const compactions = (await entriesIn(a)).filter(entry => entry.type === "compaction").length;
		const resumed = await resume(tempDir, session, a);
		expect({ outcome, hookEmits, compactions, stored, live, resumed: reads(resumed) }).toEqual({
			outcome: "failed: Compaction cancelled",
			hookEmits: 1,
			compactions: 0,
			stored: [true],
			live: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
			resumed: { anyReply: OUTSIDE, runsOnly: RUN_REPLY },
		});
	}, 30_000);

	it("a run's reply that the manual compaction's abort ends is stored once, without the stamp", async () => {
		using tempDir = TempDir.createSync("@omp-compaction-run-reply-");
		const { a, session } = await runA(tempDir, [compactionHook({ answer: "compact" })]);
		// The run's reply streams until the compaction's abort ends it: its message_end arrives while the compaction
		// holds the agent's events, with its run's order. The compaction starts once the agent has sent the reply's
		// message_start, so the abort ends a reply that holds the text. Stamped, the stored reply would read back as
		// no run's: the run-only reader would skip it and answer with the older run's reply. The row reads the live
		// session: a context read back from the file leaves out an aborted turn no later turn continued from.
		const started = Promise.withResolvers<string>();
		const stopListening = session.agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") started.resolve("started");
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
		const streaming = await bounded(started.promise);
		stopListening();
		const outcome = await outcomeOf(session.compact().then(result => result.summary));
		await prompting;
		await settle(session);
		const stored = await storedStamps(a, ABORTED_RUN_REPLY);
		const live = reads(session);
		expect({ streaming, outcome, stored, live }).toEqual({
			streaming: "started",
			outcome: `ran: ${SUMMARY}`,
			stored: [false],
			live: { anyReply: ABORTED_RUN_REPLY, runsOnly: ABORTED_RUN_REPLY },
		});
	}, 30_000);
});
