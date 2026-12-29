import * as fs from "node:fs";
import * as path from "node:path";
import { $env, $flag } from "@oh-my-pi/pi-utils";
import { awsSharedFilePaths, hasConfiguredAwsProfile } from "../utils/aws-profile";
import { AUTHENTICATED_SENTINEL } from "./types";

export interface AwsBedrockProviderOptions extends Readonly<Record<string, unknown>> {
	/** AWS region used in the service endpoint and SigV4 credential scope. */
	region?: string;
	/** Named AWS shared-credentials/config profile. */
	profile?: string;
	/** Amazon Bedrock API key sent as a bearer token, ahead of SigV4 credential resolution. */
	bearerToken?: string;
}

/** DMI/hypervisor identity cannot change while the process runs. */
let cachedEc2Host: boolean | undefined;

function isEc2Host(): boolean {
	if (cachedEc2Host !== undefined) return cachedEc2Host;
	// Xen instances tag DMI/hypervisor UUIDs with an `ec2` prefix. Nitro instances
	// (EKS, modern EC2) expose the instance id in board_asset_tag (`i-...`) and
	// "Amazon EC2" in the DMI vendor fields; cover both so Nitro/EKS hosts aren't
	// misread as non-EC2 (product_uuid is often mode 0400 and unreadable there).
	const checks: Array<[path: string, matches: (value: string) => boolean]> = [
		["/sys/hypervisor/uuid", v => v.startsWith("ec2")],
		["/sys/devices/virtual/dmi/id/product_uuid", v => v.startsWith("ec2")],
		["/sys/devices/virtual/dmi/id/board_asset_tag", v => v.startsWith("ec2") || v.startsWith("i-")],
		["/sys/devices/virtual/dmi/id/sys_vendor", v => v.includes("amazon ec2")],
		["/sys/devices/virtual/dmi/id/bios_vendor", v => v.includes("amazon ec2")],
	];
	cachedEc2Host = false;
	for (const [candidate, matches] of checks) {
		try {
			const value = fs.readFileSync(candidate, "utf8").trim().toLowerCase();
			if (matches(value)) {
				cachedEc2Host = true;
				break;
			}
		} catch {
			// Missing/unreadable DMI metadata means this probe is inconclusive.
		}
	}
	return cachedEc2Host;
}

// Availability checks can run several times per request. Each synchronous stat
// can block the event loop for milliseconds on slow filesystems.
const AWS_SHARED_FILE_CHECK_INTERVAL_MS = 2_000;

let awsFileStamps: { paths: string; checkedAt: number; stamps: string } | undefined;
let awsProfileProbe: { key: string; value: boolean } | undefined;

/**
 * Change stamp of one shared INI file. A file that cannot be stat'ed (absent,
 * `~/.aws` is a regular file, unsearchable parent) shares one stamp:
 * `readAwsIniSync` reads every such file as absent too.
 */
function awsFileStamp(filePath: string): string {
	try {
		const stat = fs.statSync(filePath, { throwIfNoEntry: false });
		return stat ? `${stat.mtimeMs}:${stat.size}` : "-";
	} catch {
		// `throwIfNoEntry` covers ENOENT only; ENOTDIR, EACCES and ELOOP still throw.
		return "-";
	}
}

/** `process.cwd()` throws after the directory is removed, while `../credentials` can still resolve. */
function currentDirectory(): string | undefined {
	try {
		return process.cwd();
	} catch {
		return undefined;
	}
}

function statAwsSharedFiles(paths: string, credentialsPath: string, configPath: string): string {
	// Start the interval before stat so the time spent in a slow call counts.
	const checkedAt = performance.now();
	const stamps = `${awsFileStamp(credentialsPath)}\u0000${awsFileStamp(configPath)}`;
	awsFileStamps = { paths, checkedAt, stamps };
	return stamps;
}

