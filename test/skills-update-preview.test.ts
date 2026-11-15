import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { updateExtensions } from "../src/lib/update.js";
const evidenceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "uagent-skills-preview-"));
after(() => fs.rmSync(evidenceRoot, { recursive: true, force: true }));
const fixtureRoot = path.join(evidenceRoot, "tmp", "skills-preview");
test("dry-run checks individual installed skills and never runs an updater", async () => {
 fs.mkdirSync(path.join(fixtureRoot, "skills", "sample"), { recursive: true });
 fs.writeFileSync(path.join(fixtureRoot, "skills", "sample", "VERSION"), "1.0.0");
 fs.writeFileSync(path.join(fixtureRoot, ".skill-lock.json"), JSON.stringify({ skills: { sample: { source: "owner/repo", sourceType: "github", skillPath: "SKILL.md" } } }));
 const before = fs.readFileSync(path.join(fixtureRoot, ".skill-lock.json"), "utf8");
 const commands: string[] = [];
 try {
  const report = await updateExtensions({ dryRun: true, components: ["skills"], env: { agentsHome: fixtureRoot, installedSkills: true }, skillsPreviewFetch: async (url: string) => {
   if (url.endsWith("/commits/HEAD")) return { sha: "a".repeat(40) };
   if (url.includes("/contents/VERSION?")) return { content: Buffer.from("1.1.0").toString("base64"), encoding: "base64" };
   return undefined;
  }, executeCommand: async (file: string) => { commands.push(file); return { code: 0, output: "" }; } } as any);
  assert.match(report.text, /1\.0\.0.*→.*1\.1\.0/);
  assert.equal((report as any).skillsPreview[0].outcome, "update-available");
  assert.deepEqual(commands, []);
  assert.equal(fs.readFileSync(path.join(fixtureRoot, ".skill-lock.json"), "utf8"), before);
  assert.equal(fs.readFileSync(path.join(fixtureRoot, "skills", "sample", "VERSION"), "utf8"), "1.0.0");
 } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});
