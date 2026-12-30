/**
 * A checked title write through a symlinked journal holds the gate of the file the link named when the write
 * resolved it, and writes that file. When the link moves to another file while the write waits for its gate, the
 * write is refused: it writes neither file, rather than giving the title to the file the path no longer names.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { parseTitleSlotFromContent, serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a checked title write whose symlink moves while it waits for its gate", () => {
	it("is refused, and writes the title to neither file", async () => {
		using dir = TempDir.createSync("@omp-title-alias-moved-");
		const updatedAt = new Date().toISOString();
		const journal = (title: string) =>
			`${serializeTitleSlot({ title, source: "user", updatedAt })}{"type":"session"}\n`;
		const first = dir.join("first.jsonl");
		const second = dir.join("second.jsonl");
		fs.writeFileSync(first, journal("Ours"));
		fs.writeFileSync(second, journal("Ours"));
		const link = dir.join("journal.jsonl");
		fs.symlinkSync(first, link);
		const expectedSize = fs.statSync(first).size;

		// The link moves once the write holds a gate and looks for an older binary's lockfile, before it writes.
		const existsSync = fs.existsSync;
		let moved = false;
		vi.spyOn(fs, "existsSync").mockImplementation((candidate: fs.PathLike) => {
			if (!moved && String(candidate).endsWith(".lock")) {
				moved = true;
				fs.unlinkSync(link);
				fs.symlinkSync(second, link);
			}
			return existsSync(candidate);
		});

		const outcome = await new FileSessionStorage()
			.updateSessionTitle(link, { title: "NEW", source: "user", updatedAt }, { expectedSize })
			.then(
				() => "stored",
				(error: unknown) => (error instanceof SessionWriteConflictError ? "refused" : String(error)),
			);
		const titleOf = (file: string) => parseTitleSlotFromContent(fs.readFileSync(file, "utf8"))?.title;

		expect({
			moved,
			outcome,
			target: path.basename(fs.realpathSync(link)),
			first: titleOf(first),
			second: titleOf(second),
		}).toEqual({ moved: true, outcome: "refused", target: "second.jsonl", first: "Ours", second: "Ours" });
	});
});
