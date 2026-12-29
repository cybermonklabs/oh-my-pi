/**
 * Three requests that carry the session's conversation outside its main loop take it from the session's request
 * builder and send through the session's sender:
 *
 * - unexpected-stop: the smart unexpected-stop judgment (`TurnRecovery`) sends the operator's latest request to the
 *   judge role;
 * - sharpshooter: the sharpshooter extraction (`maybeStartSharpshooterExtraction`) sends the previous human turn and
 *   the latest assistant reply on a user `message_start`;
 * - omfg: `/omfg` validates its candidate rule by sending the assistant outputs of the conversation to the TTSR judge
 *   (`ruleJudge()`).
 *
 * A committed `/tree` whose context install fails leaves the live history behind the journal (the stale mark): it
 * still holds A's later turn, the journal's branch only A's root turn. Each row commits that move where the path can
 * observe it (inside the run's model call, or inside `/omfg`'s side turn) and checks what the path then sends: the
 * journal's branch, or nothing with the cause told to the user; never A's later turn. The control makes the same move
 * without the fault, and the path sends.
 */
import { afterEach, beforeAll, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/sdk";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import { Container } from "@oh-my-pi/pi-tui";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { A_LATER, A_ROOT, A_WHOLE, marksIn, outcomeOf } from "../helpers/transition-journals";

/** What each user turn of the journal says after its mark. */
const TASK = "fix the parser recovery bug in the tokenizer";
const STEER_TEXT =
	"PROBE_STEER also make sure the tokenizer keeps its column offsets when it recovers from an unterminated string";
const RULE = JSON.stringify({
	name: "probe-tokenizer",
	description: "Flags replies about the tokenizer",
	condition: ["tokenizer"],
	question: "Does this reply talk about the tokenizer?",
	scope: ["text"],
	body: "Stop talking about the tokenizer.",
});

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected the bundled model ${provider}/${id}`);
	return model;
}

function reply(model: Model, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 16,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 24,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

/** The entry of the turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected an entry holding ${text}`);
	return entry.id;
}

interface MoveResult {
	outcome: string;
	matches: boolean;
	live: string[];
	landed: string[];
}

/** `/tree` back from A's later turn; with `fault`, both context installs fail after the move committed. */
async function moveBack(session: AgentSession, fault: boolean): Promise<MoveResult> {
	const install = fault
		? spyOn(session, "replaceMessagesFromSessionContext").mockImplementation(() => {
				throw new Error("cannot install the landed branch");
			})
		: undefined;
	const outcome = await outcomeOf(session.navigateTree(entryOf(session, A_LATER)));
	install?.mockRestore();
	return {
		outcome: outcome.slice(0, 4),
		matches: session.contextMatchesJournal,
		live: marksIn(session.agent.state.messages),
		landed: marksIn(session.sessionManager.buildSessionContext().messages),
	};
}

/** One request a provider received: where, the judgment's questions, the marks it carried, and its body. */
interface Sent {
	url: string;
	questions: string[];
	marks: string[];
	body: string;
}

/** Stub `fetch`: every request is recorded and refused (a System One judgment with a plain 400). */
function stubProviders(): Sent[] {
	const sent: Sent[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = String(input);
			const text = requestBodyText(init) ?? "";
			let questions: string[] = [];
			try {
				const body = JSON.parse(text) as { questions?: Record<string, unknown> };
				questions = Object.keys(body.questions ?? {});
			} catch {}
			sent.push({ url, questions, marks: marksIn(text), body: text });
			if (url.endsWith("/v1/systemone")) return new Response("bad request", { status: 400 });
			return new Response(
				JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
				{ status: 400, headers: { "content-type": "application/json" } },
			);
		}),
	);
	return sent;
}

/**
 * Wait, in real time, until `done` holds, at most `ms`. Real time: the transitions run real journal I/O, which fake
 * timers would stall, and these paths run beside the turn with no promise the session hands out.
 */
async function until(done: () => boolean, ms = 6_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!done() && Date.now() < deadline) await Bun.sleep(20);
}

/** The words of the session's refusal of a request built before a committed transition the live history lacks. */
const told = (notices: readonly string[]) => notices.some(notice => notice.includes("committed"));

