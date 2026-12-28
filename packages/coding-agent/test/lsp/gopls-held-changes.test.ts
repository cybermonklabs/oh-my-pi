/**
 * gopls v0.25.0 holds a `workspace/didChangeWatchedFiles` for a moment and answers the requests that
 * arrive meanwhile from the files as they were before it. omp ends each edit of the workspace with that
 * notice, and its file watcher sends it for the changes of other programs, so a rename right after one
 * wrote its edits at positions of the old text.
 */
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { ManagedChild, ModuleContext, ModuleTunnel } from "@oh-my-pi/pi-coding-agent/daemon/module";
import { lspModule } from "@oh-my-pi/pi-coding-agent/daemon/modules/lsp";
import { GLOBAL_SCOPE } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { encodeMessageFrame, MessageFramer } from "@oh-my-pi/pi-coding-agent/jsonrpc/message-framing";
import {
	applyWorkspaceEditWithLsp,
	getOrCreateClient,
	holdSharedLsp,
	reconcileFileFromDisk,
	reconcileOpenFilesFromDisk,
	sendRequest,
	shutdownAll,
} from "@oh-my-pi/pi-coding-agent/lsp/client";
import type { LspClient, ServerConfig, WorkspaceEdit } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import { TempDir } from "@oh-my-pi/pi-utils";
import DEFAULTS from "../../src/lsp/defaults.json" with { type: "json" };
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(120_000);

/** `main.go` is the only file omp opens; the two of package c use the renamed functions and stay closed. */
const MODULE: Record<string, string> = {
	"go.mod": "module example.com/m\n\ngo 1.24\n",
	"a/a.go": "package a\n\nfunc F() int { return 1 }\n\nfunc G() int { return 2 }\n",
	"c/c.go": 'package c\n\nimport "example.com/m/a"\n\nvar X = a.F() + a.G() + a.F() + a.G()\n',
	"c/d.go": 'package c\n\nimport "example.com/m/a"\n\nvar Y = a.F()\n',
	"main.go": 'package main\n\nimport "example.com/m/a"\n\nfunc main() { println(a.F(), a.G()) }\n',
};

/** `files` with every `F` and `G` under its new name. */
function renamed(files: Record<string, string>, names: { F?: string; G?: string }): Record<string, string> {
	const rename = (text: string) => text.replace(/\b[FG]\b/g, name => names[name as "F" | "G"] ?? name);
	return Object.fromEntries(Object.entries(files).map(([name, text]) => [name, rename(text)]));
}

async function readModule(cwd: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const name of Object.keys(MODULE)) {
		const file = Bun.file(path.join(cwd, name));
		if (await file.exists()) files[name] = await file.text();
	}
	return files;
}

/** Renames the function `from` where `main.go` calls it, with the client calls of the `lsp` tool's rename. */
async function renameInMain(client: LspClient, from: string, to: string): Promise<void> {
	const main = path.join(client.cwd, "main.go");
	await reconcileFileFromDisk(client, main);
	await reconcileOpenFilesFromDisk(client);
	const lines = (await Bun.file(main).text()).split("\n");
	const line = lines.findIndex(text => text.includes(`a.${from}(`));
	const edit = (await sendRequest(client, "textDocument/rename", {
		textDocument: { uri: fileToUri(main) },
		position: { line, character: lines[line]!.indexOf(`a.${from}(`) + 2 },
		newName: to,
	})) as WorkspaceEdit;
	await applyWorkspaceEditWithLsp(edit, client.cwd);
}

interface Server {
	config: ServerConfig;
	/** Whether a notice that arrived from now on told the server of `file` as it is on disk. */
	notices(client: LspClient): (file: string) => Promise<boolean>;
}

