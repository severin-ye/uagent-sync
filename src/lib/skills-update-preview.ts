import * as fs from "node:fs";
import * as path from "node:path";

export interface SkillUpdatePreview {
  name: string;
  source?: string;
  ref?: string;
  current?: string;
  latest?: string;
  outcome: "update-available" | "version-match" | "unknown" | "warning";
  evidence: string[];
}
export type SkillsPreviewFetch = (url: string) => Promise<unknown>;
const MAX_BYTES = 512 * 1024;
const versionPattern = /^v?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?$/;
function version(text: string, file: string): string | undefined {
  let value: unknown;
  try {
    if (file === "package.json") value = JSON.parse(text).version;
    else if (file === "SKILL.md") {
      // Only explicit frontmatter metadata, never example versions in the body.
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
      value = frontmatter && /^\s*version:\s*["']?([^\s"']+)/m.exec(frontmatter)?.[1];
    } else value = text.trim();
  } catch { return undefined; }
  return typeof value === "string" && versionPattern.test(value) ? value.replace(/^v/, "") : undefined;
}
function readSmall(file: string): string | undefined {
  try { return fs.statSync(file).size <= MAX_BYTES ? fs.readFileSync(file, "utf8") : undefined; } catch { return undefined; }
}
function validPath(value: string): boolean {
  return value.length <= 500 && !value.includes("\\") && !value.startsWith("/") && value.split("/").every(p => p !== ".." && p !== "." && /^[\w.-]+$/.test(p));
}
function compare(a: string, b: string): number | undefined {
  // Prereleases require a full semver ordering; do not guess.
  if (a.includes("-") || b.includes("-")) return a === b ? 0 : undefined;
  const aa = a.split(".").map(Number), bb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) if ((aa[i] ?? 0) !== (bb[i] ?? 0)) return (aa[i] ?? 0) > (bb[i] ?? 0) ? 1 : -1;
  return 0;
}
/** Fixed-host, bounded, read-only GitHub API access. Redirects are deliberately refused. */
export function createSkillsPreviewFetch(token?: string): SkillsPreviewFetch {
  return async url => {
    if (new URL(url).origin !== "https://api.github.com") throw new Error("Unsupported preview host");
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000), headers: {
      "User-Agent": "uagent-sync-preview", Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}),
    } });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > MAX_BYTES) throw new Error("GitHub response exceeds preview limit");
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength; if (size > MAX_BYTES) throw new Error("GitHub response exceeds preview limit"); chunks.push(next.value); }
    } finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
}
/** Inspect only lock-declared installed skills; never executes package/lock commands or writes files. */
export async function previewInstalledSkills(agentsHome: string, request: SkillsPreviewFetch): Promise<SkillUpdatePreview[]> {
  let skills: Record<string, Record<string, unknown>>;
  try {
    const text = readSmall(path.join(agentsHome, ".skill-lock.json"));
    const parsed = JSON.parse(text ?? "null");
    if (!parsed?.skills || typeof parsed.skills !== "object" || Array.isArray(parsed.skills)) throw new Error();
    skills = parsed.skills;
  } catch { return [{ name: "inventory", outcome: "unknown", evidence: ["Skill lock missing, oversized or invalid; installed inventory could not be confirmed"] }]; }
  const cache = new Map<string, Promise<unknown>>();
  const get = (url: string) => { let result = cache.get(url); if (!result) { result = request(url); cache.set(url, result); } return result; };
  const entries = Object.entries(skills);
  const results: SkillUpdatePreview[] = new Array(entries.length);
  let cursor = 0;
  const inspect = async ([name, entry]: [string, Record<string, unknown>]): Promise<SkillUpdatePreview> => {
    const result: SkillUpdatePreview = { name, outcome: "unknown", evidence: [] };
    if (!entry || typeof entry !== "object" || !/^[\w.-]+$/.test(name) || name === "." || name === "..") { result.evidence.push("Invalid skill lock entry"); return result; }
    const source = String(entry.source ?? ""); result.source = source;
    // source suffix @ref and explicit ref fields are pinned, never silently upgraded to HEAD.
    const match = /^([\w.-]+\/[\w.-]+)(?:@(.+))?$/.exec(source);
    if (entry.sourceType !== "github" || !match) { result.evidence.push("Unsupported source; upstream not checked"); return result; }
    const repo = match[1];
    let urlRef: string | undefined;
    if (entry.sourceUrl !== undefined) {
      try {
        const sourceUrl = new URL(String(entry.sourceUrl));
        if (sourceUrl.origin !== "https://github.com" || sourceUrl.username || sourceUrl.password || sourceUrl.search || sourceUrl.hash) throw new Error();
        const expected = `/${repo}`;
        if (sourceUrl.pathname === expected || sourceUrl.pathname === `${expected}.git`) { /* ordinary GitHub source */ }
        else if (sourceUrl.pathname.startsWith(`${expected}/tree/`)) {
          // Slash-containing refs in URL paths are ambiguous with subdirectories; refuse rather than track HEAD.
          const tail = decodeURIComponent(sourceUrl.pathname.slice(`${expected}/tree/`.length));
          if (tail.includes("/")) throw new Error();
          urlRef = tail;
        } else throw new Error();
      } catch { result.evidence.push("Unsupported or ambiguous source URL; upstream not checked"); return result; }
    }
    const refs = [entry.ref, entry.sourceRef, entry.branch, entry.tag, match[2], urlRef].filter(v => v !== undefined).map(String);
    if (new Set(refs).size > 1) { result.evidence.push("Conflicting pinned source refs; upstream not checked"); return result; }
    const ref = refs[0] ?? "HEAD"; result.ref = ref;
    if (!/^[\w./-]{1,200}$/.test(ref) || ref.includes("..")) { result.evidence.push("Invalid pinned source ref"); return result; }
    const skillPath = String(entry.skillPath ?? "SKILL.md");
    if (!validPath(skillPath) || path.posix.basename(skillPath) !== "SKILL.md") { result.evidence.push("Unsupported skill path"); return result; }
    const local = path.join(agentsHome, "skills", name);
    try { if (!fs.statSync(local).isDirectory()) throw new Error(); } catch { result.evidence.push("Lock entry has no installed skill directory"); return result; }
    const relativeDir = path.posix.dirname(skillPath);
    const files = ["VERSION", "package.json", "SKILL.md"];
    let authoritative: string | undefined;
    for (const file of files) { const text = readSmall(path.join(local, file)); const parsed = text === undefined ? undefined : version(text, file); if (parsed) { result.current = parsed; authoritative = file; result.evidence.push(`Installed ${name}/${file}: ${parsed}`); break; } }
    try {
      const base = `https://api.github.com/repos/${repo}`;
      type Commit = { sha?: string; commit?: { tree?: { sha?: string } } };
      const commit = await get(`${base}/commits/${encodeURIComponent(ref)}`) as Commit | undefined;
      if (!commit?.sha || !/^[a-f0-9]{40}$/i.test(commit.sha)) { result.evidence.push("Upstream ref missing or inaccessible"); return result; }
      result.evidence.push(`Upstream ${repo}@${ref}: ${commit.sha}; source revision (not a release)`);
      // Compare the same authoritative file, at this skill's own directory, never repository parent metadata.
      if (authoritative) {
        const remotePath = relativeDir === "." ? authoritative : `${relativeDir}/${authoritative}`;
        const data = await get(`${base}/contents/${remotePath.split("/").map(encodeURIComponent).join("/")}?ref=${commit.sha}`) as { content?: string; encoding?: string } | undefined;
        if (data?.encoding === "base64" && typeof data.content === "string" && data.content.length < MAX_BYTES * 2) result.latest = version(Buffer.from(data.content, "base64").toString("utf8"), authoritative);
        if (result.latest && result.current) {
          const ordering = compare(result.latest, result.current);
          result.outcome = ordering === 1 ? "update-available" : ordering === 0 ? "version-match" : "unknown";
          if (ordering === 0) result.evidence.push("版本号一致，内容未比对 / version matches; skill contents were not compared");
          result.evidence.push(`Upstream ${remotePath}: ${result.latest}; ${ref === "HEAD" ? "default branch" : "pinned ref respected"}`);
          if (ordering === -1) result.evidence.push("Installed version is newer than selected upstream; no downgrade inferred");
        } else result.evidence.push("Matching upstream skill version missing; cannot confirm update status");
      }
      // Version increases are authoritative. Otherwise compare only proven Git directory trees.
      if (result.outcome !== "update-available" && (!result.current || !result.latest || compare(result.latest, result.current) === 0)) {
        const hash = typeof entry.skillFolderHash === "string" ? entry.skillFolderHash : "";
        const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
        const directoryTree = async (revision: Commit): Promise<string | undefined> => {
          if (!isSha(revision.sha)) return undefined;
          if (relativeDir === ".") return isSha(revision.commit?.tree?.sha) ? revision.commit.tree.sha : undefined;
          const parent = path.posix.dirname(relativeDir), name = path.posix.basename(relativeDir);
          const parentPath = parent === "." ? "" : parent.split("/").map(encodeURIComponent).join("/");
          const listing = await get(`${base}/contents/${parentPath}?ref=${revision.sha}`);
          if (!Array.isArray(listing)) return undefined;
          const directory = listing.find(item => item?.name === name && item?.type === "dir" && isSha(item?.sha));
          return directory?.sha;
        };
        if (isSha(hash)) {
          const tree = await get(`${base}/git/trees/${hash}`) as { sha?: string; tree?: unknown } | undefined;
          let oldTree: string | undefined;
          if (tree?.sha?.toLowerCase() === hash.toLowerCase() && Array.isArray(tree.tree)) oldTree = tree.sha;
          else {
            const oldCommit = await get(`${base}/commits/${hash}`) as Commit | undefined;
            if (oldCommit?.sha?.toLowerCase() === hash.toLowerCase()) oldTree = await directoryTree(oldCommit);
          }
          const latestTree = oldTree ? await directoryTree(commit) : undefined;
          if (oldTree && latestTree) {
            result.evidence = result.evidence.filter(item => !item.includes("contents were not compared"));
            result.current = `tree:${oldTree}`; result.latest = `tree:${latestTree}`;
            result.outcome = oldTree.toLowerCase() === latestTree.toLowerCase() ? "version-match" : "update-available";
            result.evidence.push(`Compared source directory revision (not a release): ${relativeDir}; installed lock identity resolved to Git tree`);
          } else result.evidence.push("Source directory tree identity could not be proven; revision update status unknown");
        } else if (!authoritative) result.evidence.push("No authoritative installed version or proven source directory revision; update status unknown");
      }
    } catch { result.outcome = "warning"; result.evidence.push("Upstream request failed (network, timeout or GitHub access); update status unknown"); }
    return result;
  };
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => { while (cursor < entries.length) { const index = cursor++; results[index] = await inspect(entries[index]); } }));
  return results.length ? results : [{ name: "inventory", outcome: "unknown", evidence: ["No installed skills recorded in lock"] }];
}
