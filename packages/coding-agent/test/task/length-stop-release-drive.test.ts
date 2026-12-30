/**
 * A subagent drive that waited on a maintenance record, on a real session whose model only ever answers with an empty
 * `length` reply, so every run ends at the length-stop cap (`INCOMPLETE_RECOVERY_MAX_RETRIES`), which retains its
 * failure for post-settle readers (`retainedTerminalFailure`) and emits no reply for it.
 *
 * The drive reads that record against the one it began with (`retainedFailureAtStart`, task/executor.ts), and a run's
 * start clears it. A record that is still there when the drive reads it and that no run of the drive cleared would
 * need the drive's prompt to resolve without starting a run. The executor's prompt names no queue and sets
 * `throwOnDrop`, so the one path left that does that is a prompt parked on a record that wakes while the record's
 * release turn runs: it joins that turn as a follow-up (`parkedOnRecord`, session/agent-session.ts). That path needs
 * the release turn flag, which only a terminal's release walk sets (`noteReleasedTurn`, session/session-maintenance.ts:
 * the record must await a terminal release). Interactive mode takes such a record only on its own session; a
 * subagent's records (an extension's `ctx.compact()`, the SDK's `compact()`) are released by the record itself, so a
 * drive parked on one starts its own run when the record settles, or is refused as busy. This row is that case.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ManualPass } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { INCOMPLETE_RECOVERY_MAX_RETRIES } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const AGENT_ID = "length-stop-release-drive";
/** The drive's task: its own run's first request carries it. */
const TASK = "TASK of the drive that waits on the extension's compaction record";
/** What the cap retains: the same words for every run of one model that reaches it. */
const CAP_FAILURE = `Length-stop recovery gave up after ${INCOMPLETE_RECOVERY_MAX_RETRIES} consecutive`;

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

describe("a subagent drive parked on a maintenance record", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-length-stop-release-drive-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		authStorage?.close();
		authStorage = undefined;
		tempDir.removeSync();
	});

	/** Session creation standing in for the SDK's, registering the agent's ref as the SDK does. */
	const drive = (session: AgentSession) => {
		session.sessionManager.getArtifactsDir = () => tempDir.path();
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			AgentRegistry.global().register({
				id: AGENT_ID,
				displayName: AGENT_ID,
				kind: "sub",
				session,
				status: "running",
			});
			return {
				session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} as CreateAgentSessionResult;
		});
		return runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: baseAgent,
			task: TASK,
			index: 0,
			id: AGENT_ID,
		});
	};

	it("reports the length-stop cap its own run reached, not the same failure an earlier run left retained", async () => {
		// The drive sends its prompt while an extension's compaction holds the session's record (taken as
		// `ctx.compact()` takes it, compact-handler.ts, and released as its `finally` releases a record the compaction
		// never took up). The prompt waits on the record, and when the record settles it starts a run of its own: the
		// record is released by itself, so no release turn runs that the prompt could join. That run reaches the cap.
		// An earlier run reached the cap too, before the drive began, and left a failure in the same words retained:
		// only the record, not its words, tells the drive's own failure from it.
		const mock = createMockModel({ handler: () => ({ content: [], stopReason: "length" }) });
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			// A configured compaction method puts an empty `length` reply on the bounded retry, not on a dead end.
			settings: Settings.isolated({
				"compaction.methodOrder": ["shake"],
				"contextPromotion.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
			}),
			modelRegistry,
		});
		try {
			await session.prompt("an earlier task");
			await session.waitForIdle();
			const earlier = session.retainedTerminalFailure;
			const earlierRequests = mock.calls.length;

			/** The extension's compaction record, taken when the drive sends its prompt. */
			const record: { pass?: ManualPass } = {};
			const promptSent = Promise.withResolvers<void>();
			const prompt = session.prompt.bind(session);
			vi.spyOn(session, "prompt").mockImplementation((text, options) => {
				if (record.pass) return prompt(text, options);
				record.pass = session.beginManualPass("compact", "extension");
				const pending = prompt(text, options);
				promptSent.resolve();
				return pending;
			});

			const running = drive(session);
			await withTimeout(promptSent.promise, 30_000, "the drive never sent its prompt");
			for (let tick = 0; tick < 10; tick++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			const pass = record.pass;
			const held = {
				compacting: session.isCompacting,
				phase: pass?.phase,
				releaseOwner: pass?.releaseOwner,
				requests: mock.calls.length - earlierRequests,
			};
			pass?.abandonIfUnclaimed();
			const result = await withTimeout(running, 45_000, "the drive did not settle after the record was released");

			const own = session.retainedTerminalFailure;
			const driveRequests = mock.calls.slice(earlierRequests);
			expect({
				earlier: { requests: earlierRequests, capped: earlier?.errorMessage?.startsWith(CAP_FAILURE) },
				held,
				drive: {
					requests: driveRequests.length,
					firstCarriesTask: JSON.stringify(driveRequests[0]?.context.messages ?? []).includes(TASK),
					retainedAnew: own !== undefined && own !== earlier,
					sameWords: own?.errorMessage === earlier?.errorMessage,
				},
				result: { exitCode: result.exitCode, reportsCap: result.stderr.includes(CAP_FAILURE) },
			}).toEqual({
				earlier: { requests: INCOMPLETE_RECOVERY_MAX_RETRIES + 1, capped: true },
				held: { compacting: true, phase: "reserved", releaseOwner: "record", requests: 0 },
				drive: {
					requests: INCOMPLETE_RECOVERY_MAX_RETRIES + 1,
					firstCarriesTask: true,
					retainedAnew: true,
					sameWords: true,
				},
				result: { exitCode: 1, reportsCap: true },
			});
		} finally {
			await session.dispose();
		}
	}, 90_000);
});
