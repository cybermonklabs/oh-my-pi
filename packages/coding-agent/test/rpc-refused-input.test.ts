import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

const REFUSED = "The message was not sent: the session was being replaced or reloaded. Send it again.";

// If this regresses, the client reads `success: true` for a message that no session holds and no turn answers.
describe("RPC input sent while an extension command leaves the session", () => {
	let dir: TempDir;
	let client: RpcClient;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-rpc-refused-input-");
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "refused-input-rpc-agent.ts")],
			cwd: dir.path(),
			env: { PI_CODING_AGENT_DIR: dir.path(), PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		await client.stop();
		dir.removeSync();
	});

	test.each(["new", "switch", "reload"])(
		"a refused steer and follow-up get an error response: %s",
		async how => {
			await client.start();
			await client.prompt("hello");
			await client.waitForSettled(10_000);
			const leaving = Promise.withResolvers<void>();
			const unsubscribe = client.onSessionEvent(event => {
				if (event.type === "notice" && event.message === "leaving") leaving.resolve();
			});
			try {
				const left = client.prompt(`/leave ${how}`);
				await withTimeout(leaving.promise, 10_000, "the session was never being left");
				const answer = (sent: Promise<void>): Promise<string> =>
					sent.then(
						() => "success",
						(error: Error) => error.message,
					);
				const answers = Promise.all([answer(client.steer("turn left")), answer(client.followUp("then stop"))]);
				expect(await withTimeout(answers, 10_000, "a refused message got no answer")).toEqual([REFUSED, REFUSED]);
				// The leave goes on once both are answered, and only then: an answer that waited for the leave never came.
				await Bun.write(path.join(dir.path(), "release-leave"), "");
				await withTimeout(left, 10_000, "the session was never left");
				await client.waitForSettled(10_000);
				const { queuedMessageCount } = await client.getState();
				expect(queuedMessageCount).toBe(0);
				expect(JSON.stringify(await client.getMessages())).not.toMatch(/turn left|then stop/);
			} finally {
				unsubscribe();
			}
		},
		60_000,
	);
});
