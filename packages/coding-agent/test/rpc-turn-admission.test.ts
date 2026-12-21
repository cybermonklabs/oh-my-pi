import { describe, expect, test } from "bun:test";
import { existsSync, watch } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ptree, readJsonl, removeWithRetries } from "@oh-my-pi/pi-utils";

type AgentStart = Extract<AgentSessionEvent, { type: "agent_start" }>;
type AgentEnd = Extract<AgentSessionEvent, { type: "agent_end" }>;
type WaitingAttempt = { id: string; rpcRequestId?: string };

const fixture = join(import.meta.dir, "fixtures", "turn-admission-rpc-agent.ts");
const message = "Reply using the scripted model.";

async function withAgent(
	run: (client: RpcClient, dir: string, disconnect: () => Promise<{ type: string }[]>) => Promise<void>,
	...args: string[]
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "omp-rpc-turn-admission-"));
	try {
		const child = ptree.spawn([process.execPath, fixture, ...args], {
			cwd: dir,
			env: { ...Bun.env, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
			stdin: "pipe",
			timeout: 25_000,
		});
		const [stdout, wire] = child.stdout.tee();
		let observingEof = false;
		const client = new RpcClient({
			spawn: () => ({
				stdin: child.stdin,
				stdout,
				exited: child.exited,
				peekStderr: () => child.peekStderr(),
				kill: (reason, graceMs) => {
					// Client reaping on stdout EOF must not stand in for the server handling stdin EOF.
					if (!observingEof) child.kill(reason, graceMs);
				},
			}),
		});
		try {
			await client.start();
			const scenario = run(client, dir, async () => {
				observingEof = true;
				try {
					await child.stdin.end();
					const [frames, exitCode] = await Promise.all([
						Array.fromAsync(readJsonl<{ type: string }>(wire)),
						child.exited,
					]);
					expect(exitCode, child.peekStderr()).toBe(0);
					return frames;
				} finally {
					observingEof = false;
				}
			});
			await Promise.race([
				scenario,
				child.exited.then(exitCode => {
					if (observingEof) return scenario;
					throw new Error(`RPC agent exited during the test (${exitCode}): ${child.peekStderr()}`);
				}),
			]);
		} finally {
			await client.stop();
			if (!wire.locked) await wire.cancel();
		}
	} finally {
		await removeWithRetries(dir);
	}
}

async function holdPrompt(client: RpcClient, dir: string, input = message) {
	const starts: AgentStart[] = [];
	const started = Promise.withResolvers<string>();
	client.onSessionEvent(event => {
		if (event.type !== "agent_start") return;
		starts.push(event);
		started.resolve("agent_start before release");
	});
	const waiting = Promise.withResolvers<string>();
	const marker = join(dir, "waiting");
	const watcher = watch(dir, { persistent: false }, () => {
		if (existsSync(marker)) waiting.resolve("waiting for admission");
	});
	watcher.once("error", waiting.reject);
	const prompt = client.prompt(input);
	try {
		const first = await Promise.race([waiting.promise, started.promise, prompt.then(() => waiting.promise)]);
		expect(first).toBe("waiting for admission");
	} finally {
		watcher.close();
	}
	const attempt: WaitingAttempt = await Bun.file(marker).json();
	expect(attempt.id).toEqual(expect.any(String));
	expect(attempt.id).not.toBe("");
	// The state response shares stdout with agent_start, so it also drains any earlier start frame.
	expect((await client.getState()).isStreaming).toBe(false);
	expect(starts).toHaveLength(0);
	return { attempt, prompt, starts };
}

