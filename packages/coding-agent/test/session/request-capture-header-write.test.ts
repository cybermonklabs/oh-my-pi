/**
 * A request capture's stop and its pinned destination are header fields, which only a whole rewrite of the session
 * file carries. The session holds an unsaved change from the call that sets one until that rewrite lands, so a worker
 * stopped in between is judged to have taken an unsaved change with it, and a reopened session reads the field.
 */
import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const tempDirs: TempDir[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

function assistantMessage(text: string) {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

/** A file-backed session whose journal holds a user turn and an assistant turn, written and claimed. */
async function fileSession(): Promise<{ manager: SessionManager; sessionDir: string; sessionFile: string }> {
	const root = TempDir.createSync("@pi-capture-header-");
	tempDirs.push(root);
	const sessionDir = path.join(root.path(), "sessions");
	const manager = SessionManager.create(root.path(), sessionDir, new FileSessionStorage());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	manager.appendMessage(assistantMessage("hi"));
	await manager.flush();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	return { manager, sessionDir, sessionFile };
}

async function reopen(sessionFile: string, sessionDir: string): Promise<SessionManager> {
	const reopened = await SessionManager.open(sessionFile, sessionDir, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	managers.push(reopened);
	return reopened;
}

/** Run `change`, and report the unsaved word as the call left it and once the change settled. */
async function unsavedAround<T>(manager: SessionManager, change: () => Promise<T>) {
	const seen: boolean[] = [];
	manager.onUnsavedChange(unsaved => seen.push(unsaved));
	const settled = change();
	const atCall = manager.holdsUnsavedChange();
	const result = await settled;
	return { result, atCall, seen, after: manager.holdsUnsavedChange() };
}

it("a capture stop holds the session unsaved until its header rewrite lands, and a reopen reads the stop", async () => {
	const { manager, sessionDir, sessionFile } = await fileSession();

	const word = await unsavedAround(manager, () =>
		manager.stopRequestCapture(manager.getSessionId(), "credential-match"),
	);
	await manager.close();
	const reopened = await reopen(sessionFile, sessionDir);

	expect({ ...word, stop: reopened.getHeader()?.requestCaptureStop }).toEqual({
		result: undefined,
		atCall: true,
		seen: [true, false],
		after: false,
		stop: "credential-match",
	});
});

it("a capture destination pin holds the session unsaved until its header rewrite lands, and a reopen reads it", async () => {
	const { manager, sessionDir, sessionFile } = await fileSession();
	const destination = "gs://capture-fixture/pinned";

	const word = await unsavedAround(manager, () =>
		manager.pinRequestCaptureDestination(manager.getSessionId(), destination),
	);
	await manager.close();
	const reopened = await reopen(sessionFile, sessionDir);

	expect({ ...word, destination: reopened.getHeader()?.requestCaptureDestination }).toEqual({
		result: true,
		atCall: true,
		seen: [true, false],
		after: false,
		destination,
	});
});
