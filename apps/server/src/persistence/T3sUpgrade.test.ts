import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { BUILD_MIGRATION_HEAD, runMigrations } from "./Migrations.ts";

const checkSnapshot = (expectedHead: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [head] = yield* sql<{
      head: number;
    }>`SELECT MAX(migration_id) AS head FROM effect_sql_migrations`;
    assert.strictEqual(head?.head, expectedHead);
    const rows =
      yield* sql`SELECT event_id,command_id,event_type,payload_json FROM orchestration_events ORDER BY sequence`;
    assert.deepStrictEqual(
      rows.map((row) => ({ ...row })),
      events,
    );
    const [check] = yield* sql`PRAGMA integrity_check`;
    assert.strictEqual(check?.integrity_check, "ok");
    assert.deepStrictEqual(yield* sql`PRAGMA foreign_key_check`, []);
  });

const events = [
  {
    event_id: "homecluster-sync:message:fixture",
    command_id: null,
    event_type: "message.updated",
    payload_json: JSON.stringify({ threadId: "t1", id: "fixture", text: "隔离会话", role: "user" }),
  },
  {
    event_id: "deleted-fixture",
    command_id: "homecluster-purge:t1",
    event_type: "thread.deleted",
    payload_json: JSON.stringify({ threadId: "t1" }),
  },
];

it.effect(
  "keeps S sync and purge event records through the 0.1.15 upgrade and backup restore",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filename = path.join(dir, "upgrade.sqlite");
      const backup = path.join(dir, "before.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });
        for (const [index, event] of events.entries()) {
          yield* sql`INSERT INTO orchestration_events (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json,application_event_version)
         VALUES (${event.event_id},'thread','t1',${index},${event.event_type},'2026-12-01T00:00:00.000Z',${event.command_id},'provider',${event.payload_json},'{}',2)`;
        }
        yield* checkSnapshot(133);
        yield* sql`VACUUM INTO ${backup}`;
        yield* runMigrations();
        yield* checkSnapshot(BUILD_MIGRATION_HEAD);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
      const restored = path.join(dir, "restored.sqlite");
      yield* fs.copyFile(backup, restored);
      yield* checkSnapshot(133).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: restored })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
