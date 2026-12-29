import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ReplayManifest, ReplayServiceEvidence, ReplayStop } from "./contracts";
import {
	REPLAY_RUN_ENV_NAMES,
	readReplayServiceEvidence,
	refusedReplayEnvironment,
	replayErrorRecord,
	replayLockHeld,
	startRefusingProxy,
	startReplayServices,
} from "./services";

const scratch: string[] = [];
afterEach(async () => {
	for (const dir of scratch.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function scratchDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "replay-services-"));
	scratch.push(dir);
	return dir;
}

// The verdict fails `proxy-refused` for each refusal the way's evidence holds, so every request the proxy refuses must
// reach it, by the digest and length of what the subprocess sent.
it("records each connection the refusing proxy refuses, and the way's evidence carries it", async () => {
	const dir = await scratchDir();
	const eventsFile = path.join(dir, "service-events.jsonl");
	const proxy = startRefusingProxy(eventsFile);
	const request = "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n";
	try {
		const answered = Promise.withResolvers<string>();
		const socket = await Bun.connect({
			hostname: "127.0.0.1",
			port: proxy.port,
			socket: {
				open: client => void client.write(request),
				data: (_client, bytes) => answered.resolve(new TextDecoder().decode(bytes)),
			},
		});
		expect((await answered.promise).split("\r\n")[0]).toBe("HTTP/1.1 403 Forbidden");
		socket.end();
	} finally {
		proxy.stop();
	}
	expect(readReplayServiceEvidence(dir, eventsFile)).toEqual({
		proxyRefusals: [
			{ digest: new Bun.CryptoHasher("sha256").update(request).digest("hex"), bytes: Buffer.byteLength(request) },
		],
	});
	expect(readReplayServiceEvidence(dir, path.join(dir, "absent.jsonl"))).toBeNull();
	expect(readReplayServiceEvidence(path.join(dir, "other"), eventsFile)).toBeNull();
});

// The evidence is read once the services host exited, so a cut or unended last line is a receipt the read cannot take:
// left out, a refusal the host was still writing would let the verdict pass a way whose proxy refused a connection.
it("gives no evidence where the host's last line has no end, and the evidence of whole lines", async () => {
	const dir = await scratchDir();
	const eventsFile = path.join(dir, "service-events.jsonl");
	const earlier = { digest: "b".repeat(64), bytes: 3 };
	const refusal = { digest: "a".repeat(64), bytes: 12 };
	const ended = `${JSON.stringify({ service: "refusing-proxy", refusal: earlier })}\n`;
	const appending = JSON.stringify({ service: "refusing-proxy", refusal });
	for (const tail of [appending, appending.slice(0, Math.floor(appending.length / 2))]) {
		await Bun.write(eventsFile, ended + tail);
		expect(readReplayServiceEvidence(dir, eventsFile)).toBeNull();
	}
	await Bun.write(eventsFile, `${ended}${appending}\n`);
	expect(readReplayServiceEvidence(dir, eventsFile)).toEqual({ proxyRefusals: [earlier, refusal] });
	await Bun.write(eventsFile, `${ended}{"service":\n`);
	expect(readReplayServiceEvidence(dir, eventsFile)).toBeNull();
});

/**
 * A way's service stack whose Legion modules are stand-ins; the stack's stand-in writes a refusal while the host stops,
 * in two writes a moment apart.
 */
