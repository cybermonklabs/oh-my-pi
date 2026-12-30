/**
 * The RPC clients keep journal order (design 6, section 13): the server's subagent transcript read
 * (`get_subagent_messages`) applies a window's `entry_patch` and `tool_result_prune` records in file order, and the
 * Python SDK client and the TypeScript `RpcClient` keep that order when they apply the records of a reply again, and
 * return a prune whose tool result an earlier reply returned as the patch that blanks it, in file order with patches.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { entryAcceptsPatch, setPatchedFields } from "@oh-my-pi/pi-utils/entry-patches";
import { type FakeRpcRequest, fakeRpcAgent } from "../helpers/fake-rpc-agent";

const readWithSdk = `
import json, sys
from omp_rpc import RpcClient

class Client(RpcClient):
    def _command(self, command, params, *, timeout=None):
        assert command == "get_subagent_messages", command
        return json.loads(sys.argv[1])

view = Client().get_subagent_messages(session_file="child.jsonl")
entry = next(row for row in view.entries if row.get("id") == "result")
message = next(row for row in view.messages if row.get("role") == "toolResult")
print(json.dumps({"entry": entry["message"]["content"][0]["text"], "message": message["content"][0]["text"]}))
`;
/** Two replies: the caller holds the first reply's entries and applies the second reply's patches to them. */
const readPagesWithSdk = `
import json, sys
from omp_rpc import RpcClient
from omp_rpc.entry_patches import entry_accepts_patch, set_patched_fields

replies = [json.loads(sys.argv[1]), json.loads(sys.argv[2])]

class Client(RpcClient):
    def _command(self, command, params, *, timeout=None):
        assert command == "get_subagent_messages", command
        return replies.pop(0)

client = Client()
first = client.get_subagent_messages(session_file="child.jsonl")
second = client.get_subagent_messages(session_file="child.jsonl", from_byte=first.next_byte)
held = {row["id"]: row for row in first.entries if row.get("type") != "session"}
for patch in second.entry_patches:
    target = held.get(patch["entryId"])
    if target is not None and entry_accepts_patch(target, patch):
        set_patched_fields(target, patch)
message = next(row for row in first.messages if row.get("role") == "toolResult")
print(json.dumps({"entry": held["result"]["message"]["content"][0]["text"], "message": message["content"][0]["text"]}))
`;
const sdk = path.resolve(import.meta.dir, "../../../../sdk/python/omp-rpc/src");
const timestamp = "2025-01-01T00:00:00.000Z";
const patch = (text: string) => ({
	type: "custom",
	customType: "entry_patch",
	id: `patch-${text.length}`,
	parentId: "result",
	timestamp,
	data: { patches: [{ entryId: "result", message: { content: [{ type: "text", text }] } }] },
});
const prune = {
	type: "custom",
	customType: "tool_result_prune",
	id: "prune",
	parentId: "result",
	timestamp,
	data: { results: [{ entryId: "result", notice: "prune notice", prunedAt: 10 }] },
};

function head(cwd: string): object[] {
	return [
		{ type: "session", id: "01a1f900-0000-7000-8000-0000000000d1", cwd, version: 3, timestamp },
		{
			type: "message",
			id: "result",
			parentId: null,
			timestamp,
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "reviewOutput",
				isError: false,
				timestamp: 2,
				content: [{ type: "text", text: "original output" }],
			},
		},
	];
}

function lines(rows: readonly object[]): string {
	return rows.map(row => `${JSON.stringify(row)}\n`).join("");
}

function python(script: string, ...replies: unknown[]): unknown {
	const read = Bun.spawnSync(["python3", "-B", "-c", script, ...replies.map(reply => JSON.stringify(reply))], {
		env: { ...process.env, PYTHONPATH: sdk },
		stdout: "pipe",
		stderr: "pipe",
	});
	if (read.exitCode !== 0)
		throw new Error(`UNKNOWN: Python RPC probe exited ${read.exitCode}: ${read.stderr.toString()}`);
	return JSON.parse(read.stdout.toString());
}

