/**
 * The auth thread's paths (`session/auth-thread-host.ts`, `session/auth-thread-entry.ts`): the thread opens the
 * credential store main named, and it never moves main's working directory.
 *
 * Main names its agent dir and project dir when it starts the thread, and the thread opens its store only once it has
 * booted. Main can move in between (`setProjectDir` on resume), so the row starts the thread with an agent dir
 * relative to main's working directory and moves main before the thread has booted. The thread must still read the
 * stored credential, and main must still be where it moved to: a thread that resolved the relative path itself opens
 * an empty store under main's new directory, and one that sets its project directory with `process.chdir` moves the
 * whole process back (a worker's `process.chdir` is the process's).
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { AuthThreadHost } from "@oh-my-pi/pi-coding-agent/session/auth-thread-host";
import { getAgentDbPath, TempDir } from "@oh-my-pi/pi-utils";

test("the auth thread reads the store main named, and leaves main where main moved", async () => {
	const startCwd = process.cwd();
	await using base = await TempDir.create("@auth-thread-paths-");
	const agentDir = path.join(base.path(), "agent");
	const moved = path.join(base.path(), "moved");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(moved, { recursive: true });
	const seedStore = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));
	const seed = new AuthStorage(seedStore, { configValueResolver: resolveConfigValue });
	await seed.credentials.set("paths-stored", [{ type: "api_key", key: "paths-key" }]);
	// The control: the stored credential is there to read (the seed's own store reads it back).
	const seeded = seed.credentials.has("paths-stored");
	seed.close();
	seedStore.close();
	process.chdir(base.path());
	let thread: AuthThreadHost | undefined;
	try {
		// `start` posts the thread its options before it awaits anything; the thread boots and opens its store later.
		const started = AuthThreadHost.start({ agentDir: "agent", env: { ...process.env }, projectDir: base.path() });
		process.chdir(moved);
		thread = await started;
		expect({
			seeded,
			stored: thread.main.credentials.has("paths-stored"),
			cwd: fs.realpathSync(process.cwd()),
		}).toEqual({ seeded: true, stored: true, cwd: fs.realpathSync(moved) });
	} finally {
		await thread?.shutdown();
		process.chdir(startCwd);
	}
}, 60_000);
