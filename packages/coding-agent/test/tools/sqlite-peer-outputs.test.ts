import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Browser, Page } from "puppeteer-core";
import type { CallToolResponse } from "../../../mnemopi/src/mcp-server";
import { CmuxTab } from "../../src/tools/browser/cmux/cmux-tab";
import { DownloadManager } from "../../src/tools/browser/downloads";
import { BrowserNetworkManager } from "../../src/tools/browser/network";
import { RunOutput } from "../../src/tools/browser/run-output";
import { saveStorageState } from "../../src/tools/browser/storage-state";
import { TernTab } from "../../src/tools/browser/tern/tern-tab";
import { TernSocketClient } from "../../src/tools/browser/tern/wire";
import { BrowserTracingController } from "../../src/tools/browser/tracing";
import { withHeldSqlite } from "../fixtures/with-held-sqlite";
import { startFakeDaemon } from "./tern-fake-daemon";

// Replace only the browser transport. The production controllers write the real files.
const page = {
	browserContext: () => ({ cookies: async () => [] }),
	evaluate: async () => null,
	tracing: { start: async () => {}, stop: async () => new TextEncoder().encode('{"traceEvents":[]}') },
	createCDPSession: async () => ({
		send: async () => ({ profile: { nodes: [], startTime: 0, endTime: 1 } }),
		detach: async () => {},
	}),
} as unknown as Page;

