/**
 * A switch into a session read from its newest compaction on, and a model selection after it, read the history before
 * the cut only for the route they serve and the context installed for it, decided once: the route a history check
 * picked is the route served, though a cooldown arrives while the check awaits; the context the publish compares with
 * is the one installed when it publishes, though another selection published while this one awaited; and a switch
 * refused before its context is built leaves none of the target's cooldowns in the registry every session shares. The
 * interactive host admits the target's stored states again under the new project's settings before its own readers.
 * The newest compaction is OpenAI-native: gpt-5.4 replays it, claude-sonnet-4-5 reads the older one, before the cut.
 */
import { expect, it, spyOn } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { canReplayRemoteCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	foldedCardsReducer,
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
/** Replays the OpenAI-native compaction too: on gpt-5.4's compaction boundary. */
const MINI = bundledModel("openai", "gpt-5.4-mini");
const gpt = "openai/gpt-5.4";
const claude = "anthropic/claude-sonnet-4-5";

function bundledModel(provider: "openai" | "anthropic", id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

/**
 * File storage that counts the target's reads of the history before the cut, and can fail them: a failing read
 * rejects once `holdFailure` settles; `prefixRead` resolves when the first such read starts.
 */
class PrefixStorage extends FileSessionStorage {
	attempts = 0;
	failPrefix = false;
	holdFailure: Promise<void> = Promise.resolve();
	readonly prefixRead = Promise.withResolvers<void>();
	target?: string;

	override readChunks(file: string, fromByte = 0, view?: "stored", maxBytes?: number): AsyncIterable<Uint8Array> {
		if (file === this.target && fromByte === 0 && view === "stored" && maxBytes !== undefined) {
			this.attempts++;
			this.prefixRead.resolve();
			if (this.failPrefix) {
				const failure = new Error("the target's older history is unavailable");
				const hold = this.holdFailure;
				return {
					[Symbol.asyncIterator]: () => ({
						next: async () => {
							await hold;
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
	/** The target lies in another project. */
	otherProject?: true;
	/** gpt-5.4 falls back to claude-sonnet-4-5 while it cools. */
	chain?: true;
	departing?: Model;
	/** The folded-cards reducer's declared settings. */
	setting?: () => string;
}

interface Case {
	file: string;
	departingFile: string;
	live: AgentSession;
	storage: PrefixStorage;
	registry: ModelRegistry;
	until: number;
}

/** A departing session on `row.departing` (claude-sonnet-4-5) and a generated target that names `row.saved`. */
async function withSwitch(dir: TempDir, row: Row, run: (data: Case) => Promise<void>): Promise<void> {
	registerFoldedCards();
	if (row.setting) registerSessionReducer(foldedCardsReducer, { settings: row.setting });
	const undo = deterministic();
	const auth = await AuthStorage.create(":memory:");
	let live: AgentSession | undefined;
	try {
		auth.keys.setRuntime("openai", "openai-test-key");
		auth.keys.setRuntime("anthropic", "anthropic-test-key");
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const destination = row.otherProject ? dir.join("other") : dir.path();
		const { file } = await generateEveryKindSession(destination, { newest: "unreplayable" });
		const until = Date.now() + 60_000;
		const writer = await SessionManager.open(file, destination, new FileSessionStorage(), {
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

// If this regresses, a cooldown that arrives while the switch's history check awaits makes the selection pick a
// route whose history nobody read, and the switch of a valid session throws SessionHistoryNotLoadedError; or a copy of
// the context a `model_changed` subscriber installs hides which model the switch's context was read for.
for (const timing of [
	"healthy",
	"already cooling",
	"already cooling, a model_changed subscriber copying the context",
	"cooling while the history check awaits",
] as const) {
	it(`serves the route its history check picked: gpt-5.4 ${timing}`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-route-");
		const alreadyCooling = timing.startsWith("already cooling");
		const copying = timing.includes("subscriber");
		// Departing on claude-opus-4-5, the fallback is another route: its publish says `model_changed` before it
		// compares the context with the route, so the subscriber's copy lands first.
		await withSwitch(
			dir,
			{ saved: gpt, chain: true, cooled: alreadyCooling ? gpt : undefined, departing: copying ? OPUS : undefined },
			async ({ file, live, registry, until }) => {
				const suppression = registry.selectorSuppression.bind(registry);
				let cooled = false;
				const suppressions = spyOn(registry, "selectorSuppression").mockImplementation(selector => {
					if (
						timing === "cooling while the history check awaits" &&
						!cooled &&
						selector.startsWith(gpt) &&
						new Error().stack?.includes("likelyRoute")
					) {
						cooled = true;
						queueMicrotask(() => registry.suppressSelector(gpt, until, "a sibling's cooldown"));
					}
					return suppression(selector);
				});
				const copies: boolean[] = [];
				const unsubscribe = copying
					? live.subscribe(event => {
							if (event.type !== "model_changed") return;
							copies.push(JSON.stringify(live.agent.state.messages).includes("summary one"));
							live.agent.replaceMessages([...live.agent.state.messages]);
						})
					: () => {};
				try {
					const before = { ...SessionManager.transcriptLoads };
					const switched = await live.switchSession(file).catch((error: unknown) => String(error));
					// Cooling at the switch, gpt-5.4 is served by claude-sonnet-4-5, whose context reads the history.
					// Cooling after the check picked it, gpt-5.4 is served: the next run's hook chooses again.
					expect({
						switched,
						cooled,
						model: live.model?.id,
						partial: SessionManager.transcriptLoads.partial - before.partial,
						history: SessionManager.transcriptLoads.history - before.history,
						olderSummary: JSON.stringify(live.messages).includes("summary one"),
					}).toEqual({
						switched: true,
						cooled: timing === "cooling while the history check awaits",
						model: alreadyCooling ? CLAUDE.id : GPT.id,
						partial: 1,
						history: alreadyCooling ? 1 : 0,
						olderSummary: alreadyCooling,
					});
					// The subscriber copied gpt-5.4's context, which does not hold the older summary, before the rebuild.
					if (copying) expect(copies[0]).toBe(false);
				} finally {
					unsubscribe();
					suppressions.mockRestore();
				}
			},
		);
	}, 180_000);
}

// If this regresses, a selection's history check picks the route with the recovery state the selection then resets:
// reselecting the requested model while the session serves on its fallback keeps that fallback (a walk-only cooldown
// holds a return), though the selection ends the fallback, and reads history the selection's own route does not need.
it("checks the route a selection will serve when it reselects the model the session serves a fallback of", async () => {
	using dir = TempDir.createSync("@switch-route-admission-reselect-");
	await withSwitch(dir, { saved: gpt, chain: true, departing: GPT }, async ({ file, live, registry, until }) => {
		const routeCandidates = TurnRecovery.prototype.routeCandidates;
		let recovery: TurnRecovery | undefined;
		const capture = spyOn(TurnRecovery.prototype, "routeCandidates").mockImplementation(
			function (this: TurnRecovery, requested, options) {
				recovery ??= this;
				return routeCandidates.call(this, requested, options);
			},
		);
		try {
			expect(await live.switchSession(file)).toBe(true);
		} finally {
			capture.mockRestore();
		}
		expect({ model: live.model?.id, historyLoaded: live.sessionManager.isHistoryLoaded() }).toEqual({
			model: GPT.id,
			historyLoaded: false,
		});
		// The session serves on a fallback of gpt-5.4, which the walk left cooling for walks only.
		recovery!.restoreRetryFallbackState({
			fallbackRoutedFor: live.sessionManager.getSessionId(),
			routedFallback: undefined,
			runFallback: undefined,
			servingChange: undefined,
		});
		registry.suppressSelector(gpt, until, "the walk's cooldown", true);
		// Precondition: a run now returns to gpt-5.4 only after its walk-only cooldown; the selection ends that.
		expect([...recovery!.routeRequest(GPT).candidates][0]?.returning).toBe(true);
		const before = { ...SessionManager.transcriptLoads };
		expect(await live.setModel(GPT)).toEqual({ switched: true });
		expect({
			model: live.model?.id,
			history: SessionManager.transcriptLoads.history - before.history,
			olderSummary: JSON.stringify(live.messages).includes("summary one"),
		}).toEqual({ model: GPT.id, history: 0, olderSummary: false });
	});
}, 180_000);

// If this regresses, a selection compares the route it serves with the model that served when it started, not with
// the context installed when it publishes: another selection that published while it awaited leaves its context.
it("rebuilds for the route it serves when another selection installed a context while it awaited", async () => {
	using dir = TempDir.createSync("@switch-route-admission-overlap-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
		expect(await live.switchSession(file)).toBe(true);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
		expect(JSON.stringify(live.messages)).not.toContain("summary one");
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
			expect(JSON.stringify(live.messages)).toContain("summary one");
			release.resolve();
			expect(await firstChoice).toEqual({ switched: true });
			expect(live.model?.id).toBe(GPT.id);
			expect(JSON.stringify(live.messages)).not.toContain("summary one");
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
					throw new Error("The switch adopted its model with no route check");
				}),
			]);
			// The switch installed gpt-5.4's context and awaits its route check: claude-opus-4-5 is chosen meanwhile.
			expect(JSON.stringify(live.messages)).toContain("the last request");
			expect(JSON.stringify(live.messages)).not.toContain("summary one");
			expect(await live.setModel(OPUS)).toEqual({ switched: true });
			expect(live.model?.id).toBe(OPUS.id);
			expect(JSON.stringify(live.messages)).toContain("summary one");
			release.resolve();
			expect(await switching).toBe(true);
			expect(live.model?.id).toBe(GPT.id);
			expect(JSON.stringify(live.messages)).not.toContain("summary one");
		} finally {
			release.resolve();
			await switching.catch(() => {});
			pause.mockRestore();
		}
	});
}, 180_000);

/**
 * Leaves a selection of `model` for the next run, as a selection made while a run is in flight is: the agent keeps the
 * route it serves, and the next prompt serves the selection before its usage check.
 */
async function selectDuringRun(live: AgentSession, model: Model): Promise<void> {
	const state = live.agent.state as { isStreaming: boolean };
	state.isStreaming = true;
	try {
		expect(await live.setModel(model)).toEqual({ switched: true });
	} finally {
		state.isStreaming = false;
	}
}

/** The routes the agent is pointed at from here, in order; `served(id)` settles once `id` is. */
function servedRoutes(live: AgentSession): {
	ids: string[];
	served: (id: string) => Promise<void>;
	restore: () => void;
} {
	const setModel = live.agent.setModel.bind(live.agent);
	const ids: string[] = [];
	const waiting = new Map<string, PromiseWithResolvers<void>>();
	const served = (id: string): Promise<void> => {
		let wait = waiting.get(id);
		if (!wait) {
			wait = Promise.withResolvers<void>();
			waiting.set(id, wait);
			if (ids.includes(id)) wait.resolve();
		}
		return wait.promise;
	};
	const spy = spyOn(live.agent, "setModel").mockImplementation(model => {
		ids.push(model.id);
		waiting.get(model.id)?.resolve();
		return setModel(model);
	});
	return { ids, served, restore: () => spy.mockRestore() };
}

/** The prompt's outcome: "resolved", or its error. Its one request fails at once: no network in this test. */
async function promptOffline(live: AgentSession): Promise<string> {
	const offline = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this test"));
	try {
		return await live.prompt("the next request").then(
			() => "resolved",
			(error: unknown) => String(error),
		);
	} finally {
		offline.mockRestore();
	}
}

// If this regresses, the prompt serves a pending selection's checked route after a newer selection, made while that
// check awaited, served its own.
it("serves nothing for a pending selection that a selection made during its history check superseded", async () => {
	using dir = TempDir.createSync("@switch-route-admission-pending-");
	await withSwitch(dir, { saved: gpt, departing: GPT }, async ({ file, live }) => {
		expect(canReplayRemoteCompaction(OPENAI_NATIVE_COMPACTION, MINI)).toBe(true);
		expect(await live.switchSession(file)).toBe(true);
		await selectDuringRun(live, MINI);
		expect(live.model?.id).toBe(GPT.id);
		const manager = live.sessionManager;
		const withHistory = manager.withHistory.bind(manager);
		let superseded = false;
		const supersede = spyOn(manager, "withHistory").mockImplementation(async read => {
			const answer = await withHistory(read);
			if (!superseded) {
				superseded = true;
				// The prompt's check of gpt-5.4-mini is done: gpt-5.4 is chosen before the prompt serves it.
				expect(await live.setModel(GPT)).toEqual({ switched: true });
			}
			return answer;
		});
		const served = servedRoutes(live);
		try {
			await promptOffline(live);
		} finally {
			served.restore();
			supersede.mockRestore();
		}
		expect(superseded).toBe(true);
		expect(served.ids).toContain(GPT.id);
		expect(served.ids).not.toContain(MINI.id);
		expect(live.sessionManager.isHistoryLoaded()).toBe(false);
	});
}, 180_000);

// If this regresses, a pending selection's history check that a newer selection superseded still fails the prompt
// when its history read fails, though the session no longer serves that selection.
it("lets the prompt go on when a superseded history check's read fails", async () => {
	using dir = TempDir.createSync("@switch-route-admission-superseded-read-");
	await withSwitch(
		dir,
		{ saved: gpt, chain: true, departing: GPT },
		async ({ file, live, registry, storage, until }) => {
			expect(await live.switchSession(file)).toBe(true);
			await selectDuringRun(live, GPT);
			// gpt-5.4 cools before the prompt: its fallback, claude-sonnet-4-5, reads the history before the cut.
			registry.suppressSelector(gpt, until, "a sibling's cooldown");
			const release = Promise.withResolvers<void>();
			storage.failPrefix = true;
			storage.holdFailure = release.promise;
			const served = servedRoutes(live);
			const prompting = promptOffline(live);
			try {
				// The prompt's check reads the history (a prompt that throws before any read settles first).
				await Promise.race([storage.prefixRead.promise, prompting]);
				expect(storage.attempts).toBe(1);
				// The prompt's check waits on that read: gpt-5.4-mini, which reads no history, is chosen meanwhile. The
				// read fails once the selection serves it, whatever the selection's own later steps wait on.
				const choosing = live.setModel(MINI);
				await served.served(MINI.id);
				release.resolve();
				expect(await choosing).toEqual({ switched: true });
			} finally {
				release.resolve();
			}
			const outcome = await prompting;
			served.restore();
			expect(outcome).not.toContain("the target's older history is unavailable");
			expect(served.ids).toContain(MINI.id);
			expect(served.ids).not.toContain(CLAUDE.id);
		},
	);
}, 180_000);

// If this regresses, a switch refused before its context is built (its history read fails, or its model cannot be
// restored) leaves the target's cooldowns in the registry: the session it stays on is served by another route.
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
		await withSwitch(dir, row, async ({ file, departingFile, live, registry }) => {
			expect(registry.selectorSuppressedUntil(claude)).toBeUndefined();
			await expect(live.switchSession(file)).rejects.toThrow(error);
			expect(live.sessionFile).toBe(departingFile);
			expect(registry.selectorSuppressedUntil(claude)).toBeUndefined();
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
			expect(await live.switchSession(file)).toBe(true);
			expect({
				model: live.model?.id,
				history: SessionManager.transcriptLoads.history - before.history,
			}).toEqual({ model: GPT.id, history: 1 });
		} finally {
			read.mockRestore();
		}
	});
}, 180_000);

// If this regresses, the interactive host's readers at the new project read the target's stored states under the
// settings that project changed, before anything admits them again.
for (const changes of [false, true]) {
	it(`admits the stored states before the interactive host's next reader (settings change: ${changes})`, async () => {
		using dir = TempDir.createSync("@switch-route-admission-interactive-");
		const original = getProjectDir();
		resetSettingsForTest();
		setProjectDir(dir.path());
		const settings = await Settings.init({ cwd: dir.path(), agentDir: dir.join("agent") });
		initTheme();
		try {
			await withSwitch(
				dir,
				{ saved: gpt, otherProject: true, departing: GPT, setting: () => (changes ? settings.getCwd() : "same") },
				async ({ file, live, storage }) => {
					const mode = new InteractiveMode(live, "test");
					mode.ui.requestRender = () => {};
					mode.ui.requestComponentRender = () => {};
					let atDestination: { settingsCwd: string; cards: number[]; historyLoaded: boolean } | undefined;
					const notices: string[] = [];
					const title = spyOn(mode, "refreshTitleSystemPrompt").mockImplementation(async cwd => {
						const cards = live.sessionManager.readReducer(foldedCardsReducer);
						if (cwd === dir.join("other")) {
							atDestination = {
								settingsCwd: settings.getCwd(),
								cards,
								historyLoaded: live.sessionManager.isHistoryLoaded(),
							};
						}
					});
					const refresh = spyOn(live, "refreshSkillsAndCommands").mockResolvedValue(undefined);
					const report = spyOn(mode, "showError").mockImplementation(message => {
						notices.push(message);
					});
					try {
						const before = { ...SessionManager.transcriptLoads };
						const switched = await live.switchSession(file, { onCwdChange: cwd => mode.applyCwdChange(cwd) });
						expect({ switched, notices }).toEqual({ switched: true, notices: [] });
						expect(atDestination).toEqual({
							settingsCwd: dir.join("other"),
							cards: [1, 2],
							historyLoaded: changes,
						});
						expect(SessionManager.transcriptLoads.partial - before.partial).toBe(1);
						expect(SessionManager.transcriptLoads.history - before.history).toBe(changes ? 1 : 0);
						expect(storage.attempts).toBe(changes ? 1 : 0);
					} finally {
						title.mockRestore();
						refresh.mockRestore();
						report.mockRestore();
						mode.stop();
					}
				},
			);
		} finally {
			resetSettingsForTest();
			setProjectDir(original);
		}
	}, 180_000);
}
