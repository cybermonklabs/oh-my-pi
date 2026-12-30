/**
 * A switch into a session read from its newest compaction on, and a model selection after it, read the history before
 * the cut for the route they serve and the context they compare it with, as those stand when they publish: the last
 * check and the publish are one step, so a cooldown that lands at any point makes another route serve only once its
 * history was read. A selection compares with the context installed when it publishes. Selections record in the order
 * they publish, and a switch yields to a selection made while it adopts its model. The target's recorded cooldowns hold
 * its routes from the moment the switch holds its transcript and reach the registry every session shares only at the
 * commit. A run's route hook reads the history its fit checks need. A switch that rolls back, and a rebuild of the
 * context while a switch adopts its model, leave no stale record of which model the installed context was read for.
 * Every selection is one commit: an older selection that resumes after a newer one writes no model, record, role
 * setting or effort over it, and a switch's own model and effort yield to a selection made while it runs, whose record
 * goes to the journal the session holds once the switch settles.
 * The newest compaction is OpenAI-native: gpt-5.4 replays it, claude-sonnet-4-5 reads the older one, before the cut.
 */
import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { assertModelCallAllowed, runInModelCallScope } from "@oh-my-pi/pi-ai/model-call-guard";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	generateEveryKindSession,
	OPENAI_NATIVE_COMPACTION,
	registerFoldedCards,
	REOPEN_IDS,
	user,
} from "./resume-tail-fixture";
import { mintCommitPointWriter } from "@oh-my-pi/pi-coding-agent/config/selection-settings";

