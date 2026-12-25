import * as fs from "node:fs";
import {
	requireCompactionFinalSectionSeams,
	transformCompactionFinalSection,
} from "./compaction-final-section-transform";
import { CompactionFinalSectionTripwire } from "./compaction-final-section-tripwire";

const tripwire = new CompactionFinalSectionTripwire();
(globalThis as Record<symbol, unknown>)[Symbol.for("omp.resume-replay.observer")] = {
	compactionFinalSection(enter: boolean): void {
		if (enter) tripwire.enter();
		else tripwire.leave();
	},
	compactionPayload<T>(value: T): T {
		return tripwire.payload(value, "payload");
	},
	compactionJournalEntry<T extends { type: string; customType?: string; data?: unknown }>(entry: T): T {
		return tripwire.journalEntry(entry);
	},
	compactionInserted(type: string): void {
		if (type === "compaction") tripwire.inserted();
	},
	compactionSettings<T>(id: string, read: () => T): T {
		return tripwire.settings(id, read);
	},
	compactionSerialization<T>(value: T, label: string): T {
		return tripwire.serialization(value, label);
	},
	compactionExposed<T>(value: T): T {
		return tripwire.expose(value);
	},
};
Bun.plugin({
	name: "compaction-final-section-tripwire",
	setup(build) {
		build.onLoad(
			{ filter: /\/coding-agent\/src\/session\/(?:session-(?:manager|reducers)|resume-record)\.ts$/ },
			args => {
				const transformed = transformCompactionFinalSection(fs.readFileSync(args.path, "utf8"), args.path);
				requireCompactionFinalSectionSeams(args.path, transformed.seams);
				return { contents: transformed.source, loader: "ts" };
			},
		);
	},
});
