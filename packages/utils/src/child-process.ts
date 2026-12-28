/* oxlint-disable eslint/no-restricted-imports -- Bun routes asynchronous Node child launches through Bun.spawn */
import childProcess from "node:child_process";

export * from "node:child_process";
export default childProcess;
