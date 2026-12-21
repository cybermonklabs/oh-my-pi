import { afterEach, beforeAll, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { OmfgController } from "@oh-my-pi/pi-coding-agent/modes/controllers/omfg-controller";
import {
	HistoryGuardRevokedError,
	SessionHistoryNotLoadedError,
} from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { Container, type TUI } from "@oh-my-pi/pi-tui";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { clearCache, readDirEntries } from "@oh-my-pi/pi-coding-agent/capability/fs";

const PROJECT_OPTION = "This project (.omp/rules)";

const usage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface RunEphemeralTurnArgs {
	promptText: string;
	dedupeReply?: boolean;
	onTextDelta?: (delta: string) => void;
	signal?: AbortSignal;
}

interface RunEphemeralTurnResult {
	replyText: string;
	assistantMessage: AssistantMessage;
}

type RunEphemeralTurn = (args: RunEphemeralTurnArgs) => Promise<RunEphemeralTurnResult>;
type AddRule = (rule: Rule) => boolean;
type ShowHookSelector = (title: string, options: string[]) => Promise<string | undefined>;
type ShowHookConfirm = (title: string, message: string) => Promise<boolean>;
type ShowHookInput = (title: string, placeholder?: string) => Promise<string | undefined>;

interface HarnessOptions {
	runEphemeralTurn: RunEphemeralTurn;
	messages?: AgentMessage[];
	hasModel?: boolean;
	selectorChoice?: string | undefined;
	selectorChoices?: Array<string | undefined>;
	inputChoice?: string | undefined;
	confirmResult?: boolean;
}

interface Harness {
	ctx: InteractiveModeContext;
	container: Container;
	projectDir: string;
	agentDir: string;
	ttsrAddRule: Mock<AddRule>;
	showHookSelector: Mock<ShowHookSelector>;
	showHookConfirm: Mock<ShowHookConfirm>;
	showHookInput: Mock<ShowHookInput>;
}

const tempRoots: string[] = [];

function createAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createMatchingMessages(): AgentMessage[] {
	return [
		createAssistantMessage([
			{
				type: "toolCall",
				id: "call-1",
				name: "edit",
				arguments: { path: "src/example.ts", content: "const value: any = input;" },
			},
		]),
	];
}

async function createHarness(options: HarnessOptions): Promise<Harness> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omfg-controller-"));
	tempRoots.push(root);
	const projectDir = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(projectDir, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true });

	const ttsrAddRule = vi.fn<AddRule>(() => true);
	const selectorChoices = [...(options.selectorChoices ?? [options.selectorChoice ?? PROJECT_OPTION])];
	const showHookSelector = vi.fn<ShowHookSelector>(async () => selectorChoices.shift());
	const showHookConfirm = vi.fn<ShowHookConfirm>(async () => options.confirmResult ?? true);
	const showHookInput = vi.fn<ShowHookInput>(async () => options.inputChoice);
	const session = {
		model: options.hasModel === false ? undefined : { provider: "anthropic", id: "claude-sonnet-4-5" },
		runEphemeralTurn: options.runEphemeralTurn,
		messages: options.messages ?? [],
		agent: { state: { tools: [] } },
		ruleJudge: () => undefined,
		ttsrManager: { addRule: ttsrAddRule },
	} as unknown as InteractiveModeContext["session"];
	const container = new Container();
	const ctx = {
		ui: { requestRender: vi.fn() } as unknown as TUI,
		omfgContainer: container,
		session,
		sessionManager: { getCwd: () => projectDir } as unknown as InteractiveModeContext["sessionManager"],
		settings: { getAgentDir: () => agentDir } as unknown as InteractiveModeContext["settings"],
		showStatus: vi.fn(),
		showError: vi.fn(),
		showHookInput,
		showHookSelector,
		showHookConfirm,
	} as unknown as InteractiveModeContext;
	return { ctx, container, projectDir, agentDir, ttsrAddRule, showHookSelector, showHookConfirm, showHookInput };
}

