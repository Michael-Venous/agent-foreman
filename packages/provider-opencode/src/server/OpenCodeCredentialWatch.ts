import * as NodeSqlite from "node:sqlite";

import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

const DEFAULT_CREDENTIAL_POLL_INTERVAL = "5 seconds";

// OpenCode rotates OAuth tokens in place. Refreshing the same account must not look like a switch.
const VOLATILE_CREDENTIAL_FIELDS = new Set([
  "access",
  "accessToken",
  "expires",
  "expiresAt",
  "idToken",
  "refresh",
  "refreshToken",
]);

class OpenCodeCredentialReadError extends Schema.TaggedError<OpenCodeCredentialReadError>()(
  "OpenCodeCredentialReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {}

const sha256Hex = Effect.fn("sha256Hex")(
  function* (value: string) {
    const digest = yield* Digest.Digest;
    const bytes = yield* digest.digest(Digest.sha256, new TextEncoder().encode(value));
    return Hex.encode(bytes);
  },
  (effect) => effect.pipe(Effect.orDie),
);

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
};

const stableCredentialValue = (value: unknown): string => {
  if (typeof value !== "string") return "";
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    return `raw:${value}`;
  }
  if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
    const stable: Record<string, unknown> = { ...(decoded as Record<string, unknown>) };
    for (const key of VOLATILE_CREDENTIAL_FIELDS) delete stable[key];
    return `json:${stableJson(stable)}`;
  }
  return `json:${stableJson(decoded)}`;
};

const isMissingCredentialTable = (cause: unknown) =>
  cause instanceof Error &&
  ((cause as NodeJS.ErrnoException).code === "ENOENT" || /no such table/i.test(cause.message));

const readStoredCredentialFingerprint = Effect.fn("readStoredCredentialFingerprint")(
  function* (databasePath: string) {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(databasePath))) return "database:missing";
    const raw = yield* Effect.try({
      try: (): string | undefined => {
        try {
          const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
          try {
            database.exec("PRAGMA busy_timeout = 100");
            const rows = database
              .prepare("SELECT * FROM credential ORDER BY id")
              .all() as ReadonlyArray<Record<string, unknown>>;
            return stableJson(
              rows.map((row) => ({
                id: row.id ?? null,
                integrationId: row.integration_id ?? null,
                active: row.active ?? null,
                label: row.label ?? null,
                value: stableCredentialValue(row.value),
              })),
            );
          } finally {
            database.close();
          }
        } catch (cause) {
          if (isMissingCredentialTable(cause)) return undefined;
          throw cause;
        }
      },
      catch: (cause) => new OpenCodeCredentialReadError({ databasePath, cause }),
    });
    return raw === undefined
      ? "database:no-credentials-table"
      : `rows:${yield* sha256Hex(raw)}`;
  },
);

const readCredentialFileFingerprint = Effect.fn("readCredentialFileFingerprint")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const contents = yield* fs.readFileString(filePath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      }),
    );
    return contents === undefined ? "file:missing" : `file:${yield* sha256Hex(contents)}`;
  },
);

/**
 * Hashes the active OpenCode account state without retaining tokens. OAuth access/refresh
 * rotations are ignored; account switches, sign-ins/out, and credential replacements change it.
 */
export const readOpenCodeCredentialFingerprint = Effect.fn(
  "readOpenCodeCredentialFingerprint",
)(function* (environment: NodeJS.ProcessEnv) {
  const path = yield* Path.Path;
  const home =
    environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory);
  const dataHome = environment.XDG_DATA_HOME || path.join(home, ".local", "share");
  const opencodeDirectory = path.join(dataHome, "opencode");
  const databaseFile = environment.OPENCODE_DB ?? "opencode.db";
  const database =
    databaseFile === ":memory:"
      ? Effect.succeed("database:memory")
      : readStoredCredentialFingerprint(path.resolve(opencodeDirectory, databaseFile));
  const auth =
    environment.OPENCODE_AUTH_CONTENT !== undefined
      ? sha256Hex(environment.OPENCODE_AUTH_CONTENT).pipe(Effect.map((hash) => `inline:${hash}`))
      : readCredentialFileFingerprint(path.join(opencodeDirectory, "auth.json"));
  const account = readCredentialFileFingerprint(path.join(opencodeDirectory, "account.json"));
  const parts = yield* Effect.all([database, auth, account], {
    concurrency: "unbounded",
  });
  return yield* sha256Hex(parts.join("\n"));
});

/**
 * Polls OpenCode's local account store and runs `onChange` when the active account or its
 * stored credentials change. The first successful read only establishes a baseline.
 */
export const watchOpenCodeCredentialChanges = Effect.fn("watchOpenCodeCredentialChanges")(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly onChange: Effect.Effect<void>;
    readonly interval?: Duration.Input;
  }) {
    let previous: string | undefined;
    const poll = Effect.gen(function* () {
      const current = yield* readOpenCodeCredentialFingerprint(input.environment).pipe(
        Effect.map((fingerprint): string | null => fingerprint),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logDebug(
                "Could not read OpenCode credentials; will check again.",
                { cause: Cause.pretty(cause) },
              ).pipe(Effect.as(null)),
        ),
      );
      if (current === null) return;
      if (previous === undefined) {
        previous = current;
        return;
      }
      if (current === previous) return;
      previous = current;
      yield* Effect.logInfo("OpenCode credentials changed; refreshing the managed server.");
      yield* input.onChange.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to refresh OpenCode after a credential change.", {
                cause: Cause.pretty(cause),
              }),
        ),
      );
    });
    yield* poll.pipe(
      Effect.repeat(Schedule.spaced(input.interval ?? DEFAULT_CREDENTIAL_POLL_INTERVAL)),
      Effect.forkScoped,
    );
  },
);
