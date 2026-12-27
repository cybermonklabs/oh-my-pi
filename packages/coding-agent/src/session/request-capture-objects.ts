import { getMetadataGoogleAccessToken } from "@oh-my-pi/pi-ai/providers/google-auth";
import { contentDefinedRequestChunks } from "./request-capture-chunks";

const API = "https://storage.googleapis.com";
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECT_DEADLINE_MS = 3_000;
const TURN_DEADLINE_MS = 12_000;
const MAX_CHUNK_AGE = 80 * 86_400_000;

interface CaptureMetadata {
	version: number;
	provider: string;
	api: string;
	model: string;
	transport: "http" | "websocket";
	target: string;
	headers: Readonly<Record<string, string>>;
}

interface CaptureObject {
	name: string;
	size: string;
	timeCreated: string;
}

type Stop = "capture-write-uncertain";
type CaptureResult = { manifest: string } | { reason: Stop | "capture-store-unavailable" | "chunk near expiry" };
type Fetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

class AmbiguousCreate extends Error {}

export function isRequestCaptureSessionId(id: string): boolean {
	return id.length === 36 && UUID_V7.test(id);
}

export function parseRequestCaptureDestination(value: string): { bucket: string; prefix: string } | undefined {
	const [, bucket, prefix] = /^gs:\/\/([a-z0-9][a-z0-9_.-]{1,221}[a-z0-9])\/([A-Za-z0-9_/-]+)\/?$/.exec(value) ?? [];
	if (
		!bucket ||
		!prefix ||
		prefix
			.replace(/\/$/, "")
			.split("/")
			.some(segment => !SEGMENT.test(segment))
	)
		return undefined;
	return { bucket, prefix: prefix.replace(/\/$/, "") };
}

function chunkAge(item: CaptureObject): number {
	const time = Date.parse(item.timeCreated);
	if (!Number.isFinite(time)) throw new Error("Invalid capture object creation time");
	return time;
}

/** A session's immutable objects. Only its own prefix is listed or written. */
export class RequestCaptureObjects {
	readonly #prefix: string;
	readonly #bucket: string;
	#known = new Map<string, number>();
	#stop?: Stop;
	#tail: Promise<void> = Promise.resolve();

	constructor(
		destination: { bucket: string; prefix: string },
		sessionId: string,
		private readonly fetchObject: Fetch = (url, init) => fetch(url, init),
		private readonly accessToken = getMetadataGoogleAccessToken,
	) {
		if (!isRequestCaptureSessionId(sessionId)) throw new Error("Invalid request capture session ID");
		this.#bucket = destination.bucket;
		this.#prefix = `${destination.prefix}/${sessionId}/`;
	}

