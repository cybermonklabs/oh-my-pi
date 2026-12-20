import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import { $, SQL } from "bun";
import type { Subprocess } from "bun";
import type { ByteRange, ReplayManifest, ReplayRole, ReplayServiceEvidence, ReplayStop, ReplayWay } from "./contracts";
import { loopbackEndpoint } from "./network-guard";

export interface ReplayServices {
	version: 1;
	listener: string;
	nats: string;
	dispatch: string;
	daemon: string;
	refusingProxy: string;
	bootTokenFile: string;
	envoyConfigFile: string;
	generation: number;
	legionRoot: string;
	postgresAdminFile: string | null;
	postgresData: string | null;
	serviceEventsFile: string;
}

export function confined(root: string, file: string): string {
	const absolute = path.resolve(file);
	if (!absolute.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error("replay-path-outside-run");
	return absolute;
}

/** The variables run.sh's `env -i` starts the replay's test process with. */
export const REPLAY_RUN_ENV_NAMES = [
	"PATH",
	"LANG",
	"HOME",
	"TMPDIR",
	"PI_CODING_AGENT_DIR",
	"OMP_CONFIG_ROOT",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"LEGION_STATE_DIR",
	"OMP_TEST_REPLAY_FILE",
	"OMP_TEST_REPLAY_WORK",
	"OMP_TEST_REPLAY_MANIFEST",
	"OMP_TEST_REPLAY_INPUT",
	"OMP_TEST_REPLAY_RUN_DIR",
	"OMP_TEST_REPLAY_AGENT_DIR",
	"OMP_TEST_REPLAY_CWD",
	"OMP_TEST_REPLAY_MEMORY_SETTINGS",
	"OMP_TEST_RESUME_EXTENSIONS",
	"OMP_TEST_REPLAY_LEGION_ROOT",
	"OMP_TEST_REPLAY_STACK_BIN",
	"OMP_TEST_REPLAY_PG_BIN",
	"OMP_TEST_REPLAY_LOCK",
	"OMP_TEST_REPLAY_CONTROL",
	"OMP_TEST_REPLAY_CONTROL_BASELINE",
	"OMP_TEST_REPLAY_GENERATED_RECEIPT",
	"OMP_TEST_RESUME_SIZE_RECEIPT",
	"OMP_TEST_REPLAY_TIMEOUT_S",
	"OMP_TEST_REPLAY_ONLY_STOPS",
	"OMP_TEST_REPLAY_RSS_LIMIT_MIB",
	"OMP_TEST_REPLAY_JJ_DIR",
	"OMP_TEST_REPLAY_DIAGNOSE",
] as const;

/** run.sh's variables that name directories of the run's own. */
const REPLAY_RUN_DIRECTORIES: readonly string[] = [
	"HOME",
	"TMPDIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	"LEGION_STATE_DIR",
];

/**
 * The environment this process started with, as the kernel keeps it (`/proc/self/environ`): the test runner, its
 * preload and the modules it loads set and remove names of their own after that, which `process.env` shows.
 */
export function replayStartEnvironment(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const entry of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
		const at = entry.indexOf("=");
		if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1);
	}
	return env;
}

/**
 * The names in `env` a replay's test process must not start with, sorted: each outside run.sh's list, and each of
 * run.sh's run-owned directories that lies outside `runDir`. A replay started from the pod's shell instead of run.sh
 * carries the pod's settings to every process it starts.
 */
export function refusedReplayEnvironment(env: Readonly<Record<string, string | undefined>>, runDir: string): string[] {
	const allowed = new Set<string>(REPLAY_RUN_ENV_NAMES);
	const root = `${path.resolve(runDir)}${path.sep}`;
	return Object.keys(env)
		.filter(
			name =>
				!allowed.has(name) ||
				(REPLAY_RUN_DIRECTORIES.includes(name) && !`${path.resolve(env[name] ?? "")}${path.sep}`.startsWith(root)),
		)
		.sort();
}

/** Whether another holder has `lockFile`'s exclusive flock, as run.sh's `flock -x` does: a non-blocking attempt fails. */
export async function replayLockHeld(lockFile: string): Promise<boolean> {
	const attempt = await $`flock -n -E 75 ${lockFile} true`.quiet().nothrow();
	return attempt.exitCode === 75;
}

