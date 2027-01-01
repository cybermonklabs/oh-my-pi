/**
 * A published cache copy's suffix. This omp names its copies `@_` and five lowercase hex digits
 * ({@link OWN_GENERATION_SUFFIX_RE}). The `@` and six letters or digits form is an older omp's: the
 * fork's release 1 published same-version reinstall copies that way (mkdtemp), and so did the upstream
 * link-swap change (six hex digits). A key never contains `@`, so the suffix is never part of a key.
 */
export const GENERATION_SUFFIX_RE = /@(?:[a-zA-Z0-9]{6}|_[0-9a-f]{5})$/;
/**
 * The suffix of a copy this omp published. Release 1's mkdtemp suffixes hold only letters and digits,
 * so none of them has this form; only a copy with it may ever be deleted automatically.
 */
export const OWN_GENERATION_SUFFIX_RE = /^@_[0-9a-f]{5}$/;
/** A cache key's basename: `<marketplace>___<plugin>___<version>`. */
export const CACHE_BASENAME_RE = /^([a-zA-Z0-9.-]+)___([a-zA-Z0-9.-]+)___(.+)$/;
/** The longest file name, in bytes, of the filesystems the cache supports (Linux NAME_MAX). */
export const MAX_CACHE_NAME_BYTES = 255;
/** The bytes a copy's suffix adds to its key: `@_` and five hex digits, or `@` and six characters. */
export const GENERATION_SUFFIX_BYTES = 7;
/** The longest key basename that still has room for a copy's suffix: 248 bytes, as release 1 allowed. */
export const MAX_CACHE_KEY_BYTES = MAX_CACHE_NAME_BYTES - GENERATION_SUFFIX_BYTES;
