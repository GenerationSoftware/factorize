import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("recovers a committed tool receipt and marks an interrupted write uncertain", () => {
  const directory = mkdtempSync(join(tmpdir(), "factorize-agent-"));
  const run = (phase: string) => spawnSync(process.execPath, [
    join(import.meta.dirname, "fixtures/agent-recovery.mjs"), directory, phase,
  ], {encoding: "utf8", timeout: 10_000});
  try {
    const interrupted = run("start");
    expect(interrupted.status, interrupted.stderr).toBe(72);
    const resumed = run("resume");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(readFileSync(join(directory, "effects"), "utf8")).toBe("record_first\nrecord_second\n");
    const result = JSON.parse(resumed.stdout);
    expect(result.status).toBe("done");
    expect(result.entries.items).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: "pi.tool-result", model: [
        expect.objectContaining({toolName: "record_first", isError: false}),
      ]}),
      expect.objectContaining({kind: "pi.tool-result", data: {
        diagnostics: [expect.objectContaining({code: "interrupted"})],
      }}),
    ]));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
