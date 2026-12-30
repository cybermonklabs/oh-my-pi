/**
 * Plants for compaction-live-context-release-probe.ts: each holds the first prompt's bytes in one form a JS
 * program can hold, from the moment that prompt is made to the end of the run, so a release reading of a run
 * with a plant must name the first prompt, or name the form as one it cannot see. The probe takes a plant's
 * name as its second argument and calls {@link preparePlant} before its first turn, {@link plant} as it makes
 * the first prompt, {@link beforePlantReading} just before each reading and {@link verifyPlant} after its last
 * reading, which throws unless the plant still held that prompt then. A plant holds nothing else of the
 * prompt: the release test runs each in a probe of its own, so no form stands in for another.
 */

/** Made as this module loads: a buffer a program makes before anything it imports could watch it. */
const moduleLoadSlot = new DataView(new ArrayBuffer(60_048));

/** What a plant holds, and what reads it back. */
interface Held {
	/** The first characters of what the plant holds, read back from the form it holds them in. */
	readBack(): Promise<string>;
	/** Makes the form anew just before a reading, for a form that reading something can change. */
	beforeReading?(): void;
}

type Prepared = (text: string) => Held;

/** Writes `text`'s characters into `view` one byte each, as far as both reach. */
function writeBytes(view: DataView, text: string, from = 0): void {
	const end = Math.min(view.byteLength, text.length - from);
	for (let at = 0; at < end; at++) view.setUint8(at, text.charCodeAt(from + at));
}

function readBytes(view: DataView, length = 32): string {
	let text = "";
	for (let at = 0; at < Math.min(length, view.byteLength); at++) text += String.fromCharCode(view.getUint8(at));
	return text;
}

/** One flat string of `text`'s characters from `from` to `to`, sharing nothing with `text`. */
function flatCopy(text: string, from = 0, to = text.length): string {
	return Buffer.from(text.slice(from, to), "latin1").toString("latin1");
}

/** A plant that writes the prompt into a view made before it. */
function intoView(view: DataView): Prepared {
	return text => {
		writeBytes(view, text);
		return { readBack: async () => readBytes(view) };
	};
}

