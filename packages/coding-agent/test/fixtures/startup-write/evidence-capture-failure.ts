import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ProbeEvidence, probeErrorMessage } from "./evidence";

const out = Bun.argv[2];
await fs.mkdir(out);
const unhandled: string[] = [];
process.on("unhandledRejection", error => unhandled.push(probeErrorMessage(error)));
const evidence = new ProbeEvidence({
	row: "S15",
	stimulus: "sdk",
	interface: "startup",
	holdMs: 0,
	out,
	work: path.dirname(out),
	probeId: "settled-capture-failure",
});
const written = Promise.withResolvers<{ sessionId: string; sessionFile: string }>();
evidence.observe({ entryId: "retained-entry", state: { status: "pending" }, written: written.promise });
// Fail the real receipt-written timeline append, after acquisition has succeeded.
await fs.rm(out, { recursive: true });
written.resolve({ sessionId: "retained-session", sessionFile: path.join(out, "session.jsonl") });
// Let capture reject and leave the pending set before close starts its drain.
await Bun.sleep(0);
let closeError: unknown;
try {
	await evidence.close();
} catch (error) {
	closeError = error;
}
await Bun.sleep(0);
process.stdout.write(
	JSON.stringify({
		unhandled,
		aggregate: closeError instanceof AggregateError,
		errors:
			closeError instanceof AggregateError
				? closeError.errors.map((error: unknown) => ({
						message: probeErrorMessage(error),
						code: error instanceof Error && "code" in error ? error.code : undefined,
					}))
				: [],
	}),
);
