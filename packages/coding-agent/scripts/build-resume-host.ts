#!/usr/bin/env bun
/**
 * External proof build: the real CLI, generators, native embeds and build settings, plus passive test wrappers.
 * `--late-admission` builds the negative control instead: the same wrappers and one deliberate ordering mutation.
 */
import { createResumeHostTracePlugin } from "../test/session/resume-host-trace-plugin";
import { buildBinary } from "./build-binary";

const LATE_ADMISSION_FLAG = "--late-admission";
const args = process.argv.slice(2);
const unknown = args.filter(arg => arg !== LATE_ADMISSION_FLAG);
if (unknown.length > 0) throw new Error(`Unknown build-resume-host argument: ${unknown.join(" ")}`);

await buildBinary([createResumeHostTracePlugin({ lateAdmission: args.includes(LATE_ADMISSION_FLAG) })]);
