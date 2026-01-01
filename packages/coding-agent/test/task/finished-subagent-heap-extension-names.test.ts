/**
 * The extension rows of finished-subagent-heap.test.ts measure each extension `OMP_TEST_FINISHED_SUBAGENT_EXTENSIONS`
 * names, each with the `skills/` directory beside it, and fail when the root did not load one. These rows run them in a
 * `bun test` of their own with two named extensions that would take one place in the agent dir: two files of one name
 * from two directories, the first of which throws as its module is evaluated; or two files of two names, each with a
 * `skills/` directory of its own beside it.
 */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const packageDir = path.resolve(import.meta.dir, "../..");
/** What the throwing extension's module throws: in the rows' output only if something tried to load it. */
const THROWN = "the throwing extension of the extension-name row was evaluated";

/** Writes one case's extensions under `dir`; returns the files to name and what the failure must name (any one). */
type Stage = (dir: TempDir) => Promise<{ files: string[]; named: string[] }>;

// If this regresses, a named extension the rows cannot stage as named hides behind another: an extension that cannot
// load behind a loadable one of the same file name, or one extension's skills/ merged into another's. The rows pass,
// having measured something other than what was named.
it.each<{ name: string; stage: Stage }>([
	{
		name: "a throwing and a loadable extension share a file name",
		stage: async dir => {
			const throwing = dir.join("throwing/heap-extension-name.js");
			const loadable = dir.join("loadable/heap-extension-name.js");
			await Bun.write(
				throwing,
				`throw new Error(${JSON.stringify(THROWN)});\nexport default function throwing() {}\n`,
			);
			await Bun.write(loadable, "export default function loadable() {}\n");
			return { files: [throwing, loadable], named: [throwing, THROWN] };
		},
	},
	{
		name: "two extensions each have a skills/ directory beside them",
		stage: async dir => {
			const files = ["first", "second"].map(side => dir.join(side, `heap-extension-${side}.js`));
			for (const [index, file] of files.entries()) {
				await Bun.write(file, `export default function extension${index}() {}\n`);
				await Bun.write(path.join(path.dirname(file), "skills/only-mine/SKILL.md"), `# Skill of ${file}\n`);
			}
			return { files, named: files.map(file => path.join(path.dirname(file), "skills")) };
		},
	},
])(
	"fails the extension heap rows when $name",
	async ({ stage }) => {
		using dir = TempDir.createSync("@omp-heap-extension-names-");
		const { files, named } = await stage(dir);
		const env: Record<string, string | undefined> = { ...process.env };
		for (const key of Object.keys(env)) {
			if (key.startsWith("OMP_TEST_FINISHED_SUBAGENT_")) delete env[key];
		}
		const child = Bun.spawn([process.execPath, "test", "./test/task/finished-subagent-heap.test.ts"], {
			cwd: packageDir,
			env: {
				...env,
				OMP_TEST_FINISHED_SUBAGENT_ROWS: "extensions",
				// Small batches: each row that does not refuse the pair still runs its probe to the end.
				OMP_TEST_FINISHED_SUBAGENT_BATCHES: "2,4",
				OMP_TEST_FINISHED_SUBAGENT_EXTENSIONS: files.join(","),
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		const output = `${stdout}\n${stderr}`;
		const summary = output.split("\n").filter(line => /^\s*\d+ (pass|fail)$/.test(line));
		// Both rows (shared and isolated subagents) fail, and the failure names what was not staged as named.
		expect({ exitCode, summary, names: named.some(text => output.includes(text)) }, output.slice(-8_000)).toEqual({
			exitCode: 1,
			summary: [" 0 pass", " 2 fail"],
			names: true,
		});
	},
	600_000,
);
