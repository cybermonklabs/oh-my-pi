/**
 * One process of e2e-credentials-oauth.test.ts: resolves the `openai-codex` login of the auth file `OMP_TEST_AUTH_DB`
 * names through ../oauth.ts, with the token endpoint at the loopback origin given as its first argument, and prints
 * `{ access }` or `{ error }` as JSON. It tells the parent `resolving` over IPC just before it asks for the login.
 *
 * With a second argument other than `refresh`, it stops inside the first write to the auth file, or to a file beside
 * it whose name begins with the auth file's (where a writer that replaces the file whole writes first). `after-truncate`
 * first leaves part of a file at the path it was writing, `before-write` writes nothing; both tell the parent `ready for
 * kill` over IPC and wait to be killed. `pause-in-write` tells the parent `paused`, waits for a `resume` message, and
 * then writes and goes on: a writer that still runs while another wants the file. `hold-lock` asks for no login: it
 * takes the auth file's lock (`tryAcquireFileLock`, as ../oauth.ts takes it), tells the parent `held` (or `busy`), and
 * holds it until it is killed.
 */
import * as fs from "node:fs/promises";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { resolveApiKey } from "../oauth";

const [origin, mode] = Bun.argv.slice(2);
const authFile = Bun.env.OMP_TEST_AUTH_DB;
if (mode === "hold-lock") {
	const held = authFile ? tryAcquireFileLock(authFile) : null;
	// The system frees the lock when the handle is collected: a global keeps it.
	Object.assign(globalThis, { heldAuthFileLock: held });
	process.send?.(held ? "held" : "busy");
	// The IPC listener keeps the process alive until the test kills it.
	process.on("message", () => {});
	await Promise.withResolvers<never>().promise;
}
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
	(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.hostname !== "auth.openai.com" || url.pathname !== "/oauth/token") {
			throw new Error("unexpected OAuth endpoint");
		}
		return originalFetch(`${origin}/oauth/token`, init);
	},
	{ preconnect: originalFetch.preconnect },
);
if (mode !== "refresh") {
	const originalWrite = Bun.write;
	let paused = false;
	Bun.write = (async (target: unknown, ...rest: unknown[]) => {
		const path = typeof target === "string" ? target : undefined;
		if (!authFile || !path || (path !== authFile && !path.startsWith(`${authFile}.`)) || paused) {
			return Reflect.apply(originalWrite, Bun, [target, ...rest]);
		}
		if (mode === "pause-in-write") {
			paused = true;
			const resumed = Promise.withResolvers<void>();
			const listener = (message: unknown): void => {
				if (message === "resume") resumed.resolve();
			};
			process.on("message", listener);
			process.send?.("paused");
			await resumed.promise;
			// The listener would keep the process alive after it has printed its result.
			process.off("message", listener);
			return Reflect.apply(originalWrite, Bun, [target, ...rest]);
		}
		if (mode === "after-truncate") {
			const handle = await fs.open(path, "w");
			await handle.write('{"openai-codex":');
			await handle.close();
		}
		process.send?.("ready for kill");
		// The IPC listener keeps the process alive until the test kills it.
		process.on("message", () => {});
		await Promise.withResolvers<never>().promise;
	}) as typeof Bun.write;
}
try {
	process.send?.("resolving");
	const access = await resolveApiKey("openai-codex");
	process.stdout.write(JSON.stringify({ access }));
} catch (error) {
	process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.name : "unknown" }));
}
