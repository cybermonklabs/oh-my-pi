import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import * as runtimeIdentity from "@oh-my-pi/pi-coding-agent/session/runtime-identity";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { $which, TempDir, VERSION } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const BUILD_A: runtimeIdentity.RuntimeIdentity = { version: "1.0.0", commit: "a".repeat(40), branch: "will/a" };
const BUILD_B: runtimeIdentity.RuntimeIdentity = { ...BUILD_A, diff: "beef" };

function runAs(build: runtimeIdentity.RuntimeIdentity): void {
	spyOn(runtimeIdentity, "currentRuntimeIdentity").mockReturnValue(build);
}

function writers(session: SessionManager): Array<string | undefined> {
	return session.getEntries().map(entry => entry.runtime && (entry.runtime.diff ?? entry.runtime.branch));
}

function appendTurn(session: SessionManager): string {
	return session.appendMessage({ role: "user", content: "turn", timestamp: 1 });
}

/**
 * The commit a source checkout stamps, read with the git CLI from the directory of the module that writes the
 * stamp, independently of the native reader that module uses. Undefined when git finds no commit there under
 * `packages/coding-agent/`, as in a copy without `.git`, which is stamped like an installed build.
 */
async function checkoutCommit(): Promise<string | undefined> {
	if (!$which("git")) throw new Error("git is not on PATH; this test reads the expected commit with it");
	const moduleDir = path.dirname(
		Bun.resolveSync("@oh-my-pi/pi-coding-agent/session/runtime-identity", import.meta.dir),
	);
	// Git hooks export GIT_DIR and GIT_WORK_TREE, which override discovery from moduleDir. LC_ALL=C keeps git in English.
	const env = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !name.startsWith("GIT_")));
	// The native reader skips git's ownership check, so git must not refuse a checkout another user owns.
	const git = await $`git -c 'safe.directory=*' rev-parse --show-prefix --verify --quiet HEAD`
		.cwd(moduleDir)
		.env({ ...env, LC_ALL: "C" })
		.quiet()
		.nothrow();
	const stderr = git.stderr.toString().trim();
	if (git.exitCode !== 0) {
		if (stderr.includes("not a git repository")) return undefined;
		// On a branch with no commit yet, `--verify --quiet` exits 1 with no message after it prints the prefix.
		if (git.exitCode > 1 || stderr) throw new Error(`git rev-parse failed in ${moduleDir}: ${stderr}`);
	}
	const [prefix, commit] = git.text().split("\n");
	return prefix.startsWith("packages/coding-agent/") && commit ? commit : undefined;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("session runtime identity", () => {
	it("writes the build identity of the tree it runs from, without an uncommitted-diff stamp", async () => {
		using tempDir = TempDir.createSync("pi-runtime-identity-source-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		appendTurn(session);
		await session.ensureOnDisk();
		const reloaded = await SessionManager.open(session.getSessionFile()!, tempDir.path());
		const runtime = reloaded.getEntries()[0].runtime!;
		const commit = await checkoutCommit();
		expect(runtime.version).toBe(VERSION);
		expect(runtime.commit).toBe(commit);
		// Without a commit the stamp is an installed build's: no branch either.
		if (!commit) expect(runtime.branch).toBeUndefined();
		expect(runtime.diff).toBeUndefined();
		await reloaded.close();
		await session.close();
	});

	it("credits each entry to the build that wrote it across a resume by a different build", async () => {
		using tempDir = TempDir.createSync("pi-runtime-identity-");
		runAs(BUILD_A);
		const original = SessionManager.create(tempDir.path(), tempDir.path());
		appendTurn(original);
		await original.ensureOnDisk();
		const file = original.getSessionFile()!;
		runAs(BUILD_B);
		const resumed = await SessionManager.open(file, tempDir.path());
		appendTurn(resumed);
		await resumed.flush();

		const reloaded = await SessionManager.open(file, tempDir.path());
		expect(writers(reloaded)).toEqual(["will/a", "beef"]);
		expect(runtimeIdentity.runtimeIdentityHistory(reloaded.getEntries())).toEqual([BUILD_A, BUILD_B]);
	});

	it("keeps the original writers on entries a branched session copies or a collab guest ingests", () => {
		runAs(BUILD_A);
		const session = SessionManager.inMemory();
		appendTurn(session);
		const keptLeafId = appendTurn(session);
		runAs(BUILD_B);
		const guest = SessionManager.inMemory();
		guest.ingestReplicatedEntry(structuredClone(session.getEntries()[0]));
		appendTurn(guest);
		session.createBranchedSession(keptLeafId);
		appendTurn(session);
		expect(writers(session)).toEqual(["will/a", "will/a", "beef"]);
		expect(writers(guest)).toEqual(["will/a", "beef"]);
	});

	it("history lists a pre-diff run under the diff it read, once, and malformed stamps as unstamped", () => {
		const pending: runtimeIdentity.RuntimeIdentity = { ...BUILD_A, diff: "unknown" };
		const session = SessionManager.inMemory();
		for (const build of [pending, BUILD_B, pending, BUILD_A]) {
			runAs(build);
			appendTurn(session);
		}
		// The second `unknown` run cannot be told apart from BUILD_B; BUILD_A (clean) is a new build.
		expect(runtimeIdentity.runtimeIdentityHistory(session.getEntries())).toEqual([BUILD_B, BUILD_A]);
		const entry = session.getEntries().at(-1)!;
		const malformed = { ...entry, runtime: { version: "1.0.0", commit: 42 } } as unknown as SessionEntry;
		expect(runtimeIdentity.runtimeIdentityHistory([malformed, entry])).toEqual([null, BUILD_A]);
	});
});
