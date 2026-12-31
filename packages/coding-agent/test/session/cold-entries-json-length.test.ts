import { describe, expect, it } from "bun:test";
import { quotedJsonLength } from "@oh-my-pi/pi-coding-agent/session/cold-entries";

/** One unit of each kind JSON text counts apart, surrogates included. */
const UNITS = [
	// A quote and a backslash, escaped in two units.
	0x22,
	0x5c,
	// Every control character: five escaped in two units, the others in six.
	...Array.from({ length: 0x20 }, (_, unit) => unit),
	// Units JSON writes as they are, DEL and the line and paragraph separators among them.
	0x20,
	0x41,
	0x7e,
	0x7f,
	0x80,
	0x85,
	0xe9,
	0x7ff,
	0x800,
	0x2028,
	0x2029,
	0x6f22,
	0xfffd,
	0xffff,
	// High surrogates, then low ones: a high one before a low one is a pair, any other a lone surrogate.
	0xd800,
	0xd83d,
	0xdbff,
	0xdc00,
	0xde00,
	0xdfff,
];

function generatedStrings(): string[] {
	const strings = [""];
	for (let unit = 0; unit <= 0xffff; unit++) strings.push(String.fromCharCode(unit));
	for (const first of UNITS) for (const second of UNITS) strings.push(String.fromCharCode(first, second));
	let state = 7;
	const draw = (bound: number): number => {
		state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
		return Math.floor((state / 0x80000000) * bound);
	};
	for (let index = 0; index < 2_000; index++) {
		strings.push(String.fromCharCode(...Array.from({ length: draw(48) }, () => UNITS[draw(UNITS.length)])));
	}
	return strings;
}

// A cold entry's marks are admitted by this count in place of the JSON text itself: a count off by one unit records
// marks from a value one escape past its bound, or refuses them for one within it.
describe("quotedJsonLength", () => {
	it("is the UTF-16 length of the JSON text of every single unit, every pair of the listed units and 2,000 strings drawn from them", () => {
		const wrong = generatedStrings().filter(text => quotedJsonLength(text) !== JSON.stringify(text).length);
		expect(wrong).toEqual([]);
	});
});
