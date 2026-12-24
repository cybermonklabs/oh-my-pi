/**
 * A fixed-size Bloom filter of the keys a bounded fixture reducer dropped, as base64 text a reducer state can hold.
 * It answers "may have been dropped" for every key it holds and for a few others: a reducer that finds a key there
 * cannot tell an older entry of that key from a new one, and throws the typed error for any read that depends on it.
 * A false positive costs a full read, never a wrong answer. The filter does not grow; past some thousands of keys it
 * fills, and more reads throw.
 */

/** Bits of the filter: 64 Ki, 8 KiB. */
const EVICTED_BITS = 1 << 16;
/** Bit positions each key sets, `(h1 + j * h2) mod EVICTED_BITS`, as the resume record's id set computes them. */
const EVICTED_HASHES = 7;

let decoded: { text: string; bits: Uint8Array } | undefined;

function bitsOf(text: string): Uint8Array {
	if (decoded?.text === text) return decoded.bits;
	const bits = text === "" ? new Uint8Array(EVICTED_BITS / 8) : new Uint8Array(Buffer.from(text, "base64"));
	decoded = { text, bits };
	return bits;
}

function positions(key: string): number[] {
	const h1 = Bun.hash.murmur32v3(key, 0);
	const h2 = Bun.hash.murmur32v3(key, 1);
	return Array.from({ length: EVICTED_HASHES }, (_, j) => (h1 + j * h2) % EVICTED_BITS);
}

/** Whether `filter` (base64 text; "" for none) may hold `key`. */
export function mayHaveDropped(filter: string, key: string): boolean {
	if (filter === "") return false;
	const bits = bitsOf(filter);
	return positions(key).every(bit => (bits[bit >> 3]! & (1 << (bit & 7))) !== 0);
}

/** `filter` with `keys` added. */
export function withDropped(filter: string, keys: readonly string[]): string {
	if (keys.length === 0) return filter;
	const bits = new Uint8Array(bitsOf(filter));
	for (const key of keys) for (const bit of positions(key)) bits[bit >> 3] = bits[bit >> 3]! | (1 << (bit & 7));
	return Buffer.from(bits).toString("base64");
}
