import * as fs from "node:fs";
import * as path from "node:path";
import * as net from "node:net";
import { SQL } from "bun";
import type { Subprocess } from "bun";
import type { ReplayManifest, ReplayRole, ReplayStop, ReplayWay } from "./contracts";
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
	const answers = options.stop.answersLine
		? (() => {
				const fd = fs.openSync(options.manifest.work.path, "r");
				try {
					const bytes = Buffer.alloc(options.stop.answersLine!.bytes);
					fs.readSync(fd, bytes, 0, bytes.length, options.stop.answersLine!.start);
					const entry = JSON.parse(bytes.toString("utf8")) as { data?: { items?: unknown[] } };
					return entry.data?.items ?? [];
				} finally {
					fs.closeSync(fd);
				}
			})()
		: [];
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
 const item={kind:"message",relation:"sent_you_a_message",id:"replay-targeted-message",at:new Date(setup.at-300000).toISOString(),author:{kind:"user",id:"replay-harness"},text:"Synthetic targeted replay message.",owner:null,ref:null,href:"/agents/"+setup.sessionId+"/live",targeted:true};
 return Response.json({session_id:setup.sessionId,since:url.searchParams.get("since"),total:setup.answers.length+1,items:[item,...setup.answers]}); }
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
const refusing=Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(socket,bytes){receipt("refusing-proxy","refused",{digest:Bun.CryptoHasher.hash("sha256",bytes,"hex"),bytes:bytes.byteLength});socket.end("HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n");}}}); cleanup.push(async()=>refusing.stop(true));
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
