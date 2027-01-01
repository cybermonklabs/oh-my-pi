/**
 * Contract: an agent's address (`AgentRef.address`) names the conversation it is in. A new conversation (`/new`, a
 * reset that keeps the session id, a committed switch) gets a new address once it is final, an address the agent left
 * never comes back, and mail bound to one reaches no prompt and not the conversation the agent is in: its sender is
 * told. While a reset or a switch is provisional the agent keeps its address and a send is answered at once: a refused
 * switch gives the mail it took meanwhile, a delivery the bus handed over before the switch included, to the
 * conversation it stays in. `/clear`, `/move` and a transcript that follows its parent keep the conversation and the
 * address, and with them the mail waiting for a turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { boundForSession, IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mockSessionStream } from "../helpers/Ucodingagen10";
import { openLeaseDb, ROW_LEASE_BACKENDS, STILL, userTurn } from "./sql-session-lease-fixture";

const MODEL = getBundledModel("openai", "gpt-4o-mini");

/** A point the code under test parks at until the test opens it. */
interface Hold {
	reached: Promise<void>;
	pass(): Promise<void>;
	open(): void;
}

function hold(): Hold {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
		open: () => release.resolve(),
	};
}

let dir: TempDir;
/** The messages of each model request, serialized, in order. */
let requests: string[];
/** Where the next model request parks, if set. */
let requestHold: Hold | undefined;

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	dir = TempDir.createSync("@omp-new-conversation-address-");
	requests = [];
	requestHold = undefined;
	mockSessionStream("done", async (_model, context) => {
		requests.push(JSON.stringify(context.messages));
		const parked = requestHold;
		requestHold = undefined;
		await parked?.pass();
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	dir.removeSync();
});

/** An agent on `manager`, registered as `Main` unless `agentId` names another. */
async function startAgent(
	manager: SessionManager,
	identity: { agentId?: string; parentAgentId?: string } = {},
): Promise<AsyncDisposable & { session: AgentSession }> {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(MODEL.provider, "test-key");
	const { session } = await createAgentSession({
		cwd: manager.getCwd(),
		agentDir: dir.path(),
		authStorage,
		model: MODEL,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
		sessionManager: manager,
		settings: Settings.isolated(),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		rules: [],
		toolNames: [],
		enableMCP: false,
		enableLsp: false,
		...identity,
	});
	return {
		session,
		async [Symbol.asyncDispose]() {
			await session.dispose();
			authStorage.close();
		},
	};
}

/** A reply of the model the agents run, so a transcript that holds it restores that model. */
function reply(text: string): AssistantMessage {
	return { ...createAssistantMessage(text), api: MODEL.api, provider: MODEL.provider, model: MODEL.id };
}

/** A message from `Peer` to `to` bound to `toAddress`: how it reached the agent. */
async function sendBound(toAddress: number | undefined, body: string, to = "Main"): Promise<string> {
	return (await IrcBus.global().send({ from: "Peer", to, body, toAddress })).outcome;
}

/** A message from `Peer` as the bus hands it to the session of `to` now; the test delivers it later. */
function handedOver(body: string, to = "Main"): IrcMessage {
	const ref = AgentRegistry.global().get(to);
	if (!ref) throw new Error(`${to} is not registered`);
	const message = boundForSession({ id: `irc-${body}`, from: "Peer", to, body, ts: Date.now() }, ref);
	if (!message) throw new Error(`The bus would not hand the message to ${to}`);
	return message;
}

/** Delivers a message the bus handed over: how the session took it. */
function deliver(session: AgentSession, message: IrcMessage): Promise<string> {
	return session.deliverIrcMessage(message).then(
		outcome => outcome,
		() => "refused",
	);
}

function mainAddress(): number | undefined {
	return AgentRegistry.global().get("Main")?.address;
}

/** How many model requests carried `marker`. */
function prompted(marker: string): number {
	return requests.filter(request => request.includes(marker)).length;
}

/** How many messages of the conversation the session is in carry `marker`. */
function recorded(session: AgentSession, marker: string): number {
	return session.sessionManager
		.buildSessionContext()
		.messages.filter(message => JSON.stringify(message).includes(marker)).length;
}

/**
 * Registers `id`, unless it is, as an agent with no session, and gathers what reaches it: the notices of the mail it
 * sent that never reached its recipient.
 */
function inbox(id: string, options: { kind?: "main" | "sub"; parentId?: string } = {}): IrcMessage[] {
	const got: IrcMessage[] = [];
	const registry = AgentRegistry.global();
	if (!registry.get(id)) {
		registry.register({
			id,
			displayName: id,
			kind: options.kind ?? "sub",
			parentId: options.parentId,
			session: null,
		});
	}
	IrcBus.global().attachReceiver(id, message => {
		got.push(message);
	});
	return got;
}

/** How many notices in `got` say that the message that carries `marker` was not delivered. */
function notices(got: readonly IrcMessage[], marker: string): number {
	return got.filter(message => message.body.includes("was not delivered") && message.body.includes(marker)).length;
}

/**
 * Parks the `nth` call of `waitForContextReplacement()` from now on, as an automatic compaction would; every other
 * call finds none running.
 */
function holdCompaction(nth: number): Hold {
	const parked = hold();
	let calls = 0;
	vi.spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() =>
		++calls === nth ? parked.pass() : undefined,
	);
	return parked;
}

/** Whether `check` holds within `ms`. */
async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) return false;
		await Bun.sleep(20);
	}
	return true;
}

/** Lets the turns the session took run, then runs one more: a record still queued anywhere rides it. */
async function settle(session: AgentSession): Promise<void> {
	await session.waitForIdle();
	await session.prompt("next task");
	await session.waitForIdle();
}

/** A transcript in `here` to start the agent on, and one with a turn of its own in `there`. */
async function twoTranscripts(): Promise<{ manager: SessionManager; target: string }> {
	for (const name of ["here", "there"]) fs.mkdirSync(dir.join(name), { recursive: true });
	const other = SessionManager.create(dir.join("there"), dir.join("sessions-there"));
	other.appendMessage(userTurn("the other session's turn"));
	other.appendMessage(reply("the other session's reply"));
	await other.flush();
	const target = other.getSessionFile();
	await other.close();
	if (!target) throw new Error("the other session has no file");
	const manager = SessionManager.create(dir.join("here"), dir.join("sessions-here"));
	manager.appendMessage(userTurn("this session's turn"));
	manager.appendMessage(reply("this session's reply"));
	await manager.flush();
	return { manager, target };
}

