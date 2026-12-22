/**
 * Contract: core runs a plugin's registered reducer and carry rule in its own passes (a record's fold, a carry
 * decision) through the extension boundary, so a history-guard failure either lets escape reaches the ledger.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CarryRuleError, carryOf } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import type { CustomEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { foldSessionReducers } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS as KINDS,
	keepGuard,
	openFromCut,
	readPastNow,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";

const PROBE = "probe.registered";
const entry: CustomEntry = {
	type: "custom",
	customType: PROBE,
	data: {},
	id: "probe-entry",
	parentId: null,
	timestamp: new Date(0).toISOString(),
};

let dir: TempDir;
let file: string;
let authStorage: AuthStorage;
let runtime: ExtensionRuntime;
let plugin: Extension;
/** What the plugin's reducer step and carry key run first: a test sets it to a read that fails. */
let meet: (() => void) | undefined;

beforeAll(async () => {
	dir = TempDir.createSync("@omp-registered-reducer-");
	file = await writeSessionReadFromItsCut(dir.path());
	authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	runtime = new ExtensionRuntime();
	plugin = await loadExtensionFromFactory(
		pi => {
			pi.registerSessionReducer({
				id: PROBE,
				version: 1,
				scope: "file",
				retains: "nothing",
				init: () => ({}),
				step: () => meet?.(),
				read: () => undefined,
				validate: (state): state is object => typeof state === "object" && state !== null,
			});
			pi.registerCarryRule(PROBE, {
				rule: "newest",
				key: () => {
					meet?.();
					return "probe";
				},
			});
		},
		dir.path(),
		new EventBus(),
		runtime,
		"<inline-registered>",
	);
});

afterAll(() => {
	authStorage.close();
	dir.remove();
});

describe("a plugin's registered reducer and carry rule in core's own passes", () => {
	// If this regresses, a guard failure a plugin's reducer or carry rule lets escape while core folds a record's states
	// or decides what a record carries is lost: the view released it, and core's catch of the fold, or the carry rule's
	// error that wraps it, drops it.
	it.each(KINDS)("record a guard failure they let escape: %s", async kind => {
		const opened = await openFromCut(file, dir.path());
		const sink = captureHistoryFailureSink();
		try {
			new ExtensionRunner([plugin], runtime, dir.path(), opened.manager, new ModelRegistry(authStorage));
			const view = opened.manager.extensionView();
			const kept = await keepGuard(view);
			meet = () => readPastNow(kind, view, kept);
			expect(() => foldSessionReducers([entry], new Set([entry.id]), Date.now())).toThrow();
			expect(() => carryOf(entry)).toThrow(CarryRuleError);
			opened.manager.flushHistoryFailures();
			expect(sink.reports.map(report => report.work)).toEqual([
				expect.stringContaining("an extension did not catch"),
				expect.stringContaining("an extension did not catch"),
			]);
		} finally {
			meet = undefined;
			sink.restore();
			await opened.manager.close();
		}
	});
});
