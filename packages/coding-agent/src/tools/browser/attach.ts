import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { getBrowserProfilesDir, isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import type { Socket } from "bun";
import type { Browser, Page, Target } from "puppeteer-core";
import { throwIfAborted } from "../tool-errors";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { isPuppeteerTimeout } from "./launch";

const ATTACH_TARGET_SKIP_PATTERN =
	/request[\s_-]?handler|devtools|background[\s_-]?(?:page|host)|service[\s_-]?worker/i;

/**
 * Allocate an unused TCP port on 127.0.0.1 by binding to port 0 and reading
 * back the kernel-assigned port. There's a small race between close and the
 * subsequent bind in the launched app, but Chromium's listener will retry.
 */
export async function findFreeCdpPort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = net.createServer();
	server.unref();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const addr = server.address();
		if (addr && typeof addr === "object" && typeof addr.port === "number") {
			const port = addr.port;
			server.close(closeErr => (closeErr ? reject(closeErr) : resolve(port)));
		} else {
			server.close();
			reject(new Error("Failed to allocate ephemeral CDP port"));
		}
	});
	return promise;
}

/** Status line plus body of a {@link probeCdpResponse} answer. */
export interface CdpProbeResponse {
	status: number;
	body: string;
}

interface RawGetOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	/** Resolve after the body arrives (Content-Length or peer close) instead of on the status line. */
	readBody: boolean;
}

/**
 * Loopback HTTP/1.1 GET that never routes through a proxy. Resolves null when
 * the endpoint is unreachable, aborted, malformed, or slow past `timeoutMs`.
 *
 * Chrome's DevTools endpoint listens on loopback and speaks plain HTTP/1.1.
 * Both `fetch` and Bun's `node:http` honor `HTTP_PROXY`/`HTTPS_PROXY` and
 * forward even `127.0.0.1` requests to the proxy unless `NO_PROXY` covers them,
 * so a local proxy that 502s internal addresses makes a healthy daemon look
 * dead and the CDP readiness checks tear it down (issue #8567). Talking to the
 * socket over raw TCP sidesteps proxy env entirely.
 */
