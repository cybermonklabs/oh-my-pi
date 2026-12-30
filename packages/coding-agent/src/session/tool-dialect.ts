import type { Model } from "@oh-my-pi/pi-ai";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { FALLBACK_DIALECT, preferredDialect } from "@oh-my-pi/pi-catalog/identity";

/** What `tools.format` selects: the model's own dialect (`auto`), the provider's tool calling (`native`), or one dialect. */
export type DialectFormat = "auto" | "native" | Dialect;

/**
 * The tool dialect a request to `model` carries under `format`, or `undefined` where the provider calls the tools
 * itself. A dialect prunes the tools from the provider schema and renders their catalog into the system prompt, so a
 * render reads this for the model it describes ({@link SessionTools.renderModel}), not for the model serving now.
 */
export function resolveDialect(
	format: DialectFormat,
	model: (Pick<Model, "supportsTools"> & Partial<Pick<Model, "id">>) | undefined,
): Dialect | undefined {
	if (format === "native") return undefined;
	if (format === "auto") {
		if (model?.supportsTools !== false) return undefined;
		if (!model.id) return "glm";
		const preferred = preferredDialect(model.id);
		return preferred === FALLBACK_DIALECT ? "glm" : preferred;
	}
	return format;
}
