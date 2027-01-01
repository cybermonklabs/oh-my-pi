/**
 * A bash result a program parses (eval's `tool.bash`, a tool command; `AgentToolContext.programmatic`) carries the
 * command's output as printed: the notices that only tell the model something it has in details or in its own command
 * stay off it. Each row first shows the model-facing result does carry the notice, so the fixture can fail.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { bridgeValueFromToolResult } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createToolCommandHandler } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import type { ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionCustomFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool, type BashToolInput } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { resolveToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { encodeTerminalImage } from "@oh-my-pi/pi-coding-agent/utils/terminal-graphics";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { Shell } from "@oh-my-pi/pi-natives";
import { createRoot } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { extensionTheme } from "../src/ui/extensions/render-output";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

/** What eval's tool bridge and the tool command host add to the caller's context. */
const PROGRAMMATIC = { programmatic: true } as AgentToolContext;
const PAYLOAD = '{"ok":true}';
const PRINT_PAYLOAD = `printf '%s' '${PAYLOAD}'`;
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

let dir: TempDir;
let manager: AsyncJobManager | undefined;
let daemon: IsolatedDaemon;

// A bash run can start the per-user daemon: this file gets a private one and shuts it down.
beforeAll(async () => {
	daemon = await IsolatedDaemon.create();
});

beforeEach(() => {
	dir = TempDir.createSync("omp-bash-programmatic-");
	manager = undefined;
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (manager) {
		manager.cancelAll();
		await manager.dispose();
	}
	bashExecutor.releaseShellSessions(dir.path());
	await dir.remove();
});

afterAll(async () => {
	await disposeAllVmContexts();
	await daemon.dispose();
});

function makeSession(overrides: Partial<ToolSession> = {}, settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => dir.path(),
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "bashInterceptor.enabled": false, "bash.direnv": "off", ...settings }),
		getClientBridge: () => undefined,
		...overrides,
	} as ToolSession;
}

function text(result: AgentToolResult<unknown>): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** The same call as the model makes it and as a program makes it. */
async function bothWays(
	session: ToolSession,
	args: BashToolInput,
): Promise<{ model: AgentToolResult<BashToolDetails>; program: AgentToolResult<BashToolDetails> }> {
	const tool = new BashTool(session);
	const model = await tool.execute("model-call", args);
	const program = await tool.execute("program-call", args, undefined, undefined, PROGRAMMATIC);
	return { model, program };
}

describe("wall-time notice", () => {
	it.each<[string, (() => AgentToolContext) | undefined]>([
		["a session tool context", () => ({}) as AgentToolContext],
		// A session built by hand (an SDK caller) may have no tool context to give the bridge.
		["no session tool context", undefined],
	])(
		"leaves the notice off an eval cell's tool.bash result for a command over 1 s, with %s",
		async (_case, getToolContext) => {
			const bash = new BashTool(makeSession());
			const command = `sleep 1.1; ${PRINT_PAYLOAD}`;
			expect(text(await bash.execute("model-call", { command }))).toMatch(/\n\n\[took \d+\.\d{2}s\]$/);
			// A session's tools are wrapped, as a session's registry wraps them.
			const wrapped = wrapToolWithMetaNotice(bash);
			const session = makeSession({
				getToolByName: name => (name === "bash" ? (wrapped as never) : undefined),
				...(getToolContext ? { getToolContext } : {}),
			});
			const cell = await executeJs(
				`const r = await tool.bash({ command: ${JSON.stringify(command)} });
			print(JSON.stringify([JSON.parse(r.text), r.details.wallTimeMs >= 1000, r.details.wallTimeNoticeEmitted]));`,
				{ cwd: dir.path(), sessionId: `bash-programmatic-${crypto.randomUUID()}`, session, timeoutMs: 30_000 },
			);
			expect(cell.exitCode).toBe(0);
			expect(JSON.parse(cell.output.trim())).toEqual([{ ok: true }, true, false]);
		},
	);

	it("leaves the notice off a result the job-managed run hands a program", async () => {
		manager = new AsyncJobManager({});
		const { model, program } = await bothWays(makeSession({ asyncJobManager: manager }), {
			command: `sleep 1.1; ${PRINT_PAYLOAD}`,
		});
		expect(text(model)).toMatch(/\n\n\[took \d+\.\d{2}s\]$/);
		const value = bridgeValueFromToolResult("bash", {}, program);
		if (typeof value === "string" || !("text" in value) || typeof value.text !== "string") {
			throw new Error("expected the bridge value to carry text and details");
		}
		expect(JSON.parse(value.text)).toEqual({ ok: true });
		expect(program.details?.wallTimeMs).toBeGreaterThanOrEqual(1000);
		expect(program.details?.wallTimeNoticeEmitted).toBe(false);
	});

	it("leaves the notice off the stdout of bash dispatched as a tool command", async () => {
		// A session never mounts bash as a tool command (it is the transport); this mounts it by hand to reach the host.
		const inner = new BashTool(makeSession());
		const toolCommands: ToolCommandState = {
			tools: new Map([[inner.name, inner]]),
			mountedNames: new Set([inner.name]),
			builtInNames: new Set(),
			isActive: () => false,
			resolve: name => resolveToolCommand(toolCommands, name),
		};
		const handler = createToolCommandHandler({
			session: makeSession({ toolCommands, isToolActive: name => name === "bash" }),
			toolCallId: "outer-call",
			context: {} as AgentToolContext,
		});
		const result = await handler({
			name: "bash",
			argv: ["--command", `sleep 1.1; ${PRINT_PAYLOAD}`],
			cwd: dir.path(),
			stdin: "",
		});
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({ ok: true });
	});
});

