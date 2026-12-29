// A fake language server that first writes its own environment to `lsp-server-env.json` in its
// working directory, then serves as the plain fake server does.
import * as fs from "node:fs";
import * as path from "node:path";

fs.writeFileSync(path.join(process.cwd(), "lsp-server-env.json"), JSON.stringify(process.env));
// Dynamic so it runs after the write: a static import evaluates first, and the fake server's
// top-level loop over stdin would hold this module's body until the client disconnects.
await import("./fake-lsp-server");
