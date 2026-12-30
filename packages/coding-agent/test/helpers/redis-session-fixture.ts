import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";

/** Redis's dispatch-time key refusal: no command in the script ran. */
export const REDIS_KEY_REFUSAL =
	/^NOPERM (No permissions to access a key|this user has no permissions to access one of the keys used as arguments)$/;

/** The key patterns a session writer without the derived index can access. */
export function redisBaseKeyRules(prefix: string): string[] {
	return [`~${prefix}file:*`, `~${prefix}staging:*`, `~${prefix}meta`, `~${prefix}title`, `~${prefix}generation`];
}

/** Remove only this fixture's disposable prefix, and close the client even if removal fails. */
export async function cleanupRedisPrefix(client: RedisClient, prefix: string): Promise<void> {
	try {
		const keys = (await client.send("KEYS", [`${prefix}*`])) as string[];
		if (keys.length > 0) await client.send("DEL", keys);
	} finally {
		client.close();
	}
}

export interface RedisStoredKey {
	key: string;
	type: string;
	value: unknown;
}

/** Snapshot a quiescent fixture prefix, retaining Redis's bytes and sorted-set scores. */
export async function redisKeyState(client: RedisClient, prefix: string): Promise<RedisStoredKey[]> {
	const keys = ((await client.send("KEYS", [`${prefix}*`])) as string[]).sort();
	return Promise.all(
		keys.map(async key => {
			const type = String(await client.send("TYPE", [key]));
			let value: unknown;
			if (type === "string") value = await client.get(key);
			else if (type === "hash") value = Object.entries(await client.hgetall(key)).sort();
			else if (type === "set") value = ((await client.send("SMEMBERS", [key])) as string[]).sort();
			else if (type === "zset") value = await client.send("ZRANGE", [key, "0", "-1", "WITHSCORES"]);
			else throw new Error(`Unexpected fixture key type ${type}`);
			return { key, type, value };
		}),
	);
}

/**
 * The server's own counters. Every client on the server moves them, and they hold the calls a Lua
 * script makes as well as the commands a client sends, so a delta taken here is this test's own only
 * on a server nobody else uses: take one from {@link startPrivateRedis}. For a count of the commands
 * one client sends, which is exact wherever it runs, record them with {@link redisCommandName} and
 * count them with {@link redisSentCount} instead.
 */
export async function redisCommandStats(client: RedisClient): Promise<Record<string, number>> {
	const text = String(await client.send("INFO", ["commandstats"]));
	const counts: Record<string, number> = {};
	for (const match of text.matchAll(/^cmdstat_([^:]+):calls=(\d+)/gm)) counts[match[1]] = Number(match[2]);
	return counts;
}

/**
 * The name `INFO commandstats` gives one call a client makes: a method by its own name, `send` by the
 * command it sends. A recorder that pushes this name for every call gives a count of that client's own
 * commands, whatever else the server is doing. It does not see the calls a script the client runs makes.
 */
export function redisCommandName(property: string | symbol, args: readonly unknown[]): string {
	return (String(property) === "send" ? String(args[0]) : String(property)).toLowerCase();
}

/**
 * How many of a client's own recorded commands name `command`, a lower-case name as `INFO commandstats`
 * gives it. A recorder may keep a sent command as the caller spelled it (`SCAN`), so case is ignored.
 */
export function redisSentCount(commands: readonly string[], command: string): number {
	return commands.filter(entry => entry.toLowerCase() === command).length;
}

/** A Redis server this test process started and is the only user of. */
export interface PrivateRedisServer extends AsyncDisposable {
	/** The URL of this server, in place of the shared `OMP_TEST_REDIS_URL`. */
	readonly url: string;
	/** Its major version, the shared server's. */
	readonly major: number;
	stop(): Promise<void>;
}

/** The major version `redis-server --version` or an `INFO server` reply names. */
function redisMajorOf(text: string): number | undefined {
	const match = /(?:redis_version:|v=)(\d+)\./.exec(text);
	return match ? Number(match[1]) : undefined;
}

/** `url`'s host and port, without the user name and password it may hold. */
function redisEndpoint(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "an unparsable URL";
	}
}

/** `promise`, or a rejection naming `what` once `ms` pass first. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const timer = Promise.withResolvers<never>();
	const handle = setTimeout(() => timer.reject(new Error(`${what} gave no answer in ${ms} ms`)), ms);
	try {
		return await Promise.race([promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

/**
 * The reply of the Redis at `url` to `command`, retried until it answers, `attempts` run out, or `running`
 * turns false; each try is bounded. `undefined` when no try got a reply.
 */
async function redisReply(
	url: string,
	command: string,
	args: string[],
	attempts: number,
	running: () => boolean = () => true,
): Promise<unknown> {
	for (let attempt = 0; attempt < attempts && running(); attempt++) {
		const client = new RedisClient(url);
		try {
			return await withDeadline(client.send(command, args), 2_000, `${command} at ${redisEndpoint(url)}`);
		} catch {
			await Bun.sleep(50);
		} finally {
			client.close();
		}
	}
	return undefined;
}

/** The value a `CONFIG GET <name>` reply gives `name`: a map in RESP3, a flat name-value array in RESP2. */
function redisConfigValue(reply: unknown, name: string): unknown {
	if (Array.isArray(reply)) {
		const at = reply.indexOf(name);
		return at < 0 ? undefined : reply[at + 1];
	}
	return reply !== null && typeof reply === "object" ? (reply as Record<string, unknown>)[name] : undefined;
}

