/**
 * The per-run session command handler the embedded bash engine calls for a
 * mounted tool command: names it installs, how one invocation maps to stdout,
 * stderr and an exit code, and the dispatch records it reports.
 */
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createToolCommandHandler, toolCommandNames } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { extensionToolSourceInfo } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createReadToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-coding-agent-shim";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice, type OutputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import {
	resolveToolCommand,
	type ToolCommandDispatch,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TerminalGraphicsDecoder } from "@oh-my-pi/pi-coding-agent/utils/terminal-graphics";
import type { ShellCommandRequest } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { convertImageToPng } from "@oh-my-pi/pi-coding-agent/utils/png-conversion";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const flagSchema = type({ flag: "string" });

/** `fake --flag <v>`: prints `fake:<v>`, fails for `bad`, and records every argument object it ran with. */
function fakeTool(
	executed: unknown[],
	overrides: Partial<AgentTool<typeof flagSchema>> = {},
): AgentTool<typeof flagSchema> {
	return {
		name: "fake",
		label: "Fake",
		description: "Fixture tool command.",
		parameters: flagSchema,
		async execute(_id, args) {
			executed.push(args);
			if (args.flag === "bad") return { content: [{ type: "text", text: "fake failed" }], isError: true };
			return { content: [{ type: "text", text: `fake:${args.flag}` }] };
		},
		...overrides,
	};
}

function commandSession(
	tools: readonly Tool[],
	overrides: Partial<ToolSession> = {},
	stateOverrides: Pick<ToolCommandState, "mcpNamespaceThreshold"> = {},
): ToolSession {
	const toolCommands: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(tools.map(tool => tool.name)),
		builtInNames: new Set(),
		isActive: () => false,
		resolve: name => resolveToolCommand(toolCommands, name),
		...stateOverrides,
	};
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({}),
		toolCommands,
		isToolActive: name => name === "bash",
		...overrides,
	};
}

function request(name: string, argv: string[]): ShellCommandRequest {
	return { name, argv, cwd: os.tmpdir(), stdin: "" };
}

/** MCP tool `<tool> --flag <v>` of `server`: prints `<tool>:<v>` and records `{ tool, flag }`. */
function mcpTool(server: string, tool: string, executed: unknown[]) {
	return {
		...fakeTool(executed, {
			name: createMCPToolName(server, tool),
			description: `${tool} fixture.`,
			async execute(_id, args) {
				executed.push({ tool, ...args });
				return { content: [{ type: "text", text: `${tool}:${args.flag}` }] };
			},
		}),
		mcpServerName: server,
		mcpToolName: tool,
	};
}

const BIG_SERVER_TOOLS = [
	"auth_get_user",
	"auth_list_users",
	"auth_delete_user",
	"build_start",
	"build_stop",
	"build_logs",
	"ping",
];

/** Session with a 7-tool `big` server (groups `auth`, `build`, root `ping`), a 1-tool `small` server and `fake`. */
function mcpSession(executed: unknown[] = []): ToolSession {
	const tools = [
		...BIG_SERVER_TOOLS.map(tool => mcpTool("big", tool, executed)),
		mcpTool("small", "echo", executed),
		fakeTool(executed),
	];
	return commandSession(tools, {}, { mcpNamespaceThreshold: () => 2 });
}

