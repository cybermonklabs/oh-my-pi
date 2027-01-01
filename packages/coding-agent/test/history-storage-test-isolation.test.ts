import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { $ } from "bun";

const storageUrl = pathToFileURL(path.join(import.meta.dir, "../src/session/history-storage.ts")).href;
const utilsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)).href;

let root = "";

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-history-test-isolation-"));
});

afterEach(() => {
	HistoryStorage.close();
	fs.rmSync(root, { recursive: true, force: true });
});

/** Every file under `dir`, with its size, modification time and a hash of its bytes; `absent` when `dir` is missing. */
function snapshot(dir: string): string[] | "absent" {
	if (!fs.existsSync(dir)) return "absent";
	return fs
		.readdirSync(dir, { recursive: true, encoding: "utf8" })
		.sort()
		.map(entry => {
			const file = path.join(dir, entry);
			const stat = fs.statSync(file);
			if (stat.isDirectory()) return `${entry}/`;
			const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
			return `${entry} ${stat.size} ${stat.mtimeMs} ${hash}`;
		});
}

/** The environment of a child whose HOME, `home`, stands in for the developer's, with its temp dir `tmp`. */
function developerEnv(
	home: string,
	tmp: string,
	extra: Record<string, string> = {},
): Record<string, string | undefined> {
	return {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		TMPDIR: tmp,
		TMP: tmp,
		TEMP: tmp,
		XDG_DATA_HOME: undefined,
		PI_CONFIG_DIR: undefined,
		PI_CODING_AGENT_DIR: undefined,
		OMP_CODING_AGENT_DIR: undefined,
		OMP_PROFILE: undefined,
		PI_PROFILE: undefined,
		PI_TEST_RUNTIME: undefined,
		...extra,
	};
}

interface ChildResult {
	onRealAgentDir: boolean;
	historyDbPath: string;
	seen: string[];
	kept: string[];
	named: string[];
}

// The child is a `bun test` process on the developer's own agent dir, under a HOME of its own that
// stands in for the developer's, whose history must stay untouched: not read, not written, not
// created. The store a default open gives it still works, and a store it names works as before.
test.each([
	["a HOME with an input history", true],
	["a HOME without one", false],
] as const)(
	"leaves the input history of %s untouched on a default open",
	async (_label, seeded) => {
		const home = path.join(root, "home");
		const tmp = path.join(root, "tmp");
		const agentDir = path.join(home, ".omp", "agent");
		const historyDbPath = path.join(agentDir, "history.db");
		const namedDbPath = path.join(root, "named", "history.db");
		fs.mkdirSync(tmp, { recursive: true });
		if (seeded) {
			HistoryStorage.close();
			await HistoryStorage.open(historyDbPath).add("a prompt the developer typed", "/project", "session");
			HistoryStorage.close();
		}
		const before = snapshot(agentDir);
		expect(before === "absent").toBe(!seeded);

		fs.writeFileSync(
			path.join(root, "default-open.test.ts"),
			`import { test } from "bun:test";
import { HistoryStorage } from ${JSON.stringify(storageUrl)};
import { getHistoryDbPath, isTestRunnerOnRealAgentDir } from ${JSON.stringify(utilsUrl)};

const prompts = (storage: HistoryStorage) => storage.getRecent(10).map(entry => entry.prompt);

test("opens the input history", async () => {
	const storage = HistoryStorage.open();
	const seen = prompts(storage);
	await storage.add("a prompt from a test", "/project", "session");
	const kept = prompts(storage);
	HistoryStorage.close();
	await HistoryStorage.open(${JSON.stringify(namedDbPath)}).add("a prompt for a named store", "/project", "session");
	HistoryStorage.close();
	const named = prompts(HistoryStorage.open(${JSON.stringify(namedDbPath)}));
	HistoryStorage.close();
	const result = { onRealAgentDir: isTestRunnerOnRealAgentDir(), historyDbPath: getHistoryDbPath(), seen, kept, named };
	console.log("RESULT " + JSON.stringify(result));
});
`,
		);
		const run = await $`${process.execPath} test ./default-open.test.ts`
			.cwd(root)
			.env(developerEnv(home, tmp))
			.quiet()
			.nothrow();
		const output = run.stdout.toString() + run.stderr.toString();
		const line = output.split("\n").find(entry => entry.startsWith("RESULT "));
		if (run.exitCode !== 0 || !line) throw new Error(output);
		const result: ChildResult = JSON.parse(line.slice("RESULT ".length));

		// The child resolved the developer's store to the file checked here, and ran on their agent dir.
		expect(result.historyDbPath).toBe(historyDbPath);
		expect(result.onRealAgentDir).toBe(true);
		expect(result.seen).toEqual([]);
		expect(result.kept).toEqual(["a prompt from a test"]);
		expect(snapshot(agentDir)).toEqual(before);
		expect(result.named).toEqual(["a prompt for a named store"]);
		expect(fs.existsSync(namedDbPath)).toBe(true);
	},
	30_000,
);

