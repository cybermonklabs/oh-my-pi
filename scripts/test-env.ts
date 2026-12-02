// WIP red, not for merging: `main`'s way of starting a production child, which is the test's own
// environment less the test-runtime marker, behind the helper's names. `hardLinkOrCopy` is the head's.
import * as fs from "node:fs";

export function isDeveloperEnvName(name: string, _platform: NodeJS.Platform = process.platform): boolean {
	return name === "PI_TEST_RUNTIME";
}

export function createProductionChildEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(base)) {
		if (value !== undefined && !isDeveloperEnvName(name)) env[name] = value;
	}
	return env;
}

export function hardLinkOrCopy(file: string, target: string, link: typeof fs.linkSync = fs.linkSync): void {
	try {
		link(file, target);
	} catch {
		fs.copyFileSync(file, target);
	}
}
