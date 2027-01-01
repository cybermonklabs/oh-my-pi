/**
 * Contract: an extension reads the branch with its branch-local edits applied from
 * `ctx.sessionManager.getModelBranch()`. A tool result that such an edit elided holds the model's placeholder there,
 * while `getBranch()` keeps the stored original.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { type ReadonlySessionManager, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "./utilities";

const SEEN_KEY = "__modelBranchSeen";

// Records, at session start, the text of the tool result in each reader's branch.
const READER_EXTENSION = `
export default function (pi) {
	pi.on("session_start", (_event, ctx) => {
		const text = entries => {
			const result = entries.find(entry => entry.type === "message" && entry.message.role === "toolResult");
			return result?.message.content.map(part => part.text ?? "").join("");
		};
		globalThis.${SEEN_KEY} = {
			hasReader: typeof ctx.sessionManager.getModelBranch === "function",
			model: text(ctx.sessionManager.getModelBranch()),
			stored: text(ctx.sessionManager.getBranch()),
		};
	});
}
`;

const ORIGINAL = "result with a block the model has lost";
const NOTICE = "[pruned for the test]";

function output(call: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call,
		toolName: "read",
		content: [{ type: "text", text: ORIGINAL }],
		isError: false,
		timestamp: 3,
	};
}

const toolResultText = (entries: readonly SessionEntry[]): string | undefined => {
	const result = entries.find(entry => entry.type === "message" && entry.message.role === "toolResult");
	if (result?.type !== "message" || result.message.role !== "toolResult") return undefined;
	return result.message.content.map(part => (part.type === "text" ? part.text : "")).join("");
};

describe("extensions read the branch with its branch-local edits", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: TempDir;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => authStorage.close());

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-model-branch-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, SEEN_KEY);
		resetSettingsForTest();
		tempDir.removeSync();
	});

	it("shows a pruned tool result as pruned in getModelBranch and as stored in getBranch", async () => {
		const manager = SessionManager.inMemory(tempDir.path());
		manager.appendMessage({ role: "user", content: "read it", timestamp: 1 });
		manager.appendMessage({
			...assistantMsg(""),
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } }],
			stopReason: "toolUse",
		});
		const result = manager.appendMessage(output("call-1"));
		await manager.appendShakeDelta({
			at: 10,
			ops: [{ kind: "prune", entryId: result, toolCallId: "call-1", notice: NOTICE }],
		});
		// The type extensions get lists the reader.
		const reader: ReadonlySessionManager = manager;
		expect(toolResultText(reader.getModelBranch())).toBe(NOTICE);
		expect(toolResultText(reader.getBranch())).toBe(ORIGINAL);

		const extensionPath = tempDir.join("model-branch-reader.ts");
		await Bun.write(extensionPath, READER_EXTENSION);
		const loaded = await loadExtensions([extensionPath], tempDir.path());
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, tempDir.path(), manager, modelRegistry);
		await runner.emit({ type: "session_start" });

		expect(Reflect.get(globalThis, SEEN_KEY)).toEqual({
			hasReader: true,
			model: NOTICE,
			stored: ORIGINAL,
		});
	});
});