it.each(["without a transcript", "with a transcript"] as const)(
	"gives the main agent a new address when it starts a new conversation %s, and refuses mail bound to the old one",
	async transcript => {
		const manager =
			transcript === "with a transcript"
				? SessionManager.create(dir.path(), dir.join("sessions"))
				: SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const before = mainAddress();
		const sessionBefore = manager.getSessionId();
		expect(await main.session.newSession()).toBe(true);
		const after = mainAddress();
		const stale = await sendBound(before, "the old answer");
		const current = await sendBound(after, "hello");
		// A new working directory is the same conversation: the agent keeps its address.
		manager.setCwdWithoutRelocation(dir.join("elsewhere"));
		expect({
			newConversation: manager.getSessionId() !== sessionBefore,
			addressed: before !== undefined && after !== undefined,
			moved: after !== before,
			stale,
			current,
			afterCwdChange: mainAddress() === after,
		}).toEqual({
			newConversation: true,
			addressed: true,
			moved: true,
			stale: "failed",
			current: "woken",
			afterCwdChange: true,
		});
	},
);

it("keeps the address while `/new` is provisional, answers a send at once, and tells the sender of the mail bound to it that it reached no prompt and not the new conversation", async () => {
	const manager = SessionManager.inMemory(dir.path());
	await using main = await startAgent(manager);
	const { session } = main;
	const peer = inbox("Peer");
	const before = mainAddress();
	const handed = handedOver("HANDED_BEFORE_NEW");
	// Hold `/new` in its window before the manager resets, and again after it.
	const beforeReset = hold();
	const afterReset = hold();
	const save = manager.saveBeforeNewSession.bind(manager);
	let saves = 0;
	manager.saveBeforeNewSession = async () => {
		if (saves++ === 0) await beforeReset.pass();
		return save();
	};
	const newSession = manager.newSession.bind(manager);
	manager.newSession = async (...args) => {
		const file = await newSession(...args);
		await afterReset.pass();
		return file;
	};
	const started = session.newSession();
	await beforeReset.reached;
	const beforeMutation = { address: mainAddress(), receipt: await sendBound(before, "MAIL_BEFORE_RESET") };
	beforeReset.open();
	await afterReset.reached;
	const afterMutation = { address: mainAddress(), receipt: await sendBound(before, "MAIL_AFTER_RESET") };
	afterReset.open();
	expect(await started).toBe(true);
	const after = mainAddress();
	const late = await deliver(session, handed);
	const stale = await sendBound(before, "MAIL_BOUND_TO_LEFT");
	const current = await sendBound(after, "MAIL_TO_NEW");
	const delivered = await until(() => prompted("MAIL_TO_NEW") > 0);
	await settle(session);
	const left = ["MAIL_BEFORE_RESET", "MAIL_AFTER_RESET", "HANDED_BEFORE_NEW", "MAIL_BOUND_TO_LEFT"];
	await until(() => notices(peer, "MAIL_BEFORE_RESET") > 0 && notices(peer, "MAIL_AFTER_RESET") > 0);
	expect({
		keptBeforeMutation: beforeMutation.address === before,
		keptAfterMutation: afterMutation.address === before,
		receipts: [beforeMutation.receipt, afterMutation.receipt],
		moved: after !== undefined && after !== before,
		late,
		stale,
		current,
		delivered,
		prompted: left.map(prompted),
		recorded: left.map(marker => recorded(session, marker)),
		recordedCurrent: recorded(session, "MAIL_TO_NEW"),
		notices: left.map(marker => notices(peer, marker)),
	}).toEqual({
		keptBeforeMutation: true,
		keptAfterMutation: true,
		receipts: ["woken", "woken"],
		moved: true,
		late: "refused",
		stale: "failed",
		current: "woken",
		delivered: true,
		prompted: [0, 0, 0, 0],
		recorded: [0, 0, 0, 0],
		recordedCurrent: 1,
		notices: [1, 1, 0, 0],
	});
});

it("gives a new address to a new conversation that keeps the session id of the one it left", async () => {
	const manager = SessionManager.inMemory(dir.path());
	await using main = await startAgent(manager);
	const before = mainAddress();
	const sessionId = manager.getSessionId();
	expect(await main.session.newSession({ sessionId })).toBe(true);
	const after = mainAddress();
	expect({
		sameId: manager.getSessionId() === sessionId,
		moved: after !== before,
		stale: await sendBound(before, "the old answer"),
		current: await sendBound(after, "hello"),
	}).toEqual({ sameId: true, moved: true, stale: "failed", current: "woken" });
});

it("gives a branch a new address, and refuses mail bound to the conversation it was cut from", async () => {
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	await using main = await startAgent(manager);
	const { session } = main;
	await session.prompt("first task");
	await session.waitForIdle();
	await session.prompt("second task");
	await session.waitForIdle();
	const entry = manager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate).includes("second task"));
	if (!entry) throw new Error("the second request has no entry");
	const before = mainAddress();
	const branched = await session.branch(entry.id);
	const after = mainAddress();
	const stale = await sendBound(before, "MAIL_BOUND_BEFORE_BRANCH");
	const current = await sendBound(after, "MAIL_TO_BRANCH");
	const delivered = await until(() => prompted("MAIL_TO_BRANCH") > 0);
	await settle(session);
	expect({
		cancelled: branched.cancelled,
		moved: after !== undefined && after !== before,
		stale,
		current,
		delivered,
		recorded: [recorded(session, "MAIL_BOUND_BEFORE_BRANCH"), recorded(session, "MAIL_TO_BRANCH")],
	}).toEqual({ cancelled: false, moved: true, stale: "failed", current: "woken", delivered: true, recorded: [0, 1] });
});

