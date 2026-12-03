import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_delegated_parent_run_idx
    ON orchestration_v2_projection_messages(
      thread_id,
      json_extract(payload_json, '$.delegatedCompletion.parentRunId'),
      run_id
    )
    WHERE CASE
      WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.delegatedCompletion.parentRunId') IS NOT NULL
      ELSE 0
    END
      AND run_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_thread_run_idx
    ON orchestration_v2_projection_subagents(thread_id, origin, run_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_node_idx
    ON orchestration_v2_projection_provider_turns(node_id)
  `;
});
