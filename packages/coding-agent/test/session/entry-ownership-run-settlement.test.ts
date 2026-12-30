import { scheduler } from "node:timers/promises";
import { expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { ReadonlyValue } from "@oh-my-pi/pi-utils/readonly-value";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { HindsightSessionState } from "../../src/hindsight/state";
import { AgentSession } from "../../src/session/agent-session";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { RemoteAgentSession, SessionHostClient } from "../../src/thread/remote-agent-session";
import type { RemoteObject } from "../../src/thread/rpc";
import {
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
	type SessionOpened,
} from "../../src/thread/session-mirror";
import { SessionPublisher } from "../../src/thread/session-publisher";
import { EventBus } from "../../src/utils/event-bus";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { FakeBank, makeConfig } from "../hindsight-retain-harness";

function text(message: ReadonlyValue<AgentMessage>): string | undefined {
	if (message.role !== "user" && message.role !== "assistant") return undefined;
	return typeof message.content === "string"
		? message.content
		: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

function link<P extends Record<string, { args: unknown[]; result: unknown }>>(
	notify: RemoteObject<P>["notify"] = () => {},
): RemoteObject<P> {
	return {
		id: 1,
		call: () => Promise.reject(new Error("fixture has no remote call handler")),
		callSync: () => {
			throw new Error("fixture has no remote call handler");
		},
		notify,
	};
}

function watch(session: AgentSession, deliver: (method: string, mirror: RemoteAgentSession) => void) {
	let mirror: RemoteAgentSession | undefined;
	const jobs = new AsyncJobManager({});
	const publisher = new SessionPublisher(
		session,
		new SessionBridgeClient(
			link<SessionBridgeProtocol>((method, ...args) => {
				if (method === "opened") {
					const opened = args[0] as SessionOpened;
					mirror = new RemoteAgentSession({
						key: opened.key,
						home: "w1",
						agentId: opened.agentId,
						host: new SessionHostClient(link<SessionHostProtocol>()),
						state: structuredClone(opened.state),
						messages: structuredClone(opened.messages),
						asyncJobManager: jobs,
					});
					return;
				}
				if (!mirror) throw new Error("mirror was not opened");
				const note = structuredClone(args.slice(1)) as never[];
				if (method === "patch") mirror.applyPatch(note[0]);
				else if (method === "messages") mirror.applyMessages(note[0]);
				else if (method === "event") {
					mirror.applyEvent(note[0]);
					if ((args[1] as { type?: string })?.type === "agent_end") deliver("mirror agent_end", mirror);
				} else if (method === "runState") {
					mirror.applyRunState(note[0]);
					if (args[1] === "idle") deliver("mirror idle", mirror);
				} else if (method === "view") mirror.applyView(note[0], note[1]);
				else if (method === "viewPatch") mirror.applyViewPatch(note[0]);
				else if (method === "entries") mirror.applyEntries(note[0]);
			}),
		),
	);
	publisher.watch(true);
	return publisher;
}

async function open(storage: FileSessionStorage, cwd: string, partial: boolean) {
	const manager = SessionManager.create(cwd, cwd, storage);
	manager.setStoreMasking({ enabled: () => false, agentDir: cwd });
	manager.appendMessage({ role: "user", content: "Earlier input", timestamp: 1 });
	manager.appendMessage(createAssistantMessage("Earlier answer"));
	if (partial) {
		for (let index = 0; index < 3; index++) {
			manager.appendMessage({
				role: "user",
				content: `Older input ${index} ${"P".repeat(430_000)}`,
				timestamp: index + 2,
			});
		}
		const kept = manager.appendMessage({ role: "user", content: "Input at the cut", timestamp: 5 });
		const id = manager.appendCompaction("Earlier context", undefined, kept, 100);
		const checkpoint = manager.getEntry(id);
		if (checkpoint?.type !== "compaction" || !checkpoint.resume) throw new Error("fixture produced no resume record");
	}
	await manager.ensureOnDisk();
	await manager.flush();
	if (!partial) return manager;
	const file = manager.getSessionFile()!;
	await manager.close();
	return SessionManager.open(file, cwd, storage, { suppressBreadcrumb: true });
}

for (const scenario of ["resident", "partial", "route stop", "continuation"] as const) {
	it(`must keep the existing ${scenario} end-of-run admission and retention timing observable`, async () => {
		using dir = TempDir.createSync("@omp-run-publication-");
		const cwd = dir.path();
		const storage = new FileSessionStorage();
		const partial = scenario === "partial";
		const blockRoute = scenario === "route stop";
		const continueRun = scenario === "continuation";
		const manager = await open(storage, cwd, partial);
		expect(manager.isHistoryLoaded()).toBe(!partial);
		const file = manager.getSessionFile()!;
		const input = "Admission probe input";
		const reply = "Admission probe terminal reply";
		const target = blockRoute ? input : reply;
		const records: Array<{
			delivery: string;
			intended: number;
			row: string | null;
			leaf: string | null;
			branch: string[];
			admissionPending: boolean;
			onDisk: boolean;
			partial: boolean;
			mirrorRow?: boolean;
			mirrorLeaf?: string | null;
		}> = [];
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const coreEnd = Promise.withResolvers<void>();
		const allowHistory = Promise.withResolvers<void>();
		const published = Promise.withResolvers<void>();
		const routeBarrier = Promise.withResolvers<void>();
		const extensionTerminal = Promise.withResolvers<void>();
		let transmission: Promise<void> | undefined;
		let intended: AgentMessage | undefined;
		let armed = false;
		let admissionPending = false;
		let holdHistory = partial;
		let continued = false;
		let lastStop: boolean | undefined;
		const observe = (delivery: string, mirror?: RemoteAgentSession) => {
			if (!intended) return;
			const branch = manager.getBranchFromCut();
			const row =
				branch.find(
					entry =>
						entry.type === "message" &&
						entry.message.timestamp === intended!.timestamp &&
						text(entry.message) === target,
				)?.id ?? null;
			records.push({
				delivery,
				intended: intended.timestamp,
				row,
				leaf: manager.getLeafId(),
				branch: branch.map(entry => entry.id),
				admissionPending,
				onDisk: row !== null && storage.readTextSync(file).includes(`"id":"${row}"`),
				partial: !manager.isHistoryLoaded(),
				...(mirror
					? {
							mirrorRow: mirror.sessionManager
								.getEntries()
								.some(entry => entry.type === "message" && text(entry.message) === target),
							mirrorLeaf: mirror.sessionManager.getLeafId(),
						}
					: {}),
			});
		};
		const model = createMockModel({ responses: [{ content: [reply] }, { content: ["Continuation completed"] }] });
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Fixture"], messages: manager.buildSessionContext().messages },
			getApiKey: () => "test-key",
			streamFn: model.stream,
			convertToLlm,
		});
		const stopCore = agent.subscribe(event => {
			if (event.type === "message_end" && text(event.message) === target) {
				intended = event.message;
				armed = true;
			}
			if (event.type === "agent_end" && intended) {
				lastStop = event.stop !== undefined;
				coreEnd.resolve();
			}
		});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(auth);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_stop", () => {
					observe("extension session_stop");
					if (continueRun && !continued) {
						continued = true;
						return { continue: true, additionalContext: "Continue this probe once" };
					}
				});
				pi.on("agent_end", event => {
					observe("extension agent_end");
					if (!event.willContinue) extensionTerminal.resolve();
				});
			},
			cwd,
			new EventBus(),
			runtime,
			"admission-inventory",
		);
		const session = new AgentSession({
			agent,
			settings,
			modelRegistry,
			sessionManager: manager,
			toolRegistry: new Map(),
			extensionRunner: new ExtensionRunner([extension], runtime, cwd, manager, modelRegistry),
		});
		const settle = session.settleInFlightMessagePersistence.bind(session);
		const routeWait = spyOn(session, "settleInFlightMessagePersistence").mockImplementation(() => {
			if (admissionPending) routeBarrier.resolve();
			return settle();
		});
		const terminalFlags: Array<boolean | undefined> = [];
		const stopRunState = session.subscribeRunState(state => {
			if (state === "idle") observe("subscriber idle");
		});
		const stopSession = session.subscribe(event => {
			if (event.type !== "agent_end") return;
			observe("subscriber agent_end");
			terminalFlags.push(event.isTerminal);
			published.resolve();
		});
		const withHistory = manager.withHistory.bind(manager);
		const admit = spyOn(manager, "withHistory").mockImplementation(async read => {
			if (armed) {
				armed = false;
				admissionPending = true;
				entered.resolve();
				await release.promise;
				admissionPending = false;
			}
			return withHistory(read);
		});
		const loadHistory = manager.loadHistory.bind(manager);
		const load = spyOn(manager, "loadHistory").mockImplementation(async reason => {
			if (holdHistory) await allowHistory.promise;
			return loadHistory(reason);
		});
		const bank = new FakeBank();
		const hindsight = new HindsightSessionState({
			sessionId: manager.getSessionId(),
			client: bank,
			bankId: "bank",
			config: makeConfig({ autoRetain: true, retainMode: "full-session", retainEveryNTurns: 1 }),
			session,
			banksSet: new Set(),
		});
		hindsight.retainQueue.flush = async () => {};
		let readingRetention = false;
		const retain = hindsight.maybeRetainOnAgentEnd.bind(hindsight);
		const retainSpy = spyOn(hindsight, "maybeRetainOnAgentEnd").mockImplementation(() => {
			readingRetention = true;
			try {
				transmission = retain();
				return transmission;
			} finally {
				readingRetention = false;
			}
		});
		const getEntries = manager.getEntries.bind(manager);
		const residentRead = spyOn(manager, "getEntries").mockImplementation(() => {
			if (readingRetention) observe("Hindsight resident read");
			return getEntries();
		});
		const readFull = manager.readFullRetentionMessages.bind(manager);
		const partialRead = spyOn(manager, "readFullRetentionMessages").mockImplementation(() => {
			observe("Hindsight partial read");
			return readFull();
		});
		hindsight.attachSessionListeners();
		const publisher = watch(session, observe);
		if (blockRoute)
			agent.setRouteHook(async () => ({
				blocked: {
					code: "no_route",
					reason: "Fixture refused a route",
					route: `${model.provider}/${model.id}`,
					retryable: false,
				},
			}));
		const run = session.prompt(input);
		void run.catch(() => undefined);
		try {
			await withTimeout(entered.promise, 4_000, "terminal admission did not pause");
			await withTimeout(coreEnd.promise, 4_000, "the core did not reach the held run's end");
			observe("blocked core end");
			expect(records.find(record => record.delivery === "blocked core end")).toMatchObject({
				row: null,
				admissionPending: true,
				onDisk: false,
				partial,
			});
			expect(lastStop).toBe(blockRoute);
			if (blockRoute)
				await withTimeout(routeBarrier.promise, 4_000, "route stop never waited for pending admission");
			await scheduler.yield();
			expect(records.map(record => record.delivery)).toEqual(["blocked core end"]);
			expect(terminalFlags).toEqual([]);
			expect(bank.retains).toEqual([]);
			const heldWatermark = hindsight.conversationTracking().lastRetainedMessageIndex;
			expect(heldWatermark).toBe(0);
			release.resolve();
			await run;
			await session.settleInFlightMessagePersistence();
			await session.waitForIdle();
			await withTimeout(published.promise, 4_000, "subscriber agent_end did not run after admission");
			await withTimeout(extensionTerminal.promise, 4_000, "terminal extension observer did not run");
			await transmission;
			await manager.flush();
			observe("after admission and flush");
			const after = records.at(-1)!;
			expect(after).toMatchObject({ admissionPending: false, onDisk: true, partial });
			expect(after.row).toBeString();
			expect(after.branch).toContain(after.row!);
			for (const delivery of [
				"mirror idle",
				"mirror agent_end",
				"subscriber idle",
				"subscriber agent_end",
				"extension agent_end",
				"extension session_stop",
				`Hindsight ${partial ? "partial" : "resident"} read`,
			]) {
				expect(records.find(record => record.delivery === delivery)).toMatchObject({
					row: after.row,
					admissionPending: false,
					partial,
				});
			}
			expect(records.find(record => record.delivery === "mirror agent_end")?.mirrorRow).toBe(!partial);
			if (blockRoute) {
				expect(model.calls).toHaveLength(0);
				expect(records.find(record => record.delivery === "subscriber agent_end")?.onDisk).toBe(true);
			}
			if (continueRun) {
				expect(model.calls).toHaveLength(2);
				expect(records.filter(record => record.delivery === "extension session_stop")).toHaveLength(2);
				const terminal = manager.getEntry(after.leaf!);
				expect(terminal?.type === "message" && text(terminal.message)).toBe("Continuation completed");
			}
			expect(terminalFlags).toEqual([true]);
			expect(bank.retains).toHaveLength(1);
			const finalPayload = bank.retains.at(-1)?.transcript;
			const watermark = hindsight.conversationTracking();
			expect(finalPayload).toContain(target);
			if (continueRun) expect(finalPayload).toContain("Continuation completed");
			expect(watermark.cachedTranscript).toBe(finalPayload!);
			expect(watermark.lastRetainedMessageIndex).toBeGreaterThan(heldWatermark);
			console.info(
				"end-of-run admission",
				JSON.stringify({
					scenario,
					records,
					heldWatermark,
					finalWatermark: watermark.lastRetainedMessageIndex,
					terminalFlags,
				}),
			);
		} finally {
			release.resolve();
			holdHistory = false;
			allowHistory.resolve();
			await run.catch(() => undefined);
			await transmission;
			publisher.close();
			stopCore();
			stopRunState();
			stopSession();
			hindsight.dispose();
			retainSpy.mockRestore();
			partialRead.mockRestore();
			residentRead.mockRestore();
			admit.mockRestore();
			routeWait.mockRestore();
			load.mockRestore();
			await session.dispose();
			auth.close();
		}
	}, 15_000);
}
