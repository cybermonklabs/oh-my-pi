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
 * deadline passes.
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
			await untilAborted(signal, () => Bun.sleep(FRAME_READY_POLL_MS));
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
				`The tab matching ${JSON.stringify(options.matcher)} was discarded by Chrome. Click it to reload, then retry.`,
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
	if (options.relayJson) {
		let entries = await fetchRelayEntries(options.relayJson, options.signal);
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
					let firstPage: Page | null = null;
					let unreadableActive = false;
					for (const entry of active) {
						const target = targets.find(t => (t as Target & { _targetId?: string })._targetId === entry.id);
						if (!target) {
							unreadableActive = true;
							continue;
						}
						const page = await attachPageWithTimeout(target, PAGE_ATTACH_TIMEOUT_MS, options.signal);
						if (!page || !(await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, options.signal))) {
							unreadableActive = true;
							continue;
						}
						firstPage ??= page;
						const visible = await abortable(options.signal, () =>
							Promise.race([
								page.evaluate(() => document.visibilityState === "visible").catch(() => false),
								Bun.sleep(RELAY_VISIBILITY_TIMEOUT_MS).then(() => false),
							]),
						);
						if (visible) return page;
					}
					if (unreadableActive) throw new ToolError("An active tab is not ready; retry after it loads");
					if (firstPage) return firstPage;
				}
			}
			if (selected) {
				const isSelected = (t: Target) => (t as Target & { _targetId?: string })._targetId === selected.id;
				const attachDeadline = Date.now() + PAGE_ATTACH_TIMEOUT_MS;
				let target = targets.find(isSelected);
				if (!target) {
					// Puppeteer learns of a tab from the relay's targetCreated event, which can trail /json.
					try {
						target = await abortable(options.signal, () =>
							browser.waitForTarget(isSelected, { timeout: PAGE_ATTACH_TIMEOUT_MS, signal: options.signal }),
						);
					} catch (error) {
						throwIfAborted(options.signal);
						if (isPuppeteerTimeout(error)) {
							throw new ToolError(
								"Selected tab did not become available before omp could attach; retry, or reopen it if it closed",
							);
						}
						throw error;
					}
				}
				const page = await attachPageWithTimeout(target, attachDeadline - Date.now(), options.signal);
				if (!page || !(await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, options.signal)))
					throw new ToolError("Selected tab is not ready; retry after it loads");
				return page;
			}
		}
	}

	const attachDeadline = Date.now() + PAGE_ATTACH_TIMEOUT_MS;
	// Chromium opens the first tab of a browser that has none while this attach runs, and a tab carries no
	// URL and no title of its own until its first document commits. An attach that names the target it
	// wants therefore waits for that target inside the deadline, rather than refusing the tab it finds
	// first. A browser whose pages have all committed answers at once, so a wrong name still fails fast.
	const awaitsFirstTab = !browser.targets().some(target => String(target.type()) === "page");
	const wait: MatchWait | undefined = options.matcher
		? { browser, awaitsFirstTab, deadline: attachDeadline, discover: () => discoverPages(browser, options) }
		: undefined;
	if (awaitsFirstTab) {
		const pages = await abortable(options.signal, () => browser.pages());
		if (pages.length > 0) return await pickPageFromList(pages, options, wait);
		// CDP discovery can start answering before Chromium or Electron has
		// created its first window. Wait for the page, never create a tab in a
		// borrowed browser or mistake endpoint readiness for page readiness.
		try {
			await abortable(options.signal, () =>
				browser.waitForTarget(target => String(target.type()) === "page", {
					timeout: PAGE_ATTACH_TIMEOUT_MS,
					signal: options.signal,
				}),
			);
		} catch (error) {
			throwIfAborted(options.signal);
			if (isPuppeteerTimeout(error)) {
				throw new ToolError("No page targets available on the attached browser");
			}
			throw error;
		}
	}
	const { usablePages, hasUnreadablePage } = await discoverPages(browser, options);
	if (hasUnreadablePage && (options.preferVisible || options.matcher)) {
		if (options.preferVisible && !options.matcher) {
			const visible = await firstVisiblePage(usablePages, options.signal);
			if (visible) return visible;
		}
		throw new ToolError("A browser tab is not ready; retry after it loads to avoid selecting a different tab");
	}
	if (usablePages.length > 0) return await pickPageFromList(usablePages, options, wait);

	const fallbackPages = await abortable(options.signal, () => browser.pages());
	if (!fallbackPages.length) {
		throw new ToolError("No page targets available on the attached browser");
	}
	return await pickPageFromList(fallbackPages, options, wait);
}

