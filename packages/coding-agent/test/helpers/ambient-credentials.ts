/** Project variables that, with an ADC file, make Vertex usable (`ai/src/registry/hooks/env.ts`). */
const VERTEX_PROJECT_VARIABLES = ["GOOGLE_CLOUD_PROJECT", "GCP_PROJECT", "GCLOUD_PROJECT"];

/**
 * Run `run` with no provider credential from the developer's environment: no
 * `*_API_KEY` or `*_TOKEN` variable, no AWS source (keys, profile files, an
 * EC2 instance role) and no Vertex project for Application Default
 * Credentials. The whole environment is restored afterwards, also when `run`
 * throws.
 */
export async function withoutAmbientCredentials<T>(run: () => Promise<T> | T): Promise<T> {
	const saved = { ...Bun.env };
	try {
		for (const name of Object.keys(Bun.env)) {
			if (/_(API_KEY|TOKEN)$/.test(name) || name.startsWith("AWS_") || VERTEX_PROJECT_VARIABLES.includes(name)) {
				delete Bun.env[name];
			}
		}
		Bun.env.AWS_EC2_METADATA_DISABLED = "true";
		Bun.env.AWS_SHARED_CREDENTIALS_FILE = "/nonexistent/omp-test-aws-credentials";
		Bun.env.AWS_CONFIG_FILE = "/nonexistent/omp-test-aws-config";
		return await run();
	} finally {
		for (const name of Object.keys(Bun.env)) {
			if (!(name in saved)) delete Bun.env[name];
		}
		Object.assign(Bun.env, saved);
	}
}
