import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

describe("Google metadata token host", () => {
	const tokenPath = "/computeMetadata/v1/instance/service-accounts/default/token";
	const defaultUrl = `http://metadata.google.internal${tokenPath}`;
	const fixtureToken = "metadata-fixture-token";

	async function readMetadataToken(host?: string, endpoint?: string, vertex = false, proxy?: string) {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-metadata-host-"));
		try {
			const module = path.join(import.meta.dir, "../../src/providers/google-auth.ts");
			const proxyModule = path.join(import.meta.dir, "../../src/utils/proxy.ts");
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`import { getMetadataGoogleAccessToken, getVertexAccessToken } from ${JSON.stringify(module)};
import { installGlobalProxyFetch } from ${JSON.stringify(proxyModule)};
const actualFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init);
	calls.push({ url: request.url, method: request.method, flavor: request.headers.get("Metadata-Flavor"),
		...(${proxy !== undefined} ? { proxy: init?.proxy } : {}) });
	if (${endpoint !== undefined} && request.url === ${JSON.stringify(`http://${host}${tokenPath}`)}) {
		return actualFetch(${JSON.stringify(endpoint)}, init);
	}
	if (${host === undefined} && request.url === ${JSON.stringify(defaultUrl)}) {
		return Response.json({ access_token: ${JSON.stringify(fixtureToken)}, expires_in: 300 },
			{ headers: { "Metadata-Flavor": "Google" } });
	}
	throw new Error("unexpected URL in metadata fixture");
};
installGlobalProxyFetch();
const token = await (${vertex} ? getVertexAccessToken() : getMetadataGoogleAccessToken()).catch(() => undefined);
console.log(JSON.stringify({ token: token ?? null, calls }));`,
				],
				{
					cwd: home,
					env: {
						PATH: Bun.env.PATH,
						HOME: home,
						...(host === undefined ? {} : { GCE_METADATA_HOST: host }),
						...(proxy === undefined ? {} : { PI_PROXY: proxy, HTTP_PROXY: proxy }),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const [stdout, stderr, exit] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
			expect(exit, stderr).toBe(0);
			return JSON.parse(stdout);
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	}

	it(
		"uses GCE_METADATA_HOST for the direct token and the Vertex metadata fallback",
		async () => {
			const received: { pathname: string; method: string; flavor: string | null }[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					received.push({
						pathname: new URL(request.url).pathname,
						method: request.method,
						flavor: request.headers.get("Metadata-Flavor"),
					});
					return Response.json(
						{ access_token: fixtureToken, expires_in: 300 },
						{ headers: { "Metadata-Flavor": "Google" } },
					);
				},
			});
			try {
				const endpoint = `${server.url.origin}${tokenPath}`;
				for (const vertex of [false, true]) {
					expect(await readMetadataToken(server.url.host, endpoint, vertex)).toEqual({
						token: fixtureToken,
						calls: [{ url: endpoint, method: "GET", flavor: "Google" }],
					});
				}
				expect(received).toEqual([
					{ pathname: tokenPath, method: "GET", flavor: "Google" },
					{ pathname: tokenPath, method: "GET", flavor: "Google" },
				]);
			} finally {
				server.stop(true);
			}
		},
		{ timeout: 60_000 },
	);

	it(
		"keeps a DNS-named metadata relay out of the egress proxies",
		async () => {
			let proxied = 0;
			const proxy = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					proxied++;
					return new Response(null, { status: 403 });
				},
			});
			let received = 0;
			const relay = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					received++;
					return Response.json(
						{ access_token: fixtureToken, expires_in: 300 },
						{ headers: { "Metadata-Flavor": "Google" } },
					);
				},
			});
			try {
				// The subprocess maps this DNS fixture to loopback after the production proxy wrapper runs.
				const host = `metadata-relay.invalid:${relay.port}`;
				const result = await readMetadataToken(host, `${relay.url.origin}${tokenPath}`, false, proxy.url.origin);
				expect(proxied).toBe(0);
				expect(received).toBe(1);
				expect(result).toEqual({
					token: fixtureToken,
					calls: [{ url: `http://${host}${tokenPath}`, method: "GET", flavor: "Google", proxy: false }],
				});
			} finally {
				relay.stop(true);
				proxy.stop(true);
			}
		},
		{ timeout: 60_000 },
	);

	it(
		"keeps the default metadata request when GCE_METADATA_HOST is unset",
		async () => {
			expect(await readMetadataToken()).toEqual({
				token: fixtureToken,
				calls: [{ url: defaultUrl, method: "GET", flavor: "Google" }],
			});
		},
		{ timeout: 60_000 },
	);

	it.each(["http://example.invalid", ""])(
		"does not fall back for the invalid configured host %j",
		async host => {
			expect(await readMetadataToken(host)).toEqual({ token: null, calls: [] });
		},
		{ timeout: 60_000 },
	);
});
