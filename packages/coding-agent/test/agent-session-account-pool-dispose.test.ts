import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const PROVIDER_SESSION_ID = "pooled-provider-session";
// An unrestricted session resolves the runtime key; a pooled one never does.
const h = useSessionHarness({ anthropic: "runtime-key" });
const resolvedKey = () => h.auth.keys.get("anthropic", PROVIDER_SESSION_ID);

beforeEach(async () => {
	await h.auth.credentials.set(
		"anthropic",
		["a", "b", "c"].map(suffix => ({
			type: "oauth" as const,
			access: `access-${suffix}`,
			refresh: `refresh-${suffix}`,
			expires: Date.now() + 60 * 60_000,
			accountId: `account-${suffix}`,
			email: `${suffix}@example.com`,
			orgId: `org-${suffix}`,
		})),
	);
});

afterEach(() => {
	AsyncJobManager.resetForTests();
	vi.restoreAllMocks();
});

/**
 * A session pooled to account c. With `stallUntil`, its `message_end` handler holds dispose past its
 * deadline until that promise resolves; `released` resolves once the session released its pool scope.
 */
async function createPooledSession(
	stallUntil?: Promise<void>,
	options: SessionOptions = {},
): Promise<{ session: AgentSession; released: Promise<void> }> {
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const accountPoolScope = new SessionAccountPoolScope(
		h.auth,
		{ anthropic: ["email:c@example.com|org:org-c"] },
		PROVIDER_SESSION_ID,
	);
	const modelRegistry = accountPoolScope.registry(h.registry);
	const reached = Promise.withResolvers<void>();
	const extensionRunner = stallUntil
		? await h.extensions(
				pi => {
					pi.on("message_end", async () => {
						reached.resolve();
						await stallUntil;
					});
				},
				sessionManager,
				modelRegistry,
			)
		: undefined;
	const { session } = h.create({
		...options,
		sessionManager,
		settings: {},
		modelRegistry,
		agentId: "Main",
		extensionRunner,
		providerSessionId: PROVIDER_SESSION_ID,
		accountPoolScope,
	});
	const released = Promise.withResolvers<void>();
	const release = accountPoolScope.release.bind(accountPoolScope);
	vi.spyOn(accountPoolScope, "release").mockImplementation(() => {
		release();
		released.resolve();
	});
	if (stallUntil) {
		session.agent.emitExternalEvent({
			type: "message_end",
			message: assistantMessage(sonnet(), [{ type: "text", text: "done" }]),
		});
		await reached.promise;
	}
	return { session, released: released.promise };
}

it("lifts the pool once a run that outlived the deadline settles", async () => {
	const release = Promise.withResolvers<void>();
	const { session, released } = await createPooledSession(release.promise);
	await session.dispose({ drainTimeoutMs: 20 });
	// The unsettled run may still resolve keys, so the pool stays for now.
	expect(await resolvedKey()).toBe("access-c");

	release.resolve();
	await released;
	expect(await resolvedKey()).toBe("runtime-key");
});

it("lifts the pool only once an agent run that outlived the deadline has ended, after dispose reset the agent", async () => {
	const { session, released } = await createPooledSession();
	const hookEntered = Promise.withResolvers<void>();
	const hookReturns = Promise.withResolvers<void>();
	// Ignores dispose's abort, so the run is still live when dispose resets the agent past its deadline.
	session.agent.addBeforeModelCallHook(async () => {
		hookEntered.resolve();
		await hookReturns.promise;
	});
	const running = session.agent.prompt("still running").catch(() => {});
	await hookEntered.promise;

	await session.dispose({ drainTimeoutMs: 20 });
	// Dispose starts its deferred pass without exposing it, so nothing can be awaited instead: a short real wait
	// gives a pass that does not wait for the run the time to lift the pool.
	const liftedWhileRunLives = await Promise.race([released.then(() => true), Bun.sleep(20).then(() => false)]);
	const keyWhileRunLives = await resolvedKey();
	hookReturns.resolve();
	await running;
	await released;

	expect({ liftedWhileRunLives, keyWhileRunLives, keyAfterRunEnds: await resolvedKey() }).toEqual({
		liftedWhileRunLives: false,
		keyWhileRunLives: "access-c",
		keyAfterRunEnds: "runtime-key",
	});
});

it("lifts the pool only once a tool that reports progress after dispose reset the agent has finished", async () => {
	const toolStarted = Promise.withResolvers<(text: string) => void>();
	const toolFinishes = Promise.withResolvers<void>();
	// Ignores dispose's abort and keeps reporting progress, so it outlives the deadline and the reset.
	const tool = stubTool("read", async (_id, _params, _signal, onUpdate) => {
		toolStarted.resolve(text => onUpdate?.({ content: [{ type: "text", text }], details: {} }));
		await toolFinishes.promise;
		return { content: [{ type: "text", text: "read settled" }] };
	});
	const { session, released } = await createPooledSession(undefined, {
		tools: [tool],
		toolRegistry: new Map([["read", tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: "toolu_read", name: "read", arguments: {} }] }],
			handler: { content: ["done"] },
		},
	});
	const running = session.agent.prompt("run read").catch(() => {});
	const report = await toolStarted.promise;

	await session.dispose({ drainTimeoutMs: 20 });
	report("still reading");
	// As above: nothing exposes dispose's deferred pass, so a short real wait gives it the time to lift the pool.
	const liftedWhileToolRuns = await Promise.race([released.then(() => true), Bun.sleep(20).then(() => false)]);
	const keyWhileToolRuns = await resolvedKey();
	toolFinishes.resolve();
	await running;
	await released;

	expect({ liftedWhileToolRuns, keyWhileToolRuns, keyAfterToolEnds: await resolvedKey() }).toEqual({
		liftedWhileToolRuns: false,
		keyWhileToolRuns: "access-c",
		keyAfterToolEnds: "runtime-key",
	});
});

it("keeps the pool a revival installed on the same provider session id", async () => {
	const release = Promise.withResolvers<void>();
	const { session, released } = await createPooledSession(release.promise);
	await session.dispose({ drainTimeoutMs: 20 });

	const { session: revived } = await createPooledSession();
	release.resolve();
	await released;
	// The late release holds the timed-out session's lease, not the revival's.
	expect(await resolvedKey()).toBe("access-c");

	await revived.dispose();
	expect(await resolvedKey()).toBe("runtime-key");
});
