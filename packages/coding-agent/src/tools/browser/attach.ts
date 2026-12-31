import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { getBrowserProfilesDir, isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import type { Socket } from "bun";
import type { Browser, Page, Target } from "puppeteer-core";
import { throwIfAborted } from "../tool-errors";
import { ToolError } from "../tool-errors";
import { redactUrlForLog } from "../../utils/redact-url";
import { isPuppeteerTimeout, privateTargetId } from "./launch";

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

/** Canonicalize the caller's Chromium profile switch for both reuse and launch, without adding launch defaults. */
export function normalizeAppArgs(exe: string, appArgs: string[] | undefined, cwd = process.cwd()): string[] {
	const args = appArgs ?? [];
	if (!isChromiumBrowserExecutable(exe)) return args;
	const profile = findUserDataDirInArgs(args);
	if (profile === null) return args;
	// Chromium accepts switch values as --name=value, not a separate argv item.
	const normalized: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--user-data-dir") {
			if (args[index + 1] && !args[index + 1]!.startsWith("--")) index++;
		} else if (!arg.startsWith("--user-data-dir=")) {
			normalized.push(arg);
		}
	}
	normalized.push(`--user-data-dir=${path.resolve(cwd, profile)}`);
	return normalized;
}

/** Chrome 136+ ignores the debugging port on its default profile. Reuse and launch must pick the same isolated profile. */
function defaultChromiumProfile(exe: string): string {
	const slug = path
		.basename(exe)
		.replace(/\.exe$/i, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-");
	const hash = Bun.hash.wyhash(exe).toString(16).padStart(16, "0");
	return path.join(getBrowserProfilesDir(), `${slug}-${hash}`);
}

/** The profile omp owns for a spawned Chromium given no `--user-data-dir` of the caller's; null otherwise. */
export function ownedChromiumProfile(exe: string, appArgs: string[]): string | null {
	return isChromiumBrowserExecutable(exe) && findUserDataDirInArgs(appArgs) === null
		? defaultChromiumProfile(exe)
		: null;
}

/**
 * Caps Chromium's HTTP cache and its compiled-script cache at 100 MB each, in a profile omp keeps between launches.
 * Chromium otherwise sizes them from the free disk space, and omp keeps one profile per project and per `app` browser.
 * Cookies and site storage are not caches and stay as they are. None on Windows: Chromium's cache there is emptied at
 * the next start, not trimmed, once it has gone over a cap.
 */
export function keptProfileCacheArgs(platform: NodeJS.Platform = process.platform): string[] {
	return platform === "win32" ? [] : [`--disk-cache-size=${100 * 1024 * 1024}`];
}

/** A caller's own cache size or folder, in either switch prefix Chromium accepts. */
const CALLER_CACHE_ARG = /^--?disk-cache-(?:size|dir)(?:=|$)/;

/** Switches for a new process only. A running app need not have these defaults to be driven over CDP. */
export function buildSpawnArgs(exe: string, appArgs: string[]): string[] {
	const launchArgs = [...appArgs];
	if (!appArgs.includes("--allow-file-access-from-files")) launchArgs.push("--allow-file-access-from-files");
	const owned = ownedChromiumProfile(exe, appArgs);
	if (owned === null) return launchArgs;
	// Skip first-run tabs and keychain prompts on omp's profile. A caller-supplied profile keeps the
	// real keystore: its existing cookies are encrypted with that key.
	for (const flag of ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"]) {
		if (!appArgs.includes(flag)) launchArgs.push(flag);
	}
	if (!appArgs.some(arg => arg.startsWith("--password-store"))) launchArgs.push("--password-store=basic");
	// `--disk-cache-dir` moves both caches to a folder of the caller's, which is not omp's to trim.
	if (!appArgs.some(arg => CALLER_CACHE_ARG.test(arg))) launchArgs.push(...keptProfileCacheArgs());
	launchArgs.push(`--user-data-dir=${owned}`);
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
 * `exec -a "$0" "$HERE/chrome" "$@"` with $HERE = dirname of the wrapper, and
 * /usr/bin/google-chrome-stable execs the absolute /opt/google/chrome/google-chrome).
 * Scans line-by-line for the final `exec ...` command so helper invocations are never
 * mistaken for the application, then follows wrappers up the chain. An absolute target
 * is followed only when it names a Chromium browser, never `env` or `flatpak`. Returns null for
 * binaries and wrappers without a resolvable exec command. Size-guarded so real
 * binaries are never read into memory.
 */
async function resolveWrapperTarget(wrapperPath: string): Promise<string | null> {
	if (process.platform !== "linux") return null;
	const execRegex =
		/^\s*exec\s+(?:-a\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(?:"([^"]+)"|'([^']+)'|((?:\$\{HERE\}|[^\s"'`;}])+))/;
	let current = wrapperPath;
	let target: string | null = null;
	for (let hop = 0; hop < 4; hop++) {
		const stat = await fs.stat(current).catch(() => null);
		if (!stat || !stat.isFile() || stat.size > 65_536) break;
		const content = await Bun.file(current)
			.text()
			.catch(() => null);
		if (!content || content.charCodeAt(0) === 0x7f) break;
		// The last eligible target wins, so a fallback `exec` of another program never replaces the browser.
		const next = content.split("\n").reduce<string | null>((found, line) => {
			const match = execRegex.exec(line);
			const word = match?.[1] ?? match?.[2] ?? match?.[3];
			if (!word) return found;
			const relative = /^\$(?:\{HERE\}|HERE)\/(.+)$/.exec(word)?.[1];
			if (relative) return relative;
			return word.startsWith("/") && isChromiumBrowserExecutable(word) ? word : found;
		}, null);
		if (!next) break;
		const resolved = next.startsWith("/") ? next : path.join(path.dirname(current), next);
		target = await fs.realpath(resolved).catch(() => resolved);
		current = target;
	}
	return target;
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

/**
 * Whether another user's socket answers at 127.0.0.1:`port`, by the uid column of `/proc/net/tcp` and
 * `tcp6` (Linux). False when they cannot be read or show no such listener: only a proven one counts.
 */
async function answeredByAnotherUser(port: number): Promise<boolean> {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || uid === undefined) return false;
	const read = (file: string) => fs.readFile(file, "utf8").catch(() => "");
	const tables = `${await read("/proc/net/tcp")}\n${await read("/proc/net/tcp6")}`;
	const rows = tables.split("\n").map(row => row.trim().split(/\s+/));
	const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
	// 127.0.0.1, every IPv4 address, every address: the first of these that is bound gets the connection. An
	// IPv6 socket can be bound to the first two as well, as ::ffff:127.0.0.1 and ::ffff:0.0.0.0.
	const mapped = "0000000000000000FFFF0000";
	for (const addresses of [["0100007F", `${mapped}0100007F`], ["00000000", `${mapped}00000000`], ["0".repeat(32)]]) {
		const bound = addresses.map(address => `${address}:${hexPort}`);
		const listener = rows.find(
			([, local, , state]) => local !== undefined && bound.includes(local) && state === "0A",
		);
		if (listener) return Number(listener[7]) !== uid;
	}
	return false;
}

/** The real and effective uid of process `pid`: `/proc/<pid>/status` on Linux, `ps` elsewhere. Null when unknown. */
async function processUids(pid: number): Promise<{ real: number; effective: number } | null> {
	const ids =
		process.platform === "linux"
			? /^Uid:\s+(\d+)\s+(\d+)/m.exec(await fs.readFile(`/proc/${pid}/status`, "utf8").catch(() => ""))
			: /^\s*(\d+)\s+(\d+)\s*$/.exec(await psUids(pid));
	return ids ? { real: Number(ids[1]), effective: Number(ids[2]) } : null;
}

/** What `ps` prints for the real and effective uid of process `pid`; empty when it fails. */
async function psUids(pid: number): Promise<string> {
	try {
		const ps = Bun.spawn(["/bin/ps", "-o", "ruid=", "-o", "uid=", "-p", String(pid)], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: 2_000,
		});
		const [text, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
		return code === 0 ? text : "";
	} catch {
		return "";
	}
}

/** Whether process `pid` runs as `uid`, real and effective ({@link processUids}); null when its uids are unknown. */
async function runsAsUid(pid: number, uid: number): Promise<boolean | null> {
	const ids = await processUids(pid);
	return ids === null ? null : ids.real === uid && ids.effective === uid;
}

/** The processes among `candidates` that run as `uid` ({@link runsAsUid}); not those whose uids are unknown. */
async function ownedBy(candidates: Process[], uid: number): Promise<Process[]> {
	const owned = await Promise.all(candidates.map(candidate => runsAsUid(candidate.pid, uid)));
	return candidates.filter((_, index) => owned[index] === true);
}

/**
 * The live Chromium-family browser holding a profile, whatever executable it
 * runs: a compiled launcher (Arch's /usr/bin/chromium) execs a binary whose
 * path neither realpath nor {@link resolveWrapperTarget} can derive. POSIX
 * Chromium links `<profile>/SingletonLock` to `<hostname>-<pid>`; the owner must
 * still name the profile in its argv, so a stale lock whose pid was recycled is ignored.
 * It may be another user's browser: {@link findReusableCdp} takes over only one
 * that runs as this user.
 */
export async function findProfileLockOwner(
	userDataDir: string,
): Promise<{ owner: Process; executable: string } | null> {
	const normalizedUserDataDir = normalizeUserDataDir(userDataDir);
	const lock = await fs.readlink(path.join(normalizedUserDataDir, "SingletonLock")).catch(() => null);
	const match = lock ? /^(.+)-(\d+)$/.exec(lock) : null;
	if (!match || match[1] !== os.hostname()) return null;
	const owner = Process.fromPid(Number(match[2]));
	if (!owner || owner.status() !== ProcessStatus.Running) return null;
	let args: string[];
	try {
		args = normalizeCandidateArgs(owner.args());
	} catch {
		return null;
	}
	const executable = args[0];
	if (!executable || !isChromiumBrowserExecutable(executable)) return null;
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
	const isChromium = isChromiumBrowserExecutable(exe);
	const requestedUserDataDir =
		findUserDataDirInArgs(options.appArgs) ?? (isChromium ? defaultChromiumProfile(exe) : null);
	const normalizedRequestedUserDataDir =
		requestedUserDataDir !== null && path.isAbsolute(requestedUserDataDir)
			? normalizeUserDataDir(requestedUserDataDir)
			: null;
	// Process paths use the executable real path, not its launcher symlink. A distro
	// wrapper script defeats realpath, so resolve through the wrapper exec target
	// for Chromium-family browsers on Linux.
	const executablePath = await fs.realpath(exe).catch(() => exe);
	const wrapperTarget = process.platform === "linux" && isChromium ? await resolveWrapperTarget(executablePath) : null;
	const found = Process.fromPath(wrapperTarget ?? executablePath).filter(
		candidate => candidate.status() === ProcessStatus.Running,
	);
	// Only this user's browsers are probed or adopted. Root resolves every user's executable path (on
	// Linux with CAP_SYS_PTRACE), so the lookup by path also finds browsers that other users run.
	const uid = process.getuid?.();
	const candidates = uid !== undefined ? await ownedBy(found, uid) : found;
	if (isChromium && normalizedRequestedUserDataDir !== null) {
		const holder = await findProfileLockOwner(normalizedRequestedUserDataDir);
		if (holder && !candidates.some(candidate => candidate.pid === holder.owner.pid)) {
			// Only the uids of the holder count: on a network filesystem (an NFS id-map that does not match, sshfs,
			// CIFS mounted with uid=) the lock can show another owner. Another user's browser is not taken over, and
			// none is started beside it: Chromium tells a live lock from a stale one by the program that its pid runs,
			// which it cannot read for another user's process, so it can remove the lock and open the profile again.
			const mine = uid === undefined || (await runsAsUid(holder.owner.pid, uid));
			if (mine === null) {
				throw new ToolError(
					`Cannot launch ${path.basename(exe)} because its profile ${requestedUserDataDir} is held by ${holder.executable} (pid ${holder.owner.pid}), and omp cannot tell which user runs it. Choose another --user-data-dir, or pass its CDP endpoint URL as app.`,
				);
			}
			if (!mine) {
				throw new ToolError(
					`Cannot launch ${path.basename(exe)} because its profile ${requestedUserDataDir} is held by another user's browser, ${holder.executable} (pid ${holder.owner.pid}). Choose another --user-data-dir.`,
				);
			}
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
	let portOfAnotherUser: number | null = null;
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
			// A browser whose port was taken when it started runs on without one.
			if (await answeredByAnotherUser(port)) {
				portOfAnotherUser = port;
				continue;
			}
			const running = new Set(args.slice(1));
			const missing = (options.appArgs ?? []).filter(
				arg =>
					!running.has(arg) && !arg.startsWith("--user-data-dir") && !arg.startsWith("--remote-debugging-port"),
			);
			if (missing.length > 0) {
				const name = path.basename(exe);
				throw new ToolError(
					`${name} (pid ${process.pid}) is already running on this profile without the requested args ${missing.join(" ")}; Chromium cannot apply new args to a running process. Quit it and open again, or pass a different --user-data-dir.`,
				);
			}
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
		if (portOfAnotherUser !== null) {
			throw new ToolError(
				`Cannot use the running ${name}: another user's program answers at its CDP port ${portOfAnotherUser}. Close ${name} and relaunch it with a --remote-debugging-port that is free.`,
			);
		}
		throw new ToolError(
			`Cannot launch ${name} because it is already running without a reusable CDP endpoint. Close ${name}, relaunch it with --remote-debugging-port, or pass its CDP endpoint URL as app.`,
		);
	}
	return null;
}

export interface PickTargetOptions {
	matcher?: string;
	/** Relay /json endpoint; enables metadata-first target selection. */
	relayJson?: string;
	signal?: AbortSignal;
	/**
	 * Called with what the attach waits for and the pages it has found while it waits for the target it was asked
	 * for, and with null once it has taken its page; a failed attach leaves the last note. The browser tool names it
	 * when its own timeout ends the open, so a caller whose timeout is shorter than the attach deadline still learns
	 * the target and the pages there.
	 */
	onWaiting?: (note: string | null) => void;
	/**
	 * Called once the attach has taken its page, with what the caller should report about the choice: when several
	 * readable tabs match the target equally, the attach takes the first one listed and names them all.
	 */
	onNote?: (note: string) => void;
	/**
	 * The open's deadline, as a `Date.now()` time. No page read at or after it is taken. With a target, the attach's
	 * own 10 s deadline is cut to it. Without a target, each step's own budget (the first-tab wait, each attach, frame
	 * wait and title read) is cut to the time left before it.
	 */
	deadline?: number;
	/**
	 * Called as the attach starts each step, with the step and the target it attaches for (or that it has none), and
	 * with null once it has taken its page. The browser tool names it when its own timeout ends the open first.
	 */
	onStep?: (step: string | null) => void;
}

const PAGE_ATTACH_TIMEOUT_MS = 10_000;
const FRAME_READY_TIMEOUT_MS = 8_000;
const FRAME_READY_POLL_MS = 120;
const RELAY_JSON_TIMEOUT_MS = 3_000;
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

/** A relay page `target` may pick: not discarded by Chrome, and not internal (devtools, service workers…). */
function isAdoptableRelayEntry(entry: RelayJsonEntry): boolean {
	return (
		entry.discarded !== "true" &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.url) &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.title)
	);
}