/** Model roles and the default effort take a selection settings writer: the session commit point's (INFRA-3570). */
const selectionWriter = mintCommitPointWriter();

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
	/** The effort the target records last. */
	thinking?: Effort;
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
		if (row.thinking) writer.appendThinkingLevelChange(row.thinking, row.thinking);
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
	const spy = spyOn(registry, "selectorSuppression").mockImplementation((...args) => {
		if (armed() && args[0].startsWith(gpt) && new Error().stack?.includes("likelyRoute") && ++reads === at) {
			queueMicrotask(() => registry.suppressSelector(gpt, until, "a sibling's cooldown"));
		}
		return suppression(...args);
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
				// The route the agent serves the target with: readers are given the selection published before the
				// switch until it commits (design section 3, "A hold open").
				const model = live.agent.state.model?.id;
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

/** The routes the agent is pointed at from here, in order: by a model write, or by a route commit's install. */
function servedRoutes(live: AgentSession): { ids: string[]; restore: () => void } {
	const setModel = live.agent.setModel.bind(live.agent);
	const installPrepared = live.agent.installPrepared.bind(live.agent);
	const ids: string[] = [];
	const spy = spyOn(live.agent, "setModel").mockImplementation(model => {
		ids.push(model.id);
		return setModel(model);
	});
	const installSpy = spyOn(live.agent, "installPrepared").mockImplementation(prepared => {
		ids.push(prepared.resolved.id);
		return installPrepared(prepared);
	});
	return {
		ids,
		restore: () => {
			spy.mockRestore();
			installSpy.mockRestore();
		},
	};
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
		const failing = spyOn(registry, "selectorSuppression").mockImplementation((...args) => {
			if (
				!failed &&
				JSON.stringify(live.agent.state.messages).includes(PLAIN_TEXT) &&
				new Error().stack?.includes("likelyRoute")
			) {
				failed = true;
				throw new Error("the adoption's route pick failed");
			}
			return suppression(...args);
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
		// gpt-5.4 cools, so the adoption reads the history for its fallback, after gpt-5.4's own read (which needs none
		// before the cut): it waits once that read loaded the history.
		registry.suppressSelector(gpt, until, "a sibling's cooldown");
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		const held = gate();
		let paused = false;
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			const adoption = !paused && holdsTarget(live) && !manager.isHistoryLoaded();
			const answer = await withHistory(read);
			if (adoption && manager.isHistoryLoaded()) {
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

// The cooldown lands in a microtask queued at the Nth read of gpt-5.4's cooldown by a likely-route pick once counting
// starts (for the adoption, once the target's context is installed; for the selection, from its start), N = 1..6. A
// pass: the switch or selection succeeds, and the context in the agent is the serving route's (the older summary
// exactly when claude-sonnet-4-5 serves).
function coolGptAtNthRead(
	registry: ModelRegistry,
	until: number,
	counting: () => boolean,
	n: number,
): { cooled: () => boolean; restore: () => void } {
	const suppression = registry.selectorSuppression.bind(registry);
	let seen = 0;
	let cooled = false;
	const spy = spyOn(registry, "selectorSuppression").mockImplementation((...args) => {
		if (counting() && !cooled && args[0].startsWith(gpt) && new Error().stack?.includes("likelyRoute")) {
			seen++;
			if (seen === n) {
				cooled = true;
				queueMicrotask(() => registry.suppressSelector(gpt, until, "a sibling's cooldown"));
			}
		}
		return suppression(...args);
	});
	return { cooled: () => cooled, restore: () => spy.mockRestore() };
}

/** Whether the serving route is served with its own context: the older summary exactly when claude-sonnet-4-5 serves. */
function servedWithItsContext(live: AgentSession): boolean {
	const { model, olderSummary } = servingState(live);
	return (model === CLAUDE.id && olderSummary) || (model === GPT.id && !olderSummary);
}

// If this regresses, a cooldown that lands after the last history check of an adoption or a selection makes it serve a
// route whose history nobody read, or a route over another route's context.
for (const n of [1, 2, 3, 4, 5, 6] as const) {
	it(`a switch's adoption serves its route with its context: cooldown at the target's read ${n}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-nth-adopt-");
		await withSwitch(dir, { saved: gpt, chain: true }, async ({ file, live, registry, until }) => {
			const during = coolGptAtNthRead(registry, until, () => holdsTarget(live), n);
			try {
				const switched = await live.switchSession(file).catch((error: unknown) => String(error));
				expect({ switched, served: servedWithItsContext(live) }).toEqual({ switched: true, served: true });
			} finally {
				during.restore();
			}
		});
	}, 180_000);

	it(`a selection serves its route with its context: cooldown at its read ${n}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-nth-select-");
		await withSwitch(dir, { saved: gpt, chain: true, departing: GPT }, async ({ file, live, registry, until }) => {
			expect(await live.switchSession(file)).toBe(true);
			expect(live.sessionManager.isHistoryLoaded()).toBe(false);
			let counting = true;
			const during = coolGptAtNthRead(registry, until, () => counting, n);
			try {
				const outcome = await live.setModel(GPT).catch((error: unknown) => String(error));
				counting = false;
				expect({ outcome, served: servedWithItsContext(live) }).toEqual({
					outcome: { switched: true },
					served: true,
				});
			} finally {
				during.restore();
			}
		});
	}, 180_000);
}

/** Holds the first call of `SessionMaintenance#renderArchiveForModel` from now: a selection reaches it once published. */
function holdArchiveView(): { entered: Promise<void>; release: () => void; restore: () => void } {
	const render = SessionMaintenance.prototype.renderArchiveForModel;
	const point = gate();
	let armed = true;
	const spy = spyOn(SessionMaintenance.prototype, "renderArchiveForModel").mockImplementation(
		async function (this: SessionMaintenance, activeMessages, isCurrent) {
			if (armed) {
				armed = false;
				await point.pause();
			}
			return render.call(this, activeMessages, isCurrent);
		},
	);
	return { entered: point.entered, release: point.release, restore: () => spy.mockRestore() };
}

/**
 * What the session holds of its selection: the requested model, the model the target records last, the effort, and
 * whether the saved default role names claude-sonnet-4-5.
 */
async function selectionState(file: string, dir: TempDir, live: AgentSession) {
	return {
		live: live.requestedModel?.id,
		saved: await savedModel(file, dir, live),
		effort: live.configuredThinkingLevel(),
		claudeIsDefault: live.settings.getModelRole("default")?.startsWith(claude) === true,
	};
}

/** The newer selection of each row below: claude-sonnet-4-5 saved as the default, then `low` effort. */
async function selectNewer(live: AgentSession): Promise<void> {
	expect(await live.setModel(CLAUDE, "default", { persist: true })).toEqual({ switched: true });
	live.setThinkingLevel(Effort.Low);
}

const NEWER = { live: CLAUDE.id, saved: claude, effort: Effort.Low, claudeIsDefault: true };

/** Each source of a selection, paused once it published, and the older choice it makes. */
const PUBLISHED_SOURCES: Array<[string, (live: AgentSession) => Promise<unknown>]> = [
	["a person's saved choice", live => live.setModel(GPT, "default", { persist: true })],
	["the scoped cycle", live => live.cycleModel()],
	[
		"a role choice or plan approval",
		live =>
			live.applyRoleModel({ role: "plan", model: OPUS, thinkingLevel: Effort.High, explicitThinkingLevel: true }),
	],
	["a temporary choice (a plan transition, a prewalk)", live => live.setModelTemporary(OPUS, Effort.High)],
];

// If this regresses, an older selection writes its role setting, its effort or its record after a newer selection
// published: the selection's writes are not one step with its model.
for (const [source, older] of PUBLISHED_SOURCES) {
	it(`an older selection by ${source} that resumes after a newer one writes nothing over it`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-older-published-");
		await withSwitch(dir, { plain: true, saved: gpt }, async ({ file, live }) => {
			expect(await live.switchSession(file)).toBe(true);
			live.setScopedModels([{ model: GPT }, { model: OPUS, thinkingLevel: Effort.High }]);
			live.setThinkingLevel(Effort.Low);
			const hold = holdArchiveView();
			const selecting = older(live);
			try {
				await reached(hold.entered, selecting, "the older selection's view rebuild");
				await selectNewer(live);
				hold.release();
				await selecting;
				expect(await selectionState(file, dir, live)).toEqual(NEWER);
			} finally {
				hold.release();
				await selecting.catch(() => {});
				hold.restore();
			}
		});
	}, 45_000);
}

// If this regresses, a cycle decided from the model or roles current before a newer selection published still publishes
// when it resumes: it did not capture the revision with what it read.
for (const source of ["the available cycle", "the role cycle"] as const) {
	it(`an older selection by ${source}, paused before it publishes, yields to a newer one`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-older-unpublished-");
		await withSwitch(dir, { plain: true, saved: gpt }, async ({ file, live, registry }) => {
			expect(await live.switchSession(file)).toBe(true);
			live.setScopedModels([]);
			live.settings.setModelRole(selectionWriter, "plan", opus);
			live.setThinkingLevel(Effort.Low);
			const point = gate();
			let armed = true;
			const getApiKey = registry.getApiKey.bind(registry);
			const metadata = registry.refreshSelectedModelMetadata.bind(registry);
			const hold =
				source === "the available cycle"
					? spyOn(registry, "getApiKey").mockImplementation(async (...args) => {
							if (armed) {
								armed = false;
								await point.pause();
							}
							return getApiKey(...args);
						})
					: spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
							if (armed && model.id === OPUS.id) {
								armed = false;
								await point.pause();
							}
							return metadata(model);
						});
			const selecting =
				source === "the available cycle" ? live.cycleModel() : live.cycleRoleModels(["default", "plan"]);
			try {
				await reached(point.entered, selecting, "the cycle's await");
				await selectNewer(live);
				point.release();
				expect(await selecting).toBeUndefined();
				expect(await selectionState(file, dir, live)).toEqual(NEWER);
			} finally {
				point.release();
				await selecting.catch(() => {});
				hold.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a guarded selection (a preparation's undo) that turns stale while it reads metadata or history
// still publishes over the newer selection.
for (const stage of ["metadata", "history"] as const) {
	it(`a guarded selection that turns stale during its ${stage} read writes nothing`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-guarded-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live, registry }) => {
			expect(await live.switchSession(file)).toBe(true);
			expect(live.sessionManager.isHistoryLoaded()).toBe(false);
			let current = true;
			const point = gate();
			let armed = true;
			const metadata = registry.refreshSelectedModelMetadata.bind(registry);
			const manager = live.sessionManager;
			const withHistory = manager.withHistory.bind(manager);
			const hold =
				stage === "metadata"
					? spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
							const value = await metadata(model);
							if (armed) {
								armed = false;
								await point.pause();
							}
							return value;
						})
					: spyOn(manager, "withHistory").mockImplementation((async (read: () => unknown) => {
							const value = await withHistory(read);
							if (armed) {
								armed = false;
								await point.pause();
							}
							return value;
						}) as never);
			const older = live.setModel(CLAUDE, "default", { isCurrent: () => current });
			try {
				await reached(point.entered, older, `the ${stage} read`);
				current = false;
				expect(await live.setModel(OPUS)).toEqual({ switched: true });
				point.release();
				expect({
					outcome: await older,
					live: live.requestedModel?.id,
					saved: await savedModel(file, dir, live),
				}).toEqual({ outcome: { switched: false }, live: OPUS.id, saved: opus });
			} finally {
				point.release();
				await older.catch(() => {});
				hold.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a switch reads the revision after the await that read the target's selectors, so a selection that
// published while that read awaited counts as older, and the switch adopts the target's model over it.
it("a switch captures the selection revision in the same step as the target's selectors", async () => {
	using dir = TempDir.createSync("@switch-route-admission-revision-read-");
	await withSwitch(dir, { plain: true, saved: gpt }, async ({ file, live, registry }) => {
		const manager = live.sessionManager;
		const read = manager.getSessionModels.bind(manager);
		const refresh = registry.refreshSelectedModelMetadata.bind(registry);
		const metadata = Promise.withResolvers<Model>();
		const entered = Promise.withResolvers<void>();
		const holdMetadata = spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(model => {
			if (model.id !== CLAUDE.id) return refresh(model);
			entered.resolve();
			return metadata.promise;
		});
		let observed = false;
		const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
			const models = read();
			if (!observed && manager.getSessionFile() === file && models.default === gpt) {
				observed = true;
				metadata.resolve(CLAUDE);
			}
			return models;
		});
		const selecting = live.setModel(CLAUDE);
		try {
			await reached(entered.promise, selecting, "the selection's metadata read");
			expect(await live.switchSession(file)).toBe(true);
			expect(await selecting).toEqual({ switched: true });
			expect(observed).toBe(true);
			expect({ live: live.requestedModel?.id, saved: await savedModel(file, dir, live) }).toEqual({
				live: CLAUDE.id,
				saved: claude,
			});
		} finally {
			metadata.resolve(CLAUDE);
			await selecting.catch(() => {});
			targetRead.mockRestore();
			holdMetadata.mockRestore();
		}
	});
}, 45_000);

// If this regresses, the switch adopts its target's model over a selection that published after the switch began
// and before it read the target's selectors, while that selection's record lands in the target's journal after it.
it("a switch yields to a selection that publishes before it reads the target's selectors", async () => {
	using dir = TempDir.createSync("@switch-route-admission-before-read-");
	await withSwitch(dir, { plain: true, saved: gpt }, async ({ file, live }) => {
		const manager = live.sessionManager;
		const admit = manager.admitHistory.bind(manager);
		let selecting: Promise<unknown> | undefined;
		const hold = holdArchiveView();
		const admitTarget = spyOn(manager, "admitHistory").mockImplementation(async () => {
			await admit();
			if (!selecting && manager.getSessionFile() === file) {
				// Published once the switch holds the target and before it reads the target's selectors.
				const selection = live.setModel(OPUS);
				selecting = selection;
				await reached(hold.entered, selection, "the selection's view rebuild");
			}
		});
		try {
			expect(await live.switchSession(file)).toBe(true);
			expect(selecting).toBeDefined();
			hold.release();
			await selecting;
			expect({ live: live.requestedModel?.id, saved: await savedModel(file, dir, live) }).toEqual({
				live: OPUS.id,
				saved: opus,
			});
		} finally {
			hold.release();
			await selecting?.catch(() => {});
			hold.restore();
			admitTarget.mockRestore();
		}
	});
}, 45_000);

// If this regresses, the switch restores the effort its target records over an effort chosen while it ran.
it("a switch keeps an effort chosen while it runs over the effort its target records", async () => {
	using dir = TempDir.createSync("@switch-route-admission-switch-effort-");
	await withSwitch(dir, { plain: true, saved: gpt, thinking: Effort.High }, async ({ file, departingFile, live }) => {
		// The control: with no choice made while it runs, the switch restores the target's `high`.
		expect(await live.switchSession(file)).toBe(true);
		expect(live.configuredThinkingLevel()).toBe(Effort.High);
		expect(await live.switchSession(departingFile)).toBe(true);
		const manager = live.sessionManager;
		const read = manager.getSessionModels.bind(manager);
		let chosen = false;
		const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
			if (!chosen && manager.getSessionFile() === file) {
				chosen = true;
				live.setThinkingLevel(Effort.Low);
			}
			return read();
		});
		try {
			expect(await live.switchSession(file)).toBe(true);
			expect(chosen).toBe(true);
			expect({ live: live.requestedModel?.id, effort: live.configuredThinkingLevel() }).toEqual({
				live: GPT.id,
				effort: Effort.Low,
			});
		} finally {
			targetRead.mockRestore();
		}
	});
}, 45_000);

// If this regresses, a selection that publishes while a switch runs writes its record into the target's journal before
// the switch commits, so a switch that rolls back changes that journal; or the rollback drops the selection.
it("a selection made while a switch runs records into the journal the session stays on when the switch rolls back", async () => {
	using dir = TempDir.createSync("@switch-route-admission-window-");
	await withSwitch(dir, { plain: true, saved: "openai/no-such-model" }, async ({ file, departingFile, live }) => {
		const before = await Bun.file(file).text();
		// The control: the switch rolls back (the target's model cannot be restored) and leaves the target as it was.
		await expect(live.switchSession(file)).rejects.toThrow("Could not restore model");
		expect(await Bun.file(file).text()).toBe(before);
		expect(live.requestedModel?.id).toBe(CLAUDE.id);
		const manager = live.sessionManager;
		const read = manager.getSessionModels.bind(manager);
		const withHistory = manager.withHistory.bind(manager);
		let selectorsRead = false;
		let selecting: Promise<unknown> | undefined;
		const hold = holdArchiveView();
		const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
			if (manager.getSessionFile() === file) selectorsRead = true;
			return read();
		});
		const afterRead = spyOn(manager, "withHistory").mockImplementation((async (readHistory: () => unknown) => {
			const value = await withHistory(readHistory);
			if (selectorsRead && !selecting) {
				// Published while the switch holds the target: the selection reaches its view rebuild.
				const selection = live.setModel(OPUS);
				selecting = selection;
				await reached(hold.entered, selection, "the selection's view rebuild");
			}
			return value;
		}) as never);
		try {
			await expect(live.switchSession(file)).rejects.toThrow("Could not restore model");
			expect(selecting).toBeDefined();
			hold.release();
			await selecting;
			expect({
				target: (await Bun.file(file).text()) === before,
				live: live.requestedModel?.id,
				stayedOn: await savedModel(departingFile, dir, live),
			}).toEqual({ target: true, live: OPUS.id, stayedOn: opus });
		} finally {
			hold.release();
			await selecting?.catch(() => {});
			hold.restore();
			afterRead.mockRestore();
			targetRead.mockRestore();
		}
	});
}, 45_000);

// If this regresses, a rolled-back switch installs the departing route's context for a route a selection made while
// it ran keeps, or a committed one keeps the target's context for a route on another compaction.

for (const outcome of ["rollback", "commit"] as const) {
	it(`keeps the selected route and its history when a switch ${outcome}s`, async () => {
		using dir = TempDir.createSync("@switch-r3-kept-route-history-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
			expect(await live.switchSession(file)).toBe(true);
			expect(live.model?.id).toBe(GPT.id);
			expect(JSON.stringify(live.messages)).not.toContain(OLDER_SUMMARY);
			const target = await plainTarget(dir, gpt);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			let once = true;
			const memory = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
				async function (this: SessionMemory) {
					if (once) {
						once = false;
						entered.resolve();
						await release.promise;
						if (outcome === "rollback") throw new Error("the target memory could not be installed");
					}
					return reset.call(this);
				},
			);
			const switching = live.switchSession(target).catch(error => String(error));
			try {
				await Promise.race([
					entered.promise,
					switching.then(() => {
						throw new Error("unreached: target memory install");
					}),
				]);
				expect(live.sessionManager.getSessionFile()).toBe(target);
				expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
				release.resolve();
				const settled = await switching;
				const active = outcome === "rollback" ? file : target;
				const saved = await savedModel(active, dir, live);
				const expectedContext = JSON.stringify(live.buildDisplaySessionContext(CLAUDE).messages);
				const state = {
					settled,
					active: live.sessionFile === active,
					model: live.model?.id,
					saved,
					oldSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY),
					rebuiltOldSummary: expectedContext.includes(OLDER_SUMMARY),
				};
				expect(state).toEqual({
					settled: outcome === "rollback" ? "Error: the target memory could not be installed" : true,
					active: true,
					model: CLAUDE.id,
					saved: claude,
					oldSummary: outcome === "rollback",
					rebuiltOldSummary: outcome === "rollback",
				});
			} finally {
				release.resolve();
				await switching;
				memory.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a switch that rolls back leaves the context of a route that does not serve: the one it built for
// its target's route, or the departing route's while a selection made while it built that context serves another;
// or that selection's record does not reach the journal the session stays on.
for (const selection of [false, true]) {
	it(`a rolled-back switch leaves the context of the route that serves (selection during its rebuild=${selection})`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-rollback-rebuild-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
			expect(await live.switchSession(file)).toBe(true);
			const target = await plainTarget(dir, gpt);
			const manager = live.sessionManager;
			const withHistory = manager.withHistory.bind(manager);
			const built = gate();
			let armed = true;
			const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
				const result = await withHistory(read);
				if (
					armed &&
					typeof result === "object" &&
					result !== null &&
					"messages" in result &&
					JSON.stringify(result.messages).includes(PLAIN_TEXT)
				) {
					armed = false;
					await built.pause();
				}
				return result;
			});
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			const memory = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
				async function (this: SessionMemory) {
					if (manager.getSessionFile() === target) throw new Error("the target memory could not be installed");
					return reset.call(this);
				},
			);
			const switching = live.switchSession(target).catch(error => String(error));
			try {
				await reached(built.entered, switching, "the target's context build");
				const selected = selection ? await live.setModel(CLAUDE) : undefined;
				built.release();
				const settled = await switching;
				const saved = await savedModel(file, dir, live);
				expect({ settled, selected, file: live.sessionFile === file, ...servingState(live), saved }).toEqual({
					settled: "Error: the target memory could not be installed",
					selected: selection ? { switched: true } : undefined,
					file: true,
					model: selection ? CLAUDE.id : GPT.id,
					olderSummary: selection,
					saved: selection ? claude : gpt,
				});
			} finally {
				built.release();
				await switching;
				memory.mockRestore();
				pause.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a rollback installs its context after an await, for the route it read before it: a newer choice
// that lands meanwhile serves its route over the context of the route the rollback put back.
for (const newer of [false, true]) {
	it(`a rollback installs the context of the final route when a newer choice lands=${newer}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-rollback-newer-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live, registry }) => {
			expect(await live.switchSession(file)).toBe(true);
			const target = await plainTarget(dir, gpt);
			const manager = live.sessionManager;
			// The newer choice waits on its model's metadata until a history read after the switch failed (a rollback
			// that awaits one), or until the switch settled.
			const metadata = gate();
			const refresh = registry.refreshSelectedModelMetadata.bind(registry);
			const holdMetadata = spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(async model => {
				const answer = await refresh(model);
				if (model.id === CLAUDE.id) await metadata.pause();
				return answer;
			});
			let failed = false;
			let landed = false;
			let choosing: Promise<{ switched: boolean }> | undefined;
			const withHistory = manager.withHistory.bind(manager);
			const read = spyOn(manager, "withHistory").mockImplementation((async (readHistory: () => unknown) => {
				if (failed && choosing && !landed) {
					landed = true;
					metadata.release();
					await choosing;
				}
				return withHistory(readHistory);
			}) as never);
			const reset = SessionMemory.prototype.resetContextForNewTranscript;
			const memory = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
				async function (this: SessionMemory) {
					if (manager.getSessionFile() === target) {
						if (newer) choosing = live.setModel(CLAUDE);
						failed = true;
						throw new Error("the target memory could not be installed");
					}
					return reset.call(this);
				},
			);
			try {
				const settled = await live.switchSession(target).catch(error => String(error));
				if (!landed) {
					landed = true;
					metadata.release();
				}
				const chose = await choosing;
				const saved = await savedModel(file, dir, live);
				expect({ settled, chose, file: live.sessionFile === file, ...servingState(live), saved }).toEqual({
					settled: "Error: the target memory could not be installed",
					chose: newer ? { switched: true } : undefined,
					file: true,
					model: newer ? CLAUDE.id : GPT.id,
					olderSummary: newer,
					saved: newer ? claude : gpt,
				});
			} finally {
				metadata.release();
				await choosing?.catch(() => {});
				memory.mockRestore();
				read.mockRestore();
				holdMetadata.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a switch installs a context built for a route that a selection made while it built that
// context replaced: with `keepModel` no adoption rebuilds it.

for (const keepModel of [true, false]) {
	it(`installs the newer selection's context while switching with keepModel=${keepModel}`, async () => {
		using dir = TempDir.createSync("@switch-r3-kept-model-history-");
		await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
			const manager = live.sessionManager;
			const withHistory = manager.withHistory.bind(manager);
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let armed = true;
			const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
				const result = await withHistory(read);
				if (
					armed &&
					typeof result === "object" &&
					result !== null &&
					"messages" in result &&
					JSON.stringify(result.messages).includes("the last request")
				) {
					armed = false;
					reached.resolve();
					await release.promise;
				}
				return result;
			});
			const switching = live.switchSession(file, { keepModel });
			try {
				await Promise.race([
					reached.promise,
					switching.then(() => {
						throw new Error("unreached: target context built");
					}),
				]);
				expect(manager.getSessionFile()).toBe(file);
				expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
				release.resolve();
				expect(await switching).toBe(true);
				const active = JSON.stringify(live.messages);
				const rebuilt = JSON.stringify(live.buildDisplaySessionContext(CLAUDE).messages);
				const state = {
					live: live.model?.id,
					saved: await savedModel(file, dir, live),
					containsTarget: active.includes("the last request"),
					activeSummary: active.includes(OLDER_SUMMARY),
					rebuiltSummary: rebuilt.includes(OLDER_SUMMARY),
				};
				expect(state).toEqual({
					live: CLAUDE.id,
					saved: claude,
					containsTarget: true,
					activeSummary: true,
					rebuiltSummary: true,
				});
			} finally {
				release.resolve();
				await switching.catch(() => {});
				pause.mockRestore();
			}
		});
	}, 45_000);
}

