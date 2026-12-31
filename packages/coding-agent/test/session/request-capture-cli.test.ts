import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../../src/session/session-entries";
import { answer, GATEWAY, gatewayModelsYml } from "../helpers/anthropic-gateway";

const MODEL = "claude-opus-5-5";
const KEY = `sk-proj-${"A1b2".repeat(11)}`;
const DESTINATION = "gs://capture-fixture/fixtures";
const CLOUD_TOKEN = "test-cloud-token";

function intercept(afterManifest?: () => Promise<void>) {
	const objects = new Map<string, Buffer>();
	const sent: { pathname: string; body: Buffer; headers: Record<string, string> }[] = [];
	let directMetadataRequests = 0;
	let metadataDenied = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.startsWith("/computeMetadata/")) {
				directMetadataRequests++;
				return metadataDenied
					? new Response(null, { status: 403 })
					: Response.json(
							{ access_token: CLOUD_TOKEN, expires_in: 300 },
							{ headers: { "Metadata-Flavor": "Google" } },
						);
			}
			if (url.pathname === "/storage/v1/b/capture-fixture/o") {
				const prefix = url.searchParams.get("prefix");
				if (!prefix || request.headers.get("authorization") !== `Bearer ${CLOUD_TOKEN}`)
					return new Response(null, { status: 403 });
				return Response.json({
					items: Array.from(objects, ([name, body]) => ({
						name,
						size: String(body.length),
						timeCreated: new Date().toISOString(),
					})).filter(item => item.name.startsWith(prefix)),
				});
			}
			if (url.pathname.startsWith("/storage/v1/b/capture-fixture/o/")) {
				const name = decodeURIComponent(url.pathname.slice("/storage/v1/b/capture-fixture/o/".length));
				const body = objects.get(name);
				return body
					? Response.json({ name, size: String(body.length), timeCreated: new Date().toISOString() })
					: new Response(null, { status: 404 });
			}
			if (url.pathname === "/upload/storage/v1/b/capture-fixture/o") {
				const name = url.searchParams.get("name");
				if (
					!name ||
					request.headers.get("authorization") !== `Bearer ${CLOUD_TOKEN}` ||
					url.searchParams.get("ifGenerationMatch") !== "0"
				) {
					return new Response(null, { status: 403 });
				}
				if (objects.has(name)) return new Response(null, { status: 412 });
				objects.set(name, Buffer.from(await request.arrayBuffer()));
				if (name.includes("/turns/") && afterManifest) await afterManifest();
				return Response.json({ name });
			}
			if (request.method === "POST" && url.pathname.endsWith("/messages")) {
				sent.push({
					pathname: url.pathname,
					body: Buffer.from(await request.arrayBuffer()),
					headers: Object.fromEntries(request.headers),
				});
				return answer(1);
			}
			return Response.json({ data: [] });
		},
	});
	return {
		server,
		objects,
		sent,
		get directMetadataRequests() {
			return directMetadataRequests;
		},
		denyMetadata: (denied = true) => {
			metadataDenied = denied;
		},
	};
}

