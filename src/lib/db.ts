import { PrismaClient } from "@prisma/client";
import { isProductionRuntime } from "@/lib/runtime";

const POOLED_ENV_KEYS = ["POSTGRES_PRISMA_URL", "DATABASE_URL_POOLED"] as const;

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function isPoolerHost(hostname: string): boolean {
  return hostname.includes("-pooler");
}

/** PgBouncer transaction mode needs these or Prisma prepared statements fail. */
function withPoolerParams(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (!isPoolerHost(parsed.hostname)) return url;
  let changed = false;
  if (!parsed.searchParams.has("pgbouncer")) {
    parsed.searchParams.set("pgbouncer", "true");
    changed = true;
  }
  if (!parsed.searchParams.has("connect_timeout")) {
    parsed.searchParams.set("connect_timeout", "15");
    changed = true;
  }
  return changed ? parsed.toString() : url;
}

/**
 * Runtime queries should use Neon's pooled host. Migrations keep using
 * DATABASE_URL from the Prisma schema (the direct host, when that is what is set).
 * Env values are never logged.
 */
export function resolveRuntimeDatabaseUrl(): string {
  const primary = process.env.DATABASE_URL ?? "";
  const primaryHost = primary ? hostnameOf(primary) : null;
  if (primaryHost && isPoolerHost(primaryHost)) return withPoolerParams(primary);

  for (const key of POOLED_ENV_KEYS) {
    const candidate = process.env[key];
    if (!candidate) continue;
    const host = hostnameOf(candidate);
    if (host && isPoolerHost(host)) return withPoolerParams(candidate);
  }

  if (isProductionRuntime() && primaryHost && !isPoolerHost(primaryHost)) {
    console.warn(
      "DATABASE_URL is not a Neon pooler host, and POSTGRES_PRISMA_URL / DATABASE_URL_POOLED are unset. Set DATABASE_URL to the -pooler URL. See docs/DEPLOY.md.",
    );
  }
  return primary;
}

function assertDatabaseConfig(url: string) {
  if (isProductionRuntime() && url.startsWith("file:")) {
    throw new Error(
      "Production requires a Postgres DATABASE_URL (not a SQLite file: URL). See docs/DEPLOY.md.",
    );
  }
}

const runtimeDatabaseUrl = resolveRuntimeDatabaseUrl();
assertDatabaseConfig(runtimeDatabaseUrl);

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    datasources: runtimeDatabaseUrl
      ? { db: { url: runtimeDatabaseUrl } }
      : undefined,
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
