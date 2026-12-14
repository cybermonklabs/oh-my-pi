import {
	bindSendCredential,
	type CredentialPatch,
	createSendCredentialSource,
	type FetchImpl,
	preparedFetch,
	type SendCredentialReread,
} from "@oh-my-pi/pi-utils";

/** The bearer a mnemopi request carries for `apiKey`; an empty key sends none (local and proxy setups). */
function bearerPatch(apiKey: string): CredentialPatch {
	return apiKey === ""
		? { headers: { remove: ["Authorization"] } }
		: { headers: { set: { Authorization: `Bearer ${apiKey}` } } };
}

/**
 * `fetch` as the final step of one `withAuth` attempt's sends: every send of
 * the attempt after its first carries the attempt's key read again, however
 * many times a retry loop above sends it. Without a reread it sends as `fetch`.
 */
export function bindAttemptCredential(
	fetch: FetchImpl,
	apiKey: string,
	reread: SendCredentialReread | undefined,
): FetchImpl {
	return bindSendCredential(
		preparedFetch(fetch),
		createSendCredentialSource({ admitted: apiKey, reread }),
		bearerPatch,
	);
}
