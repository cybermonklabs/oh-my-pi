import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
/** Sessions another process writes while this one asks for their leases. */
const HELD_ELSEWHERE = 20;
/**
 * Asking for one lease another process holds is one probe of the kernel, well
 * under a millisecond; the bound leaves room for a loaded host. A check that
 * waited about 50 ms on each lease another process holds would need over
 * 1,000 ms for the 20.
 */
const HELD_ELSEWHERE_BOUND_MS = 250;

const uniqueId = (label: string) => `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;

/** Runs `body` in another process with `env` (the test's env by default, so it meets the same session-owner directory); argv: session path, ids. */
async function spawnScript(
	tempDir: TempDir,
	name: string,
	sessionIds: readonly string[],
	body: string,
	env: Record<string, string | undefined> = process.env,
) {
	const script = tempDir.join(`${name}.ts`);
	await Bun.write(script, `import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};\n${body}`);
	const io = { stdin: "pipe", stdout: "pipe", stderr: "pipe" } as const;
	return Bun.spawn([process.execPath, script, tempDir.join(`${name}.jsonl`), ...sessionIds], { ...io, env });
}

/** Another process that claims each of `sessionIds` like a writing omp and holds them until stdin closes. */
async function spawnOwner(tempDir: TempDir, ...sessionIds: string[]) {
	const child = await spawnScript(
		tempDir,
		"owner",
		sessionIds,
		`const [sessionPath, ...ids] = process.argv.slice(2);
const storage = new FileSessionStorage();
const releases = ids.map(id => storage.claimSession(id, sessionPath));
process.stdout.write(releases.every(Boolean) ? "claimed\\n" : "refused\\n");
for await (const _ of console) {}`,
	);
	const { value } = await child.stdout.getReader().read();
	expect(new TextDecoder().decode(value)).toBe("claimed\n");
	return child;
}

describe("session lease probe", () => {
	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("@omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	});

	it("ignores a draft marker left by a dead owner but still finds an active draft", async () => {
		using tempDir = TempDir.createSync("@omp-lease-drafts-");
		const sessionId = uniqueId("draft");
		const child = await spawnScript(
			tempDir,
			"drafts",
			[sessionId],
			`import * as path from "node:path";
import { findActiveSessionDraft, tryAcquireSessionLease } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const owners = process.env.PI_TEST_SESSION_OWNERS_DIR;
const id = process.argv[3];
const find = () => findActiveSessionDraft(cwd => cwd === owners) ?? null;
await Bun.write(path.join(owners, "interrupted.draft.json"), "{");
const inactive = find();
const lease = tryAcquireSessionLease(id);
if (!lease) throw new Error("Could not acquire the test draft lease");
let active;
try {
	await Bun.write(path.join(owners, id + ".draft.json"), JSON.stringify({ id, cwd: owners }));
	active = find();
} finally {
	lease.release();
}
process.stdout.write(JSON.stringify([inactive, active, find()]));`,
			{ ...process.env, PI_TEST_SESSION_OWNERS_DIR: tempDir.path() },
		);
		child.stdin.end();
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual([null, sessionId, null]);
	});

	it("never makes a concurrent claim fail", async () => {
		using tempDir = TempDir.createSync("@omp-lease-race-");
		const sessionId = uniqueId("claim");
		// Another process claims and releases the lease 3000 times while this one probes it in a tight loop.
		const child = await spawnScript(
			tempDir,
			"claimer",
			[sessionId],
			`const [sessionPath, id] = process.argv.slice(2);
