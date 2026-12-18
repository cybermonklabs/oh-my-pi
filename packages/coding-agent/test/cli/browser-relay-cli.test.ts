import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { runBrowserRelayCommand } from "@oh-my-pi/pi-coding-agent/cli/browser-relay-cli";
import { relayExtensionFiles } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { findFreeCdpPort, setProbeClockForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { relayExtensionNotice } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { type RelayServer, startRelayServer } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/server";
import { driveProbeClock, ManualProbeClock, RequestCounter } from "../tools/manual-probe-clock";

/**
 * Run an installed `background.js` as Chrome would, against the relay on `port`, with `manifest` as what
 * `chrome.runtime.getManifest()` returns. Returns a stop function that keeps the worker from dialing again.
 */
function runExtensionWorker(script: string, port: number, manifest: object): () => void {
	let stopped = false;
	const event = { addListener() {} };
	const chrome = {
		storage: {
			local: {
				get: (defaults: Record<string, unknown>) =>
					stopped ? Promise.withResolvers<never>().promise : Promise.resolve({ ...defaults, port }),
				set: () => Promise.resolve(),
			},
			session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
			onChanged: event,
		},
		tabs: {
			query: () => Promise.resolve([]),
			onCreated: event,
			onUpdated: event,
			onActivated: event,
			onRemoved: event,
		},
		tabGroups: { query: () => Promise.resolve([]) },
		debugger: { getTargets: () => Promise.resolve([]), onEvent: event, onDetach: event },
		downloads: { search: () => Promise.resolve([]), onCreated: event, onChanged: event },
		alarms: { create() {}, onAlarm: event },
		action: {
			setBadgeText: () => Promise.resolve(),
			setBadgeBackgroundColor: () => Promise.resolve(),
			onClicked: event,
		},
		runtime: {
			getManifest: () => manifest,
			openOptionsPage: () => Promise.resolve(),
			onInstalled: event,
			onStartup: event,
		},
	};
	new Function("chrome", "navigator", script)(chrome, { userAgent: "Mozilla/5.0 Chrome/154.0.0.0" });
	return () => {
		stopped = true;
	};
}

describe("omp browser-relay install", () => {
	let dir: TempDir;
	let relay: RelayServer | undefined;
	let stopWorker: (() => void) | undefined;

	beforeEach(async () => {
		dir = await TempDir.create("@omp-relay-install-");
		spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		stopWorker?.();
		relay?.stop();
		stopWorker = undefined;
		relay = undefined;
		mock.restore();
		await dir.remove();
	});

	it("stamps the installing omp's version into the extension manifest", async () => {
		await runBrowserRelayCommand({ action: "install", port: 0, dir: dir.path() });
		const manifest = await Bun.file(dir.join("manifest.json")).json();
		expect(manifest.version_name).toBe(VERSION);
		expect(manifest.manifest_version).toBe(3);
	});

	it("reports the omp that installed the running script when Chrome restarts onto a newer manifest", async () => {
		// After reinstalling, a Chrome restart re-reads manifest.json but keeps running the old service worker.
		const port = await findFreeCdpPort();
		const hello = Promise.withResolvers<void>();
		relay = startRelayServer({
			port,
			group: false,
			log: message => {
				if (message === "extension connected") hello.resolve();
			},
		});
		const runningScript = relayExtensionFiles("18.6.1")["background.js"]!;
		const manifestOnDisk = JSON.parse(relayExtensionFiles(VERSION)["manifest.json"]!);
		stopWorker = runExtensionWorker(runningScript, port, manifestOnDisk);
		await hello.promise;
		expect(await relayExtensionNotice(`http://127.0.0.1:${port}`)).toContain(
			`installed by omp 18.6.1; this is omp ${VERSION}`,
		);
	});
});

describe("omp browser-relay serve", () => {
	let fake: Bun.Server<undefined> | undefined;

	afterEach(() => {
		setProbeClockForTest(undefined);
		fake?.stop(true);
		fake = undefined;
		mock.restore();
	});

	it("reports a relay on the port as running when it answers every probe past the probe bound", async () => {
		const port = await findFreeCdpPort();
		// The answer window never runs out: only the late answer, read on a probe kept open past its 1.5 s bound,
		// can end the probe, however loaded the machine. A probe dropped at its bound fails the test.
		setProbeClockForTest(new ManualProbeClock());
		fake = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: async () => {
				// Real time on purpose: the answer comes past the 1.5 s bound at which the old probe gave up.
				await Bun.sleep(2_000);
				return new Response("waiting for the extension", { status: 503 });
			},
		});
		const logged: string[] = [];
		spyOn(console, "log").mockImplementation((message: string) => void logged.push(message));
		spyOn(console, "error").mockImplementation((message: string) => void logged.push(message));
		spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`exited with ${code}`);
		});
		await runBrowserRelayCommand({ action: "serve", port });
		expect(logged).toEqual([`omp browser relay already running on http://127.0.0.1:${port}; nothing to do.`]);
		// Past the 10 s answer window: a regression to "unanswered" fails on the mocked exit, not on a test timeout
		// that would restore the mock before the command's real exit ends the whole run.
	}, 30_000);

	it("exits 1 saying the port's holder did not answer, not that it is no relay, when nothing on it answers", async () => {
		const clock = new ManualProbeClock();
		const requests = new RequestCounter();
		setProbeClockForTest(clock);
		const port = await findFreeCdpPort();
		fake = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: () => {
				requests.hit();
				return new Promise<Response>(() => {});
			},
		});
		const logged: string[] = [];
		spyOn(console, "log").mockImplementation((message: string) => void logged.push(message));
		spyOn(console, "error").mockImplementation((message: string) => void logged.push(message));
		spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`exited with ${code}`);
		});
		const failure = await driveProbeClock(
			clock,
			requests,
			runBrowserRelayCommand({ action: "serve", port }).then(
				() => null,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			),
		);
		expect(failure).toBe("exited with 1");
		expect(logged).toEqual([
			`Port ${port} is in use, but nothing on it answered within 10s; if it is an omp browser relay, it is busy or stuck.`,
		]);
		expect(clock.now()).toBe(10_000);
	});
});
