import { afterAll, beforeEach } from "bun:test";
import {
	censusViolations,
	type SessionReaderObservation,
	startSessionReaderCensus,
	UNKNOWN_PATCH_CALLER,
	UNKNOWN_READER,
} from "./session-reader-census";

const observations = new Map<string, SessionReaderObservation>();
let census = startSessionReaderCensus();

function collectObservations(): void {
	for (const event of census.events) {
		const { file: _file, ...caller } = event;
		observations.set(JSON.stringify(caller), caller);
	}
	census[Symbol.dispose]();
}

beforeEach(() => {
	// A regression test can restore its own spies with restoreAllMocks().
	collectObservations();
	census = startSessionReaderCensus();
});

afterAll(() => {
	collectObservations();
	const events = [...observations.values()];
	const reads = censusViolations(events, "reads");
	const patches = censusViolations(events, "patches");
	const unknown = [UNKNOWN_READER, UNKNOWN_PATCH_CALLER];
	const unexpected = [...reads, ...patches].filter(message => !unknown.includes(message));
	const summary = new Set<string>();
	for (const { point, module, classification, patchCaller } of events) {
		if (module) summary.add(`${point} ${patchCaller ?? classification} ${module}`);
	}
	for (const message of [...reads, ...patches]) {
		if (unknown.includes(message)) summary.add(message);
	}
	if (summary.size > 0) process.stderr.write(`Session reader census\n${[...summary].sort().join("\n")}\n`);
	if (unexpected.length > 0 || (reads.includes(UNKNOWN_READER) && patches.includes(UNKNOWN_PATCH_CALLER))) {
		throw new Error([...reads, ...patches].join("\n"));
	}
});
