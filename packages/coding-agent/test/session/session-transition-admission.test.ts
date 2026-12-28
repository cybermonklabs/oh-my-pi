/**
 * One session transition owns its session from the moment it runs until its commit or rollback, with its cleanup,
 * has settled. A transition of the same session requested from inside it — from a hook, from a step of its own, from
 * its rollback — is refused at once with `SessionTransitionReentryError`, awaited or not: it never runs beside its
 * owner on the one session manager, and never waits behind an owner that waits for it. Each schedule below replays
 * one that let two transitions share one session before (an outer switch to B, a nested switch to C), and is paired
 * with the same two transitions run one after the other.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
// The SDK first, as the session runtime loads it: the thread services import it back.
import "@oh-my-pi/pi-coding-agent/sdk";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import {
	A_WHOLE,
	B_TEXT,
	bindingView,
	bounded,
	C_TEXT,
	gate,
	type JournalRecords,
	journalRecords,
	outcomeOf,
	settledNow,
	whole,
	writeJournal,
} from "../helpers/transition-journals";

/** The id of the entry of the user turn that says `text`, in the journal the session's manager runs. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

describe("one transition owns a session until its commit or rollback settles", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-transition-admission-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/**
	 * The main agent's real session running journal A, built as `omp --resume` builds one, with `extensions` loaded;
	 * journal B (B's turn, recorded in `bCwd`) and journal C (C's turn, recorded in `cCwd`, `cInterrupted`: its turn
	 * was cut off by the process's exit) in other roots. `live.session` is set once the session exists.
	 */
	async function runA(
		tempDir: TempDir,
		options?: { bCwd?: string; cCwd?: string; cInterrupted?: boolean; extensions?: ExtensionFactory[] },
	) {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const bCwd = options?.bCwd ?? tempDir.path();
		fs.mkdirSync(bCwd, { recursive: true });
		const b = await writeJournal(tempDir.join("b"), bCwd, [B_TEXT]);
		const cCwd = options?.cCwd ?? tempDir.path();
		fs.mkdirSync(cCwd, { recursive: true });
		const c = await writeJournal(tempDir.join("c"), cCwd, [C_TEXT], { interrupted: options?.cInterrupted });
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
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
			extensions: options?.extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return { a, b, c, session, peer: tempDir.join("peer.jsonl") };
	}

	/**
	 * An extension whose first `session_switch` hook runs `nested` on the session in `live`; later switches' hooks
	 * do nothing.
	 */
	function onFirstSwitch(
		live: { session?: AgentSession },
		nested: (session: AgentSession) => Promise<void>,
	): ExtensionFactory {
		let ran = false;
		return pi => {
			pi.on("session_switch", async () => {
				if (ran || !live.session) return;
				ran = true;
				await nested(live.session);
			});
		};
	}

	/** Fail the next memory reset for a new transcript with `failure`, after `before` ran in it. */
	function failNextReset(failure: string, before?: () => Promise<void>): void {
		const reset = SessionMemory.prototype.resetContextForNewTranscript;
		let failed = false;
		spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
			async function (this: SessionMemory): Promise<void> {
				if (failed) return reset.call(this);
				failed = true;
				await before?.();
				throw new Error(failure);
			},
		);
	}

	/** Everything a reader, the session and the journals say once the transitions settled. */
	async function settledState(session: AgentSession, peer: string, journals: Record<string, string>) {
		// What the session wrote reaches its journal on disk first.
		await session.sessionManager.flush();
		const records: Record<string, JournalRecords> = {};
		for (const [name, file] of Object.entries(journals)) records[name] = await journalRecords(file);
		return {
			manager: session.sessionManager.getSessionFile(),
			view: await bindingView(peer),
			model: session.model?.id,
			transitioning: session.isSessionTransitioning,
			journals: records,
		};
	}

	const B_JOURNAL = { marks: [B_TEXT], modelChanges: [], aborts: 0 };
	const C_JOURNAL = { marks: [C_TEXT], modelChanges: [], aborts: 0 };

	describe("a transition requested from inside the outer switch to B is refused at once", () => {
		it("a switch to C a session_switch hook awaits: the outer switch commits B whole", async () => {
			using tempDir = TempDir.createSync("@omp-admission-awaited-");
			const live: { session?: AgentSession } = {};
			const nested: string[] = [];
			const extension = onFirstSwitch(live, async session => {
				nested.push(
					await bounded(outcomeOf(session.switchSession(path.join(tempDir.path(), "c", "main.jsonl"))), 3_000),
				);
			});
			const { b, c, session, peer } = await runA(tempDir, { extensions: [extension] });
			live.session = session;
			const model = session.model?.id;
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({ outer, nested, ...(await settledState(session, peer, { b, c })) }).toEqual({
				outer: "ran: true",
				nested: ["refused"],
				manager: b,
				view: whole(b, [B_TEXT]),
				model,
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to C a session_switch hook starts and does not await: refused before the hook returns", async () => {
			using tempDir = TempDir.createSync("@omp-admission-unawaited-");
			const live: { session?: AgentSession } = {};
			let nested: Promise<string> | undefined;
			let whenHookReturned: string | undefined;
			const extension = onFirstSwitch(live, async session => {
				nested = outcomeOf(session.switchSession(path.join(tempDir.path(), "c", "main.jsonl")));
				whenHookReturned = await settledNow(nested);
			});
			const { b, c, session, peer } = await runA(tempDir, { extensions: [extension] });
			live.session = session;
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({ outer, whenHookReturned, nested: await bounded(nested ?? Promise.resolve("never started")) }).toEqual(
				{ outer: "ran: true", whenHookReturned: "refused", nested: "refused" },
			);
			expect(await settledState(session, peer, { b, c })).toMatchObject({
				manager: b,
				view: whole(b, [B_TEXT]),
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it.each([
			["a switch to C the session_switch hook awaits, then the outer memory reset fails", "hook"],
			["the outer memory reset awaits a switch to C, then fails", "reset"],
		] as const)("%s: A stays whole", async (_shape, where) => {
			using tempDir = TempDir.createSync("@omp-admission-rollback-");
			const live: { session?: AgentSession } = {};
			const nested: string[] = [];
			const c = path.join(tempDir.path(), "c", "main.jsonl");
			const startC = async (session: AgentSession) => {
				nested.push(await bounded(outcomeOf(session.switchSession(c)), 3_000));
			};
			const extension = onFirstSwitch(live, async session => {
				if (where === "hook") await startC(session);
			});
			const { a, b, session, peer } = await runA(tempDir, { extensions: [extension] });
			live.session = session;
			const model = session.model?.id;
			failNextReset("injected failure in the outer switch", async () => {
				if (where === "reset") await startC(session);
			});
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({ outer, nested, ...(await settledState(session, peer, { b, c })) }).toEqual({
				outer: "failed: injected failure in the outer switch",
				nested: ["refused"],
				manager: a,
				view: whole(a, A_WHOLE),
				model,
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to C the hook awaits, whose directory the host would refuse: refused before it asks", async () => {
			using tempDir = TempDir.createSync("@omp-admission-cwd-");
			const live: { session?: AgentSession } = {};
			const nested: string[] = [];
			let asked = false;
			const extension = onFirstSwitch(live, async session => {
				const switching = session.switchSession(path.join(tempDir.path(), "c", "main.jsonl"), {
					onCwdChange: async () => {
						asked = true;
						return false;
					},
				});
				nested.push(await bounded(outcomeOf(switching), 3_000));
			});
			const { b, c, session, peer } = await runA(tempDir, { cCwd: tempDir.join("c-cwd"), extensions: [extension] });
			live.session = session;
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({ outer, nested, asked, ...(await settledState(session, peer, { b, c })) }).toMatchObject({
				outer: "ran: true",
				nested: ["refused"],
				asked: false,
				manager: b,
				view: whole(b, [B_TEXT]),
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to C the hook starts before B commits, which would fail late in its memory reset: B commits whole", async () => {
			using tempDir = TempDir.createSync("@omp-admission-late-");
			const live: { session?: AgentSession } = {};
			let nested: Promise<string> | undefined;
			let resets = 0;
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
				async function (this: SessionMemory): Promise<void> {
					resets++;
					// Only C's reset fails: a C that ran would commit, then roll back over B.
					if (live.session?.sessionManager.getSessionFile()?.includes(`${path.sep}c${path.sep}`)) {
						throw new Error("injected failure in C");
					}
					return reset.call(this);
				},
			);
			const extension = onFirstSwitch(live, async session => {
				nested = outcomeOf(session.switchSession(path.join(tempDir.path(), "c", "main.jsonl")));
			});
			const { b, c, session, peer } = await runA(tempDir, { extensions: [extension] });
			live.session = session;
			const model = session.model?.id;
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({
				outer,
				nested: await bounded(nested ?? Promise.resolve("never started")),
				resets,
				...(await settledState(session, peer, { b, c })),
			}).toEqual({
				outer: "ran: true",
				nested: "refused",
				resets: 1,
				manager: b,
				view: whole(b, [B_TEXT]),
				model,
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to C the hook starts and leaves on its directory confirmation, C holding an interrupted turn, while B takes another model: B's records stay B's", async () => {
			using tempDir = TempDir.createSync("@omp-admission-interrupted-");
			const live: { session?: AgentSession } = {};
			let nested: Promise<string> | undefined;
			const confirmation = gate();
			let asked = false;
			const extension = onFirstSwitch(live, async session => {
				nested = outcomeOf(
					session.switchSession(path.join(tempDir.path(), "c", "main.jsonl"), {
						onCwdChange: async () => {
							asked = true;
							await confirmation.pass();
							return false;
						},
					}),
				);
			});
			const { b, c, session, peer } = await runA(tempDir, {
				cCwd: tempDir.join("c-cwd"),
				cInterrupted: true,
				extensions: [extension],
			});
			live.session = session;
			const other = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			if (!other || other.id === session.model?.id) throw new Error("Expected another anthropic model");
			try {
				const outer = await bounded(outcomeOf(session.switchSession(b, { model: other })));
				expect({
					outer,
					nested: await bounded(nested ?? Promise.resolve("never started")),
					asked,
					...(await settledState(session, peer, { b, c })),
				}).toEqual({
					outer: "ran: true",
					nested: "refused",
					asked: false,
					manager: b,
					view: whole(b, [B_TEXT]),
					model: other.id,
					transitioning: false,
					journals: {
						b: { marks: [B_TEXT], modelChanges: [`anthropic/${other.id}`], aborts: 0 },
						c: { marks: [C_TEXT], modelChanges: [], aborts: 0 },
					},
				});
			} finally {
				confirmation.open();
			}
		});

		it.each([
			["switchSession", (session: AgentSession, c: string) => session.switchSession(c)],
			["newSession", (session: AgentSession) => session.newSession()],
			["branch", (session: AgentSession) => session.branch(entryOf(session, B_TEXT))],
			["fork", (session: AgentSession) => session.fork()],
			["fork at an entry", (session: AgentSession) => session.fork(entryOf(session, B_TEXT))],
			["navigateTree", (session: AgentSession) => session.navigateTree(entryOf(session, B_TEXT))],
			["resetSessionContext", (session: AgentSession) => session.resetSessionContext()],
			[
				"branchFromBtw",
				(session: AgentSession) =>
					session.branchFromBtw(
						"MARK_BTW_QUESTION",
						{ ...createAssistantMessage("MARK_BTW_ANSWER"), model: "claude-opus-5-5" },
						session.sessionManager.getLeafId() ?? "",
						session.sessionManager.getSessionId(),
					),
			],
		] as const)("%s from a session_switch hook", async (_kind, transition) => {
			using tempDir = TempDir.createSync("@omp-admission-each-");
			const live: { session?: AgentSession } = {};
			const nested: string[] = [];
			const extension = onFirstSwitch(live, async session => {
				nested.push(
					await bounded(outcomeOf(transition(session, path.join(tempDir.path(), "c", "main.jsonl"))), 3_000),
				);
			});
			const { b, c, session, peer } = await runA(tempDir, { extensions: [extension] });
			live.session = session;
			const outer = await bounded(outcomeOf(session.switchSession(b)));
			expect({ outer, nested, ...(await settledState(session, peer, { b, c })) }).toMatchObject({
				outer: "ran: true",
				nested: ["refused"],
				manager: b,
				view: whole(b, [B_TEXT]),
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});
	});

	it("a new session the hook chains on the outer switch's return runs once that switch settled, queued as any other", async () => {
		using tempDir = TempDir.createSync("@omp-admission-after-");
		const live: { session?: AgentSession } = {};
		const outerReturned = Promise.withResolvers<void>();
		let later: Promise<string> | undefined;
		const extension = onFirstSwitch(live, async session => {
			// Requested in the hook's context, but only once the switch that ran the hook has settled.
			later = outerReturned.promise.then(() => outcomeOf(session.newSession()));
		});
		const { b, session } = await runA(tempDir, { extensions: [extension] });
		live.session = session;
		expect(await bounded(outcomeOf(session.switchSession(b)))).toBe("ran: true");
		outerReturned.resolve();
		expect(await bounded(later ?? Promise.resolve("never started"))).toBe("ran: true");
		expect(session.sessionManager.getSessionFile()).not.toBe(b);
		expect(session.isSessionTransitioning).toBe(false);
	});

	it("a failed switch owns the session through its rollback: a call from the rollback is refused, one from outside waits for it", async () => {
		using tempDir = TempDir.createSync("@omp-admission-rollback-owner-");
		const { a, b, session, peer } = await runA(tempDir, { bCwd: tempDir.join("b-cwd") });
		const inRollback = gate();
		let calls = 0;
		let inside: Promise<string> | undefined;
		failNextReset("injected failure after the switch moved");
		const switching = outcomeOf(
			session.switchSession(b, {
				// Asked first to move to B's directory, then by the rollback to move back.
				onCwdChange: async () => {
					if (++calls === 1) return true;
					inside = outcomeOf(session.newSession());
					await inRollback.pass();
					return true;
				},
			}),
		);
		await inRollback.reached;
		const outside = outcomeOf(session.newSession());
		const whileRollingBack = {
			inside: await settledNow(inside ?? Promise.resolve("never started")),
			outside: await settledNow(outside),
			transitioning: session.isSessionTransitioning,
			manager: session.sessionManager.getSessionFile(),
		};
		inRollback.open();
		expect({
			whileRollingBack,
			switching: await bounded(switching),
			outside: await bounded(outside),
		}).toEqual({
			whileRollingBack: { inside: "refused", outside: "pending", transitioning: true, manager: a },
			switching: "failed: injected failure after the switch moved",
			outside: "ran: true",
		});
		const created = session.sessionManager.getSessionFile();
		expect(created === a || created === b).toBe(false);
		expect(await bindingView(peer)).toEqual(whole(created, []));
	});

	describe("the same two transitions one after the other", () => {
		it("a switch to B, then a switch to C: C whole", async () => {
			using tempDir = TempDir.createSync("@omp-sequential-commit-");
			const { b, c, session, peer } = await runA(tempDir);
			const model = session.model?.id;
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			expect(await outcomeOf(session.switchSession(c))).toBe("ran: true");
			expect(await settledState(session, peer, { b, c })).toEqual({
				manager: c,
				view: whole(c, [C_TEXT]),
				model,
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to B that fails in its memory reset, then a switch to C: C whole", async () => {
			using tempDir = TempDir.createSync("@omp-sequential-fail-");
			const { b, c, session, peer } = await runA(tempDir);
			failNextReset("injected failure in the switch to B");
			expect(await outcomeOf(session.switchSession(b))).toBe("failed: injected failure in the switch to B");
			expect(await outcomeOf(session.switchSession(c))).toBe("ran: true");
			expect(await settledState(session, peer, { b, c })).toMatchObject({
				manager: c,
				view: whole(c, [C_TEXT]),
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to B, then a switch to C whose directory the host refuses: B whole", async () => {
			using tempDir = TempDir.createSync("@omp-sequential-cwd-");
			const { b, c, session, peer } = await runA(tempDir, { cCwd: tempDir.join("c-cwd") });
			let asked = 0;
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			const refused = session.switchSession(c, {
				onCwdChange: async () => {
					asked++;
					return false;
				},
			});
			expect({ refused: await outcomeOf(refused), asked }).toEqual({ refused: "ran: false", asked: 1 });
			expect(await settledState(session, peer, { b, c })).toMatchObject({
				manager: b,
				view: whole(b, [B_TEXT]),
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it("a switch to B, then a switch to C that fails in its memory reset: B whole", async () => {
			using tempDir = TempDir.createSync("@omp-sequential-late-");
			const { b, c, session, peer } = await runA(tempDir);
			const model = session.model?.id;
			expect(await outcomeOf(session.switchSession(b))).toBe("ran: true");
			failNextReset("injected failure in C");
			expect(await outcomeOf(session.switchSession(c))).toBe("failed: injected failure in C");
			expect(await settledState(session, peer, { b, c })).toEqual({
				manager: b,
				view: whole(b, [B_TEXT]),
				model,
				transitioning: false,
				journals: { b: B_JOURNAL, c: C_JOURNAL },
			});
		});

		it.each([
			["accepts", true],
			["refuses", false],
		] as const)(
			"a switch to B on another model, then a switch to interrupted C whose directory the host %s",
			async (_answer, accept) => {
				using tempDir = TempDir.createSync("@omp-sequential-interrupted-");
				const { b, c, session, peer } = await runA(tempDir, { cCwd: tempDir.join("c-cwd"), cInterrupted: true });
				const other = modelRegistry.find("anthropic", "claude-sonnet-4-5");
				if (!other || other.id === session.model?.id) throw new Error("Expected another anthropic model");
				expect(await outcomeOf(session.switchSession(b, { model: other }))).toBe("ran: true");
				expect(await outcomeOf(session.switchSession(c, { onCwdChange: async () => accept }))).toBe(
					`ran: ${accept}`,
				);
				expect(await settledState(session, peer, { b, c })).toEqual({
					manager: accept ? c : b,
					view: accept ? whole(c, [C_TEXT]) : whole(b, [B_TEXT]),
					model: other.id,
					transitioning: false,
					journals: {
						b: { marks: [B_TEXT], modelChanges: [`anthropic/${other.id}`], aborts: 0 },
						// C's cut-off turn is closed in C's own journal, only by a switch into C that commits.
						c: { marks: [C_TEXT], modelChanges: [], aborts: accept ? 1 : 0 },
					},
				});
			},
		);
	});

	/** A session of its own on a new journal in `tempDir`'s `<name>-sessions`, as the SDK builds one. */
	async function openOther(tempDir: TempDir, name: string): Promise<AgentSession> {
		const sessionManager = SessionManager.create(
			tempDir.path(),
			tempDir.join(`${name}-sessions`),
			new FileSessionStorage(),
		);
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated(),
			disableExtensionDiscovery: true,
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

	it("leaves a transition of another session alone, and still refuses the reentry through it", async () => {
		using tempDir = TempDir.createSync("@omp-admission-other-");
		const { b, session } = await runA(tempDir);
		const other = await openOther(tempDir, "other");
		const throughOther: string[] = [];
		let otherOutcome: string | undefined;
		session.setSessionSwitchReconciler(async () => {
			if (otherOutcome) return;
			other.setSessionSwitchReconciler(async () => {
				throughOther.push(await bounded(outcomeOf(session.newSession()), 3_000));
			});
			otherOutcome = await bounded(outcomeOf(other.newSession()), 5_000);
		});
		expect(await bounded(outcomeOf(session.switchSession(b)))).toBe("ran: true");
		expect({ otherOutcome, throughOther, manager: session.sessionManager.getSessionFile() }).toEqual({
			otherOutcome: "ran: true",
			throughOther: ["refused"],
			manager: b,
		});
	});

	describe("a transition never waits for another session's: a request or a wait from one for a busy session is refused", () => {
		/**
		 * Sessions named in `names`, each switching to a journal of its own from an ordinary caller. Once every one of
		 * those switches runs its reconciler, the reconciler of `names[i]` asks for a new session of `names[i + 1]`
		 * (the last asks the first when `cycle`), in that order, and waits for it within a bound. What each switch
		 * and each request settled with.
		 */
		async function chain(tempDir: TempDir, names: readonly string[], cycle: boolean) {
			const sessions = new Map<string, AgentSession>();
			for (const name of names) sessions.set(name, await openOther(tempDir, name));
			const running = names.map(() => Promise.withResolvers<void>());
			const asked = names.map(() => Promise.withResolvers<void>());
			const requests: Record<string, string> = {};
			names.forEach((name, index) => {
				let armed = true;
				const next = names[index + 1] ?? (cycle ? names[0] : undefined);
				sessions.get(name)?.setSessionSwitchReconciler(async () => {
					if (!armed) return;
					armed = false;
					running[index]!.resolve();
					await Promise.all(running.map(each => each.promise));
					if (index > 0) await asked[index - 1]!.promise;
					if (!next) return asked[index]!.resolve();
					const asking = outcomeOf(sessions.get(next)!.newSession());
					asked[index]!.resolve();
					requests[name] = await bounded(asking, 3_000);
				});
			});
			const switches = await Promise.all(
				names.map(async name => {
					const target = await writeJournal(tempDir.join(`${name}-target`), tempDir.path(), [B_TEXT]);
					return bounded(outcomeOf(sessions.get(name)!.switchSession(target)));
				}),
			);
			const transitioning = [...sessions.values()].map(session => session.isSessionTransitioning);
			return { switches, requests, transitioning };
		}

		it("two that would wait for each other: refused at the first busy target, and both finish", async () => {
			using tempDir = TempDir.createSync("@omp-admission-cycle-two-");
			expect(await chain(tempDir, ["x", "y"], true)).toEqual({
				switches: ["ran: true", "ran: true"],
				// Each asks for the other while the other's switch runs.
				requests: { x: "refused", y: "refused" },
				transitioning: [false, false],
			});
		});

		it("three that would wait in a ring: refused at the first busy target, and all finish", async () => {
			using tempDir = TempDir.createSync("@omp-admission-cycle-three-");
			expect(await chain(tempDir, ["x", "y", "z"], true)).toEqual({
				switches: ["ran: true", "ran: true", "ran: true"],
				requests: { x: "refused", y: "refused", z: "refused" },
				transitioning: [false, false, false],
			});
		});

		it("a chain with no ring is refused at its busy targets too, and all finish", async () => {
			using tempDir = TempDir.createSync("@omp-admission-chain-");
			expect(await chain(tempDir, ["x", "y", "z"], false)).toEqual({
				switches: ["ran: true", "ran: true", "ran: true"],
				requests: { x: "refused", y: "refused" },
				transitioning: [false, false, false],
			});
		});

		it("a request from a transition to an idle session runs at once", async () => {
			using tempDir = TempDir.createSync("@omp-admission-idle-");
			const x = await openOther(tempDir, "x");
			const y = await openOther(tempDir, "y");
			let request: string | undefined;
			x.setSessionSwitchReconciler(async () => {
				if (request) return;
				request = await bounded(outcomeOf(y.newSession()), 3_000);
			});
			const target = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
			expect(await bounded(outcomeOf(x.switchSession(target)))).toBe("ran: true");
			expect(request).toBe("ran: true");
		});

		/** Y's switch, held on its directory question until `held` opens; it then refuses the move. */
		async function holdY(tempDir: TempDir, y: AgentSession, held: ReturnType<typeof gate>) {
			const yCwd = tempDir.join("y-cwd");
			fs.mkdirSync(yCwd, { recursive: true });
			const yTarget = await writeJournal(tempDir.join("y-target"), yCwd, [C_TEXT]);
			const ySwitch = outcomeOf(
				y.switchSession(yTarget, {
					onCwdChange: async () => {
						await held.pass();
						return false;
					},
				}),
			);
			await held.reached;
			// In an object: an async function's result that is a promise would be awaited with it.
			return { ySwitch };
		}

		it.each([
			["a request", (y: AgentSession) => y.newSession()],
			["an explicit wait", (y: AgentSession) => y.waitForSessionTransition()],
		] as const)(
			"%s from a transition for a session busy with an unrelated transition is refused at once; one from outside queues",
			async (_kind, ask) => {
				using tempDir = TempDir.createSync("@omp-admission-busy-");
				const x = await openOther(tempDir, "x");
				const y = await openOther(tempDir, "y");
				const held = gate();
				const { ySwitch } = await holdY(tempDir, y, held);
				let fromX: string | undefined;
				x.setSessionSwitchReconciler(async () => {
					if (fromX) return;
					fromX = await settledNow(outcomeOf(ask(y)));
				});
				const xTarget = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
				const xRun = await bounded(outcomeOf(x.switchSession(xTarget)));
				// From outside any transition, the same request queues behind Y's switch.
				const outside = outcomeOf(ask(y));
				const outsideWhileHeld = await settledNow(outside);
				held.open();
				expect({
					x: xRun,
					fromX,
					outsideWhileHeld,
					y: await bounded(ySwitch),
					outside: (await bounded(outside)).replace(/^ran: .*/, "ran"),
				}).toEqual({
					x: "ran: true",
					fromX: "refused",
					outsideWhileHeld: "pending",
					y: "ran: false",
					outside: "ran",
				});
			},
		);

		it("an explicit wait for a busy session cannot close a loop: X waits for Y, Y asks for X", async () => {
			using tempDir = TempDir.createSync("@omp-admission-explicit-wait-");
			const x = await openOther(tempDir, "x");
			const y = await openOther(tempDir, "y");
			const yRunning = Promise.withResolvers<void>();
			const xWaiting = Promise.withResolvers<void>();
			let xWait: string | undefined;
			let yRequest: string | undefined;
			x.setSessionSwitchReconciler(async () => {
				if (xWait) return;
				const waiting = outcomeOf(y.waitForSessionTransition());
				xWaiting.resolve();
				xWait = await bounded(waiting, 1_500);
			});
			y.setSessionSwitchReconciler(async () => {
				if (yRequest) return;
				yRunning.resolve();
				await xWaiting.promise;
				yRequest = await bounded(outcomeOf(x.newSession()), 4_000);
			});
			const xTarget = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
			const yTarget = await writeJournal(tempDir.join("y-target"), tempDir.path(), [C_TEXT]);
			const yRun = outcomeOf(y.switchSession(yTarget));
			await yRunning.promise;
			const xRun = outcomeOf(x.switchSession(xTarget));
			expect([await bounded(xRun), await bounded(yRun), xWait, yRequest]).toEqual([
				"ran: true",
				"ran: true",
				"refused",
				"refused",
			]);
		});

		it.each([
			["awaited", true],
			["left running", false],
		] as const)(
			"a request X starts on busy Y and %s is refused at once, and so is Y's back to busy X",
			async (_kind, shouldAwait) => {
				using tempDir = TempDir.createSync("@omp-admission-detached-");
				const x = await openOther(tempDir, "x");
				const y = await openOther(tempDir, "y");
				const yRunning = Promise.withResolvers<void>();
				const xAsked = Promise.withResolvers<void>();
				const yAsked = Promise.withResolvers<void>();
				let xRequest: Promise<string> | undefined;
				let yResult: string | undefined;
				x.setSessionSwitchReconciler(async () => {
					if (xRequest) return;
					xRequest = outcomeOf(y.newSession());
					xAsked.resolve();
					if (shouldAwait) await bounded(xRequest, 3_000);
					else await yAsked.promise;
				});
				y.setSessionSwitchReconciler(async () => {
					if (yResult) return;
					yRunning.resolve();
					await xAsked.promise;
					const request = outcomeOf(x.newSession());
					yAsked.resolve();
					yResult = await bounded(request, 3_000);
				});
				const xTarget = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
				const yTarget = await writeJournal(tempDir.join("y-target"), tempDir.path(), [C_TEXT]);
				const yRun = outcomeOf(y.switchSession(yTarget));
				await yRunning.promise;
				expect({
					x: await bounded(outcomeOf(x.switchSession(xTarget))),
					y: await bounded(yRun),
					xRequest: await bounded(xRequest ?? Promise.resolve("never asked")),
					yResult,
				}).toEqual({ x: "ran: true", y: "ran: true", xRequest: "refused", yResult: "refused" });
			},
		);

		it("a request made in a transition's context after it settled queues on a busy session as any other", async () => {
			using tempDir = TempDir.createSync("@omp-admission-settled-context-");
			const x = await openOther(tempDir, "x");
			const y = await openOther(tempDir, "y");
			const held = gate();
			const { ySwitch } = await holdY(tempDir, y, held);
			const xSettled = Promise.withResolvers<void>();
			let later: Promise<string> | undefined;
			x.setSessionSwitchReconciler(async () => {
				if (later) return;
				// Started in X's reconciler, made only once X's switch settled.
				later = xSettled.promise.then(() => outcomeOf(y.newSession()));
			});
			const xTarget = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
			expect(await bounded(outcomeOf(x.switchSession(xTarget)))).toBe("ran: true");
			xSettled.resolve();
			await new Promise<void>(resolve => setImmediate(resolve));
			const whileYHeld = await settledNow(later ?? Promise.resolve("never asked"));
			held.open();
			expect({
				whileYHeld,
				y: await bounded(ySwitch),
				later: await bounded(later ?? Promise.resolve("never asked")),
			}).toEqual({ whileYHeld: "pending", y: "ran: false", later: "ran: true" });
		});
	});

	it("logs a refused transition no caller waits for, and the process goes on", async () => {
		using tempDir = TempDir.createSync("@omp-admission-unawaited-log-");
		const live: { session?: AgentSession } = {};
		const warn = spyOn(logger, "warn");
		const extension = onFirstSwitch(live, async session => {
			// Started and dropped: nothing handles its refusal.
			void session.newSession();
		});
		const { b, session } = await runA(tempDir, { extensions: [extension] });
		live.session = session;
		expect(await bounded(outcomeOf(session.switchSession(b)))).toBe("ran: true");
		// The refusal reaches the process-wide handler after the microtasks of this turn.
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(warn.mock.calls.some(([message]) => message === "Session transition refused")).toBe(true);
	});

	describe("settlement is awaited only through admission", () => {
		it.each([
			{ barrier: false, awaited: true, deferred: false, expected: "ran: false" },
			{ barrier: true, awaited: true, deferred: false, expected: "refused" },
			{ barrier: true, awaited: false, deferred: false, expected: "refused" },
			{ barrier: true, awaited: false, deferred: true, expected: "ran: true" },
		])(
			"a session_switch hook's send behind a context replacement (barrier=$barrier, awaited=$awaited, deferred=$deferred)",
			async options => {
				using tempDir = TempDir.createSync("@omp-admission-hook-send-");
				const live: { session?: AgentSession } = {};
				let inHook: string | undefined;
				let sending: Promise<string> | undefined;
				const replaced = Promise.withResolvers<void>();
				const replacement = SessionMaintenance.prototype.waitForContextReplacement;
				let parked = false;
				const extension = onFirstSwitch(live, async session => {
					// A compaction finishing while the hook runs: the send waits for it, then for the transition.
					const barrier = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(
						function (this: SessionMaintenance) {
							if (!options.barrier || parked) return replacement.call(this);
							parked = true;
							queueMicrotask(() => replaced.resolve());
							return replaced.promise;
						},
					);
					try {
						const send = () =>
							outcomeOf(
								session.sendCustomMessage(
									{ customType: "admission-hook-send", content: "maintenance completed", display: true },
									{ deliverAs: "aside", triggerTurn: false },
								),
							);
						if (options.deferred) {
							// Deferred on purpose: sent once the switch settled, from no transition's context.
							const deferred = Promise.withResolvers<string>();
							session.onSessionTransitionsSettled(() => {
								void send().then(deferred.resolve);
							});
							sending = deferred.promise;
							replaced.resolve();
						} else {
							sending = send();
						}
						if (options.barrier) await replaced.promise;
						if (options.awaited) inHook = await bounded(sending, 700);
					} finally {
						barrier.mockRestore();
					}
				});
				const { b, session } = await runA(tempDir, { extensions: [extension] });
				live.session = session;
				const outer = await bounded(outcomeOf(session.switchSession(b)));
				expect({
					outer,
					parked,
					inHook,
					after: await bounded(sending ?? Promise.resolve("did not send")),
				}).toEqual({
					outer: "ran: true",
					// A deferred send runs after the hook, past the replacement it would have met.
					parked: options.barrier && !options.deferred,
					inHook: options.awaited ? options.expected : undefined,
					after: options.expected,
				});
			},
		);

		it("waits from inside a transition: the same or a busy session refused, an idle one at once; from outside, after the transition; a callback, after it without blocking", async () => {
			using tempDir = TempDir.createSync("@omp-admission-wait-matrix-");
			const x = await openOther(tempDir, "x");
			const idle = await openOther(tempDir, "idle");
			const busy = await openOther(tempDir, "busy");
			const held = gate();
			const busyCwd = tempDir.join("busy-cwd");
			fs.mkdirSync(busyCwd, { recursive: true });
			const busyTarget = await writeJournal(tempDir.join("busy-target"), busyCwd, [C_TEXT]);
			const busySwitch = outcomeOf(
				busy.switchSession(busyTarget, {
					onCwdChange: async () => {
						await held.pass();
						return false;
					},
				}),
			);
			await held.reached;
			const inside: Record<string, string> = {};
			let callbackReturned: unknown = "not called";
			let firedInside = false;
			let fired = false;
			let armed = true;
			x.setSessionSwitchReconciler(async () => {
				if (!armed) return;
				armed = false;
				inside.same = await bounded(outcomeOf(x.waitForSessionTransition()), 1_000);
				inside.busy = await bounded(outcomeOf(busy.waitForSessionTransition()), 1_000);
				inside.idle = await bounded(outcomeOf(idle.waitForSessionTransition()), 1_000);
				callbackReturned = x.onSessionTransitionsSettled(() => {
					fired = true;
				});
				await new Promise<void>(resolve => setImmediate(resolve));
				firedInside = fired;
			});
			const xTarget = await writeJournal(tempDir.join("x-target"), tempDir.path(), [B_TEXT]);
			const xSwitch = outcomeOf(x.switchSession(xTarget));
			// From outside any transition, the wait for busy X lasts until X settles.
			const outside = outcomeOf(x.waitForSessionTransition());
			expect(await settledNow(outside)).toBe("pending");
			expect(await bounded(xSwitch)).toBe("ran: true");
			held.open();
			expect({
				inside,
				callbackReturned,
				firedInside,
				outside: await bounded(outside),
				busy: await bounded(busySwitch),
				firedAfter: fired,
				hasUncheckedWait: "whenSessionTransitionsSettle" in x,
			}).toEqual({
				inside: { same: "refused", busy: "refused", idle: "ran: undefined" },
				callbackReturned: undefined,
				firedInside: false,
				outside: "ran: undefined",
				busy: "ran: false",
				firedAfter: true,
				hasUncheckedWait: false,
			});
		});

		it("an RPC settle watcher asked from inside a transition re-checks after it settles, with no refused wait", async () => {
			using tempDir = TempDir.createSync("@omp-admission-rpc-settle-");
			const { b, session } = await runA(tempDir);
			const warn = spyOn(logger, "warn");
			const frames: string[] = [];
			const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame.type));
			let insideAnswer: boolean | undefined;
			session.setSessionSwitchReconciler(async () => {
				if (insideAnswer !== undefined) return;
				insideAnswer = watcher.isSettled();
			});
			expect(await bounded(outcomeOf(session.switchSession(b)))).toBe("ran: true");
			const settled = Promise.withResolvers<string>();
			const poll = setInterval(() => {
				if (frames.length > 0) settled.resolve("settled");
			}, 10);
			try {
				expect(await bounded(settled.promise, 5_000)).toBe("settled");
			} finally {
				clearInterval(poll);
			}
			expect({
				insideAnswer,
				frames,
				refusals: warn.mock.calls.filter(([message]) => /refused|settle wait failed/.test(String(message))).length,
			}).toEqual({ insideAnswer: false, frames: ["session_settled"], refusals: 0 });
		});

		it.each([
			["a dropped refusal is logged and the process goes on", "dropped", { exitCode: 0, alive: true }],
			["an unrelated dropped rejection still ends the process", "unrelated", { exitCode: 1, alive: false }],
		] as const)(
			"in a process of its own, %s",
			async (_case, mode, expected) => {
				using tempDir = TempDir.createSync("@omp-admission-dropped-process-");
				const child = Bun.spawn(
					["bun", path.join(import.meta.dir, "../fixtures/dropped-refusal-process.ts"), mode],
					{
						cwd: path.join(import.meta.dir, "../.."),
						env: { ...process.env, HOME: tempDir.path(), PI_CODING_AGENT_DIR: tempDir.join("agent") },
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				// A process the fatal path left hanging counts as ended: it never reports itself alive.
				const killer = setTimeout(() => child.kill(), 20_000);
				const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
				clearTimeout(killer);
				expect({ exitCode: exitCode === 0 ? 0 : 1, alive: stdout.includes("ALIVE") }).toEqual(expected);
			},
			60_000,
		);

		it.each([
			["a dropped refusal is logged and the worker goes on", "dropped", true],
			["an unrelated dropped rejection still ends the worker", "unrelated", false],
		] as const)("in a worker thread with the subagent worker's handler, %s", async (_case, mode, alive) => {
			// From a host process of its own: the test runner takes a worker's unhandled rejections itself.
			const child = Bun.spawn(
				["bun", path.join(import.meta.dir, "../fixtures/dropped-refusal-worker-host.ts"), mode],
				{ cwd: path.join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
			);
			const killer = setTimeout(() => child.kill(), 30_000);
			const [, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
			clearTimeout(killer);
			expect(stdout.trim()).toBe(alive ? "ALIVE" : "ENDED");
		});
	});
});
