import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type PrintModeOptions, runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function printSession(cwd: string, overrides: Partial<AgentSession> = {}) {
	const prompts: string[] = [];
	const session = {
		subscribe: () => () => {},
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(cwd),
		disableStopTimeTodoReminders: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async (text: string) => {
			prompts.push(text);
		},
		getLastAssistantMessage: () => undefined,
		dispose: async () => {},
		...overrides,
	} as unknown as AgentSession;
	return { session, prompts };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode builtin exit codes", () => {
	const reauth = "/mcp reauth no-such-server-9f3a";
	const dispatches: { label: string; options: Omit<PrintModeOptions, "mode">; expected: string[]; code: number }[] = [
		{ label: "trusted reauth", options: { messages: [reauth] }, expected: [], code: 1 },
		{ label: "non-allowlisted slash input", options: { messages: ["/mcp help"] }, expected: ["/mcp help"], code: 0 },
		{ label: "merged stdin/@file reauth", options: { initialMessage: reauth }, expected: [reauth], code: 0 },
	];
	test.each(dispatches)("respects the dispatch boundary for $label", async ({ options, expected, code }) => {
		using dir = TempDir.createSync("omp-print-builtin-");
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		const { session, prompts } = printSession(dir.path());
		expect(await runPrintMode(session, { mode: "text", ...options })).toBe(code);
		expect(prompts).toEqual(expected);
		if (code === 1) expect(stderr.join("")).toContain("not found");
		else expect(stderr.join("")).not.toMatch(/not found|\/mcp list/);
	});

	test("marks a CLI builtin as input from outside the session (/compact)", async () => {
		using dir = TempDir.createSync("omp-print-compact-");
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const compactOptions: unknown[] = [];
		const { session, prompts } = printSession(dir.path(), {
			getContextUsage: () => undefined,
			compact: async (_instructions?: string, options?: unknown) => {
				compactOptions.push(options);
				return { summary: "", tokensBefore: 0 };
			},
		} as unknown as Partial<AgentSession>);
		await runPrintMode(session, { mode: "text", messages: ["/compact"] });
		expect(prompts).toEqual([]);
		expect(compactOptions).toEqual([expect.objectContaining({ origin: "outside" })]);
	});

	test("prints the answer of a builtin-started turn (/retry)", async () => {
		using dir = TempDir.createSync("omp-print-retry-");
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
			stdout.push(String(chunk));
			if (typeof callback === "function") callback(null);
			return true;
		});
		const answer = {
			role: "assistant",
			content: [{ type: "text", text: "retried answer" }],
			stopReason: "stop",
			timestamp: 1,
		} as AssistantMessage;
		const { session, prompts } = printSession(dir.path(), {
			retryWithOutcome: async () => ({
				retried: { ...answer, stopReason: "error", errorMessage: "failed" },
				ended: Promise.resolve({ kind: "reply", reply: answer }),
			}),
			getLastAssistantMessage: () => answer,
		});
		expect(await runPrintMode(session, { mode: "text", messages: ["/retry"] })).toBe(0);
		expect(prompts).toEqual([]);
		expect(stdout.join("")).toContain("retried answer");
	});
});