it.each(["the bus hands it over during the switch", "the bus handed it over before the switch"] as const)(
	"keeps the address of the conversation a refused switch stays in, and gives it the mail bound to it when %s",
	async when => {
		const { manager, target } = await twoTranscripts();
		const file = manager.getSessionFile();
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		const handed = handedOver("MAIL_FOR_STAYING");
		// The target was recorded in another directory: hold the switch there, after it adopted the target, and refuse.
		const adopted = hold();
		const switched = session.switchSession(target, {
			onCwdChange: async () => {
				await adopted.pass();
				return false;
			},
		});
		await adopted.reached;
		const during = {
			adopted: manager.getSessionFile() !== file,
			kept: mainAddress() === before,
			receipt:
				when === "the bus hands it over during the switch"
					? await sendBound(before, "MAIL_FOR_STAYING")
					: await deliver(session, handed),
		};
		adopted.open();
		expect(await switched).toBe(false);
		const delivered = await until(() => prompted("MAIL_FOR_STAYING") > 0);
		await settle(session);
		expect({
			during,
			stayed: manager.getSessionFile() === file,
			kept: mainAddress() === before,
			delivered,
			recorded: recorded(session, "MAIL_FOR_STAYING"),
			notices: notices(peer, "MAIL_FOR_STAYING"),
		}).toEqual({
			during: { adopted: true, kept: true, receipt: "woken" },
			stayed: true,
			kept: true,
			delivered: true,
			recorded: 1,
			notices: 0,
		});
	},
);

it("keeps the address while a switch is provisional, answers a send at once, and tells the sender of the mail bound to it that it reached no prompt and not the conversation the switch commits to", async () => {
	const { manager, target } = await twoTranscripts();
	await using main = await startAgent(manager);
	const { session } = main;
	const peer = inbox("Peer");
	const before = mainAddress();
	// Hold the switch in its window before it adopts the target, and again after.
	const leaving = hold();
	const adopted = hold();
	const flush = manager.flushBeforeLeaving.bind(manager);
	let flushes = 0;
	manager.flushBeforeLeaving = async () => {
		if (flushes++ === 0) await leaving.pass();
		return flush();
	};
	const switched = session.switchSession(target, {
		onCwdChange: async () => {
			await adopted.pass();
			return true;
		},
	});
	await leaving.reached;
	const beforeAdoption = { address: mainAddress(), receipt: await sendBound(before, "MAIL_BEFORE_ADOPTION") };
	leaving.open();
	await adopted.reached;
	const afterAdoption = { address: mainAddress(), receipt: await sendBound(before, "MAIL_AFTER_ADOPTION") };
	adopted.open();
	expect(await switched).toBe(true);
	const after = mainAddress();
	const stale = await sendBound(before, "MAIL_BOUND_TO_LEFT");
	const current = await sendBound(after, "MAIL_TO_TARGET");
	const delivered = await until(() => prompted("MAIL_TO_TARGET") > 0);
	await settle(session);
	const left = ["MAIL_BEFORE_ADOPTION", "MAIL_AFTER_ADOPTION", "MAIL_BOUND_TO_LEFT"];
	await until(() => notices(peer, "MAIL_BEFORE_ADOPTION") > 0 && notices(peer, "MAIL_AFTER_ADOPTION") > 0);
	expect({
		keptBeforeAdoption: beforeAdoption.address === before,
		keptAfterAdoption: afterAdoption.address === before,
		receipts: [beforeAdoption.receipt, afterAdoption.receipt],
		switched: manager.getSessionFile() === target,
		moved: after !== undefined && after !== before,
		stale,
		current,
		delivered,
		prompted: left.map(prompted),
		recorded: left.map(marker => recorded(session, marker)),
		recordedCurrent: recorded(session, "MAIL_TO_TARGET"),
		notices: left.map(marker => notices(peer, marker)),
	}).toEqual({
		keptBeforeAdoption: true,
		keptAfterAdoption: true,
		receipts: ["woken", "woken"],
		switched: true,
		moved: true,
		stale: "failed",
		current: "woken",
		delivered: true,
		prompted: [0, 0, 0],
		recorded: [0, 0, 0],
		recordedCurrent: 1,
		notices: [1, 1, 0],
	});
});

it("gives a conversation the agent switches back to a new address, so mail bound to its first address stays refused", async () => {
	const other = SessionManager.create(dir.path(), dir.join("sessions"));
	other.appendMessage(userTurn("the second session's turn"));
	other.appendMessage(reply("the second session's reply"));
	await other.flush();
	const second = other.getSessionFile();
	await other.close();
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	manager.appendMessage(userTurn("the first session's turn"));
	manager.appendMessage(reply("the first session's reply"));
	await manager.flush();
	const first = manager.getSessionFile();
	if (!first || !second) throw new Error("a session has no file");
	await using main = await startAgent(manager);
	const { session } = main;
	const firstAddress = mainAddress();
	const handed = handedOver("HANDED_TO_FIRST");
	expect(await session.switchSession(second)).toBe(true);
	const secondAddress = mainAddress();
	expect(await session.switchSession(first)).toBe(true);
	const returned = mainAddress();
	const late = await deliver(session, handed);
	const stale = await sendBound(firstAddress, "MAIL_BOUND_TO_FIRST");
	const current = await sendBound(returned, "MAIL_TO_RETURN");
	const delivered = await until(() => prompted("MAIL_TO_RETURN") > 0);
	await settle(session);
	const left = ["HANDED_TO_FIRST", "MAIL_BOUND_TO_FIRST"];
	expect({
		back: manager.getSessionFile() === first,
		distinct: returned !== undefined && new Set([firstAddress, secondAddress, returned]).size === 3,
		late,
		stale,
		current,
		delivered,
		prompted: left.map(prompted),
		recorded: left.map(marker => recorded(session, marker)),
	}).toEqual({
		back: true,
		distinct: true,
		late: "refused",
		stale: "failed",
		current: "woken",
		delivered: true,
		prompted: [0, 0],
		recorded: [0, 0],
	});
});

