/**
 * An HTML export or share saved before the session loader checked the header title's type can hold a title that is
 * no string, for the session and for a subagent transcript. The viewer and the share page's loader show no such title.
 */
import { describe, expect, it } from "bun:test";
import * as vm from "node:vm";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

const shareLoaderJs = await Bun.file(new URL("../src/export/html/share-loader.js", import.meta.url)).text();

const TITLES: ReadonlyArray<{ label: string; title: unknown }> = [
	{ label: "a number", title: 42 },
	{ label: "a boolean", title: true },
	{ label: "an object", title: { text: "saved title" } },
	{ label: "an array", title: ["saved title"] },
	{ label: "null", title: null },
	{ label: "a string", title: "saved title" },
];

/** The page title the share page's loader sets for the snapshot `data`, sealed and served as a share would be. */
async function shareLoaderTitle(data: unknown): Promise<string> {
	const keyBytes = crypto.getRandomValues(new Uint8Array(32));
	const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, Bun.gzipSync(JSON.stringify(data))),
	);
	const blob = new Uint8Array(iv.length + sealed.length);
	blob.set(iv);
	blob.set(sealed, iv.length);
	const document = { title: "omp" };
	const window: { __OMP_SESSION_DATA__?: Promise<unknown> } = {};
	const context = vm.createContext({
		window,
		document,
		location: { pathname: "/s/share-test-id", hash: `#${Buffer.from(keyBytes).toString("base64url")}` },
		fetch: async () => new Response(blob),
		crypto,
		Response,
		Blob,
		DecompressionStream,
		atob,
		Uint8Array,
		Object,
	});
	vm.runInContext(shareLoaderJs, context);
	await window.__OMP_SESSION_DATA__;
	return document.title;
}

describe("the export viewer on a saved export or share whose header title is no string", () => {
	const entries = [messageEntry("m1", null, { role: "user", content: "prompt" })];
	for (const { label, title } of TITLES) {
		const isString = typeof title === "string";
		it(`titles the page ${isString ? "with a string title" : `without ${label} title`} of the session and of a subagent`, () => {
			const worker = {
				agentId: "Worker",
				parent: null,
				header: {
					type: "session",
					version: 3,
					id: "worker",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: "/tmp",
					title,
				},
				entries,
				leafId: "m1",
				aborted: false,
				malformedRecords: 0,
			};
			const { document } = renderExportViewer(entries, "m1", { header: { title }, subSessions: { Worker: worker } });
			const session = document.title;
			document.querySelector('.session-link[data-session="Worker"]')?.click();
			const subagent = document.title;
			expect({ session, subagent }).toEqual(
				isString
					? { session: "saved title · omp", subagent: "saved title · omp" }
					: { session: "Session transcript · omp", subagent: "Worker · omp" },
			);
		});

		it(`the share page's loader titles the page ${isString ? "with a string title" : `without ${label} title`}`, async () => {
			const header = {
				type: "session",
				version: 3,
				id: "shared",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: "/tmp",
				title,
			};
			expect(await shareLoaderTitle({ header, entries, leafId: "m1" })).toBe(
				isString ? "saved title — omp session" : "omp",
			);
		});
	}
});
