/**
 * Long sessions for tests, generated through `SessionManager` on file storage with a compaction near their end, and
 * `AgentSession`s opened over a session file as a resume opens it. Ids and the clock are fixed while a fixture is
 * {@link deterministic}, so two runs of the same steps write the same entries.
 */
import { setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
} from "../helpers/anthropic-gateway";

/** An `AgentSession` over the session at `file`, opened from `storage`, and the requests a mock provider receives. */
export interface OpenedSession {
	session: AgentSession;
	manager: SessionManager;
	requests: MessagesRequest[];
	close(): Promise<void>;
}

/**
 * The gateway's models: claude-opus-5-5, which the replies of the generated sessions name, and claude-sonnet-4-6,
 * which a default model change can select.
 */
const GATEWAY_MODELS_YML = `${gatewayModelsYml()}      - {id: claude-sonnet-4-6, name: Claude Sonnet 4.6, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75}}\n`;

/**
 * Open the session at `file` as a resume does (`SessionManager.open`, then `createAgentSession`, which restores the
 * model the session selects and runs the readers a session runs at open) from `storage`. Every model request goes to
 * a mock provider and is kept.
 */
export async function openAgentSession(
	file: string,
	dir: string,
	storage: SessionStorage,
	options: Partial<CreateAgentSessionOptions> = {},
	reply: (turn: number) => Response = answer,
): Promise<OpenedSession> {
	await Bun.write(`${dir}/models.yml`, GATEWAY_MODELS_YML);
	const fetch = mockGatewayFetch(reply);
	const authStorage = createInMemoryAuthStorage();
	const modelRegistry = new ModelRegistry(authStorage, `${dir}/models.yml`);
	const manager =
		options.sessionManager ?? (await SessionManager.open(file, dir, storage, { suppressBreadcrumb: true }));
	let session: AgentSession;
	try {
		({ session } = await createAgentSession({
			...gatewaySessionOptions({ path: () => dir }),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			toolNames: [],
			contextFiles: [],
			skills: [],
			preloadedExtensionPaths: [],
			...options,
			// An explicitly undefined option still means the manager opened above, not a new SDK session.
			sessionManager: manager,
		}));
	} catch (error) {
		await manager.close();
		authStorage.close();
		fetch.restore();
		throw error;
	}
	return {
		session,
		manager,
		requests: fetch.requests,
		close: async () => {
			await session.dispose();
			authStorage.close();
			fetch.restore();
		},
	};
}

/** The fixed clock: 2026-11-01T00:00:00Z. */
export const FIXED_NOW = Date.UTC(2026, 10, 1);
export const KiB = 1024;
export const MiB = 1024 * KiB;

/**
 * Fix the clock at {@link FIXED_NOW} and make `crypto.randomUUID` count from `from`, so entry ids are the same in
 * every run started after this call. A run on a session written under it starts past the session's ids
 * ({@link REOPEN_IDS}), or every id it tries is taken. Returns the undo.
 */
export function deterministic(from = 0): () => void {
	setSystemTime(new Date(FIXED_NOW));
	let next = from;
	const spy = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
		next++;
		return `00000000-0000-4000-8000-${next.toString(16).padStart(12, "0")}` as `${string}-${string}-${string}-${string}-${string}`;
	});
	return () => {
		spy.mockRestore();
		setSystemTime();
	};
}

/** Where the ids of a run on a session generated under {@link deterministic} start: past every id it holds. */
export const REOPEN_IDS = 0x100000;

export function assistant(text: string, provider: string, model = "claude-opus-5-5"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: provider === "openai" ? "openai-responses" : "anthropic-messages",
		provider,
		model,
		usage: {
			input: 10,
			output: 2,
			cacheRead: 1,
			cacheWrite: 0,
			totalTokens: 13,
			cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/** Text of about `bytes` bytes, distinct per `n`. */
function filler(n: number, bytes: number): string {
	const word = `w${n} `;
	return word.repeat(Math.ceil(bytes / word.length)).slice(0, bytes);
}

/** A provider-native compaction an Anthropic model cannot replay (`canReplayRemoteCompaction`). */
export const OPENAI_NATIVE_COMPACTION = {
	openaiRemoteCompaction: {
		provider: "openai",
		replacementHistory: [{ type: "message", role: "user", content: [{ type: "input_text", text: "replayed" }] }],
		compactionItem: { type: "compaction", encrypted_content: "opaque" },
	},
};

/** What {@link generateSession} wrote. */
export interface GeneratedSession {
	file: string;
	/** The compactions on the leaf's path, oldest first. */
	compactions: string[];
	/** The first entry the newest compaction keeps. */
	cut: string;
}

/**
 * A session of about `bytes` bytes at a new file under `dir`, written through `SessionManager` on file storage:
 * request and reply messages of about 3.9 KB each and one compaction `lastBefore` bytes before the end, which keeps
 * the entries of the last 100 KB.
 */
export async function generateSession(
	dir: string,
	bytes: number,
	{ lastBefore }: { lastBefore: number },
): Promise<GeneratedSession> {
	const storage = new FileSessionStorage();
	const manager = SessionManager.create(dir, dir, storage, { suppressBreadcrumb: true });
	manager.appendModelChange("anthropic/claude-opus-5-5");
	await manager.ensureOnDisk();
	const file = manager.getSessionFile()!;
	const size = () => storage.statSync(file).size;
	/** Ids of the messages with the size the file had before each. */
	const offsets: { id: string; at: number }[] = [];
	const compactions: string[] = [];
	let cut = "";
	for (let n = 0; size() < bytes; n++) {
		const at = size();
		const message = n % 2 === 0 ? user(filler(n, 3800)) : assistant(filler(n, 3700), "anthropic");
		offsets.push({ id: manager.appendMessage(message), at });
		const written = size();
		if (compactions.length > 0 || written < bytes - lastBefore) continue;
		cut = (offsets.findLast(entry => entry.at <= written - 100 * KiB) ?? offsets[0]!).id;
		compactions.push(manager.appendCompaction("summary 1", undefined, cut, 1000));
	}
	await manager.close();
	return { file, compactions, cut };
}
