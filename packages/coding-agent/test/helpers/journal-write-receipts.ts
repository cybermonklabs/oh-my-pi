/**
 * A checked journal write for the receipt rows. Every receipt a row makes is recorded, and after the row each one
 * that settled must agree with itself: the error it settled with proves a refusal ({@link isProvenRefusal}) exactly
 * when it settled refused. A store that proved an error another write also carries, or refused with an unproven
 * one, fails the row that exercised it, whatever that row asserts itself.
 *
 * The check keeps the kind and the error each receipt settled with, not the outcome object: bun's `toMatchObject`
 * writes its asymmetric matchers into the received object, so a row's own assertion can replace an outcome's error
 * with a matcher before the check reads it.
 */
import { afterEach, expect } from "bun:test";
import {
	isProvenRefusal,
	type JournalOutcome,
	JournalWrite as StoreJournalWrite,
} from "@oh-my-pi/pi-coding-agent/session/journal-publication";

interface Settled {
	kind: JournalOutcome["kind"];
	error: Error | undefined;
}

const made: Array<{ settled?: Settled }> = [];

/** A {@link StoreJournalWrite} the agreement check reads after the row. */
export class JournalWrite extends StoreJournalWrite {
	constructor(onOutcome?: (outcome: JournalOutcome) => void) {
		super(onOutcome);
		const record: { settled?: Settled } = {};
		made.push(record);
		void this.result.then(outcome => {
			record.settled = { kind: outcome.kind, error: outcome.error };
		});
	}
}

/** After each row of the calling file, check every receipt the row made that has settled. */
export function checkReceiptAgreement(): void {
	afterEach(() => {
		const disagreeing = made
			.splice(0)
			.flatMap(record => (record.settled ? [record.settled] : []))
			.filter(settled => isProvenRefusal(settled.error) !== (settled.kind === "refused"))
			.map(settled => ({ kind: settled.kind, error: settled.error?.message }));
		expect(disagreeing).toEqual([]);
	});
}
