import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	REPLAY_RUN_ENV_NAMES,
	readReplayServiceEvidence,
	recordedAnswers,
	refusedReplayEnvironment,
	replayAnswersRead,
	replayErrorRecord,
	replayLockHeld,
	startRefusingProxy,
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

// The verdict fails `answers-snapshot-mismatch` where the stand-in's served count or digest differs from the items of
// the recorded line, as pi-envoy keeps them (`AnswersSent.snapshot.items`), so the stand-in must serve those.
it("serves the recorded snapshot's items after the invented message and records how many it served, with their digest", async () => {
	const dir = await scratchDir();
	const items = [
		{ kind: "message", id: "m1", at: "2026-01-01T00:00:00.000Z", text: "first" },
		{ kind: "answer", id: "a1", at: "2026-01-01T00:01:00.000Z", text: "second · é" },
	];
	const line = `${JSON.stringify({
		type: "custom",
		customType: "envoy-answers-sent",
		id: "sent",
		data: { after: "key", blocks: ["list"], snapshot: { items, options: { now: 1 }, shown: [] } },
	})}\n`;
	const workFile = path.join(dir, "work.jsonl");
	const lead = `${JSON.stringify({ type: "custom", customType: "other", id: "lead", data: {} })}\n`;
	await Bun.write(workFile, lead + line);
	const answers = recordedAnswers(workFile, { start: Buffer.byteLength(lead), bytes: Buffer.byteLength(line) });
	const eventsFile = path.join(dir, "service-events.jsonl");
	const at = Date.parse("2026-01-02T00:00:00.000Z");
	const body = replayAnswersRead({ sessionId: "session", at, answers }, null, eventsFile);
	expect(body.items).toEqual([
		expect.objectContaining({
			id: "replay-targeted-message",
			targeted: true,
			at: new Date(at - 300_000).toISOString(),
		}),
		...items,
	]);
	expect(body.total).toBe(3);
	expect(readReplayServiceEvidence(dir, eventsFile)).toEqual({
		proxyRefusals: [],
		answers: [{ count: 2, sha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(items)).digest("hex") }],
	});
	expect(recordedAnswers(workFile, null)).toEqual([]);
	expect(() => recordedAnswers(workFile, { start: 0, bytes: Buffer.byteLength(lead) })).toThrow(
		"replay-answers-snapshot-missing",
	);
});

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
		answers: [],
	});
	expect(readReplayServiceEvidence(dir, path.join(dir, "absent.jsonl"))).toBeNull();
	expect(readReplayServiceEvidence(path.join(dir, "other"), eventsFile)).toBeNull();
});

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
});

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
});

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
