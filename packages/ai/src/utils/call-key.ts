import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ApiKeyResolution, ApiKeyResolver } from "../auth-retry";

export interface RereadApiKey {
	apiKey: string;
	/** Present when a materialized model's original header source has been resolved. */
	modelHeaders?: Record<string, string>;
	/** Present when provider request preparation rebuilds the option headers. */
	headers?: Record<string, string>;
}

/** Cleanup can outlive a canceled request, so null explicitly detaches its resolution. */
export type ApiKeyReread = (signal?: AbortSignal | null) => Promise<RereadApiKey>;

export function createApiKeyReread(
	resolver: ApiKeyResolver,
	resolved: ApiKeyResolution,
	signal?: AbortSignal,
	onKey?: (key: string) => void,
): ApiKeyReread | undefined {
	if (typeof resolved !== "object" || resolved.rereadable !== true) return undefined;
	let last = resolved.apiKey;
	return async overrideSignal => {
		const rereadSignal = overrideSignal === undefined ? signal : (overrideSignal ?? undefined);
		const next = await untilAborted(rereadSignal, async () =>
			resolver({ lastChance: false, error: undefined, signal: rereadSignal }),
		);
		const apiKey = (typeof next === "string" ? next : next?.apiKey) || last;
		if (apiKey !== last) {
			last = apiKey;
			onKey?.(apiKey);
		}
		return { apiKey };
	};
}

export interface RekeyableCallOptions {
	apiKey?: string;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	rereadApiKey?: ApiKeyReread;
}

interface KeyedModel {
	headers?: Record<string, string>;
	resolveHeaders?: (signal?: AbortSignal) => Promise<Record<string, string> | undefined>;
}

export async function rekeyCall<M extends KeyedModel, O extends RekeyableCallOptions>(
	model: M,
	options: O | undefined,
	signal?: AbortSignal | null,
): Promise<[M, O | undefined]> {
	const reread = options?.rereadApiKey;
	if (!reread) return [model, options];
	const rereadSignal = signal === undefined ? options.signal : (signal ?? undefined);
	rereadSignal?.throwIfAborted();
	const next = await reread(signal);
	const resolveHeaders = model.resolveHeaders;
	const headers =
		"modelHeaders" in next
			? next.modelHeaders
			: resolveHeaders
				? await untilAborted(rereadSignal, () => resolveHeaders(rereadSignal))
				: model.headers;
	rereadSignal?.throwIfAborted();
	return [
		{ ...model, resolveHeaders: undefined, headers },
		{
			...options,
			signal: rereadSignal,
			apiKey: next.apiKey,
			headers: "headers" in next ? next.headers : options.headers,
		},
	];
}

export interface SendHeaders {
	next(): Promise<Record<string, string>>;
	readonly resend: (() => Promise<Record<string, string>>) | undefined;
}

export function createSendHeaders<M extends KeyedModel, O extends RekeyableCallOptions>(
	model: M,
	options: O | undefined,
	headers: Record<string, string>,
	build: (model: M, options: O | undefined) => Record<string, string> | Promise<Record<string, string>>,
): SendHeaders {
	let sent = false;
	const resend =
		options?.rereadApiKey &&
		(async (): Promise<Record<string, string>> => {
			sent = true;
			const [sendModel, sendOptions] = await rekeyCall(model, options);
			return build(sendModel, sendOptions);
		});
	return {
		resend,
		async next() {
			if (sent && resend) return resend();
			sent = true;
			return headers;
		},
	};
}
