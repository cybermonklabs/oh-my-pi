const MIN_CHUNK = 2_048;
const MEAN_CHUNK = 8_192;
const MAX_CHUNK = 32_768;

const gear = new Uint32Array(256);
let seed = 0x3193cc27;
for (let i = 0; i < gear.length; i++) {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	gear[i] = seed >>> 0;
}

/** Boundaries converge again after an insertion, unlike fixed-size blocks. */
export function* contentDefinedRequestChunks(bytes: Uint8Array): Generator<Uint8Array> {
	let start = 0;
	let hash = 0;
	for (let offset = 0; offset < bytes.length; offset++) {
		hash = (hash * 2 + gear[bytes[offset]!]!) >>> 0;
		const length = offset - start + 1;
		if (length >= MIN_CHUNK && ((hash & (MEAN_CHUNK - 1)) === 0 || length === MAX_CHUNK)) {
			yield bytes.subarray(start, offset + 1);
			start = offset + 1;
			hash = 0;
		}
	}
	if (start < bytes.length) yield bytes.subarray(start);
}
