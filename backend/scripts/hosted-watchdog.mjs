import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WORKFLOWS, mainRun, recoveryDecision, recordScheduled, validateHealth,
  reconcileReceiptRuns, supersedeRecoveredReceipts, unconfirmedReceipt } from "../src/watchdogPolicy.js";

import { isUnavailableFeed } from "../src/feedFreshness.js";
import { verifyFeedSource } from "./verify-feed-source.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const stateBranch = "latam-monitor-state";
const statePath = "monitor/state.json";
const hash = data => createHash("sha256").update(data).digest("hex");
const iso = now => new Date(now).toISOString();
const repairJobNames = ["check", "static-feeds", "publish-security-update"];
const inlineRepairJob = name => repairJobNames.some(job => name === `security-repair / ${job}`);

export const INSPECTION_VERSION = 6;
export const needsInspection = previous => !previous ||
  ((previous.inspectionVersion ?? 1) < INSPECTION_VERSION &&
    (previous.valid === false || Boolean(previous.tests?.refresh && !previous.publicationCommit)));
export function recordInspection(state, run, inspected) {
  const key = `${run.id}:${run.run_attempt}`;
  const previous = state.inspected[key];
  if (previous) inspected.verificationHistory = [...(previous.verificationHistory ?? []), {
    inspectionVersion: previous.inspectionVersion ?? 1, verifiedAt: previous.verifiedAt,
    valid: previous.valid, issues: previous.issues, completeLogSha256: previous.completeLogSha256
  }];
  state.inspected[key] = Object.fromEntries(Object.entries(inspected)
    .filter(([field]) => !["annotations", "publication"].includes(field)));
}
export function decodeJSON(value, context) {
  try { return JSON.parse(value); }
  catch { throw new Error(`Invalid JSON in ${context}; source contents are not logged.`); }
}
export function receiptFromLogs(logs) {
  const values = [...new Set([...logs.matchAll(/Maintenance receipt: ([A-Za-z0-9-]{1,120})(?:\s|$)/g)].map(match => match[1]))];
  if (values.length > 1) throw new Error("Conflicting hosted dispatch receipts in run logs.");
  return values[0];
}
const runCommand = (command, args, options = {}) => {
  try { return execFileSync(command, args, { cwd: root, encoding: "utf8", timeout: 60_000, maxBuffer: 32_000_000, ...options }); }
  catch (error) {
    const status = /HTTP (\d{3})/.exec(error.stderr?.toString() ?? "")?.[1];
    throw Object.assign(new Error(`Monitor ${command} operation failed${status ? ` (HTTP ${status})` : ""}; inspect the associated workflow, not raw provider output.`), {
      transient: status === "429" || Number(status) >= 500
    });
  }
};

