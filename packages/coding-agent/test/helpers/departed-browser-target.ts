import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gracefulKillTreeOnce } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import {
	browserConnection,
	ensureChromiumExecutable,
	loadPuppeteer,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Browser, Target } from "puppeteer-core";
import { chromiumDevToolsListening, TEST_CHROMIUM_ARGS } from "../tools/chromium-probe";

/** Chromium's id of a puppeteer target (`Target` keeps it internal). */
export function targetIdOf(target: Target): string {
	const id: unknown = Reflect.get(target, "_targetId");
	if (typeof id !== "string") throw new Error("puppeteer target has no id");
	return id;
}

async function ownBrowserTargetId(browser: Browser): Promise<string> {
	return (await browserConnection(browser).send("Target.getTargetInfo")).targetInfo.targetId;
}

/**
 * A headless Chromium and a puppeteer connection to it whose `Browser#target()` names a DevTools client that has
 * left, as a tab worker's connection does once another tab's worker, connected before it, has gone. Chromium gives
 * each client a browser target of its own; a connection lists those of the clients connected when it connected,
 * sorted by id, and puppeteer never drops one, so the first listed can be a departed client's. No other client
 * connects to this Chromium. `close()` disconnects every connection and ends the browser.
 */
export async function chromiumWithDepartedClient(): Promise<{ browser: Browser; close(): Promise<void> }> {
	const exe = await ensureChromiumExecutable();
	if (!exe) throw new Error("Expected a Chromium executable");
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "omp-departed-client-"));
	const child = Bun.spawn(
		[
			exe,
			...TEST_CHROMIUM_ARGS,
			"--headless=new",
			"--no-first-run",
			"--use-mock-keychain",
			`--user-data-dir=${profile}`,
			"--remote-debugging-port=0",
			"about:blank",
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	const clients: Browser[] = [];
	const close = async () => {
		for (const client of clients) await client.disconnect().catch(() => undefined);
		await gracefulKillTreeOnce(child.pid);
		await child.exited;
		await fs.rm(profile, { recursive: true, force: true });
	};
	try {
		const endpoint = await chromiumDevToolsListening(child);
		const puppeteer = await loadPuppeteer();
		// Connect until the newest connection lists another client's browser target first: each new one is the
		// lowest id of all with a chance of one in their number, so a few connections suffice.
		let browser: Browser | undefined;
		let departing: Browser | undefined;
		for (let tries = 0; !browser; tries++) {
			if (tries === 20) throw new Error("every new connection listed its own browser target first in 20 tries");
			const client = await puppeteer.connect({ browserWSEndpoint: endpoint });
			clients.push(client);
			const firstId = targetIdOf(client.target());
			if (firstId === (await ownBrowserTargetId(client))) continue;
			for (const other of clients) if ((await ownBrowserTargetId(other)) === firstId) departing = other;
			if (!departing) throw new Error(`no client of this test owns the browser target ${firstId}`);
			browser = client;
		}
		const departedId = await ownBrowserTargetId(departing!);
		await departing!.disconnect();
		// Chromium ends a client's browser target once its connection has closed, and tells no other client: wait
		// until the target is gone.
		const root = browserConnection(browser);
		while (
			await root.send("Target.getTargetInfo", { targetId: departedId }).then(
				() => true,
				() => false,
			)
		)
			await Bun.sleep(20);
		return { browser, close };
	} catch (error) {
		await close();
		throw error;
	}
}
