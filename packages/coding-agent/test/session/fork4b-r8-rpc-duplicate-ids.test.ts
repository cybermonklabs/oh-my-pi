/**
 * Two entries of a subagent transcript can share an id (a tool result written again under that id). Of the entries that
 * share an id, a record names the last in the file, so a read of the whole transcript sets the record's fields on the
 * later entry and leaves the earlier one as written. The `RpcClient` reads the transcript in replies; each row compares
 * a caller that follows `getSubagentMessages`'s contract (drop everything on `reset`, put each of `restoredEntries` in
 * place of the last entry it holds with its id, apply each of `entryPatches` to the last entry it holds with its id,
 * then add the reply's entries) with a read of the finished journal, both served by the real
 * `readRpcSubagentTranscript`, except the last row, whose replies are scripted to stand for a transcript longer than
 * one server window.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient, type RpcSubagentMessagesRead } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { entryAcceptsPatch, setPatchedFields } from "@oh-my-pi/pi-utils/entry-patches";
import { type FakeRpcRequest, fakeRpcAgent } from "../helpers/fake-rpc-agent";

const timestamp = "2025-01-01T00:00:00.000Z";
const storage = new FileSessionStorage();

function prune(id: string, entryId: string): object {
	return {
		type: "custom",
		customType: "tool_result_prune",
		id,
		parentId: null,
		timestamp,
		data: { results: [{ entryId, notice: "prune notice", prunedAt: 10 }] },
	};
}

function patch(id: string, entryId: string, text: string): object {
	return {
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: null,
		timestamp,
		data: { patches: [{ entryId, message: { content: [{ type: "text", text }] } }] },
	};
}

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
	return { type: "session", id: "01a1f900-0000-7000-8000-0000000000d8", cwd, version: 3, timestamp };
}

const lines = (rows: readonly object[]) => rows.map(row => `${JSON.stringify(row)}\n`).join("");

type Held = Record<string, unknown>;

/** The texts of the tool results among `messages`, in order. */
function resultTexts(messages: readonly AgentMessage[]): unknown[] {
	return messages
		.filter(message => message.role === "toolResult")
		.map(message => (message.role === "toolResult" ? (message.content[0] as { text?: string })?.text : undefined));
}

/** An `RpcClient` whose agent answers each `get_subagent_messages` with `answer`; `requests` lists what it asked. */
async function clientAnswering(answer: (request: FakeRpcRequest) => Promise<unknown> | unknown) {
	const agent = fakeRpcAgent();
	const write = agent.proc.stdin.write.bind(agent.proc.stdin);
	agent.proc.stdin.write = data => {
		const written = write(data);
		const request = agent.requests[agent.requests.length - 1]!;
		if (request.type === "get_subagent_messages") {
			void Promise.resolve(answer(request)).then(reply => agent.reply(request, reply));
		}
		return written;
	};
	const client = new RpcClient({ spawn: () => agent.proc });
	await client.start();
	return { client, requests: () => agent.requests.filter(request => request.type === "get_subagent_messages") };
}

/** A client served by the real server reader over the files the test writes. */
function servedClient() {
	return clientAnswering(request =>
		readRpcSubagentTranscript(
			request.sessionFile as string,
			(request.fromByte as number | undefined) ?? 0,
			storage,
			request.projectionRevision as string | undefined,
		),
	);
}

/** A caller of `getSubagentMessages` as its contract describes. */
class Caller {
	readonly held: Held[] = [];
	next = 0;
	readonly replies: RpcSubagentMessagesRead[] = [];

	constructor(
		readonly client: RpcClient,
		readonly file: string,
	) {}

	async read(): Promise<RpcSubagentMessagesRead> {
		const read = await this.client.getSubagentMessages({ sessionFile: this.file, fromByte: this.next });
		this.replies.push(read);
		if (read.reset) this.held.length = 0;
		// `?? []`: the rows also run against a client from before `restoredEntries`, to show what it missed.
		for (const restored of read.restoredEntries ?? []) {
			const at = this.held.findLastIndex(entry => entry.id === restored.id);
			if (at >= 0) this.held[at] = restored as unknown as Held;
		}
		for (const entryPatch of read.entryPatches) {
			const target = this.held.findLast(entry => entry.id === entryPatch.entryId);
			if (target && entryAcceptsPatch(target, entryPatch)) setPatchedFields(target, entryPatch);
		}
		for (const entry of read.entries) this.held.push(entry as unknown as Held);
		this.next = read.nextByte;
		return read;
	}
}

/** Append each chunk to `file` in turn and read it as `caller`; returns the caller's tool result texts. */
async function pagedRead(caller: Caller, chunks: readonly object[][]): Promise<unknown[]> {
	for (const [index, chunk] of chunks.entries()) {
		if (index === 0) await storage.writeText(caller.file, lines(chunk));
		else await fs.appendFile(caller.file, lines(chunk));
		await caller.read();
	}
	return resultTexts(
		caller.held.filter(entry => entry.type === "message").map(entry => entry.message as AgentMessage),
	);
}

async function wholeRead(file: string): Promise<unknown[]> {
	return resultTexts((await readRpcSubagentTranscript(file, 0, storage)).messages);
}