beforeAll(async () => {
	await initTheme();
});

afterEach(async () => {
	vi.restoreAllMocks();
	clearCache();
	while (tempRoots.length > 0) {
		const root = tempRoots.pop();
		if (root) {
			await removeWithRetries(root);
		}
	}
});

describe("OmfgController", () => {
	it.each([SessionHistoryNotLoadedError, HistoryGuardRevokedError])(
		"shows %p from rule generation after its panel is dismissed",
		async GuardError => {
			const turn = Promise.withResolvers<RunEphemeralTurnResult>();
			const harness = await createHarness({ runEphemeralTurn: () => turn.promise });
			const controller = new OmfgController(harness.ctx);
			await controller.start("stop this");
			controller.handleEscape();
			const error = new GuardError("generate a rule");

			turn.reject(error);
			await turn.promise.catch(() => {});

			expect(harness.container.children).toHaveLength(0);
			expect(harness.ctx.showError).toHaveBeenCalledWith(expect.stringContaining(error.message));
		},
	);

	it.each([SessionHistoryNotLoadedError, HistoryGuardRevokedError])(
		"reports %p to the owner without changing a newer rule panel",
		async GuardError => {
			const first = Promise.withResolvers<RunEphemeralTurnResult>();
			const second = Promise.withResolvers<RunEphemeralTurnResult>();
			const turns = [first.promise, second.promise];
			const harness = await createHarness({ runEphemeralTurn: () => turns.shift()! });
			const controller = new OmfgController(harness.ctx);
			await controller.start("first complaint");
			await controller.start("newer complaint");
			const newerPanel = Bun.stripANSI(harness.container.render(300).join("\n"));
			const error = new GuardError("generate the first rule");

			first.reject(error);
			await first.promise.catch(() => {});

			expect(harness.ctx.showError).toHaveBeenCalledWith(expect.stringContaining(error.message));
			expect(Bun.stripANSI(harness.container.render(300).join("\n"))).toBe(newerPanel);
			controller.dispose();
			second.reject(new DOMException("Rule generation cancelled", "AbortError"));
			await second.promise.catch(() => {});
		},
	);

	it.each([SessionHistoryNotLoadedError, HistoryGuardRevokedError])(
		"reports %p to the owner when the active rule request is aborted",
		async GuardError => {
			const turn = Promise.withResolvers<RunEphemeralTurnResult>();
			let signal: AbortSignal | undefined;
			const harness = await createHarness({
				runEphemeralTurn: args => {
					signal = args.signal;
					return turn.promise;
				},
			});
			const controller = new OmfgController(harness.ctx);
			await controller.start("stop this");
			Object.defineProperty(signal!, "aborted", { value: true });
			const error = new GuardError("generate a rule");

			turn.reject(error);
			await turn.promise.catch(() => {});

			expect(harness.ctx.showError).toHaveBeenCalledWith(expect.stringContaining(error.message));
			expect(Bun.stripANSI(harness.container.render(300).join("\n"))).not.toContain(error.message);
			controller.dispose();
		},
	);

	it.each([SessionHistoryNotLoadedError, HistoryGuardRevokedError])(
		"keeps %p visible in the active rule panel",
		async GuardError => {
			const turn = Promise.withResolvers<RunEphemeralTurnResult>();
			const harness = await createHarness({ runEphemeralTurn: () => turn.promise });
			const controller = new OmfgController(harness.ctx);
			await controller.start("stop this");
			const error = new GuardError("generate a rule");

			turn.reject(error);
			await turn.promise.catch(() => {});

			expect(Bun.stripANSI(harness.container.render(300).join("\n"))).toContain(error.message);
			controller.dispose();
		},
	);

	it("keeps ordinary cancellation of a dismissed rule panel quiet", async () => {
		const turn = Promise.withResolvers<RunEphemeralTurnResult>();
		const harness = await createHarness({ runEphemeralTurn: () => turn.promise });
		const controller = new OmfgController(harness.ctx);
		await controller.start("stop this");
		controller.handleEscape();

		turn.reject(new DOMException("Rule generation cancelled", "AbortError"));
		await turn.promise.catch(() => {});

		expect(harness.ctx.showError).not.toHaveBeenCalled();
		expect(harness.container.children).toHaveLength(0);
	});

	it("guards empty complaints and missing models before model calls", async () => {
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async () => ({
			replyText: "n/a",
			assistantMessage: createAssistantMessage([{ type: "text", text: "n/a" }]),
		}));
		const emptyHarness = await createHarness({ runEphemeralTurn });
		await new OmfgController(emptyHarness.ctx).start("   ");
		expect(runEphemeralTurn).not.toHaveBeenCalled();
		expect(emptyHarness.ctx.showStatus).toHaveBeenCalledWith("Usage: /omfg <complaint>");

		const missingModelHarness = await createHarness({ runEphemeralTurn, hasModel: false });
		await new OmfgController(missingModelHarness.ctx).start("anything");
		expect(runEphemeralTurn).not.toHaveBeenCalled();
		expect(missingModelHarness.ctx.showError).toHaveBeenCalledWith("No active model available for /omfg.");
	});

	it("clears the panel and aborts the inner request on Escape", async () => {
		let signal: AbortSignal | undefined;
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async args => {
			signal = args.signal;
			return Promise.withResolvers<RunEphemeralTurnResult>().promise;
		});
		const harness = await createHarness({ runEphemeralTurn, messages: createMatchingMessages() });
		const controller = new OmfgController(harness.ctx);

		await controller.start("stop this");

		expect(harness.container.children).toHaveLength(1);
		expect(controller.handleEscape()).toBe(true);
		expect(harness.container.children).toHaveLength(0);
		expect(signal?.aborted).toBe(true);
		expect(controller.hasActiveRequest()).toBe(false);
		expect(await Bun.file(path.join(harness.projectDir, ".omp", "rules", "ts-no-any.md")).exists()).toBe(false);
	});

	it("invalidates the discovery cache after saving so rediscovery observes the new rule", async () => {
		clearCache();
		const runEphemeralTurn = vi.fn<RunEphemeralTurn>(async () => ({
			replyText: JSON.stringify({
				name: "ts-no-any",
				description: "No any in TS edits",
				condition: ": any",
				scope: ["tool:edit(*.ts)", "tool:write(*.ts)"],
				body: "Use `unknown` instead.",
			}),
			assistantMessage: createAssistantMessage([{ type: "text", text: "done" }]),
		}));
		const harness = await createHarness({
			runEphemeralTurn,
			messages: createMatchingMessages(),
			selectorChoice: PROJECT_OPTION,
		});
		const rulesDir = path.join(harness.projectDir, ".omp", "rules");

		// Warm the discovery cache with the pre-save (absent) directory snapshot, the
		// state the mid-session rule rediscovery would read on the next prompt rebuild.
		expect(await readDirEntries(rulesDir)).toHaveLength(0);

		// #registerLive() calls ttsrManager.addRule right after the write + cache
		// invalidation, so resolving on it awaits the real save signal (no timers).
		const registered = Promise.withResolvers<void>();
		harness.ttsrAddRule.mockImplementation(() => {
			registered.resolve();
			return true;
		});

		await new OmfgController(harness.ctx).start("stop using any");
		await registered.promise;

		const savedRuleFile = path.join(rulesDir, "ts-no-any.md");
		expect(await Bun.file(savedRuleFile).exists()).toBe(true);
		expect(harness.ttsrAddRule).toHaveBeenCalled();
		// Without the post-write invalidation the cache would still serve the empty
		// snapshot, and `replaceTtsrRules` would evict the freshly registered rule.
		expect((await readDirEntries(rulesDir)).map(entry => entry.name)).toContain("ts-no-any.md");
	});
});
