/**
 * A session id in the canonical form omp mints: a lowercase UUID, 8-4-4-4-12 hex digits.
 * Imports nothing, so the CLI flag table (which must stay free of runtime imports) can use it.
 */
export const CANONICAL_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A whole session id as a resume key takes it: 8-4-4-4-12 hex digits, in either case. A lookup by
 * such a key opens exactly the session with that id, found by the file name that records it.
 */
export const WHOLE_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