/**
 * OMP_TEST_REPLAY_DIAGNOSE=1 as the runner process reads it: the run keeps raw error text and stderr, which can quote
 * session content, in its directory. Development only; a final run refuses it.
 */
export function replayDiagnose(): boolean {
	return process.env.OMP_TEST_REPLAY_DIAGNOSE === "1";
}

/**
 * What a run keeps of an error: its class name, a code that holds no session content (the error's own upper-case
 * system code, such as ENOENT, or the harness code its message starts with) and its message's digest; its message and
 * stack, which can quote session content, only under `diagnose` (`replayDiagnose`).
 */
export function replayErrorRecord(
	error: unknown,
	diagnose: boolean,
): { name: string; code: string | null; messageDigest: string; message?: string; stack?: string } {
	const message = error instanceof Error ? error.message : String(error);
	const own = error instanceof Error ? Reflect.get(error, "code") : undefined;
	const code =
		typeof own === "string" && /^[A-Z][A-Z0-9_]*$/.test(own)
			? own
			: (/^(replay-[a-z]+(?:-[a-z]+)*)(?::|$)/.exec(message)?.[1] ?? null);
	return {
		name: error instanceof Error ? error.name : "Error",
		code,
		messageDigest: new Bun.CryptoHasher("sha256").update(message).digest("hex"),
		...(diagnose && { message, stack: error instanceof Error ? (error.stack ?? "") : "" }),
	};
}

/**
 * The answers list the session recorded before the stop: the items of the structured snapshot (`data.snapshot.items`,
 * pi-envoy's `AnswersSent.snapshot`) on the `envoy-answers-sent` line the build chose; none where it chose none.
 */
export function recordedAnswers(workFile: string, line: ByteRange | null): unknown[] {
	if (!line) return [];
	const fd = fs.openSync(workFile, "r");
	try {
		const bytes = Buffer.alloc(line.bytes);
		if (fs.readSync(fd, bytes, 0, bytes.length, line.start) !== bytes.length)
			throw new Error("replay-answers-line-incomplete");
		const entry = JSON.parse(bytes.toString("utf8")) as { data?: { snapshot?: { items?: unknown } } };
		const items = entry.data?.snapshot?.items;
		if (!Array.isArray(items)) throw new Error("replay-answers-snapshot-missing");
		return items;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The Dispatch stand-in's answer to an answers read: the invented message targeted at the session, sent five minutes
 * before the stop's clock, then the recorded list. How many recorded items it served, with their digest, goes to
 * `eventsFile` (`readReplayServiceEvidence` reads it).
 */
export function replayAnswersRead(
	setup: { sessionId: string; at: number; answers: readonly unknown[] },
	since: string | null,
	eventsFile: string,
): { session_id: string; since: string | null; total: number; items: readonly unknown[] } {
	const invented = {
		kind: "message",
		relation: "sent_you_a_message",
		id: "replay-targeted-message",
		at: new Date(setup.at - 300_000).toISOString(),
		author: { kind: "user", id: "replay-harness" },
		text: "Synthetic targeted replay message.",
		owner: null,
		ref: null,
		href: `/agents/${setup.sessionId}/live`,
		targeted: true,
	};
	const items = [invented, ...setup.answers];
	const recorded = items.slice(1);
	const answers = {
		count: recorded.length,
		sha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(recorded)).digest("hex"),
	};
	fs.appendFileSync(eventsFile, `${JSON.stringify({ service: "dispatch", answers })}\n`);
	return { session_id: setup.sessionId, since, total: items.length, items };
}

/**
 * A proxy that answers each connection's first bytes with 403. Each refusal goes to `eventsFile` by the digest and
 * length of those bytes (`readReplayServiceEvidence` reads it).
 */
export function startRefusingProxy(eventsFile: string): { port: number; stop(): void } {
	const refused = new WeakSet<object>();
	const listener = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			data(socket, bytes) {
				if (refused.has(socket)) return;
				refused.add(socket);
				const refusal = {
					digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
					bytes: bytes.byteLength,
				};
				fs.appendFileSync(eventsFile, `${JSON.stringify({ service: "refusing-proxy", refusal })}\n`);
				socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
			},
		},
	});
	return { port: listener.port, stop: () => listener.stop(true) };
}

