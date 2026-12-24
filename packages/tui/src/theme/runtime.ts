/**
 * The active theme: a reactive signal painters read (re-painting on every
 * switch), and the controller that picks it from settings, the terminal's
 * appearance and color depth, explicit switches, previews and live reloads
 * of custom theme files.
 */
import * as fs from "node:fs";
import { pollFile } from "@oh-my-pi/pi-natives/file-poll";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import type { TerminalCapabilities } from "../driver/contract";
import { type Accessor, signal } from "../reactive";
import { type ColorDepth, depthOf } from "./color";
import { CONSERVATIVE_EMOJI, type EmojiSupport } from "./contract";
import DARK from "./data/dark.json" with { type: "json" };
import { customThemePath, loadTheme, loadThemeSync } from "./loader";
import type { SymbolPreset, ThemeJson } from "./schema";
import { createTheme, type ResolvedTheme, type ThemeOptions } from "./theme";

const active = signal<ResolvedTheme>(createTheme(DARK as ThemeJson));

/** The active theme; reading it inside a computation subscribes to theme switches. */
export const currentTheme: Accessor<ResolvedTheme> = active;

/** Make `theme` the active theme (notifies every reader). */
export function setCurrentTheme(theme: ResolvedTheme): void {
	active.set(theme);
}

/** Terminal capabilities the theme follows: color support, the background's appearance, emoji and underline drawing. */
export type ThemeCapabilities = Pick<
	TerminalCapabilities,
	"truecolor" | "colors" | "dark" | "emoji" | "styledUnderlines" | "italics"
>;

/** Theme settings the controller reads. */
export interface ThemeSettings {
	/** Theme for dark terminals in auto mode (default `dark`). */
	readonly dark?: string;
	/** Theme for light terminals in auto mode (default `light`). */
	readonly light?: string;
	/** Symbol preset override; unset uses the theme file's preset, then unicode. */
	readonly symbolPreset?: SymbolPreset;
	readonly colorBlindMode?: boolean;
}

/**
 * Why the controller published a theme: an explicit switch (`setTheme`, the
 * fallback after a failed one), a preview or its end (`preview`, `restore`),
 * a settings change (auto slots, symbol preset, color-blind mode, back to
 * auto), the terminal (appearance, color depth), or a watched custom theme
 * file changing on disk. Apps use it to tell transient repaints from
 * switches that should also redraw history.
 */
export type ThemeChangeCause = "switch" | "preview" | "settings" | "terminal" | "file";

/** Outcome of a switch or preview. */
export interface ThemeResult {
	readonly success: boolean;
	readonly error?: string;
}

/** A configured theme that failed to load, with the error, while the `dark` fallback stands in for it. */
export interface ThemeLoadError {
	readonly name: string;
	readonly error: string;
}

/** Built-in theme a failed explicit switch falls back to. */
const FALLBACK_THEME = "dark";
/** Delay after the last change to a watched theme file before reloading it. */
const RELOAD_DEBOUNCE_MS = 100;
/** Stat-poll interval for the watched custom theme file. */
const POLL_INTERVAL_MS = 500;

/**
 * Chooses and publishes the active theme. In auto mode the terminal's
 * appearance picks the dark or light slot; an explicit {@link setTheme}
 * leaves auto mode until {@link enableAuto}.
 */