it("keeps the address over `/clear`, which is no new conversation, and gives a peer's wake held over it to the cleared conversation once", async () => {
	const manager = SessionManager.inMemory(dir.path());
	await using main = await startAgent(manager);
	const { session } = main;
	await session.prompt("first task");
	await session.waitForIdle();
	const peer = inbox("Peer");
	const before = mainAddress();
	// Hold `/clear` in its window after the conversation was dropped.
	const clearing = hold();
	const resetContext = SessionMemory.prototype.resetContextForNewTranscript;
	vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async function (
		this: SessionMemory,
	) {
		await clearing.pass();
		return resetContext.call(this);
	});
	const cleared = session.resetSessionContext();
	await clearing.reached;
	const receipt = await sendBound(before, "MAIL_OVER_CLEAR");
	clearing.open();
	expect(await cleared).toBeDefined();
	const delivered = await until(() => prompted("MAIL_OVER_CLEAR") > 0);
	await settle(session);
	expect({
		kept: mainAddress() === before,
		receipt,
		delivered,
		recorded: recorded(session, "MAIL_OVER_CLEAR"),
		notices: notices(peer, "MAIL_OVER_CLEAR"),
	}).toEqual({ kept: true, receipt: "woken", delivered: true, recorded: 1, notices: 0 });
});

