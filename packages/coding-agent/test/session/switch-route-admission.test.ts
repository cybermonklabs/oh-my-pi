/**
 * A switch into a session read from its newest compaction on, and a model selection after it, read the history before
 * the cut for the route they serve and the context they compare it with, as those stand when they publish: the last
 * check and the publish are one step, so a cooldown that lands at any point makes another route serve only once its
 * history was read. A selection compares with the context installed when it publishes. Selections record in the order
 * they publish, and a switch yields to a selection made while it adopts its model. The target's recorded cooldowns hold
 * its routes from the moment the switch holds its transcript and reach the registry every session shares only at the
 * commit. A run's route hook reads the history its fit checks need. A switch that rolls back, and a rebuild of the
 * context while a switch adopts its model, leave no stale record of which model the installed context was read for.
 * The newest compaction is OpenAI-native: gpt-5.4 replays it, claude-sonnet-4-5 reads the older one, before the cut.
 */
import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { assertModelCallAllowed, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	generateEveryKindSession,
	OPENAI_NATIVE_COMPACTION,
	registerFoldedCards,
	REOPEN_IDS,
	user,
} from "./resume-tail-fixture";

const GPT = bundledModel("openai", "gpt-5.4");
const CLAUDE = bundledModel("anthropic", "claude-sonnet-4-5");
/** Stands on claude-sonnet-4-5's compaction boundary, not gpt-5.4's. */
const OPUS = bundledModel("anthropic", "claude-opus-4-5");
const gpt = "openai/gpt-5.4";
const claude = "anthropic/claude-sonnet-4-5";
const opus = "anthropic/claude-opus-4-5";
/** In the older compaction's summary: in claude-sonnet-4-5's context of the target, not in gpt-5.4's. */
const OLDER_SUMMARY = "summary one";
/** In the generated target's last turn: its context is installed. */
const TARGET_LAST_TURN = "the last request";
/** The one message of a plain target. */
const PLAIN_TEXT = "plain switch target";
/** SessionHistoryNotLoadedError's message. */
const HISTORY_NOT_LOADED = "do not retain the required history";

/**
 * The serving model, and whether the context installed in the agent holds the older compaction's summary. The agent's
 * own list: while a transition holds the conversation, `session.messages` gives the one published before it.
 */
function servingState(live: AgentSession): { model: string | undefined; olderSummary: boolean } {
	return { model: live.model?.id, olderSummary: JSON.stringify(live.agent.state.messages).includes(OLDER_SUMMARY) };
}

/** Whether the agent holds the generated target's context. */
function holdsTarget(live: AgentSession): boolean {
	return JSON.stringify(live.agent.state.messages).includes(TARGET_LAST_TURN);
}

function bundledModel(provider: "openai" | "anthropic", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/**
 * File storage that counts the target's reads of the history before the cut, and can fail them: a failing read
 * rejects once `holdFailure` settles.
 */
class PrefixStorage extends FileSessionStorage {
	attempts = 0;
	failPrefix = false;
	target?: string;

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		if (file === this.target && fromByte === 0 && view === "stored" && maxBytes !== undefined) {
			this.attempts++;
			if (this.failPrefix) {
				const failure = new Error("the target's older history is unavailable");
				return {
					[Symbol.asyncIterator]: () => ({
						next: async () => {
							throw failure;
						},
					}),
				};
			}
		}
		return view === "stored" ? super.readChunks(file, fromByte, view, maxBytes) : super.readChunks(file, fromByte);
	}
}

interface Row {
	/** The selector the target names last. */
	saved: string;
	/** A route the target records as cooling. */
	cooled?: string;
	/** The target's first read of the history before the cut fails. */
	prefixFailure?: true;
	/** gpt-5.4 falls back to claude-sonnet-4-5 while it cools. */
	chain?: true;
	/** The model of the session the switch leaves: claude-sonnet-4-5 when unset. */
	departing?: Model;
	/** The target is a plain session of one message ({@link PLAIN_TEXT}), with no compaction. */
	plain?: true;
	/** Side requests (side turns, summaries) reach a test transport that records each model here and fails. */
	sideSends?: string[];
}

