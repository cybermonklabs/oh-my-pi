import * as path from "node:path";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { pruneDeferredJitDumps } from "@oh-my-pi/pi-utils/jit-dump";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { mvHelp } from "../cli/command-help";
import { moveProject } from "../session/project-move";
import { SessionStorageConfigError, SessionStorageUnsupportedError } from "../session/session-storage-kind";

/** Move a directory and relocate its saved OMP history. */
export default class Move extends Command {
	static description = mvHelp.description;

	static args = {
		source: Args.string({ description: "Directory to move; the daemon pauses its session writers" }),
		destination: Args.string({
			description:
				"New path (must not exist); on another filesystem the folder is copied, then the original deleted",
		}),
	};

	static flags = {
		virtual: Flags.boolean({
			description: "You already moved the directory: relocate OMP history to DESTINATION and touch nothing",
		}),
		config: Flags.string({
			description:
				"A config.yml-style overlay the project's sessions were started with (repeatable; relative to the current directory), read to tell where they are kept",
			multiple: true,
		}),
		"attest-unscoped": Flags.boolean({ description: mvHelp.attestUnscoped }),
		recover: Flags.boolean({ description: mvHelp.recover }),
	};

	static examples = [
		"omp mv ~/src/old-name ~/src/new-name",
		"omp mv --virtual ~/src/old-name ~/src/new-name",
		"omp mv --recover",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Move);
		const { source, destination } = args;
		if (flags.recover) {
			if (source !== undefined || destination !== undefined) {
				throw new CliUsageError("Usage: omp mv --recover (it takes no source or destination)");
			}
			throw new CliUsageError("omp mv --recover is not available in this build");
		}
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		let moved: string;
		try {
			moved = await moveProject(source, destination, {
				virtual: flags.virtual ?? false,
				attestUnscoped: flags["attest-unscoped"] ?? false,
				// Like SOURCE and DESTINATION, a relative overlay path names a file from here.
				configFiles: (flags.config ?? []).map(file => path.resolve(expandTilde(file))),
			});
		} catch (error) {
			if (error instanceof SessionStorageUnsupportedError || error instanceof SessionStorageConfigError) {
				// A refusal by the storage check: nothing changed, the JIT dump directory included.
				process.stderr.write(`error: ${error.message}\n`);
				process.exitCode = 1;
				return;
			}
			// Dumps of exited processes stay for the next launch to delete.
			throw error;
		}
		pruneDeferredJitDumps();
		process.stdout.write(`${moved}\n`);
	}
}