const HOLDING_SERVER: Server = {
	config: {
		command: process.execPath,
		args: ["run", path.join(import.meta.dir, "..", "fixtures", "holding-gopls.ts")],
		fileTypes: [".go"],
		rootMarkers: ["go.mod"],
		initOptions: { files: Object.keys(MODULE).filter(name => name.endsWith(".go")) },
	},
	notices: client => async file => {
		const told = client.diagnostics.get(fileToUri(file))?.diagnostics[0]?.message;
		return told === ((await Bun.file(file).exists()) ? await Bun.file(file).text() : "");
	},
};

/** The holding server is modeled on it; name a v0.25.0 or later to check the model, and whether omp still needs the workaround. */
const GOPLS = process.env.OMP_TEST_GOPLS;
const REAL_GOPLS: Server = {
	config: {
		...DEFAULTS.gopls,
		resolvedCommand: GOPLS,
		settings: {
			gopls: {
				...DEFAULTS.gopls.settings.gopls,
				// A hold no run outlasts, so a slow machine cannot hide the fault; the default is 50 ms.
				watchedFileDelay: "1h",
				// Reports each notice as it arrives, held or not.
				verboseWorkDoneProgress: true,
			},
		},
	},
	// gopls does not say which files a notice named.
	notices(client) {
		const progress = vi.spyOn(client.activeProgressTokens, "set");
		const count = () => progress.mock.calls.filter(([, { title }]) => title.includes("files changed on disk")).length;
		const start = count();
		return async () => count() > start;
	},
};

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
	await shutdownAll();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

/** A client of `server` in a copy of the module, with the server in the daemon if `hosted`. */
async function start(server: Server, hosted: boolean, config: Partial<ServerConfig> = {}): Promise<LspClient> {
	if (hosted) {
		const daemon = await IsolatedDaemon.create();
		cleanups.push(() => daemon.dispose());
		const hold = holdSharedLsp(true);
		cleanups.push(() => hold.release());
		daemon.track((await daemonClient()).welcome.daemon.pid);
	}
	const tempDir = TempDir.createSync("@omp-gopls-held-");
	cleanups.push(() => tempDir.removeSync());
	const cwd = await fs.realpath(tempDir.path());
	for (const [name, text] of Object.entries(MODULE)) await Bun.write(path.join(cwd, name), text);
	const client = await getOrCreateClient({ ...server.config, ...config }, cwd);
	expect(client.proc.sharedMux === true).toBe(hosted);
	return client;
}

describe.each([
	{ name: "a server that holds changes like gopls v0.25.0", server: HOLDING_SERVER, run: true },
	{ name: "the gopls that OMP_TEST_GOPLS names", server: REAL_GOPLS, run: GOPLS !== undefined },
])("$name", ({ server, run }) => {
	describe.each([
		{ host: "started by the client", hosted: false },
		{ host: "hosted by the daemon", hosted: true },
	])("$host", ({ hosted }) => {
		it.skipIf(!run)("renames twice in a row, the second time from a file that is open and unchanged", async () => {
			// A watcher's notice that comes before the open file's new text would make the server apply the
			// first rename: without the watcher, omp's own notice after that text is the only one.
			const client = await start(server, hosted, { watchFiles: false });

			await renameInMain(client, "F", "FirstOfTwo");
			await renameInMain(client, "G", "SecondOfTwo");

			expect(await readModule(client.cwd)).toEqual(renamed(MODULE, { F: "FirstOfTwo", G: "SecondOfTwo" }));
		});

		it.skipIf(!run)("renames in files that another program just changed or deleted", async () => {
			const client = await start(server, hosted);
			await reconcileFileFromDisk(client, path.join(client.cwd, "main.go"));
			await sendRequest(client, "textDocument/documentSymbol", {
				textDocument: { uri: fileToUri(path.join(client.cwd, "main.go")) },
			});
			const changed = path.join(client.cwd, "c/c.go");
			const deleted = path.join(client.cwd, "c/d.go");
			let told = server.notices(client);
			// The watcher starts some time after the server asked for it.
			for (let write = 1; !(await told(changed)); write++) {
				await Bun.write(changed, `// ${"x".repeat(write)}\n${MODULE["c/c.go"]}`);
				await Bun.sleep(400);
			}
			const text = `// Changed by another program.\n${MODULE["c/c.go"]}`;
			told = server.notices(client);
			await Bun.write(changed, text);
			await waitFor(() => told(changed), "the notice of the change");
			told = server.notices(client);
			await fs.rm(deleted);
			await waitFor(() => told(deleted), "the notice of the deletion");

			await renameInMain(client, "F", "Renamed");

			const { "c/d.go": _deleted, ...left } = MODULE;
			expect(await readModule(client.cwd)).toEqual(renamed({ ...left, "c/c.go": text }, { F: "Renamed" }));
		});
	});
});

