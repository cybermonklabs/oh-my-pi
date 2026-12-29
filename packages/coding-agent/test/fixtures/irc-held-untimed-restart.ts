/**
 * Child process for test/irc-held-untimed-restart.test.ts (after test/irc-held-restart.test.ts's fixture): an omp process in which a peer messages a finished subagent and
 * then ends, and the next process, which reopens the subagent's transcript.
 *
 * `hold <root> <when> <exit>`: subagent `Sub` (parent `Main`), finished, its transcript a file under `<root>`. Peer
 * `Peer` sends it {@link FIRST}, which wakes a turn, and {@link SECOND} as that turn starts, so its IRC bridge
 * queues SECOND as an interrupt. `<when>`: `stop`, every route cools past `retry.maxDelayMs`, so the turn ends on
 * the `model_cooldown` route stop and sends nothing; `midturn`, the model holds the turn's one request open. Peer's
 * `wait` then runs once. The process then ends: `release` as the process exit tears it down
 * (`AgentLifecycleManager.dispose`, the subagent adopted as a finished one is), `kill` by SIGKILL once its
 * transcript is flushed (a crash).
 *
 * `reopen <root> <journal>`: a new process reads the transcript, revives `Sub` from it (its route open, every
 * request answered), runs Peer's `wait`, then has Peer send {@link FRESH} and records the turn that answers it.
 *
 * Each phase prints one JSON line with what it saw.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Context, type Model, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const SUB = "Sub";
const PEER = "Peer";
/** Wakes the subagent's turn. */
const FIRST = "FIRST-HELD-RESTART-QUESTION";
/** Reaches the subagent while that turn runs: the message the restart is about. */
const SECOND = "SECOND-HELD-RESTART-QUESTION";
/** Peer's message in the new process. */
const FRESH = "FRESH-AFTER-RESTART-QUESTION";

const HOUR_MS = 60 * 60_000;
/** GPT-6.2 Sol as the machines' models.yml declares it, for a catalog that lacks it. */
const SOL_YML = `  openai:
    baseUrl: https://api.openai.com/v1
    api: openai-responses
    apiKey: openai-test-key
    models:
      - {id: gpt-6.2-sol, name: GPT-6.2 Sol, reasoning: true, input: [text, image], contextWindow: 922000, maxTokens: 128000, cost: {input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5}}
`;

/** What the subagent's live session and the bus say about Peer's messages. */
interface Owed {
	ircWakesPending: boolean;
	queuedFromPeer: boolean;
	queuedSenders: string[];
	/** Agents Peer messaged, any time in this process, that have not answered (`IrcBus.unansweredSends`). */
	unansweredByPeer: string[];
	/** `IrcBus.hasPendingDeliveries`: messages the bus keeps for the subagent; null where the bus has no such method. */
	busHolds: boolean | null;
	/** Messages in the subagent's bus mailbox. */
	mailbox: number;
}

/** Where a message text appears in a transcript file. */
interface JournalHits {
	/** One per entry line that carries the text: its entry type and, for a custom record, its custom type. */
	entries: string[];
}

const [phase, root, ...rest] = process.argv.slice(2);
if (!root || (phase !== "hold" && phase !== "reopen")) {
	throw new Error("usage: irc-held-restart.ts hold <root> <stop|midturn> <release|kill> | reopen <root> <journal>");
}

registerMockApi("test/irc-held-restart");
fs.writeFileSync(
	path.join(root, "models.yml"),
	`providers:\n${getBundledModel("openai", "gpt-6.2-sol") ? "" : SOL_YML}`,
);
const authStorage = createInMemoryAuthStorage();
for (const provider of ["openai", "anthropic"]) authStorage.keys.setRuntime(provider, `${provider}-test-key`);
const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
const sol = modelRegistry.find("openai", "gpt-6.2-sol");
if (!sol) throw new Error("Expected openai/gpt-6.2-sol in the registry");
const model: Model = sol;
const route = formatModelStringWithRouting(model);

/** Each request that reached the provider: the subagent's own agent's, and its side stream's. */
const requests = { agent: [] as Context[], side: [] as Context[] };
let answer: () => MockResponse = () => ({ content: ["ok"] });
function streamOf(by: keyof typeof requests) {
	const mock = createMockModel({
		provider: model.provider,
		id: model.id,
		handler: context => {
			requests[by].push(context);
			return answer();
		},
	});
	// The route guards read the route's `@upstream` from the model's routing.
	if (model.compat !== undefined) Object.defineProperty(mock, "compat", { value: model.compat });
	return (_model: Model, context: Context, options?: SimpleStreamOptions) => streamSimple(mock, context, options);
}