async function rawHttpGet(url: string, opts: RawGetOptions): Promise<CdpProbeResponse | null> {
	let target: URL;
	try {
		target = new URL(url);
	} catch {
		return null;
	}
	if (opts.signal?.aborted) return null;
	const port = target.port ? Number(target.port) : 80;
	const requestPath = `${target.pathname}${target.search}` || "/";
	const { promise, resolve } = Promise.withResolvers<CdpProbeResponse | null>();
	let socket: Socket<undefined> | undefined;
	let settled = false;
	const finish = (response: CdpProbeResponse | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		try {
			socket?.end();
		} catch {
			// socket already torn down
		}
		resolve(response);
	};
	const onAbort = () => finish(null);
	const timer = setTimeout(() => finish(null), opts.timeoutMs);
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	let buffered = "";
	let status: number | null = null;
	// Offset of the header/body separator once the header block is complete.
	let headerEnd = -1;
	let contentLength: number | null = null;
	const bodySoFar = () => buffered.slice(headerEnd + 4);
	try {
		socket = await Bun.connect({
			hostname: target.hostname,
			port,
			socket: {
				open(s) {
					s.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${target.hostname}:${port}\r\nConnection: close\r\n\r\n`);
				},
				data(_s, chunk) {
					buffered += chunk.toString("latin1");
					if (status === null) {
						const match = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(buffered);
						if (!match) return;
						status = Number(match[1]);
						if (!opts.readBody) {
							finish({ status, body: "" });
							return;
						}
					}
					if (headerEnd === -1) {
						headerEnd = buffered.indexOf("\r\n\r\n");
						if (headerEnd === -1) return;
						const lengthHeader = /\r\ncontent-length:\s*(\d+)/i.exec(buffered.slice(0, headerEnd));
						contentLength = lengthHeader ? Number(lengthHeader[1]) : null;
					}
					if (contentLength !== null && bodySoFar().length >= contentLength) {
						finish({ status, body: bodySoFar().slice(0, contentLength) });
					}
				},
				error() {
					finish(null);
				},
				close() {
					// Without Content-Length the peer's close delimits the body.
					finish(status !== null && headerEnd !== -1 ? { status, body: bodySoFar() } : null);
				},
			},
		});
	} catch {
		finish(null);
	}
	return promise;
}

/**
 * Proxy-proof loopback probe resolving to the response status code, or null
 * when the endpoint is unreachable, aborted, malformed, or slow past `timeoutMs`.
 */
export async function probeCdpStatus(
	url: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<number | null> {
	const response = await rawHttpGet(url, { ...opts, readBody: false });
	return response?.status ?? null;
}

/**
 * Proxy-proof loopback probe that also reads the response body (for endpoints
 * whose non-2xx answer carries state, like the relay's 503). Null on the same
 * conditions as {@link probeCdpStatus}.
 */
export function probeCdpResponse(
	url: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<CdpProbeResponse | null> {
	return rawHttpGet(url, { ...opts, readBody: true });
}

/** Poll `${cdpUrl}/json/version` until it responds with 200, with abort + timeout support. */
export async function waitForCdp(cdpUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const probeUrl = `${cdpUrl.replace(/\/+$/, "")}/json/version`;
	let lastStatus: number | null = null;
	while (Date.now() < deadline) {
		throwIfAborted(signal);
		const status = await probeCdpStatus(probeUrl, { timeoutMs: 2000, signal });
		if (status !== null && status >= 200 && status < 300) return;
		lastStatus = status;
		await Bun.sleep(150);
	}
	throwIfAborted(signal);
	throw new ToolError(
		`Timed out waiting for CDP endpoint ${cdpUrl}${lastStatus !== null ? `: HTTP ${lastStatus}` : ""}`,
	);
}

/**
 * Pull a `--remote-debugging-port=<n>` value out of an argv array (Chromium
 * accepts both `--flag=value` and `--flag value`). Returns null if absent or
 * malformed.
 */
function findCdpPortInArgs(args: string[]): number | null {
	for (const arg of args) {
		const m = /^--remote-debugging-port=(\d+)$/.exec(arg);
		if (m) {
			const port = Number.parseInt(m[1]!, 10);
			if (Number.isFinite(port) && port > 0) return port;
		}
	}
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] === "--remote-debugging-port") {
			const port = Number.parseInt(args[i + 1]!, 10);
			if (Number.isFinite(port) && port > 0) return port;
		}
	}
	return null;
}

export function findUserDataDirInArgs(args: string[] | undefined): string | null {
	if (!args) return null;
	let result: string | null = null;
	const inlinePrefix = "--user-data-dir=";
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg.startsWith(inlinePrefix)) {
			result = arg.length > inlinePrefix.length ? arg.slice(inlinePrefix.length) : null;
			continue;
		}
		if (arg !== "--user-data-dir") continue;
		const value = args[index + 1];
		result = value !== undefined && value.length > 0 && !value.startsWith("--") ? value : null;
		if (result !== null) index++;
	}
	return result;
}

/**
 * Executable basenames of Chromium-family browsers (release channels and
 * vendor suffixes included), as opposed to Electron apps that also speak CDP.
 * Matched against the basename without `.exe`.
 */
const CHROMIUM_BROWSER_BASENAME =
	/^(?:google[ -]chrome|chrome|chromium|microsoft[ -]edge|msedge|brave|vivaldi|opera|thorium|ungoogled[ -]chromium)(?:[ -](?:beta|dev|canary|unstable|stable|nightly|snapshot|browser|gx|for[ -]testing))*$/i;
const CHROMIUM_FLATPAK_IDS: Record<string, true> = {
	"com.google.Chrome": true,
	"org.chromium.Chromium": true,
	"io.github.ungoogled_software.ungoogled_chromium": true,
};
/** Whether an app executable is a Chromium browser rather than an Electron application. */
export function isChromiumBrowserExecutable(exe: string): boolean {
	const base = path.basename(exe).replace(/\.exe$/i, "");
	return CHROMIUM_BROWSER_BASENAME.test(base) || Object.hasOwn(CHROMIUM_FLATPAK_IDS, base);
}

/**
 * Launch argv for a spawned executable. Chrome 136+ silently ignores
 * `--remote-debugging-port` when the default user-data-dir is in use: the
 * browser opens as usual, nothing listens, and attach waits out its timeout.
 * Chromium-family browsers therefore get a stable omp-owned profile under
 * `~/.omp/browser-profiles/<exe slug>` unless the caller already picked one.
 * That profile is also what lets a second instance start beside the user's
 * running default-profile browser instead of handing off to it. Electron apps
 * are left untouched: `--user-data-dir` would relocate their app data.
 *
 * An omp-owned profile also bypasses the OS keystore (`--use-mock-keychain`,
 * `--password-store=basic`, the same pair puppeteer's launcher sets): Chromium
 * otherwise derives its cookie-encryption key from the login keychain and
 * macOS blocks on a "wants to use your confidential information" dialog for
 * every fresh binary. A caller-supplied profile keeps the real keystore; its
 * existing cookies are encrypted with that key and a mock one would corrupt them.
 */
export function resolveSpawnArgs(exe: string, appArgs: string[] | undefined, cwd = process.cwd()): string[] {
	const args = appArgs ?? [];
	if (!isChromiumBrowserExecutable(exe)) return args;
	const requestedProfile = findUserDataDirInArgs(args);
	if (requestedProfile !== null) {
		// Chromium accepts switch values as --name=value, not a separate argv
		// item. Canonicalize both spellings so reuse and process launch agree.
		const launchArgs: string[] = [];
		for (let index = 0; index < args.length; index++) {
			const arg = args[index]!;
			if (arg === "--user-data-dir") {
				if (args[index + 1] && !args[index + 1]!.startsWith("--")) index++;
			} else if (!arg.startsWith("--user-data-dir=")) {
				launchArgs.push(arg);
			}
		}
		launchArgs.push(`--user-data-dir=${path.resolve(cwd, requestedProfile)}`);
		return launchArgs;
	}
	const slug = path
		.basename(exe)
		.replace(/\.exe$/i, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-");
	const hash = Bun.hash.wyhash(exe).toString(16).padStart(16, "0");
	const launchArgs = [...args];
	// A fresh profile otherwise opens the welcome tour and default-browser
	// prompt as extra page targets, which attach may adopt instead of ours.
	for (const flag of ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"]) {
		if (!args.includes(flag)) launchArgs.push(flag);
	}
	if (!args.some(arg => arg.startsWith("--password-store"))) launchArgs.push("--password-store=basic");
	launchArgs.push(`--user-data-dir=${path.join(getBrowserProfilesDir(), `${slug}-${hash}`)}`);
	return launchArgs;
}

function normalizeUserDataDir(userDataDir: string): string {
	const normalized = path.resolve(userDataDir);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** One-shot probe: returns true when `/json/version` answers 200 within the timeout. */
async function probeCdpAt(port: number, signal?: AbortSignal): Promise<boolean> {
	const status = await probeCdpStatus(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 1500, signal });
	return status !== null && status >= 200 && status < 300;
}

/**
 * Resolve a distro wrapper script to its exec target (e.g.
 * /opt/google/chrome/google-chrome is bash ending in
 * `exec -a "$0" "$HERE/chrome" "$@"` with $HERE = dirname of the wrapper).
 * Scans line-by-line for the final `exec ... $HERE/...` command so helper
 * invocations are never mistaken for the application. Returns null for
 * binaries and wrappers without an exec command. Size-guarded so real
 * binaries are never read into memory.
 */
async function resolveWrapperTarget(wrapperPath: string): Promise<string | null> {
	if (process.platform !== "linux") return null;
	const stat = await fs.stat(wrapperPath).catch(() => null);
	if (!stat || !stat.isFile() || stat.size > 65_536) return null;
	const content = await Bun.file(wrapperPath)
		.text()
		.catch(() => null);
	if (!content || content.charCodeAt(0) === 0x7f) return null;
	let target: string | null = null;
	const execRegex = /^\s*exec\s+(?:-a\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?["']?\$(?:HERE|\{HERE\})\/([^\s"'`;}]+)/;
	for (const line of content.split("\n")) {
		const match = execRegex.exec(line);
		if (match?.[1]) target = match[1];
	}
	if (!target) return null;
	const joined = path.join(path.dirname(wrapperPath), target);
	return fs.realpath(joined).catch(() => joined);
}

/**
 * Normalize candidate argv for kernels that serve /proc/<pid>/cmdline
 * space-joined instead of NUL-separated. A glued first word (the whole
 * command line in argv[0]) would otherwise hide --user-data-dir and
 * --remote-debugging-port from the matchers below.
 */
function normalizeCandidateArgs(args: string[]): string[] {
	if (args.length !== 1 || !args[0]!.includes(" --")) return args;
	const word = args[0]!;
	const split = word.trim().split(/\s+/);
	if (split.length <= 1) return args;

	// Invariant: ungluing is only safe when splitting preserves exact argument
	// boundaries without corrupting switch values (e.g. splitting a profile path
	// containing spaces into multiple argv elements, which risks cross-profile reuse).
	// Every --user-data-dir flag must re-parse to the identical value.
	const flagRegex = /(?:^|\s)--user-data-dir(?:=(.*?)|(?:\s+(.*?))?)(?=\s--|$)/g;
	const rawMatches = [...word.trim().replace(/\s+/g, " ").matchAll(flagRegex)];
	if (rawMatches.length > 0) {
		let matchIndex = 0;
		for (let i = 0; i < split.length; i++) {
			const arg = split[i]!;
			if (arg.startsWith("--user-data-dir=")) {
				const expected = rawMatches[matchIndex]?.[1] ?? rawMatches[matchIndex]?.[2] ?? "";
				const actual = findUserDataDirInArgs(split.slice(i, i + 1));
				if (actual !== expected) return args;
				matchIndex++;
			} else if (arg === "--user-data-dir") {
				const expected = rawMatches[matchIndex]?.[1] ?? rawMatches[matchIndex]?.[2] ?? "";
				const actual = findUserDataDirInArgs(split.slice(i, i + 2));
				if (actual !== expected) return args;
				matchIndex++;
				i++;
			}
		}
		if (matchIndex !== rawMatches.length) return args;
	}

	return split;
}

/** Whether process `pid` runs as `uid`, real and effective, by `/proc/<pid>/status` (Linux). */
async function runsAsUid(pid: number, uid: number): Promise<boolean> {
	const status = await fs.readFile(`/proc/${pid}/status`, "utf8").catch(() => null);
	const ids = status ? /^Uid:\s+(\d+)\s+(\d+)/m.exec(status) : null;
	return ids !== null && Number(ids[1]) === uid && Number(ids[2]) === uid;
}

/** The processes among `candidates` that run as `uid` ({@link runsAsUid}). */
async function ownedBy(candidates: Process[], uid: number): Promise<Process[]> {
	const owned = await Promise.all(candidates.map(candidate => runsAsUid(candidate.pid, uid)));
	return candidates.filter((_, index) => owned[index]);
}

/**
 * The live Chromium-family browser holding a profile, whatever executable it
 * runs: a compiled launcher (Arch's /usr/bin/chromium) execs a binary whose
 * path neither realpath nor {@link resolveWrapperTarget} can derive. POSIX
 * Chromium links `<profile>/SingletonLock` to `<hostname>-<pid>`; the owner must
 * still name the profile in its argv, so a stale lock whose pid was recycled is ignored.
 *
 * Only a browser of this user is adopted: the lock must be a symlink this user
 * owns, the owner process must run as this user (real and effective uid), and
 * its executable is the one `/proc/<pid>/exe` names, not its argv[0]. Without
 * these checks another user's browser, on a profile in a shared directory, gives
 * this user (or root) its CDP port. Linux only, since all three come from
 * `/proc` and `lstat`; elsewhere no profile lock is adopted.
 */
async function findProfileLockOwner(
	normalizedUserDataDir: string,
): Promise<{ owner: Process; executable: string } | null> {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || uid === undefined) return null;
	const lockPath = path.join(normalizedUserDataDir, "SingletonLock");
	const lockStat = await fs.lstat(lockPath).catch(() => null);
	if (!lockStat?.isSymbolicLink() || lockStat.uid !== uid) return null;
	const lock = await fs.readlink(lockPath).catch(() => null);
	const match = lock ? /^(.+)-(\d+)$/.exec(lock) : null;
	if (!match || match[1] !== os.hostname()) return null;
	const pid = Number(match[2]);
	const owner = Process.fromPid(pid);
	if (!owner || owner.status() !== ProcessStatus.Running) return null;
	if (!(await runsAsUid(pid, uid))) return null;
	const executable = await fs.readlink(`/proc/${pid}/exe`).catch(() => null);
	if (!executable || !isChromiumBrowserExecutable(executable)) return null;
	let args: string[];
	try {
		args = normalizeCandidateArgs(owner.args());
	} catch {
		return null;
	}
	const profile = findUserDataDirInArgs(args);
	return profile !== null && path.isAbsolute(profile) && normalizeUserDataDir(profile) === normalizedUserDataDir
		? { owner, executable }
		: null;
}

/**
 * Return a reusable CDP endpoint for `exe`, or null when no instance is
 * running. Refuse to replace an occupied instance unless the caller can
 * launch an isolated profile.
 */
export async function findReusableCdp(
	exe: string,
	options: { signal?: AbortSignal; appArgs?: string[] } = {},
): Promise<{ cdpUrl: string; pid: number } | null> {
	const requestedUserDataDir = findUserDataDirInArgs(options.appArgs);
	const normalizedRequestedUserDataDir =
		requestedUserDataDir !== null && path.isAbsolute(requestedUserDataDir)
			? normalizeUserDataDir(requestedUserDataDir)
			: null;
	// Process paths use the executable real path, not its launcher symlink. A distro
	// wrapper script defeats realpath, so resolve through the wrapper exec target
	// for Chromium-family browsers on Linux.
	const executablePath = await fs.realpath(exe).catch(() => exe);
	const isChromium = isChromiumBrowserExecutable(exe);
	const wrapperTarget = process.platform === "linux" && isChromium ? await resolveWrapperTarget(executablePath) : null;
	const running = Process.fromPath(wrapperTarget ?? executablePath).filter(
		candidate => candidate.status() === ProcessStatus.Running,
	);
	// Only this user's browsers are probed or adopted. Root with CAP_SYS_PTRACE resolves every user's
	// /proc/<pid>/exe, so the lookup by path also finds browsers that other users run.
	const uid = process.getuid?.();
	const candidates = process.platform === "linux" && uid !== undefined ? await ownedBy(running, uid) : running;
	if (isChromium && normalizedRequestedUserDataDir !== null) {
		const holder = await findProfileLockOwner(normalizedRequestedUserDataDir);
		if (holder && !candidates.some(candidate => candidate.pid === holder.owner.pid)) {
			// Adopt only the requested browser under another path; a different browser
			// on this profile is not what the caller asked for.
			const [holderName, ...names] = [holder.executable, exe, executablePath, wrapperTarget ?? exe].map(file =>
				path.basename(file).replace(/\.exe$/i, ""),
			);
			if (!names.includes(holderName!)) {
				throw new ToolError(
					`Cannot launch ${path.basename(exe)} because its profile ${requestedUserDataDir} is held by another browser, ${holder.executable} (pid ${holder.owner.pid}). Close that browser, choose another --user-data-dir, or pass its CDP endpoint URL as app.`,
				);
			}
			candidates.push(holder.owner);
		}
	}
	const candidateArgs: string[][] = [];
	let hasUnreadableCandidate = false;
	for (const process of candidates) {
		let args: string[];
		try {
			args = normalizeCandidateArgs(process.args());
		} catch {
			hasUnreadableCandidate = true;
			continue;
		}
		candidateArgs.push(args);
		const candidateProfile = findUserDataDirInArgs(args);
		if (
			requestedUserDataDir !== null &&
			(normalizedRequestedUserDataDir === null ||
				candidateProfile === null ||
				!path.isAbsolute(candidateProfile) ||
				normalizeUserDataDir(candidateProfile) !== normalizedRequestedUserDataDir)
		) {
			continue;
		}
		const port = findCdpPortInArgs(args);
		if (port === null) continue;
		if (await probeCdpAt(port, options.signal)) {
			return { cdpUrl: `http://127.0.0.1:${port}`, pid: process.pid };
		}
	}
	const canLaunchIsolatedProfile =
		normalizedRequestedUserDataDir !== null &&
		!hasUnreadableCandidate &&
		candidateArgs.every(args => {
			const existingUserDataDir = findUserDataDirInArgs(args);
			return (
				existingUserDataDir === null ||
				(path.isAbsolute(existingUserDataDir) &&
					normalizeUserDataDir(existingUserDataDir) !== normalizedRequestedUserDataDir)
			);
		});
	if (!canLaunchIsolatedProfile && candidates.length > 0) {
		const name = path.basename(exe);
		throw new ToolError(
			`Cannot launch ${name} because it is already running without a reusable CDP endpoint. Close ${name}, relaunch it with --remote-debugging-port, or pass app.cdp_url for an existing endpoint.`,
		);
	}
	return null;
}

export interface PickTargetOptions {
	matcher?: string;
	preferVisible?: boolean;
	/** Relay /json endpoint (e.g. http://127.0.0.1:9224); enables metadata-first target selection. */
	relayJson?: string;
	signal?: AbortSignal;
	/**
	 * Called with what the attach waits for and the pages it has found while it waits for the target it
	 * was asked for, and with null once it stops waiting. The browser tool names it when its own timeout
	 * ends the open first, so a caller whose timeout is shorter than the attach deadline still learns the
	 * target and the pages that were there.
	 */
	onWaiting?: (note: string | null) => void;
	/**
	 * Called once the attach has taken its page, with what the caller should report about the choice: when
	 * several readable tabs match the target equally, the attach takes the first one listed and names them all.
	 */
	onNote?: (note: string) => void;
	/**
	 * The open's deadline, as a `Date.now()` time. Without a target, each step's own budget (the first-tab
	 * wait, each attach, frame wait, title read and visibility read) is cut to the time left before it. An
	 * attach for a target keeps its own 10 s deadline.
	 */
	deadline?: number;
	/**
	 * Called as the attach starts each step, with the step and the target it attaches for (or that it has
	 * none), and with null once it has taken its page. The browser tool names it when its own timeout ends
	 * the open first.
	 */
	onStep?: (step: string | null) => void;
}

const PAGE_ATTACH_TIMEOUT_MS = 10_000;
const FRAME_READY_TIMEOUT_MS = 8_000;
const FRAME_READY_POLL_MS = 120;
const RELAY_JSON_TIMEOUT_MS = 3_000;
const RELAY_VISIBILITY_TIMEOUT_MS = 1_000;
// A tab opened outside omp reaches the relay's /json, and gets its URL, a few ms after Chrome reports it created.
const RELAY_MATCH_SETTLE_MS = 2_000;
const RELAY_MATCH_POLL_MS = 100;
// A tab that has not committed its first document yet carries no URL and no title.
const TARGET_MATCH_POLL_MS = 100;

async function abortable<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
	try {
		return await untilAborted(signal, operation);
	} catch (error) {
		throwIfAborted(signal);
		throw error;
	}
}

