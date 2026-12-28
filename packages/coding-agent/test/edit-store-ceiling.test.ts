/**
 * Every in-process subagent has its own read-snapshot stores, so their ceiling is paid once per live store (32
 * subagents reading seventy 1 MB files each held about 2.6 GB at 64 MiB). The native ceiling is 16 MiB a store; past
 * it the least recently read file is evicted. An evicted version keeps nothing but its tag, in a set of evicted tags:
 * which file and which lines the read behind the tag showed are gone, so every edit the tag touches is refused as
 * stale until a re-read, whichever file it names.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { formatHashlineHeader } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { EditStore, hashlineFileHash } from "@oh-my-pi/pi-natives";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const MEGABYTE = 1024 * 1024;
/** One more mebibyte of other reads than the 16 MiB ceiling holds. */
const FILLERS = 17;
const SOURCE = "export function value(): number {\n\treturn 1;\n}\n";
/** The refusal of an edit that an evicted tag touches. */
const EVICTED = "store evicted a snapshot under hash";

let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-edit-store-ceiling-"));
});

afterEach(async () => {
	await removeWithRetries(root);
});

/** A read and an edit tool sharing one session's store, rooted at `cwd`. */
async function tools(cwd: string) {
	fs.mkdirSync(cwd, { recursive: true });
	const settings = await Settings.loadIsolated({ cwd, agentDir: path.join(root, "agent"), inMemory: true });
	const session = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "openai/gpt-5.6",
		enableLsp: false,
		settings,
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
	} as unknown as ToolSession;
	const readTool = new ReadTool(session);
	const editTool = new EditTool(session, "hashline");
	const text = (result: AgentToolResult<unknown>) =>
		result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
	return {
		store: getEditStore(session),
		/** The read's output; its first line is the `[path#tag]` header. */
		read: async (selector: string) => text(await readTool.execute("read", { path: selector })),
		/** The edit's reply and the kind of check that refused it, if one did. */
		edit: async (input: string) => {
			const result = await editTool.execute("edit", { input });
			return { reply: text(result), kind: (result.details as EditToolDetails | undefined)?.errorKind };
		},
	};
}

const headerOf = (output: string) => output.split("\n")[0]!;
const put = (header: string, line: number, text: string) => `${header}\nPUT ${line}.=${line}:\n+${text}\n`;