// If this regresses, a selection whose route the agent's model resolver refuses publishes in part: its requested
// model and revision stay written, so the switch's adoption yields to a selection that failed, and the session
// serves it over a journal that never recorded it. With the route resolving, the selection made while the switch
// runs is the later choice.

for (const failRouteResolution of [false, true]) {
	it(`settles a switch when a concurrent model resolver fails=${failRouteResolution}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-resolver-fault-");
		await withSwitch(dir, { plain: true, saved: gpt, departing: GPT }, async ({ file, live, registry }) => {
			const manager = live.sessionManager;
			const read = manager.getSessionModels.bind(manager);
			const refresh = registry.refreshSelectedModelMetadata.bind(registry);
			const metadata = Promise.withResolvers<Model>();
			const entered = Promise.withResolvers<void>();
			const holdMetadata = spyOn(registry, "refreshSelectedModelMetadata").mockImplementation(model => {
				if (model.id !== CLAUDE.id) return refresh(model);
				entered.resolve();
				return metadata.promise;
			});
			let captured = false;
			let faults = 0;
			live.agent.setModelResolver(model => {
				if (failRouteResolution && captured && model.id === CLAUDE.id && faults === 0) {
					faults++;
					throw new Error("the host could not resolve the route");
				}
				return model;
			});
			const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
				const models = read();
				if (!captured && manager.getSessionFile() === file && models.default === gpt) {
					captured = true;
					expect(manager.isHistoryLoaded()).toBe(true);
					metadata.resolve(CLAUDE);
				}
				return models;
			});
			const selecting = live.setModel(CLAUDE).catch(error => String(error));
			try {
				await reached(entered.promise, selecting, "the selection's metadata read");
				const switched = await live.switchSession(file);
				const selection = await selecting;
				const result = {
					switched,
					selection,
					captured,
					faults,
					requested: live.requestedModel?.id,
					serving: live.model?.id,
					saved: await savedModel(file, dir, live),
				};
				expect(result).toEqual(
					failRouteResolution
						? {
								switched: true,
								selection: "Error: the host could not resolve the route",
								captured: true,
								faults: 1,
								requested: GPT.id,
								serving: GPT.id,
								saved: gpt,
							}
						: {
								switched: true,
								selection: { switched: true },
								captured: true,
								faults: 0,
								requested: CLAUDE.id,
								serving: CLAUDE.id,
								saved: claude,
							},
				);
			} finally {
				metadata.resolve(CLAUDE);
				await selecting;
				targetRead.mockRestore();
				holdMetadata.mockRestore();
				live.agent.setModelResolver(undefined);
			}
		});
	}, 45_000);
}

// If this regresses, a switch writes its own record of an explicit model apart from its adoption's commit. The record is
// prepared before the adoption and written at the commit, after the route is installed: an adoption whose route the
// agent's model resolver refuses throws there, the switch rolls back, and the target's journal must hold no record of a
// model the session never served. The control: an adoption that commits writes that record, once.

/** The models a journal's text records, in order. */
function modelRecords(text: string): string[] {
	return text
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line))
		.filter(entry => entry.type === "model_change")
		.map(entry => entry.model);
}

for (const adoption of ["commits", "fails"] as const) {
	it(`a switch's record of its explicit model lands with its adoption's commit: the adoption ${adoption}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-explicit-record-");
		await withSwitch(dir, { plain: true, saved: gpt, departing: GPT }, async ({ file, departingFile, live }) => {
			const before = await Bun.file(file).text();
			const faults: Array<string | undefined> = [];
			// The target names gpt-5.4, so the switch records the claude-sonnet-4-5 it is given. The adoption's stage
			// writes the requested model, then installs its route: the resolver refuses it there, in the same step.
			live.agent.setModelResolver(model => {
				if (adoption === "fails" && model.id === CLAUDE.id) {
					faults.push(CLAUDE.id);
					throw new Error("the host could not resolve the route");
				}
				return model;
			});
			try {
				const settled = await live.switchSession(file, { model: CLAUDE }).catch(error => String(error));
				await live.sessionManager.flush();
				const after = await Bun.file(file).text();
				expect({
					settled,
					faults,
					unchanged: after === before,
					added: modelRecords(after).slice(modelRecords(before).length),
					session:
						live.sessionFile === file ? "target" : live.sessionFile === departingFile ? "departing" : "other",
					requested: live.requestedModel?.id,
					serving: live.model?.id,
				}).toEqual(
					adoption === "commits"
						? {
								settled: true,
								faults: [],
								unchanged: false,
								added: [claude],
								session: "target",
								requested: CLAUDE.id,
								serving: CLAUDE.id,
							}
						: {
								settled: "Error: the host could not resolve the route",
								faults: [CLAUDE.id],
								unchanged: true,
								added: [],
								session: "departing",
								requested: GPT.id,
								serving: GPT.id,
							},
				);
			} finally {
				live.agent.setModelResolver(undefined);
			}
		});
	}, 45_000);
}