export class ThemeController {
	#darkName: string;
	#lightName: string;
	#symbolPreset: SymbolPreset | undefined;
	#colorBlindMode: boolean;
	#depth: ColorDepth = "truecolor";
	#appearance: "dark" | "light" = "dark";
	#emoji: EmojiSupport = CONSERVATIVE_EMOJI;
	#styledUnderlines = false;
	#italics = true;
	#auto = true;
	#name: string;
	#request = 0;
	#stopPoll: (() => void) | undefined;
	#reloadTimer: NodeJS.Timeout | undefined;
	#watching = false;
	#loadError: ThemeLoadError | undefined;
	/**
	 * A cancelled reload, or an appearance or slot change that waited on an explicit switch, left the absorbed
	 * capabilities or settings unpublished. A follow reloads them once no explicit switch or preview is loading,
	 * unless an applied theme published them since. A shown preview also ends this: it carries the absorbed
	 * capabilities, and the restore that ends it applies a held slot or appearance.
	 */
	#unpublished = false;
	/**
	 * A slot change an explicit switch held, which no applied theme has published yet. Whichever reload applies it, a
	 * follow or the restore that ends a preview, publishes it as the settings change it is.
	 */
	#slotUnpublished = false;
	/**
	 * The request of an explicit switch still loading. Auto mode ends only when it commits, so until then it owns the
	 * request against an appearance-only change or a slot change, which would otherwise reload the auto slot over it.
	 */
	#selecting: number | undefined;
	/**
	 * The request of a preview still loading. It owns the request against a reload of unpublished state: once shown,
	 * the preview carries the absorbed capabilities, and the restore that ends it applies a held slot or appearance.
	 */
	#previewing: number | undefined;
	readonly #publish: (theme: ResolvedTheme, cause: ThemeChangeCause) => void;

	constructor(
		settings: ThemeSettings = {},
		publish: (theme: ResolvedTheme, cause: ThemeChangeCause) => void = setCurrentTheme,
	) {
		this.#darkName = settings.dark ?? "dark";
		this.#lightName = settings.light ?? "light";
		this.#symbolPreset = settings.symbolPreset;
		this.#colorBlindMode = settings.colorBlindMode ?? false;
		this.#publish = publish;
		this.#name = this.#darkName;
	}

	/** Name of the theme the controller last chose (the fallback's name after a failed switch). */
	get name(): string {
		return this.#name;
	}

	/** Theme that failed to load and is currently replaced by the `dark` fallback; cleared by the next successful load. */
	get loadError(): ThemeLoadError | undefined {
		return this.#loadError;
	}

	get auto(): boolean {
		return this.#auto;
	}

	get depth(): ColorDepth {
		return this.#depth;
	}

	get appearance(): "dark" | "light" {
		return this.#appearance;
	}

	get options(): ThemeOptions {
		return {
			depth: this.#depth,
			symbolPreset: this.#symbolPreset,
			colorBlindMode: this.#colorBlindMode,
			emoji: this.#emoji,
			styledUnderlines: this.#styledUnderlines,
			italics: this.#italics,
		};
	}

