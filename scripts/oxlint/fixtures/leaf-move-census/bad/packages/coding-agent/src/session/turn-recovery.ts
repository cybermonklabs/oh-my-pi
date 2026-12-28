import type { SessionManager } from "./session-manager";

interface AssistantMessage {
	role: "assistant";
}

interface RecoveryHost {
	sessionManager: SessionManager;
	discardAssistantTurn?: (message: AssistantMessage) => void;
	dropPersistedAssistantTurn?: (message: AssistantMessage) => Promise<void>;
}

// The class the census reads is declared under another name, so the rule says it cannot see the file's movers.
class Recovery {
	constructor(readonly host: RecoveryHost) {}

	discardAssistantTurn(_message: AssistantMessage): void {
		this.host.sessionManager.branch("parent");
	}

	async dropPersistedAssistantTurn(_message: AssistantMessage): Promise<void> {}
}

export { Recovery as TurnRecovery };
