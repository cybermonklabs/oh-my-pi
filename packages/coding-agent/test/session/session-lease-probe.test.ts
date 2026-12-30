import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	type SessionStorage,
	sessionLeaseId,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { holdAsAnOlderLinuxBuild } from "../helpers/older-build-lock";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

function uniqueId(label: string): string {
	return `lease-probe-${label}-${process.pid}-${Bun.nanoseconds()}`;
}

/**
 * Run a script in another process with this test's environment, so it meets
 * the same private session-owner directory (exported when session-storage loads).
 */
function spawnScript(tempDir: TempDir, name: string, body: string[], args: string[]) {
	const script = tempDir.join(name);
	return Bun.write(
		script,
		[`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};`, ...body].join("\n"),
	).then(() =>
		Bun.spawn([process.execPath, script, ...args], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		}),
	);
}

/** Another process that claims `sessionId` like a writing omp, reports `claimed`, and holds it until stdin closes. */
async function spawnOwner(tempDir: TempDir, sessionId: string) {
	const child = await spawnScript(
		tempDir,
		"owner.ts",
		[
			"const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);",
			'process.stdout.write(release ? "claimed\\n" : "refused\\n");',
			"for await (const _ of console) {}",
		],
		[sessionId, tempDir.join("owner-session.jsonl")],
	);
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	expect(new TextDecoder().decode(value).trim()).toBe("claimed");
	return child;
}

/**
 * Probe `sessionId` in a tight loop while another process claims and releases
 * it `rounds` times. Returns that process's failed claims and how often the
 * probe saw the lease held (proving the two actually overlapped).
 */
async function raceProbeAgainstClaims(tempDir: TempDir, sessionId: string, rounds: number) {
	const child = await spawnScript(
		tempDir,
		"claimer.ts",
		[
			"const [id, sessionPath, rounds] = process.argv.slice(2);",
			"const storage = new FileSessionStorage();",
			"let failures = 0;",
			"for (let i = 0; i < Number(rounds); i++) {",
			"	const release = storage.claimSession(id, sessionPath);",
			"	if (release) release();",
			"	else failures++;",
			"}",
			'process.stdout.write(JSON.stringify({ failures }) + "\\n");',
		],
		[sessionId, tempDir.join("claimer-session.jsonl"), String(rounds)],
	);
	const output = new Response(child.stdout).text();
	let probes = 0;
	let sawHeld = 0;
	let exited = false;
	void child.exited.then(() => {
		exited = true;
	});
	while (!exited) {
		for (let i = 0; i < 500; i++) {
			probes++;
			if (isSessionLeaseHeld(sessionId)) sawHeld++;
		}
		// A zero-delay yield, not a wait: lets the event loop deliver the child's exit.
		await Bun.sleep(0);
	}
	const stdout = await output;
	expect(child.exitCode, await new Response(child.stderr).text()).toBe(0);
	const { failures } = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as { failures: number };
	return { failures, probes, sawHeld };
}

