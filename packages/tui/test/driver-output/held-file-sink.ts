import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";

/**
 * A real `streamSink` on a file, which it writes with `fs.writeSync`. `holdNext()` makes every fd write fail with
 * EAGAIN from the next one until `release()`: the sink keeps those bytes queued with its retry armed, as for a terminal
 * that stopped reading, and its first retry after the release writes them. The promise `holdNext()` returns settles
 * once a held write was refused.
 */
export function heldFileSink() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-driver-held-"));
	const file = path.join(dir, "out.bin");
	const fd = fs.openSync(file, "a");
	const sink = streamSink({ write: () => true, once: () => {}, isTTY: true, fd });
	const writeSync = fs.writeSync;
	let refused: PromiseWithResolvers<void> | undefined;
	const writes = spyOn(fs, "writeSync").mockImplementation((...args: unknown[]) => {
		if (refused) {
			refused.resolve();
			throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" });
		}
		return Reflect.apply(writeSync, fs, args);
	});
	return {
		sink,
		size: () => fs.statSync(file).size,
		text: () => fs.readFileSync(file, "utf8"),
		holdNext: (): Promise<void> => {
			refused = Promise.withResolvers<void>();
			return refused.promise;
		},
		release: () => {
			refused = undefined;
		},
		cleanup: () => {
			refused = undefined;
			writes.mockRestore();
			fs.closeSync(fd);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}
