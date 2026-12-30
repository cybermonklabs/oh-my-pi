/**
 * One process of e2e-credentials-oauth.test.ts: resolves the `openai-codex` login of the auth file `OMP_TEST_AUTH_DB`
 * names through ../oauth.ts, with the token endpoint at the loopback origin given as its first argument, and prints
 * `{ access }` or `{ error }` as JSON. It tells the parent `resolving` over IPC just before it asks for the login.
 *
 * With a second argument of `before-write`, `after-truncate` or `pause-in-write`, it stops inside the first write to
 * the auth file, or to a file beside it whose name begins with the auth file's (where a writer that replaces the file
 * whole writes first). `after-truncate` first leaves part of a file at the path it was writing, `before-write` writes
 * nothing; both tell the parent `ready for kill` over IPC and wait to be killed. `pause-in-write` tells the parent
 * `paused`, waits for a `resume` message, and then writes and goes on: a writer that still runs while another wants the
 * file. `hold-lock` asks for no login: it takes the auth file's lock (`tryAcquireFileLock`, as ../oauth.ts takes it),
 * tells the parent `held` (or `busy`), and holds it until it is killed.
 *
 * `save-at-swap` and `save-at-swap-stop`: when the helper swaps its new file in over the auth file
 * (../helpers/swap-file.ts), a writer that takes no lock first saves a login of its own over the file (refresh token
 * `lockless-refresh`), after the helper's last read. `save-at-swap-stop` then stops for good at the first step the
 * helper takes once the auth file holds the helper's own login: a file rename, or the swap giving back its answer,
 * whichever comes first, so right after the swap whatever the helper does next. It tells the parent the refresh token
 * the auth file then holds and the names of the files beside it that hold the lockless login, and waits to be killed.
 *
 * `save-at-1177-stop` stands in for the Windows swap's recovery from `ReplaceFileW` error 1177 on any platform: when
 * the helper swaps its new file in over the auth file, the auth file is moved to the name the helper gave for the file
 * it replaces, as `ReplaceFileW` moves it to its backup name before it fails, and the new file keeps its own name. It
 * then tells the parent `ready for kill` and waits to be killed, before the new file would be put in.
 *
 * The other kill points of a save, each told `ready for kill` and then waiting to be killed:
 * - `after-exchange-stop`: once the token endpoint answered, before anything is saved;
 * - `save-before-swap-stop`: once the new file is whole, when the helper asks to swap it in;
 * - `save-after-exchange-stop`: inside the swap, once the exchange of names ran, at the rename that follows it;
 * - `save-at-link-stop`: the swap answers `unsupported` (a filesystem that cannot swap), so the helper hard-links the
 *   auth file aside and renames its new file over it: stopped before that rename.
 */
import { spyOn } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { fileSwap } from "../helpers/swap-file";
import { resolveApiKey } from "../oauth";

const [origin, mode] = Bun.argv.slice(2);
const authFile = Bun.env.OMP_TEST_AUTH_DB;
/** Tell the parent `ready for kill` and wait to be killed: the IPC listener keeps the process alive till then. */
const stopForKill = async (): Promise<never> => {
	process.send?.("ready for kill");
	process.on("message", () => {});
	return await Promise.withResolvers<never>().promise;
};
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
if (mode === "save-at-swap" || mode === "save-at-swap-stop") {
	if (!authFile) throw new Error("OMP_TEST_AUTH_DB is not set");
	const lockless = "lockless-refresh";
	const directory = dirname(authFile);
	/** The refresh token the auth file holds for openai-codex now. */
	const heldRefresh = (): unknown => JSON.parse(readFileSync(authFile, "utf8"))["openai-codex"]?.refresh;
	const before = heldRefresh();
	const realRename = fs.rename.bind(fs);
	const realSwap = fileSwap.swapInto.bind(fileSwap);
	let swapping = false;
	const stopIfSwapped = async (): Promise<void> => {
		if (mode !== "save-at-swap-stop" || !swapping) return;
		const held = heldRefresh();
		if (held === before || held === lockless) return;
		const aside = readdirSync(directory).filter(
			name => name !== basename(authFile) && readFileSync(join(directory, name), "utf8").includes(lockless),
		);
		process.send?.({ held, lockless: aside });
		// The IPC listener keeps the process alive until the test kills it.
		process.on("message", () => {});
		await Promise.withResolvers<never>().promise;
	};
	spyOn(fs, "rename").mockImplementation(async (from, to) => {
		await stopIfSwapped();
		return realRename(from, to);
	});
	spyOn(fileSwap, "swapInto").mockImplementation(async (replacement, target, old) => {
		if (target !== authFile) return realSwap(replacement, target, old);
		const saved = JSON.parse(readFileSync(authFile, "utf8"));
		saved["openai-codex"] = {
			type: "oauth",
			access: "lockless-access",
			refresh: lockless,
			expires: Date.now() + 600_000,
		};
		await Bun.write(`${authFile}.lockless`, JSON.stringify(saved));
		await realRename(`${authFile}.lockless`, authFile);
		swapping = true;
		const outcome = await realSwap(replacement, target, old);
		await stopIfSwapped();
		swapping = false;
		return outcome;
	});
}
if (mode === "save-at-1177-stop") {
	const realSwap = fileSwap.swapInto.bind(fileSwap);
	spyOn(fileSwap, "swapInto").mockImplementation(async (replacement, target, old) => {
		if (target !== authFile) return realSwap(replacement, target, old);
		await fs.rename(target, old);
		return await stopForKill();
	});
}
if (mode === "save-before-swap-stop") {
	const realSwap = fileSwap.swapInto.bind(fileSwap);
	spyOn(fileSwap, "swapInto").mockImplementation(async (replacement, target, old) => {
		if (target !== authFile) return realSwap(replacement, target, old);
		return await stopForKill();
	});
}
if (mode === "save-after-exchange-stop") {
	const realRename = fs.rename.bind(fs);
	spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (String(from).endsWith(".tmp") && String(to).endsWith(".old")) return await stopForKill();
		return realRename(from, to);
	});
}
if (mode === "save-at-link-stop") {
	const realSwap = fileSwap.swapInto.bind(fileSwap);
	const realRename = fs.rename.bind(fs);
	spyOn(fileSwap, "swapInto").mockImplementation(async (replacement, target, old) => {
		if (target !== authFile) return realSwap(replacement, target, old);
		return "unsupported";
	});
	spyOn(fs, "rename").mockImplementation(async (from, to) => {
		if (String(to) === authFile && String(from).endsWith(".tmp")) return await stopForKill();
		return realRename(from, to);
	});
}
if (mode === "after-exchange-stop") {
	const exchange = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const answer = await exchange(input, init);
			await answer.clone().text();
			return await stopForKill();
		},
		{ preconnect: exchange.preconnect },
	);
}
if (mode === "before-write" || mode === "after-truncate" || mode === "pause-in-write") {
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