async function standInServices() {
	const dir = await scratchDir();
	const legionRoot = path.join(dir, "legion");
	const packages = path.join(legionRoot, "packages");
	const binDir = path.join(dir, "bin");
	const runDir = path.join(dir, "run");
	await fs.mkdir(runDir);
	for (const name of ["natsd", "fixturebuckets", "listener"]) {
		await Bun.write(path.join(binDir, name), "");
		await fs.chmod(path.join(binDir, name), 0o755);
	}
	await Bun.write(
		path.join(packages, "envoy-client/test/envoy-stack.ts"),
		`import * as fs from "node:fs";
import * as path from "node:path";
export async function startEnvoyStack(options: { work: string }) {
	const events = path.join(options.work, "..", "service-events.jsonl");
	return {
		envoyUrl: "http://127.0.0.1:9",
		natsUrl: "nats://127.0.0.1:9",
		exited: () => undefined,
		async stop() {
			fs.appendFileSync(events, '{"service":"refusing-proxy","refusal":');
			await Bun.sleep(300);
			fs.appendFileSync(events, '{"digest":"late","bytes":4}}\\n');
		},
	};
}
`,
	);
	const natsModule = async (name: string, source: string) => {
		const dir = path.join(packages, "envoy-client/node_modules/@nats-io", name);
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({ name: `@nats-io/${name}`, type: "module", main: "index.js" }),
		);
		await Bun.write(path.join(dir, "index.js"), source);
	};
	await natsModule("transport-node", "export const connect = async () => ({ close: async () => {} });\n");
	await natsModule(
		"jetstream",
		`let metadata = {};
export const jetstreamManager = async () => ({
	streams: {
		info: async () => ({ config: { metadata } }),
		update: async (_name, config) => { metadata = config.metadata; },
	},
});
`,
	);
	await Bun.write(
		path.join(packages, "pi-shared/test/omp-harness.ts"),
		`export function serveStandin(cleanup: (() => Promise<void>)[], answer: (url: URL, body: object, request: Request) => Response) {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => answer(new URL(request.url), {}, request) });
	cleanup.push(async () => { await server.stop(true); });
	return { base: server.url.origin };
}
`,
	);
	for (const name of ["register.json", "issue-record.json"])
		await Bun.write(path.join(packages, "contracts/fixtures/daemon-api", name), "{}");
	const manifest = { sessionId: "session", work: { path: path.join(dir, "work.jsonl") } } as ReplayManifest;
	const stop = {
		k: 1,
		role: { role: "worker", project: "project", issue: "ISSUE-1", tree: "tree", controller: false },
		resumeAt: Date.parse("2026-01-02T00:00:00.000Z"),
	} as ReplayStop;
	return startReplayServices({ runDir, legionRoot, binDir, manifest, stop, way: "partial", postgres: null });
}

// The host writes a receipt for each request it handles until it exits, also while it stops, so the evidence the
// verdict reads must be taken after that exit.
it("reads the way's service evidence once the host exited, with each receipt the host wrote until then", async () => {
	const services = await standInServices();
	const request = "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n";
	let evidence: ReplayServiceEvidence | null | undefined;
	try {
		const answered = Promise.withResolvers<string>();
		const socket = await Bun.connect({
			hostname: "127.0.0.1",
			port: Number(new URL(services.config.refusingProxy).port),
			socket: {
				open: client => void client.write(request),
				data: (_client, bytes) => answered.resolve(new TextDecoder().decode(bytes)),
			},
		});
		const answer = await Promise.race([answered.promise, Bun.sleep(10_000).then(() => "no answer")]);
		expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 403 Forbidden");
		socket.end();
		evidence = await services.stop();
	} finally {
		if (evidence === undefined) await services.stop().catch(() => undefined);
	}
	expect(evidence).toEqual({
		proxyRefusals: [
			{ digest: new Bun.CryptoHasher("sha256").update(request).digest("hex"), bytes: Buffer.byteLength(request) },
			{ digest: "late", bytes: 4 },
		],
	});
}, 30_000);

// No plugin of the Legion tree reads a session's answers list from Dispatch, and the stop process refuses a request no
// stand-in answers (`request-refused`), so the Dispatch stand-in serves none.
it("refuses a Dispatch answers read with the stand-in's unregistered-route answer", async () => {
	const services = await standInServices();
	try {
		const response = await fetch(`${services.config.dispatch}/api/v1/agents/session/answers`);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "unregistered-fixture-route" });
	} finally {
		await services.stop();
	}
}, 30_000);

