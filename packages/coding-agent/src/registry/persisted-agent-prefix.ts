import type { SessionStorage } from "../session/session-storage";

/** Feed one record at a time so the parser cannot run ahead of the visitor. */
export async function* metadataPrefixChunks(
	storage: SessionStorage,
	sessionFile: string,
	maxBytes: number,
): AsyncGenerator<Uint8Array> {
	const [prefix] = await storage.readTextSlices(sessionFile, maxBytes, 0);
	const encoder = new TextEncoder();
	let start = 0;
	for (let end = prefix.indexOf("\n"); end !== -1; end = prefix.indexOf("\n", start)) {
		yield encoder.encode(prefix.slice(start, end + 1));
		start = end + 1;
	}
}
