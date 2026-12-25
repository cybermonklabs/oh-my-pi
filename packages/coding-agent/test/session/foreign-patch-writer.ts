import * as path from "node:path";

const patchModule = path.join(import.meta.dir, "../../src/session/entry-patches.ts");

/** Append through a process with its own PID and no session lease. */
export async function patchNoteElsewhere(root: string, journal: string, id: string, content: string): Promise<number> {
	const script = path.join(root, `foreign-writer-${crypto.randomUUID()}.ts`);
	await Bun.write(
		script,
		`
import * as fs from "node:fs";
import { toEntryPatchData } from ${JSON.stringify(patchModule)};
const [file, entryId, content] = process.argv.slice(2);
const journal = fs.readFileSync(file, "utf8");
const parentId = JSON.parse(journal.trimEnd().split("\\n").at(-1)).id;
const record = {
\ttype: "custom", customType: "entry_patch", id: crypto.randomUUID().slice(0, 8), parentId,
\ttimestamp: new Date().toISOString(), data: toEntryPatchData([{ entryId, entry: { content } }]),
};
fs.appendFileSync(file, (journal.endsWith("\\n") ? "" : "\\n") + JSON.stringify(record) + "\\n");
process.stdout.write(String(process.pid));
`,
	);
	const child = Bun.spawn([process.execPath, script, journal, id, content], { stdout: "pipe", stderr: "pipe" });
	const [status, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (status !== 0) throw new Error(`Foreign writer exited ${status}: ${stderr}`);
	return Number(stdout);
}
