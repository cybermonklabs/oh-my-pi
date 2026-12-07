import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { normalizeSystemPrompts } from "@oh-my-pi/pi-ai/utils";
import type { SessionManager } from "./session-manager";

/**
 * `custom` type of the entry holding the whole system prompt a main session's model call sent
 * ({@link MainSystemPromptData}): one at the first call of each launch, and one more each time the prompt changes
 * within that launch.
 */
export const MAIN_SYSTEM_PROMPT_ENTRY_TYPE = "main_system_prompt";

/** `data` of a {@link MAIN_SYSTEM_PROMPT_ENTRY_TYPE} entry. */
export interface MainSystemPromptData {
	/** The system prompt the provider received: its blocks as the provider sends them, joined with a blank line. */
	text: string;
	/** Lower-case hex SHA-256 of the UTF-8 bytes of `text` as sent, before the session store mask. */
	sha256: string;
	/** ISO-8601 UTC time the entry was made. */
	time: string;
	/** The session the call was made for. */
	sessionId: string;
	/** The launch that made the call: one per process and session id. */
	launchId: string;
}

/**
 * Records, in the session, the system prompt each primary-loop model call of a main session sends, whenever it
 * differs from the last one this launch recorded. A launch starts with the first call for a session id: a call
 * for another session id (a switch, a fork, a new session in the same process) starts a new one.
 */
export class MainSystemPromptRecorder {
	#sessionManager: Pick<SessionManager, "getSessionId" | "appendCustomEntry">;
	#sessionId: string | undefined;
	#launchId = "";
	#lastSha256: string | undefined;

	constructor(sessionManager: Pick<SessionManager, "getSessionId" | "appendCustomEntry">) {
		this.#sessionManager = sessionManager;
	}

	/**
	 * Records `systemPrompt`, the blocks of a call about to go out, as the provider normalizes them with
	 * credential redaction `redactCredentials` (the session's `secrets.enabled`).
	 */
	record(systemPrompt: readonly string[] | undefined, redactCredentials: boolean): void {
		const text = withCredentialRedaction(redactCredentials, () => normalizeSystemPrompts(systemPrompt)).join("\n\n");
		const sha256 = new Bun.CryptoHasher("sha256").update(text).digest("hex");
		const sessionId = this.#sessionManager.getSessionId();
		if (sessionId !== this.#sessionId) {
			this.#sessionId = sessionId;
			this.#launchId = Bun.randomUUIDv7();
		} else if (sha256 === this.#lastSha256) {
			return;
		}
		this.#lastSha256 = sha256;
		const data: MainSystemPromptData = {
			text,
			sha256,
			time: new Date().toISOString(),
			sessionId,
			launchId: this.#launchId,
		};
		this.#sessionManager.appendCustomEntry(MAIN_SYSTEM_PROMPT_ENTRY_TYPE, data);
	}
}
