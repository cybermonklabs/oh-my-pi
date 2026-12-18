/**
 * Run by test-preload-isolation.test.ts as `bun test` in each test root. It writes a file
 * through each directory omp and mnemopi resolve for their state, and prints, as one line, the
 * home, the test-runtime marker and the omp config root this process runs with, what the agent
 * directory held when the test started, where each state directory resolved, and where the
 * version-fixed downloads resolve.
 *
 * It writes only inside `PI_TEST_ISOLATION_DIR`, the case's own temporary directory: a directory
 * that resolves anywhere else, through links included, is reported as refused and written
 * nothing. Without that name it writes nowhere. With `PI_TEST_ISOLATION_HOLD=1` it waits after
 * its report until it is killed.
 */
import { it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dataDir } from "@oh-my-pi/pi-mnemopi/config";
import { blobRoot } from "@oh-my-pi/pi-mnemopi/core/content-sanitizer";
import {
	getAgentDir,
	getFastembedCacheDir,
	getFastembedRuntimeDir,
	getLogsDir,
	getPluginsDir,
	getPuppeteerDir,
	getSessionsDir,
	getTinyModelsCacheDir,
} from "@oh-my-pi/pi-utils/dirs";

const allowedRoot = process.env.PI_TEST_ISOLATION_DIR ? fs.realpathSync(process.env.PI_TEST_ISOLATION_DIR) : undefined;

/** How many links {@link resolveDestination} follows before it gives up on a path. */
const MAX_LINK_HOPS = 40;

/** What separates a path's components: `/`, and on Windows `\` too. */
const SEPARATOR = process.platform === "win32" ? /[\\/]+/ : /\/+/;

/**
 * Where a write to `target` lands, found the way the kernel walks a path: one component at a time
 * from the root, each link replaced by its target before the next component (a `..` included)
 * applies, a relative target read from the directory the link is in. A component that does not
 * exist yet is where the write makes it. `target` is walked as written: a `..` in it is applied
 * only once the walk reaches it, after the links in front of it. Undefined when the links do not end.
 */
function resolveDestination(target: string): string | undefined {
	// Not path.resolve, which would apply each `..` before the walk follows the links in front of it.
	const absolute = path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`;
	let resolved = path.parse(absolute).root;
	const pending = absolute.slice(resolved.length).split(SEPARATOR);
	let hops = 0;
	while (pending.length > 0) {
		const name = pending.shift()!;
		if (name === "" || name === ".") continue;
		// Every component so far is real, so the parent is the real one.
		if (name === "..") {
			resolved = path.dirname(resolved);
			continue;
		}
		const next = path.join(resolved, name);
		let link: string;
		try {
			link = fs.readlinkSync(next);
		} catch {
			// Not a link: a directory or a file, or a name the write makes.
			resolved = next;
			continue;
		}
		if (++hops > MAX_LINK_HOPS) return undefined;
		const linkRoot = path.parse(link).root;
		if (linkRoot !== "") resolved = linkRoot;
		pending.unshift(...link.slice(linkRoot.length).split(SEPARATOR));
	}
	return resolved;
}

/** Where a write to `target` lands, when that is inside the case's own temporary directory. */
function allowedDestination(target: string): string | undefined {
	const destination = resolveDestination(target);
	if (allowedRoot === undefined || destination === undefined) return undefined;
	const relative = path.relative(allowedRoot, destination);
	return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)) ? destination : undefined;
}

const hold = process.env.PI_TEST_ISOLATION_HOLD === "1";

it("reports where this process keeps its state", async () => {
	const agentDir = getAgentDir();
	const agentEntriesAtStart = fs.existsSync(agentDir) ? fs.readdirSync(agentDir).sort() : null;
	const probed: Record<string, string> = {
		agent: agentDir,
		sessions: getSessionsDir(),
		plugins: getPluginsDir(),
		mnemopiData: dataDir(),
		mnemopiBlobs: blobRoot(),
	};
	const written: Record<string, string> = {};
	const refused: Record<string, string> = {};
	for (const [name, dir] of Object.entries(probed)) {
		// Joined as text, not with path.join, which would apply a `..` in `dir` before the walk.
		const probe = `${dir}${path.sep}test-preload-isolation-probe`;
		const destination = allowedDestination(probe);
		if (destination === undefined) {
			refused[name] = dir;
			continue;
		}
		// The walked path, not `dir`: its links are already followed, so the write lands where it was judged.
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		fs.writeFileSync(destination, "written by a test\n");
		written[name] = dir;
	}
	const report = {
		home: os.homedir(),
		marker: process.env.PI_TEST_RUNTIME ?? null,
		configRoot: process.env.OMP_CONFIG_ROOT ?? null,
		agentEntriesAtStart,
		written,
		refused,
		// Shared by every test process of this account, so the probe writes nothing there.
		logs: getLogsDir(),
		downloads: {
			puppeteer: getPuppeteerDir(),
			fastembed: getFastembedCacheDir(),
			fastembedRuntime: getFastembedRuntimeDir(),
			tinyModels: getTinyModelsCacheDir(),
		},
	};
	console.log(`ISOLATION ${JSON.stringify(report)}`);
	if (hold) await new Promise(() => {});
}, 120_000);
