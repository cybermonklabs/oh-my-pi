/**
 * A switch into a session read from its newest compaction on, and a model selection after it, read the history before
 * the cut for the route they serve and the context they compare it with, as those stand when they publish: a cooldown
 * that lands while a history check awaits makes another route serve, which is read too; a selection that published
 * while another awaited installed its own context, which the later publish compares with. A switch that rolls back
 * leaves none of the target's cooldowns in the registry every session shares.
 * The newest compaction is OpenAI-native: gpt-5.4 replays it, claude-sonnet-4-5 reads the older one, before the cut.
 */
import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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
/** In the older compaction's summary: in claude-sonnet-4-5's context of the target, not in gpt-5.4's. */
const OLDER_SUMMARY = "summary one";
/** SessionHistoryNotLoadedError's message. */
const HISTORY_NOT_LOADED = "do not retain the required history";

/** The serving model, and whether the installed context holds the older compaction's summary. */
function servingState(live: AgentSession): { model: string | undefined; olderSummary: boolean } {
	return { model: live.model?.id, olderSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY) };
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
}

interface Case {
	file: string;
	departingFile: string;
	live: AgentSession;
	storage: PrefixStorage;
	registry: ModelRegistry;
	until: number;
}

/** A departing session on `row.departing` and a generated target that names `row.saved`. */
async function withSwitch(dir: TempDir, row: Row, run: (data: Case) => Promise<void>): Promise<void> {
	registerFoldedCards();
	const undo = deterministic();
	const auth = await AuthStorage.create(":memory:");
	let live: AgentSession | undefined;
	try {
		auth.keys.setRuntime("openai", "openai-test-key");
		auth.keys.setRuntime("anthropic", "anthropic-test-key");
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const { file } = await generateEveryKindSession(dir.path(), { newest: "unreplayable" });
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
					"retry.modelFallback": row.chain === true,
					"retry.fallbackChains": row.chain ? { [gpt]: [claude] } : {},
				}),
				modelRegistry: registry,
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

/**
 * Cools gpt-5.4 in the registry once the next pick of a likely route has read its cooldown, after `armed()` turns
 * true: the cooldown lands at the next await, while the history check that pick started waits on its read.
 */
function coolGptDuringNextCheck(
	registry: ModelRegistry,
	until: number,
	armed: () => boolean = () => true,
): { cooled: () => boolean; restore: () => void } {
	const suppression = registry.selectorSuppression.bind(registry);
	let cooled = false;
	const spy = spyOn(registry, "selectorSuppression").mockImplementation(selector => {
		if (armed() && !cooled && selector.startsWith(gpt) && new Error().stack?.includes("likelyRoute")) {
			cooled = true;
			queueMicrotask(() => registry.suppressSelector(gpt, until, "a sibling's cooldown"));
		}
		return suppression(selector);
	});
	return { cooled: () => cooled, restore: () => spy.mockRestore() };
}

// If this regresses, a cooldown that lands while the switch's history check awaits makes the selection serve a route
// whose history nobody read, and the switch of a valid session throws SessionHistoryNotLoadedError; or a cooldown the
// target records reaches the registry before the switch commits.
for (const timing of [
	"healthy",
	"cooling before the switch",
	"cooling while the history check awaits",
	"cooling in the target's record",
] as const) {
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
				const during = coolGptDuringNextCheck(
					registry,
					until,
					() => timing === "cooling while the history check awaits",
				);
				try {
					const before = { ...SessionManager.transcriptLoads };
					const switched = await live.switchSession(file).catch((error: unknown) => String(error));
					// Cooling when the selection publishes, gpt-5.4 is served by claude-sonnet-4-5, whose context reads the
					// history. Cooling in the target's record only, gpt-5.4 serves until the next run's hook chooses under it.
					const servesClaude =
						timing === "cooling before the switch" || timing === "cooling while the history check awaits";
					expect({
						switched,
						cooled: during.cooled(),
						model: live.model?.id,
						partial: SessionManager.transcriptLoads.partial - before.partial,
						history: SessionManager.transcriptLoads.history - before.history,
						olderSummary: JSON.stringify(live.messages).includes(OLDER_SUMMARY),
						gptCooling: registry.selectorSuppressedUntil(gpt) !== undefined,
					}).toEqual({
						switched: true,
						cooled: timing === "cooling while the history check awaits",
						model: servesClaude ? CLAUDE.id : GPT.id,
						partial: 1,
						history: servesClaude ? 1 : 0,
						olderSummary: servesClaude,
						gptCooling: timing !== "healthy",
					});
				} finally {
					during.restore();
				}
			},
		);
	}, 180_000);
}

