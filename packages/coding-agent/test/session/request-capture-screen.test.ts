import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	decodedCaptureRefusal,
	decodedCaptureRefusalAsync,
	ProviderRequestCaptureTurn,
	requestCaptureSecretKind,
	requestCaptureSecretKindAsync,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import rules from "../../src/session/request-capture-patterns.json";
import { refusalCases, secretKindCases } from "../helpers/request-capture-corpus";

const model = { provider: "anthropic", api: "anthropic-messages", id: "claude-fixture" } as Model;
const target = "https://api.example.invalid/v1/messages";
const headers = { "content-type": "application/json" };

/** A request body of about 8 MB whose last message is `tail`: its screen takes far longer than a timer tick. */
function longBody(tail: string): string {
	const filler = "lorem ipsum dolor sit amet ".repeat(300_000);
	return JSON.stringify({
		model: model.id,
		messages: [
			{ role: "user", content: filler },
			{ role: "user", content: tail },
		],
	});
}

async function withSession(run: (manager: SessionManager) => Promise<void>): Promise<void> {
	const dir = TempDir.createSync("@capture-screen-");
	const manager = SessionManager.create(dir.path(), dir.join("sessions"));
	try {
		await manager.ensureOnDisk();
		await run(manager);
	} finally {
		await manager.close();
		dir.removeSync();
	}
}

test("a timer runs while a long request body is screened", async () => {
	await withSession(async manager => {
		const turn = new ProviderRequestCaptureTurn(manager, "");
		const order: string[] = [];
		turn.observe("http", model, target, headers, longBody("no credential here"));
		// A real timer on purpose: the test asks whether the event loop gets to it during the screen, which a fake clock cannot show.
		const timer = new Promise<void>(resolve =>
			setTimeout(() => {
				order.push("timer");
				resolve();
			}, 0),
		);
		const capture = turn.finish().then(result => {
			order.push("screened");
			return result;
		});
		// A clean body reaches the destination check, which fails for the empty destination.
		expect(await capture).toEqual({ status: "UNCAPTURED", reason: "capture-destination-unavailable" });
		await timer;
		expect(order).toEqual(["timer", "screened"]);
	});
});

test("a credential at the end of a long body still refuses the capture and stops the session's captures", async () => {
	await withSession(async manager => {
		const secret = ["ghp_", "0123456789AbCdEfGhIj0123456789AbCdEf"].join("");
		const first = new ProviderRequestCaptureTurn(manager, "");
		first.observe("http", model, target, headers, longBody(`token ${secret}`));
		expect(await first.finish()).toEqual({ status: "UNCAPTURED", reason: "secret:github_token" });
		expect(manager.getHeader()?.requestCaptureStop).toBe("credential-match");
		const next = new ProviderRequestCaptureTurn(manager, "");
		next.observe("http", model, target, headers, JSON.stringify({ messages: [] }));
		expect(await next.finish()).toEqual({ status: "UNCAPTURED", reason: "credential-match" });
	});
});

type Verdict = string | undefined | { threw: string };
type SecretKindForm = (text: string, credentials: readonly string[]) => Promise<string | undefined>;
type RefusalForm = (
	value: unknown,
	credentials: readonly string[],
	masked?: (value: string) => boolean,
) => Promise<string | undefined>;

async function verdictOf(run: () => Promise<string | undefined> | string | undefined): Promise<Verdict> {
	try {
		return await run();
	} catch (error) {
		return { threw: error instanceof Error ? error.message : String(error) };
	}
}

/** The cases where `kind` or `refusal` answers otherwise than the form that reads at once, and every answer of the latter. */
async function compareForms(
	kind: SecretKindForm,
	refusal: RefusalForm,
): Promise<{ differ: string[]; verdicts: Verdict[] }> {
	const differ: string[] = [];
	const verdicts: Verdict[] = [];
	for (const { label, text, credentials } of secretKindCases()) {
		const expected = await verdictOf(() => requestCaptureSecretKind(text, credentials));
		verdicts.push(expected);
		if (!Bun.deepEquals(await verdictOf(() => kind(text, credentials)), expected)) differ.push(`kind ${label}`);
	}
	for (const { label, value, credentials, masked } of refusalCases()) {
		const expected = await verdictOf(() => decodedCaptureRefusal(value, credentials, masked));
		verdicts.push(expected);
		if (!Bun.deepEquals(await verdictOf(() => refusal(value, credentials, masked)), expected)) {
			differ.push(`refusal ${label}`);
		}
	}
	return { differ, verdicts };
}

test("the screen with turns answers as the screen that reads at once, for every case of the corpus", async () => {
	const { differ, verdicts } = await compareForms(requestCaptureSecretKindAsync, decodedCaptureRefusalAsync);
	expect(differ).toEqual([]);
	// The corpus reaches every answer, so an empty difference is not an empty comparison.
	const answers = new Set(verdicts.map(verdict => (typeof verdict === "object" ? "threw" : String(verdict))));
	const wanted = [
		...rules.patterns.flatMap(([kind]) => [String(kind), `secret:${kind}`]),
		"undefined",
		"request-credential",
		"nested-string-escape",
		"secret:request-credential",
		"secret:named_secret",
		"secret:session-store-mask",
		"opaque attachment",
		"threw",
	];
	expect(wanted.filter(answer => !answers.has(answer))).toEqual([]);
});

test("the comparison of the two forms reports a form that drops credentials or the mask", async () => {
	const { differ } = await compareForms(
		text => requestCaptureSecretKindAsync(text),
		(value, credentials) => decodedCaptureRefusalAsync(value, credentials),
	);
	expect(differ).toContain("kind credential/raw");
	expect(differ).toContain("kind credential/long");
	expect(differ).toContain("refusal masked/value");
	expect(differ).toContain("refusal masked/long");
	expect(differ).toContain("refusal masked/unavailable");
	expect(differ).not.toContain("kind plain");
});
