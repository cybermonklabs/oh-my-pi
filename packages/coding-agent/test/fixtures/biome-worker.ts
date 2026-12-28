import { type MessagePort, parentPort } from "node:worker_threads";
import { runLinterRequest } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import type { BiomeRunState, LinterCliLimits } from "../../src/lsp/clients/biome-process";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { biomeThreadService } from "../../src/thread/services/biome";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface BiomeWorkerProbe {
	/** Lint `filePath` with a worker-side `BiomeClient` that runs `command` in `cwd` under `limits`. */
	lint(command: string, cwd: string, filePath: string, limits?: LinterCliLimits): Promise<Diagnostic[]>;
	/**
	 * Format `content` as `filePath` with a worker-side `BiomeClient` that runs `command` in `cwd` under `limits`, with
	 * the server's arguments `args`.
	 */
	format(
		command: string,
		cwd: string,
		filePath: string,
		content: string,
		limits?: LinterCliLimits,
		args?: string[],
	): Promise<string>;
	/** As {@link format}, with whether Biome wrote the file itself (`BiomeClient.formatOutcome`). */
	formatOutcome(
		command: string,
		cwd: string,
		filePath: string,
		content: string,
		args?: string[],
	): Promise<{ content: string; written: boolean }>;
	/**
	 * Lint `filePath` with the adapter the worker's cache leases for a Biome server running `command`, under `signal`,
	 * which main aborts. Resolves to the lint's failure message, or `"completed"`.
	 */
	leasedLint(command: string, cwd: string, filePath: string, signal: AbortSignal): Promise<string>;
	/** As {@link leasedLint}, for a format of `content` as `filePath`. */
	leasedFormat(command: string, cwd: string, filePath: string, content: string, signal: AbortSignal): Promise<string>;
	/** The native runs the adapter of the last {@link leasedLint} or {@link leasedFormat} lists. */
	leasedRuns(): { pid: number; state: BiomeRunState }[];
	/** Fill the worker's adapter cache past its capacity, which retires every adapter cached before. */
	retireCachedAdapters(cwd: string): Promise<void>;
	/** How many worker-side Biome adapters have been disposed. */
	disposals(): number;
	/**
	 * Dispose of the adapter of the last {@link leasedLint} or {@link leasedFormat}, and say how long that took and
	 * which native runs the adapter listed when it returned.
	 */
	disposeLeased(): Promise<{ ms: number; runs: { pid: number; state: BiomeRunState }[] }>;
	/** Set, or with `undefined` unset, `name` in this worker's environment. */
	setEnv(name: string, value: string | undefined): void;
}

function isTestGlobals(value: unknown): value is { ready(probe: BiomeWorkerProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

let disposals = 0;
const dispose = BiomeClient.prototype.dispose;
BiomeClient.prototype.dispose = function (this: BiomeClient) {
	disposals++;
	return dispose.call(this);
};
let leased: BiomeClient | undefined;

/** Run `request` on the adapter the worker's cache leases for a Biome server running `command`. */
function leasedRequest(
	command: string,
	cwd: string,
	filePath: string,
	signal: AbortSignal,
	request: (client: LinterClient, signal?: AbortSignal) => Promise<unknown>,
): Promise<string> {
	const server: ServerConfig = { command, fileTypes: [".ts"], rootMarkers: [], createClient: BiomeClient.create };
	return runLinterRequest(
		"biome",
		server,
		cwd,
		filePath,
		(client, requestSignal) => {
			leased = client as BiomeClient;
			return request(client, requestSignal);
		},
		signal,
	).then(
		() => "completed",
		error => (error instanceof Error ? error.message : String(error)),
	);
}

const probe: BiomeWorkerProbe = {
	lint: (command, cwd, filePath, limits) => new BiomeClient({ command }, cwd, limits).lint(filePath),
	format: (command, cwd, filePath, content, limits, args) =>
		new BiomeClient({ command, args }, cwd, limits).format(filePath, content),
	formatOutcome: (command, cwd, filePath, content, args) =>
		new BiomeClient({ command, args }, cwd).formatOutcome(filePath, content),
	leasedLint: (command, cwd, filePath, signal) =>
		leasedRequest(command, cwd, filePath, signal, (client, requestSignal) => client.lint(filePath, requestSignal)),
	leasedFormat: (command, cwd, filePath, content, signal) =>
		leasedRequest(command, cwd, filePath, signal, (client, requestSignal) =>
			client.format(filePath, content, requestSignal),
		),
	leasedRuns: () => leased?.nativeRuns() ?? [],
	retireCachedAdapters: async cwd => {
		const pressure: ServerConfig = {
			command: "pressure-linter",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: (): LinterClient => ({ lint: async () => [], format: async (_file, content) => content }),
		};
		for (let index = 0; index < 128; index++) {
			await runLinterRequest(`pressure-${index}`, pressure, cwd, "other.ts", client => client.lint("other.ts"));
		}
	},
	disposals: () => disposals,
	disposeLeased: async () => {
		const started = performance.now();
		await leased?.dispose();
		return { ms: performance.now() - started, runs: leased?.nativeRuns() ?? [] };
	},
	setEnv: (name, value) => {
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	},
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "biome-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await biomeThreadService.boot?.(globals[biomeThreadService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("biome fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