/**
 * Reuse the parsed profile result while its environment inputs and file stamps
 * match. Environment changes take effect on the next check. File edits can
 * take up to {@link AWS_SHARED_FILE_CHECK_INTERVAL_MS} to show.
 */
function hasCachedAwsProfile(): boolean {
	const { credentialsPath, configPath } = awsSharedFilePaths();
	// Keep the paths as given so stat and open resolve `..` after a symlink the
	// same way. Include the working directory for relative paths.
	// A rooted Windows path with no drive or share still depends on the current drive.
	const relative =
		!path.isAbsolute(credentialsPath) ||
		!path.isAbsolute(configPath) ||
		(process.platform === "win32" &&
			(path.parse(credentialsPath).root.length === 1 || path.parse(configPath).root.length === 1));
	const directory = relative ? currentDirectory() : "";
	const paths = [credentialsPath, configPath, directory ?? ""].join("\u0000");
	const inputs = [
		$env.AWS_PROFILE,
		$env.AWS_SDK_LOAD_CONFIG,
		// `credential_source` profiles resolve against these.
		!!($env.AWS_ACCESS_KEY_ID && $env.AWS_SECRET_ACCESS_KEY),
		!!($env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || $env.AWS_CONTAINER_CREDENTIALS_FULL_URI),
		$env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === "true",
		paths,
	].join("\u0000");
	const cached = awsFileStamps;
	const reuse =
		directory !== undefined &&
		cached !== undefined &&
		cached.paths === paths &&
		performance.now() - cached.checkedAt < AWS_SHARED_FILE_CHECK_INTERVAL_MS;
	let key = `${inputs}\u0000${reuse ? cached.stamps : statAwsSharedFiles(paths, credentialsPath, configPath)}`;
	if (awsProfileProbe?.key === key) return awsProfileProbe.value;
	if (reuse) {
		// Read against fresh stamps. If the old stamps predate an edit, they can
		// match again after the edit is undone and retain the wrong answer.
		key = `${inputs}\u0000${statAwsSharedFiles(paths, credentialsPath, configPath)}`;
		if (awsProfileProbe?.key === key) return awsProfileProbe.value;
	}
	const value = hasConfiguredAwsProfile();
	awsProfileProbe = { key, value };
	return value;
}

export function hasAwsCredentialSource(): boolean {
	// Cheapest sources first: env checks, then the cached file probes.
	if ($env.AWS_ACCESS_KEY_ID && $env.AWS_SECRET_ACCESS_KEY) return true;
	if ($env.AWS_BEARER_TOKEN_BEDROCK) return true;
	if ($env.AWS_WEB_IDENTITY_TOKEN_FILE && $env.AWS_ROLE_ARN) return true;
	if ($env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || $env.AWS_CONTAINER_CREDENTIALS_FULL_URI) return true;
	const hasInstanceRole =
		$env.AWS_EC2_METADATA_DISABLED?.toLowerCase() !== "true" &&
		(!!$env.AWS_EC2_METADATA_SERVICE_ENDPOINT || isEc2Host());
	return hasInstanceRole || hasCachedAwsProfile();
}

/** Registry key marker for AWS transports that resolve their own bearer/IAM credentials. */
export function resolveAwsRegistryApiKey(options?: { allowSkipAuth?: boolean }): string | undefined {
	if (options?.allowSkipAuth && $flag("AWS_BEDROCK_SKIP_AUTH")) return AUTHENTICATED_SENTINEL;
	return hasAwsCredentialSource() ? AUTHENTICATED_SENTINEL : undefined;
}

/** Resolve a real AWS bearer token while filtering the registry's auth marker. */
export function resolveAwsBearerToken(apiKey?: string, bearerToken?: string): string | undefined {
	const resolvedApiKey = apiKey === AUTHENTICATED_SENTINEL ? undefined : apiKey;
	return bearerToken || resolvedApiKey || $env.AWS_BEARER_TOKEN_BEDROCK;
}