interface Case {
	file: string;
	departingFile: string;
	live: AgentSession;
	storage: PrefixStorage;
	registry: ModelRegistry;
	until: number;
}

/** A departing session on `row.departing` and a target that names `row.saved`: generated, or plain. */
async function withSwitch(dir: TempDir, row: Row, run: (data: Case) => Promise<void>): Promise<void> {
	registerFoldedCards();
	const undo = deterministic();
	const auth = await AuthStorage.create(":memory:");
	let live: AgentSession | undefined;
	try {
		auth.keys.setRuntime("openai", "openai-test-key");
		auth.keys.setRuntime("anthropic", "anthropic-test-key");
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const file = row.plain
			? await plainTarget(dir, row.saved)
			: (await generateEveryKindSession(dir.path(), { newest: "unreplayable" })).file;
		const until = Date.now() + 60_000;
		const writer = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		writer.appendModelChange(row.saved);
		if (row.cooled)
			writer.appendCustomEntry("model-cooldown", { route: row.cooled, untilMs: until, cause: "fixture" });
		await writer.close();
		undo();
		const storage = new PrefixStorage();
		storage.target = file;
		storage.failPrefix = row.prefixFailure === true;
		const departing = row.departing ?? CLAUDE;
		const sideSends = row.sideSends;
		const reset = deterministic(REOPEN_IDS);
		try {
			const manager = SessionManager.create(dir.path(), dir.join("start"), storage, { suppressBreadcrumb: true });
			manager.appendModelChange(`${departing.provider}/${departing.id}`);
			manager.appendMessage(user("the session the switch leaves"));
			await manager.ensureOnDisk();
			const departingFile = manager.getSessionFile()!;
			live = new AgentSession({
				agent: new Agent({ initialState: { model: departing, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					// A prompt below fails its one request (no network) and stops there.
					"retry.enabled": false,
					// The clock stands still under the fixture, so no cooldown ends: a request whose every
					// route cools is refused at once, not held for the cooldown's end.
					"retry.maxDelayMs": 1,
					"retry.modelFallback": row.chain === true,
					"retry.fallbackChains": row.chain ? { [gpt]: [claude] } : {},
				}),
				modelRegistry: registry,
				sideStreamFn: sideSends
					? async model => {
							sideSends.push(`${model.provider}/${model.id}`);
							throw new Error("a side request reached the test transport");
						}
					: undefined,
			});
			await run({ file, departingFile, live, storage, registry, until });
		} finally {
			await live?.dispose();
			reset();
		}
	} finally {
		undo();
		auth.close();
		registerFoldedCards();
	}
}

/** A plain session of one message ({@link PLAIN_TEXT}) that names `saved`, under `dir`'s `additional` directory. */
async function plainTarget(dir: TempDir, saved: string): Promise<string> {
	const manager = SessionManager.create(dir.path(), dir.join("additional"), new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	manager.appendModelChange(saved);
	manager.appendMessage(user(PLAIN_TEXT));
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	await manager.close();
	return file;
}

/** The selector `file` names last once flushed, read from a fresh manager as a resume reads it. */
async function savedModel(file: string, dir: TempDir, live: AgentSession): Promise<string | undefined> {
	await live.sessionManager.flush();
	const disk = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		return await disk.withHistory(() => disk.getSessionModels().default);
	} finally {
		await disk.close();
	}
}

/** A point a test holds work at: `pause` waits there until `release`, and `entered` settles once it is reached. */
function gate(): { entered: Promise<void>; pause: () => Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const go = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		pause: () => {
			entered.resolve();
			return go.promise;
		},
		release: () => go.resolve(),
	};
}

/** Settles once `work` reached the gate `entered` belongs to; rejects when `work` settles first. */
function reached(entered: Promise<void>, work: Promise<unknown>, point: string): Promise<void> {
	return Promise.race([
		entered,
		work.then(() => {
			throw new Error(`The work settled before it reached ${point}`);
		}),
	]);
}