describe("empty-output stand-in", () => {
	it("gives a program the empty output of a clean exit as empty text", async () => {
		const { model, program } = await bothWays(makeSession(), { command: "true" });
		expect(text(model)).toBe("(no output, exit code 0)");
		expect(text(program)).toBe("");
		expect(program.isError).toBeFalsy();
	});

	it("gives a program only the exit status of a failed command that printed nothing", async () => {
		const { model, program } = await bothWays(makeSession(), { command: "exit 3" });
		expect(text(model)).toStartWith("(no output)");
		expect(program.isError).toBe(true);
		expect(program.details?.exitCode).toBe(3);
		expect(text(program)).toBe("[exit code 3]");
	});
});

describe("ended-by-exit notice", () => {
	it("leaves the notice off a program's result of a command that ends with exit 0", async () => {
		const { model, program } = await bothWays(makeSession(), { command: `${PRINT_PAYLOAD}; exit 0` });
		expect(text(model)).toContain("[ended by exit/errexit]");
		expect(JSON.parse(text(program))).toEqual({ ok: true });
	});
});

describe("next-call reset notice", () => {
	it.each([
		["set -e", `set -e; ${PRINT_PAYLOAD}`, "set -e off"],
		["a cd", `${PRINT_PAYLOAD}; cd /`, "cwd →"],
	])("leaves the notice off a program's result of a command with %s", async (_case, command, notice) => {
		const { model, program } = await bothWays(makeSession(), { command });
		expect(text(model)).toContain(`[next call: ${notice}`);
		expect(JSON.parse(text(program))).toEqual({ ok: true });
	});
});

describe("timeout clamp notice", () => {
	it("leaves the notice off a program's result and keeps the clamp in details", async () => {
		const { model, program } = await bothWays(makeSession({}, { "tools.maxTimeout": 5 }), {
			command: PRINT_PAYLOAD,
			timeout: 10,
		});
		expect(text(model)).toContain("[timeout clamped: 10s → 5s]");
		expect(JSON.parse(text(program))).toEqual({ ok: true });
		expect(program.details?.requestedTimeoutSeconds).toBe(10);
		expect(program.details?.timeoutSeconds).toBe(5);
	});
});

describe("background job notice", () => {
	it("leaves the notice off a program's result and keeps the jobs in details", async () => {
		manager = new AsyncJobManager({});
		const { model, program } = await bothWays(makeSession({ asyncJobManager: manager }), {
			command: `${PRINT_PAYLOAD}; sleep 30 &`,
		});
		expect(text(model)).toContain("Still running:");
		expect(JSON.parse(text(program))).toEqual({ ok: true });
		expect(program.details?.backgroundJobs).toHaveLength(1);
	});
});

describe("forked-run jobs notice", () => {
	it("leaves the notice off a program's result of a run that left jobs in its fork", async () => {
		spyOn(bashExecutor, "executeBash").mockImplementation(async () => ({
			output: PAYLOAD,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: PAYLOAD.length,
			outputLines: 1,
			outputBytes: PAYLOAD.length,
			fork: { carried: true, jobs: true },
		}));
		const { model, program } = await bothWays(makeSession(), { command: PRINT_PAYLOAD });
		expect(text(model)).toContain("[jobs invisible to later bash calls' wait, jobs and %N]");
		expect(model.details?.forkJobsInvisible).toBe(true);
		expect(JSON.parse(text(program))).toEqual({ ok: true });
		expect(program.details?.forkJobsInvisible).toBe(true);
	});
});

