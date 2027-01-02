/**
 * Hand a session to another machine, or check who owns it.
 *
 * `omp session pack <session> <out.tar>` writes a self-contained archive,
 * `omp session unpack <archive.tar> --cwd <dir>` lands it in `<dir>`'s session
 * directory (printing the session file path as the only stdout line),
 * `omp session import-claude <transcript.jsonl> --cwd <dir>` copies the
 * conversation into `<dir>`'s session directory and prints its new path,
 * `omp session moved <session> --to <label>` marks the copy left behind stale
 * so resuming it forks instead of continuing it, and
 * `omp session lease --json -- <id>...` reports which sessions a running omp owns
 * without taking their ownership leases, and `omp session store-check --json
 * --session <id>` reports what the configured PostgreSQL session store reached
 * and that session's lease row, writing nothing.
 */
import * as path from "node:path";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { sessionHelp as commandHelp } from "../cli/command-help";
import { installSessionStorageForCommand, resolveSessionFileArg } from "../cli/session-arg";
import { Settings } from "../config/settings";
import { ClaudeSessionStore } from "../session/claude-session-store";
import { SessionMoveRefusedError } from "../session/session-manager";
import { defaultSessionStorage, probeSessionLeases } from "../session/session-storage";
import {
	assertSessionsOnDisk,
	checkSessionStore,
	NO_SESSION_LEASE_REASON,
	type SessionStoreCheck,
	SessionStorageConfigError,
	SessionStorageUnsupportedError,
} from "../session/session-storage-config";
import {
	markSessionMoved,
	packSession,
	SessionTransferError,
	unpackSession,
	type UnpackMode,
} from "../session/session-transfer";

const ACTIONS = ["pack", "unpack", "moved", "lease", "import-claude", "store-check"] as const;
type SessionAction = (typeof ACTIONS)[number];
type DiskAction = Exclude<SessionAction, "store-check">;

const USAGE: Record<SessionAction, string> = {
	pack: "omp session pack <session> <out.tar>",
	unpack: "omp session unpack <archive.tar> --cwd <dir>",
	moved: "omp session moved <session> --to <label>",
	lease: "omp session lease [--json] -- <session-id>...",
	"import-claude": "omp session import-claude <transcript.jsonl> --cwd <dir>",
	"store-check": "omp session store-check --json --session <session-id>",
};

const UNPACK_NOTE: Record<UnpackMode, string> = {
	created: "Unpacked session",
	replaced: "Replaced the local copy of this session",
	forked: "The local copy of this session diverged; unpacked as a fork",
};

/** Why an action needs session files on disk; the others work through the configured storage. */
const DISK_ONLY_REASONS: Partial<Record<DiskAction, string>> = {
	pack: "it archives a session file and its artifact directory from disk, and this store keeps the transcripts as database rows",
	unpack: "it places a session file and its artifact directory on disk, where this store would never read them",
	moved: "it marks the session file on disk as moved away, and this store keeps the session as a database row",
	lease: NO_SESSION_LEASE_REASON,
};

function isSessionAction(value: string): value is SessionAction {
	return ACTIONS.some(action => action === value);
}

/**
 * Load the settings of the project a session continues in, so its `daemon.enabled` decides how the
 * session is claimed, the same way as the agents that resume it there.
 */
async function loadDestinationSettings(cwd: string): Promise<void> {
	await Settings.loadReadOnly({ cwd: path.resolve(cwd) });
}

/**
 * Probe each id's ownership lease without taking it. JSON consumers (omp-web)
 * get `{held, unknown}`; ids in neither list are free, including ids that name
 * no session.
 */
function printSessionLeases(sessionIds: string[], json: boolean): void {
	const report = probeSessionLeases(sessionIds);
	if (json) {
		process.stdout.write(`${JSON.stringify(report)}\n`);
		return;
	}
	for (const id of report.held) process.stdout.write(`held\t${id}\n`);
	for (const id of report.unknown) process.stdout.write(`unknown\t${id}\n`);
}

