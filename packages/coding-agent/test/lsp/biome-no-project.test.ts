import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import * as lspClient from "../../src/lsp/client";
import { clearLinterClientCache } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as lspConfig from "../../src/lsp/config";
import { LspTool } from "../../src/lsp/tool";
import type { ServerConfig } from "../../src/lsp/types";
import type { ToolSession } from "../../src/tools";
import { WriteTool } from "../../src/tools/write";
import { writeFakeExecutable } from "../helpers/fake-executable";

let sessionDir: TempDir;
let elsewhereDir: TempDir;
/** The session directory, a Biome project. */
let cwd: string;
/** A directory with no Biome configuration at or above it. */
let elsewhere: string;

beforeEach(() => {
	sessionDir = TempDir.createSync("@omp-biome-no-project-session-");
	elsewhereDir = TempDir.createSync("@omp-biome-no-project-elsewhere-");
	cwd = fs.realpathSync(sessionDir.path());
	elsewhere = fs.realpathSync(elsewhereDir.path());
	fs.writeFileSync(path.join(cwd, "biome.json"), "{}\n");
});
afterEach(async () => {
	await clearLinterClientCache(cwd);
	await clearLinterClientCache(elsewhere);
	lspConfig.configCache.delete(cwd);
	lspConfig.configCache.delete(elsewhere);
	vi.restoreAllMocks();
	sessionDir.removeSync();
	elsewhereDir.removeSync();
});

/**
 * Select only the session's Biome server for every file, as `getServersForFile` does in a Biome project. A
 * `resolvedCommand` makes it a custom formatter for format-on-write, as a session Biome whose binary resolved is.
 */
function selectBiome(command: string, resolvedCommand?: string): void {
	const biome: ServerConfig = {
		command,
		fileTypes: [".ts"],
		rootMarkers: ["biome.json", "biome.jsonc"],
		isLinter: true,
		createClient: BiomeClient.create,
		...(resolvedCommand ? { resolvedCommand } : {}),
	};
	vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: { biome } });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["biome", biome]]);
	vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

function toolSession(sessionCwd = cwd, formatOnWrite = false): ToolSession {
	return {
		cwd: sessionCwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "lsp.formatOnWrite": formatOnWrite, "lsp.diagnosticsOnWrite": true }),
		registerSessionChangeCallback: () => {},
		registerDisposeCallback: () => {},
	};
}

test.each([false, true])(
	"a file outside every Biome project gets no Biome result, notice or process in a Biome project session (format on write: %p)",
	async formatOnWrite => {
		const ran = path.join(cwd, "biome-ran");
		const command = writeFakeExecutable(
			cwd,
			"biome-recording",
			`require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran");\nconsole.log('{"diagnostics":[]}');\n`,
		);
		selectBiome(command, command);
		const target = path.join(elsewhere, "scratch.ts");

		const written = await new WriteTool(toolSession(cwd, formatOnWrite)).execute("scratch", {
			path: target,
			content: "export const value = 1;\n",
		});
		const explicit = await new LspTool(toolSession()).execute("explicit", { action: "diagnostics", file: target });
		const explicitText = explicit.content.map(part => (part.type === "text" ? part.text : "")).join("\n");

		expect(written.isError).not.toBe(true);
		expect(written.details?.diagnostics).toBeUndefined();
		expect(written.details?.meta).toBeUndefined();
		expect(explicit.details?.incomplete).toBeUndefined();
		expect(explicitText).not.toContain("diagnostics incomplete");
		expect(fs.existsSync(ran)).toBe(false);
	},
);

test.each([false, true])(
	"an unmarked file gets no Biome result, notice or process after a nested Biome package enabled Biome for the session (format on write: %p)",
	async formatOnWrite => {
		// `elsewhere` is the session root here: it holds no Biome configuration, only its package does.
		const pkg = path.join(elsewhere, "pkg");
		const bin = path.join(pkg, "node_modules", ".bin");
		fs.mkdirSync(bin, { recursive: true });
		fs.mkdirSync(path.join(elsewhere, "other"));
		fs.writeFileSync(path.join(pkg, "biome.json"), "{}\n");
		fs.writeFileSync(path.join(pkg, "package.json"), "{}\n");
		const ran = path.join(elsewhere, "biome-ran");
		writeFakeExecutable(
			bin,
			"biome",
			`require("node:fs").appendFileSync(${JSON.stringify(ran)}, process.argv.at(-1) + "\\n");\nconsole.log('{"diagnostics":[]}');\n`,
		);
		// Real selection, which keeps a nested server it activated; only other language servers are left out.
		const selectServers = lspConfig.getServersForFile;
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation((config, file) =>
			selectServers(config, file).filter(([name]) => name === "biome"),
		);
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
		const nested = path.join(pkg, "index.ts");
		const sibling = path.join(elsewhere, "other", "scratch.ts");
		await Bun.write(nested, "export const nested = 1;\n");
		const session = toolSession(elsewhere, formatOnWrite);

		await new LspTool(session).execute("nested", { action: "diagnostics", file: nested });
		const written = await new WriteTool(session).execute("sibling", {
			path: sibling,
			content: "export const sibling = 1;\n",
		});
		const explicit = await new LspTool(session).execute("sibling", { action: "diagnostics", file: sibling });
		const explicitText = explicit.content.map(part => (part.type === "text" ? part.text : "")).join("\n");

		expect(fs.readFileSync(ran, "utf8")).toContain("index.ts");
		expect(written.details?.diagnostics).toBeUndefined();
		expect(written.details?.meta).toBeUndefined();
		expect(explicit.details?.incomplete).toBeUndefined();
		expect(explicitText).not.toContain("diagnostics incomplete");
		expect(fs.readFileSync(ran, "utf8")).not.toContain("scratch.ts");
	},
);

test.each([
	{
		case: "a root:false configuration with no root configuration above it",
		configuration: '{"root":false}\n',
		command: process.execPath,
		reason: /root:false/,
	},
	{
		case: "a Biome configuration whose executable does not resolve",
		configuration: "{}\n",
		command: "omp-test-unresolvable-biome",
		reason: /Biome executable not found/,
	},
])(
	"$case still reports Biome diagnostics as incomplete, on write and explicitly",
	async ({ configuration, command, reason }) => {
		fs.writeFileSync(path.join(elsewhere, "biome.json"), configuration);
		selectBiome(command);
		const target = path.join(elsewhere, "target.ts");

		const written = await new WriteTool(toolSession(elsewhere)).execute("configured", {
			path: target,
			content: "export const value = 1;\n",
		});
		const explicit = await new LspTool(toolSession(elsewhere)).execute("explicit", {
			action: "diagnostics",
			file: target,
		});
		const explicitText = explicit.content.map(part => (part.type === "text" ? part.text : "")).join("\n");

		const incomplete = [{ server: "biome", reason: expect.stringMatching(reason) }];
		expect(written.details?.diagnostics?.incomplete).toEqual(incomplete);
		expect(explicit.details?.incomplete).toEqual(incomplete);
		expect(explicitText).toContain("diagnostics incomplete: biome:");
	},
);
