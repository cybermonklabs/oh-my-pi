/**
 * `omp --resume` of a session whose recorded directory is gone, through the CLI's startup with a terminal on standard
 * input. By id, omp asks whether to move the session to the launch directory: "no" ends the launch and changes
 * nothing, and a session of a removed worktree moves to its checkout with no question. By path, omp opens the file
 * where it is, also with no question. The answer "yes" and the modes that own standard input are in
 * main-protocol-resume-missing-cwd.test.ts.
 */
import { afterEach, beforeEach, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readlinePromises from "node:readline/promises";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSessionWorktree } from "@oh-my-pi/pi-coding-agent/session/session-worktree";
import {
	getProjectDir,
	isInteractiveHost,
	postmortem,
	setInteractiveHost,
	setProjectDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import * as themeService from "../src/ui/theme/service";
import { restoreEnvValue, useAgentDir } from "./helpers/settings-test-state";
import { makeAssistantMessage } from "./session-manager/helpers";

/** Thrown where startup hands its session to the mode runner: everything under test happened before. */
class StopSignal extends Error {}

/** Thrown where startup ends the process. */
class ExitSignal extends Error {
	constructor(readonly code: number) {
		super(`exit ${code}`);
	}
}

/** Variables a case or `runRootCommand` sets; the git ones keep the host's config (signing, hooks) out of the repo. */
const ENV: Record<string, string | undefined> = {
	PI_NO_PTY: undefined,
	PI_NO_TITLE: undefined,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
	OMP_WORKTREE_DIR: undefined,
};

let cleanup: AsyncDisposableStack;
let root: string;
/** What the move question gets as its answer, if it is asked at all. */
let answer: string;
let questions: Mock<() => Promise<string>>;
let stdout: string;

beforeEach(() => {
	cleanup = new AsyncDisposableStack();
	const dir = cleanup.adopt(TempDir.createSync("omp-terminal-resume-missing-cwd-"), each => each.remove());
	root = fs.realpathSync(dir.path());
	// Startup opens `<agent>/models.db` under the temp root; Windows cannot remove it while it is open.
	cleanup.defer(() => closeModelCache());
	useAgentDir(cleanup, path.join(root, "agent"));
	for (const [key, value] of Object.entries(ENV)) {
		const before = process.env[key];
		cleanup.defer(() => restoreEnvValue(key, before));
		restoreEnvValue(key, key === "OMP_WORKTREE_DIR" ? path.join(root, "worktrees") : value);
	}
	const project = getProjectDir();
	cleanup.defer(() => setProjectDir(project));
	const interactive = isInteractiveHost();
	cleanup.defer(() => {
		setInteractiveHost(interactive);
	});
	const isTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	cleanup.defer(() => {
		if (isTTY) Object.defineProperty(process.stdin, "isTTY", isTTY);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	});
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	// `runRootCommand` registers the CLI's extension roots (`--no-extensions`) process-wide.
	cleanup.defer(() => clearOmpExtensionCliRoots());
	cleanup.defer(() => themeService.stopThemeWatcher());
	cleanup.defer(() => {
		vi.restoreAllMocks();
	});

	// A real cleanup pass would end this process's every later registration at once.
	vi.spyOn(postmortem, "exitAfterCleanup").mockImplementation(async code => {
		throw new ExitSignal(code);
	});
	stdout = "";
	vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		stdout += Buffer.from(chunk).toString();
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	answer = "";
	questions = vi.fn(async () => answer);
	vi.spyOn(readlinePromises, "createInterface").mockReturnValue({
		question: questions,
		close: () => {},
	} as unknown as readlinePromises.Interface);
});

afterEach(async () => {
	await cleanup.disposeAsync();
});

interface Launch {
	/** How startup ended: at the mode runner, or with an exit code. */
	ended: "runs" | number;
	/** The session startup handed to the mode runner. */
	manager: SessionManager | undefined;
}

/** `omp <argv>` with a terminal on standard input, up to the mode runner. */
async function launch(...argv: string[]): Promise<Launch> {
	const raw = [...argv, "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	let manager: SessionManager | undefined;
	try {
		await runRootCommand(parseArgs(raw), raw, {
			discoverAuthStorage: async () => auth,
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			createAgentSession: async options => {
				manager = options?.sessionManager;
				throw new StopSignal();
			},
		});
	} catch (error) {
		if (error instanceof ExitSignal) return { ended: error.code, manager };
		if (!(error instanceof StopSignal)) throw error;
		if (manager) cleanup.use({ [Symbol.asyncDispose]: async () => manager?.close() });
		return { ended: "runs", manager };
	} finally {
		auth.close();
	}
	throw new Error("startup neither reached the mode runner nor exited");
}

async function madeDir(name: string): Promise<string> {
	const dir = path.join(root, name);
	await fs.promises.mkdir(dir);
	return dir;
}

/** A session with one answered turn, stored in `cwd`'s session directory and left open. */
async function answeredSession(cwd: string): Promise<SessionManager> {
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: `work in ${cwd}`, timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	await manager.flush();
	return manager;
}

/** A stored session whose directory is gone, and the directory omp starts in. */
async function sessionOfGoneDirectory(): Promise<{ id: string; file: string; gone: string; launchDir: string }> {
	const launchDir = await madeDir("launch");
	const gone = await madeDir("gone");
	const manager = await answeredSession(gone);
	await manager.close();
	await fs.promises.rm(gone, { recursive: true });
	setProjectDir(launchDir);
	return { id: manager.getSessionId(), file: manager.getSessionFile() ?? "", gone, launchDir };
}

/** The directory the header of the session at `file` records. */
async function recordedCwd(file: string | undefined): Promise<string | undefined> {
	return (await loadEntriesFromFile(file ?? "")).find(entry => entry.type === "session")?.cwd;
}

// If this regresses, an answer "no" starts a new, empty session in the launch directory, or moves the session anyway.
it("ends the launch and leaves the session where it is when the answer is no", async () => {
	const { id, file, gone } = await sessionOfGoneDirectory();
	const before = await Bun.file(file).text();
	answer = "n";
	const { ended, manager } = await launch("--resume", id.slice(0, 8));

	expect(questions).toHaveBeenCalledTimes(1);
	expect({ ended, manager }).toEqual({ ended: 0, manager: undefined });
	expect(stdout).toContain("Resume cancelled: session was not moved.");
	expect({ cwd: await recordedCwd(file), unchanged: (await Bun.file(file).text()) === before }).toEqual({
		cwd: gone,
		unchanged: true,
	});
}, 20_000);

// If this regresses, `omp --resume <path>` of such a session stops at a question, or the file moves away from the path.
it("opens the file a path names where it is, and asks nothing", async () => {
	const { file, gone, launchDir } = await sessionOfGoneDirectory();
	const { ended, manager } = await launch("--resume", file);

	expect(questions).not.toHaveBeenCalled();
	expect({
		ended,
		file: manager?.getSessionFile(),
		turns: manager?.getEntries().filter(entry => entry.type === "message").length,
		runsIn: manager?.getCwd(),
		recorded: await recordedCwd(file),
	}).toEqual({ ended: "runs", file, turns: 2, runsIn: launchDir, recorded: gone });
}, 20_000);

// If this regresses, a session that ran in a worktree since removed stops at a question in its own checkout.
it.skipIf(process.platform === "win32")(
	"moves the session of a removed worktree to its checkout unasked",
	async () => {
		const repo = await madeDir("repo");
		await $`git init -q && git commit -q --allow-empty -m init`.cwd(repo).quiet();
		const moved = await answeredSession(repo);
		// Pin the git backend: an installed ovnfs would otherwise create a checkout `git worktree remove` cannot see.
		const settings = Settings.isolated({ "ovnfs.path": "/nonexistent/ovnfs" });
		const { path: worktree } = await createSessionWorktree(repo, settings, "wt/gone");
		await moved.moveTo(worktree);
		await moved.close();
		await $`git worktree remove --force ${worktree} && git worktree prune`.cwd(repo).quiet();
		setProjectDir(repo);
		const { ended, manager } = await launch("--resume", moved.getSessionId().slice(0, 8));

		expect(questions).not.toHaveBeenCalled();
		const file = manager?.getSessionFile();
		expect({
			ended,
			id: manager?.getSessionId(),
			dir: path.dirname(file ?? ""),
			recorded: await recordedCwd(file),
		}).toEqual({
			ended: "runs",
			id: moved.getSessionId(),
			dir: SessionManager.getDefaultSessionDir(repo),
			recorded: repo,
		});
		expect(await Bun.file(moved.getSessionFile() ?? "").exists()).toBe(false);
	},
	20_000,
);
