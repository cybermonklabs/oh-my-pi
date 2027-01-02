import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, projectBankSegment } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { TempDir } from "@oh-my-pi/pi-utils";

// Mnemopi is lazy-loaded at runtime; preload it for synchronous state construction.
await Promise.all([loadMnemopi(), loadMnemopiCore()]);

// Keep the host's git config (signing, hooks, templates) out of the fixture's git calls.
function runGit(cwd: string, args: string[]): void {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
}

function initRepository(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	runGit(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
	fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
	runGit(dir, ["add", "-A"]);
	runGit(dir, ["commit", "-q", "-m", "base"]);
}

/** The `.jj/repo` file `jj workspace add` writes in a workspace: the primary's store, relative to the workspace's `.jj`. */
function pointJjWorkspaceAt(workspace: string, primary: string): void {
	const jjDir = path.join(workspace, ".jj");
	fs.mkdirSync(jjDir, { recursive: true });
	fs.writeFileSync(path.join(jjDir, "repo"), path.relative(jjDir, path.join(primary, ".jj", "repo")));
}

let base: TempDir;
let dbPath: string;
/** The places a session can start in that belong to one repository. */
let checkouts: Record<
	"main" | "worktree" | "jjWorkspace" | "jjWithoutGit" | "symlink" | "jjWithoutGitLink" | "jjWithoutGitLinkBesideApp",
	string
>;
/** A plain directory that a jj workspace's relative `.jj/repo` path names when read from a symlink beside it. */
let appBesideLink: string;
let unrelatedRepository: string;
let plainDirectory: string;
const states: MnemopiSessionState[] = [];

beforeAll(async () => {
	base = await TempDir.create("mnemopi-repository-bank-");
	dbPath = base.join("store", "mnemopi", "mnemopi.db");
	const main = base.join("app");
	initRepository(main);
	// A colocated jj repository: `.jj/repo` is the store directory in the primary checkout.
	fs.mkdirSync(path.join(main, ".jj", "repo", "store"), { recursive: true });
	const worktree = base.join("app-worktree");
	runGit(main, ["worktree", "add", "-q", worktree, "-b", "feature"]);
	// `jj workspace add` in a colocated repository makes a git worktree that is also a jj workspace.
	const jjWorkspace = base.join("app-jj");
	runGit(main, ["worktree", "add", "-q", jjWorkspace, "-b", "jj-workspace"]);
	pointJjWorkspaceAt(jjWorkspace, main);
	// `jj workspace add --no-colocate`: a jj workspace with no `.git` at all.
	const jjWithoutGit = base.join("app-jj-only");
	pointJjWorkspaceAt(jjWithoutGit, main);
	const symlink = base.join("app-link");
	fs.symlinkSync(main, symlink, "dir");
	// jj reads the relative `.jj/repo` path from the directory as spelled, so from a symlink in another
	// parent directory it leads to `<that parent>/app`: absent in `links`, an unrelated directory in `links-app`.
	const jjWithoutGitLink = base.join("links", "app-jj-only");
	fs.mkdirSync(path.dirname(jjWithoutGitLink), { recursive: true });
	fs.symlinkSync(jjWithoutGit, jjWithoutGitLink, "dir");
	const jjWithoutGitLinkBesideApp = base.join("links-app", "app-jj-only");
	appBesideLink = base.join("links-app", "app");
	fs.mkdirSync(appBesideLink, { recursive: true });
	fs.symlinkSync(jjWithoutGit, jjWithoutGitLinkBesideApp, "dir");
	checkouts = { main, worktree, jjWorkspace, jjWithoutGit, symlink, jjWithoutGitLink, jjWithoutGitLinkBesideApp };
	unrelatedRepository = base.join("other");
	initRepository(unrelatedRepository);
	plainDirectory = base.join("notes");
	fs.mkdirSync(plainDirectory, { recursive: true });
});

afterEach(async () => {
	for (const state of states.splice(0)) await state.dispose();
});

afterAll(() => base.remove());

/** A `per-project-tagged` session started in `cwd`, as `memory.backend: mnemopi` opens it. */
async function startSession(cwd: string, bankOverride?: string): Promise<ToolSession> {
	const settings = Settings.isolated({
		"memory.backend": "mnemopi",
		"mnemopi.scoping": "per-project-tagged",
		"mnemopi.dbPath": dbPath,
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
	});
	spyOn(settings, "getCwd").mockReturnValue(cwd);
	let config = loadMnemopiConfig(settings, base.path());
	if (bankOverride) config = { ...config, bank: bankOverride, retainBank: bankOverride, recallBanks: [bankOverride] };
	const sessionId = `session-${states.length}-${path.basename(cwd)}`;
	const state = new MnemopiSessionState({
		sessionId,
		config,
		session: {
			sessionId,
			settings,
			modelRegistry: { getApiKeyForProvider: async () => undefined, resolver: () => async () => undefined } as never,
			sessionManager: { getEntries: () => [], getCwd: () => cwd } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => undefined,
			subscribe: () => () => {},
		} as never,
	});
	setMnemopiSessionState(state.session as never, state);
	states.push(state);
	return {
		cwd,
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionId: () => sessionId,
		getSessionSpawns: () => null,
		getHindsightSessionState: () => undefined,
		getMnemopiSessionState: () => state,
	} as unknown as ToolSession;
}

async function retainIn(cwd: string, note: string, bankOverride?: string): Promise<void> {
	const tools = await startSession(cwd, bankOverride);
	await MemoryRetainTool.createIf(tools)!.execute("retain", { items: [{ content: `${note} marmot ledger entry` }] });
}

/** The notes a `recall` from `cwd` returns. */
async function notesRecalledIn(cwd: string): Promise<string[]> {
	const tools = await startSession(cwd);
	const [block] = (await MemoryRecallTool.createIf(tools)!.execute("recall", { query: "marmot ledger entry" }))
		.content;
	const text = block?.type === "text" ? block.text : "";
	return [...new Set(text.match(/\bNOTE-[A-Z0-9-]+\b/g) ?? [])].sort();
}

describe("per-project-tagged memory across the checkouts of one repository", () => {
	const notes = {
		main: "NOTE-MAIN",
		worktree: "NOTE-WORKTREE",
		jjWorkspace: "NOTE-JJ",
		jjWithoutGit: "NOTE-JJ-ONLY",
		symlink: "NOTE-SYMLINK",
		jjWithoutGitLink: "NOTE-JJ-LINK",
		jjWithoutGitLinkBesideApp: "NOTE-JJ-LINK-APP",
	} as const;

	beforeAll(async () => {
		for (const [place, note] of Object.entries(notes)) {
			await retainIn(checkouts[place as keyof typeof notes], note);
		}
		for (const state of states.splice(0)) await state.dispose();
	});

	it.each([
		"main",
		"worktree",
		"jjWorkspace",
		"jjWithoutGit",
		"symlink",
		"jjWithoutGitLink",
		"jjWithoutGitLinkBesideApp",
	] as const)("recalls in the %s what every checkout of the repository retained", async place => {
		const recalled = await notesRecalledIn(checkouts[place]);
		expect(recalled).toEqual(expect.arrayContaining(Object.values(notes)));
	});

	it("keeps an unrelated repository and a plain directory apart", async () => {
		expect(await notesRecalledIn(unrelatedRepository)).toEqual([]);
		expect(await notesRecalledIn(plainDirectory)).toEqual([]);
		expect(await notesRecalledIn(appBesideLink)).toEqual([]);
	});
});

describe("a plain directory outside any repository", () => {
	it("keeps the bank named from its own path and recalls only its own memory", async () => {
		const dir = base.join("scratchpad");
		fs.mkdirSync(dir, { recursive: true });
		const settings = Settings.isolated({ "mnemopi.scoping": "per-project-tagged", "mnemopi.dbPath": dbPath });
		spyOn(settings, "getCwd").mockReturnValue(dir);
		expect(loadMnemopiConfig(settings, base.path()).bank).toBe(
			`scratchpad-${Bun.hash(fs.realpathSync(dir)).toString(36)}`,
		);
		await retainIn(dir, "NOTE-SCRATCHPAD");
		expect(await notesRecalledIn(dir)).toEqual(["NOTE-SCRATCHPAD"]);
		expect(await notesRecalledIn(checkouts.main)).not.toContain("NOTE-SCRATCHPAD");
	});
});

describe("memories release 4 stored in a bank of the directory alone", () => {
	// Release 4 named a directory's bank from its own path (`projectBankSegment(cwd)`), also in a worktree.
	it("are still recalled in that worktree, and nothing is moved", async () => {
		const worktree = base.join("app-release4-worktree");
		runGit(checkouts.main, ["worktree", "add", "-q", worktree, "-b", "release4"]);
		const release4Bank = projectBankSegment(worktree);
		await retainIn(worktree, "NOTE-RELEASE4", release4Bank);
		for (const state of states.splice(0)) await state.dispose();
		const bankFile = path.join(path.dirname(dbPath), "banks", release4Bank, "mnemopi.db");
		const before = fs.statSync(bankFile);
		expect(await notesRecalledIn(worktree)).toContain("NOTE-RELEASE4");
		expect(fs.existsSync(bankFile)).toBe(true);
		expect(fs.statSync(bankFile).ino).toBe(before.ino);
		expect(await notesRecalledIn(checkouts.main)).not.toContain("NOTE-RELEASE4");
	});

	// A store with many banks: the capped scan of sibling banks stops after 64 in readdir order.
	it("are found by name even when 64 other banks come first", async () => {
		const banksDir = path.join(path.dirname(dbPath), "banks");
		for (let i = 0; i < 70; i++) {
			const bankDir = path.join(banksDir, `aaa-filler-${String(i).padStart(3, "0")}`);
			fs.mkdirSync(bankDir, { recursive: true });
			const db = new Database(path.join(bankDir, "mnemopi.db"), { create: true });
			try {
				db.exec("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, metadata_json TEXT)");
				db.run("INSERT INTO working_memory VALUES (?, ?, ?)", [
					`row-${i}`,
					"x",
					JSON.stringify({ cwd: "/elsewhere" }),
				]);
			} finally {
				db.close();
			}
		}
		const worktree = base.join("app-release4-late");
		runGit(checkouts.main, ["worktree", "add", "-q", worktree, "-b", "release4-late"]);
		const release4Bank = projectBankSegment(worktree);
		await retainIn(worktree, "NOTE-RELEASE4-LATE", release4Bank);
		// With `mnemopi.bank` set, release 4 put that base in front of the name.
		const release4TeamBank = `team-${release4Bank}`;
		await retainIn(worktree, "NOTE-RELEASE4-TEAM", release4TeamBank);
		for (const state of states.splice(0)) await state.dispose();
		// readdir order depends on the filesystem; put every filler first.
		const realReaddir = fs.readdirSync;
		const readdir = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof realReaddir>) => {
			const entries: unknown[] = realReaddir(...args);
			const name = (entry: unknown) => String(typeof entry === "string" ? entry : (entry as fs.Dirent).name);
			return [...entries].sort((a, b) => Number(name(b).startsWith("aaa-")) - Number(name(a).startsWith("aaa-")));
		}) as unknown as typeof realReaddir);
		try {
			const settings = Settings.isolated({ "mnemopi.scoping": "per-project-tagged", "mnemopi.dbPath": dbPath });
			spyOn(settings, "getCwd").mockReturnValue(worktree);
			expect(loadMnemopiConfig(settings, base.path()).recallBanks).toContain(release4Bank);
			const team = Settings.isolated({
				"mnemopi.scoping": "per-project-tagged",
				"mnemopi.dbPath": dbPath,
				"mnemopi.bank": "team",
			});
			spyOn(team, "getCwd").mockReturnValue(worktree);
			expect(loadMnemopiConfig(team, base.path()).recallBanks).toContain(release4TeamBank);
		} finally {
			readdir.mockRestore();
		}
	});
});
