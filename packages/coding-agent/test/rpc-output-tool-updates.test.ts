/**
 * Every `tool_execution_update` of a call carries the call's whole result so far. While the RPC reader is behind,
 * the backlog keeps only the newest update of each running call, and every other frame in its place.
 */
import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter } from "../src/modes/rpc/rpc-output";

afterEach(() => {
	mock.restore();
});

const start = (toolCallId: string) => ({ type: "tool_execution_start", toolCallId, toolName: "bash", args: {} });
/** A bash call's update after `commands` commands: like the live shell trace, it lists all of them. */
const update = (toolCallId: string, commands: number, state = "running") => ({
	type: "tool_execution_update",
	toolCallId,
	toolName: "bash",
	args: {},
	partialResult: {
		content: [{ type: "text", text: `${commands} commands` }],
		details: {
			state,
			events: Array.from({ length: commands }, (_, seq) => ({
				seq,
				argv: ["python3", "-c", `print(${seq})`],
				resolved: "/usr/bin/python3",
			})),
		},
	},
});
const end = (toolCallId: string) => ({ type: "tool_execution_end", toolCallId, toolName: "bash", result: "done" });
const response = (id: string) => ({ type: "response", id, command: "get_state", success: true });
const message = (id: string) => ({ type: "message_end", message: { role: "toolResult", toolCallId: id } });

/** An RPC v2 connection whose reader takes one physical line per `take()`, and everything after `release()`. */
function connect() {
	const lines: Buffer[] = [];
	let arrival: PromiseWithResolvers<void> | undefined;
	let taken: (() => void) | undefined;
	let released = false;
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			lines.push(Buffer.from(chunk));
			arrival?.resolve();
			if (released) queueMicrotask(() => callback());
			else taken = callback;
		},
	});
	const errors: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => errors.push(error), 1);
	const encoder = new RpcFrameEncoder();
	encoder.setProtocolVersion(2);
	const complete = () => {
		const callback = taken;
		taken = undefined;
		callback?.();
	};
	return {
		sink,
		writer,
		errors,
		send: (frame: object) => writer.write(encoder.encodeFrames(frame), frame),
		take: () => {
			arrival = Promise.withResolvers<void>();
			complete();
			return arrival.promise;
		},
		release: () => {
			released = true;
			complete();
		},
		received: () => {
			const decoder = new RpcFrameDecoder();
			return Buffer.concat(lines)
				.toString()
				.trimEnd()
				.split("\n")
				.map(line => decoder.push(JSON.parse(line)))
				.filter(frame => frame !== undefined);
		},
	};
}

it("spools at most one update of a running call, however many it sends to a stalled reader", async () => {
	const frameBytes = (frame: object) => Buffer.byteLength(JSON.stringify(frame)) + 1;
	const measured: { commands: number; spooled: number; allowed: number }[] = [];
	for (const commands of [150, 300]) {
		await using dir = await TempDir.create("@rpc-output-growth-");
		const createSpool = spyOn(TempDir, "createSync").mockReturnValue(dir);
		const { sink, writer, send } = connect();
		send(start("a"));
		let allowed = frameBytes(update("a", commands));
		for (let count = 1; count <= commands; count++) {
			send(update("a", count));
			// Frames that must stay do not make the updates between them stay.
			const other = response(`state-${count}`);
			send(other);
			allowed += frameBytes(other);
		}
		const spooled = fs.readdirSync(dir.path()).reduce((bytes, name) => bytes + fs.statSync(dir.join(name)).size, 0);
		measured.push({ commands, spooled, allowed });

		sink.destroy();
		await expect(writer.close()).rejects.toThrow("RPC output closed");
		createSpool.mockRestore();
	}
	expect(measured.filter(({ spooled, allowed }) => spooled > allowed)).toEqual([]);
});

