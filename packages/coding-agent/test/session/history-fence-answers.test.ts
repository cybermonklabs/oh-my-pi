/**
 * Contract: of a session resumed from its newest compaction, a fence a read answers by loading the older history is
 * reported by no turn end while the load runs and by no flush once the load answers it; a load that fails, or a close
 * while a caller still awaits the load, sends the fence to the sink, and a close while only the session's automatic
 * maintenance awaits it drops the fence. A fence a reader outside the manager builds on the held entries enters the
 * manager's ledger, and a failure flushed once RPC's writer has closed goes to the earlier sink.
 */
import { afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as openaiShared from "@oh-my-pi/pi-ai/providers/openai-shared";
import * as rateLimitRetry from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	memoryTranscriptReducer,
	memoryTranscriptWindow,
	readMemoryTranscript,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import {
	loadMnemopi,
	loadMnemopiCore,
	MnemopiSessionState,
	setMnemopiSessionState,
} from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { closeRpcOutput, registerRpcHistoryFailureSink } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AppendOnlySystemPrompt } from "@oh-my-pi/pi-coding-agent/session/append-only-system-prompt";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { modelContextReducer } from "@oh-my-pi/pi-coding-agent/session/session-context";
import {
	cfgCompactionEnabled,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	type FenceAnswerOwner,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import * as historyError from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as sessionReducers from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import type { RouteAnswer, RouteCandidate, RouteRequest } from "@oh-my-pi/pi-coding-agent/session/model-router";
import type { HistoryGuard } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	COMPACTION_CHECK_NONE,
	SessionMaintenance,
	type SessionMaintenanceHost,
} from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { runSubagentFollowUpTurn } from "@oh-my-pi/pi-coding-agent/task/executor";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, FakeBank, Process } from "../hindsight-retain-harness";
import {
	captureHistoryFailureSink as captureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	HISTORY_FAILURE_LABELS as LABELS,
	macrotask,
	meetHistoryFailure as meet,
	type OpenedFromCut,
	openFromCut,
	openResumedSession,
	PendingWaits,
	type ResumedSession,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import { maintenanceOver } from "./maintenance-host";

await Promise.all([loadMnemopi(), loadMnemopiCore()]);

let dir: TempDir;
let file: string;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-history-fence-answers-");
	file = await writeSessionReadFromItsCut(dir.path());
	return () => dir.remove();
});

let copies = 0;
/** A copy of the fixture session at a new path: a test that appends to or compacts the session it opens writes there. */
async function fixtureCopy(): Promise<string> {
	const copy = path.join(dir.path(), `copy-${++copies}.jsonl`);
	await Bun.write(copy, Bun.file(file));
	return copy;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a fence a reader outside the manager meets on the held entries", () => {
	// If this regresses, a fence turn recovery or maintenance builds itself (`heldHistoryNotLoaded`) enters no ledger,
	// so one that nothing answers or delivers reaches no one.
	it("is recorded in the manager's ledger, which sends it to the sink when nothing answers it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const fence = opened.manager.heldHistoryNotLoaded("find a turn's entry before the cut");
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([
				{ work: expect.stringContaining("a read past the held entries"), error: fence },
			]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});
});

describe("RPC mode's history-failure sink once its writer closed", () => {
	// If this regresses, a failure flushed once RPC's writer has closed goes into the closed writer, which drops it.
	it.each(KINDS)("sends a %s flushed after the writer closed to the earlier sink", async kind => {
		const sink = captureSink();
		const frames: object[] = [];
		const restore = registerRpcHistoryFailureSink(async frame => {
			frames.push(frame);
			return true;
		});
		const opened = await openFromCut(file, dir.path());
		try {
			await closeRpcOutput({ close: async () => {} }, restore);
			const error = meet(kind, opened);
			opened.manager.flushHistoryFailures();

			expect(frames).toEqual([]);
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS[kind]), error }]);
		} finally {
			restore();
			await opened.manager.close();
			sink.restore();
		}
	});
});

describe("a fence a read answers by loading the older history", () => {
	/**
	 * Starts `withHistory` on a manager opened from its cut, its read meeting the fence and its `loadHistory` waiting
	 * for `gate` before it loads (or rejecting with `gate`'s failure). Answers the fence and the read's promise.
	 */
	function readPastTheCut(opened: OpenedFromCut, gate: Promise<void>, owner: "caller" | "maintenance" = "caller") {
		const fences: SessionHistoryNotLoadedError[] = [];
		const load = opened.manager.loadHistory.bind(opened.manager);
		spyOn(opened.manager, "loadHistory").mockImplementation(async reason => {
			await gate;
			return load(reason);
		});
		const readEntries = () => {
			try {
				return opened.manager.getEntries().length;
			} catch (error) {
				if (error instanceof SessionHistoryNotLoadedError) fences.push(error);
				throw error;
			}
		};
		const read =
			owner === "caller"
				? opened.manager.withHistory(readEntries)
				: opened.manager.withMaintenanceHistory(readEntries, owner);
		expect(fences).toHaveLength(1);
		return { fence: fences[0]!, read };
	}

	// If this regresses, a turn that ends while a read still loads the history it asked for reports that read's fence as
	// a failure, or a fence the load then answered is reported anyway.
	it("keeps a fence whose load is still running from a turn end's flush, and reports nothing once the load answers it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { read } = readPastTheCut(opened, gate.promise);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([]);

			gate.resolve();
			expect(await read).toBeGreaterThan(320);
			opened.manager.flushHistoryFailures();
			expect(sink.reports).toEqual([]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a fence whose load fails counts as answered, so the failed read reaches nobody.
	it("sends a fence whose load fails to the sink", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { fence, read } = readPastTheCut(opened, gate.promise);
			const loadFailure = new Error("the older entries cannot be read");
			gate.reject(loadFailure);
			await expect(read).rejects.toBe(loadFailure);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fence }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a session that closes while a read still loads the history its fence asked for loses that
	// fence: the answer it waited for can no longer land.
	it("sends a fence whose load is still running when the manager closes to the sink", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { fence, read } = readPastTheCut(opened, gate.promise);
			void read.catch(() => {});
			await opened.manager.close();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fence }]);
		} finally {
			gate.resolve();
			sink.restore();
		}
	});

	// If this regresses, quitting a healthy resumed session while its automatic maintenance still loads the history a
	// projection asked for shows that projection's fence as an error, though nothing waited for its answer.
	it("drops a fence an automatic maintenance read still loads when the manager closes", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		const gate = Promise.withResolvers<void>();
		try {
			const { read } = readPastTheCut(opened, gate.promise, "maintenance");
			void read.catch(() => {});
			await opened.manager.close();
			expect(sink.reports).toEqual([]);
		} finally {
			gate.resolve();
			sink.restore();
		}
	});

	/**
	 * Reads past the cut through `read` on a manager whose loads leave the older history unread, as a session switch
	 * during the load to another session read from its newest compaction on leaves it: the retry meets a newer fence.
	 * The second load rejects. Answers every fence the reads met and the read's outcome.
	 */
	async function readAcrossASwitch(opened: OpenedFromCut, through: "withHistory" | "withHistoryAsync") {
		const fences: SessionHistoryNotLoadedError[] = [];
		const loadFailure = new Error("the switched-to session's older entries cannot be read");
		let loads = 0;
		spyOn(opened.manager, "loadHistory").mockImplementation(async () => {
			if (++loads > 1) throw loadFailure;
		});
		const readEntries = () => {
			try {
				return opened.manager.getEntries().length;
			} catch (error) {
				if (error instanceof SessionHistoryNotLoadedError) fences.push(error);
				throw error;
			}
		};
		const read =
			through === "withHistory"
				? opened.manager.withHistory(readEntries)
				: opened.manager.withHistoryAsync(async () => readEntries());
		const outcome = await read.then(
			() => undefined,
			(error: unknown) => error,
		);
		return { fences, outcome, loadFailure };
	}

	// If this regresses, a read whose retry after a session switch meets the other session's fence reports both fences:
	// the first one's read is the same read, whose outcome the second carries.
	it("reports only the newer fence where a withHistory retry after a switch meets it", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const { fences, outcome } = await readAcrossASwitch(opened, "withHistory");
			expect(fences).toHaveLength(2);
			expect(outcome).toBe(fences[1]);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fences[1] }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});

	// If this regresses, a withHistoryAsync read whose retry after a switch meets the other session's fence, whose load
	// then fails, reports both fences for one failed read.
	it("reports only the newer fence where a withHistoryAsync retry after a switch meets it and its load fails", async () => {
		const sink = captureSink();
		const opened = await openFromCut(file, dir.path());
		try {
			const { fences, outcome, loadFailure } = await readAcrossASwitch(opened, "withHistoryAsync");
			expect(fences).toHaveLength(2);
			expect(outcome).toBe(loadFailure);
			opened.manager.reportUndeliveredHistoryFailures();
			await macrotask();
			expect(sink.reports).toEqual([{ work: expect.stringContaining(LABELS.fence), error: fences[1] }]);
		} finally {
			await opened.manager.close();
			sink.restore();
		}
	});
});