/** A page of a CDP browser (the relay's Chrome, an attached endpoint) as `browser.targets()` lists it: its `target` (the URL) adopts it. */
export interface CdpTarget {
	/** The page URL, as `target` takes it (a URL/title substring). */
	target: string;
	title: string;
	url: string;
	/** Whether it is the active tab of its Chrome window; only the relay reports it. */
	shown?: boolean;
	/** The relay listing the page, when several run: one per Chrome profile with the omp extension. */
	relay?: string;
}

/** The adoptable pages among CDP `/json` entries; malformed, discarded, and internal entries are skipped. */
export function cdpTargets(entries: readonly unknown[]): CdpTarget[] {
	return cdpTargetEntries(entries).map(entry => entry.target);
}

/**
 * {@link cdpTargets} with each page's target id. The omp relay derives it from the extension's instance, the
 * browser run and Chrome's tab id, so every relay a Chrome profile is linked to names the same tab by the same id.
 */
function cdpTargetEntries(entries: readonly unknown[]): Array<{ id: string; target: CdpTarget }> {
	const targets: Array<{ id: string; target: CdpTarget }> = [];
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
		const target: CdpTarget = { target: entry.url, title: entry.title, url: entry.url };
		if (entry.active !== undefined) target.shown = entry.active === "true";
		targets.push({ id: entry.id, target });
	}
	return targets;
}