/** What a way's services recorded in `file` (`ReplayServices.serviceEventsFile`); null where it cannot be read whole. */
export function readReplayServiceEvidence(runDir: string, file: string): ReplayServiceEvidence | null {
	try {
		const evidence: ReplayServiceEvidence = { proxyRefusals: [], answers: [] };
		for (const line of fs.readFileSync(confined(runDir, file), "utf8").split("\n")) {
			if (!line) continue;
			const record = JSON.parse(line) as {
				refusal?: ReplayServiceEvidence["proxyRefusals"][number];
				answers?: ReplayServiceEvidence["answers"][number];
			};
			if (record.refusal) evidence.proxyRefusals.push(record.refusal);
			if (record.answers) evidence.answers.push(record.answers);
		}
		return evidence;
	} catch {
		return null;
	}
}

export function isolatedEnv(root: string): Record<string, string> {
	const locations: Record<string, string> = {
		HOME: "home",
		TMPDIR: "tmp",
		PI_CODING_AGENT_DIR: "agent",
		OMP_CONFIG_ROOT: "omp",
		XDG_CONFIG_HOME: "xdg/config",
		XDG_DATA_HOME: "xdg/data",
		XDG_STATE_HOME: "xdg/state",
		XDG_CACHE_HOME: "xdg/cache",
		LEGION_STATE_DIR: "legion-state",
		DISPATCH_STATE_DIR: "dispatch-state",
	};
	const env: Record<string, string> = {
		PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
		LANG: "C.UTF-8",
		NO_COLOR: "1",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
	};
	for (const [key, relative] of Object.entries(locations)) {
		env[key] = path.join(root, relative);
		fs.mkdirSync(env[key]!, { recursive: true, mode: 0o700 });
	}
	return env;
}

export function roleEnvironment(role: ReplayRole, services: ReplayServices, cwd: string): Record<string, string> {
	const env: Record<string, string> = {
		LEGION_ROLE: role.role,
		LEGION_PROJECT: role.project,
		LEGION_GENERATION: String(services.generation),
		LEGION_DAEMON_URL: services.daemon,
		LEGION_BOOT_TOKEN_FILE: services.bootTokenFile,
		LEGION_WORKSPACE: cwd,
		LEGION_ROLE_PROFILE: "rebuilt",
		ENVOY_MACHINE_ID: "replay-machine",
		ENVOY_CONFIG_FILE: services.envoyConfigFile,
		OMP_SESSION_EXCLUSIVE: "1",
	};
	if (role.controller) {
		env.LEGION_CONTROLLER = "1";
		env.LEGION_SLACK_CHANNELS = "";
	} else {
		if (!role.issue || !role.tree) throw new Error("recorded-role-metadata-missing");
		env.LEGION_ISSUE = role.issue;
		env.LEGION_TREE = role.tree;
	}
	return env;
}