interface RelayJsonEntry {
	id: string;
	type: string;
	title: string;
	url: string;
	active?: string;
	discarded?: string;
}

/** Attach to one target under a deadline; unresponsive targets resolve to null. */
export async function attachPageWithTimeout(
	target: Target,
	timeoutMs = PAGE_ATTACH_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<Page | null> {
	throwIfAborted(signal);
	const timeout = Promise.withResolvers<Page | null>();
	const timer = setTimeout(() => timeout.resolve(null), timeoutMs);
	try {
		return await untilAborted(signal, () => {
			const page = Promise.resolve()
				.then(() => target.page())
				.then(value => value ?? null)
				.catch(() => null);
			return Promise.race([page, timeout.promise]);
		});
	} catch {
		throwIfAborted(signal);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Puppeteer throws "Requesting main frame too early!" when a Page's
 * frameTree has not arrived yet — common right after adopting a relay tab
 * whose CDP session was synthesized. Poll until mainFrame serves or the
 * deadline passes; no pause between two polls outlasts the time left.
 */
export async function waitForMainFrame(
	page: Page,
	timeoutMs = FRAME_READY_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		throwIfAborted(signal);
		try {
			page.url();
			return true;
		} catch (err) {
			if (!/too early/i.test(err instanceof Error ? err.message : String(err))) return false;
		}
		if (Date.now() >= deadline) return false;
		try {
			await untilAborted(signal, () => Bun.sleep(Math.max(1, Math.min(FRAME_READY_POLL_MS, deadline - Date.now()))));
		} catch (error) {
			throwIfAborted(signal);
			throw error;
		}
	}
}
async function fetchRelayEntries(
	relayJson: string,
	signal?: AbortSignal,
	timeoutMs = RELAY_JSON_TIMEOUT_MS,
): Promise<RelayJsonEntry[] | null> {
	try {
		const res = await probeCdpResponse(`${relayJson.replace(/\/$/, "")}/json`, {
			timeoutMs,
			signal,
		});
		if (!res || res.status < 200 || res.status >= 300) return null;
		const body: unknown = JSON.parse(Buffer.from(res.body, "latin1").toString("utf8"));
		return Array.isArray(body) ? (body as RelayJsonEntry[]) : null;
	} catch {
		throwIfAborted(signal);
		return null;
	}
}

/** A relay page `app.target` may pick: not discarded by Chrome, and not internal (devtools, service workers…). */
function isAdoptableRelayEntry(entry: RelayJsonEntry): boolean {
	return (
		entry.discarded !== "true" &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.url) &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.title)
	);
}

