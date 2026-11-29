import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { collectSubSessions } from "@oh-my-pi/pi-coding-agent/session/sub-sessions";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A subagent transcript of about 2 MB: far more than one decompressed chunk. */
function transcript(): string {
	const lines = [
		JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "alpha",
			timestamp: "2026-01-01T00:00:00.000Z",
		}),
	];
	let parentId: string | null = null;
	for (let index = 0; index < 500; index++) {
		const id = `m${index}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: `${id} ${"y".repeat(4000)}`, timestamp: index },
			}),
		);
		parentId = id;
	}
	return `${lines.join("\n")}\n{partial\n`;
}

/**
 * A subagent transcript of about 1.5 MB of random text: its gzip is about as
 * long, so it is read in many chunks.
 */
function incompressibleTranscript(id: string): string {
	const lines = [
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-01-01T00:00:00.000Z" }),
	];
	let parentId: string | null = null;
	for (let index = 0; index < 200; index++) {
		const entryId = `${id}-${index}`;
		const content = Buffer.from(crypto.getRandomValues(new Uint8Array(6000))).toString("base64");
		lines.push(
			JSON.stringify({
				type: "message",
				id: entryId,
				parentId,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content, timestamp: index },
			}),
		);
		parentId = entryId;
	}
	return `${lines.join("\n")}\n`;
}

describe("gc-compressed subagent transcripts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("are parsed as they decompress, with the entries and malformed count of the plain transcript", async () => {
		using dir = TempDir.createSync("@omp-subsessions-gzip-");
		const text = transcript();
		const plainRoot = path.join(dir.path(), "plain");
		const archivedRoot = path.join(dir.path(), "archived");
		await Bun.write(path.join(plainRoot, "main.jsonl"), "");
		await Bun.write(path.join(plainRoot, "main/Alpha.jsonl"), text);
		await Bun.write(path.join(archivedRoot, "main.jsonl"), "");
		await Bun.write(path.join(archivedRoot, "main/Alpha.jsonl.gz"), Bun.gzipSync(text));
		const plain = await collectSubSessions(path.join(plainRoot, "main.jsonl"));

		const parseChunk = Bun.JSONL.parseChunk;
		let longestParse = 0;
		vi.spyOn(Bun.JSONL, "parseChunk").mockImplementation((input, ...rest) => {
			longestParse = Math.max(longestParse, typeof input === "string" ? input.length : input.byteLength);
			return parseChunk(input, ...rest);
		});
		const archived = await collectSubSessions(path.join(archivedRoot, "main.jsonl"), { includeCompressed: true });

		expect(longestParse).toBeGreaterThan(0);
		expect(longestParse).toBeLessThan(Buffer.byteLength(text) / 4);
		expect(archived.Alpha?.entries).toHaveLength(500);
		expect(archived.Alpha?.entries).toEqual(plain.Alpha!.entries);
		expect(archived.Alpha?.malformedRecords).toBe(1);
		expect(archived.Alpha?.malformedRecords).toBe(plain.Alpha!.malformedRecords);
	});

	// These cases guard the window that chunked reading opens: an archive stays open across many parse calls,
	// and in that time gc can rename another archive over it, or remove an archive that discovery listed and
	// no read has opened yet. Regressed: the export shows a transcript spliced from two archives, or fails
	// instead of leaving out the removed one. Windows can refuse to rename over a file that is still open.
	it.skipIf(process.platform === "win32")(
		"are read whole from the archive the read opened when gc replaces it mid-read",
		async () => {
			using dir = TempDir.createSync("@omp-subsessions-gzip-");
			const text = incompressibleTranscript("first");
			const plainRoot = path.join(dir.path(), "plain");
			const archivedRoot = path.join(dir.path(), "archived");
			await Bun.write(path.join(plainRoot, "main.jsonl"), "");
			await Bun.write(path.join(plainRoot, "main/Alpha.jsonl"), text);
			await Bun.write(path.join(archivedRoot, "main.jsonl"), "");
			const archive = path.join(archivedRoot, "main/Alpha.jsonl.gz");
			await Bun.write(archive, Bun.gzipSync(text));
			const replacement = path.join(dir.path(), "replacement.jsonl.gz");
			await Bun.write(replacement, Bun.gzipSync(incompressibleTranscript("second")));
			const plain = await collectSubSessions(path.join(plainRoot, "main.jsonl"));
			// gc acts once the read has parsed the first decompressed chunk.
			const parseChunk = Bun.JSONL.parseChunk;
			let raced = false;
			vi.spyOn(Bun.JSONL, "parseChunk").mockImplementation((input, ...rest) => {
				const parsed = parseChunk(input, ...rest);
				if (!raced) {
					raced = true;
					fs.renameSync(replacement, archive);
				}
				return parsed;
			});

			const archived = await collectSubSessions(path.join(archivedRoot, "main.jsonl"), { includeCompressed: true });

			expect(raced).toBe(true);
			expect(archived.Alpha?.entries).toEqual(plain.Alpha!.entries);
		},
	);

	it.skipIf(process.platform === "win32")(
		"are left out, without failing the export, when gc removes one after discovery",
		async () => {
			using dir = TempDir.createSync("@omp-subsessions-gzip-");
			const text = incompressibleTranscript("alpha");
			const plainRoot = path.join(dir.path(), "plain");
			const archivedRoot = path.join(dir.path(), "archived");
			await Bun.write(path.join(plainRoot, "main.jsonl"), "");
			await Bun.write(path.join(plainRoot, "main/Alpha.jsonl"), text);
			await Bun.write(path.join(archivedRoot, "main.jsonl"), "");
			await Bun.write(path.join(archivedRoot, "main/Alpha.jsonl.gz"), Bun.gzipSync(text));
			const beta = path.join(archivedRoot, "main/Beta.jsonl.gz");
			await Bun.write(beta, Bun.gzipSync(incompressibleTranscript("beta")));
			const plain = await collectSubSessions(path.join(plainRoot, "main.jsonl"));
			// gc removes Beta's archive once Alpha's read has parsed its first decompressed chunk: discovery
			// has listed Beta, and its read has not opened it.
			const parseChunk = Bun.JSONL.parseChunk;
			let removed = false;
			vi.spyOn(Bun.JSONL, "parseChunk").mockImplementation((input, ...rest) => {
				const parsed = parseChunk(input, ...rest);
				if (!removed) {
					removed = true;
					fs.unlinkSync(beta);
				}
				return parsed;
			});

			const archived = await collectSubSessions(path.join(archivedRoot, "main.jsonl"), { includeCompressed: true });

			expect(removed).toBe(true);
			expect(archived.Alpha?.entries).toEqual(plain.Alpha!.entries);
			expect(archived.Beta).toBeUndefined();
		},
	);
});
