/**
 * The local Ollama legs of the live-provider files (context-overflow.test.ts, stream.test.ts).
 *
 * They run only when `PI_TEST_LOCAL_LLM` is set, `PI_TEST_NO_LOCAL_LLM` is not, and `ollama` is on PATH. The opt-out
 * wins over the opt-in: with it set, no `ollama` command runs.
 */
import { type ChildProcess, execSync, spawn } from "node:child_process";
import { $which } from "@oh-my-pi/pi-utils";

/** Whether the local Ollama legs run: opted in, not opted out, and `ollama` installed. */
export function ollamaLegsEnabled(): boolean {
	if (!Bun.env.PI_TEST_LOCAL_LLM || Bun.env.PI_TEST_NO_LOCAL_LLM) return false;
	return Boolean($which("ollama"));
}

/**
 * Pull `model` when `ollama list` does not show it, start `ollama serve` and wait up to `readyWithinMs` for it to
 * answer; an answer that comes after that is a failure. A step that fails throws an error that names it, so the legs
 * fail instead of passing with no model run.
 */
export async function startOllama(model: string, readyWithinMs: number): Promise<ChildProcess> {
	try {
		execSync(`ollama list | grep -q '${model}'`, { stdio: "ignore" });
	} catch {
		console.log(`Pulling ${model} for the Ollama legs...`);
		try {
			execSync(`ollama pull ${model}`, { stdio: "inherit" });
		} catch (error) {
			throw new Error(`ollama pull ${model} failed; set PI_TEST_NO_LOCAL_LLM=1 to skip the local-model legs`, {
				cause: error,
			});
		}
	}
	const server = spawn("ollama", ["serve"], { stdio: "ignore" });
	// The deadline bounds the whole wait: each probe gets only the time left, and an answer after it is a failure.
	const deadline = Date.now() + readyWithinMs;
	for (let left = readyWithinMs; left > 0; left = deadline - Date.now()) {
		try {
			const answer = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(left) });
			if (answer.ok && Date.now() <= deadline) return server;
		} catch {
			// Not listening yet, or no answer in the time left.
		}
		const pause = Math.min(500, deadline - Date.now());
		if (pause > 0) await Bun.sleep(pause);
	}
	server.kill("SIGTERM");
	throw new Error(`ollama serve did not answer on localhost:11434 within ${readyWithinMs} ms`);
}