// If this regresses, a switch's own record of its explicit model is written twice (once by its adoption, once by the
// records it owes its target's journal), so the journal names the same change more than the agent made it.
it("a committed adoption records its model once", async () => {
	using dir = TempDir.createSync("@switch-route-admission-record-once-");
	await withSwitch(dir, { plain: true, saved: gpt, departing: GPT }, async ({ file, live }) => {
		const before = modelRecords(await Bun.file(file).text()).length;
		expect(await live.switchSession(file, { model: CLAUDE })).toBe(true);
		await live.sessionManager.flush();
		expect(modelRecords(await Bun.file(file).text()).slice(before)).toEqual([claude]);
	});
}, 45_000);

// If this regresses, a reader during a switch's hold is given the conversation found built for the departing route
// while a selection committed during the hold serves another one: the selection prepares for both destinations
// (design section 3, "A hold open"), so the conversation readers hold is built for the route it serves.
it("a reader during a switch's hold sees the conversation found, built for the route a selection committed during the hold", async () => {
	using dir = TempDir.createSync("@switch-route-admission-hold-found-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
		// The departing session is the generated one, served by gpt-5.4: its context leaves out the older compaction's
		// summary, which a context built for claude-opus-4-5 (before the cut) holds.
		expect(await live.switchSession(file)).toBe(true);
		const target = await plainTarget(dir, gpt);
		const inHold = gate();
		const reset = SessionMemory.prototype.resetContextForNewTranscript;
		let once = true;
		const memory = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
			async function (this: SessionMemory) {
				if (once) {
					once = false;
					await inHold.pause();
				}
				return reset.call(this);
			},
		);
		const switching = live.switchSession(target).catch(error => String(error));
		try {
			await reached(inHold.entered, switching, "the switch's hold");
			const before = {
				file: live.publishedSessionFile === file,
				olderSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY),
				target: JSON.stringify(live.messages).includes(PLAIN_TEXT),
			};
			const selected = await live.setModel(OPUS);
			const after = {
				file: live.publishedSessionFile === file,
				olderSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY),
				target: JSON.stringify(live.messages).includes(PLAIN_TEXT),
				published: live.publishedSelection.route?.id,
			};
			inHold.release();
			expect({ before, selected, after, settled: await switching, serving: live.model?.id }).toEqual({
				before: { file: true, olderSummary: false, target: false },
				selected: { switched: true },
				after: { file: true, olderSummary: true, target: false, published: OPUS.id },
				settled: true,
				serving: OPUS.id,
			});
		} finally {
			inHold.release();
			await switching;
			memory.mockRestore();
		}
	});
}, 45_000);

