/**
 * Leaves an MCP manager with a retry armed (a remote server whose `!command`
 * header failed at startup) and nothing else to do. Usage: bun <this> <server url>
 */
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";

const url = process.argv[2];
if (!url) throw new Error("usage: mcp-armed-retry-probe.ts <server url>");
const manager = new MCPManager(process.cwd());
await manager.connectServers({ flaky: { type: "http", url, headers: { Authorization: "!false" } } }, {});
const { failed } = await manager.waitForStartup(0);
console.log(failed.map(failure => failure.name).join());
