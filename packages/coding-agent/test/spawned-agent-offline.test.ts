import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { ptree } from "@oh-my-pi/pi-utils";

/**
 * A connect logger for a child process: an `LD_PRELOAD` library that appends one line to the file `PI_TEST_NETLOG`
 * names for each `getaddrinfo` (`lookup <pid> <name>`) and each IP `connect` (`connect <pid> <address> <port>`), and
 * `start <pid>` when a process loads it. Every program a child runs inherits it, so the agent's own children are
 * logged too. glibc only: `LD_PRELOAD` and these symbols are what the agent's Bun, its native addon and its tools call.
 * The real functions are resolved once, under `pthread_once`, so threads that connect at the same time never race on
 * them. What it sees is bounded: the start line proves the library was loaded, not that every connection went through
 * these two symbols (a raw `syscall`, or a static binary, bypasses them), and the test watches a few seconds of startup;
 * the per-file strace audit of the suites covers later connections.
 */
const CONNECT_LOGGER_C = String.raw`
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <pthread.h>
#include <unistd.h>

static int (*real_connect)(int, const struct sockaddr *, socklen_t);
static int (*real_getaddrinfo)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
static pthread_once_t resolved = PTHREAD_ONCE_INIT;

static void resolve(void) {
	real_connect = (int (*)(int, const struct sockaddr *, socklen_t))dlsym(RTLD_NEXT, "connect");
	real_getaddrinfo =
		(int (*)(const char *, const char *, const struct addrinfo *, struct addrinfo **))dlsym(RTLD_NEXT, "getaddrinfo");
}

static void note(const char *line) {
	const char *file = getenv("PI_TEST_NETLOG");
	if (!file) return;
	int fd = open(file, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0600);
	if (fd < 0) return;
	ssize_t ignored = write(fd, line, strlen(line));
	(void)ignored;
	close(fd);
}

__attribute__((constructor)) static void loaded(void) {
	pthread_once(&resolved, resolve);
	char line[64];
	snprintf(line, sizeof line, "start %d\n", (int)getpid());
	note(line);
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
	pthread_once(&resolved, resolve);
	char host[INET6_ADDRSTRLEN] = "";
	int port = -1;
	if (addr && addr->sa_family == AF_INET) {
		const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
		inet_ntop(AF_INET, &in->sin_addr, host, sizeof host);
		port = ntohs(in->sin_port);
	} else if (addr && addr->sa_family == AF_INET6) {
		const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)addr;
		inet_ntop(AF_INET6, &in6->sin6_addr, host, sizeof host);
		port = ntohs(in6->sin6_port);
	}
	if (port >= 0) {
		char line[128];
		snprintf(line, sizeof line, "connect %d %s %d\n", (int)getpid(), host, port);
		note(line);
	}
	return real_connect(fd, addr, len);
}

int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
	pthread_once(&resolved, resolve);
	if (node) {
		char line[320];
		snprintf(line, sizeof line, "lookup %d %.255s\n", (int)getpid(), node);
		note(line);
	}
	return real_getaddrinfo(node, service, hints, res);
}
`;

/** Whether `host`, an address or a name a process looked up, stays on this machine. */
function isLocal(host: string): boolean {
	const bare = host.replace(/^::ffff:/i, "");
	return (
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		/^127\.\d+\.\d+\.\d+$/.test(bare) ||
		bare === "::1" ||
		bare === "0.0.0.0" ||
		bare === "::"
	);
}

/**
 * How long the idle agent is watched. A process that reaches out on its own (a connection warm-up, background model
 * discovery, a version check) starts within its first seconds; what is checked is an absence over real time, which no
 * event marks, so a fake clock cannot stand in for it.
 */
const IDLE_MS = 5_000;

/** Builds the connect logger in `dir`; returns the library's path. A Linux host without `cc` fails here, not skips. */
function buildConnectLogger(dir: string): string {
	const library = path.join(dir, "connect-logger.so");
	fs.writeFileSync(path.join(dir, "connect-logger.c"), CONNECT_LOGGER_C);
	const build = Bun.spawnSync(
		["cc", "-shared", "-fPIC", "-O2", "-o", library, path.join(dir, "connect-logger.c"), "-ldl", "-lpthread"],
		{ stderr: "pipe" },
	);
	expect(build.stderr.toString()).toBe("");
	expect(build.exitCode).toBe(0);
	return library;
}

/** The lookups of outside names and the connects to outside addresses the connect logger wrote to `log`. */
function outsideContacts(log: string): string[] {
	const lines = fs.readFileSync(log, "utf8").trim().split("\n");
	// The logger was in the agent: a log with no process in it would read as a clean result.
	expect(lines.some(line => line.startsWith("start "))).toBe(true);
	return lines.filter(line => {
		const [kind, , host, port] = line.split(" ");
		if (kind === "lookup") return !isLocal(host);
		// Port 0 is glibc's address-sorting probe of a lookup already logged: a UDP connect that sends nothing.
		return kind === "connect" && port !== "0" && !isLocal(host);
	});
}

/** Starts `client`, checks it answers, leaves it idle for {@link IDLE_MS}, and stops it. */
async function idle(client: RpcClient): Promise<void> {
	try {
		await client.start();
		expect((await client.getState()).model?.provider).toBe("anthropic");
		await Bun.sleep(IDLE_MS);
	} finally {
		await client.stop();
	}
}

describe.skipIf(process.platform !== "linux")("an agent a test spawns", () => {
	let dir: string;
	let library: string;
	let log: string;
	const cli = path.join(import.meta.dir, "..", "src", "cli.ts");

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-offline-agent-"));
		library = buildConnectLogger(dir);
		log = path.join(dir, "net.log");
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("reaches no host outside this machine", async () => {
		// Spawned as the suites spawn their agents (rpc.test.ts): the test process's environment, which the test
		// preload set up, with the agent's own directories.
		await idle(
			new RpcClient({
				command: [process.execPath, cli],
				cwd: dir,
				env: {
					HOME: path.join(dir, "home"),
					XDG_CONFIG_HOME: path.join(dir, "config"),
					XDG_DATA_HOME: path.join(dir, "data"),
					XDG_CACHE_HOME: path.join(dir, "cache"),
					PI_CODING_AGENT_DIR: path.join(dir, "agent"),
					LD_PRELOAD: library,
					PI_TEST_NETLOG: log,
				},
				provider: "anthropic",
				model: "claude-sonnet-4-5",
			}),
		);
		expect(outsideContacts(log)).toEqual([]);
	}, 60_000);

	test("reaches no host outside this machine when started as production from a bare environment", async () => {
		// As cli-resume-model-fallback.test.ts and rpc-event-filter.test.ts start one: an environment built from PATH
		// and a home, without the test-runtime marker, so the agent runs its online model discovery as a user's does.
		await idle(
			new RpcClient({
				spawn: args =>
					ptree.spawn([process.execPath, cli, ...args], {
						cwd: dir,
						stdin: "pipe",
						env: {
							PATH: process.env.PATH,
							HOME: path.join(dir, "home"),
							PI_CODING_AGENT_DIR: path.join(dir, "agent"),
							LD_PRELOAD: library,
							PI_TEST_NETLOG: log,
						},
					}),
				provider: "anthropic",
				model: "claude-sonnet-4-5",
			}),
		);
		expect(outsideContacts(log)).toEqual([]);
	}, 60_000);
});
