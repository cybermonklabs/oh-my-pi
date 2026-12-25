import { describe, expect, it } from "bun:test";
import { highestSpillIdNamedInChunks, SPILL_ID_LIMIT, spillIdsNamedInChunks } from "@oh-my-pi/pi-utils";

async function* chunksOf(...parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
	const encoder = new TextEncoder();
	for (const part of parts) yield typeof part === "string" ? encoder.encode(part) : part;
}

function highestNamedIn(...parts: (string | Uint8Array)[]): Promise<number> {
	return highestSpillIdNamedInChunks(chunksOf(...parts));
}

describe("spill ids a transcript names", () => {
	it("reads spill links, older artifact links and spilled results' fields, and nothing else", async () => {
		expect(await highestNamedIn()).toBe(-1);
		expect(await highestNamedIn('{"note":"spills 99, local://notes.md, local://x.log and agent://12"}')).toBe(-1);
		expect(await highestNamedIn('see local://3.log and {"artifactId":"11"} then local://7.log:raw:1-20.\n')).toBe(11);
		expect(await highestNamedIn("older output: artifact://12, newer: local://3.log\n")).toBe(12);
		expect(
			await highestNamedIn(
				'{"otherartifactId":"800","artifactId":"80x"} local://90.logs local://91.log.bak local://92.log-x local://93.log_x local://94.md\n',
			),
		).toBe(-1);
	});

	it("reads every id the counter can give, and no numeral past them", async () => {
		// Spelled at run time, so a session that reads this file names no id near the limit.
		expect(SPILL_ID_LIMIT).toBe(2 ** 52);
		expect(await highestNamedIn(`local://${SPILL_ID_LIMIT - 1}.log and local://4.log\n`)).toBe(SPILL_ID_LIMIT - 1);
		expect(await highestNamedIn(`{"artifactId":"${SPILL_ID_LIMIT - 1}"} and artifact://4\n`)).toBe(
			SPILL_ID_LIMIT - 1,
		);
		expect(await highestNamedIn(`local://${SPILL_ID_LIMIT}.log and local://4.log\n`)).toBe(4);
		expect(await highestNamedIn("artifact://9007199254740991 and local://4.log\n")).toBe(4);
		expect(await highestNamedIn('{"artifactId":"99999999999999999"} and local://4.log\n')).toBe(4);
	});

	it("reads a spill link in every spelling the local:// resolver and spillUrlIds read", async () => {
		expect(await highestNamedIn("see LOCAL://5.log now\n")).toBe(5);
		expect(await highestNamedIn("see local://8.LOG now\n")).toBe(8);
		expect(await highestNamedIn("see local:/9.log now\n")).toBe(9);
		expect(await highestNamedIn("see local://%37.log now\n")).toBe(7);
		expect(await highestNamedIn("see local://1%32.log now\n")).toBe(12);
		expect(await highestNamedIn("see local://6%2Elog and local://3%2e%6C%6f%67 now\n")).toBe(6);
		expect(await highestNamedIn("see local://%41.log and local://5%41.log and local://5.l%6Fgs now\n")).toBe(-1);
		// spillUrlIds reads a `%` after the name as the name's end.
		expect(await highestNamedIn("see local://5.log%41 now\n")).toBe(5);
	});

	it("reads a spill link whose path the local:// resolver normalizes to the root's <id>.log", async () => {
		for (const alias of [
			"local:///7.log",
			"local://./7.log",
			"local://.//7.log",
			"local:/./7.log",
			"LOCAL:///7.log",
			"local://%2E/7.log",
			"local://.%2F7.log",
			"local://7.log/",
			"local://./7.log?x",
			"local://./7.log#x",
			"local://./7.log:raw:1-20",
		]) {
			expect({ alias, id: await highestNamedIn(`${JSON.stringify({ text: `see ${alias} now` })}\n`) }).toEqual({
				alias,
				id: 7,
			});
		}
		// The resolver reads `\` as `/`; a transcript holds it JSON-escaped.
		expect(await highestNamedIn(`${JSON.stringify({ text: "see local://.\\7.log now" })}\n`)).toBe(7);
		expect(await highestNamedIn(`${JSON.stringify({ path: "local://./7.log" })}\n`)).toBe(7);
	});

	it("reads no link the local:// resolver refuses or places off the root's <id>.log", async () => {
		for (const other of [
			"local:////7.log",
			"local://../7.log",
			"local://./../7.log",
			"local://sub/7.log",
			"local://.%5C7.log",
			"local://./7.logs",
			"local://./x7.log",
		]) {
			expect({ other, id: await highestNamedIn(`${JSON.stringify({ text: `see ${other} now` })}\n`) }).toEqual({
				other,
				id: -1,
			});
		}
	});

	it("reads a long normalized link a chunk boundary splits", async () => {
		const link = `local://${"./".repeat(300)}7.log`;
		const text = `${JSON.stringify({ text: `see ${link} now` })}\n`;
		for (const cut of [10, 300, 500, text.length - 12]) {
			expect(await highestNamedIn(text.slice(0, cut), text.slice(cut))).toBe(7);
		}
		expect(await highestNamedIn("a".repeat(5000), text.slice(0, 400), text.slice(400), "b".repeat(5000))).toBe(7);
	});

	it("reads a normalized link of any length, however the chunks split it", async () => {
		for (const dots of [560, 5000, 200_000]) {
			const text = `${JSON.stringify({ text: `see local://${"./".repeat(dots)}7.log now` })}\n`;
			expect(await highestNamedIn(text)).toBe(7);
			const chunks: string[] = [];
			for (let at = 0; at < text.length; at += 997) chunks.push(text.slice(at, at + 997));
			expect(await highestNamedIn(...chunks)).toBe(7);
		}
		// The resolver reads the `/` an `%2F` decodes to anywhere. It refuses a `..` segment wherever it is; one after
		// the root entry is not read, which costs at most one id never given.
		expect(await highestNamedIn(`${JSON.stringify({ text: `local://./7.log/${"./".repeat(3000)}..` })}\n`)).toBe(7);
		expect(await highestNamedIn(`${JSON.stringify({ text: `local://${"./".repeat(3000)}../7.log` })}\n`)).toBe(-1);
		expect(await highestNamedIn(`${JSON.stringify({ text: `local://${"%2E%2F".repeat(3000)}7.log` })}\n`)).toBe(7);
		expect(await highestNamedIn(`${JSON.stringify({ text: `local://${"./".repeat(3000)}x/7.log` })}\n`)).toBe(-1);
	});

	it("reads each link of Markdown links that follow each other with no space between", async () => {
		expect(
			await highestNamedIn(`${JSON.stringify({ text: "[notes](local://notes.md),[spill](local://./7.log)" })}\n`),
		).toBe(7);
		expect(await highestNamedIn(`${JSON.stringify({ text: "[a](local://./3.log)[b](local:///8.log)" })}\n`)).toBe(8);
		expect(await highestNamedIn(`${JSON.stringify({ text: `local://${"local:/".repeat(5000)}./4.log` })}\n`)).toBe(4);
	});

	it("lists every id the transcript names", async () => {
		const ids = await spillIdsNamedInChunks(
			chunksOf('see local://3.log, local:///9.log and {"artifactId":"5"}, then art', "ifact://12 again\n"),
		);
		expect([...ids].sort((a, b) => a - b)).toEqual([3, 5, 9, 12]);
	});

	it("reads an older artifact link as omp stats does: no character around it ends it", async () => {
		expect(await highestNamedIn("see ARTIFACT://5 now\n")).toBe(5);
		expect(await highestNamedIn("see artifact:/9 now\n")).toBe(9);
		expect(await highestNamedIn("see artifact://%31%30 now\n")).toBe(10);
		expect(await highestNamedIn("see artifact://12ab and myartifact://3\n")).toBe(12);
	});

	it("reads a link a line break or another JSON escape puts a letter before", async () => {
		// In a transcript's bytes a link that starts a line follows `\n`: the byte before its scheme is `n`.
		expect(await highestNamedIn('{"text":"output:\\nlocal://7.log"}\n')).toBe(7);
		expect(await highestNamedIn('{"text":"output:\\tartifact://8"}\n')).toBe(8);
		expect(await highestNamedIn('{"text":"\\u001b[32mlocal://9.log\\u001b[0m"}\n')).toBe(9);
	});

	it("reads a link that ends the transcript, but no name or field cut short there", async () => {
		expect(await highestNamedIn("local://9999999999999999.log local://4.log")).toBe(4);
		expect(await highestNamedIn("local://999999999999999", "9.log artifact://4")).toBe(4);
		expect(await highestNamedIn('local://3.log local://8.lo {"artifactId":"7')).toBe(3);
		expect(await highestNamedIn("local://3.log local://8%2")).toBe(3);
	});

	it("finds a mention a chunk boundary splits, digits included", async () => {
		expect(await highestNamedIn('{"text":"recover: loc', "al://12", '34.log (region 1)"}\n')).toBe(1234);
		expect(await highestNamedIn('{"text":"recover: local://5.lo', 'g (region 1)"}\n')).toBe(5);
		expect(await highestNamedIn('{"text":"recover: local://5.log', '.bak"}\n')).toBe(-1);
		expect(await highestNamedIn('{"artifactI', 'd":"4', '2"}\n')).toBe(42);
		expect(await highestNamedIn("x artifact://12", "34 and more\n")).toBe(1234);
		expect(await highestNamedIn("a".repeat(100_000), " local://5", "6.log", " b".repeat(100_000))).toBe(56);
		expect(await highestNamedIn("x", " l", "o", "c", "a", "l", ":", "/", "/", "%3", "7", ".", "log", "\n")).toBe(7);
	});

	it("reads no part of a numeral a chunk boundary or the seam's window cuts as an id of its own", async () => {
		expect(await highestNamedIn("x local://99999999", "999999999.log and local://4.log\n")).toBe(4);
		expect(await highestNamedIn(`x artifact://${"9".repeat(60)}`, `${"9".repeat(60)} and local://4.log\n`)).toBe(4);
	});

	it("does not take a mention from memory the storage reuses for its next chunk", async () => {
		const reused = new TextEncoder().encode("x local://8");
		async function* overwritten(): AsyncGenerator<Uint8Array> {
			yield reused;
			reused.fill(0x20);
			yield new TextEncoder().encode("9.log more");
		}
		expect(await highestSpillIdNamedInChunks(overwritten())).toBe(89);
	});
});
