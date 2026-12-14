import { describe, expect, it } from "bun:test";
import {
	attachSendCredential,
	type CredentialPatch,
	createSendCredentialSource,
	hasPreparationList,
	type SendCredentialReread,
	type SendCredentialSource,
	sendPrepared,
} from "@oh-my-pi/pi-utils/send-credential";

const key = (n: number): string => ["key", n].join("-");

function countingReread(keys: readonly string[]): { reread: SendCredentialReread; calls: () => number } {
	let calls = 0;
	const reread: SendCredentialReread = async () => ({ apiKey: keys[Math.min(++calls, keys.length) - 1] });
	return { reread, calls: () => calls };
}

function sourceOf(reread: SendCredentialReread): SendCredentialSource {
	const source = createSendCredentialSource({ admitted: key(1), reread });
	expect(source).toBeDefined();
	return source!;
}

const apiKeyBuild = (apiKey: string): CredentialPatch => ({ headers: { set: { "X-Api-Key": apiKey } } });

interface Started {
	name: string;
	apiKey: string | null;
	listed: boolean;
}

/** A send that is not a fetch: it records the prepared request it started with and returns its own value. */
function recordingStart(started: Started[], name: string) {
	return (_input: string | URL | Request, init: RequestInit): string => {
		started.push({ name, apiKey: new Headers(init.headers).get("x-api-key"), listed: hasPreparationList(init) });
		return `${name}-opened`;
	};
}

describe("sendPrepared, the final step of a send that is not a fetch", () => {
	it("lets the first of two as-built requests to reach its start go as built and starts the other with the resolved key", async () => {
		const rereads = countingReread([key(2)]);
		const source = sourceOf(rereads.reread);
		const started: Started[] = [];

		const opened = await Promise.all([
			sendPrepared(
				"wss://api.example/a",
				attachSendCredential({ headers: { "X-Api-Key": key(1) } }, source, apiKeyBuild),
				recordingStart(started, "a"),
			),
			sendPrepared(
				"wss://api.example/b",
				attachSendCredential({ headers: { "X-Api-Key": key(1) } }, source, apiKeyBuild),
				recordingStart(started, "b"),
			),
		]);

		expect(opened).toEqual(["a-opened", "b-opened"]);
		expect(started).toEqual([
			{ name: "a", apiKey: key(1), listed: false },
			{ name: "b", apiKey: key(2), listed: false },
		]);
		expect(rereads.calls()).toBe(1);
	});

	it("starts nothing and takes no claim for a request aborted before its start, and starts a request with no list at once", async () => {
		const rereads = countingReread([key(2)]);
		const source = sourceOf(rereads.reread);
		const started: Started[] = [];
		const controller = new AbortController();
		const reason = new Error("caller cancelled");
		controller.abort(reason);

		await expect(
			sendPrepared(
				"wss://api.example/a",
				attachSendCredential({ headers: { "X-Api-Key": key(1) }, signal: controller.signal }, source, apiKeyBuild),
				recordingStart(started, "a"),
			),
		).rejects.toBe(reason);
		const plainInit: RequestInit = { headers: { "X-Api-Key": key(1) } };
		const plainArguments: Array<[string | URL | Request, RequestInit]> = [];
		const plain = sendPrepared("wss://api.example/plain", plainInit, (input, init) => {
			plainArguments.push([input, init]);
			return "plain-opened";
		});
		expect(plainArguments).toHaveLength(1);
		expect(plainArguments[0][1]).toBe(plainInit);
		await expect(plain).resolves.toBe("plain-opened");
		await sendPrepared(
			"wss://api.example/b",
			attachSendCredential({ headers: { "X-Api-Key": key(1) } }, source, apiKeyBuild),
			recordingStart(started, "b"),
		);

		expect(started).toEqual([{ name: "b", apiKey: key(1), listed: false }]);
		expect(rereads.calls()).toBe(0);
	});
});