/** One of the user's Chrome tabs as `browser.targets()` lists it: `app.target` adopts it by `target` (its URL). */
export interface RelayTarget {
	/** The page URL, as `app.target` takes it (a URL/title substring). */
	target: string;
	title: string;
	url: string;
	/** Whether it is the active tab of its Chrome window. */
	shown: boolean;
}

/** The adoptable pages among relay `/json` entries; malformed, discarded, and internal entries are skipped. */
export function relayTargets(entries: readonly unknown[]): RelayTarget[] {
	const targets: RelayTarget[] = [];
	for (const raw of entries) {
		if (!isRecord(raw) || raw.type !== "page" || typeof raw.url !== "string") continue;
		const entry: RelayJsonEntry = {
			id: typeof raw.id === "string" ? raw.id : "",
			type: raw.type,
			url: raw.url,
			title: typeof raw.title === "string" ? raw.title : "",
			active: typeof raw.active === "string" ? raw.active : undefined,
			discarded: typeof raw.discarded === "string" ? raw.discarded : undefined,
		};
		if (!isAdoptableRelayEntry(entry)) continue;
		targets.push({ target: entry.url, title: entry.title, url: entry.url, shown: entry.active === "true" });
	}
	return targets;
}

/** The `browser.targets()` listing of relay pages: `- "Title" https://… (active)`. */
export function describeRelayTargets(targets: readonly RelayTarget[]): string {
	if (targets.length === 0) return "The relay lists no Chrome pages to adopt.";
	const list = targets
		.map(entry => `- ${JSON.stringify(entry.title)} ${entry.url}${entry.shown ? " (active)" : ""}`)
		.join("\n");
	return `Chrome pages via the relay (adopt one with app.target set to its URL or a title substring):\n${list}`;
}

/** The pages of the user's Chrome the relay at `relayJson` can adopt. */
export async function listRelayTargets(relayJson: string, signal?: AbortSignal): Promise<RelayTarget[]> {
	const entries = await fetchRelayEntries(relayJson, signal);
	if (!entries) throw new ToolError(`omp browser relay at ${relayJson} did not list its pages (GET /json failed).`);
	return relayTargets(entries);
}

function relayEntryMatches(entry: RelayJsonEntry, matcher: string): boolean {
	const needle = matcher.toLowerCase();
	return (
		entry.id === matcher || entry.url.toLowerCase().includes(needle) || entry.title.toLowerCase().includes(needle)
	);
}

function selectRelayEntry(entries: RelayJsonEntry[], options: PickTargetOptions): RelayJsonEntry | null {
	const matcher = options.matcher;
	if (matcher) {
		const exact = entries.find(e => e.id === matcher);
		const hits = exact ? [exact] : entries.filter(e => relayEntryMatches(e, matcher));
		const live = hits.filter(e => e.discarded !== "true");
		if (live.length > 0) return live[0]!;
		if (hits.length > 0) {
			throw new ToolError(
				`The tab matching ${JSON.stringify(options.matcher)} was discarded by Chrome. Click it to reload, then retry. Discarded tabs:\n${describePages(hits.map(relaySummary))}`,
			);
		}
		const summary = entries.map(e => `- ${e.id}  ${e.title || "(untitled)"}  ${e.url}`).join("\n");
		throw new ToolError(
			`No page target matched ${JSON.stringify(options.matcher)} after waiting ${RELAY_MATCH_SETTLE_MS / 1000}s for a newly opened tab. Pass a target id, URL or title substring (browser.targets() lists URLs before adopting), or omit it to use the active tab. Available pages:\n${summary}`,
		);
	}
	const usable = entries.filter(isAdoptableRelayEntry);
	return usable.find(e => e.active === "true") ?? usable[0] ?? null;
}

/** Select relay pages from /json metadata before probing pages; enumerate targets when metadata offers no selection. */
export async function pickElectronTarget(browser: Browser, options: PickTargetOptions = {}): Promise<Page> {
	throwIfAborted(options.signal);
	// A browser that closes its DevTools connection cannot deliver any tab for this attach. Its closing
	// aborts every wait and read below at once, and the attach reports the closed connection, not a tab
	// that is not ready or a target that never came. A connection already closed when the attach starts
	// raises no event, so it is reported here. A fake or older client without the event or the connection
	// state is taken as connected.
	if (connectionClosed(browser)) throw lostConnection(options, []);
	const closed = new AbortController();
	const onDisconnected = () => closed.abort();
	const watched = typeof browser.once === "function" ? browser : undefined;
	watched?.once("disconnected", onDisconnected);
	const progress: AttachProgress = { found: [] };
	const signal = options.signal ? AbortSignal.any([options.signal, closed.signal]) : closed.signal;
	try {
		const page = await pickTarget(browser, { ...options, signal }, progress);
		options.onStep?.(null);
		if (progress.note) options.onNote?.(progress.note);
		return page;
	} catch (error) {
		if (options.signal?.aborted) throw error;
		if (closed.signal.aborted || connectionClosed(browser)) throw lostConnection(options, progress.found);
		throw error;
	} finally {
		if (watched && typeof watched.off === "function") watched.off("disconnected", onDisconnected);
	}
}

/** Whether the browser reports its DevTools connection closed. A client without the state counts as connected. */
function connectionClosed(browser: Browser): boolean {
	return browser.connected === false;
}

/** What the attach has learned so far: for the report it makes when the browser goes away, and for its result. */
interface AttachProgress {
	found: ReadonlyArray<PageSummary>;
	/** What the caller should report about the page the attach took (several tabs matched it equally). */
	note?: string;
}

