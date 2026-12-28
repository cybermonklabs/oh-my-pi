import { expect, it } from "bun:test";
import { spawn } from "@oh-my-pi/pi-utils/ptree";

/**
 * Make the `failing`th read of `stream`'s reader (0-based) fail with `reason`, as a pipe read that errors part way
 * does.
 */
function failRead(stream: ReadableStream<Uint8Array>, failing: number, reason: { value: unknown }): void {
	const getReader = stream.getReader.bind(stream);
	Object.defineProperty(stream, "getReader", {
		value: () => {
			const reader = getReader();
			const read = reader.read.bind(reader);
			let reads = 0;
			Object.defineProperty(reader, "read", {
				value: async () => {
					if (reads++ === failing) throw reason.value;
					return read();
				},
			});
			return reader;
		},
	});
}

it("ChildProcess.wait() reports a failed read of standard output, with the bytes read before it", async () => {
	const child = spawn([process.execPath, "-e", 'process.stdout.write("first")']);
	failRead(child.proc.stdout, 1, { value: new Error("read failed") });

	const result = await child.wait();

	expect({ stdout: result.stdout, ok: result.ok, outputError: result.outputError }).toEqual({
		stdout: "first",
		ok: true,
		outputError: new Error("read failed"),
	});
});

it("ChildProcess.wait() reports a failed read of standard output whose failure has no reason", async () => {
	const child = spawn([process.execPath, "-e", 'process.stdout.write("first")']);
	// A stream errored with `controller.error()` rejects its pending read with `undefined`.
	failRead(child.proc.stdout, 1, { value: undefined });

	const result = await child.wait();

	expect({ stdout: result.stdout, outputError: result.outputError }).toEqual({
		stdout: "first",
		outputError: new Error("the read of standard output failed without a reason"),
	});
});

it("ChildProcess.wait() reports no output failure for a read that reaches the end", async () => {
	const child = spawn([process.execPath, "-e", 'process.stdout.write("first")']);

	const result = await child.wait();

	expect({ stdout: result.stdout, outputError: result.outputError }).toEqual({
		stdout: "first",
		outputError: undefined,
	});
});

/**
 * Make a pending read of `stream`'s reader fail once the reader is cancelled, as a pipe read can when a cutoff cancels
 * it; `pending` settles once a read is pending after a read returned bytes.
 */
function failReadOnCancel(stream: ReadableStream<Uint8Array>): { pending: Promise<void> } {
	const pending = Promise.withResolvers<void>();
	const getReader = stream.getReader.bind(stream);
	Object.defineProperty(stream, "getReader", {
		value: () => {
			const reader = getReader();
			const read = reader.read.bind(reader);
			const cancel = reader.cancel.bind(reader);
			const cancelled = Promise.withResolvers<never>();
			cancelled.promise.catch(() => {});
			let delivered = false;
			Object.defineProperty(reader, "read", {
				value: async () => {
					const chunk = Promise.race([read(), cancelled.promise]);
					if (delivered) pending.resolve();
					const settled = await chunk;
					if (!settled.done) delivered = true;
					return settled;
				},
			});
			Object.defineProperty(reader, "cancel", {
				value: (reason?: unknown) => {
					cancelled.reject(new Error("read cancelled"));
					return cancel(reason);
				},
			});
			return reader;
		},
	});
	return { pending: pending.promise };
}

it("ChildProcess.wait() reports no output failure for a read that an abort cut off", async () => {
	const controller = new AbortController();
	const child = spawn([process.execPath, "-e", 'process.stdout.write("first"); setInterval(() => {}, 60_000)'], {
		signal: controller.signal,
	});
	const { pending } = failReadOnCancel(child.proc.stdout);
	const waiting = child.wait({ allowAbort: true });
	await pending;

	controller.abort(new Error("the caller stopped waiting"));
	const result = await waiting;

	expect({ stdout: result.stdout, aborted: result.exitError?.aborted, outputError: result.outputError }).toEqual({
		stdout: "first",
		aborted: true,
		outputError: undefined,
	});
});