// If this regresses, a selection compares the route it serves with the model that served when it started, not with
// the context installed when it publishes: another selection that published while it awaited leaves its context.
it("rebuilds for the route it serves when another selection installed a context while it awaited", async () => {
	using dir = TempDir.createSync("@switch-route-admission-overlap-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		expect(JSON.stringify(live.messages)).not.toContain(OLDER_SUMMARY);
		const manager = live.sessionManager;
		const checked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const withHistory = manager.withHistory.bind(manager);
		let first = true;
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			if (!first) return withHistory(read);
			first = false;
			const answer = await withHistory(read);
			checked.resolve();
			await release.promise;
			return answer;
		});
		const firstChoice = live.setModel(GPT);
		try {
			await Promise.race([
				checked.promise,
				firstChoice.then(() => {
					throw new Error("The selection read no history");
				}),
			]);
			expect(await live.setModel(CLAUDE)).toEqual({ switched: true });
			expect(live.model?.id).toBe(CLAUDE.id);
			expect(JSON.stringify(live.messages)).toContain(OLDER_SUMMARY);
			release.resolve();
			expect(await firstChoice).toEqual({ switched: true });
			expect(servingState(live)).toEqual({
				model: GPT.id,
				olderSummary: false,
			});
		} finally {
			release.resolve();
			await firstChoice.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);

// If this regresses, a selection that publishes while a switch adopts its model compares its route with the route that
// served before the switch, not with the context the switch installed; or the switch's own publish then trusts a
// context it no longer has.
it("compares each publish with the context installed at that moment while a switch adopts its model", async () => {
	using dir = TempDir.createSync("@switch-route-admission-installed-");
	await withSwitch(dir, { saved: gpt }, async ({ file, live }) => {
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		const adopting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const pause = spyOn(manager, "withHistory").mockImplementation(async read => {
			// The first history read once the switch installed the target's context (its last request shows): its model
			// adoption's.
			const adoption = !paused && JSON.stringify(live.agent.state.messages).includes("the last request");
			const answer = await withHistory(read);
			if (adoption) {
				paused = true;
				adopting.resolve();
				await release.promise;
			}
			return answer;
		});
		const switching = live.switchSession(file);
		try {
			await Promise.race([
				adopting.promise,
				switching.then(() => {
					throw new Error("The switch adopted its model with no history check");
				}),
			]);
			// The switch installed gpt-5.4's context and awaits its check: claude-opus-4-5 is chosen meanwhile.
			expect(JSON.stringify(live.messages)).toContain("the last request");
			expect(JSON.stringify(live.messages)).not.toContain(OLDER_SUMMARY);
			expect(await live.setModel(OPUS)).toEqual({ switched: true });
			expect(servingState(live)).toEqual({
				model: OPUS.id,
				olderSummary: true,
			});
			release.resolve();
			expect(await switching).toBe(true);
			expect(servingState(live)).toEqual({
				model: GPT.id,
				olderSummary: false,
			});
		} finally {
			release.resolve();
			await switching.catch(() => {});
			pause.mockRestore();
		}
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
		const during = coolGptDuringNextCheck(registry, until, () => armed);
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
