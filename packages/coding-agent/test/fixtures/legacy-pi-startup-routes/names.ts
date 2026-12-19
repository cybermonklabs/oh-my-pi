/**
 * Names that the startup-route test, the instrumented copy it builds and the observer running in that copy
 * must agree on. This module imports nothing, so a realm can evaluate it before its first `node:fs` import.
 */

/** File at the root of an instrumented copy; the observer records only in a tree that holds it. */
export const COPY_MARKER = ".legacy-pi-startup-routes-copy";

/** Directory at the root of an instrumented copy that holds one record file per observed realm. */
export const OBSERVATION_DIRECTORY = ".legacy-pi-startup-routes-observations";

/** Prefix of every line the route vehicle writes to stdout; product output never starts with it. */
export const VEHICLE_LINE_PREFIX = "@@legacy-startup-route ";

/** The TOML document a planted eager parse hands to `Bun.TOML.parse`; a parse record starting with it is the plant's. */
export const PLANTED_PARSE_INPUT = 'planted = "legacy startup routes eager parse"\n';

/** Message type that hands a planted realm the flag on which it performs its read after the transport closed. */
export const PLANTED_ARM_MESSAGE = "legacy-startup-routes-planted-arm";
