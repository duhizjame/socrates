import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const config = loadConfig(process.env);
const app = await createServer(config);

// Close cleanly: running turns stop (their CLI process groups killed) without being
// recorded as cancelled. A second signal falls through to the default handler and exits.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info(`${signal}: shutting down`);
    app.close().then(
      () => process.exit(0),
      (err: unknown) => {
        app.log.error({ err }, "shutdown failed");
        process.exit(1);
      },
    );
  });
}

await app.listen({ host: config.host, port: config.port });
app.log.info(`data dir ${config.dataDir}, harness ${config.harness}`);
const health = await app.inject("/api/health");
if (!health.json<{ ok: boolean }>().ok) app.log.warn(`harness not ready: ${health.body}`);
