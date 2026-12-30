/**
 * Nested agent-event pauses. A manual compaction and a session transition each pause the session's agent
 * subscription (`#pauseAgentEvents`): the session is away from the agent, and what the agent emits is kept. The rule:
 * pauses nest; each release ends only its own pause; what a pause keeps is neither lost nor released early.
 *
 * Every row emits replies from outside the agent's runs (an external event's `message_end`, as an extension hook
 * emits one), each with its own marker `PAUSED[<name>]`, at known points, and reads:
 * - `live`: whether a session subscriber saw the reply's `message_end`. A pause keeps the event away from the
 *   session's handler, and no release replays it to subscribers, so a reply emitted while any pause holds must never
 *   be seen. E0, emitted before any pause, must be seen: the check can see a live event.
 * - `a`, `other`: how many times the marker is written in journal A (the one every pause started on) and in the other
 *   journal (B for a switch, the new journal for /new). -1 is UNKNOWN: no file to read.
 * - `notes`: `isSessionTransitioning` and `isCompacting` when each reply was emitted, which say which pauses held.
 *
 * Controls: one pause alone (a compaction, a switch), also disposed while it holds, and the journal counter. Nested
 * rows: compaction outer / switch or /new inner (the transition's abort cancels the compaction, which releases first),
 * switch outer / compaction inner (started by a before-switch reconciler or a `session_switch` hook, released first),
 * each also disposed while the outer pause holds, and a switch that releases while the compaction its
 * `session_switch` hook started still holds on B. Then, once every pause released: the session hears the agent
 * again (E9 is seen live and written once, to the journal it holds), and a compaction committed on the target of a
 * switch or a reload, also from inside its `session_switch` hook, is in the live context as in the journal.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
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
import {
	A_WHOLE,
	B_TEXT,
	bounded,
	C_TEXT,
	type Gate,
	gate,
	outcomeOf,
	writeJournal,
} from "../helpers/transition-journals";

const RUN_REPLY = "RUN_REPLY the agent's own run gave";

function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** What the probe's extension does at its two hooks; a row sets them. */
interface Hooks {
	/** Inside `session_before_compact`, while the manual compaction holds the events. The hook then cancels. */
	beforeCompact?: (signal: AbortSignal) => Promise<void> | void;
	/** The compaction commits instead: `session_before_compact` returns a summary that keeps from the run's reply on. */
	commitCompact?: boolean;
	/** Inside the next `session_switch`, while a switch holds the events and the manager is on the target. */
	onSwitch?: () => Promise<void> | void;
}

const COMMITTED_SUMMARY = "the summary of a compaction the probe's hook commits";

interface Note {
	transitioning: boolean;
	compacting: boolean;
}

interface Probe {
	a: string;
	b: string;
	session: AgentSession;
	seen: Set<string>;
	notes: Record<string, Note>;
	emitted: string[];
	emit(name: string): void;
}

