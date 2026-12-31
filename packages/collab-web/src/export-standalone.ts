/** React tool cards and session traces included by the hosted export viewer generator. */
import "@oh-my-pi/pi-utils/bun/polyfill";
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
import "./tool-render/standalone";
import "./trace-render/standalone";
import { compactionEntryLabel } from "../../coding-agent/src/session/compaction/transcript-label";
import { portableCompactionSymbols } from "../../coding-agent/src/session/compaction/portable-symbols";
import { shortenEmbeddedPaths } from "./tool-render/util";

// template.js reads raw entries, including journals in snapshots shared by older clients.
Object.assign(globalThis, {
	ompCompactionEntryLabel: (entry: Parameters<typeof compactionEntryLabel>[0]) =>
		compactionEntryLabel(entry, portableCompactionSymbols),
	ompJson: { stringifyJsonIteratively },
	ompShortenEmbeddedPaths: shortenEmbeddedPaths,
});
