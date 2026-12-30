/**
 * A record can precede the tool result it names: the journal holds a `tool_result_prune` written before the result was
 * read back, and a window read ends between them. The `RpcClient` holds such a record, keyed by the entry it names,
 * and applies it when that entry arrives in a later reply, so the client's `messages` agree with a full read of the
 * finished journal (design 6, section 13). A record whose target never arrives stays listed in `entryPatches`.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type FakeRpcRequest, fakeRpcAgent } from "../helpers/fake-rpc-agent";

const timestamp = "2025-01-01T00:00:00.000Z";
const prune = {
	type: "custom",
	customType: "tool_result_prune",
	id: "prune",
	parentId: null,
	timestamp,
	data: { results: [{ entryId: "result", notice: "prune notice", prunedAt: 10 }] },
};

/** One tool result row, as a transcript holds it. */
function result(id: string, toolCallId: string, text: string): object {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "reviewOutput",
			isError: false,
			timestamp: 2,
			content: [{ type: "text", text }],
		},
	};
}

function header(cwd: string): object {
	return { type: "session", id: "01a1f900-0000-7000-8000-0000000000d2", cwd, version: 3, timestamp };
}

function lines(rows: readonly object[]): string {
	return rows.map(row => `${JSON.stringify(row)}\n`).join("");
}

/** The text of the tool result among `messages`. */
function resultText(messages: readonly AgentMessage[]): unknown {
	const found = messages.find(message => message.role === "toolResult");
	return found?.role === "toolResult" ? (found.content[0] as { text?: string } | undefined)?.text : undefined;
}

for (const split of [false, true]) {
	it(`the client reply agrees with a full read when a prune precedes its target (split: ${split})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-r7-target-after-prune-");
		const file = dir.join("child.jsonl");
		const storage = new FileSessionStorage();
		const target = result("result", "call", "original output");
		await storage.writeText(file, lines(split ? [header(dir.path()), prune] : [header(dir.path()), prune, target]));
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();
		const ask = async (fromByte: number) => {
			const index = agent.requests.length;
			const pending = client.getSubagentMessages({ sessionFile: file, fromByte });
			const request: FakeRpcRequest | undefined = agent.requests[index];
			if (!request) throw new Error("UNKNOWN: the client wrote no request");
			agent.reply(request, await readRpcSubagentTranscript(file, fromByte, storage));
			return pending;
		};
		const first = await ask(0);
		if (split) {
			// Control: the first reply holds no row, and lists the record whose target it has not read.
			expect(first.messages).toHaveLength(0);
			expect(first.entryPatches.map(entryPatch => entryPatch.entryId)).toEqual(["result"]);
			await fs.appendFile(file, lines([target]));
		}
		const current = split ? await ask(first.nextByte) : first;
		const complete = await readRpcSubagentTranscript(file, 0, storage);
		expect(current.reset).toBe(false);
		expect(current.messages).toHaveLength(1);
		// Control: a full read of the finished journal shows the prune notice.
		expect(resultText(complete.messages)).toBe("prune notice");
		expect(resultText(current.messages)).toBe("prune notice");
	});
}

it("a held record changes no other entry and stays listed while its target is unread", async () => {
	using dir = TempDir.createSync("@omp-fork4b-r7-target-never-");
	const file = dir.join("child.jsonl");
	const storage = new FileSessionStorage();
	await storage.writeText(file, lines([header(dir.path()), prune]));
	const agent = fakeRpcAgent();
	using client = new RpcClient({ spawn: () => agent.proc });
	await client.start();
	const ask = async (fromByte: number) => {
		const index = agent.requests.length;
		const pending = client.getSubagentMessages({ sessionFile: file, fromByte });
		const request: FakeRpcRequest | undefined = agent.requests[index];
		if (!request) throw new Error("UNKNOWN: the client wrote no request");
		agent.reply(request, await readRpcSubagentTranscript(file, fromByte, storage));
		return pending;
	};
	const first = await ask(0);
	expect(first.entryPatches.map(entryPatch => entryPatch.entryId)).toEqual(["result"]);
	await fs.appendFile(file, lines([result("other", "other-call", "other output")]));
	const second = await ask(first.nextByte);
	expect(second.messages).toHaveLength(1);
	// The record names "result", so the unrelated row keeps its own output.
	expect(resultText(second.messages)).toBe("other output");
	expect(second.entryPatches.map(entryPatch => entryPatch.entryId)).toEqual([]);
});
