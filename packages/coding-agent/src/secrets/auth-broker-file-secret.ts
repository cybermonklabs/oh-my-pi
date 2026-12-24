import type { BigIntStats } from "node:fs";
import * as path from "node:path";
import { AUTH_BROKER_TOKEN_FILE_ENV, authBrokerFileBearer, type Env } from "./env-secrets";
import { MIB, readSecretFileSync } from "./secrets-file";

/** Return the bearer on a new read. A consumer keeps every value it has already received. */
export function createAuthBrokerBearerReader(env: () => Env = () => process.env): () => string | undefined {
	let previousFile: string | undefined;
	let previousStat: BigIntStats | undefined;
	return () => {
		try {
			const file = env()[AUTH_BROKER_TOKEN_FILE_ENV];
			if (!file || !path.isAbsolute(file)) return undefined;
			const read = readSecretFileSync(file, {
				maxBytes: MIB,
				unchanged: stat =>
					file === previousFile &&
					previousStat?.dev === stat.dev &&
					previousStat.ino === stat.ino &&
					previousStat.size === stat.size &&
					previousStat.mtimeNs === stat.mtimeNs &&
					previousStat.ctimeNs === stat.ctimeNs,
			});
			if ("text" in read) {
				previousFile = file;
				previousStat = read.stat;
				return authBrokerFileBearer(read.text);
			}
		} catch {
			// Recovery on a later read does not discard previously held bearers or expose file data.
		}
		return undefined;
	};
}
