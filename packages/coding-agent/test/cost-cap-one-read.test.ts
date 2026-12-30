/**
 * Composition-only rows: the send point's ticket hold and the session's cost-cap model-call guard each read the cap in
 * the step that sends. A request may meet only one of those reads, and only one shape of refusal.
 *
 * - A request of the session's own scope meets the guard's read alone: once it has waited out `/pause` in its
 *   transport's dispatch hold (engaged from the extensions' payload hook, after every gate and every earlier read), the
 *   cap is read once before it goes out. Past the cap it ends held (`heldByModelCallGuard`), with the session's one
 *   report of the cap (`costCapRefusal` and one cost-gate notice), and nothing is sent. The hold does not refuse it
 *   first with a `CostCapError`, which carries none of that.
 * - Control: a send that no scope's guard covers — one made under `withSendGates` outside every model-call scope, as
 *   dictation and the sharpshooter make theirs — still meets the hold's own read: past the cap it is refused with
 *   `CostCapError`, and nothing is sent. It fails if the hold stops reading the cap.
 * - The one read is never skipped across a wait. A registered stream provider that reads the dispatch hold at its own
 *   wire (`readsDispatchHoldAtWire`) can wait after pi-ai's chokepoint read the guards and handed the request off;
 *   past the cap crossed in that wait, its own last `dispatchWhenOpen` reads the cap, through the ticket's hold, and
 *   nothing is sent. Its declaration alone does not leave the read to the chokepoint's earlier one. Controls in the
 *   same table: the transport fetch it is handed refuses the request; with no guard of the scope reading the cap, the
 *   ticket's hold refuses it on its own; below the cap the request goes out once.
 *
 * Each request goes to a loopback server through pi-ai's transport fetch, which runs the dispatch holds and reads the
 * model-call guards in the step that sends, or through the registered provider's own `dispatchWhenOpen`.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import {
	addModelCallGuard,
	ModelCallRefusedError,
	registerCustomApi,
	runInModelCallScope,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import { dispatchWhenOpen } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, initializeExtensions } from "@oh-my-pi/pi-coding-agent/sdk";
import { CostCapError, CostGate } from "@oh-my-pi/pi-coding-agent/session/cost-gate";
import {
	installSendGates,
	noConversation,
	sendStream,
	withSendGates,
} from "@oh-my-pi/pi-coding-agent/session/provider-send";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

const KEY = "loopback-key";

/** A chat completions server on loopback that answers each POST with a short stream, and lists what it received. */
function loopback() {
	const received: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			received.push(`${request.method} ${new URL(request.url).pathname}`);
			const body = (await request.json().catch(() => ({}))) as { model?: string };
			const chunk = JSON.stringify({
				id: "cost-cap-one-read",
				object: "chat.completion.chunk",
				created: 0,
				model: body.model ?? "m",
				choices: [{ index: 0, delta: { role: "assistant", content: "Loopback response" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
			return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const model = buildModel({
		api: "openai-completions",
		provider: "openai",
		id: "loopback-chat",
		name: "Loopback",
		baseUrl: new URL("/v1", server.url).href,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 4096,
		maxTokens: 1024,
	});
	return { server, model, received };
}

/** Resolves when a send parks on the pause gate in its dispatch hold. */
function parkedOnPause(): Promise<"parked"> {
	const parked = Promise.withResolvers<"parked">();
	const waitUntilResumed = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
	vi.spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
		parked.resolve("parked");
		return waitUntilResumed(signal);
	});
	return parked.promise;
}

afterEach(() => {
	agentPauseGate.resume();
	vi.restoreAllMocks();
});

it.each([
	["under the cap, the request goes out after one read of the cap", false],
	["past the cap, one read refuses it: the guard's, held and reported once", true],
] as const)("a request of the session's scope that waited out /pause: %s", async (_label, crossCap) => {
	using dir = TempDir.createSync("@pi-cost-cap-one-read-");
	const { server, model, received } = loopback();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai", KEY);
	const settings = Settings.isolated({
		"session.maxCost": 1,
		"compaction.enabled": false,
		"providers.cacheWarming": "off",
		"retry.enabled": false,
	});
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		sessionManager: SessionManager.inMemory(dir.path()),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		cacheWarming: false,
		toolNames: [],
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml"), { settings }),
		settings,
		model,
		extensions: [
			pi => {
				// Engaged after the gates, the stream function's own checks and the transport's first read of the guards:
				// the request parks on the pause in its transport's dispatch hold.
				pi.on("before_provider_request", () => {
					agentPauseGate.pause();
				});
			},
		],
	});
	await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
	let capNotices = 0;
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "cost-gate" && event.level === "error") capNotices++;
	});
	// Each read of the cap after the resume and before the request reaches the server, with its answer.
	let resumed = false;
	const readsAfterResume: Array<"refused" | "admitted"> = [];
	const check = session.costGate.check.bind(session.costGate);
	session.costGate.check = () => {
		const refusal = check();
		if (resumed && received.length === 0) readsAfterResume.push(refusal ? "refused" : "admitted");
		return refusal;
	};
	try {
		const parked = parkedOnPause();
		const prompt = session.prompt("One short response").then(
			() => "completed",
			error => String(error),
		);
		expect(await Promise.race([parked, prompt])).toBe("parked");
		expect(received).toEqual([]);
		if (crossCap) session.costGate.record(2);
		resumed = true;
		agentPauseGate.resume();
		await prompt;
		await session.waitForIdle();

		const last = [...session.agent.state.messages].reverse().find(message => message.role === "assistant") as
			| { errorMessage?: string; heldByModelCallGuard?: true; stopReason?: string }
			| undefined;
		expect({
			received,
			readsAfterResume,
			stop: last?.stopReason,
			held: last?.heldByModelCallGuard === true,
			capMessage: last?.errorMessage?.startsWith("Cost cap reached:") === true,
			capNotices,
			reported: session.costCapRefusal?.spent,
		}).toEqual(
			crossCap
				? {
						received: [],
						readsAfterResume: ["refused"],
						stop: "error",
						held: true,
						capMessage: true,
						capNotices: 1,
						reported: 2,
					}
				: {
						received: ["POST /v1/chat/completions"],
						readsAfterResume: ["admitted"],
						stop: "stop",
						held: false,
						capMessage: false,
						capNotices: 0,
						reported: undefined,
					},
		);
	} finally {
		await session.dispose();
		authStorage.close();
		await server.stop(true);
	}
});

