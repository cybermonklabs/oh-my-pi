/**
 * Run on-disk storage maintenance.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { gcHelp as commandHelp } from "../cli/command-help";
import { collectGcErrors, type GcCommandArgs, type GcResult, runGcCommand } from "../cli/gc-cli";
import { GC_BLOBS_WARNING } from "../cli/gc-settings";
import { SessionStorageConfigError } from "../session/session-storage-config";

export default class Gc extends Command {
	static description = commandHelp.description;
	static flags = {
		apply: Flags.boolean({ description: "Apply changes (default is dry-run)" }),
		json: Flags.boolean({ description: "Output JSON" }),
		"agent-dir": Flags.string({ description: "Agent directory to maintain" }),
		blobs: Flags.boolean({ description: `Sweep unreferenced blobs. ${GC_BLOBS_WARNING}` }),
		"backfill-refs": Flags.boolean({
			description:
				"With --blobs under SQL session storage: write the blob references of every stored session, then mark them complete, so later sweeps read references instead of every transcript (writes them without --apply too)",
		}),
		archive: Flags.boolean({ description: "Archive cold sessions" }),
		wal: Flags.boolean({ description: "Checkpoint history/model database WAL files" }),
		stale: Flags.boolean({
			description: "Prune dangling session markers/breadcrumbs and old debug reports and collab replicas",
		}),
		compress: Flags.boolean({
			description: "Store idle sessions with filesystem compression in place (APFS, NTFS)",
		}),
		restore: Flags.string({
			description: "Bring an archived session back by id prefix or archive path (runs alone)",
		}),
		strip: Flags.boolean({
			description:
				"Strip provider replay data (signatures, encrypted reasoning, cached responses) from idle sessions",
		}),
		"cold-archive-after-days": Flags.integer({ description: "Minimum session age before archiving" }),
		"retain-newest-global": Flags.integer({ description: "Always keep this many newest sessions active" }),
		"retain-newest-per-cwd": Flags.integer({ description: "Always keep this many newest sessions per cwd active" }),
		"stale-retain-newest": Flags.integer({
			description: "Always keep this many newest debug reports and collab replicas",
		}),
		"stale-retain-days": Flags.integer({ description: "Minimum debug report/collab replica age before pruning" }),
		"compress-after-days": Flags.integer({ description: "Minimum idle days before compressing a session" }),
		"strip-after-days": Flags.integer({ description: "Minimum idle days before stripping a session" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Gc);
		const cmd: GcCommandArgs = {
			flags: {
				apply: flags.apply,
				json: flags.json,
				agentDir: flags["agent-dir"],
				blobs: flags.blobs,
				backfillRefs: flags["backfill-refs"],
				archive: flags.archive,
				wal: flags.wal,
				stale: flags.stale,
				compress: flags.compress,
				restore: flags.restore,
				strip: flags.strip,
				coldArchiveAfterDays: flags["cold-archive-after-days"],
				retainNewestGlobal: flags["retain-newest-global"],
				retainNewestPerCwd: flags["retain-newest-per-cwd"],
				staleRetainNewest: flags["stale-retain-newest"],
				staleRetainDays: flags["stale-retain-days"],
				compressAfterDays: flags["compress-after-days"],
				stripAfterDays: flags["strip-after-days"],
			},
			progress: process.stderr,
		};
		let result: GcResult;
		try {
			result = await runGcCommand(cmd);
		} catch (err) {
			// A storage that cannot be resolved is reported by its message, as the root command and every other
			// command that installs the storage report it, and not printed whole by the CLI's fatal handler.
			if (!(err instanceof SessionStorageConfigError)) throw err;
			process.stderr.write(`Error: ${err.message}\n`);
			process.exitCode = 1;
			return;
		}
		const errors = collectGcErrors(result);
		if (errors.length > 0) {
			process.stderr.write(
				`GC completed with ${errors.length} error${errors.length === 1 ? "" : "s"}:\n${errors.map(error => `- ${error}`).join("\n")}\n`,
			);
			process.exitCode = 1;
		}
	}
}
