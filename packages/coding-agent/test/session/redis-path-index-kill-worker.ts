import { RedisClient } from "bun";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

const config = JSON.parse(process.argv[2]) as {
	prefix: string;
	operation: "write" | "append" | "move" | "delete";
	path: string;
	destination: string;
	content: string;
	submitDelayMs: number;
	splitControl: boolean;
};
const client = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
const connectionId = String(await client.send("CLIENT", ["ID"]));
const tag = { write: "OMP_WRITE_FULL", append: "OMP_APPEND", move: "OMP_MOVE", delete: "OMP_REMOVE" }[config.operation];
const baseKeys = { write: 4, append: 4, move: 5, delete: 3 }[config.operation];
const observed = new Proxy(client, {
	get(target, property) {
		if (property === "send")
			return async (command: string, args: string[]) => {
				if (command !== "EVAL" || !args[0].startsWith(`-- ${tag}\n`)) return target.send(command, args);
				if (config.splitControl) {
					// Deliberately bad control: publish the base keys without their derived rows, then stop before the
					// separate index update. The parent kills here and the original consistency assertion must fail.
					const count = Number(args[1]);
					const files = config.operation === "delete" ? args.slice(2 + baseKeys + 5, 2 + count) : [];
					await target.send(command, [
						args[0],
						String(baseKeys + files.length),
						...args.slice(2, 2 + baseKeys),
						...files,
						...args.slice(2 + count),
					]);
					console.log(`KILL_WINDOW ${connectionId}`);
					// A real process must remain alive for SIGKILL; fake timers cannot keep the OS process running.
					await Bun.sleep(60_000);
					throw new Error("The split-operation control was not killed");
				}
				console.log(`KILL_WINDOW ${connectionId}`);
				// Random real scheduling around socket submission is the behavior this process-death test exercises.
				await Bun.sleep(config.submitDelayMs);
				return target.send(command, args);
			};
		const value = Reflect.get(target, property, target);
		return typeof value === "function" ? value.bind(target) : value;
	},
}) as RedisSessionStorageClient;
const store = await RedisSessionStorage.create({ client: observed, prefix: config.prefix });
await store.load({ paths: [config.path, config.destination] });
switch (config.operation) {
	case "write":
		await store.writeText(config.path, config.content);
		break;
	case "append": {
		const writer = store.openWriter(config.path);
		await writer.append(config.content);
		await writer.close();
		break;
	}
	case "move":
		await store.rename(config.path, config.destination);
		break;
	case "delete":
		await store.deleteSessionWithArtifacts(config.path);
		break;
}
await store.drain();
// Stay alive after a completed operation too: every sample is an actual SIGKILL, before or after its atomic command.
await Bun.sleep(60_000);
