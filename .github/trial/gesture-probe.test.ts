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
window.log = [];
const mark = what => log.push({ what, active: navigator.userActivation.isActive, at: performance.timeOrigin + performance.now() });
q.addEventListener("input", () => { mark("input"); const w = window.open(); mark("opened"); w?.close(); });
q.addEventListener("keyup", () => mark("keyup"));
</script>`;
// Every call Puppeteer sends with a user gesture, with its start, its end and the page function it runs.
const code = `const client = page.mainFrame().client;
const now = () => performance.timeOrigin + performance.now();
const sent = [];
const send = client.send;
client.send = function (method, params, ...rest) {
	const call = { method, gesture: params?.userGesture === true, start: now(), end: 0, fn: String(params?.functionDeclaration ?? params?.expression ?? "").replace(/\\s+/g, " ").slice(0, 90) };
	sent.push(call);
	const result = send.call(this, method, params, ...rest);
	void result.then(() => { call.end = now(); }, () => { call.end = now(); });
	return result;
};
try { await tab.fill("#q", "to base64"); } finally { delete client.send; }
return { log: await tab.evaluate(() => window.log), sent };`;
interface Mark { what: string; active: boolean; at: number }
interface Call { method: string; gesture: boolean; start: number; end: number; fn: string }

test("which call with a gesture falls into the page's window.open()", async () => {
	const n = Number(process.env.PROBE_N ?? "60");
	const table = new Map<string, number>();
	for (let i = 0; i < n; i++) {
		const { log, sent } = await runInTab<{ log: Mark[]; sent: Call[] }>(html, code, 25);
		const at = (what: string) => log.find(mark => mark.what === what)!;
		const input = at("input").at;
		const opened = at("opened").at;
		const active = at("keyup").active;
		// Sent before the popup was there, answered after the page's handler ran.
		const across = sent.filter(call => call.gesture && call.start < opened && call.end > opened);
		const key = `active-at-keyup=${active} gesture-call-across-window.open=${across.length > 0}`;
		table.set(key, (table.get(key) ?? 0) + 1);
		if (i < 2 || active) {
			console.log(`PROBE ${i} ${key} input@0 opened@${(opened - input).toFixed(1)} keyup@${(at("keyup").at - input).toFixed(1)}`);
			for (const call of sent) {
				if (call.end < input - 12) continue;
				console.log(`PROBE    ${call.gesture ? "GESTURE" : "quiet  "} ${(call.start - input).toFixed(1)}..${(call.end - input).toFixed(1)} ${call.method} ${call.fn}`);
			}
		}
	}
	for (const [key, count] of table) console.log(`PROBE-TABLE ${count} ${key}`);
	expect(CHROMIUM_AVAILABLE).toBe(true);
}, 900_000);
