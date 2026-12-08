import * as fs from "node:fs/promises";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };
import {
	containsLegacyVersionSentinel,
	containsVersionStamp,
	VERSION_STAMP_MAGIC,
} from "../native/version-sentinel.js";

const defaultNativeDir = path.join(import.meta.dir, "../native");

/**
 * zstd level for embedded addons. Each addon is its own frame with no
 * container header or timestamp, so identical addon bytes always embed
 * identically and consecutive binaries differ only where the addon did.
 */
export const EMBEDDED_ADDON_ZSTD_LEVEL = 19;

/** Platform/architecture pair whose addon a standalone binary embeds. */
export interface NativeEmbedTarget {
	readonly platform: string;
	readonly arch: string;
}

/** Inputs for {@link embeddedAddonFiles}. */
export interface EmbedOptions extends NativeEmbedTarget {
	/** Directory holding the built `pi_natives.*.node` addons; defaults to this package's `native/`. */
	readonly nativeDir?: string;
	/** Release the embedded addon must be stamped with; defaults to this package's version. */
	readonly version?: string;
}

/** One addon of a set {@link addonSetDigest} names. */
export interface AddonDigestEntry {
	readonly filename: string;
	/** SHA-256 of the addon's bytes, hex. */
	readonly sha256: string;
}

/**
 * The identity of a native npm package's addon set: SHA-256 over each
 * `<filename>\0<sha256>\n`, in the order given, hex. The loader stages Windows
 * packages into `<natives dir>/<version>-<first 12 hex digits>` of this digest.
 * Compiled binaries instead extract their one addon into
 * `<natives dir>/<version>/embedded-<sha256>`, using that addon's full SHA-256.
 */
export function addonSetDigest(files: readonly AddonDigestEntry[]): string {
	return new Bun.CryptoHasher("sha256")
		.update(files.map(({ filename, sha256 }) => `${filename}\0${sha256}\n`).join(""))
		.digest("hex");
}

/**
 * Build the in-memory `Bun.build({ files })` overrides that embed one target's
 * addon into a standalone binary: its `<addon>.node.zst` zstd frame and a
 * replacement for the checked-in null `native/embedded-addon.js` manifest that
 * points at it. Output is a pure function of the addon bytes (no timestamps, no
 * container), which keeps release-to-release binary patches small.
 *
 * The manifest carries the addon's SHA-256, computed here so a start never
 * hashes a cached addon. Each build extracts below its version into its own
 * `embedded-<sha256>` directory.
 *
 * Nothing is written to disk. Bun.build shares the runtime's directory cache
 * and never re-reads it on a miss, so a process that imported omp-natives before
 * writing the frame cannot resolve it; in-memory files bypass that lookup.
 *
 * @throws when the target's addon is missing, or when it lacks the
 * `@oh-my-pi/pi-natives@<version>` version stamp and legacy sentinel.
 */
export async function embeddedAddonFiles({
	platform,
	arch,
	nativeDir = defaultNativeDir,
	version = packageJson.version,
}: EmbedOptions): Promise<Record<string, string | Uint8Array>> {
	const platformTag = `${platform}-${arch}`;
	const filename = `pi_natives.${platformTag}.node`;

	// Override keys must equal the bundler's symlink-resolved module paths.
	const dir = await fs.realpath(nativeDir);
	const addonPath = path.join(dir, filename);
	let bytes: Buffer;
	try {
		bytes = await fs.readFile(addonPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		throw new Error(`No native addon found for ${platformTag}: expected ${addonPath}`);
	}
	// Pre-stamp addons (npm releases and main builds before the stamp slot)
	// identify their release by the legacy export, which the loader accepts.
	if (!containsVersionStamp(bytes, version) && !containsLegacyVersionSentinel(bytes, version)) {
		throw new Error(
			`Native addon ${addonPath} does not carry the @oh-my-pi/pi-natives@${version} version stamp ` +
				`\`${VERSION_STAMP_MAGIC}${version}\`. Rebuild it (installs stamp automatically), run ` +
				`\`bun scripts/stamp-native-version.ts ${addonPath}\`, or fetch @oh-my-pi/pi-natives-${platformTag}@${version} before embedding.`,
		);
	}

	const frame = await Bun.zstdCompress(bytes, { level: EMBEDDED_ADDON_ZSTD_LEVEL });
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const manifest = `import zstdPath from ${JSON.stringify(`./${filename}.zst`)} with { type: "file" };

export const embeddedAddon = {
	platformTag: ${JSON.stringify(platformTag)},
	version: ${JSON.stringify(version)},
	file: { filename: ${JSON.stringify(filename)}, size: ${bytes.length}, sha256: ${JSON.stringify(sha256)}, zstdPath },
};
`;

	return {
		[path.join(dir, `${filename}.zst`)]: frame,
		[path.join(dir, "embedded-addon.js")]: manifest,
	};
}