/** The subagent's session over `sessionManager`, as a revive builds it from its transcript, registered under Main. */
function openSubagent(sessionManager: SessionManager): AgentSession {
	const agent = new Agent({
		getApiKey: candidate => `${candidate.provider}-test-key`,
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [],
			messages: sessionManager.buildSessionContext().messages,
		},
		convertToLlm,
		streamFn: streamOf("agent"),
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": 3,
		// A cooldown past this ends the run on its route stop and sends nothing.
		"retry.maxDelayMs": 50,
		"retry.modelFallback": true,
		...(rest[2] === "untimed" ? { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" } : {}),
		"retry.fallbackChains": {},
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		"providers.cacheWarming": "off",
	});
	settings.setModelRole("default", route);
	const live = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		sideStreamFn: streamOf("side"),
		agentId: SUB,
		agentKind: "sub",
	});
	const registry = AgentRegistry.global();
	registry.register({ id: MAIN_AGENT_ID, displayName: "main", kind: "main", session: null, status: "parked" });
	registry.register({
		id: PEER,
		displayName: "peer",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: null,
		status: "parked",
	});
	registry.register({
		id: SUB,
		displayName: "sub",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: live,
		sessionFile: sessionManager.getSessionFile() ?? null,
	});
	registry.setStatus(SUB, "idle");
	return live;
}

function owed(live: AgentSession): Owed {
	const bus = IrcBus.global() as IrcBus;
	// Read by name: the bus before the hand-back to it (an older commit this fixture also runs at) has no such method.
	const holds = Reflect.get(bus, "hasPendingDeliveries");
	return {
		ircWakesPending: live.ircWakesPending,
		queuedFromPeer: live.hasQueuedIrcFrom(PEER),
		queuedSenders: live.queuedIrcSenders(),
		unansweredByPeer: bus.unansweredSends(PEER, 0).map(row => row.to),
		busHolds: typeof holds === "function" ? Boolean(holds.call(bus, SUB)) : null,
		mailbox: bus.unreadCount(SUB),
	};
}

function journalHits(journal: string, text: string): JournalHits {
	const entries: string[] = [];
	for (const line of fs.readFileSync(journal, "utf8").split("\n")) {
		if (!line.includes(text)) continue;
		const entry: unknown = JSON.parse(line);
		if (typeof entry !== "object" || entry === null) {
			entries.push(typeof entry);
			continue;
		}
		const type = "type" in entry ? String(entry.type) : "untyped";
		entries.push(
			"customType" in entry && typeof entry.customType === "string" ? `${type}:${entry.customType}` : type,
		);
	}
	return { entries };
}

/** Peer's `wait`, as its tool runs it in Peer's conversation: its text, whether it is an idle poll, and how long it took. */
async function peerWait(): Promise<{ text: string; useless: boolean; ms: number }> {
	const session = {
		cwd: root,
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		getAgentId: () => PEER,
	} as unknown as ToolSession;
	const started = performance.now();
	const result = await new WaitTool(session).execute("peer-wait", {});
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	return { text, useless: result.useless === true, ms: Math.round(performance.now() - started) };
}

async function until(what: string, done: () => boolean): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`${what} did not happen within 20 s`);
		await Bun.sleep(5);
	}
}

/** Writes the phase's JSON line and waits until it is out, so a SIGKILL right after cannot lose it. */
async function report(value: object): Promise<void> {
	await Bun.write(Bun.stdout, `${JSON.stringify({ pid: process.pid, ...value })}\n`);
}

/** Whether `text` is in a request's (or a context's) messages. */
const carries = (messages: readonly unknown[] | undefined, text: string): boolean =>
	JSON.stringify(messages ?? []).includes(text);

