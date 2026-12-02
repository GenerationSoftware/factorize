import {builtinSkill} from "../../skills/builtin-skills";

export interface SkillSnapshot {
  uri: string;
  digest: string;
  text: string;
}

export function snapshotBuiltinSkill(uri: string): SkillSnapshot {
  const {digest, text} = builtinSkill(uri);
  return {uri, digest, text};
}

// Run storage supplies these bytes on every open, including after a Worker upgrade.
export async function snapshotManifest(snapshots: readonly SkillSnapshot[]) {
  const { manifest,parseSkill } = await import("agents/skills");
  const names = new Set<string>();
  const skills = [];
  for (const snapshot of snapshots) {
    const bytes = new TextEncoder().encode(snapshot.text);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const digest = "sha256:" + [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
    if (digest !== snapshot.digest) throw new Error("Stored skill failed digest verification");
    const parsed = parseSkill(snapshot.text);
    if (!parsed.ok) throw new Error("Invalid stored skill");
    const {name, description, body} = parsed.value;
    if (names.has(name)) throw new Error("Duplicate skill name in run");
    names.add(name);
    skills.push({name, description, body});
  }
  return manifest({id: "factorize-run-skills", skills});
}