/** Each plant by name, made before the first turn; what it returns is what it does with the first prompt. */
const PLANTS: Record<string, () => Prepared | Promise<Prepared>> = {
	// A buffer the probe's old readings saw: the same-run controls.
	"ctl-dv": () => intoView(new DataView(new ArrayBuffer(60_000))),
	"ctl-u8new": () => text => {
		const bytes = new Uint8Array(90_000);
		for (let at = 0; at < text.length && at < bytes.length; at++) bytes[at] = text.charCodeAt(at);
		return { readBack: async () => readBytes(new DataView(bytes.buffer)) };
	},
	"ctl-strwhole": () => text => {
		const copy = flatCopy(text);
		return { readBack: async () => copy.slice(0, 32) };
	},
	// Two bytes of the prompt in each element of a view of another kind.
	u16: () => {
		const elements = new Uint16Array(30_040);
		return text => {
			for (let at = 0; at < elements.length; at++) {
				elements[at] = (text.charCodeAt(2 * at) & 0xff) | ((text.charCodeAt(2 * at + 1) & 0xff) << 8);
			}
			return { readBack: async () => readBytes(new DataView(elements.buffer)) };
		};
	},
	// A `DataView` over the buffer of a `Uint8Array` nothing holds any more.
	dvu8: () => intoView(new DataView(new Uint8Array(60_016).buffer)),
	// A buffer made empty and resized to a body's size.
	rs: () => {
		const buffer = new ArrayBuffer(0, { maxByteLength: 60_032 });
		buffer.resize(60_032);
		return intoView(new DataView(buffer));
	},
	modload: () => intoView(moduleLoadSlot),
	// The prompt in pieces shorter than any size a reading once required.
	chunk: () => text => {
		const pieces: Uint8Array[] = [];
		for (let piece = 0; piece < 3; piece++) {
			const bytes = new Uint8Array(30_000);
			for (let at = 0; at < bytes.length && piece * 30_000 + at < text.length; at++) {
				bytes[at] = text.charCodeAt(piece * 30_000 + at);
			}
			pieces.push(bytes);
		}
		return { readBack: async () => readBytes(new DataView(pieces[0]!.buffer)) };
	},
	strchunk: () => text => {
		const pieces: string[] = [];
		for (let at = 0; at < text.length; at += 20_000) pieces.push(flatCopy(text, at, at + 20_000));
		return { readBack: async () => pieces[0]!.slice(0, 32) };
	},
	// `ctl-dv` beside an empty buffer of 33,500 bytes, which no reading may take for anything.
	decoy: () => {
		const decoy = new DataView(new ArrayBuffer(33_500));
		const view = new DataView(new ArrayBuffer(60_000));
		return text => {
			writeBytes(view, text);
			return { readBack: async () => (decoy.byteLength === 33_500 ? readBytes(view) : "") };
		};
	},
	// A 16-byte buffer resized to a body's size before the first turn.
	resized16: () => {
		const buffer = new ArrayBuffer(16, { maxByteLength: 60_064 });
		buffer.resize(60_064);
		return intoView(new DataView(buffer));
	},
	// The prompt across three buffers, each smaller than a body. A loop, not a closure: a closure that read
	// `text` would keep the prompt's string alive through the scope `readBack` shares with it.
	split: () => text => {
		const parts: DataView[] = [];
		for (const [index, bytes] of [24_000, 24_000, text.length - 48_000].entries()) {
			const view = new DataView(new ArrayBuffer(bytes));
			writeBytes(view, text, index * 24_000);
			parts.push(view);
		}
		return { readBack: async () => readBytes(parts[0]!) };
	},
	// A buffer the runtime made natively.
	native: async () => intoView(new DataView(await new Response(new Uint8Array(60_096)).arrayBuffer())),
	// The prompt as UTF-16 code units, two bytes each.
	utf16: () => text => {
		const units = new Uint16Array(text.length);
		for (let at = 0; at < text.length; at++) units[at] = text.charCodeAt(at);
		return { readBack: async () => String.fromCharCode(...units.subarray(0, 32)) };
	},
	// A growable shared buffer, grown to a body's size as the prompt is written into it.
	grown: () => text => {
		const buffer = new SharedArrayBuffer(16, { maxByteLength: 200_000 });
		buffer.grow(60_112);
		const view = new DataView(buffer);
		writeBytes(view, text);
		return { readBack: async () => readBytes(view) };
	},
	// A view that follows its resizable buffer's length, which the view's own fields do not hold.
	tracking: () => text => {
		const bytes = new Uint8Array(new ArrayBuffer(16, { maxByteLength: 200_000 }));
		(bytes.buffer as ArrayBuffer).resize(60_128);
		for (let at = 0; at < bytes.length && at < text.length; at++) bytes[at] = text.charCodeAt(at);
		return { readBack: async () => String.fromCharCode(...bytes.subarray(0, 32)) };
	},
	// Eight bytes of a `Buffer` the runtime made with the whole prompt, which nothing else holds: the view keeps
	// all of it alive, and no buffer object was ever made for it, so only the view leads to it.
	window: () => text => {
		const window = Buffer.from(text, "latin1").subarray(0, 8);
		return { readBack: async () => readBytes(new DataView(window.buffer, 0, 32)) };
	},
	// A 200-character substring of the prompt the engine has resolved, between two of its marks: it shares the
	// prompt's characters, all of them, and keeps them alive after the session lets the prompt go, so only a
	// reading of the whole string it was cut from finds a mark. Nothing else holds the prompt.
	shared: () => text => {
		const cut = { text: text.slice(1_040, 1_240) };
		/z{3}/.test(cut.text);
		return { readBack: async () => cut.text };
	},
	// A copy of 600 characters from the middle of the prompt: past the interval of its marks.
	piece: () => text => {
		const copy = flatCopy(text, 1_000, 1_600);
		return { readBack: async () => copy.slice(24, 36) };
	},
	// The prompt's mark across the join of two strings, neither of which holds a whole mark: a rope, joined just
	// before each reading, as anything that reads a rope's characters makes it one flat string.
	rope: () => text => {
		const left = flatCopy(text, 192, 518);
		const right = flatCopy(text, 518, 832);
		let joined = "";
		return {
			beforeReading: () => {
				joined = left + right;
			},
			readBack: async () => joined,
		};
	},
	// 523 characters of the prompt from its second as UTF-16 code units, the high byte first: its only whole
	// mark ends at the store's last byte.
	utf16be: () => text => {
		const view = new DataView(new ArrayBuffer(2 * 523));
		for (let at = 0; at < 523; at++) view.setUint16(at * 2, text.charCodeAt(at + 1), false);
		return {
			readBack: async () => {
				let read = "";
				for (let at = 0; at < 523; at++) read += String.fromCharCode(view.getUint16(at * 2, false));
				return read;
			},
		};
	},
	// A typed array given a named property, which gives it storage for properties and no buffer object: it
	// holds its elements itself.
	u8prop: () => text => {
		const bytes = Object.assign(new Uint8Array(60_176), { tag: { kept: true } });
		for (let at = 0; at < bytes.length && at < text.length; at++) bytes[at] = text.charCodeAt(at);
		return { readBack: async () => String.fromCharCode(...bytes.slice(0, 32)) };
	},
	// The prompt as an object's property key: its shape names the key, and no string cell need hold it once the
	// string the key was made from is gone.
	atomkey: () => text => {
		const holder: Record<string, number> = {};
		holder[flatCopy(text)] = 1;
		return { readBack: async () => Object.keys(holder)[0]!.slice(0, 32) };
	},
	// The prompt as a key of a dictionary, an object many keys were deleted from: its property table holds the
	// key.
	dictkey: () => text => {
		const holder: Record<string, number> = {};
		holder[flatCopy(text)] = 1;
		const others = Array.from({ length: 70 }, (_, index) => `other ${index}`);
		for (const key of others) holder[key] = 1;
		for (const key of others) delete holder[key];
		return { readBack: async () => Object.keys(holder)[0]!.slice(0, 32) };
	},
	// Limits, which a reading is expected not to see: a `Blob`'s bytes, which no string or store cell
	// holds, a copy of 400 characters that holds no whole mark, and a function's source text, which the
	// engine's source provider keeps and the heap snapshot does not show.
	blob: () => text => {
		const blob = new Blob([text]);
		return { readBack: async () => (await blob.text()).slice(0, 32) };
	},
	"sub-floor": () => text => {
		const copy = flatCopy(text, 1_037, 1_437);
		return { readBack: async () => copy };
	},
	fnsrc: () => text => {
		const made = new Function(`/*${flatCopy(text)}*/ return 1;`);
		return {
			readBack: async () => {
				const source = made.toString();
				const at = source.indexOf("/*") + 2;
				return source.slice(at, at + 32);
			},
		};
	},
};

