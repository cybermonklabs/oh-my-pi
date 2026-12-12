import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import { type FileDiagnosticsResult, FileFormatResult } from "@oh-my-pi/pi-tui/tools/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { formatContent, INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import type { Diagnostic, LinterClient, LspClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { EquivalentUriMap, fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/utils";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";
import { DeferredDiagnostics } from "@oh-my-pi/pi-coding-agent/lsp/deferred-diagnostics";
import { formatOutputNotice } from "@oh-my-pi/pi-tui/tools/output-meta";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp/tool";
import { nextBiomeRequest, scheduleBiomeScan } from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-scheduler";
import { clearLinterClientCache } from "@oh-my-pi/pi-coding-agent/lsp/clients";
import { BiomeClient } from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-client";
import * as biomeProcess from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-process";
import { LspSession } from "@oh-my-pi/pi-coding-agent/lsp/session";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

const TEST_SERVER: ServerConfig = {
	command: "test-lsp",
	fileTypes: ["ts"],
	rootMarkers: [],
};

function createFormatter(format: (filePath: string, content: string) => Promise<string>): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes: ["ts"],
		rootMarkers: [],
		createClient: () =>
			({
				format,
				lint: async () => [],
			}) satisfies LinterClient,
	};
}

function createDiagnostic(message: string): Diagnostic {
	return {
		message,
		severity: 1,
		range: {
			start: { line: 0, character: 0 },
			end: { line: 0, character: 1 },
		},
	};
}

function createClient(cwd: string, config: ServerConfig): LspClient {
	return {
		name: "test-lsp",
		cwd,
		config,
		proc: {} as ptree.ChildProcess<"pipe">,
		requestId: 0,
		diagnostics: new EquivalentUriMap(),
		publishedDiagnostics: new Map(),
		pulledDiagnostics: new Map(),
		diagnosticsVersion: 0,
		openFiles: new Map(),
		pendingRequests: new Map(),
		isReading: false,
		status: "ready",
		lastActivity: Date.now(),
		startedAt: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Set(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

function publishDiagnostics(client: LspClient, uri: string, diagnostics: Diagnostic[], version: number | null): void {
	client.diagnostics.set(uri, { diagnostics, version });
	client.diagnosticsVersion += 1;
}

/**
 * Deterministic virtual clock that drives the production diagnostics poll/settle
 * loop and the inline-vs-deferred race without any real wall-clock waiting.
 *
 * The writethrough's only time sources are `Bun.sleep` (100ms poll interval,
 * 500ms inline budget) and `Date.now()` (poll-loop deadline + settle window).
 * {@link installVirtualTime} routes both through this clock: each `Bun.sleep(ms)`
 * advances virtual time by `ms` (firing any publish callbacks that come due) and
 * resolves on the microtask queue, so the loop spins to completion instantly and
 * `Date.now()` math stays consistent with the same advancing time. Server
 * publishes are scheduled on the clock via {@link VirtualClock.in}, so the loop's
 * own advancing drives exactly when fresh/stale diagnostics become visible.
 */
class VirtualClock {
	now: number;
	private seq = 0;
	private events: Array<{ at: number; seq: number; fn: () => void }> = [];
	constructor(base: number) {
		this.now = base;
	}
	/** Schedule `fn` to fire `delay` ms from the current virtual time. */
	in(delay: number, fn: () => void): void {
		this.events.push({ at: this.now + delay, seq: this.seq++, fn });
	}
	/** Advance virtual time by `ms`, firing every due callback in scheduled order. */
	advance(ms: number): void {
		const target = this.now + ms;
		this.events.sort((a, b) => a.at - b.at || a.seq - b.seq);
		while (this.events.length > 0 && this.events[0]!.at <= target) {
			const ev = this.events.shift()!;
			this.now = Math.max(this.now, ev.at);
			ev.fn();
		}
		this.now = target;
	}
}

/**
 * Replace real time with `clock` for the duration of a test. Restored by
 * `vi.restoreAllMocks()` in afterEach, keeping the file full-suite-safe.
 */
function installVirtualTime(clock: VirtualClock): void {
	vi.spyOn(Date, "now").mockImplementation(() => clock.now);
	vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
		clock.advance(ms);
		return Promise.resolve();
	}) as typeof Bun.sleep);
}

/** A tool session that counts mutations per path, as the SDK does, and collects queued late diagnostics. */
function versionedSession(cwd: string, queued: DeferredDiagnosticsEntry[]): ToolSession {
	const versions = new Map<string, number>();
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		queueDeferredDiagnostics: entry => queued.push(entry),
		bumpFileMutationVersion: file => {
			const version = (versions.get(file) ?? 0) + 1;
			versions.set(file, version);
			return version;
		},
		getFileMutationVersion: file => versions.get(file) ?? 0,
	};
}

