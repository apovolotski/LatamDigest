import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const git = (...args) => execFileSync("git", args, { timeout: 15_000 });
const lockfile = "backend/package-lock.json";

export function verifyFeedSource({ trigger, source, lockSha256 }, read = git) {
  assert.match(trigger, /^[a-f0-9]{40}$/, "Invalid feed trigger revision.");
  assert.match(source, /^[a-f0-9]{40}$/, "Invalid feed source revision.");
  assert.match(lockSha256, /^[a-f0-9]{64}$/, "Missing or invalid validated lockfile hash.");
  assert.equal(createHash("sha256").update(read("show", `${source}:${lockfile}`)).digest("hex"),
    lockSha256, "Feed source does not contain the validated lockfile.");
  if (trigger !== source) {
    read("merge-base", "--is-ancestor", trigger, source);
    const changed = read("diff", "--name-only", "-z", trigger, source).toString().split("\0").filter(Boolean);
    assert.ok(changed.includes(lockfile) && changed.every(file => file === lockfile || file.startsWith("docs/api/")),
      "Only the validated lockfile and intervening published feed files may advance the feed source.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = git("rev-parse", "HEAD").toString().trim();
  const lockSha256 = process.env.FEED_LOCK_SHA256 ?? "";
  verifyFeedSource({ trigger: process.env.GITHUB_SHA ?? "", source, lockSha256 });
  console.log(`Feed source revision: ${source} (lock SHA-256: ${lockSha256})`);
}