// A replay started from the pod's shell instead of run.sh would hand the pod's settings to every process it starts.
it("refuses a parent environment holding a name run.sh does not set, or a run directory outside the run", async () => {
	const runDir = await scratchDir();
	const clean: Record<string, string> = Object.fromEntries(
		REPLAY_RUN_ENV_NAMES.map(name => [name, path.join(runDir, "driver", name.toLowerCase())]),
	);
	expect(refusedReplayEnvironment(clean, runDir)).toEqual([]);
	// OMP_TEST_REPLAY_SMOKE makes the generated session's fixture build under the smoke's padding rule.
	expect(
		refusedReplayEnvironment(
			{ ...clean, NATS_URL: "nats://pod", OMP_SESSION_SQL_DSN_FILE: "/pod/dsn", OMP_TEST_REPLAY_SMOKE: "1" },
			runDir,
		),
	).toEqual(["NATS_URL", "OMP_SESSION_SQL_DSN_FILE", "OMP_TEST_REPLAY_SMOKE"]);
	expect(refusedReplayEnvironment({ ...clean, HOME: "/home/pod", TMPDIR: `${runDir}-other/tmp` }, runDir)).toEqual([
		"HOME",
		"TMPDIR",
	]);
});

// The test runner, its preload and the product's modules set names of their own once the process runs
// (PI_TEST_RUNTIME, PI_TEST_SESSION_OWNERS_DIR, __PI_NATIVE_VARIANT_CACHE); the gate judges what run.sh started it with.
it("reads the environment a process started with, not the names it set since", async () => {
	const dir = await scratchDir();
	const script = path.join(dir, "start.ts");
	await Bun.write(
		script,
		`import { replayStartEnvironment } from ${JSON.stringify(path.join(import.meta.dir, "services.ts"))};
process.env.REPLAY_SET_LATER = "1";
delete process.env.REPLAY_STARTED;
console.log(JSON.stringify(replayStartEnvironment()));
`,
	);
	const child = Bun.spawn([process.execPath, "--no-env-file", script], {
		cwd: dir,
		env: { PATH: process.env.PATH ?? "", REPLAY_STARTED: "with = sign" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	expect(exitCode).toBe(0);
	expect(JSON.parse(output)).toEqual({ PATH: process.env.PATH ?? "", REPLAY_STARTED: "with = sign" });
}, 60_000);

// run.sh's `flock -x` keeps a second replay from running beside this one; the test must see the lock held, not set.
it("tells a lock another process holds from one nobody holds", async () => {
	const dir = await scratchDir();
	const lock = path.join(dir, "replay.lock");
	await Bun.write(lock, "");
	expect(await replayLockHeld(lock)).toBe(false);
	const holder = Bun.spawn(["flock", "-x", lock, "sh", "-c", "echo held; read release"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	try {
		const reader = holder.stdout.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("held\n");
		reader.releaseLock();
		expect(await replayLockHeld(lock)).toBe(true);
	} finally {
		holder.stdin.end();
		await holder.exited;
	}
	expect(await replayLockHeld(lock)).toBe(false);
}, 60_000);

// The run's error text may carry digests, paths and counts only; a message can quote session content.
it("keeps an error by its name, a content-free code and its message's digest, and its text only under the switch", () => {
	const quoted = new Error("replay-models-config-invalid: the recorded session said hello");
	const digest = new Bun.CryptoHasher("sha256").update(quoted.message).digest("hex");
	expect(replayErrorRecord(quoted, false)).toEqual({
		name: "Error",
		code: "replay-models-config-invalid",
		messageDigest: digest,
	});
	expect(replayErrorRecord(Object.assign(new TypeError("open /run/x failed"), { code: "ENOENT" }), false)).toEqual(
		expect.objectContaining({ name: "TypeError", code: "ENOENT" }),
	);
	expect(replayErrorRecord(new Error("the recorded session said hello"), false).code).toBeNull();
	expect(replayErrorRecord(quoted, true)).toEqual({
		name: "Error",
		code: "replay-models-config-invalid",
		messageDigest: digest,
		message: quoted.message,
		stack: quoted.stack,
	});
});