/** The `browser.targets()` listing: `<source> (adopt one …):` then `- "Title" https://… (active)`. */
export function describeCdpTargets(targets: readonly CdpTarget[], source: string): string {
	if (targets.length === 0) return `${source}: none to adopt.`;
	const list = targets
		.map(entry => `- ${JSON.stringify(entry.title)} ${entry.url}${entry.shown ? " (active)" : ""}`)
		.join("\n");
	return `${source} (adopt one with target set to its URL or a title substring):\n${list}`;
}

/** The pages of the CDP browser at `cdpUrl` (its HTTP discovery endpoint, the relay's included) `target` can adopt. */
export async function listCdpTargets(cdpUrl: string, signal?: AbortSignal): Promise<CdpTarget[]> {
	return (await listCdpTargetEntries(cdpUrl, signal)).map(entry => entry.target);
}

/** {@link listCdpTargets} with each page's target id, by which pages several relays list are told apart. */
export async function listCdpTargetEntries(
	cdpUrl: string,
	signal?: AbortSignal,
): Promise<Array<{ id: string; target: CdpTarget }>> {
	const entries = await fetchRelayEntries(cdpUrl, signal);
	if (!entries) throw new ToolError(`The browser at ${cdpUrl} did not list its pages (GET /json failed).`);
	return cdpTargetEntries(entries);
}

/**
 * The pages of several relays' listings, in order, each Chrome tab once: a Chrome profile linked to more than one
 * relay (a side panel's besides its discovery relay) lists every tab in each, under the same target id. A tab stays
 * with the first relay listing it.
 */
export function dedupeRelayTargets<T extends { targets: Array<{ id: string; target: CdpTarget }> }>(
	listings: readonly T[],
): Array<T & { pages: CdpTarget[] }> {
	const seen = new Set<string>();
	return listings.map(listing => ({
		...listing,
		pages: listing.targets
			.filter(({ id }) => {
				if (!id) return true;
				if (seen.has(id)) return false;
				seen.add(id);
				return true;
			})
			.map(({ target }) => target),
	}));
}

/**
 * The first relay in `cdpUrls` whose Chrome has an adoptable page matching `matcher` (a target id, a URL or a title
 * substring, as `target` takes one), or null when none lists one. Discarded and internal pages do not count: the
 * listing hides them, and a match there would send the open to a relay that then refuses the page. A relay that
 * does not answer is passed over.
 */