describe("RPC turn admission", () => {
	test("holds a prompt outside streaming until release and reports its admission ID", async () => {
		await withAgent(async (client, dir) => {
			const result = Promise.withResolvers<RpcPromptResultFrame>();
			client.onPromptResult(result.resolve);
			const { attempt, prompt, starts } = await holdPrompt(client, dir);
			await writeFile(join(dir, "allow"), "");
			const rpcRequestId = await prompt;
			expect(rpcRequestId).not.toBe("");
			expect(attempt.rpcRequestId).toBe(rpcRequestId);
			expect(await result.promise).toMatchObject({ id: rpcRequestId, agentInvoked: true, status: "completed" });
			expect(starts).toEqual([expect.objectContaining({ admissionAttemptId: attempt.id })]);
		});
	}, 30_000);

	test.each(["error", "aborted"] as const)(
		"reports %s for the waiting RPC prompt after an unrelated successful local wake",
		async status => {
			await withAgent(async (client, dir) => {
				const result = Promise.withResolvers<RpcPromptResultFrame>();
				client.onPromptResult(result.resolve);
				const localEnd = Promise.withResolvers<AgentEnd>();
				client.onSessionEvent(event => {
					if (event.type === "agent_end" && event.yielded) localEnd.resolve(event);
				});
				const { attempt, prompt, starts } = await holdPrompt(client, dir);
				await writeFile(join(dir, "allow-local"), "");
				expect((await localEnd.promise).messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "stop",
					content: [expect.objectContaining({ text: "Local wake completed." })],
				});
				expect(starts).toHaveLength(1);
				expect(typeof starts[0]?.admissionAttemptId).toBe("string");
				expect(starts[0]?.admissionAttemptId).not.toBe(attempt.id);

				if (status === "aborted") await client.abort();
				else await writeFile(join(dir, "allow"), "");
				const id = await prompt;
				expect(attempt.rpcRequestId).toBe(id);
				const frame = await result.promise;
				expect(frame).toMatchObject({ id, agentInvoked: true, status });
				if (status === "error") {
					expect(frame.error?.message).toContain("scripted remote failure");
					expect(starts).toHaveLength(2);
					expect(starts[1]).toMatchObject({ admissionAttemptId: attempt.id });
				} else {
					expect(starts).toHaveLength(1);
				}
			}, "--local-wake");
		},
		30_000,
	);

	test.each(["error", "aborted"] as const)(
		"reports %s for /retry after an unrelated parked wake succeeds",
		async status => {
			await withAgent(
				async (client, dir, disconnect) => {
					const localEnd = Promise.withResolvers<AgentEnd>();
					const result = Promise.withResolvers<RpcPromptResultFrame>();
					client.onPromptResult(result.resolve);
					client.onSessionEvent(event => {
						if (event.type === "agent_end" && event.yielded) localEnd.resolve(event);
					});
					const id = await client.prompt("/retry");
					const marker = join(dir, "waiting");
					const waiting = Promise.withResolvers<void>();
					const watcher = watch(dir, { persistent: false }, () => {
						if (existsSync(marker)) waiting.resolve();
					});
					watcher.once("error", waiting.reject);
					try {
						await writeFile(join(dir, "allow-local"), "");
						expect((await localEnd.promise).messages.at(-1)).toMatchObject({
							role: "assistant",
							stopReason: "stop",
							content: [expect.objectContaining({ text: "Local wake completed." })],
						});
						if (!existsSync(marker)) await waiting.promise;
					} finally {
						watcher.close();
					}
					const attempt: WaitingAttempt = await Bun.file(marker).json();
					if (status === "aborted") await client.abort();
					else await writeFile(join(dir, "allow"), "");

					const frame = await result.promise;
					expect(frame).toMatchObject({ id, agentInvoked: true, status });
					expect(attempt.rpcRequestId).toBe(id);
					if (status === "error")
						expect(frame.error?.message).toContain("Cannot continue from message role: assistant");
					else expect(await Bun.file(join(dir, "aborted")).text()).toBe(attempt.id);
					const frames = await disconnect();
					expect(frames.filter(frame => frame.type === "prompt_result")).toEqual([frame]);
				},
				"--manual-retry",
				"--local-wake",
			);
		},
		30_000,
	);

	test("carries the /retry request ID through admission to its own run", async () => {
		await withAgent(async (client, dir) => {
			const result = Promise.withResolvers<RpcPromptResultFrame>();
			client.onPromptResult(result.resolve);
			const { attempt, prompt, starts } = await holdPrompt(client, dir, "/retry");
			const id = await prompt;
			await writeFile(join(dir, "allow"), "");
			const frame = await result.promise;
			expect(frame).toMatchObject({ id, agentInvoked: true, status: "error" });
			expect(frame.error?.message).toContain("scripted remote failure");
			expect(attempt.rpcRequestId).toBe(id);
			expect(starts).toEqual([expect.objectContaining({ admissionAttemptId: attempt.id })]);
		}, "--manual-retry");
	}, 30_000);

	test("does not request admission or report a separate result when /retry has nothing to run", async () => {
		await withAgent(async (client, dir, disconnect) => {
			const id = await client.prompt("/retry");
			const frames = await disconnect();
			expect(frames).toContainEqual(
				expect.objectContaining({ type: "response", id, data: { agentInvoked: false } }),
			);
			expect(frames.filter(frame => frame.type === "agent_start" || frame.type === "prompt_result")).toEqual([]);
			expect(await Bun.file(join(dir, "waiting")).exists()).toBe(false);
		});
	}, 30_000);

	test.each(["completed", "aborted"] as const)(
		"reports %s for the gated RPC prompt after its automatic retry yields or is cancelled",
		async status => {
			await withAgent(async (client, dir, disconnect) => {
				const firstEnd = Promise.withResolvers<AgentEnd>();
				let endCount = 0;
				client.onSessionEvent(event => {
					if (event.type !== "agent_end") return;
					endCount++;
					firstEnd.resolve(event);
				});
				const result = Promise.withResolvers<{ frame: RpcPromptResultFrame; endCount: number }>();
				client.onPromptResult(frame => result.resolve({ frame, endCount }));
				const { attempt, prompt, starts } = await holdPrompt(client, dir);
				await writeFile(join(dir, "allow"), "");
				const id = await prompt;
				expect(attempt.rpcRequestId).toBe(id);
				expect(await firstEnd.promise).toMatchObject({ yielded: false, isTerminal: false });

				if (status === "completed") await writeFile(join(dir, "allow-retry"), "");
				else await client.abort();
				expect(await result.promise).toMatchObject({
					frame: { id, agentInvoked: true, status },
					endCount: status === "completed" ? 2 : 1,
				});
				expect(starts[0]).toMatchObject({ admissionAttemptId: attempt.id });
				if (status === "completed") {
					expect(starts).toHaveLength(2);
					expect(typeof starts[1]?.admissionAttemptId).toBe("string");
					expect(starts[1]?.admissionAttemptId).not.toBe(attempt.id);
					expect(starts[1]).not.toHaveProperty("continuationOfAdmissionAttemptId");
				} else {
					expect(starts).toHaveLength(1);
					const frames = await disconnect();
					expect(frames.filter(frame => frame.type === "agent_end")).toHaveLength(1);
					expect(frames.filter(frame => frame.type === "agent_continuation_cancelled")).toEqual([]);
				}
			}, "--retry");
		},
		30_000,
	);

	test("starts without release when no admission handler is registered", async () => {
		await withAgent(async (client, dir) => {
			const events = await client.promptAndWait(message);
			const starts = events.filter(event => event.type === "agent_start");
			expect(starts).toHaveLength(1);
			expect(starts[0]).not.toHaveProperty("admissionAttemptId");
			expect(await Bun.file(join(dir, "allow")).exists()).toBe(false);
		}, "--unrestricted");
	}, 30_000);

	test("aborts a held prompt without starting a turn when stdin closes", async () => {
		await withAgent(async (client, dir, disconnect) => {
			const { attempt } = await holdPrompt(client, dir);
			const frames = await disconnect();
			expect(frames).toContainEqual(expect.objectContaining({ type: "response", command: "get_state" }));
			expect(frames.filter(frame => frame.type === "agent_start")).toEqual([]);
			expect(await Bun.file(join(dir, "aborted")).text()).toBe(attempt.id);
		});
	}, 30_000);
});