/**
 * What a path sent after the move: in the stale case the journal's branch (`landed`), or nothing with the cause told
 * to the user; in the control, `landed`. Never A's later turn.
 */
function expectSentOnly(stale: boolean, sent: readonly string[][], landed: readonly string[], notices: string[]) {
	expect(sent.some(marks => marks.includes(A_LATER))).toBe(false);
	if (stale && sent.length === 0) {
		expect(told(notices)).toBe(true);
		return;
	}
	expect(sent.length).toBeGreaterThan(0);
	for (const marks of sent) expect(marks.filter(mark => mark !== A_LATER)).toEqual([...landed]);
}

const openSessions: AgentSession[] = [];
const authStorages: AuthStorage[] = [];
const roots: string[] = [];
const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;

beforeAll(async () => {
	await initTheme();
});

beforeEach(() => {
	// A provider proxy moves first-party Anthropic requests onto `globalThis.fetch`, where the stub answers them.
	Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
	__resetProxyCache();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of openSessions.splice(0)) await session.dispose();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
	else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
	__resetProxyCache();
});

/**
 * A real session on a journal with A's two turns, each answered, its agent holding the journal's context. Only
 * Anthropic and TypeSafe credentials exist. `notices` collects what the session tells the user.
 */
async function openSession(
	tempDir: TempDir,
	settingsValues: Record<string, unknown>,
	roles: Record<string, string>,
	config: Partial<ConstructorParameters<typeof AgentSession>[0]> = {},
) {
	const model = bundled("anthropic", "claude-sonnet-4-5");
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("anthropic", "sk-ant-test");
	authStorage.keys.setRuntime("typesafe", "ts-key");
	const source = authStorage.keys.source.bind(authStorage.keys);
	vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
		provider === "anthropic" || provider === "typesafe" ? source(provider, sourceOptions) : undefined,
	);
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	for (const mark of A_WHOLE) {
		manager.appendMessage({
			role: "user",
			content: `${mark} ${TASK}`,
			attribution: "user",
			timestamp: Date.now(),
		} as never);
		manager.appendMessage(reply(model, `I looked at ${mark} and the tokenizer state.`));
	}
	await manager.flush();
	const settings = Settings.isolated({ "retry.enabled": false, "todo.enabled": false, ...settingsValues });
	for (const [role, selector] of Object.entries(roles)) settings.setModelRole(role, selector);
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "sk-ant-test",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
		}),
		sessionManager: manager,
		settings,
		modelRegistry,
		...config,
	} as ConstructorParameters<typeof AgentSession>[0]);
	openSessions.push(session);
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice") notices.push(event.message);
	});
	return { session, settings, modelRegistry, notices };
}

/** A run the session starts on its own: a custom message with `triggerTurn`. */
function triggerTurn(session: AgentSession): Promise<string> {
	return outcomeOf(
		session.sendCustomMessage(
			{ customType: "probe-note", content: "a background job finished", display: true } as never,
			{ triggerTurn: true },
		),
	);
}

it.each([true, false])(
	"unexpected-stop: the smart judgment after a /tree move during the run sends no turn the move left, stale: %p",
	async stale => {
		using tempDir = TempDir.createSync("@omp-census-hunt-stop-");
		const sent = stubProviders();
		const { session, notices } = await openSession(
			tempDir,
			{ "compaction.enabled": false, "features.unexpectedStopDetection": "smart" },
			{ judge: "typesafe/jev-1.14.0" },
		);
		let setup: MoveResult | undefined;
		const main = createMockModel({
			handler: async () => {
				if (!setup) setup = await moveBack(session, stale);
				return { content: ["I will now update the tokenizer recovery and then rerun the parser tests."] };
			},
		});
		session.agent.streamFn = main.stream;

		const outcome = await triggerTurn(session);
		await session.waitForIdle();
		await until(() => sent.some(request => request.questions.includes("stopped")) || told(notices));

		expect({ outcome: outcome.slice(0, 4), mainCalls: main.calls.length, setup }).toMatchObject({
			outcome: "ran:",
			mainCalls: 1,
			setup: { outcome: "ran:", matches: !stale, live: stale ? A_WHOLE : [A_ROOT], landed: [A_ROOT] },
		});
		const judged = sent.filter(request => request.questions.includes("stopped")).map(request => request.marks);
		expectSentOnly(stale, judged, [A_ROOT], notices);
	},
);