export async function findRelayForTarget(
	cdpUrls: readonly string[],
	matcher: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const listings = await Promise.all(cdpUrls.map(cdpUrl => fetchRelayEntries(cdpUrl, signal)));
	const lists = (matches: (entry: RelayJsonEntry, matcher: string) => boolean) =>
		listings.findIndex(entries =>
			entries?.some(entry => entry.type === "page" && isAdoptableRelayEntry(entry) && matches(entry, matcher)),
		);
	const exact = lists(namesExactly);
	const index = exact >= 0 ? exact : lists(relayEntryMatches);
	return index < 0 ? null : (cdpUrls[index] ?? null);
}

/**
 * Whether `matcher` names the page exactly, by its target id or its full URL (the `target` `browser.targets()` lists).
 * An exact name outranks substring hits, so a listed URL adopts its own tab, not a longer URL that contains it.
 */
function namesExactly(page: { id: string; url: string }, matcher: string): boolean {
	return page.id === matcher || page.url === matcher;
}

function relayEntryMatches(entry: RelayJsonEntry, matcher: string): boolean {
	const needle = matcher.toLowerCase();
	return (
		entry.id === matcher || entry.url.toLowerCase().includes(needle) || entry.title.toLowerCase().includes(needle)
	);
}

/** The relay entries `matcher` names: those it names exactly, else those whose id, URL or title holds it. */
function relayHits(entries: RelayJsonEntry[], matcher: string): RelayJsonEntry[] {
	const exact = entries.filter(e => namesExactly(e, matcher));
	return exact.length > 0 ? exact : entries.filter(e => relayEntryMatches(e, matcher));
}

function selectRelayEntry(entries: RelayJsonEntry[], options: PickTargetOptions, waitedMs = 0): RelayJsonEntry | null {
	const matcher = options.matcher;
	if (matcher) {
		const hits = relayHits(entries, matcher);
		const live = hits.filter(e => e.discarded !== "true");
		if (live.length > 0) return live[0]!;
		if (hits.length > 0) {
			throw new ToolError(
				`The tab matching ${JSON.stringify(options.matcher)} was discarded by Chrome. Click it to reload, then retry. Discarded tabs:\n${describePages(hits.map(relaySummary))}`,
			);
		}
		const summary = entries.map(e => `- ${e.id}  ${e.title || "(untitled)"}  ${e.url}`).join("\n");
		throw new ToolError(
			`No page target matched ${JSON.stringify(options.matcher)} after waiting ${Math.round(Math.max(RELAY_MATCH_SETTLE_MS, waitedMs) / 1000)}s for a newly opened tab. Pass a target id, URL or title substring (browser.targets() lists URLs before adopting), or omit target to open omp's own tab, with url to load the page there. Available pages:\n${summary}`,
		);
	}
	const usable = entries.filter(isAdoptableRelayEntry);
	return usable.find(e => e.active === "true") ?? usable[0] ?? null;
}

/**
 * Select relay pages from /json metadata before probing pages; enumerate targets when metadata offers no selection.
 *
 * A browser that closes its DevTools connection cannot deliver any tab for this attach. Its closing aborts every wait
 * and read below at once, and the attach reports the closed connection with the pages it had, not a tab that is not
 * ready or a target that never came. A connection already closed when the attach starts raises no event, so it is
 * reported here. A fake or older client without the event or the connection state is taken as connected.
 */
