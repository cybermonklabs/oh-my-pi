/**
 * Text print mode shows the person the warning that no message could tell an agent its lost results are gone: the
 * warning goes to stderr, as the terminal shows it in the TUI. Other IRC traffic stays off text output (control).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { warnOfUntoldLosses } from "../../src/irc/owner-report";
import { runPrintMode } from "../../src/modes/print-mode";
import { AgentRegistry, MAIN_AGENT_ID } from "../../src/registry/agent-registry";

describe("text print mode and the untold-loss warning", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		AgentRegistry.resetGlobalForTests();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	/** The main session over a mock model whose one answer runs `during` first. */
	async function mainSession(during: (session: AgentSession) => void) {
		const made: { session?: AgentSession } = {};
		const mock = createMockModel({
			handler: () => {
				if (made.session) during(made.session);
				return { content: ["ANSWER"] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
		made.session = session;
		AgentRegistry.global().register({
			id: MAIN_AGENT_ID,
			kind: "main",
			displayName: MAIN_AGENT_ID,
			status: "idle",
			session,
		});
		return session;
	}

	function captureOutput(): { stdout: string[]; stderr: string[] } {
		const stdout: string[] = [];
		const stderr: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: (err?: Error) => void) => {
			stdout.push(String(chunk));
			cb?.();
			return true;
		}) as never);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		}) as never);
		return { stdout, stderr };
	}

	it("writes the warning to stderr", async () => {
		const { stdout, stderr } = captureOutput();
		const session = await mainSession(() =>
			warnOfUntoldLosses("LostOwner", ["lost-job"], "UNTOLD-BODY: Job lost-job no longer keeps its result."),
		);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		const err = stderr.join("");
		expect(err).toContain("Warning: LostOwner could not be told that results of lost reports are gone.");
		expect(err).toContain("UNTOLD-BODY: Job lost-job no longer keeps its result.");
		expect(stdout.join("")).toBe("ANSWER\n");
	});

	it("keeps other IRC relay observations off text output (control)", async () => {
		const { stdout, stderr } = captureOutput();
		const session = await mainSession(main =>
			main.emitIrcRelayObservation({
				role: "custom",
				customType: "irc:relay",
				content: "PEER-CHATTER",
				display: true,
				timestamp: 1,
			}),
		);

		expect(await runPrintMode(session, { mode: "text", messages: ["go"] })).toBe(0);

		expect(stderr.join("")).not.toContain("PEER-CHATTER");
		expect(stdout.join("")).toBe("ANSWER\n");
	});
});