	#autoName(): string {
		return this.#appearance === "light" ? this.#lightName : this.#darkName;
	}

	/** Load the starting theme synchronously (first paint); falls back to `dark` when it cannot load. */
	initSync(capabilities?: ThemeCapabilities): void {
		if (capabilities) this.#absorb(capabilities);
		const name = this.#auto ? this.#autoName() : this.#name;
		try {
			this.#apply(name, loadThemeSync(name, this.options), "switch");
		} catch (error) {
			logger.warn("Theme loading failed, falling back to dark theme", { name, error: errorMessage(error) });
			this.#apply(FALLBACK_THEME, loadThemeSync(FALLBACK_THEME, this.options), "switch", {
				name,
				error: errorMessage(error),
			});
		}
	}

	/**
	 * Follow the terminal: depth from its color support, the auto slot from its
	 * appearance, emoji glyph forms from its emoji support, the typo mark from its
	 * underline styles. Reloads only when one changed, or when a cancelled reload
	 * left the last change unpublished; a reload still loading when `signal` aborts
	 * publishes nothing. While an explicit switch loads, an appearance-only change
	 * reloads nothing: auto mode applies it at a later follow if the switch ends
	 * without committing. Unpublished state reloads nothing while an explicit
	 * switch or a preview loads.
	 */
	async applyCapabilities(capabilities: ThemeCapabilities, signal?: AbortSignal): Promise<void> {
		if (
			!this.#absorb(capabilities) &&
			(!this.#unpublished || this.#selectionPending() || this.#previewing === this.#request)
		)
			return;
		await this.#reload(this.#slotUnpublished ? "settings" : "terminal", signal);
	}

	#selectionPending(): boolean {
		return this.#selecting === this.#request;
	}

	#absorb(capabilities: ThemeCapabilities): boolean {
		const depth = depthOf(capabilities);
		const appearance = capabilities.dark ? "dark" : "light";
		const { emoji, styledUnderlines, italics } = capabilities;
		const appearanceChanged = this.#auto && appearance !== this.#appearance;
		const deferred = appearanceChanged && this.#selectionPending();
		const changed =
			depth !== this.#depth ||
			(appearanceChanged && !deferred) ||
			emoji.vs16Wide !== this.#emoji.vs16Wide ||
			emoji.bareFits !== this.#emoji.bareFits ||
			styledUnderlines !== this.#styledUnderlines ||
			italics !== this.#italics;
		this.#depth = depth;
		this.#appearance = appearance;
		this.#emoji = emoji;
		this.#styledUnderlines = styledUnderlines;
		this.#italics = italics;
		if (deferred) this.#unpublished = true;
		return changed;
	}

	/**
	 * Switch to `name` and leave auto mode. On failure the built-in dark theme is applied. A switch still
	 * loading when `signal` aborts, or when a newer request or disposal supersedes it, applies nothing and keeps
	 * the mode.
	 */
	async setTheme(name: string, signal?: AbortSignal): Promise<ThemeResult> {
		if (signal?.aborted) return { success: false, error: "Theme change cancelled" };
		const request = ++this.#request;
		this.#selecting = request;
		try {
			const theme = await loadTheme(name, this.options);
			const dropped = this.#dropSwitch(request, signal);
			if (dropped) return dropped;
			this.#auto = false;
			this.#apply(name, theme, "switch");
			return { success: true };
		} catch (error) {
			const superseded = this.#dropSwitch(request);
			if (superseded) return superseded;
			const fallback = await loadTheme(FALLBACK_THEME, this.options);
			const dropped = this.#dropSwitch(request, signal);
			if (dropped) return dropped;
			this.#auto = false;
			this.#apply(FALLBACK_THEME, fallback, "switch");
			return { success: false, error: errorMessage(error) };
		} finally {
			if (this.#selecting === request) this.#selecting = undefined;
		}
	}

	/** Why a switch that loaded must not apply: a newer request (or disposal) took over, or its caller cancelled it. */
	#dropSwitch(request: number, signal?: AbortSignal): ThemeResult | undefined {
		if (request !== this.#request) return { success: false, error: "Theme change superseded by a newer request" };
		if (signal?.aborted) return { success: false, error: "Theme change cancelled" };
		return undefined;
	}

	/**
	 * Show `name` without changing the mode or the remembered theme; a failure keeps the current theme. While it
	 * loads, a follow reloads no unpublished state over it.
	 */
	async preview(name: string): Promise<ThemeResult> {
		const request = ++this.#request;
		this.#previewing = request;
		try {
			const theme = await loadTheme(name, this.options);
			if (request !== this.#request) return { success: false, error: "Theme preview superseded by a newer request" };
			// It carries the absorbed capabilities: an unchanged follow must not reload the remembered theme over it.
			this.#unpublished = false;
			this.#publish(theme, "preview");
			return { success: true };
		} catch (error) {
			return { success: false, error: errorMessage(error) };
		} finally {
			if (this.#previewing === request) this.#previewing = undefined;
		}
	}

	/** Re-apply the remembered theme (ends a preview). A slot change a switch held publishes as a settings change. */
	async restore(): Promise<void> {
		await this.#reload(this.#slotUnpublished ? "settings" : "preview");
	}

	/** Return to auto mode: the appearance picks the dark or light slot. */
	async enableAuto(): Promise<void> {
		this.#auto = true;
		await this.#reload("settings");
	}

	/**
	 * Change the theme of one auto slot; re-evaluates when auto mode is on. While an explicit switch loads, the slot
	 * reloads nothing: if the switch ends without committing, a later follow, or the restore that ends a preview that
	 * took over, applies it.
	 */
	async setSlot(appearance: "dark" | "light", name: string): Promise<void> {
		if (appearance === "dark") this.#darkName = name;
		else this.#lightName = name;
		if (!this.#auto) return;
		if (this.#selectionPending()) {
			this.#unpublished = true;
			this.#slotUnpublished = true;
			return;
		}
		await this.#reload("settings");
	}

	/** A reload still loading when `signal` aborts publishes nothing. */
	async setSymbolPreset(preset: SymbolPreset | undefined, signal?: AbortSignal): Promise<void> {
		this.#symbolPreset = preset;
		await this.#reload("settings", signal);
	}

	async setColorBlindMode(enabled: boolean): Promise<void> {
		this.#colorBlindMode = enabled;
		await this.#reload("settings");
	}

	/**
	 * Reload the active custom theme file when it changes on disk (debounced).
	 * Built-ins are not watched; a failed reload keeps the last good theme.
	 */
	watch(): void {
		this.#watching = true;
		this.#rewatch();
	}

	/** Stop watching and cancel pending reloads; a load still in flight applies nothing. */
	dispose(): void {
		this.#request++;
		this.#watching = false;
		this.#unwatch();
	}

	async #reload(cause: ThemeChangeCause, signal?: AbortSignal): Promise<void> {
		const name = this.#auto ? this.#autoName() : this.#name;
		const request = ++this.#request;
		// A cancel leaves the absorbed change unpublished from that moment: a follow of the same capabilities while
		// the cancelled load still runs must reload them.
		const onAbort = () => {
			if (request === this.#request) this.#unpublished = true;
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const theme = await loadTheme(name, this.options);
			if (request !== this.#request || signal?.aborted) return;
			this.#apply(name, theme, cause);
		} catch (error) {
			logger.warn("Theme reload failed", { name, error: errorMessage(error) });
			if (request !== this.#request || !this.#auto) return;
			const fallback = await loadTheme(FALLBACK_THEME, this.options);
			if (request !== this.#request || signal?.aborted) return;
			this.#apply(FALLBACK_THEME, fallback, cause, { name, error: errorMessage(error) });
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/** Publish `theme`; `loadError` names the theme it stands in for, so change listeners can report it. */
	#apply(name: string, theme: ResolvedTheme, cause: ThemeChangeCause, loadError?: ThemeLoadError): void {
		const renamed = name !== this.#name;
		this.#name = name;
		this.#loadError = loadError;
		this.#unpublished = false;
		this.#slotUnpublished = false;
		this.#publish(theme, cause);
		if (renamed && this.#watching) this.#rewatch();
	}

	#unwatch(): void {
		this.#stopPoll?.();
		this.#stopPoll = undefined;
		clearTimeout(this.#reloadTimer);
		this.#reloadTimer = undefined;
	}

	#rewatch(): void {
		this.#unwatch();
		const name = this.#name;
		const file = customThemePath(name);
		if (!fs.existsSync(file)) return;
		// A poll, not `fs.watch`: editors that save by renaming a new file over
		// the old one would leave an inode watch on the deleted file.
		this.#stopPoll = pollFile(
			file,
			() => {
				clearTimeout(this.#reloadTimer);
				this.#reloadTimer = setTimeout(() => {
					this.#reloadTimer = undefined;
					void this.#reloadWatched(name);
				}, RELOAD_DEBOUNCE_MS);
			},
			POLL_INTERVAL_MS,
		);
	}

	async #reloadWatched(name: string): Promise<void> {
		if (name !== this.#name) return;
		const request = ++this.#request;
		try {
			const theme = await loadTheme(name, this.options);
			if (request === this.#request && name === this.#name) this.#publish(theme, "file");
		} catch (error) {
			logger.debug("Theme file reload failed; keeping the last good theme", { name, error: errorMessage(error) });
		}
	}
}