export async function startReplayPostgres(
	runDir: string,
	binDir: string,
): Promise<{ adminFile: string; data: string; template: string; stop(): Promise<void> }> {
	const root = confined(runDir, path.join(runDir, "postgres"));
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const data = path.join(root, "data");
	// Each replay starts its server on a new data directory. An earlier run's is removed unless its server still
	// runs; a run that was killed leaves its postmaster.pid naming a process that no longer exists.
	if (fs.existsSync(data)) {
		const pidFile = path.join(data, "postmaster.pid");
		if (fs.existsSync(pidFile)) {
			const pid = Number(fs.readFileSync(pidFile, "utf8").split("\n")[0]);
			let running = true;
			try {
				process.kill(pid, 0);
			} catch {
				running = false;
			}
			if (running) throw new Error("replay-postgres-data-in-use");
		}
		fs.rmSync(data, { recursive: true, force: true });
	}
	const env = isolatedEnv(root);
	const log = fs.openSync(path.join(root, "postgres.log"), "a", 0o600);
	const initialize = Bun.spawn(
		[path.join(binDir, "initdb"), "-D", data, "--no-locale", "--encoding=UTF8", "--auth=trust", "--username=replay"],
		{ cwd: root, env, stdio: ["ignore", log, log] },
	);
	if ((await initialize.exited) !== 0) {
		fs.closeSync(log);
		throw new Error("replay-postgres-init-failed");
	}
	const socket = net.createServer();
	const listening = Promise.withResolvers<void>();
	socket.listen(0, "127.0.0.1", listening.resolve);
	await listening.promise;
	const address = socket.address();
	if (!address || typeof address === "string") throw new Error("replay-postgres-port-missing");
	const port = address.port;
	const released = Promise.withResolvers<void>();
	socket.close(() => released.resolve());
	await released.promise;
	const child = Bun.spawn(
		[
			path.join(binDir, "postgres"),
			"-D",
			data,
			"-h",
			"127.0.0.1",
			"-p",
			String(port),
			"-k",
			root,
			"-c",
			"ssl=off",
			"-c",
			"max_connections=12",
			"-c",
			"shared_buffers=32MB",
		],
		{ cwd: root, env, stdio: ["ignore", log, log] },
	);
	fs.closeSync(log);
	const dsn = `postgres://replay@127.0.0.1:${port}/postgres?sslmode=disable`;
	const admin = new SQL(dsn, { max: 1, connectionTimeout: 1 });
	const deadline = performance.now() + 30_000;
	try {
		for (;;) {
			if (child.exitCode !== null) throw new Error("replay-postgres-start-exited");
			try {
				await admin.unsafe("SELECT 1");
				break;
			} catch {
				if (performance.now() >= deadline) throw new Error("replay-postgres-not-ready");
				await Bun.sleep(50);
			}
		}
		await admin.unsafe("CREATE DATABASE replay_seed");
		await admin.end();
		const adminFile = path.join(root, "admin-dsn");
		await Bun.write(adminFile, dsn);
		fs.chmodSync(adminFile, 0o600);
		return {
			adminFile,
			data,
			template: "replay_seed",
			async stop() {
				child.kill("SIGTERM");
				await child.exited;
				fs.rmSync(data, { recursive: true, force: true });
			},
		};
	} catch {
		await admin.end();
		child.kill("SIGTERM");
		await child.exited;
		throw new Error("replay-postgres-start-failed");
	}
}

async function waitFile(file: string, child: Subprocess): Promise<void> {
	const deadline = performance.now() + 60_000;
	while (!fs.existsSync(file)) {
		if (child.exitCode !== null || child.signalCode !== null) throw new Error("replay-service-launch-exited");
		if (performance.now() >= deadline) throw new Error("replay-service-launch-timeout");
		await Bun.sleep(25);
	}
}

/**
 * One way's service stack. Each way of a stop gets a fresh one, so the full way never meets the listener and
 * NATS state (session rows, role claims and their release) that the partial way left behind.
 */