/**
 * Attach to every page target the browser lists now; a page target that will not be read is reported.
 * A browser that closes its DevTools connection while this runs leaves every target unreadable, so it
 * is reported as the closed connection it is rather than as a tab that has not loaded yet.
 */
async function discoverPages(
	browser: Browser,
	options: PickTargetOptions,
): Promise<{ usablePages: Page[]; hasUnreadablePage: boolean }> {
	let hasUnreadablePage = false;
	const stopped = Promise.withResolvers<"disconnected">();
	const onDisconnected = () => stopped.resolve("disconnected");
	const watched = typeof browser.once === "function" ? browser : undefined;
	watched?.once("disconnected", onDisconnected);
	try {
		const discoveredPages = await Promise.race([
			Promise.all(
				browser.targets().map(async target => {
					if (String(target.type()) !== "page") return null;
					const page = await attachPageWithTimeout(target, PAGE_ATTACH_TIMEOUT_MS, options.signal);
					if (!page || !(await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, options.signal))) {
						hasUnreadablePage = true;
						return null;
					}
					return page;
				}),
			),
			stopped.promise,
		]);
		// A fake or older client that reports no connection state is taken as connected.
		const connectedAfterLook = browser.connected;
		if (discoveredPages === "disconnected" || connectedAfterLook === false) throw lostConnection(options, []);
		return { usablePages: discoveredPages.filter((page): page is Page => page !== null), hasUnreadablePage };
	} finally {
		if (watched && typeof watched.off === "function") watched.off("disconnected", onDisconnected);
	}
}

/** The browser cannot deliver the tab this attach waits for: its DevTools connection is closed. */
function lostConnection(
	options: PickTargetOptions,
	found: ReadonlyArray<{ id: string; url: string; title: string }>,
): ToolError {
	const target = options.matcher ? ` matching ${JSON.stringify(options.matcher)}` : "";
	const had = found.length > 0 ? ` Pages it had:\n${describePages(found)}` : "";
	return new ToolError(
		`The attached browser closed its DevTools connection while omp waited for a page${target}; reconnect to it and retry.${had}`,
	);
}

async function enrichPages(
	pages: Page[],
	signal?: AbortSignal,
): Promise<Array<{ page: Page; id: string; url: string; title: string }>> {
	return await Promise.all(
		pages.map(async page => {
			await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, signal);
			const id = (page.target() as Target & { _targetId?: string })._targetId ?? "";
			let url = "";
			try {
				url = page.url();
			} catch {
				url = "";
			}
			const title = ((await abortable(signal, () => page.title().catch(() => ""))) ?? "").trim();
			return { page, id, url, title };
		}),
	);
}

