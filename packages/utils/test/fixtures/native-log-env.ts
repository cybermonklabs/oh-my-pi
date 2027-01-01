/**
 * The environment of a native log test child: its own HOME and XDG config, no `OMP_LOG_LEVEL`
 * unless the row sets one, and fontdb pointed through `FONTCONFIG_FILE` at a directory of files
 * named like fonts that are not fonts. The child's first `resolveSnapcompactFont` call loads the
 * installed faces once (`SYSTEM_FONTS` in crates/natives/src/snapcompact.rs), and fontdb logs one
 * `log::warn!` per such file, on a worker thread: "Failed to load a font face 0 from '<file>'
 * cause ...", target `fontdb`. The process loads them once, so each row runs a child of its own.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** The start of the message fontdb logs for each file of {@link childEnvironment}. */
export const FONTDB_WARNING = "Failed to load a font face 0 from '";
/** The target fontdb logs under. */
export const FONTDB_TARGET = "fontdb";

/**
 * Make `root/home` and `root/fonts`, the latter holding `faces` files that fontdb cannot load, and
 * return the child's environment: this process's, without `OMP_LOG_LEVEL`, with `extra` on top.
 */
export function childEnvironment(
	root: string,
	faces: number,
	extra: Record<string, string> = {},
): Record<string, string> {
	const home = path.join(root, "home");
	const fonts = path.join(root, "fonts");
	for (const dir of [home, fonts]) fs.mkdirSync(dir, { recursive: true });
	for (let index = 0; index < faces; index++) {
		fs.writeFileSync(path.join(fonts, `face-${String(index).padStart(5, "0")}.ttf`), "not a font\n");
	}
	const fontconfig = path.join(root, "fonts.conf");
	fs.writeFileSync(fontconfig, `<?xml version="1.0"?>\n<fontconfig><dir>${fonts}</dir></fontconfig>\n`);
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "OMP_LOG_LEVEL") env[key] = value;
	}
	return {
		...env,
		HOME: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		FONTCONFIG_FILE: fontconfig,
		...extra,
	};
}

/** Whether `message` is fontdb's warning for one of the files of {@link childEnvironment}. */
export function isFontWarningText(message: string | undefined): boolean {
	return (message ?? "").startsWith(FONTDB_WARNING);
}
