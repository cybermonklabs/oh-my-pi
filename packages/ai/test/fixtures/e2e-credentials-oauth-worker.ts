/**
 * One process of e2e-credentials-oauth.test.ts: resolves the `openai-codex` login of the auth file `OMP_TEST_AUTH_DB`
 * names through ../oauth.ts, with the token endpoint at the loopback origin given as its first argument, and prints
 * `{ access }` or `{ error }` as JSON.
 *
 * With a second argument other than `refresh`, it stops inside the first write to the auth file, or to a file beside
 * it whose name begins with the auth file's (where a writer that replaces the file whole writes first), tells its
 * parent `ready for kill` over IPC and waits to be killed. `after-truncate` first leaves part of a file at the path it
 * was writing; `before-write` writes nothing.
 */
import * as fs from "node:fs/promises";
import { resolveApiKey } from "../oauth";

const [origin, mode] = Bun.argv.slice(2);
const authFile = Bun.env.OMP_TEST_AUTH_DB;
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
	Bun.write = (async (target: unknown, ...rest: unknown[]) => {
		const path = typeof target === "string" ? target : undefined;
		if (!authFile || !path || (path !== authFile && !path.startsWith(`${authFile}.`))) {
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
	const access = await resolveApiKey("openai-codex");
	process.stdout.write(JSON.stringify({ access }));
} catch (error) {
	process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.name : "unknown" }));
}
