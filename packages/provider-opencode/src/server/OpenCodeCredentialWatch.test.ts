import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import {
  readOpenCodeCredentialFingerprint,
  watchOpenCodeCredentialChanges,
} from "./OpenCodeCredentialWatch.ts";

const layer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const makeCredentialDatabase = Effect.fn("makeTestCredentialDatabase")(function* (
  databasePath: string,
) {
  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(databasePath)),
    (database) => Effect.sync(() => database.close()),
  );
  database.exec(
    "CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text, value text, active integer, time_created integer, time_updated integer)",
  );
  return { database, insert: database.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)") };
});

const oauthCredential = (input: {
  readonly email: string;
  readonly access: string;
  readonly refresh: string;
  readonly expires: number;
}) =>
  JSON.stringify({
    type: "oauth",
    methodID: "device",
    refresh: input.refresh,
    access: input.access,
    expires: input.expires,
    metadata: { email: input.email, accountID: input.email },
  });

it.effect(
  "fingerprints account switches and credential replacements but not OAuth token rotation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${dataHome}/opencode`);
      const { database, insert } = yield* makeCredentialDatabase(
        `${dataHome}/opencode/opencode.db`,
      );
      const environment = { XDG_DATA_HOME: dataHome };
      insert.run(
        "cred_old",
        "opencode",
        "old@example.com",
        oauthCredential({ email: "old@example.com", access: "a1", refresh: "r1", expires: 1 }),
        1,
        1,
        1,
      );
      const initial = yield* readOpenCodeCredentialFingerprint(environment);

      database
        .prepare("UPDATE credential SET value = ? WHERE id = 'cred_old'")
        .run(
          oauthCredential({ email: "old@example.com", access: "a2", refresh: "r2", expires: 9 }),
        );
      expect(yield* readOpenCodeCredentialFingerprint(environment)).toBe(initial);

      insert.run(
        "cred_new",
        "opencode",
        "new@example.com",
        oauthCredential({ email: "new@example.com", access: "a3", refresh: "r3", expires: 2 }),
        1,
        2,
        2,
      );
      database.prepare("UPDATE credential SET active = 0 WHERE id = 'cred_old'").run();
      const switched = yield* readOpenCodeCredentialFingerprint(environment);
      expect(switched).not.toBe(initial);

      insert.run(
        "cred_key",
        "deepseek",
        "API key",
        JSON.stringify({ type: "key", key: "sk-one" }),
        1,
        3,
        3,
      );
      const withKey = yield* readOpenCodeCredentialFingerprint(environment);
      database
        .prepare("UPDATE credential SET value = ? WHERE id = 'cred_key'")
        .run(JSON.stringify({ type: "key", key: "sk-two" }));
      expect(yield* readOpenCodeCredentialFingerprint(environment)).not.toBe(withKey);

      yield* fs.writeFileString(
        `${dataHome}/opencode/auth.json`,
        JSON.stringify({ deepseek: { type: "api", key: "one" } }),
      );
      const withAuthFile = yield* readOpenCodeCredentialFingerprint(environment);
      yield* fs.writeFileString(
        `${dataHome}/opencode/auth.json`,
        JSON.stringify({ deepseek: { type: "api", key: "two" } }),
      );
      expect(yield* readOpenCodeCredentialFingerprint(environment)).not.toBe(withAuthFile);
    }).pipe(Effect.provide(layer)),
);

it.effect("refreshes once after an account switch and ignores token rotation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataHome = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${dataHome}/opencode`);
    const { database, insert } = yield* makeCredentialDatabase(
      `${dataHome}/opencode/opencode.db`,
    );
    insert.run(
      "cred_old",
      "opencode",
      "old@example.com",
      oauthCredential({ email: "old@example.com", access: "a1", refresh: "r1", expires: 1 }),
      1,
      1,
      1,
    );
    const changed = yield* Deferred.make<void>();
    const changes = yield* Ref.make(0);
    yield* watchOpenCodeCredentialChanges({
      environment: { XDG_DATA_HOME: dataHome },
      interval: "5 seconds",
      onChange: Ref.update(changes, (count) => count + 1).pipe(
        Effect.andThen(Deferred.succeed(changed, undefined).pipe(Effect.ignore)),
      ),
    });
    yield* TestClock.adjust("1 millis");

    database
      .prepare("UPDATE credential SET value = ? WHERE id = 'cred_old'")
      .run(oauthCredential({ email: "old@example.com", access: "a2", refresh: "r2", expires: 9 }));
    yield* TestClock.adjust("5 seconds");
    expect(yield* Ref.get(changes)).toBe(0);

    insert.run(
      "cred_new",
      "opencode",
      "new@example.com",
      oauthCredential({ email: "new@example.com", access: "a3", refresh: "r3", expires: 2 }),
      1,
      2,
      2,
    );
    database.prepare("UPDATE credential SET active = 0 WHERE id = 'cred_old'").run();
    yield* TestClock.adjust("5 seconds");
    yield* Deferred.await(changed);
    expect(yield* Ref.get(changes)).toBe(1);

    yield* TestClock.adjust("5 seconds");
    expect(yield* Ref.get(changes)).toBe(1);
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))),
);
