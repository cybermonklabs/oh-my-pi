/**
 * Main's project directory is an input the auth thread hears in order (`session/auth-thread-host.ts`): a `!command`
 * credential key runs on the auth thread, from the project directory that thread holds, so every `setProjectDir` on
 * main must reach it as an `env.projectDir` operation before the next lookup main sends.
 *
 * Each row seeds two project directories whose `key` files differ and reads a `!cat ./key` credential. Each command
 * text carries its own label, so a cached result of an earlier command cannot decide a comparison.
 *
 * - The real text-mode `/move` (`executeAcpBuiltinSlashCommand`) moves main; the next lookup reads the new project.
 * - A move made while the thread still opens its store is held and sent once main's client is up, never dropped:
 *   `setProjectDir` alone (resume does that during startup), and the explicit `syncAuthProjectDir` the reader sent.
 * - A lookup issued in the same tick as `/move`'s `setProjectDir`, before `/move` awaits anything, reads the new
 *   project: the operation is queued before the lookup, and the lookup waits for the revision that carries it.
 *
 * Each row ends with a control that the new project's key is there to read once the move was sent by hand.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthThreadHost, syncAuthProjectDir } from "@oh-my-pi/pi-coding-agent/session/auth-thread-host";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";

const OLD_KEY = "old-project-key";
const NEW_KEY = "new-project-key";

async function withDirs(work: (oldDir: string, newDir: string, agentDir: string) => Promise<void>): Promise<void> {
	const original = process.cwd();
	await using root = await TempDir.create("@auth-thread-project-dir-");
	const oldDir = root.join("old");
	const newDir = root.join("new");
	const agentDir = root.join("agent");
	await Promise.all([oldDir, newDir, agentDir].map(dir => fs.mkdir(dir)));
	await fs.writeFile(path.join(oldDir, "key"), OLD_KEY);
	await fs.writeFile(path.join(newDir, "key"), NEW_KEY);
	try {
		setProjectDir(oldDir);
		await work(oldDir, newDir, agentDir);
	} finally {
		setProjectDir(original);
	}
}

function start(projectDir: string, agentDir: string): Promise<AuthThreadHost> {
	return AuthThreadHost.start({ agentDir, projectDir, env: { ...process.env } });
}

/** One `!command` lookup on main's client; the label makes the command text, and so its cache entry, unique. */
async function key(host: AuthThreadHost, label: string): Promise<string | undefined> {
	host.main.keys.setConfig("project-dir-row", `!cat ./key # ${label}`);
	return (await host.main.keys.getWithCredential("project-dir-row"))?.apiKey;
}

/** A text-mode `/move` runtime: the session and its manager only record where `/move` put them. */
function moveRuntime(oldDir: string, onMemoryRead?: () => void): { runtime: SlashCommandRuntime; output: string[] } {
	const output: string[] = [];
	let cwd = oldDir;
	const runtime = {
		cwd: oldDir,
		settings: Settings.isolated(),
		session: {
			isStreaming: false,
			// No message yet: `/move` moves the session quietly (`isEmptySession`), so it sends no move notice.
			messages: [],
			// `/move` reads this in `rescopeHeadlessToCwd` (`memoryBeforeCwdMove`), right after its `setProjectDir` and
			// before its first await.
			get memoryEnabled() {
				onMemoryRead?.();
				return false;
			},
			setTitleSystemPrompt() {},
			async refreshProjectScope() {},
			async refreshSkillsAndCommands() {},
			async moveSession(next: string) {
				cwd = next;
			},
		},
		sessionManager: {
			getCwd: () => cwd,
			captureState: () => ({ cwd }),
			async rollbackMove(state: { cwd: string }) {
				cwd = state.cwd;
			},
		},
		output(value: string) {
			output.push(value);
		},
		refreshCommands() {},
		async reloadPlugins() {},
	} as unknown as SlashCommandRuntime;
	return { runtime, output };
}

test("a credential command follows the real text-mode /move", async () => {
	await withDirs(async (oldDir, newDir, agentDir) => {
		const host = await start(oldDir, agentDir);
		try {
			const before = await key(host, "before-move");
			const { runtime, output } = moveRuntime(oldDir);
			expect(await executeAcpBuiltinSlashCommand(`/move ${newDir}`, runtime)).toEqual({ consumed: true });
			const moved = { output, live: process.cwd(), main: getProjectDir() };
			const observed = await key(host, "after-move");
			syncAuthProjectDir(newDir);
			const control = await key(host, "after-sync-control");
			expect({ before, moved, observed, control }).toEqual({
				before: OLD_KEY,
				moved: { output: [`Moved to ${newDir}.`], live: newDir, main: newDir },
				observed: NEW_KEY,
				control: NEW_KEY,
			});
		} finally {
			await host.shutdown();
		}
	});
}, 60_000);

test("a lookup issued in the same tick as /move's setProjectDir reads the new project", async () => {
	await withDirs(async (oldDir, newDir, agentDir) => {
		const host = await start(oldDir, agentDir);
		try {
			const before = await key(host, "before-same-tick");
			let sameTick: Promise<string | undefined> | undefined;
			let cwdAtLookup: string | undefined;
			const { runtime } = moveRuntime(oldDir, () => {
				if (sameTick !== undefined || process.cwd() !== newDir) return;
				cwdAtLookup = process.cwd();
				sameTick = key(host, "same-tick");
			});
			expect(await executeAcpBuiltinSlashCommand(`/move ${newDir}`, runtime)).toEqual({ consumed: true });
			const observed = await (sameTick ?? Promise.resolve("UNKNOWN: /move never read memoryEnabled after its move"));
			syncAuthProjectDir(newDir);
			const control = await key(host, "same-tick-control");
			expect({ before, cwdAtLookup, observed, control }).toEqual({
				before: OLD_KEY,
				cwdAtLookup: newDir,
				observed: NEW_KEY,
				control: NEW_KEY,
			});
		} finally {
			await host.shutdown();
		}
	});
}, 60_000);

test("a move made while the auth thread opens its store reaches its first credential command", async () => {
	await withDirs(async (oldDir, newDir, agentDir) => {
		const pending = start(oldDir, agentDir);
		// As resume does during startup: `setProjectDir` alone, nothing sent by hand.
		setProjectDir(newDir);
		const host = await pending;
		try {
			const live = process.cwd();
			const observed = await key(host, "first-after-start");
			syncAuthProjectDir(newDir);
			const control = await key(host, "start-control");
			expect({ live, observed, control }).toEqual({ live: newDir, observed: NEW_KEY, control: NEW_KEY });
		} finally {
			await host.shutdown();
		}
	});
}, 60_000);

test("a directory sync sent while the auth thread opens its store is applied, not dropped", async () => {
	await withDirs(async (oldDir, newDir, agentDir) => {
		const pending = start(oldDir, agentDir);
		setProjectDir(newDir);
		syncAuthProjectDir(newDir);
		const host = await pending;
		try {
			const live = process.cwd();
			const observed = await key(host, "sync-during-start");
			syncAuthProjectDir(newDir);
			const control = await key(host, "sync-during-start-control");
			expect({ live, observed, control }).toEqual({ live: newDir, observed: NEW_KEY, control: NEW_KEY });
		} finally {
			await host.shutdown();
		}
	});
}, 60_000);
