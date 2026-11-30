import {expect, it} from "vitest";
import {snapshotBuiltinSkill, snapshotManifest} from "../src/agents/application/skill-snapshot";
import {builtinSkill, builtinSkillUri} from "../src/skills/builtin-skills";

it("reconstructs the Pi source using only archived bytes even for a retired catalog", async () => {
  const saved = JSON.parse(JSON.stringify(snapshotBuiltinSkill(builtinSkillUri("use-an-api"))));
  saved.uri = "skill://factorize/retired-catalog/use-an-api/SKILL.md";
  expect(() => builtinSkill(saved.uri)).toThrow();
  const source = await snapshotManifest([saved]);
  const listing = await source.list();
  if (!listing.ok) throw listing.error;
  expect(listing.value.skills[0].skill.body).toContain("get_api_reflection");
  await expect(snapshotManifest([{...saved, text: saved.text + "changed"}])).rejects.toThrow("digest");
});