export async function startReplayServices(options: {
	runDir: string;
	legionRoot: string;
	binDir: string;
	manifest: ReplayManifest;
	stop: ReplayStop;
	way: ReplayWay;
	postgres: { adminFile: string; data: string } | null;
}): Promise<{ config: ReplayServices; file: string; stop(): Promise<void> }> {
	const root = confined(options.runDir, path.join(options.runDir, `services-${options.stop.k}-${options.way}`));
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	for (const name of ["natsd", "fixturebuckets", "listener"]) {
		fs.accessSync(path.join(options.binDir, name), fs.constants.X_OK);
	}
	const packageRoot = path.resolve(options.legionRoot, "packages");
	const stackHelper = path.join(packageRoot, "envoy-client/test/envoy-stack.ts");
	const standinHelper = path.join(packageRoot, "pi-shared/test/omp-harness.ts");
	const natsModule = Bun.resolveSync("nats", path.join(packageRoot, "envoy-client"));
	const resultFile = path.join(root, "addresses.json");
	const failureFile = path.join(root, "services-failure.txt");
	const source = path.join(root, "services-host.ts");
	const setupFile = path.join(root, "setup.json");
	const answers = recordedAnswers(options.manifest.work.path, options.stop.answersLine);
	const setup = {
		root,
		resultFile,
		failureFile,
		sessionId: options.manifest.sessionId,
		role: options.stop.role,
		at: options.stop.resumeAt,
		answers,
		packageRoot,
		// The listener draws its stream's identity at random when it creates ENVOY_NOTIFICATIONS, and each way gets a
		// fresh stack, so the identity the session's consumer state records is fixed by the stop instead.
		streamId: new Bun.CryptoHasher("sha256")
			.update(`replay-envoy-stream:${options.stop.k}`)
			.digest("hex")
			.slice(0, 32),
	};
	await Bun.write(setupFile, JSON.stringify(setup));
	// The helper import is static in a confined launcher, so its module-local binary selection sees the clean environment.
	await Bun.write(
		source,
		`import { startEnvoyStack } from ${JSON.stringify(stackHelper)};
import { serveStandin } from ${JSON.stringify(standinHelper)};
import { connect } from ${JSON.stringify(natsModule)};
import { replayAnswersRead, startRefusingProxy } from ${JSON.stringify(import.meta.path)};
import * as fs from "node:fs";
import * as path from "node:path";
const setup = await Bun.file(${JSON.stringify(setupFile)}).json();
const cleanup = [];
const events = path.join(setup.root, "service-events.jsonl");
const receipt = (service, route, body) => fs.appendFileSync(events, JSON.stringify({service, routeDigest:Bun.CryptoHasher.hash("sha256", route,"hex"),bodyDigest:Bun.CryptoHasher.hash("sha256",JSON.stringify(body),"hex")})+"\\n");
const stackRoot=path.join(setup.root,"envoy"); fs.mkdirSync(stackRoot);
const env = { ...process.env, HOME:path.join(stackRoot,"home"), TMPDIR:path.join(stackRoot,"tmp") }; delete env.LEGION_ENVOY_STACK_BIN;
fs.mkdirSync(env.HOME,{recursive:true}); fs.mkdirSync(env.TMPDIR,{recursive:true});
const stack=await startEnvoyStack({work:stackRoot, listenerEnv:env}); cleanup.push(()=>stack.stop());
const onStream=async use=>{const nc=await connect({servers:[stack.natsUrl],name:"replay-services"}); try{return await use(await nc.jetstreamManager());}finally{await nc.close();}};
const streamId=()=>onStream(async jsm=>(await jsm.streams.info("ENVOY_NOTIFICATIONS")).config.metadata?.envoy_stream_id);
await onStream(async jsm=>{const {config}=await jsm.streams.info("ENVOY_NOTIFICATIONS"); await jsm.streams.update("ENVOY_NOTIFICATIONS",{metadata:{...config.metadata,envoy_stream_id:setup.streamId}});});
if(await streamId()!==setup.streamId){ fs.writeFileSync(setup.failureFile,"replay-envoy-stream-id-replaced",{mode:0o600}); for(const close of cleanup.reverse()) await close(); process.exit(1); }
const bootTokenFile=path.join(setup.root,"boot-token"); await Bun.write(bootTokenFile,"replay-boot"); fs.chmodSync(bootTokenFile,0o600);
const dispatch=serveStandin(cleanup,(url,body,request)=>{ receipt("dispatch",url.pathname,body);
 if(request.method==="GET" && /^\\/api\\/v1\\/agents\\/[^/]+\\/answers$/.test(url.pathname)) {
 return Response.json(replayAnswersRead(setup,url.searchParams.get("since"),events)); }
 if(request.method==="GET" && url.pathname==="/api/v1/asks/open") return Response.json({session_id:"",as_of:new Date(setup.at).toISOString(),opened_since:false,count:0,waiting_on_human:0,waiting_on_agent:0,asks:[]});
 return Response.json({error:"unregistered-fixture-route"},{status:404}); });
const registered=await Bun.file(path.join(setup.packageRoot,"contracts/fixtures/daemon-api/register.json")).json();
const record=await Bun.file(path.join(setup.packageRoot,"contracts/fixtures/daemon-api/issue-record.json")).json();
const controllerRecord=await Bun.file(path.join(setup.packageRoot,"contracts/fixtures/daemon-api/controller-record.json")).json().catch(()=>null);
let contract=0;
const daemon=serveStandin(cleanup,(url,body,request)=>{ receipt("daemon",url.pathname,body);
 const stated=Number(request.headers.get("Legion-Plugin-Contract")); if(Number.isInteger(stated)&&stated>0) contract=stated;
 if(request.method==="GET" && url.pathname==="/healthz") return Response.json({project:setup.role.project});
 if(request.method==="POST" && url.pathname==="/legion/v1/claims/register") return Response.json({...registered,claimToken:"replay-claim",secret:"replay-secret",tree:setup.role.tree,issue:setup.role.issue,role:setup.role.role,generation:1,promptAgents:[]});
 if(request.method==="POST" && ["/legion/v1/claims/ready","/legion/v1/claims/activity"].includes(url.pathname)) return new Response(null,{status:204});
 if(request.method==="POST" && url.pathname==="/legion/v1/claims/owed") return Response.json({owes:false,work:""});
 if(request.method==="POST" && url.pathname==="/legion/v1/claims/turn-outcome") return Response.json({refusedRun:0,failed:false});
 if(request.method==="GET" && /^\\/legion\\/v1\\/issues\\/[^/]+\\/record$/.test(url.pathname)) return Response.json({...record,key:setup.role.issue,tree:setup.role.tree,phase:"accepting"});
 if(setup.role.controller && request.method==="GET" && url.pathname==="/legion/v1/controller/record" && controllerRecord) return Response.json(controllerRecord);
 return Response.json({error:"unregistered-fixture-route"},{status:404}); },{responseHeaders:()=>({"Legion-Daemon-Contract":String(contract)})});
const refusing=startRefusingProxy(events); cleanup.push(async()=>refusing.stop());
const envoyConfigFile=path.join(setup.root,"envoy.json"); await Bun.write(envoyConfigFile,JSON.stringify({dispatch:{enabled:true,serverUrl:dispatch.base,token:"replay-dispatch"},envoy:{enabled:true,url:stack.envoyUrl,natsUrls:[stack.natsUrl],inbound:"nats",natsAuth:"none"}}));
await Bun.write(setup.resultFile,JSON.stringify({version:1,listener:stack.envoyUrl,nats:stack.natsUrl,dispatch:dispatch.base,daemon:daemon.base,refusingProxy:"http://127.0.0.1:"+refusing.port,bootTokenFile,envoyConfigFile,generation:1,legionRoot:path.dirname(setup.packageRoot),postgresAdminFile:null,postgresData:null,serviceEventsFile:events}));
let stopping=false; const stop=async check=>{if(stopping)return;stopping=true;
 if(check){ const id=await streamId().catch(()=>null); if(id!==setup.streamId) fs.writeFileSync(setup.failureFile,id===null?"replay-envoy-stream-id-unread":"replay-envoy-stream-id-replaced",{mode:0o600}); }
 for(const close of cleanup.reverse())await close();process.exit(0);}; process.on("SIGTERM",()=>void stop(true));
setInterval(()=>{if(stack.exited())void stop(false);},1000);
`,
	);
	const env = {
		...isolatedEnv(root),
		LEGION_ENVOY_STACK_BIN: path.resolve(options.binDir),
		LEGION_PROOF_DEADLINE_MS: String(Date.now() + 120_000),
	};
	const log = fs.openSync(path.join(root, "services.log"), "a", 0o600);
	const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", source], {
		env,
		cwd: root,
		stdio: ["ignore", log, log],
	});
	fs.closeSync(log);
	try {
		await waitFile(resultFile, child);
		const config = (await Bun.file(resultFile).json()) as ReplayServices;
		for (const value of [config.listener, config.nats, config.dispatch, config.daemon, config.refusingProxy])
			loopbackEndpoint(value);
		if (options.postgres) {
			config.postgresAdminFile = options.postgres.adminFile;
			config.postgresData = options.postgres.data;
			await Bun.write(resultFile, JSON.stringify(config));
		}
		return {
			config,
			file: resultFile,
			async stop() {
				child.kill("SIGTERM");
				await child.exited;
				if (fs.existsSync(failureFile)) throw new Error(fs.readFileSync(failureFile, "utf8"));
			},
		};
	} catch {
		child.kill("SIGTERM");
		await child.exited;
		if (fs.existsSync(failureFile)) throw new Error(fs.readFileSync(failureFile, "utf8"));
		throw new Error("replay-services-start-failed");
	}
}
