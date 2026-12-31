import * as path from "node:path";
import {
	AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES,
	AUTH_BROKER_TOKEN_FILE_ENV,
	observeAuthBrokerFileBearer,
	observedAuthBrokerFileBearers,
} from "@oh-my-pi/pi-ai/auth-broker/credential-file-bearers";
import { authBrokerFileBearer } from "./env-secrets";
import { readSecretFileSync } from "./secrets-file";

/** Refresh at the outbound boundary: an in-place rewrite can preserve the stat. */
export function readAuthBrokerFileBearers(): Iterable<string> {
	const file = process.env[AUTH_BROKER_TOKEN_FILE_ENV];
	if (!file || !path.isAbsolute(file)) return [];
	try {
		const read = readSecretFileSync(file, {
			maxBytes: AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES,
			unchanged: () => false,
		});
		if ("text" in read) {
			const bearer = authBrokerFileBearer(read.text);
			if (bearer !== undefined) observeAuthBrokerFileBearer(file, bearer);
		}
	} catch {
		// A failed read can contain the path and does not discard observed bearers.
	}
	return observedAuthBrokerFileBearers(file);
}
