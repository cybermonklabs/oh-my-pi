import type { JobTextChunk, JobTextSource } from "./types";

/** Characters a {@link TextTap} keeps by default: its newest 256 Ki. */
const DEFAULT_CAPACITY = 256 * 1024;

/**
 * `text` with its own characters only, for text that is kept.
 *
 * `String.prototype.slice` returns a view on the string it came from in JavaScriptCore, and a view keeps the
 * whole source alive: a tap handed a window cut from a tool's output kept every character of that output.
 * Measured in bun 1.4.4: five 32 Ki windows of 4 Mi sources held 20,974,474 B of heap as views and 164,296 B
 * as this copy. The cost is linear in the characters copied, whatever they are, but not at one rate: about
 * 3 to 7 ns per character of ASCII and 5 ns of CJK, and about 20 ns for text whose every unit is a control
 * character, which JSON writes as a six-character escape (0.2 ms, 1.4 ms and 5.5 ms for a 256 Ki window).
 * The same measurement rejects the cheaper idioms: a UTF-8 `Buffer` round trip releases the source but turns
 * a lone surrogate — a tool result cut between the halves of a pair — into U+FFFD; `utf16le` keeps every
 * character and costs a flat 1.2 to 2.6 ns per character, but gives a 16-bit string, so the copy the tap
 * keeps is two bytes per character (4,194,400 B against 2,097,536 B for eight 256 Ki ASCII windows) — it
 * buys back the escape cost with the retention this copy exists to bound; `latin1` corrupts anything above
 * U+00FF; `padStart`, `repeat`, `normalize`, a template concat and `(" " + text).slice(1)` all still view
 * the source; and `split("\n").join("\n")` returns the same string, view and all, when the text holds no newline.
 */
export function ownCharacters(text: string): string {
	return JSON.parse(JSON.stringify(text)) as string;
}

/**
 * Text appended over time and kept as its newest `capacity` UTF-16 units,
 * readable from any retained offset: a bash job's own output, or a
 * subagent's finished tool results.
 */
export class TextTap implements JobTextSource {
	#text = "";
	/** Offset of `#text[0]`. */
	#start = 0;
	#open = true;
	readonly #capacity: number;

	constructor(
		readonly id: string,
		readonly label: string,
		capacity = DEFAULT_CAPACITY,
	) {
		this.#capacity = Math.max(1, capacity);
	}

	append(text: string): void {
		if (!this.#open || text.length === 0) return;
		// Owned as it arrives, not at the trim: what a caller appends is often a window it cut out of a much
		// larger string (the tail of a tool result, a slice of a file it read), and keeping that window keeps
		// the whole string for as long as the tap keeps it. A tap pays once for the characters it is given,
		// whatever a later trim does with them (see {@link ownCharacters} for both measurements).
		this.#text += ownCharacters(text);
		// Trim in batches so a stream of small appends does not copy the
		// retained text on every chunk.
		const excess = this.#text.length - this.#capacity;
		if (excess > this.#capacity / 4) {
			// A copy, not the slice itself: the slice would be a view of the appended text as a whole, so the
			// tap would keep every character ever appended (see {@link ownCharacters}).
			this.#text = ownCharacters(this.#text.slice(excess));
			this.#start += excess;
		}
	}

	/** No more text will arrive. */
	close(): void {
		this.#open = false;
	}

	/**
	 * Let go of the retained text. Offsets go on counting from where the text ended, so a reader holding an
	 * older offset reads an empty window at the end rather than text from the wrong place. An open tap keeps
	 * taking appends; a subagent's tap forgotten at parking starts empty if the agent is revived.
	 */
	forget(): void {
		this.#start += this.#text.length;
		this.#text = "";
	}

	read(from: number): JobTextChunk {
		const end = this.#start + this.#text.length;
		const kept = Math.max(this.#start, end - this.#capacity);
		const start = Math.min(Math.max(from, kept), end);
		const at = start - this.#start;
		// `slice(0)` is the retained text itself, which already holds only its own characters; any other
		// slice is a view of it, so the reader that keeps the chunk would keep the whole window with it.
		return { start, end, text: at === 0 ? this.#text : ownCharacters(this.#text.slice(at)), open: this.#open };
	}
}