export class GitHub {
  constructor({ repository, token, transport = fetch }) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !token) throw new Error("Repository-scoped GitHub access is required.");
    this.repository = repository;
    this.token = token;
    this.transport = transport;
  }
  async request(endpoint, { method = "GET", body, missing = false } = {}) {
    // Writes, particularly dispatches, are never automatically retried after an
    // ambiguous response. A reserved receipt survives runner loss or timeout.
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await this.transport(`https://api.github.com/repos/${this.repository}/${endpoint}`, {
          method, headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
          body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000), redirect: "error"
        });
      } catch {
        if (method === "GET" && attempt < 2) continue;
        throw Object.assign(new Error(`GitHub ${method} transport unavailable; an uncertain write will not be repeated.`), { transient: true });
      }
      if (missing && response.status === 404) return null;
      if (method === "GET" && response.status >= 500 && attempt < 2) continue;
      if (!response.ok) throw Object.assign(new Error(`GitHub ${method} request failed (HTTP ${response.status}); access or service review required.`), {
        httpStatus: response.status,
        transient: response.status >= 500 || response.status === 429 || (response.status === 403 && response.headers?.get("x-ratelimit-remaining") === "0")
      });
      return response.status === 204 ? null : decodeJSON(await response.text(), `GitHub ${method} ${endpoint}`);
    }
  }
  async pages(endpoint, field) {
    const result = [];
    for (let page = 1; page <= 20; page++) {
      const data = await this.request(`${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = field ? data[field] : data;
      if (!Array.isArray(items)) throw new Error("Unexpected GitHub pagination response.");
      result.push(...items);
      if (items.length < 100) return result;
    }
    throw new Error("Monitor pagination limit reached; refusing an incomplete inspection.");
  }
  async runs(kind) {
    // Thirty days bounds work on recovery after an extended service interruption.
    const now = Date.now();
    const day = 86_400_000;
    const since = new Date(now - 30 * day).toISOString().slice(0, 10);
    const list = created => this.pages(
      `actions/workflows/${WORKFLOWS[kind].file}/runs?branch=main&created=${encodeURIComponent(created)}`, "workflow_runs");
    if (kind !== "backend") return (await list(`>=${since}`)).filter(run => mainRun(run, this.repository));

    // The extra security scans can exceed GitHub's 1,000-run search cap in
    // 30 days. Keep the full review window without counting scans as daily CI.
    const midpoint = new Date(now - 15 * day).toISOString().slice(0, 10) + "T00:00:00Z";
    const [recent, earlier] = await Promise.all([list(`>=${midpoint}`), list(`${since}T00:00:00Z..${midpoint}`)]);
    const runs = new Map();
    for (const run of [...recent, ...earlier]) {
      const preflight = ["schedule", "workflow_dispatch"].includes(run.event) && run.display_title === "Backend Security Preflight";
      if (!preflight && mainRun(run, this.repository) && !runs.has(run.id)) runs.set(run.id, run);
    }
    return [...runs.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  }
  async runLogs(run, jobs) {
    if (![run.id, run.run_attempt].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("Invalid run log identity.");
    // Use the same run-archive transport as gh run view, but read its original
    // per-job files instead of the human-facing UNKNOWN STEP display labels.
    const endpoint = `repos/${this.repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/logs`;
    const archive = runCommand("gh", ["api", endpoint], { encoding: null });
    const logs = await readJobLogArchive(archive, jobs.filter(job => !inlineRepairJob(job.name)));
    for (const job of jobs.filter(job => inlineRepairJob(job.name) && job.conclusion !== "skipped")) {
      if (!Number.isSafeInteger(job.id) || job.id <= 0) throw new Error("Invalid repair job identity.");
      // Reusable workflow job names contain a slash. Retrieve the complete
      // original job by ID rather than guessing how its archive path is escaped.
      logs[job.id] = runCommand("gh", ["api", `repos/${this.repository}/actions/jobs/${job.id}/logs`]);
    }
    return logs;
  }
  workflowSource(kind, run) {
    if (!WORKFLOWS[kind] || !/^[a-f0-9]{40}$/.test(run.head_sha)) throw new Error("Invalid workflow source identity.");
    return runCommand("git", ["show", `${run.head_sha}:.github/workflows/${WORKFLOWS[kind].file}`]);
  }
}

export async function readJobLogArchive(archive, jobs) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "latam-job-logs-"));
  try {
    const file = path.join(directory, "logs.zip");
    await fs.writeFile(file, archive);
    const entries = runCommand("unzip", ["-Z1", file]).split(/\r?\n/);
    const logs = {};
    for (const job of jobs.filter(job => job.conclusion !== "skipped")) {
      const suffix = `_${job.name}.txt`;
      const matching = entries.filter(entry => /^\d+_[A-Za-z0-9_. -]+\.txt$/.test(entry) && entry.endsWith(suffix));
      if (matching.length !== 1) throw new Error(`Original log archive has missing or ambiguous evidence for job ${job.id}.`);
      // Never extract archive paths onto disk; only read the selected stdout file.
      logs[job.id] = runCommand("unzip", ["-p", file, matching[0]]);
    }
    return logs;
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

// Reviewed source contracts: these exact workflows run the required commands
// with bash -e and no continue-on-error. A source change must be reviewed and
// this contract regression updated before it can use the metadata fallback.
const inlineFeedContract = "f9fc7695e9024b6699224163e1612cf29a27004dcc5fc756c821be3786204639";
const blockingWorkflows = {
  backend: new Set([
    "28408fbf6dbaf28c6392cc18701ffe8405d5becf8908777c185a5cb09cc44003",
    "a99edb61a3a2845cf4ce6ed508e466fcc5546b73bfe39251e8a9aa13197ff889",
    "c9334a4fc5df7141ee3b80b8772ab64a22f37a900affe7b4d14a873639990a2c"
  ]),
  feeds: new Set(["da3d2de6b1dcaba07902a7e3654a1fc28bff65ed7cb5702887d582b383fd0e44", inlineFeedContract])
};
export function workflowContract(kind, source) {
  const sha256 = typeof source === "string" ? hash(source) : undefined;
  return sha256 && blockingWorkflows[kind]?.has(sha256) ? { kind, sha256 } : undefined;
}

export function commandEvidence(jobs, jobLogs, spec, contract) {
  const matching = jobs.filter(job => job.name === spec.job), job = matching[0];
  if (matching.length !== 1 || job.conclusion !== "success") return;
  const raw = jobLogs[job.id] ?? "", rawLines = raw.split(/\r?\n/);
  const lines = rawLines.map(line => line.replace(/\uFEFF/g, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim());
  const starts = lines.flatMap((line, i) => line === `##[group]Run ${spec.commands[0]}` ? [i] : []);
  if (starts.length !== 1) return;
  const start = starts[0], next = lines.findIndex((line, i) => i > start && line.startsWith("##[group]"));
  const block = lines.slice(start + 1, next < 0 ? undefined : next), headerEnd = block.indexOf("##[endgroup]");
  if (headerEnd < 0 || !spec.commands.every(command => block.slice(0, headerEnd).includes(command))) return;
  const steps = job.steps?.filter(step => step.name === spec.step) ?? [];
  const metadataMissing = Array.isArray(job.steps) && job.steps.length === 0;
  let source, stepNumber;
  if (!metadataMissing) {
    // Explicit skipped/failed/missing/ambiguous steps can never use fallback.
    if (steps.length !== 1 || steps[0].conclusion !== "success") return;
    source = "github-step-and-original-log"; stepNumber = steps[0].number;
  } else {
    if (!contract || !blockingWorkflows[contract.kind]?.has(contract.sha256) ||
        !block.slice(0, headerEnd).includes("shell: /usr/bin/bash -e {0}")) return;
    source = "original-log-and-reviewed-blocking-workflow";
  }
  const output = block.slice(headerEnd + 1);
  if (output.some(line => /##\[error\]Process completed with exit code [1-9]/.test(line))) return;
  const timestamp = index => Date.parse(rawLines[index]?.replace(/\uFEFF/g, "").match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1]);
  return { output, startedAt: timestamp(start), completedAt: timestamp(next),
    proof: { jobId: job.id, ...(stepNumber ? { stepNumber } : {}), source,
      ...(metadataMissing ? { workflowSha256: contract.sha256 } : {}),
      jobLogSha256: hash(raw), jobLogLines: rawLines.length } };
}

export function inspectAudits(kind, jobs, jobLogs, contract) {
  const scoped = "npm audit --omit=dev --workspace=@latam-digest/static-feeds --include-workspace-root=false";
  const specs = kind === "feeds" ? [{ job: "refresh", step: "Check pipeline", commands: [
    "npm run check --workspace=@latam-digest/static-feeds", "npm test --workspace=@latam-digest/static-feeds", scoped
  ] }] : [
    { job: "check", step: "Run npm audit --omit=dev", commands: ["npm audit --omit=dev"] },
    { job: "static-feeds", step: `Run ${scoped}`, commands: [scoped] }
  ];
  const audits = {}, evidence = {}, issues = [];
  for (const spec of specs) {
    const executed = commandEvidence(jobs, jobLogs, spec, contract?.kind === kind ? contract : undefined);
    // A clean install, another job, a skipped audit, or an echoed success
    // string cannot substitute for this successful production audit step.
    if (!executed?.output.includes("found 0 vulnerabilities")) {
      issues.push(`${spec.job}: missing clean production audit evidence.`);
      continue;
    }
    audits[spec.job] = 0;
    evidence[spec.job] = { ...executed.proof, command: spec.commands.at(-1) };
  }
  return { audits, evidence, issues };
}

// Test counts are minimum retained baselines, not an exact output format:
// adding a passing regression must not invalidate a healthy publication.
// Keep each summary inside its successful command and original job so a
// controller suite or another job cannot cover up missing feed/backend tests.
export function inspectTests(kind, jobs, jobLogs, contract) {
  const feedCheck = "npm run check --workspace=@latam-digest/static-feeds";
  const feedTest = "npm test --workspace=@latam-digest/static-feeds";
  const specs = kind === "feeds" ? [
    { job: "refresh", step: "Check pipeline", commands: [feedCheck, feedTest,
      "npm audit --omit=dev --workspace=@latam-digest/static-feeds --include-workspace-root=false"], minimum: 145, isolation: true }
  ] : [
    { job: "check", step: "Run npm test", commands: ["npm test"], minimum: 161 },
    { job: "static-feeds", step: `Run ${feedTest}`, commands: [feedTest], minimum: 145 },
    { job: "static-feeds", step: `Run ${feedCheck}`, commands: [feedCheck], isolation: true }
  ];
  const tests = {}, evidence = {}, issues = [];
  for (const spec of specs) {
    const executed = commandEvidence(jobs, jobLogs, spec, contract?.kind === kind ? contract : undefined);
    const output = executed?.output ?? [];
    const summary = {};
    for (const field of ["tests", "pass", "fail", "cancelled", "skipped", "todo"]) {
      const values = output.flatMap(line => {
        const match = new RegExp(`^(?:ℹ|#)\\s*${field}\\s+(\\d+)$`).exec(line);
        return match ? [Number(match[1])] : [];
      });
      if (values.length === 1) summary[field] = values[0];
    }
    const passed = !spec.minimum || (summary.pass >= spec.minimum && summary.tests === summary.pass &&
      ["fail", "cancelled", "skipped", "todo"].every(field => summary[field] === 0));
    const isolated = !spec.isolation || output.includes("Static feed dependency isolation verified; optional backend packages are absent.");
    if (!executed || !passed || !isolated) {
      issues.push(`${spec.job}: ${spec.minimum ? "retained test suite" : "dependency isolation"} evidence is incomplete.`);
      continue;
    }
    if (spec.minimum) tests[spec.job] = summary.pass;
    evidence[`${spec.job}:${executed.proof.stepNumber ?? spec.commands[0]}`] = { ...executed.proof,
      command: spec.commands.join("\n"), ...(spec.minimum ? { minimum: spec.minimum, summary } : {}),
      ...(spec.isolation ? { isolation: true } : {}) };
  }
  return { tests, evidence, issues };
}

export class Ledger {
  constructor(api) { this.api = api; }
  async load(seed) {
    const file = await this.api.request(`contents/${statePath}?ref=${stateBranch}`, { missing: true });
    if (file) {
      this.sha = file.sha;
      // The Contents API omits inline contents once the ledger exceeds 1 MB.
      let content = file.content;
      if (file.encoding === "none" && content === "" && /^[a-f0-9]{40}$/.test(file.sha)) {
        const blob = await this.api.request(`git/blobs/${file.sha}`);
        if (blob.sha !== file.sha || blob.encoding !== "base64" ||
            typeof blob.content !== "string" || Buffer.from(blob.content, "base64").length !== file.size) {
          throw new Error("Hosted ledger blob did not match its file metadata.");
        }
        content = blob.content;
      }
      const state = decodeJSON(Buffer.from(content, "base64"), "hosted ledger");
      if (state.schemaVersion !== 1 || state.repository !== this.api.repository) throw new Error("Invalid hosted monitor ledger.");
      return state;
    }
    const ref = await this.api.request(`git/ref/heads/${stateBranch}`, { missing: true });
    if (!ref) {
      const main = await this.api.request("git/ref/heads/main");
      await this.api.request("git/refs", { method: "POST", body: { ref: `refs/heads/${stateBranch}`, sha: main.object.sha } });
    }
    return structuredClone(seed);
  }
  async save(state) {
    const result = await this.api.request(`contents/${statePath}`, { method: "PUT", body: {
      branch: stateBranch, message: "Record hosted workflow monitoring evidence",
      content: Buffer.from(JSON.stringify(state, null, 2) + "\n").toString("base64"), ...(this.sha ? { sha: this.sha } : {})
    } });
    this.sha = result.content.sha;
  }
}

export async function reserveAndDispatch({ api, ledger, state, kind, publication, now, exercise }) {
  // Re-read immediately before the decision: do not race a newly queued native run.
  const runs = (await api.runs(kind)).map(run => state.inspected[`${run.id}:${run.run_attempt}`]?.valid === false
    ? { ...run, conclusion: "invalid" } : run);
  const decision = recoveryDecision({ kind, now, runs, publication, receipts: state.receipts, exercise });
  if (!decision.dispatch) return decision;
  const receipt = { ...decision, reservedAt: iso(now), status: "reserved" };
  state.receipts[decision.key] = receipt;
  await ledger.save(state); // CAS failure here means no external dispatch occurs.
  try {
    await api.request(`actions/workflows/${WORKFLOWS[kind].file}/dispatches`, {
      method: "POST", body: { ref: "main", inputs: { maintenance_key: decision.key } }
    });
    receipt.status = "dispatched";
    receipt.dispatchOutcome = "accepted";
  } catch (error) {
    receipt.status = "uncertain_or_rejected";
    receipt.dispatchOutcome = "unconfirmed";
    receipt.dispatchError = {
      ...(typeof error.transient === "boolean" ? { transient: error.transient } : {}),
      ...(Number.isInteger(error.httpStatus) ? { httpStatus: error.httpStatus } : {})
    };
    await ledger.save(state);
    throw error;
  }
  await ledger.save(state);
  return decision;
}

function snapshot(commit) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Invalid publication revision.");
  const directory = execFileSync("mktemp", ["-d", path.join(os.tmpdir(), "latam-monitor-XXXXXX")], { encoding: "utf8" }).trim();
  const archive = runCommand("git", ["archive", commit, "docs/api", "backend/src", "backend/scripts/check-feed-coverage.mjs", "LatamDigest/Resources/Countries.json"], { encoding: null });
  runCommand("tar", ["-x", "-C", directory], { input: archive });
  return directory;
}

export async function coverage(directory, now, margin = 0) {
  // argv[1] must not be the imported coverage module: on Linux that makes
  // its standalone-CLI guard true and mixes human-readable output into JSON.
  // macOS /var -> /private/var realpath resolution had hidden that collision.
  const source = `import {pathToFileURL} from 'node:url'; const {checkCoverage}=await import(pathToFileURL(process.argv[2])); console.log(JSON.stringify(await checkCoverage({destination:process.argv[3],now:Number(process.argv[4]),minimumFreshnessMs:Number(process.argv[5])})));`;
  return decodeJSON(runCommand("node", ["--input-type=module", "-e", source,
    "watchdog-coverage-eval", path.join(directory, "backend/scripts/check-feed-coverage.mjs"), path.join(directory, "docs/api"), String(now), String(margin)]), "matching-source coverage report");
}

async function inspectPublication(commit, now, { publicationTime = false } = {}) {
  const directory = snapshot(commit);
  try {
    const destination = path.join(directory, "docs/api");
    const manifest = decodeJSON(await fs.readFile(path.join(destination, "manifest.json")), "published manifest");
    const health = decodeJSON(await fs.readFile(path.join(destination, "refresh-status.json")), "published health");
    const checked = Date.parse(health.checkedAt);
    // The matching source uses only built-in modules for coverage/relevance.
    const at = publicationTime ? checked : now;
    const report = await coverage(directory, at, publicationTime ? 86_400_000 : 0);
    const horizon = publicationTime ? await coverage(directory, checked + 86_400_000) : undefined;
    const dates = [];
    const relativeFiles = ["countries.json", "manifest.json", "refresh-status.json"];
    for (const country of manifest.countries) {
      for (const key of Object.keys(country.feeds)) {
        const relative = `countries/${country.id}/${["top", "latest"].includes(key) ? "" : "category/"}${key}.json`;
        if (!/^[\w/.-]+$/.test(relative) || relative.includes("..")) throw new Error("Unsafe publication path.");
        const articles = decodeJSON(await fs.readFile(path.join(destination, relative)), "published feed");
        dates.push(...articles.map(article => Date.parse(article.publishedAt) + 14 * 86_400_000));
        relativeFiles.push(relative);
      }
    }
    const consistency = validateHealth({ manifest, health, now: at, articleExpiry: Math.min(...dates) });
    const issues = [...report.issues, ...(horizon?.issues ?? []), ...consistency.issues];
    if (report.total !== 240 || report.populated + (report.unavailable ?? 0) !== 240) issues.push("Incomplete country/category coverage.");
    return { commit, valid: !issues.length, issues, report, horizon, health, manifest,
      oldestUpdatedAt: consistency.oldestUpdatedAt, expiresAt: consistency.expiresAt, relativeFiles,
      directory, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function compareAppFacing(publication, { fetchImpl = fetch, sleep = delay, now = Date.now } = {}) {
  // Raw GitHub serves max-age=300 responses. Immediate retries can all read
  // the preceding publication. Allow one bounded propagation interval, retrying
  // only unmatched files; never report success until every original URL matches.
  const deadline = now() + 330_000;
  let remaining = publication.relativeFiles;
  while (remaining.length) {
    let index = 0;
    const pending = [];
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (index < remaining.length) {
        const relative = remaining[index++];
        let matched = false;
        if (now() < deadline) {
          try {
            const response = await fetchImpl(`https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY}/main/docs/api/${relative}`,
              { signal: AbortSignal.timeout(Math.max(1, Math.min(20_000, deadline - now()))) });
            if (response.ok) {
              const actual = Buffer.from(await response.arrayBuffer());
              const expected = await fs.readFile(path.join(publication.directory, "docs/api", relative));
              matched = actual.equals(expected);
            }
          } catch { /* Do not expose response bodies, headers or raw diagnostics. */ }
        }
        if (!matched) pending.push(relative);
      }
    }));
    if (!pending.length) return publication.relativeFiles.length;
    if (now() >= deadline) throw new Error(`App-facing publication mismatch or unavailable: ${pending[0]}`);
    remaining = pending;
    await sleep(Math.min(30_000, deadline - now()));
  }
  return 0;
}

export async function inspectRun(api, kind, run, now) {
  const jobs = await api.pages(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs");
  const annotations = [];
  for (const job of jobs) annotations.push(...await api.pages(`check-runs/${job.id}/annotations`));
  const jobLogs = await api.runLogs(run, jobs);
  const metadataMissing = jobs.filter(job => job.conclusion === "success" && job.steps?.length === 0).map(job => job.name);
  const contract = kind === "feeds" || metadataMissing.length
    ? workflowContract(kind, await api.workflowSource?.(kind, run)) : undefined;
  const hasInlineRepair = kind === "feeds" && contract?.sha256 === inlineFeedContract;
  const repairJobs = hasInlineRepair ? jobs.filter(job => inlineRepairJob(job.name))
    .map(job => ({ ...job, name: job.name.substring("security-repair / ".length) })) : [];
  const repairPublisher = repairJobs.find(job => job.name === "publish-security-update");
  const logs = [...jobs].sort((a, b) => a.id - b.id).map(job => jobLogs[job.id] ?? "").join("\n");
  const result = { id: run.id, attempt: run.run_attempt, event: run.event, createdAt: run.created_at,
    inspectionVersion: INSPECTION_VERSION, completeLogFormat: "github-run-archive-v1",
    source: run.head_sha, conclusion: run.conclusion, url: run.html_url, verifiedAt: iso(now),
    jobs: jobs.map(job => ({ name: job.name, conclusion: job.conclusion, stepMetadataCount: job.steps?.length ?? null })),
    ...(metadataMissing.length ? { missingStepMetadata: metadataMissing, reviewedWorkflowSha256: contract?.sha256 } : {}),
    annotations, completeLogSha256: hash(logs), completeLogLines: logs.split("\n").length,
    jobLogs: jobs.filter(job => jobLogs[job.id] !== undefined).map(job => ({ id: job.id, name: job.name,
      sha256: hash(jobLogs[job.id]), lines: jobLogs[job.id].split("\n").length })),
    maintenanceKey: receiptFromLogs(logs),
    valid: false, issues: [] };
  if (run.conclusion !== "success") result.issues.push("Workflow failed; inspect its complete logs and annotations.");
  if (annotations.some(item => item.annotation_level === "failure")) result.issues.push("Failure annotations remain.");
  const optionalJobs = kind === "backend" ? ["publish-security-update"] : hasInlineRepair
    ? ["security-repair / static-feeds", "security-repair / publish-security-update"] : [];
  if (jobs.some(job => job.conclusion !== "success" && !(job.conclusion === "skipped" && optionalJobs.includes(job.name)))) {
    result.issues.push("A required job did not pass.");
  }
  if (run.conclusion === "success") {
    const tested = inspectTests(kind, jobs, jobLogs, contract);
    result.tests = tested.tests;
    result.testEvidence = tested.evidence;
    result.issues.push(...tested.issues);
    const audit = inspectAudits(kind, jobs, jobLogs, contract);
    result.audits = audit.audits;
    result.auditEvidence = audit.evidence;
    result.issues.push(...audit.issues);
    if (kind === "feeds") {
      const refreshLogs = jobLogs[jobs.find(job => job.name === "refresh")?.id] ?? "";
      const match = /\[main ([a-f0-9]+)\] Refresh static feeds/.exec(refreshLogs);
      if (!match) throw new Error("Successful refresh lacks an exact publication commit.");
      const commit = runCommand("git", ["rev-parse", match[1]]).trim();
      let productionSource = run.head_sha;
      if (hasInlineRepair) {
        const sourceProof = commandEvidence(jobs, jobLogs, { job: "refresh", step: "Verify feed source revision",
          commands: ["git switch -C main", "node backend/scripts/verify-feed-source.mjs"] }, contract);
        const evidence = sourceProof?.output.map(line =>
          /^Feed source revision: ([a-f0-9]{40}) \(lock SHA-256: ([a-f0-9]{64})\)$/.exec(line)).filter(Boolean) ?? [];
        const status = repairPublisher?.conclusion;
        if (evidence.length !== 1 ||
            !repairJobNames.every(name => repairJobs.filter(job => job.name === name).length === 1) ||
            repairJobs.find(job => job.name === "check")?.conclusion !== "success" ||
            !["success", "skipped"].includes(status) ||
            repairJobs.find(job => job.name === "static-feeds")?.conclusion !== status) {
          result.issues.push("Missing audited dependency preflight or unambiguous feed source evidence.");
          return result;
        }
        const [, source, lockSha256] = evidence[0];
        try {
          verifyFeedSource({ trigger: run.head_sha, source, lockSha256 },
            (...args) => runCommand("git", args, { encoding: null }));
        } catch {
          result.issues.push("Feed source differs from the triggering revision or its audited lockfile.");
          return result;
        }
        if (status === "success") {
          const repairContract = workflowContract("backend", await api.workflowSource?.("backend", run));
          const repairTests = inspectTests("backend", repairJobs, jobLogs, repairContract);
          const repairAudits = inspectAudits("backend", repairJobs, jobLogs, repairContract);
          const publishLog = jobLogs[repairPublisher.id] ?? "";
          if (!repairContract || repairTests.issues.length || repairAudits.issues.length ||
              /LOCK_SHA256:\s*([a-f0-9]{64})/.exec(publishLog)?.[1] !== lockSha256 ||
              !/Published the exact security lockfile validated by both jobs|Verified security lockfile already matches main/.test(publishLog)) {
            result.issues.push("Both tests, audits and matching dependency publication evidence are required.");
            return result;
          }
          result.securityLockSha256 = lockSha256;
        } else if (source !== run.head_sha) {
          result.issues.push("A changed feed source requires a successfully published dependency repair.");
          return result;
        }
        productionSource = source;
        result.productionSource = source;
      }
      if (runCommand("git", ["rev-parse", `${commit}^`]).trim() !== productionSource) throw new Error("Publication/source mismatch.");
      const publication = await inspectPublication(commit, now, { publicationTime: true });
      try {
        result.publication = { commit, health: publication.health, report: publication.report, horizon: publication.horizon };
        result.publicationCommit = commit; // Durable identity for recovery reconciliation; no publication payload in the ledger.
        result.issues.push(...publication.issues);
        const production = jobs.flatMap(job => job.steps ?? []).find(step => step.name === "Refresh static feeds with outage recovery");
        const executed = commandEvidence(jobs, jobLogs, { job: "refresh", step: "Refresh static feeds with outage recovery",
          commands: ["npm run generate:static --workspace=@latam-digest/static-feeds"] }, contract);
        const start = production?.conclusion === "success" ? Date.parse(production.started_at) : executed?.startedAt;
        const end = production?.conclusion === "success" ? Date.parse(production.completed_at) + 1_000 : executed?.completedAt;
        if (executed && Number.isFinite(start) && Number.isFinite(end)) {
          result.productionEvidence = { ...executed.proof, startedAt: iso(start), completedAt: iso(end) };
        }
        if (!(Date.parse(publication.health.checkedAt) >= start && Date.parse(publication.health.checkedAt) <= end)) {
          result.issues.push("Health timestamp falls outside production generation.");
        }
        const before = decodeJSON(runCommand("git", ["show", `${productionSource}:docs/api/manifest.json`]), "source manifest");
        if (publication.health.mode === "cached") {
          if (publication.manifest.generatedAt !== before.generatedAt) result.issues.push("Cached publication time was renewed.");
        } else if (Date.parse(publication.manifest.generatedAt) < start || Date.parse(publication.manifest.generatedAt) > end) {
          result.issues.push("Publication timestamp falls outside production generation.");
        }
        for (const country of publication.manifest.countries) {
          for (const [key, status] of Object.entries(country.feeds)) {
            if (isUnavailableFeed(country.id, key, status)) continue;
            if (status.stale) {
              if (status.updatedAt !== before.countries.find(item => item.id === country.id)?.feeds[key]?.updatedAt) {
                result.issues.push("Cached feed timestamp was renewed.");
              }
              const relative = `docs/api/countries/${country.id}/${["top", "latest"].includes(key) ? "" : "category/"}${key}.json`;
              const oldArticles = decodeJSON(runCommand("git", ["show", `${productionSource}:${relative}`]), "source cached feed");
              const articles = decodeJSON(await fs.readFile(path.join(publication.directory, relative)), "retained cached feed");
              if (articles.some(article => !oldArticles.some(old => old.id === article.id && old.url === article.url && old.publishedAt === article.publishedAt))) {
                result.issues.push("Cached article identity or original date was changed.");
              }
            } else if (Date.parse(status.updatedAt) < start || Date.parse(status.updatedAt) > end) {
              result.issues.push("Fresh feed timestamp falls outside production generation.");
            }
          }
        }
      } finally { await publication.cleanup(); }
    }
    // The publisher independently verifies the exact immutable artifact hash
    // before writing only package-lock.json; retain its evidence, never bypass it.
    const publisher = jobs.find(job => job.name === "publish-security-update");
    if (publisher?.conclusion === "success") {
      const match = /LOCK_SHA256:\s*([a-f0-9]{64})/.exec(logs);
      if (!match || !/Published the exact security lockfile validated by both jobs|Verified security lockfile already matches main/.test(logs)) {
        result.issues.push("Validated lockfile publication evidence missing.");
      } else result.securityLockSha256 = match[1];
    }
  }
  result.valid = !result.issues.length;
  return result;
}

export async function monitor({ api, ledger, state, now = Date.now(), exercise, outputDirectory }) {
  const evidence = { checkedAt: iso(now), workflows: {}, decisions: {}, problems: [] };
  const workflowRuns = {};
  runCommand("git", ["fetch", "--quiet", "origin", "main"]);
  for (const [kind, config] of Object.entries(WORKFLOWS)) {
    const workflow = await api.request(`actions/workflows/${config.file}`);
    const text = runCommand("git", ["show", `origin/main:.github/workflows/${config.file}`]);
    if (!text.includes(`cron: "${config.cron}"`) || /^\s*timezone:/m.test(text)) throw new Error("Native schedule changed; monitor policy requires review.");
    if (workflow.state !== "active") {
      await api.request(`actions/workflows/${config.file}/enable`, { method: "PUT" });
      evidence.decisions[`${kind}_enable`] = "Re-enabled the existing native workflow.";
    }
    const runs = await api.runs(kind);
    workflowRuns[kind] = runs;
    evidence.workflows[kind] = { due: latestDue(kind, now), state: workflow.state, active: runs.filter(run => run.status !== "completed").map(run => run.id) };
    const pending = runs.filter(run => run.status === "completed" && Date.parse(run.created_at) > Date.parse(state.cutoff) &&
      needsInspection(state.inspected[`${run.id}:${run.run_attempt}`])).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    for (const run of pending) {
      const inspected = await inspectRun(api, kind, run, now);
      recordInspection(state, run, inspected);
      recordScheduled(state, kind, { ...run, conclusion: inspected.valid ? "success" : "failure" }, iso(now));
      if (outputDirectory) await fs.writeFile(path.join(outputDirectory, `run-${run.id}-${run.run_attempt}.json`), JSON.stringify(inspected, null, 2));
    }
    reconcileReceiptRuns(state, kind, runs);
    const latest = runs[0];
    if (latest?.status === "completed") {
      if (latest.conclusion !== "success") evidence.workflows[kind].failed = latest.id;
      else if (state.inspected[`${latest.id}:${latest.run_attempt}`]?.valid === false) {
        evidence.workflows[kind].verificationFailed = latest.id;
      }
    }
  }
  const commit = runCommand("git", ["log", "-1", "--format=%H", "origin/main", "--", "docs/api"]).trim();
  let publication;
  try {
    publication = await inspectPublication(commit, now);
    if (publication.valid) {
      try { publication.appFacingFilesMatched = await compareAppFacing(publication); }
      catch (error) {
        const latestData = await api.request("commits?path=docs/api&per_page=1");
        if (latestData[0]?.sha !== commit) {
          // Publication won a race with this inspection; inspect it on the
          // completion event/next tick instead of alerting about an old snapshot.
          state.checkedAt = iso(now);
          state.status = "publication_advanced_during_check";
          await ledger.save(state);
          return { attention: false, evidence: { ...evidence, publicationAdvanced: true }, status: state.status };
        }
        throw error;
      }
    }
    evidence.publication = { commit, valid: publication.valid, health: publication.health, report: publication.report,
      issues: publication.issues, expiresAt: iso(publication.expiresAt), appFacingFilesMatched: publication.appFacingFilesMatched };
    if (!publication.valid) evidence.problems.push(`Published data: ${publication.issues.join(" ")}`);
    for (const kind of Object.keys(WORKFLOWS)) {
      const resolved = supersedeRecoveredReceipts({ state, kind, runs: workflowRuns[kind], publication, now });
      if (resolved.length) (evidence.receiptResolutions ??= []).push(...resolved);
      evidence.decisions[kind] = await reserveAndDispatch({ api, ledger, state, kind, publication, now, exercise });
      if (evidence.workflows[kind].failed && !evidence.decisions[kind].dispatch) {
        evidence.problems.push(`${WORKFLOWS[kind].name} remains failed; see run ${evidence.workflows[kind].failed}.`);
      } else if (evidence.workflows[kind].verificationFailed && !evidence.decisions[kind].dispatch) {
        const id = evidence.workflows[kind].verificationFailed;
        evidence.problems.push(`${WORKFLOWS[kind].name} verification incomplete; see run ${id}.`);
      }
    }
  } finally { if (publication) await publication.cleanup(); }
  const attention = recordMonitorOutcome(state, evidence, now);
  // The exact-blob reader supports the growing ledger. Keep durable receipts,
  // inspected identities and milestone history; artifact retention is separate.
  await ledger.save(state);
  if (outputDirectory) await fs.writeFile(path.join(outputDirectory, "report.json"), JSON.stringify({ ...evidence, status: state.status }, null, 2));
  return { attention, evidence, status: state.status };
}

export function recordMonitorOutcome(state, evidence, now) {
  const recovering = Object.values(evidence.workflows).some(workflow => workflow.active.length > 0) || Object.values(state.receipts).some(receipt =>
    ["queued", "in_progress", "pending", "waiting", "requested"].includes(receipt.status) ||
    (["reserved", "dispatched"].includes(receipt.status) && now - Date.parse(receipt.reservedAt) < 3_600_000));
  for (const receipt of Object.values(state.receipts)) {
    if (unconfirmedReceipt(receipt) &&
        now - Date.parse(receipt.reservedAt) >= 3_600_000) evidence.problems.push(`Unconfirmed catch-up ${receipt.key}; GitHub dispatch/access needs review.`);
  }
  state.latest = evidence;
  state.checkedAt = iso(now);
  // Only a new unresolved incident fails the monitor (and generates GitHub's
  // existing failure email). Original failed checks always remain failed.
  const fingerprint = hash(JSON.stringify(evidence.problems.map(problem => problem.replace(/run \d+/g, "run [latest evidence]"))));
  state.activeAlerts ??= [];
  const attention = evidence.problems.length > 0 && !recovering && !state.activeAlerts.includes(fingerprint);
  if (attention) {
    state.alerts[fingerprint] = { firstRaisedAt: iso(now), problems: evidence.problems };
    state.activeAlerts.push(fingerprint);
  }
  if (!evidence.problems.length && !recovering) state.activeAlerts = [];
  state.status = recovering ? "recovery_pending" : evidence.problems.length ? "attention_required" : "healthy";
  return attention;
}

// This adapter keeps time calculations in the same tested policy module.
function latestDue(kind, now) {
  const decision = recoveryDecision({ kind, now, runs: [], publication: { valid: true, oldestUpdatedAt: now, expiresAt: now + 86_400_000 } });
  return decision.due;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const repository = process.env.GITHUB_REPOSITORY;
    const api = new GitHub({ repository, token: process.env.GH_TOKEN });
    const ledger = new Ledger(api);
    const seed = decodeJSON(await fs.readFile(new URL("../monitor-seed.json", import.meta.url)), "monitor seed");
    const state = await ledger.load(seed);
    const outputDirectory = path.join(root, "watchdog-evidence");
    await fs.mkdir(outputDirectory, { recursive: true });
    const event = decodeJSON(await fs.readFile(process.env.GITHUB_EVENT_PATH), "GitHub event payload");
    const exercise = process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && [true, "true"].includes(event.inputs?.exercise_dispatch)
      ? process.env.GITHUB_RUN_ID : undefined;
    const result = await monitor({ api, ledger, state, exercise, outputDirectory });
    const summary = `Hosted monitoring: ${result.status}; 240-feed validation=${result.evidence.publication?.valid}; all state is on ${stateBranch}.\n`;
    console.log(summary.trim());
    if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary + "\n" +
      result.evidence.problems.join("\n") + "\n");
    if (result.attention) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Hosted monitor encountered invalid persisted JSON; inspect repository state." :
      error instanceof Error ? error.message.replace(/(?:Bearer\s+\S+|gh[pousr]_[\w]+|github_pat_[\w]+|sk-[\w-]{16,})/g, "[redacted]") : "Hosted monitor requires investigation.");
    // Temporary API outages and rate limits need another server-side tick,
    // not personal authentication or a misleading "healthy" publication.
    process.exitCode = error?.transient ? 0 : 1;
  }
}
