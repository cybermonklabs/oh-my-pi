/**
 * Every `tool_execution_update` of a call carries the call's whole result so far. While the RPC reader is behind,
 * the backlog keeps only a call's newest update before its end and the newest after it, and every other frame, each
 * in its place.
 */
import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { readLines, TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter, type RpcOutputWriterOptions } from "../src/modes/rpc/rpc-output";
import { RpcSessionEventForwarder } from "../src/modes/rpc/rpc-session-events";
import type { AgentSessionEvent } from "../src/session/agent-session";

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

/** Lists every spool the writer opens. */
function recordSpools(): TempDir[] {
	const createSync = TempDir.createSync.bind(TempDir);
	const spools: TempDir[] = [];
	spyOn(TempDir, "createSync").mockImplementation(prefix => {
		const spool = createSync(prefix);
		spools.push(spool);
		return spool;
	});
	return spools;
}

/** An RPC v2 connection whose reader takes one write of the writer per `take()`, and everything after `release()`. */
function connect(options: RpcOutputWriterOptions = {}) {
	const writes: Buffer[] = [];
	let arrival: PromiseWithResolvers<void> | undefined;
	let taken: (() => void) | undefined;
	let released = false;
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			writes.push(Buffer.from(chunk));
			arrival?.resolve();
			if (released) queueMicrotask(() => callback());
			else taken = callback;
		},
	});
	const errors: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => errors.push(error), options);
	const encoder = new RpcFrameEncoder();
	encoder.setProtocolVersion(2);
	const received = () => {
		const decoder = new RpcFrameDecoder();
		return Buffer.concat(writes)
			.toString()
			.split("\n")
			.slice(0, -1)
			.map(line => decoder.push(JSON.parse(line)))
			.filter(frame => frame !== undefined);
	};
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
		received,
	};
}

it.each([
	["stalled", Number.POSITIVE_INFINITY],
	["slow", 20],
] as const)(
	"delivers a %s reader the final result of a call whose updates pass the spool limit",
	async (_reader, updatesPerTake) => {
		const { writer, errors, send, take, release, received } = connect({ maxSpoolBytes: 64 * 1024 });
		const other = [end("a"), message("a"), { type: "agent_end", messages: [] }];
		send(start("a"));
		// 3.6 MB of updates in all, and at most 25 KB in one.
		for (let count = 1; count <= 300; count++) {
			send(update("a", count));
			expect(errors).toEqual([]);
			if (count % updatesPerTake === 0) await take();
		}
		for (const frame of other) send(frame);
		expect(errors).toEqual([]);
		release();
		await writer.close();
		expect(errors).toEqual([]);
		const frames = received();
		expect(frames.filter(frame => !("type" in frame) || frame.type !== "tool_execution_update")).toEqual([
			start("a"),
			...other,
		]);
		expect(frames.slice(-4)).toEqual([update("a", 300), ...other]);
	},
);

it("spools at most one update of a running call, however many it sends to a stalled reader", async () => {
	const frameBytes = (frame: object) => Buffer.byteLength(JSON.stringify(frame)) + 1;
	const measured: { commands: number; spooled: number; allowed: number }[] = [];
	for (const commands of [150, 300]) {
		const spools = recordSpools();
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
		const spooled = spools.reduce((bytes, spool) => bytes + fs.statSync(spool.join("output")).size, 0);
		measured.push({ commands, spooled, allowed });

		sink.destroy();
		await expect(writer.close()).rejects.toThrow("RPC output closed");
		mock.restore();
	}
	expect(measured.filter(({ spooled, allowed }) => spooled > allowed)).toEqual([]);
});

it.each([
	["one spool file", 16 * 1024 * 1024],
	["a spool file per line", 1],
] as const)(
	"delivers every other frame and the newest updates of each call in the order they were sent, from %s",
	async (_files, segmentBytes) => {
		const spools = recordSpools();
		const { writer, errors, send, release, received } = connect({ segmentBytes });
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
		push(update("ended", 2));
		push(end("ended"), message("ended"));
		push(update("running", 20_000)); // above 1 MiB: an rpc_chunk sequence
		push(response("second"));
		// A backgrounded call returns, then its job reports until it settles. No end frame repeats that last state.
		drop(update("detached", 1));
		push(update("detached", 2), end("detached"), message("detached"));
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
		expect(spools.length).toBeGreaterThan(0);
		expect(spools.filter(spool => fs.existsSync(spool.path()))).toEqual([]);
	},
);

