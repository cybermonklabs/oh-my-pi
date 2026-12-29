/**
 * Keeps a filesystem busy for a test that measures the event loop under disk load: in the directory given as the
 * first argument it writes 8 MiB to its own file and flushes it, over and over, until its stdin closes. Each cycle is
 * reported on stdout as `cycle <startMs> <endMs>`, wall-clock milliseconds since the epoch, so the test can tell which
 * cycles ran while its operation did. The first line, `ready`, comes once the file exists.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: disk-load-worker <dir>");
const file = path.join(dir, `disk-load-${process.pid}.bin`);
const chunk = Buffer.alloc(8 * 1024 * 1024, 0x5a);
const fd = fs.openSync(file, "w");
let stop = false;
process.stdin.on("end", () => {
	stop = true;
});
process.stdin.on("close", () => {
	stop = true;
});
process.stdin.resume();
process.stdout.write("ready\n");

while (!stop) {
	const startMs = Date.now();
	fs.writeSync(fd, chunk, 0, chunk.length, 0);
	fs.fsyncSync(fd);
	process.stdout.write(`cycle ${startMs} ${Date.now()}\n`);
	// Let the stdin events run.
	await Bun.sleep(0);
}
fs.closeSync(fd);
fs.rmSync(file, { force: true });
