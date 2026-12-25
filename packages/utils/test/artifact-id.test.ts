import { describe, expect, it } from "bun:test";
import {
	ARTIFACT_ID_PATTERN,
	ARTIFACT_ID_RANDOM_SPACE,
	ARTIFACT_ID_TIME_RANGE,
	artifactIdOfFileName,
	artifactUrlIds,
	compareArtifactIds,
	isArtifactId,
	newArtifactId,
	type RandomBytes,
} from "@oh-my-pi/pi-utils";

const NEW_ID = /^[0-9a-z]{9}-[0-9a-z]{13}$/;
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
/** New ids made on 2025-12-25, in the order they were made. */
const EARLIER = "0mjlwa3k2-q7z0x4m1p9b2c";
const LATER = "0mjlwb000-a00000000000z";

/** A random source that gives `bytes` in turn, over and over. */
function cycling(...bytes: number[]): RandomBytes {
	let next = 0;
	return pool => {
		for (let index = 0; index < pool.length; index++) pool[index] = bytes[next++ % bytes.length]!;
	};
}

describe("newArtifactId", () => {
	it("makes the time in 9 base36 digits, a hyphen, then 13 base36 characters", () => {
		const now = Date.UTC(2026, 11, 25, 12, 0, 0);
		const id = newArtifactId({ now });
		expect(id).toMatch(NEW_ID);
		expect(Number.parseInt(id.slice(0, 9), 36)).toBe(now);
		expect(isArtifactId(id)).toBe(true);
	});

	it("refuses a time outside 2020 to 2200, rather than folding two readings onto one encoded time", () => {
		const [start, end] = ARTIFACT_ID_TIME_RANGE;
		for (const now of [0, -5, start - 1, end, Date.UTC(2300, 0, 1), Date.UTC(9999, 0, 1)]) {
			expect(() => newArtifactId({ now, random: cycling(0) })).toThrow(/clock must read/);
		}
		expect(Number.parseInt(newArtifactId({ now: start }).slice(0, 9), 36)).toBe(start);
		expect(Number.parseInt(newArtifactId({ now: end - 1 }).slice(0, 9), 36)).toBe(end - 1);
	});

	it("is never a number", () => {
		for (const now of [ARTIFACT_ID_TIME_RANGE[0], Date.UTC(2026, 0, 1), Date.UTC(2199, 11, 31)]) {
			expect(newArtifactId({ now, random: cycling(0) })).not.toMatch(/^\d+$/);
		}
	});

	it("sorts as text in the order of its times", () => {
		const times = [Date.UTC(2020, 0, 1), Date.UTC(2020, 0, 1) + 1, Date.UTC(2026, 11, 25), Date.UTC(2199, 0, 1)];
		const ids = times.map(now => newArtifactId({ now }));
		expect([...ids].sort()).toEqual(ids);
		expect([...ids].sort(compareArtifactIds)).toEqual(ids);
	});

	it("maps each kept byte to one character, byte mod 36, so each character comes from 7 of the 252 kept bytes", () => {
		const counts = new Map<string, number>();
		for (let byte = 0; byte < 252; byte++) {
			const random = newArtifactId({ now: Date.UTC(2026, 0, 1), random: cycling(byte) }).slice(10);
			expect(random).toBe(BASE36[byte % 36]!.repeat(13));
			counts.set(random[0]!, (counts.get(random[0]!) ?? 0) + 1);
		}
		expect(counts.size).toBe(36);
		expect(new Set(counts.values())).toEqual(new Set([7]));
	});

	it("draws bytes 252 to 255 again instead of mapping them", () => {
		const random = cycling(252, 253, 254, 255, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);
		expect(newArtifactId({ now: Date.UTC(2026, 0, 1), random }).slice(10)).toBe("0123456789abc");
	});

	it("states its bound: 36^13 random parts in a millisecond, at least 2^64", () => {
		expect(ARTIFACT_ID_RANDOM_SPACE).toBe(36n ** 13n);
		expect(ARTIFACT_ID_RANDOM_SPACE >= 2n ** 64n).toBe(true);
	});

	it("gives 100,000 ids made in one millisecond each once", () => {
		const ids = new Set<string>();
		for (let index = 0; index < 100_000; index++) ids.add(newArtifactId({ now: Date.UTC(2026, 0, 1) }));
		expect(ids.size).toBe(100_000);
	});
});

describe("artifact id parsers", () => {
	it("reads both forms as ids, a new one only with a time from 2020 to 2200", () => {
		for (const id of [
			"0",
			"7",
			"007",
			"4503599627370495",
			EARLIER,
			LATER,
			"0k4ujaio0-0000000000000",
			"2kmc0anzz-zzzzzzzzzzzzz",
		]) {
			expect(isArtifactId(id), id).toBe(true);
		}
		for (const id of [
			"",
			"-1",
			"7a",
			"transcription",
			"investigation",
			"0k4ujainz-0000000000000",
			"2kmc0ao00-0000000000000",
			"000000000-q7z0x4m1p9b2c",
			"zzzzzzzzz-q7z0x4m1p9b2c",
			EARLIER.toUpperCase(),
			`${EARLIER}0`,
			EARLIER.slice(0, -1),
			EARLIER.replace("-", ""),
		]) {
			expect(isArtifactId(id), id).toBe(false);
		}
		expect(new RegExp(`^(?:${ARTIFACT_ID_PATTERN})$`).test(EARLIER)).toBe(true);
	});

	it("reads the id of an artifact file of either form, and of no other file", () => {
		expect(artifactIdOfFileName("7.log")).toBe("7");
		expect(artifactIdOfFileName(`${EARLIER}.log`)).toBe(EARLIER);
		for (const name of [
			"12.md",
			"transcription.log",
			"investigation.api.log",
			"000000000-q7z0x4m1p9b2c.log",
			"7.bash.log",
			"7.log.tmp-1",
			"notes.txt",
		]) {
			expect(artifactIdOfFileName(name), name).toBeUndefined();
		}
	});

	it("lists the ids links name, numbered first by number, then new ones in the order they were made", () => {
		const text = `see artifact://12 and ARTIFACT://${LATER}, artifact://2, artifact://${EARLIER} and artifact://12`;
		expect(artifactUrlIds(text)).toEqual(["2", "12", EARLIER, LATER]);
		expect(
			artifactUrlIds(`artifact://12ab artifact://${EARLIER}x artifact://000000000-q7z0x4m1p9b2c local://3`),
		).toEqual([]);
	});
});
