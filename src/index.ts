import { Redis } from "ioredis";
import { buildApp } from "./app.js";
import { buildDbPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { PostgresGdsRepository } from "./gds/postgres-repository.js";
import { HttpUserClient } from "./users/client.js";
import { HttpPaymentClient } from "./payments/client.js";
import { HttpMeetingClient } from "./meetings/client.js";
import { HttpNotificationClient } from "./notifications/client.js";
import { HttpAiNotesClient } from "./ainotes/client.js";
import { HttpAuditLogClient } from "./admin/audit-log-client.js";
import { buildSocketServer } from "./realtime/socket-server.js";
import { logger } from "./logger.js";

const port = Number(process.env.PORT ?? 3012);

if (!process.env.INTERNAL_SERVICE_TOKEN) {
  logger.fatal("INTERNAL_SERVICE_TOKEN is not set, refusing to start");
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  logger.fatal("JWT_SECRET is not set, refusing to start (needed to verify Socket.IO connections)");
  process.exit(1);
}

const dbPool = buildDbPool();
const gdsRepository = new PostgresGdsRepository(dbPool);

// same shared ElastiCache Redis cluster doubt-service's feed cache uses, distinct key prefix
const redis = new Redis({
  host: process.env.REDIS_HOST,
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_AUTH_TOKEN,
  tls: process.env.REDIS_TLS === "true" ? {} : undefined,
});

runMigrations(dbPool)
  .then(() => {
    const app = buildApp(
      gdsRepository,
      new HttpUserClient(),
      new HttpPaymentClient(),
      new HttpMeetingClient(),
      new HttpNotificationClient(),
      new HttpAiNotesClient(),
      process.env.INTERNAL_SERVICE_TOKEN,
      new HttpAuditLogClient(),
    );
    // GDs go live, finish and get their points tallied on their own
    setInterval(() => {
      app
        .inject({
          method: "POST",
          url: "/internal/gds/sweep",
          headers: { "x-internal-service-token": process.env.INTERNAL_SERVICE_TOKEN ?? "" },
        })
        .catch((err) => logger.error({ err }, "gd lifecycle sweep failed"));
    }, 60_000);

    return app.listen({ port, host: "0.0.0.0" }).then(() => {
      buildSocketServer({
        httpServer: app.server,
        redis,
        gdsRepository,
        jwtSecret: process.env.JWT_SECRET as string,
      });
      app.log.info({ port }, "gd-service listening (REST + Socket.IO)");
    });
  })
  .catch((err) => {
    logger.error({ err }, "gd-service failed to start");
    process.exit(1);
  });
