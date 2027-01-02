import { type Context, type ImageContent, type Model, messageImageBlocks } from "@oh-my-pi/pi-ai/types";
import { isSendRefusal, type SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { ownedFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { logger } from "@oh-my-pi/pi-utils";
import { contextHasImages, decorateContextProviderFiles } from "./context-images";
import {
	hashProviderFileContent,
	hashProviderFileCredential,
	type ProviderFileCache,
	type ProviderFileCacheEntry,
	type ProviderFileCacheStatus,
	type ProviderFileClient,
	type ProviderFileHandle,
	toProviderFileReference,
} from "./provider-file-types";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import { createAnthropicFileClient } from "./provider-files-anthropic";
import { createGeminiProviderFileClient } from "./provider-files-gemini";
import { createOpenAIFileClient } from "./provider-files-openai";
import type { FetchImpl } from "./uploader-runtime";

/**
 * A factory's client for a request under a send policy: every request the client makes goes through `fetchImpl`,
 * which asks the policy as its last step.
 */
export type GuardedProviderFileClientFactory = (
	model: Model,
	credential: string,
	fetchImpl: FetchImpl,
) => ProviderFileClient | null;

/**
 * Select a provider-native file client for a model and resolved credential. `guarded` is the factory's explicit
 * contract for a request under a send policy; a factory without one makes no upload for such a request.
 */
export interface ProviderFileClientFactory {
	(model: Model, credential: string): ProviderFileClient | null;
	readonly guarded?: GuardedProviderFileClientFactory;
}

const DEFAULT_CLIENT_FACTORIES: readonly ProviderFileClientFactory[] = [
	createGeminiProviderFileClient,
	createAnthropicFileClient,
	createOpenAIFileClient,
];

/** The built-in clients send every request through the fetch given as their third argument. */
const BUILT_IN_GUARDED_FACTORIES = new Map<ProviderFileClientFactory, GuardedProviderFileClientFactory>([
	[createGeminiProviderFileClient, createGeminiProviderFileClient],
	[createAnthropicFileClient, createAnthropicFileClient],
	[createOpenAIFileClient, createOpenAIFileClient],
]);

function decodeImage(block: ImageContent): Uint8Array | undefined {
	if (block.data.length === 0) return undefined;
	try {
		return Buffer.from(block.data, "base64");
	} catch {
		return undefined;
	}
}

interface BlockFileHash {
	data: string;
	hash: string;
}

/**
 * Decoded-content digest per image block. Converted session history keeps
 * block identity across requests, so each image is decoded and hashed once;
 * the stored `data` guards against in-place block mutation.
 */
const fileHashByBlock = new WeakMap<ImageContent, BlockFileHash>();

/** Content digest of `block`; `bytes` is present only when this call had to decode. */
function blockFileHash(block: ImageContent): { hash: string; bytes?: Uint8Array } | undefined {
	const memo = fileHashByBlock.get(block);
	if (memo?.data === block.data) return { hash: memo.hash };
	const bytes = decodeImage(block);
	if (!bytes) return undefined;
	const hash = hashProviderFileContent(bytes);
	fileHashByBlock.set(block, { data: block.data, hash });
	return { hash, bytes };
}

/**
 * Account-scoped provider-file orchestration for outbound contexts.
 *
 * Session messages are never mutated: references are attached only to the
 * structural copy handed to a provider request, while inline data remains the
 * required source of truth for later URL and base64 recovery.
 */
export class ProviderFileManager {
	readonly #cache: ProviderFileCache;
	readonly #resolveCredential: ProviderFileCredentialResolver;
	readonly #factories: readonly ProviderFileClientFactory[];
	readonly #uploads = new Map<string, Promise<ProviderFileHandle>>();
	/**
	 * Uploads in flight for each send policy: a guarded request never awaits an upload that no policy admitted, and an
	 * ordinary one never awaits an upload a policy may refuse.
	 */
	readonly #guardedUploads = new WeakMap<SendPolicy, Map<string, Promise<ProviderFileHandle>>>();
	/** Set by {@link retire}: an upload whose credential lookup ends after it is not sent. */
	#retired = false;

	constructor(
		cache: ProviderFileCache,
		resolveCredential: ProviderFileCredentialResolver,
		factories: readonly ProviderFileClientFactory[] = DEFAULT_CLIENT_FACTORIES,
	) {
		this.#cache = cache;
		this.#resolveCredential = resolveCredential;
		this.#factories = factories;
	}

	/**
	 * With `policy`, each upload is sent through {@link ownedFetch} under it, by a factory with a guarded contract
	 * only; a completed upload of the same account is reused, and a refusal is thrown, not logged.
	 */
	async decorateContext(context: Context, model: Model, policy?: SendPolicy): Promise<Context> {
		if (!model.input.includes("image") || !contextHasImages(context)) return context;
		const images = Array.from(messageImageBlocks(context.messages));
		if (!images.some(block => !block.url && block.data.length > 0)) return context;

		let credential: string | undefined;
		try {
			credential = await this.#resolveCredential(model);
		} catch (error) {
			logger.warn("blob-broker: provider-file credential resolution failed; trying next image backend", {
				provider: model.provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return context;
		}
		// The service that owns this manager stopped while the credential was looked up (a settings change replaced or
		// disabled it): no upload goes out through it.
		if (!credential || this.#retired) return context;
		let client: ProviderFileClient | null;
		try {
			client = this.#clientFor(model, credential, policy);
		} catch (error) {
			logger.warn("blob-broker: provider-file client unavailable; trying next image backend", {
				provider: model.provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return context;
		}
		if (!client) return context;
		const candidates = images.filter(
			block => !block.url && block.data.length > 0 && block.providerFile?.provider !== client.provider,
		);
		if (candidates.length === 0) return context;

		const referenceByBlock = new Map<ImageContent, ImageContent["providerFile"]>();
		const groups = new Map<string, { bytes: Uint8Array | undefined; blocks: ImageContent[] }>();
		for (const block of candidates) {
			const digest = blockFileHash(block);
			if (!digest) continue;
			const group = groups.get(digest.hash);
			if (group) {
				group.blocks.push(block);
				group.bytes ??= digest.bytes;
			} else {
				groups.set(digest.hash, { bytes: digest.bytes, blocks: [block] });
			}
		}

		await Promise.all(
			[...groups].map(async ([hash, group]) => {
				try {
					// Decode only when the handle cache misses and an upload is needed.
					const handle = await this.#ensureHandle(
						client,
						credential,
						hash,
						() => (group.bytes ??= Buffer.from(group.blocks[0].data, "base64")),
						group.blocks[0].mimeType,
						policy,
					);
					const reference = toProviderFileReference(handle);
					for (const block of group.blocks) referenceByBlock.set(block, reference);
				} catch (error) {
					// A send policy's refusal ends the guarded request: no later image destination is tried.
					if (isSendRefusal(error)) throw error;
					logger.warn("blob-broker: provider-file upload failed; trying next image backend", {
						provider: model.provider,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		);
		return referenceByBlock.size === 0
			? context
			: decorateContextProviderFiles(context, block => referenceByBlock.get(block));
	}

	/** The owning service stopped: each decoration whose credential lookup ends from now on uploads nothing. */
	retire(): void {
		this.#retired = true;
	}

	/** Remove cached handles carried by a provider-rejected request. */
	async invalidateContext(context: Context, model: Model): Promise<void> {
		const blocks = Array.from(messageImageBlocks(context.messages)).filter(
			block => block.providerFile !== undefined && block.data.length > 0,
		);
		if (blocks.length === 0) return;
		let credential: string | undefined;
		try {
			credential = await this.#resolveCredential(model);
		} catch {
			return;
		}
		if (!credential) return;
		for (const block of blocks) {
			if (!block.providerFile) continue;
			const digest = blockFileHash(block);
			if (!digest) continue;
			this.#cache.delete(block.providerFile.provider, credential, digest.hash);
		}
	}

	status(): ProviderFileCacheStatus {
		return this.#cache.status();
	}

	deleteAll(): readonly ProviderFileCacheEntry[] {
		return this.#cache.deleteAll();
	}

	save(): void {
		this.#cache.save();
	}

	#clientFor(model: Model, credential: string, policy: SendPolicy | undefined): ProviderFileClient | null {
		for (const factory of this.#factories) {
			if (!policy) {
				const client = factory(model, credential);
				if (client) return client;
				continue;
			}
			const guarded = BUILT_IN_GUARDED_FACTORIES.get(factory) ?? factory.guarded;
			const client = guarded?.(model, credential, ownedFetch(policy));
			if (client) return client;
		}
		return null;
	}

	#ensureHandle(
		client: ProviderFileClient,
		credential: string,
		contentHash: string,
		getBytes: () => Uint8Array,
		mimeType: string,
		policy: SendPolicy | undefined,
	): Promise<ProviderFileHandle> {
		const cached = this.#cache.get(client.provider, credential, contentHash);
		if (cached) return Promise.resolve(cached);
		const key = JSON.stringify([client.provider, hashProviderFileCredential(credential), contentHash]);
		let uploads = this.#uploads;
		if (policy) {
			uploads = this.#guardedUploads.get(policy) ?? new Map<string, Promise<ProviderFileHandle>>();
			this.#guardedUploads.set(policy, uploads);
		}
		let pending = uploads.get(key);
		if (!pending) {
			pending = client.upload({ bytes: getBytes(), mimeType }).then(handle => {
				this.#cache.set(client.provider, credential, contentHash, handle);
				return handle;
			});
			uploads.set(key, pending);
			const started = uploads;
			void pending.finally(() => started.delete(key)).catch(() => undefined);
		}
		return pending;
	}
}
