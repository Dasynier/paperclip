import { actionsChecks } from "./actions.mjs";

const branch = "local-stable";
export const fullSha = /^[a-f0-9]{40}$/;
export const digest = /^[a-f0-9]{64}$/;
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function validateSource({repo, repoId, actionsWorkflowSha256}) {
  if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(repo) ||
      !Number.isSafeInteger(repoId) || repoId < 1 ||
      (actionsWorkflowSha256 !== undefined &&
        (typeof actionsWorkflowSha256 !== "string" || !digest.test(actionsWorkflowSha256)))) {
    throw new Error("Invalid release source");
  }
}

function matchesRepo(remote, config) {
  return remote?.id === config.repoId && remote.full_name === config.repo;
}

const checks = ["build", "typecheck", "test"];

export async function protectedTip(read, sha) {
  const tip = await read(`/branches/${branch}`);
  if (tip.name !== branch || tip.commit?.sha !== sha) return "superseded";
  const policy = await read(`/branches/${branch}/protection`);
  const required = policy?.required_status_checks;
  if (!policy?.required_pull_request_reviews || policy.enforce_admins?.enabled !== true ||
      policy.allow_force_pushes?.enabled !== false || policy.allow_deletions?.enabled !== false ||
      required?.strict !== true || !Array.isArray(required.contexts) ||
      !checks.every(key => required.contexts.includes("paperclip/local-stable/" + key))) return "untrusted";
  return "protected";
}

export function reviewedChecks(config, sha, base, pr, evidence, remote) {
  if (config.actionsWorkflowSha256 !== undefined) return "untrusted";
  if (!evidence) return "checking";
  if (evidence.repoId !== config.repoId || evidence.repo !== config.repo || evidence.sha !== sha ||
      evidence.base !== base || evidence.pr !== pr || remote.sha !== sha || !Array.isArray(remote.statuses) ||
      !Number.isFinite(Date.parse(evidence.verifiedAt)) || !evidence.checks ||
      new Set(checks.map(key => evidence.checks[key])).size !== checks.length) return "untrusted";
  for (const key of checks) {
    const status = remote.statuses.find(row => row.context === "paperclip/local-stable/" + key);
    if (!status || status.state === "pending") return "checking";
    if (status.state !== "success") return "failed_ci";
    if (!Number.isSafeInteger(status.id) || status.id < 1 || status.id !== evidence.checks[key]) return "untrusted";
  }
  return "qualified";
}

export async function revisionChecks(config, revision, read, evidenceFor) {
  if (config.actionsWorkflowSha256) return actionsChecks(config, revision, read, checks);
  const { sha, base, pr } = revision;
  const evidence = await evidenceFor(sha);
  const remote = evidence && await read(`/commits/${sha}/status?per_page=100`);
  const state = reviewedChecks(config, sha, base, pr, evidence, remote);
  return { state, checks: evidence?.checks };
}

export async function inspectRelease(config, number, read, evidenceFor, expectedBranch) {
  validateSource(config);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid PR number");
  const pull = await read(`/pulls/${number}`);
  if (pull.number !== number || !matchesRepo(pull.base?.repo, config) ||
      !matchesRepo(pull.head?.repo, config) || pull.base.ref !== branch ||
      !pull.head.ref?.startsWith("codex/") || (expectedBranch && pull.head.ref !== expectedBranch) ||
      !fullSha.test(pull.head.sha) || !fullSha.test(pull.base.sha)) {
    return { state: "rejected" };
  }
  if (pull.merged !== true || !pull.merged_at) {
    return { state: pull.state === "open" ? "review" : "closed", head: pull.head.sha, base: pull.base.sha };
  }
  const sha = pull.merge_commit_sha;
  if (!fullSha.test(sha)) return { state: "rejected" };
  const protection = await protectedTip(read, sha);
  if (protection !== "protected") return { state: protection, sha };
  const merged = await read(`/commits/${sha}`);
  const base = merged.parents?.[0]?.sha;
  if (merged.sha !== sha || !fullSha.test(base) || base !== pull.base.sha || merged.parents.length > 2 ||
      (merged.parents.length === 2 && merged.parents[1].sha !== pull.head.sha)) return { state: "rejected", sha };
  const head = await read(`/commits/${pull.head.sha}`);
  if (head.sha !== pull.head.sha || !fullSha.test(head.commit?.tree?.sha) ||
      head.commit.tree.sha !== merged.commit?.tree?.sha) return { state: "untrusted", sha };
  const revision = { sha, base, head: pull.head.sha };
  for (const [id, pr] of [[pull.head.sha, number], [sha, null]]) {
    const proof = await revisionChecks(config, { sha: id, base, pr, branch: pr ? pull.head.ref : branch }, read, evidenceFor);
    if (proof.state !== "qualified") {
      const missingLocalPR = pr && !config.actionsWorkflowSha256 && proof.state === "checking";
      return { ...revision, state: missingLocalPR ? "untrusted" : proof.state };
    }
    if (pr) revision.headChecks = proof.checks;
    else revision.checks = proof.checks;
  }
  return { state: "qualified", ...revision };
}

export function approvalFor(config, release, candidate, currentDigest, issueId, number) {
  if (release.state !== "qualified" || !fullSha.test(release.sha) ||
      candidate.sha !== release.sha || candidate.repo !== config.repo ||
      Number(candidate.repoId) !== config.repoId || !digest.test(candidate.digest) ||
      !digest.test(currentDigest) || !uuid.test(issueId) || !Number.isSafeInteger(number)) {
    throw new Error("Approval target is inconsistent");
  }
  return {
    instanceId: config.instanceId, baseUrl: config.baseUrl, instanceHome: config.instanceHome,
    installHome: config.installHome, companyId: config.companyId, projectId: config.projectId,
    issueId, number, repo: config.repo, repoId: config.repoId, sha: release.sha,
    head: release.head, headChecks: release.headChecks, checks: release.checks, base: release.base,
    currentDigest, digest: candidate.digest,
  };
}
