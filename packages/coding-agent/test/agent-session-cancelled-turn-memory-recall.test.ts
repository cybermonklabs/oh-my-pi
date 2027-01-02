import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as memoryBackendResolve from "@oh-my-pi/pi-coding-agent/memory-backend/resolve";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	answer,
	copiesIn,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "./helpers/anthropic-gateway";

const MEMORIES = "<memories>\nRelevant memories:\n\n- The deploy host is alpha-7.\n</memories>";

const NOTICE = "Since this recall, the deploy host moved to beta-3.";

interface RecallLog {
	commits: number;
	rollbacks: number;
}

/** Holds the next memory-instructions render after it read the adopted recall, until released. */
let nextRenderHold: { reached: () => void; released: Promise<void> } | undefined;

function holdNextRender(): { reached: Promise<void>; release: () => void } {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	nextRenderHold = { reached: reached.resolve, released: released.promise };
	return { reached: reached.promise, release: released.resolve };
}

/**
 * A memory backend that recalls once per conversation, as Hindsight and Mnemopi do: a committed recall is adopted
 * into the memory instructions and is not offered again unless the turn gives it back. The first `failures` turns,
 * and the attempts `declined` numbers, get no recall; a recall carries a notice of what changed since, as Mnemopi's
 * resumed recall does.
 */
function recallingBackend(log: RecallLog, failures: number, declined: readonly number[]): MemoryBackend {
	let attempts = 0;
	let adopted: string | undefined;
	return {
		id: "hindsight",
		async start() {},
		async buildDeveloperInstructions() {
			const instructions = adopted ? `Memory instructions.\n\n${adopted}` : "Memory instructions.";
			const hold = nextRenderHold;
			if (hold) {
				nextRenderHold = undefined;
				hold.reached();
				await hold.released;
			}
			return instructions;
		},
		async clear() {},
		async enqueue() {},
		async beforeAgentStartPrompt() {
			if (adopted !== undefined || ++attempts <= failures || declined.includes(attempts)) return undefined;
			return {
				context: MEMORIES,
				notice: { content: NOTICE, details: undefined },
				commit: () => {
					log.commits++;
					adopted = MEMORIES;
					return true;
				},
				rollback: () => {
					log.rollbacks++;
					adopted = undefined;
				},
			};
		},
	};
}

