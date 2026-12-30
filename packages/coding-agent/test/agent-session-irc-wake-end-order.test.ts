import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const recipient = "IrcWakeEndOrderRecipient";
const earlierPrompt = "Finish the earlier request.";
const wakeId = "peer-status";
const wakeBody = "IRC peer asking for a status update.";
const earlierEnd = { run: "earlier prompt", isTerminal: false };
const wakeEnd = { run: "IRC wake", isTerminal: true };
const boundMs = 10_000;

function peerMessage(): IrcMessage {
	return { id: wakeId, from: "Peer", to: recipient, body: wakeBody, ts: Date.now() };
}

function hasWakeRecord(messages: readonly AgentMessage[]): boolean {
	return messages.some(message => {
		if (message.role !== "custom" || message.customType !== "irc:incoming") return false;
		const { details } = message;
		return typeof details === "object" && details !== null && "id" in details && details.id === wakeId;
	});
}

describe("AgentSession IRC wake end ordering", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-irc-wake-end-order-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		AgentRegistry.global().register({
			id: recipient,
			displayName: "task",
			kind: "sub",
			parentId: "Parent",
			session: null,
		});
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			session = undefined;
			AgentRegistry.global().unregister(recipient);
			authStorage.close();
			tempDir.removeSync();
		}
	});

	it.each([
		["a stopped idle IRC wake publishes its own terminal end", false],
		["a stopped IRC wake supersedes the earlier run's open end", true],
	] as const)("%s", async (_name, strandPeerMessage) => {
		const wakeModelCalled = Promise.withResolvers<void>();
		const releaseWakeModel = Promise.withResolvers<void>();
		const wakeResponse: MockHandler = async () => {
			wakeModelCalled.resolve();
			await releaseWakeModel.promise;
			return { content: ["Wake reply."] };
		};
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: strandPeerMessage ? [{ content: ["Earlier reply."] }, wakeResponse] : [wakeResponse],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		const sessionManager = SessionManager.inMemory(tempDir.path());
		let extensionRunner: ExtensionRunner | undefined;
		let injectedAfterLastPoll = false;
		if (strandPeerMessage) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_stop", async () => {
						// The finished run still holds the session after the loop's last aside poll.
						injectedAfterLastPoll = (await current.deliverIrcMessage(peerMessage())) === "injected";
					});
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"irc-at-session-stop",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		}
		const current = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(),
			agentId: recipient,
			extensionRunner,
		});
		session = current;
		const ends: Array<{ run: string; isTerminal: boolean | undefined }> = [];
		current.subscribe(event => {
			if (event.type !== "agent_end") return;
			const isEarlierRun = JSON.stringify(event.messages).includes(earlierPrompt);
			const run = hasWakeRecord(event.messages) ? "IRC wake" : isEarlierRun ? "earlier prompt" : "unknown";
			ends.push({ run, isTerminal: event.isTerminal });
		});
		const observerFinished = Promise.withResolvers<void>();
		current.setIrcWakeTurnObserver(records =>
			hasWakeRecord(records) ? () => observerFinished.resolve() : undefined,
		);

		try {
			if (strandPeerMessage) {
				await current.prompt(earlierPrompt);
				expect(injectedAfterLastPoll).toBe(true);
				expect(ends).toEqual([earlierEnd]);
			} else {
				expect(await current.deliverIrcMessage(peerMessage())).toBe("woken");
			}
			await withTimeout(wakeModelCalled.promise, boundMs, "IRC wake did not reach the provider");
			expect(mock.calls.map(call => JSON.stringify(call.context.messages).includes(wakeBody))).toEqual(
				strandPeerMessage ? [false, true] : [true],
			);

			const ledgerHeld = Promise.withResolvers<void>();
			const releaseLedger = Promise.withResolvers<void>();
			const onAgentEnd = GoalRuntime.prototype.onAgentEnd;
			const ledger = spyOn(GoalRuntime.prototype, "onAgentEnd").mockImplementation(async function (
				this: GoalRuntime,
				...args: Parameters<GoalRuntime["onAgentEnd"]>
			) {
				ledgerHeld.resolve();
				await releaseLedger.promise;
				return onAgentEnd.apply(this, args);
			});
			const stopped = current.abort({ reason: USER_INTERRUPT_LABEL });
			releaseWakeModel.resolve();
			try {
				await withTimeout(ledgerHeld.promise, boundMs, "The stopped wake did not reach its goal ledger");
				await withTimeout(observerFinished.promise, boundMs, "The stopped wake did not finish its observation");
				// Let the observer's return reach the wake finalizer while the goal ledger is still held.
				await setImmediate();
				const terminalEnds = ends.filter(end => end.isTerminal === true);
				expect(terminalEnds, "Terminal ends while the wake's goal ledger is held").toEqual([]);
			} finally {
				releaseLedger.resolve();
				try {
					await stopped;
				} finally {
					ledger.mockRestore();
				}
			}
			await current.waitForIdle();
			await setImmediate();
			expect(ends).toEqual(strandPeerMessage ? [earlierEnd, wakeEnd] : [wakeEnd]);
		} finally {
			releaseWakeModel.resolve();
		}
	});
});
