/** Which spellings of an MCP server's `lazy` and `enabled` each discovery source reads, and that the schema accepts them. */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { type MCPServer, mcpCapability } from "@oh-my-pi/pi-coding-agent/capability/mcp";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import schema from "../../src/config/mcp-schema.json" with { type: "json" };

const LAZY_ENV = "PI_TEST_MCP_LAZY";

describe("lazy in MCP discovery", () => {
	let tmp: TempDir;
	let project: string;
	let restoreDirs: () => void;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		tmp = TempDir.createSync("omp-mcp-lazy-discovery-");
		project = tmp.join("project");
		vi.spyOn(os, "homedir").mockReturnValue(tmp.join("home"));
		setAgentDir(tmp.join("home", ".omp", "agent"));
		process.env[LAZY_ENV] = "true";
		clearFsCache();
	});

	afterEach(async () => {
		delete process.env[LAZY_ENV];
		vi.restoreAllMocks();
		clearFsCache();
		restoreDirs();
		await tmp.remove();
	});

	function write(file: string, content: string | object): void {
		const target = path.join(project, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
	}

	async function discover(provider: string): Promise<Record<string, MCPServer>> {
		const { items } = await loadCapability<MCPServer>(mcpCapability.id, {
			cwd: project,
			providers: [provider],
			extensionRoots: {
				explicit: [path.join(project, "ext")],
				mode: "merge",
				configured: [],
				configuredLevel: "user",
			},
		});
		return Object.fromEntries(items.map(server => [server.name, server]));
	}

	const servers = {
		flag: { command: "srv-a", lazy: true },
		text: { command: "srv-b", lazy: "1" },
		variable: { command: "srv-c", lazy: `\${${LAZY_ENV}}` },
		off: { command: "srv-d", lazy: "false" },
		typo: { command: "srv-e", lazy: "yes please" },
		unset: { command: "srv-f" },
	};

	test.each([
		{ provider: "native", files: { ".omp/mcp.json": { mcpServers: servers } } },
		{ provider: "mcp-json", files: { ".mcp.json": { mcpServers: servers } } },
		{ provider: "claude", files: { ".claude/.mcp.json": { mcpServers: servers } } },
		{
			provider: "omp-plugins",
			files: {
				"ext/package.json": { name: "ext", omp: { extensions: ["./main.ts"] } },
				"ext/main.ts": "export default function () {}\n",
				"ext/.mcp.json": { mcpServers: servers },
			},
		},
	])(
		"$provider reads a boolean, its string forms and a variable, and ignores anything else",
		async ({ provider, files }) => {
			for (const [file, content] of Object.entries(files)) write(file, content);

			const found = await discover(provider);

			expect(Object.keys(found).sort()).toEqual(Object.keys(servers).sort());
			expect(Object.fromEntries(Object.entries(found).map(([name, server]) => [name, server.lazy]))).toEqual({
				flag: true,
				text: true,
				variable: true,
				off: false,
				typo: undefined,
				unset: undefined,
			});
		},
	);

	test("OpenCode and Codex configs carry lazy", async () => {
		write("opencode.json", { mcp: { opencode: { type: "local", command: ["srv"], lazy: true } } });
		write(".codex/config.toml", '[mcp_servers.codex]\ncommand = "srv"\nlazy = true\n');

		expect((await discover("opencode")).opencode?.lazy).toBe(true);
		expect((await discover("codex")).codex?.lazy).toBe(true);
	});

	test("a string `enabled` turns a server off in .mcp.json as in .omp/mcp.json", async () => {
		write(".mcp.json", { mcpServers: { off: { command: "srv", enabled: "false" }, on: { command: "srv2" } } });
		expect(Object.keys((await loadAllMCPConfigs(project)).configs)).toEqual(["on"]);
	});

	test("the option reaches the config the session connects with", async () => {
		write(".mcp.json", { mcpServers: { apify: { command: "npx", lazy: true } } });
		expect((await loadAllMCPConfigs(project)).configs.apify).toMatchObject({ command: "npx", lazy: true });
	});

	test("the config schema accepts lazy on every transport and refuses a word that is no boolean", () => {
		const valid = (server: object) => isJsonSchemaValueValid(schema, { mcpServers: { apify: server } });
		for (const transport of [
			{ command: "npx" },
			{ type: "http", url: "https://example.test/mcp" },
			{ type: "sse", url: "https://example.test/sse" },
		]) {
			for (const lazy of [true, false, "true", "0", "${MCP_LAZY}", "${MCP_LAZY:-false}"]) {
				expect(valid({ ...transport, lazy })).toBe(true);
			}
			expect(valid({ ...transport, lazy: "sometimes" })).toBe(false);
			expect(valid({ ...transport, enabled: "false" })).toBe(true);
			expect(valid({ ...transport, laazy: true })).toBe(false);
		}
	});
});