export default class Session extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "pack, unpack, moved, lease, import-claude, or store-check",
			required: true,
			options: ACTIONS,
		}),
		source: Args.string({
			description: "Session path or id (pack, moved); archive (unpack); ids (lease); Claude JSONL (import-claude)",
			required: false,
		}),
		output: Args.string({
			description: "Archive file to write (pack)",
			required: false,
		}),
	};

	static flags = {
		cwd: Flags.string({ description: "Directory to continue in (unpack, import-claude)" }),
		to: Flags.string({ description: "Where the session went, e.g. a machine name (moved)" }),
		json: Flags.boolean({
			description: "Print JSON: {held, unknown} session id lists (lease); the report (store-check)",
		}),
		session: Flags.string({ description: "Session id whose lease row to read (store-check)" }),
	};

	static examples = [
		"# Pack a session with its artifacts and image blobs\n  omp session pack ~/.omp/agent/sessions/<project>/<file>.jsonl /tmp/session.tar",
		"# Unpack it on another machine; prints the session file path\n  omp session unpack /tmp/session.tar --cwd ~/src/project",
		"# Mark the local copy stale; resuming it later forks it\n  omp session moved <file>.jsonl --to cloud",
		"# List which of these sessions a running omp owns, without taking ownership (`--` keeps ids starting with `-` from parsing as options)\n  omp session lease --json -- <id> <id>",
		"# Import a local Claude transcript into a specific checkout without starting a turn\n  omp session import-claude /path/to/claude-session.jsonl --cwd ~/src/project",
		"# Report what the configured PostgreSQL session store reached and the session's lease row, writing nothing\n  omp session store-check --json --session <id>",
	];

	async run(): Promise<void> {
		const { args, flags, argv } = await this.parse(Session);
		const action = args.action ?? "";
		if (!isSessionAction(action)) throw new CliUsageError(`Unknown action: ${action}`);
		const usage = USAGE[action];
		if (action === "store-check") {
			await this.#storeCheck(flags, argv, usage);
			return;
		}
		if (flags.session !== undefined)
			throw new CliUsageError(`--session only applies to store-check. Usage: ${usage}`);
		if (!(await installSessionStorageForCommand())) return;
		const diskOnlyReason = DISK_ONLY_REASONS[action];
		try {
			if (diskOnlyReason) assertSessionsOnDisk(defaultSessionStorage(), `omp session ${action}`, diskOnlyReason);
		} catch (error) {
			if (!(error instanceof SessionStorageUnsupportedError)) throw error;
			process.stderr.write(`${chalk.red(`error: ${error.message}`)}\n`);
			process.exitCode = 1;
			return;
		}
		if (action === "lease") {
			if (flags.cwd !== undefined || flags.to !== undefined) {
				throw new CliUsageError(`--cwd and --to do not apply to lease. Usage: ${usage}`);
			}
			const sessionIds = argv.slice(1);
			if (sessionIds.length === 0) throw new CliUsageError(`Missing session id. Usage: ${usage}`);
			printSessionLeases(sessionIds, flags.json === true);
			return;
		}
		if (flags.json) throw new CliUsageError(`--json only applies to lease. Usage: ${usage}`);
		if (argv.length > (action === "pack" ? 3 : 2)) {
			throw new CliUsageError(`Unexpected argument "${argv.at(-1)}". Usage: ${usage}`);
		}
		const source = args.source;
		if (!source) {
			const noun = action === "unpack" ? "archive" : action === "import-claude" ? "transcript" : "session";
			throw new CliUsageError(`Missing ${noun}. Usage: ${usage}`);
		}
		if (action !== "unpack" && action !== "import-claude" && flags.cwd !== undefined) {
			throw new CliUsageError(`--cwd only applies to unpack and import-claude. Usage: ${usage}`);
		}
		if (action !== "moved" && flags.to !== undefined) {
			throw new CliUsageError(`--to only applies to moved. Usage: ${usage}`);
		}

		try {
			switch (action) {
				case "pack": {
					if (!args.output) throw new CliUsageError(`Missing output archive path. Usage: ${usage}`);
					const result = await packSession(await this.#resolveSession(source), args.output);
					if (result.missingBlobs.length > 0) {
						process.stderr.write(
							`${chalk.yellow(`warning: ${result.missingBlobs.length} referenced blob(s) are missing from the local blob store and were not packed; those images will not load after unpacking.`)}\n`,
						);
					}
					process.stdout.write(`${result.archivePath}\n`);
					return;
				}
				case "unpack": {
					if (!flags.cwd) throw new CliUsageError(`Missing --cwd <dir>. Usage: ${usage}`);
					await loadDestinationSettings(flags.cwd);
					const result = await unpackSession(source, { cwd: flags.cwd });
					process.stderr.write(`${chalk.dim(`${UNPACK_NOTE[result.mode]} (${result.id}).`)}\n`);
					process.stdout.write(`${result.sessionFile}\n`);
					return;
				}
				case "moved": {
					if (flags.to === undefined) throw new CliUsageError(`Missing --to <label>. Usage: ${usage}`);
					await markSessionMoved(await this.#resolveSession(source), flags.to);
					return;
				}
				case "import-claude": {
					if (!flags.cwd) throw new CliUsageError(`Missing --cwd <dir>. Usage: ${usage}`);
					try {
						const manager = await new ClaudeSessionStore().importTranscript(source, flags.cwd, {
							suppressBreadcrumb: true,
						});
						const file = manager.getSessionFile();
						await manager.close();
						if (!file) throw new Error("Imported session was not saved");
						process.stdout.write(`${file}\n`);
					} catch (error) {
						throw new SessionTransferError(error instanceof Error ? error.message : String(error));
					}
					return;
				}
			}
		} catch (error) {
			if (error instanceof SessionTransferError || error instanceof SessionMoveRefusedError) {
				process.stderr.write(`${chalk.red(`error: ${error.message}`)}\n`);
				process.exitCode = 1;
				return;
			}
			throw error;
		}
	}

	/**
	 * `store-check`: opens no store the way other actions do (that opening claims sessions and makes tables), only
	 * {@link checkSessionStore}'s; prints its report as one JSON line and exits 0 once printed.
	 */
	async #storeCheck(
		flags: { cwd?: string; to?: string; json?: boolean; session?: string },
		argv: string[],
		usage: string,
	): Promise<void> {
		if (flags.cwd !== undefined || flags.to !== undefined) {
			throw new CliUsageError(`--cwd and --to do not apply to store-check. Usage: ${usage}`);
		}
		if (argv.length > 1) throw new CliUsageError(`Unexpected argument "${argv.at(-1)}". Usage: ${usage}`);
		if (flags.json !== true) throw new CliUsageError(`store-check prints JSON only: pass --json. Usage: ${usage}`);
		const sessionId = flags.session?.trim();
		if (!sessionId) throw new CliUsageError(`Missing --session <session-id>. Usage: ${usage}`);
		let report: SessionStoreCheck;
		try {
			report = await checkSessionStore({
				settings: await Settings.loadReadOnly({ cwd: process.cwd() }),
				env: process.env,
				sessionId,
			});
		} catch (error) {
			if (!(error instanceof SessionStorageConfigError)) throw error;
			process.stderr.write(`${chalk.red(`error: ${error.message}`)}\n`);
			process.exitCode = 1;
			return;
		}
		process.stdout.write(`${JSON.stringify(report)}\n`);
	}

	/** A session path or id resolved to a file, with lookup failures reported as transfer errors. */
	async #resolveSession(source: string): Promise<string> {
		try {
			return await resolveSessionFileArg(source, process.cwd());
		} catch (error) {
			throw new SessionTransferError(error instanceof Error ? error.message : String(error));
		}
	}
}