/** The text of the tool result among `messages`. */
function resultText(messages: readonly AgentMessage[]): unknown {
	const result = messages.find(message => message.role === "toolResult");
	return result?.role === "toolResult" ? (result.content[0] as { text?: string } | undefined)?.text : undefined;
}

for (const [order, effects, expected] of [
	["prune only", [prune], "prune notice"],
	["patch then prune", [patch("patched output"), prune], "prune notice"],
	["prune then patch", [prune, patch("patched output")], "patched output"],
	["patch only", [patch("patched output")], "patched output"],
] as const) {
	it(`Python RPC keeps the effective tool output returned by the server (${order})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-r6-prune-sdk-");
		const file = dir.join("child.jsonl");
		const storage = new FileSessionStorage();
		await storage.writeText(file, lines([...head(dir.path()), ...effects]));
		const reply = await readRpcSubagentTranscript(file, 0, storage);
		expect(typeof reply.projectionRevision).toBe("string");
		expect(reply.entries.find(entry => entry.type !== "session" && entry.id === "result")).toMatchObject({
			message: { content: [{ type: "text", text: expected }] },
		});
		expect(python(readWithSdk, reply)).toEqual({ entry: expected, message: expected });
	});
}

// The records land in a later reply than the tool result. Each client returns them as patches in file order; a caller
// that holds the result applies them and shows what a load of the whole file shows.
for (const [order, first, later, expected] of [
	["prune only", [], [prune], "prune notice"],
	["patch then prune", [patch("patched output")], [prune], "prune notice"],
	["prune then patch", [], [prune, patch("later patch")], "later patch"],
	["patch only", [], [patch("later patch")], "later patch"],
] as const) {
	it(`Python RPC returns the records of a later reply in file order (${order})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-r6-prune-sdk-pages-");
		const file = dir.join("child.jsonl");
		const storage = new FileSessionStorage();
		await storage.writeText(file, lines([...head(dir.path()), ...first]));
		const firstReply = await readRpcSubagentTranscript(file, 0, storage);
		await fs.appendFile(file, lines(later));
		const secondReply = await readRpcSubagentTranscript(file, firstReply.nextByte, storage);
		if (secondReply.entries.length === 0) throw new Error("UNKNOWN: the second reply read no records");
		expect(secondReply.entries.some(entry => entry.type !== "session" && entry.id === "result")).toBe(false);
		expect(python(readPagesWithSdk, firstReply, secondReply)).toEqual({ entry: expected, message: expected });
	});

	it(`RpcClient returns the records of a later reply in file order (${order})`, async () => {
		using dir = TempDir.createSync("@omp-fork4b-r6-prune-client-pages-");
		const file = dir.join("child.jsonl");
		const storage = new FileSessionStorage();
		await storage.writeText(file, lines([...head(dir.path()), ...first]));
		const agent = fakeRpcAgent();
		using client = new RpcClient({ spawn: () => agent.proc });
		await client.start();
		const serve = (request: FakeRpcRequest) =>
			readRpcSubagentTranscript(file, typeof request.fromByte === "number" ? request.fromByte : 0, storage);
		const ask = async (fromByte?: number) => {
			const index = agent.requests.length;
			const pending = client.getSubagentMessages({ sessionFile: file, fromByte });
			const request = agent.requests[index];
			if (!request) throw new Error("UNKNOWN: the client wrote no request");
			agent.reply(request, await serve(request));
			return pending;
		};
		const firstRead = await ask();
		// Control: the first reply shows the result as the file holds it so far.
		expect(resultText(firstRead.messages)).toBe(first.length ? "patched output" : "original output");
		await fs.appendFile(file, lines(later));
		const secondRead = await ask(firstRead.nextByte);
		for (const entryPatch of secondRead.entryPatches) {
			const target = firstRead.entries.find(entry => entry.type !== "session" && entry.id === entryPatch.entryId);
			if (target && entryAcceptsPatch(target, entryPatch)) setPatchedFields(target, entryPatch);
		}
		expect(secondRead.entryPatches.map(entryPatch => entryPatch.entryId)).toEqual(later.map(() => "result"));
		expect(resultText(firstRead.messages)).toBe(expected);
	});
}
