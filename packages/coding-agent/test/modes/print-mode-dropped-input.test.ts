import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("print mode input the session dropped", () => {
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	/** A real session over a mock model that answers each input with its own number. */
	async function realSession() {
		const mock = createMockModel({
			handler: context => {
				const users = context.messages.filter(message => message.role === "user");
				return { content: [`ANSWER_${users.length}`] };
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
		return { session, mock };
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

	it("fails the run and prints no earlier answer when the session drops a later input", async () => {
		const { stdout, stderr } = captureOutput();
		const { session, mock } = await realSession();
		// The session starts disposing as the first input's turn ends, so the second input is dropped unserved.
		let disposing = false;
		session.subscribe(event => {
			if (event.type !== "agent_end" || disposing) return;
			disposing = true;
			session.beginDispose();
		});

		const code = await runPrintMode(session, { mode: "text", messages: ["first", "second"] });

		expect(mock.calls).toHaveLength(1);
		expect(stdout.join("")).not.toContain("ANSWER_1");
		expect(stderr.join("")).toContain("Prompt dropped before provider dispatch.");
		expect(code).toBe(1);
	});

	it("prints the last input's answer when the session serves every input", async () => {
		const { stdout } = captureOutput();
		const { session, mock } = await realSession();

		const code = await runPrintMode(session, { mode: "text", messages: ["first", "second"] });

		expect(mock.calls).toHaveLength(2);
		expect(stdout.join("")).toBe("ANSWER_2\n");
		expect(code).toBe(0);
	});
});