if (phase === "hold") {
	const [when, exit] = rest;
	if ((when !== "stop" && when !== "midturn") || (exit !== "release" && exit !== "kill")) {
		throw new Error(`unknown hold mode: ${when} ${exit}`);
	}
	const cwd = path.join(root, "work");
	fs.mkdirSync(cwd, { recursive: true });
	const sessionManager = SessionManager.create(cwd, path.join(root, "sessions"));
	// The subagent's finished task run.
	sessionManager.appendMessage({ role: "user", content: "Review the change and report.", timestamp: Date.now() });
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Reviewed: no findings." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	});
	const journal = sessionManager.getSessionFile();
	if (!journal) throw new Error("Expected a file-backed transcript");
	const live = openSubagent(sessionManager);
	const notices: IrcMessage[] = [];
	if (rest[2] === "untimed") {
		const health = authStorage.health.model.bind(authStorage.health);
		authStorage.health.model = async (provider, ...args) =>
			provider === "openai"
				? {
						state: "reserve",
						accounts: [{ credentialId: 1, credentialType: "oauth", selected: true, state: "reserve" }],
					}
				: health(provider, ...args);
		const peer = {
			deliverIrcMessage: async (message: IrcMessage) => {
				notices.push(message);
				return "injected";
			},
			emitIrcRelayObservation() {},
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		registry.attachSession(PEER, peer);
		registry.setStatus(PEER, "idle");
	} else if (when === "stop") modelRegistry.suppressSelector(route, Date.now() + HOUR_MS, "error: 429 rate limited");
	else answer = () => ({ delayMs: HOUR_MS, content: ["late"] });

	const bus = IrcBus.global() as IrcBus;
	// The second message reaches the subagent as the turn the first woke starts: the bridge queues it as an interrupt.
	let second: Promise<IrcDeliveryReceipt> | undefined;
	const unsubscribe = live.agent.subscribe(event => {
		if (event.type !== "agent_start" || second) return;
		second = bus.send({ from: PEER, to: SUB, body: SECOND });
	});
	const first = await bus.send({ from: PEER, to: SUB, body: FIRST });
	if (when === "stop") {
		await until("the wake turn's route stop", () => live.lastRouteStop !== undefined);
		await live.waitForIdle();
	} else {
		await until("the wake turn's request", () => requests.agent.length === 1);
	}
	unsubscribe();
	const secondReceipt = await second;
	// Real time: the session settles after its turn with no event to await (a hand-back to the bus runs there).
	await Bun.sleep(50);
	const beforeExit = owed(live);
	if (rest[2] === "untimed")
		await until("terminal notice from Sub", () =>
			notices.some(message => message.body.includes("The message is dropped")),
		);
	const waitBeforeExit = await peerWait();
	const common = {
		journal,
		notices,
		receipts: [first.outcome, secondReceipt?.outcome ?? "not sent"],
		stop: live.lastRouteStop?.code ?? null,
		requests: requests.agent.length,
		sideRequests: requests.side.length,
		secondInRequests: requests.agent.some(context => carries(context.messages, SECOND)),
		beforeExit,
		waitBeforeExit,
	};
	if (exit === "kill") {
		await sessionManager.flush();
		await report({ ...common, journalAtExit: journalHits(journal, SECOND) });
		process.kill(process.pid, "SIGKILL");
	} else {
		// As the process exit releases a finished subagent: its lifecycle adopted it when its task run ended.
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.adopt(SUB, { idleTtlMs: 0 });
		if (when === "midturn") AgentRegistry.global().setStatus(SUB, "running");
		await lifecycle.dispose();
		// The dispose may have closed the manager already; this only makes sure its last writes are on disk.
		await sessionManager.flush().catch(() => {});
		await report({
			...common,
			registeredAfterExit: AgentRegistry.global().get(SUB) !== undefined,
			journalAtExit: journalHits(journal, SECOND),
		});
		process.exit(0);
	}
} else {
	const [journal] = rest;
	if (!journal) throw new Error("reopen needs the transcript path");
	const journalAtOpen = journalHits(journal, SECOND);
	const sessionManager = await SessionManager.open(journal);
	const contextHasSecond = carries(sessionManager.buildSessionContext().messages, SECOND);
	const live = openSubagent(sessionManager);
	await live.waitForIdle();
	// Real time: what a revive would start on its own (a wake, a re-delivery) has no event to await; it shows up here
	// as a request or a queued record.
	await Bun.sleep(200);
	const afterRevive = owed(live);
	const requestsAfterRevive = requests.agent.length;
	const wait = await peerWait();
	const bus = IrcBus.global() as IrcBus;
	const fresh = await bus.send({ from: PEER, to: SUB, body: FRESH });
	await until("the fresh message's turn", () => requests.agent.some(context => carries(context.messages, FRESH)));
	await live.waitForIdle();
	const freshTurn = requests.agent.at(-1)?.messages;
	await report({
		journal,
		journalAtOpen,
		contextHasSecond,
		afterRevive,
		requestsAfterRevive,
		sideRequests: requests.side.length,
		wait,
		fresh: {
			receipt: fresh.outcome,
			requests: requests.agent.length,
			sawSecond: carries(freshTurn, SECOND),
			sawFresh: carries(freshTurn, FRESH),
		},
		afterFresh: owed(live),
	});
	await live.dispose();
	process.exit(0);
}
