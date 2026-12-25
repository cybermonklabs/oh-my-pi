import * as path from "node:path";

export const AUTH_BROKER_TOKEN_FILE_ENV = "OMP_AUTH_BROKER_TOKEN_FILE";
export const AUTH_BROKER_CREDENTIAL_FILE_MAX_BYTES = 1024 * 1024;

// Discovery and the outbound maskers can see different rotations. Keep the
// values for each credential path in memory for the life of the process.
const observed = new Map<string, Set<string>>();

export function observeAuthBrokerFileBearer(file: string, bearer: string): void {
	const key = path.resolve(file);
	let bearers = observed.get(key);
	if (bearers === undefined) {
		bearers = new Set();
		observed.set(key, bearers);
	}
	bearers.add(bearer);
}

export function observedAuthBrokerFileBearers(file: string): Iterable<string> {
	return observed.get(path.resolve(file)) ?? [];
}
