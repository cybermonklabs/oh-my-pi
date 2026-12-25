/**
 * The interactive mode's signal teardown marks the session disposing, saves the draft and disposes `/btw` before it
 * disposes the session. When `/btw` cannot save its history, or its save times out, the teardown stops there, before
 * the session's dispose. A typed prompt whose preparation returns after the teardown began still ends then, by its own
 * call: the session hands it back with its follow-ups, as Esc does, on a SIGTERM as on a SIGINT. The `/btw` failure
 * still rejects the teardown.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as utils from "@oh-my-pi/pi-utils";
import { getProjectDir, postmortem, setProjectDir, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal } from "./helpers/mode-terminal";
import { disableStartupChrome } from "./helpers/Ucodingagen27";

/** What `BtwController.flush` rejects with after a failed history write, and when that write outlasts its deadline. */
const SAVE_FAILED =
	"BTW history could not be saved: disk full. The session operation was stopped; retry after fixing storage. Unsaved answers remain in /btw.";
const SAVE_TIMED_OUT =
	"BTW history is still being saved. The session operation was stopped; retry when storage responds.";

/** Each quit, with each `/btw` failure, for a prompt alone and with a follow-up. */
const CASES = [
	{ quit: "a SIGTERM", reason: postmortem.Reason.SIGTERM },
	{ quit: "a SIGINT", reason: postmortem.Reason.SIGINT },
].flatMap(signal =>
	(["cannot save it", "times out saving it"] as const).flatMap(btw =>
		[undefined, ["typed second"]].map(followUps => ({
			...signal,
			btw,
			list: followUps ? "and its follow-up" : "alone",
			followUps,
		})),
	),
);

async function startMode(session: AgentSession): Promise<InteractiveMode> {
	const mode = new InteractiveMode(
		session,
		"test",
		undefined,
		undefined,
		undefined,
		undefined,
		createModeTerminal({ columns: 200, rows: 60 }).frame,
	);
	spyOn(mode, "showHookConfirm").mockResolvedValue(true);
	await mode.init({ suppressWelcomeIntro: true });
	return mode;
}

describe("InteractiveMode signal teardown while /btw cannot save its history", () => {
	let tmp: string;
	let originalProject: string;
	let cleanup = new AsyncDisposableStack();

	beforeEach(async () => {
		tmp = path.join(os.tmpdir(), `omp-signal-teardown-btw-${Snowflake.next()}`);
		await fs.mkdir(tmp, { recursive: true });
		originalProject = getProjectDir();
		setProjectDir(tmp);
		spyOn(utils, "getConfigRootDir").mockReturnValue(tmp);
		resetSettingsForTest();
		await initTheme();
		await Settings.init({ inMemory: true, cwd: tmp });
	});

	afterEach(async () => {
		const used = cleanup;
		cleanup = new AsyncDisposableStack();
		await used.disposeAsync();
		vi.restoreAllMocks();
		resetSettingsForTest();
		setProjectDir(originalProject);
		AgentStorage.close();
		HistoryStorage.close();
		closeSessionIndex();
		closeModelCache();
		await fs.rm(tmp, { recursive: true, force: true });
	});

	it.each(CASES)(
		"hands a typed prompt $list back during $quit's teardown when /btw $btw",
		async ({ reason, btw, followUps }) => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected the bundled Anthropic model");
			const sessionManager = SessionManager.create(tmp, tmp);
			const auth = cleanup.adopt(createInMemoryAuthStorage(), storage => storage.close());
			auth.keys.setRuntime("anthropic", "test-key");
			const mock = createMockModel({ handler: () => ({ content: ["answered"] }) });
			const session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					convertToLlm,
					initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
					streamFn: mock.stream,
				}),
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				modelRegistry: new ModelRegistry(auth),
			});
			cleanup.defer(() => session.dispose());
			disableStartupChrome(session.settings);
			// The teardown a signal runs: the callback the mode registers for it, kept from the process's own list.
			const teardowns: Array<(reason: postmortem.Reason) => void | Promise<void>> = [];
			const register = postmortem.register;
			spyOn(postmortem, "register").mockImplementation((id, callback, options) => {
				if (id !== "session-teardown") return register(id, callback, options);
				teardowns.push(callback);
				return () => {};
			});
			const mode = await startMode(session);
			cleanup.defer(() => mode.stop());
			const [teardown] = teardowns;
			if (!teardown) throw new Error("Expected the mode to register its signal teardown");
			const handedBack: DroppedPrompt[] = [];
			session.setPromptDropped(prompt => handedBack.push(prompt));
			await session.prompt("first task");
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session file");

			// An await no abort ends holds the prompt's first preparation, as a memory backend's can.
			const preparing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let held = false;
			const applyPendingPrompt = session.applyPendingPrompt.bind(session);
			spyOn(session, "applyPendingPrompt").mockImplementation(async pending => {
				if (pending === "stored prompt first request" && !held) {
					held = true;
					preparing.resolve();
					await release.promise;
				}
				return applyPendingPrompt(pending);
			});
			cleanup.defer(() => release.resolve());
			const prompting = session.prompt("typed while quitting", { followUps }).catch(() => false);
			await preparing.promise;
			// `/btw` is disposed once the teardown has begun disposal and saved the draft: the preparation returns
			// then, and the history write fails, or outlasts its deadline.
			spyOn(BtwController.prototype, "flush").mockImplementation(async () => {
				release.resolve();
				await prompting;
				if (btw === "times out saving it") await withTimeout(new Promise<void>(() => {}), 10, SAVE_TIMED_OUT);
				throw new Error(SAVE_FAILED);
			});
			const teardownError = await Promise.resolve(teardown(reason)).then(
				() => undefined,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			const handedBackByTheTeardown = handedBack.map(prompt => ({
				text: prompt.text,
				followUps: prompt.followUps ?? [],
			}));
			await session.dispose();
			const saved = await SessionManager.open(file);
			try {
				const transcript = saved.getBranch().flatMap(entry => {
					if (entry.type !== "message" || entry.message.role !== "user") return [];
					const { content } = entry.message;
					return [
						typeof content === "string" ? content : content.map(p => (p.type === "text" ? p.text : "")).join(""),
					];
				});
				expect({
					teardownError,
					handedBack: handedBackByTheTeardown,
					transcript,
					requests: mock.calls.length,
				}).toEqual({
					teardownError: btw === "times out saving it" ? SAVE_TIMED_OUT : SAVE_FAILED,
					handedBack: [{ text: "typed while quitting", followUps: followUps ?? [] }],
					transcript: ["first task"],
					requests: 1,
				});
			} finally {
				await saved.close();
			}
		},
		60_000,
	);
});
