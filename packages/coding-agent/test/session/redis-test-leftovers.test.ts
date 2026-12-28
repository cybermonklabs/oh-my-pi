import { RedisClient } from "bun";
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { REDIS_LEFTOVER_REGISTRY, RedisBytes } from "../../../../scripts/test-redis-leftovers";

const URL = process.env.OMP_TEST_REDIS_URL;
const fixture = (name: string) => path.join(import.meta.dir, `redis-test-leftovers${name}.fixture.ts`);
const REGISTERED_LEFT = "under the prefixes it registered in the Redis server OMP_TEST_REDIS_URL names";
const OUTSIDE = "outside the prefixes this run registered; they are left in place";
const WARNING = "Redis leftover check:";
const prefixes: string[] = [];
const users: string[] = [];

function freshPrefix(): string {
	const prefix = `omp-test:leftover-check:${crypto.randomUUID()}:`;
	prefixes.push(prefix);
	return prefix;
}

/**
 * A `bun test` from this package's directory, so its bunfig.toml preloads `scripts/test-preload.ts` and with it
 * the leftover check (`scripts/test-redis-leftovers.ts`). The run shares the server unless `env` sets
 * OMP_TEST_REDIS_EXCLUSIVE.
 */
async function runTests(args: string[], env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
	const proc = Bun.spawn([process.execPath, "test", ...args], {
		cwd: path.join(import.meta.dir, "../.."),
		env: { ...process.env, OMP_TEST_REDIS_EXCLUSIVE: undefined, ...env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, output: `${stdout}\n${stderr}` };
}

async function withAdmin<T>(use: (admin: RedisClient) => Promise<T>): Promise<T> {
	const admin = new RedisClient(URL!);
	try {
		return await use(admin);
	} finally {
		admin.close();
	}
}

/** Like withAdmin, on a connection that reads keys and values as bytes. */
async function withBytes<T>(use: (bytes: RedisBytes) => Promise<T>): Promise<T> {
	const bytes = await RedisBytes.connect(URL!);
	try {
		return await use(bytes);
	} finally {
		bytes.close();
	}
}

// By bytes: a key that is not UTF-8 cannot be named back to the server through Bun's RedisClient.
afterEach(() =>
	withBytes(async bytes => {
		for (const prefix of prefixes.splice(0))
			for (const db of ["0", "1"]) {
				await bytes.call("SELECT", db);
				const keys = (await bytes.call("KEYS", `${prefix}*`)) as Uint8Array[];
				for (let at = 0; at < keys.length; at += 1000) await bytes.call("DEL", ...keys.slice(at, at + 1000));
			}
		for (const user of users.splice(0)) await bytes.call("ACL", "DELUSER", user);
	}),
);

/** A key under `prefix` that ends in the byte `last`. */
function binaryKey(prefix: string, last: number): Buffer {
	return Buffer.concat([Buffer.from(`${prefix}bin:`), Buffer.from([last])]);
}

/**
 * Writes 2,400 keys under `prefix` in database 0, so that a SCAN of it takes more than one page, and removes again
 * one key that the first page of a SCAN returns: written back while a scan is past that page, it lands where the
 * scan has been.
 */
function fillPages(prefix: string): Promise<string> {
	return withAdmin(async admin => {
		const keys = Array.from({ length: 2400 }, (_, i) => `${prefix}${i}`);
		await admin.send(
			"MSET",
			keys.flatMap(key => [key, "1"]),
		);
		const [cursor, page] = (await admin.send("SCAN", ["0", "MATCH", "*", "COUNT", "1000"])) as [string, string[]];
		const key = page.find(candidate => candidate.startsWith(prefix));
		if (cursor === "0" || !key) throw new Error("UNKNOWN: the first SCAN page held no key of this test, or the last");
		await admin.send("DEL", [key]);
		return key;
	});
}

describe.skipIf(!URL)("the Redis leftover check of a test run", () => {
	it("fails a run that leaves a key under a prefix it registered, names it alone, and deletes it, on a shared server too", async () => {
		const run = await runTests([fixture("")], { OMP_TEST_LEFTOVER_LEAK: "1" });
		const registered = /PREFIX (\S+)/.exec(run.output)?.[1];
		if (registered) prefixes.push(registered);
		const left = registered
			? await withAdmin(async admin => (await admin.send("KEYS", [`${registered}*`])) as string[])
			: undefined;
		expect({
			failed: run.exitCode !== 0,
			reported: run.output.includes(`left 1 key(s) ${REGISTERED_LEFT}`),
			named: run.output.includes(`${registered}left`),
			namedRemoved: run.output.includes(`${registered}removed`),
			left,
		}).toEqual({ failed: true, reported: true, named: true, namedRemoved: false, left: [] });
	}, 60_000);

	it("passes a run that removes every key it writes under its prefix", async () => {
		const run = await runTests([fixture("")], {});
		expect({
			exitCode: run.exitCode,
			flagged: run.output.includes(REGISTERED_LEFT),
			warned: run.output.includes(WARNING),
		}).toEqual({
			exitCode: 0,
			flagged: false,
			warned: false,
		});
	}, 60_000);

	it("fails a run that leaves a key outside its prefixes on a server it has alone, and leaves the key", async () => {
		const prefix = freshPrefix();
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_REDIS_EXCLUSIVE: "1",
			OMP_TEST_LEFTOVER_MODE: "stray",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
		});
		const kept = await withAdmin(admin => admin.get(`${prefix}stray`));
		expect({
			failed: run.exitCode !== 0,
			reported: run.output.includes(OUTSIDE),
			named: run.output.includes(`${prefix}stray`),
			kept,
		}).toEqual({
			failed: true,
			reported: true,
			named: true,
			kept: "1",
		});
	}, 60_000);

	it("passes a run that leaves a key outside its prefixes on a shared server, warns once, and leaves the key", async () => {
		const prefix = freshPrefix();
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_LEFTOVER_MODE: "stray",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
		});
		const kept = await withAdmin(admin => admin.get(`${prefix}stray`));
		expect({
			exitCode: run.exitCode,
			warnings: run.output.split(WARNING).length - 1,
			named: run.output.includes(`${prefix}stray`),
			kept,
		}).toEqual({
			exitCode: 0,
			warnings: 1,
			named: true,
			kept: "1",
		});
	}, 60_000);

	it("fails a run that leaves an ACL user on a server it has alone, and leaves the user", async () => {
		const user = `omp_test_leftover_${crypto.randomUUID().replaceAll("-", "")}`;
		users.push(user);
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_REDIS_EXCLUSIVE: "1",
			OMP_TEST_LEFTOVER_MODE: "acl-user",
			OMP_TEST_LEFTOVER_PREFIX: freshPrefix(),
			OMP_TEST_LEFTOVER_USER: user,
		});
		const kept = await withAdmin(async admin => ((await admin.send("ACL", ["USERS"])) as string[]).includes(user));
		expect({ failed: run.exitCode !== 0, named: run.output.includes(`ACL user ${user}`), kept }).toEqual({
			failed: true,
			named: true,
			kept: true,
		});
	}, 60_000);

	it("two bun test processes at once: the run that ends first leaves the other run's live key", async () => {
		const env = { OMP_TEST_LEFTOVER_MODE: "hold", OMP_TEST_LEFTOVER_PREFIX: freshPrefix() };
		const [hold, quick] = await Promise.all([
			runTests([fixture("-foreign")], env),
			runTests([fixture("-quick")], env),
		]);
		expect({
			hold: hold.exitCode,
			quick: quick.exitCode,
			holdRead: /HOLD_READ (\S+)/.exec(hold.output)?.[1],
		}).toEqual({
			hold: 0,
			quick: 0,
			holdRead: "1",
		});
	}, 120_000);

	it("one bun test --parallel=2: the file that ends first leaves the other file's live key", async () => {
		const run = await runTests(["--parallel=2", fixture("-foreign"), fixture("-quick")], {
			OMP_TEST_LEFTOVER_MODE: "hold",
			OMP_TEST_LEFTOVER_PREFIX: freshPrefix(),
		});
		expect({ exitCode: run.exitCode, holdRead: /HOLD_READ (\S+)/.exec(run.output)?.[1] }).toEqual({
			exitCode: 0,
			holdRead: "1",
		});
	}, 120_000);

	it("leaves a key that a client outside the run writes while the run is in its test", async () => {
		const prefix = freshPrefix();
		const running = runTests([fixture("-foreign")], {
			OMP_TEST_LEFTOVER_MODE: "wait-writer",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
		});
		const foreign = await withAdmin(async admin => {
			for (let i = 0; i < 300 && !(await admin.exists(`${prefix}child-ready`)); i++) await Bun.sleep(100);
			await admin.set(`${prefix}foreign`, "writer");
			await admin.set(`${prefix}writer-done`, "1");
			await running;
			return admin.get(`${prefix}foreign`);
		});
		expect({ exitCode: (await running).exitCode, foreign }).toEqual({ exitCode: 0, foreign: "writer" });
	}, 120_000);

	it("fails a run that leaves a key under its prefix in another logical database, names it, and deletes it", async () => {
		const run = await runTests([fixture("")], { OMP_TEST_LEFTOVER_MODE: "db1" });
		const registered = /PREFIX (\S+)/.exec(run.output)?.[1];
		if (registered) prefixes.push(registered);
		const left = registered
			? await withAdmin(async admin => {
					await admin.send("SELECT", ["1"]);
					return (await admin.send("KEYS", [`${registered}*`])) as string[];
				})
			: undefined;
		expect({
			failed: run.exitCode !== 0,
			named: run.output.includes(`${registered}db1 (database 1)`),
			left,
		}).toEqual({ failed: true, named: true, left: [] });
	}, 60_000);

	it("deletes the key under a registered prefix with glob characters, and leaves a key its unescaped glob matches", async () => {
		const stem = freshPrefix();
		const run = await runTests([fixture("")], { OMP_TEST_LEFTOVER_MODE: "glob", OMP_TEST_LEFTOVER_PREFIX: stem });
		const registered = /PREFIX (\S+)/.exec(run.output)?.[1];
		const near = /NEAR (\S+)/.exec(run.output)?.[1];
		const state = await withAdmin(async admin => ({
			own: registered ? await admin.get(`${registered}own`) : undefined,
			near: near ? await admin.get(near) : undefined,
		}));
		expect({
			failed: run.exitCode !== 0,
			registeredLeft: run.output.includes(`left 1 key(s) ${REGISTERED_LEFT}`),
			nearOutside: run.output.includes(OUTSIDE) && run.output.includes(`\n  ${near}`),
			...state,
		}).toEqual({ failed: true, registeredLeft: true, nearOutside: true, own: null, near: "1" });
	}, 60_000);

	it("leaves a key under a registered prefix that was there before the run", async () => {
		const stem = freshPrefix();
		const uuid = crypto.randomUUID();
		const key = `${stem}${uuid}:before`;
		await withAdmin(admin => admin.set(key, "1"));
		const run = await runTests([fixture("")], {
			OMP_TEST_LEFTOVER_MODE: "collide",
			OMP_TEST_LEFTOVER_PREFIX: stem,
			OMP_TEST_LEFTOVER_UUID: uuid,
		});
		expect({
			exitCode: run.exitCode,
			prefix: /PREFIX (\S+)/.exec(run.output)?.[1],
			flagged: run.output.includes(REGISTERED_LEFT),
			kept: await withAdmin(admin => admin.get(key)),
		}).toEqual({ exitCode: 0, prefix: `${stem}${uuid}:`, flagged: false, kept: "1" });
	}, 60_000);

	it("fails a run on a server it has alone when it cannot read the ACL users, and says UNKNOWN", async () => {
		const reader = `omp_test_leftover_reader_${crypto.randomUUID().replaceAll("-", "")}`;
		const user = `omp_test_leftover_${crypto.randomUUID().replaceAll("-", "")}`;
		const password = crypto.randomUUID();
		users.push(reader, user);
		await withAdmin(admin =>
			admin.send("ACL", ["SETUSER", reader, "on", `>${password}`, "~*", "+@all", "-acl|users"]),
		);
		const restricted = new globalThis.URL(URL!);
		restricted.username = reader;
		restricted.password = password;
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_REDIS_URL: restricted.href,
			OMP_TEST_REDIS_EXCLUSIVE: "1",
			OMP_TEST_LEFTOVER_MODE: "acl-user",
			OMP_TEST_LEFTOVER_PREFIX: freshPrefix(),
			OMP_TEST_LEFTOVER_USER: user,
		});
		const kept = await withAdmin(async admin => ((await admin.send("ACL", ["USERS"])) as string[]).includes(user));
		expect({
			failed: run.exitCode !== 0,
			unknown: run.output.includes("UNKNOWN: ACL users not checked"),
			kept,
		}).toEqual({ failed: true, unknown: true, kept: true });
	}, 60_000);

	it("fails a run on a server it has alone that writes a key where the check's SCAN has been", async () => {
		const prefix = freshPrefix();
		const key = await fillPages(prefix);
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_REDIS_EXCLUSIVE: "1",
			OMP_TEST_LEFTOVER_MODE: "churn-once",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
			OMP_TEST_LEFTOVER_CHURN_KEY: key,
		});
		expect({
			wrote: run.output.includes(`CHURN wrote ${key}`),
			failed: run.exitCode !== 0,
			named: run.output.includes(OUTSIDE) && run.output.includes(`\n  ${key}`),
			kept: await withAdmin(admin => admin.get(key)),
		}).toEqual({ wrote: true, failed: true, named: true, kept: "during-scan" });
	}, 60_000);

	it("warns UNKNOWN on a shared server when a write comes during each of the check's reads", async () => {
		const prefix = freshPrefix();
		await fillPages(prefix);
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_LEFTOVER_MODE: "churn-always",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
		});
		expect({
			exitCode: run.exitCode,
			writes: run.output.split("CHURN wrote").length - 1,
			unknown: run.output.includes("UNKNOWN: a write came during each of 5 reads"),
		}).toEqual({ exitCode: 0, writes: 5, unknown: true });
	}, 60_000);

	it("warns UNKNOWN, and passes, when the URL names no server it can reach; fails only on a server it has alone", async () => {
		const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const env = {
			OMP_TEST_REDIS_URL: `redis://127.0.0.1:${listener.port}`,
			OMP_TEST_LEFTOVER_MODE: "none",
			OMP_TEST_LEFTOVER_PREFIX: freshPrefix(),
		};
		listener.stop(true);
		const shared = await runTests([fixture("-foreign")], env);
		const alone = await runTests([fixture("-foreign")], { ...env, OMP_TEST_REDIS_EXCLUSIVE: "1" });
		const unknown = "UNKNOWN: the Redis server OMP_TEST_REDIS_URL names could not be read before the run";
		expect({
			shared: shared.exitCode,
			sharedWarnings: shared.output.split(WARNING).length - 1,
			sharedUnknown: shared.output.includes(unknown),
			aloneFailed: alone.exitCode !== 0,
			aloneUnknown: alone.output.includes(unknown),
		}).toEqual({ shared: 0, sharedWarnings: 1, sharedUnknown: true, aloneFailed: true, aloneUnknown: true });
	}, 60_000);

	it("refuses a prefix that nests with another run's live one, either way, names both, and releases at the end", async () => {
		const signal = freshPrefix();
		const stem = freshPrefix();
		const uuid = crypto.randomUUID();
		const holder = runTests([fixture("")], {
			OMP_TEST_LEFTOVER_MODE: "registry-hold",
			OMP_TEST_LEFTOVER_PREFIX: `${stem}${uuid}:inner:`,
			OMP_TEST_LEFTOVER_SIGNAL: signal,
		});
		let live: string | null = null;
		const tried: Record<string, string> = {};
		try {
			// The holder is another bun test process: its key in the server is the only signal it gives.
			live = await withAdmin(async admin => {
				for (let i = 0; i < 300; i++) {
					const held = await admin.get(`${signal}held`);
					if (held) return held;
					await Bun.sleep(100);
				}
				return null;
			});
			const tries: Record<string, Record<string, string>> = live
				? {
						under: { OMP_TEST_LEFTOVER_PREFIX: `${live}nested:` },
						over: { OMP_TEST_LEFTOVER_PREFIX: stem, OMP_TEST_LEFTOVER_UUID: uuid },
						apart: { OMP_TEST_LEFTOVER_PREFIX: freshPrefix() },
					}
				: {};
			for (const [name, env] of Object.entries(tries)) {
				const run = await runTests([fixture("")], { OMP_TEST_LEFTOVER_MODE: "registry-try", ...env });
				tried[name] = /^(REGISTERED|REFUSED) .*$/m.exec(run.output)?.[0] ?? `exit ${run.exitCode}`;
			}
		} finally {
			await withAdmin(admin => admin.set(`${signal}release`, "1"));
		}
		const held = await holder;
		const refused = (prefix: string) => `REFUSED Redis leftover check: the prefix ${prefix}`;
		const both = `nests with the live registered prefix ${live} (`;
		expect({
			live: live?.startsWith(`${stem}${uuid}:inner:`),
			under: tried.under?.startsWith(refused(`${live}nested:`)) && tried.under.includes(both),
			over: tried.over?.startsWith(refused(`${stem}${uuid}: ${both}`)),
			apart: tried.apart?.startsWith("REGISTERED "),
			holder: held.exitCode,
			registered: live ? await withAdmin(admin => admin.send("ZSCORE", [REDIS_LEFTOVER_REGISTRY, live!])) : "unread",
		}).toEqual({ live: true, under: true, over: true, apart: true, holder: 0, registered: null });
	}, 120_000);

	it("counts two keys that differ only in a byte that is not UTF-8 as two, on a server it has alone", async () => {
		const prefix = freshPrefix();
		await withBytes(bytes => bytes.call("SET", binaryKey(prefix, 0x80), "first"));
		const run = await runTests([fixture("-foreign")], {
			OMP_TEST_REDIS_EXCLUSIVE: "1",
			OMP_TEST_LEFTOVER_MODE: "binary",
			OMP_TEST_LEFTOVER_PREFIX: prefix,
		});
		const values = await withBytes(async bytes =>
			[await bytes.call("GET", binaryKey(prefix, 0x80)), await bytes.call("GET", binaryKey(prefix, 0x81))].map(
				value => (value instanceof Uint8Array ? Buffer.from(value).toString() : value),
			),
		);
		expect({
			failed: run.exitCode !== 0,
			counted: run.output.includes(`1 key(s) and 0 ACL user(s) appeared`),
			named: run.output.includes(`\n  ${prefix}bin:\\x81`),
			namedBefore: run.output.includes(`${prefix}bin:\\x80`),
			values,
		}).toEqual({ failed: true, counted: true, named: true, namedBefore: false, values: ["first", "second"] });
	}, 60_000);

	it("deletes and names two keys under a registered prefix that differ only in a byte that is not UTF-8", async () => {
		const run = await runTests([fixture("")], { OMP_TEST_LEFTOVER_MODE: "binary" });
		const registered = /PREFIX (\S+)/.exec(run.output)?.[1];
		if (registered) prefixes.push(registered);
		const left = registered
			? await withBytes(async bytes => ((await bytes.call("KEYS", `${registered}*`)) as Uint8Array[]).length)
			: undefined;
		expect({
			failed: run.exitCode !== 0,
			reported: run.output.includes(`left 2 key(s) ${REGISTERED_LEFT}`),
			named: run.output.includes(`${registered}bin:\\x80`) && run.output.includes(`${registered}bin:\\x81`),
			left,
		}).toEqual({ failed: true, reported: true, named: true, left: 0 });
	}, 60_000);

	it("closes its connection when the server refuses the URL's password", async () => {
		const wrong = new globalThis.URL(URL!);
		wrong.password = `not-the-password-${crypto.randomUUID()}`;
		// The refused login's own connection, by the address the server lists it from: this host as the server lists
		// this file's own connection (CLIENT INFO), and the port of the refused socket, read once it opened. Only that
		// connection is looked for and, when it stayed, closed: never one taken from an earlier CLIENT LIST, which
		// can be another client's that logged in meanwhile.
		const left = await withBytes(async bytes => {
			const host = /^id=\d+ addr=(\S+):\d+ /.exec(
				Buffer.from((await bytes.call("CLIENT", "INFO")) as Uint8Array).toString(),
			)?.[1];
			let port: number | undefined;
			const refused = await RedisBytes.connect(wrong.href, connection => {
				port = connection.localPort;
			}).then(
				connection => {
					connection.close();
					return "connected";
				},
				(error: unknown) => String(error),
			);
			const own = ` addr=${host}:${port} `;
			// The server drops a closed connection from CLIENT LIST on its own clock: ask it again, for up to 500 ms.
			let stayed: string[] = [];
			for (let attempt = 0; attempt < 20; attempt++) {
				stayed = Buffer.from((await bytes.call("CLIENT", "LIST", "TYPE", "normal")) as Uint8Array)
					.toString()
					.split("\n")
					.filter(line => line.includes(own))
					.map(line => line.split(" ")[0]!);
				if (stayed.length === 0) break;
				await Bun.sleep(25);
			}
			for (const id of stayed) await bytes.call("CLIENT", "KILL", "ID", id.slice("id=".length));
			return { refused: /AUTH|WRONGPASS/.test(refused), named: host !== undefined && port !== undefined, stayed };
		});
		expect(left).toEqual({ refused: true, named: true, stayed: [] });
	});

	it("refuses a URL whose password has a malformed escape before it opens a connection", async () => {
		const bad = new globalThis.URL(URL!);
		bad.password = "%ZZ";
		let opened = false;
		const error = await RedisBytes.connect(bad.href, () => {
			opened = true;
		}).then(
			connection => {
				connection.close();
				return "connected";
			},
			(error: unknown) => error,
		);
		expect({ uriError: error instanceof URIError, opened }).toEqual({ uriError: true, opened: false });
	});

	it("checks and cleans a server a prefix was registered on when the server the URL names cannot be read", async () => {
		const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
		const unreachable = `redis://127.0.0.1:${listener.port}`;
		listener.stop(true);
		const run = await runTests([fixture("")], {
			OMP_TEST_REDIS_URL: unreachable,
			OMP_TEST_LEFTOVER_MODE: "elsewhere",
			OMP_TEST_LEFTOVER_SERVER: URL!,
			OMP_TEST_LEFTOVER_PREFIX: freshPrefix(),
		});
		const registered = /PREFIX (\S+)/.exec(run.output)?.[1];
		const left = registered ? await withAdmin(admin => admin.send("EXISTS", [`${registered}left`])) : "unread";
		expect({
			failed: run.exitCode !== 0,
			named: registered !== undefined && run.output.includes(`${registered}left`),
			left,
			unknown: run.output.includes(
				"UNKNOWN: the Redis server OMP_TEST_REDIS_URL names could not be read before the run",
			),
		}).toEqual({ failed: true, named: true, left: 0, unknown: true });
	}, 60_000);
});
