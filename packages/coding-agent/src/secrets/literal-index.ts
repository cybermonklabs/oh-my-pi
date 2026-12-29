/**
 * The literal index: says in one scan each which of a set of literals a text can hold at all, and
 * where. A key is a literal's first {@link KEY_CHARS} characters. The index finds the keys in a
 * text and then confirms a literal with a plain comparison. The session-store matcher and the
 * provider obfuscator's literal detectors both search with it.
 *
 * The literals are only ever data here: no RegExp, function or other compiled code is made from
 * one. A CPU profile names a RegExp's frame by its source, so a pattern made of secret values would
 * put them in every profile of the process.
 *
 * How it finds the keys:
 * - A short key, of fewer than {@link LONG_KEY_CHARS} characters, is a whole literal. With few of
 *   them and no case to ignore, each is found with `indexOf`, and so is each key of one or two
 *   characters while there are few of those.
 * - Each other short key is found by a pass that reads the pair of characters at each multiple of
 *   its stride, one less than the length of the shortest such key. Every pair at the first `stride`
 *   offsets of each of these keys has a bit in a filter, so an occurrence holds a read pair whose
 *   bit is set; only near such a pair does the pass walk the trie of the keys, from each character
 *   whose pair and third character can start a key.
 * - A long key is found the same way by a pass that reads triples, whose stride is two less than
 *   the length of the shortest long key and whose filter is hashed.
 */

/** The characters of a literal's start that its key holds. */
const KEY_CHARS = 32;

/** The length from which a key is long: found by the pass that reads triples. */
const LONG_KEY_CHARS = 8;

/** The most short keys found with one `indexOf` each; past this they are found by the pass that reads pairs. */
const MAX_SEARCHED_SHORT_KEYS = 4;

/** The slots of a triple filter: one bit for each value {@link tripleSlot} takes. */
const TRIPLE_SLOTS = 1 << 18;

/** The slots of a pair filter: one bit for each value {@link pairSlot} takes. */
const PAIR_SLOTS = 1 << 16;

/** The share of a filter's slots its bits may take, so that a pair or triple of other text hits it rarely. */
const FILTER_DENSITY = 8;

/**
 * The filters of a pass that does not run. Every filter is an `Int32Array`: a word with its top bit
 * set then reads as an int32, where a `Uint32Array` would read a double and deoptimize the scan.
 */
const NO_BITS = new Int32Array(0);

const NON_ASCII_RE = /[^\x00-\x7F]/;

/**
 * Whether every character of `text` is ASCII: the rule a case-insensitive index holds its literals to,
 * which a caller that must not see the constructor throw checks first.
 */
export function isAscii(text: string): boolean {
	return !NON_ASCII_RE.test(text);
}

/** Where a key occurs in a text: the literals that start with it, and the indexes of its first and of its last occurrence. */
export interface KeyReach {
	readonly literals: readonly string[];
	first: number;
	last: number;
}

/** The slot of two characters in a pair filter: one slot for each pair of ASCII characters, shared otherwise. */
function pairSlot(first: number, second: number): number {
	return ((first << 7) ^ second) & (PAIR_SLOTS - 1);
}

/** The slot of three characters in a triple filter: a hash, in 32-bit integer arithmetic. */
function tripleSlot(first: number, second: number, third: number): number {
	return (Math.imul(first, 14_385) + Math.imul(second, 1031) + third) & (TRIPLE_SLOTS - 1);
}

/**
 * Whether `literal`, which is in lower case, starts at `at` in `text` up to ASCII case: an ASCII
 * capital of the text compares as its small letter, every other character as it is.
 */
function startsAtIgnoringAsciiCase(text: string, literal: string, at: number): boolean {
	if (at + literal.length > text.length) return false;
	for (let offset = 0; offset < literal.length; offset++) {
		const code = text.charCodeAt(at + offset);
		if ((code >= 0x41 && code <= 0x5a ? code + 0x20 : code) !== literal.charCodeAt(offset)) return false;
	}
	return true;
}

/** A node of the trie while it is built: its children by character, and the key that ends at it. */
interface BuildNode {
	readonly children: Map<number, BuildNode>;
	key: string | undefined;
}