/**
 * Cools gpt-5.4 in the registry from a microtask queued at the `at`-th read of its cooldown by a pick of the likely
 * route once `armed()` turns true: the cooldown lands at the next await after that read, wherever it falls. Counts
 * those reads.
 */
function coolGptAtRead(
	registry: ModelRegistry,
	until: number,
	at: number,
	armed: () => boolean = () => true,
): { cooled: () => boolean; reads: () => number; restore: () => void } {
	const suppression = registry.selectorSuppression.bind(registry);
	let reads = 0;
	const spy = spyOn(registry, "selectorSuppression").mockImplementation((selector, records) => {
		if (armed() && selector.startsWith(gpt) && new Error().stack?.includes("likelyRoute") && ++reads === at) {
			queueMicrotask(() => registry.suppressSelector(gpt, until, "a sibling's cooldown"));
		}
		return suppression(selector, records);
	});
	return { cooled: () => reads >= at, reads: () => reads, restore: () => spy.mockRestore() };
}

// If this regresses, a cooldown the target records reaches the registry before the switch commits, or does not hold
// the target's own routes until then; or a cooling route serves the switch with a context nobody read its history for.
for (const timing of ["healthy", "cooling before the switch", "cooling in the target's record"] as const) {
	it(`serves the route that serves when it publishes, with its context: gpt-5.4 ${timing}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-route-");
		expect([GPT, CLAUDE].map(model => canReplayRemoteCompaction(OPENAI_NATIVE_COMPACTION, model))).toEqual([
			true,
			false,
		]);
		const recorded = timing === "cooling in the target's record";
		await withSwitch(
			dir,
			{ saved: gpt, chain: true, cooled: recorded ? gpt : undefined },
			async ({ file, live, registry, until }) => {
				if (timing === "cooling before the switch") registry.suppressSelector(gpt, until, "a sibling's cooldown");
				const before = { ...SessionManager.transcriptLoads };
				const switched = await live.switchSession(file).catch((error: unknown) => String(error));
				// Cooling when the selection publishes (in the registry, or in the target's own record, which holds its
				// routes before the commit shares it), gpt-5.4 is served by claude-sonnet-4-5, whose context reads the
				// history.
				const servesClaude = timing !== "healthy";
				expect({
					switched,
					model: live.model?.id,
					partial: SessionManager.transcriptLoads.partial - before.partial,
					history: SessionManager.transcriptLoads.history - before.history,
					olderSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY),
					gptCooling: registry.selectorSuppressedUntil(gpt) !== undefined,
				}).toEqual({
					switched: true,
					model: servesClaude ? CLAUDE.id : GPT.id,
					partial: 1,
					history: servesClaude ? 1 : 0,
					olderSummary: servesClaude,
					gptCooling: servesClaude,
				});
			},
		);
	}, 180_000);
}

/** What a cooldown that lands at one point of a selection left: the selection's outcome and what it serves. */
interface Landing {
	at: number;
	outcome: string;
	cooled: boolean;
	/** The served route's context is its own: the older summary exactly when claude-sonnet-4-5 serves. */
	consistent: boolean;
}

function landing(at: number, outcome: string, cooled: boolean, live: AgentSession): Landing {
	const { model, olderSummary } = servingState(live);
	const consistent = (model === CLAUDE.id && olderSummary) || (model === GPT.id && !olderSummary);
	return { at, outcome, cooled, consistent };
}

/** The landings expected at reads 1 through `reads`: each selection succeeds, on a route served with its context. */
function cleanLandings(reads: number, outcome: string): Landing[] {
	return Array.from({ length: reads }, (_, index) => ({ at: index + 1, outcome, cooled: true, consistent: true }));
}

/**
 * Switches into the generated target, which names gpt-5.4 with claude-sonnet-4-5 as its fallback, with gpt-5.4's
 * cooldown queued at the `at`-th read of its cooldown by a pick of the likely route: the landing, and the number of
 * such reads.
 */
async function adoptWithCooldownAt(at: number): Promise<{ landing: Landing; reads: number }> {
	using dir = TempDir.createSync("@switch-route-admission-landing-");
	let result: { landing: Landing; reads: number } | undefined;
	await withSwitch(dir, { saved: gpt, chain: true }, async ({ file, live, registry, until }) => {
		const during = coolGptAtRead(registry, until, at);
		try {
			const outcome = await live.switchSession(file).then(String, (error: unknown) => String(error));
			result = { landing: landing(at, outcome, during.cooled(), live), reads: during.reads() };
		} finally {
			during.restore();
		}
	});
	if (!result) throw new Error("The switch did not run");
	return result;
}

/**
 * Selects gpt-5.4, with claude-sonnet-4-5 as its fallback, on the generated target the session switched into without
 * its older history, with gpt-5.4's cooldown queued at the `at`-th read of its cooldown by a pick of the likely route
 * from the selection on: the landing, and the number of such reads.
 */
async function selectWithCooldownAt(at: number): Promise<{ landing: Landing; reads: number }> {
	using dir = TempDir.createSync("@switch-route-admission-select-landing-");
	let result: { landing: Landing; reads: number } | undefined;
	await withSwitch(dir, { saved: gpt, chain: true, departing: GPT }, async ({ file, live, registry, until }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		const during = coolGptAtRead(registry, until, at);
		try {
			const outcome = await live.setModel(GPT).then(
				answer => JSON.stringify(answer),
				(error: unknown) => String(error),
			);
			result = { landing: landing(at, outcome, during.cooled(), live), reads: during.reads() };
		} finally {
			during.restore();
		}
	});
	if (!result) throw new Error("The selection did not run");
	return result;
}

// If this regresses, a cooldown that lands after the last history check of a switch's model adoption (wherever that
// check falls) makes the adoption serve a route whose history nobody read: the switch of a valid session throws
// SessionHistoryNotLoadedError. Every read of gpt-5.4's cooldown by a pick of the likely route is a point it can land.
it("serves each route a switch's adoption publishes with its context, wherever gpt-5.4's cooldown lands", async () => {
	const control = await adoptWithCooldownAt(Number.POSITIVE_INFINITY);
	expect({ outcome: control.landing.outcome, consistent: control.landing.consistent }).toEqual({
		outcome: "true",
		consistent: true,
	});
	expect(control.reads).toBeGreaterThan(0);
	const landings: Landing[] = [];
	for (let at = 1; at <= control.reads; at++) landings.push((await adoptWithCooldownAt(at)).landing);
	expect(landings).toEqual(cleanLandings(control.reads, "true"));
}, 600_000);

// If this regresses, a cooldown that lands after the last history check of a model selection makes it serve a route
// whose history nobody read: the selection throws SessionHistoryNotLoadedError.
it("serves each route a selection publishes with its context, wherever gpt-5.4's cooldown lands", async () => {
	const control = await selectWithCooldownAt(Number.POSITIVE_INFINITY);
	const switched = JSON.stringify({ switched: true });
	expect({ outcome: control.landing.outcome, consistent: control.landing.consistent }).toEqual({
		outcome: switched,
		consistent: true,
	});
	expect(control.reads).toBeGreaterThan(0);
	const landings: Landing[] = [];
	for (let at = 1; at <= control.reads; at++) landings.push((await selectWithCooldownAt(at)).landing);
	expect(landings).toEqual(cleanLandings(control.reads, switched));
}, 600_000);

// If this regresses, a selection compares the route it serves with the model that served when it started, not with
// the context installed when it publishes: another selection that published while it awaited leaves its context.
it("rebuilds for the route it serves when another selection installed a context while it awaited", async () => {
	using dir = TempDir.createSync("@switch-route-admission-overlap-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live, registry }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		expect(JSON.stringify(live.messages)).not.toContain(OLDER_SUMMARY);
		// The first selection waits on its model's metadata, before it reads or writes anything.
		const held = gate();
		const refresh = registry.refreshSelectedModelMetadata.bind(registry);
		let first = true;
		const pause = spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			const answer = await refresh(model);
			if (first) {
				first = false;
				await held.pause();
			}
			return answer;
		});
		const firstChoice = live.setModel(GPT);
		try {
			await reached(held.entered, firstChoice, "the first selection's metadata read");
			expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
			expect(servingState(live)).toEqual({ model: CLAUDE.id, olderSummary: true });
			held.release();
			expect(await firstChoice).toEqual({ switched: true });
			expect(servingState(live)).toEqual({ model: GPT.id, olderSummary: false });
		} finally {
			held.release();
			await firstChoice.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);

// If this regresses, a selection that publishes while a switch adopts its model compares its route with the route that
// served before the switch, not with the context the switch installed; or the switch then publishes the model it read
// from the target over that later choice, which the target's transcript records.
it("yields to a selection made while a switch adopts its model, compared with the context installed then", async () => {
	using dir = TempDir.createSync("@switch-route-admission-installed-");
	await withSwitch(dir, { saved: gpt, chain: true }, async ({ file, live, registry, until }) => {
		// gpt-5.4 cools, so its fallback serves the adoption, which reads the history first: it waits there.
		registry.suppressSelector(gpt, until, "a sibling's cooldown");
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		const held = gate();
		let paused = false;
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			const adoption = !paused && holdsTarget(live);
			const answer = await withHistory(read);
			if (adoption) {
				paused = true;
				await held.pause();
			}
			return answer;
		});
		const switching = live.switchSession(file);
		try {
			await reached(held.entered, switching, "the adoption's history read");
			// The switch installed gpt-5.4's context and awaits its check: claude-opus-4-5 is chosen meanwhile.
			expect(servingState(live)).toEqual({ model: CLAUDE.id, olderSummary: false });
			expect(await live.setModel(OPUS)).toEqual({ switched: true });
			expect(servingState(live)).toEqual({ model: OPUS.id, olderSummary: true });
			held.release();
			expect(await switching).toBe(true);
			expect({ ...servingState(live), requested: live.requestedModel?.id }).toEqual({
				model: OPUS.id,
				olderSummary: true,
				requested: OPUS.id,
			});
			expect(await savedModel(file, dir, live)).toBe(opus);
		} finally {
			held.release();
			await switching.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);

// If this regresses, a switch publishes the model it read from the target after selections made in the target while
// it built the target's context, whose transcript records the last of them: the session serves one model and its
// transcript names another.
it("keeps the model selected in the target while the switch built its context", async () => {
	using dir = TempDir.createSync("@switch-route-admission-built-");
	await withSwitch(dir, { saved: gpt }, async ({ file, live }) => {
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		const held = gate();
		let paused = false;
		// The read that builds the target's context gives a context: the switch waits once it has it.
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			const answer = await withHistory(read);
			if (!paused && answer !== null && typeof answer === "object" && "messages" in answer) {
				paused = true;
				await held.pause();
			}
			return answer;
		});
		const switching = live.switchSession(file);
		try {
			await reached(held.entered, switching, "the build of the target's context");
			expect(live.sessionManager.getSessionFile()).toBe(file);
			expect(await live.setModel(OPUS)).toEqual({ switched: true });
			expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
			held.release();
			expect(await switching).toBe(true);
			expect({ ...servingState(live), requested: live.requestedModel?.id }).toEqual({
				model: CLAUDE.id,
				olderSummary: true,
				requested: CLAUDE.id,
			});
			expect(await savedModel(file, dir, live)).toBe(claude);
		} finally {
			held.release();
			await switching.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);

// If this regresses, an older selection that still awaits after it published writes its model to the transcript the
// session moved to, after a later selection there: the session serves one model and its transcript names another.
for (const point of ["after publication", "after persistence"] as const) {
	it(`an older selection paused ${point} does not rewrite the saved model of the session switched to`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-journal-order-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
			expect(await live.switchSession(file)).toBe(true);
			const target = await plainTarget(dir, opus);
			const held = gate();
			let armed = true;
			const hold = async () => {
				if (!armed) return;
				armed = false;
				await held.pause();
			};
			const archive = SessionMaintenance.prototype.renderArchiveForModel;
			const sync = SessionTools.prototype.syncAfterModelChange;
			const intercept =
				point === "after publication"
					? spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(async function (
							this: SessionMaintenance,
							...args
						) {
							await archive.apply(this, args);
							await hold();
						})
					: spyOn(SessionTools.prototype, "syncAfterModelChange").mockImplementation(async function (
							this: SessionTools,
							...args
						) {
							await sync.apply(this, args);
							await hold();
						});
			const older = live.setModel(GPT);
			try {
				await reached(held.entered, older, point);
				expect(await live.switchSession(target)).toBe(true);
				expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
				expect(await savedModel(target, dir, live)).toBe(claude);
				held.release();
				expect(await older).toEqual({ switched: true });
				expect(live.requestedModel?.id).toBe(CLAUDE.id);
				expect(await savedModel(target, dir, live)).toBe(claude);
			} finally {
				held.release();
				await older.catch(() => {});
				intercept.mockRestore();
			}
		});
	}, 180_000);
}

// If this regresses, a side request the switch's reconciliation makes reaches a route the target records as cooling,
// because the target's records hold its routes only once the switch shares them at the commit. The session's send
// guard, which every request the session makes passes (a compaction's, an extension's, not only a routed one's),
// holds the route too.
it("holds a side request during the switch's reconciliation off a route the target records as cooling", async () => {
	using dir = TempDir.createSync("@switch-route-admission-side-");
	const sideSends: string[] = [];
	await withSwitch(
		dir,
		{ plain: true, saved: gpt, cooled: gpt, sideSends },
		async ({ file, live, registry, until }) => {
			let during:
				| { model: string | undefined; target: boolean; shared: boolean; outcome: string; guarded: string }
				| undefined;
			live.setSessionSwitchReconciler(async () => {
				const model = live.model?.id;
				const target = live.sessionManager.getSessionFile() === file;
				const shared = registry.selectorSuppressedUntil(gpt) !== undefined;
				let guarded = "sent";
				try {
					runInModelCallScope(live.agent.modelCallScope, () => assertModelCallAllowed(GPT));
				} catch (error) {
					guarded = String(error);
				}
				const outcome = await live
					.runEphemeralTurn({ promptText: "a side turn during the reconciliation", tools: false })
					.then(
						() => "resolved",
						(error: unknown) => String(error),
					);
				during = { model, target, shared, outcome, guarded };
			});
			expect(await live.switchSession(file)).toBe(true);
			live.setSessionSwitchReconciler(null);
			expect({
				model: during?.model,
				target: during?.target,
				shared: during?.shared,
				held: during?.outcome.includes("cooling"),
				guarded: during?.guarded.includes("cooling"),
				sideSends,
				sharedAtCommit: registry.selectorSuppressedUntil(gpt),
			}).toEqual({
				model: GPT.id,
				target: true,
				shared: false,
				held: true,
				guarded: true,
				sideSends: [],
				sharedAtCommit: until,
			});
		},
	);
}, 180_000);

// If this regresses, the first prompt after gpt-5.4 cools cannot leave it for its fallback: the run's route hook checks
// whether claude-sonnet-4-5 fits the context, which reads the history before the cut, and the prompt stops on
// SessionHistoryNotLoadedError with no request sent.
it("the first prompt's route hook reads the history its fit check of the fallback needs", async () => {
	using dir = TempDir.createSync("@switch-route-admission-fit-");
	await withSwitch(dir, { saved: gpt, chain: true }, async ({ file, live, storage, registry, until }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(live.model?.id).toBe(GPT.id);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		registry.suppressSelector(gpt, until, "a sibling's cooldown");
		const sends: string[] = [];
		live.agent.streamFn = async model => {
			sends.push(`${model.provider}/${model.id}`);
			throw new Error("a provider request reached the test transport");
		};
		const outcome = await live.prompt("send on the fallback route").then(
			() => "resolved",
			(error: unknown) => String(error),
		);
		await live.waitForIdle();
		expect({
			historyNotLoaded: `${outcome} ${String(live.agent.state.error ?? "")}`.includes(HISTORY_NOT_LOADED),
			sends,
			prefixReads: storage.attempts,
		}).toEqual({ historyNotLoaded: false, sends: [claude], prefixReads: 1 });
	});
}, 180_000);

/** The routes the agent is pointed at from here, in order. */
function servedRoutes(live: AgentSession): { ids: string[]; restore: () => void } {
	const setModel = live.agent.setModel.bind(live.agent);
	const ids: string[] = [];
	const spy = spyOn(live.agent, "setModel").mockImplementation(model => {
		ids.push(model.id);
		return setModel(model);
	});
	return { ids, restore: () => spy.mockRestore() };
}

// If this regresses, a cooldown that lands while the prompt's check of a selection left for the next run awaits makes
// the prompt serve a route whose history nobody read, and the prompt throws SessionHistoryNotLoadedError.
it("serves a pending selection on the route that serves when the prompt publishes it", async () => {
	using dir = TempDir.createSync("@switch-route-admission-pending-");
	await withSwitch(dir, { saved: gpt, chain: true, departing: GPT }, async ({ file, live, registry, until }) => {
		expect(await live.switchSession(file)).toBe(true);
		// Selected while a run is in flight: the run keeps its route, and the next prompt serves the selection.
		const state = live.agent.state as { isStreaming: boolean };
		state.isStreaming = true;
		try {
			expect(await live.setModel(GPT)).toEqual({ switched: true });
		} finally {
			state.isStreaming = false;
		}
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		let armed = true;
		const during = coolGptAtRead(registry, until, 1, () => armed);
		const served = servedRoutes(live);
		const offline = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
		let outcome: string;
		try {
			outcome = await live.prompt("the next request").then(
				() => "resolved",
				(error: unknown) => String(error),
			);
		} finally {
			armed = false;
			offline.mockRestore();
			served.restore();
			during.restore();
		}
		expect({
			cooled: during.cooled(),
			historyNotLoaded: outcome.includes(HISTORY_NOT_LOADED),
			served: served.ids.includes(CLAUDE.id),
			historyLoaded: live.sessionManager.isHistoryLoaded(),
		}).toEqual({ cooled: true, historyNotLoaded: false, served: true, historyLoaded: true });
	});
}, 180_000);

// If this regresses, a switch refused before it commits (its history read fails, or its model cannot be restored)
// leaves the target's cooldowns in the registry: the session it stays on is served by another route.
it.each([
	{
		name: "the target's history read fails",
		row: { saved: claude, cooled: claude, prefixFailure: true } as Row,
		error: "the target's older history is unavailable",
	},
	{
		name: "the target names a model it cannot restore",
		row: { saved: "removed-provider/nonexistent", cooled: claude, departing: GPT } as Row,
		error: "Could not restore model removed-provider/nonexistent",
	},
])(
	"leaves none of the target's cooldowns when $name",
	async ({ row, error }) => {
		using dir = TempDir.createSync("@switch-route-admission-refused-");
		await withSwitch(dir, row, async ({ file, departingFile, live, registry, storage }) => {
			expect(registry.selectorSuppressedUntil(claude)).toBeUndefined();
			await expect(live.switchSession(file)).rejects.toThrow(error);
			expect({
				file: live.sessionFile,
				claudeCooling: registry.selectorSuppressedUntil(claude) !== undefined,
				prefixReads: storage.attempts,
			}).toEqual({ file: departingFile, claudeCooling: false, prefixReads: row.prefixFailure ? 1 : 0 });
		});
	},
	180_000,
);

// If this regresses, a stored state that cannot give the target's models fails the switch instead of reading the
// history before the cut.
it("reads the history when the stored state cannot give the target's models", async () => {
	using dir = TempDir.createSync("@switch-route-admission-models-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
		const read = spyOn(live.sessionManager, "getSessionModels").mockImplementationOnce(() => {
			throw new SessionHistoryNotLoadedError("read core.model-context (the stored state cannot be folded)");
		});
		try {
			const before = { ...SessionManager.transcriptLoads };
			const switched = await live.switchSession(file).catch((error: unknown) => String(error));
			expect({
				switched,
				model: live.model?.id,
				history: SessionManager.transcriptLoads.history - before.history,
			}).toEqual({ switched: true, model: GPT.id, history: 1 });
		} finally {
			read.mockRestore();
		}
	});
}, 180_000);

// If this regresses, a switch that rolls back after it installed the target's context keeps the model that context was
// read for: the next selection compares its route with that model, not with the context the rollback restored, and
// serves gpt-5.4 with claude-sonnet-4-5's context.
it("a switch whose model adoption fails leaves the next selection comparing with the context it restored", async () => {
	using dir = TempDir.createSync("@switch-route-admission-rollback-");
	await withSwitch(dir, { saved: claude }, async ({ file, live, registry }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(servingState(live)).toEqual({ model: CLAUDE.id, olderSummary: true });
		const target = await plainTarget(dir, gpt);
		const suppression = registry.selectorSuppression.bind(registry);
		let failed = false;
		// The adoption's pick of the route fails once the switch installed the target's context.
		const failing = spyOn(registry, "selectorSuppression").mockImplementation((selector, records) => {
			if (
				!failed &&
				JSON.stringify(live.agent.state.messages).includes(PLAIN_TEXT) &&
				new Error().stack?.includes("likelyRoute")
			) {
				failed = true;
				throw new Error("the adoption's route pick failed");
			}
			return suppression(selector, records);
		});
		try {
			await expect(live.switchSession(target)).rejects.toThrow("the adoption's route pick failed");
		} finally {
			failing.mockRestore();
		}
		expect({ failed, file: live.sessionFile, ...servingState(live) }).toEqual({
			failed: true,
			file,
			model: CLAUDE.id,
			olderSummary: true,
		});
		expect(await live.setModel(GPT)).toEqual({ switched: true });
		expect(servingState(live)).toEqual({ model: GPT.id, olderSummary: false });
	});
}, 180_000);

// If this regresses, a rebuild of the context while a switch adopts its model (a compaction, a shake or an image drop
// builds it for the serving route) leaves the switch's record of the model its own context was read for: the adoption
// then compares its route with that model and serves gpt-5.4 with the rebuilt context of claude-opus-4-5.
it("a rebuild of the context while a switch adopts its model is compared as the serving route's", async () => {
	using dir = TempDir.createSync("@switch-route-admission-rebuild-");
	await withSwitch(dir, { saved: gpt, chain: true, departing: OPUS }, async ({ file, live, registry, until }) => {
		// gpt-5.4 cools, so the adoption reads the history for its fallback first: it waits there.
		registry.suppressSelector(gpt, until, "a sibling's cooldown");
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		const held = gate();
		let paused = false;
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			const adoption = !paused && holdsTarget(live);
			const answer = await withHistory(read);
			if (adoption) {
				paused = true;
				await held.pause();
			}
			return answer;
		});
		const switching = live.switchSession(file);
		try {
			await reached(held.entered, switching, "the adoption's history read");
			expect(servingState(live)).toEqual({ model: OPUS.id, olderSummary: false });
			// The maintenance rebuild's own step, for the route that serves: claude-opus-4-5. gpt-5.4's cooldown ends.
			live.replaceMessagesFromSessionContext(live.buildDisplaySessionContext().messages);
			expect(servingState(live)).toEqual({ model: OPUS.id, olderSummary: true });
			registry.clearSuppressedSelectors();
			held.release();
			expect(await switching).toBe(true);
			expect(servingState(live)).toEqual({ model: GPT.id, olderSummary: false });
		} finally {
			held.release();
			await switching.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);
