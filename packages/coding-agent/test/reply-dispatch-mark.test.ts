/**
 * A turn a local gate ended before the call and one the caller stopped after the request was sent end the same way:
 * an assistant message with no content and no usage. Only the transport knows which, and it says so through the
 * dispatch hold (`DispatchHold.onDispatch` → `markPrimaryCallDispatched`). A subagent run reads that mark to decide
 * whether a route stop it is holding was retired by a later attempt, so the mark must follow the reply itself.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { GATEWAY, gatewayModelsYml, gatewaySessionOptions } from "./helpers/anthropic-gateway";
import { asGlobalFetch } from "./helpers/fetch-mock";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
});

/** The session's last assistant message, which is the reply the turn produced. */
function lastReply(session: AgentSession) {
	const reply = [...session.messages].reverse().find(message => message.role === "assistant");
	if (!reply) throw new Error("Expected an assistant reply");
	return reply;
}

async function openGatewaySession(
	dir: TempDir,
	fetchImpl: Parameters<typeof asGlobalFetch>[0],
	extensions?: ExtensionFactory[],
): Promise<AgentSession> {
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(fetchImpl));
	cleanups.push(() => spy.mockRestore());
	const authStorage = createInMemoryAuthStorage();
	cleanups.push(() => authStorage.close());
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = modelRegistry.find("anthropic", "claude-opus-5-5");
	if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
	const { session } = await createAgentSession({
		...gatewaySessionOptions(dir),
		sessionManager: SessionManager.inMemory(dir.path()),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
		model,
		toolNames: [],
		contextFiles: [],
		skills: [],
		...(extensions ? { extensions } : {}),
	});
	return session;
}

it("marks a reply whose request the transport sent, though the turn was stopped before a word came back", async () => {
	using dir = TempDir.createSync("@pi-reply-dispatch-sent-");
	const holder: { session?: AgentSession } = {};
	let requests = 0;
	const session = await openGatewaySession(dir, async input => {
		if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
		requests += 1;
		// The request is on the wire; the caller stops the turn before the first event.
		queueMicrotask(() => void holder.session?.abort());
		return new Response(
			new ReadableStream<Uint8Array>({
				start() {
					// Never closed: the abort cancels it, as a stop mid-request does.
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	});
	holder.session = session;

	try {
		await session.prompt("question");

		const reply = lastReply(session);
		// The shape a local gate leaves behind: nothing said, nothing billed.
		expect(reply.content).toHaveLength(0);
		expect(reply.usage?.totalTokens ?? 0).toBe(0);
		expect(requests).toBe(1);
		expect(session.replyWasDispatched(reply)).toBe(true);
	} finally {
		await session.dispose();
	}
}, 30_000);

it("leaves a reply unmarked when the turn ended before its request went out", async () => {
	using dir = TempDir.createSync("@pi-reply-dispatch-gated-");
	const holder: { session?: AgentSession } = {};
	let requests = 0;
	// A handler that stops the turn while it is still being prepared: the gate ends it before the model call.
	const stopsBeforeTheCall: ExtensionFactory = pi => {
		pi.on("context", () => {
			void holder.session?.abort();
		});
	};
	const session = await openGatewaySession(
		dir,
		async input => {
			requests += 1;
			throw new Error(`No request should go out, got ${String(input)}`);
		},
		[stopsBeforeTheCall],
	);
	holder.session = session;

	try {
		await session.prompt("question");

		const reply = lastReply(session);
		expect(reply.content).toHaveLength(0);
		expect(requests).toBe(0);
		expect(session.replyWasDispatched(reply)).toBe(false);
	} finally {
		await session.dispose();
	}
}, 30_000);