/**
 * Finds held literals in a text: each literal by its key. An empty literal is left out.
 *
 * Under `ignoreCase` it finds each literal up to ASCII case: the literals and keys are held in lower
 * case, and each ASCII capital of a text is read as its small letter. Every literal must then be
 * ASCII: for another, the lower-case fold and the ASCII comparison disagree.
 */
export class LiteralIndex {
	readonly #ignoreCase: boolean;
	/**
	 * What the filters OR into each character they read: 0, or under `ignoreCase` 0x20, which reads
	 * an ASCII capital as its small letter. It also merges other characters, so a filter only ever
	 * says that a key may start; the trie walk compares exactly.
	 */
	readonly #filterFold: number;
	/** The ids of the short keys found with `indexOf`, and the keys by id. */
	readonly #searchedKeys: number[] = [];
	readonly #keys: string[] = [];
	/** For the pass that reads pairs: the pairs read are those at each multiple of the stride; 0 when it does not run. */
	readonly #pairStride: number = 0;
	/** For the pass that reads pairs, a bit at the {@link pairSlot} of each pair at the first `#pairStride` offsets of each of its keys. */
	readonly #stridePairs: Int32Array = NO_BITS;
	/**
	 * For the pass that reads pairs, at the {@link pairSlot} of the first two characters of each of
	 * its keys, a bit for its third character's low five bits; every bit for a key of two characters.
	 */
	readonly #startPairs: Int32Array = NO_BITS;
	/** For the pass that reads pairs, 1 at each character that is a key; `undefined` when no key it finds is one character long. */
	readonly #singles: Uint8Array | undefined;
	/** For the pass that reads triples: the triples read are those at each multiple of the stride; 0 when there is no long key. */
	readonly #tripleStride: number = 0;
	/** For the pass that reads triples, a bit at the {@link tripleSlot} of each triple at the first `#tripleStride` offsets of each long key. */
	readonly #strideTriples: Int32Array = NO_BITS;
	/** For the pass that reads triples, a bit at the {@link tripleSlot} of the first three characters of each long key. */
	readonly #startTriples: Int32Array = NO_BITS;
	/**
	 * The trie of the keys, node 0 its root, each chain of nodes with one child and no key made one
	 * node. The edges of node `n` are `#edgeStart[n]` up to `#edgeStart[n + 1]`, each the first
	 * character of a child's label, in ascending order, and that child.
	 */
	readonly #edgeStart: Int32Array;
	readonly #edgeChar: Uint16Array;
	readonly #edgeChild: Int32Array;
	/** The characters each node adds to its parent's, its edge's character first. */
	readonly #labels: string[];
	/** The id of the key that ends at each node, or -1. */
	readonly #keyId: Int32Array;
	/** By key id: the literals that start with the key. */
	readonly #literalsOf: (readonly string[])[] = [];
	/** By key id: 1 when the key is itself one of the literals, so the key occurs only where a literal does. */
	readonly #wholeKey: Uint8Array;