// If this regresses, a target's recorded cooldowns keep holding this session's requests once its switch settled: the
// registry every session shares holds them from the commit on, and its `clearSuppressedSelectors` must end them for this
// session as for every other one. While the hold is open, the records hold the route before the registry does.

/** Whether the session's send guard lets a request to `model` go out now: "sent", or what it refused with. */
function guardAnswer(live: AgentSession, model: Model): string {
	try {
		runInModelCallScope(live.agent.modelCallScope, () => assertModelCallAllowed(model));
		return "sent";
	} catch (error) {
		return String(error).includes("cooling") ? "cooling" : String(error);
	}
}

it("a target's recorded cooldowns hold requests only while the switch's hold is open", async () => {
	using dir = TempDir.createSync("@switch-route-admission-cooldown-span-");
	await withSwitch(dir, { plain: true, saved: gpt, cooled: claude }, async ({ file, live, registry }) => {
		const manager = live.sessionManager;
		const read = manager.getSessionModels.bind(manager);
		let during: { shared: boolean; guard: string } | undefined;
		const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
			if (!during && manager.getSessionFile() === file) {
				during = {
					shared: registry.selectorSuppressedUntil(claude) !== undefined,
					guard: guardAnswer(live, CLAUDE),
				};
			}
			return read();
		});
		try {
			const before = guardAnswer(live, CLAUDE);
			expect(await live.switchSession(file)).toBe(true);
			const committed = guardAnswer(live, CLAUDE);
			registry.clearSuppressedSelectors();
			expect({ before, during, committed, cleared: guardAnswer(live, CLAUDE) }).toEqual({
				before: "sent",
				during: { shared: false, guard: "cooling" },
				committed: "cooling",
				cleared: "sent",
			});
		} finally {
			targetRead.mockRestore();
		}
	});
}, 45_000);