	write(
		metadata: CaptureMetadata,
		turnId: string,
		body: Uint8Array,
		ownsWriter: () => boolean = () => true,
	): Promise<CaptureResult> {
		const signal = AbortSignal.timeout(TURN_DEADLINE_MS);
		return this.#serialized(async () => {
			if (this.#stop) return { reason: this.#stop };
			if (!SEGMENT.test(turnId) || signal.aborted || !ownsWriter()) return { reason: "capture-store-unavailable" };
			try {
				const token = await this.accessToken(signal);
				if (!token) return { reason: "capture-store-unavailable" };
				const chunks: string[] = [];
				const additions = new Map<string, Uint8Array>();
				const cutoff = Date.now() - MAX_CHUNK_AGE;
				for (const chunk of contentDefinedRequestChunks(body)) {
					const hash = Bun.CryptoHasher.hash("sha256", chunk, "hex");
					chunks.push(hash);
					const knownAge = this.#known.get(hash);
					if (knownAge !== undefined) {
						if (knownAge <= cutoff) return { reason: "chunk near expiry" };
						continue;
					}
					if (additions.has(hash)) continue;
					additions.set(hash, chunk);
				}
				const queue = additions.entries();
				let rejected = false;
				let nearExpiry = false;
				await Promise.all(
					Array.from({ length: Math.min(additions.size, 8) }, async () => {
						for (;;) {
							if (rejected || nearExpiry || signal.aborted || !ownsWriter()) return;
							const next = queue.next();
							if (next.done) return;
							const [hash, chunk] = next.value;
							try {
								const object = `chunks/${hash}`;
								let landed = await this.#readObjectInfo(object, token, signal);
								if (!landed) {
									if (!ownsWriter()) throw new Error("Capture writer lost its lease");
									if (await this.#put(object, chunk, "application/octet-stream", token, signal)) {
										this.#known.set(hash, Date.now());
										continue;
									}
									landed = await this.#readObjectInfo(object, token, signal);
								}
								if (!landed || Number(landed.size) !== chunk.byteLength)
									throw new Error("Capture chunk could not be confirmed");
								const age = chunkAge(landed);
								this.#known.set(hash, age);
								if (age <= cutoff) nearExpiry = true;
							} catch (error) {
								// A lost response may still leave an object behind.
								if (error instanceof AmbiguousCreate) this.#stop = "capture-write-uncertain";
								rejected = true;
							}
						}
					}),
				);
				if (this.#stop) return { reason: this.#stop };
				if (nearExpiry) return { reason: "chunk near expiry" };
				if (rejected || signal.aborted || !ownsWriter()) throw new Error("Capture chunks were not stored");
				const manifestCutoff = Date.now() - MAX_CHUNK_AGE;
				if (chunks.some(hash => (this.#known.get(hash) ?? 0) <= manifestCutoff)) {
					return { reason: "chunk near expiry" };
				}
				const filename = `turns/${turnId}.json`;
				const manifest = JSON.stringify({
					...metadata,
					chunks,
					bodySha256: Bun.CryptoHasher.hash("sha256", body, "hex"),
				});
				try {
					if (!(await this.#put(filename, manifest, "application/json", token, signal)))
						return { reason: "capture-store-unavailable" };
				} catch (error) {
					if (!(error instanceof AmbiguousCreate)) throw error;
					this.#stop = "capture-write-uncertain";
					if (!ownsWriter()) throw error;
					const landed = await this.#get(filename, token, AbortSignal.timeout(OBJECT_DEADLINE_MS), "media");
					if (!landed.ok || (await landed.text()) !== manifest) throw error;
					this.#stop = undefined;
				}
				if (!ownsWriter()) {
					this.#stop = "capture-write-uncertain";
					return { reason: this.#stop };
				}
				return { manifest: `gs://${this.#bucket}/${this.#prefix}${filename}` };
			} catch {
				return { reason: this.#stop ?? "capture-store-unavailable" };
			}
		});
	}

	#serialized<T>(run: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(run);
		this.#tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	#get(path: string, token: string, signal: AbortSignal, format: "json" | "media"): Promise<Response> {
		const url = new URL(
			`${API}/storage/v1/b/${encodeURIComponent(this.#bucket)}/o/${encodeURIComponent(this.#prefix + path)}`,
		);
		if (format === "media") url.searchParams.set("alt", "media");
		else url.searchParams.set("fields", "name,size,timeCreated");
		return this.fetchObject(url, {
			headers: { Authorization: `Bearer ${token}` },
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(OBJECT_DEADLINE_MS)]),
		});
	}

	async #readObjectInfo(path: string, token: string, signal: AbortSignal): Promise<CaptureObject | undefined> {
		const response = await this.#get(path, token, signal, "json");
		if (response.status === 404) return undefined;
		if (!response.ok) throw new Error("Capture metadata unavailable");
		const item = (await response.json()) as CaptureObject;
		if (item.name !== this.#prefix + path) throw new Error("Unexpected capture object");
		return item;
	}

	async #put(
		path: string,
		body: string | Uint8Array,
		type: string,
		token: string,
		signal: AbortSignal,
	): Promise<boolean> {
		const url = new URL(`${API}/upload/storage/v1/b/${encodeURIComponent(this.#bucket)}/o`);
		url.searchParams.set("name", this.#prefix + path);
		url.searchParams.set("uploadType", "media");
		url.searchParams.set("ifGenerationMatch", "0");
		signal.throwIfAborted();
		let response: Response;
		try {
			response = await this.fetchObject(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}`, "Content-Type": type },
				body: body as RequestInit["body"],
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(OBJECT_DEADLINE_MS)]),
			});
		} catch {
			throw new AmbiguousCreate();
		}
		await response.body?.cancel().catch(() => {});
		if (response.ok) return true;
		if (response.status === 412) return false;
		if (response.status >= 500) throw new AmbiguousCreate();
		throw new Error("Capture write refused");
	}
}
