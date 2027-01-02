import * as path from "node:path";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { mvHelp } from "../cli/command-help";
import { Settings } from "../config/settings";
import { moveProject } from "../session/project-move";

/** Move a directory and relocate its saved OMP history. */
export default class Move extends Command {
	static description = mvHelp.description;

	static args = {
		source: Args.string({ description: "Directory to move; the daemon pauses its session writers", required: true }),
		destination: Args.string({
			description:
				"New path (must not exist); on another filesystem the folder is copied, then the original deleted",
			required: true,
		}),
	};

	static flags = {
		virtual: Flags.boolean({
			description: "You already moved the directory: relocate OMP history to DESTINATION and touch nothing",
		}),
	};

	static examples = ["omp mv ~/src/old-name ~/src/new-name", "omp mv --virtual ~/src/old-name ~/src/new-name"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Move);
		const { source, destination } = args;
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		const virtual = flags.virtual ?? false;
		await loadMovedProjectSettings(virtual ? destination : source);
		const moved = await moveProject(source, destination, { virtual });
		process.stdout.write(`${moved}\n`);
	}
}

/**
 * Load the settings of the project being moved, read-only, so its `daemon.enabled` decides whether
 * the move asks the daemon to pause that project's session writers. A load that fails turns the
 * daemon off and the move goes on without it.
 */
async function loadMovedProjectSettings(projectDir: string): Promise<void> {
	await Settings.loadReadOnly({ cwd: path.resolve(projectDir) }).catch(() => undefined);
}
