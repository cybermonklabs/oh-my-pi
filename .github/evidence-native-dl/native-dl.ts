// native-dl.ts webkit|tern FOLDER: omp's own browser tool opens one tab per case, each with a `downloads` folder below
// FOLDER, and the page's link downloads /report.txt there. Prints one EVIDENCE line per case: what omp answered, and
// every entry of the folder before and after. The page's bytes name the request, so each file tells which one made it.
import { writeSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

const [kind, root] = process.argv.slice(2) as ["webkit" | "tern", string];
const CALL_LIMIT_MS = 90_000;
const USERS = "the user's own\n";
/** omp takes over `console.log` in a process whose tab has run code. */
const say = (line: string) => writeSync(1, `${line}\n`);

let served = 0;
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: request =>
		new URL(request.url).pathname === "/report.txt"
			? new Response(`the page's report, request ${++served}\n`, {
					headers: {
						"content-type": "application/octet-stream",
						"content-disposition": 'attachment; filename="report.txt"',
					},
				})
			: new Response('<title>page</title><a id="download" href="/report.txt">report</a>', {
					headers: { "content-type": "text/html" },
				}),
});

const session = {
	cwd: process.cwd(),
	hasUI: false,
	getSessionFile: () => null,
	getSessionSpawns: () => "*",
	settings: Settings.isolated({
		"browser.enabled": true,
		"browser.headless": true,
		"browser.webkit": kind === "webkit",
		"browser.tern": kind === "tern",
		"browser.cmux": false,
		"tools.maxTimeout": 0,
	}),
} as ToolSession;
const prelude = createBrowserPrelude(session);

/** One call of omp's browser tool: its answer, or its error as text. */
async function call(parameters: Record<string, unknown>): Promise<unknown> {
	const signal = AbortSignal.timeout(CALL_LIMIT_MS);
	try {
		const result = await prelude.invoke(parameters, { session, toolCallId: crypto.randomUUID(), signal });
		const value = result.details && Reflect.get(result.details, "value");
		return value ?? result.content.map(part => (part.type === "text" ? part.text : part.type)).join(" ");
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

/** Each entry of `folder`: a link's target, or a file's size, checksum and first bytes. */
async function list(folder: string): Promise<Record<string, string>> {
	const entries: Record<string, string> = {};
	for (const name of (await fs.readdir(folder)).toSorted()) {
		const file = path.join(folder, name);
		if ((await fs.lstat(file)).isSymbolicLink()) {
			entries[name] = `link to ${await fs.readlink(file)}`;
			continue;
		}
		const bytes = await fs.readFile(file);
		const sum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16);
		entries[name] = `${bytes.length} bytes, sha256 ${sum}, ${JSON.stringify(bytes.subarray(0, 40).toString("latin1"))}`;
	}
	return entries;
}

const CLICK = `const pending = tab.waitForDownload({ timeout: 20000 });
await tab.evaluate(() => { document.querySelector("#download").click(); });
return await pending;`;

/** One case: its folder as `fill` leaves it, then `codes` in one tab, each with an EVIDENCE line of its own. */
async function run(name: string, fill: (folder: string) => Promise<unknown>, codes: Record<string, string>): Promise<void> {
	const folder = path.join(root, name);
	await fs.mkdir(folder, { recursive: true });
	await fill(folder);
	const users = await list(folder);
	const opened = await call({ action: "open", name, url: server.url.href, app: kind, downloads: folder });
	say(`${kind} ${name}: open answered ${JSON.stringify(opened).slice(0, 400)}`);
	for (const [step, code] of Object.entries(codes)) {
		const before = await list(folder);
		const servedBefore = served;
		const answer = await call({ action: "run", name, code });
		// A failed download is cleared away by the program's own process, after omp has heard of the failure.
		await Bun.sleep(1000);
		const after = await list(folder);
		const changed = Object.keys(users)
			.filter(file => after[file] !== users[file])
			.map(file => {
				const now = Object.keys(after).find(name => after[name] === users[file]);
				return now === undefined ? `LOST ${file}` : `MOVED ${file} to ${now}`;
			});
		say(
			`EVIDENCE ${JSON.stringify({
				kind,
				case: step,
				users: Object.keys(users).length === 0 ? "none there" : changed.join(", ") || "INTACT",
				new: Object.keys(after).filter(file => before[file] === undefined),
				requests: served - servedBefore,
				answer,
				before,
				after,
			}).replaceAll(root, "ROOT")}`,
		);
	}
	await call({ action: "close", name });
}

const report = (folder: string) => Bun.write(path.join(folder, "report.txt"), USERS);
await run("control", async () => {}, { "control, empty folder": CLICK });
await run("taken", report, {
	"1, report.txt is there": CLICK,
	"2, the same link again": CLICK,
	"1 and 2, tab.downloads()": "return await tab.downloads();",
});
await run("fetch", report, { "3, tab.fetchFile without a name": 'return await tab.fetchFile("/report.txt");' });
// Neither is in the brief. Both follow from the sources: a link to nothing counts as a free name, and the engine
// writes to NAME.wkdownload before it moves the file.
await run("link", folder => fs.symlink("not-there.txt", path.join(folder, "report.txt")), {
	"4, report.txt is a link to nothing": CLICK,
});
await run("unfinished", folder => Bun.write(path.join(folder, "report.txt.wkdownload"), USERS), {
	"5, report.txt.wkdownload is there": CLICK,
});
say(`${kind}: all cases ran`);
process.exit(0);