/** A tab as a report names it. `why` says why omp could not use what it read of the tab. */
type PageSummary = { id: string; url: string; title: string; why?: string };

function targetIdOf(target: Target): string {
	return (target as Target & { _targetId?: string })._targetId ?? "";
}

function readUrl(page: Page): string | undefined {
	try {
		return page.url();
	} catch {
		return undefined;
	}
}

async function pickTarget(browser: Browser, options: PickTargetOptions, progress: AttachProgress): Promise<Page> {
	if (options.relayJson) {
		reportStep(options, "reading the relay's list of tabs");
		let entries = await fetchRelayEntries(
			options.relayJson,
			options.signal,
			Math.max(1, timeLeft(RELAY_JSON_TIMEOUT_MS, openDeadline(options))),
		);
		const matcher = options.matcher;
		const settleDeadline = Date.now() + RELAY_MATCH_SETTLE_MS;
		// Without page metadata, target enumeration below decides at once, as before.
		while (
			matcher &&
			entries?.some(e => e.type === "page") &&
			!entries.some(e => e.type === "page" && relayEntryMatches(e, matcher)) &&
			Date.now() < settleDeadline
		) {
			await abortable(options.signal, () => Bun.sleep(Math.min(RELAY_MATCH_POLL_MS, settleDeadline - Date.now())));
			const polled = await fetchRelayEntries(
				options.relayJson,
				options.signal,
				Math.max(1, settleDeadline - Date.now()),
			);
			throwIfAborted(options.signal);
			entries = polled ?? entries;
		}
		if (entries) {
			const pageEntries = entries.filter(e => e.type === "page");
			const selected = pageEntries.length > 0 ? selectRelayEntry(pageEntries, options) : null;
			const targets = browser.targets();
			if (options.preferVisible && !options.matcher) {
				const active = pageEntries.filter(e => e.active === "true" && isAdoptableRelayEntry(e));
				if (active.length > 1) {
					// The active tabs share one attach deadline, cut to the open's: each attach, frame wait and
					// visibility read ends by it, and no tab read at or after it is taken. The tabs are known from
					// /json, so a closed connection names them.
					const activeDeadline = earliest(Date.now() + PAGE_ATTACH_TIMEOUT_MS, openDeadline(options));
					progress.found = active.map(relaySummary);
					reportStep(options, `attaching to the active tabs the relay listed:\n${describePages(progress.found)}`);
					const tooLate = () =>
						new ToolError(
							`No active tab was read within the ${PAGE_ATTACH_TIMEOUT_MS / 1000}s attach deadline, so omp took none; retry the open. Active tabs:\n${describePages(active.map(relaySummary))}`,
						);
					let firstPage: Page | null = null;
					const unreadableActive: PageSummary[] = [];
					for (const entry of active) {
						if (Date.now() >= activeDeadline) throw tooLate();
						const target = targets.find(t => targetIdOf(t) === entry.id);
						if (!target) {
							unreadableActive.push({ ...relaySummary(entry), why: "the browser does not show it" });
							continue;
						}
						const page = await attachPageWithTimeout(
							target,
							timeLeft(PAGE_ATTACH_TIMEOUT_MS, activeDeadline),
							options.signal,
						);
						if (
							!page ||
							!(await waitForMainFrame(page, timeLeft(FRAME_READY_TIMEOUT_MS, activeDeadline), options.signal))
						) {
							const why = page ? "its frame was not ready" : "omp could not attach to it";
							unreadableActive.push({ ...relaySummary(entry), why });
							continue;
						}
						if (Date.now() >= activeDeadline) throw tooLate();
						firstPage ??= page;
						const visible = await abortable(options.signal, () =>
							Promise.race([
								page.evaluate(() => document.visibilityState === "visible").catch(() => false),
								Bun.sleep(Math.max(1, timeLeft(RELAY_VISIBILITY_TIMEOUT_MS, activeDeadline))).then(() => false),
							]),
						);
						if (Date.now() >= activeDeadline) throw tooLate();
						if (visible) return page;
					}
					if (unreadableActive.length > 0) {
						throw new ToolError(
							`An active tab is not ready; retry after it loads. Active tabs omp could not read:\n${describePages(unreadableActive)}`,
						);
					}
					if (firstPage) return firstPage;
				}
			}
			if (selected) {
				const isSelected = (t: Target) => targetIdOf(t) === selected.id;
				// The selected tab gets the attach deadline an enumerated tab gets, cut to the open's without a
				// target: every wait and read below ends by it, and a tab read only after it is not taken. The tab
				// is known from /json, so a closed connection names it.
				const attachDeadline = earliest(Date.now() + PAGE_ATTACH_TIMEOUT_MS, openDeadline(options));
				progress.found = [relaySummary(selected)];
				reportStep(options, `attaching to the tab the relay listed:\n${describePages(progress.found)}`);
				const named = selectedTab(options, selected);
				let target = targets.find(isSelected);
				if (!target) {
					// Puppeteer learns of a tab from the relay's targetCreated event, which can trail /json.
					try {
						target = await abortable(options.signal, () =>
							browser.waitForTarget(isSelected, {
								timeout: Math.max(1, timeLeft(PAGE_ATTACH_TIMEOUT_MS, attachDeadline)),
								signal: options.signal,
							}),
						);
					} catch (error) {
						throwIfAborted(options.signal);
						if (isPuppeteerTimeout(error)) {
							throw new ToolError(
								`Selected tab did not become available before omp could attach; retry, or reopen it if it closed.${named}`,
							);
						}
						throw error;
					}
				}
				const page = await attachPageWithTimeout(
					target,
					timeLeft(PAGE_ATTACH_TIMEOUT_MS, attachDeadline),
					options.signal,
				);
				if (
					!page ||
					!(await waitForMainFrame(page, timeLeft(FRAME_READY_TIMEOUT_MS, attachDeadline), options.signal))
				) {
					throw new ToolError(`Selected tab is not ready; retry after it loads.${named}`);
				}
				if (Date.now() >= attachDeadline) throw readTooLate(options, [relaySummary(selected)]);
				if (options.matcher && selected.id !== options.matcher) {
					const matcher = options.matcher;
					const shown = await relayTabStillMatches(page, selected, matcher, options.signal, attachDeadline);
					if (Date.now() >= attachDeadline) throw readTooLate(options, [shown]);
					const tied = pageEntries.filter(e => e.discarded !== "true" && relayEntryMatches(e, matcher));
					const others = tied.filter(e => e.id !== selected.id).map(relaySummary);
					if (others.length > 0) progress.note = tieNote(matcher, [shown, ...others]);
				}
				return page;
			}
		}
	}

	// Without a target, the open's deadline cuts this one, and each step below.
	const attachDeadline = earliest(Date.now() + PAGE_ATTACH_TIMEOUT_MS, openDeadline(options));
	// Chromium opens the first tab of a browser that has none while this attach runs, and a tab carries no
	// URL and no title of its own until its first document commits. An attach that names the target it
	// wants therefore waits for that target inside the deadline, rather than refusing the tab it finds
	// first. A browser whose pages have all committed answers at once, so a wrong name still fails fast.
	const awaitsFirstTab = !browser.targets().some(target => String(target.type()) === "page");
	const wait: MatchWait | undefined = options.matcher
		? { browser, awaitsFirstTab, deadline: attachDeadline, progress }
		: undefined;
	if (awaitsFirstTab) {
		const pages = await listPages(browser, options, attachDeadline);
		if (pages.length > 0) return await pickPageFromList(pages, options, wait);
		// CDP discovery can start answering before Chromium or Electron has
		// created its first window. Wait for the page, never create a tab in a
		// borrowed browser or mistake endpoint readiness for page readiness.
		reportStep(options, "waiting for the browser's first tab");
		try {
			await abortable(options.signal, () =>
				browser.waitForTarget(target => String(target.type()) === "page", {
					timeout: Math.max(1, timeLeft(PAGE_ATTACH_TIMEOUT_MS, attachDeadline)),
					signal: options.signal,
				}),
			);
		} catch (error) {
			throwIfAborted(options.signal);
			if (isPuppeteerTimeout(error)) {
				throw noPageTargets(
					options,
					`no page appeared within the ${PAGE_ATTACH_TIMEOUT_MS / 1000}s attach deadline`,
				);
			}
			throw error;
		}
	}
	// An attach that names its target reads every page inside its deadline, the first look included; one
	// without a target reads each by its own budget, cut to the open's deadline.
	const { usablePages, unreadable } = await discoverPages(browser, options, wait?.deadline ?? openDeadline(options));
	if (unreadable.length > 0 && (options.preferVisible || options.matcher) && !hasTargetId(usablePages, options)) {
		if (options.preferVisible && !options.matcher) {
			const visible = await firstVisiblePage(usablePages, options);
			if (visible) return visible;
		}
		throw tabNotReady(options, unreadable);
	}
	if (usablePages.length > 0) return await pickPageFromList(usablePages, options, wait);

	const fallbackPages = await listPages(browser, options, attachDeadline);
	if (!fallbackPages.length) {
		throw noPageTargets(options, "it listed no page omp could read", unreadable);
	}
	return await pickPageFromList(fallbackPages, options, wait);
}

