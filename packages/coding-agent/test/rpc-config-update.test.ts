import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readLines, removeWithRetries } from "@oh-my-pi/pi-utils";

describe("RPC config_update", () => {
	// `config_update` carries the configuration a client set, the requested model; `get_state.model` is the route
	// serving it. The fixture's requested Sonnet cools, so its chain's Haiku serves the session.
	test("reports the requested model, not the fallback serving it", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-config-update-"));
		const child = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "fixtures", "config-update-rpc-agent.ts")],
			{
				cwd: dir,
				env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderr = new Response(child.stderr).text();
		const lines = readLines(child.stdout, AbortSignal.timeout(30_000));
		const decoder = new TextDecoder();
		const receive = async (): Promise<Record<string, unknown>> => {
			const line = await lines.next();
			if (line.done) throw new Error(`RPC agent ended: ${await stderr}`);
			return JSON.parse(decoder.decode(line.value)) as Record<string, unknown>;
		};
		let id = 0;
		const send = async (fields: object): Promise<string> => {
			const requestId = String(++id);
			child.stdin.write(`${JSON.stringify({ ...fields, id: requestId })}\n`);
			await child.stdin.flush();
			return requestId;
		};
		const until = async (match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
			for (;;) {
				const frame = await receive();
				if (match(frame)) return frame;
			}
		};
		try {
			await until(frame => frame.type === "ready");
			await send({ type: "prompt", message: "/model anthropic/claude-sonnet-4-5" });
			const update = await until(frame => frame.type === "config_update");
			const stateId = await send({ type: "get_state" });
			const state = await until(frame => frame.type === "response" && frame.id === stateId);

			expect((state.data as { model?: { id?: string } }).model?.id).toBe("claude-haiku-4-5");
			expect((update.model as { id?: string } | undefined)?.id).toBe("claude-sonnet-4-5");
		} finally {
			child.kill();
			await child.exited;
			await stderr;
			await removeWithRetries(dir);
		}
	}, 60_000);
});
