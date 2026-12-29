import { expect, vi } from "bun:test";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, type TempDir } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { assistant, user } from "../session/resume-tail-fixture";
import { createInMemoryAuthStorage } from "./agent-session-setup";

export const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
export const triggerReply = "retained payload ".repeat(7000);
export const usage = {
	input: 190_000,
	output: 1_000,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 191_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export async function createSession(
	dir: TempDir,
	agentKind: "main" | "sub" = "main",
	registerExtension?: (api: ExtensionAPI) => void,
	transformProviderContext?: AgentOptions["transformProviderContext"],
	runModel = model,
	matchProviderToModel = false,
) {
	const storage = new FileSessionStorage();
	const writer = SessionManager.create(dir.path(), dir.path(), storage, { suppressBreadcrumb: true });
	await writer.ensureOnDisk();
	for (let index = 0; index < 160; index++) {
		const text = `Earlier turn ${index} ${"x".repeat(4096)}`;
		writer.appendMessage(user(text));
		writer.appendMessage(assistant(text, "anthropic"));
	}
	const kept = writer.appendMessage(user("seed"));
	writer.appendCompaction("Existing summary ".repeat(1000), undefined, kept, 100_000);
	writer.appendMessage(assistant("seed response", "anthropic"));
	const file = writer.getSessionFile()!;
	await writer.close();
	const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
	expect(manager.isHistoryLoaded()).toBe(false);
	const provider = createMockModel({
		...(matchProviderToModel ? { id: runModel.id, provider: runModel.provider } : {}),
		responses: [
			{ content: [{ type: "text", text: triggerReply }], stopReason: "stop", usage },
			{
				content: [{ type: "text", text: "New prompt completed" }],
				stopReason: "stop",
				usage: { ...usage, input: 10, output: 10, totalTokens: 20 },
			},
		],
	});
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	let extensionRunner: ExtensionRunner | undefined;
	if (registerExtension) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			registerExtension,
			dir.path(),
			new EventBus(),
			runtime,
			"compaction-hook",
		);
		extensionRunner = new ExtensionRunner([extension], runtime, dir.path(), manager, modelRegistry);
	}
	const session = new AgentSession({
		agentKind,
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: runModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: provider.stream,
			transformProviderContext,
		}),
		settings: Settings.isolated({
			"compaction.enabled": true,
			"compaction.autoContinue": false,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["handoff"],
			"compaction.thresholdPercent": 20,
			"contextPromotion.enabled": false,
		}),
		sessionManager: manager,
		modelRegistry,
		extensionRunner,
	});
	const entriesBefore = manager.getBranchFromCut().filter(entry => entry.type === "compaction").length;
	const starts: Array<number | undefined> = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_start") starts.push(session.getContextUsage()?.tokens);
	});
	return {
		session,
		manager,
		storage,
		provider,
		starts,
		entries: () => manager.getEntries().filter(entry => entry.type === "compaction").length - entriesBefore,
		close: async () => {
			await session.dispose();
			auth.close();
		},
	};
}

export function pauseThreshold() {
	const started = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const original = SessionMaintenance.prototype.checkCompaction;
	vi.spyOn(SessionMaintenance.prototype, "checkCompaction").mockImplementationOnce(async function (
		this: SessionMaintenance,
		...args: Parameters<typeof original>
	) {
		started.resolve();
		await proceed.promise;
		try {
			return await original.apply(this, args);
		} finally {
			finished.resolve();
		}
	});
	const enteredAutomaticCheck = Promise.withResolvers<void>();
	const run = SessionMaintenance.prototype.runAutoCompaction;
	vi.spyOn(SessionMaintenance.prototype, "runAutoCompaction").mockImplementationOnce(function (
		this: SessionMaintenance,
		...args: Parameters<typeof run>
	) {
		const result = run.apply(this, args);
		enteredAutomaticCheck.resolve();
		return result;
	});
	return {
		started: started.promise,
		proceed: proceed.resolve,
		finished: finished.promise,
		enteredAutomaticCheck: enteredAutomaticCheck.promise,
	};
}

export function holdPhysicalReads(storage: FileSessionStorage) {
	const first = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<boolean>();
	const second = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const read = storage.readChunks.bind(storage);
	const reads = vi
		.spyOn(storage, "readChunks")
		.mockImplementation((file, fromByte, view?: "stored", maxBytes?: number) => {
			const attempt = reads.mock.calls.length;
			return (async function* () {
				if (attempt === 1) {
					first.resolve();
					if (await fail.promise) throw new Error("Injected physical history read failure");
				} else if (attempt === 2) {
					second.resolve();
					await release.promise;
				}
				yield* view ? read(file, fromByte ?? 0, view, maxBytes) : read(file, fromByte);
			})();
		});
	return { first: first.promise, fail: fail.resolve, second: second.promise, release: release.resolve, reads };
}

export async function settlesWhileHeld(pending: Promise<unknown>): Promise<boolean> {
	// Bound failure when the operation waits for the very read the test must keep held.
	const watchdog = AbortSignal.timeout(750);
	return untilAborted(watchdog, pending).then(
		() => true,
		error => {
			if (watchdog.aborted) return false;
			throw error;
		},
	);
}

export async function journalCompactions(manager: SessionManager): Promise<number> {
	await manager.flush();
	const journal = await Bun.file(manager.getSessionFile()!).text();
	return Bun.JSONL.parse(journal).filter(entry => isRecord(entry) && entry.type === "compaction").length - 1;
}

export const lowUsageResponse: MockResponse = {
	stopReason: "stop",
	content: ["New run completed"],
	usage: { input: 10, output: 10, totalTokens: 20 },
};