/**
 * A Redis server of this test process's own, for the rows that assert what {@link redisCommandStats}
 * counts: those counters hold every client's commands and every call a script makes, so such a row is
 * this test's own count only where nothing else talks to the server. Our own pod gives 13 test chunks
 * one Redis, so the shared server is never such a place.
 *
 * The binary is `OMP_TEST_REDIS_SERVER_BIN` where that names one, else `redis-server` on PATH: a runner
 * whose Redis is a container has the server without the binary, and names it in that variable instead.
 *
 * With no shared Redis (`sharedUrl` unset or empty) it returns `undefined` and prints why: the run tests no
 * Redis, and every Redis row skips. With one, it starts a server of the shared server's major version or
 * throws. Every runner that sets OMP_TEST_REDIS_URL also provides the binary (CI copies it out of the
 * image of its Redis container into OMP_TEST_REDIS_SERVER_BIN; the pod starts its Redis from the
 * redis-server on PATH), so a missing binary means a runner lost it, and a skip would hide that loss as a
 * green run without these rows.
 */
export async function startPrivateRedis(sharedUrl: string | undefined): Promise<PrivateRedisServer | undefined> {
	if (sharedUrl === undefined || sharedUrl === "") {
		console.log("REDIS_PRIVATE_SERVER", JSON.stringify({ started: false, reason: "OMP_TEST_REDIS_URL is not set" }));
		return undefined;
	}
	const fail = (reason: string): never => {
		throw new Error(`startPrivateRedis: ${reason}`);
	};
	const named = process.env.OMP_TEST_REDIS_SERVER_BIN;
	const binary =
		(named === undefined || named === "" ? Bun.which("redis-server") : named) ??
		fail(
			"OMP_TEST_REDIS_URL is set, but OMP_TEST_REDIS_SERVER_BIN is unset and no redis-server is on PATH: name the redis-server binary of the shared server's major version in OMP_TEST_REDIS_SERVER_BIN",
		);
	let version = "";
	try {
		const probe = Bun.spawn([binary, "--version"], { stderr: "pipe" });
		version = await new Response(probe.stdout).text();
		if ((await probe.exited) !== 0) fail(`${binary} --version exited ${probe.exitCode}`);
	} catch (error) {
		fail(`${binary} did not run: ${(error as Error).message}`);
	}
	const major = redisMajorOf(version) ?? fail(`${binary} --version named no version: ${version.trim()}`);
	const shared = await redisReply(sharedUrl, "INFO", ["server"], 1);
	if (shared === undefined) fail(`the shared server at ${redisEndpoint(sharedUrl)} gave no INFO server reply`);
	const sharedMajor = redisMajorOf(String(shared));
	if (sharedMajor !== major)
		fail(`${binary} is Redis ${major}, the shared server ${sharedMajor}: a row would test another version`);
	const dir = await mkdtemp(join(tmpdir(), "omp-private-redis-"));
	let kept = false;
	try {
		for (let attempt = 0; attempt < 10; attempt++) {
			// A port of its own: redis-server names no port it chose, so take one and keep the one that comes up.
			const port = 20_000 + Math.floor(Math.random() * 10_000);
			const url = `redis://127.0.0.1:${port}`;
			const logfile = join(dir, `redis-${port}.log`);
			const server = Bun.spawn(
				[
					binary,
					"--bind",
					"127.0.0.1",
					"--port",
					String(port),
					"--dir",
					dir,
					"--save",
					"",
					"--appendonly",
					"no",
					"--logfile",
					logfile,
				],
				{ stdout: "ignore", stderr: "ignore" },
			);
			// Set once the child has ended, by its own exit or by a signal.
			let ended = false;
			const end = () => {
				ended = true;
			};
			void server.exited.then(end, end);
			// Probe only while our child runs: when the port was taken it exits at once, and what holds the
			// port may accept and never answer.
			const reply = await redisReply(url, "CONFIG", ["GET", "logfile"], 100, () => !ended);
			// The server that answers is ours only while our child runs and names the log file this launch gave
			// it, a path in a directory made for this call: when the port was taken, the answer comes from
			// whichever server holds it.
			if (ended || redisConfigValue(reply, "logfile") !== logfile) {
				server.kill();
				await server.exited;
				continue;
			}
			console.log("REDIS_PRIVATE_SERVER", JSON.stringify({ started: true, url, major }));
			kept = true;
			const stop = async (): Promise<void> => {
				server.kill();
				await server.exited;
				await rm(dir, { recursive: true, force: true });
			};
			return { url, major, stop, [Symbol.asyncDispose]: stop };
		}
		return fail(`${binary} did not come up as its own server on any of 10 ports`);
	} finally {
		if (!kept) await rm(dir, { recursive: true, force: true });
	}
}

/** A disposable Redis user, preserving the caller's exact ordered ACL rules. */
export async function createRedisUserClient(
	admin: RedisClient,
	rules: readonly string[],
	endpoint: string = process.env.OMP_TEST_REDIS_URL ?? "",
) {
	const user = `omp_test_${crypto.randomUUID().replaceAll("-", "")}`;
	const password = crypto.randomUUID();
	await admin.send("ACL", ["SETUSER", user, "reset", "on", `>${password}`, ...rules]);
	try {
		const address = new URL(endpoint);
		address.username = user;
		address.password = password;
		const client = new RedisClient(address.href);
		return {
			user,
			url: address.href,
			client,
			async drop(): Promise<void> {
				client.close();
				await admin.send("ACL", ["DELUSER", user]);
			},
		};
	} catch (error) {
		await admin.send("ACL", ["DELUSER", user]);
		throw error;
	}
}
