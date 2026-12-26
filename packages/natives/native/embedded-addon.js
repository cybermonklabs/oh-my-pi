// Always null on disk. Standalone binary builds replace this module in memory
// with the target's manifest and the zstd frames of its addons (scripts/embed-native.ts).

/**
 * @typedef {Object} EmbeddedAddonFile
 * @property {string} filename
 * @property {number} size Decompressed `.node` size in bytes.
 * @property {string} sha256 SHA-256 of the decompressed `.node`, hex.
 * @property {string} zstdPath Embedded zstd frame holding the addon bytes.
 */

/**
 * @typedef {Object} EmbeddedAddon
 * @property {string} platformTag
 * @property {string} version
 * @property {EmbeddedAddonFile} file The x86-64-v2 or only addon, loaded unless `modern` is chosen.
 * @property {EmbeddedAddonFile} [modern] The x86-64-v3 addon a linux-x64 release also embeds.
 */

/** @type {EmbeddedAddon|null} */
export const embeddedAddon = null;