describe("session lease probe", () => {
	it("reports a lease another process holds, and frees it when that process exits", async () => {
		using tempDir = TempDir.createSync("@omp-lease-probe-");
		const sessionId = uniqueId("owner");
		expect(isSessionLeaseHeld(sessionId)).toBe(false);

		const owner = await spawnOwner(tempDir, sessionId);
		expect(isSessionLeaseHeld(sessionId)).toBe(true);

		owner.stdin.end();
		await owner.exited;
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	}, 30_000);

	it("counts a lease this process holds as held", () => {
		using tempDir = TempDir.createSync("@omp-lease-self-");
		const sessionId = uniqueId("self");
		const release = new FileSessionStorage().claimSession(sessionId, tempDir.join("self.jsonl"));
		expect(release).not.toBeNull();
		expect(isSessionLeaseHeld(sessionId)).toBe(true);
		release?.();
		expect(isSessionLeaseHeld(sessionId)).toBe(false);
	});

	// A history read is this session's only where no other process held the claim its own write takes. File storage
	// claims a session under its own id whatever the path, a subagent transcript too, where SQL storage claims under the
	// parent session's lease. If this regresses to the parent's lease, a transcript read while another process held
	// only the parent counts as held elsewhere, and one read while another process wrote the transcript does not.
	it.skipIf(process.platform === "win32")(
		"tells whether another process holds the claim a session's own id takes, a subagent transcript's too",
		async () => {
			using tempDir = TempDir.createSync("@omp-lease-elsewhere-");
			const fileStorage = new FileSessionStorage();
			// Asked as the session manager asks, through the storage interface with the session's file.
			const storage: SessionStorage = fileStorage;
			const parentId = uniqueId("parent");
			const transcriptId = uniqueId("transcript");
			const parentStem = tempDir.join(`2026-11-17T00-00-00-000Z_${parentId}`);
			const parentFile = `${parentStem}.jsonl`;
			const transcriptFile = path.join(parentStem, "task-agent.jsonl");
			// The control that a lease derived from the path is the parent's: the key this row must not use.
			expect(sessionLeaseId(transcriptFile)).toBe(parentId);
			const answers: Record<string, boolean | undefined> = {
				nobody: await storage.sessionClaimHeldElsewhere?.(transcriptId, transcriptFile),
			};
			const parentOwner = await spawnOwner(tempDir, parentId);
			try {
				answers.parentHeldElsewhere = await storage.sessionClaimHeldElsewhere?.(transcriptId, transcriptFile);
				answers.parentItself = await storage.sessionClaimHeldElsewhere?.(parentId, parentFile);
			} finally {
				parentOwner.stdin.end();
				await parentOwner.exited;
			}
			const transcriptOwner = await spawnOwner(tempDir, transcriptId);
			try {
				answers.transcriptHeldElsewhere = await storage.sessionClaimHeldElsewhere?.(transcriptId, transcriptFile);
			} finally {
				transcriptOwner.stdin.end();
				await transcriptOwner.exited;
			}
			const release = fileStorage.claimSession(transcriptId, transcriptFile);
			try {
				// The control that this process's own claim is a held lease, which the answer must not count.
				expect([release === null, isSessionLeaseHeld(transcriptId)]).toEqual([false, true]);
				answers.heldHere = await storage.sessionClaimHeldElsewhere?.(transcriptId, transcriptFile);
			} finally {
				release?.();
			}
			expect(answers).toEqual({
				nobody: false,
				parentHeldElsewhere: false,
				parentItself: true,
				transcriptHeldElsewhere: true,
				heldHere: false,
			});
		},
		30_000,
	);

	it("never makes a concurrent claim fail", async () => {
		using tempDir = TempDir.createSync("@omp-lease-race-");
		const { failures, probes, sawHeld } = await raceProbeAgainstClaims(tempDir, uniqueId("claim"), 3000);
		expect(failures).toBe(0);
		expect(sawHeld).toBeGreaterThan(0);
		expect(probes).toBeGreaterThan(sawHeld);
	}, 60_000);

	it("`omp session lease --json` lists held ids and treats free and garbage ids as not held", async () => {
		using tempDir = TempDir.createSync("@omp-lease-cli-");
		const heldId = uniqueId("held");
		// Not a plain token, so claim and probe must agree on the hashed lease name.
		const hashedHeldId = `${uniqueId("hashed")} with space/../x`;
		const owner = await spawnOwner(tempDir, heldId);
		const hashedOwner = await spawnOwner(tempDir, hashedHeldId);
		try {
			const ids = [heldId, uniqueId("free"), "../../etc/passwd", "", "-dash", "x".repeat(300), hashedHeldId];
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", ...ids], {
				env: { ...process.env, PI_CODING_AGENT_DIR: tempDir.join("agent") },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [heldId, hashedHeldId], unknown: [] });
		} finally {
			for (const child of [owner, hashedOwner]) {
				child.stdin.end();
				await child.exited;
			}
		}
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