describe("an address the agent leaves", () => {
	it("takes with it a parent's steer and a peer's interrupt queued mid-turn, and tells their senders", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const peer = inbox("Peer");
		const manager = SessionManager.inMemory(dir.path());
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const bound = (id: string, from: string, body: string): IrcMessage => ({
			id,
			from,
			to: "Sub",
			body,
			ts: Date.now(),
			toAddress: address,
		});
		const receipts = [
			await deliver(session, bound("steer", "Main", "STEER_FOR_LEFT")),
			await deliver(session, bound("interrupt", "Peer", "INTERRUPT_FOR_LEFT")),
		];
		session.setDeliveryAddress(address + 1_000);
		streaming.open();
		await turn;
		await settle(session);
		await until(() => notices(parentInbox, "STEER_FOR_LEFT") > 0 && notices(peer, "INTERRUPT_FOR_LEFT") > 0);
		const left = ["STEER_FOR_LEFT", "INTERRUPT_FOR_LEFT"];
		expect({
			receipts,
			prompted: left.map(prompted),
			recorded: left.map(marker => recorded(session, marker)),
			notices: [notices(parentInbox, "STEER_FOR_LEFT"), notices(peer, "INTERRUPT_FOR_LEFT")],
		}).toEqual({ receipts: ["injected", "injected"], prompted: [0, 0], recorded: [0, 0], notices: [1, 1] });
	});

	it("takes with it a parent's steer still queued when `/new` starts: neither transcript records it, and its sender is told", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const manager = SessionManager.create(dir.path(), dir.join("sessions"));
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment").catch(() => {});
		await streaming.reached;
		const receipt = await deliver(session, {
			id: "steer",
			from: "Main",
			to: "Sub",
			body: "STEER_AT_NEW",
			ts: Date.now(),
			toAddress: address,
		});
		const left = manager.getSessionFile();
		if (!left) throw new Error("the session has no file");
		const started = session.newSession();
		streaming.open();
		expect(await started).toBe(true);
		await turn;
		await settle(session);
		await manager.flush();
		expect({
			receipt,
			moved: AgentRegistry.global().get("Sub")?.address !== address,
			// The control: the left transcript holds the turn's own prompt.
			promptInLeftFile: fs.readFileSync(left, "utf8").includes("the assignment"),
			inLeftFile: fs.readFileSync(left, "utf8").includes("STEER_AT_NEW"),
			recorded: recorded(session, "STEER_AT_NEW"),
			notices: notices(parentInbox, "STEER_AT_NEW"),
		}).toEqual({
			receipt: "injected",
			moved: true,
			promptInLeftFile: true,
			inLeftFile: false,
			recorded: 0,
			notices: 1,
		});
	});

	it("takes with it the records a wake took from the queues before it, and tells their senders", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		// The wake parks after it took the records, before it starts its turn.
		const wakeStart = hold();
		vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(() => wakeStart.pass());
		const receipt = await sendBound(before, "MAIL_IN_WAKE");
		await wakeStart.reached;
		session.setDeliveryAddress(before + 1_000);
		wakeStart.open();
		await settle(session);
		await until(() => notices(peer, "MAIL_IN_WAKE") > 0);
		expect({
			receipt,
			prompted: prompted("MAIL_IN_WAKE"),
			recorded: recorded(session, "MAIL_IN_WAKE"),
			notices: notices(peer, "MAIL_IN_WAKE"),
		}).toEqual({ receipt: "woken", prompted: 0, recorded: 0, notices: 1 });
	});

	it("takes with it the records of a wake that fails to start, and tells their senders", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		// The wake parks after it took the records; once the agent left the address, its turn fails to start.
		const wakeStart = hold();
		vi.spyOn(session, "whenWorkPoolYieldSettled").mockImplementationOnce(() => wakeStart.pass());
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockRejectedValueOnce(new Error("no prompt"));
		const receipt = await sendBound(before, "MAIL_IN_FAILED_WAKE");
		await wakeStart.reached;
		session.setDeliveryAddress(before + 1_000);
		wakeStart.open();
		await settle(session);
		await until(() => notices(peer, "MAIL_IN_FAILED_WAKE") > 0);
		expect({
			receipt,
			prompted: prompted("MAIL_IN_FAILED_WAKE"),
			recorded: recorded(session, "MAIL_IN_FAILED_WAKE"),
			notices: notices(peer, "MAIL_IN_FAILED_WAKE"),
		}).toEqual({ receipt: "woken", prompted: 0, recorded: 0, notices: 1 });
	});

	it("takes with it a message whose wake waits for a compaction, and tells its sender", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		// The idle delivery window finds no compaction; the wake it starts waits for one.
		const compaction = holdCompaction(2);
		const receipt = await sendBound(before, "MAIL_PARKED");
		await compaction.reached;
		const started = session.newSession();
		// The wake keeps waiting while `/new` runs, for as long as `/new` does not wait for it.
		await until(() => mainAddress() !== before, 3_000);
		compaction.open();
		expect(await started).toBe(true);
		await until(() => notices(peer, "MAIL_PARKED") > 0);
		await settle(session);
		expect({
			receipt,
			moved: mainAddress() !== before,
			prompted: prompted("MAIL_PARKED"),
			recorded: recorded(session, "MAIL_PARKED"),
			notices: notices(peer, "MAIL_PARKED"),
		}).toEqual({ receipt: "woken", moved: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it("in plan mode, takes with it a message sent while `/new` runs, and tells its sender", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const peer = inbox("Peer");
		const before = mainAddress();
		// Hold `/new` after the manager reset, while the agent still has the address it leaves.
		const afterReset = hold();
		const newSession = manager.newSession.bind(manager);
		manager.newSession = async (...args) => {
			const file = await newSession(...args);
			await afterReset.pass();
			return file;
		};
		const started = session.newSession();
		await afterReset.reached;
		const receipt = await sendBound(before, "MAIL_HELD_IN_PLAN_MODE");
		afterReset.open();
		expect(await started).toBe(true);
		await until(() => notices(peer, "MAIL_HELD_IN_PLAN_MODE") > 0);
		expect({
			receipt,
			moved: mainAddress() !== before,
			recorded: recorded(session, "MAIL_HELD_IN_PLAN_MODE"),
			notices: notices(peer, "MAIL_HELD_IN_PLAN_MODE"),
		}).toEqual({ receipt: "injected", moved: true, recorded: 0, notices: 1 });
	});

	it("takes with it a message that waited for its turn at `/new`, and tells its sender", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		// The idle delivery window waits: the message stays queued when `/new` takes the queues.
		const window = holdCompaction(1);
		const receipt = await sendBound(before, "MAIL_QUEUED_AT_NEW");
		await window.reached;
		const started = session.newSession();
		window.open();
		expect(await started).toBe(true);
		await until(() => notices(peer, "MAIL_QUEUED_AT_NEW") > 0);
		await settle(session);
		expect({
			receipt,
			moved: mainAddress() !== before,
			prompted: prompted("MAIL_QUEUED_AT_NEW"),
			recorded: recorded(session, "MAIL_QUEUED_AT_NEW"),
			notices: notices(peer, "MAIL_QUEUED_AT_NEW"),
		}).toEqual({ receipt: "woken", moved: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it("tells the agent that sent the message, at the address it sent from, in answer to it", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const sentFrom = AgentRegistry.global().get("Peer")?.address;
		const window = holdCompaction(1);
		const message = { ...handedOver("MAIL_ANSWERED_BY_NOTICE"), fromAddress: sentFrom };
		const receipt = await deliver(session, message);
		await window.reached;
		const started = session.newSession();
		window.open();
		expect(await started).toBe(true);
		await until(() => notices(peer, "MAIL_ANSWERED_BY_NOTICE") > 0);
		await settle(session);
		expect({
			receipt,
			notices: peer
				.filter(msg => msg.body.includes("was not delivered") && msg.body.includes("MAIL_ANSWERED_BY_NOTICE"))
				.map(msg => ({ toAddress: msg.toAddress, replyTo: msg.replyTo, wakeRelay: msg.wakeRelay })),
		}).toEqual({ receipt: "woken", notices: [{ toAddress: sentFrom, replyTo: message.id, wakeRelay: true }] });
	});

	it("tells no other agent that took the sender's id since", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const registry = AgentRegistry.global();
		registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: null });
		const sentFrom = registry.get("Peer")?.address;
		const before = mainAddress();
		const window = holdCompaction(1);
		const receipt = await sendBound(before, "MAIL_FROM_REPLACED_PEER");
		await window.reached;
		// Another agent takes the sender's id: the registry gives it another address.
		registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: null });
		const peer = inbox("Peer");
		const started = session.newSession();
		window.open();
		expect(await started).toBe(true);
		await settle(session);
		expect({
			receipt,
			replaced: sentFrom !== undefined && registry.get("Peer")?.address !== sentFrom,
			moved: mainAddress() !== before,
			notices: notices(peer, "MAIL_FROM_REPLACED_PEER"),
		}).toEqual({ receipt: "woken", replaced: true, moved: true, notices: 0 });
	});

	it("answers a subagent's send to its parent at once while the parent's `/new` waits for it, and tells the subagent", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const sub = inbox("Sub", { parentId: "Main" });
		const before = mainAddress();
		// `/new` waits, inside its window, for the subagent's send: a send that waited for `/new` would never end.
		let receipt: string | undefined;
		const save = manager.saveBeforeNewSession.bind(manager);
		manager.saveBeforeNewSession = async () => {
			receipt ??= (await IrcBus.global().send({ from: "Sub", to: "Main", body: "REPORT_DURING_NEW" })).outcome;
			return save();
		};
		expect(await session.newSession()).toBe(true);
		await until(() => notices(sub, "REPORT_DURING_NEW") > 0);
		await settle(session);
		expect({
			receipt,
			moved: mainAddress() !== before,
			prompted: prompted("REPORT_DURING_NEW"),
			recorded: recorded(session, "REPORT_DURING_NEW"),
			notices: notices(sub, "REPORT_DURING_NEW"),
		}).toEqual({ receipt: "woken", moved: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it("refuses a message when a listener of its arrival gives the agent another address, and queues nothing of it", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const manager = SessionManager.inMemory(dir.path());
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "irc_message") session.setDeliveryAddress(address + 1_000);
		});
		const receipt = await deliver(session, {
			id: "steer",
			from: "Main",
			to: "Sub",
			body: "STEER_IN_LISTENER",
			ts: Date.now(),
			toAddress: address,
		});
		unsubscribe();
		streaming.open();
		await turn;
		await settle(session);
		expect({
			receipt,
			prompted: prompted("STEER_IN_LISTENER"),
			recorded: recorded(session, "STEER_IN_LISTENER"),
			notices: notices(parentInbox, "STEER_IN_LISTENER"),
		}).toEqual({ receipt: "refused", prompted: 0, recorded: 0, notices: 0 });
	});

	it("takes with it the records of a wake whose preparation fails once `/new` committed, and tells their senders", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		// The wake's preparation parks after the wake took the records, and fails after `/new` gave a new address.
		const preparing = hold();
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockImplementationOnce(async () => {
			await preparing.pass();
			throw new Error("no prompt");
		});
		const receipt = await sendBound(before, "MAIL_IN_WAKE_FAILED_AFTER_NEW");
		await preparing.reached;
		const started = session.newSession();
		await until(() => mainAddress() !== before, 5_000);
		preparing.open();
		expect(await started).toBe(true);
		await until(() => notices(peer, "MAIL_IN_WAKE_FAILED_AFTER_NEW") > 0);
		await settle(session);
		expect({
			receipt,
			moved: mainAddress() !== before,
			prompted: prompted("MAIL_IN_WAKE_FAILED_AFTER_NEW"),
			recorded: recorded(session, "MAIL_IN_WAKE_FAILED_AFTER_NEW"),
			notices: notices(peer, "MAIL_IN_WAKE_FAILED_AFTER_NEW"),
		}).toEqual({ receipt: "woken", moved: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it.each([
		["`/new` goes on", true],
		["`/new` fails after the save", false],
	] as const)(
		"in plan mode, holds a message sent while `/new` saves the conversation it leaves until the window closes, when %s",
		async (_when, commits) => {
			const manager = SessionManager.create(dir.path(), dir.join("sessions"));
			await using main = await startAgent(manager);
			const { session } = main;
			await session.prompt("first task");
			await session.waitForIdle();
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const peer = inbox("Peer");
			const before = mainAddress();
			const left = manager.getSessionFile();
			if (!left) throw new Error("the session has no file");
			let receipt: string | undefined;
			const save = manager.saveBeforeNewSession.bind(manager);
			manager.saveBeforeNewSession = async () => {
				receipt ??= await sendBound(before, "MAIL_AT_SAVE_IN_PLAN_MODE");
				return save();
			};
			if (!commits) {
				manager.newSession = async () => {
					throw new Error("no new session");
				};
			}
			const started = await session.newSession().then(
				result => result,
				() => false,
			);
			if (commits) await until(() => notices(peer, "MAIL_AT_SAVE_IN_PLAN_MODE") > 0);
			await manager.flush();
			expect({
				receipt,
				started,
				moved: mainAddress() !== before,
				inLeftFile: fs.readFileSync(left, "utf8").includes("MAIL_AT_SAVE_IN_PLAN_MODE"),
				recorded: recorded(session, "MAIL_AT_SAVE_IN_PLAN_MODE"),
				notices: notices(peer, "MAIL_AT_SAVE_IN_PLAN_MODE"),
			}).toEqual(
				commits
					? { receipt: "injected", started: true, moved: true, inLeftFile: false, recorded: 0, notices: 1 }
					: { receipt: "injected", started: false, moved: false, inLeftFile: true, recorded: 1, notices: 0 },
			);
		},
	);

	it("takes with it the records of a wake whose turn observer gives the agent another address, and runs no turn for them", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		let finished: unknown = "not finished";
		session.setIrcWakeTurnObserver(records => {
			if (!records.some(record => JSON.stringify(record).includes("MAIL_AT_OBSERVER"))) return undefined;
			session.setDeliveryAddress(before + 1_000);
			return error => {
				finished = error;
			};
		});
		const receipt = await sendBound(before, "MAIL_AT_OBSERVER");
		await until(() => finished !== "not finished");
		session.setIrcWakeTurnObserver(undefined);
		await settle(session);
		expect({
			receipt,
			finished: finished instanceof Error ? finished.name : finished,
			prompted: prompted("MAIL_AT_OBSERVER"),
			recorded: recorded(session, "MAIL_AT_OBSERVER"),
			notices: notices(peer, "MAIL_AT_OBSERVER"),
		}).toEqual({
			receipt: "woken",
			finished: "IrcRecordsWithdrawnError",
			prompted: 0,
			recorded: 0,
			notices: 1,
		});
	});

	it("takes with it a record that a listener of its start gives another address before it is recorded, and tells its sender", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		// The wake fails to start, so the record goes to the transcript without a turn.
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockRejectedValueOnce(new Error("no prompt"));
		const unsubscribe = session.subscribe(event => {
			if (event.type === "message_start" && JSON.stringify(event.message).includes("MAIL_CUT_AT_START")) {
				session.setDeliveryAddress(before + 1_000);
			}
		});
		const receipt = await sendBound(before, "MAIL_CUT_AT_START");
		await until(() => notices(peer, "MAIL_CUT_AT_START") > 0);
		unsubscribe();
		await settle(session);
		expect({
			receipt,
			prompted: prompted("MAIL_CUT_AT_START"),
			recorded: recorded(session, "MAIL_CUT_AT_START"),
			inContext: session.agent.state.messages.filter(message =>
				JSON.stringify(message).includes("MAIL_CUT_AT_START"),
			).length,
			notices: notices(peer, "MAIL_CUT_AT_START"),
		}).toEqual({ receipt: "woken", prompted: 0, recorded: 0, inContext: 0, notices: 1 });
	});

	it("takes out of the request it prepares a parent's steer the run took, when the agent leaves the address meanwhile, and tells the parent", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const manager = SessionManager.inMemory(dir.path());
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		// The request after the steer reads its credential after the run took the steer: the agent leaves then.
		let armed = false;
		const getApiKey = session.agent.getApiKey;
		session.agent.getApiKey = async model => {
			if (armed) {
				armed = false;
				session.setDeliveryAddress(address + 1_000);
			}
			return getApiKey?.(model);
		};
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const receipt = await deliver(session, {
			id: "steer",
			from: "Main",
			to: "Sub",
			body: "STEER_IN_PREPARATION",
			ts: Date.now(),
			toAddress: address,
		});
		armed = true;
		streaming.open();
		await turn;
		await until(() => notices(parentInbox, "STEER_IN_PREPARATION") > 0);
		await settle(session);
		expect({
			receipt,
			left: !armed,
			prompted: prompted("STEER_IN_PREPARATION"),
			recorded: recorded(session, "STEER_IN_PREPARATION"),
			notices: notices(parentInbox, "STEER_IN_PREPARATION"),
		}).toEqual({ receipt: "injected", left: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it("takes with it a message whose request's dispatch callback gives the agent another address, and sends no request for it", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		let armed = true;
		session.agent.setOnModelCallDispatch(() => {
			if (!armed) return;
			armed = false;
			session.setDeliveryAddress(before + 1_000);
		});
		const receipt = await sendBound(before, "MAIL_CUT_AT_DISPATCH");
		await until(() => notices(peer, "MAIL_CUT_AT_DISPATCH") > 0);
		await settle(session);
		expect({
			receipt,
			left: !armed,
			prompted: prompted("MAIL_CUT_AT_DISPATCH"),
			recorded: recorded(session, "MAIL_CUT_AT_DISPATCH"),
			notices: notices(peer, "MAIL_CUT_AT_DISPATCH"),
		}).toEqual({ receipt: "woken", left: true, prompted: 0, recorded: 0, notices: 1 });
	});

	it("takes with it a parent's steer that a listener of its start in the run gives another address, and tells the parent", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const manager = SessionManager.inMemory(dir.path());
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		let ended = 0;
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "message_start" && JSON.stringify(event.message).includes("STEER_CUT_AT_START")) {
				session.setDeliveryAddress(address + 1_000);
			}
			if (event.type === "agent_end") {
				ended += event.messages.filter(message => JSON.stringify(message).includes("STEER_CUT_AT_START")).length;
			}
		});
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const receipt = await deliver(session, {
			id: "steer",
			from: "Main",
			to: "Sub",
			body: "STEER_CUT_AT_START",
			ts: Date.now(),
			toAddress: address,
		});
		streaming.open();
		await turn;
		await until(() => notices(parentInbox, "STEER_CUT_AT_START") > 0);
		unsubscribe();
		await settle(session);
		expect({
			receipt,
			recorded: recorded(session, "STEER_CUT_AT_START"),
			inContext: session.agent.state.messages.filter(message =>
				JSON.stringify(message).includes("STEER_CUT_AT_START"),
			).length,
			// The request the steer went out in was the conversation's it was bound to; the next is the new one's.
			lastRequest: requests.at(-1)?.includes("STEER_CUT_AT_START"),
			ended,
			notices: notices(parentInbox, "STEER_CUT_AT_START"),
		}).toEqual({ receipt: "injected", recorded: 0, inContext: 0, lastRequest: false, ended: 0, notices: 1 });
	});

	it("takes with it a message the shutdown flush records when a listener of its start gives the agent another address", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		if (before === undefined) throw new Error("Main has no address");
		const unsubscribe = session.agent.subscribe(event => {
			if (event.type === "message_start" && JSON.stringify(event.message).includes("MAIL_AT_SHUTDOWN")) {
				session.setDeliveryAddress(before + 1_000);
			}
		});
		// The idle delivery window still holds it when disposal begins: the shutdown flush records it.
		const receipt = await sendBound(before, "MAIL_AT_SHUTDOWN");
		session.beginDispose();
		await until(() => notices(peer, "MAIL_AT_SHUTDOWN") > 0);
		unsubscribe();
		expect({
			receipt,
			prompted: prompted("MAIL_AT_SHUTDOWN"),
			recorded: recorded(session, "MAIL_AT_SHUTDOWN"),
			inContext: session.agent.state.messages.filter(message => JSON.stringify(message).includes("MAIL_AT_SHUTDOWN"))
				.length,
			notices: notices(peer, "MAIL_AT_SHUTDOWN"),
		}).toEqual({ receipt: "woken", prompted: 0, recorded: 0, inContext: 0, notices: 1 });
	});

	it("tells no one of a parent's automatic answer that a steer carried to the address the agent leaves", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const manager = SessionManager.inMemory(dir.path());
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const receipt = await deliver(session, {
			id: "relay",
			from: "Main",
			to: "Sub",
			body: "AUTOMATIC_ANSWER_FOR_LEFT",
			ts: Date.now(),
			toAddress: address,
			wakeRelay: true,
		});
		session.setDeliveryAddress(address + 1_000);
		streaming.open();
		await turn;
		await settle(session);
		expect({
			receipt,
			prompted: prompted("AUTOMATIC_ANSWER_FOR_LEFT"),
			recorded: recorded(session, "AUTOMATIC_ANSWER_FOR_LEFT"),
			notices: parentInbox.filter(message => message.body.includes("AUTOMATIC_ANSWER_FOR_LEFT")).length,
		}).toEqual({ receipt: "injected", prompted: 0, recorded: 0, notices: 0 });
	});

	it("forgets, with no notice, a message whose wake waits for a compaction when the conversation is rewound", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		const peer = inbox("Peer");
		const before = mainAddress();
		// The idle delivery window finds no compaction; the wake it starts waits for one.
		const compaction = holdCompaction(2);
		const receipt = await sendBound(before, "MAIL_PARKED_AT_REWIND");
		await compaction.reached;
		await session.abortForRewind();
		compaction.open();
		await settle(session);
		expect({
			receipt,
			kept: mainAddress() === before,
			prompted: prompted("MAIL_PARKED_AT_REWIND"),
			recorded: recorded(session, "MAIL_PARKED_AT_REWIND"),
			notices: notices(peer, "MAIL_PARKED_AT_REWIND"),
		}).toEqual({ receipt: "woken", kept: true, prompted: 0, recorded: 0, notices: 0 });
	});
});