it("delivers every other frame and the newest update of each unfinished call in the order they were sent", async () => {
	await using dir = await TempDir.create("@rpc-output-order-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const { writer, errors, send, release, received } = connect();
	const superseded = new Set<object>();
	const sent: object[] = [];
	const push = (...frames: object[]) => {
		for (const frame of frames) {
			sent.push(frame);
			send(frame);
		}
	};
	const drop = (frame: object) => {
		superseded.add(frame);
		push(frame);
	};

	push(start("ended"), start("running"), start("detached"));
	drop(update("ended", 1));
	drop(update("running", 1));
	push(response("first"));
	drop(update("ended", 2));
	push(end("ended"), message("ended"));
	push(update("running", 20_000)); // above 1 MiB: an rpc_chunk sequence
	push(response("second"));
	// A backgrounded call returns, then its job reports until it settles. No end frame repeats that last state.
	drop(update("detached", 1));
	push(end("detached"), message("detached"));
	drop(update("detached", 2));
	push({ type: "agent_end", messages: [] });
	push(update("detached", 3, "completed"));
	// The same call id in a later run does not replace what the earlier run reported last.
	push(start("detached"));
	drop(update("detached", 1));
	push(update("detached", 2), { type: "notice", level: "error", message: "last", source: "test" });

	release();
	await writer.close();
	expect(received()).toEqual(sent.filter(frame => !superseded.has(frame)));
	expect(errors).toEqual([]);
	expect(fs.existsSync(dir.path())).toBe(false);
});

it("finishes a chunked update the reader has begun before the newer one, then goes back to direct writes", async () => {
	await using dir = await TempDir.create("@rpc-output-chunked-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	const removed = Promise.withResolvers<void>();
	const removeSync = dir.removeSync.bind(dir);
	spyOn(dir, "removeSync").mockImplementation(() => {
		removeSync();
		removed.resolve();
	});
	const { writer, errors, send, take, release, received } = connect();
	const begun = update("a", 20_000);
	const newest = update("a", 20_002);
	send(start("a"));
	send(begun);
	await take();
	await take();
	send(update("a", 20_001));
	send(newest);
	release();
	await removed.promise;
	// The last write's callbacks run before the next turn of the event loop.
	await setImmediate();
	const direct = update("a", 1);
	send(direct);
	await writer.close();
	expect(received()).toEqual([start("a"), begun, newest, direct]);
	expect(errors).toEqual([]);
});

it("sends a reader that keeps up every update", async () => {
	const createSpool = spyOn(TempDir, "createSync");
	const lines: Buffer[] = [];
	const sink = new Writable({
		write(chunk, _encoding, callback) {
			lines.push(Buffer.from(chunk));
			queueMicrotask(() => callback());
		},
	});
	const writer = new RpcOutputWriter(sink, () => {});
	const encoder = new RpcFrameEncoder();
	const sent = [start("a"), ...Array.from({ length: 200 }, (_, count) => update("a", count)), end("a")];
	for (const frame of sent) writer.write(encoder.encodeFrames(frame), frame);
	await writer.close();
	const received = Buffer.concat(lines).toString().trimEnd().split("\n");
	expect(received.map(line => JSON.parse(line))).toEqual(sent);
	expect(createSpool).not.toHaveBeenCalled();
});

it("keeps a running tool's superseded updates from a stalled client of RPC mode", async () => {
	await using cwd = await TempDir.create("@rpc-output-session-");
	const child = Bun.spawn(
		[
			"bash",
			"-c",
			// Pass the ready line, then take nothing until the call is over (30 s at most, should omp die first).
			'set -o pipefail; "$0" "$@" | { IFS= read -r l; printf "%s\\n" "$l"; for _ in $(seq 600); do [ -e tool-returned ] && break; sleep 0.05; done; cat; }',
			process.execPath,
			path.join(import.meta.dir, "fixtures/tool-updates-rpc-agent.ts"),
		],
		{
			cwd: cwd.path(),
			env: { ...process.env, PI_CODING_AGENT_DIR: cwd.path(), PI_NO_TITLE: "1", TMPDIR: cwd.path() },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "go" })}\n`);
	await child.stdin.flush();
	const frames: { type: string; toolCallId?: string; result?: { content: { text: string }[] } }[] = [];
	for await (const line of readLines(child.stdout)) {
		const frame = JSON.parse(new TextDecoder().decode(line));
		frames.push(frame);
		// A closed stdin ends the session, so it stays open until the turn is over.
		if (frame.type === "prompt_result") await child.stdin.end();
	}
	expect(await child.exited, await stderr).toBe(0);

	const call = frames.filter(frame => frame.toolCallId === "call-1");
	expect(call[0]?.type).toBe("tool_execution_start");
	expect(call.at(-1)?.type).toBe("tool_execution_end");
	expect(call.at(-1)?.result?.content[0]?.text).toBe("final result");
	expect(frames.some(frame => frame.type === "agent_end")).toBe(true);
	// The call sends 36 MiB of updates. At most the 8 MiB that omp hands to stdout before it spools, and the update that
	// crosses that line, reach a reader that takes nothing while the call runs.
	const updateBytes = call
		.filter(frame => frame.type === "tool_execution_update")
		.reduce((bytes, frame) => bytes + Buffer.byteLength(JSON.stringify(frame)), 0);
	expect(updateBytes).toBeGreaterThan(0);
	expect(updateBytes).toBeLessThan(10 * 1024 * 1024);
}, 60_000);
