#!/usr/bin/env bun
/**
 * Fetches, with the network and before a test run, the version-fixed downloads tests read from
 * `~/.omp` (`testDownloadRoot` in `scripts/test-env.ts`) and cannot fetch themselves: a test
 * process's proxy variables name a loopback port where nothing listens (`createOfflineEnv`).
 *
 * - The wasm tree-sitter grammars the suites parse: `tlaplus`, for the PlusCal cases of
 *   `ast-grep.test.ts` and `ast-edit.test.ts`. Each is checked against the size and SHA-256 the
 *   native addon pins (`packages/coding-agent/src/utils/grammars.ts`).
 * - A Chromium for the browser tests: `PUPPETEER_EXECUTABLE_PATH` (which must name an executable file), or a
 *   system Chrome when there is one, else the Chrome for Testing build puppeteer-core pins,
 *   downloaded by its version. No digest of that archive is checked (`packages/utils/src/browsers.ts`).
 *   A host with no system Chromium and no Chrome for Testing build (linux/arm64), or none of
 *   browsers.ts's platforms, has no Chromium to stage: that is reported and is not a failure, and the
 *   browser suites skip there (`test/tools/chromium-probe.ts`). `--no-chromium` leaves Chromium out,
 *   for a run with no browser test.
 *
 * Run it with the HOME the tests get and the caller's own network, proxy included:
 * `scripts/ci-test-ts.ts` and the sami checks' `ts.sh` run it before the coding-agent tests (the only
 * ones that read these) and stop, by name, when it fails; a developer runs
 * `bun run stage:test-downloads` once on a new machine before a plain `bun test`. Each item already
 * in place costs no network. It exits 1 naming what it could not fetch.
 *
 * With this change alone, a caller's `PUPPETEER_EXECUTABLE_PATH` reaches this script but not the
 * tests (the test preload drops it), so the two can resolve different Chromiums: the tests then take
 * a system Chrome, else the managed Chrome for Testing, which this script stages only when it
 * resolved no named path. fix/sami-checks-preload-chrome-pin keeps the name for the tests.
 */
import * as fs from "node:fs";
import {
	detectBrowserPlatform,
	hasChromeForTestingBuild,
	isNoChromeForTestingBuildError,
} from "../packages/utils/src/browsers";
import { testDownloadRoot } from "./test-env";

/** Grammars a test needs installed, by `lang` alias. */
const TEST_GRAMMARS = ["tlaplus"] as const;

// Where a test process reads them; set before the product modules below fix their directories.
// `PI_NATIVES_DIR` would win over it for the grammars, and a test process starts without every `PI_*`
// name, so a developer's own setting would stage them where no test reads.
process.env.OMP_DOWNLOAD_ROOT = testDownloadRoot();
delete process.env.PI_NATIVES_DIR;
const { ensureGrammar } = await import("../packages/coding-agent/src/utils/grammars");
const { ensureChromiumExecutable } = await import("../packages/coding-agent/src/tools/browser/launch");

const withChromium = !process.argv.includes("--no-chromium");
const failures: string[] = [];
for (const lang of TEST_GRAMMARS) {
	if (!(await ensureGrammar({ lang }))) failures.push(`grammar ${lang}`);
}
if (withChromium) await stageChromium();
if (failures.length > 0) {
	console.error(`stage-test-downloads: could not fetch ${failures.join("; ")}`);
	process.exit(1);
}
console.log(
	`stage-test-downloads: ${TEST_GRAMMARS.join(", ")}${withChromium ? " and Chromium" : ""} in place under ${process.env.OMP_DOWNLOAD_ROOT}`,
);

async function stageChromium(): Promise<void> {
	const named = process.env.PUPPETEER_EXECUTABLE_PATH;
	if (named) {
		const unusable = unusableExecutable(named);
		if (unusable) {
			failures.push(`Chromium (PUPPETEER_EXECUTABLE_PATH names ${named}, ${unusable})`);
			return;
		}
	}
	const platform = detectBrowserPlatform();
	try {
		const chromium = await ensureChromiumExecutable();
		if (chromium !== undefined) console.log(`stage-test-downloads: Chromium ${chromium}`);
		else console.log("stage-test-downloads: no Chromium: this operating system has no browser platform");
	} catch (error) {
		// Only browsers.ts's own refusal for a platform with no build is no Chromium; any other error fails.
		if (platform !== undefined && !hasChromeForTestingBuild(platform) && isNoChromeForTestingBuildError(error)) {
			console.log(
				`stage-test-downloads: no Chromium: no system Chromium, and Chrome for Testing has no build for ${platform}`,
			);
			return;
		}
		failures.push(`Chromium (${error instanceof Error ? error.message : String(error)})`);
	}
}

/** Why `file` cannot be run as a program, or undefined when it can. */
function unusableExecutable(file: string): string | undefined {
	let stat: fs.Stats;
	try {
		stat = fs.statSync(file);
	} catch {
		return "which does not exist";
	}
	if (!stat.isFile()) return "which is not a file";
	try {
		fs.accessSync(file, fs.constants.X_OK);
	} catch {
		return "which is not executable";
	}
	return undefined;
}