	/** Throws under `ignoreCase` for a literal that is not ASCII. */
	constructor(literals: Iterable<string>, options: { readonly ignoreCase?: boolean } = {}) {
		const ignoreCase = options.ignoreCase ?? false;
		this.#ignoreCase = ignoreCase;
		const fold = ignoreCase ? 0x20 : 0;
		this.#filterFold = fold;
		const held = new Set<string>();
		for (const literal of literals) {
			if (literal === "") continue;
			// The error names the rule, never the literal, which may be a secret.
			if (ignoreCase && !isAscii(literal)) {
				throw new Error("A case-insensitive literal index holds only ASCII literals");
			}
			held.add(ignoreCase ? literal.toLowerCase() : literal);
		}
		const byKey = new Map<string, string[]>();
		for (const literal of held) {
			const key = literal.slice(0, KEY_CHARS);
			const sharing = byKey.get(key);
			if (sharing === undefined) byKey.set(key, [literal]);
			else sharing.push(literal);
		}

		const root: BuildNode = { children: new Map(), key: undefined };
		for (const key of byKey.keys()) {
			let node = root;
			for (let offset = 0; offset < key.length; offset++) {
				const code = key.charCodeAt(offset);
				let child = node.children.get(code);
				if (child === undefined) {
					child = { children: new Map(), key: undefined };
					node.children.set(code, child);
				}
				node = child;
			}
			node.key = key;
		}

		// Number the nodes breadth first, each chain of nodes with one child and no key made one
		// node, whose label is the chain's characters; then lay the edges out by node.
		const nodes: BuildNode[] = [root];
		const labels = [""];
		const childIds: number[][] = [];
		for (let id = 0; id < nodes.length; id++) {
			const ids: number[] = [];
			for (const [code, first] of [...nodes[id].children].sort((a, b) => a[0] - b[0])) {
				let label = String.fromCharCode(code);
				let child = first;
				while (child.key === undefined && child.children.size === 1) {
					const [[next, only]] = child.children;
					label += String.fromCharCode(next);
					child = only;
				}
				ids.push(nodes.length);
				nodes.push(child);
				labels.push(label);
			}
			childIds.push(ids);
		}
		const edgeStart = new Int32Array(nodes.length + 1);
		const edgeChar = new Uint16Array(nodes.length - 1);
		const edgeChild = new Int32Array(nodes.length - 1);
		const keyId = new Int32Array(nodes.length).fill(-1);
		const wholeKey = new Uint8Array(byKey.size);
		let edges = 0;
		for (let id = 0; id < nodes.length; id++) {
			edgeStart[id] = edges;
			for (const child of childIds[id]) {
				edgeChar[edges] = labels[child].charCodeAt(0);
				edgeChild[edges] = child;
				edges++;
			}
			const key = nodes[id].key;
			if (key !== undefined) {
				const sharing = byKey.get(key)!;
				keyId[id] = this.#keys.length;
				if (sharing.includes(key)) wholeKey[this.#keys.length] = 1;
				this.#keys.push(key);
				this.#literalsOf.push(sharing);
			}
		}
		edgeStart[nodes.length] = edges;
		this.#edgeStart = edgeStart;
		this.#edgeChar = edgeChar;
		this.#edgeChild = edgeChild;
		this.#labels = labels;
		this.#keyId = keyId;
		this.#wholeKey = wholeKey;

		// Choose how each key is found.
		const shortIds: number[] = [];
		const longIds: number[] = [];
		for (let id = 0; id < this.#keys.length; id++) {
			(this.#keys[id].length < LONG_KEY_CHARS ? shortIds : longIds).push(id);
		}
		let pairIds = shortIds;
		if (!ignoreCase) {
			const tinyIds = shortIds.filter(id => this.#keys[id].length <= 2);
			if (shortIds.length <= MAX_SEARCHED_SHORT_KEYS) {
				this.#searchedKeys = shortIds;
				pairIds = [];
			} else if (tinyIds.length <= MAX_SEARCHED_SHORT_KEYS) {
				this.#searchedKeys = tinyIds;
				pairIds = shortIds.filter(id => this.#keys[id].length > 2);
			}
		}
		if (pairIds.length > 0) {
			const shortest = Math.min(...pairIds.map(id => this.#keys[id].length));
			// Each pair at a key's first `stride` offsets lies within the shortest key, and the filter stays sparse.
			const stride = Math.max(1, Math.min(shortest - 1, Math.floor(PAIR_SLOTS / FILTER_DENSITY / pairIds.length)));
			this.#pairStride = stride;
			this.#stridePairs = new Int32Array(PAIR_SLOTS >>> 5);
			this.#startPairs = new Int32Array(PAIR_SLOTS);
			let singles: Uint8Array | undefined;
			for (const id of pairIds) {
				const key = this.#keys[id];
				if (key.length === 1) {
					singles ??= new Uint8Array(1 << 16);
					singles[key.charCodeAt(0)] = 1;
					continue;
				}
				for (let offset = 0; offset < stride; offset++) {
					const slot = pairSlot(key.charCodeAt(offset) | fold, key.charCodeAt(offset + 1) | fold);
					this.#stridePairs[slot >>> 5] |= 1 << (slot & 31);
				}
				const slot = pairSlot(key.charCodeAt(0) | fold, key.charCodeAt(1) | fold);
				this.#startPairs[slot] |= key.length === 2 ? -1 : 1 << ((key.charCodeAt(2) | fold) & 31);
			}
			this.#singles = singles;
		}
		if (longIds.length > 0) {
			const shortest = Math.min(...longIds.map(id => this.#keys[id].length));
			// Each triple at a key's first `stride` offsets lies within the shortest key, and the filter stays sparse.
			const stride = Math.max(1, Math.min(shortest - 2, Math.floor(TRIPLE_SLOTS / FILTER_DENSITY / longIds.length)));
			this.#tripleStride = stride;
			this.#strideTriples = new Int32Array(TRIPLE_SLOTS >>> 5);
			this.#startTriples = new Int32Array(TRIPLE_SLOTS >>> 5);
			for (const id of longIds) {
				const key = this.#keys[id];
				for (let offset = 0; offset < stride; offset++) {
					const slot = tripleSlot(
						key.charCodeAt(offset) | fold,
						key.charCodeAt(offset + 1) | fold,
						key.charCodeAt(offset + 2) | fold,
					);
					this.#strideTriples[slot >>> 5] |= 1 << (slot & 31);
				}
				const slot = tripleSlot(key.charCodeAt(0) | fold, key.charCodeAt(1) | fold, key.charCodeAt(2) | fold);
				this.#startTriples[slot >>> 5] |= 1 << (slot & 31);
			}
		}
	}

	/** Whether some literal occurs in `text`. */
	test(text: string): boolean {
		for (const id of this.#searchedKeys) {
			if (text.includes(this.#keys[id])) return true;
		}
		return this.#pairPass(text, null) || this.#triplePass(text, null);
	}

	/**
	 * The reach of each key that occurs in `text`, or `undefined` when none does: only a literal of
	 * such a key can occur in the text, and only starting within that reach.
	 */
	reachesIn(text: string): Iterable<KeyReach> | undefined {
		const reaches = new Map<number, KeyReach>();
		for (const id of this.#searchedKeys) {
			const first = text.indexOf(this.#keys[id]);
			if (first === -1) continue;
			const last = text.lastIndexOf(this.#keys[id]);
			const reach = reaches.get(id);
			if (reach === undefined) {
				reaches.set(id, { literals: this.#literalsOf[id], first, last });
			} else {
				reach.first = Math.min(reach.first, first);
				reach.last = Math.max(reach.last, last);
			}
		}
		this.#pairPass(text, reaches);
		this.#triplePass(text, reaches);
		return reaches.size === 0 ? undefined : reaches.values();
	}

	/**
	 * The pass for the short keys that `indexOf` does not find: reads the pair at each multiple of
	 * the stride, and where its bit is set, walks the trie from each of the `stride` characters up to
	 * it whose pair and third character can start a key; at a stride of one, also from each
	 * character that is a key. With `reaches` it adds each key found; without, it says whether a
	 * literal occurs.
	 */
	#pairPass(text: string, reaches: Map<number, KeyReach> | null): boolean {
		const stride = this.#pairStride;
		if (stride === 0) return false;
		const stridePairs = this.#stridePairs;
		const startPairs = this.#startPairs;
		const singles = this.#singles;
		const fold = this.#filterFold;
		const length = text.length;
		for (let at = 0; at < length; at += stride) {
			// A key of one character makes the stride one. Its table is read with an exact fold.
			if (singles !== undefined) {
				const code = text.charCodeAt(at);
				if (singles[code >= 0x41 && code <= 0x5a && fold !== 0 ? code + 0x20 : code] === 1) {
					if (this.#walk(text, at, reaches)) return true;
					continue;
				}
			}
			if (at + 1 === length) break;
			const slot = pairSlot(text.charCodeAt(at) | fold, text.charCodeAt(at + 1) | fold);
			if (((stridePairs[slot >>> 5] >>> (slot & 31)) & 1) === 0) continue;
			let start = Math.max(0, at - stride + 1);
			let first = text.charCodeAt(start) | fold;
			for (; start <= at; start++) {
				const second = text.charCodeAt(start + 1) | fold;
				const thirds = startPairs[pairSlot(first, second)];
				first = second;
				if (thirds === 0) continue;
				// Past the end, the third character reads as -1, so bit 31, which a key of two characters sets.
				const third = start + 2 < length ? text.charCodeAt(start + 2) | fold : -1;
				if (((thirds >>> (third & 31)) & 1) === 0) continue;
				if (this.#walk(text, start, reaches)) return true;
			}
		}
		return false;
	}

	/**
	 * The pass for the long keys: reads the triple at each multiple of the stride, and where its bit
	 * is set, walks the trie from each of the `stride` characters up to it whose triple starts a long
	 * key. An occurrence of a long key starts at most `stride - 1` characters before such a read.
	 */
	#triplePass(text: string, reaches: Map<number, KeyReach> | null): boolean {
		const stride = this.#tripleStride;
		if (stride === 0) return false;
		const strideTriples = this.#strideTriples;
		const startTriples = this.#startTriples;
		const fold = this.#filterFold;
		const length = text.length;
		for (let at = 0; at + 2 < length; at += stride) {
			const slot = tripleSlot(
				text.charCodeAt(at) | fold,
				text.charCodeAt(at + 1) | fold,
				text.charCodeAt(at + 2) | fold,
			);
			if (((strideTriples[slot >>> 5] >>> (slot & 31)) & 1) === 0) continue;
			let start = Math.max(0, at - stride + 1);
			let first = text.charCodeAt(start) | fold;
			let second = text.charCodeAt(start + 1) | fold;
			for (; start <= at; start++) {
				const third = text.charCodeAt(start + 2) | fold;
				const startSlot = tripleSlot(first, second, third);
				first = second;
				second = third;
				if (((startTriples[startSlot >>> 5] >>> (startSlot & 31)) & 1) === 0) continue;
				if (this.#walk(text, start, reaches)) return true;
			}
		}
		return false;
	}

	/**
	 * Walks the trie from `at`: each key it passes starts there. With `reaches` it adds each such
	 * key; without, it returns true once a literal of one starts there.
	 */
	#walk(text: string, at: number, reaches: Map<number, KeyReach> | null): boolean {
		const ignoreCase = this.#ignoreCase;
		for (let node = 0, offset = at; offset < text.length;) {
			node = this.#childAt(node, text, offset);
			if (node < 0) return false;
			offset += this.#labels[node].length;
			const id = this.#keyId[node];
			if (id < 0) continue;
			if (reaches === null) {
				if (this.#wholeKey[id] === 1) return true;
				for (const literal of this.#literalsOf[id]) {
					if (ignoreCase ? startsAtIgnoringAsciiCase(text, literal, at) : text.startsWith(literal, at)) {
						return true;
					}
				}
				continue;
			}
			const reach = reaches.get(id);
			if (reach === undefined) {
				reaches.set(id, { literals: this.#literalsOf[id], first: at, last: at });
			} else {
				reach.first = Math.min(reach.first, at);
				reach.last = Math.max(reach.last, at);
			}
		}
		return false;
	}

	/** The child of `node` whose whole label starts at `offset` in `text`, or -1. */
	#childAt(node: number, text: string, offset: number): number {
		const ignoreCase = this.#ignoreCase;
		let code = text.charCodeAt(offset);
		if (ignoreCase && code >= 0x41 && code <= 0x5a) code += 0x20;
		const chars = this.#edgeChar;
		let low = this.#edgeStart[node];
		let high = this.#edgeStart[node + 1];
		while (low < high) {
			const middle = (low + high) >>> 1;
			const char = chars[middle];
			if (char < code) low = middle + 1;
			else if (char > code) high = middle;
			else {
				const child = this.#edgeChild[middle];
				const label = this.#labels[child];
				if (label.length === 1) return child;
				if (ignoreCase) return startsAtIgnoringAsciiCase(text, label, offset) ? child : -1;
				return text.startsWith(label, offset) ? child : -1;
			}
		}
		return -1;
	}
}