describe("MCP commands", () => {
	it("installs one mcp-<base> command for a large server while small servers keep per-tool commands", () => {
		const names = toolCommandNames(mcpSession());
		expect(names).toEqual(expect.arrayContaining(["mcp-big", createMCPToolName("small", "echo"), "fake"]));
		const members = new Set(BIG_SERVER_TOOLS.map(tool => createMCPToolName("big", tool)));
		expect(names.filter(name => members.has(name))).toEqual([]);
	});

	it.each([[["auth", "get_user"]], [["auth_get_user"]], [["auth", "get-user"]]])(
		"runs the member tool for %j with parsed args and reports its canonical name",
		async words => {
			const executed: unknown[] = [];
			const dispatches: ToolCommandDispatch[] = [];
			const handler = createToolCommandHandler({
				session: mcpSession(executed),
				toolCallId: "call",
				onDispatch: dispatch => dispatches.push(dispatch),
			});

			const reply = await handler(request("mcp-big", [...words, "--flag", "v"]));

			expect(reply).toEqual({ stdout: "auth_get_user:v\n", stderr: "", exitCode: 0 });
			expect(executed).toEqual([{ tool: "auth_get_user", flag: "v" }]);
			expect(dispatches).toEqual([
				expect.objectContaining({
					tool: createMCPToolName("big", "auth_get_user"),
					mode: "execute",
					exitCode: 0,
					args: { flag: "v" },
				}),
			]);
		},
	);

	it("runs a root member", async () => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: mcpSession(executed), toolCallId: "call" });

		expect(await handler(request("mcp-big", ["ping", "--flag", "x"]))).toEqual({
			stdout: "ping:x\n",
			stderr: "",
			exitCode: 0,
		});
	});

	it("prints root help listing groups and root commands", async () => {
		const dispatches: ToolCommandDispatch[] = [];
		const handler = createToolCommandHandler({
			session: mcpSession(),
			toolCallId: "call",
			onDispatch: dispatch => dispatches.push(dispatch),
		});

		const reply = await handler(request("mcp-big", ["--help"]));

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout).toContain("auth: delete_user, get_user, list_users");
		expect(reply.stdout).toContain("build: logs, start, stop");
		expect(reply.stdout).toContain("ping  ping fixture.");
		expect(dispatches).toEqual([{ tool: "mcp-big", mode: "help", exitCode: 0 }]);
	});

	it("prints group help listing only that group's commands", async () => {
		const handler = createToolCommandHandler({ session: mcpSession(), toolCallId: "call" });

		const reply = await handler(request("mcp-big", ["auth", "--help"]));

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout).toContain("get_user  auth_get_user fixture.");
		expect(reply.stdout).not.toContain("logs");
	});

	it("prints a member's schema help headed by its full command path without executing", async () => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: mcpSession(executed), toolCallId: "call" });

		const reply = await handler(request("mcp-big", ["auth", "get_user", "--help"]));

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout.startsWith("mcp-big auth get_user — ")).toBe(true);
		expect(reply.stdout).toContain("--flag");
		expect(executed).toEqual([]);
	});

	it.each([
		[[], "mcp-big: missing command"],
		[["nope"], "mcp-big: unknown command `nope`"],
		[["auth"], "mcp-big auth: missing command"],
		[["auth", "nope"], "mcp-big auth: unknown command `nope`"],
	])("exits 2 for %j without executing", async (argv, message) => {
		const executed: unknown[] = [];
		const dispatches: ToolCommandDispatch[] = [];
		const handler = createToolCommandHandler({
			session: mcpSession(executed),
			toolCallId: "call",
			onDispatch: dispatch => dispatches.push(dispatch),
		});

		const reply = await handler(request("mcp-big", argv));

		expect(reply.exitCode).toBe(2);
		expect(reply.stdout).toBe("");
		expect(reply.stderr).toContain(message);
		expect(executed).toEqual([]);
		expect(dispatches).toEqual([{ tool: "mcp-big", mode: "help", exitCode: 2 }]);
	});
});

describe("toolCommandNames", () => {
	it("installs nothing without tool-command state or while bash is inactive", () => {
		const executed: unknown[] = [];
		expect(toolCommandNames(commandSession([fakeTool(executed)], { toolCommands: undefined }))).toEqual([]);
		expect(toolCommandNames(commandSession([fakeTool(executed)], { isToolActive: () => false }))).toEqual([]);
		expect(toolCommandNames(commandSession([fakeTool(executed)], { isToolActive: undefined }))).toEqual([]);
	});

	it("installs the mounted tools and the special commands while bash is active", () => {
		const names = toolCommandNames(commandSession([fakeTool([])]));
		expect(names).toEqual(expect.arrayContaining(["fake", "resolve", "reject", "propose"]));
	});
});