describe("an address the agent keeps", () => {
	it("over `/clear`, keeps a message accepted before it that still waits for its turn, and gives it to the cleared conversation", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		await session.prompt("first task");
		await session.waitForIdle();
		const peer = inbox("Peer");
		const before = mainAddress();
		// The idle delivery window waits: the message stays queued when `/clear` takes the queues.
		const window = holdCompaction(1);
		const receipt = await sendBound(before, "MAIL_BEFORE_CLEAR");
		await window.reached;
		const cleared = session.resetSessionContext();
		window.open();
		expect(await cleared).toBeDefined();
		const delivered = await until(() => prompted("MAIL_BEFORE_CLEAR") > 0);
		await settle(session);
		expect({
			kept: mainAddress() === before,
			receipt,
			delivered,
			recorded: recorded(session, "MAIL_BEFORE_CLEAR"),
			notices: notices(peer, "MAIL_BEFORE_CLEAR"),
		}).toEqual({ kept: true, receipt: "woken", delivered: true, recorded: 1, notices: 0 });
	});

	it("over `/clear`, keeps a message whose wake waits for a compaction, and gives it to the cleared conversation", async () => {
		const manager = SessionManager.inMemory(dir.path());
		await using main = await startAgent(manager);
		const { session } = main;
		await session.prompt("first task");
		await session.waitForIdle();
		const peer = inbox("Peer");
		const before = mainAddress();
		// The idle delivery window finds no compaction; the wake it starts waits for one while `/clear` runs.
		const compaction = holdCompaction(2);
		const receipt = await sendBound(before, "MAIL_PARKED_OVER_CLEAR");
		await compaction.reached;
		const cleared = session.resetSessionContext();
		compaction.open();
		expect(await cleared).toBeDefined();
		const delivered = await until(() => prompted("MAIL_PARKED_OVER_CLEAR") > 0);
		await settle(session);
		expect({
			kept: mainAddress() === before,
			receipt,
			delivered,
			recorded: recorded(session, "MAIL_PARKED_OVER_CLEAR"),
			notices: notices(peer, "MAIL_PARKED_OVER_CLEAR"),
		}).toEqual({ kept: true, receipt: "woken", delivered: true, recorded: 1, notices: 0 });
	});

	it("over `/move`, keeps a parent's steer and a peer's interrupt queued mid-turn, and takes mail bound to it after", async () => {
		const parentInbox = inbox("Main", { kind: "main" });
		const peer = inbox("Peer");
		for (const name of ["here", "elsewhere"]) fs.mkdirSync(dir.join(name), { recursive: true });
		const manager = SessionManager.create(dir.join("here"), dir.join("sessions-here"));
		await using sub = await startAgent(manager, { agentId: "Sub", parentAgentId: "Main" });
		const { session } = sub;
		const address = AgentRegistry.global().get("Sub")?.address;
		if (address === undefined) throw new Error("Sub has no address");
		const streaming = hold();
		requestHold = streaming;
		const turn = session.prompt("the assignment");
		await streaming.reached;
		const bound = (id: string, from: string, body: string): IrcMessage => ({
			id,
			from,
			to: "Sub",
			body,
			ts: Date.now(),
			toAddress: address,
		});
		const receipts = [
			await deliver(session, bound("steer", "Main", "STEER_OVER_MOVE")),
			await deliver(session, bound("interrupt", "Peer", "INTERRUPT_OVER_MOVE")),
		];
		await session.moveSession(dir.join("elsewhere"), dir.join("sessions-elsewhere"));
		const movedTo = manager.getCwd();
		streaming.open();
		await turn;
		const after = await sendBound(address, "MAIL_AFTER_MOVE", "Sub");
		const mail = ["STEER_OVER_MOVE", "INTERRUPT_OVER_MOVE", "MAIL_AFTER_MOVE"];
		const delivered = await until(() => mail.every(marker => prompted(marker) > 0));
		await settle(session);
		expect({
			moved: movedTo === dir.join("elsewhere"),
			kept: AgentRegistry.global().get("Sub")?.address === address,
			receipts,
			after,
			delivered,
			notices: [notices(parentInbox, "STEER_OVER_MOVE"), ...mail.slice(1).map(marker => notices(peer, marker))],
		}).toEqual({
			moved: true,
			kept: true,
			receipts: ["injected", "injected"],
			after: "woken",
			delivered: true,
			notices: [0, 0, 0],
		});
	});
});

