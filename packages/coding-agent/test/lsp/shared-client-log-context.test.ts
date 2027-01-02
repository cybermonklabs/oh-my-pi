import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { getOrCreateClient, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { inSession, watchRecordContexts } from "../helpers/session-context-probe";

const fixturePath = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
let dir: TempDir;
const config = { command: process.execPath, args: ["run", fixturePath], fileTypes: [".ts"], rootMarkers: [] };
/** The idle checker's sweep period (`IDLE_CHECK_INTERVAL_MS` in lsp/client.ts). */
const IDLE_CHECK_INTERVAL_MS = 60_000;

beforeEach(() => {
	dir = TempDir.createSync("pi-lsp-log-context-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await shutdownAll();
	await dir.remove();
});

it("writes the records of an LSP client shared across sessions in no session's context", async () => {
	using watch = watchRecordContexts("LSP framing resync");

	const client = await inSession("first", () => getOrCreateClient(config, dir.path(), 5_000));
	await inSession("second", async () => {
		expect(await getOrCreateClient(config, dir.path(), 5_000)).toBe(client);
		await sendRequest(client, "test/junkHeader", {}, undefined, 5_000);
		// Control: the probe sees each context when the caller writes the record itself.
		logger.warn("LSP framing resync probe");
	});

	expect(watch.seen).toEqual([{}, { log: "second", span: "second", owner: "second" }]);
});

it("sweeps the idle LSP clients of every session in no session's context", async () => {
	using watch = watchRecordContexts("LSP idle sweep");
	// The sweep period, shortened; the first sweep writes a record in the context the sweep runs in.
	const realSetInterval = globalThis.setInterval;
	const swept = Promise.withResolvers<void>();
	vi.spyOn(globalThis, "setInterval").mockImplementation(((
		handler: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		if (ms !== IDLE_CHECK_INTERVAL_MS) return realSetInterval(handler, ms, ...args);
		let first = true;
		return realSetInterval(() => {
			if (first) {
				first = false;
				logger.warn("LSP idle sweep");
				swept.resolve();
			}
			handler(...args);
		}, 1);
	}) as typeof globalThis.setInterval);

	await inSession("first", () => getOrCreateClient(config, dir.path(), 5_000));
	await swept.promise;
	// Control: a timer armed in a session runs its callback in that session's context, and the probe sees it.
	await inSession("second", () => {
		const fired = Promise.withResolvers<void>();
		setTimeout(() => {
			logger.warn("LSP idle sweep control");
			fired.resolve();
		}, 1);
		return fired.promise;
	});

	expect(watch.seen).toEqual([{}, { log: "second", span: "second", owner: "second" }]);
});
