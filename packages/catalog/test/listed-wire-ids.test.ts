/**
 * Property: discovery sends no request under an id the endpoint did not list. The
 * wire id of every row it offers, each routed effort id and each authored alias's
 * target, is one the endpoint listed: bare when it is listed bare (also when it is
 * listed both ways), under the provider's prefix when it is listed only that way. A
 * route to an id the endpoint does not list is dropped; an alias whose target it does
 * not list is not offered.
 *
 * Generator: for each family below, every combination of listing forms (absent, bare,
 * under the provider's prefix, both) for its two ids, beside an unrelated listing, in
 * the order each fixed shuffle seed gives. The named cases are the regressions the
 * property was written for.
 */
import { describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	aimlApiModelManagerOptions,
	nanoGptModelManagerOptions,
	openaiModelManagerOptions,
	yoloAutoModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const GATEWAY = "https://gateway.example/v1";
const SHUFFLE_SEEDS = [7, 21, 1987] as const;

type Form = "absent" | "bare" | "prefixed" | "both";
const FORMS: readonly Form[] = ["absent", "bare", "prefixed", "both"];

interface Family {
	name: string;
	provider: "aimlapi" | "openai";
	/** The row whose wire ids are checked, and the sibling it sends to. */
	row: string;
	sibling: string;
	/** `route`: the row routes thinking efforts to the sibling; `alias`: the row is sent as the sibling. */
	link: "route" | "alias";
	/** A listing unrelated to the two ids. */
	unrelated: string;
	discover(fetch: FetchImpl): Promise<readonly ModelSpec[] | null | undefined>;
}

const families: readonly Family[] = [
	{
		name: "aimlapi effort variant",
		provider: "aimlapi",
		row: "baidu/ernie-4-5-21b-a3b",
		sibling: "baidu/ernie-4-5-21b-a3b-thinking",
		link: "route",
		unrelated: "gpt-4o",
		discover: fetch =>
			aimlApiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
	{
		name: "openai pro alias",
		provider: "openai",
		row: "gpt-5.6-sol-pro",
		sibling: "gpt-5.6-sol",
		link: "alias",
		unrelated: "gpt-4o",
		discover: fetch =>
			openaiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
	{
		name: "openai decisions alias",
		provider: "openai",
		row: "gpt-6-luna-decisions",
		sibling: "gpt-6-luna",
		link: "alias",
		unrelated: "gpt-4o",
		discover: fetch =>
			openaiModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }).fetchDynamicModels?.() ??
			Promise.resolve(undefined),
	},
];

/** Mulberry32: a small seeded generator, so each shuffle seed always gives the same order. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
	const random = seededRandom(seed);
	const result = [...items];
	for (let index = result.length - 1; index > 0; index--) {
		const swap = Math.floor(random() * (index + 1));
		[result[index], result[swap]] = [result[swap]!, result[index]!];
	}
	return result;
}

function listedForms(provider: string, id: string, form: Form): string[] {
	if (form === "absent") return [];
	if (form === "bare") return [id];
	if (form === "prefixed") return [`${provider}/${id}`];
	return [id, `${provider}/${id}`];
}

/** The id `form` sends `id` under: bare when it is listed bare, else under the prefix; undefined when unlisted. */
function listedAs(provider: string, id: string, form: Form): string | undefined {
	if (form === "absent") return undefined;
	return form === "prefixed" ? `${provider}/${id}` : id;
}

interface Case {
	family: Family;
	rowForm: Form;
	siblingForm: Form;
	listing: string[];
}

function makeCase(family: Family, rowForm: Form, siblingForm: Form, seed: number): Case {
	const listing = shuffled(
		[
			family.unrelated,
			...listedForms(family.provider, family.row, rowForm),
			...listedForms(family.provider, family.sibling, siblingForm),
		],
		seed,
	);
	return { family, rowForm, siblingForm, listing };
}

/** What the model manager sends a discovered row as, the bundled row filling what discovery left out. */
function sentAs(provider: string, row: ModelSpec) {
	const bundled = getBundledModel(provider, row.id);
	const wire = "requestModelId" in row ? (row.requestModelId ?? row.id) : (bundled?.requestModelId ?? row.id);
	const routing = "thinking" in row ? row.thinking?.effortRouting : bundled?.thinking?.effortRouting;
	return { wire, routes: Object.values(routing ?? {}), high: routing?.high };
}

async function checkCase({ family, rowForm, siblingForm, listing }: Case): Promise<void> {
	const fetch: FetchImpl = async () => Response.json({ data: listing.map(id => ({ id })) });
	const rows = (await family.discover(fetch)) ?? [];
	const listed = new Set(listing);

	// Every offered row is sent only under listed ids.
	for (const row of rows) {
		const sent = sentAs(family.provider, row);
		expect({ row: row.id, wire: sent.wire, listed: listed.has(sent.wire) }).toEqual({
			row: row.id,
			wire: sent.wire,
			listed: true,
		});
		for (const route of sent.routes) {
			expect({ row: row.id, route, listed: route !== undefined && listed.has(route) }).toEqual({
				row: row.id,
				route,
				listed: true,
			});
		}
	}

	const row = rows.find(candidate => candidate.id === family.row);
	const rowWire = listedAs(family.provider, family.row, rowForm);
	const siblingWire = listedAs(family.provider, family.sibling, siblingForm);
	if (family.link === "alias") {
		// An alias is offered only when it and its target are listed, and it is sent as its target is listed.
		const expected = rowWire !== undefined && siblingWire !== undefined ? siblingWire : undefined;
		expect(row && sentAs(family.provider, row).wire).toBe(expected);
		return;
	}
	// A row is offered when it is listed; its effort route goes to the sibling as listed, or is
	// dropped. An effort is offered only when the id it is routed to is listed: a row left with
	// no effort does not reason.
	expect(row && sentAs(family.provider, row).wire).toBe(rowWire);
	if (row) {
		expect(sentAs(family.provider, row).high).toBe(siblingWire);
		const efforts =
			"thinking" in row
				? (row.thinking?.efforts ?? [])
				: (getBundledModel(family.provider, row.id)?.thinking?.efforts ?? []);
		expect({ high: efforts.includes(Effort.High), reasoning: row.reasoning }).toEqual({
			high: siblingWire !== undefined,
			reasoning: siblingWire !== undefined,
		});
	}
}

describe("discovery sends only ids the endpoint listed", () => {
	test("the fixtures hold the links the property needs", () => {
		expect(getBundledModel("aimlapi", "baidu/ernie-4-5-21b-a3b")?.thinking?.effortRouting?.high).toBe(
			"baidu/ernie-4-5-21b-a3b-thinking",
		);
		expect(getBundledModel("openai", "gpt-5.6-sol-pro")?.requestModelId).toBe("gpt-5.6-sol");
		expect(getBundledModel("openai", "gpt-6-luna-decisions")?.requestModelId).toBe("gpt-6-luna");
	});

	test.each([
		{
			name: "aimlapi base bare, its thinking variant only under the prefix",
			family: families[0]!,
			rowForm: "bare" as const,
			siblingForm: "prefixed" as const,
		},
		{
			name: "decisions judge bare, its target only under the prefix",
			family: families[2]!,
			rowForm: "bare" as const,
			siblingForm: "prefixed" as const,
		},
		{
			name: "pro alias alone under the prefix",
			family: families[1]!,
			rowForm: "prefixed" as const,
			siblingForm: "absent" as const,
		},
	])("named case: $name", async ({ family, rowForm, siblingForm }) => {
		await checkCase(makeCase(family, rowForm, siblingForm, SHUFFLE_SEEDS[0]));
	});

	const generated = families.flatMap(family =>
		FORMS.flatMap(rowForm =>
			FORMS.flatMap(siblingForm =>
				SHUFFLE_SEEDS.map(seed => ({ name: family.name, rowForm, siblingForm, seed, family })),
			),
		),
	);
	test.each(generated)(
		"$name: row $rowForm, sibling $siblingForm, seed $seed",
		async ({ family, rowForm, siblingForm, seed }) => {
			await checkCase(makeCase(family, rowForm, siblingForm, seed));
		},
	);
});

describe("a bundled reference from another provider lends no wire ids", () => {
	test.each([
		{ provider: "yolo-auto", options: yoloAutoModelManagerOptions },
		{ provider: "nanogpt", options: nanoGptModelManagerOptions },
	])("$provider offers a listed id it borrows Cursor's row for, sent as listed", async ({ provider, options }) => {
		// Cursor's row sends `gpt-5.6-sol-fast` as `gpt-5.6-sol-none-fast` and routes efforts to
		// its own wire ids; those belong to Cursor's endpoint, not to this one's listing.
		expect(getBundledModel("cursor", "gpt-5.6-sol-fast")?.requestModelId).toBe("gpt-5.6-sol-none-fast");
		expect(getBundledModel(provider, "gpt-5.6-sol-fast")).toBeUndefined();
		const fetch: FetchImpl = async () => Response.json({ data: [{ id: "gpt-5.6-sol-fast" }] });
		const rows = (await options({ apiKey: "k", fetch }).fetchDynamicModels?.()) ?? [];
		const row = rows.find(candidate => candidate.id === "gpt-5.6-sol-fast");
		expect(row && (row.requestModelId ?? row.id)).toBe("gpt-5.6-sol-fast");
		expect(row?.thinking?.effortRouting).toBeUndefined();
	});
});