for (const { adapter, url } of ROW_LEASE_BACKENDS) {
	describe.skipIf(!url)(`a subagent transcript on ${adapter} that follows its parent`, () => {
		it("keeps the agent's conversation and address with the transcript, and the mail queued for it and sent to it after", async () => {
			await using db = await openLeaseDb(adapter, url ?? "");
			const storage = await db.open({ lease: STILL });
			const parent = SessionManager.create(db.dir.join("project"), db.dir.join("sessions", "-project-"), storage);
			parent.appendMessage(userTurn("parent's turn"));
			parent.appendMessage(reply("parent's reply"));
			await parent.flush();
			const file = parent.getSessionFile() ?? "";
			const child = path.join(file.slice(0, -".jsonl".length), "Worker.jsonl");
			await storage.writeText(
				child,
				`${JSON.stringify({ type: "session", version: 3, id: "Worker", timestamp: new Date().toISOString(), cwd: db.dir.join("project") })}\n`,
			);
			await storage.drain();
			const worker = await SessionManager.open(child, undefined, storage, { suppressBreadcrumb: true });
			await using main = await startAgent(worker);
			const registered = AgentRegistry.global().get("Main")?.sessionFile;
			const before = mainAddress();
			// A message waits out the idle delivery window while the transcript follows its parent.
			const window = holdCompaction(1);
			const queued = await sendBound(before, "MAIL_QUEUED_BEFORE_FOLLOW");
			await window.reached;

			// The parent looks dead to the database: another store takes its lease over.
			await db.ageLease(parent.getSessionId(), STILL.expiryMs + 30_000);
			const taker = await SessionManager.open(file, undefined, await db.open({ lease: STILL }));
			try {
				taker.appendMessage(userTurn("taker's turn"));
				await taker.flush();
				// The transcript writes first and waits for its parent to move; the parent's next write moves it off.
				worker.appendMessage(userTurn("subagent's late turn"));
				const workerFlush = worker.flush();
				parent.appendMessage(userTurn("parent's late turn"));
				await parent.flush();
				await workerFlush;
				const moved = worker.getSessionFile();
				const kept = mainAddress() === before;
				window.open();
				// The same conversation at another path: mail bound to the address the agent had reaches it.
				const bound = await sendBound(before, "MAIL_BOUND_AFTER_FOLLOW");
				const mail = ["MAIL_QUEUED_BEFORE_FOLLOW", "MAIL_BOUND_AFTER_FOLLOW"];
				const delivered = await until(() => mail.every(marker => prompted(marker) > 0));
				await main.session.waitForIdle();
				expect({
					followed: moved !== child && moved?.endsWith(`${path.sep}Worker.jsonl`),
					registeredBefore: registered === child,
					registered: AgentRegistry.global().get("Main")?.sessionFile === moved,
					kept,
					queued,
					bound,
					delivered,
					recorded: mail.map(marker => recorded(main.session, marker)),
				}).toEqual({
					followed: true,
					registeredBefore: true,
					registered: true,
					kept: true,
					queued: "woken",
					bound: "woken",
					delivered: true,
					recorded: [1, 1],
				});
			} finally {
				await taker.close();
				await parent.close();
			}
		}, 60_000);
	});
}