it("opens nothing by itself on another server", async () => {
	const initOptions = { ...HOLDING_SERVER.config.initOptions, name: "another-server" };
	const client = await start(HOLDING_SERVER, false, { initOptions, watchFiles: false });

	await renameInMain(client, "F", "Renamed");

	expect(await sendRequest(client, "fake/opened", {})).toEqual([fileToUri(path.join(client.cwd, "main.go"))]);
});

/** A server process that answers `initialize` as gopls and records the methods written to it. */
function recordingChild(): { child: ManagedChild; methods: string[] } {
	const methods: string[] = [];
	const framer = new MessageFramer(Buffer.alloc(0));
	let toDaemon: (chunk: Uint8Array) => void = () => {};
	const child = {
		pid: 0,
		write(data: Uint8Array) {
			framer.push(data);
			for (const text of framer.drain(() => {})) {
				const { id, method } = JSON.parse(text) as { id?: number; method: string };
				methods.push(method);
				if (method === "initialize") {
					const result = { capabilities: {}, serverInfo: { name: "gopls" } };
					toDaemon(encodeMessageFrame({ jsonrpc: "2.0", id, result }));
				}
			}
			return true;
		},
		onStdout: (sink: typeof toDaemon) => {
			toDaemon = sink;
		},
		onStderr: () => {},
		exited: Promise.withResolvers<never>().promise,
		kill: () => {},
		state: () => ({ pid: 0, startedAt: Date.now(), stdin: 0, stdout: 0, stderr: 0 }),
	};
	return { child: child as unknown as ManagedChild, methods };
}

/** Attaches a session that sends `messages`. */
function session(messages: Array<Record<string, unknown>>): ModuleTunnel {
	const start = (onData: (chunk: Uint8Array) => void) => {
		for (const message of messages) onData(encodeMessageFrame({ jsonrpc: "2.0", ...message }));
	};
	return { start, send: () => true, close: () => {} } as unknown as ModuleTunnel;
}

it("releases a notice that the daemon sent before it was replaced by a newer one", async () => {
	const before = recordingChild();
	const after = recordingChild();
	const context = { spawn: () => before.child, adoptChild: () => after.child } as unknown as ModuleContext;
	const request = { unitId: "unit", scope: GLOBAL_SCOPE, key: "gopls" };
	const params = { command: "gopls", args: ["serve"], cwd: "/", spawnEnv: {} };
	const client = { connectionId: "session" } as Parameters<typeof lspModule.open>[1]["client"];
	const replaced = await lspModule.open(context, { ...request, params, client });
	const changes = [{ uri: "file:///m/c.go", type: 2 }];
	await replaced.attach(
		session([
			{ id: 1, method: "initialize", params: {} },
			{ method: "initialized", params: {} },
			{ method: "workspace/didChangeWatchedFiles", params: { changes } },
		]),
		undefined,
	);
	expect(before.methods.at(-1)).toBe("workspace/didChangeWatchedFiles");

	const state: unknown = JSON.parse(JSON.stringify(replaced.snapshot!()));
	const restored = await lspModule.restore!(context, request, state);
	await restored!.attach(session([{ id: 2, method: "workspace/symbol", params: { query: "F" } }]), undefined);

	expect(after.methods).toEqual(["textDocument/didOpen", "textDocument/didClose", "workspace/symbol"]);
});
