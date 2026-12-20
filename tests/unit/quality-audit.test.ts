import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AuditEntryInput } from "../../worker/audit.ts";

test("both quality jobs and appeals are supported audit targets", () => {
  const entries = [
    { action: "quality.score_formal", targetType: "quality_job", targetId: "job-1" },
    { action: "quality.appeal.accept", targetType: "quality_appeal", targetId: "appeal-1" },
  ] satisfies AuditEntryInput[];
  assert.deepEqual(entries.map(entry => entry.targetType), ["quality_job", "quality_appeal"]);
});