/**
 * Runs `start` on `opened`, its manager opened from its cut, and closes the manager once the work holds its read of the
 * older history: a load of the entries before the cut after `fenceOnce` threw, or a read `start` makes wait on `hold`.
 * `fenceOnce` throws, at its first call only, a fence the manager records, as a read past the cut does: a read retried
 * after the close, whose load leaves the history unread, then goes on. `track` counts a fence the manager itself threw.
 * `waits`, when given, records the waits pending just before the close. Answers how many fences `start` met and how
 * many of them the close reported.
 */
async function closeWhileReading(
	opened: OpenedFromCut,
	start: (
		fenceOnce: () => void,
		hold: () => Promise<void>,
		track: (fence: SessionHistoryNotLoadedError) => void,
	) => Promise<unknown>,
	waits?: PendingWaits,
): Promise<{ fences: number; reported: number }> {
	const sink = captureSink();
	const fences: SessionHistoryNotLoadedError[] = [];
	const gate = Promise.withResolvers<void>();
	const holding = Promise.withResolvers<void>();
	const hold = async () => {
		holding.resolve();
		await gate.promise;
	};
	const fenceOnce = (): void => {
		if (fences.length > 0) return;
		const fence = meet("fence", opened) as SessionHistoryNotLoadedError;
		fences.push(fence);
		throw fence;
	};
	const track = (fence: SessionHistoryNotLoadedError): void => {
		if (!fences.includes(fence)) fences.push(fence);
	};
	const load = opened.manager.loadHistory.bind(opened.manager);
	spyOn(opened.manager, "loadHistory").mockImplementation(async reason => {
		if (fences.length > 0) await hold();
		return load(reason);
	});
	try {
		const work = start(fenceOnce, hold, track).catch(() => {});
		await Promise.race([holding.promise, work]);
		waits?.recordClose();
		await opened.manager.close();
		const reported = sink.reports.filter(report => fences.some(fence => fence === report.error)).length;
		gate.resolve();
		await work;
		return { fences: fences.length, reported };
	} finally {
		gate.resolve();
		sink.restore();
	}
}

/** A summarizer that answers at once, for a compaction whose summary these tests do not read. */
function summarizeAtOnce() {
	return spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "automatic summary",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		details: {},
	}));
}

/** The `SessionMaintenance` a real `AgentSession` runs, taken from its own call. */
function maintenanceOf(session: AgentSession): SessionMaintenance {
	let maintenance: SessionMaintenance | undefined;
	spyOn(SessionMaintenance.prototype, "abortCompaction").mockImplementationOnce(
		async function (this: SessionMaintenance) {
			maintenance = this;
		},
	);
	session.abortCompaction();
	if (!maintenance) throw new Error("Expected the session's maintenance");
	return maintenance;
}

/**
 * Appends six turns of about 1,000 tokens each after the cut: from the fixture's held entries, requests alone, a
 * compaction prepares nothing to summarize.
 */
function appendTurns(opened: OpenedFromCut): void {
	for (let n = 0; n < 6; n++) {
		opened.manager.appendMessage({ role: "user", content: `turn ${n} `.repeat(400), timestamp: Date.now() });
		opened.manager.appendMessage(assistantMessage([{ type: "text", text: `answer ${n} `.repeat(400) }], "stop"));
	}
}

/**
 * Makes the build of the `nth` route choice `TurnRecovery.chooseRoute` runs from now on meet the fence while the older
 * history is unread; the owner the caller passed goes on unchanged.
 */
function fenceRouteChoice(opened: OpenedFromCut, nth: number, fenceOnce: () => void): void {
	const choose = TurnRecovery.prototype.chooseRoute;
	let calls = 0;
	spyOn(TurnRecovery.prototype, "chooseRoute").mockImplementation(function <T extends RouteCandidate>(
		this: TurnRecovery,
		build: (guard: HistoryGuard) => RouteRequest<T>,
		owner: FenceAnswerOwner,
	) {
		const call = ++calls;
		return choose.call<
			TurnRecovery,
			[(guard: HistoryGuard) => RouteRequest<T>, FenceAnswerOwner],
			Promise<RouteAnswer<T>>
		>(
			this,
			guard => {
				if (call === nth && !opened.manager.isHistoryLoaded()) fenceOnce();
				return build(guard);
			},
			owner,
		);
	});
}

const NEW_REQUEST: UserMessage = { role: "user", content: "a new request", timestamp: 1 };