const storage = new FileSessionStorage();
let failures = 0;
for (let i = 0; i < 3000; i++) {
	const release = storage.claimSession(id, sessionPath);
	if (release) release();
	else failures++;
}
process.stdout.write(String(failures));`,
		);
		const output = new Response(child.stdout).text();
		let probes = 0;
		let sawHeld = 0;
		while (child.exitCode === null) {
			for (let i = 0; i < 500; i++) if (isSessionLeaseHeld(sessionId)) sawHeld++;
			probes += 500;
			// A zero-delay yield, not a wait: lets the event loop deliver the child's exit.
			await Bun.sleep(0);
		}
		expect(child.exitCode, await new Response(child.stderr).text()).toBe(0);
		expect(await output).toBe("0");
		// The probe saw the lease both held and free, so the two actually overlapped.
		expect(sawHeld).toBeGreaterThan(0);
		expect(probes).toBeGreaterThan(sawHeld);
	}, 60_000);

	it("refuses at once each of 20 leases another process holds, and grants them once it exits", async () => {
		// `omp gc` and the checks of whether a journal is running ask for the
		// lease of every session they meet. Answering a lease held elsewhere
		// after a wait of about 50 ms would block them that long for each session
		// another omp runs: about a second beside 20 of them.
		using tempDir = TempDir.createSync("@omp-lease-elsewhere-");
		const sessionIds = Array.from({ length: HELD_ELSEWHERE }, (_, index) => uniqueId(`elsewhere-${index}`));
		const owner = await spawnOwner(tempDir, ...sessionIds);
		try {
			// The quickest of three passes, so one stall of the host does not decide it.
			let quickestMs = Number.POSITIVE_INFINITY;
			for (let pass = 0; pass < 3; pass++) {
				const start = Bun.nanoseconds();
				const leases = sessionIds.map(id => tryAcquireSessionLease(id));
				quickestMs = Math.min(quickestMs, (Bun.nanoseconds() - start) / 1e6);
				for (const lease of leases) lease?.release();
				expect(leases).toEqual(sessionIds.map(() => null));
			}
			expect(quickestMs).toBeLessThanOrEqual(HELD_ELSEWHERE_BOUND_MS);
		} finally {
			owner.stdin.end();
			await owner.exited;
		}
		const leases = sessionIds.map(id => tryAcquireSessionLease(id));
		for (const lease of leases) lease?.release();
		expect(leases.map(lease => lease !== null)).toEqual(sessionIds.map(() => true));
	}, 30_000);

	it("sees another process's lease until it exits; `omp session lease --json` lists only held ids", async () => {
		using tempDir = TempDir.createSync("@omp-lease-cli-");
		const heldId = uniqueId("held");
		// Not a plain token, so claim and probe must agree on the hashed lease name.
		const hashedHeldId = `${uniqueId("hashed")} with space/../x`;
		expect(isSessionLeaseHeld(heldId)).toBe(false);
		const owners = [await spawnOwner(tempDir, heldId), await spawnOwner(tempDir, hashedHeldId)];
		try {
			expect(isSessionLeaseHeld(heldId)).toBe(true);
			const ids = [heldId, uniqueId("free"), "../../etc/passwd", "", "-dash", "x".repeat(300), hashedHeldId];
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", ...ids], {
				env: { ...process.env, PI_CODING_AGENT_DIR: tempDir.join("agent") },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [heldId, hashedHeldId], unknown: [] });
		} finally {
			for (const child of owners) {
				child.stdin.end();
				await child.exited;
			}
		}
		expect(isSessionLeaseHeld(heldId)).toBe(false);
	}, 60_000);

	// An older Linux build holds a lease as the abstract name of its lock path and never makes the
	// owners directory, so a probe of a directory nobody created must still ask the lock.
	it.skipIf(process.platform !== "linux")(
		"sees a lease an older build holds before the owners directory exists",
		() => {
			using tempDir = TempDir.createSync("@omp-lease-older-");
			const ownersDir = tempDir.join("owners");
			const sessionId = uniqueId("older-build");
			// The lease is `<owners>/<id>`, locked at `${path}.lock` (pi-utils `isFileLockHeld`).
			const lockPath = `${path.resolve(ownersDir, sessionId)}.lock`;
			const previousOwnersDir = process.env.PI_TEST_SESSION_OWNERS_DIR;
			process.env.PI_TEST_SESSION_OWNERS_DIR = ownersDir;
			try {
				const release = holdAsAnOlderLinuxBuild(lockPath);
				try {
					// The name is the one the native probe reads, or this test would check nothing.
					expect(FileLock.isHeld(lockPath)).toBe(true);
					expect(isSessionLeaseHeld(sessionId)).toBe(true);
					expect(fs.existsSync(ownersDir)).toBe(false);
				} finally {
					release();
				}
				expect(isSessionLeaseHeld(sessionId)).toBe(false);
			} finally {
				if (previousOwnersDir === undefined) delete process.env.PI_TEST_SESSION_OWNERS_DIR;
				else process.env.PI_TEST_SESSION_OWNERS_DIR = previousOwnersDir;
			}
		},
	);
});