describe("shell minimizer summary", () => {
	it.each([
		["the foreground run", false],
		["the job-managed run", true],
	])("gives a program the raw output of %s, not the minimizer's summary with its notices", async (_case, managed) => {
		if (managed) manager = new AsyncJobManager({});
		const originalText = `${PAYLOAD}\n`;
		spyOn(Shell.prototype, "run").mockImplementation(async (_options, onChunk) => {
			onChunk?.(null, originalText);
			return {
				exitCode: 0,
				cancelled: false,
				timedOut: false,
				workingDir: dir.path(),
				movedCwd: false,
				errexit: false,
				exited: false,
				outputIncomplete: false,
				jobs: [],
				minimized: {
					filter: "lint",
					text: "1 object\n",
					originalText,
					inputBytes: originalText.length,
					outputBytes: 9,
				},
			};
		});
		let nextId = 1;
		const session = makeSession({
			allocateOutputArtifact: async () => {
				const id = String(nextId++);
				return { id, path: dir.join(`${id}.log`) };
			},
			...(manager ? { asyncJobManager: manager } : {}),
		});
		const { model, program } = await bothWays(session, { command: "pnpm lint" });
		expect(text(model)).toContain("[output summarized by the lint filter");
		expect(JSON.parse(text(program))).toEqual({ ok: true });
		expect(program.details?.meta?.minimized).toBeUndefined();
	});
});

describe("image link lines", () => {
	it("gives a program the image as an image block, with no `Image saved:` line in its text", async () => {
		const frame = dir.join("image.frame");
		await Bun.write(frame, await encodeTerminalImage({ type: "image", mimeType: "image/png", data: PNG_1X1 }));
		const { model, program } = await bothWays(makeSession(), { command: `${PRINT_PAYLOAD}; cat '${frame}'` });
		expect(text(model)).toContain("Image saved: ");
		expect(model.content.some(block => block.type === "image")).toBe(true);
		expect(JSON.parse(text(program))).toEqual({ ok: true });
		expect(program.content.filter(block => block.type === "image")).toHaveLength(1);
	});

	it.skipIf(ptyUnavailable)(
		"gives a program a pty run's image as an image block, with no `Image saved:` line in its text",
		async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, cwd: dir.path() });
			try {
				const frame = dir.join("image.frame");
				await Bun.write(frame, await encodeTerminalImage({ type: "image", mimeType: "image/png", data: PNG_1X1 }));
				const bash = new BashTool(makeSession());
				const args = { command: `${PRINT_PAYLOAD}; cat '${frame}'`, pty: true, timeout: 15 };
				// An interactive session's call: the eval bridge keeps `hasUI` and `ui` when it adds `programmatic`.
				const interactive = { hasUI: true, ui: headlessUi() } as unknown as AgentToolContext;
				const model = await bash.execute("model-call", args, undefined, undefined, interactive);
				const program = await bash.execute("program-call", args, undefined, undefined, {
					...interactive,
					programmatic: true,
				});
				expect(text(model)).toContain("Image saved: ");
				expect(model.content.some(block => block.type === "image")).toBe(true);
				expect(text(program)).toContain(PAYLOAD);
				expect(text(program)).not.toContain("Image saved:");
				expect(program.content.filter(block => block.type === "image")).toHaveLength(1);
			} finally {
				resetSettingsForTest();
			}
		},
	);
});

const ptyUnavailable = process.platform === "win32" || Bun.env.PI_NO_PTY === "1" || !fs.existsSync("/bin/bash");

/** A UI whose `custom()` builds the terminal view against a 100x30 host; nothing renders to a real terminal. */
function headlessUi(): Pick<NonNullable<AgentToolContext["ui"]>, "custom"> {
	return {
		async custom<T>(factory: ExtensionCustomFactory<T>): Promise<T> {
			const { promise, resolve } = Promise.withResolvers<T>();
			const host: ExtensionUiHost = {
				requestRender() {},
				size: () => ({ columns: 100, rows: 30 }),
				suspend: run => run(),
			};
			ensureTheme();
			await createRoot(() => factory(host, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), resolve));
			return promise;
		},
	};
}
