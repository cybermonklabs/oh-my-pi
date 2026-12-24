import { isRecord } from "../utils";

/** Lowercased modality names collected from every shape an OpenAI-compatible row may use. */
export function collectModalities(values: readonly unknown[]): Set<string> {
	const modalities = new Set<string>();
	for (const value of values) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") modalities.add(entry.toLowerCase());
		}
	}
	return modalities;
}

/** Non-chat kinds a `/models` row can name by its sole output modality. */
export type AdvertisedOutputKind = "embedding" | "image";

/**
 * The non-chat kind an OpenAI-compatible `/models` row names by its sole output
 * modality. Outputs come from the row's arrays or from OpenRouter's
 * `architecture.modality` summary (`text->image`). Only endpoint-unambiguous
 * tasks are named: a row whose sole output is `embeddings` or an image.
 *
 * Anything else stays chat. Rows that also emit `text` are ordinary (multimodal)
 * chat models, and an `audio` or `video` output alone cannot distinguish a TTS
 * SKU from a music generator, or a chat response from a video-job API — those
 * need explicit task metadata this list shape does not carry.
 */
export function advertisedOutputKind(item: Readonly<Record<string, unknown>>): AdvertisedOutputKind | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const summary = typeof architecture?.modality === "string" ? architecture.modality.split("->") : [];
	const modalities = collectModalities([
		item.output,
		item.output_modalities,
		architecture?.output_modalities,
		summary.length === 2 ? summary[1].split("+") : undefined,
	]);
	if (modalities.size !== 1) return undefined;
	const [modality] = modalities;
	switch (modality) {
		case "embedding":
		case "embeddings":
			return "embedding";
		case "image":
			return "image";
		default:
			return undefined;
	}
}
