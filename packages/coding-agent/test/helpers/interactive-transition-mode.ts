/**
 * A real `InteractiveMode` over a real `AgentSession`, for rows that drive a session transition through the TUI
 * (a slash command, a selector, an extension command) and assert what the user is shown, in order.
 */
import { spyOn, vi } from "bun:test";
import * as path from "node:path";
import * as core from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { ShowStatusOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./agent-session-setup";

/** The user turns of the journal `createMode({ extensions: true })` writes, each with an answer after it. */
export const FIRST_TURN = "First turn";
export const LATER_TURN = "Later turn";
/** The answer to {@link FIRST_TURN}. */
export const FIRST_ANSWER = "First answer";
/** When each turn of that journal was sent: a transcript turn action finds its message by role and time. */
export const TURN_AT = { [FIRST_TURN]: 1_000, [LATER_TURN]: 3_000 } as const;

/**
 * `modelFallback`: a switch into a session whose saved model is missing keeps the current model and warns, as an
 * interactive session with `retry.modelFallback` does. `extensions`: the session has an extension runner, and its
 * journal is on disk with two turns, so an extension command, a slash command or a selector can move it.
 * `settings`: the session's settings beyond these, for a transition that needs one (a handoff keeps a short tail).
 */
export async function createMode(
	opts: {
		flushFails?: boolean;
		modelFallback?: boolean;
		extensions?: boolean;
		settings?: Readonly<Record<string, unknown>>;
	} = {},
): Promise<{
	mode: InteractiveMode;
	session: AgentSession;
	extensionRunner?: ExtensionRunner;
	cleanup: () => Promise<void>;
}> {
	resetSettingsForTest();
	const tempDir = TempDir.createSync("@pi-interactive-transition-");
	await Settings.init({ inMemory: true, cwd: tempDir.path() });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		...(opts.modelFallback ? { "retry.modelFallback": true } : {}),
		...opts.settings,
	});

	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");

	const initialTools = await createTools(
		{ cwd: tempDir.path(), hasUI: false, getSessionFile: () => null, getSessionSpawns: () => "*", settings },
		["read"],
	);
	const toolRegistry = new Map<string, Tool>(initialTools.map(tool => [tool.name, tool] as const));
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
	if (opts.extensions) {
		sessionManager.appendMessage({ role: "user", content: FIRST_TURN, timestamp: TURN_AT[FIRST_TURN] });
		sessionManager.appendMessage({ ...createAssistantMessage(FIRST_ANSWER), timestamp: 2_000 });
		sessionManager.appendMessage({ role: "user", content: LATER_TURN, timestamp: TURN_AT[LATER_TURN] });
		sessionManager.appendMessage({ ...createAssistantMessage("Later answer"), timestamp: 4_000 });
		await sessionManager.ensureOnDisk();
	}
	const extensionRunner = opts.extensions
		? new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry)
		: undefined;
	const session = new AgentSession({
		agent: new core.Agent({
			initialState: { model, systemPrompt: ["Test"], tools: initialTools, messages: [] },
		}),
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry,
		extensionRunner,
		allowSessionModelFallback: opts.modelFallback,
		rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
	});
	const mode = new InteractiveMode(session, "test");
	// Subscribed as a running TUI is, so a notice the session emits reaches the lines a row asserts on: a failure the
	// session both hands its caller and emits shows twice. The rows never start the terminal, so the mode counts as
	// past its init, and a session event goes to its handler rather than into init.
	mode.isInitialized = true;
	mode.eventController.subscribeToAgent();
	vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
	vi.spyOn(mode, "ensureLoadingAnimation").mockImplementation(() => {});
	mode.ui.requestRender = vi.fn();

	// Make settings.flush fail or succeed as configured.
	vi.spyOn(mode.settings, "flush").mockImplementation(async () => {
		if (opts.flushFails) throw new Error("disk full");
	});

	return {
		mode,
		session,
		extensionRunner,
		cleanup: async () => {
			mode.unsubscribe?.();
			resetSettingsForTest();
			authStorage.close();
			await tempDir.remove();
		},
	};
}

