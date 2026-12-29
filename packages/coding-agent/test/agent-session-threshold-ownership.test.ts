import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionMethodOrder,
	cfgCompactionThresholdTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { assistant, user } from "./session/resume-tail-fixture";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import {
	createSession,
	holdPhysicalReads,
	journalCompactions,
	lowUsageResponse,
	model,
	pauseThreshold,
	settlesWhileHeld,
	triggerReply,
	usage,
} from "./helpers/compaction-ownership";

const summary = "## Goal\nContinue from here";
const failureMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("post-turn threshold ownership", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		"abort",
		"dispose",
		"newer prompt",
		"cancel compaction",
		"close journal",
		"replace session",
		"read failure",
	] as const)(
		"%s while the threshold check waits for physical history",
		async action => {
			using dir = TempDir.createSync("@pi-threshold-read-");
			const fixture = await createSession(dir);
			const { session, manager, storage, provider, starts } = fixture;
			const threshold = pauseThreshold();
			const generation = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
			const turn =
				action === "newer prompt"
					? session.agent.prompt(user("Finish above the threshold"))
					: session.prompt("Finish above the threshold", { skipCompactionCheck: true });
			const file = manager.getSessionFile()!;
			await threshold.started;
			if (action === "newer prompt") await turn;
			const gate = holdPhysicalReads(storage);
			const manual = session.handoff().catch(failureMessage);
			let operation: Promise<unknown> | undefined;
			let independent: Promise<void> | undefined;
			const dispatchPrompt = Promise.withResolvers<void>();
			try {
				await Promise.race([
					gate.first,
					manual.then(result => {
						throw new Error(String(result));
					}),
				]);
				threshold.proceed();
				await threshold.enteredAutomaticCheck;
				gate.fail(true);
				expect(await manual).toBe("Injected physical history read failure");
				expect(await settlesWhileHeld(gate.second)).toBe(true);
				independent = manager.loadHistory();
				if (action === "abort") operation = session.abort();
				if (action === "dispose") operation = session.dispose();
				if (action === "newer prompt") {
					const admitted = Promise.withResolvers<void>();
					// Hold dispatch so only prompt admission can release the older check.
					vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockReturnValueOnce(
						dispatchPrompt.promise,
					);
					operation = session.prompt("A newer admitted prompt", {
						skipCompactionCheck: true,
						onPromptAdmitted: admitted.resolve,
					});
					expect(await settlesWhileHeld(admitted.promise)).toBe(true);
				}
				if (action === "cancel compaction") session.abortCompaction();
				if (action === "close journal") operation = manager.close();
				if (action === "replace session") operation = session.newSession();
				const settled = await settlesWhileHeld(
					action === "newer prompt" ? threshold.finished : Promise.all([operation, threshold.finished]),
				);
				if (action === "newer prompt") expect(provider.calls).toHaveLength(1);
				expect(gate.reads).toHaveBeenCalledTimes(2);
				gate.release();
				await independent;
				dispatchPrompt.resolve();
				await Promise.all([turn, operation]);
				await session.waitForIdle();
				if (action === "read failure") {
					expect({ settled, starts: starts.length }).toEqual({ settled: false, starts: 1 });
					expect(session.getContextUsage()?.tokens).toBeLessThan(40_000);
				} else {
					expect({ settled, starts: starts.length, generations: generation.mock.calls.length }).toEqual({
						settled: true,
						starts: 0,
						generations: 0,
					});
					if (action === "newer prompt") expect(provider.calls).toHaveLength(2);
				}
				await manager.flush();
				const journal = await Bun.file(file).text();
				const summaries = journal.split("\n").filter(line => line.includes('"type":"compaction"'));
				expect(summaries).toHaveLength(action === "read failure" ? 2 : 1);
			} finally {
				threshold.proceed();
				gate.fail(false);
				gate.release();
				dispatchPrompt.resolve();
				await Promise.allSettled([turn, manual, operation, independent]);
				await fixture.close();
			}
		},
		15_000,
	);

	it.each(["handoff cancelled", "empty generation", "fresh context fits", "fresh context exceeds threshold"] as const)(
		"re-evaluates once with no further prompt when %s",
		async action => {
			using dir = TempDir.createSync("@pi-threshold-recheck-");
			const fixture = await createSession(dir);
			const { session, manager, storage, provider, entries, starts } = fixture;
			const threshold = pauseThreshold();
			const generating = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<string>();
			const generation = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
			generation.mockImplementationOnce(async () => {
				generating.resolve();
				return finish.promise;
			});
			const turn = session.prompt("A real terminal turn crosses the threshold", { skipCompactionCheck: true });
			let releaseReads: (() => void) | undefined;
			let manual: Promise<unknown> | undefined;
			try {
				await Promise.race([
					threshold.started,
					turn.then(() => {
						throw new Error("No post-turn threshold check");
					}),
				]);
				const before = session.getContextUsage()?.tokens;
				expect(before).toBe(191_000);
				const gate = holdPhysicalReads(storage);
				releaseReads = () => {
					gate.fail(false);
					gate.release();
				};
				const load = vi.spyOn(manager, "loadHistory");
				manual = session.handoff().catch(failureMessage);
				await gate.first;
				threshold.proceed();
				await threshold.enteredAutomaticCheck;
				expect(load).toHaveBeenCalledTimes(1);
				gate.fail(false);
				await Promise.race([
					generating.promise,
					manual.then(result => {
						throw new Error(String(result));
					}),
				]);
				expect(await settlesWhileHeld(threshold.finished)).toBe(false);
				const staysOver = action === "fresh context exceeds threshold";
				if (action === "handoff cancelled") session.abortHandoff();
				if (staysOver) cfgCompactionThresholdTokens.override(session.settings, 15_000);
				finish.resolve(action === "empty generation" ? " " : summary);
				await manual;
				await turn;
				await session.waitForIdle();
				const after = session.getContextUsage()?.tokens;
				const autoStarts = starts.length;
				const fits = action === "fresh context fits";
				console.log("threshold settlement", { action, before, after, starts, entries: entries() });
				expect(provider.calls).toHaveLength(1);
				expect(autoStarts).toBe(fits ? 0 : 1);
				if (!staysOver) {
					expect(entries()).toBe(1);
					expect(after).toBeGreaterThan(29_000);
					expect(after).toBeLessThan(30_500);
				} else {
					expect(starts[0]).toBeGreaterThan(15_000);
					expect(starts[0]).toBeLessThan(40_000);
				}
			} finally {
				threshold.proceed();
				releaseReads?.();
				finish.resolve(summary);
				await Promise.allSettled([turn, manual]);
				await fixture.close();
			}
		},
		15_000,
	);

	it("keeps the threshold check across a second manual handoff", async () => {
		using dir = TempDir.createSync("@pi-threshold-second-handoff-");
		const { session, storage, manager, starts, provider, close } = await createSession(dir);
		const threshold = pauseThreshold();
		const read = holdPhysicalReads(storage);
		const generating = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<string>();
		const generation = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		generation.mockImplementationOnce(async () => {
			generating.resolve();
			return finish.promise;
		});
		const settledUsage: number[] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") {
				settledUsage.push(event.messages.findLast(message => message.role === "assistant")!.usage.totalTokens);
			}
		});
		const file = manager.getSessionFile()!;
		const turn = session.prompt("Turn before two manual writers", { skipCompactionCheck: true });
		let first: Promise<unknown> | undefined;
		let second: Promise<unknown> | undefined;
		let independent: Promise<void> | undefined;
		try {
			expect(await settlesWhileHeld(threshold.started)).toBe(true);
			const before = session.getContextUsage()?.tokens;
			first = session.handoff().catch(failureMessage);
			expect(await settlesWhileHeld(read.first)).toBe(true);
			threshold.proceed();
			await threshold.enteredAutomaticCheck;
			read.fail(true);
			expect(await first).toBe("Injected physical history read failure");
			expect(await settlesWhileHeld(read.second)).toBe(true);
			second = session.handoff().catch(failureMessage);
			independent = manager.loadHistory();
			read.release();
			await independent;
			expect(await settlesWhileHeld(generating.promise)).toBe(true);
			const settledDuringHandoff = await settlesWhileHeld(threshold.finished);
			session.abortHandoff();
			finish.resolve(summary);
			expect(await second).toBe("Handoff cancelled");
			expect(await settlesWhileHeld(turn)).toBe(true);
			await manager.flush();
			const journal = await Bun.file(file).text();
			expect({
				settledDuringHandoff,
				before,
				after: session.getContextUsage()?.tokens,
				starts,
				entries: journal.split("\n").filter(line => line.includes('"type":"compaction"')).length - 1,
				settledUsage,
				requests: provider.calls.length,
			}).toEqual({
				settledDuringHandoff: false,
				before: 191_000,
				after: 29_758,
				starts: [191_000],
				entries: 1,
				settledUsage: [191_000],
				requests: 1,
			});
		} finally {
			threshold.proceed();
			read.fail(false);
			read.release();
			finish.resolve(summary);
			await Promise.allSettled([turn, first, second, independent]);
			await close();
		}
	}, 15_000);

	it("keeps the newer turn's billed usage when an older check starts late", async () => {
		using dir = TempDir.createSync("@pi-threshold-late-check-");
		const { session, manager, starts, entries, provider, close } = await createSession(dir);
		const threshold = pauseThreshold();
		vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const settledUsage: number[] = [];
		session.subscribe(event => {
			if (event.type === "agent_end") {
				settledUsage.push(event.messages.findLast(message => message.role === "assistant")!.usage.totalTokens);
			}
		});
		const old = session.agent.prompt(user("Earlier threshold turn"));
		let newer: Promise<unknown> | undefined;
		const dispatchPrompt = Promise.withResolvers<void>();
		try {
			expect(await settlesWhileHeld(threshold.started)).toBe(true);
			await old;
			const admitted = Promise.withResolvers<void>();
			vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockReturnValueOnce(
				dispatchPrompt.promise,
			);
			newer = session.prompt("New prompt admitted before the older check starts", {
				skipCompactionCheck: true,
				onPromptAdmitted: admitted.resolve,
			});
			expect(await settlesWhileHeld(admitted.promise)).toBe(true);
			threshold.proceed();
			await threshold.finished;
			expect(provider.calls).toHaveLength(1);
			dispatchPrompt.resolve();
			await newer;
			await session.waitForIdle();
			await manager.loadHistory();
			expect({
				starts: starts.length,
				entries: entries(),
				settledUsage,
				requests: provider.calls.length,
			}).toEqual({ starts: 0, entries: 0, settledUsage: [20], requests: 2 });
		} finally {
			threshold.proceed();
			dispatchPrompt.resolve();
			await Promise.allSettled([old, newer]);
			await close();
		}
	}, 15_000);

	it("settles on cancellation while the optional Markdown write is held", async () => {
		const actions = ["abort", "dispose", "cancel compaction"] as const;
		const outcomes = [];
		for (const action of actions) {
			using dir = TempDir.createSync("@pi-threshold-optional-write-");
			const { session, storage, manager, starts, entries, close } = await createSession(dir);
			cfgCompactionHandoffSaveToDisk.set(session.settings, true);
			const threshold = pauseThreshold();
			const read = holdPhysicalReads(storage);
			const generating = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<string>();
			const writing = Promise.withResolvers<string>();
			const releaseWrite = Promise.withResolvers<void>();
			const generation = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
			generation.mockImplementationOnce(async () => {
				generating.resolve();
				return finish.promise;
			});
			const write = Bun.write;
			let optionalWrite: Promise<number> | undefined;
			let writtenText: string | undefined;
			vi.spyOn(Bun, "write").mockImplementation((...args) => {
				const [target] = args;
				if (typeof target === "string" && /\/handoff-[^/]+\.md\.[^/]+\.tmp$/.test(target)) {
					optionalWrite = releaseWrite.promise.then(async () => {
						const size = await Reflect.apply(write, Bun, args);
						writtenText = await Bun.file(target).text();
						return size;
					});
					writing.resolve(target);
					return optionalWrite;
				}
				return Reflect.apply(write, Bun, args);
			});
			const file = manager.getSessionFile()!;
			const turn = session.prompt("A turn that defers to manual handoff first", { skipCompactionCheck: true });
			let manual: Promise<unknown> | undefined;
			let cancellation: Promise<unknown> | undefined;
			try {
				expect(await settlesWhileHeld(threshold.started)).toBe(true);
				manual = session.handoff().catch(failureMessage);
				expect(await settlesWhileHeld(read.first)).toBe(true);
				threshold.proceed();
				await threshold.enteredAutomaticCheck;
				read.fail(false);
				expect(await settlesWhileHeld(generating.promise)).toBe(true);
				session.abortHandoff();
				finish.resolve(summary);
				expect(await manual).toBe("Handoff cancelled");
				expect(await settlesWhileHeld(writing.promise)).toBe(true);
				const target = await writing.promise;
				const entriesAtWrite = entries();
				if (action === "abort") cancellation = session.abort();
				if (action === "dispose") cancellation = session.dispose();
				if (action === "cancel compaction") session.abortCompaction();
				const [checkSettled, turnSettled, cancellationSettled] = await Promise.all([
					settlesWhileHeld(threshold.finished),
					settlesWhileHeld(turn),
					settlesWhileHeld(Promise.resolve(cancellation)),
				]);
				releaseWrite.resolve();
				await Promise.all([turn, cancellation, optionalWrite]);
				await manager.flush();
				expect(writtenText).toBe(`${summary}\n`);
				expect(await Bun.file(target.slice(0, target.lastIndexOf(".md.") + 3)).exists()).toBe(false);
				const journal = await Bun.file(file).text();
				outcomes.push({
					action,
					checkSettled,
					turnSettled,
					cancellationSettled,
					entriesAtWrite,
					starts: starts.length,
					entries: journal.split("\n").filter(line => line.includes('"type":"compaction"')).length - 1,
				});
			} finally {
				threshold.proceed();
				read.fail(false);
				read.release();
				finish.resolve(summary);
				releaseWrite.resolve();
				await Promise.allSettled([turn, manual, cancellation, optionalWrite]);
				await close();
				vi.restoreAllMocks();
			}
		}
		// The Markdown write starts after publication, so all three cancellations leave the entry in the journal.
		// With a pre-publication save, cancellation during that wait prevents the append and leaves zero entries.
		expect(outcomes).toEqual(
			actions.map(action => ({
				action,
				checkSettled: true,
				turnSettled: true,
				cancellationSettled: true,
				entriesAtWrite: 1,
				starts: 1,
				entries: 1,
			})),
		);
	}, 15_000);
});