async function exportMemory(destination: string, dataDir: string): Promise<CallToolResponse> {
	const server = path.resolve(import.meta.dir, "../../../mnemopi/src/mcp-server.ts");
	const request = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "mnemopi_export", arguments: { bank: "default", output_path: destination } },
	};
	const child = Bun.spawn([process.execPath, server], {
		env: { ...process.env, MNEMOPI_DATA_DIR: dataDir, MNEMOPI_NO_EMBEDDINGS: "1" },
		stdin: new Blob([`${JSON.stringify(request)}\n`]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	if (code !== 0) throw new Error(`mnemopi MCP server exited ${code}: ${stderr}`);
	return JSON.parse(stdout).result;
}

/** Run `act` on a Tern tab whose fake daemon answers `op` with `data`, every other op with nothing. */
async function withTernTab(destination: string, op: string, data: string, act: (tab: TernTab) => Promise<unknown>) {
	const daemon = await startFakeDaemon(request => (request.op === op ? { ok: { data } } : { ok: {} }));
	const client = new TernSocketClient({ socketPath: daemon.socketPath });
	try {
		const tab = new TernTab({ client, block: 7, name: "main", viewport: { width: 800, height: 600 } });
		tab.setRunContext({
			timeoutMs: 5_000,
			deadline: Date.now() + 5_000,
			signal: new AbortController().signal,
			session: { cwd: path.dirname(destination) },
			output: new RunOutput(),
			screenshots: [],
		});
		await act(tab);
	} finally {
		client.close();
		await daemon.close();
	}
}

const writers = {
	"browser HAR": async (destination: string) => {
		const network = new BrowserNetworkManager(page);
		network.harStart();
		await network.harStop(destination);
	},
	"browser storage state": (destination: string) =>
		saveStorageState(page, "main", destination, path.dirname(destination)),
	"browser trace": async (destination: string) => {
		const tracing = new BrowserTracingController(page);
		await tracing.traceStart();
		await tracing.traceStop(path.dirname(destination), { path: destination });
	},
	"browser CPU profile": async (destination: string) => {
		const tracing = new BrowserTracingController(page);
		await tracing.profileStart();
		await tracing.profileStop(path.dirname(destination), { path: destination });
	},
	"Tern PDF": (destination: string) =>
		withTernTab(destination, "pdf", Buffer.from("%PDF-1.4\n").toBase64(), tab => tab.pdf({ path: destination })),
	"Tern page screenshot": (destination: string) =>
		withTernTab(destination, "capture", Buffer.from("png bytes").toBase64(), tab =>
			tab.pageScreenshot({ path: destination, type: "png" }),
		),
	"cmux page screenshot": async (destination: string) => {
		const request = async (method: string) =>
			method === "browser.screenshot" ? { png_base64: Buffer.from("png bytes").toBase64() } : {};
		const tab = new CmuxTab({ client: { request } as never, surfaceId: "s" });
		tab.setRunContext({
			timeoutMs: 5_000,
			deadline: Date.now() + 5_000,
			signal: new AbortController().signal,
			session: { cwd: path.dirname(destination) },
			output: new RunOutput(),
			screenshots: [],
		});
		await tab.pageScreenshot({ path: destination, type: "png" });
	},
};

for (const [name, write] of Object.entries(writers)) {
	test.skipIf(process.platform !== "linux")(`${name} refuses to overwrite a peer's SQLite database`, async () => {
		using dir = TempDir.createSync("@sqlite-peer-output-");
		const plain = dir.join("plain.txt");
		await Bun.write(plain, "old contents");
		await write(plain);
		expect(await Bun.file(plain).text()).not.toBe("old contents");
		const db = dir.join("live.db");
		await withHeldSqlite(db, async () => {
			await expect(write(db)).rejects.toMatchObject({ code: "EBUSY" });
		});
	});
}

test.skipIf(process.platform !== "linux")(
	"mnemopi MCP export refuses to overwrite a peer's SQLite database",
	async () => {
		using dir = TempDir.createSync("@sqlite-peer-export-");
		const plain = dir.join("plain.json");
		expect((await exportMemory(plain, dir.path())).isError).toBeUndefined();
		expect(await Bun.file(plain).json()).toBeObject();
		const db = dir.join("peer.db");
		await withHeldSqlite(db, async () => {
			expect((await exportMemory(db, dir.path())).isError).toBe(true);
		});
	},
);

test.skipIf(process.platform !== "linux")(
	"mnemopi MCP export refuses to overwrite the bank it is exporting",
	async () => {
		using dir = TempDir.createSync("@sqlite-own-output-");
		const plain = dir.join("plain.json");
		expect((await exportMemory(plain, dir.path())).isError).toBeUndefined();
		expect(await Bun.file(plain).json()).toBeObject();
		const db = dir.join("mnemopi.db");
		const { dev, ino } = await stat(db, { bigint: true });
		const before = await readFile(db);
		expect((await exportMemory(db, dir.path())).isError).toBe(true);
		expect(await stat(db, { bigint: true })).toMatchObject({ dev, ino });
		expect(await readFile(db)).toEqual(before);
	},
);

test.skipIf(process.platform !== "linux")(
	"browser download retains its original path rather than replacing a peer's SQLite database",
	async () => {
		using dir = TempDir.createSync("@sqlite-peer-download-");
		const session = Object.assign(new EventEmitter(), { send: async () => {}, detach: async () => {} });
		const browser = { target: () => ({ createCDPSession: async () => session }) } as unknown as Browser;
		const page = Object.assign(new EventEmitter(), {
			frames: () => [{ _id: "main" }],
			browserContext: () => ({}),
		}) as unknown as Page;
		const downloads = new DownloadManager(browser, page, "main", { perTab: true, relay: false, notice: () => true });
		await downloads.start(dir.path());
		const download = async (destination: string) => {
			const guid = crypto.randomUUID();
			const source = dir.join(guid);
			await Bun.write(source, "download contents");
			session.emit("Browser.downloadWillBegin", {
				guid,
				frameId: "main",
				url: "https://example.test/download",
				suggestedFilename: path.basename(destination),
			});
			session.emit("Browser.downloadProgress", { guid, state: "completed", receivedBytes: 17, filePath: source });
			return { source, result: await downloads.wait({ signal: AbortSignal.timeout(3_000) }) };
		};
		try {
			const plain = dir.join("plain.txt");
			await Bun.write(plain, "old contents");
			expect((await download(plain)).result.path).toBe(plain);
			expect(await Bun.file(plain).text()).toBe("download contents");
			const db = dir.join("live.db");
			await withHeldSqlite(db, async () => {
				const { source, result } = await download(db);
				expect(result.path).toBe(source);
				expect(await Bun.file(source).text()).toBe("download contents");
			});
		} finally {
			await downloads.close();
		}
	},
);