// If this regresses, a selection made while a switch runs loses its effort or its record to the switch's rollback,
// or `/model <selector>:<level>` writes its effort after its commit, over a newer selection's.

/** The last effort `file` records, read from disk. */
async function savedEffort(file: string, live: AgentSession): Promise<string | null | undefined> {
	await live.sessionManager.flush();
	const lines = (await Bun.file(file).text())
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
	return lines.filter(entry => entry.type === "thinking_level_change").at(-1)?.thinkingLevel;
}

for (const chosen of [false, true]) {
	it(`rollback keeps an effort chosen while the switch runs (chosen ${chosen})`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-rollback-effort-");
		await withSwitch(dir, { plain: true, saved: "openai/no-such-model" }, async ({ file, departingFile, live }) => {
			live.setThinkingLevel(Effort.High);
			const before = await Bun.file(file).text();
			const manager = live.sessionManager;
			const read = manager.getSessionModels.bind(manager);
			let fired = false;
			const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
				if (chosen && !fired && manager.getSessionFile() === file) {
					fired = true;
					live.setThinkingLevel(Effort.Low);
				}
				return read();
			});
			try {
				await expect(live.switchSession(file)).rejects.toThrow("Could not restore model");
				const result = {
					fired,
					target: (await Bun.file(file).text()) === before,
					live: live.requestedModel?.id,
					effort: live.configuredThinkingLevel(),
					stayedOnEffort: await savedEffort(departingFile, live),
				};
				expect(result).toEqual({
					fired: chosen,
					target: true,
					live: CLAUDE.id,
					effort: chosen ? Effort.Low : Effort.High,
					stayedOnEffort: chosen ? Effort.Low : Effort.High,
				});
			} finally {
				targetRead.mockRestore();
			}
		});
	}, 45_000);
}

