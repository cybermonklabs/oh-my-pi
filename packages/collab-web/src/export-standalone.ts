/** React tool cards and session traces included by the hosted export viewer generator. */
<<<<<<< HEAD
import "@oh-my-pi/pi-utils/bun/polyfill";
||||||| 571236a1085b
=======
import { stringifyJsonIteratively } from "@oh-my-pi/pi-utils/json";
>>>>>>> 899836acd5f0
import "./tool-render/standalone";
import "./trace-render/standalone";
<<<<<<< HEAD
import { compactionEntryLabel } from "../../coding-agent/src/session/compaction/transcript-label";
import { portableCompactionSymbols } from "../../coding-agent/src/session/compaction/portable-symbols";

// template.js reads raw entries, including journals in snapshots shared by older clients.
Object.assign(globalThis, {
	ompCompactionEntryLabel: (entry: Parameters<typeof compactionEntryLabel>[0]) =>
		compactionEntryLabel(entry, portableCompactionSymbols),
});
||||||| 571236a1085b
=======
import { shortenEmbeddedPaths } from "./tool-render/util";

declare global {
	var ompJson: { stringifyJsonIteratively: typeof stringifyJsonIteratively };
	var ompShortenEmbeddedPaths: typeof shortenEmbeddedPaths;
}

globalThis.ompJson = { stringifyJsonIteratively };
globalThis.ompShortenEmbeddedPaths = shortenEmbeddedPaths;
>>>>>>> 899836acd5f0
