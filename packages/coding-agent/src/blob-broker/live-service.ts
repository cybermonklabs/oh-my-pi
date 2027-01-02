import type { Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Shape } from "@oh-my-pi/snapcompact";
import type { Settings } from "../config/settings";
import type { SentImages } from "../session/sent-images";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import type * as Broker from "./service";
import type { ImagePublisher, ImageUrlService, SnapcompactFrameSink } from "./service";
import { cfgImagesUrls, cfgImagesUrlsEnabled } from "./settings";

/**
 * Settings-bound {@link ImageUrlService} holder. Consult {@link current} per
 * request: any `images.urls.*` change stops the old service and builds a new
 * one (or none when disabled). Call {@link dispose} when the session ends.
 */
export class LiveImageUrlService implements SnapcompactFrameSink {
	#settings: Settings;
	#projectDir: () => string;
	#resolveCredential: ProviderFileCredentialResolver;
	#current: ImageUrlService | undefined;
	#generation = 0;
	#unwatch: () => void;

	constructor(settings: Settings, projectDir: () => string, resolveCredential: ProviderFileCredentialResolver) {
		this.#settings = settings;
		this.#projectDir = projectDir;
		this.#resolveCredential = resolveCredential;
		this.#current = this.#build();
		this.#unwatch = cfgImagesUrls.listen(settings, () => this.#rebuild());
	}

	/** Service for the next request; `undefined` when image URLs are disabled. */
	get current(): ImageUrlService | undefined {
		return this.#current;
	}

	/** Bumped on every rebuild: frames minted by a replaced service no longer resolve. */
	get generation(): number {
		return this.#generation;
	}

	/** Lazy snapcompact frames from the current service; `null` (render eagerly) while disabled. */
	async framesFor(text: string, shape: Shape, maxFrames?: number): Promise<ImageContent[] | null> {
		const service = this.#current;
		return service ? service.frameSink.framesFor(text, shape, maxFrames) : null;
	}

	/** Decorate `context` through the current service; identity when disabled. See the service for `sent`. */
	async decorateContext(context: Context, model: Model, sent?: SentImages): Promise<Context> {
		const service = this.#current;
		return service ? service.decorateContext(context, model, sent) : context;
	}

	/**
	 * The one image authority of a request: with `policy` (a request under a send policy) the guarded publisher of
	 * the service current at each call ({@link ImageUrlService.guarded}), which reads only what the service holds
	 * and has no frame sink; without it the full publisher, whose frame sink is this holder. Each call resolves the
	 * service current then, so a request that resumes after the settings replaced it never reaches the one replaced.
	 */
	publisher(policy?: SendPolicy): ImagePublisher {
		if (policy) return this.#guardedPublisher(policy);
		return this.#fullPublisher;
	}

	readonly #fullPublisher: ImagePublisher = {
		decorateContext: (context, model, sent) => this.decorateContext(context, model, sent),
		fallbackContext: async (context, model) => {
			const service = this.#current;
			return service ? service.fallbackContext(context, model) : context;
		},
		quarantine: (provider, reason) => this.#current?.quarantine(provider, reason),
		frameSink: this,
	};

	#guardedPublisher(policy: SendPolicy): ImagePublisher {
		return {
			decorateContext: async (context, model, sent) => {
				const service = this.#current;
				return service ? service.guarded(policy).decorateContext(context, model, sent) : context;
			},
			fallbackContext: async (context, model) => {
				const service = this.#current;
				return service ? service.guarded(policy).fallbackContext(context, model) : context;
			},
			quarantine: (provider, reason) => this.#current?.quarantine(provider, reason),
		};
	}

	/** Stop observing settings and shut down the current service. */
	dispose(): void {
		this.#unwatch();
		this.#current?.stop();
		this.#current = undefined;
	}

	#build(): ImageUrlService | undefined {
		if (!cfgImagesUrlsEnabled.get(this.#settings)) return undefined;
		// Backend clients and transports are only needed when image URL publishing is enabled.
		const { createImageUrlServiceFromSettings }: typeof Broker = require("./service");
		const service = createImageUrlServiceFromSettings(this.#settings, this.#projectDir(), this.#resolveCredential);
		service?.prewarm();
		return service;
	}

	#rebuild(): void {
		const previous = this.#current;
		this.#generation++;
		this.#current = this.#build();
		previous?.stop();
		logger.debug("blob-broker: image URL service rebuilt from settings", { enabled: this.#current !== undefined });
	}
}