it("keeps the result of a job that settled before its call returned", async () => {
	const { writer, send, release, received } = connect();
	const settled = update("a", 3, "completed");
	const returned = { ...end("a"), result: { details: { async: { state: "running", jobId: "sh", type: "bash" } } } };
	send(start("a"));
	send(settled);
	send(returned);
	release();
	await writer.close();
	expect(received()).toEqual([start("a"), settled, returned]);
});

it.each([
	["starts", ["tool_execution_update", "tool_execution_end"]],
	["starts and ends", ["tool_execution_update"]],
])(
	"keeps the last update of an earlier call with the same id from a client that filters out %s",
	async (_events, filter) => {
		const { writer, send, release, received } = connect();
		const forwarder = new RpcSessionEventForwarder(send, frame => writer.closeUpdate(frame));
		forwarder.setFilter(filter);
		const events = [
			start("a"),
			update("a", 1),
			end("a"),
			update("a", 2, "completed"),
			start("a"),
			update("a", 3),
			end("a"),
		];
		send(response("before"));
		for (const event of events) forwarder.forward(event as AgentSessionEvent);
		release();
		await writer.close();
		expect(received()).toEqual([response("before"), ...events.filter(event => filter.includes(event.type))]);
	},
);

it("reports an update over the transport limit and keeps the last one that fit", async () => {
	const { writer, send, release, received } = connect();
	const oversized = { ...update("a", 0), partialResult: { content: [{ type: "text", text: "x".repeat(65 << 20) }] } };
	send(start("a"));
	send(update("a", 1));
	send(oversized);
	send(end("a"));
	release();
	await writer.close();
	expect(received()).toEqual([
		start("a"),
		update("a", 1),
		{
			type: "rpc_frame_error",
			originalType: "tool_execution_update",
			error: "RPC frame exceeded the transport limit",
		},
		end("a"),
	]);
});

it("keeps few files open and every last update through 300 calls that nothing reads", async () => {
	const open = new Set<number>();
	const { openSync, closeSync } = fs;
	spyOn(fs, "openSync").mockImplementation((...args) => {
		const fd = openSync(...args);
		open.add(fd);
		return fd;
	});
	spyOn(fs, "closeSync").mockImplementation(fd => {
		open.delete(fd);
		closeSync(fd);
	});
	const { writer, errors, send, release, received } = connect();
	const sent: object[] = [response("before")];
	send(sent[0]);
	let mostOpen = 0;
	for (let call = 0; call < 300; call++) {
		const id = `call-${call}`;
		// The last of these is a background job's: no end follows it.
		const frames = [start(id), update(id, 1), update(id, 2), end(id), update(id, 3, "completed")];
		for (const frame of frames) {
			send(frame);
			mostOpen = Math.max(mostOpen, open.size);
		}
		sent.push(...frames.filter(frame => frame !== frames[1]));
	}
	expect(mostOpen).toBeLessThan(5);
	expect(errors).toEqual([]);
	release();
	await writer.close();
	expect(received()).toEqual(sent);
	expect(open.size).toBe(0);
});

it("counts an update towards the spool limit once its call has ended", async () => {
	const { sink, writer, errors, send } = connect({ maxSpoolBytes: 64 * 1024 });
	send(response("before"));
	let ended = 0;
	while (errors.length === 0 && ended < 100) {
		send(update(`call-${ended}`, 100)); // 8 KB
		send(end(`call-${ended++}`));
	}
	expect(errors.map(error => error.message)).toEqual(["RPC output spool limit of 65536 undelivered bytes exceeded"]);
	expect(ended).toBeGreaterThan(5);
	await expect(writer.close()).rejects.toThrow("spool limit");
	sink.destroy();
});

it("leaves no spool behind when the process has no file descriptor left", async () => {
	const spools = recordSpools();
	const { sink, writer, send } = connect();
	send(response("before"));
	const { openSync, closeSync, rmSync } = fs;
	const exhausted = Object.assign(new Error("too many open files"), { code: "EMFILE" });
	// As the kernel does: the open makes the file and then fails, and so does removing a directory with its contents.
	spyOn(fs, "openSync").mockImplementation((...args) => {
		closeSync(openSync(...args));
		throw exhausted;
	});
	spyOn(fs, "rmSync").mockImplementation((path, options) => {
		if (options?.recursive) throw exhausted;
		rmSync(path, options);
	});
	send(response("after"));
	await expect(writer.close()).rejects.toThrow("too many open files");
	expect(spools.map(spool => fs.existsSync(spool.path()))).toEqual([false]);
	sink.destroy();
});