it("a prune read before two results with its target's id moves to the later one, and the earlier one is set back", async () => {
	using dir = TempDir.createSync("@fork4b-r8-held-");
	const { client } = await servedClient();
	try {
		const caller = new Caller(client, dir.join("child.jsonl"));
		const shown = await pagedRead(caller, [
			[header(dir.path()), prune("prune", "result")],
			[result("result", "call-1", "first output")],
			[result("result", "call-2", "second output")],
		]);
		expect(await wholeRead(caller.file)).toEqual(["first output", "prune notice"]);
		expect(shown).toEqual(["first output", "prune notice"]);
		const [, second, third] = caller.replies;
		expect(caller.replies.map(read => read.reset)).toEqual([false, false, false]);
		// The client set the earlier entry back in place: the object the second reply returned, and its message.
		expect(resultTexts(second!.messages)).toEqual(["first output"]);
		expect(third!.restoredEntries).toEqual([second!.entries[0]!]);
		expect(third!.restoredEntries[0]).toBe(second!.entries[0]!);
		expect(third!.unrestoredEntryIds).toEqual([]);
	} finally {
		client[Symbol.dispose]();
	}
});

it("an entry_patch read before two entries with its target's id moves to the later one", async () => {
	using dir = TempDir.createSync("@fork4b-r8-held-patch-");
	const { client } = await servedClient();
	try {
		const caller = new Caller(client, dir.join("child.jsonl"));
		const shown = await pagedRead(caller, [
			[header(dir.path()), patch("patch", "result", "patched output")],
			[result("result", "call-1", "first output")],
			[result("result", "call-2", "second output")],
		]);
		expect(await wholeRead(caller.file)).toEqual(["first output", "patched output"]);
		expect(shown).toEqual(["first output", "patched output"]);
		expect(caller.replies.map(read => read.reset)).toEqual([false, false, false]);
	} finally {
		client[Symbol.dispose]();
	}
});

for (const shape of ["record in the earlier entry's reply", "record in a reply between them"] as const) {
	it(`an earlier entry the server or the caller patched makes the client read again from byte 0 (${shape})`, async () => {
		using dir = TempDir.createSync("@fork4b-r8-reread-");
		const { client, requests } = await servedClient();
		try {
			const caller = new Caller(client, dir.join("child.jsonl"));
			const chunks =
				shape === "record in the earlier entry's reply"
					? [
							[header(dir.path()), result("result", "call-1", "first output"), prune("prune", "result")],
							[result("result", "call-2", "second output")],
						]
					: [
							[header(dir.path()), result("result", "call-1", "first output")],
							[prune("prune", "result")],
							[result("result", "call-2", "second output")],
						];
			const shown = await pagedRead(caller, chunks);
			expect(await wholeRead(caller.file)).toEqual(["first output", "prune notice"]);
			expect(shown).toEqual(["first output", "prune notice"]);
			const last = caller.replies.at(-1)!;
			expect(last.reset).toBe(true);
			expect(last.fromByte).toBe(0);
			expect(last.unrestoredEntryIds).toEqual([]);
			// The last call asked from the caller's cursor, then from byte 0.
			expect(
				requests()
					.slice(-2)
					.map(request => request.fromByte ?? 0),
			).toEqual([caller.replies.at(-2)!.nextByte, 0]);
		} finally {
			client[Symbol.dispose]();
		}
	});
}

it("control: results with distinct ids take no restore and no read again", async () => {
	using dir = TempDir.createSync("@fork4b-r8-distinct-");
	const { client, requests } = await servedClient();
	try {
		const caller = new Caller(client, dir.join("child.jsonl"));
		const shown = await pagedRead(caller, [
			[header(dir.path()), result("one", "call-1", "first output"), prune("prune", "one")],
			[result("two", "call-2", "second output")],
		]);
		expect(await wholeRead(caller.file)).toEqual(["prune notice", "second output"]);
		expect(shown).toEqual(["prune notice", "second output"]);
		expect(
			caller.replies.map(read => [read.reset, read.restoredEntries ?? [], read.unrestoredEntryIds ?? []]),
		).toEqual([
			[false, [], []],
			[false, [], []],
		]);
		expect(requests()).toHaveLength(2);
	} finally {
		client[Symbol.dispose]();
	}
});

it("when reading again would come back to the same reply, the client lists the earlier entry as unrestored", async () => {
	// A transcript longer than one server window: from byte 0 the server's window ends after the prune, and the
	// later result lies in the next window, so a read again from byte 0 reaches the same pair of replies.
	const first = { sessionFile: "/long.jsonl", fromByte: 0, nextByte: 100, reset: false, projectionRevision: "" };
	const firstEntries = [result("result", "call-1", "prune notice"), prune("prune", "result")];
	const secondEntries = [result("result", "call-2", "second output")];
	const firstWindow = () => ({ ...first, entries: structuredClone(firstEntries), messages: [] });
	const secondWindow = () => ({
		sessionFile: "/long.jsonl",
		fromByte: 100,
		nextByte: 200,
		reset: false,
		projectionRevision: "",
		entries: structuredClone(secondEntries),
		messages: [],
	});
	const { client, requests } = await clientAnswering(request =>
		((request.fromByte as number | undefined) ?? 0) === 0 ? firstWindow() : secondWindow(),
	);
	try {
		const caller = new Caller(client, "/long.jsonl");
		await caller.read();
		const again = await caller.read();
		// The first time, the client reads again from byte 0: the server window may hold both entries.
		expect(again.reset).toBe(true);
		expect(again.fromByte).toBe(0);
		const settled = await caller.read();
		// The second time it would come back here: it lists the earlier entry instead of reading again.
		expect(settled.reset).toBe(false);
		expect(settled.unrestoredEntryIds).toEqual(["result"]);
		expect(resultTexts(settled.messages)).toEqual(["prune notice"]);
		expect(requests().map(request => request.fromByte ?? 0)).toEqual([0, 100, 0, 100]);
	} finally {
		client[Symbol.dispose]();
	}
});
