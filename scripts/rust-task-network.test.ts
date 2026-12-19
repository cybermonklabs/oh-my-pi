import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

// `bun run test:rs` (run-rs-task.ts directly) and root `bun run test` (ci-test-ts.ts `local`, whose last
// command is the same task) must both fetch crates with the caller's own network and registry credentials, and
// run the tests with the test environment's dead proxy (scripts/test-env.ts, createOfflineEnv) and no registry
// credentials; no `bun test` the aggregate runner starts may hold them either. A stub `cargo` on PATH records,
// for each subcommand, the proxy, offline and token settings it was started with; nothing is fetched or built.

const repoRoot = path.join(import.meta.dir, "..");
/** The caller's own proxy: a closed loopback port, distinct from the test environment's dead one (port 9). */
const CALLER_PROXY = "http://127.0.0.1:1";
const DEAD_PROXY = "http://127.0.0.1:9";

const cleanups: string[] = [];
afterEach(async () => {
	for (const dir of cleanups.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function writeExecutable(file: string, content: string): Promise<void> {
	await Bun.write(file, content);
	await fs.chmod(file, 0o755);
}

/** One line per call: what ran, then `HTTPS_PROXY|https_proxy|CARGO_NET_OFFLINE|tokens`. */
const RECORD = [
	'printf \'%s|%s|%s|%s|%s%s\\n\' "$1" "${HTTPS_PROXY-}" "${https_proxy-}" "${CARGO_NET_OFFLINE-}"',
	'"${CARGO_REGISTRY_TOKEN:+registry-token}" "${CARGO_REGISTRIES_PRIVATE_TOKEN:+,private-token}" >> "$CARGO_STUB_LOG"',
].join(" ");

interface Stub {
	env: Record<string, string | undefined>;
	log: string;
}

async function makeStub(): Promise<Stub> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rust-task-network-"));
	cleanups.push(root);
	const bin = path.join(root, "bin");
	const log = path.join(root, "cargo.log");
	// `rustup` fails, so run-rs-task falls back to the `cargo` on PATH: the stub.
	await writeExecutable(path.join(bin, "rustup"), "#!/bin/sh\nexit 1\n");
	await writeExecutable(path.join(bin, "cargo"), `#!/bin/sh\n${RECORD}\n`);
	await fs.mkdir(path.join(root, "home"));
	return {
		log,
		env: {
			PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
			HOME: path.join(root, "home"),
			CARGO_STUB_LOG: log,
			// The caller's network: its own proxy, in both spellings, and no other proxy setting.
			HTTPS_PROXY: CALLER_PROXY,
			https_proxy: CALLER_PROXY,
			HTTP_PROXY: undefined,
			http_proxy: undefined,
			ALL_PROXY: undefined,
			all_proxy: undefined,
			NO_PROXY: undefined,
			no_proxy: undefined,
			// The caller's registry credentials, which only `cargo fetch` may see.
			CARGO_REGISTRY_TOKEN: "planted-registry-token",
			CARGO_REGISTRIES_PRIVATE_TOKEN: "planted-private-token",
		},
	};
}

async function run(command: string[], env: Record<string, string | undefined>): Promise<string> {
	const proc = Bun.spawn(command, { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
	return stdout;
}

/** The calls the stubs saw. */
async function calls(log: string): Promise<string[]> {
	return (await Bun.file(log).text()).trim().split("\n");
}

const EXPECTED = [
	`fetch|${CALLER_PROXY}|${CALLER_PROXY}||registry-token,private-token`,
	`nextest|${DEAD_PROXY}|${DEAD_PROXY}|true|`,
	`test|${DEAD_PROXY}|${DEAD_PROXY}|true|`,
];

/** `local`'s commands, in order, from a dry run. */
async function plan(env: Record<string, string | undefined>): Promise<string[]> {
	const out = await run([process.execPath, "scripts/ci-test-ts.ts", "local", "--dry-run"], env);
	return out
		.split("\n")
		.filter(line => line.startsWith("==> "))
		.map(line => line.slice(4));
}

/** The processes under `root`, read from /proc/<pid>/task/<tid>/children. */
async function descendants(root: number): Promise<number[]> {
	const out: number[] = [];
	const queue = [root];
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		let tasks: string[] = [];
		try {
			tasks = await fs.readdir(`/proc/${pid}/task`);
		} catch {
			continue;
		}
		for (const tid of tasks) {
			try {
				for (const child of (await fs.readFile(`/proc/${pid}/task/${tid}/children`, "utf8")).split(" ")) {
					if (/^\d+$/.test(child)) {
						out.push(Number(child));
						queue.push(Number(child));
					}
				}
			} catch {
				// The task ended between the listing and the read.
			}
		}
	}
	return out;
}

/**
 * The environments the `bun test` processes under `root` started with, read from /proc while `until` lasts: for
 * each process whose command line is `bun test …`, whether it held either planted registry token. Linux only.
 */
async function watchBunTests(root: number, until: Promise<unknown>): Promise<boolean[]> {
	const seen = new Map<number, boolean>();
	let done = false;
	void until.finally(() => {
		done = true;
	});
	while (!done) {
		for (const pid of await descendants(root)) {
			if (seen.has(pid)) continue;
			try {
				const argv = (await fs.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
				if (!/(^|\/)bun$/.test(argv[0] ?? "") || argv[1] !== "test") continue;
				const env = (await fs.readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
				seen.set(
					pid,
					env.some(entry => /^CARGO_REGISTR(Y|IES_PRIVATE)_TOKEN=/.test(entry)),
				);
			} catch {
				// The process ended between the listing and the read.
			}
		}
		await Bun.sleep(5);
	}
	return [...seen.values()];
}

describe.skipIf(process.platform === "win32")("test:rs fetches with the caller's network", () => {
	test("run directly (bun run test:rs)", async () => {
		const stub = await makeStub();
		await run([process.execPath, "scripts/run-rs-task.ts", "test:rs"], { ...stub.env, OMP_FORCE_RUST_TASKS: "1" });
		expect(await calls(stub.log)).toEqual(EXPECTED);
	}, 60_000);

	test("run by the aggregate runner, one command at a time (CI)", async () => {
		const stub = await makeStub();
		// GitHub Actions makes the runner force the Rust task and run its commands one at a time.
		const env = { ...stub.env, GITHUB_ACTIONS: "true" };
		const commands = await plan(env);
		expect(commands.at(-1)).toStartWith("rust");
		// The shard n/n of n commands selects the last one, the Rust task, alone.
		await run([process.execPath, "scripts/ci-test-ts.ts", "local"], {
			...env,
			OMP_TEST_SHARD: `${commands.length}/${commands.length}`,
		});
		expect(await calls(stub.log)).toEqual(EXPECTED);
	}, 120_000);

	test("run by the aggregate runner in its pool, beside a `bun test` chunk (a developer's bun run test)", async () => {
		const stub = await makeStub();
		const env = { ...stub.env, OMP_FORCE_RUST_TASKS: "1" };
		const commands = await plan(env);
		const rust = commands.length - 1;
		// A chunk outside coding-agent, so nothing is staged: the shard (j+1)/(rust-j) selects chunk j and the Rust
		// task, and nothing else when j < rust - j. Two commands outside CI run in the runner's pool. The chunk's
		// own tests run for real and their outcome is not this test's: it reads what the Rust task saw.
		const j = commands.findIndex(label => !label.startsWith("packages/coding-agent") && !label.startsWith("rust"));
		expect(j).toBeGreaterThanOrEqual(0);
		expect(j).toBeLessThan(rust - j);
		const proc = Bun.spawn([process.execPath, "scripts/ci-test-ts.ts", "local"], {
			cwd: repoRoot,
			env: { ...env, OMP_TEST_SHARD: `${j + 1}/${rust - j}` },
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = Promise.all([new Response(proc.stdout).text(), proc.exited]);
		// The chunk's `bun test` processes, as they started: none may hold a registry token.
		const bunTests = process.platform === "linux" ? await watchBunTests(proc.pid, output) : [];
		const [out] = await output;
		expect(out).toContain("staging: none (no coding-agent test selected)");
		expect(out).toContain("Running 2 test command(s), up to");
		expect(await calls(stub.log)).toEqual(EXPECTED);
		if (process.platform === "linux") {
			expect(bunTests.length).toBeGreaterThan(0);
			expect(bunTests.filter(Boolean)).toEqual([]);
		}
	}, 300_000);
});
