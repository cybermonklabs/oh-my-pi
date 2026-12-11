import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isFsError, isRecord, pathIsWithin, WhichCachePolicy } from "@oh-my-pi/pi-utils";
import { resolveCommand } from "../config";
import type { ServerConfig } from "../types";
import { BIOME_ROOT_MARKERS } from "./biome-client";

export interface BiomeProject {
	cwd: string;
	config: ServerConfig;
}

/**
 * Resolve the target's project before client acquisition; never fall back to the
 * session's project. That project supplies cwd and configuration. The executable
 * comes from a configured path, an install inside the session root, or PATH, never
 * from an outside project's installs: a write to another repository must not run
 * code that repository ships with the session's credentials.
 */
export async function resolveBiomeProject(
	config: ServerConfig,
	filePath: string,
	sessionCwd: string,
): Promise<BiomeProject> {
	const target = await fs.realpath(filePath);
	const stat = await fs.stat(target);
	if (!stat.isFile()) throw new Error("Biome target is not a regular file");
	const sessionRoot = await fs.realpath(sessionCwd);
	// A configured executable path is authoritative. A bare command checks the
	// installs from the target's directory up to the session root, then PATH; a
	// target outside the session root checks only PATH.
	const command = config.command;
	const explicitPath = path.isAbsolute(command) || command.includes("/") || command.includes("\\");
	const localBinaries = !explicitPath && pathIsWithin(sessionRoot, target);
	const roots: string[] = [];
	let foundConfiguration = false;
	let dir = path.dirname(target);
	let projectRoot: string | undefined;
	while (true) {
		const local = localBinaries && pathIsWithin(sessionRoot, dir);
		if (local) roots.push(dir);
		if (!projectRoot) {
			for (const name of BIOME_ROOT_MARKERS) {
				const candidate = path.join(dir, name);
				let text: string;
				try {
					text = await Bun.file(candidate).text();
				} catch (error) {
					if (isEnoent(error)) continue;
					if (isFsError(error) && error.code === "EISDIR") {
						throw new Error(`Biome configuration is not a regular file: ${candidate}`);
					}
					throw error;
				}
				const parsed: unknown = Bun.JSON5.parse(text);
				if (!isRecord(parsed)) throw new Error(`Invalid Biome configuration: ${candidate}`);
				foundConfiguration = true;
				// Biome's default is root:true. root:false configurations belong
				// to the enclosing root; the CLI resolves extends (including //),
				// plugins and nested settings itself, without flattening rules.
				if (parsed.root !== false) projectRoot = dir;
				break;
			}
		}
		const parent = path.dirname(dir);
		// Past the project root, the walk continues only to collect install roots
		// inside the session root. The ancestors of a directory outside it are outside too.
		if (parent === dir || (projectRoot && !local)) break;
		dir = parent;
	}
	if (!projectRoot) {
		throw new Error(
			foundConfiguration
				? "No enclosing root configuration for Biome root:false target"
				: "No applicable Biome project (no ancestor biome.json or biome.jsonc)",
		);
	}

	const resolvedCommand = explicitPath
		? path.resolve(sessionCwd, command)
		: resolveCommand(command, projectRoot, { localRoots: roots, cache: WhichCachePolicy.Bypass });
	if (!resolvedCommand) throw new Error(`Biome executable not found for ${projectRoot}: ${command}`);

	// lsp-proxy is the built-in protocol mode, not a lint/format argument.
	// Other user-supplied CLI options are preserved; resolve config-path relative
	// to the session where the override was declared, not the newly selected cwd.
	const args = (config.args ?? []).filter(arg => arg !== "lsp-proxy");
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--config-path" && args[i + 1]) {
			args[i + 1] = path.resolve(sessionCwd, args[i + 1]!);
			i++;
		} else if (args[i]!.startsWith("--config-path=")) {
			args[i] = `--config-path=${path.resolve(sessionCwd, args[i]!.slice("--config-path=".length))}`;
		}
	}
	return { cwd: projectRoot, config: { ...config, resolvedCommand, args } };
}
