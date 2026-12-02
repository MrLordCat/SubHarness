// In-memory relay for remote protocol v1 (src/remote/dev-relay.ts), for developing the extension and the
// remote client before the nodividin relay exists. Run after `npm run compile`:
//   node scripts/dev-relay.mjs [--port 8098] [--host 127.0.0.1] [--quiet]
// A credential `oidc.<name>` or `ticket.<name>` signs in as account <name>.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { startDevRelay } = require("../out/remote/dev-relay.js");

const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const quiet = args.includes("--quiet");
const relay = await startDevRelay({
	port: Number(option("port", "8098")),
	host: option("host", "127.0.0.1"),
	log: quiet ? undefined : (event, data) => console.log(new Date().toISOString(), event, JSON.stringify(data)),
});
console.log(`SubHarness dev relay listening on ${relay.url}`);
const stop = async () => {
	await relay.close();
	process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
