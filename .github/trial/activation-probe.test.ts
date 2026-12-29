import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { chromiumAvailable } from "./chromium-probe";
import { holdHeadlessBrowserForFile } from "./held-browser";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
let tempDir = "";

function valueFrom<T>(result: { details?: unknown }): T {
	const details = result.details;
	if (!details || typeof details !== "object") throw new Error("Browser result did not include details");
	return ("value" in details ? details.value : undefined) as T;
}

function makeSession(): ToolSession {
	return {
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

interface OpenTab {
	/** Runs page code in the tab and returns its value. */
	run<T = unknown>(code: string, timeout?: number): Promise<T>;
	/** Invokes the browser prelude on this tab. */
	invoke(parameters: Record<string, unknown>): Promise<{ details?: unknown }>;
}

/** Opens `page` (HTML, or `{ url }`) in a fresh managed tab for `body`, closing the tab after. */
async function withTab<T>(page: string | { url: string }, body: (tab: OpenTab) => Promise<T>): Promise<T> {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	const context = { session, toolCallId: `browser-${crypto.randomUUID()}` };
	const name = `tab-${crypto.randomUUID()}`;
	const invoke = (parameters: Record<string, unknown>) => prelude.invoke({ name, ...parameters }, context);
	const url = typeof page === "string" ? `data:text/html,${encodeURIComponent(page)}` : page.url;
	await invoke({ action: "open", url });
	try {
		return await body({
			invoke,
			run: async (code, timeout = 20) => valueFrom(await invoke({ action: "run", code, timeout })),
		});
	} finally {
		await invoke({ action: "close", kill: true }).catch(() => undefined);
	}
}

const runInTab = <T = unknown>(page: string | { url: string }, code: string, timeout?: number) =>
	withTab(page, tab => tab.run<T>(code, timeout));


beforeAll(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-activation-"));
});
holdHeadlessBrowserForFile(CHROMIUM_AVAILABLE, () => tempDir);
afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	await fs.rm(tempDir, { recursive: true, force: true });
});

const html = `<!doctype html><input id="q" value="old"><script>
window.log = []; const t0 = performance.now();
const mark = what => log.push(what + ":" + navigator.userActivation.isActive + "@" + (performance.now() - t0).toFixed(1));
q.addEventListener("focus", () => mark("focus"));
q.addEventListener("beforeinput", () => mark("beforeinput"));
q.addEventListener("input", () => { mark("input"); const w = window.open(); mark(w ? "opened" : "refused"); w?.close(); mark("closed"); });
q.addEventListener("keydown", () => mark("keydown"));
q.addEventListener("keyup", () => mark("keyup"));
</script>`;

test("probe", async () => {
	const n = Number(process.env.PROBE_N ?? "60");
	const seen = new Map<string, number>();
	for (let i = 0; i < n; i++) {
		const log = await runInTab<string[]>(html, `await tab.fill("#q", "to base64"); return await tab.evaluate(() => window.log);`, 25);
		const shape = log.map(line => line.split("@")[0]).join(" ");
		seen.set(shape, (seen.get(shape) ?? 0) + 1);
		if (i === 0 || /keyup:true/.test(shape)) console.log(`PROBE ${i} ${log.join(" ")}`);
	}
	for (const [shape, count] of seen) console.log(`PROBE-SHAPE ${count} ${shape}`);
	expect(CHROMIUM_AVAILABLE).toBe(true);
}, 600_000);
