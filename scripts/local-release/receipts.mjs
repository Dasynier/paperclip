import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fullSha, uuid } from "./policy.mjs";

export function privateDirectory(dir) {
  if (!path.isAbsolute(dir)) throw new Error("Expected an absolute private directory");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      fs.realpathSync.native(dir) !== dir) throw new Error("Release directory is not private");
  return dir;
}

export function readPrivate(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077)) {
    throw new Error("Unsafe local record");
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function writePrivate(file, data) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
  fs.renameSync(tmp, file);
  const fd = fs.openSync(path.dirname(file), "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Count only definitive failures recorded by the operator. Board comments
// and failed network requests cannot spend the single repair attempt.
export function repairHistory(config, issue) {
  if (!uuid.test(issue)) throw new Error("invalid_task");
  const failed = new Set();
  for (const section of ["tasks", "rejections"]) {
    const dir = privateDirectory(path.join(config.stateDir, section));
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(issue + "-") || !name.endsWith(".json")) continue;
      const row = readPrivate(path.join(dir, name));
      if (row?.companyId !== config.companyId || row.projectId !== config.projectId ||
          row.repoId !== config.repoId || row.issueId !== issue) throw new Error("invalid_task_history");
      if (["failed_tests", "failed_ci", "failed_build", "failed_rehearsal", "rolled_back"].includes(row.state)
          && fullSha.test(row.sha)) failed.add(row.sha);
    }
  }
  return failed;
}

export function requireFreshAttempt(failed, head) {
  if (failed.has(head)) throw new Error("new_commit_required");
  if (failed.size >= 2) throw new Error("operator_review_required");
}

export async function reportTestFailure(config, issue, head, api, reason) {
  if (!uuid.test(issue) || !fullSha.test(head)) throw new Error("invalid_task");
  const { stateDir, repoId, projectId, companyId } = config;
  const dir = privateDirectory(path.join(stateDir, "rejections"));
  const file = path.join(dir, issue + "-" + head + ".json");
  let row = readPrivate(file);
  if (!row && !reason) return;
  if (!row) {
    row = { issueId: issue, companyId, projectId, repoId, state: "failed_tests", sha: head, reason, delivered: false };
    writePrivate(file, row);
  }
  const attempts = repairHistory(config, issue);
  if (row.delivered) return;
  const url = "/issues/" + issue + "/work-products";
  const externalId = "local-check/" + repoId + "/" + head;
  const matches = item => item.companyId === companyId && item.projectId === projectId && item.issueId === issue &&
    item.provider === "paperclip" && item.type === "commit" && item.externalId === externalId && uuid.test(item.id);
  const stage = row.reason === "focused" ? "Focused tests" : "Affected checks";
  const summary = stage + " failed for " + head + ". " + (attempts.size === 1
    ? "Make one correction in a new commit and verify it again." : "Operator review required before further changes.");
  const body = { projectId, externalId, type: "commit", provider: "paperclip", status: "failed",
    title: "Local checks failed before publication", summary };
  if (!(await api(url)).some(matches) && !matches(await api(url, "POST", body))) throw new Error("feedback_not_confirmed");
  writePrivate(file, { ...row, delivered: true });
}

const outcomes = {
  review: ["Waiting for PR review", "ready_for_review"],
  closed: ["PR closed without a release", "closed"],
  rejected: ["PR source rejected", "failed"],
  checking_pr: ["Running isolated checks on the pull request", "active"],
  checking: ["Running isolated checks on the merged commit", "active"],
  failed_ci: ["Isolated checks failed", "failed"],
  untrusted: ["Check evidence changed. Review the commit locally", "failed"],
  superseded: ["The stable branch has moved on", "closed"],
  building: ["Building the checked commit", "active"],
  failed_build: ["Package build failed", "failed"],
  failed_rehearsal: ["Isolated rehearsal failed", "failed"],
  awaiting_approval: ["Rehearsal passed. Waiting for local approval", "ready_for_review"],
  deferred: ["Waiting for an idle, eligible instance", "active"],
  deployed: ["New instance verified", "approved"],
  rolled_back: ["Previous installation restored and verified", "failed"],
  failed: ["Activation failed before completion", "failed"],
  manual: ["Operator recovery required", "failed"],
};

export function taskRecord(config, issueId, number) {
  if (!uuid.test(issueId) || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid receipt identity");
  const home = privateDirectory(path.join(config.stateDir, "tasks"));
  const file = path.join(home, `${issueId}-${number}.json`);
  const scope = { issueId, number, companyId: config.companyId, projectId: config.projectId, repoId: config.repoId };
  let record = readPrivate(file);
  if (record && Object.entries(scope).some(([k,v]) => record[k] !== v)) throw new Error("Receipt scope changed");

  return {
    get current() { return record; },
    set({ state, sha, running, reason }) {
      if (!Object.hasOwn(outcomes, state)) throw new Error("Unknown release state");
      const data = {
        ...scope, state, sha: fullSha.test(sha) ? sha : null, running: fullSha.test(running) ? running : null,
        reason: /^[a-z_]{1,64}$/.test(reason ?? "") ? reason : null,
      };
      if (record && Object.entries(data).every(([key, value]) => value === record[key])) return;
      record = { ...data, updatedAt: new Date().toISOString(), delivered: false };
      writePrivate(file, record);
    },
    async deliver(api) {
      if (!record || record.delivered) return;
      const [title, status] = outcomes[record.state];
      const externalId = `local-release/${config.repoId}/${number}`;
      const route = `/issues/${issueId}/work-products`;
      const products = await api(route);
      const prior = products.find(p => p.issueId === issueId && p.companyId === config.companyId &&
        p.projectId === config.projectId && p.provider === "paperclip" && p.type === "commit" &&
        p.externalId === externalId && uuid.test(p.id));
      const summary = [
        title, record.reason, record.sha && "Target " + record.sha, record.running && "Running " + record.running,
        record.sha && `https://github.com/${config.repo}/commit/${record.sha}`,
      ].filter(Boolean).join("\n");
      const body = { title: `Release for PR #${number} · ${title}`, status, summary };
      if (prior) {
        if (prior.summary !== summary || prior.status !== status || prior.title !== body.title) {
          await api("/work-products/" + prior.id, "PATCH", body);
        }
      } else {
        await api(route, "POST", { ...body, provider: "paperclip", type: "commit", projectId: config.projectId, externalId });
      }
      record.delivered = true;
      writePrivate(file, record);
    },
  };
}