/**
 * The browser offered no page the attach could take. The refusal names the target the open asked for and
 * each tab the browser listed that omp could not read; with no such tab, it says the browser listed none.
 */
function noPageTargets(
	options: PickTargetOptions,
	why: string,
	unreadable: ReadonlyArray<PageSummary> = [],
): ToolError {
	const target = options.matcher ? ` for ${JSON.stringify(options.matcher)}` : "";
	const tabs =
		unreadable.length > 0 ? ` Tabs omp could not read:\n${describePages(unreadable)}` : " It listed no tab to name.";
	return new ToolError(`No page targets available on the attached browser${target}: ${why}; retry the open.${tabs}`);
}

/**
 * The browser's pages, listed by the attach deadline. A browser that has not listed them by then is
 * reported, rather than holding the attach past its deadline.
 */
async function listPages(browser: Browser, options: PickTargetOptions, deadline: number): Promise<Page[]> {
	reportStep(options, "listing the browser's pages");
	const pages = await abortable(options.signal, () =>
		settleWithin<Page[] | null>(
			Promise.resolve().then(() => browser.pages()),
			timeLeft(PAGE_ATTACH_TIMEOUT_MS, deadline),
			null,
		),
	);
	if (pages) return pages;
	const miss = options.matcher
		? `No page target matched ${JSON.stringify(options.matcher)} within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s`
		: `No page target was listed within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s`;
	throw new ToolError(`${miss}: the attached browser did not list its pages by the attach deadline; retry the open.`);
}

/**
 * Whether the target id the open names is among `pages`. A tab id names one tab, so a tab omp could not
 * read cannot be the one asked for, and it does not stop the attach.
 */
function hasTargetId(pages: ReadonlyArray<Page>, options: PickTargetOptions): boolean {
	return options.matcher !== undefined && pages.some(page => targetIdOf(page.target()) === options.matcher);
}

/** The time a read may take: its own budget, cut to what is left before the deadline when there is one. */
function timeLeft(budgetMs: number, deadline: number | undefined): number {
	return deadline === undefined ? budgetMs : Math.min(budgetMs, Math.max(0, deadline - Date.now()));
}

/** The earlier of a deadline and one that may be absent. */
function earliest(deadline: number, other: number | undefined): number {
	return other === undefined ? deadline : Math.min(deadline, other);
}

/** The open's deadline, which bounds each step of an attach without a target; an attach for a target keeps its own. */
function openDeadline(options: PickTargetOptions): number | undefined {
	return options.matcher ? undefined : options.deadline;
}

/** Tell the caller the step the attach starts, and the target it attaches for or that it has none. */
function reportStep(options: PickTargetOptions, step: string): void {
	const target = options.matcher ? `for app.target ${JSON.stringify(options.matcher)}` : "without app.target";
	options.onStep?.(`${target}, ${step}`);
}

/**
 * Attach to every page target the browser lists now; a page target that will not be read is reported
 * with its id and URL. With a deadline, each attach and frame wait ends by it.
 */
async function discoverPages(
	browser: Browser,
	options: PickTargetOptions,
	deadline?: number,
): Promise<{ usablePages: Page[]; unreadable: PageSummary[] }> {
	const targets = browser.targets();
	const listed = targets.filter(target => String(target.type()) === "page").map(summarizeTarget);
	reportStep(options, `attaching to the browser's tabs:\n${listTabs(listed)}`);
	const looks = await Promise.all(
		targets.map(async target => {
			if (String(target.type()) !== "page") return null;
			const page = await attachPageWithTimeout(target, timeLeft(PAGE_ATTACH_TIMEOUT_MS, deadline), options.signal);
			if (page && (await waitForMainFrame(page, timeLeft(FRAME_READY_TIMEOUT_MS, deadline), options.signal))) {
				return { page };
			}
			const why = page ? "its frame was not ready" : "omp could not attach to it";
			return { unreadable: { ...summarizeTarget(target), why } };
		}),
	);
	const usablePages: Page[] = [];
	const unreadable: PageSummary[] = [];
	for (const look of looks) {
		if (look?.page) usablePages.push(look.page);
		else if (look?.unreadable) unreadable.push(look.unreadable);
	}
	return { usablePages, unreadable };
}

function summarizeTarget(target: Target): PageSummary {
	let url = "";
	try {
		url = target.url();
	} catch {
		url = "";
	}
	return { id: targetIdOf(target), url, title: "" };
}

function relaySummary(entry: RelayJsonEntry): PageSummary {
	return { id: entry.id, url: entry.url, title: entry.title };
}

/**
 * A page omp could not read may be the page the open asked for, so the attach refuses rather than
 * selecting a different tab around it. The refusal names the target and the tabs it could not read.
 */
function tabNotReady(options: PickTargetOptions, unreadable: ReadonlyArray<PageSummary>): ToolError {
	const target = options.matcher ? `, and it may be the page matching ${JSON.stringify(options.matcher)}` : "";
	return new ToolError(
		`A browser tab is not ready${target}; retry after it loads to avoid selecting a different tab. Tabs omp could not read:\n${describePages(unreadable)}`,
	);
}

/** The target and the tab the relay's metadata selected, for a refusal on the relay's path. */
function selectedTab(options: PickTargetOptions, entry: RelayJsonEntry): string {
	const target = options.matcher ? ` for ${JSON.stringify(options.matcher)}` : "";
	return ` The tab omp selected${target}:\n${describePages([relaySummary(entry)])}`;
}

/** A tab read at or after the attach deadline is not the one the open asked for within its budget. */
function readTooLate(options: PickTargetOptions, pages: ReadonlyArray<PageSummary>): ToolError {
	const what = options.matcher ? `A page matching ${JSON.stringify(options.matcher)}` : "The selected tab";
	return new ToolError(
		`${what} was read only after the ${PAGE_ATTACH_TIMEOUT_MS / 1000}s attach deadline, so omp did not take it; retry the open. Available pages:\n${describePages(pages)}`,
	);
}

/** Several readable tabs match the target equally: the attach takes the first listed and says which ones matched. */
function tieNote(matcher: string, tied: ReadonlyArray<PageSummary>): string {
	return `app.target ${JSON.stringify(matcher)} matched ${tied.length} tabs equally; omp took the first one listed, ${tied[0]!.id}. Pass a tab id as app.target to choose another:\n${describePages(tied)}`;
}