describe("who awaits the fence a compaction's read of the older history answers", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected a built-in Anthropic model");
		model = { ...bundled, contextWindow: 100_000 };
		return () => authStorage.close();
	});

	type PassStart = "route" | "prompt" | "automatic";

	/**
	 * A maintenance over `opened` with `members` for the compaction `start` runs: a route change's fit, the pass the check
	 * before a prompt runs once the stored context crosses the threshold, or an automatic pass at the threshold.
	 */
	function passOver(
		opened: OpenedFromCut,
		start: PassStart,
		members: Partial<SessionMaintenanceHost>,
	): SessionMaintenance {
		if (start !== "prompt") return maintenanceOver(opened.manager, model, modelRegistry, members);
		return maintenanceOver(
			opened.manager,
			model,
			modelRegistry,
			{ getContextBreakdown: () => ({ usedTokens: 90_000 }) as never, ...members },
			{ "compaction.asyncEnabled": false },
		);
	}

	/** Runs the compaction `start` names on `maintenance`. */
	function compactionOf(maintenance: SessionMaintenance, start: PassStart): Promise<unknown> {
		if (start === "route") return maintenance.fitContextToRoute(model);
		if (start === "prompt") return maintenance.runPrePromptCompactionIfNeeded([NEW_REQUEST]);
		return maintenance.runAutoCompaction("threshold", false, { triggerContextTokens: 90_000, owner: "maintenance" });
	}

	const PASSES: { pass: string; start: PassStart; reported: number }[] = [
		{ pass: "a route change's fit compaction", start: "route", reported: 1 },
		{ pass: "the compaction a check before a prompt runs", start: "prompt", reported: 1 },
		{ pass: "an automatic compaction", start: "automatic", reported: 0 },
	];

	// If this regresses, a session closed while the compaction a route change or a prompt awaits reads the older
	// history for its visible-only check loses that fence; or quitting during an automatic pass's check shows an error.
	it.each(PASSES)(
		"leaves the visible-only check's fence of $pass to its owner at the close",
		async ({ start, reported }) => {
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async fenceOnce => {
				let checks = 0;
				const maintenance = passOver(opened, start, {
					requiresVisibleCompaction: () => {
						// The route fit's or the prompt check's own check before its pass reads nothing; the pass's
						// check meets the fence.
						if (start !== "automatic" && ++checks === 1) return false;
						if (!opened.manager.isHistoryLoaded()) fenceOnce();
						return false;
					},
				});
				spyOn(maintenance, "contextFitsModel").mockReturnValue(false);
				return compactionOf(maintenance, start);
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, the route choice of a route change's fit compaction or of a prompt check's pass runs as the
	// session's maintenance, so a close during its read of the older history drops the fence the route change or the
	// prompt awaits; or an automatic pass's route choice runs as a caller's, so quitting during it shows an error.
	it.each(PASSES)(
		"leaves the summary route choice's fence of $pass to its owner at the close",
		async ({ start, reported }) => {
			summarizeAtOnce();
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async fenceOnce => {
				appendTurns(opened);
				const router = { choose: async () => ({ kind: "none" }) };
				const recovery = new TurnRecovery(
					{ sessionManager: opened.manager, modelRouter: () => router } as unknown as TurnRecoveryHost,
					{ deferFallbackChainValidation: true },
				);
				const maintenance = passOver(opened, start, {
					chooseSideRoute: async (models, _signal, tried, _walk, owner: FenceAnswerOwner) => {
						await recovery.chooseRoute(() => {
							if (!opened.manager.isHistoryLoaded()) fenceOnce();
							return {} as never;
						}, owner);
						return models.find(candidate => !tried.has(formatModelStringWithRouting(candidate)));
					},
				});
				spyOn(maintenance, "contextFitsModel").mockReturnValue(false);
				return compactionOf(maintenance, start);
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, quitting while an overflow recovery's compaction checks that the retried prompt fits reads
	// the older history shows that check's fence as an error, though only the automatic recovery awaited it.
	it("drops the fence of an automatic compaction's retry fit at the close", async () => {
		summarizeAtOnce();
		const opened = await openFromCut(await fixtureCopy(), dir.path());
		const run = await closeWhileReading(opened, async fenceOnce => {
			appendTurns(opened);
			const maintenance = maintenanceOver(opened.manager, model, modelRegistry);
			spyOn(maintenance, "contextFitsModel").mockImplementation(() => {
				if (!opened.manager.isHistoryLoaded()) fenceOnce();
				return true;
			});
			return maintenance.runAutoCompaction("overflow", true, { owner: "maintenance" });
		});
		expect(run).toEqual({ fences: 1, reported: 0 });
	});

	/** `model` with a context promotion to a built-in Anthropic model of a larger window. */
	function promotingModel(): Model {
		const target = modelRegistry
			.getAvailable()
			.find(
				candidate =>
					candidate.provider === "anthropic" &&
					candidate.id !== model.id &&
					(candidate.contextWindow ?? 0) > model.contextWindow!,
			);
		if (!target) throw new Error("Expected a built-in Anthropic model with a larger window");
		return { ...model, contextPromotionTarget: `${target.provider}/${target.id}` };
	}

	/**
	 * A maintenance on `promoting` whose context promotion is on, where `fenceOnce` throws in the promotion's read of
	 * the model's context while the older history is unread: the read that judges the promotion's target.
	 */
	function promotionOver(opened: OpenedFromCut, promoting: Model, fenceOnce: () => void): SessionMaintenance {
		const maintenance = maintenanceOver(
			opened.manager,
			promoting,
			modelRegistry,
			{ getContextBreakdown: () => ({ usedTokens: 90_000 }) as never },
			{ "contextPromotion.enabled": true, "compaction.asyncEnabled": false },
		);
		let judging = false;
		const resolve = maintenance.resolveContextPromotionTarget.bind(maintenance);
		spyOn(maintenance, "resolveContextPromotionTarget").mockImplementation((...args) => {
			judging = true;
			return resolve(...args);
		});
		const readReducer = opened.manager.readReducer.bind(opened.manager);
		spyOn(opened.manager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
			if (judging && reducer === modelContextReducer && !opened.manager.isHistoryLoaded()) fenceOnce();
			return (readReducer as (...args: unknown[]) => unknown)(reducer, ...rest);
		}) as typeof readReducer);
		return maintenance;
	}

	// If this regresses, a quit during the check before a prompt, while its context promotion reads the older history
	// to judge its target, drops a fence the prompt awaits.
	it("leaves the fence of the context promotion the check before a prompt judges to the prompt at the close", async () => {
		const promoting = promotingModel();
		const opened = await openFromCut(await fixtureCopy(), dir.path());
		const run = await closeWhileReading(opened, async fenceOnce =>
			promotionOver(opened, promoting, fenceOnce).runPrePromptCompactionIfNeeded([NEW_REQUEST]),
		);
		expect(run).toEqual({ fences: 1, reported: 1 });
	});

	// If this regresses, the check after a turn that overflowed its model judges its context promotion with an owner
	// other than its own: a close while it reads the older history to judge the target drops the fence the prompt's
	// recovery check awaits, or shows an error for the fence only the check a turn's end starts awaited.
	it.each([
		{ check: "the prompt's recovery check", owner: "caller" as const, reported: 1 },
		{ check: "the check a turn's end starts", owner: "maintenance" as const, reported: 0 },
	])(
		"leaves the fence of the context promotion $check judges after an overflowed turn to its owner at the close",
		async ({ owner, reported }) => {
			const promoting = promotingModel();
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async fenceOnce => {
				const overflowed: AssistantMessage = {
					...assistantMessage([], "error"),
					provider: promoting.provider,
					model: promoting.id,
					errorMessage: "prompt is too long: 213462 tokens > 200000 maximum",
				};
				return promotionOver(opened, promoting, fenceOnce).checkCompaction(overflowed, owner);
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, a quit during the check a run makes between its turns, while its visible-only check reads
	// the older history, drops a fence the run awaits.
	it("leaves the fence of the visible-only check a run makes between its turns to the run at the close", async () => {
		const opened = await openFromCut(await fixtureCopy(), dir.path());
		const run = await closeWhileReading(opened, async fenceOnce => {
			const maintenance = maintenanceOver(opened.manager, model, modelRegistry, {
				requiresVisibleCompaction: () => {
					if (!opened.manager.isHistoryLoaded()) fenceOnce();
					return false;
				},
			});
			return maintenance.maintainContextMidRun([], undefined, { willContinue: true } as never);
		});
		expect(run).toEqual({ fences: 1, reported: 1 });
	});

	// If this regresses, a quit during the check before a prompt, while it projects the visible context of a session
	// whose compaction must stay visible-only, drops a fence the prompt awaits.
	it("leaves the fence of the visible projection the check before a prompt reads to the prompt at the close", async () => {
		const resumed = await openResumedSession(await fixtureCopy(), dir.path());
		const captured = maintenanceOf(resumed.session);
		try {
			const run = await closeWhileReading(resumed, async fenceOnce => {
				spyOn(AppendOnlySystemPrompt.prototype, "replaces").mockReturnValue(true);
				const appendOnly = spyOn(openaiShared, "isAppendOnlyModel").mockReturnValue(true);
				const build = resumed.manager.buildSessionContext.bind(resumed.manager);
				spyOn(resumed.manager, "buildSessionContext").mockImplementation(options => {
					if (options?.measureOnly && options.allowOpenAiNativeCompactionReplay === false) {
						if (!resumed.manager.isHistoryLoaded()) fenceOnce();
					}
					return build(options);
				});
				// The check and the projection's read start before the first await: the session reads as visible-only
				// only for them.
				const check = captured.runPrePromptCompactionIfNeeded([NEW_REQUEST]);
				appendOnly.mockRestore();
				return check;
			});
			expect(run).toEqual({ fences: 1, reported: 1 });
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, the check a prompt runs on a turn before it that failed judges as the session's maintenance,
	// though the prompt awaits it: a close during that check's reads of the older history drops their fences.
	it("hands the check a prompt runs on a failed turn before it the prompt as its owner", async () => {
		const resumed = await openResumedSession(await fixtureCopy(), dir.path());
		try {
			const failed: AssistantMessage = { ...assistantMessage([], "error"), errorMessage: "the provider failed" };
			resumed.session.agent.replaceMessages([...resumed.session.agent.state.messages, failed]);
			const owners: FenceAnswerOwner[] = [];
			spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(async (message, owner) => {
				if (message === failed) owners.push(owner);
				return COMPACTION_CHECK_NONE;
			});
			await resumed.session.prompt("go on");
			expect(owners).toEqual(["caller"]);
		} finally {
			await resumed.close();
		}
	});

	/**
	 * A resumed session with compaction on, summarizing at once, whose model answers with `before`, then a context
	 * overflow, then text. `fenceRecovery(fenceOnce)` makes the first route choice after the overflow, the recovery
	 * compaction's summary route choice, meet the fence while the older history is unread.
	 */
	async function overflowingSession(
		before: MockResponse[] = [],
		extension?: ExtensionFactory,
	): Promise<{
		resumed: ResumedSession;
		fenceRecovery: (fenceOnce: () => void) => void;
	}> {
		summarizeAtOnce();
		let overflowed = (): void => {};
		const resumed = await openResumedSession(
			await fixtureCopy(),
			dir.path(),
			[
				...before,
				() => {
					overflowed();
					return { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" };
				},
				{ content: ["again"] },
			],
			{ extension },
		);
		cfgCompactionEnabled.override(resumed.session.settings, true);
		cfgCompactionMethodOrder.override(resumed.session.settings, ["soft"]);
		return {
			resumed,
			fenceRecovery: fenceOnce => {
				overflowed = () => fenceRouteChoice(resumed, 1, fenceOnce);
			},
		};
	}

	// If this regresses, the check after a prompt's own turn overflowed runs its recovery as the session's maintenance,
	// though the prompt waits for that recovery: a close while the recovery reads the older history drops its fence.
	it("leaves the fence of the recovery a prompt's own overflowed turn runs to the prompt at the close", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const waits = new PendingWaits();
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					fenceRecovery(fenceOnce);
					return waits.track("prompt", resumed.session.prompt("go on"));
				},
				waits,
			);
			expect({ ...run, promptWaits: waits.pendingAtClose("prompt") }).toEqual({
				fences: 1,
				reported: 1,
				promptWaits: true,
			});
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, a turn the session starts on its own (a restored subagent's interrupted turn) that overflows
	// runs its recovery as the session's maintenance, though the executor waits for idle to read the turn's result: a
	// close while the recovery reads the older history drops its fence.
	it("leaves the fence of the recovery a restored subagent's overflowed turn runs to the executor's wait for idle at the close", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const id = "restored-subagent";
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.global().register({ id, displayName: id, kind: "sub", status: "idle", session: resumed.session });
		const waits = new PendingWaits();
		waits.spy(resumed.session, "waitForIdle");
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					// The subagent's process went away before its last request was answered.
					resumed.manager.appendMessage({ role: "user", content: "an unanswered request", timestamp: Date.now() });
					fenceRecovery(fenceOnce);
					return runSubagentFollowUpTurn({
						id,
						agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
						message: "restored",
						storeMaskCwd: "/tmp",
						restore: true,
					});
				},
				waits,
			);
			expect({
				...run,
				executorWaits: waits.pendingAtClose("waitForIdle from driveSessionToResult (executor.ts)"),
			}).toEqual({ fences: 1, reported: 1, executorWaits: true });
		} finally {
			await resumed.close();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});

	/**
	 * Appends turns and then a request the session's process left unanswered, and has the session go on with that turn
	 * on its own (`restoreInterruptedTurn`): no caller waits on it when it starts. Answers once the post-turn check of
	 * the turn's error settles.
	 */
	async function restoreUnansweredTurn(resumed: ResumedSession): Promise<void> {
		const checked = Promise.withResolvers<void>();
		const check = SessionMaintenance.prototype.checkCompaction;
		spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementation(function (
			this: SessionMaintenance,
			...args
		) {
			const result = check.apply(this, args);
			if (args[0].stopReason === "error") {
				result.then(
					() => checked.resolve(),
					() => checked.resolve(),
				);
			}
			return result;
		});
		appendTurns(resumed);
		resumed.manager.appendMessage({ role: "user", content: "an unanswered request", timestamp: Date.now() });
		await resumed.session.restoreInterruptedTurn();
		await checked.promise;
	}

	// If this regresses, a post-turn check takes its owner when it starts: a wait for idle that begins while the check's
	// recovery runs does not make the recovery's load of the older history the waiter's, and a close drops its fence.
	it("leaves the fence of a post-turn recovery to a wait for idle that began during it at the close", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const waits = new PendingWaits();
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					fenceRecovery(() => {
						// The check started with no waiter: the turn is the session's own.
						void waits.track("wait for idle", resumed.session.waitForIdle()).catch(() => {});
						fenceOnce();
					});
					await restoreUnansweredTurn(resumed);
				},
				waits,
			);
			expect({ ...run, idleWaits: waits.pendingAtClose("wait for idle") }).toEqual({
				fences: 1,
				reported: 1,
				idleWaits: true,
			});
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, quitting a healthy resumed session while a post-turn compaction no caller waits on loads the
	// older history shows that load's fence as an error, though nothing waited for it.
	it("drops the fence of a post-turn recovery no caller waits on at the close, and shows no error", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const errors: string[] = [];
		resumed.session.subscribe(event => {
			if (event.type === "notice" && event.level === "error") errors.push(event.message);
		});
		try {
			const run = await closeWhileReading(resumed, async fenceOnce => {
				fenceRecovery(fenceOnce);
				await restoreUnansweredTurn(resumed);
			});
			expect({ ...run, errors }).toEqual({ fences: 1, reported: 0, errors: [] });
		} finally {
			await resumed.close();
		}
	});

	/**
	 * Holds the first route choice made from now on, a speculative handoff's, until `resume` settles, and then has its
	 * read meet the fence while the older history is unread. Answers a promise settled once that route choice is held.
	 */
	function holdFirstRouteChoice(resumed: ResumedSession, resume: Promise<void>, fenceOnce: () => void): Promise<void> {
		const reached = Promise.withResolvers<void>();
		let calls = 0;
		const choose = TurnRecovery.prototype.chooseRoute;
		spyOn(TurnRecovery.prototype, "chooseRoute").mockImplementation(async function <T extends RouteCandidate>(
			this: TurnRecovery,
			build: (guard: HistoryGuard) => RouteRequest<T>,
			owner: FenceAnswerOwner,
		) {
			const call = (read: (guard: HistoryGuard) => RouteRequest<T>) =>
				choose.call<
					TurnRecovery,
					[(guard: HistoryGuard) => RouteRequest<T>, FenceAnswerOwner],
					Promise<RouteAnswer<T>>
				>(this, read, owner);
			if (++calls > 1) return call(build);
			reached.resolve();
			await resume;
			return call(guard => {
				if (!resumed.manager.isHistoryLoaded()) fenceOnce();
				return build(guard);
			});
		});
		return reached.promise;
	}

	/** Makes `resumed`'s compaction a handoff whose speculation starts just below a 50,000-token threshold. */
	function speculateHandoffs(resumed: ResumedSession): void {
		cfgCompactionMethodOrder.override(resumed.session.settings, ["handoff"]);
		cfgCompactionThresholdTokens.override(resumed.session.settings, 50_000);
	}

	/**
	 * Starts a speculative handoff on an overflowing session (methods `["handoff"]`, its context just below a
	 * 50,000-token threshold), whose first route choice waits until the post-turn handler of the overflowed turn
	 * `prompt("go on")` starts calls `awaitSpeculation`, and then meets the fence. With `leaveSlot`, the run leaves the
	 * speculation slot (`cancelSpeculation`, as a compaction, a handoff or a rollover does) just before the handler
	 * awaits it. Answers {@link closeWhileReading}'s count for the close during that read, and whether the handler's
	 * wait on the speculation was still pending then.
	 */
	async function closeDuringSpeculativeHandoff(
		leaveSlot: boolean,
	): Promise<{ fences: number; reported: number; handlerWaits: boolean }> {
		const { resumed } = await overflowingSession();
		speculateHandoffs(resumed);
		const captured = maintenanceOf(resumed.session);
		const resumedOn = Promise.withResolvers<void>();
		const waits = new PendingWaits();
		const awaitSpeculation = SessionMaintenance.prototype.awaitSpeculation;
		spyOn(SessionMaintenance.prototype, "awaitSpeculation").mockImplementation(
			function (this: SessionMaintenance, completion) {
				if (leaveSlot) this.cancelSpeculation();
				const waiting = waits.track("awaitSpeculation", awaitSpeculation.call(this, completion));
				resumedOn.resolve();
				return waiting;
			},
		);
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					// The prompt starts once the speculation's route choice is held; the handoff reads past the cut once
					// the turn's handler resumes on it.
					const reached = holdFirstRouteChoice(resumed, resumedOn.promise, fenceOnce);
					// The context sits just below the threshold, inside the band a speculation starts in.
					captured.maybeStartSpeculativeCompaction(49_000, 100_000);
					await reached;
					return resumed.session.prompt("go on");
				},
				waits,
			);
			return { ...run, handlerWaits: waits.pendingAtClose("awaitSpeculation") };
		} finally {
			await resumed.close();
		}
	}

	// If this regresses, the loads of a speculative handoff stay the session's maintenance once the post-turn handler of
	// an overflowed turn resumes on it: a close while the handoff reads the older history drops the fence the handler
	// waits on.
	it("leaves the fence of a speculative handoff the post-turn handler resumes on to it at the close", async () => {
		expect(await closeDuringSpeculativeHandoff(false)).toEqual({ fences: 1, reported: 1, handlerWaits: true });
	});

	// If this regresses, the post-turn handler finds no speculation to wait on once the run it captured left the
	// speculation slot before the handler awaits it, though the run's handoff still reads the older history: a close
	// then drops the fence the handler waits on.
	it("leaves the fence of a speculative handoff that left the slot to the post-turn handler resuming on it at the close", async () => {
		expect(await closeDuringSpeculativeHandoff(true)).toEqual({ fences: 1, reported: 1, handlerWaits: true });
	});

	// If this regresses, the post-turn handler of an overflowed turn takes no wait on the speculative handoff it resumes
	// on until an older stop queued before it ends: a close while the handoff reads the older history, with the handler
	// still in the queue, drops the fence the handler waits on.
	it("leaves the fence of a speculative handoff to the post-turn handler queued behind an older stop at the close", async () => {
		const stopEntered = Promise.withResolvers<void>();
		const stopRelease = Promise.withResolvers<void>();
		let stops = 0;
		const { resumed } = await overflowingSession([{ content: ["an older answer"] }], pi => {
			pi.on("session_stop", async () => {
				if (++stops > 1) return;
				stopEntered.resolve();
				await stopRelease.promise;
			});
		});
		speculateHandoffs(resumed);
		const captured = maintenanceOf(resumed.session);
		const waits = new PendingWaits();
		const awaitSpeculation = SessionMaintenance.prototype.awaitSpeculation;
		spyOn(SessionMaintenance.prototype, "awaitSpeculation").mockImplementation(
			function (this: SessionMaintenance, completion) {
				return waits.track("awaitSpeculation", awaitSpeculation.call(this, completion));
			},
		);
		// The handler logs this route as it starts to wait on the handoff, before the stop queue.
		const queued = Promise.withResolvers<void>();
		const debug = logger.debug;
		spyOn(logger, "debug").mockImplementation((message, context) => {
			if (context?.route === "await-speculative-compaction") queued.resolve();
			debug(message, context);
		});
		// The older stop ends only once the session closed.
		const closed = Promise.withResolvers<void>();
		const close = resumed.manager.close.bind(resumed.manager);
		spyOn(resumed.manager, "close").mockImplementation(async () => {
			await close();
			stopRelease.resolve();
			closed.resolve();
		});
		const runs: Promise<unknown>[] = [];
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					const reached = holdFirstRouteChoice(resumed, queued.promise, fenceOnce);
					captured.maybeStartSpeculativeCompaction(49_000, 100_000);
					await reached;
					// An older run's stop holds the stop queue in its session_stop handler.
					runs.push(resumed.session.agent.prompt("an older request"));
					await stopEntered.promise;
					// A newer run overflows on the same model while the handoff runs: its handler queues behind that stop.
					runs.push(resumed.session.agent.prompt("a newer request"));
					await closed.promise;
				},
				waits,
			);
			expect({ ...run, handlerWaits: waits.pendingAtClose("awaitSpeculation") }).toEqual({
				fences: 1,
				reported: 1,
				handlerWaits: true,
			});
		} finally {
			stopRelease.resolve();
			await Promise.allSettled(runs);
			await resumed.close();
		}
	});

	// If this regresses, /retry holds no wait on the turn it starts: a host still writing the command's output has not
	// reached its own wait for idle, so a close while the retried turn's post-turn check reads the older history drops
	// that fence.
	it("leaves the fence of the recovery of a turn /retry started to the command while its output is written", async () => {
		const { resumed, fenceRecovery } = await overflowingSession([
			{ stopReason: "error", errorMessage: "the provider failed" },
		]);
		const written = Promise.withResolvers<void>();
		const waits = new PendingWaits();
		// The host's write of the command's output ends only once the session closed.
		const close = resumed.manager.close.bind(resumed.manager);
		spyOn(resumed.manager, "close").mockImplementation(async () => {
			await close();
			written.resolve();
		});
		const retry = lookupBuiltinSlashCommand("retry");
		if (!retry?.handle) throw new Error("Expected the /retry builtin");
		try {
			appendTurns(resumed);
			// The turn /retry starts again: the provider failed on it.
			await resumed.session.prompt("go on");
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					fenceRecovery(fenceOnce);
					return waits.track(
						"/retry",
						Promise.resolve(
							retry.handle!(
								{ name: "retry", args: "", text: "/retry" },
								{
									session: resumed.session,
									sessionManager: resumed.manager,
									settings: resumed.session.settings,
									cwd: "/tmp",
									output: () => written.promise,
									refreshCommands: () => {},
									reloadPlugins: async () => {},
								},
							),
						),
					);
				},
				waits,
			);
			expect({ ...run, retryWaits: waits.pendingAtClose("/retry") }).toEqual({
				fences: 1,
				reported: 1,
				retryWaits: true,
			});
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, the session's summary route choice runs an automatic compaction's read of the older history
	// as a caller's, so quitting during it shows an error.
	it.each([
		{ lambda: "chooseSideRoute", nth: 1 },
		{ lambda: "sideRouteServes", nth: 2 },
	])(
		"drops the fence of an automatic compaction's route choice through the session's $lambda at the close",
		async ({ nth }) => {
			summarizeAtOnce();
			// The look-ahead for another route runs only for a route whose provider retries rate limits itself.
			spyOn(rateLimitRetry, "supportsRateLimitRetryControl").mockReturnValue(true);
			const resumed = await openResumedSession(await fixtureCopy(), dir.path());
			// A summary of the session's own: a provider-native request has no look-ahead for another route.
			cfgCompactionMethodOrder.override(resumed.session.settings, ["soft"]);
			const captured = maintenanceOf(resumed.session);
			try {
				const run = await closeWhileReading(resumed, async fenceOnce => {
					appendTurns(resumed);
					fenceRouteChoice(resumed, nth, fenceOnce);
					return captured.runAutoCompaction("idle", false, { owner: "maintenance" });
				});
				expect(run).toEqual({ fences: 1, reported: 0 });
			} finally {
				await resumed.close();
			}
		},
	);

	// If this regresses, an awaited idle compaction holds no wait on its pass, so a close while the pass reads the older
	// history drops the fence its caller waits on; or the idle timer's start, which nothing waits on, reports it.
	it.each([
		{ start: "runIdleCompaction", reported: 1 },
		{ start: "startIdleCompaction", reported: 0 },
	] as const)(
		"answers the route choice's fence of an idle pass $start starts to its owner at the close",
		async ({ start, reported }) => {
			summarizeAtOnce();
			const resumed = await openResumedSession(await fixtureCopy(), dir.path());
			cfgCompactionMethodOrder.override(resumed.session.settings, ["soft"]);
			const waits = new PendingWaits();
			try {
				const run = await closeWhileReading(
					resumed,
					async fenceOnce => {
						appendTurns(resumed);
						fenceRouteChoice(resumed, 1, fenceOnce);
						return waits.track(start, resumed.session[start]());
					},
					waits,
				);
				// Both starts still await the pass at the close; only the awaited one holds a wait on it.
				expect({ ...run, passWaits: waits.pendingAtClose(start) }).toEqual({
					fences: 1,
					reported,
					passWaits: true,
				});
			} finally {
				await resumed.close();
			}
		},
	);

	// If this regresses, work parked behind an idle pass the idle timer started (a prompt in its maintenance cleanup
	// wait, an IRC wake waiting out the pass's history replacement) does not count as waiting on the pass: a close while
	// the pass reads the older history drops the fence the parked work waits on.
	it.each([
		{
			parked: "a prompt",
			wait: "waitForMaintenanceCleanup",
			from: "#prompt (agent-session.ts)",
			start: (session: AgentSession): Promise<unknown> => session.prompt("go on"),
		},
		{
			parked: "an IRC wake",
			wait: "waitForContextReplacement",
			from: "#runIrcWake (agent-session.ts)",
			start: (session: AgentSession): Promise<unknown> =>
				session.deliverIrcMessage({ id: "m-idle", from: "peer", to: "Main", body: "ping", ts: Date.now() }),
		},
	] as const)(
		"leaves the fence of an idle pass to $parked parked behind it at the close",
		async ({ wait, from, start }) => {
			summarizeAtOnce();
			const resumed = await openResumedSession(await fixtureCopy(), dir.path());
			cfgCompactionMethodOrder.override(resumed.session.settings, ["soft"]);
			const waits = new PendingWaits();
			waits.spy(SessionMaintenance.prototype, wait);
			const parked = `${wait} from ${from}`;
			const started: Promise<unknown>[] = [];
			try {
				const run = await closeWhileReading(
					resumed,
					async fenceOnce => {
						appendTurns(resumed);
						// The pass's summary route choice waits until the work below parks behind the pass.
						const reached = holdFirstRouteChoice(resumed, waits.reached(parked), fenceOnce);
						// The idle timer's start: only the parked work waits on the pass.
						const pass = resumed.session.startIdleCompaction();
						await reached;
						started.push(start(resumed.session).catch(() => false));
						return pass;
					},
					waits,
				);
				expect({ ...run, parkedWaits: waits.pendingAtClose(parked) }).toEqual({
					fences: 1,
					reported: 1,
					parkedWaits: true,
				});
			} finally {
				await Promise.allSettled(started);
				await resumed.close();
			}
		},
	);

	// If this regresses, an IRC wake holds no wait on the turn it runs: a close while that turn's post-turn compaction
	// reads the older history drops the fence the wake waits on before it ends.
	it("leaves the fence of the recovery an IRC wake's overflowed turn runs to the wake at the close", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const waits = new PendingWaits();
		// The wake turn's observer finishes once the wake has waited out its turn's recovery.
		const wakeEnded = Promise.withResolvers<void>();
		resumed.session.setIrcWakeTurnObserver(() => () => wakeEnded.resolve());
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					fenceRecovery(fenceOnce);
					await resumed.session.deliverIrcMessage({
						id: "m-wake",
						from: "peer",
						to: "Main",
						body: "ping",
						ts: Date.now(),
					});
					return waits.track("the wake", wakeEnded.promise);
				},
				waits,
			);
			expect({ ...run, wakeWaits: waits.pendingAtClose("the wake") }).toEqual({
				fences: 1,
				reported: 1,
				wakeWaits: true,
			});
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, the turn an agent-initiated message starts holds no wait on its recovery: a close while that
	// turn's post-turn compaction reads the older history drops the fence the send waits on.
	it("leaves the fence of the recovery an agent-initiated message's overflowed turn runs to the send at the close", async () => {
		const { resumed, fenceRecovery } = await overflowingSession();
		const waits = new PendingWaits();
		try {
			const run = await closeWhileReading(
				resumed,
				async fenceOnce => {
					appendTurns(resumed);
					fenceRecovery(fenceOnce);
					return waits.track(
						"the send",
						resumed.session.sendCustomMessage(
							{ customType: "ext-card", content: "go on", display: false, attribution: "agent" },
							{ triggerTurn: true },
						),
					);
				},
				waits,
			);
			expect({ ...run, sendWaits: waits.pendingAtClose("the send") }).toEqual({
				fences: 1,
				reported: 1,
				sendWaits: true,
			});
		} finally {
			await resumed.close();
		}
	});

	// If this regresses, an automatic handoff's route choice reads the older history as a caller's, so quitting
	// during it shows an error; or a `/handoff` closed during that read loses its fence.
	it.each([
		{ handoff: "an automatic handoff", manual: false, reported: 0 },
		{ handoff: "a manual handoff", manual: true, reported: 1 },
	])("leaves the route choice's fence of $handoff to its owner at the close", async ({ manual, reported }) => {
		const resumed = await openResumedSession(await fixtureCopy(), dir.path());
		cfgCompactionMethodOrder.override(resumed.session.settings, ["handoff"]);
		const captured = maintenanceOf(resumed.session);
		try {
			const run = await closeWhileReading(resumed, async fenceOnce => {
				appendTurns(resumed);
				fenceRouteChoice(resumed, 1, fenceOnce);
				return manual
					? resumed.session.handoff()
					: captured.runAutoCompaction("idle", false, { owner: "maintenance" });
			});
			expect(run).toEqual({ fences: 1, reported });
		} finally {
			await resumed.close();
		}
	});
});