export async function pickElectronTarget(browser: Browser, options: PickTargetOptions = {}): Promise<Page> {
	throwIfAborted(options.signal);
	if (connectionClosed(browser)) throw lostConnection(options, []);
	const closed = new AbortController();
	const onDisconnected = () => closed.abort();
	const watched = typeof browser.once === "function" ? browser : undefined;
	watched?.once("disconnected", onDisconnected);
	const progress: AttachProgress = { found: [] };
	const signal = options.signal ? AbortSignal.any([options.signal, closed.signal]) : closed.signal;
	try {
		const page = await pickTarget(browser, { ...options, signal }, progress);
		// A wait's note and the last step stay while the attach runs and when it fails, for the open's timeout.
		options.onWaiting?.(null);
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
	/**
	 * Every page the attach knows of: what the relay listed last, or the tabs the browser listed and what was read of
	 * them. Change it through {@link setFound}.
	 */
	found: ReadonlyArray<PageSummary>;
	/** What the caller should report about the page the attach took (several tabs matched it equally). */
	note?: string;
	/** Set once the attach waits for its target: publishes the waiting note, at the start and at each change to `found`. */
	waiting?: () => void;
}

/** Change what the attach knows. Once it waits for its target, the waiting note follows each change. */
function setFound(progress: AttachProgress, found: ReadonlyArray<PageSummary>): void {
	progress.found = found;
	progress.waiting?.();
}

/**
 * The attach waits for its target from here: publish what it waits for and the pages it knows, and again at each
 * change to them, so an open whose timeout ends the attach names the pages as the attach knew them last. The note
 * stays until the attach takes a page.
 */
function startWaiting(options: PickTargetOptions, progress: AttachProgress): void {
	progress.waiting ??= () => options.onWaiting?.(waitingNote(options.matcher ?? "", progress));
	progress.waiting();
}

/** A tab as a report names it. `why` says why omp could not use what it read of the tab. */
type PageSummary = { id: string; url: string; title: string; why?: string };

/** What an attach that waits for the target it was asked for may do between two looks at the browser. */
interface MatchWait {
	browser: Browser;
	/** The browser listed no page target when the attach started, so its first tab is still to come. */
	awaitsFirstTab: boolean;
	deadline: number;
}

async function pickTarget(browser: Browser, options: PickTargetOptions, progress: AttachProgress): Promise<Page> {
	// One deadline for the whole attach, set as it starts: 10 s, cut to the open's. The relay's wait for a match, the
	// tab it selects, and the enumeration after it all end by it.
	const attachDeadline = earliest(Date.now() + PAGE_ATTACH_TIMEOUT_MS, options.deadline);
	let relayHasNoEligibleTabs = false;
	if (options.relayJson) {
		reportStep(options, "reading the relay's list of tabs");
		let entries = await fetchRelayEntries(
			options.relayJson,
			options.signal,
			Math.max(1, timeLeft(RELAY_JSON_TIMEOUT_MS, attachDeadline)),
		);
		keepListing(progress, entries);
		const matcher = options.matcher;
		const waitStart = Date.now();
		// A tab opened outside omp gets its URL in /json a few ms after Chrome reports it, so a target has a short
		// grace to appear there. A page /json lists with neither URL nor title is still loading its first document,
		// which may be the target: while one is listed, the grace runs to the deadline.
		const settleDeadline = Math.min(waitStart + RELAY_MATCH_SETTLE_MS, attachDeadline);
		const waitUntil = (listed: RelayJsonEntry[]) =>
			listed.some(e => e.type === "page" && isLoadingFirstDocument(relaySummary(e)))
				? attachDeadline
				: settleDeadline;
		while (
			matcher &&
			entries &&
			!entries.some(e => e.type === "page" && relayEntryMatches(e, matcher)) &&
			Date.now() < waitUntil(entries)
		) {
			// If /json has no pages yet, Puppeteer can already know the tab. When neither lists
			// a page, give an explicit target the same short grace as any other just-opened tab.
			if (!entries.some(e => e.type === "page")) {
				if (browser.targets().some(target => String(target.type()) === "page")) break;
				const pages = await listPages(browser, options, attachDeadline);
				if (pages.length > 0) {
					return await pickPageFromList(pages, options, progress, {
						browser,
						awaitsFirstTab: false,
						deadline: attachDeadline,
					});
				}
			}
			const until = waitUntil(entries);
			// A timeout or a refusal while omp waits here names what it waits for and the pages the relay listed
			// last: the note follows each listing until the attach takes a page.
			startWaiting(options, progress);
			await abortable(options.signal, () =>
				Bun.sleep(Math.max(1, Math.min(RELAY_MATCH_POLL_MS, until - Date.now()))),
			);
			reportStep(options, "reading the relay's list of tabs again");
			const polled = await fetchRelayEntries(options.relayJson, options.signal, Math.max(1, until - Date.now()));
			throwIfAborted(options.signal);
			entries = polled ?? entries;
			keepListing(progress, polled);
		}

		if (entries) {
			const pageEntries = entries.filter(e => e.type === "page");
			relayHasNoEligibleTabs = !pageEntries.some(isAdoptableRelayEntry);
			const selected =
				pageEntries.length > 0 ? selectRelayEntry(pageEntries, options, Date.now() - waitStart) : null;
			if (selected) {
				return await attachRelaySelection(browser, options, progress, pageEntries, selected, attachDeadline);
			}
		}
	}

	// The browser's own pages, by the same deadline.
	// Chromium opens the first tab of a browser that has none while this attach runs, and a tab carries no URL and no
	// title of its own until its first document commits. An attach that names the target it wants therefore waits for
	// that target inside the deadline, rather than refusing the tab it finds first. A browser whose pages have all
	// committed answers at once, so a wrong name still fails fast.
	const awaitsFirstTab = !browser.targets().some(target => String(target.type()) === "page");
	const wait: MatchWait | undefined = options.matcher
		? { browser, awaitsFirstTab, deadline: attachDeadline }
		: undefined;
	if (awaitsFirstTab) {
		const pages = await listPages(browser, options, attachDeadline);
		if (pages.length > 0) return await pickPageFromList(pages, options, progress, wait);
		// An explicit matcher has had its discovery grace; an untargeted open need not wait at all.
		if (relayHasNoEligibleTabs) {
			throw new ToolError(
				"The browser relay is connected but has no eligible tabs to adopt. Open a normal web page in the connected browser (internal pages such as chrome:// or edge://newtab cannot be adopted), then retry.",
			);
		}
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
	// An attach that names its target reads every page inside its deadline, the first look included; one without a
	// target reads each by its own budget, cut to the open's deadline.
	const { usablePages, unreadable } = await discoverPages(
		browser,
		options,
		progress,
		wait?.deadline ?? options.deadline,
	);
	if (unreadable.length > 0 && options.matcher && !hasTargetId(usablePages, options)) {
		throw tabNotReady(options, unreadable);
	}
	if (usablePages.length > 0) return await pickPageFromList(usablePages, options, progress, wait);

	const fallbackPages = await listPages(browser, options, attachDeadline);
	if (!fallbackPages.length) {
		throw noPageTargets(options, "it listed no page omp could read", unreadable);
	}
	return await pickPageFromList(fallbackPages, options, progress, wait);
}

/** Keep the relay's last listing that answered, so a closed connection names the pages it listed. */
function keepListing(progress: AttachProgress, entries: RelayJsonEntry[] | null): void {
	if (entries) setFound(progress, entries.filter(e => e.type === "page").map(relaySummary));
}

/**
 * Attach to the tab the relay's metadata selected, by the attach's deadline: every wait and read below ends by it, and
 * a tab read only after it is not taken. A tab /json listed by its URL or title is checked once attached (see
 * {@link relayTabStillMatches}). The pages are known from /json, so a closed connection names them, the selected tab
 * first.
 */
async function attachRelaySelection(
	browser: Browser,
	options: PickTargetOptions,
	progress: AttachProgress,
	pageEntries: RelayJsonEntry[],
	selected: RelayJsonEntry,
	attachDeadline: number,
): Promise<Page> {
	setFound(progress, [selected, ...pageEntries.filter(e => e.id !== selected.id)].map(relaySummary));
	reportStep(options, `attaching to the tab the relay listed:\n${describePagesForDisplay([relaySummary(selected)])}`);
	const named = selectedTab(options, selected);
	const isSelected = (t: Target) => targetIdOf(t) === selected.id;
	let target = browser.targets().find(isSelected);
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
	const page = await attachPageWithTimeout(target, timeLeft(PAGE_ATTACH_TIMEOUT_MS, attachDeadline), options.signal);
	if (!page || !(await waitForMainFrame(page, timeLeft(FRAME_READY_TIMEOUT_MS, attachDeadline), options.signal))) {
		throw new ToolError(`Selected tab is not ready; retry after it loads.${named}`);
	}
	if (Date.now() >= attachDeadline) throw readTooLate(options, [relaySummary(selected)]);
	const matcher = options.matcher;
	if (matcher && selected.id !== matcher) {
		const shown = await relayTabStillMatches(page, selected, matcher, options.signal, attachDeadline, progress);
		if (Date.now() >= attachDeadline) throw readTooLate(options, [shown]);
		const others = relayHits(pageEntries, matcher)
			.filter(e => e.discarded !== "true" && e.id !== selected.id)
			.map(relaySummary);
		if (others.length > 0) progress.note = tieNote(matcher, [shown, ...others]);
	}
	return page;
}

/**
 * The browser offered no page the attach could take. The refusal names the target the open asked for and each tab
 * the browser listed that omp could not read; with no such tab, it says the browser listed none.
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
 * The browser's pages, listed by the attach deadline. A browser that has not listed them by then is reported, rather
 * than holding the attach past its deadline.
 */
async function listPages(browser: Browser, options: PickTargetOptions, deadline: number): Promise<Page[]> {
	reportStep(options, "listing the browser's pages");
	const pages = await settleWithin<Page[] | null>(
		options.signal,
		() => Promise.resolve().then(() => browser.pages()),
		timeLeft(PAGE_ATTACH_TIMEOUT_MS, deadline),
		null,
	);
	if (pages) return pages;
	const miss = options.matcher
		? `No page target matched ${JSON.stringify(options.matcher)} within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s`
		: `No page target was listed within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s`;
	throw new ToolError(`${miss}: the attached browser did not list its pages by the attach deadline; retry the open.`);
}

/**
 * Whether the target id the open names is among `pages`. A tab id names one tab, so a tab omp could not read cannot
 * be the one asked for, and it does not stop the attach.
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

/** Tell the caller the step the attach starts, and the target it attaches for or that it has none. */
function reportStep(options: PickTargetOptions, step: string): void {
	const target = options.matcher ? `for target ${JSON.stringify(options.matcher)}` : "without target";
	options.onStep?.(`${target}, ${step}`);
}

/**
 * The page targets `matcher` names by what Chromium reports without attaching: those it names exactly, else those
 * whose id, URL or title holds it. With no target, or when it names none, every page target.
 */
function namedTargets(pages: Target[], matcher: string | undefined): Target[] {
	if (!matcher) return pages;
	const exact = pages.filter(target => namesExactly({ id: targetIdOf(target), url: target.url() }, matcher));
	if (exact.length > 0) return exact;
	const named = pages.filter(target => targetNamedBy(target, matcher));
	return named.length > 0 ? named : pages;
}

/** Whether `matcher` names a page by the id, URL or title Chromium reports for its target, without attaching to the page. */
function targetNamedBy(target: Target, matcher: string): boolean {
	// Puppeteer keeps the CDP target info private; without it, a title match needs the attached page.
	const info = (target as Target & { _getTargetInfo?(): { title?: string } })._getTargetInfo?.();
	const entry = { id: targetIdOf(target), type: "page", title: info?.title ?? "", url: target.url() };
	return relayEntryMatches(entry, matcher);
}

/**
 * Attach to the page targets the browser lists now. A target attaches only the tabs it names, so an unrelated tab
 * whose page never resolves can neither delay nor veto them; with no named tab, every page is attached. A page target
 * that will not be read is reported with its id and URL. With a deadline, each attach and frame wait ends by it.
 * Every page listed is known from here on, a page an earlier look listed included, so a closed connection names it.
 */
async function discoverPages(
	browser: Browser,
	options: PickTargetOptions,
	progress: AttachProgress,
	deadline?: number,
): Promise<{ usablePages: Page[]; unreadable: PageSummary[] }> {
	const pages = browser.targets().filter(target => String(target.type()) === "page");
	noteListed(progress, pages.map(summarizeTarget));
	const looked = namedTargets(pages, options.matcher);
	reportStep(options, `attaching to the browser's tabs:\n${listTabs(looked.map(summarizeTarget))}`);
	const looks = await Promise.all(
		looked.map(async target => {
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
		if (look.page) usablePages.push(look.page);
		else if (look.unreadable) unreadable.push(look.unreadable);
	}
	return { usablePages, unreadable };
}

/** Add the pages a listing showed, before omp reads them, to what the attach knows; a page known already stays as read. */
function noteListed(progress: AttachProgress, listed: ReadonlyArray<{ id: string; url: string }>): void {
	const known = new Set(progress.found.map(page => page.id));
	const added = listed.filter(page => !known.has(page.id)).map(({ id, url }) => ({ id, url, title: "" }));
	setFound(progress, [...progress.found, ...added]);
}

/** Put what omp read of `pages` in what the attach knows, in place of what it knew of them before. */
function noteRead(progress: AttachProgress, pages: ReadonlyArray<PageSummary>): void {
	const read = new Map(pages.map(({ id, url, title }) => [id, { id, url, title }]));
	const found = progress.found.map(page => read.get(page.id) ?? page);
	const known = new Set(found.map(page => page.id));
	setFound(progress, [...found, ...[...read.values()].filter(page => !known.has(page.id))]);
}

function targetIdOf(target: Target): string {
	return privateTargetId(target) ?? "";
}

function readUrl(page: Page): string | undefined {
	try {
		return page.url();
	} catch {
		return undefined;
	}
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
	return {
		id: typeof entry.id === "string" ? entry.id : "",
		url: typeof entry.url === "string" ? entry.url : "",
		title: typeof entry.title === "string" ? entry.title : "",
	};
}

/**
 * A page omp could not read may be the page the open asked for, so the attach refuses rather than selecting a
 * different tab around it. The refusal names the target and the tabs it could not read.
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
		`${what} was read only after the attach deadline (${PAGE_ATTACH_TIMEOUT_MS / 1000}s, or the open's when sooner), so omp did not take it; retry the open. Available pages:\n${describePages(pages)}`,
	);
}

/** Several readable tabs match the target equally: the attach takes the first listed and says which ones matched. */
function tieNote(matcher: string, tied: ReadonlyArray<PageSummary>): string {
	return `target ${JSON.stringify(matcher)} matched ${tied.length} tabs equally; omp took the first one listed, ${tied[0]!.id}. Pass a tab id as target to choose another:\n${describePagesForDisplay(tied)}`;
}

/** The browser cannot deliver the tab this attach waits for: its DevTools connection is closed. */
function lostConnection(options: PickTargetOptions, found: ReadonlyArray<PageSummary>): ToolError {
	const target = options.matcher ? ` matching ${JSON.stringify(options.matcher)}` : "";
	const had = found.length > 0 ? ` Pages it had:\n${describePages(found)}` : "";
	return new ToolError(
		`The attached browser closed its DevTools connection while omp waited for a page${target}; reconnect to it and retry.${had}`,
	);
}

/**
 * Start `operation` once the signal is checked, and settle with `fallback` once `ms` pass. Its timer ends when it
 * settles, the signal's abort included.
 */
async function settleWithin<T>(
	signal: AbortSignal | undefined,
	operation: () => Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	throwIfAborted(signal);
	const expiry = Promise.withResolvers<T>();
	const timer = setTimeout(() => expiry.resolve(fallback), ms);
	try {
		return await abortable(signal, () => Promise.race([operation(), expiry.promise]));
	} finally {
		clearTimeout(timer);
	}
}

const TITLE_FAILED = Symbol("the title read failed");
const TITLE_LATE = Symbol("the title read did not answer in time");
const TITLE_LATE_WHY = `its title did not answer within ${FRAME_READY_TIMEOUT_MS / 1000}s or by the attach deadline`;

/**
 * Read a page's title. A read that fails gives TITLE_FAILED; a read that has not answered within its 8 s budget, cut
 * to the time left before the deadline when there is one, gives TITLE_LATE. Every title read the attach makes ends
 * this way, an attach without a target included.
 */
async function readTitle(page: Page, signal: AbortSignal | undefined, deadline?: number): Promise<string | symbol> {
	const reading = () =>
		Promise.resolve()
			.then(() => page.title())
			.then(
				(title): string | symbol => title,
				() => TITLE_FAILED,
			);
	return await settleWithin(signal, reading, timeLeft(FRAME_READY_TIMEOUT_MS, deadline), TITLE_LATE);
}

/**
 * The relay's /json listed the selected tab by its URL or its title, and the tab may have moved since. Read inside the
 * deadline, its URL must still hold the target when the URL held it (and be the target when the target named the
 * listed URL whole), and its title must when the match rested on the title. A tab whose frame has not committed a
 * document yet is read again until it does, inside the deadline. That title must come from the document the tab still shows: its URL is read again after the title, and a tab
 * that navigated while its title was read is refused, with the title it shows now, read once more. A refusal names
 * the target, the tab, and what /json listed it as. Returns the tab as read here.
 */
async function relayTabStillMatches(
	page: Page,
	entry: RelayJsonEntry,
	matcher: string,
	signal: AbortSignal | undefined,
	deadline: number,
	progress: AttachProgress,
): Promise<PageSummary> {
	const needle = matcher.toLowerCase();
	const listed = relaySummary(entry);
	// Chrome can list a tab by the URL it is loading before that document commits; its frame has no URL until then.
	let url = readUrl(page);
	while (url !== undefined && isUncommittedUrl(url) && Date.now() < deadline) {
		await abortable(signal, () => Bun.sleep(Math.max(1, Math.min(TARGET_MATCH_POLL_MS, deadline - Date.now()))));
		url = readUrl(page);
	}
	const shown: PageSummary = { id: listed.id, url: url ?? listed.url, title: listed.title };
	const byUrl = listed.url.toLowerCase().includes(needle);
	let why: string | undefined;
	if (url === undefined) why = "omp could not read its URL";
	else if (isUncommittedUrl(url)) why = "its document did not commit by the attach deadline";
	// A target that names the listed URL whole names that page, not a longer URL that holds it.
	else if (listed.url === matcher && url !== matcher) why = "its URL is no longer the URL the target names";
	else if (byUrl && !url.toLowerCase().includes(needle)) why = "its URL no longer holds the target";
	else if (!byUrl && listed.title.toLowerCase().includes(needle)) {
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
	// What omp read of the tab here is what the attach knows of it, for a waiting note too.
	noteRead(progress, [shown]);
	if (why) {
		throw new ToolError(
			`The tab omp selected for ${JSON.stringify(matcher)} no longer shows what /json listed it by, so omp did not take it; retry the open. /json listed it as ${JSON.stringify(listed.title)} at ${listed.url}; it shows now:\n${describePages([{ ...shown, why }])}`,
		);
	}
	return shown;
}

/** A page as one look read it. `movedFrom` is the URL it showed before its URL changed during its title read. */
type EnrichedPage = PageSummary & { page: Page; readable: boolean; movedFrom?: string };

/**
 * Read each page's id, URL and title, and its URL again after its title. A page omp could not read whole is marked
 * unreadable, with why: its frame was not ready, a read of its URL or title failed or did not answer in time, or its
 * URL changed while its title was read, so the two came from different documents. Such a page may still be the page
 * an open asks for. Each read ends by its budget, or by the deadline.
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

/** A URL Chromium reports for a frame that has not committed a document: "" or ":". */
function isUncommittedUrl(url: string): boolean {
	return url === "" || url === ":";
}

/** A tab that has not committed its first document: Chromium reports its URL as "" or ":" and no title. */
function isLoadingFirstDocument(page: { url: string; title: string }): boolean {
	return page.title === "" && isUncommittedUrl(page.url);
}

function describePages(pages: ReadonlyArray<PageSummary>): string {
	return pages.map(p => `- ${p.id}  ${p.title || "(untitled)"}  ${p.url}${p.why ? `  (${p.why})` : ""}`).join("\n");
}

/**
 * Pages as an open's result or its timeout names them, which an Eval cell prints even when it never shows a tab:
 * each URL without query, fragment or userinfo, as the open line names its own tab.
 */
function describePagesForDisplay(pages: ReadonlyArray<PageSummary>): string {
	return describePages(pages.map(page => ({ ...page, url: redactUrlForLog(page.url, "omit") })));
}

/** Tabs as a step names them, before omp has read their titles: `- id  url`, the URL as an open shows it. */
function listTabs(tabs: ReadonlyArray<{ id: string; url: string }>): string {
	return tabs.map(tab => `- ${tab.id}  ${redactUrlForLog(tab.url, "omit")}`).join("\n");
}

/** What a wait for the target names: the target and every page the attach knows of so far. */
function waitingNote(matcher: string, progress: AttachProgress): string {
	return `waiting for a page matching ${JSON.stringify(matcher)}; pages so far:\n${describePagesForDisplay(progress.found)}`;
}

function tabsOf(pages: ReadonlyArray<Page>): Array<{ id: string; url: string }> {
	return pages.map(page => ({ id: targetIdOf(page.target()), url: readUrl(page) ?? "" }));
}

/**
 * One more look at the browser's pages for an attach that is waiting for its target, inside its deadline. The
 * unreadable-page guard is the one the first discovery applies, so no pass of the wait selects a different tab around
 * a candidate it could not read.
 */
async function lookAgainForTarget(
	wait: MatchWait,
	options: PickTargetOptions,
	progress: AttachProgress,
): Promise<Page[]> {
	// A client that reports the connection closed without the event is caught here, at each pass.
	if (connectionClosed(wait.browser)) throw lostConnection(options, progress.found);
	startWaiting(options, progress);
	const pause = Math.max(1, Math.min(TARGET_MATCH_POLL_MS, wait.deadline - Date.now()));
	await abortable(options.signal, () => Bun.sleep(pause));
	if (connectionClosed(wait.browser)) throw lostConnection(options, progress.found);
	const { usablePages, unreadable } = await discoverPages(wait.browser, options, progress, wait.deadline);
	if (unreadable.length > 0 && !hasTargetId(usablePages, options)) throw tabNotReady(options, unreadable);
	return usablePages;
}

async function pickPageFromList(
	pages: Page[],
	options: PickTargetOptions,
	progress: AttachProgress,
	wait?: MatchWait,
): Promise<Page> {
	const matcher = options.matcher;
	if (!matcher) return await pickWithoutTarget(pages, options, progress);
	const needle = matcher.toLowerCase();
	let current = pages;
	// A wait leaves its note (what it waits for, the pages found) until the attach takes a page, so an open's timeout
	// that ends the wait, or a refusal at the deadline, still names them.
	let waited = false;
	for (;;) {
		noteListed(progress, tabsOf(current));
		reportStep(options, `reading the URL and title of each tab:\n${listTabs(tabsOf(current))}`);
		const enriched = await enrichPages(current, options.signal, wait?.deadline);
		noteRead(progress, enriched);
		// No page is taken at or after the attach deadline: a look that started inside it can
		// return after it, and a tab that late is not the one the open asked for within its budget.
		const expired = wait !== undefined && Date.now() >= wait.deadline;
		const byId = enriched.find(p => p.id === matcher);
		if (byId && !expired) return byId.page;
		// A page omp could not read whole, since the look that found it, may be the match: the attach
		// refuses and names it rather than selecting a different tab around it. A tab that moved to
		// another document during its read, from a URL that did not match the target, is still on its
		// way to the page it will show, as a tab loading its first document is: inside the deadline the
		// attach reads it again instead, and takes no tab before it has. A tab that moved away from a URL
		// that matched no longer shows what it matched, and is refused.
		const unreadable = enriched.filter(p => !p.readable);
		const arriving =
			wait && !expired
				? unreadable.filter(p => p.movedFrom !== undefined && !p.movedFrom.toLowerCase().includes(needle))
				: [];
		const refused = unreadable.filter(p => !arriving.includes(p));
		if (!byId && refused.length > 0) throw tabNotReady(options, refused);
		if (wait && arriving.length > 0) {
			waited = true;
			current = await lookAgainForTarget(wait, options, progress);
			continue;
		}
		// A full URL names its tab ahead of a longer URL or a title that holds it.
		const byUrl = enriched.filter(p => p.url === matcher);
		const hits = byId
			? [byId]
			: byUrl.length > 0
				? byUrl
				: enriched.filter(p => p.url.toLowerCase().includes(needle) || p.title.toLowerCase().includes(needle));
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
			noteRead(progress, [shown]);
			const why = stopsMatching(hit, now, title, needle);
			if (why) throw tabNotReady(options, [{ ...shown, why }]);
			if (wait && Date.now() >= wait.deadline) throw readTooLate(options, [shown, ...hits.slice(1)]);
			// A tie names each tab with the title it showed last: the tab taken, as just read again.
			if (hits.length > 1) progress.note = tieNote(matcher, [shown, ...hits.slice(1)]);
			return hit.page;
		}
		if (hit) throw readTooLate(options, enriched);
		// Wait while the browser's first tab is still to come, or while a tab it has is still
		// loading its first document and so carries neither the URL nor the title to match on.
		if (wait && !expired && (wait.awaitsFirstTab || enriched.some(isLoadingFirstDocument))) {
			waited = true;
			current = await lookAgainForTarget(wait, options, progress);
			continue;
		}
		const after = waited || expired ? ` within ${PAGE_ATTACH_TIMEOUT_MS / 1000}s` : "";
		throw new ToolError(
			`No page target matched ${JSON.stringify(matcher)}${after}. Available pages:\n${describePages(enriched)}`,
		);
	}
}

/**
 * Without a target the attach takes the first usable tab. The skip filter applies by URL before any title is read: a
 * tab it skips by its URL holds up no read, and is read only when no other tab is left. A tab whose title read did not
 * answer in time, as behind an open dialog, may be the tab to take: the attach refuses and names it, rather than
 * holding the open, taking another tab around it, or taking it as the last tab left. Each read ends by its own budget,
 * cut to the open's deadline, and no tab read at or after that deadline is taken.
 */
async function pickWithoutTarget(pages: Page[], options: PickTargetOptions, progress: AttachProgress): Promise<Page> {
	const listed = pages.filter(page => !ATTACH_TARGET_SKIP_PATTERN.test(readUrl(page) ?? ""));
	const candidates = listed.length > 0 ? listed : pages;
	noteListed(progress, tabsOf(pages));
	reportStep(options, `reading the URL and title of each tab:\n${listTabs(tabsOf(candidates))}`);
	const enriched = await enrichPages(candidates, options.signal, options.deadline);
	noteRead(progress, enriched);
	const hung = enriched.filter(p => p.why === TITLE_LATE_WHY);
	if (hung.length > 0) throw tabNotReady(options, hung);
	// A read cut to the open's deadline can answer just after it, before the open's own timer fires.
	if (options.deadline !== undefined && Date.now() >= options.deadline) throw readTooLate(options, enriched);
	const usable = enriched.filter(
		p => !ATTACH_TARGET_SKIP_PATTERN.test(p.url) && !ATTACH_TARGET_SKIP_PATTERN.test(p.title),
	);
	return usable[0]?.page ?? enriched[0]!.page;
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
 * Single-process variant for our own spawned children.
 */
export async function gracefulKillTreeOnce(pid: number, gracePeriodMs = 2000): Promise<void> {
	const process = Process.fromPid(pid);
	if (!process) return;
	await process.terminate({ gracefulMs: gracePeriodMs, timeoutMs: 500 });
}

/** SIGKILL the process tree at once, for our own child whose graceful shutdown has nothing worth keeping. */
export async function killTreeOnce(pid: number): Promise<void> {
	const process = Process.fromPid(pid);
	if (!process) return;
	await process.terminate({ gracefulMs: -1, timeoutMs: 500 });
}
