import { beforeEach, expect, describe, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
// Type-only: erased at load; the module itself loads inside the census (see its beforeEach).
import type * as ExtensionSendHoldsModule from "@oh-my-pi/pi-coding-agent/session/extension-send-holds";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { logger } from "@oh-my-pi/pi-utils";
import {
	ClassReading,
	rowTitles,
	type SendPathSites,
	type SendPathSpec,
	type Site,
	stringArguments,
} from "./extension-send-census-discovery";
import {
	CANCEL_LOG,
	card,
	type Fields,
	gateFirstModelCall,
	HOLD_LOG,
	holdContextReplacement,
	requestsContaining,
	settle,
	useExtensionSendHarness,
} from "./extension-send-holds-harness";

/**
 * The census counts every `sendCustomMessage` call itself and reads the send id each call allocates. It sees a
 * delivery in the model requests or the transcript, not in the hold API's own state, and reads the hold and
 * cancellation log. At a checkpoint every admitted id needs a delivery, a logged cancellation, or one current
 * logged hold whose release the session can fire; a driven case then fires that release and requires the delivery.
 * After every session is disposed, no send may still be held. It imports the hold API, so on a tree without one it
 * fails at once.
 */
describe("extension send census", () => {
	const h = useExtensionSendHarness();
	const { createHarness, holds, cancellations, records } = h;

	type HoldsModule = typeof ExtensionSendHoldsModule;
	let holdsModule: HoldsModule;
	let census: SendCensus;

	beforeEach(async () => {
		// The specifier is a literal, but the load must stay inside the test: a tree without the hold API must fail
		// these census cases alone, not every row in this file at import time.
		holdsModule = await import("@oh-my-pi/pi-coding-agent/session/extension-send-holds");
		const current = new SendCensus(holdsModule);
		census = current;
		// A disposal can empty the transcript a delivery was seen in: read the deliveries before it.
		h.beforeDispose.push(() => current.check());
		// After the disposals, so a send a disposal cancels, or one a disposal leaves held, is in the reading.
		h.afterDispose.push(() => {
			try {
				if (!current.skipFinalCheckpoint) current.finalCheckpoint();
			} finally {
				current.restore();
			}
		});
	});

	interface CensusAdmission {
		id: string;
		marker: string;
		session: AgentSession;
		/** The send itself, and the API that owns it: what {@link SendCensus.plantTake} acts on. */
		send: ExtensionSendHoldsModule.ExtensionSend;
		holds: InstanceType<HoldsModule["ExtensionSendHolds"]>;
	}

	interface CensusReport {
		missing: string[];
		held: Map<string, Fields>;
		delivered: Map<string, "model-input" | "transcript-append">;
		cancelled: Map<string, Fields>;
		faults: string[];
	}

	class SendCensus {
		readonly admissions: CensusAdmission[] = [];
		/** A control that plants a send no path accounts for reads the after-dispose checkpoint itself. */
		skipFinalCheckpoint = false;
		#calls = 0;
		#entering: Pick<CensusAdmission, "marker" | "session"> | undefined;
		/** Deliveries a check has seen: a later disposal may empty the transcript that showed them. */
		readonly #delivered = new Map<string, "model-input" | "transcript-append">();
		/**
		 * Each take of a send, with the length of the log at that moment: a park after it opens a new episode.
		 * `ended` marks a take that found an open episode, which is the hold it spent: the consumer owns the send
		 * from there until it delivers it, cancels it, or parks it again.
		 */
		readonly #takes: { id: string; at: number; ended: boolean }[] = [];
		readonly #spies: { mockRestore(): void }[] = [];
		readonly #releases: Record<string, string>;

		constructor(module: HoldsModule) {
			const census = this;
			this.#releases = module.EXTENSION_SEND_HOLD_RELEASES;
			const send = AgentSession.prototype.sendCustomMessage;
			this.#spies.push(
				spyOn(AgentSession.prototype, "sendCustomMessage").mockImplementation(function (
					this: AgentSession,
					...args: Parameters<AgentSession["sendCustomMessage"]>
				) {
					census.#calls++;
					const payload = args[0];
					census.#entering = {
						marker: typeof payload === "string" ? payload : String(payload.content),
						session: this,
					};
					try {
						return send.apply(this, args);
					} finally {
						census.#entering = undefined;
					}
				}),
			);
			const receive = module.ExtensionSendHolds.prototype.receive;
			this.#spies.push(
				spyOn(module.ExtensionSendHolds.prototype, "receive").mockImplementation(
					function (this: InstanceType<HoldsModule["ExtensionSendHolds"]>) {
						const allocated = receive.call(this);
						if (census.#entering) {
							census.admissions.push({
								id: allocated.id,
								send: allocated,
								holds: this,
								...census.#entering,
							});
						}
						return allocated;
					},
				),
			);
			const take = module.ExtensionSendHolds.prototype.take;
			this.#spies.push(
				spyOn(module.ExtensionSendHolds.prototype, "take").mockImplementation(
					function (this: InstanceType<HoldsModule["ExtensionSendHolds"]>, subjects) {
						for (const subject of Array.isArray(subjects) ? subjects : [subjects]) {
							const taken = this.of(subject);
							if (taken) {
								census.#takes.push({
									id: taken.id,
									at: h.debug.mock.calls.length,
									ended: taken.episode !== undefined,
								});
							}
						}
						take.call(this, subjects);
					},
				),
			);
		}

		/** Every logged hold of `marker`'s send, in order: `reason/release`, `+restored` for a restore. */
		holdsOf(marker: string): string[] {
			const id = this.idOf(marker);
			return records(HOLD_LOG)
				.filter(fields => fields.sendId === id)
				.map(fields => `${String(fields.reason)}/${String(fields.release)}${fields.restored ? "+restored" : ""}`);
		}

		/** Every session is disposed: each send is delivered or cancelled, none still held. */
		finalCheckpoint(): void {
			const report = this.accounted("after dispose");
			const held = [...report.held.keys()].map(
				id => `${id} (${this.admissions.find(admission => admission.id === id)!.marker})`,
			);
			if (held.length > 0) throw new Error(`after dispose: still held: ${held.join(", ")}`);
		}

		restore(): void {
			for (const spy of this.#spies.splice(0)) spy.mockRestore();
		}

		/**
		 * Takes a send out of its hold the way the consumer of its queue does, and delivers nothing: the send is in
		 * flight from here. A planted take, so a checkpoint that must see one needs no gate inside a consumer.
		 */
		plantTake(marker: string): void {
			const admission = this.admissions.find(candidate => candidate.marker === marker);
			if (!admission) throw new Error(`No admitted send carries ${marker}`);
			admission.holds.take(admission.send);
		}

		idOf(marker: string): string {
			const admission = this.admissions.find(candidate => candidate.marker === marker);
			if (!admission) throw new Error(`No admitted send carries ${marker}`);
			return admission.id;
		}

		check(): CensusReport {
			const log = h.debug.mock.calls
				.map((call, at) => ({ message: call[0], fields: (call[1] ?? {}) as Fields, at }))
				.filter(record => record.message === HOLD_LOG || record.message === CANCEL_LOG);
			const report: CensusReport = {
				missing: [],
				held: new Map(),
				delivered: new Map(),
				cancelled: new Map(),
				faults: [],
			};
			if (this.admissions.length !== this.#calls) {
				report.faults.push(
					`${this.#calls - this.admissions.length} sendCustomMessage call(s) allocated no send id`,
				);
			}
			for (const { id, marker, session } of this.admissions) {
				const own = log.filter(record => record.fields.sendId === id);
				const fault = (text: string) => report.faults.push(`${id} (${marker}): ${text}`);
				let previous: (typeof own)[number] | undefined;
				let cancelled = false;
				for (const record of own) {
					const { message, fields } = record;
					if (fields.session !== session.instanceKey || !("transcript" in fields)) {
						fault("a record names another session or no transcript");
					}
					if (typeof fields.sessionGeneration !== "number") fault("a record has no session generation");
					if (cancelled) fault(message === CANCEL_LOG ? "cancelled twice" : "held after its cancellation");
					if (message === CANCEL_LOG) cancelled = true;
					else {
						if (!Object.hasOwn(this.#releases, String(fields.release))) {
							fault(`held for ${String(fields.release)}, which nothing fires`);
						}
						// A recheck that finds the gate it already waits at logs nothing; a take or a restore ends that wait.
						const taken = this.#takes.some(
							take => take.id === id && take.at > (previous?.at ?? -1) && take.at <= record.at,
						);
						if (
							previous?.message === HOLD_LOG &&
							!fields.restored &&
							!taken &&
							previous.fields.reason === fields.reason &&
							previous.fields.release === fields.release
						) {
							fault(`a recheck of ${String(fields.reason)}/${String(fields.release)} logged a new episode`);
						}
					}
					previous = record;
				}
				const harness = h.harnesses.find(candidate => candidate.session === session);
				const delivered =
					harness && requestsContaining(harness.mock, marker) > 0
						? "model-input"
						: JSON.stringify(session.sessionManager.getEntries()).includes(marker)
							? "transcript-append"
							: this.#delivered.get(id);
				if (delivered) this.#delivered.set(id, delivered);
				const cancel = own.findLast(record => record.message === CANCEL_LOG);
				if (delivered && cancel) report.faults.push(`${id} (${marker}): delivered (${delivered}) and cancelled`);
				else if (delivered) report.delivered.set(id, delivered);
				else if (cancel) report.cancelled.set(id, cancel.fields);
				else if (own.length > 0) {
					const last = own.at(-1)!;
					// A take ends the episode it finds open, so the hold the log shows is spent from there: the queue's
					// consumer owns the send until it delivers it, cancels it, or parks it again. Counting that record
					// as a current hold would read a send in flight inside a consumer as one waiting at a gate.
					if (this.#takes.some(take => take.ended && take.id === id && take.at > last.at)) {
						fault("taken, no current hold");
					} else report.held.set(id, last.fields);
				} else report.missing.push(id);
			}
			return report;
		}

		/** The report, or a throw naming every send the census cannot account for. */
		accounted(checkpoint: string): CensusReport {
			const report = this.check();
			const faults = [
				...report.missing.map(id => {
					const marker = this.admissions.find(admission => admission.id === id)!.marker;
					return `${id} (${marker}): no delivery, no cancellation, no hold`;
				}),
				...report.faults,
			];
			if (faults.length > 0) throw new Error(`${checkpoint}: ${faults.join("; ")}`);
			return report;
		}
	}

	function expectHeld(marker: string, reason: string, release: string): void {
		const report = census.accounted(`${marker} held`);
		expect(report.held.get(census.idOf(marker))).toMatchObject({ reason, release });
	}

	/** Delivered at `where`, after exactly the holds `waits` names, in order. */
	function expectDelivered(marker: string, where: "model-input" | "transcript-append", waits: string[]): void {
		const report = census.accounted(`${marker} released`);
		expect(report.delivered.get(census.idOf(marker))).toBe(where);
		expect(census.holdsOf(marker)).toEqual(waits);
	}

	function plantedIn(subjects: unknown, marker: string): boolean {
		return JSON.stringify(subjects ?? null).includes(marker);
	}

	it("control: a send a planted raw queue keeps without the hold API is reported missing by its id", async () => {
		const { session } = await createHarness();
		const planted: AgentMessage[] = [];
		const park = holdsModule.ExtensionSendHolds.prototype.park;
		const parkSpy = spyOn(holdsModule.ExtensionSendHolds.prototype, "park").mockImplementation(function (
			this: InstanceType<HoldsModule["ExtensionSendHolds"]>,
			...args: Parameters<InstanceType<HoldsModule["ExtensionSendHolds"]>["park"]>
		) {
			if (!plantedIn(args[0], "PLANTED_RAW_QUEUE")) park.apply(this, args);
		});
		const queueAside = IrcBridge.prototype.queueAside;
		const asideSpy = spyOn(IrcBridge.prototype, "queueAside").mockImplementation(function (
			this: IrcBridge,
			records: AgentMessage[],
		) {
			planted.push(...records.filter(record => plantedIn(record, "PLANTED_RAW_QUEUE")));
			queueAside.call(
				this,
				records.filter(record => !plantedIn(record, "PLANTED_RAW_QUEUE")),
			);
		});
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("CONTROL_TURN");
			await gate.reached;
			expect(await session.sendCustomMessage(card("PLANTED_RAW_QUEUE"), { deliverAs: "aside" })).toBe(false);
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			parkSpy.mockRestore();
			asideSpy.mockRestore();
		}
		expect(planted).toHaveLength(1);
		const id = census.idOf("PLANTED_RAW_QUEUE");
		expect(census.check().missing).toEqual([id]);
		expect(() => census.accounted("planted raw queue")).toThrow(id);
		// No disposal finds a record no queue path knows: after it the send is still missing.
		census.skipFinalCheckpoint = true;
		await session.dispose();
		expect(() => census.finalCheckpoint()).toThrow(id);
	});

	it("control: a send a disposal leaves parked fails the after-dispose checkpoint", async () => {
		const { session } = await createHarness({ acp: true });
		const cancelHeld = spyOn(holdsModule.ExtensionSendHolds.prototype, "cancelHeld").mockImplementation(() => {});
		try {
			expect(await session.sendCustomMessage(card("LEFT_PARKED"), { triggerTurn: true })).toBe(false);
			expectHeld("LEFT_PARKED", "acp-client-owns-turns", "next-client-prompt");
			census.skipFinalCheckpoint = true;
			await session.dispose();
		} finally {
			cancelHeld.mockRestore();
		}
		expect(() => census.finalCheckpoint()).toThrow(`still held: ${census.idOf("LEFT_PARKED")} (LEFT_PARKED)`);
	});

	it("control: a planted second hold at the same gate, a hold after a cancellation and a second cancellation are faults", async () => {
		const { session } = await createHarness({ acp: true });
		expect(await session.sendCustomMessage(card("PLANTED_LOG"), { triggerTurn: true })).toBe(false);
		const id = census.idOf("PLANTED_LOG");
		const hold = holds().find(fields => fields.sendId === id)!;
		expect(census.check().faults).toEqual([]);
		logger.debug(HOLD_LOG, hold);
		expect(census.check().faults).toEqual([
			`${id} (PLANTED_LOG): a recheck of acp-client-owns-turns/next-client-prompt logged a new episode`,
		]);
		logger.debug(HOLD_LOG, { ...hold, restored: true, sessionGeneration: undefined });
		expect(census.check().faults).toContain(`${id} (PLANTED_LOG): a record has no session generation`);
		await session.dispose();
		logger.debug(HOLD_LOG, { ...hold, restored: true });
		logger.debug(CANCEL_LOG, { ...hold, why: "disposed" });
		const faults = census.check().faults;
		expect(faults).toContain(`${id} (PLANTED_LOG): held after its cancellation`);
		expect(faults).toContain(`${id} (PLANTED_LOG): cancelled twice`);
		census.skipFinalCheckpoint = true;
	});

	it("control: a hold the log still shows after its release fired is not a delivery", async () => {
		const { session } = await createHarness();
		const dropped: AgentMessage[] = [];
		const drain = IrcBridge.prototype.drainPending;
		const drainSpy = spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (
			this: IrcBridge,
			...args: Parameters<IrcBridge["drainPending"]>
		) {
			const records = drain.apply(this, args);
			dropped.push(...records.filter(record => plantedIn(record, "DROPPED_AT_POLL")));
			return records.filter(record => !plantedIn(record, "DROPPED_AT_POLL"));
		});
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("CONTROL_POLL_TURN");
			await gate.reached;
			expect(await session.sendCustomMessage(card("DROPPED_AT_POLL"), { deliverAs: "aside" })).toBe(false);
			expectHeld("DROPPED_AT_POLL", "streaming", "turn-step-boundary");
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
			drainSpy.mockRestore();
		}
		expect(dropped).toHaveLength(1);
		expect(census.check().held.has(census.idOf("DROPPED_AT_POLL"))).toBe(true);
		expect(() => expectDelivered("DROPPED_AT_POLL", "model-input", ["streaming/turn-step-boundary"])).toThrow();
	});

	it("control: a take with nothing after it ends the hold the log shows, and the census reports the send as taken", async () => {
		const { session } = await createHarness({ acp: true });
		expect(await session.sendCustomMessage(card("TAKEN_IN_FLIGHT"), { triggerTurn: true })).toBe(false);
		await settle(session);
		const id = census.idOf("TAKEN_IN_FLIGHT");
		// The same checkpoint before the take: one current hold, which is what makes the reading below the take's
		// doing and not the checkpoint's.
		expectHeld("TAKEN_IN_FLIGHT", "acp-client-owns-turns", "next-client-prompt");
		// A planted take, as the consumer of the queue the send waits in makes when it drains it: the episode is
		// over and the send is in flight inside that consumer. No gate of a real consumer is in this row, so no
		// hold another path may add can move the reading.
		census.plantTake("TAKEN_IN_FLIGHT");
		// The log is untouched: the census reads the take, not a record.
		expect(census.holdsOf("TAKEN_IN_FLIGHT")).toEqual(["acp-client-owns-turns/next-client-prompt"]);
		expect(cancellations()).toHaveLength(0);
		const report = census.check();
		expect(report.held.has(id)).toBe(false);
		expect(report.delivered.has(id)).toBe(false);
		expect(report.faults).toEqual([`${id} (TAKEN_IN_FLIGHT): taken, no current hold`]);
		expect(() => census.accounted("after a planted take")).toThrow(`${id} (TAKEN_IN_FLIGHT): taken, no current hold`);
		// A take that finds no hold open spends none. The record below puts the send back at the gate, as a restore
		// would, and the take after it leaves that record current: only the take that ended an episode counts.
		logger.debug(HOLD_LOG, holds()[0]);
		census.plantTake("TAKEN_IN_FLIGHT");
		const restored = census.check();
		expect(restored.faults).toEqual([]);
		expect(restored.held.get(id)).toMatchObject({ reason: "acp-client-owns-turns", release: "next-client-prompt" });
		// The record never left the queue the first take spent the hold of, so the client's prompt still delivers it:
		// the reading above is the in-flight window, not a lost send.
		await session.prompt("TAKEN_IN_FLIGHT_CLIENT_PROMPT");
		await settle(session);
		expectDelivered("TAKEN_IN_FLIGHT", "model-input", [
			"acp-client-owns-turns/next-client-prompt",
			// The record this row logged itself, above.
			"acp-client-owns-turns/next-client-prompt",
		]);
	});

	it("an immediate append passes with zero holds", async () => {
		const { session } = await createHarness();
		expect(await session.sendCustomMessage(card("CENSUS_IMMEDIATE_APPEND"))).toBe(false);
		const report = census.accounted("immediate append");
		expect([...report.delivered.values()]).toEqual(["transcript-append"]);
		expect(report.held.size).toBe(0);
		expect(holds()).toHaveLength(0);
		expect(cancellations()).toHaveLength(0);
	});

	/**
	 * The entries an extension send can take into a queue or a wait. The discovery case requires every entry the source
	 * has to be here, and a driven row for each in this file, titled `<entry> — …`.
	 */
	const CENSUS_CASES = [
		"queue:aside",
		"queue:steer",
		"queue:follow-up",
		"queue:next-turn",
		"queue:scheduled-next-turn",
		"queue:deferred-wake",
		// The ACP refusal re-parks what it moves when a pooled contract clears.
		"wait:acp-client-owns-turns",
		"wait:startup-extension-load",
		"wait:context-replacement",
		"wait:session-transition",
		// The dispatch's own setup waits: the image normalization of the send's record, the preparation of its turn, and
		// the usage check before that turn.
		"wait:image-normalization",
		"wait:turn-preparation",
		"wait:usage-preflight",
	];

	/** Queue entries outside the hold API, each with why no extension send waits there unparked. */
	const RAW_ENTRIES: Record<string, string> = {
		"#resumeStrandedIrcAsides: this.#irc.restorePending":
			"moves the parked wakes to the aside queue; the park after it waits them on the client's next prompt",
		"#runIrcWake: this.#irc.queueDeferredWake": "peer messages only: IRC deliveries, never extension sends",
		// A class property's arrow function: the line-based reading this one replaced named the method above it.
		"#processAgentEvent: this.agent.steer": "the session's own checkpoint reminder",
		"#emitSessionStopEvent: this.#queueHiddenNextTurnMessage": "the session's own stop-hook continuation",
		"followUp: this.agent.followUp": "a user follow-up and its image description",
		"#publishQueuedInputGroup: this.agent.steer": "a prompt's queued input group, never a sendCustomMessage",
		"#publishQueuedInputGroup: this.agent.followUp": "a prompt's queued input group, never a sendCustomMessage",
		"queueDeferredMessage: this.#queueHiddenNextTurnMessage": "a caller's own message, never a sendCustomMessage",
		"#queuePersistenceFailureMessage: this.#queueHiddenNextTurnMessage": "the session's own persistence warning",
		"abort: this.agent.followUp":
			"what an interrupt kept in the steering and follow-up queues goes back: a send keeps the wait it had there",
		"#steerAnthropicWrapUp: this.agent.steer": "the session's own wrap-up steer",
		"#queueUserMessage: this.#irc.queueAside": "user input and its companions, never a sendCustomMessage",
		"constructor: this.#irc.queueAside": "yield-queue deliveries a dispatcher built, never a sendCustomMessage",
		"#queueCustomMessage: this.#irc.queueAside": "a prompt's custom message, never a sendCustomMessage",
		"switchSession: this.#irc.restorePending":
			"a rolled-back switch restores its snapshot: each send keeps the wait it had, and the resume after it takes it",
		"#returnUncommittedAsides: this.#irc.restorePending":
			"puts back the extension asides a run polled and never committed: the restore after it waits each again, as a new episode",
	};

	const HOLD_HELPERS = ["#queueExtensionSend", "#queueIrcRecords"];
	/** Rendered through local aliases of session fields: `const irc = this.#irc; irc.queueAside(…)` is one of these. */
	const RAW_CALLEES = [
		"this.#irc.queueAside",
		"this.#irc.queueDeferredWake",
		"this.#irc.restorePending",
		"this.#queueHiddenNextTurnMessage",
		"this.agent.steer",
		"this.agent.followUp",
	];

	/** The entries an extension send can take into a queue or a wait, and the raw queue calls outside the hold API. */
	function discoverEntries(source: string): { entries: Set<string>; raw: Set<string> } {
		const reading = new ClassReading(source, "AgentSession");
		const calls = [...reading.members.keys()].flatMap(member => reading.callsIn(member));
		const entries = new Set<string>();
		for (const helper of HOLD_HELPERS) {
			// Every queue a helper declares is an entry, used or not; a used one is one too.
			const kinds = reading.parameterLiterals(helper, "queue");
			if (kinds.length === 0) throw new Error(`${helper} declares no queue parameter`);
			for (const kind of kinds) entries.add(`queue:${kind}`);
			for (const call of calls) {
				if (call.callee !== `this.${helper}`) continue;
				for (const literal of stringArguments(call)) if (kinds.includes(literal)) entries.add(`queue:${literal}`);
			}
		}
		const raw = new Set<string>();
		for (const call of calls) {
			if (HOLD_HELPERS.includes(call.member)) continue;
			// A park outside the queue helpers is a wait of its own: the dispatch's awaits, or the ACP resume's move. The
			// helpers' own parks pass their gate through, and their entries are the queues above.
			if (call.callee === "this.#extensionSends.park") entries.add(`wait:${stringArguments(call)[0] ?? "?"}`);
			if (RAW_CALLEES.includes(call.callee)) raw.add(`${call.member}: ${call.callee}`);
		}
		return { entries, raw };
	}

	/** The census entries with no driven row in `testSource`: none is titled `<entry> — …` there. */
	function undrivenEntries(testSource: string): string[] {
		const titles = rowTitles(testSource);
		return CENSUS_CASES.filter(entry => !titles.some(title => title.startsWith(`${entry} — `)));
	}

	it("every queue and wait an extension send can enter has a driven case, and every other queue call a reason", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "../../src/session/agent-session.ts")).text();
		const { entries, raw } = discoverEntries(source);
		for (const entry of entries) {
			if (!CENSUS_CASES.includes(entry)) throw new Error(`Extension send entry ${entry} needs a driven census case`);
		}
		expect([...entries].sort()).toEqual([...CENSUS_CASES].sort());
		for (const call of raw) {
			if (!Object.hasOwn(RAW_ENTRIES, call)) throw new Error(`Queue call ${call} needs the hold API or a reason`);
		}
		expect([...raw].sort()).toEqual(Object.keys(RAW_ENTRIES).sort());
		// Each entry has its driven row in this file.
		const testSource = await Bun.file(import.meta.path).text();
		expect(undrivenEntries(testSource)).toEqual([]);

		// The discovery sees what it is for: a raw queue call, one through a local alias of the queue's field, and a new
		// queue kind, each planted in the source.
		const helper = "\t#queueIrcRecords(\n";
		expect(source.split(helper)).toHaveLength(2);
		const planted = discoverEntries(
			source
				.replace('queue: "aside" | "deferred-wake",', 'queue: "aside" | "deferred-wake" | "planted-kind",')
				.replace(
					helper,
					`\t#plantedQueue(record: AgentMessage): void {\n\t\tthis.#irc.queueAside([record]);\n\t}\n\n\t#plantedAliasQueue(record: AgentMessage): void {\n\t\tconst irc = this.#irc;\n\t\tirc.queueAside([record]);\n\t}\n\n${helper}`,
				),
		);
		expect(planted.entries.has("queue:planted-kind")).toBe(true);
		expect(planted.raw.has("#plantedQueue: this.#irc.queueAside")).toBe(true);
		expect(planted.raw.has("#plantedAliasQueue: this.#irc.queueAside")).toBe(true);
		// And a queue path whose driven row is gone is reported by name.
		const steerRow = /^\tit\("queue:steer — /gm;
		expect(testSource.match(steerRow)).toHaveLength(1);
		expect(undrivenEntries(testSource.replace(steerRow, '\tit("queue:steered — '))).toEqual(["queue:steer"]);
	});

	/**
	 * The real send path. Every extension send enters at {@link AgentSession.sendCustomMessage}; the reading
	 * (extension-send-census-discovery.ts) follows the send and its record from there into each member below that the
	 * path hands one of them, under every local name either takes. A call into any other member is a site of its own,
	 * named below with why the census need not read inside it.
	 */
	const SEND_PATH: SendPathSpec = {
		entry: { member: "sendCustomMessage", params: [0] },
		followed: [
			"#sendCustomMessage",
			"#dispatchCustomMessage",
			"#queueExtensionSend",
			"#appendIdleExtensionMessage",
			"#recordWithoutTurn",
			"#parkAsideForSessionTransition",
			"#promptAgentInitiatedMessage",
			"#prepareTriggeredTurn",
		],
		sendSources: ["this.#extensionSends.receive"],
		isAccounting: key => !Object.hasOwn(SEND_PREPARATION, key),
	};

	/** A call in the send path that takes a send or its record and decides its fate. An exit names the one before it. */
	const SEND_ACCOUNTING: Record<string, string> = {
		"sendCustomMessage: this.#admitSubmission": "the admission the whole dispatch runs inside",
		"sendCustomMessage: this.#extensionSends.cancel":
			"a disposal refuses the send, or it failed before any queue took it",
		"sendCustomMessage: this.#extensionSends.park":
			"the startup-extension-load wait, logged against the session that received the send",
		"sendCustomMessage: this.#sendCustomMessage": "the dispatch, which delivers, queues or cancels the send",
		"#sendCustomMessage: this.#dispatchCustomMessage": "the dispatch, with or without a pending resume to claim",
		"#dispatchCustomMessage: this.#extensionSends.cancel":
			"the send goes with the transcript it was admitted to, or with the disposal",
		"#dispatchCustomMessage: this.#extensionSends.park":
			"the dispatch's own waits: context replacement, transition, image normalization",
		"#dispatchCustomMessage: this.#queueExtensionSend":
			"the queue helper, which parks the send on the release that queue's consumer fires",
		"#dispatchCustomMessage: this.#parkAsideForSessionTransition":
			"the transition takes the record: its commit cancels the send, its rollback restores it",
		"#dispatchCustomMessage: this.#promptAgentInitiatedMessage":
			"the turn this send asked for, which commits the record as its model input",
		"#dispatchCustomMessage: this.#recordWithoutTurn":
			"the fold into the transcript, whose append settles the send or withdraws it",
		"#dispatchCustomMessage: this.#appendIdleExtensionMessage":
			"the nextTurn and idle appends: delivered when the transcript holds the entry, withdrawn when it does not",
		"#queueExtensionSend: this.#extensionSends.park": "the hold: each queue below takes the record only after it",
		"#queueExtensionSend: this.#queueHiddenNextTurnMessage":
			"the next-turn queue, plain or with its scheduled continuation, which the park above waits the send on",
		"#queueExtensionSend: this.#irc.queueAside": "the aside queue the park above waits the send on",
		"#queueExtensionSend: this.agent.steer": "the steering queue the park above waits the send on",
		"#queueExtensionSend: this.agent.followUp": "the follow-up queue the park above waits the send on",
		"#appendIdleExtensionMessage: this.#extensionSends.settle":
			"the delivery: the transcript holds the entry the append returned",
		"#appendIdleExtensionMessage: this.#withdrawUnrecordedSend":
			"an append that recorded nothing (a writer a disposal sealed) cancels the send",
		"#recordWithoutTurn: this.#discardIrcRecords":
			"no listener records the batch: the extension sends among it are cancelled with the transcript",
		"#recordWithoutTurn: this.#inputMessagesEmitted":
			"ends each send's queue wait and hands it to the transcript append, or cancels it when no listener records it",
		"#recordWithoutTurn: emit": "the append of each record or its replacement, which settles or withdraws its send",
		"#recordWithoutTurn: this.agent.emitExternalEvent":
			"message_end appends the record: #persistMessageEnd settles the send, or withdraws it when the append fails",
		"#parkAsideForSessionTransition: this.#queueExtensionSend":
			"the aside queue, parked on the transition: its commit cancels the send, its rollback restores it",
		"#promptAgentInitiatedMessage: keepWithoutTurn":
			"folds the record without a turn, or cancels the send with a replaced transcript; a caller that keeps the record decides it",
		"#promptAgentInitiatedMessage: keepAfterError":
			"the same keep after a preflight that threw, before the throw or the refusal",
		"#promptAgentInitiatedMessage: this.#extensionSends.cancel": "the send goes with the transcript it was sent to",
		"#promptAgentInitiatedMessage: this.#extensionSends.park": "the usage-preflight wait",
		"#promptAgentInitiatedMessage: this.#prepareTriggeredTurn":
			"the turn's preparation: parked on turn-preparation, and on a failure it cancels or folds the record before it throws",
		"#promptAgentInitiatedMessage: this.#queueExtensionSend":
			"a run that started during the preparation takes the record as an aside, parked on its step boundary",
		"#promptAgentInitiatedMessage: this.#recordWithoutTurn":
			"a preparation that produced no turn folds the record into the transcript",
		"#promptAgentInitiatedMessage: this.agent.prompt": "the turn: the run commits the record as its model input",
		"#prepareTriggeredTurn: this.#extensionSends.park": "the turn-preparation wait",
		"#prepareTriggeredTurn: this.#prepareAgentStart":
			"the preparation itself (before_agent_start and the rest): the caller decides the send with what it returns",
		"#prepareTriggeredTurn: this.#extensionSends.cancel":
			"a failed preparation: the send goes with a replaced transcript",
		"#prepareTriggeredTurn: this.#recordWithoutTurn":
			"a failed preparation: the record folds into the transcript it was sent to",
	};

	/** A call that carries a send or its record without deciding its fate: no exit is accounted for by one. */
	const SEND_PREPARATION: Record<string, string> = {
		"sendCustomMessage: this.#sendsAwaitingAppend.has":
			"reads whether a fold's append decides the send; the cancel beside it is the accounting",
		"#dispatchCustomMessage: normalizeCustomMessagePayload": "normalizes the payload the record is built from",
		"#dispatchCustomMessage: appMessage.content.some":
			"reads whether the record carries an image; the park after it is the accounting",
		"#dispatchCustomMessage: this.#normalizeAgentMessageImages": "normalizes the record's images before any queue",
		"#dispatchCustomMessage: this.#extensionSends.admit": "captures the transcript the send is admitted to",
		"#dispatchCustomMessage: this.#extensionSends.bind": "binds the record, so a queue path finds the send it moves",
		"#dispatchCustomMessage: this.#extensionSends.take":
			"ends a wait; the branch after it decides where the send goes",
		"#dispatchCustomMessage: this.#turnRequestingAsides.add":
			"marks the record as asking for a turn; the queue helper after it parks the send",
		"#dispatchCustomMessage: this.#emitSessionEvent": "paints an append the line above already settled and persisted",
		"#appendIdleExtensionMessage: this.sessionManager.appendCustomMessage":
			"writes the entry; the branch after it settles the send or withdraws it",
		"#appendIdleExtensionMessage: this.sessionManager.getEntry": "reads whether the append recorded the entry",
		"#appendIdleExtensionMessage: this.agent.appendMessage": "puts the settled record in the agent's context",
		"#recordWithoutTurn: this.#prepareInputMessages": "the replacements a record's companions bring",
		"#recordWithoutTurn: this.#settleInputMessages": "settles the image description files of the batch",
		"#recordWithoutTurn: replacements?.get": "reads the replacement of one record",
		"#recordWithoutTurn: settled?.get": "reads the settled replacement of one record",
		"#recordWithoutTurn: this.#withoutTurnRecords.add":
			"marks the record as folded without a turn, for the message_end after it",
		"#recordWithoutTurn: commitRecordReceipts": "commits the background receipts of a record the append took",
		"#parkAsideForSessionTransition: this.#turnRequestingAsides.add":
			"keeps the turn request with the record; the queue helper after it parks the send",
		"#promptAgentInitiatedMessage: preparation.commit": "commits the preparation's other inputs for the prompt below",
		"#promptAgentInitiatedMessage: this.#extensionSends.take":
			"ends the usage-preflight wait as the check settles, in the check's finally",
		"#promptAgentInitiatedMessage: this.#runUsageAwarePreflightForNextModelCall().finally":
			"runs that take when the usage check settles",
		"#promptAgentInitiatedMessage: this.#turnRequestingAsides.add":
			"keeps the turn request with the record; the queue helper after it parks the send",
		"#prepareTriggeredTurn: isUserAuthoredQueuedMessage": "reads whether the record is user-authored",
		"#prepareTriggeredTurn: message.content.filter": "reads the record's images for the preparation",
		"#prepareTriggeredTurn: this.#turnPreparationCanWait":
			"reads whether the preparation can wait; the park after it is the accounting",
		"#prepareTriggeredTurn: this.#getCustomMessageTextContent": "reads the record's text for the preparation",
		"#prepareTriggeredTurn: this.#extensionSends.take":
			"ends the turn-preparation wait as the preparation settles, in its finally",
		"#prepareTriggeredTurn: this.#prepareAgentStart().finally": "runs that take when the preparation settles",
	};

	/**
	 * A write of a send or its record into anything but a local name: the session's own state (`this.#queue = record`,
	 * `this.#queue[0] = record`, `const q = this.#queue; q[0] = record`), a caller's object, or module state. The send
	 * path has none — every record reaches a queue through a call — so the controls below plant them, which is what
	 * shows this reading can fail.
	 */
	const SEND_RECORD_WRITES: Record<string, string> = {};

	/** Every exit of the send path, by the call that accounts for the send before it. */
	const SEND_EXITS: Record<string, string> = {
		"sendCustomMessage: this.#extensionSends.cancel -> return false": "a send refused by a disposing session",
		"sendCustomMessage: this.#extensionSends.cancel -> throw":
			"a send that failed before any queue took it is cancelled; the error goes on to the caller",
		"sendCustomMessage: this.#admitSubmission -> return value": "whatever the dispatch did with it",
		"sendCustomMessage: this.#admitSubmission -> throw":
			"the turn the send started has no route: the send is delivered, and the stop goes to the caller",
		"#sendCustomMessage: this.#dispatchCustomMessage -> return value":
			"the dispatch's own result, claimed resume or not",
		"#dispatchCustomMessage: this.#extensionSends.cancel -> return false":
			"the disposal and the three transcript-replaced exits",
		"#dispatchCustomMessage: this.#queueExtensionSend -> return false":
			"every queued exit: the two nextTurn branches, the two streaming asides, the steer and follow-up, and the three ACP downgrades",
		"#dispatchCustomMessage: this.#promptAgentInitiatedMessage -> return value":
			"the turn a nextTurn or a triggerTurn send started",
		"#dispatchCustomMessage: this.#appendIdleExtensionMessage -> return false":
			"the nextTurn append and the idle append, each delivered or withdrawn by the helper before its exit",
		"#dispatchCustomMessage: this.#parkAsideForSessionTransition -> return false":
			"the aside handed to the transition in progress",
		"#dispatchCustomMessage: this.#recordWithoutTurn -> return false": "the plan-mode and interrupt folds",
		"#dispatchCustomMessage: this.#recordWithoutTurn -> return value":
			"the aside branch's exit after its turn setup returned without a dispatch: the fold is the last of the four arms that place the record",
		"#queueExtensionSend: this.#extensionSends.park -> end":
			"a queue outside the declared union: the send stays parked, which the census reads as held",
		"#queueExtensionSend: this.#queueHiddenNextTurnMessage -> return nothing": "the next-turn queues, after the park",
		"#queueExtensionSend: this.#irc.queueAside -> return nothing": "the aside queue, after the park",
		"#queueExtensionSend: this.agent.steer -> return nothing": "the steering queue, after the park",
		"#queueExtensionSend: this.agent.followUp -> return nothing": "the follow-up queue, after the park",
		"#appendIdleExtensionMessage: this.#withdrawUnrecordedSend -> return false": "the withdrawn append",
		"#appendIdleExtensionMessage: this.#extensionSends.settle -> return true": "the delivered append",
		"#recordWithoutTurn: ? -> return nothing": "an empty batch: no send to account for",
		"#recordWithoutTurn: this.#discardIrcRecords -> return nothing": "the batch no listener records",
		"#recordWithoutTurn: emit -> end": "every record appended",
		"#parkAsideForSessionTransition: this.#queueExtensionSend -> end": "the aside parked on the transition",
		"#promptAgentInitiatedMessage: keepAfterError -> return value": "a preflight that threw: kept without a turn",
		"#promptAgentInitiatedMessage: keepWithoutTurn -> return false": "a refused preflight: kept without a turn",
		"#promptAgentInitiatedMessage: this.#queueExtensionSend -> return false":
			"a run that started during the preparation took the record as an aside",
		"#promptAgentInitiatedMessage: this.#recordWithoutTurn -> return false":
			"a preparation with no turn: the record folds, or a caller that keeps it decides it",
		"#promptAgentInitiatedMessage: this.agent.prompt -> return true": "the turn ran with the record as its input",
		"#prepareTriggeredTurn: this.#prepareAgentStart -> return value":
			"the preparation, which the caller dispatches or keeps",
		"#prepareTriggeredTurn: this.#recordWithoutTurn -> throw":
			"a failed preparation: the record is folded or its send cancelled before the error goes on",
	};

	/** Each followed member, with the parameters the send path hands a send or its record to. */
	const SEND_PATH_PARAMETERS: Record<string, number[]> = {
		sendCustomMessage: [0],
		"#sendCustomMessage": [0, 4],
		"#dispatchCustomMessage": [0, 4],
		"#queueExtensionSend": [0],
		"#appendIdleExtensionMessage": [0],
		"#recordWithoutTurn": [0],
		"#parkAsideForSessionTransition": [0],
		"#promptAgentInitiatedMessage": [0],
		"#prepareTriggeredTurn": [0],
	};

	function discoverSendPath(source: string): SendPathSites {
		return new ClassReading(source, "AgentSession").sendPath(SEND_PATH);
	}

	/** `source` with these fields declared in the session class: the parser refuses a private name nothing declares. */
	function withPlantedFields(source: string, ...names: string[]): string {
		const opening = /^export class AgentSession\b[^\n]*\{\n/m;
		expect(source).toMatch(opening);
		return source.replace(
			opening,
			opening => `${opening}${names.map(name => `\t${name}: unknown[] = [];\n`).join("")}`,
		);
	}

	/** `key (line …, the record through … ← …; the field through …)`: where a site is and how the send reached it. */
	function described(sites: readonly Site[]): string {
		return sites
			.map(site => {
				const how = [
					...(site.record.length > 0 ? [`the record through ${site.record.slice(-3).reverse().join(" ← ")}`] : []),
					...(site.field.length > 0 ? [`the field through ${site.field.join(" ← ")}`] : []),
				];
				return `line ${site.line}${how.length > 0 ? `, ${how.join("; ")}` : ""}`;
			})
			.join("; ");
	}

	/** The discovery, or a throw naming every site of the send path the vocabulary above does not know. */
	function requireKnownSendPath(source: string): SendPathSites {
		const found = discoverSendPath(source);
		const unknown: string[] = [];
		for (const [call, sites] of found.calls) {
			if (!Object.hasOwn(SEND_ACCOUNTING, call) && !Object.hasOwn(SEND_PREPARATION, call)) {
				unknown.push(
					`${call} takes a send or its record (${described(sites)}): name it in SEND_ACCOUNTING or SEND_PREPARATION`,
				);
			}
		}
		for (const [write, sites] of found.writes) {
			if (!Object.hasOwn(SEND_RECORD_WRITES, write)) {
				unknown.push(
					`${write} writes a record into session state (${described(sites)}): name it in SEND_RECORD_WRITES`,
				);
			}
		}
		for (const [exit, sites] of found.exits) {
			if (!Object.hasOwn(SEND_EXITS, exit)) {
				unknown.push(`${exit} is an exit no entry of SEND_EXITS accounts for (${described(sites)})`);
			}
		}
		if (unknown.length > 0) {
			throw new Error(`The real send path has sites the census does not know: ${unknown.join("; ")}`);
		}
		return found;
	}

	it("every call, write and exit of the real send path is one the census knows", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "../../src/session/agent-session.ts")).text();
		const found = requireKnownSendPath(source);
		expect([...found.calls.keys()].sort()).toEqual(
			[...Object.keys(SEND_ACCOUNTING), ...Object.keys(SEND_PREPARATION)].sort(),
		);
		expect([...found.writes.keys()].sort()).toEqual(Object.keys(SEND_RECORD_WRITES).sort());
		expect([...found.exits.keys()].sort()).toEqual(Object.keys(SEND_EXITS).sort());
		// The reading entered every member it follows, through the parameter that receives the send or its record.
		expect(Object.fromEntries(found.followed)).toEqual(SEND_PATH_PARAMETERS);
	});

	it("control: discovery reports a planted private queue, a planted record write and a planted holdless exit", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "../../src/session/agent-session.ts")).text();
		const bound = "\t\tthis.#extensionSends.bind(send, normalizedAppMessage);\n";
		const admitted = "\t\tthis.#extensionSends.admit(send);\n";
		expect(source).toContain(bound);
		expect(source).toContain(admitted);
		// A private collection keeps the record and the call returns false, with no hold API between the two: the
		// mutation Sol planted in the real send path, which the 15 census rows before this one all passed.
		const planted = withPlantedFields(source, "#plantedHoldlessQueue", "#plantedHoldlessSlot", "#plantedRefusal")
			.replace(
				bound,
				`${bound}\t\tif (this.#plantedHoldlessQueue.length === 0) {\n\t\t\tthis.#plantedHoldlessQueue.push(normalizedAppMessage);\n\t\t\treturn false;\n\t\t}\n`,
			)
			// The same without a call: the record is written straight into a field of the session's own.
			.replace(bound, `${bound}\t\tthis.#plantedHoldlessSlot = normalizedAppMessage;\n`)
			// An exit whose block accounts for nothing: the two preparations above it carry the send, they do not
			// decide it, so the census must not read them as an accounting.
			.replace(admitted, `${admitted}\t\tif (this.#plantedRefusal) return false;\n`);
		const found = discoverSendPath(planted);
		expect([...found.calls.keys()]).toContain("#dispatchCustomMessage: this.#plantedHoldlessQueue.push");
		expect([...found.exits.keys()]).toContain(
			"#dispatchCustomMessage: this.#plantedHoldlessQueue.push -> return false",
		);
		expect([...found.writes.keys()]).toContain("#dispatchCustomMessage: this.#plantedHoldlessSlot");
		expect([...found.exits.keys()]).toContain("#dispatchCustomMessage: ? -> return false");
		const reported = (() => {
			try {
				requireKnownSendPath(planted);
			} catch (error) {
				return String(error);
			}
			throw new Error("The planted send path passed: the census cannot see a queue write it does not know");
		})();
		expect(reported).toContain("#dispatchCustomMessage: this.#plantedHoldlessQueue.push takes a send or its record");
		expect(reported).toContain(
			"#dispatchCustomMessage: this.#plantedHoldlessSlot writes a record into session state",
		);
		expect(reported).toContain("#dispatchCustomMessage: ? -> return false is an exit");
		// The same reading of the unplanted source is clean: the plants are what it reports, not the method.
		expect(() => requireKnownSendPath(source)).not.toThrow();
	});

	it("control: discovery reports a record pushed into a private queue through an alias, and a write through an alias of a session field", async () => {
		const source = await Bun.file(path.join(import.meta.dir, "../../src/session/agent-session.ts")).text();
		// The streaming steer and follow-up branch: the record goes to #queueExtensionSend below this line.
		const steer = "\t\t\tthis.#allowQueuedMessageDrainRetry();\n\n\t\t\tthis.#queueExtensionSend(\n";
		expect(source.split(steer)).toHaveLength(2);
		// Sol's mutation: an alias of the record goes into a private array, and the call returns false, with no hold
		// API between the two. Every name in it is one the census has never seen.
		const viaRecordAlias = source
			.replace(
				steer,
				`\t\t\tconst held = normalizedAppMessage;\n\t\t\tplantedPrivateQueue.push(held);\n\t\t\treturn false;\n${steer}`,
			)
			.concat("\nconst plantedPrivateQueue: unknown[] = [];\n");
		// The same without a call: an index write through a local alias of a session field.
		const viaFieldAlias = withPlantedFields(source, "#plantedPrivateQueue").replace(
			steer,
			`\t\t\tconst queue = this.#plantedPrivateQueue;\n\t\t\tconst held = [normalizedAppMessage];\n\t\t\tqueue[queue.length] = held[0];\n\t\t\treturn false;\n${steer}`,
		);
		const reportOf = (planted: string): string => {
			try {
				requireKnownSendPath(planted);
			} catch (error) {
				return String(error);
			}
			throw new Error("The planted send path passed: the census cannot see a record that moves under an alias");
		};
		const viaRecord = reportOf(viaRecordAlias);
		expect(viaRecord).toContain("#dispatchCustomMessage: plantedPrivateQueue.push takes a send or its record");
		expect(viaRecord).toContain("held = normalizedAppMessage");
		expect(viaRecord).toContain("#dispatchCustomMessage: plantedPrivateQueue.push -> return false is an exit");
		const viaField = reportOf(viaFieldAlias);
		expect(viaField).toContain(
			"#dispatchCustomMessage: this.#plantedPrivateQueue[] writes a record into session state",
		);
		expect(viaField).toContain("queue = this.#plantedPrivateQueue");
		expect(viaField).toContain("held = [normalizedAppMessage]");
		expect(viaField).toContain("#dispatchCustomMessage: this.#plantedPrivateQueue[] -> return false is an exit");
		expect(() => requireKnownSendPath(source)).not.toThrow();
	});

	it("queue:aside — a streaming aside waits for the turn's step boundary, which delivers it", async () => {
		const { session } = await createHarness();
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("CENSUS_ASIDE_TURN");
			await gate.reached;
			expect(await session.sendCustomMessage(card("CENSUS_ASIDE"), { deliverAs: "aside" })).toBe(false);
			expectHeld("CENSUS_ASIDE", "streaming", "turn-step-boundary");
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
		}
		expectDelivered("CENSUS_ASIDE", "model-input", ["streaming/turn-step-boundary"]);
	});

	/** A streaming steer or follow-up: logged as held for the running turn, which releases it into its model input. */
	async function driveRunningTurnQueue(deliverAs: "steer" | "followUp", marker: string): Promise<void> {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt(`${marker}_TURN`);
			await gate.reached;
			expect(await session.sendCustomMessage(card(marker), { deliverAs })).toBe(false);
			// Held, by one logged record naming the release the running turn fires, and in no request yet.
			expectHeld(marker, "streaming", "running-turn");
			expect(census.holdsOf(marker)).toEqual(["streaming/running-turn"]);
			expect(requestsContaining(mock, marker)).toBe(0);
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
		}
		expectDelivered(marker, "model-input", ["streaming/running-turn"]);
		expect(cancellations()).toHaveLength(0);
	}

	it("queue:steer — a streaming steer waits for the running turn, which delivers it", () =>
		driveRunningTurnQueue("steer", "CENSUS_STEER"));

	it("queue:follow-up — a streaming followUp waits for the running turn, which delivers it", () =>
		driveRunningTurnQueue("followUp", "CENSUS_FOLLOW_UP"));

	it("queue:next-turn — an idle triggerTurn in an ACP session waits for the client's prompt, which delivers it", async () => {
		const { session } = await createHarness({ acp: true });
		expect(await session.sendCustomMessage(card("CENSUS_NEXT_TURN"), { triggerTurn: true })).toBe(false);
		await settle(session);
		expectHeld("CENSUS_NEXT_TURN", "acp-client-owns-turns", "next-client-prompt");
		await session.prompt("CENSUS_CLIENT_PROMPT");
		await settle(session);
		expectDelivered("CENSUS_NEXT_TURN", "model-input", ["acp-client-owns-turns/next-client-prompt"]);
	});

	it("queue:scheduled-next-turn — a streaming nextTurn with triggerTurn waits for its continuation, which delivers it", async () => {
		const { session } = await createHarness();
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("CENSUS_SCHEDULED_TURN");
			await gate.reached;
			expect(
				await session.sendCustomMessage(card("CENSUS_SCHEDULED"), { deliverAs: "nextTurn", triggerTurn: true }),
			).toBe(false);
			// The continuation this send schedules claims the record inside the send's own queue call
			// (#queueExtensionSend → #queueHiddenNextTurnMessage → #schedulePostPromptTask, which runs its task
			// inline → #takePromptNextTurnMessages → take), so the episode the park logged is spent before this call
			// returns. The send then waits out the running turn inside that continuation's setup, under no record of
			// its own: the log names the gate and its release, and the census reports the send as taken, not held.
			expect(census.holdsOf("CENSUS_SCHEDULED")).toEqual(["streaming/scheduled-continuation"]);
			expect(() => census.accounted("CENSUS_SCHEDULED queued")).toThrow(
				`${census.idOf("CENSUS_SCHEDULED")} (CENSUS_SCHEDULED): taken, no current hold`,
			);
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
		}
		expectDelivered("CENSUS_SCHEDULED", "model-input", ["streaming/scheduled-continuation"]);
	});

	it("queue:deferred-wake — a wake parked behind a pooled contract waits for the clear, whose wake turn delivers it", async () => {
		let sent = false;
		const harness = await createHarness({
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card("CENSUS_DEFERRED_WAKE"), {
					deliverAs: "aside",
					triggerTurn: true,
				});
			},
		});
		const { session } = harness;
		const yieldReached = Promise.withResolvers<void>();
		const releaseYield = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			yieldReached.resolve();
			return releaseYield.promise;
		});
		try {
			const turn = session.prompt("CENSUS_POOL_TURN");
			await yieldReached.promise;
			await turn;
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseYield.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
		}
		expectHeld("CENSUS_DEFERRED_WAKE", "pooled-contract", "pooled-contract-clear");
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		// Queued as an aside by the run it was sent from, then parked as a wake of its own behind the contract.
		expectDelivered("CENSUS_DEFERRED_WAKE", "model-input", [
			"streaming/turn-step-boundary",
			"pooled-contract/pooled-contract-clear",
		]);
	});

	it("wait:acp-client-owns-turns — a wake parked behind a pooled contract in an ACP session waits for the client's prompt after the clear, which delivers it", async () => {
		let sent = false;
		const harness = await createHarness({
			acp: true,
			onSessionStop: async () => {
				if (sent) return;
				sent = true;
				await harness.session.sendCustomMessage(card("CENSUS_ACP_WAKE"), { deliverAs: "aside", triggerTurn: true });
			},
		});
		const { session, mock } = harness;
		const yieldReached = Promise.withResolvers<void>();
		const releaseYield = Promise.withResolvers<void>();
		const yieldWait = spyOn(session, "whenWorkPoolYieldSettled").mockImplementation(() => {
			yieldReached.resolve();
			return releaseYield.promise;
		});
		try {
			const clientTurn = session.prompt("CENSUS_ACP_POOL_TURN");
			await yieldReached.promise;
			await clientTurn;
			void session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			releaseYield.resolve();
			await setImmediate();
			await settle(session);
		} finally {
			releaseYield.resolve();
			yieldWait.mockRestore();
		}
		expectHeld("CENSUS_ACP_WAKE", "pooled-contract", "pooled-contract-clear");
		// The contract clears with no client prompt in flight: the client owns turns again, and the wake moves to its
		// next prompt instead of starting one of its own.
		await session.setWorkPoolYieldItems([]);
		await settle(session);
		expectHeld("CENSUS_ACP_WAKE", "acp-client-owns-turns", "next-client-prompt");
		expect(requestsContaining(mock, "CENSUS_ACP_WAKE")).toBe(0);
		await session.prompt("CENSUS_ACP_CLIENT_PROMPT");
		await settle(session);
		expectDelivered("CENSUS_ACP_WAKE", "model-input", [
			"streaming/turn-step-boundary",
			"pooled-contract/pooled-contract-clear",
			"acp-client-owns-turns/next-client-prompt",
		]);
	});

	it("wait:startup-extension-load — a send during the startup load waits for it, logged against the session that received it", async () => {
		const { session } = await createHarness();
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CENSUS_STARTUP"));
			await loadStarted.promise;
			expectHeld("CENSUS_STARTUP", "startup-extension-load", "startup-extension-load");
			expect(holds()[0]).toMatchObject({ transcript: session.sessionManager.getSessionId() });
			releaseLoad.resolve();
			expect(await sent).toBe(false);
		} finally {
			releaseLoad.resolve();
			await sent?.catch(() => {});
		}
		expectDelivered("CENSUS_STARTUP", "transcript-append", ["startup-extension-load/startup-extension-load"]);
	});

	it("wait:context-replacement — a triggerTurn send waits out the history replacement, then its turn delivers it", async () => {
		const { session } = await createHarness();
		const compaction = holdContextReplacement(1);
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CENSUS_COMPACTION"), { triggerTurn: true });
			await setImmediate();
			expectHeld("CENSUS_COMPACTION", "context-replacement", "context-replacement");
			compaction.release();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
			await sent?.catch(() => {});
		}
		expectDelivered("CENSUS_COMPACTION", "model-input", ["context-replacement/context-replacement"]);
	});

	it("wait:session-transition — a send that waits out a /new is cancelled with the transcript it was sent to", async () => {
		const { session } = await createHarness({ persisted: true });
		const compaction = holdContextReplacement(1);
		const installed = Promise.withResolvers<void>();
		const releaseInstall = Promise.withResolvers<void>();
		const original = SessionManager.prototype.newSession;
		const install = spyOn(SessionManager.prototype, "newSession").mockImplementationOnce(async function (
			this: SessionManager,
			...args: Parameters<SessionManager["newSession"]>
		) {
			const result = await original.apply(this, args);
			installed.resolve();
			await releaseInstall.promise;
			return result;
		});
		let sent: Promise<boolean> | undefined;
		let replaced: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CENSUS_TRANSITION"), { triggerTurn: true });
			await setImmediate();
			replaced = session.newSession();
			await installed.promise;
			compaction.release();
			for (let i = 0; i < 5; i++) await setImmediate();
			expectHeld("CENSUS_TRANSITION", "session-transition", "session-transition");
			releaseInstall.resolve();
			expect(await replaced).toBe(true);
			expect(await sent).toBe(false);
			await settle(session);
		} finally {
			compaction.release();
			compaction.restore();
			releaseInstall.resolve();
			install.mockRestore();
			await replaced?.catch(() => {});
			await sent?.catch(() => {});
		}
		const report = census.accounted("CENSUS_TRANSITION released");
		expect(report.cancelled.get(census.idOf("CENSUS_TRANSITION"))).toMatchObject({ why: "transcript-replaced" });
		expect(census.holdsOf("CENSUS_TRANSITION")).toEqual([
			"context-replacement/context-replacement",
			"session-transition/session-transition",
		]);
	});

	// The dispatch's setup waits.
	it("wait:image-normalization — a send waits while its images normalize, then the turn it asked for delivers it", async () => {
		const { session } = await createHarness();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			if (images?.length) {
				reached.resolve();
				await release.promise;
			}
			return images;
		});
		// The census reads a send's marker as `String(content)`: this content reads as its text.
		const content = [
			{ type: "text" as const, text: "CENSUS_IMAGE" },
			{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" },
		];
		Object.defineProperty(content, "toString", { value: () => "CENSUS_IMAGE" });
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage({ ...card(""), content }, { triggerTurn: true });
			await reached.promise;
			expectHeld("CENSUS_IMAGE", "image-normalization", "image-normalization");
			release.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			release.resolve();
			normalize.mockRestore();
			await sent?.catch(() => {});
		}
		expectDelivered("CENSUS_IMAGE", "model-input", ["image-normalization/image-normalization"]);
	});

	it("wait:turn-preparation — a triggerTurn send waits while its turn's before_agent_start runs, then that turn delivers it", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const { session, mock } = await createHarness({
			onBeforeAgentStart: async () => {
				if (gated) return;
				gated = true;
				reached.resolve();
				await release.promise;
			},
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CENSUS_TURN_PREPARATION"), { triggerTurn: true });
			await reached.promise;
			expectHeld("CENSUS_TURN_PREPARATION", "turn-preparation", "turn-preparation");
			expect(requestsContaining(mock, "CENSUS_TURN_PREPARATION")).toBe(0);
			release.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			release.resolve();
			await sent?.catch(() => {});
		}
		expectDelivered("CENSUS_TURN_PREPARATION", "model-input", ["turn-preparation/turn-preparation"]);
	});

	it("wait:usage-preflight — a triggerTurn send waits while its usage check does, then its turn delivers it", async () => {
		const { session } = await createHarness();
		// Usage-aware fallback on: the check can wait on a quota lookup and on a fallback confirmation.
		cfgRetryUsageAwareFallback.override(session.settings, true);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = true;
		const check = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(async () => {
			if (held) {
				held = false;
				reached.resolve();
				await release.promise;
			}
			return false;
		});
		let sent: Promise<boolean> | undefined;
		try {
			sent = session.sendCustomMessage(card("CENSUS_USAGE_CHECK"), { triggerTurn: true });
			await reached.promise;
			expectHeld("CENSUS_USAGE_CHECK", "usage-preflight", "usage-preflight");
			release.resolve();
			expect(await sent).toBe(true);
			await settle(session);
		} finally {
			release.resolve();
			check.mockRestore();
			await sent?.catch(() => {});
		}
		expectDelivered("CENSUS_USAGE_CHECK", "model-input", ["usage-preflight/usage-preflight"]);
	});
});