describe("createToolCommandHandler", () => {
	it("writes a tool's text to stdout with exit 0", async () => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: commandSession([fakeTool(executed)]), toolCallId: "call" });

		expect(await handler(request("fake", ["--flag", "v"]))).toEqual({ stdout: "fake:v\n", stderr: "", exitCode: 0 });
		expect(executed).toEqual([{ flag: "v" }]);
	});

	it("writes an error result to stderr with exit 1", async () => {
		const handler = createToolCommandHandler({ session: commandSession([fakeTool([])]), toolCallId: "call" });

		expect(await handler(request("fake", ["--flag", "bad"]))).toEqual({
			stdout: "",
			stderr: "fake failed\n",
			exitCode: 1,
		});
	});

	it("answers a usage error with exit 2 and the --help hint, without executing", async () => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: commandSession([fakeTool(executed)]), toolCallId: "call" });

		const reply = await handler(request("fake", ["--bogus", "x"]));

		expect(reply.exitCode).toBe(2);
		expect(reply.stderr).toContain("fake --help");
		expect(executed).toEqual([]);
	});

	it("prints schema-derived usage for --help without executing", async () => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: commandSession([fakeTool(executed)]), toolCallId: "call" });

		const reply = await handler(request("fake", ["--help"]));

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout).toContain("--flag");
		expect(executed).toEqual([]);
	});

	it("writes an image block to stdout as a terminal graphics frame that decodes to the same image", async () => {
		const image: ImageContent = await convertImageToPng({ type: "image", mimeType: "image/png", data: PNG_1X1 });
		const snapSchema = type({});
		const snap: AgentTool<typeof snapSchema> = {
			name: "snap",
			label: "Snap",
			description: "Returns an image.",
			parameters: snapSchema,
			async execute() {
				return { content: [{ type: "text", text: "captured" }, image] };
			},
		};
		const handler = createToolCommandHandler({ session: commandSession([snap]), toolCallId: "call" });

		const reply = await handler(request("snap", []));
		const decoder = new TerminalGraphicsDecoder();
		const text = decoder.push(reply.stdout) + decoder.finish();

		expect(reply.exitCode).toBe(0);
		expect(text.trim()).toBe("captured");
		expect(await decoder.images()).toEqual([expect.objectContaining({ mimeType: "image/png", data: image.data })]);
	});

	it("reports each invocation once, in order, with its mode and exit code", async () => {
		const dispatches: Array<[ToolCommandDispatch, number]> = [];
		const handler = createToolCommandHandler({
			session: commandSession([fakeTool([])]),
			toolCallId: "call",
			onDispatch: (dispatch, index) => dispatches.push([dispatch, index]),
		});

		await handler(request("fake", ["--help"]));
		await handler(request("fake", ["--flag", "ok"]));
		await handler(request("fake", ["--flag", "bad"]));
		await handler(request("fake", ["--bogus", "x"]));

		expect(dispatches).toEqual([
			[expect.objectContaining({ tool: "fake", mode: "help", exitCode: 0 }), 0],
			[expect.objectContaining({ tool: "fake", mode: "execute", exitCode: 0, args: { flag: "ok" } }), 1],
			[expect.objectContaining({ tool: "fake", mode: "execute", exitCode: 1, args: { flag: "bad" } }), 2],
			[expect.objectContaining({ tool: "fake", mode: "execute", exitCode: 2 }), 3],
		]);
	});

	it("reports a running tool's partial details as progress records", async () => {
		const progress: Array<[ToolCommandDispatch, number]> = [];
		const stepping = fakeTool([], {
			async execute(_id, args, _signal, onUpdate) {
				onUpdate?.({ content: [{ type: "text", text: "halfway" }], details: { step: 1 } });
				return { content: [{ type: "text", text: `fake:${args.flag}` }] };
			},
		});
		const handler = createToolCommandHandler({
			session: commandSession([stepping]),
			toolCallId: "call",
			onProgress: (dispatch, index) => progress.push([dispatch, index]),
		});

		await handler(request("fake", ["--flag", "v"]));

		expect(progress).toEqual([[expect.objectContaining({ tool: "fake", inner: { step: 1 } }), 0]]);
	});

	it("fails a name that is no longer mounted with exit 1 without executing it", async () => {
		const executed: unknown[] = [];
		const session = commandSession([fakeTool(executed)]);
		const dispatches: ToolCommandDispatch[] = [];
		const handler = createToolCommandHandler({
			session,
			toolCallId: "call",
			onDispatch: dispatch => dispatches.push(dispatch),
		});
		session.toolCommands?.mountedNames.delete("fake");

		const reply = await handler(request("fake", ["--flag", "v"]));

		expect(reply.exitCode).toBe(1);
		expect(reply.stderr).not.toBe("");
		expect(executed).toEqual([]);
		expect(dispatches).toEqual([expect.objectContaining({ tool: "fake", exitCode: 1 })]);
	});

	it("runs resolve, reject and propose through the same path and records them", async () => {
		const invocations: unknown[] = [];
		const proposals: string[] = [];
		const dispatches: ToolCommandDispatch[] = [];
		const session = commandSession([], {
			peekPendingInvoker: () => async input => {
				invocations.push(input);
				return { content: [{ type: "text", text: "invoked" }] };
			},
			peekPlanProposalHandler:
				() =>
				async (title: string): Promise<AgentToolResult<unknown>> => {
					proposals.push(title);
					return { content: [{ type: "text", text: "proposed" }] };
				},
		});
		const handler = createToolCommandHandler({
			session,
			toolCallId: "call",
			onDispatch: dispatch => dispatches.push(dispatch),
		});

		const resolved = await handler(request("resolve", ["ship it"]));
		const rejected = await handler(request("reject", ["not needed"]));
		const proposed = await handler(request("propose", ["my-plan"]));

		expect([resolved.exitCode, rejected.exitCode, proposed.exitCode]).toEqual([0, 0, 0]);
		expect(resolved.stdout).toContain("invoked");
		expect(proposed.stdout).toContain("proposed");
		expect(invocations).toEqual([
			{ action: "apply", reason: "ship it" },
			{ action: "discard", reason: "not needed" },
		]);
		expect(proposals).toEqual(["my-plan"]);
		expect(dispatches).toEqual([
			expect.objectContaining({ tool: "resolve", mode: "execute", exitCode: 0 }),
			expect.objectContaining({ tool: "reject", mode: "execute", exitCode: 0 }),
			expect.objectContaining({ tool: "propose", mode: "execute", exitCode: 0 }),
		]);
	});

	it("fails a special command with nothing to act on with exit 1", async () => {
		const dispatches: ToolCommandDispatch[] = [];
		const handler = createToolCommandHandler({
			session: commandSession([]),
			toolCallId: "call",
			onDispatch: dispatch => dispatches.push(dispatch),
		});

		const reply = await handler(request("propose", ["my-plan"]));

		expect(reply.exitCode).toBe(1);
		expect(reply.stderr).not.toBe("");
		expect(dispatches).toEqual([expect.objectContaining({ tool: "propose", exitCode: 1 })]);
	});
});

