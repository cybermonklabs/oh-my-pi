import { beforeEach, expect, describe, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
// Type-only: erased at load; the module itself loads inside the census (see its beforeEach).
import type * as ExtensionSendHoldsModule from "@oh-my-pi/pi-coding-agent/session/extension-send-holds";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { logger } from "@oh-my-pi/pi-utils";
import { ts } from "ts-morph";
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
		/** The log position of each take that actually ended an open hold. */
		readonly #takes: { id: string; at: number }[] = [];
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
					const content = typeof payload === "string" ? payload : payload.content;
					if (!content) throw new Error("A census fixture must send a text marker");
					census.#entering = {
						marker:
							typeof content === "string"
								? content
								: content
										.filter(part => part.type === "text")
										.map(part => part.text)
										.join(""),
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
				spyOn(module.ExtensionSendHolds.prototype, "receive").mockImplementation(function (
					this: InstanceType<HoldsModule["ExtensionSendHolds"]>,
				) {
					const allocated = receive.call(this);
					if (census.#entering) {
						census.admissions.push({ id: allocated.id, send: allocated, holds: this, ...census.#entering });
					}
					return allocated;
				}),
			);
			const take = module.ExtensionSendHolds.prototype.take;
			this.#spies.push(
				spyOn(module.ExtensionSendHolds.prototype, "take").mockImplementation(function (
					this: InstanceType<HoldsModule["ExtensionSendHolds"]>,
					subjects,
				) {
					const at = h.debug.mock.calls.length;
					const open = new Set<ExtensionSendHoldsModule.ExtensionSend>();
					for (const subject of Array.isArray(subjects) ? subjects : [subjects]) {
						const send = this.of(subject);
						if (send?.episode) open.add(send);
					}
					take.call(this, subjects);
					for (const send of open) {
						if (!send.episode) census.#takes.push({ id: send.id, at });
					}
				}),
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

		/** Drives the real take operation while keeping the fixture record available for the next prompt. */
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
				else if (previous) {
					const lastHold = previous;
					if (this.#takes.some(take => take.id === id && take.at > lastHold.at)) {
						fault("taken, no current hold");
					} else report.held.set(id, lastHold.fields);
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

	it("control: a send a prompt took has no current hold until the prompt gives it back", async () => {
		const { session } = await createHarness({ acp: true });
		const marker = "TAKEN_CENSUS_CARD";
		expect(await session.sendCustomMessage(card(marker), { triggerTurn: true })).toBe(false);
		expectHeld(marker, "acp-client-owns-turns", "next-client-prompt");

		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const preparation = spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
			async () => {
				reached.resolve();
				await release.promise;
			},
		);
		const pending = session.prompt("CENSUS_PROMPT_THAT_TAKES_THE_CARD");
		try {
			await reached.promise;
			const id = census.idOf(marker);
			expect(census.check().held.has(id)).toBe(false);
			expect(() => census.accounted("prompt took next-turn input")).toThrow(
				`${id} (${marker}): taken, no current hold`,
			);
			await session.abort();
		} finally {
			release.resolve();
			preparation.mockRestore();
			await pending.catch(() => {});
		}
		expectHeld(marker, "acp-client-owns-turns", "next-client-prompt");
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
		const marker = "TAKEN_IN_FLIGHT";
		expect(await session.sendCustomMessage(card(marker), { triggerTurn: true })).toBe(false);
		await settle(session);
		const id = census.idOf(marker);
		const wait = "acp-client-owns-turns/next-client-prompt";
		expectHeld(marker, "acp-client-owns-turns", "next-client-prompt");

		census.plantTake(marker);
		expect(census.holdsOf(marker)).toEqual([wait]);
		expect(cancellations()).toHaveLength(0);
		const report = census.check();
		expect(report.held.has(id)).toBe(false);
		expect(report.delivered.has(id)).toBe(false);
		expect(report.faults).toEqual([`${id} (${marker}): taken, no current hold`]);
		expect(() => census.accounted("after a planted take")).toThrow(`${id} (${marker}): taken, no current hold`);

		// Plant a later hold log, then drive a take with no open episode. This take spends no hold.
		logger.debug(HOLD_LOG, holds()[0]);
		census.plantTake(marker);
		expectHeld(marker, "acp-client-owns-turns", "next-client-prompt");
		// The real prompt still has the original record available and delivers it.
		await session.prompt("CENSUS_CLIENT_AFTER_PLANTED_TAKE");
		await settle(session);
		expectDelivered(marker, "model-input", [wait, wait]);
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

	it("an idle nextTurn send without triggerTurn appends without a model request", async () => {
		const { session, mock } = await createHarness();
		const marker = "CENSUS_IDLE_NEXT_TURN";
		expect(await session.sendCustomMessage(card(marker), { deliverAs: "nextTurn" })).toBe(false);
		expectDelivered(marker, "transcript-append", []);
		expect(mock.calls).toHaveLength(0);
	});

	/** The driven case of each entry below; the discovery case requires one for every entry the source has. */
	const CENSUS_CASES = [
		"queue:aside",
		"queue:steer",
		"queue:follow-up",
		"queue:next-turn",
		"queue:scheduled-next-turn",
		"queue:deferred-wake",
		"queue:excluded-row",
		// The pooled-wake row drives the wait for the idle delivery window.
		"wait:streaming",
		"wait:image-normalization",
		"wait:usage-preflight",
		// The ACP refusal re-parks what it moves: the row "a wake parked behind a pooled contract in an ACP
		// session is delivered by the first client prompt after the contract clears" drives it end to end.
		"wait:acp-client-owns-turns",
		"wait:startup-extension-load",
		"wait:context-replacement",
		"wait:session-transition",
	];

	/** Queue entries outside the hold API, each with why no extension send waits there unparked. */
	const RAW_ENTRIES: Record<string, string> = {
		"#transferExtensionWakesToClient: this.#irc.restorePending":
			"keeps the IRC records in order after transferring extension sends to the client's next prompt",
		"#openIdleDeliveryWindow: this.#irc.restorePending":
			"keeps the IRC records in order while extension sends wait in the wake's compaction path",
		"#parkHeldPeerWakes: this.#irc.queueDeferredWake": "peer records the bridge built",
		"#startIrcWake: this.#irc.queueDeferredWake": "peer records the bridge built",
		"#wakeForIrc: this.#irc.queueIdleWake": "the park immediately before the enqueue names the idle delivery window",
		"#trackAgentEvent: this.agent.steer": "the session's own checkpoint reminder",
		"#emitSessionStopEvent: this.#queueHiddenNextTurnMessage": "the session's own stop-hook continuation",
		"followUp: this.agent.followUp": "a user follow-up and its image description",
		"#pushQueuedUserMessage: this.agent.steer": "a prompt's queued input group",
		"#pushQueuedUserMessage: this.agent.followUp": "a prompt's queued input group",
		"queueDeferredMessage: this.#queueHiddenNextTurnMessage": "a caller's own message",
		"abort: this.agent.followUp": "the preceding park assigns restored messages to the running turn",
		"#steerAnthropicWrapUp: this.agent.steer": "the session's own wrap-up steer",
		"#queueUserMessage: this.#irc.queueAside": "user input and its companions",
		"#queueCustomMessage: this.#irc.queueAside": "a prompt's custom message",
		"#queueCustomMessage: this.agent.followUp": "a prompt's custom message and its companions",
		"#queueCustomMessage: this.agent.steer": "a prompt's custom message and its companions",
		"switchSession: this.#irc.restorePending": "a rolled-back switch puts back its snapshot in the same order",
		"#returnUncommittedAsides: this.#irc.restorePending":
			"returns polled records whose commit receipt never fired, then restores their hold episodes",
	};

	const SESSION_SOURCE = path.join(import.meta.dir, "../../src/session/agent-session.ts");
	const HOLD_HELPERS = ["#queueExtensionSend", "#queueIrcRecords"];
	const RAW_CALLEES = [
		"this.#irc.queueAside",
		"this.#irc.queueDeferredWake",
		"this.#irc.queueIdleWake",
		"this.#irc.restorePending",
		"this.#queueHiddenNextTurnMessage",
		"this.agent.steer",
		"this.agent.followUp",
	];

	function sessionClass(source: string): ts.ClassDeclaration {
		const file = ts.createSourceFile("agent-session.ts", source, ts.ScriptTarget.Latest, true);
		const session = file.statements.find(
			(node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "AgentSession",
		);
		if (!session) throw new Error("The census could not find the AgentSession class");
		return session;
	}

	function sessionMethod(session: ts.ClassDeclaration, name: string): ts.MethodDeclaration {
		const method = session.members.find(
			(node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText() === name,
		);
		if (!method) throw new Error(`The census could not find AgentSession.${name}`);
		return method;
	}

	function visit(node: ts.Node, inspect: (node: ts.Node) => void): void {
		inspect(node);
		node.forEachChild(child => visit(child, inspect));
	}

	function queueKinds(node: ts.Expression): string[] {
		if (ts.isStringLiteralLike(node)) return [node.text];
		if (ts.isConditionalExpression(node)) return [...queueKinds(node.whenTrue), ...queueKinds(node.whenFalse)];
		throw new Error(`The census could not read the queue at ${node.getText()}`);
	}

	/** Queue and wait entries and the raw calls outside the helpers that park them. */
	function discoverEntries(source: string): { entries: Set<string>; raw: Set<string> } {
		const session = sessionClass(source);
		const entries = new Set<string>();
		const raw = new Set<string>();
		for (const helper of HOLD_HELPERS) {
			const parameters = sessionMethod(session, helper).parameters;
			const type = parameters.find(parameter => parameter.name.getText() === "queue")?.type;
			if (!type) throw new Error(`${helper} declares no queue parameter`);
			for (const kind of ts.isUnionTypeNode(type) ? type.types : [type]) {
				if (!ts.isLiteralTypeNode(kind) || !ts.isStringLiteral(kind.literal)) {
					throw new Error(`${helper} has a queue kind the census cannot read: ${kind.getText()}`);
				}
				entries.add(`queue:${kind.literal.text}`);
			}
		}
		for (const member of session.members) {
			const method = ts.isConstructorDeclaration(member) ? "constructor" : member.name?.getText();
			visit(member, node => {
				if (!ts.isCallExpression(node)) return;
				const callee = node.expression.getText();
				if (HOLD_HELPERS.some(helper => callee === `this.${helper}`)) {
					for (const kind of queueKinds(node.arguments[1]!)) entries.add(`queue:${kind}`);
				}
				if (!method || HOLD_HELPERS.includes(method)) return;
				if (callee === "this.#extensionSends.park") {
					for (const reason of queueKinds(node.arguments[1]!)) entries.add(`wait:${reason}`);
				}
				if (RAW_CALLEES.includes(callee)) raw.add(`${method}: ${callee}`);
			});
		}
		return { entries, raw };
	}

	function requireKnownEntries(source: string): { entries: Set<string>; raw: Set<string> } {
		const found = discoverEntries(source);
		const unknown: string[] = [];
		for (const entry of found.entries) {
			if (!CENSUS_CASES.includes(entry)) unknown.push(`Extension send entry ${entry} needs a driven census case`);
		}
		for (const call of found.raw) {
			if (!Object.hasOwn(RAW_ENTRIES, call)) unknown.push(`Queue call ${call} needs the hold API or a reason`);
		}
		if (unknown.length > 0) throw new Error(unknown.join("\n"));
		return found;
	}

	it("every queue and wait an extension send can enter has a driven case, and every other queue call a reason", async () => {
		const source = await Bun.file(SESSION_SOURCE).text();
		const queue = 'queue: "aside" | "deferred-wake",';
		const helper = "\n\t#queueIrcRecords(";
		expect(source).toContain(queue);
		expect(source).toContain(helper);
		const planted = source
			.replace(queue, 'queue: "aside" | "deferred-wake" | "planted-kind",')
			.replace(
				helper,
				`\n\t#plantedQueue(record: AgentMessage): void {\n\t\tthis.#irc.queueAside([record]);\n\t}\n${helper}`,
			);
		expect(() => requireKnownEntries(planted)).toThrow(
			/Extension send entry queue:planted-kind needs a driven census case\nQueue call #plantedQueue: this\.#irc\.queueAside needs the hold API or a reason/,
		);

		const { entries, raw } = requireKnownEntries(source);
		expect([...entries].sort()).toEqual([...CENSUS_CASES].sort());
		expect([...raw].sort()).toEqual(Object.keys(RAW_ENTRIES).sort());
	});

	/** The send entry, dispatch and the helpers that complete or withdraw its direct append. */
	const SEND_PATH_METHODS = [
		"sendCustomMessage",
		"#sendCustomMessage",
		"#dispatchCustomMessage",
		"#appendIdleExtensionMessage",
		"#appendExtensionRecord",
		"#withdrawUnrecordedSend",
	];
	const SEND_SUBJECTS: Record<string, true> = {
		send: true,
		message: true,
		messages: true,
		appMessage: true,
		normalizedAppMessage: true,
		normalizedPayload: true,
		record: true,
		records: true,
		group: true,
		entryId: true,
	};

	/** These calls decide the send's fate, or hand it to the path that does. */
	const SEND_ACCOUNTING: Record<string, string> = {
		"sendCustomMessage: this.#admitSubmission": "dispatch after any move, reload or startup wait",
		"sendCustomMessage: this.#extensionSends.cancel": "refused by disposal, or failed outside a queue or fold",
		"#sendCustomMessage: this.#dispatchCustomMessage": "dispatch with or without a pending resume to claim",
		"#dispatchCustomMessage: this.#extensionSends.cancel": "disposal after the context replacement wait",
		"#dispatchCustomMessage: this.#extensionSendIsCurrent":
			"waits for a transition when required, then cancels stale or disposed sends",
		"#dispatchCustomMessage: this.#queueExtensionSend": "queues and parks the send on its consumer's release",
		"#dispatchCustomMessage: this.#parkAsideForSessionTransition":
			"lets the in-flight transition cancel the send or resume its aside",
		"#dispatchCustomMessage: this.#promptAgentInitiatedMessage": "starts a turn or places the send without a turn",
		"#dispatchCustomMessage: this.#recordWithoutTurn": "hands the fold to the queued message-end append",
		"#dispatchCustomMessage: this.#appendIdleExtensionMessage": "verifies the idle or nextTurn append",
		"#appendIdleExtensionMessage: this.#appendExtensionRecord": "settles or withdraws after checking the transcript",
		"#appendExtensionRecord: this.#withdrawUnrecordedSend": "cancels a send the transcript did not retain",
		"#appendExtensionRecord: this.#extensionSends.settle": "settles after the verified append",
		"#withdrawUnrecordedSend: this.#extensionSends.outstanding": "only an outstanding send needs withdrawal",
		"#withdrawUnrecordedSend: this.#extensionSends.cancel": "cancels after removing the record from live context",
	};

	/** These calls can carry a send or its record, without accounting for an exit. */
	const SEND_PREPARATION: Record<string, string> = {
		"sendCustomMessage: this.#extensionSends.receive": "allocates the identity",
		"sendCustomMessage: this.#sendCustomMessage": "the callback passed to admission",
		"sendCustomMessage: this.#foldsAwaitingAppend.has": "reads whether the persistence tail owns the fold",
		"#dispatchCustomMessage: this.#extensionSends.admit": "captures transcript identity",
		"#dispatchCustomMessage: this.#extensionSends.park": "logs setup waits while dispatch keeps ownership",
		"#dispatchCustomMessage: this.#extensionSends.take": "ends a setup wait",
		"#dispatchCustomMessage: normalizeCustomMessagePayload": "normalizes the payload",
		"#dispatchCustomMessage: markDuringLiveCall": "adds attribution for a live call",
		"#dispatchCustomMessage: this.#normalizeAgentMessageImages": "normalizes images before delivery",
		"#dispatchCustomMessage: this.#extensionSends.bind": "associates the record with the send",
		"#dispatchCustomMessage: this.#turnRequestingAsides.add": "marks the turn requested by the queued aside",
		"#dispatchCustomMessage: this.#emitSessionEvent": "publishes the already-persisted idle row",
		"#appendIdleExtensionMessage: this.agent.appendMessage": "updates live context after the verified append",
		"#appendExtensionRecord: this.sessionManager.appendCustomMessageEntry": "requests a transcript append",
		"#appendExtensionRecord: this.sessionManager.getEntry": "checks whether the transcript retained the entry",
		"#withdrawUnrecordedSend: this.agent.replaceMessages": "removes the unrecorded message from live context",
		"#withdrawUnrecordedSend: this.agent.state.messages.filter": "selects the context records to keep",
	};

	/** Records enter session state through helpers. The direct write control exercises this empty inventory. */
	const SEND_RECORD_WRITES: Record<string, string> = {};

	/** Counts distinguish another early return from the exits that already have the same owner. */
	const SEND_EXITS: Record<string, number> = {
		"sendCustomMessage: this.#extensionSends.cancel -> return false": 1,
		"sendCustomMessage: this.#admitSubmission -> return value": 1,
		"sendCustomMessage: this.#extensionSends.cancel -> throw": 1,
		"#sendCustomMessage: this.#dispatchCustomMessage -> return value": 2,
		"#dispatchCustomMessage: this.#extensionSends.cancel -> return false": 1,
		"#dispatchCustomMessage: this.#extensionSendIsCurrent -> return false": 2,
		"#dispatchCustomMessage: this.#queueExtensionSend -> return false": 7,
		"#dispatchCustomMessage: this.#promptAgentInitiatedMessage -> return value": 3,
		"#dispatchCustomMessage: this.#parkAsideForSessionTransition -> return false": 1,
		"#dispatchCustomMessage: this.#recordWithoutTurn -> return false": 2,
		"#dispatchCustomMessage: this.#appendIdleExtensionMessage -> return false": 3,
		"#appendIdleExtensionMessage: this.#appendExtensionRecord -> return false": 1,
		"#appendIdleExtensionMessage: this.#appendExtensionRecord -> return true": 1,
		"#appendExtensionRecord: this.#withdrawUnrecordedSend -> return false": 1,
		"#appendExtensionRecord: this.#extensionSends.settle -> return true": 1,
		"#withdrawUnrecordedSend: this.#extensionSends.outstanding -> return nothing": 1,
	};

	function carriesSend(node: ts.Node): boolean {
		if (ts.isIdentifier(node) && Object.hasOwn(SEND_SUBJECTS, node.text)) return true;
		return node.forEachChild(child => (carriesSend(child) ? true : undefined)) ?? false;
	}

	interface SendPathSite {
		node: ts.Node;
		key: string;
	}

	interface SendPathSites {
		calls: Set<string>;
		writes: Set<string>;
		exits: Map<string, number>;
	}

	/** Use an exit's expression, its guard, or the nearest preceding statement in its block. */
	function exitOwner(exit: ts.ReturnStatement | ts.ThrowStatement, accounting: SendPathSite[]): string {
		const inNode = (node: ts.Node) =>
			accounting.findLast(site => site.node.getStart() >= node.getStart() && site.node.end <= node.end)?.key;
		const direct = inNode(exit);
		if (direct) return direct;
		const parent = exit.parent;
		if (ts.isIfStatement(parent)) return inNode(parent.expression) ?? "?";
		if (ts.isBlock(parent)) {
			for (let index = parent.statements.indexOf(exit) - 1; index >= 0; index--) {
				const previous = inNode(parent.statements[index]!);
				if (previous) return previous;
			}
			if (ts.isIfStatement(parent.parent)) return inNode(parent.parent.expression) ?? "?";
		}
		return "?";
	}

	/** Read executable sites from the syntax tree so comments and strings cannot supply calls or exits. */
	function discoverSendPath(source: string): SendPathSites {
		const session = sessionClass(source);
		const found: SendPathSites = { calls: new Set(), writes: new Set(), exits: new Map() };
		for (const method of SEND_PATH_METHODS) {
			const body = sessionMethod(session, method).body;
			if (!body) throw new Error(`${method} has no body to census`);
			const accounting: SendPathSite[] = [];
			const exits: (ts.ReturnStatement | ts.ThrowStatement)[] = [];
			visit(body, node => {
				if (ts.isCallExpression(node)) {
					const callee = node.expression.getText();
					if (!node.arguments.some(carriesSend) && callee !== "this.#extensionSends.receive") return;
					const key = `${method}: ${callee}`;
					found.calls.add(key);
					if (!Object.hasOwn(SEND_PREPARATION, key)) accounting.push({ node, key: callee });
				} else if (ts.isBinaryExpression(node)) {
					const target = node.left.getText();
					if (
						node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
						node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
						(target.startsWith("this.") || target.startsWith("this[")) &&
						carriesSend(node.right)
					) {
						found.writes.add(`${method}: ${target}`);
						accounting.push({ node, key: target });
					}
				} else if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
					for (let parent = node.parent; parent !== body; parent = parent.parent) {
						if (ts.isFunctionLike(parent)) return;
					}
					exits.push(node);
				}
			});
			for (const exit of exits) {
				const expression = exit.expression;
				const kind = !expression
					? "nothing"
					: expression.kind === ts.SyntaxKind.FalseKeyword
						? "false"
						: expression.kind === ts.SyntaxKind.TrueKeyword
							? "true"
							: "value";
				const action = ts.isThrowStatement(exit) ? "throw" : `return ${kind}`;
				const key = `${method}: ${exitOwner(exit, accounting)} -> ${action}`;
				found.exits.set(key, (found.exits.get(key) ?? 0) + 1);
			}
		}
		return found;
	}

	function requireKnownSendPath(source: string): SendPathSites {
		const found = discoverSendPath(source);
		const unknown: string[] = [];
		for (const call of found.calls) {
			if (!Object.hasOwn(SEND_ACCOUNTING, call) && !Object.hasOwn(SEND_PREPARATION, call)) {
				unknown.push(`${call} takes a send or its record`);
			}
		}
		for (const write of found.writes) {
			if (!Object.hasOwn(SEND_RECORD_WRITES, write)) unknown.push(`${write} writes a record into session state`);
		}
		for (const [exit, count] of found.exits) {
			if (!Object.hasOwn(SEND_EXITS, exit)) unknown.push(`${exit} is an exit no entry of SEND_EXITS accounts for`);
			else if (count > SEND_EXITS[exit]!) unknown.push(`${exit} has ${count} exits, expected ${SEND_EXITS[exit]}`);
		}
		if (unknown.length > 0) throw new Error(`Unclassified send path sites\n${unknown.join("\n")}`);
		return found;
	}

	it("every call, write and exit of the real send path is one the census knows", async () => {
		const source = await Bun.file(SESSION_SOURCE).text();
		const found = requireKnownSendPath(source);
		expect([...found.calls].sort()).toEqual(
			[...Object.keys(SEND_ACCOUNTING), ...Object.keys(SEND_PREPARATION)].sort(),
		);
		expect([...found.writes].sort()).toEqual(Object.keys(SEND_RECORD_WRITES).sort());
		expect(Object.fromEntries(found.exits)).toEqual(SEND_EXITS);
	});

	it("control: discovery reports a planted private queue, a planted record write and a planted holdless exit", async () => {
		const source = await Bun.file(SESSION_SOURCE).text();
		const bound = "\t\tthis.#extensionSends.bind(send, normalizedAppMessage);\n";
		const admitted = "\t\tthis.#extensionSends.admit(send);\n";
		expect(source).toContain(bound);
		expect(source).toContain(admitted);
		const planted = source
			.replace(
				bound,
				`${bound}\t\tif (this.#plantedHoldlessQueue.length === 0) {
			this.#plantedHoldlessQueue.push(normalizedAppMessage);
			return false;
		}
		this.#plantedHoldlessSlot = normalizedAppMessage;
		this.#plantedHoldlessSlots[0] = normalizedAppMessage;
`,
			)
			.replace(admitted, `${admitted}\t\tif (this.#plantedRefusal) return false;\n`);
		const prefix = "#dispatchCustomMessage: ";
		expect(() => requireKnownSendPath(planted)).toThrow(
			[
				`${prefix}this.#plantedHoldlessQueue.push takes a send or its record`,
				`${prefix}this.#plantedHoldlessSlot writes a record into session state`,
				`${prefix}this.#plantedHoldlessSlots[0] writes a record into session state`,
				`${prefix}? -> return false is an exit no entry of SEND_EXITS accounts for`,
				`${prefix}this.#plantedHoldlessQueue.push -> return false is an exit no entry of SEND_EXITS accounts for`,
			].join("\n"),
		);
		expect(() => requireKnownSendPath(source)).not.toThrow();
	});

	it("queue:aside — a streaming aside waits for the turn's step boundary, which delivers it", async () => {
		const { session } = await createHarness();
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("RUN_BEFORE_ASIDE");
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

	for (const [entry, deliverAs, marker] of [
		["queue:steer", "steer", "CENSUS_STEER"],
		["queue:follow-up", "followUp", "CENSUS_FOLLOW_UP"],
	] as const) {
		it(`${entry} — a streaming ${deliverAs} waits for the running turn, which delivers it`, async () => {
			const { session } = await createHarness();
			const gate = gateFirstModelCall(session);
			try {
				const running = session.prompt(`RUN_BEFORE_${deliverAs}`);
				await gate.reached;
				expect(await session.sendCustomMessage(card(marker), { deliverAs })).toBe(false);
				expectHeld(marker, "streaming", "running-turn");
				gate.release();
				await running;
				await settle(session);
			} finally {
				gate.release();
				gate.remove();
			}
			expectDelivered(marker, "model-input", ["streaming/running-turn"]);
		});
	}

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
			const running = session.prompt("RUN_BEFORE_SCHEDULED_CONTINUATION");
			await gate.reached;
			expect(
				await session.sendCustomMessage(card("CENSUS_SCHEDULED"), { deliverAs: "nextTurn", triggerTurn: true }),
			).toBe(false);
			// The upstream continuation waits for agent idle before taking the scheduled record.
			expectHeld("CENSUS_SCHEDULED", "streaming", "scheduled-continuation");
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
		}
		expectDelivered("CENSUS_SCHEDULED", "model-input", ["streaming/scheduled-continuation"]);
	});

	it("queue:excluded-row — a record-only send waits out the live run before appending", async () => {
		const { session, mock } = await createHarness();
		const gate = gateFirstModelCall(session);
		try {
			const running = session.prompt("EXCLUDED_ROW_TURN");
			await gate.reached;
			const payload = { ...card("CENSUS_EXCLUDED_ROW"), excludeFromContext: true };
			expect(await session.sendCustomMessage(payload, { triggerTurn: true })).toBe(false);
			expectHeld("CENSUS_EXCLUDED_ROW", "streaming", "running-turn");
			gate.release();
			await running;
			await settle(session);
		} finally {
			gate.release();
			gate.remove();
		}
		expectDelivered("CENSUS_EXCLUDED_ROW", "transcript-append", ["streaming/running-turn"]);
		expect(requestsContaining(mock, "CENSUS_EXCLUDED_ROW")).toBe(0);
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
			"streaming/idle-delivery-window",
			"pooled-contract/pooled-contract-clear",
			"streaming/idle-delivery-window",
		]);
	});

	it("wait:image-normalization — the image send waits for normalization before appending", async () => {
		const { session } = await createHarness();
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const normalize = spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			reached.resolve();
			await release.promise;
			return images;
		});
		const marker = "CENSUS_IMAGE";
		const sending = session.sendCustomMessage({
			...card(marker),
			content: [
				{ type: "text", text: marker },
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
				},
			],
		});
		try {
			await reached.promise;
			expectHeld(marker, "image-normalization", "image-normalization");
			release.resolve();
			expect(await sending).toBe(false);
		} finally {
			release.resolve();
			normalize.mockRestore();
			await sending.catch(() => {});
		}
		expectDelivered(marker, "transcript-append", ["image-normalization/image-normalization"]);
	});

	it("wait:usage-preflight — enabled usage checking holds the send before its request", async () => {
		const { session } = await createHarness();
		cfgRetryUsageAwareFallback.override(session.settings, true);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const check = spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
			return false;
		});
		const marker = "CENSUS_USAGE";
		const sending = session.sendCustomMessage(card(marker), { triggerTurn: true });
		try {
			await reached.promise;
			expectHeld(marker, "usage-preflight", "usage-preflight");
			release.resolve();
			expect(await sending).toBe(true);
		} finally {
			release.resolve();
			check.mockRestore();
			await sending.catch(() => {});
		}
		await settle(session);
		expectDelivered(marker, "model-input", ["usage-preflight/usage-preflight"]);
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
});
