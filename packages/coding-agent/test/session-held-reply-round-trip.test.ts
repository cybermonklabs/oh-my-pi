/**
 * A call a model-call guard held sent nothing, so its reply is no provider refusal, whatever the guard's reason carries.
 * A session file keeps the reply: read back from the file (the transcript a resumed session rebuilds), the held reply
 * is still held. The control is a provider's refusal with the same text, which reads back as a refusal. (The model
 * context a resume sends leaves an empty failed reply out, so the resume's compaction check does not meet it.)
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { addModelCallGuard } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const MOCK_API_SOURCE = "test/session-held-reply-round-trip";
const REASON = "held after an earlier failure (code=cyber_policy)";

let tempDir: TempDir;
const managers: SessionManager[] = [];

beforeAll(() => {
	registerMockApi(MOCK_API_SOURCE);
	tempDir = TempDir.createSync("@pi-held-round-trip-");
});

afterEach(async () => {
	for (const manager of managers.splice(0).reverse()) await manager.close();
});

afterAll(() => {
	unregisterCustomApis(MOCK_API_SOURCE);
	tempDir.removeSync();
});

/** The reply a call to a mock model ends with: held by a guard, or the provider's own failure with `REASON`. */
async function replyOf(held: boolean): Promise<AssistantMessage> {
	const mock = createMockModel({
		id: `gpt-5.5-${held ? "held" : "refused"}`,
		handler: held ? { content: ["hi"] } : { stopReason: "error", errorMessage: REASON },
	});
	const remove = addModelCallGuard({ refuse: model => (held && model.id === mock.id ? REASON : undefined) });
	try {
		return await streamSimple(mock, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }).result();
	} finally {
		remove();
	}
}

describe("a failed reply a session file holds, read back on resume", () => {
	it.each([
		["a held call's reply stays held", true],
		["a provider's refusal stays a refusal (control)", false],
	])("%s", async (_name, held) => {
		const reply = await replyOf(held);
		expect({ held: AIError.isHeldModelCall(reply), refusal: AIError.isCyberPolicyRefusal(reply) }).toEqual({
			held,
			refusal: !held,
		});
		const dir = tempDir.path();
		const written = SessionManager.create(dir, path.join(dir, `sessions-${held ? "held" : "refused"}`));
		managers.push(written);
		written.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 });
		written.appendMessage(reply);
		await written.flush();
		const sessionFile = written.getSessionFile();
		if (!sessionFile) throw new Error("Expected the session to persist a file");

		const reopened = await SessionManager.open(sessionFile, path.dirname(sessionFile), undefined, {
			suppressBreadcrumb: true,
		});
		managers.push(reopened);

		const readBack = reopened
			.buildSessionContext({ transcript: true })
			.messages.findLast((message: AgentMessage): message is AssistantMessage => message.role === "assistant");
		expect(readBack?.errorMessage).toBe(REASON);
		expect({ held: AIError.isHeldModelCall(readBack), refusal: AIError.isCyberPolicyRefusal(readBack) }).toEqual({
			held,
			refusal: !held,
		});
	});
});
