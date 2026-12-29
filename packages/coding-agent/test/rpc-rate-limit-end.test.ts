import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";

/**
 * The `prompt_result` of a prompt to an RPC process whose model refuses each request with a 429 that states 3 s.
 * `abortInWait`: the client aborts as soon as omp says that it waits to try again. `shakeInWait`: the refusal comes
 * after a thought and the start of an answer, and the client drops the thought from the history before it aborts.
 */
async function refusedPromptResult(
	settings: Record<string, unknown>,
	{ abortInWait = false, shakeInWait = false } = {},
): Promise<{ status: string; error?: Record<string, unknown> }> {
	const dir = await TempDir.create("@rpc-rate-limit-end-");
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "rate-limit-end-rpc-agent.ts"),
			JSON.stringify(settings),
			...(shakeInWait ? ["partial"] : []),
		],
		{
			cwd: dir.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const decoder = new TextDecoder();
	try {
		for await (const line of readLines(child.stdout, AbortSignal.timeout(30_000))) {
			const frame = JSON.parse(decoder.decode(line));
			if (frame.type === "ready") {
				child.stdin.write(`${JSON.stringify({ type: "prompt", id: "refused", message: "Answer." })}\n`);
				await child.stdin.flush();
			}
			if (frame.type === "auto_retry_start" && (abortInWait || shakeInWait)) {
				const next = shakeInWait
					? { type: "prompt", id: "shake", message: "/shake thinking" }
					: { type: "abort", id: "stop" };
				child.stdin.write(`${JSON.stringify(next)}\n`);
				await child.stdin.flush();
			}
			if (frame.type === "response" && frame.id === "shake") {
				expect(frame).toMatchObject({ success: true, data: { agentInvoked: false } });
				child.stdin.write(`${JSON.stringify({ type: "abort_retry", id: "stop" })}\n`);
				await child.stdin.flush();
			}
			if (frame.type === "prompt_result") {
				expect(frame).toMatchObject({ id: "refused", agentInvoked: true });
				return frame;
			}
		}
		throw new Error(`RPC agent ended: ${await stderr}`);
	} finally {
		child.kill();
		await child.exited;
		await dir.remove();
	}
}

async function refusedPromptError(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
	const { status, error } = await refusedPromptResult(settings);
	expect(status).toBe("error");
	if (!error) throw new Error("The prompt_result has no error");
	return error;
}

describe("an RPC prompt aborted while omp waits to try its refused request again", () => {
	it.each([
		{ name: "with a limit on the turn's waits", settings: { "retry.rateLimitMaxTotalDelayMs": 60_000 } },
		{ name: "without one", settings: {} },
	])(
		"reports aborted and no error, $name",
		async ({ settings }) => {
			const result = await refusedPromptResult(settings, { abortInWait: true });

			expect(result.status).toBe("aborted");
			expect(result.error).toBeUndefined();
		},
		60_000,
	);

	it("reports aborted when the history lost the attempt's thought during the wait", async () => {
		const result = await refusedPromptResult({ "retry.rateLimitMaxTotalDelayMs": 60_000 }, { shakeInWait: true });

		expect(result.status).toBe("aborted");
		expect(result.error).toBeUndefined();
	}, 60_000);
});

describe("the error of an RPC prompt whose turn ends after a provider's rate limit", () => {
	it("names the time to try again when the limit on the turn's waits ended it", async () => {
		const startedAt = Date.now();
		const { retryAtMs, ...error } = await refusedPromptError({ "retry.rateLimitMaxTotalDelayMs": 1_000 });

		expect(error).toMatchObject({ httpStatus: 429, retryable: true });
		expect(retryAtMs).toBeNumber();
		expect(retryAtMs).toBeGreaterThan(startedAt + 3_000);
		expect(retryAtMs).toBeLessThanOrEqual(Date.now() + 3_000);
	}, 60_000);

	it("names no time in a session without a limit", async () => {
		const error = await refusedPromptError({ "retry.maxDelayMs": 1_000 });

		expect(Object.keys(error).sort()).toEqual(["httpStatus", "message", "model", "provider", "retryable"]);
	}, 60_000);
});
