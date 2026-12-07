import { streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";

// The real POSIX TTY uses asynchronous fd writes. No later write refreshes
// the backlog: pending() must read the live queue after the final frame.
const sink = streamSink(process.stdout);
sink.write(`\x1b[?1049l${"dismissal".repeat(20_000)}`);
const started = Date.now();
const enqueued = sink.pending();
await sink.flush();
const pending = sink.pending();
process.stdout.write(`\nPROBE enqueued=${enqueued} pending=${pending} ms=${Date.now() - started}\n`);