describe("LSP diagnostics freshness", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-freshness-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	it("announces watched-file creates even when no server owns the file type", async () => {
		const filePath = path.join(tempDir.path(), "probe.module.scss");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		const notify = vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: false,
		});
		const result = await writethrough(filePath, ".section {}\n");

		expect(result.finalContent).toBe(".section {}\n");
		expect(await Bun.file(filePath).text()).toBe(".section {}\n");
		expect(notify).toHaveBeenCalledWith(
			tempDir.path(),
			[{ filePath, type: lspClient.FileChangeType.Created }],
			undefined,
		);
	});

	it("does not start an LSP server just to notify existing clients when write-time features are disabled", async () => {
		const filePath = path.join(tempDir.path(), "plain.ts");
		const loadConfig = vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		const getServers = vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		const getOrCreate = vi
			.spyOn(lspClient, "getOrCreateClient")
			.mockRejectedValue(new Error("disabled write-time LSP features must not start a server"));
		const notify = vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: false,
		});
		const result = await writethrough(filePath, "export const value = 1;\n");

		expect(result.finalContent).toBe("export const value = 1;\n");
		expect(await Bun.file(filePath).text()).toBe("export const value = 1;\n");
		expect(notify).toHaveBeenCalledWith(
			tempDir.path(),
			[{ filePath, type: lspClient.FileChangeType.Created }],
			undefined,
		);
		expect(loadConfig).not.toHaveBeenCalled();
		expect(getServers).not.toHaveBeenCalled();
		expect(getOrCreate).not.toHaveBeenCalled();
	});

	it("does not cold-start an LSP server for custom formatting when diagnostics are disabled", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const formatter = createFormatter(async () => "export const value = 1;\n");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["test-lsp", TEST_SERVER],
			["formatter", formatter],
		]);
		const getOrCreate = vi
			.spyOn(lspClient, "getOrCreateClient")
			.mockRejectedValue(new Error("format-only writes must not cold-start an LSP server"));
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(undefined);
		const sync = vi.spyOn(lspClient, "syncContent").mockResolvedValue();
		const notifySaved = vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: false,
		});
		const result = await writethrough(filePath, "export const value=1\n");

		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(await Bun.file(filePath).text()).toBe("export const value = 1;\n");
		expect(getOrCreate).not.toHaveBeenCalled();
		expect(sync).not.toHaveBeenCalled();
		expect(notifySaved).not.toHaveBeenCalled();
	});
	it("reports a rejected custom formatter instead of unchanged formatting", async () => {
		const filePath = path.join(tempDir.path(), "format-failure.ts");
		const formatter = createFormatter(async () => {
			throw new Error("formatter crashed");
		});
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["broken-formatter", formatter]]);
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: false,
		});
		const content = "export const value=1\n";
		const result = await writethrough(filePath, content);

		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FAILED);
		expect(await Bun.file(filePath).text()).toBe(content);
	});

	it("keeps an earlier formatter failure when a later server is unsupported", async () => {
		const failedClient = createClient(tempDir.path(), { ...TEST_SERVER, command: "capable" });
		failedClient.serverCapabilities = { documentFormattingProvider: true };
		const unsupportedClient = createClient(tempDir.path(), { ...TEST_SERVER, command: "unsupported" });
		unsupportedClient.serverCapabilities = {};
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async config =>
			config.command === "capable" ? failedClient : unsupportedClient,
		);
		const sendRequest = vi.spyOn(lspClient, "sendRequest").mockRejectedValue(new Error("formatter crashed"));
		const content = "export const value=1\n";
		const failed = await formatContent(path.join(tempDir.path(), "failed.ts"), content, tempDir.path(), [
			["capable", failedClient.config],
			["unsupported", unsupportedClient.config],
		]);
		const unsupported = await formatContent(path.join(tempDir.path(), "unsupported.ts"), content, tempDir.path(), [
			["unsupported", unsupportedClient.config],
		]);

		expect(failed).toEqual({ content, failed: true, unsupported: false });
		expect(unsupported).toEqual({ content, failed: false, unsupported: true });
		expect(sendRequest).toHaveBeenCalledTimes(1);
	});

	it("prefers a dedicated isLinter formatter over a co-located type-checker for formatting", async () => {
		// Regression for #12774: a type-checker (tsserver) and a formatter-only
		// server (efm-langserver → prettier) both claim `.ts` and both advertise
		// documentFormattingProvider. getServersForFile hands formatContent the
		// type-checker-first order; the formatter must still win so prettier output
		// (single quotes, no semicolon) replaces tsserver's reindent-only output.
		const filePath = path.join(tempDir.path(), "app.ts");
		const tsserverConfig: ServerConfig = {
			command: "typescript-language-server",
			fileTypes: ["ts"],
			rootMarkers: [],
		};
		const formatterConfig: ServerConfig = {
			command: "efm-prettier",
			fileTypes: ["ts"],
			rootMarkers: [],
			isLinter: true,
		};
		const tsserver = createClient(tempDir.path(), tsserverConfig);
		tsserver.serverCapabilities = { documentFormattingProvider: true };
		const formatter = createClient(tempDir.path(), formatterConfig);
		formatter.serverCapabilities = { documentFormattingProvider: true };
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async config =>
			config.command === "efm-prettier" ? formatter : tsserver,
		);
		const sendRequest = vi.spyOn(lspClient, "sendRequest").mockImplementation((async (client: LspClient) => {
			const newText = client.config.command === "efm-prettier" ? "const a = 'x'\n" : 'const a = "x";\n';
			return [{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText }];
		}) as typeof lspClient.sendRequest);

		const result = await formatContent(filePath, 'const a = "x";\n', tempDir.path(), [
			["typescript-language-server", tsserverConfig],
			["efm-prettier", formatterConfig],
		]);

		expect(result).toEqual({ content: "const a = 'x'\n", failed: false, unsupported: false });
		// Only the winning formatter is queried; the type-checker is never asked to format.
		expect(sendRequest).toHaveBeenCalledTimes(1);
		expect(sendRequest.mock.calls[0]?.[0]).toBe(formatter);
	});

	it("keeps an already-running LSP client synchronized after custom formatting", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const client = createClient(tempDir.path(), TEST_SERVER);
		const formatter = createFormatter(async () => "export const value = 1;\n");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["test-lsp", TEST_SERVER],
			["formatter", formatter],
		]);
		const getOrCreate = vi.spyOn(lspClient, "getOrCreateClient");
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		const sync = vi.spyOn(lspClient, "syncContent").mockResolvedValue();
		const notifySaved = vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: false,
		});
		await writethrough(filePath, "export const value=1\n");

		expect(getOrCreate).not.toHaveBeenCalled();
		expect(sync).toHaveBeenCalledWith(client, filePath, "export const value = 1;\n", expect.any(AbortSignal));
		expect(notifySaved).toHaveBeenCalledWith(client, filePath, expect.any(AbortSignal));
	});

	it("waits for an already-starting LSP client without cold-starting another one", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const client = createClient(tempDir.path(), TEST_SERVER);
		const pendingClient = Promise.withResolvers<LspClient | undefined>();
		const formatter = createFormatter(async () => "export const value = 1;\n");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["test-lsp", TEST_SERVER],
			["formatter", formatter],
		]);
		const getOrCreate = vi.spyOn(lspClient, "getOrCreateClient");
		const getActiveOrPending = vi
			.spyOn(lspClient, "getActiveOrPendingClient")
			.mockImplementation(async () => pendingClient.promise);
		const sync = vi.spyOn(lspClient, "syncContent").mockResolvedValue();
		const notifySaved = vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: false,
		});
		const resultPromise = writethrough(filePath, "export const value=1\n");
		await Bun.sleep(0);
		expect(sync).not.toHaveBeenCalled();
		pendingClient.resolve(client);
		await resultPromise;

		expect(getOrCreate).not.toHaveBeenCalled();
		expect(getActiveOrPending).toHaveBeenNthCalledWith(1, TEST_SERVER, tempDir.path(), expect.any(AbortSignal));
		expect(getActiveOrPending).toHaveBeenNthCalledWith(2, TEST_SERVER, tempDir.path(), expect.any(AbortSignal));
		expect(sync).toHaveBeenCalledWith(client, filePath, "export const value = 1;\n", expect.any(AbortSignal));
		expect(notifySaved).toHaveBeenCalledWith(client, filePath, expect.any(AbortSignal));
	});

	it("starts cold diagnostic initialization before custom formatting completes", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		const init = Promise.withResolvers<LspClient>();
		let initStarted = false;
		const formatter = createFormatter(async () => {
			expect(initStarted).toBe(true);
			init.resolve(client);
			return "export const value = 1;\n";
		});
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["test-lsp", TEST_SERVER],
			["formatter", formatter],
		]);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(() => {
			initStarted = true;
			return init.promise;
		});
		vi.spyOn(lspClient, "syncContent").mockImplementation(async mockClient => {
			mockClient.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			publishDiagnostics(mockClient, uri, [], 1);
		});
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value=1\n");

		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(result?.diagnostics?.messages).toEqual([]);
		expect(await Bun.file(filePath).text()).toBe("export const value = 1;\n");
	});

	it("does not report a formatted write as clean when its diagnostics server never answered", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.serverCapabilities = { documentFormattingProvider: true };
		installVirtualTime(new VirtualClock(Date.now()));
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue([
			{
				range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
				newText: "export const value = 1;\n",
			},
		]);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async mockClient => {
			mockClient.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		// The server formats the file but never publishes diagnostics for it.
		vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value=1\n");

		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(result?.diagnostics?.summary).not.toBe("OK");
	});

	it("formats with the LSP server when the only custom formatter is an unresolved, target-discovered Biome", async () => {
		const filePath = path.join(tempDir.path(), "formatted.ts");
		const uri = fileToUri(filePath);
		await Bun.write(path.join(tempDir.path(), "biome.json"), "{}\n");
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.serverCapabilities = { documentFormattingProvider: true };
		// The definition `getServersForFile` adds for an ancestor biome.json: no resolved executable.
		const biome: ServerConfig = {
			command: "omp-test-unresolvable-biome",
			fileTypes: [".ts"],
			rootMarkers: ["biome.json"],
			createClient: BiomeClient.create,
		};
		installVirtualTime(new VirtualClock(Date.now()));
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["test-lsp", TEST_SERVER],
			["biome", biome],
		]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue([
			{
				range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
				newText: "export const value = 1;\n",
			},
		]);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async mockClient => {
			mockClient.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			publishDiagnostics(mockClient, uri, [], 1);
		});
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: true,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value=1\n");

		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(await Bun.file(filePath).text()).toBe("export const value = 1;\n");
		expect(result?.diagnostics?.incomplete).toEqual([
			{ server: "biome", reason: expect.stringContaining("Biome executable not found") },
		]);
		expect(result?.diagnostics?.summary).toContain("diagnostics incomplete: biome");
	});

	it("announces batched sibling writes before syncing the diagnostic target", async () => {
		const stylesPath = path.join(tempDir.path(), "probe.module.scss");
		const tsPath = path.join(tempDir.path(), "probe.tsx");
		const tsUri = fileToUri(tsPath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		const events: string[] = [];
		const notifySignals: Array<AbortSignal | undefined> = [];

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation((_config, filePath) =>
			filePath.endsWith(".module.scss") ? [] : [["test-lsp", TEST_SERVER]],
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockImplementation(async (_cwd, changes, notifySignal) => {
			notifySignals.push(notifySignal);
			for (const change of changes) {
				events.push(`watched:${path.basename(change.filePath)}:${change.type}`);
			}
		});
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			events.push(`sync:${path.basename(syncedFilePath)}`);
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			publishDiagnostics(mockClient, tsUri, [], mockClient.openFiles.get(tsUri)?.version ?? null);
		});

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		await writethrough(stylesPath, ".section {}\n", undefined, undefined, { id: "batch", flush: false });
		const result = await writethrough(tsPath, 'import styles from "./probe.module.scss";\n', undefined, undefined, {
			id: "batch",
			flush: true,
		});

		expect(result.diagnostics?.summary).toBe("no issues");
		expect(events[0]).toBe(`watched:probe.module.scss:${lspClient.FileChangeType.Created}`);
		expect(notifySignals.some(signal => signal instanceof AbortSignal)).toBe(true);
		expect(events).toContain("sync:probe.tsx");
	});

	it("suppresses stale write diagnostics until the matching document version arrives", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.diagnostics.delete(syncedUri);
			const openFile = mockClient.openFiles.get(syncedUri);
			if (openFile) {
				openFile.version += 1;
			} else {
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
			}
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, savedFilePath) => {
			const savedUri = fileToUri(savedFilePath);
			clock.in(10, () => {
				publishDiagnostics(mockClient, savedUri, [createDiagnostic("stale error")], null);
			});
			clock.in(150, () => {
				publishDiagnostics(mockClient, savedUri, [], mockClient.openFiles.get(savedUri)?.version ?? null);
			});
		});

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value = 2;\n");

		expect(result).toBeDefined();
		expect(result?.diagnostics?.messages).toEqual([]);
		expect(result?.diagnostics?.summary).toBe("OK");
		expect(result?.diagnostics?.errored).toBe(false);
		expect(await Bun.file(filePath).text()).toBe("export const value = 2;\n");
	});

	it("settles on the latest unversioned publish when the server never echoes a version", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.diagnostics.delete(syncedUri);
			const openFile = mockClient.openFiles.get(syncedUri);
			if (openFile) {
				openFile.version += 1;
			} else {
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
			}
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, savedFilePath) => {
			const savedUri = fileToUri(savedFilePath);
			clock.in(10, () => {
				publishDiagnostics(mockClient, savedUri, [createDiagnostic("stale error")], null);
			});
			clock.in(150, () => {
				publishDiagnostics(mockClient, savedUri, [createDiagnostic("real error")], null);
			});
		});

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value: number = 'x';\n");

		expect(result).toBeDefined();
		expect(result?.diagnostics?.errored).toBe(true);
		expect(result?.diagnostics?.messages?.some(m => m.includes("real error"))).toBe(true);
		expect(result?.diagnostics?.messages?.some(m => m.includes("stale error"))).toBe(false);
	});

	it("defers an empty unversioned cold-server publish until analysis finishes", async () => {
		const filePath = path.join(tempDir.path(), "cold.ts");
		const uri = fileToUri(filePath);
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);
		// Let diagnostic polls advance the clock; a racing 500ms timeout must not
		// skip past the 250ms settle window before the poll loop observes it.
		vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
			if (ms === INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS) {
				const timeout = Promise.withResolvers<void>();
				clock.in(ms, timeout.resolve);
				return timeout.promise;
			}
			clock.advance(ms);
			return Promise.resolve();
		}) as typeof Bun.sleep);
		const client = createClient(tempDir.path(), TEST_SERVER);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async mockClient => {
			mockClient.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			clock.in(10, () => {
				publishDiagnostics(mockClient, uri, [], null);
			});
			clock.in(700, () => {
				publishDiagnostics(mockClient, uri, [createDiagnostic("completed analysis error")], null);
			});
		});

		const late = Promise.withResolvers<FileDiagnosticsResult>();
		const handle = {
			onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => late.resolve(diagnostics),
			signal: new AbortController().signal,
			finalize: () => {},
		};
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: false, enableDiagnostics: true });
		const inline = await writethrough(
			filePath,
			"export const value: number = 'x';\n",
			undefined,
			undefined,
			undefined,
			() => handle,
		);

		expect(inline.diagnostics).toBeUndefined();
		const lateResult = await late.promise;
		expect(lateResult.errored).toBe(true);
		expect(lateResult.messages.some(message => message.includes("completed analysis error"))).toBe(true);
	});

	it("matches published diagnostics when the server renormalizes the document URI", async () => {
		const filePath = path.join(tempDir.path(), "renormalized.ts");
		const uri = fileToUri(filePath);
		const serverUri = uri.replace("/renormalized.ts", "/%72enormalized.ts");
		const client = createClient(tempDir.path(), TEST_SERVER);
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			clock.in(10, () => {
				publishDiagnostics(mockClient, serverUri, [createDiagnostic("renormalized URI error")], 1);
			});
		});

		const writethrough = createLspWritethrough(tempDir.path(), {
			enableFormat: false,
			enableDiagnostics: true,
		});
		const result = await writethrough(filePath, "export const value = missing;\n");

		expect(result?.diagnostics?.errored).toBe(true);
		expect(result?.diagnostics?.messages?.some(message => message.includes("renormalized URI error"))).toBe(true);
	});

	it("matches Windows drive-letter case and percent-encoding differences", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platformDescriptor) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		try {
			const diagnostics = new EquivalentUriMap<string>();
			diagnostics.set("file:///c%3A/Users/serge/doc.md", "published");

			expect(diagnostics.get("file:///C:/Users/serge/doc.md")).toBe("published");
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	it("returns completed pull diagnostics inside the inline write window", async () => {
		const filePath = path.join(tempDir.path(), "pull-only.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		client.serverCapabilities = { diagnosticProvider: true };

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.diagnostics.delete(syncedUri);
			const openFile = mockClient.openFiles.get(syncedUri);
			if (openFile) {
				openFile.version += 1;
			} else {
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
			}
		});
		vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue({
			kind: "full",
			items: [createDiagnostic("pull error")],
		});
		const onDeferredDiagnostics = vi.fn();
		const deferredController = new AbortController();
		const handle = {
			onDeferredDiagnostics,
			signal: deferredController.signal,
			finalize: () => {},
		};

		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: false, enableDiagnostics: true });
		const inline = await writethrough(
			filePath,
			"export const value: number = 'x';\n",
			undefined,
			undefined,
			undefined,
			() => handle,
		);
		deferredController.abort();

		expect(inline?.diagnostics?.errored).toBe(true);
		expect(inline?.diagnostics?.messages?.some(message => message.includes("pull error"))).toBe(true);
		expect(onDeferredDiagnostics).not.toHaveBeenCalled();
	});

	it("returns promptly and delivers diagnostics via the deferred channel when the server is slow", async () => {
		const filePath = path.join(tempDir.path(), "example.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.diagnostics.delete(syncedUri);
			const openFile = mockClient.openFiles.get(syncedUri);
			if (openFile) {
				openFile.version += 1;
			} else {
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
			}
		});
		// Publish far past the 500ms inline budget (INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS)
		// so the writethrough deterministically defers; virtual time keeps it instant.
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, savedFilePath) => {
			const savedUri = fileToUri(savedFilePath);
			clock.in(2000, () => {
				publishDiagnostics(mockClient, savedUri, [createDiagnostic("deferred error")], null);
			});
		});

		const late = Promise.withResolvers<FileDiagnosticsResult>();
		const handle = {
			onDeferredDiagnostics: (d: FileDiagnosticsResult) => late.resolve(d),
			signal: new AbortController().signal,
			finalize: () => {},
		};

		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: false, enableDiagnostics: true });
		const inline = await writethrough(
			filePath,
			"export const value: number = 'x';\n",
			undefined,
			undefined,
			undefined,
			() => handle,
		);

		// The result carries the committed bytes while diagnostics may arrive later.
		expect(inline.finalContent).toBe("export const value: number = 'x';\n");

		// ...and the diagnostics arrive afterwards via the deferred channel.
		const lateResult = await late.promise;
		expect(lateResult.errored).toBe(true);
		expect(lateResult.messages.some(m => m.includes("deferred error"))).toBe(true);

		// The edit still landed on disk regardless of diagnostics timing.
		expect(await Bun.file(filePath).text()).toBe("export const value: number = 'x';\n");
	});

	it("returns the write tool result before slow diagnostics and queues them for the agent", async () => {
		const filePath = path.join(tempDir.path(), "write-tool.ts");
		const uri = fileToUri(filePath);
		const client = createClient(tempDir.path(), TEST_SERVER);
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			const syncedUri = fileToUri(syncedFilePath);
			mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			clock.in(2000, () => {
				publishDiagnostics(mockClient, uri, [createDiagnostic("write tool deferred error")], null);
			});
		});

		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const mutationVersions = new Map<string, number>();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": false,
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsDeduplicate": true,
			}),
			enableLsp: true,
			queueDeferredDiagnostics: entry => queued.resolve(entry),
			bumpFileMutationVersion: target => {
				const version = (mutationVersions.get(target) ?? 0) + 1;
				mutationVersions.set(target, version);
				return version;
			},
			getFileMutationVersion: target => mutationVersions.get(target) ?? 0,
		};

		const result = await new WriteTool(session).execute("write-deferred", {
			path: filePath,
			content: "export const value: number = 'x';\n",
		});

		expect(result.details?.diagnostics).toBeUndefined();
		const late = await queued.promise;
		expect(late.isStale()).toBe(false);
		expect(late.errored).toBe(true);
		expect(late.messages.some(message => message.includes("write tool deferred error"))).toBe(true);
		expect(await Bun.file(filePath).text()).toBe("export const value: number = 'x';\n");
	});

	it("queues fresh late diagnostics for a slow server after an edit", async () => {
		const filePath = path.join(tempDir.path(), "edit-tool.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, "export const value = 1;\n");
		const client = createClient(tempDir.path(), TEST_SERVER);
		const clock = new VirtualClock(Date.now());
		installVirtualTime(clock);

		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
			mockClient.openFiles.set(fileToUri(syncedFilePath), {
				version: 1,
				languageId: "typescript",
				lastUsedAt: Date.now(),
			});
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			clock.in(2000, () => {
				publishDiagnostics(mockClient, uri, [createDiagnostic("edit tool deferred error")], null);
			});
		});

		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const mutationVersions = new Map<string, number>();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": false,
				"lsp.diagnosticsOnEdit": true,
				"lsp.diagnosticsDeduplicate": true,
			}),
			enableLsp: true,
			queueDeferredDiagnostics: entry => queued.resolve(entry),
			bumpFileMutationVersion: target => {
				const version = (mutationVersions.get(target) ?? 0) + 1;
				mutationVersions.set(target, version);
				return version;
			},
			getFileMutationVersion: target => mutationVersions.get(target) ?? 0,
		};

		const result = await new EditTool(session, "replace").execute("edit-deferred", {
			path: filePath,
			old_string: "export const value = 1;",
			new_string: "export const value: number = 'x';",
		});

		expect(result.isError).not.toBe(true);
		const late = await queued.promise;
		expect(late.isStale()).toBe(false);
		expect(late.messages.some(message => message.includes("edit tool deferred error"))).toBe(true);
	});

	it("suppresses TypeScript project diagnostics for orphan files but keeps syntax errors", async () => {
		// Use a marker that cannot exist above the OS temp dir: real markers like package.json are
		// common in home directories (e.g. C:\Users\<name>\package.json), which would make the
		// "orphan" file look like it belongs to a project.
		const server: ServerConfig = {
			...TEST_SERVER,
			rootMarkers: ["omp-lsp-orphan-test-root.marker"],
		};
		const orphanDir = TempDir.createSync("@omp-lsp-orphan-");
		try {
			const filePath = path.join(orphanDir.path(), "scratch.ts");
			const uri = fileToUri(filePath);
			const client = createClient(tempDir.path(), server);
			client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });

			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
				servers: { "typescript-language-server": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["typescript-language-server", server]]);
			vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
			vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, syncedFilePath) => {
				const syncedUri = fileToUri(syncedFilePath);
				mockClient.openFiles.set(syncedUri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
			});
			vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
				const moduleDiagnostic = createDiagnostic(
					"Cannot find module 'bun:sqlite' or its corresponding type declarations.",
				);
				moduleDiagnostic.code = 2307;
				const bunDiagnostic = createDiagnostic(
					"Cannot find name 'Bun'. Do you need to install type definitions for Bun?",
				);
				bunDiagnostic.code = 2867;
				const syntaxDiagnostic = createDiagnostic("';' expected.");
				syntaxDiagnostic.code = 1005;
				mockClient.diagnostics.set(uri, {
					version: 1,
					diagnostics: [moduleDiagnostic, bunDiagnostic, syntaxDiagnostic],
				});
				mockClient.diagnosticsVersion += 1;
			});

			const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: false, enableDiagnostics: true });
			const result = await writethrough(filePath, 'import { Database } from "bun:sqlite";\nawait Bun.sleep(1)\n');

			expect(result).toBeDefined();
			expect(result?.diagnostics?.errored).toBe(true);
			expect(result?.diagnostics?.messages?.some(message => message.includes("bun:sqlite"))).toBe(false);
			expect(result?.diagnostics?.messages?.some(message => message.includes("Cannot find name 'Bun'"))).toBe(false);
			expect(result?.diagnostics?.messages?.some(message => message.includes("';' expected."))).toBe(true);
			expect(await Bun.file(filePath).text()).toBe('import { Database } from "bun:sqlite";\nawait Bun.sleep(1)\n');
		} finally {
			orphanDir.removeSync();
		}
	});

	it("keeps a sole failed Biome scan visible in the write result and model notice", async () => {
		const server: ServerConfig = {
			command: "biome-failure",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_path, content) => content,
				lint: async () => {
					throw new Error("native scan was killed");
				},
			}),
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", server]]);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {} });
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": true }),
		};
		const result = await new WriteTool(session).execute("failed-biome", {
			path: path.join(tempDir.path(), "failed.ts"),
			content: "export const value = 1;\n",
		});
		expect(result.details?.diagnostics?.messages).toEqual([]);
		expect(result.details?.diagnostics?.summary).toContain("biome");
		const notice = formatOutputNotice(result.details?.meta);
		expect(notice).toContain("native scan was killed");
		expect(notice).not.toContain("(OK)");
	});

	it("delivers incomplete-only late diagnostics even when a formatter supplied an inline placeholder", async () => {
		installVirtualTime(new VirtualClock(Date.now()));
		const pending = Promise.withResolvers<Diagnostic[]>();
		const server: ServerConfig = {
			command: "biome-late-failure",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({ format: async (_path, content) => content, lint: () => pending.promise }),
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", server]]);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {} });
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": true,
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsDeduplicate": true,
			}),
			queueDeferredDiagnostics: entry => queued.resolve(entry),
		};
		const result = await new WriteTool(session).execute("late-biome", {
			path: path.join(tempDir.path(), "late.ts"),
			content: "export const value = 1;\n",
		});
		expect(result.details?.diagnostics?.formatter).toBe(FileFormatResult.UNCHANGED);
		pending.reject(new Error("native returned an unusable report"));
		const late = await queued.promise;
		expect(late.messages).toEqual([]);
		expect(late.summary).toContain("biome");
		expect(late.summary).toContain("unusable report");
		expect(late.isStale()).toBe(false);
	});

	it("carries tool abort into already-deferred work and reports its cancellation", async () => {
		installVirtualTime(new VirtualClock(Date.now()));
		let aborted = false;
		const pending = Promise.withResolvers<Diagnostic[]>();
		const server: ServerConfig = {
			command: "biome-deferred-abort",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_path, content) => content,
				lint: (_path, signal) => {
					signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							pending.reject(signal.reason);
						},
						{ once: true },
					);
					return pending.promise;
				},
			}),
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", server]]);
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {} });
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": true }),
			queueDeferredDiagnostics: entry => queued.resolve(entry),
		};
		const controller = new AbortController();
		await new WriteTool(session).execute(
			"abort-biome",
			{
				path: path.join(tempDir.path(), "abort.ts"),
				content: "export const value = 1;\n",
			},
			controller.signal,
		);
		controller.abort(new Error("tool aborted"));
		const late = await queued.promise;
		expect(aborted).toBe(true);
		expect(late.messages).toEqual([]);
		expect(late.summary).toContain("biome");
		expect(late.summary).toMatch(/abort|cancel/i);
	});

	it.each(["inline", "deferred"] as const)(
		"retains healthy findings and cancelled Biome context in %s writes without a session change",
		async delivery => {
			if (delivery === "deferred") {
				vi.spyOn(Bun, "sleep").mockImplementation((() => Promise.resolve()) as typeof Bun.sleep);
			}
			const cwd = tempDir.path();
			await Bun.write(path.join(cwd, "biome.json"), "{}\n");
			const biome: ServerConfig = {
				command: process.execPath,
				fileTypes: [".ts"],
				rootMarkers: ["biome.json"],
				createClient: BiomeClient.create,
			};
			const healthy: ServerConfig = {
				command: "healthy-eof",
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: () => ({
					format: async (_target, content) => content,
					lint: async () => [createDiagnostic("healthy server finding")],
				}),
			};
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {} });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
				["healthy", healthy],
				["biome", biome],
			]);
			vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
			const started = Promise.withResolvers<void>();
			const aborted = Promise.withResolvers<void>();
			const cleanup = Promise.withResolvers<void>();
			// Keep real project selection, owned dispatch, scheduling and aggregation.
			// Only native execution is held at its method boundary.
			const native = vi.spyOn(biomeProcess, "runBiome").mockImplementation(async (_args, _cwd, _command, signal) => {
				if (!signal) throw new Error("Owned Biome scan requires a cancellation signal");
				started.resolve();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await cleanup.promise;
				signal.throwIfAborted();
				return { stdout: '{"diagnostics":[]}', stderr: "", exitCode: 0, ok: true };
			});
			const owner = new LspSession();
			const lifetime = owner.signal;
			const delivered = Promise.withResolvers<DeferredDiagnosticsEntry>();
			const session: ToolSession = {
				cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({
					"lsp.formatOnWrite": false,
					"lsp.diagnosticsOnWrite": true,
					"lsp.diagnosticsDeduplicate": true,
				}),
				lspSession: owner,
				queueDeferredDiagnostics: delivery === "deferred" ? entry => delivered.resolve(entry) : undefined,
			};
			const write = new WriteTool(session).execute("accepted-before-eof", {
				path: path.join(cwd, "accepted.ts"),
				content: "export const value = 1;\n",
			});
			let cancellation: Promise<void> | undefined;
			try {
				await started.promise;
				if (delivery === "deferred") expect((await write).details?.diagnostics).toBeUndefined();
				let joined = false;
				cancellation = owner.cancelRequests().then(() => {
					joined = true;
				});
				await aborted.promise;
				expect(joined).toBe(false);
				expect(lifetime.aborted).toBe(false);
				cleanup.resolve();
				await cancellation;
				const result = await write;
				const report = delivery === "deferred" ? await delivered.promise : result.details?.diagnostics;
				expect(report?.messages.some(message => message.includes("healthy server finding"))).toBe(true);
				expect(report?.incomplete).toEqual([{ server: "biome", reason: expect.stringMatching(/cancel/i) }]);
				expect(report?.summary).toContain("biome");
				expect(report?.summary).toMatch(/cancel/i);
				if (delivery === "deferred") expect((await delivered.promise).isStale()).toBe(false);
				else expect(formatOutputNotice(result.details?.meta)).toMatch(/biome.*cancel/i);

				// Work accepted during the drain gets a fresh request cohort, not
				// a permanently disposed session or an absent Biome configuration.
				const later = await new WriteTool({ ...session, queueDeferredDiagnostics: undefined }).execute(
					"accepted-during-drain",
					{ path: path.join(cwd, "later.ts"), content: "export const later = 1;\n" },
				);
				expect(
					later.details?.diagnostics?.messages.some(message => message.includes("healthy server finding")),
				).toBe(true);
				expect(later.details?.diagnostics?.incomplete).toBeUndefined();
				expect(native).toHaveBeenCalledTimes(2);
			} finally {
				cleanup.resolve();
				owner.abort();
				await Promise.allSettled([write, cancellation]);
				await owner.dispose();
				await clearLinterClientCache(cwd);
			}
		},
	);

	it("keeps another session's shared Biome consumer alive when native requests are cancelled", async () => {
		const cwd = tempDir.path();
		await Bun.write(path.join(cwd, "biome.json"), "{}\n");
		const target = path.join(cwd, "shared-native.ts");
		const biome: ServerConfig = {
			command: process.execPath,
			fileTypes: [".ts"],
			rootMarkers: ["biome.json"],
			createClient: BiomeClient.create,
		};
		const healthy: ServerConfig = {
			command: "healthy-shared",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_file, content) => content,
				lint: async () => [createDiagnostic("healthy server finding")],
			}),
		};
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {} });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["healthy", healthy],
			["biome", biome],
		]);
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
		const release = Promise.withResolvers<Diagnostic[]>();
		const blocker = scheduleBiomeScan(
			{},
			nextBiomeRequest(),
			`${target}.blocker`,
			"blocker",
			cwd,
			() => release.promise,
		);
		const joined = Promise.withResolvers<void>();
		let requests = 0;
		let attempts = 0;
		// Hold both owned requests pending behind a separate scan so they share
		// one attempt. Replace native execution, not runLinterRequest ownership.
		vi.spyOn(BiomeClient.prototype, "lint").mockImplementation((file, signal) => {
			const pending = scheduleBiomeScan(
				{},
				nextBiomeRequest(),
				file,
				"unchanged",
				cwd,
				async () => {
					attempts++;
					return [createDiagnostic("shared Biome finding")];
				},
				signal,
			);
			if (++requests === 2) joined.resolve();
			return pending;
		});
		const cancelledOwner = new LspSession();
		const liveOwner = new LspSession();
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": true }),
		};
		const args = { path: target, content: "export const value = 1;\n" };
		const cancelled = new WriteTool({ ...session, lspSession: cancelledOwner }).execute("cancelled-session", args);
		const live = new WriteTool({ ...session, lspSession: liveOwner }).execute("live-session", args);
		try {
			await joined.promise;
			await cancelledOwner.cancelRequests();
			const affected = (await cancelled).details?.diagnostics;
			expect(affected?.messages.some(message => message.includes("healthy server finding"))).toBe(true);
			expect(affected?.incomplete).toEqual([{ server: "biome", reason: expect.stringMatching(/cancel/i) }]);
			release.resolve([]);
			const surviving = (await live).details?.diagnostics;
			expect(surviving?.messages.some(message => message.includes("shared Biome finding"))).toBe(true);
			expect(surviving?.incomplete).toBeUndefined();
			expect(attempts).toBe(1);
		} finally {
			release.resolve([]);
			cancelledOwner.abort();
			liveOwner.abort();
			await Promise.allSettled([blocker, cancelled, live]);
			await Promise.all([cancelledOwner.dispose(), liveOwner.dispose()]);
			await clearLinterClientCache(cwd);
		}
	});

	it("drops a stale cross-tool result before it can modify the diagnostics ledger", () => {
		const queued: DeferredDiagnosticsEntry[] = [];
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.diagnosticsDeduplicate": true }),
			queueDeferredDiagnostics: entry => queued.push(entry),
		};
		const target = path.join(tempDir.path(), "shared.ts");
		const older = new DeferredDiagnostics(session).begin(target);
		const newer = new DeferredDiagnostics(session).begin(target);
		const messages = ["shared.ts:1:1 [error] same finding"];
		older.onDeferredDiagnostics({ messages, summary: "old state", errored: true });
		newer.onDeferredDiagnostics({ messages, summary: "latest state", errored: true });
		expect(older.signal.aborted).toBe(true);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.summary).toBe("latest state");
		expect(queued[0]?.messages).toEqual(messages);
	});

	it.each(["pending", "queued"] as const)(
		"invalidates %s automatic diagnostics after an explicit dependency refresh succeeds",
		async delivery => {
			const target = path.join(tempDir.path(), "target.ts");
			const dependency = path.join(tempDir.path(), "dependency.ts");
			const content = 'import { value } from "./dependency";\n';
			await Bun.write(target, content);
			await Bun.write(dependency, "export const value = 'old';\n");
			const server: ServerConfig = {
				command: "dependency-refresh",
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: () => ({
					format: async (_path, source) => source,
					lint: async () => {
						expect(await Bun.file(dependency).text()).toBe("export const value = 1;\n");
						return [];
					},
				}),
			};
			vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { test: server } });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test", server]]);
			const versions = new Map<string, number>();
			const queued: DeferredDiagnosticsEntry[] = [];
			const session: ToolSession = {
				cwd: tempDir.path(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
				queueDeferredDiagnostics: entry => queued.push(entry),
				bumpFileMutationVersion: file => {
					const version = (versions.get(file) ?? 0) + 1;
					versions.set(file, version);
					return version;
				},
				getFileMutationVersion: file => versions.get(file) ?? 0,
			};
			const automatic = new DeferredDiagnostics(session).begin(target);
			const olderReport = {
				messages: ["target.ts:1:1 [error] dependency still exports a string"],
				summary: "1 error(s)",
				errored: true,
			};
			if (delivery === "queued") automatic.onDeferredDiagnostics(olderReport);
			await Bun.write(dependency, "export const value = 1;\n");
			const result = await new LspTool(session).execute("explicit-refresh", { action: "diagnostics", file: target });
			expect(result.details?.success).toBe(true);
			expect(versions.get(target)).toBe(2);
			expect(await Bun.file(target).text()).toBe(content);
			if (delivery === "pending") {
				automatic.onDeferredDiagnostics(olderReport);
				expect(queued).toHaveLength(0);
			} else {
				expect(queued).toHaveLength(1);
				expect(queued[0]?.isStale()).toBe(true);
			}
		},
	);

	it("keeps an older automatic report valid when explicit diagnostics fail", async () => {
		await initTheme();
		const target = path.join(tempDir.path(), "failed-refresh.ts");
		await Bun.write(target, "export const value = 1;\n");
		const server: ServerConfig = {
			command: "failed-refresh",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_path, content) => content,
				lint: async () => {
					throw new Error("explicit request failed");
				},
			}),
		};
		vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { test: server } });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test", server]]);
		let version = 0;
		const queued: DeferredDiagnosticsEntry[] = [];
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			queueDeferredDiagnostics: entry => queued.push(entry),
			bumpFileMutationVersion: () => ++version,
			getFileMutationVersion: () => version,
		};
		const automatic = new DeferredDiagnostics(session).begin(target);
		const result = await new LspTool(session).execute("failed-refresh", { action: "diagnostics", file: target });
		expect(result.details?.success).toBe(false);
		expect(version).toBe(1);
		automatic.onDeferredDiagnostics({ messages: ["older finding"], summary: "1 error(s)", errored: true });
		expect(queued).toHaveLength(1);
		expect(queued[0]?.isStale()).toBe(false);
	});

	it.each(["before", "during"] as const)(
		"an explicit refresh supersedes automatic work registered before it began, not during it (%s)",
		async registered => {
			const target = path.join(tempDir.path(), "concurrent.ts");
			await Bun.write(target, "export const value = 1;\n");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<Diagnostic[]>();
			const server: ServerConfig = {
				command: "gated-refresh",
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: () => ({
					format: async (_path, content) => content,
					lint: () => {
						entered.resolve();
						return release.promise;
					},
				}),
			};
			vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { test: server } });
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test", server]]);
			const queued: DeferredDiagnosticsEntry[] = [];
			const session = versionedSession(tempDir.path(), queued);
			const earlier = registered === "before" ? new DeferredDiagnostics(session).begin(target) : undefined;
			const explicit = new LspTool(session).execute("explicit-refresh", { action: "diagnostics", file: target });
			await entered.promise;
			// "during": a mutation outside the tool batch registers while the explicit request waits.
			const automatic = earlier ?? new DeferredDiagnostics(session).begin(target);
			release.resolve([]);
			expect((await explicit).details?.success).toBe(true);
			automatic.onDeferredDiagnostics({
				messages: ["concurrent.ts:1:1 [error] finding the explicit request never saw"],
				summary: "1 error(s)",
				errored: true,
			});
			if (registered === "before") {
				expect(queued).toHaveLength(0);
			} else {
				expect(queued).toHaveLength(1);
				expect(queued[0]?.isStale()).toBe(false);
			}
		},
	);

	it("keeps a pending automatic report when one explicit server succeeds and another fails", async () => {
		await initTheme();
		const target = path.join(tempDir.path(), "partial-refresh.ts");
		await Bun.write(target, "export const value = 1;\n");
		const healthy: ServerConfig = {
			command: "healthy-refresh",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({ format: async (_path, content) => content, lint: async () => [] }),
		};
		const failing: ServerConfig = {
			command: "failing-refresh",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_path, content) => content,
				lint: async () => {
					throw new Error("Biome diagnostics cancelled: request cancelled");
				},
			}),
		};
		vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { healthy, failing } });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([
			["healthy", healthy],
			["failing", failing],
		]);
		const queued: DeferredDiagnosticsEntry[] = [];
		const session = versionedSession(tempDir.path(), queued);
		const automatic = new DeferredDiagnostics(session).begin(target);
		const result = await new LspTool(session).execute("partial-refresh", { action: "diagnostics", file: target });
		expect(result.details?.success).toBe(true);
		automatic.onDeferredDiagnostics({
			messages: ["partial-refresh.ts:1:1 [error] finding of the server that failed"],
			summary: "1 error(s)",
			errored: true,
		});
		expect(queued).toHaveLength(1);
		expect(queued[0]?.isStale()).toBe(false);
	});

	it("keeps a pending automatic consumer when a coalesced explicit request times out", async () => {
		await initTheme();
		const target = path.join(tempDir.path(), "coalesced.ts");
		await Bun.write(target, "export const value = 1;\n");
		const release = Promise.withResolvers<Diagnostic[]>();
		const blocker = scheduleBiomeScan(
			{},
			nextBiomeRequest(),
			`${target}.blocker`,
			"blocker",
			"coalesced-test",
			() => release.promise,
		);
		const explicitJoined = Promise.withResolvers<void>();
		const deadline = new AbortController();
		let scans = 0;
		const run = async () => {
			scans++;
			return [createDiagnostic("surviving automatic finding")];
		};
		const server: ServerConfig = {
			command: "coalesced-timeout",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_path, content) => content,
				lint: (_path, signal) => {
					const pending = scheduleBiomeScan(
						{},
						nextBiomeRequest(),
						target,
						"unchanged",
						"coalesced-test",
						run,
						signal,
					);
					explicitJoined.resolve();
					return pending;
				},
			}),
		};
		vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { test: server } });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["test", server]]);
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		let version = 0;
		const queued: DeferredDiagnosticsEntry[] = [];
		const session: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			queueDeferredDiagnostics: entry => queued.push(entry),
			bumpFileMutationVersion: () => ++version,
			getFileMutationVersion: () => version,
		};
		const automatic = new DeferredDiagnostics(session).begin(target);
		const pendingAutomatic = scheduleBiomeScan(
			{},
			nextBiomeRequest(),
			target,
			"unchanged",
			"coalesced-test",
			run,
			automatic.signal,
		).then(diagnostics => {
			automatic.onDeferredDiagnostics({
				messages: diagnostics.map(diagnostic => diagnostic.message),
				summary: "1 error(s)",
				errored: true,
			});
		});
		const explicit = new LspTool(session).execute("coalesced-timeout", { action: "diagnostics", file: target });
		try {
			await explicitJoined.promise;
			expect(scans).toBe(0);
			deadline.abort(new DOMException("explicit deadline", "TimeoutError"));
			expect((await explicit).details?.success).toBe(false);
			expect(version).toBe(1);
			expect(automatic.signal.aborted).toBe(false);
			release.resolve([]);
			await pendingAutomatic;
			expect(scans).toBe(1);
			expect(queued).toHaveLength(1);
			expect(queued[0]?.messages).toEqual(["surviving automatic finding"]);
			expect(queued[0]?.isStale()).toBe(false);
		} finally {
			release.resolve([]);
			deadline.abort(new Error("test cleanup"));
			await Promise.allSettled([blocker, pendingAutomatic, explicit]);
		}
	});
});
