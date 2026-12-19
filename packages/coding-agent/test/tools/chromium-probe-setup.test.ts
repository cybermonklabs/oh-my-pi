import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as os from "node:os";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	BrowserPlatform,
	computeExecutablePath,
	hasChromeForTestingBuild,
	isNoChromeForTestingBuildError,
} from "@oh-my-pi/pi-utils/browsers";
import { probeChromium } from "./chromium-probe";

// The browser suites skip when the probe says this host cannot run Chromium. A Chromium that could not be
// obtained on a host that has a Chrome for Testing build says nothing about that: in a test process every
// download goes to a dead loopback proxy (scripts/test-env.ts), so a missing staged download
// (scripts/stage-test-downloads.ts) must fail the suites by name instead of skipping them. A host with no system
// Chromium and no Chrome for Testing build (linux/arm64) has no Chromium to run, and skips.

afterEach(() => {
	mock.restore();
});

/** What ensureManagedChromium does first for `platform`: browsers.ts's own executable path, which can throw. */
function managedChromiumFor(platform: BrowserPlatform): () => Promise<string> {
	return async () => computeExecutablePath({ buildId: "150.0.7871.24", cacheDir: os.tmpdir(), platform });
}

describe("the Chromium probe", () => {
	test("knows linux/arm64 as the one platform browsers.ts has no Chrome for Testing build for", () => {
		// Written out, not derived: browsers.ts's own refusal now goes through hasChromeForTestingBuild.
		for (const platform of Object.values(BrowserPlatform)) {
			let refusal: unknown;
			try {
				computeExecutablePath({ buildId: "150.0.7871.24", cacheDir: os.tmpdir(), platform });
			} catch (error) {
				refusal = error;
			}
			const noBuild = platform === BrowserPlatform.LINUX_ARM;
			expect({
				platform,
				build: hasChromeForTestingBuild(platform),
				refused: refusal !== undefined,
				recognized: isNoChromeForTestingBuildError(refusal),
			}).toEqual({ platform, build: !noBuild, refused: noBuild, recognized: noBuild });
		}
	});

	test("reports a Chromium that could not be downloaded as a setup failure", async () => {
		// What ensureChromiumExecutable throws when no system Chrome exists and the managed download is refused.
		spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(
			new Error(
				"Failed to install Chromium for puppeteer: Unable to connect. Is the computer able to access the url?. " +
					"Set PUPPETEER_EXECUTABLE_PATH to use an existing Chrome/Chromium binary, or install one manually.",
			),
		);
		await expect(probeChromium(BrowserPlatform.LINUX)).rejects.toThrow(
			/Chromium setup failed.*Failed to install Chromium for puppeteer.*stage:test-downloads/s,
		);
	});

	test("skips on a host with no system Chromium and no Chrome for Testing build", async () => {
		// browsers.ts's real refusal for linux/arm64, where the resolver goes once no system Chromium is found.
		spyOn(launch, "ensureChromiumExecutable").mockImplementation(managedChromiumFor(BrowserPlatform.LINUX_ARM));
		await expect(launch.ensureChromiumExecutable()).rejects.toThrow("does not provide linux/arm64 builds");
		expect(await probeChromium(BrowserPlatform.LINUX_ARM)).toBe(false);
	});

	test("still fails by name when another error comes on a host with no build", async () => {
		spyOn(launch, "ensureChromiumExecutable").mockRejectedValue(new Error("EACCES: permission denied, mkdir '/x'"));
		await expect(probeChromium(BrowserPlatform.LINUX_ARM)).rejects.toThrow(/Chromium setup failed: EACCES/);
	});

	test("still fails by name when that refusal comes on a host that has a build", async () => {
		spyOn(launch, "ensureChromiumExecutable").mockImplementation(managedChromiumFor(BrowserPlatform.LINUX_ARM));
		await expect(probeChromium(BrowserPlatform.LINUX)).rejects.toThrow(/Chromium setup failed/);
	});

	test("reads an operating system with no browser platform as no Chromium", async () => {
		spyOn(launch, "ensureChromiumExecutable").mockResolvedValue(undefined);
		expect(await probeChromium(undefined)).toBe(false);
	});
});