describe("who awaits the fence a memory retain's read of the older history answers", () => {
	const RETAINS = [
		{ retain: "a forced retain", forced: true, reported: 1 },
		{ retain: "the turn-end retain cadence", forced: false, reported: 0 },
	];

	// If this regresses, quitting while Hindsight's turn-end full-session retain reads every message shows its fence
	// as an error, though only the cadence awaited it; or a `/memory enqueue` closed mid-read loses its fence.
	it.each(RETAINS)(
		"leaves the Hindsight whole retain's fence of $retain to its owner at the close",
		async ({ forced, reported }) => {
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async (fenceOnce, hold) => {
				const process = new Process(opened.manager, new FakeBank(), { retainMode: "full-session" });
				const readReducer = opened.manager.readReducer.bind(opened.manager);
				spyOn(opened.manager, "readReducer").mockImplementation(((
					reducer: unknown,
					query: unknown,
					...rest: unknown[]
				) => {
					// The retain's read of the messages since the transcript it covers meets the fence; its turn count does not.
					if (reducer === memoryTranscriptReducer && typeof query === "object" && query && "residentTail" in query)
						fenceOnce();
					return (readReducer as (...args: unknown[]) => unknown)(reducer, query, ...rest);
				}) as typeof readReducer);
				const readAll = opened.manager.readFullRetentionMessages.bind(opened.manager);
				spyOn(opened.manager, "readFullRetentionMessages").mockImplementation(async reason => {
					await hold();
					return readAll(reason);
				});
				try {
					await (forced ? process.state.forceRetainCurrentSession() : process.state.maybeRetainOnAgentEnd());
				} finally {
					process.state.dispose();
				}
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, quitting while Mnemopi's turn-end retain reads the turns before the cut shows its fence as an
	// error, though only the cadence awaited it; or a forced retain closed mid-read loses its fence.
	it.each(RETAINS)(
		"leaves the Mnemopi retain's fence of $retain to its owner at the close",
		async ({ forced, reported }) => {
			using store = TempDir.createSync("@omp-history-fence-mnemopi-");
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async (fenceOnce, hold) => {
				const settings = Settings.isolated({
					"memory.backend": "mnemopi",
					"mnemopi.scoping": "global",
					"mnemopi.dbPath": store.join("memory.db"),
					"mnemopi.noEmbeddings": true,
					"mnemopi.llmMode": "none",
					"mnemopi.retainEveryNTurns": 2,
				});
				const session = {
					sessionId: opened.manager.getSessionId(),
					settings,
					sessionManager: opened.manager,
					modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined },
					getXdevToolEntries: () => [],
					getHindsightSessionState: () => undefined,
					emitNotice: () => {},
					subscribe: () => () => {},
					refreshBaseSystemPrompt: async () => {},
					isDisposed: false,
					addDisposer: () => {},
				} as unknown as AgentSession;
				const state = new MnemopiSessionState({
					sessionId: opened.manager.getSessionId(),
					config: loadMnemopiConfig(settings, store.path()),
					session,
					lastRetainedTurn: 0,
				});
				setMnemopiSessionState(session, state);
				const readReducer = opened.manager.readReducer.bind(opened.manager);
				spyOn(opened.manager, "readReducer").mockImplementation(((reducer: unknown, ...rest: unknown[]) => {
					// The retain's turn count meets the fence and leaves the cadence to the read of the turns.
					if (reducer === memoryTranscriptReducer && !opened.manager.isHistoryLoaded()) fenceOnce();
					return (readReducer as (...args: unknown[]) => unknown)(reducer, ...rest);
				}) as typeof readReducer);
				for (const method of ["readReducerWindow", "readMaintenanceReducerWindow"] as const) {
					const read = opened.manager[method].bind(opened.manager) as (...args: unknown[]) => Promise<unknown>;
					spyOn(opened.manager, method).mockImplementation((async (...args: unknown[]) => {
						await hold();
						return read(...args);
					}) as never);
				}
				try {
					await (forced ? state.forceRetainCurrentSession({ extract: false }) : state.maybeRetainOnAgentEnd([]));
				} finally {
					await state.dispose({ consolidate: false });
				}
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, a reducer window's whole read under a read only the retain cadence awaits (its turn count)
	// answers its own fence as a caller's, so quitting during that read shows an error.
	it.each([
		{ owner: "caller", reported: 1 },
		{ owner: "maintenance", reported: 0 },
	] as const)(
		"leaves the fence of a memory window's whole read for a $owner to it at the close",
		async ({ owner, reported }) => {
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async (fenceOnce, hold) => {
				const readWindow = memoryTranscriptReducer.read;
				let met = false;
				spyOn(memoryTranscriptReducer, "read").mockImplementation((...args) => {
					if (!met) {
						met = true;
						fenceOnce();
					}
					return readWindow.apply(memoryTranscriptReducer, args);
				});
				const visit = sessionLoader.visitEntriesFromFileStream;
				spyOn(sessionLoader, "visitEntriesFromFileStream").mockImplementation(async (...args) => {
					if (met) await hold();
					return visit(...args);
				});
				return readMemoryTranscript(opened.manager, { recallTurns: 0, metadataOnly: true }, undefined, owner);
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	// If this regresses, quitting while Hindsight's turn-end `last-turn` retain reads its window's whole transcript
	// shows that read's fence as an error, though only the cadence awaited it; or a `/memory enqueue` closed during that
	// read loses its fence.
	it.each([
		{ mode: "last-turn", retain: "a forced retain", forced: true, reported: 1 },
		{ mode: "last-turn", retain: "the turn-end retain cadence", forced: false, reported: 0 },
	] as const)(
		"leaves the window read's fence of a Hindsight $mode retain on $retain to its owner at the close",
		async ({ mode, forced, reported }) => {
			const opened = await openFromCut(await fixtureCopy(), dir.path());
			const run = await closeWhileReading(opened, async (fenceOnce, hold) => {
				const process = new Process(opened.manager, new FakeBank(), { retainMode: mode });
				// The retain's first window read meets the fence where it captures the reducer's state, before its plan.
				let windows = false;
				let met = false;
				for (const method of ["readReducerWindow", "readMaintenanceReducerWindow"] as const) {
					const read = opened.manager[method].bind(opened.manager) as (...args: unknown[]) => Promise<unknown>;
					spyOn(opened.manager, method).mockImplementation(((...args: unknown[]) => {
						windows = true;
						return read(...args);
					}) as never);
				}
				const capture = sessionReducers.captureSessionReducer;
				spyOn(sessionReducers, "captureSessionReducer").mockImplementation((...args) => {
					if (windows && !met) {
						met = true;
						fenceOnce();
					}
					return capture(...args);
				});
				const visit = sessionLoader.visitEntriesFromFileStream;
				spyOn(sessionLoader, "visitEntriesFromFileStream").mockImplementation(async (...args) => {
					if (met) await hold();
					return visit(...args);
				});
				try {
					await (forced ? process.state.forceRetainCurrentSession() : process.state.maybeRetainOnAgentEnd());
				} finally {
					process.state.dispose();
				}
			});
			expect(run).toEqual({ fences: 1, reported });
		},
	);

	/** The id and the stored line of the first message before the cut of the session stored at `stored`. */
	async function firstStoredMessage(stored: string): Promise<{ id: string; start: number; bytes: number }> {
		const bytes = await Bun.file(stored).bytes();
		const decoder = new TextDecoder();
		for (let start = 0; start < bytes.length;) {
			const end = bytes.indexOf(0x0a, start);
			if (end < 0) break;
			try {
				const entry: unknown = JSON.parse(decoder.decode(bytes.subarray(start, end)));
				if (isRecord(entry) && entry.type === "message" && typeof entry.id === "string")
					return { id: entry.id, start, bytes: end + 1 - start };
			} catch {}
			start = end + 1;
		}
		throw new Error("Expected a stored message line");
	}

	// If this regresses, one of a reducer window's own whole reads (after its plan, its read of the held entries, a
	// stream the storage cannot read, or its read of the stored entries met the fence) answers its fence as a caller's
	// under a read only the session's maintenance awaits, so quitting during it shows an error; or the reverse.
	it.each(
		(["plan", "held entries", "unreadable stream", "stored entries"] as const).flatMap(site => [
			{ site, owner: "caller" as const, reported: 1 },
			{ site, owner: "maintenance" as const, reported: 0 },
		]),
	)(
		"leaves the fence of the whole read after a window's $site to a $owner read at the close",
		async ({ site, owner, reported }) => {
			const copy = await fixtureCopy();
			const stored = await firstStoredMessage(copy);
			const opened = await openFromCut(copy, dir.path());
			const readChunks = Object.getOwnPropertyDescriptor(FileSessionStorage.prototype, "readChunks");
			try {
				const run = await closeWhileReading(opened, async (fenceOnce, hold, track) => {
					let met = false;
					const visit = sessionLoader.visitEntriesFromFileStream;
					spyOn(sessionLoader, "visitEntriesFromFileStream").mockImplementation(async (...args) => {
						if (met) await hold();
						return visit(...args);
					});
					const readWindow = memoryTranscriptReducer.read;
					spyOn(memoryTranscriptReducer, "read").mockImplementation((...args) => {
						if ((site === "held entries" || site === "stored entries") && !met) {
							met = true;
							fenceOnce();
						}
						return readWindow.apply(memoryTranscriptReducer, args);
					});
					let plan: unknown;
					if (site === "plan") {
						plan = (state: never, query: never) => {
							met = true;
							fenceOnce();
							return memoryTranscriptWindow(state, query);
						};
					} else if (site === "held entries") {
						plan = () => ({ entries: [], coalesceGap: 0, byteLimit: 0 });
					} else if (site === "unreadable stream") {
						// The manager throws this fence itself, where its storage reads no chunks from an offset.
						const answer = historyError.answerHistoryFenceAsync;
						spyOn(historyError, "answerHistoryFenceAsync").mockImplementation((fence, read, who) => {
							met = true;
							track(fence);
							return answer(fence, read, who);
						});
						Object.defineProperty(FileSessionStorage.prototype, "readChunks", {
							value: undefined,
							configurable: true,
							writable: true,
						});
						plan = () => ({
							entries: [],
							coalesceGap: 0,
							byteLimit: 1 << 20,
							stream: { firstId: stored.id, order: 0, count: 1 },
						});
					} else {
						plan = () => ({
							entries: [{ id: stored.id, line: { start: stored.start, bytes: stored.bytes } }],
							coalesceGap: 0,
							byteLimit: 1 << 20,
						});
					}
					const query = { recallTurns: 0, metadataOnly: true };
					return owner === "caller"
						? opened.manager.readReducerWindow(memoryTranscriptReducer, query, plan as never)
						: opened.manager.readMaintenanceReducerWindow(
								memoryTranscriptReducer,
								query,
								plan as never,
								"maintenance",
							);
				});
				expect(run).toEqual({ fences: 1, reported });
			} finally {
				if (readChunks) Object.defineProperty(FileSessionStorage.prototype, "readChunks", readChunks);
				else Reflect.deleteProperty(FileSessionStorage.prototype, "readChunks");
			}
		},
	);
});
