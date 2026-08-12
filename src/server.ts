import { buildRuntimeApplication } from "./bootstrap.js";
import { createAgentOffersHttpServer } from "./http/large-header-server.js";

const {
  app,
  config,
  checkStartupReadiness,
  close
} = buildRuntimeApplication();

function log(
  level: "info" | "error",
  event: string,
  details: Readonly<Record<string, unknown>> = {}
): void {
  const line = `${JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...details
  })}\n`;
  (level === "error" ? process.stderr : process.stdout).write(line);
}

const server = createAgentOffersHttpServer(app);

async function start(): Promise<void> {
  if (config.payment_mode === "disabled") {
    listen();
    return;
  }
  try {
    // Establish infrastructure and isolated-ledger capabilities before
    // accepting payment-bearing requests. Offer freshness remains a request
    // and /readyz gate: stale data must not crash-loop the status service.
    await checkStartupReadiness();
  } catch {
    log("error", "server_startup_readiness_failed", {
      payment_mode: config.payment_mode
    });
    await close();
    process.exitCode = 1;
    return;
  }
  listen();
}

function listen(): void {
  server.listen(config.port, config.bind_host, () => {
    log("info", "server_started", {
      bind_host: config.bind_host,
      port: config.port,
      payment_mode: config.payment_mode,
      service_visibility: config.service_visibility,
      offer_data_mode: config.offer_data_mode
    });
  });
}

void start();

server.on("error", (error) => {
  log("error", "server_error", { error_type: error.name });
});

let shutdownStarted = false;

function shutdown(signal: "SIGINT" | "SIGTERM"): void {
  if (shutdownStarted) {
    return;
  }
  shutdownStarted = true;
  log("info", "server_shutdown_started", { signal });
  server.close((error) => {
    void (async () => {
      try {
        await close();
        if (error !== undefined) {
          throw error;
        }
        log("info", "server_shutdown_completed");
      } catch (shutdownError) {
        log("error", "server_shutdown_failed", {
          error_type: shutdownError instanceof Error
            ? shutdownError.name
            : "UnknownError"
        });
        process.exitCode = 1;
      }
    })();
  });
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