it("control: a send no scope's guard covers is refused past the cap by the ticket's own hold", async () => {
	const { server, model, received } = loopback();
	const settings = Settings.isolated({ "session.maxCost": 1 });
	const gate = new CostGate(settings, 0, () => {});
	try {
		const parked = parkedOnPause();
		agentPauseGate.pause();
		// No model-call scope and no session: only the send point's gates hold this send.
		const sent = rejectionOf(
			withSendGates({ costGate: () => gate, settings: () => settings }, () =>
				sendStream(model, { messages: [] }, { apiKey: KEY }, noConversation("skill-description")),
			).result(),
		);
		expect(await Promise.race([parked, sent])).toBe("parked");
		gate.record(2);
		agentPauseGate.resume();

		expect(await sent).toBeInstanceOf(CostCapError);
		expect(received).toEqual([]);
	} finally {
		await server.stop(true);
	}
});

const HELD_AT_WIRE_API = "cost-cap-one-read-held-at-wire";

it.each([
	["control: through the transport fetch it is handed, past the cap: refused", true, true, true],
	["control: no guard of the scope reads the cap, past the cap: the ticket's hold refuses it", false, false, true],
	["control: below the cap, the request goes out once", false, true, false],
	["past the cap: its own last hold reads the cap and nothing is sent", false, true, true],
] as const)(
	"a provider that reads the dispatch hold at its own wire, after a wait past the handoff: %s",
	async (_label, viaTransport, capGuarded, crossCap) => {
		const { server, received } = loopback();
		const heldAtWire = buildModel({
			api: HELD_AT_WIRE_API,
			provider: "openai",
			id: "loopback-held-at-wire",
			name: "Loopback held at wire",
			baseUrl: new URL("/v1", server.url).href,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: false,
			contextWindow: 4096,
			maxTokens: 1024,
		});
		const settings = Settings.isolated({ "session.maxCost": 1 });
		const gate = new CostGate(settings, 0, () => {});
		const scope = {};
		// Each read of the cap once the provider has left its wait.
		let atWire = false;
		let readsAtWire = 0;
		const check = gate.check.bind(gate);
		gate.check = () => {
			if (atWire) readsAtWire++;
			return check();
		};
		// The session's own cap guard, in its shape: the refusal the cost gate gives (`AgentSession`).
		const capRefusal = () => gate.check()?.message;
		const removeGuard = addModelCallGuard({ refuse: capRefusal }, scope, { ownScopeOnly: true });
		const removeGates = installSendGates(
			scope,
			{ costGate: () => gate, settings: () => settings },
			capGuarded ? { capGuard: capRefusal } : undefined,
		);
		const handedOff = Promise.withResolvers<"handed off">();
		const leaveWait = Promise.withResolvers<void>();
		registerCustomApi(
			HELD_AT_WIRE_API,
			(_model, _context, options) => {
				const events = new AssistantMessageEventStream();
				void (async () => {
					const message = createAssistantMessage("ok");
					// The wait after the chokepoint's read of the guards: the cap may cross in it.
					handedOff.resolve("handed off");
					await leaveWait.promise;
					try {
						const url = new URL("/v1/chat/completions", server.url);
						const init = { method: "POST", body: JSON.stringify({ model: heldAtWire.id }) };
						const transport = options?.fetch;
						if (viaTransport && !transport) throw new Error("no transport fetch handed to the provider");
						const response =
							viaTransport && transport
								? await transport(url, init)
								: await dispatchWhenOpen(options?.beforeDispatch, options?.signal, () => fetch(url, init));
						await response.text();
						events.push({ type: "done", reason: "stop", message });
					} catch (error) {
						events.push({
							type: "error",
							reason: "error",
							error: { ...message, stopReason: "error", errorMessage: String(error) },
						});
					}
				})();
				return events;
			},
			HELD_AT_WIRE_API,
			undefined,
			{ readsDispatchHoldAtWire: true },
		);
		try {
			// A refusal ends the send with an error reply, or rejects it with the cap's refusal: the hold's own
			// (`CostCapError`) or the guard's, held (`ModelCallRefusedError`).
			const sent = runInModelCallScope(scope, () =>
				sendStream(heldAtWire, { messages: [] }, { apiKey: KEY }, noConversation("skill-description")).result(),
			).then(
				reply => reply.stopReason,
				error =>
					error instanceof CostCapError || error instanceof ModelCallRefusedError
						? "error"
						: Promise.reject(error),
			);
			expect(await Promise.race([handedOff.promise, sent])).toBe("handed off");
			expect(received).toEqual([]);
			if (crossCap) gate.record(2);
			atWire = true;
			leaveWait.resolve();

			const stop = await sent;
			if (crossCap) {
				expect({ received, stop, readAtWire: readsAtWire > 0 }).toEqual({
					received: [],
					stop: "error",
					readAtWire: true,
				});
			} else {
				expect({ received, stop }).toEqual({ received: ["POST /v1/chat/completions"], stop: "stop" });
			}
		} finally {
			leaveWait.resolve();
			removeGates();
			removeGuard();
			unregisterCustomApis(HELD_AT_WIRE_API);
			await server.stop(true);
		}
	},
);
