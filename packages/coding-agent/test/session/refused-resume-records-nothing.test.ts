/**
 * A resume refused for its ownership lease records nothing. An open made the way the CLI opens a session to resume
 * it (`breadcrumbAtClaim`) records the session as this terminal's last session (the record `--continue` reads) and,
 * for a transcript outside the managed sessions tree, in the custom session files registry, only once
 * `claimOpenedSession()` has claimed it. A resume the claim refuses leaves both as they were. `--session-id` refuses
 * such a resume right after its claim, before it asks to move a session whose recorded directory is gone.
 *
 * The lease is made untakeable as the unleased-resume cases make it: the owners directory becomes a symlink, which
 * the lock call refuses for a reason other than another holder.
 */
import { afterEach, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readTerminalBreadcrumbEntry } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import { FileSessionStorage, SessionLeaseUnavailableError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { getCustomSessionFilesDir, hashPath } from "@oh-my-pi/pi-utils/dirs";
import { transcript } from "./sql-session-lease-fixture";

setDefaultTimeout(60_000);

const OWNERS_ENV = "PI_TEST_SESSION_OWNERS_DIR";
const saved = {
	owners: process.env[OWNERS_ENV],
	tmux: process.env.TMUX_PANE,
	zellij: process.env.ZELLIJ_PANE_ID,
};
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const [key, value] of [
		[OWNERS_ENV, saved.owners],
		["TMUX_PANE", saved.tmux],
		["ZELLIJ_PANE_ID", saved.zellij],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

/** A scratch home: its own owners directory, agent directory and terminal id, so its records are this case's. */
function setup() {
	const dir = TempDir.createSync("@omp-refused-resume-records-");
	cleanups.push(() => dir.remove());
	const owners = dir.join("owners");
	process.env[OWNERS_ENV] = owners;
	delete process.env.ZELLIJ_PANE_ID;
	process.env.TMUX_PANE = `%refused-resume-${crypto.randomUUID()}`;
	setAgentDir(dir.join("agent"));
	cleanups.push(() => setAgentDir(path.join(getConfigRootDir(), "agent")));
	return { dir, owners };
}

/** A stored session in `dir/sessions`, outside the managed sessions tree, recorded as started in `cwd`. */
async function stored(dir: TempDir, storage: FileSessionStorage, cwd = dir.path()) {
	const id = Bun.randomUUIDv7();
	const sessionsDir = dir.join("sessions");
	const file = path.join(sessionsDir, `2026-11-17T00-00-00-000Z_${id}.jsonl`);
	fs.mkdirSync(sessionsDir, { recursive: true });
	await storage.writeText(file, transcript(id, "stored", cwd));
	await storage.drain();
	return { id, file, sessionsDir, cwd };
}

/** Make the owners directory one the lock call refuses for a reason other than another holder: a symlink. */
function unusable(dir: TempDir, owners: string): void {
	if (fs.existsSync(owners)) {
		const moved = `${owners}.moved`;
		fs.renameSync(owners, moved);
		cleanups.push(() => {
			if (fs.lstatSync(owners).isSymbolicLink()) fs.unlinkSync(owners);
			fs.renameSync(moved, owners);
		});
		fs.symlinkSync(moved, owners);
		return;
	}
	const target = dir.join("owners-target");
	fs.mkdirSync(target, { mode: 0o700 });
	fs.symlinkSync(target, owners);
}

/** The custom session files registry holds `file`. */
function markerOf(file: string): boolean {
	return fs.existsSync(path.join(getCustomSessionFilesDir(), hashPath(path.resolve(file))));
}

/** Resume `file` as the CLI does: open it with the record held for the claim, then claim it. */
async function resume(file: string, storage: FileSessionStorage): Promise<SessionManager> {
	const manager = await SessionManager.open(file, path.dirname(file), storage, { breadcrumbAtClaim: true });
	cleanups.push(() => manager.close());
	await manager.claimOpenedSession();
	return manager;
}

it("control: a resume that lands records it as the terminal's last session and in the custom files registry", async () => {
	const { dir } = setup();
	const storage = new FileSessionStorage();
	const a = await stored(dir, storage);
	const b = await stored(dir, storage);
	await (await resume(a.file, storage)).close();
	const afterA = { breadcrumb: (await readTerminalBreadcrumbEntry())?.sessionFile, marker: markerOf(a.file) };
	await (await resume(b.file, storage)).close();
	const afterB = { breadcrumb: (await readTerminalBreadcrumbEntry())?.sessionFile, marker: markerOf(b.file) };
	expect({ afterA, afterB }).toEqual({
		afterA: { breadcrumb: a.file, marker: true },
		afterB: { breadcrumb: b.file, marker: true },
	});
});

it("a resume refused for its lease leaves the terminal's last session as it was", async () => {
	const { dir, owners } = setup();
	const storage = new FileSessionStorage();
	const a = await stored(dir, storage);
	const b = await stored(dir, storage);
	await (await resume(a.file, storage)).close();
	expect((await readTerminalBreadcrumbEntry())?.sessionFile).toBe(a.file);
	unusable(dir, owners);
	await expect(resume(b.file, storage)).rejects.toBeInstanceOf(SessionLeaseUnavailableError);
	expect(fs.readFileSync(b.file, "utf8")).toBe(transcript(b.id, "stored", dir.path()));
	// The refused session must not become the one `--continue` picks in this terminal.
	expect({ breadcrumb: (await readTerminalBreadcrumbEntry())?.sessionFile }).toEqual({ breadcrumb: a.file });
});

it("a resume refused for its lease writes no custom session files record", async () => {
	const { dir, owners } = setup();
	const storage = new FileSessionStorage();
	const b = await stored(dir, storage);
	unusable(dir, owners);
	await expect(resume(b.file, storage)).rejects.toBeInstanceOf(SessionLeaseUnavailableError);
	expect({ marker: markerOf(b.file) }).toEqual({ marker: false });
});

/** `--session-id` for a stored session whose recorded directory is gone, with a move prompt that records its calls. */
async function launchById(dir: TempDir, storage: FileSessionStorage) {
	const session = await stored(dir, storage, dir.join("gone"));
	const asked: string[] = [];
	const settings = Settings.isolated();
	const launch = createSessionManager(
		parseArgs(["--session-id", session.id, "--session-dir", session.sessionsDir]),
		dir.path(),
		settings,
		async info => {
			asked.push(info.path);
			return "declined";
		},
	);
	return { session, asked, launch };
}

it("control: --session-id asks to move a session whose directory is gone when its lease can be taken", async () => {
	const { dir } = setup();
	const storage = new FileSessionStorage();
	const { session, asked, launch } = await launchById(dir, storage);
	// The person declines the move, so nothing is opened.
	expect(await launch).toBeUndefined();
	expect(asked).toEqual([session.file]);
});

it("--session-id refuses a resume whose lease cannot be taken before it asks to move the session", async () => {
	const { dir, owners } = setup();
	unusable(dir, owners);
	const storage = new FileSessionStorage();
	const { session, asked, launch } = await launchById(dir, storage);
	const outcome = await launch.then(
		manager => ({ refused: false, manager }),
		(error: unknown) => ({ refused: error instanceof SessionLeaseUnavailableError, manager: undefined }),
	);
	expect({ refused: outcome.refused, asked }).toEqual({ refused: true, asked: [] });
	expect(fs.readFileSync(session.file, "utf8")).toBe(transcript(session.id, "stored", session.cwd));
});