describe("createToolCommandHandler after the shell changed directory (#20271)", () => {
	const pathSchema = type({ "path?": "string", "note?": "string" });
	const pathTool = (executed: unknown[]): AgentTool<typeof pathSchema> => ({
		name: "look",
		label: "Look",
		description: "Fixture tool taking a path.",
		parameters: pathSchema,
		async execute(_id, args) {
			executed.push(args);
			return { content: [{ type: "text", text: `look:${args.path}` }] };
		},
	});
	const elsewhere = os.homedir();

	it.each([
		["refuses a relative path argument", ["--path", "src/a.ts"], elsewhere, 2],
		["runs an absolute path argument", ["--path", path.join(elsewhere, "a.ts")], elsewhere, 0],
		[
			"ignores path-shaped values of non-path arguments",
			["--path", path.join(elsewhere, "a.ts"), "--note", "./x"],
			elsewhere,
			0,
		],
		["runs a relative path from the session directory", ["--path", "src/a.ts"], os.tmpdir(), 0],
		["refuses an omitted path argument, which defaults to the session directory", ["--note", "x"], elsewhere, 2],
		["runs a host:port value, which is no filesystem path", ["--path", "localhost:8080/"], elsewhere, 0],
	])("%s", async (_name, argv, cwd, exitCode) => {
		const executed: unknown[] = [];
		const handler = createToolCommandHandler({ session: commandSession([pathTool(executed)]), toolCallId: "call" });
		const reply = await handler({ name: "look", argv, cwd, stdin: "" });
		expect(reply.exitCode).toBe(exitCode);
		expect(executed).toHaveLength(exitCode === 0 ? 1 : 0);
		if (exitCode !== 0) expect(reply.stderr).toContain("--path");
	});

	it.each([
		{ areaArgs: [], expected: "All areas: #42, #57" },
		{ areaArgs: ["--areaPath", "Fabrikam\\Web"], expected: "Web: #42" },
	])("runs an MCP search after cd with area arguments $areaArgs", async ({ areaArgs, expected }) => {
		const searchSchema = type({ query: "string", "areaPath?": "string" });
		const search = {
			name: "mcp__areafix_search",
			label: "Search",
			description: "Searches work items by area.",
			parameters: searchSchema,
			mcpServerName: "areafix",
			mcpToolName: "search",
			async execute(_id, { areaPath }) {
				const text =
					areaPath === undefined
						? "All areas: #42, #57"
						: areaPath === "Fabrikam\\Web"
							? "Web: #42"
							: "No results";
				return { content: [{ type: "text", text }] };
			},
		} satisfies AgentTool<typeof searchSchema> & { mcpServerName: string; mcpToolName: string };
		const handler = createToolCommandHandler({ session: commandSession([search]), toolCallId: "call" });
		const reply = await handler({ ...request(search.name, ["hello", ...areaArgs]), cwd: elsewhere });
		expect(reply).toEqual({ exitCode: 0, stdout: `${expected}\n`, stderr: "" });
	});

	it.each([
		["a number", { type: "integer" }, [], 0],
		["a boolean", { type: "boolean" }, [], 0],
		["a nullable number", { anyOf: [{ type: "number" }, { type: "null" }] }, [], 0],
		["a string enum", { enum: ["all", "one"] }, [], 2],
		["an array of strings", { type: "array", items: { type: "string" } }, [], 2],
		["a nullable string", { type: ["string", "null"] }, [], 2],
		["untyped", {}, [], 2],
		["a number given explicitly", { type: "number" }, ["--max-per-file", "3"], 0],
	] as const)(
		"checks a path-named field typed as %s only if it can hold a path",
		async (_name, property, args, exitCode) => {
			const executed: unknown[] = [];
			const tool: Tool = {
				name: "symbols",
				label: "Symbols",
				description: "Lists symbols.",
				parameters: { type: "object", properties: { max_per_file: property } },
				async execute(_id, received) {
					executed.push(received);
					return { content: [{ type: "text", text: "listed" }] };
				},
			};
			const handler = createToolCommandHandler({ session: commandSession([tool]), toolCallId: "call" });
			const reply = await handler({ ...request(tool.name, [...args]), cwd: elsewhere });
			expect(reply).toMatchObject({ exitCode });
			expect(executed).toHaveLength(exitCode === 0 ? 1 : 0);
		},
	);

	it("forwards the shell directory into an MCP tool's cwd marked x-omp-path: cwd", async () => {
		const received: unknown[] = [];
		const runner: Tool & { mcpServerName: string; mcpToolName: string } = {
			name: "mcp__runner_run",
			label: "Run",
			description: "Runs files relative to its cwd.",
			parameters: {
				type: "object",
				properties: { cwd: { type: "string", "x-omp-path": "cwd" }, paths: { type: "string" } },
			},
			mcpServerName: "runner",
			mcpToolName: "run",
			async execute(_id, args) {
				received.push(args);
				return { content: [{ type: "text", text: "ran" }] };
			},
		};
		const handler = createToolCommandHandler({ session: commandSession([runner]), toolCallId: "call" });
		const reply = await handler({ ...request(runner.name, ["--paths", "a.test.ts"]), cwd: elsewhere });
		expect(reply.exitCode).toBe(0);
		expect(received).toEqual([{ cwd: elsewhere, paths: "a.test.ts" }]);
	});

	it.each([
		["forwards the shell directory into a cwd marked x-omp-path: cwd", { "x-omp-path": "cwd" }, 0],
		["keeps refusing a relative path when cwd is unmarked", {}, 2],
	] as const)("%s", async (_name, marker, exitCode) => {
		const received: unknown[] = [];
		const tool: Tool = {
			name: "runner",
			label: "Runner",
			description: "Runs files relative to its cwd.",
			parameters: {
				type: "object",
				properties: { cwd: { type: "string", ...marker }, paths: { type: "string" } },
			},
			async execute(_id, args) {
				received.push(args);
				return { content: [{ type: "text", text: "ran" }] };
			},
		};
		const handler = createToolCommandHandler({ session: commandSession([tool]), toolCallId: "call" });
		const reply = await handler({ ...request("runner", ["--paths", "a.test.ts"]), cwd: elsewhere });
		expect(reply.exitCode).toBe(exitCode);
		expect(received).toEqual(exitCode === 0 ? [{ cwd: elsewhere, paths: "a.test.ts" }] : []);
	});

	it.each<[string[], string]>([
		[[], "repository root"],
		[["--path", "src/index.ts"], "src/index.ts"],
	])("runs a remote repository tool after cd with argv %j", async (argv, remotePath) => {
		const remote: Tool = {
			name: "remote",
			label: "Remote",
			description: "Looks up a path in a remote repository.",
			parameters: { type: "object", properties: { path: { type: "string", "x-omp-path": false } } },
			async execute(_id, args) {
				const selected = typeof args === "object" && args !== null && "path" in args ? args.path : undefined;
				return { content: [{ type: "text", text: `remote:${selected ?? "repository root"}` }] };
			},
		};
		const handler = createToolCommandHandler({ session: commandSession([remote]), toolCallId: "call" });
		const reply = await handler({ ...request("remote", argv), cwd: elsewhere });
		expect(reply.exitCode).toBe(0);
		expect(reply.stdout).toBe(`remote:${remotePath}\n`);
	});
});

