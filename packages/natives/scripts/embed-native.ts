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
	/**
	 * Also embed `pi_natives.<platform>-<arch>-modern.node`, the x86-64-v3 build the
	 * loader picks on a CPU with AVX2, and fail when it is missing. The linux-x64
	 * release sets it; a build without it embeds the one addon.
	 */
	readonly modern?: boolean;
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
 * Compiled binaries instead extract each addon they embed into
 * `<natives dir>/<version>/embedded-<sha256>`, using that addon's full SHA-256.
 */
export function addonSetDigest(files: readonly AddonDigestEntry[]): string {
	return new Bun.CryptoHasher("sha256")
		.update(files.map(({ filename, sha256 }) => `${filename}\0${sha256}\n`).join(""))
		.digest("hex");
}

/** One addon's embedded form: its zstd frame and the manifest entry that names it. */
interface EmbeddedAddonEntry {
	readonly filename: string;
	readonly size: number;
	readonly sha256: string;
	readonly frame: Uint8Array;
}

/**
 * @throws when the addon is missing, or carries neither the `@oh-my-pi/pi-natives@<version>`
 * version stamp nor its legacy sentinel.
 */
async function embeddedAddonEntry(
	dir: string,
	filename: string,
	platformTag: string,
	version: string,
): Promise<EmbeddedAddonEntry> {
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
	return {
		filename,
		size: bytes.length,
		sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		frame: await Bun.zstdCompress(bytes, { level: EMBEDDED_ADDON_ZSTD_LEVEL }),
	};
}

/** The manifest's object literal for `entry`; `zstdPathProperty` names its frame. */
function manifestEntry(entry: EmbeddedAddonEntry, zstdPathProperty: string): string {
	return `{ filename: ${JSON.stringify(entry.filename)}, size: ${entry.size}, sha256: ${JSON.stringify(entry.sha256)}, ${zstdPathProperty} }`;
}

/**
 * Build the in-memory `Bun.build({ files })` overrides that embed one target's
 * addon into a standalone binary: its `<addon>.node.zst` zstd frame and a
 * replacement for the checked-in null `native/embedded-addon.js` manifest that
 * points at it. With `modern`, the target's `-modern` addon gets a frame of its
 * own and the manifest's `modern` entry. Output is a pure function of the addon
 * bytes (no timestamps, no container), which keeps release-to-release binary
 * patches small.
 *
 * The manifest carries each addon's SHA-256, computed here so a start never
 * hashes a cached addon. Each build extracts below its version into its own
 * `embedded-<sha256>` directory per addon.
 *
 * Nothing is written to disk. Bun.build shares the runtime's directory cache
 * and never re-reads it on a miss, so a process that imported omp-natives before
 * writing the frame cannot resolve it; in-memory files bypass that lookup.
 *
 * @throws when a target addon is missing, or when it lacks the
 * `@oh-my-pi/pi-natives@<version>` version stamp and legacy sentinel.
 */
export async function embeddedAddonFiles({
	platform,
	arch,
	modern = false,
	nativeDir = defaultNativeDir,
	version = packageJson.version,
}: EmbedOptions): Promise<Record<string, string | Uint8Array>> {
	const platformTag = `${platform}-${arch}`;
	// Override keys must equal the bundler's symlink-resolved module paths.
	const dir = await fs.realpath(nativeDir);
	const [file, modernFile] = await Promise.all([
		embeddedAddonEntry(dir, `pi_natives.${platformTag}.node`, platformTag, version),
		modern ? embeddedAddonEntry(dir, `pi_natives.${platformTag}-modern.node`, platformTag, version) : null,
	]);
	const imports = [`import zstdPath from ${JSON.stringify(`./${file.filename}.zst`)} with { type: "file" };`];
	const entries = [`	file: ${manifestEntry(file, "zstdPath")},`];
	if (modernFile) {
		imports.push(
			`import zstdPathModern from ${JSON.stringify(`./${modernFile.filename}.zst`)} with { type: "file" };`,
		);
		entries.push(`	modern: ${manifestEntry(modernFile, "zstdPath: zstdPathModern")},`);
	}
	const manifest = `${imports.join("\n")}

export const embeddedAddon = {
	platformTag: ${JSON.stringify(platformTag)},
	version: ${JSON.stringify(version)},
${entries.join("\n")}
};
`;

	return {
		[path.join(dir, `${file.filename}.zst`)]: file.frame,
		...(modernFile ? { [path.join(dir, `${modernFile.filename}.zst`)]: modernFile.frame } : {}),
		[path.join(dir, "embedded-addon.js")]: manifest,
	};
}
