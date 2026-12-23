import { expect, test } from "bun:test";
import { contentDefinedRequestChunks } from "../../src/session/request-capture-chunks";
import { RequestCaptureObjects } from "../../src/session/request-capture-objects";

const metadata = {
	version: 1,
	provider: "fixture",
	api: "fixture",
	model: "fixture",
	transport: "http",
	target: "https://example.invalid/messages",
	headers: { "content-type": "application/json" },
} as const;
const destination = { bucket: "fixture-captures", prefix: "fixture" };
const session = "0194416d-1cdd-7000-8000-000000000001";
const prefix = `${destination.prefix}/${session}/`;

function fakeObjects(beforeWrite?: (name: string) => void, beforeRead?: (name: string) => Promise<void>) {
	const objects = new Map<string, { size: number; body?: Uint8Array; timeCreated?: string }>();
	const writes: string[] = [];
	let writesDenied = false;
	const fetchObject = async (input: string | URL, init?: RequestInit) => {
		const url = new URL(input);
		if (init?.method !== "POST") {
			if (url.pathname.startsWith("/storage/v1/b/fixture-captures/o/")) {
				const name = decodeURIComponent(url.pathname.slice("/storage/v1/b/fixture-captures/o/".length));
				if (beforeRead) await beforeRead(name);
				const object = objects.get(name);
				return object
					? Response.json({
							name,
							size: String(object.size),
							timeCreated: object.timeCreated ?? new Date().toISOString(),
						})
					: new Response(null, { status: 404 });
			}
			return new Response(null, { status: 405 });
		}
		if (writesDenied) return new Response(null, { status: 403 });
		expect(url.searchParams.get("ifGenerationMatch")).toBe("0");
		const name = url.searchParams.get("name")!;
		writes.push(name);
		if (objects.has(name)) return new Response(null, { status: 412 });
		const body = new Uint8Array(await new Response(init.body).arrayBuffer());
		beforeWrite?.(name);
		objects.set(name, { body, size: body.length });
		return Response.json({ name });
	};
	return {
		objects,
		writes,
		open: () => new RequestCaptureObjects(destination, session, fetchObject, async () => "test-token"),
		denyWrites: () => {
			writesDenied = true;
		},
	};
}

test.each([
	"synthetic-legacy-id",
	"00000000-0000-4000-8000-000000000001",
	"0194416d-1cdd-7000-7000-000000000001",
	`${session}\n`,
])("the object writer rejects a non-v7 session ID %j", sessionId => {
	expect(() => new RequestCaptureObjects(destination, sessionId)).toThrow("Invalid request capture session ID");
});

test("a resumed session reuses shared chunks and both manifests reassemble exactly", async () => {
	const cloud = fakeObjects();
	const first = crypto.getRandomValues(new Uint8Array(65_536));
	const next = Buffer.concat([
		Buffer.from("inserted before the common prefix"),
		first,
		Buffer.from("a new trailing item"),
	]);
	const baseline = [...contentDefinedRequestChunks(first)];
	expect(baseline.length).toBeGreaterThan(2);
	for (const [id, body] of [
		["a", first],
		["b", next],
	] as const) {
		const store = cloud.open();
		const result = await store.write(metadata, id, body);
		expect(result).toEqual({ manifest: `gs://${destination.bucket}/${prefix}turns/${id}.json` });
		const journal = cloud.objects.get(`${prefix}turns/${id}.json`)!;
		const manifest = JSON.parse(new TextDecoder().decode(journal.body)) as {
			chunks: string[];
			bodySha256: string;
			version: number;
		};
		const reconstructed = Buffer.concat(
			manifest.chunks.map(key => cloud.objects.get(`${prefix}chunks/${key}`)!.body!),
		);
		expect(Buffer.compare(reconstructed, Buffer.from(body))).toBe(0);
		expect(manifest.bodySha256).toBe(Bun.CryptoHasher.hash("sha256", body, "hex"));
		expect(manifest.version).toBe(1);
	}
	const storedChunks = [...cloud.objects.keys()].filter(path => path.includes("/chunks/"));
	expect(storedChunks.length).toBeLessThan(baseline.length + [...contentDefinedRequestChunks(next)].length);
});

test("failed object writes publish no manifest", async () => {
	const denied = fakeObjects();
	denied.denyWrites();
	expect(await denied.open().write(metadata, "denied", new Uint8Array([3]))).toEqual({
		reason: "capture-store-unavailable",
	});
	expect(denied.objects.size).toBe(0);
});

test("a manifest never references a chunk near its lifecycle expiry", async () => {
	const cloud = fakeObjects();
	const bytes = new Uint8Array([7, 20, 42]);
	const hash = Bun.CryptoHasher.hash("sha256", bytes, "hex");
	cloud.objects.set(`${prefix}chunks/${hash}`, {
		size: bytes.length,
		timeCreated: new Date(Date.now() - 81 * 86_400_000).toISOString(),
	});
	expect(await cloud.open().write(metadata, "expired-prefix", bytes)).toEqual({ reason: "chunk near expiry" });
	expect(cloud.writes).toEqual([]);
	expect(await cloud.open().write(metadata, "independent", new Uint8Array([2]))).toHaveProperty("manifest");
});

test("unconfirmed manifest creation stops further uploads in the session", async () => {
	const cloud = fakeObjects(name => {
		if (name.endsWith("/turns/ambiguous.json")) throw new Error("injected transport failure");
	});
	const store = cloud.open();
	expect(await store.write(metadata, "ambiguous", new Uint8Array([3]))).toEqual({ reason: "capture-write-uncertain" });
	expect(await store.write(metadata, "later", new Uint8Array([4]))).toEqual({ reason: "capture-write-uncertain" });
	expect(cloud.writes.some(name => name.endsWith("/turns/later.json"))).toBe(false);
});

test("a writer whose lease was lost during upload cannot report a captured turn", async () => {
	let ownsWriter = true;
	const cloud = fakeObjects(name => {
		if (name.endsWith("/turns/stale.json")) ownsWriter = false;
	});
	const result = await cloud.open().write(metadata, "stale", new Uint8Array([3]), () => ownsWriter);
	expect(result).toEqual({ reason: "capture-write-uncertain" });
});

test("an uncertain upload takes precedence over another worker finding an old chunk", async () => {
	const body = new Uint8Array(65_536);
	body.fill(1, 32_768);
	const [oldChunk, otherChunk] = [...contentDefinedRequestChunks(body)];
	expect(oldChunk).toBeDefined();
	expect(otherChunk).toBeDefined();
	const oldName = `${prefix}chunks/${Bun.CryptoHasher.hash("sha256", oldChunk!, "hex")}`;
	const ambiguousName = `${prefix}chunks/${Bun.CryptoHasher.hash("sha256", otherChunk!, "hex")}`;
	expect(ambiguousName).not.toBe(oldName);
	const writing = Promise.withResolvers<void>();
	const cloud = fakeObjects(
		name => {
			if (name === ambiguousName) {
				writing.resolve();
				throw new Error("injected transport failure");
			}
		},
		async name => {
			if (name === oldName) await writing.promise;
		},
	);
	cloud.objects.set(oldName, {
		size: oldChunk!.byteLength,
		timeCreated: new Date(Date.now() - 81 * 86_400_000).toISOString(),
	});
	expect(await cloud.open().write(metadata, "race", body)).toEqual({ reason: "capture-write-uncertain" });
	expect(cloud.writes).toContain(ambiguousName);
	expect(cloud.objects.has(`${prefix}turns/race.json`)).toBe(false);
});