/** A journal `<id>.jsonl` beside the session's own, with one user turn, saved with `model` when given. */
export async function writeTarget(session: AgentSession, id: string, model?: string): Promise<string> {
	const file = path.join(session.sessionManager.getSessionDir(), `${id}.jsonl`);
	const timestamp = "2026-06-01T00:00:00.000Z";
	const header = { type: "session", version: 3, id, timestamp, cwd: session.sessionManager.getCwd() };
	const modelChange = model
		? [{ type: "model_change", id: "model", parentId: null, timestamp, model, role: "default" }]
		: [];
	const turn = {
		type: "message",
		id: "user",
		parentId: model ? "model" : null,
		timestamp,
		message: { role: "user", content: "Target turn", timestamp: Date.parse(timestamp) },
	};
	await Bun.write(file, `${[header, ...modelChange, turn].map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return file;
}

/** The id of the journal entry whose message says `text`. */
export function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected an entry that says ${text}`);
	return entry.id;
}

/** A step of a caller's work after a transition that {@link surfaceOf} stubs, and that {@link failNextStep} can fail. */
export type SurfaceStep = "present" | "renderInitialMessages" | "reloadTodos";

const failingSteps = new WeakMap<InteractiveMode, Map<SurfaceStep, Error>>();

/**
 * The next `step` of `mode` under {@link surfaceOf} fails with `message` once it is shown: the transcript render or the
 * todo reload rejects, or the mount throws, as one that cannot finish does.
 */
export function failNextStep(mode: InteractiveMode, step: SurfaceStep, message: string): void {
	let steps = failingSteps.get(mode);
	if (!steps) {
		steps = new Map();
		failingSteps.set(mode, steps);
	}
	steps.set(step, new Error(message));
}

function failIfAsked(mode: InteractiveMode, step: SurfaceStep): void {
	const error = failingSteps.get(mode)?.get(step);
	if (!error) return;
	failingSteps.get(mode)?.delete(step);
	throw error;
}

/**
 * What the user is shown from now on, in order: each transcript render or reset (with the journal the session runs
 * then), each mount of new chat content, and each status, warning and error line. `onShown` sees each line as it is
 * shown, and a status's options with it, so a row can take a status's action or wait for a line.
 */
export function surfaceOf(
	mode: InteractiveMode,
	session: AgentSession,
	onShown?: (line: string, options?: ShowStatusOptions) => void,
): string[] {
	const seen: string[] = [];
	const show = (line: string, options?: ShowStatusOptions) => {
		seen.push(line);
		onShown?.(line, options);
	};
	vi.spyOn(mode, "renderInitialMessages").mockImplementation(async () => {
		show(`render: ${session.sessionFile}`);
		failIfAsked(mode, "renderInitialMessages");
	});
	vi.spyOn(mode, "resetTranscript").mockImplementation(() => {
		show(`reset transcript: ${session.sessionFile}`);
	});
	vi.spyOn(mode, "present").mockImplementation(() => {
		show("present");
		failIfAsked(mode, "present");
	});
	vi.spyOn(mode, "reloadTodos").mockImplementation(async () => {
		failIfAsked(mode, "reloadTodos");
	});
	vi.spyOn(mode, "showStatus").mockImplementation((message, options) => {
		show(`status: ${message}`, options);
	});
	vi.spyOn(mode, "showWarning").mockImplementation(message => {
		show(`warning: ${message}`);
	});
	vi.spyOn(mode, "showError").mockImplementation(message => {
		show(`error: ${message}`);
	});
	return seen;
}

/** Fail Bash's settle of each transition that commits from now on, a step after the commit of all but a reset. */
export function failBashSettleAtCommit(): void {
	const finish = BashRunner.prototype.finishSessionTransition;
	spyOn(BashRunner.prototype, "finishSessionTransition").mockImplementation(function (
		this: BashRunner,
		...args: Parameters<BashRunner["finishSessionTransition"]>
	) {
		if (args[1]) throw new Error("injected failure after the commit");
		return finish.apply(this, args);
	});
}