it("rollback keeps the last of two selections made while the switch runs, records both in order", async () => {
	using dir = TempDir.createSync("@switch-route-admission-rollback-two-");
	await withSwitch(dir, { plain: true, saved: "openai/no-such-model" }, async ({ file, departingFile, live }) => {
		const before = await Bun.file(file).text();
		const manager = live.sessionManager;
		const read = manager.getSessionModels.bind(manager);
		const withHistory = manager.withHistory.bind(manager);
		let selectorsRead = false;
		let selecting: Promise<unknown> | undefined;
		let firstDone: boolean | undefined;
		let hold: ReturnType<typeof holdArchiveView> | undefined;
		const targetRead = spyOn(manager, "getSessionModels").mockImplementation(() => {
			if (manager.getSessionFile() === file) selectorsRead = true;
			return read();
		});
		const afterRead = spyOn(manager, "withHistory").mockImplementation((async (readHistory: () => unknown) => {
			const value = await withHistory(readHistory);
			if (selectorsRead && !selecting) {
				const first = live.setModel(GPT);
				selecting = first;
				firstDone = await Promise.race([first.then(() => true), Bun.sleep(5_000).then(() => false)]);
				hold = holdArchiveView();
				const second = live.setModel(OPUS);
				selecting = Promise.all([first, second]);
				await reached(hold.entered, second, "the second selection's view rebuild");
			}
			return value;
		}) as never);
		try {
			await expect(live.switchSession(file)).rejects.toThrow("Could not restore model");
			hold?.release();
			await selecting;
			await live.sessionManager.flush();
			const models = (await Bun.file(departingFile).text())
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line))
				.filter(entry => entry.type === "model_change")
				.map(entry => entry.model);
			const result = {
				target: (await Bun.file(file).text()) === before,
				live: live.requestedModel?.id,
				route: live.model?.id,
				records: models.slice(-2),
				firstDone,
			};
			expect(result).toEqual({ target: true, live: OPUS.id, route: OPUS.id, records: [gpt, opus], firstDone: true });
		} finally {
			hold?.release();
			hold?.restore();
			afterRead.mockRestore();
			targetRead.mockRestore();
		}
	});
}, 45_000);

