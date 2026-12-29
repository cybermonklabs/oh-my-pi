/** Static output: paint a node tree once to terminal rows, for CLI commands that print a view and exit (`omp q`, `omp gallery`). */
import { createRoot, type JSXNode, resolveChildren } from "@oh-my-pi/pi-tui";
import { hyperlinksDefault } from "@oh-my-pi/pi-tui/driver/caps/env";
import { detectTerminalId } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { DEFAULT_SPINNER_INTERVAL_MS, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isSettingsInitialized, Settings } from "../config/settings";
import { cfgMotionResolved } from "../modes/settings";
import { ensureTheme } from "./theme/service";

/** Options of {@link printRows}. */
export interface PrintRowsOptions {
	/** Clock the painters read (elapsed times, ages); default now. */
	readonly now?: number;
	/** Emit OSC 8 links (default: whether stdout's terminal renders them). */
	readonly hyperlinks?: boolean;
	/** Paint spinners and decorative motion at the clock of `now` (a live board repainting on a timer) as {@link boardMotion} says, instead of still. */
	readonly motion?: boolean;
}

/** How a live board of a CLI command moves: as the settings say once the command has loaded them, freely before. */
export function boardMotion(): { readonly spinnerInterval: number; readonly effects: boolean } {
	return isSettingsInitialized()
		? cfgMotionResolved.get(Settings.instance)
		: { spinnerInterval: DEFAULT_SPINNER_INTERVAL_MS, effects: true };
}

/** The rows of the nodes `view` builds at `width`, painted still unless `motion`. */
export function printRows(view: () => JSXNode, width: number, options: PrintRowsOptions = {}): string[] {
	ensureTheme();
	const motion = options.motion === true ? { spinnerInterval: DEFAULT_SPINNER_INTERVAL_MS, effects: true } : { spinnerInterval: 0, effects: false };
	const env = staticEnvironment(currentTheme(), {
		now: options.now ?? Date.now(),
		reduceMotion: !motion.effects,
		spinnerInterval: motion.spinnerInterval,
		hyperlinks:
			options.hyperlinks ?? (process.stdout.isTTY === true && hyperlinksDefault(Bun.env, detectTerminalId(Bun.env))),
	});
	return createRoot(dispose => {
		try {
			return resolveChildren(view)().flatMap(node => renderBlock(node, width, { env }).rows);
		} finally {
			dispose();
		}
	});
}
