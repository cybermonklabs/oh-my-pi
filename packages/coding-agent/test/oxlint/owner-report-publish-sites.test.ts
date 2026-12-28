/**
 * omp/owner-report-publish-sites (scripts/oxlint/rules/owner-report-publish-sites.mjs): every published owner
 * report names the conversation it is for, only task/executor.ts publishes one, and only task/executor.ts and
 * irc/owner-report.ts send a wake relay. Real oxlint over scripts/oxlint/fixtures/owner-report-publish-sites: each
 * site planted in `bad` is found at its line, and `good`, which holds the worker wire's forwarder, a copied flag and
 * a method definition beside the bound publish, is clean.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

const SRC = "packages/coding-agent/src/";

describe("omp/owner-report-publish-sites", () => {
	it("finds each planted site: unbound, extra and foreign publishes, foreign relays, a lost relay", async () => {
		const findings = await lintFixture("owner-report-publish-sites", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file.replace(SRC, "")}:${line}`)).toEqual([
			// The owner report's send no longer marks its message as asking nothing.
			"omp/owner-report-publish-sites irc/owner-report.ts:1",
			// Arguments named as the forwarder's, in another file: unbound, and in a file not listed.
			"omp/owner-report-publish-sites irc/owner-report.ts:11",
			"omp/owner-report-publish-sites irc/owner-report.ts:11",
			// Relays of a file not listed: in a send, in an object held for one, under a test of another flag.
			"omp/owner-report-publish-sites session/planted-relay.ts:2",
			"omp/owner-report-publish-sites session/planted-relay.ts:3",
			"omp/owner-report-publish-sites session/planted-relay.ts:5",
			// A publish with no conversation, then one beyond the census.
			"omp/owner-report-publish-sites task/executor.ts:3",
			"omp/owner-report-publish-sites task/executor.ts:4",
			// The forwarder's file holds no forwarder: the listed one passes its arguments out of order (unbound, and
			// in a file not listed), and a function outside it that names its arguments alike is exempt from nothing.
			"omp/owner-report-publish-sites thread/services/async-jobs.ts:1",
			"omp/owner-report-publish-sites thread/services/async-jobs.ts:7",
			"omp/owner-report-publish-sites thread/services/async-jobs.ts:7",
			"omp/owner-report-publish-sites thread/services/async-jobs.ts:13",
			"omp/owner-report-publish-sites thread/services/async-jobs.ts:13",
			// A bound publish, through an optional call, in a file not listed.
			"omp/owner-report-publish-sites tools/planted-publish.ts:2",
		]);
	});

	it("passes a tree whose one publish is bound, beside the forwarder and a copied flag", async () => {
		expect(await lintFixture("owner-report-publish-sites", "good")).toEqual([]);
	});
});
