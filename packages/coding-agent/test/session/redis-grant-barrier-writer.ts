import assert from "node:assert/strict";
import { RedisClient } from "bun";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { REDIS_KEY_REFUSAL as keyRefusal } from "../helpers/redis-session-fixture";

const config = JSON.parse(process.argv[2]) as { prefix: string; path: string; body: string; restart?: boolean };
const client = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
const input = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffered = "";
async function receive(expected: string): Promise<void> {
	while (!buffered.includes("\n")) {
		const next = await input.read();
		assert(!next.done, `Parent closed input before ${expected}`);
		buffered += decoder.decode(next.value, { stream: true });
	}
	const end = buffered.indexOf("\n");
	assert.equal(buffered.slice(0, end), expected);
	buffered = buffered.slice(end + 1);
}
let held = false;
const proxy = new Proxy(client, {
	get(target, property) {
		if (property === "send") {
			return async (command: string, args: string[]) => {
				try {
					return await target.send(command, args);
				} catch (error) {
					// Hold the real server rejection before the production storage
					// receives it. Do not create an error or select the fallback here.
					if (!held && command === "EVAL" && args[0].startsWith("-- OMP_WRITE_FULL\n")) {
						assert(error instanceof Error && keyRefusal.test(error.message));
						assert(Number(args[1]) > 4);
						held = true;
						console.log(
							JSON.stringify({
								event: "held",
								refusal: error.message,
								keys: args.slice(2, 2 + Number(args[1])),
							}),
						);
						await receive("release");
					}
					throw error;
				}
			};
		}
		const value = Reflect.get(target, property, target);
		return typeof value === "function" ? value.bind(target) : value;
	},
}) as RedisSessionStorageClient;
try {
	const storage = await RedisSessionStorage.create({ client: proxy, prefix: config.prefix });
	await storage.refresh();
	if (config.restart) {
		assert.equal(await storage.readText(config.path), config.body);
		console.log(JSON.stringify({ event: "restarted", size: storage.statSync(config.path).size }));
	} else {
		await storage.writeText(config.path, config.body);
		await storage.drain();
		assert(held, "The write never received the real refused probe reply");
		console.log(JSON.stringify({ event: "finished", size: storage.statSync(config.path).size }));
		await receive("exit");
	}
} finally {
	await input.cancel();
	input.releaseLock();
	client.close();
}
