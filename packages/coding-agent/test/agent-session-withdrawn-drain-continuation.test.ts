import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

// A queued drain whose usage check is slow, a second continuation with work of its own that joins the drain's start,
// and the host taking the drain's only input back: the second continuation must still run.

const FOLLOW_UP = "take me back";
const PENDING = "pending question";

type Hold = { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> };

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function lastUserText(messages: readonly { role: string; content: unknown }[]): string {
	const content = messages.findLast(message => message.role === "user")?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part?.type === "text" ? String(part.text) : "")).join("");
}

async function startSession() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawn-drain-"));
	const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
	const calls: string[] = [];
	const secondCall = Promise.withResolvers<void>();
	const mock = createMockModel({
		handler: context => {
			calls.push(lastUserText(context.messages));
			if (calls.length === 2) secondCall.resolve();
			return { content: ["Done"] };
		},
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"retry.usageAwareFallback": true,
		}),
		modelRegistry,
	});
	cleanups.push(async () => {
		await session.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	// The next usage check holds until the test releases it (a slow check) or its signal aborts.
	let armed: Hold | undefined;
	authStorage.health.model = async (_provider, options) => {
		const hold = armed;
		armed = undefined;
		if (hold) {
			const signal = options?.signal;
			const ended = Promise.withResolvers<void>();
			const abort = () => ended.reject(signal?.reason);
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			void hold.release.promise.then(() => ended.resolve());
			hold.reached.resolve();
			await ended.promise;
		}
		return { state: "unknown" as const, accounts: [] };
	};
	const armHold = (): Hold => {
		armed = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		return armed;
	};
	return { session, calls, secondCall, armHold };
}

// The defect is a model call that never comes, so each case bounds its wait to fail with a reason instead of hanging;
// a passing run never waits on the bound.
const GIVE_UP_MS = 5_000;

describe("a continuation that joins a queued drain whose input is taken back", () => {
	it("runs when it joined while the drain's usage check held", async () => {
		const { session, calls, secondCall, armHold } = await startSession();
		await session.prompt("say hello");
		await session.waitForIdle();
		expect(calls).toEqual(["say hello"]);

		const hold = armHold();
		await session.followUp(FOLLOW_UP);
		await hold.reached.promise;

		// Work of its own, then a continuation for it: it joins the drain's start.
		session.agent.appendMessage({ role: "user", content: PENDING, timestamp: Date.now() });
		session.resumeAfterAskReanswer();

		expect(session.removeQueuedMessage(FOLLOW_UP, "followUp")).toBe(true);
		hold.release.resolve();

		const ran = await Promise.race([secondCall.promise.then(() => true), Bun.sleep(GIVE_UP_MS).then(() => false)]);
		expect(ran).toBe(true);
		await session.waitForIdle();
		expect(calls).toEqual(["say hello", PENDING]);
		expect(session.queuedMessageCount).toBe(0);
	}, 20_000);

	it("runs when it joined right after the input was taken back", async () => {
		const { session, calls, secondCall, armHold } = await startSession();
		await session.prompt("say hello");
		await session.waitForIdle();

		const hold = armHold();
		await session.followUp(FOLLOW_UP);
		await hold.reached.promise;

		session.agent.appendMessage({ role: "user", content: PENDING, timestamp: Date.now() });
		// The drain learns of the removal only after this continuation has joined its start.
		expect(session.removeQueuedMessage(FOLLOW_UP, "followUp")).toBe(true);
		session.resumeAfterAskReanswer();
		hold.release.resolve();

		const ran = await Promise.race([secondCall.promise.then(() => true), Bun.sleep(GIVE_UP_MS).then(() => false)]);
		expect(ran).toBe(true);
		await session.waitForIdle();
		expect(calls).toEqual(["say hello", PENDING]);
		expect(session.queuedMessageCount).toBe(0);
	}, 20_000);
});