async function runSession(
	root: string,
	endpoint: string,
	enabled: boolean,
	inject: string,
	options: {
		hook?: string;
		metadataHost?: string;
		credential?: string;
		resume?: string;
		resumeFile?: string;
		opaque?: boolean;
		fileReference?: boolean;
		brokenLease?: boolean;
		project?: string;
		/** Headers models.yml adds to every request of the provider. */
		providerHeaders?: Record<string, string>;
		/** More user settings, appended to config.yml. */
		config?: string;
		env?: Record<string, string>;
		onSpawn?: (kill: () => Promise<number>) => void;
	} = {},
) {
	const sessions = path.join(root, "sessions");
	const extension = path.join(root, "fixture.ts");
	const preload = path.join(root, "object-fixture.ts");
	const origin = new URL(endpoint).origin;
	await fs.mkdir(root, { recursive: true });
	const leasePath = path.join(root, "unusable-lease");
	if (options.brokenLease) await Bun.write(leasePath, "not a directory");
	await Bun.write(
		path.join(root, "config.yml"),
		`session:\n  captureProviderRequests: ${enabled}\n  providerCaptureDestination: ${DESTINATION}\n${options.config ?? ""}`,
	);
	const project = path.join(root, "project");
	if (options.project !== undefined) await Bun.write(path.join(project, ".omp", "config.yml"), options.project);
	await Bun.write(
		path.join(root, "models.yml"),
		gatewayModelsYml()
			.replace(GATEWAY, endpoint)
			.replace("gateway-test-key", options.credential ?? KEY)
			.replace(
				"    auth: apiKey\n",
				`    auth: apiKey\n${
					options.providerHeaders
						? `    headers:\n${Object.entries(options.providerHeaders)
								.map(([name, value]) => `      ${name}: ${JSON.stringify(value)}\n`)
								.join("")}`
						: ""
				}`,
			),
	);
	await Bun.write(
		extension,
		`${options.hook ?? ""}
export default pi => {
  pi.on("before_provider_request", event => ({...event.payload, metadata: {user_id: ${JSON.stringify(inject)}}${options.opaque ? ', messages: [{role: "user", content: [{type: "image", source: {type: "base64", media_type: "image/png", data: "c3ludGhldGlj"}}]}]' : ""}${options.fileReference ? ', contents: [{parts: [{fileData: {fileUri: "https://example.invalid/private-fixture", mimeType: "image/png"}}]}]' : ""}}));
  ${options.hook ? 'pi.on("after_provider_response", nested);' : ""}
};`,
	);
	await Bun.write(
		preload,
		`
const actual = globalThis.fetch;
globalThis.fetch = Object.assign((input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === 'storage.googleapis.com' || url.hostname === 'metadata.google.internal') {
    return actual(new URL(url.pathname+url.search, ${JSON.stringify(origin)}), init);
  }
  return actual(input, init);
}, {preconnect: actual.preconnect});`,
	);
	const child = Bun.spawn(
		[
			process.execPath,
			"--preload",
			preload,
			path.join(import.meta.dir, "../../src/cli.ts"),
			"--session-dir",
			sessions,
			...(options.resume ? ["--session-id", options.resume] : []),
			...(options.resumeFile ? ["--resume", options.resumeFile, "--resume-in-cwd"] : []),
			"--no-extensions",
			"--extension",
			extension,
			"--no-skills",
			"--no-rules",
			"--no-lsp",
			"--tools",
			"read",
			"--model",
			`anthropic/${MODEL}`,
			"-p",
			"Reply once.",
		],
		{
			cwd: options.project === undefined ? root : project,
			env: {
				PATH: process.env.PATH,
				HOME: root,
				TERM: "dumb",
				PI_CODING_AGENT_DIR: root,
				OMP_SESSION_STORAGE: "file",
				...(options.metadataHost === undefined ? {} : { GCE_METADATA_HOST: options.metadataHost }),
				...(options.brokenLease ? { PI_TEST_SESSION_OWNERS_DIR: leasePath } : {}),
				...options.env,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	options.onSpawn?.(async () => {
		child.kill("SIGKILL");
		return await child.exited;
	});
	const [output, errors, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (options.onSpawn) return { status: undefined, sessionId: "", interrupted: exit === 137 };
	expect(exit, errors).toBe(0);
	expect(output).toContain("seen 1");
	const files = (await fs.readdir(sessions, { recursive: true })).filter(name => name.endsWith(".jsonl"));
	expect(files).toHaveLength(1);
	const journal = Bun.JSONL.parse(await Bun.file(path.join(sessions, files[0]!)).text()) as {
		type: string;
		id: string;
		message?: {
			role: string;
			requestCapture?: { status: string; turnId?: string; manifest?: string; reason?: string };
		};
	}[];
	const turns = journal.filter(row => row.type === "message" && row.message?.role === "assistant");
	expect(turns).toHaveLength(options.resume ? 2 : 1);
	return { sessionId: journal.find(row => row.type === "session")!.id, status: turns.at(-1)!.message!.requestCapture };
}

test.each([
	["legacy ID", "synthetic-legacy-id", "safe request", undefined],
	["UUIDv4", "00000000-0000-4000-8000-000000000001", "safe request", undefined],
	["legacy ID and a credential", "synthetic-legacy-id", KEY, "credential-match"],
])(
	"a resumed header with a %s still answers without writing capture objects",
	async (_label, sessionId, inject, expectedStop) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-invalid-session-id-"));
		const fixture = intercept();
		try {
			const resumeFile = path.join(root, "sessions", "fixture.jsonl");
			await fs.mkdir(path.dirname(resumeFile));
			const timestamp = new Date().toISOString();
			const header = { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd: root };
			const savedMessage = {
				type: "message",
				id: "fixture",
				parentId: null,
				timestamp,
				message: { role: "user", content: "Synthetic saved turn.", timestamp: Date.parse(timestamp) },
			};
			await Bun.write(resumeFile, `${JSON.stringify(header)}\n${JSON.stringify(savedMessage)}\n`);

			const turn = await runSession(root, fixture.server.url.origin, true, inject!, { resumeFile });
			expect(turn.sessionId).toBe(sessionId);
			expect(fixture.sent).toHaveLength(1);
			expect(fixture.objects.size).toBe(0);
			expect(turn.status).toEqual({ status: "UNCAPTURED", reason: "invalid-capture-session-id" });
			const persisted = (
				Bun.JSONL.parse(await Bun.file(resumeFile).text()) as {
					type: string;
					requestCaptureStop?: string;
					requestCaptureDestination?: string;
				}[]
			).find(row => row.type === "session");
			expect(persisted).toBeDefined();
			expect(persisted?.requestCaptureStop).toBe(expectedStop);
			expect(persisted?.requestCaptureDestination).toBeUndefined();
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

function readCapture(objects: Map<string, Buffer>, manifest: string) {
	const key = new URL(manifest).pathname.slice(1);
	const item = objects.get(key);
	expect(item).toBeDefined();
	const record = JSON.parse(item!.toString()) as {
		version: number;
		chunks: string[];
		bodySha256: string;
		headers: Record<string, string>;
	};
	const prefix = key.slice(0, key.indexOf("turns/"));
	const body = Buffer.concat(
		record.chunks.map(hash => {
			const chunk = objects.get(`${prefix}chunks/${hash}`)!;
			expect(Bun.CryptoHasher.hash("sha256", chunk, "hex")).toBe(hash);
			return chunk;
		}),
	);
	expect(Bun.CryptoHasher.hash("sha256", body, "hex")).toBe(record.bodySha256);
	return { body, record };
}

test(
	"CLI capture is opt-in, byte-exact after extension rewrites, and does not reuse a nested session's bytes",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-cli-"));
		const fixture = intercept();
		try {
			const endpoint = fixture.server.url.origin;
			const off = await runSession(path.join(root, "off"), endpoint, false, "off request");
			expect(off.status).toBeUndefined();
			expect(fixture.objects.size).toBe(0);
			const nested = path.join(root, "nested");
			await fs.mkdir(nested);
			await Bun.write(path.join(nested, "config.yml"), "session:\n  captureProviderRequests: false\n");
			await Bun.write(
				path.join(nested, "models.yml"),
				gatewayModelsYml().replace(GATEWAY, endpoint).replace("gateway-test-key", KEY),
			);
			const hook = `
import { createAgentSession } from ${JSON.stringify(path.join(import.meta.dir, "../../src/sdk.ts"))};
import { Settings } from ${JSON.stringify(path.join(import.meta.dir, "../../src/config/settings.ts"))};
import { SessionManager } from ${JSON.stringify(path.join(import.meta.dir, "../../src/session/session-manager.ts"))};
async function nested(_event, ctx) {
 const cwd = ${JSON.stringify(nested)};
 const settings = await Settings.loadReadOnly({cwd,agentDir:cwd});
 const { session } = await createAgentSession({cwd,agentDir:cwd,settings,model:ctx.model,getApiKey:async()=>${JSON.stringify(KEY)},
  sessionManager:SessionManager.inMemory(cwd),disableExtensionDiscovery:true,promptTemplates:[],slashCommands:[],enableMCP:false,enableLsp:false,skipPythonPreflight:true});
 try { await session.prompt("Nested request only."); } finally { await session.dispose(); }
}`;
			const on = await runSession(path.join(root, "on"), endpoint, true, "extension changed this", { hook });
			expect(fixture.sent).toHaveLength(3);
			expect(fixture.sent[1]!.body.compare(fixture.sent[2]!.body)).not.toBe(0);
			expect(on.status?.status).toBe("CAPTURED");
			expect(on.status?.manifest).toBe(`${DESTINATION}/${on.sessionId}/turns/${on.status?.turnId}.json`);
			const { body, record } = readCapture(fixture.objects, on.status!.manifest!);
			expect(body.compare(fixture.sent[1]!.body)).toBe(0);
			expect(JSON.parse(body.toString()).metadata.user_id).toBe("extension changed this");
			expect(record.version).toBe(1);
			expect(Object.keys(record.headers).sort()).toEqual(["anthropic-beta", "anthropic-version", "content-type"]);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"a matched credential blocks this turn and later turns even when cloud writes fail",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-credential-"));
		const fixture = intercept();
		const cwd = path.join(root, "first");
		try {
			const endpoint = fixture.server.url.origin;
			fixture.denyMetadata();
			const first = await runSession(
				cwd,
				endpoint,
				true,
				String.raw`Authorization\u003a Basic ZmFrZXVzZXI6ZmFrZXZhbHVl`,
			);
			expect(first.status).toEqual({ status: "UNCAPTURED", reason: "secret:authorization" });
			fixture.denyMetadata(false);
			const next = await runSession(cwd, endpoint, true, "clean later request", { resume: first.sessionId });
			expect(next.status).toEqual({ status: "UNCAPTURED", reason: "credential-match" });
			expect(fixture.sent).toHaveLength(2);
			expect(fixture.objects.size).toBe(0);
			fixture.denyMetadata();
			const absent = await runSession(
				path.join(root, "grant"),
				endpoint,
				true,
				"ordinary request without cloud access",
			);
			expect(absent.status).toEqual({ status: "UNCAPTURED", reason: "capture-store-unavailable" });
			expect(fixture.sent).toHaveLength(3);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"a refusing metadata relay leaves the turn uncaptured without trying direct metadata",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-metadata-relay-refusal-"));
		const fixture = intercept();
		const relayRequests: { path: string; method: string; flavor: string | null }[] = [];
		const relay = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				relayRequests.push({
					path: new URL(request.url).pathname,
					method: request.method,
					flavor: request.headers.get("Metadata-Flavor"),
				});
				return new Response(null, { status: 403 });
			},
		});
		try {
			const turn = await runSession(root, fixture.server.url.origin, true, "safe request", {
				metadataHost: relay.url.host,
			});
			expect(fixture.sent).toHaveLength(1);
			expect(fixture.directMetadataRequests).toBe(0);
			expect(relayRequests).toEqual([
				{
					path: "/computeMetadata/v1/instance/service-accounts/default/token",
					method: "GET",
					flavor: "Google",
				},
			]);
			expect(fixture.objects.size).toBe(0);
			expect(turn.status).toEqual({ status: "UNCAPTURED", reason: "capture-store-unavailable" });
		} finally {
			relay.stop(true);
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 120_000 },
);

test(
	"an opaque provider attachment is sent but never stored in a capture",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-attachment-"));
		const fixture = intercept();
		try {
			const result = await runSession(root, fixture.server.url.origin, true, "safe fixture", { opaque: true });
			expect(fixture.sent).toHaveLength(1);
			expect(fixture.sent[0]!.body.toString()).toContain("c3ludGhldGlj");
			expect(result.status).toEqual({ status: "UNCAPTURED", reason: "opaque attachment" });
			expect(fixture.objects.size).toBe(0);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"a process killed after object creation leaves no captured journal turn",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-interrupt-"));
		let kill: (() => Promise<number>) | undefined;
		const fixture = intercept(async () => {
			if (!kill) throw new Error("manifest was written before the process handle was installed");
			await kill();
		});
		try {
			const result = await runSession(root, fixture.server.url.origin, true, "interrupted fixture", {
				onSpawn: terminate => {
					kill = terminate;
				},
			});
			expect(result.interrupted).toBe(true);
			expect(fixture.sent).toHaveLength(1);
			const manifests = [...fixture.objects.keys()].filter(name => name.includes("/turns/"));
			expect(manifests).toHaveLength(1);
			const sessions = path.join(root, "sessions");
			const files = await fs.readdir(sessions, { recursive: true }).catch(error => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			for (const file of files.filter(name => name.endsWith(".jsonl"))) {
				const text = await Bun.file(path.join(sessions, file)).text();
				expect(text).not.toContain(`gs://capture-fixture/${manifests[0]}`);
				expect(text).not.toMatch(/"requestCapture"\s*:\s*\{\s*"status"\s*:\s*"CAPTURED"/);
			}
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"an opaque Gemini file reference is refused even without inline bytes",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-file-uri-"));
		const fixture = intercept();
		try {
			const result = await runSession(root, fixture.server.url.origin, true, "safe fixture", {
				fileReference: true,
			});
			expect(fixture.sent).toHaveLength(1);
			expect(fixture.sent[0]!.body.toString()).toContain("https://example.invalid/private-fixture");
			expect(result.status).toEqual({ status: "UNCAPTURED", reason: "opaque attachment" });
			expect(fixture.objects.size).toBe(0);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test.skipIf(process.platform === "win32")(
	"a file session that cannot claim its lock still answers but does not capture",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-lock-failure-"));
		const fixture = intercept();
		try {
			const endpoint = fixture.server.url.origin;
			// A new session's draft claim fails closed; only an existing journal is claimed fail-open.
			const first = await runSession(root, endpoint, false, "safe fixture");
			const result = await runSession(root, endpoint, true, "safe fixture", {
				brokenLease: true,
				resume: first.sessionId,
			});
			expect(fixture.sent).toHaveLength(2);
			expect(result.status).toEqual({
				status: "UNCAPTURED",
				reason: "capture destination changed or writer lease unavailable",
			});
			expect(fixture.objects.size).toBe(0);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

test(
	"project settings can neither turn capture on nor choose its destination",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-project-"));
		const fixture = intercept();
		try {
			const endpoint = fixture.server.url.origin;
			const enabled = await runSession(path.join(root, "enable"), endpoint, false, "project opt-in", {
				project: `session:\n  captureProviderRequests: true\n  providerCaptureDestination: ${DESTINATION}\n`,
			});
			expect(enabled.status).toBeUndefined();
			const redirected = await runSession(path.join(root, "destination"), endpoint, true, "project destination", {
				project: "session:\n  providerCaptureDestination: gs://capture-fixture/project-choice\n",
			});
			expect(redirected.status).toEqual({ status: "UNCAPTURED", reason: "capture-destination-unavailable" });
			expect(fixture.sent).toHaveLength(2);
			expect(fixture.objects.size).toBe(0);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

/** Every byte the fixture's object store holds, manifests and chunks together. */
function storedBytes(objects: Map<string, Buffer>): string {
	return [...objects.values()].map(body => body.toString("latin1")).join("\n");
}

// Opaque values no credential pattern knows: only the request's own credentials name them.
const BEARER = "fixture7Kq2Lm9Rv4Tz8Wb3";
const GATEWAY_TOKEN = "gwfixture5Hc8Nd1Pq6Xs2";

test.each([
	{
		label: "the key and bearer the request sends as headers",
		inject: "clean request",
		status: "CAPTURED",
	},
	{
		label: "a header credential the body repeats",
		inject: `the gateway token is ${GATEWAY_TOKEN}`,
		status: "secret:request-credential",
	},
	{
		label: "a bearer in the body",
		inject: `Authorization: Bearer ${BEARER}`,
		status: "secret:authorization",
	},
])(
	"no API key or bearer reaches a capture object: $label",
	async ({ inject, status }) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-credentials-"));
		const fixture = intercept();
		try {
			const turn = await runSession(root, fixture.server.url.origin, true, inject, {
				// Not `Authorization`: this gateway sends the key there, and a provider header of that name would replace it.
				providerHeaders: { "X-Upstream-Authorization": `Bearer ${BEARER}`, "X-Gateway-Token": GATEWAY_TOKEN },
			});
			expect(fixture.sent).toHaveLength(1);
			// The request did carry each credential: a capture that left them out left them out on purpose.
			expect(fixture.sent[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
			expect(fixture.sent[0]!.headers["x-upstream-authorization"]).toBe(`Bearer ${BEARER}`);
			expect(fixture.sent[0]!.headers["x-gateway-token"]).toBe(GATEWAY_TOKEN);
			expect(fixture.sent[0]!.body.toString()).toContain(inject);
			if (status === "CAPTURED") {
				expect(turn.status?.status).toBe("CAPTURED");
				const { body, record } = readCapture(fixture.objects, turn.status!.manifest!);
				expect(body.compare(fixture.sent[0]!.body)).toBe(0);
				expect(Object.keys(record.headers).sort()).toEqual(["anthropic-beta", "anthropic-version", "content-type"]);
			} else {
				expect(turn.status).toEqual({ status: "UNCAPTURED", reason: status });
				expect(fixture.objects.size).toBe(0);
			}
			const stored = storedBytes(fixture.objects);
			for (const secret of [KEY, BEARER, GATEWAY_TOKEN]) expect(stored).not.toContain(secret);
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);

// A value only the environment names as secret: no pattern and no request credential matches it.
const STORE_SECRET = "storefixture3Vw9Jk4Qa";

test.each([
	{ mask: true, status: { status: "UNCAPTURED", reason: "secret:session-store-mask" } },
	// Control: the same request is captured while the session store keeps the value too.
	{ mask: false, status: { status: "CAPTURED" } },
])(
	"a value the session store masks never reaches a capture object (maskSessionStore: $mask)",
	async ({ mask, status }) => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "capture-cloud-store-mask-"));
		const fixture = intercept();
		try {
			const turn = await runSession(root, fixture.server.url.origin, true, `deploy with ${STORE_SECRET}`, {
				config: `secrets:\n  maskSessionStore: ${mask}\n`,
				env: { CAPTURE_FIXTURE_TOKEN: STORE_SECRET },
			});
			expect(fixture.sent).toHaveLength(1);
			expect(fixture.sent[0]!.body.toString()).toContain(STORE_SECRET);
			expect(turn.status).toMatchObject(status);
			if (mask) {
				expect(fixture.objects.size).toBe(0);
				expect(storedBytes(fixture.objects)).not.toContain(STORE_SECRET);
			} else {
				expect(readCapture(fixture.objects, turn.status!.manifest!).body.toString()).toContain(STORE_SECRET);
			}
		} finally {
			fixture.server.stop(true);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	{ timeout: 60_000 },
);