for (const newer of [false, true]) {
	it(`/model with an effort writes no effort over a newer selection (newer ${newer})`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-slash-model-effort-");
		await withSwitch(dir, { plain: true, saved: gpt }, async ({ departingFile, live }) => {
			live.setThinkingLevel(Effort.Medium);
			const output: string[] = [];
			const runtime = {
				session: live,
				sessionManager: live.sessionManager,
				settings: live.settings,
				cwd: dir.path(),
				output: (text: string) => {
					output.push(text);
				},
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			};
			const hold = holdArchiveView();
			try {
				const run = executeAcpBuiltinSlashCommand(`/model ${opus}:high`, runtime as never);
				await reached(hold.entered, run, "the /model selection's view rebuild");
				if (newer) await live.setModel(GPT, "default", { effort: Effort.Low });
				hold.release();
				const answer = await run;
				const result = {
					answer,
					live: live.requestedModel?.id,
					effort: live.configuredThinkingLevel(),
					saved: await savedModel(departingFile, dir, live),
					savedEffort: await savedEffort(departingFile, live),
				};
				expect(result).toEqual({
					answer: { consumed: true },
					live: newer ? GPT.id : OPUS.id,
					effort: newer ? Effort.Low : Effort.High,
					saved: newer ? gpt : opus,
					savedEffort: newer ? Effort.Low : Effort.High,
				});
			} finally {
				hold.release();
				hold.restore();
			}
		});
	}, 45_000);
}