function observeRunEnds(session: AgentSession, count: number) {
	const ended = Promise.withResolvers<void>();
	const stops: Array<{ reason: string; tokens: number }> = [];
	const unsubscribe = session.agent.subscribe(event => {
		if (event.type !== "agent_end") return;
		const reply = event.messages.findLast(message => message.role === "assistant");
		if (!reply) return;
		stops.push({ reason: reply.stopReason, tokens: reply.usage.totalTokens });
		if (stops.length === count) ended.resolve();
	});
	return { ended: ended.promise, stops, unsubscribe };
}

const retryableResponse: MockResponse = {
	stopReason: "error",
	errorMessage: "503 Service Unavailable",
	content: [],
};
function startCustomRun(session: AgentSession): Promise<boolean> {
	return session.sendCustomMessage(
		{ customType: "next-run", content: "Start a successor turn", display: true },
		{ triggerTurn: true },
	);
}

const runStarters: Array<{ name: string; start: (session: AgentSession) => Promise<unknown>; retry?: true }> = [
	{ name: "an extension turn", start: startCustomRun },
	{ name: "an extension turn with a 503 retry", start: startCustomRun, retry: true },
	{
		name: "an IRC wake",
		start: session =>
			session.deliverIrcMessage({ id: "wake", from: "peer", to: "Main", body: "Run again", ts: Date.now() }),
	},
	{
		name: "an idle background delivery",
		start: session => {
			session.yieldQueue.register<string>("job-result", {
				build: notes => ({
					role: "custom",
					customType: "job-result",
					content: notes.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			return session.yieldQueue.enqueueWithReceipt("job-result", "The background job finished");
		},
	},
	{ name: "a queued follow-up continuation", start: session => session.followUp("Continue with the follow-up") },
];

describe("post-turn run ownership", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(runStarters)(
		"drops an old threshold trigger after $name finishes",
		async ({ start, retry }) => {
			using dir = TempDir.createSync("@pi-run-ownership-");
			const { session, manager, starts, entries, provider, close } = await createSession(dir);
			cfgCompactionThresholdTokens.set(session.settings, 40_000);
			await manager.loadHistory();
			const threshold = pauseThreshold();
			const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
			const runs = observeRunEnds(session, retry ? 3 : 2);
			const original = session.agent.prompt(user("Original high-usage turn"));
			let successor: Promise<unknown> | undefined;
			try {
				await threshold.started;
				await original;
				provider.iterator = (retry ? [retryableResponse, lowUsageResponse] : [lowUsageResponse])[Symbol.iterator]();
				successor = start(session);
				await untilAborted(AbortSignal.timeout(5000), runs.ended);
				threshold.proceed();
				await Promise.all([threshold.finished, successor]);
				await session.waitForIdle();
				expect(runs.stops.map(stop => stop.reason)).toEqual(retry ? ["stop", "error", "stop"] : ["stop", "stop"]);
				expect(runs.stops.at(-1)?.tokens).toBe(20);
				expect(provider.calls).toHaveLength(retry ? 3 : 2);
				expect({
					starts,
					generated: generate.mock.calls.length,
					active: entries(),
					stored: await journalCompactions(manager),
				}).toEqual({
					starts: [],
					generated: 0,
					active: 0,
					stored: 0,
				});
			} finally {
				threshold.proceed();
				await Promise.allSettled([original, successor]);
				runs.unsubscribe();
				await close();
			}
		},
		15_000,
	);

	it("releases a superseded threshold check while its physical history read stays held", async () => {
		using dir = TempDir.createSync("@pi-run-ownership-read-");
		const { session, manager, storage, provider, starts, close } = await createSession(dir);
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		const threshold = pauseThreshold();
		const read = holdPhysicalReads(storage);
		const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const original = session.agent.prompt(user("Read before compacting"));
		let successor: Promise<unknown> | undefined;
		let reader: Promise<void> | undefined;
		try {
			await threshold.started;
			await original;
			threshold.proceed();
			expect(await settlesWhileHeld(read.first)).toBe(true);
			reader = manager.loadHistory();
			successor = startCustomRun(session);
			const released = await settlesWhileHeld(threshold.finished);
			expect(manager.isHistoryLoaded()).toBe(false);
			read.fail(false);
			await Promise.all([successor, reader, threshold.finished]);
			await session.waitForIdle();
			expect({
				released,
				calls: provider.calls.length,
				starts,
				generated: generate.mock.calls.length,
				stored: await journalCompactions(manager),
			}).toEqual({
				released: true,
				calls: 2,
				starts: [],
				generated: 0,
				stored: 0,
			});
		} finally {
			threshold.proceed();
			read.fail(false);
			read.release();
			await Promise.allSettled([original, successor, reader]);
			await close();
		}
	}, 15_000);

	it("allows a retry of the user turn to finish and compact from the recovered reply", async () => {
		using dir = TempDir.createSync("@pi-run-ownership-user-retry-");
		const { session, manager, provider, starts, close } = await createSession(dir);
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		await manager.loadHistory();
		provider.iterator = [retryableResponse, { content: [triggerReply], usage } satisfies MockResponse][
			Symbol.iterator
		]();
		const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const runs = observeRunEnds(session, 2);
		try {
			await session.prompt("Recover this user turn", { skipCompactionCheck: true });
			await session.waitForIdle();
			expect(runs.stops.map(stop => stop.reason)).toEqual(["error", "stop"]);
			expect(provider.calls).toHaveLength(2);
			expect({ starts, generated: generate.mock.calls.length, stored: await journalCompactions(manager) }).toEqual({
				starts: [191_000],
				generated: 1,
				stored: 1,
			});
		} finally {
			runs.unsubscribe();
			await close();
		}
	}, 15_000);

	it("keeps a parent's pending check when a subagent starts its own run", async () => {
		using parentDir = TempDir.createSync("@pi-run-ownership-parent-");
		using childDir = TempDir.createSync("@pi-run-ownership-child-");
		const parent = await createSession(parentDir);
		const child = await createSession(childDir, "sub");
		cfgCompactionThresholdTokens.set(parent.session.settings, 40_000);
		cfgCompactionThresholdTokens.set(child.session.settings, 40_000);
		await Promise.all([parent.manager.loadHistory(), child.manager.loadHistory()]);
		child.provider.iterator = [lowUsageResponse][Symbol.iterator]();
		const threshold = pauseThreshold();
		vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const parentTurn = parent.session.agent.prompt(user("Parent has a threshold check to finish"));
		try {
			await threshold.started;
			await parentTurn;
			await child.session.prompt("Run the child task", { skipCompactionCheck: true });
			await child.session.waitForIdle();
			threshold.proceed();
			await threshold.finished;
			await parent.session.waitForIdle();
			expect(child.provider.calls).toHaveLength(1);
			expect(child.session.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "stop",
				usage: { totalTokens: 20 },
			});
			expect(await journalCompactions(child.manager)).toBe(0);
			expect(await journalCompactions(parent.manager)).toBe(1);
		} finally {
			threshold.proceed();
			await parentTurn;
			await Promise.all([parent.close(), child.close()]);
		}
	}, 15_000);

	it("lets a manual handoff publish after a new run releases the waiting automatic check", async () => {
		using dir = TempDir.createSync("@pi-run-ownership-manual-");
		const { session, manager, provider, starts, close } = await createSession(dir);
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		await manager.loadHistory();
		const threshold = pauseThreshold();
		const generating = Promise.withResolvers<void>();
		const document = Promise.withResolvers<string>();
		const generate = vi.spyOn(compaction, "generateHandoffFromContext").mockImplementationOnce(() => {
			generating.resolve();
			return document.promise;
		});
		const turn = session.agent.prompt(user("Finish before the manual handoff"));
		let manual: Promise<unknown> | undefined;
		let successor: Promise<unknown> | undefined;
		try {
			await threshold.started;
			await turn;
			manual = session.handoff();
			expect(await settlesWhileHeld(generating.promise)).toBe(true);
			threshold.proceed();
			await threshold.enteredAutomaticCheck;
			successor = session.agent.prompt(user("Start another embedded agent run"));
			expect(await settlesWhileHeld(successor)).toBe(true);
			expect(await settlesWhileHeld(threshold.finished)).toBe(true);
			expect(await journalCompactions(manager)).toBe(0);
			document.resolve(summary);
			await expect(manual).resolves.toMatchObject({ document: summary });
			await session.waitForIdle();
			expect(provider.calls).toHaveLength(2);
			expect({ starts, generated: generate.mock.calls.length, stored: await journalCompactions(manager) }).toEqual({
				starts: [],
				generated: 1,
				stored: 1,
			});
		} finally {
			threshold.proceed();
			document.resolve(summary);
			await Promise.allSettled([turn, manual, successor]);
			await close();
		}
	}, 15_000);
});

describe("post-turn compaction extension waits", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["handoff", "remote", "memory recall"] as const)(
		"releases a held side-request callback during %s",
		async phase => {
			const method = phase === "handoff" ? "handoff" : "remote";
			using dir = TempDir.createSync("@pi-compaction-provider-transform-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, manager, close } = await createSession(
				dir,
				"main",
				undefined,
				async (context, _model, request) => {
					if (request?.sideRequest) {
						entered.resolve();
						await release.promise;
					}
					return context;
				},
				method === "remote" ? getBundledModel("anthropic", "claude-opus-5-5")! : model,
			);
			const handoff = vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
			const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected compaction request"));
			cfgCompactionMethodOrder.override(session.settings, [method]);
			if (phase === "memory recall") {
				cfgMemoryBackend.override(session.settings, "mnemopi");
				vi.spyOn(mnemopiBackend, "preCompactionContext").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					return "Late memory recall";
				});
			}
			cfgCompactionThresholdTokens.set(session.settings, 40_000);
			const actions: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "auto_compaction_start") actions.push(event.action);
			});
			const threshold = pauseThreshold();
			const turn = session.agent.prompt(user("Complete the expensive turn"));
			let abort: Promise<void> | undefined;
			try {
				await threshold.started;
				await turn;
				threshold.proceed();
				await untilAborted(AbortSignal.timeout(3_000), entered.promise);
				expect(actions).toEqual([method]);
				abort = session.abort();
				expect(await settlesWhileHeld(Promise.all([threshold.finished, abort]))).toBe(true);
				expect(await journalCompactions(manager)).toBe(0);
				release.resolve();
				await session.waitForIdle();
				expect(handoff).not.toHaveBeenCalled();
				expect(fetch).not.toHaveBeenCalled();
				expect(await journalCompactions(manager)).toBe(0);
			} finally {
				threshold.proceed();
				release.resolve();
				await Promise.allSettled([turn, threshold.finished, abort]);
				unsubscribe();
				await close();
			}
		},
		15_000,
	);

	it.each(["auto_compaction_start", "auto_compaction_end"] as const)(
		"releases a held lifecycle notification on %s",
		async event => {
			using dir = TempDir.createSync("@pi-threshold-lifecycle-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<void>();
			const { session, manager, close } = await createSession(dir, "main", api => {
				api.on("session_before_compact", () => ({ cancel: true }));
				const hold = async () => {
					entered.resolve();
					await release.promise;
					finished.resolve();
				};
				if (event === "auto_compaction_start") api.on("auto_compaction_start", hold);
				else api.on("auto_compaction_end", hold);
			});
			cfgCompactionThresholdTokens.set(session.settings, 40_000);
			const threshold = pauseThreshold();
			const turn = session.agent.prompt(user("Complete the expensive turn"));
			let abort: Promise<void> | undefined;
			try {
				await threshold.started;
				await turn;
				threshold.proceed();
				await untilAborted(AbortSignal.timeout(3_000), entered.promise);
				abort = session.abort();
				expect(await settlesWhileHeld(Promise.all([threshold.finished, abort]))).toBe(true);
				expect(await journalCompactions(manager)).toBe(0);
				release.resolve();
				await finished.promise;
			} finally {
				threshold.proceed();
				release.resolve();
				await Promise.allSettled([turn, threshold.finished, abort]);
				await close();
			}
		},
		15_000,
	);

	it.each(["newer runs", "explicit cancellation", "abort", "dispose", "session.compacting"] as const)(
		"releases a held hook on %s",
		async action => {
			using dir = TempDir.createSync("@pi-threshold-hook-");
			const entered = Promise.withResolvers<AbortSignal | undefined>();
			const releaseHook = Promise.withResolvers<void>();
			const hookFinished = Promise.withResolvers<void>();
			let hookReturned = false;
			const { session, manager, provider, close } = await createSession(dir, "main", api => {
				async function hold(signal?: AbortSignal) {
					entered.resolve(signal);
					await releaseHook.promise;
					hookReturned = true;
					hookFinished.resolve();
				}
				if (action === "session.compacting") {
					api.on("session.compacting", () => hold());
				} else {
					api.on("session_before_compact", async event => {
						await hold(event.signal);
						return {
							compaction: {
								summary,
								shortSummary: undefined,
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				}
			});
			cfgCompactionThresholdTokens.set(session.settings, 40_000);
			await manager.loadHistory();
			const threshold = pauseThreshold();
			const original = session.agent.prompt(user("Complete the expensive turn"));
			let operation: Promise<unknown> | undefined;
			try {
				await threshold.started;
				await original;
				threshold.proceed();
				const signal = await untilAborted(AbortSignal.timeout(3_000), entered.promise);
				if (action === "newer runs") {
					provider.iterator = Array.from({ length: 8 }, () => lowUsageResponse)[Symbol.iterator]();
					for (let i = 0; i < 8; i++) await session.agent.prompt(user(`Successor ${i}`));
				} else if (action === "abort") {
					operation = session.abort();
				} else if (action === "dispose") {
					operation = session.dispose();
				} else {
					session.abortCompaction();
				}
				if (action !== "session.compacting") expect(signal?.aborted).toBe(true);
				expect(await settlesWhileHeld(Promise.all([threshold.finished, operation]))).toBe(true);
				expect(hookReturned).toBe(false);
				expect(provider.calls).toHaveLength(action === "newer runs" ? 9 : 1);
				expect(await journalCompactions(manager)).toBe(0);
				releaseHook.resolve();
				await hookFinished.promise;
				await session.waitForIdle();
				expect(await journalCompactions(manager)).toBe(0);
			} finally {
				threshold.proceed();
				releaseHook.resolve();
				await Promise.allSettled([original, operation, threshold.finished]);
				await close();
			}
		},
		15_000,
	);

	it("drops the extension summary when a carry rule cancels automatic publication", async () => {
		using dir = TempDir.createSync("@pi-threshold-cancel-append-");
		const notified: string[] = [];
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_before_compact", event => ({
				compaction: {
					summary,
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
			api.on("session_compact", event => {
				notified.push(event.compactionEntry.id);
			});
		});
		const kind = "threshold-cancel-during-resume-record-test";
		let preparingAppend = false;
		let reachedCarry = false;
		registerCarryRule(kind, {
			rule: "newest",
			key: () => {
				if (preparingAppend && !reachedCarry) {
					reachedCarry = true;
					session.abortCompaction();
				}
				return "test";
			},
		});
		try {
			await manager.loadHistory();
			cfgCompactionThresholdTokens.set(session.settings, 40_000);
			manager.appendCustomEntry(kind, { tracked: true });
			for (let i = 0; i < 8; i++) {
				manager.appendMessage(user("other turn ".repeat(500)));
				manager.appendMessage(assistant("other response ".repeat(500), "anthropic"));
			}
			const append = manager.appendCompaction.bind(manager);
			vi.spyOn(manager, "appendCompaction").mockImplementation((...args) => {
				preparingAppend = true;
				try {
					return append(...args);
				} finally {
					preparingAppend = false;
				}
			});
			await session.agent.prompt(user("Complete the expensive turn"));
			await session.waitForIdle();
			expect(reachedCarry).toBe(true);
			expect({ entries: await journalCompactions(manager), notified }).toEqual({ entries: 0, notified: [] });
		} finally {
			registerCarryRule(kind, "newest");
			await close();
		}
	}, 15_000);

	it("publishes the summary returned by a normally completed hook", async () => {
		using dir = TempDir.createSync("@pi-threshold-hook-result-");
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_before_compact", event => ({
				compaction: {
					summary: "Summary supplied by the extension",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			}));
		});
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		try {
			await session.agent.prompt(user("Complete the expensive turn"));
			await session.waitForIdle();
			await manager.flush();
			const journal = Bun.JSONL.parse(await Bun.file(manager.getSessionFile()!).text());
			expect(journal.filter(entry => isRecord(entry) && entry.type === "compaction").at(-1)).toMatchObject({
				summary: "Summary supplied by the extension",
				fromExtension: true,
			});
		} finally {
			await close();
		}
	}, 15_000);

	it("reports a throwing compaction hook and still uses the regular summary", async () => {
		using dir = TempDir.createSync("@pi-threshold-hook-error-");
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_before_compact", () => {
				throw new Error("Compaction extension failed");
			});
		});
		const runner = session.extensionRunner!;
		const errors: string[] = [];
		const unsubscribe = runner.onError(event => errors.push(event.error));
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		try {
			await session.agent.prompt(user("Complete the expensive turn"));
			await session.waitForIdle();
			expect(errors).toEqual(["Compaction extension failed"]);
			expect(await journalCompactions(manager)).toBe(1);
		} finally {
			unsubscribe();
			await close();
		}
	}, 15_000);

	it("lets a detached session_compact handler finish after maintenance has returned", async () => {
		using dir = TempDir.createSync("@pi-threshold-detached-hook-");
		const entered = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<string>();
		const { session, manager, close } = await createSession(dir, "main", api => {
			api.on("session_compact", async event => {
				entered.resolve(event.compactionEntry.summary);
				await release.promise;
				finished.resolve(event.compactionEntry.summary);
			});
		});
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const run = SessionMaintenance.prototype.runAutoCompaction;
		vi.spyOn(SessionMaintenance.prototype, "runAutoCompaction").mockImplementationOnce(
			function (this: SessionMaintenance, reason, willRetry, options, visibleOnly) {
				return run.call(this, reason, willRetry, { ...options, detachPostCommit: true }, visibleOnly);
			},
		);
		const threshold = pauseThreshold();
		const turn = session.agent.prompt(user("Complete the expensive turn"));
		try {
			await threshold.started;
			await turn;
			threshold.proceed();
			expect(await untilAborted(AbortSignal.timeout(3_000), entered.promise)).toBe(summary);
			expect(await settlesWhileHeld(threshold.finished)).toBe(true);
			expect(await journalCompactions(manager)).toBe(1);
			release.resolve();
			expect(await untilAborted(AbortSignal.timeout(3_000), finished.promise)).toBe(summary);
		} finally {
			threshold.proceed();
			release.resolve();
			await Promise.allSettled([turn, threshold.finished]);
			await close();
		}
	}, 15_000);

	it("runs an unpaired tool once on direct Agent.continue and revokes the old check", async () => {
		using dir = TempDir.createSync("@pi-run-ownership-tool-tail-");
		const { session, manager, provider, close } = await createSession(dir);
		cfgCompactionThresholdTokens.set(session.settings, 40_000);
		await manager.loadHistory();
		const threshold = pauseThreshold();
		vi.spyOn(compaction, "generateHandoffFromContext").mockResolvedValue(summary);
		const toolCallId = "call-resumed-tool";
		const executions: string[] = [];
		const tool: AgentTool = {
			name: "note_tail",
			label: "Note",
			description: "Record the note",
			parameters: type({}),
			execute: async id => {
				executions.push(id);
				return { content: [{ type: "text", text: "Resumed tool result" }] };
			},
		};
		const turn = session.agent.prompt(user("Complete the expensive turn"));
		try {
			await threshold.started;
			await turn;
			const tail: AssistantMessage = {
				role: "assistant",
				api: model.api,
				model: model.id,
				provider: model.provider,
				stopReason: "toolUse",
				usage: { ...usage, input: 10, output: 1, totalTokens: 11 },
				timestamp: Date.now(),
				content: [{ type: "toolCall", id: toolCallId, name: tool.name, arguments: {} }],
			};
			manager.appendMessage(tail);
			session.agent.appendMessage(tail);
			session.agent.setTools([tool]);
			await session.agent.continue();
			threshold.proceed();
			await threshold.finished;
			await session.waitForIdle();
			expect(executions).toEqual([toolCallId]);
			expect(provider.calls).toHaveLength(2);
			expect(provider.calls[1]?.context.messages).toContainEqual(
				expect.objectContaining({
					role: "toolResult",
					toolCallId,
					content: [{ type: "text", text: "Resumed tool result" }],
				}),
			);
			expect(await journalCompactions(manager)).toBe(0);
		} finally {
			threshold.proceed();
			await Promise.allSettled([turn, threshold.finished]);
			await close();
		}
	}, 15_000);
});