/** The browser cannot deliver the tab this attach waits for: its DevTools connection is closed. */
function lostConnection(options: PickTargetOptions, found: ReadonlyArray<PageSummary>): ToolError {
	const target = options.matcher ? ` matching ${JSON.stringify(options.matcher)}` : "";
	const had = found.length > 0 ? ` Pages it had:\n${describePages(found)}` : "";
	return new ToolError(
		`The attached browser closed its DevTools connection while omp waited for a page${target}; reconnect to it and retry.${had}`,
	);
}

/** Settle with `fallback` once `ms` pass, and leave no timer behind. */
async function settleWithin<T>(operation: Promise<T>, ms: number, fallback: T): Promise<T> {
	const expiry = Promise.withResolvers<T>();
	const timer = setTimeout(() => expiry.resolve(fallback), ms);
	try {
		return await Promise.race([operation, expiry.promise]);
	} finally {
		clearTimeout(timer);
	}
}

const TITLE_FAILED = Symbol("the title read failed");
const TITLE_LATE = Symbol("the title read did not answer in time");
const TITLE_LATE_WHY = `its title did not answer within ${FRAME_READY_TIMEOUT_MS / 1000}s or by the attach deadline`;

/**
 * Read a page's title. A read that fails gives TITLE_FAILED; a read that has not answered within its 8 s
 * budget, cut to the time left before the deadline when there is one, gives TITLE_LATE. Every title read
 * the attach makes ends this way, an attach without a target included.
 */
async function readTitle(page: Page, signal: AbortSignal | undefined, deadline?: number): Promise<string | symbol> {
	const reading = Promise.resolve()
		.then(() => page.title())
		.then(
			(title): string | symbol => title,
			() => TITLE_FAILED,
		);
	return await abortable(signal, () => settleWithin(reading, timeLeft(FRAME_READY_TIMEOUT_MS, deadline), TITLE_LATE));
}

/**
 * The relay's /json listed the selected tab by its URL or its title, and the tab may have moved since.
 * Read inside the deadline, its URL must still hold the target when the URL held it, and its title must
 * when the match rested on the title. That title must come from the document the tab still shows: its URL
 * is read again after the title, and a tab that navigated while its title was read is refused, with the
 * title it shows now, read once more. A refusal names the target, the tab, and what /json listed it as.
 * Returns the tab as read here.
 */
async function relayTabStillMatches(
	page: Page,
	entry: RelayJsonEntry,
	matcher: string,
	signal: AbortSignal | undefined,
	deadline: number,
): Promise<PageSummary> {
	const needle = matcher.toLowerCase();
	const url = readUrl(page);
	const shown: PageSummary = { id: entry.id, url: url ?? entry.url, title: entry.title };
	const byUrl = entry.url.toLowerCase().includes(needle);
	let why: string | undefined;
	if (url === undefined) why = "omp could not read its URL";
	else if (byUrl && !url.toLowerCase().includes(needle)) why = "its URL no longer holds the target";
	else if (!byUrl && entry.title.toLowerCase().includes(needle)) {
		const title = await readTitle(page, signal, deadline);
		const now = readUrl(page);
		if (typeof title === "string") shown.title = title.trim();
		if (title === TITLE_FAILED) why = "omp could not read its title";
		else if (title === TITLE_LATE) why = TITLE_LATE_WHY;
		else if (now !== url) {
			const current = await readTitle(page, signal, deadline);
			shown.url = now ?? url;
			shown.title = typeof current === "string" ? current.trim() : "";
			why = `it left ${url} while omp read its title`;
		} else if (!shown.title.toLowerCase().includes(needle)) why = "its title no longer holds the target";
	}
	if (why) {
		throw new ToolError(
			`The tab omp selected for ${JSON.stringify(matcher)} no longer shows what /json listed it by, so omp did not take it; retry the open. /json listed it as ${JSON.stringify(entry.title)} at ${entry.url}; it shows now:\n${describePages([{ ...shown, why }])}`,
		);
	}
	return shown;
}

/** A page as one look read it. `movedFrom` is the URL it showed before its URL changed during its title read. */
type EnrichedPage = PageSummary & { page: Page; readable: boolean; movedFrom?: string };

/**
 * Read each page's id, URL and title, and its URL again after its title. A page omp could not read whole
 * is marked unreadable, with why: its frame was not ready, a read of its URL or title failed or did not
 * answer in time, or its URL changed while its title was read, so the two came from different documents.
 * Such a page may still be the page an open asks for. Each read ends by its budget, or by the deadline.
 */
async function enrichPages(pages: Page[], signal?: AbortSignal, deadline?: number): Promise<EnrichedPage[]> {
	return await Promise.all(
		pages.map(async page => {
			const frameReady = await waitForMainFrame(page, timeLeft(FRAME_READY_TIMEOUT_MS, deadline), signal);
			const id = targetIdOf(page.target());
			const urlBefore = readUrl(page);
			const title = await readTitle(page, signal, deadline);
			const url = readUrl(page);
			const why = unreadableBecause(frameReady, urlBefore, title, url);
			const read = typeof title === "string" ? title.trim() : "";
			const moved = frameReady && url !== undefined && urlBefore !== undefined && url !== urlBefore;
			const movedFrom = moved ? urlBefore : undefined;
			return { page, id, url: url ?? urlBefore ?? "", title: read, readable: why === undefined, why, movedFrom };
		}),
	);
}

/** Why omp could not read a page whole, from its reads in order; undefined when it read the page whole. */
function unreadableBecause(
	frameReady: boolean,
	urlBefore: string | undefined,
	title: string | symbol,
	urlAfter: string | undefined,
): string | undefined {
	if (!frameReady) return "its frame was not ready";
	if (urlBefore === undefined || urlAfter === undefined) return "omp could not read its URL";
	if (title === TITLE_FAILED) return "omp could not read its title";
	if (title === TITLE_LATE) return TITLE_LATE_WHY;
	if (urlAfter !== urlBefore) return "it navigated while omp read it";
	return undefined;
}

/** The first of `pages` in the foreground; each read ends by its own budget, cut to the open's deadline. */
async function firstVisiblePage(pages: Page[], options: PickTargetOptions): Promise<Page | null> {
	const deadline = openDeadline(options);
	reportStep(options, `reading which tab is in the foreground:\n${listTabs(tabsOf(pages))}`);
	const visibility = await Promise.all(
		pages.map(
			async page =>
				await abortable(options.signal, () =>
					Promise.race([
						page.evaluate(() => document.visibilityState === "visible").catch(() => false),
						Bun.sleep(Math.max(1, timeLeft(RELAY_VISIBILITY_TIMEOUT_MS, deadline))).then(() => false),
					]),
				),
		),
	);
	const foreground = visibility.indexOf(true);
	return foreground >= 0 ? pages[foreground]! : null;
}

/** What an attach that waits for the target it was asked for may do between two looks at the browser. */
interface MatchWait {
	browser: Browser;
	/** The browser listed no page target when the attach started, so its first tab is still to come. */
	awaitsFirstTab: boolean;
	deadline: number;
	progress: AttachProgress;
}

/** A tab that has not committed its first document: Chromium reports its URL as "" or ":" and no title. */
function isLoadingFirstDocument(page: { url: string; title: string }): boolean {
	return page.title === "" && (page.url === "" || page.url === ":");
}

function pageMatches(page: PageSummary, needle: string): boolean {
	return page.url.toLowerCase().includes(needle) || page.title.toLowerCase().includes(needle);
}

function describePages(pages: ReadonlyArray<PageSummary>): string {
	return pages.map(p => `- ${p.id}  ${p.title || "(untitled)"}  ${p.url}${p.why ? `  (${p.why})` : ""}`).join("\n");
}

/**
 * One more look at the browser's pages for an attach that is waiting for its target, inside its deadline.
 * The unreadable-page guard is the one the first discovery applies, so no pass of the wait selects a
 * different tab around a candidate it could not read.
 */
