import type { ArtifactAllocator } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { spillUrlIds } from "@oh-my-pi/pi-utils";

/**
 * The one spill id `text` names (`local://<id>.log`): the id the store gave, which a test reads back instead of
 * expecting a count from 0. Throws when `text` names none or several.
 */
export function onlySpillId(text: string): string {
	const ids = spillUrlIds(text);
	if (ids.length !== 1) throw new Error(`Expected one spill URL, found ${ids.length}: ${text}`);
	return String(ids[0]);
}

/** Allocator that hands an `OutputSink` the fixed file `path` as spill `id`. */
export function spillTo(path: string, id: string): ArtifactAllocator {
	return async () => ({ id, path });
}