describe("memory recall of a turn cancelled after its preparation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function run(
		failures: number,
		steps: Array<string | ((session: AgentSession) => Promise<void>)>,
		declined: readonly number[] = [],
	): Promise<{ requests: MessagesRequest[]; log: RecallLog }> {
		using tempDir = TempDir.createSync("@pi-cancelled-turn-recall-");
		await Bun.write(tempDir.join("models.yml"), gatewayModelsYml());
		const log: RecallLog = { commits: 0, rollbacks: 0 };
		const { requests, restore: restoreFetch } = mockGatewayFetch(turn => answer(turn, { cacheWriteTokens: 100 }));
		vi.spyOn(memoryBackendResolve, "resolveMemoryBackend").mockResolvedValue(
			recallingBackend(log, failures, declined),
		);
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const model = modelRegistry.find("anthropic", "claude-opus-5-5");
		if (!model) throw new Error("Expected the gateway's claude-opus-5-5");
		const { session } = await createAgentSession({
			...gatewaySessionOptions(tempDir),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "providers.cacheRetention": "long" }),
			model,
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
		});
		try {
			for (const step of steps) await (typeof step === "string" ? session.prompt(step) : step(session));
			return { requests, log };
		} finally {
			await session.dispose();
			authStorage.close();
			restoreFetch();
		}
	}

	/** Cancels the next prompt during its pre-prompt maintenance, after its preparation committed. */
	function cancelDuringMaintenance(session: AgentSession): Promise<void> {
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async () => {
			await session.abort();
		});
		return Promise.resolve();
	}

	it("gives the recall back, so the next turn delivers its notice", async () => {
		const { requests, log } = await run(1, ["first", cancelDuringMaintenance, "second", "third"]);
		const [first, third] = requests;
		if (!first || !third || requests.length !== 2) throw new Error("Expected the first and third turns' requests");

		expect(copiesIn(first.messages, NOTICE)).toBe(0);
		expect(copiesIn(third.messages, NOTICE)).toBe(1);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	/** Makes the agent's next run throw as it starts, after its claim was probed live. */
	function failNextRunStart(): void {
		vi.spyOn(Agent.prototype, "requireModel").mockImplementationOnce(() => {
			throw new Error("No model configured");
		});
	}

	it("gives the recall back when the prompt's run throws as it starts", async () => {
		const { requests, log } = await run(1, [
			"first",
			async session => {
				// Armed after the preparation's commit, so only the run's own start fails.
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
					async () => {
						failNextRunStart();
					},
				);
				await session.prompt("second").catch(() => {});
			},
			"third",
		]);
		const [first, third] = requests;
		if (!first || !third || requests.length !== 2) throw new Error("Expected the first and third turns' requests");

		expect(copiesIn(third.messages, NOTICE)).toBe(1);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	it("gives the recall back when a user-authored wake's run throws as it starts", async () => {
		const { requests, log } = await run(1, [
			"first",
			async session => {
				failNextRunStart();
				await session
					.sendCustomMessage(
						{ customType: "user-wake", content: "second", display: true, attribution: "user" },
						{ triggerTurn: true },
					)
					.catch(() => {});
			},
			"third",
		]);
		const [first, third] = requests;
		if (!first || !third || requests.length !== 2) throw new Error("Expected the first and third turns' requests");

		expect(copiesIn(third.messages, NOTICE)).toBe(1);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	it("gives the recall back when moving to the usage fallback throws after the commit", async () => {
		const { requests, log } = await run(1, [
			"first",
			async session => {
				// The prompt reads the fallback once, as it moves to it after its preparation's commit.
				const fallback = vi.spyOn(TurnRecovery.prototype, "usageFallback", "get").mockImplementationOnce(() => {
					throw new Error("usage fallback failed");
				});
				await session.prompt("second").catch(() => {});
				expect(fallback).toHaveBeenCalledTimes(1);
				fallback.mockRestore();
			},
			"third",
		]);
		const [first, third] = requests;
		if (!first || !third || requests.length !== 2) throw new Error("Expected the first and third turns' requests");

		expect(copiesIn(third.messages, NOTICE)).toBe(1);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	it("renders a recall given back after a fold out of the head that fold left unsent", async () => {
		// The second turn's commit adopts the recall, a reload during its maintenance folds it into the head, and the
		// turn is cancelled. The third turn is offered no recall; the fourth is offered it again.
		const { requests, log } = await run(
			1,
			[
				"first",
				async session => {
					vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
						async () => {
							await session.reloadContext();
							await session.abort();
						},
					);
					await session.prompt("second");
				},
				"third",
				"fourth",
			],
			[3],
		);
		const [, third, fourth] = requests;
		if (!third || !fourth || requests.length !== 3) throw new Error("Expected the first, third and fourth requests");

		expect(copiesIn(third.system, "alpha-7")).toBe(0);
		expect(copiesIn(third.messages, NOTICE)).toBe(0);
		// The head cannot fold for free, so the fourth turn's recall goes after its prompt as a hidden message.
		expect(copiesIn(fourth.system, "alpha-7")).toBe(0);
		expect(copiesIn(fourth.messages, "alpha-7")).toBe(1);
		expect(copiesIn(fourth.messages, NOTICE)).toBe(1);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	it("renders a recall given back out of the head a fold still rendering at the cancel publishes", async () => {
		let release = () => {};
		const { requests, log } = await run(
			1,
			[
				"first",
				async session => {
					vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
						async () => {
							const hold = holdNextRender();
							release = hold.release;
							// Compaction starts its fold without awaiting it: the fold has read the adopted recall
							// and is still rendering when the turn is cancelled.
							void session.forceHeadFold();
							await hold.reached;
							await session.abort();
						},
					);
					await session.prompt("second");
					release();
				},
				"third",
			],
			[3],
		);
		const [, third] = requests;
		if (!third || requests.length !== 2) throw new Error("Expected the first and third requests");

		expect(copiesIn(third.system, "alpha-7")).toBe(0);
		expect(log).toEqual({ commits: 1, rollbacks: 1 });
	}, 30_000);

	it("gives back a recall promoted into the first turn's system prompt, so the next turn promotes its own there once", async () => {
		const { requests, log } = await run(0, [cancelDuringMaintenance, "first", "second"]);
		const [second] = requests;
		if (!second || requests.length !== 1) throw new Error("Expected the second turn's request alone");

		expect(copiesIn(second.system, "alpha-7")).toBe(1);
		expect(copiesIn(second.messages, "alpha-7")).toBe(0);
		expect(log).toEqual({ commits: 2, rollbacks: 1 });
	}, 30_000);

	it("renders a recall promoted into the first turn's system prompt out of the head when that turn is cancelled", async () => {
		// The second turn is offered no recall, so it sends the head as the cancel left it.
		const { requests, log } = await run(0, [cancelDuringMaintenance, "first", "second"], [2]);
		const [second] = requests;
		if (!second || requests.length !== 1) throw new Error("Expected the second turn's request alone");

		expect(copiesIn(second.system, "alpha-7")).toBe(0);
		expect(copiesIn(second.messages, "alpha-7")).toBe(0);
		expect(log).toEqual({ commits: 1, rollbacks: 1 });
	}, 30_000);
});