async function lookAgainForTarget(
	wait: MatchWait,
	options: PickTargetOptions,
	found: ReadonlyArray<PageSummary>,
): Promise<Page[]> {
	// A client that reports the connection closed without the event is caught here, at each pass.
	const connectedAtStart = wait.browser.connected;
	if (connectedAtStart === false) throw lostConnection(options, found);
	const matcher = JSON.stringify(options.matcher ?? "");
	options.onWaiting?.(`waiting for a page matching ${matcher}; pages so far:\n${describePages(found)}`);
	const pause = Math.max(1, Math.min(TARGET_MATCH_POLL_MS, wait.deadline - Date.now()));
	await abortable(options.signal, () => Bun.sleep(pause));
	const connectedAfterPause = wait.browser.connected;
	if (connectedAfterPause === false) throw lostConnection(options, found);
	const { usablePages, unreadable } = await discoverPages(wait.browser, options, wait.deadline);
	if (unreadable.length > 0 && !hasTargetId(usablePages, options)) throw tabNotReady(options, unreadable);
	return usablePages;
}

async function pickPageFromList(pages: Page[], options: PickTargetOptions, wait?: MatchWait): Promise<Page> {
	if (!options.matcher) return await pickWithoutTarget(pages, options);
	let current = pages;
	let waited = false;
	try {
		for (;;) {
			reportStep(options, `reading the URL and title of each tab:\n${listTabs(tabsOf(current))}`);
			const enriched = await enrichPages(current, options.signal, wait?.deadline);
			if (wait) wait.progress.found = enriched.map(({ id, url, title }) => ({ id, url, title }));
			// No page is taken at or after the attach deadline: a look that started inside it can
			// return after it, and a tab that late is not the one the open asked for within its budget.
			const expired = wait !== undefined && Date.now() >= wait.deadline;
			const exact = enriched.find(p => p.id === options.matcher);
			if (exact && !expired) return exact.page;
			// A page omp could not read whole, since the look that found it, may be the match: the attach
			// refuses and names it rather than selecting a different tab around it. A tab that moved to
			// another document during its read, from a URL that did not match the target, is still on its
			// way to the page it will show, as a tab loading its first document is: inside the deadline the
			// attach reads it again instead, and takes no tab before it has. A tab that moved away from a URL
			// that matched no longer shows what it matched, and is refused.
			const needle = options.matcher.toLowerCase();
			const unreadable = enriched.filter(p => !p.readable);
			const arriving =
				wait && !expired
					? unreadable.filter(p => p.movedFrom !== undefined && !p.movedFrom.toLowerCase().includes(needle))
					: [];
			const refused = unreadable.filter(p => !arriving.includes(p));
			if (!exact && refused.length > 0) throw tabNotReady(options, refused);
			if (wait && arriving.length > 0) {
				current = await lookAgainForTarget(wait, options, wait.progress.found);
				waited = true;
				continue;
			}
			const hits = exact ? [exact] : enriched.filter(p => pageMatches(p, needle));
			const hit = hits[0];
			if (hit && !expired) {
				// Once every tab has been read, the tab taken must still show what it matched with: its title is
				// read again and its URL after it. A tab that navigated, whose title could not be read again, or
				// whose title no longer holds the target when the title held it, is refused and named, never
				// taken as the match.
				const title = await readTitle(hit.page, options.signal, wait?.deadline);
				const now = readUrl(hit.page);
				const shown: PageSummary = {
					id: hit.id,
					url: now ?? hit.url,
					title: typeof title === "string" ? title.trim() : hit.title,
				};
				const why = stopsMatching(hit, now, title, needle);
				if (why) throw tabNotReady(options, [{ ...shown, why }]);
				if (wait && Date.now() >= wait.deadline) throw readTooLate(options, [shown, ...hits.slice(1)]);
				// A tie names each tab with the title it showed last: the tab taken, as just read again.
				if (hits.length > 1 && wait) wait.progress.note = tieNote(options.matcher, [shown, ...hits.slice(1)]);
				return hit.page;
			}
			if (hit) throw readTooLate(options, enriched);
			// Wait while the browser's first tab is still to come, or while a tab it has is still
			// loading its first document and so carries neither the URL nor the title to match on.
			if (wait && !expired && (wait.awaitsFirstTab || enriched.some(isLoadingFirstDocument))) {
				current = await lookAgainForTarget(wait, options, wait.progress.found);
				waited = true;
				continue;
			}
			const after = waited || expired ? ` within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s` : "";
			throw new ToolError(
				`No page target matched ${JSON.stringify(options.matcher)}${after}. Available pages:\n${describePages(enriched)}`,
			);
		}
	} finally {
		if (waited) options.onWaiting?.(null);
	}
}

/**
 * Without a target the attach takes the first usable tab, or the one in the foreground. The skip filter
 * applies by URL before any title is read: a tab it skips by its URL holds up no read, and is read only
 * when no other tab is left. A tab whose title read did not answer in time, as behind an open dialog, may
 * be the tab to take: the attach refuses and names it, rather than holding the open, taking another tab
 * around it, or taking it as the last tab left. Each read ends by its own budget, cut to the open's deadline.
 */
async function pickWithoutTarget(pages: Page[], options: PickTargetOptions): Promise<Page> {
	const listed = pages.filter(page => !ATTACH_TARGET_SKIP_PATTERN.test(readUrl(page) ?? ""));
	const candidates = listed.length > 0 ? listed : pages;
	reportStep(options, `reading the URL and title of each tab:\n${listTabs(tabsOf(candidates))}`);
	const enriched = await enrichPages(candidates, options.signal, openDeadline(options));
	const hung = enriched.filter(p => p.why === TITLE_LATE_WHY);
	if (hung.length > 0) throw tabNotReady(options, hung);
	const usable = enriched.filter(
		p => !ATTACH_TARGET_SKIP_PATTERN.test(p.url) && !ATTACH_TARGET_SKIP_PATTERN.test(p.title),
	);
	if (options.preferVisible && usable.length > 1) {
		const foreground = await firstVisiblePage(
			usable.map(entry => entry.page),
			options,
		);
		if (foreground) return foreground;
	}
	return usable[0]?.page ?? enriched[0]!.page;
}

/** Tabs as a step names them, before omp has read their titles: `- id  url`. */
function listTabs(tabs: ReadonlyArray<{ id: string; url: string }>): string {
	return tabs.map(tab => `- ${tab.id}  ${tab.url}`).join("\n");
}

function tabsOf(pages: ReadonlyArray<Page>): Array<{ id: string; url: string }> {
	return pages.map(page => ({ id: targetIdOf(page.target()), url: readUrl(page) ?? "" }));
}

/** Why the tab an attach is about to take no longer shows what it matched with; undefined when it still does. */
function stopsMatching(
	hit: PageSummary,
	now: string | undefined,
	title: string | symbol,
	needle: string,
): string | undefined {
	if (now !== hit.url) return "it navigated while omp read the other tabs";
	if (title === TITLE_FAILED) return "omp could not read its title again";
	if (title === TITLE_LATE) return TITLE_LATE_WHY;
	const titleHeld = hit.title.toLowerCase().includes(needle);
	if (titleHeld && !String(title).trim().toLowerCase().includes(needle)) {
		return "its title changed while omp read the other tabs";
	}
	return undefined;
}

/**
 * SIGTERM the process tree, wait briefly, then SIGKILL anything still alive.
 * Single-process variant for our own spawned children. A process that leads
 * a process group of its own (puppeteer launches Chromium detached, so every
 * browser omp launches leads one) is ended with its group, as puppeteer's own
 * kill does: the wait lasts until the group is empty, so a child that one of
 * its processes forks while it is being ended, and that outlives its parent,
 * is ended too. A process in another's group (an app spawned into omp's own
 * group) is ended by its tree alone.
 */
export async function gracefulKillTreeOnce(pid: number, gracePeriodMs = 2000): Promise<void> {
	const process = Process.fromPid(pid);
	if (!process) return;
	const group = process.groupId() === pid;
	await process.terminate({ gracefulMs: gracePeriodMs, timeoutMs: 500, group });
}