// A test that chose an agent dir of its own keeps its input history in a file there, as before.
test("keeps the input history in a file of the agent dir a test chose", async () => {
	const home = path.join(root, "home");
	const tmp = path.join(root, "tmp");
	const chosen = path.join(root, "agent");
	fs.mkdirSync(tmp, { recursive: true });
	fs.writeFileSync(
		path.join(root, "chosen-dir.test.ts"),
		`import { test } from "bun:test";
import { HistoryStorage } from ${JSON.stringify(storageUrl)};
import { isTestRunnerOnRealAgentDir, setAgentDir } from ${JSON.stringify(utilsUrl)};

test("opens the input history", async () => {
	setAgentDir(${JSON.stringify(chosen)});
	await HistoryStorage.open().add("a prompt in a chosen agent dir", "/project", "session");
	HistoryStorage.close();
	console.log("RESULT " + JSON.stringify({ onRealAgentDir: isTestRunnerOnRealAgentDir() }));
});
`,
	);
	const run = await $`${process.execPath} test ./chosen-dir.test.ts`
		.cwd(root)
		.env(developerEnv(home, tmp))
		.quiet()
		.nothrow();
	const output = run.stdout.toString() + run.stderr.toString();
	const line = output.split("\n").find(entry => entry.startsWith("RESULT "));
	if (run.exitCode !== 0 || !line) throw new Error(output);

	expect(JSON.parse(line.slice("RESULT ".length))).toEqual({ onRealAgentDir: false });
	using db = new Database(path.join(chosen, "history.db"), { readonly: true });
	expect(db.query("SELECT prompt FROM history").all()).toEqual([{ prompt: "a prompt in a chosen agent dir" }]);
	expect(snapshot(path.join(home, ".omp", "agent"))).toBe("absent");
}, 30_000);

// A program a person runs is not a test, whatever its environment says. `PI_TEST_RUNTIME=1` marks
// a child a test spawns; alone, it must not keep the person's prompts out of their input history.
test("saves the input history of a program outside the test runner that has PI_TEST_RUNTIME=1", async () => {
	const home = path.join(root, "home");
	const tmp = path.join(root, "tmp");
	const historyDbPath = path.join(home, ".omp", "agent", "history.db");
	fs.mkdirSync(tmp, { recursive: true });
	const script = `import { HistoryStorage } from ${JSON.stringify(storageUrl)};
import { getHistoryDbPath, isTestOnRealAgentDir } from ${JSON.stringify(utilsUrl)};
await HistoryStorage.open().add("a prompt a person typed", "/project", "session");
HistoryStorage.close();
console.log("RESULT " + JSON.stringify({ marked: isTestOnRealAgentDir(), historyDbPath: getHistoryDbPath() }));
`;
	const run = await $`${process.execPath} -e ${script}`
		.cwd(root)
		.env(developerEnv(home, tmp, { PI_TEST_RUNTIME: "1" }))
		.quiet()
		.nothrow();
	const output = run.stdout.toString() + run.stderr.toString();
	const line = output.split("\n").find(entry => entry.startsWith("RESULT "));
	if (run.exitCode !== 0 || !line) throw new Error(output);
	const result: { marked: boolean; historyDbPath: string } = JSON.parse(line.slice("RESULT ".length));

	// The variable alone marks the program as a test's child, and its store is the file checked here.
	expect(result.marked).toBe(true);
	expect(result.historyDbPath).toBe(historyDbPath);
	using db = new Database(historyDbPath, { readonly: true });
	expect(db.query("SELECT prompt FROM history").all()).toEqual([{ prompt: "a prompt a person typed" }]);
}, 30_000);