import { previewInstalledSkills, createSkillsPreviewFetch } from "../src/lib/skills-update-preview.js";
async function fixture(name: string, entry: Record<string, unknown>, files: Record<string, string>, fetcher: (url: string) => Promise<unknown>) {
 const root = path.join(evidenceRoot, "tmp", `skills-${name}`);
 fs.mkdirSync(path.join(root, "skills", name), { recursive: true });
 fs.writeFileSync(path.join(root, ".skill-lock.json"), JSON.stringify({ skills: { [name]: entry } }));
 for (const [file, contents] of Object.entries(files)) fs.writeFileSync(path.join(root, "skills", name, file), contents);
 try { return await previewInstalledSkills(root, fetcher); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const sha = "b".repeat(40);
const github = { source: "owner/repo", sourceType: "github", skillPath: "SKILL.md" };
const content = (text: string) => ({ content: Buffer.from(text).toString("base64"), encoding: "base64" });
test("same version is confirmed from matching upstream metadata", async () => {
 const [item] = await fixture("same", github, { VERSION: "1.0.0" }, async url => url.includes("/commits/") ? { sha } : content("1.0.0"));
 assert.equal(item.outcome, "version-match");
 assert.match(item.evidence.join(" "), /contents were not compared/);
});

test("root tree revision comparison is read-only and shared metadata is cached", async () => {
 const root = path.join(evidenceRoot, "tree-readonly"), oldTree = "c".repeat(40), newTree = "d".repeat(40);
 const lock = JSON.stringify({ skills: { one: { ...github, skillFolderHash: oldTree }, two: { ...github, skillFolderHash: oldTree } } });
 fs.mkdirSync(root, { recursive: true });
 fs.writeFileSync(path.join(root, ".skill-lock.json"), lock);
 for (const name of ["one", "two"]) { fs.mkdirSync(path.join(root, "skills", name), { recursive: true }); fs.writeFileSync(path.join(root, "skills", name, "SKILL.md"), "# Original"); }
 const urls: string[] = [];
 try {
  const items = await previewInstalledSkills(root, async url => { urls.push(url); return url.includes("/commits/") ? { sha, commit: { tree: { sha: newTree } } } : { sha: oldTree, tree: [] }; });
  assert.deepEqual(items.map(item => item.outcome), ["update-available", "update-available"]);
  assert.equal(urls.length, 2);
  assert.equal(fs.readFileSync(path.join(root, ".skill-lock.json"), "utf8"), lock);
  for (const name of ["one", "two"]) assert.equal(fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8"), "# Original");
 } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("missing old version and legacy hash remain unknown, never repository package version", async () => {
 const urls: string[] = [];
 const [item] = await fixture("child", { ...github, skillPath: "skills/child/SKILL.md", skillFolderHash: "a".repeat(40) }, { "SKILL.md": "# Skill\nuses version 7.0.0" }, async url => { urls.push(url); return { sha }; });
 assert.equal(item.outcome, "unknown");
 assert.equal(item.latest, undefined);
 assert.ok(urls.length >= 1);
});

test("proven folder trees compare source revisions, including legacy commit conversion", async () => {
 const oldTree = "c".repeat(40), newTree = "d".repeat(40), oldCommit = "e".repeat(40);
 for (const scenario of ["same", "changed", "commit", "invalid", "missing", "sameversion"] as const) {
  const urls: string[] = [];
  const hash = scenario === "commit" ? oldCommit : oldTree;
  const [item] = await fixture(`tree-${scenario}`, { ...github, ref: "stable", skillPath: "skills/sample/SKILL.md", skillFolderHash: hash }, scenario === "sameversion" ? { VERSION: "1.0.0" } : { "SKILL.md": "# No version" }, async url => {
   urls.push(url);
   if (url.endsWith("/commits/stable")) return { sha, commit: { tree: { sha: "f".repeat(40) } } };
   if (url.includes("/contents/skills/sample/VERSION?")) return content("1.0.0");
   if (url.endsWith(`/git/trees/${hash}`)) return scenario === "commit" || scenario === "invalid" ? undefined : { sha: oldTree, tree: [] };
   if (url.endsWith(`/commits/${oldCommit}`)) return { sha: oldCommit, commit: { tree: { sha: "a".repeat(40) } } };
   if (url.includes("/contents/skills?")) {
    if (scenario === "missing") return [];
    return [{ name: "sample", type: "dir", sha: url.endsWith(`ref=${oldCommit}`) || scenario === "same" ? oldTree : newTree }];
   }
   return undefined;
  });
  if (scenario === "invalid" || scenario === "missing") assert.equal(item.outcome, "unknown");
  else {
   assert.equal(item.outcome, scenario === "same" ? "version-match" : "update-available");
   assert.equal(item.current, `tree:${oldTree}`);
   assert.equal(item.latest, `tree:${scenario === "same" ? oldTree : newTree}`);
   assert.match(item.evidence.join(" "), /source directory revision.*not a release/);
  }
  assert.ok(urls.filter(u => u.includes("/contents/")).every(u => u.endsWith(`ref=${sha}`) || u.endsWith(`ref=${oldCommit}`)));
  assert.ok(!urls.some(u => u.includes("/commits/HEAD")));
 }
});
test("child skill metadata never uses parent repository package", async () => {
 const urls: string[] = [];
 const [item] = await fixture("nested", { ...github, skillPath: "skills/nested/SKILL.md" }, { "package.json": '{"version":"2.1.0"}' }, async url => { urls.push(url); return url.includes("/commits/") ? { sha } : content('{"version":"2.2.0"}'); });
 assert.equal(item.outcome, "update-available");
 assert.ok(urls[1].includes("/contents/skills/nested/package.json?"));
});
test("pinned ref is queried instead of HEAD and four-part versions compare correctly", async () => {
 const urls: string[] = [];
 const [item] = await fixture("pinned", { ...github, ref: "release/stable" }, { VERSION: "1.95.5.0" }, async url => { urls.push(url); return url.includes("/commits/") ? { sha } : content("1.99.5.0"); });
 assert.equal(item.outcome, "update-available");
 assert.equal(item.ref, "release/stable");
 assert.match(urls[0], /commits\/release%2Fstable$/);
 assert.ok(urls[1].endsWith(`?ref=${sha}`));
});
test("unsupported sources, missing upstream and network failure are explicit", async () => {
 for (const [name, entry, response, expected] of [
  ["unsupported", { ...github, sourceType: "well-known", source: "https://example.com" }, async () => { throw new Error("must not request"); }, "unknown"],
  ["missing", github, async () => undefined, "unknown"],
  ["network", github, async () => { throw new Error("secret-token must not leak"); }, "warning"],
 ] as const) {
  const [item] = await fixture(name, entry, { VERSION: "1.0.0" }, response);
  assert.equal(item.outcome, expected);
  assert.doesNotMatch(JSON.stringify(item), /secret-token/);
 }
});
test("shared source commit and matching files are requested once", async () => {
 const root = path.join(evidenceRoot, "tmp", "skills-dedupe"); fs.mkdirSync(root, { recursive: true });
 const skills: Record<string, unknown> = {};
 for (const name of ["one", "two"]) { skills[name] = github; fs.mkdirSync(path.join(root, "skills", name), { recursive: true }); fs.writeFileSync(path.join(root, "skills", name, "VERSION"), "1.0.0"); }
 fs.writeFileSync(path.join(root, ".skill-lock.json"), JSON.stringify({ skills }));
 const urls: string[] = [];
 try { const items = await previewInstalledSkills(root, async url => { urls.push(url); return url.includes("/commits/") ? { sha } : content("1.0.0"); }); assert.equal(items.length, 2); assert.equal(urls.length, 2); } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("other selected components explicitly remain unqueried", async () => {
 const report = await updateExtensions({ dryRun: true, components: ["mcp"], env: { installedUvTools: [] } });
 assert.deepEqual(report.previewCoverage, { checked: [], notChecked: ["mcp"] });
 assert.match(report.text, /not checked: mcp/);
});
test("network helper rejects arbitrary hosts without a request", async () => {
 await assert.rejects(createSkillsPreviewFetch()("https://example.com/"), /Unsupported preview host/);
});
test("source URL pin is honored and ambiguous or external URLs remain unknown", async () => {
 const urls: string[] = [];
 const [pinned] = await fixture("urlpin", { ...github, sourceUrl: "https://github.com/owner/repo/tree/v1.0.0" }, { VERSION: "1.0.0" }, async url => { urls.push(url); return url.includes("/commits/") ? { sha } : content("1.0.0"); });
 assert.equal(pinned.ref, "v1.0.0"); assert.match(urls[0], /commits\/v1\.0\.0$/);
 for (const sourceUrl of ["https://example.com/owner/repo", "https://github.com/owner/repo/tree/release/stable"]) {
  const [unknown] = await fixture("urlunknown", { ...github, sourceUrl }, { VERSION: "1.0.0" }, async () => { throw new Error("must not fetch"); });
  assert.equal(unknown.outcome, "unknown");
 }
});
