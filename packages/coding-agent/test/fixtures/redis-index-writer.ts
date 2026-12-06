import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { RedisClient } from "bun";

export type RedisIndexOperation = "write" | "append" | "move" | "delete";

export interface RedisIndexWriterRequest {
	url: string;
	prefix: string;
	operation: RedisIndexOperation;
	path: string;
	destination: string;
	content: string;
}

export interface RedisIndexWriterPoint {
	point: "ready" | "before" | "after" | "done" | "error";
	sequence: number;
	method: string;
	published: boolean;
	error?: string;
}

/**
 * A real Redis writer. IPC gates only the client-side request/response boundaries;
 * every Redis command runs on the real server. The parent kills this process
 * with SIGKILL while the public storage operation is still awaiting a boundary.
 */
async function runWriter(request: RedisIndexWriterRequest): Promise<void> {
	if (!process.send) throw new Error("The crash writer requires its parent's IPC channel");
	const redis = new RedisClient(request.url);
	let active = false;
	let sequence = 0;
	let waiting: { sequence: number; resume: () => void } | undefined;
	process.on("message", (message: unknown) => {
		if (
			typeof message === "object" &&
			message !== null &&
			"continue" in message &&
			message.continue === waiting?.sequence
		) {
			waiting?.resume();
		}
	});
	process.on("disconnect", () => process.exit(2));

	async function checkpoint(point: RedisIndexWriterPoint["point"], method: string, published = false): Promise<void> {
		const gate = Promise.withResolvers<void>();
		waiting = { sequence: ++sequence, resume: gate.resolve };
		process.send?.({ point, sequence, method, published } satisfies RedisIndexWriterPoint);
		await gate.promise;
		waiting = undefined;
	}

	function published(method: string, reply: unknown): boolean {
		if (["SET", "APPEND", "RENAME", "DEL"].includes(method)) return true;
		if (method !== "EVAL") return false;
		switch (request.operation) {
			case "write":
				return Array.isArray(reply) && reply[0] === 1;
			case "append":
			case "delete":
				return typeof reply === "number" && reply > 0;
			case "move":
				return reply === "OK" || reply === 1;
		}
	}

	async function call<T>(method: string, execute: () => Promise<T>, mayPublish = true): Promise<T> {
		if (active) await checkpoint("before", method);
		const reply = await execute();
		if (active) await checkpoint("after", method, mayPublish && published(method, reply));
		return reply;
	}

	const client: RedisSessionStorageClient = {
		send: (command, args) =>
			call(command.toUpperCase(), () => redis.send(command, args), !args[0]?.includes("OMP_READ_INDEX")),
		get: key => call("GET", () => redis.get(key)),
		getrange: (key, start, end) => call("GETRANGE", () => redis.getrange(key, start, end)),
		strlen: key => call("STRLEN", () => redis.strlen(key)),
		set: (key, value) => call("SET", () => redis.set(key, value)),
		append: (key, value) => call("APPEND", () => redis.append(key, value)),
		del: (...keys) => call("DEL", () => redis.del(...keys)),
		rename: (src, dst) => call("RENAME", () => redis.rename(src, dst)),
		scan: (cursor, ...args) => call("SCAN", () => redis.scan(cursor, ...args)),
		hset: (key, field, value) => call("HSET", () => redis.hset(key, field, value)),
		hgetall: key => call("HGETALL", () => redis.hgetall(key)),
		hdel: (key, field, ...fields) => call("HDEL", () => redis.hdel(key, field, ...fields)),
	};

	try {
		const storage = await RedisSessionStorage.create({ client, prefix: request.prefix, scanCount: 5 });
		await checkpoint("ready", "create");
		active = true;
		switch (request.operation) {
			case "write":
				await storage.writeText(request.path, request.content);
				break;
			case "append": {
				const writer = storage.openWriter(request.path);
				await writer.append(request.content);
				await writer.close();
				break;
			}
			case "move":
				await storage.rename(request.path, request.destination);
				break;
			case "delete":
				await storage.deleteSessionWithArtifacts(request.path);
				break;
		}
		await checkpoint("done", request.operation);
		throw new Error("Parent let the writer return without killing it during its operation");
	} catch (error) {
		const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
		process.send?.({
			point: "error",
			sequence: ++sequence,
			method: request.operation,
			published: false,
			error: detail,
		} satisfies RedisIndexWriterPoint);
		process.stderr.write(`${detail}\n`);
		process.exitCode = 1;
	} finally {
		redis.close();
	}
}

if (import.meta.main) {
	const value: unknown = JSON.parse(process.argv[2] ?? "null");
	if (
		typeof value !== "object" ||
		value === null ||
		!("url" in value) ||
		typeof value.url !== "string" ||
		!("prefix" in value) ||
		typeof value.prefix !== "string" ||
		!("path" in value) ||
		typeof value.path !== "string" ||
		!("destination" in value) ||
		typeof value.destination !== "string" ||
		!("content" in value) ||
		typeof value.content !== "string" ||
		!("operation" in value) ||
		(value.operation !== "write" &&
			value.operation !== "append" &&
			value.operation !== "move" &&
			value.operation !== "delete")
	)
		throw new Error("Expected a RedisIndexWriterRequest JSON argument");
	await runWriter({
		url: value.url,
		prefix: value.prefix,
		path: value.path,
		destination: value.destination,
		content: value.content,
		operation: value.operation,
	});
}