it.each(["before", "after"] as const)(
	"leaves no spool behind when descriptors run out %s the reader begins a held update",
	async phase => {
		const spools = recordSpools();
		const { sink, writer, errors, send, take } = connect();
		send(start("a"));
		send(update("a", 20_000));
		if (phase === "after") await take();
		const { openSync, closeSync, rmSync } = fs;
		const exhausted = Object.assign(new Error("too many open files"), { code: "EMFILE" });
		// As under a descriptor limit: nothing that needs a descriptor works until a spool closes one.
		let free = false;
		spyOn(fs, "closeSync").mockImplementation(fd => {
			free = true;
			closeSync(fd);
		});
		spyOn(fs, "openSync").mockImplementation((...args) => {
			if (free) return openSync(...args);
			closeSync(openSync(...args));
			throw exhausted;
		});
		spyOn(fs, "rmSync").mockImplementation((path, options) => {
			if (options?.recursive && !free) throw exhausted;
			rmSync(path, options);
		});
		send(update("a", 20_001));
		await expect(writer.close()).rejects.toThrow("too many open files");
		expect(errors.map(error => error.message)).toEqual(["too many open files"]);
		expect(spools.length).toBeGreaterThan(1);
		expect(spools.map(spool => spool.path()).filter(dir => fs.existsSync(dir))).toEqual([]);
		sink.destroy();
	},
);

it.each([
	["removes a delivered update's spool when the write that delivers it takes the last file descriptor", false],
	["leaves no delivered update's spool behind when removing it fails while descriptors run out", true],
] as const)("%s", async (_title, busy) => {
	const spools = recordSpools();
	const { sink, writer, errors, send, take, release } = connect();
	send(start("a"));
	send(update("a", 1));
	const { openSync, closeSync, rmSync, rmdirSync } = fs;
	const exhausted = Object.assign(new Error("too many open files"), { code: "EMFILE" });
	// As when the reader's write takes the last descriptor: nothing that needs one works until a spool closes one.
	let free = true;
	const write = sink.write.bind(sink) as (...args: unknown[]) => boolean;
	spyOn(sink, "write").mockImplementation((...args: unknown[]) => {
		free = false;
		return write(...args);
	});
	spyOn(fs, "closeSync").mockImplementation(fd => {
		free = true;
		closeSync(fd);
	});
	spyOn(fs, "openSync").mockImplementation((...args) => {
		if (free) return openSync(...args);
		closeSync(openSync(...args));
		throw exhausted;
	});
	spyOn(fs, "rmSync").mockImplementation((path, options) => {
		if (options?.recursive && !free) throw exhausted;
		rmSync(path, options);
	});
	let fails = busy ? 1 : 0;
	spyOn(fs, "rmdirSync").mockImplementation(path => {
		if (fails-- > 0) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
		rmdirSync(path);
	});
	await take();
	release();
	const closed = await writer.close().then(
		() => "resolved",
		(error: Error) => error.message,
	);
	const left = spools.map(spool => spool.path()).filter(dir => fs.existsSync(dir));
	for (const dir of left) rmSync(dir, { recursive: true, force: true });
	sink.destroy();
	// A removal that fails stops the output, as any spool failure does; the cleanup after it removes the spool.
	const failures = busy ? ["too many open files"] : [];
	expect({ closed, errors: errors.map(error => error.message), spools: spools.length, left }).toEqual({
		closed: busy ? "too many open files" : "resolved",
		errors: failures,
		spools: 2,
		left: [],
	});
});

it("finishes a chunked update the reader has begun before the newer one, then goes back to direct writes", async () => {
	const spools = recordSpools();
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
	while (spools.some(spool => fs.existsSync(spool.path()))) await setImmediate();
	const opened = spools.length;
	const direct = update("a", 1);
	send(direct);
	expect(spools).toHaveLength(opened);
	await writer.close();
	expect(received()).toEqual([start("a"), begun, newest, direct]);
	expect(errors).toEqual([]);
});

it("sends a reader that keeps up every update", async () => {
	const createSpool = spyOn(TempDir, "createSync");
	const lines: Buffer[] = [];
	const sink = new Writable({
		// A reader that keeps up: the sink takes this burst without reporting backpressure.
		highWaterMark: 8 * 1024 * 1024,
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