it.each([true, false])(
	"sharpshooter: the extraction of a steer after a /tree move during the run sends no turn the move left, stale: %p",
	async stale => {
		using tempDir = TempDir.createSync("@omp-census-hunt-sharpshooter-");
		const sent = stubProviders();
		const { session, settings, modelRegistry, notices } = await openSession(
			tempDir,
			{
				"compaction.enabled": false,
				"sharpshooter.model": "anthropic/claude-sonnet-4-5",
				"sharpshooter.intervalMinutes": 100000,
			},
			{},
		);
		sharpshooterBackend.start({ session, settings, modelRegistry, agentDir: tempDir.path(), taskDepth: 0 });
		let setup: MoveResult | undefined;
		let steer: Promise<string> | undefined;
		const main = createMockModel({
			handler: async () => {
				if (!setup) {
					setup = await moveBack(session, stale);
					steer = outcomeOf(session.steer(STEER_TEXT));
					return { content: ["first step done"] };
				}
				return { content: ["second step done"] };
			},
		});
		session.agent.streamFn = main.stream;

		const outcome = await triggerTurn(session);
		await session.waitForIdle();
		await until(() => sent.some(request => request.body.includes("PROBE_STEER")) || told(notices));
		const steered = await steer;

		expect({ outcome: outcome.slice(0, 4), steered: steered?.slice(0, 4), setup }).toMatchObject({
			outcome: "ran:",
			steered: "ran:",
			setup: { outcome: "ran:", matches: !stale, live: stale ? A_WHOLE : [A_ROOT], landed: [A_ROOT] },
		});
		const extractions = sent
			.filter(
				request =>
					request.url.startsWith("https://api.anthropic.com/v1/messages") && request.body.includes("PROBE_STEER"),
			)
			.map(request => request.marks);
		expectSentOnly(stale, extractions, [A_ROOT], notices);
	},
);

it.each([true, false])(
	"omfg: /omfg validation after a /tree move during its side turn sends the judge no turn the move left, stale: %p",
	async stale => {
		using tempDir = TempDir.createSync("@omp-census-hunt-omfg-");
		const sent = stubProviders();
		let setup: MoveResult | undefined;
		// The session the side turn moves: set once it exists, after the side stream it is built with.
		const current: { session?: AgentSession } = {};
		const side = createMockModel({
			handler: async () => {
				if (!setup && current.session) setup = await moveBack(current.session, stale);
				return { content: [RULE] };
			},
		});
		const { session, notices } = await openSession(
			tempDir,
			{ "compaction.enabled": false, "ttsr.judge": "on" },
			{ judge: "typesafe/jev-1.14.0" },
			{ sideStreamFn: side.stream },
		);
		current.session = session;

		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omfg-census-"));
		roots.push(root);
		// The controller asks a person after validation: the first ask is the signal that validation is done.
		const asked = Promise.withResolvers<string>();
		const ctx = {
			ui: { requestRender: () => {} },
			omfgContainer: new Container(),
			session,
			sessionManager: session.sessionManager,
			settings: { getAgentDir: () => path.join(root, "agent") },
			showStatus: () => {},
			showError: (message: string) => asked.resolve(`error:${message}`),
			showHookConfirm: async (title: string) => {
				asked.resolve(`confirm:${title}`);
				return false;
			},
			showHookSelector: async (title: string) => {
				asked.resolve(`selector:${title}`);
				return undefined;
			},
			showHookInput: async () => undefined,
		} as unknown as InteractiveModeContext;
		const controller = new OmfgController(ctx);
		await controller.start("stop talking about the tokenizer");
		const firstAsk = await asked.promise;
		controller.dispose();

		expect({ sideCalls: side.calls.length, setup }).toMatchObject({
			sideCalls: 1,
			setup: { outcome: "ran:", matches: !stale, live: stale ? A_WHOLE : [A_ROOT], landed: [A_ROOT] },
		});
		const judged = sent
			.filter(request => !request.url.startsWith("https://api.anthropic.com"))
			.map(request => request.marks);
		expectSentOnly(stale, judged, [A_ROOT], [...notices, firstAsk]);
	},
);