async function firstVisiblePage(pages: Page[], signal?: AbortSignal): Promise<Page | null> {
	const visibility = await Promise.all(
		pages.map(
			async page =>
				await abortable(signal, () =>
					Promise.race([
						page.evaluate(() => document.visibilityState === "visible").catch(() => false),
						Bun.sleep(RELAY_VISIBILITY_TIMEOUT_MS).then(() => false),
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
	discover: () => Promise<{ usablePages: Page[]; hasUnreadablePage: boolean }>;
}

/** A tab that has not committed its first document: Chromium reports its URL as "" or ":" and no title. */
function isLoadingFirstDocument(page: { url: string; title: string }): boolean {
	return page.title === "" && (page.url === "" || page.url === ":");
}

function describePages(pages: ReadonlyArray<{ id: string; url: string; title: string }>): string {
	return pages.map(p => `- ${p.id}  ${p.title || "(untitled)"}  ${p.url}`).join("\n");
}

/**
 * One more look at the browser's pages for an attach that is waiting for its target, or a refusal when
 * the browser cannot deliver one: its DevTools connection is closed, or a page omp cannot read may be
 * the match. The unreadable-page guard is the one the first discovery applies, so no pass of the wait
 * selects a different tab around a candidate it could not read.
 */
async function lookAgainForTarget(
	wait: MatchWait,
	options: PickTargetOptions,
	found: ReadonlyArray<{ id: string; url: string; title: string }>,
	disconnected: Promise<"disconnected">,
): Promise<Page[]> {
	const matcher = JSON.stringify(options.matcher ?? "");
	// A fake or older client that reports no connection state is taken as connected. Each check reads the
	// state again: between them the browser can close, and the open then has no tab to wait for.
	const connectedAtStart = wait.browser.connected;
	if (connectedAtStart === false) throw lostConnection(options, found);
	options.onWaiting?.(`waiting for a page matching ${matcher}; pages so far:\n${describePages(found)}`);
	const pause = Math.max(1, Math.min(TARGET_MATCH_POLL_MS, wait.deadline - Date.now()));
	const polled = await abortable(options.signal, () =>
		Promise.race([Bun.sleep(pause).then(() => "polled" as const), disconnected]),
	);
	const connectedAfterPause = wait.browser.connected;
	if (polled === "disconnected" || connectedAfterPause === false) throw lostConnection(options, found);
	const discovered = await abortable(options.signal, () => Promise.race([wait.discover(), disconnected]));
	// A connection that closed while this look ran is why its tabs cannot be read: say that, rather than
	// reporting a tab that is not ready yet.
	const connectedAfterLook = wait.browser.connected;
	if (discovered === "disconnected" || connectedAfterLook === false) throw lostConnection(options, found);
	if (discovered.hasUnreadablePage) {
		throw new ToolError("A browser tab is not ready; retry after it loads to avoid selecting a different tab");
	}
	return discovered.usablePages;
}

async function pickPageFromList(pages: Page[], options: PickTargetOptions, wait?: MatchWait): Promise<Page> {
	let current = pages;
	let waited = false;
	const stopped = Promise.withResolvers<"disconnected">();
	const onDisconnected = () => stopped.resolve("disconnected");
	const watched = wait && typeof wait.browser.once === "function" ? wait.browser : undefined;
	watched?.once("disconnected", onDisconnected);
	try {
		for (;;) {
			const enriched = await Promise.race([enrichPages(current, options.signal), stopped.promise]);
			// Reading a page of a browser that is gone cannot answer this open either.
			if (enriched === "disconnected") throw lostConnection(options, []);
			if (options.matcher) {
				// A page a wait delivered is taken only inside the attach deadline: a discovery that
				// started inside it can return after it, and a tab that late is not the one the open asked
				// for within its budget.
				const expired = waited && wait !== undefined && Date.now() >= wait.deadline;
				if (!expired) {
					const exact = enriched.find(p => p.id === options.matcher);
					if (exact) return exact.page;
					const needle = options.matcher.toLowerCase();
					const hit = enriched.find(
						p => p.url.toLowerCase().includes(needle) || p.title.toLowerCase().includes(needle),
					);
					if (hit) return hit.page;
				}
				// Wait while the browser's first tab is still to come, or while a tab it has is still
				// loading its first document and so carries neither the URL nor the title to match on.
				if (wait && !expired && (wait.awaitsFirstTab || enriched.some(isLoadingFirstDocument))) {
					current = await lookAgainForTarget(wait, options, enriched, stopped.promise);
					waited = true;
					continue;
				}
				const after = waited ? ` within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s` : "";
				throw new ToolError(
					`No page target matched ${JSON.stringify(options.matcher)}${after}. Available pages:\n${describePages(enriched)}`,
				);
			}
			const usable = enriched.filter(
				p => !ATTACH_TARGET_SKIP_PATTERN.test(p.url) && !ATTACH_TARGET_SKIP_PATTERN.test(p.title),
			);
			if (options.preferVisible && usable.length > 1) {
				const foreground = await firstVisiblePage(
					usable.map(entry => entry.page),
					options.signal,
				);
				if (foreground) return foreground;
			}
			return usable[0]?.page ?? enriched[0]!.page;
		}
	} finally {
		if (watched && typeof watched.off === "function") watched.off("disconnected", onDisconnected);
		if (waited) options.onWaiting?.(null);
	}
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
