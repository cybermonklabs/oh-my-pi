/**
 * The lease timings of the leased rows of `../sql-two-process-witness.test.ts`: the `lease` option every store of
 * `./sql-two-process-lease-entry.ts` opens with, in this process and in the peer's. Short, so a claim lapses within
 * a row; every claim, heartbeat and fence statement is still the store's own. The expiry must exceed the heartbeat.
 */
export const LEASE = { expiryMs: 3_000, heartbeatMs: 1_000 } as const;