describe("a programmatic tool command whose output the tool cut", () => {
	it.each<[string, AgentToolContext | undefined]>([
		// An agent session's context: the host marks every dispatch programmatic.
		["an agent context", {} as AgentToolContext],
		// An SDK or extension running the tool directly: no context, and the session has none to give.
		["no context", undefined],
	])("writes the cut notice to stderr and keeps it off stdout, with %s", async (_case, context) => {
		using dir = TempDir.createSync("omp-tool-command-cut-");
		// 20 files of 10 matching lines of 487 bytes: about 97 KB of matches, over grep's 50 KB byte cap.
		const line = `needle ${"x".repeat(480)}`;
		for (let i = 0; i < 20; i++) await Bun.write(dir.join(`f${i}.txt`), `${line}\n`.repeat(10));
		const session = commandSession([], { cwd: dir.path() });
		const grep = wrapToolWithMetaNotice(new GrepTool(session));
		const dispatches: ToolCommandDispatch[] = [];
		const handler = createToolCommandHandler({
			session: commandSession([grep], { cwd: dir.path() }),
			toolCallId: "call",
			context,
			onDispatch: dispatch => dispatches.push(dispatch),
		});

		const reply = await handler({
			...request("grep", ["--pattern", "needle", "--path", dir.path()]),
			cwd: dir.path(),
		});

		const meta = (dispatches[0]?.inner as { meta?: OutputMeta } | undefined)?.meta;
		expect(meta?.truncation).toBeDefined();
		const notice = formatOutputNotice(meta).trimStart();
		expect(reply.exitCode).toBe(0);
		expect(reply.stderr).toBe(`${notice}\n`);
		expect(reply.stdout).toContain("needle");
		expect(reply.stdout).not.toContain(notice.split("\n")[0]!);
	});

	/** A 4000-line file: past the page a model's `:raw` read gets, so the model sees a cut page with a notice. */
	async function writeBigFile(dir: TempDir): Promise<{ file: string; text: string }> {
		const text = Array.from({ length: 4000 }, (_, i) => `line ${i + 1}`).join("\n");
		const file = dir.join("big.txt");
		await Bun.write(file, `${text}\n`);
		return { file, text };
	}

	function readSession(cwd: string): ToolSession {
		return commandSession([], { cwd, settings: Settings.isolated({ "read.summarize.enabled": false }) });
	}

	function resultText(result: AgentToolResult<unknown>): string {
		return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	}

	it.each<[string, (tool: ReadTool) => Tool]>([
		["wrapped", tool => wrapToolWithMetaNotice(tool)],
		// Mounted as it is: no wrapper resolves the mode, so the read matches its own call id to the host's mark.
		["unwrapped", tool => tool],
	])("gives a contextless %s `read` command a large file's `:raw` bytes whole", async (_case, mount) => {
		using dir = TempDir.createSync("omp-tool-command-read-");
		const { file, text } = await writeBigFile(dir);
		const read = mount(new ReadTool(readSession(dir.path())));
		const model = await read.execute("model-call", { path: `${file}:raw` });
		expect(resultText(model)).not.toContain("line 4000");
		// An SDK or extension running the tool directly: no context, and the session has none to give.
		const handler = createToolCommandHandler({
			session: commandSession([read], { cwd: dir.path() }),
			toolCallId: "call",
		});

		const reply = await handler({ ...request("read", ["--path", `${file}:raw`]), cwd: dir.path() });

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout.trimEnd()).toBe(text);
		expect(reply.stderr).toBe("");
	});

	it.each<[string, (outer: Tool) => Promise<unknown>]>([
		// The host marks the tool command's call id; the read inside it runs under another.
		[
			"a tool command",
			outer =>
				createToolCommandHandler({ session: commandSession([outer]), toolCallId: "call" })(request("outer", [])),
		],
		[
			"a call with a programmatic context",
			outer => outer.execute("outer-call", {}, undefined, undefined, { programmatic: true } as AgentToolContext),
		],
	])("gives a read nested under another call id the model's page inside %s", async (_case, run) => {
		using dir = TempDir.createSync("omp-nested-read-");
		const { file } = await writeBigFile(dir);
		const args = { path: `${file}:raw` };
		const page = resultText(await new ReadTool(readSession(dir.path())).execute("nested-call", args));
		expect(page).not.toContain("line 4000");
		const nested = new ReadTool(readSession(dir.path()));
		let nestedText: string | undefined;
		const outerSchema = type({});
		const outer = wrapToolWithMetaNotice<AgentTool<typeof outerSchema>>({
			name: "outer",
			label: "Outer",
			description: "Reads a file through a read call of its own.",
			parameters: outerSchema,
			async execute() {
				// Not wrapped and given no context, as a tool calling another tool's class directly.
				nestedText = resultText(await nested.execute("nested-call", args));
				return { content: [{ type: "text", text: "ok" }] };
			},
		});

		await run(outer);

		expect(nestedText).toBe(page);
	});

	it("gives a legacy read tool's own read the whole file when a program makes the call", async () => {
		using dir = TempDir.createSync("omp-legacy-read-");
		const { file, text } = await writeBigFile(dir);
		// Mounted as a session mounts an extension's tool: the adapter, then the output wrapper. The definition runs its
		// read with no tool context, so only the call id carries the mode to it.
		const definition = createReadToolDefinition(dir.path());
		const runner = {
			servesToolCommandLine: () => false,
			createContext: () => ({}),
			getNativeDelegationGuidance: () => undefined,
		} as unknown as ExtensionRunner;
		const sourceInfo = extensionToolSourceInfo(definition, "<test>");
		const read = wrapToolWithMetaNotice(
			new RegisteredToolAdapter({ definition, extensionPath: "<test>", sourceInfo }, runner),
		);

		// The context of a call whose result a program parses, as the read behind a cursor edit passes it.
		const result = await read.execute("legacy-call", { path: `${file}:raw` }, undefined, undefined, {
			programmatic: true,
		} as AgentToolContext);

		expect(resultText(result).trimEnd()).toBe(text);
	});

	it("keeps an extension's own fields under details.meta out of the notice and the exit status", async () => {
		const extSchema = type({});
		const ext: AgentTool<typeof extSchema> = {
			name: "ext",
			label: "Ext",
			description: "An extension tool with its own meta fields.",
			parameters: extSchema,
			async execute() {
				return {
					content: [{ type: "text", text: "ok" }],
					details: { meta: { diagnostics: { count: 0 }, label: "mine" } },
				};
			},
		};
		const handler = createToolCommandHandler({
			session: commandSession([ext]),
			toolCallId: "call",
			context: {} as AgentToolContext,
		});

		const reply = await handler(request("ext", []));

		expect(reply.exitCode).toBe(0);
		expect(reply.stdout).toBe("ok\n");
		expect(reply.stderr).toBe("");
	});
});
