import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, type DbHandle } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';

/**
 * Testcontainers helper: spin a Postgres + pgvector container, run migrations,
 * return a Drizzle client. Uses the same `pgvector/pgvector:pg16` image as
 * the compose file so the `vector` extension is available.
 *
 * Integration tests gate on `podmanAvailable()` and skip cleanly when Podman is
 * not reachable (CI/sandbox without a Podman service).
 */
export interface PgFixture {
  container: StartedPostgreSqlContainer;
  handle: DbHandle;
  url: string;
  stop: () => Promise<void>;
}

let podmanCache: boolean | undefined;

/**
 * Testcontainers speaks the Docker API, so point it at Podman's API socket
 * unless DOCKER_HOST is already set. On macOS/Windows that socket lives on the
 * host side of the Podman machine; on Linux it's the local service socket.
 */
function podmanSocket(execSync: typeof import('node:child_process').execSync): string {
  const cmd =
    process.platform === 'linux'
      ? "podman info --format '{{.Host.RemoteSocket.Path}}'"
      : "podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}'";
  return execSync(cmd, { encoding: 'utf8', timeout: 5000 }).trim();
}

/** Cheap check: can we reach Podman (and its Docker-compatible API socket)? */
export async function podmanAvailable(): Promise<boolean> {
  if (podmanCache !== undefined) return podmanCache;
  try {
    const { execSync } = await import('node:child_process');
    execSync('podman info', { stdio: 'ignore', timeout: 5000 });
    if (!process.env.DOCKER_HOST) {
      const { existsSync } = await import('node:fs');
      const socket = podmanSocket(execSync).replace(/^unix:\/\//, '');
      if (existsSync(socket)) process.env.DOCKER_HOST = `unix://${socket}`;
      // Otherwise testcontainers falls back to /var/run/docker.sock (which
      // podman-mac-helper / podman-docker link to Podman).
      else if (!existsSync('/var/run/docker.sock')) throw new Error('No Podman API socket found');
    }
    podmanCache = true;
    // Ryuk (testcontainers' reaper sidecar) can't attach to Podman's socket;
    // each fixture stops its own container, so it isn't needed.
    process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';
  } catch {
    podmanCache = false;
  }
  return podmanCache;
}

export async function startPg(): Promise<PgFixture> {
  const container = await new PostgreSqlContainer('pgvector/pgvector:pg16')
    .withDatabase('devdigest')
    .withUsername('devdigest')
    .withPassword('devdigest')
    .start();
  const url = container.getConnectionUri();
  await runMigrations(url);
  const handle = createDb(url, { max: 5 });
  return {
    container,
    handle,
    url,
    stop: async () => {
      await handle.close();
      await container.stop();
    },
  };
}