/** What each plant reads back once its readings are over: the first prompt's mark, else the bytes it holds. */
const READ_BACK: Record<string, (held: string) => boolean> = {
	piece: held => held === promptMark(),
	shared: held => held.length === 200 && !held.includes("[") && /^[0-9a-f]+$/.test(held),
	"sub-floor": held => held.length === 400 && !held.includes("[") && /^[0-9a-f]+$/.test(held),
	rope: held => held.length === 640 && held.indexOf(promptMark()) === 320,
	utf16be: held => held.length === 523 && held.indexOf(promptMark()) === 511 && held.endsWith(promptMark()),
};

let prepared: Prepared | undefined;
let held: Held | undefined;

/** The first prompt's mark, made only when a plant is verified: no string holds it before. */
function promptMark(): string {
	return ["[", "[", "PROMPT", "-", "0", "]", "]"].join("");
}

/** Makes the plant `name` before the first turn; no plant when `name` is undefined. */
export async function preparePlant(name: string | undefined): Promise<void> {
	if (name === undefined) return;
	const make = PLANTS[name];
	if (!make) throw new Error(`No plant named ${name}`);
	prepared = await make();
}

/** Has the plant hold the first prompt, `text`. */
export function plant(text: string): void {
	if (prepared) held = prepared(text);
}

/** Has the plant make its form anew, just before a reading. */
export function beforePlantReading(): void {
	held?.beforeReading?.();
}

/** `name` verified after the readings, or `undefined` without a plant; throws if the plant lost the prompt. */
export async function verifyPlant(name: string | undefined): Promise<string | undefined> {
	if (name === undefined) return undefined;
	if (!held) throw new Error(`The plant ${name} was never given the first prompt`);
	const read = await held.readBack();
	const holds = READ_BACK[name] ?? ((text: string) => text.startsWith(promptMark()));
	if (!holds(read)) throw new Error(`The plant ${name} no longer holds the first prompt: ${JSON.stringify(read)}`);
	return `${name} verified`;
}