describe("nested agent-event pauses", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];
	const openGates: Gate[] = [];
	let hooks: Hooks = {};
	let replies = 0;

	const probeHooks: ExtensionFactory = pi => {
		pi.on("session_before_compact", async event => {
			await hooks.beforeCompact?.(event.signal);
			if (!hooks.commitCompact) return { cancel: true };
			const kept = event.branchEntries.find(
				entry =>
					entry.type === "message" && entry.message.role === "assistant" && textOf(entry.message) === RUN_REPLY,
			);
			if (!kept) throw new Error("Expected the run's reply on the branch, to keep from");
			return {
				compaction: {
					summary: COMMITTED_SUMMARY,
					firstKeptEntryId: kept.id,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			};
		});
		pi.on("session_switch", async () => {
			const run = hooks.onSwitch;
			hooks.onSwitch = undefined;
			await run?.();
		});
	};

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-nested-pause-shared-");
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
		hooks = {};
	});

	afterEach(async () => {
		for (const held of openGates.splice(0)) held.open();
		hooks = {};
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	async function open(tempDir: TempDir, file: string): Promise<AgentSession> {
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
			extensions: [probeHooks],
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

	/** Journal A (both A turns, then a run's reply), journal B (B's turn), the session on A, and E0 emitted live. */
	async function start(tempDir: TempDir): Promise<Probe> {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const b = await writeJournal(tempDir.join("b"), tempDir.path(), [B_TEXT]);
		const session = await open(tempDir, a);
		const runReply = reply(session, RUN_REPLY);
		session.agent.appendMessage(runReply);
		session.sessionManager.appendMessage(runReply);
		await session.sessionManager.flush();
		const seen = new Set<string>();
		session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			const match = /PAUSED\[(\w+)\]/.exec(textOf(event.message as AssistantMessage));
			if (match) seen.add(match[1]);
		});
		const notes: Record<string, Note> = {};
		const emitted: string[] = [];
		const probe: Probe = {
			a,
			b,
			session,
			seen,
			notes,
			emitted,
			emit(name: string) {
				notes[name] = { transitioning: session.isSessionTransitioning, compacting: session.isCompacting };
				emitted.push(name);
				session.agent.emitExternalEvent({
					type: "message_end",
					message: reply(session, `PAUSED[${name}] a reply from outside the agent's runs`),
				});
			},
		};
		probe.emit("E0");
		await settle(session);
		return probe;
	}

	/** B gets a second turn and a run's reply, so a compaction on B has something to compact and reaches its hook. */
	async function growB(p: Probe): Promise<void> {
		const manager = await SessionManager.open(p.b, path.dirname(p.b), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		manager.appendMessage({ role: "user", content: C_TEXT, timestamp: Date.now() });
		manager.appendMessage(reply(p.session, RUN_REPLY));
		await manager.flush();
		await manager.close();
	}

	async function settle(session: AgentSession): Promise<void> {
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	/**
	 * How many times each marker is written in `file`. -1 (UNKNOWN) when no path is known. A path with no file holds
	 * nothing (a new session writes its file lazily), so it reads 0; {@link observe} reports whether it exists.
	 */
	async function countsIn(file: string | undefined, names: readonly string[]): Promise<Record<string, number>> {
		const text = file === undefined ? undefined : fs.existsSync(file) ? await Bun.file(file).text() : "";
		return Object.fromEntries(
			names.map(name => [name, text === undefined ? -1 : text.split(`PAUSED[${name}]`).length - 1]),
		);
	}

	/** What the row saw, for `names`, against the journals A and `other`. */
	async function observe(p: Probe, names: readonly string[], other: string | undefined) {
		return {
			live: Object.fromEntries(names.map(name => [name, p.seen.has(name)])),
			a: await countsIn(p.a, names),
			other: await countsIn(other, names),
		};
	}

	/** The rule: E0 (no pause) is seen live; nothing emitted under a pause is; each reply is in A once, never elsewhere. */
	function rule(names: readonly string[]) {
		return {
			live: Object.fromEntries(names.map(name => [name, name === "E0"])),
			a: Object.fromEntries(names.map(name => [name, 1])),
			other: Object.fromEntries(names.map(name => [name, 0])),
		};
	}

	function held(): Gate {
		const g = gate();
		openGates.push(g);
		return g;
	}

	/** Disposes `session` while a hook holds `g` closed, then opens `g`: whether the disposal finished before that. */
	async function disposeWhileHeld(session: AgentSession, g: Gate): Promise<string> {
		const disposing = outcomeOf(session.dispose());
		const before = await bounded(disposing, 15_000);
		g.open();
		const after = before === "timed out" ? `after the gate: ${await bounded(disposing, 15_000)}` : before;
		openSessions.splice(openSessions.indexOf(session), 1);
		for (const manager of openManagers.splice(0)) await manager.close();
		return after;
	}

	// ---- Controls: one pause alone. ----

	it("control: a compaction alone keeps what it holds and journals it once in A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-c1-");
		const p = await start(tempDir);
		hooks.beforeCompact = () => p.emit("E1");
		const compacting = outcomeOf(p.session.compact());
		// The compaction's pause is taken synchronously in compact(), before its first await.
		p.emit("E1s");
		const compact = await bounded(compacting);
		await settle(p.session);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		expect({ compact, emitted: names }).toEqual({
			compact: "failed: Compaction cancelled",
			emitted: ["E0", "E1s", "E1"],
		});
		expect(observed).toEqual(rule(names));
	}, 30_000);

	it("control: a switch alone keeps what it holds and journals it once in A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-t1-");
		const p = await start(tempDir);
		p.session.setSessionBeforeSwitchReconciler(async () => p.emit("E1r"));
		hooks.onSwitch = () => p.emit("E1");
		const switched = await bounded(outcomeOf(p.session.switchSession(p.b)));
		p.session.setSessionBeforeSwitchReconciler(null);
		await settle(p.session);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		expect({ switched, emitted: names }).toEqual({ switched: "ran: true", emitted: ["E0", "E1r", "E1"] });
		expect(observed).toEqual(rule(names));
	}, 30_000);

	it("control: a compaction alone, disposed while it holds, has its kept reply written to A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-c1d-");
		const p = await start(tempDir);
		const g = held();
		hooks.beforeCompact = async () => {
			p.emit("E1");
			await g.pass();
		};
		const compacting = outcomeOf(p.session.compact());
		await bounded(g.reached.then(() => "reached"));
		const disposed = await disposeWhileHeld(p.session, g);
		const compact = await bounded(compacting);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		expect({ disposed, settled: compact !== "timed out", emitted: names }).toEqual({
			disposed: "ran: undefined",
			settled: true,
			emitted: ["E0", "E1"],
		});
		expect(observed).toEqual(rule(names));
	}, 40_000);

	it("control: a switch alone, disposed while it holds, has its kept reply written to A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-t1d-");
		const p = await start(tempDir);
		const g = held();
		hooks.onSwitch = async () => {
			p.emit("E1");
			await g.pass();
		};
		const switching = outcomeOf(p.session.switchSession(p.b));
		await bounded(g.reached.then(() => "reached"));
		const disposed = await disposeWhileHeld(p.session, g);
		const switched = await bounded(switching);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		expect({ disposed, settled: switched !== "timed out", emitted: names }).toEqual({
			disposed: "ran: undefined",
			settled: true,
			emitted: ["E0", "E1"],
		});
		expect(observed).toEqual(rule(names));
	}, 40_000);

	it("control: the journal counter reads a reply written twice as 2", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-count-");
		const p = await start(tempDir);
		// Written twice by hand, past the session's own write path: the counter must see both entries.
		const twice = reply(p.session, "PAUSED[D2] a reply written twice by hand");
		p.session.sessionManager.appendMessage(twice);
		p.session.sessionManager.appendMessage({ ...twice });
		await p.session.sessionManager.flush();
		const counted = await countsIn(p.a, ["E0", "D2"]);
		expect(counted).toEqual({ E0: 1, D2: 2 });
	}, 30_000);

	// ---- Nested: compaction outer, transition inner. The transition's abort cancels the compaction, which releases
	// its pause (the outer) while the transition's (the inner) still holds. ----

	it.each(["switch", "new"] as const)(
		"compaction outer, %s inner: what either pause holds is neither released early nor written twice or elsewhere",
		async kind => {
			using tempDir = TempDir.createSync(`@omp-nested-pause-n1-${kind}-`);
			const p = await start(tempDir);
			const reached = Promise.withResolvers<void>();
			hooks.beforeCompact = async signal => {
				// The compaction alone holds.
				p.emit("E1");
				const cancelled = Promise.withResolvers<void>();
				signal.addEventListener(
					"abort",
					() => {
						// The transition took its pause, then its abort cancels the compaction: both hold.
						p.emit("E2");
						cancelled.resolve();
					},
					{ once: true },
				);
				reached.resolve();
				await cancelled.promise;
			};
			// The compaction released its pause (its record settles right after the release); the transition holds.
			const stopListening = p.session.onManualPassSettled(() => p.emit("E3"));
			// A switch holds, with the manager on B.
			if (kind === "switch") hooks.onSwitch = () => p.emit("E4");
			const compacting = outcomeOf(p.session.compact());
			await bounded(reached.promise.then(() => "reached"));
			const transitioning = outcomeOf(kind === "switch" ? p.session.switchSession(p.b) : p.session.newSession());
			const compact = await bounded(compacting);
			const transition = await bounded(transitioning);
			stopListening();
			await settle(p.session);
			const other = kind === "switch" ? p.b : p.session.sessionFile;
			const names = p.emitted;
			const observed = await observe(p, names, other);
			const otherFile = { other, exists: other !== undefined && fs.existsSync(other), isA: other === p.a };
			expect({ compact, transition, otherIsA: otherFile.isA, notes: p.notes }).toEqual({
				compact: "failed: Compaction cancelled",
				transition: "ran: true",
				otherIsA: false,
				notes: {
					E0: { transitioning: false, compacting: false },
					E1: { transitioning: false, compacting: true },
					E2: { transitioning: true, compacting: true },
					E3: { transitioning: true, compacting: false },
					...(kind === "switch" ? { E4: { transitioning: true, compacting: false } } : {}),
				},
			});
			expect(observed).toEqual(rule(names));
		},
		30_000,
	);

	it("compaction outer, switch inner, disposed while both hold: the compaction's kept reply is written to A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-n1d-");
		const p = await start(tempDir);
		const g = held();
		const bothHold = Promise.withResolvers<void>();
		hooks.beforeCompact = async signal => {
			p.emit("E1");
			signal.addEventListener(
				"abort",
				() => {
					p.emit("E2");
					bothHold.resolve();
				},
				{ once: true },
			);
			await g.pass();
		};
		const compacting = outcomeOf(p.session.compact());
		await bounded(g.reached.then(() => "reached"));
		const switching = outcomeOf(p.session.switchSession(p.b));
		await bounded(bothHold.promise.then(() => "both hold"));
		const disposed = await disposeWhileHeld(p.session, g);
		const compact = await bounded(compacting);
		const switched = await bounded(switching);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		expect({ disposed, settled: compact !== "timed out" && switched !== "timed out", notes: p.notes }).toEqual({
			disposed: "ran: undefined",
			settled: true,
			notes: {
				E0: { transitioning: false, compacting: false },
				E1: { transitioning: false, compacting: true },
				E2: { transitioning: true, compacting: true },
			},
		});
		expect(observed).toEqual(rule(names));
	}, 40_000);

	// ---- Nested: switch outer, compaction inner. The compaction starts inside the switch and releases first. ----

	it.each(["reconciler", "session_switch"] as const)(
		"switch outer, compaction inner (started by the %s): what either pause holds is neither released early nor written twice or elsewhere",
		async where => {
			using tempDir = TempDir.createSync(`@omp-nested-pause-n2-${where}-`);
			const p = await start(tempDir);
			let compact = "not run";
			const inner = async (): Promise<void> => {
				// The switch alone holds.
				p.emit("E1");
				const compacting = outcomeOf(p.session.compact());
				// compact() took its pause synchronously: both hold.
				p.emit("E2");
				compact = await bounded(compacting);
				// The compaction released its pause; the switch holds.
				p.emit("E3");
			};
			// Reached only when the compaction has something to compact (on A, from the reconciler): both hold.
			hooks.beforeCompact = () => p.emit("E2h");
			if (where === "reconciler") {
				p.session.setSessionBeforeSwitchReconciler(inner);
				// The switch holds, with the manager on B.
				hooks.onSwitch = () => p.emit("E4");
			} else {
				hooks.onSwitch = inner;
			}
			const switched = await bounded(outcomeOf(p.session.switchSession(p.b)));
			p.session.setSessionBeforeSwitchReconciler(null);
			await settle(p.session);
			const names = p.emitted;
			const observed = await observe(p, names, p.b);
			const t = (compacting: boolean): Note => ({ transitioning: true, compacting });
			const compactSettled = compact !== "not run" && compact !== "timed out";
			expect({ switched, compactSettled, notes: p.notes }).toEqual({
				switched: "ran: true",
				compactSettled: true,
				notes: {
					E0: { transitioning: false, compacting: false },
					E1: t(false),
					E2: t(true),
					...(names.includes("E2h") ? { E2h: t(true) } : {}),
					E3: t(false),
					...(where === "reconciler" ? { E4: t(false) } : {}),
				},
			});
			expect(observed).toEqual(rule(names));
		},
		30_000,
	);

	it("switch outer, compaction inner released first, disposed while the switch holds: the switch's kept replies are written to A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-n2d-");
		const p = await start(tempDir);
		const g = held();
		let compact = "not run";
		hooks.onSwitch = async () => {
			p.emit("E1");
			const compacting = outcomeOf(p.session.compact());
			p.emit("E2");
			compact = await bounded(compacting);
			p.emit("E3");
			await g.pass();
		};
		const switching = outcomeOf(p.session.switchSession(p.b));
		await bounded(g.reached.then(() => "reached"));
		const disposed = await disposeWhileHeld(p.session, g);
		const switched = await bounded(switching);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		const t = (compacting: boolean): Note => ({ transitioning: true, compacting });
		const settled = compact !== "not run" && compact !== "timed out" && switched !== "timed out";
		expect({ disposed, settled, notes: p.notes }).toEqual({
			disposed: "ran: undefined",
			settled: true,
			notes: { E0: { transitioning: false, compacting: false }, E1: t(false), E2: t(true), E3: t(false) },
		});
		// E3 came after the inner release: whether it was seen live is the released-early check, not a disposal one.
		expect(observed).toEqual(rule(names));
	}, 40_000);

	it("switch outer, compaction inner, disposed while both hold: the switch's kept reply is written to A", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-n2bd-");
		const p = await start(tempDir);
		const g = held();
		let compact = "not run";
		p.session.setSessionBeforeSwitchReconciler(async () => {
			p.emit("E1");
			const compacting = outcomeOf(p.session.compact());
			p.emit("E2");
			compact = await bounded(compacting, 40_000);
		});
		hooks.beforeCompact = async () => {
			p.emit("E2h");
			await g.pass();
		};
		const switching = outcomeOf(p.session.switchSession(p.b));
		await bounded(g.reached.then(() => "reached"));
		const disposed = await disposeWhileHeld(p.session, g);
		const switched = await bounded(switching);
		const names = p.emitted;
		const observed = await observe(p, names, p.b);
		const t = (compacting: boolean): Note => ({ transitioning: true, compacting });
		const settled = compact !== "not run" && compact !== "timed out" && switched !== "timed out";
		expect({ disposed, settled, notes: p.notes }).toEqual({
			disposed: "ran: undefined",
			settled: true,
			notes: { E0: { transitioning: false, compacting: false }, E1: t(false), E2: t(true), E2h: t(true) },
		});
		expect(observed).toEqual(rule(names));
	}, 40_000);

	// ---- A switch that releases while the compaction its `session_switch` hook started still holds, on B. The
	// switch's release writes what was kept until then to A, the journal it left; what is kept after it belongs to B,
	// where the compaction runs. ----

	/** Switches to B; its hook starts a compaction it does not wait for, which holds at its own hook until `g` opens. */
	async function switchLeavingCompaction(p: Probe, g: Gate) {
		await growB(p);
		let compacting: Promise<string> | undefined;
		hooks.onSwitch = () => {
			// The switch alone holds.
			p.emit("E1");
			compacting = outcomeOf(p.session.compact());
			// compact() took its pause synchronously: both hold.
			p.emit("E2");
		};
		hooks.beforeCompact = () => g.pass();
		const switched = await bounded(outcomeOf(p.session.switchSession(p.b)));
		const reached = await bounded(g.reached.then(() => "reached"));
		// The switch released; the compaction on B holds.
		p.emit("E3");
		return {
			switched,
			reached,
			compacted: async () => (compacting ? await bounded(compacting) : "not run"),
		};
	}

	const LEFT_THEN_HELD = {
		E0: { transitioning: false, compacting: false },
		E1: { transitioning: true, compacting: false },
		E2: { transitioning: true, compacting: true },
		E3: { transitioning: false, compacting: true },
	};

	/** E1 and E2 were kept while the switch held, so they go to A; E3 only the compaction on B kept. */
	const HANDED_OFF = {
		live: { E0: true, E1: false, E2: false, E3: false },
		a: { E0: 1, E1: 1, E2: 1, E3: 0 },
		other: { E0: 0, E1: 0, E2: 0, E3: 1 },
	};

	it("a switch released while the compaction its session_switch hook started holds writes what was kept until then to A, and the compaction what it kept later to B", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-n3-");
		const p = await start(tempDir);
		const g = held();
		const { switched, reached, compacted } = await switchLeavingCompaction(p, g);
		g.open();
		const compact = await compacted();
		await settle(p.session);
		const observed = await observe(p, p.emitted, p.b);
		expect({ switched, reached, compact, notes: p.notes }).toEqual({
			switched: "ran: true",
			reached: "reached",
			compact: "failed: Compaction cancelled",
			notes: LEFT_THEN_HELD,
		});
		expect(observed).toEqual(HANDED_OFF);
	}, 30_000);

	it("a switch released while the compaction its session_switch hook started holds, then disposed: the compaction's kept reply is written to B", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-n3d-");
		const p = await start(tempDir);
		const g = held();
		const { switched, reached, compacted } = await switchLeavingCompaction(p, g);
		const disposed = await disposeWhileHeld(p.session, g);
		const compact = await compacted();
		const observed = await observe(p, p.emitted, p.b);
		expect({ switched, reached, disposed, settled: compact !== "timed out", notes: p.notes }).toEqual({
			switched: "ran: true",
			reached: "reached",
			disposed: "ran: undefined",
			settled: true,
			notes: LEFT_THEN_HELD,
		});
		expect(observed).toEqual(HANDED_OFF);
	}, 40_000);

	// ---- Once the last pause released, the session hears the agent again, on the journal it holds, and a later pause
	// takes a keep of its own. ----

	/** E9, emitted after every pause released: seen live, written once to `current`, never to A. */
	async function liveAgain(p: Probe, current: string | undefined) {
		p.emit("E9");
		await settle(p.session);
		return {
			live: p.seen.has("E9"),
			a: (await countsIn(p.a, ["E9"])).E9,
			current: (await countsIn(current, ["E9"])).E9,
		};
	}
	const LIVE_AGAIN = { live: true, a: 0, current: 1 };

	it("after a switch alone, the session hears the agent again on B", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-l0-");
		const p = await start(tempDir);
		hooks.onSwitch = () => p.emit("E1");
		const switched = await bounded(outcomeOf(p.session.switchSession(p.b)));
		await settle(p.session);
		expect({ switched, again: await liveAgain(p, p.b) }).toEqual({ switched: "ran: true", again: LIVE_AGAIN });
	}, 30_000);

	it("compaction outer, switch inner: the session hears the agent again on B once both released", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-l1-");
		const p = await start(tempDir);
		const reached = Promise.withResolvers<void>();
		hooks.beforeCompact = async signal => {
			p.emit("E1");
			const cancelled = Promise.withResolvers<void>();
			signal.addEventListener(
				"abort",
				() => {
					p.emit("E2");
					cancelled.resolve();
				},
				{ once: true },
			);
			reached.resolve();
			await cancelled.promise;
		};
		hooks.onSwitch = () => p.emit("E4");
		const compacting = outcomeOf(p.session.compact());
		await bounded(reached.promise.then(() => "reached"));
		const transitioning = outcomeOf(p.session.switchSession(p.b));
		const compact = await bounded(compacting);
		const transition = await bounded(transitioning);
		await settle(p.session);
		expect({ compact, transition, again: await liveAgain(p, p.b) }).toEqual({
			compact: "failed: Compaction cancelled",
			transition: "ran: true",
			again: LIVE_AGAIN,
		});
	}, 30_000);

	it.each(["reconciler", "session_switch"] as const)(
		"switch outer, compaction inner (started by the %s): the session hears the agent again on B once both released",
		async where => {
			using tempDir = TempDir.createSync(`@omp-nested-pause-l2-${where}-`);
			const p = await start(tempDir);
			let compact = "not run";
			const inner = async (): Promise<void> => {
				p.emit("E1");
				const compacting = outcomeOf(p.session.compact());
				p.emit("E2");
				compact = await bounded(compacting);
				p.emit("E3");
			};
			hooks.beforeCompact = () => p.emit("E2h");
			if (where === "reconciler") p.session.setSessionBeforeSwitchReconciler(inner);
			else hooks.onSwitch = inner;
			const switched = await bounded(outcomeOf(p.session.switchSession(p.b)));
			p.session.setSessionBeforeSwitchReconciler(null);
			await settle(p.session);
			const compactSettled = compact !== "not run" && compact !== "timed out";
			expect({ switched, compactSettled, again: await liveAgain(p, p.b) }).toEqual({
				switched: "ran: true",
				compactSettled: true,
				again: LIVE_AGAIN,
			});
		},
		30_000,
	);

	it("a switch released while the compaction its session_switch hook started holds: the session hears the agent again on B once the compaction released, and a later compaction keeps its own", async () => {
		using tempDir = TempDir.createSync("@omp-nested-pause-l3-");
		const p = await start(tempDir);
		const g = held();
		const { switched, reached, compacted } = await switchLeavingCompaction(p, g);
		g.open();
		const compact = await compacted();
		await settle(p.session);
		const again = await liveAgain(p, p.b);
		// A later compaction alone, on B: its keep is its own, and it journals what it kept once, in B.
		hooks.beforeCompact = () => p.emit("E5");
		const compacting = outcomeOf(p.session.compact());
		p.emit("E5s");
		const compact2 = await bounded(compacting);
		await settle(p.session);
		const later = {
			live: { E5s: p.seen.has("E5s"), E5: p.seen.has("E5") },
			a: await countsIn(p.a, ["E5s", "E5"]),
			b: await countsIn(p.b, ["E5s", "E5"]),
		};
		p.emit("E10");
		await settle(p.session);
		expect({
			switched,
			reached,
			compact,
			again,
			compact2,
			later,
			liveAfterLater: p.seen.has("E10"),
			e10InB: (await countsIn(p.b, ["E10"])).E10,
		}).toEqual({
			switched: "ran: true",
			reached: "reached",
			compact: "failed: Compaction cancelled",
			again: LIVE_AGAIN,
			compact2: "failed: Compaction cancelled",
			later: { live: { E5s: false, E5: false }, a: { E5s: 0, E5: 0 }, b: { E5s: 1, E5: 1 } },
			liveAfterLater: true,
			e10InB: 1,
		});
	}, 40_000);

	// ---- A compaction committed on the session a switch or a reload goes to. The live context holds what the
	// journal holds: the compacted context, also where the `session_switch` hook committed it, which the switch
	// installs once the hook returned instead of the context it built before the hook. ----

	it.each([
		{ when: "after a switch to B", target: "b", inHook: false },
		{ when: "by the session_switch hook of a switch to B", target: "b", inHook: true },
		{ when: "by the session_switch hook of a reload of A", target: "a", inHook: true },
	] as const)(
		"the live context holds the compaction committed $when, as a rebuild of the journal does",
		async ({ target, inHook }) => {
			using tempDir = TempDir.createSync("@omp-nested-pause-committed-");
			const p = await start(tempDir);
			if (target === "b") await growB(p);
			const file = p[target];
			hooks.commitCompact = true;
			let compact = "not run";
			const compactTarget = async (): Promise<void> => {
				compact = await bounded(outcomeOf(p.session.compact().then(result => result.summary)));
			};
			if (inHook) hooks.onSwitch = compactTarget;
			const switched = await bounded(outcomeOf(p.session.switchSession(file)));
			if (!inHook) await compactTarget();
			await settle(p.session);
			const journal = p.session.sessionManager.buildSessionContext().messages.map(message => message.role);
			expect({
				switched,
				compact,
				on: p.session.sessionManager.getSessionFile(),
				journalCompacted: journal[0] === "compactionSummary",
				live: p.session.agent.state.messages.map(message => message.role),
			}).toEqual({
				switched: "ran: true",
				compact: `ran: ${COMMITTED_SUMMARY}`,
				on: file,
				journalCompacted: true,
				live: journal,
			});
		},
		30_000,
	);
});
