import { getCodexAccountId, OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";

/** Host integration boundary for just-in-time `x-oai-attestation` values. */
export type CodexAttestationProvider = () => Promise<string | undefined>;

let codexAttestationProvider: CodexAttestationProvider | undefined;

/** Install the process-wide just-in-time Codex attestation provider. */
export function setCodexAttestationProvider(provider: CodexAttestationProvider | undefined): void {
	codexAttestationProvider = provider;
}

/** Resolve an attestation only for ChatGPT-OAuth credentials. */
export async function getCodexAttestationHeader(accountId: string | undefined): Promise<string | undefined> {
	if (!accountId || !codexAttestationProvider) return undefined;
	try {
		return await codexAttestationProvider();
	} catch {
		return undefined;
	}
}

/**
 * The ChatGPT account the request's own bearer names. A request whose credential the call's source prepared
 * after it was built carries the patched key, so the account comes from that key and never from one captured
 * when the request was built.
 */
export function codexRequestAccountId(headers: RequestInit["headers"]): string | undefined {
	const bearer = /^Bearer (.+)$/i.exec(new Headers(headers).get("authorization") ?? "")?.[1];
	return bearer === undefined ? undefined : getCodexAccountId(bearer);
}

/** `init` with the attestation for the account its own bearer names ({@link codexRequestAccountId}). */
export async function attestCodexRequest(init: RequestInit): Promise<RequestInit> {
	const headers = new Headers(init.headers);
	const attestation = await getCodexAttestationHeader(codexRequestAccountId(headers));
	if (!attestation) return init;
	headers.set(OPENAI_HEADERS.ATTESTATION, attestation);
	return { ...init, headers };
}