describe("read-snapshot store ceiling", () => {
	it("a store keeps at most 16 MiB, evicting the least recently read file first", () => {
		const store = new EditStore();
		try {
			const megabyte = `${"x".repeat(MEGABYTE - 1)}\n`;
			for (let index = 0; index < FILLERS; index++) {
				store.recordSnapshot(path.join(root, `ceiling-${index}.txt`), megabyte);
			}
			expect(store.headHash(path.join(root, "ceiling-0.txt"))).toBeNull();
			expect(store.headHash(path.join(root, `ceiling-${FILLERS - 1}.txt`))).not.toBeNull();
			expect(store.retainedBytes()).toBeLessThanOrEqual(16 * MEGABYTE);
		} finally {
			store.close();
		}
	});

	it("an edit whose snapshot was evicted from a file changed since gets the stale-tag reply, and goes through after a re-read", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const target = path.join(cwd, "value.ts");
		fs.writeFileSync(target, SOURCE);
		try {
			const tag = headerOf(await read("value.ts")).match(/#([0-9A-F]{4})\]$/)?.[1];
			if (!tag) throw new Error("Expected the read to issue a tag");
			// Other reads fill the ceiling; the target is the least recently read.
			const filler = `${"y".repeat(MEGABYTE - 1)}\n`;
			for (let index = 0; index < FILLERS; index++) {
				store.recordSnapshot(path.join(cwd, `filler-${index}.txt`), filler);
			}
			expect(store.headHash(target)).toBeNull();
			// Someone else moves the line. With the snapshot kept, the edit would be carried to its new place;
			// without it, the edit must not land on line 2 of the new text.
			const shifted = `// one\n// two\n${SOURCE}`;
			fs.writeFileSync(target, shifted);

			const stale = await edit(put(formatHashlineHeader("value.ts", tag), 2, "\treturn 2;"));
			expect(stale.kind).toBe("stale_tag");
			expect(stale.reply).toContain("Edit rejected for value.ts: file changed between read and edit.");
			expect(fs.readFileSync(target, "utf8")).toBe(shifted);

			const reread = headerOf(await read("value.ts"));
			expect(reread).not.toBe(formatHashlineHeader("value.ts", tag));
			await edit(put(reread, 4, "\treturn 2;"));
			expect(fs.readFileSync(target, "utf8")).toBe(shifted.replace("return 1;", "return 2;"));
		} finally {
			store.close();
		}
	});

	it("an edit under a tag whose file the ceiling evicted between its snapshot and its rows is refused until a re-read", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const target = path.join(cwd, "a.txt");
		const rows = Array.from({ length: 40 }, (_, i) => `row ${i + 2} original content\n`).join("");
		try {
			// Four versions of 4 MiB, each read at line 30 only: the fourth is past the ceiling, so the file is
			// evicted before its read's row is recorded.
			let header = "";
			let latest = "";
			for (let version = 1; version <= 4; version++) {
				const prefix = `version ${version}\n${rows}`;
				latest = `${prefix}${"x".repeat(4 * MEGABYTE - prefix.length - 1)}\n`;
				fs.writeFileSync(target, latest);
				const output = await read("a.txt:30-30");
				expect(output).toContain("30:row 30 original content");
				expect(output).not.toContain("row 16 original content");
				header = headerOf(output);
			}
			expect(store.headHash(target)).toBeNull();

			const edit16 = put(header, 16, "replacement of row 16");
			for (const line of [30, 16]) {
				const refused = await edit(put(header, line, `replacement of row ${line}`));
				expect(refused.kind).toBe("stale_tag");
				expect(refused.reply).toContain(EVICTED);
			}
			expect(fs.readFileSync(target, "utf8")).toBe(latest);
			// A read of the line retains the file again, under the same tag.
			expect(headerOf(await read("a.txt:16-16"))).toBe(header);
			await edit(edit16);
			expect(fs.readFileSync(target, "utf8")).toBe(
				latest.replace("row 16 original content", "replacement of row 16"),
			);
		} finally {
			store.close();
		}
	}, 30_000);

	it("an evicted read's tag is refused on an identical file the session never read, and on its own file", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const original = "alpha\nbravo\ncharlie\n";
		const source = path.join(cwd, "root.txt");
		const copy = path.join(cwd, "copy.txt");
		fs.writeFileSync(source, original);
		fs.writeFileSync(copy, original);
		try {
			const header = headerOf(await read("root.txt:2-2"));
			const beforeEviction = await edit(put(header.replace("root.txt", "copy.txt"), 2, "modified copy"));
			expect(beforeEviction.kind).toBe("other_file_tag");
			// Seventeen other reads of 1 MiB evict the file.
			for (let index = 0; index < FILLERS; index++) {
				const prefix = `file ${index}\n`;
				fs.writeFileSync(
					path.join(cwd, `filler-${index}.txt`),
					`${prefix}${"x".repeat(MEGABYTE - prefix.length - 1)}\n`,
				);
				expect(await read(`filler-${index}.txt:1-1`)).toContain(`1:file ${index}`);
			}
			expect(store.headHash(source)).toBeNull();

			const refused = await edit(put(header.replace("root.txt", "copy.txt"), 2, "modified copy"));
			expect(refused.kind).toBe("stale_tag");
			expect(refused.reply).toContain(EVICTED);
			expect(fs.readFileSync(copy, "utf8")).toBe(original);
			const own = await edit(put(header, 2, "modified root"));
			expect(own.kind).toBe("stale_tag");
			expect(fs.readFileSync(source, "utf8")).toBe(original);
			// A re-read of the file it read lets the edit through there, and only there.
			expect(headerOf(await read("root.txt:2-2"))).toBe(header);
			await edit(put(header, 2, "modified root"));
			expect(fs.readFileSync(source, "utf8")).toBe("alpha\nmodified root\ncharlie\n");
			expect(fs.readFileSync(copy, "utf8")).toBe(original);
		} finally {
			store.close();
		}
	}, 45_000);

	it("an evicted read's tag does not write an unread file whose other text has the same tag", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const original = numbered(30);
		const tag = hashlineFileHash(original);
		fs.writeFileSync(path.join(cwd, "source.ts"), original);
		const twin = sameTagTwin(original);
		const target = path.join(cwd, "target.ts");
		fs.writeFileSync(target, twin);
		try {
			const header = headerOf(await read("source.ts:1-1"));
			expect(header).toBe(formatHashlineHeader("source.ts", tag));
			const edit16 = put(formatHashlineHeader("target.ts", tag), 16, "let unread = 16;");
			expect((await edit(edit16)).kind).toBe("other_file_tag");
			evictEarlierReads(store, cwd);

			const refused = await edit(edit16);
			expect(refused.kind).toBe("stale_tag");
			expect(refused.reply).toContain(EVICTED);
			expect(fs.readFileSync(target, "utf8")).toBe(twin);
		} finally {
			store.close();
		}
	});

	it("an edit under an evicted tag is refused on a line its read showed, until a re-read", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const target = path.join(cwd, "value.ts");
		fs.writeFileSync(target, SOURCE);
		try {
			const header = headerOf(await read("value.ts"));
			evictEarlierReads(store, cwd);
			expect(store.headHash(target)).toBeNull();

			// Line 2 is one the read showed; the file is unchanged.
			const refused = await edit(put(header, 2, "\treturn 2;"));
			expect(refused.kind).toBe("stale_tag");
			expect(refused.reply).toContain(EVICTED);
			expect(fs.readFileSync(target, "utf8")).toBe(SOURCE);

			const reread = headerOf(await read("value.ts"));
			expect(reread).toBe(header);
			await edit(put(reread, 2, "\treturn 2;"));
			expect(fs.readFileSync(target, "utf8")).toBe(SOURCE.replace("return 1;", "return 2;"));
		} finally {
			store.close();
		}
	});

	it("a read of another text with the same tag does not answer for an evicted text", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const target = path.join(cwd, "twin.ts");
		const original = numbered(30);
		fs.writeFileSync(target, original);
		try {
			const header = headerOf(await read("twin.ts:30-30"));
			evictEarlierReads(store, cwd);
			const unseen = put(header, 16, "let changed = 16;");
			expect((await edit(unseen)).kind).toBe("stale_tag");

			// Another text of the file with the same 16-bit tag, read in full; then the first text is back.
			fs.writeFileSync(target, sameTagTwin(original));
			expect(headerOf(await read("twin.ts"))).toBe(header);
			fs.writeFileSync(target, original);

			const refused = await edit(unseen);
			expect(refused.kind).toBe("stale_tag");
			expect(refused.reply).toContain(EVICTED);
			expect(fs.readFileSync(target, "utf8")).toBe(original);
			expect(headerOf(await read("twin.ts"))).toBe(header);
			await edit(unseen);
			expect(fs.readFileSync(target, "utf8")).toBe(original.replace("let v16 = 16;", "let changed = 16;"));
		} finally {
			store.close();
		}
	});

	it("a stale append is refused when the file it would change is a text the store evicted", async () => {
		const cwd = path.join(root, "work");
		const { store, read, edit } = await tools(cwd);
		const target = path.join(cwd, "append.ts");
		const original = numbered(30);
		fs.writeFileSync(target, original);
		try {
			await read("append.ts:30-30");
			evictEarlierReads(store, cwd);
			fs.writeFileSync(target, original.replace("let v1 = 1;", "let v1 = 10;"));
			const second = headerOf(await read("append.ts:30-30"));
			fs.writeFileSync(target, original);

			const refused = await edit(`${second}\nPUT >$:\n+// appended\n`);
			expect(refused.kind).toBe("stale_tag");
			expect(fs.readFileSync(target, "utf8")).toBe(original);
		} finally {
			store.close();
		}
	});
});

/** `count` numbered lines, `let vN = N;`. */
function numbered(count: number): string {
	return Array.from({ length: count }, (_, i) => `let v${i + 1} = ${i + 1};\n`).join("");
}

/** Other reads past the ceiling: every file read before them is evicted. */
function evictEarlierReads(store: ReturnType<typeof getEditStore>, cwd: string): void {
	const filler = `${"z".repeat(MEGABYTE - 1)}\n`;
	for (let index = 0; index < FILLERS; index++) {
		store.recordSnapshot(path.join(cwd, `evict-${index}.txt`), filler);
	}
}

/** A text that differs from `original` (from {@link numbered}) in line 1 and has its tag. */
function sameTagTwin(original: string): string {
	const tag = hashlineFileHash(original);
	for (let n = 0; n < 10_000_000; n++) {
		const twin = original.replace("let v1 = 1;", `let v1 = ${n}; // twin`);
		if (hashlineFileHash(twin) === tag) return twin;
	}
	throw new Error("Expected a same-tag text");
}
