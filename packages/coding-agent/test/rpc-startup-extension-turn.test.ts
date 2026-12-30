/** A turn a `session_start` handler starts must not decide when an RPC client can send its first command. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("an RPC host whose session_start handler starts a turn", () => {
	let directory: string;
	let client: RpcClient;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-startup-turn-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "startup-turn-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		await client.stop();
		await removeWithRetries(directory);
	});

	it("lets the client negotiate, read state and abort while that turn runs", async () => {
		const started = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		client.onEvent(event => {
			if (event.type === "agent_start") started.resolve();
			if (event.type === "agent_end") ended.resolve();
		});
		await client.start();
		// The turn streams until the client aborts it: a host that waited it out would answer neither command.
		await started.promise;
		expect((await client.getState()).isStreaming).toBe(true);
		await client.abort();
		await ended.promise;
		expect((await client.getState()).isStreaming).toBe(false);
	}, 60_000);

	it("streams that turn's events from the first one", async () => {
		const types: string[] = [];
		const announced = Promise.withResolvers<void>();
		client.onEvent(event => {
			types.push(event.type);
			if (event.type === "message_start" && JSON.stringify(event).includes("startup-announce")) announced.resolve();
		});
		await client.start();
		await announced.promise;
		expect(types[0]).toBe("agent_start");
		await client.abort();
	}, 60_000);
});
