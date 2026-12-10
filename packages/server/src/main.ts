import { loadConfig } from "./config.js";
import { createServer } from "./server.js";

const config = loadConfig(process.env);
const app = await createServer(config);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info(`${signal}: shutting down`);
    void app.close().then(() => process.exit(0));
  });
}

await app.listen({ host: config.host, port: config.port });
app.log.info(`data dir ${config.dataDir}, harness ${config.harness}`);
const health = await app.inject("/api/health");
if (!health.json<{ ok: boolean }>().ok) app.log.warn(`harness not ready: ${health.body}`);
