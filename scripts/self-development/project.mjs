import { realpathSync } from "node:fs";
import { commands, inspectCheckout, localProcess, origin, requireCondition, stable, uuid, validateInputs } from "./common.mjs";

const workspaceStrategy = { type: "git_worktree", baseRef: stable, branchTemplate: "codex/{{issue.id}}" };
const policy = { enabled: true, defaultMode: "isolated_workspace", allowIssueOverride: false, workspaceStrategy };

export function paperclip(api) {
  requireCondition(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(api) && new URL(api).origin === api,
    "Specify a loopback Paperclip origin with a port.");
  return async (path, body, method = body ? "POST" : "GET") => {
    const response = await fetch(`${api}/api${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: {
        Origin: api, "Content-Type": "application/json",
        ...(process.env.PAPERCLIP_API_KEY && { Authorization: `Bearer ${process.env.PAPERCLIP_API_KEY}` }),
      },
      body: body && JSON.stringify(body),
    });
    requireCondition(response.ok, `Paperclip request failed (HTTP ${response.status}).`);
    return response.json();
  };
}

function checkProject(project, { company, repo }) {
  const config = project.executionWorkspacePolicy;
  const primary = project.workspaces?.find(workspace => workspace.isPrimary);
  requireCondition(uuid.test(project.id) && project.companyId === company && !project.archivedAt && !project.pausedAt
    && !["cancelled", "canceled", "paused"].includes(project.status)
    && config?.enabled === true && config.allowIssueOverride === false && config.defaultMode === "isolated_workspace"
    && Object.entries(workspaceStrategy).every(([key, value]) => config.workspaceStrategy?.[key] === value)
    && !["existingBranch", "provisionCommand", "runtimeProvisionCommand", "teardownCommand"]
      .some(key => config.workspaceStrategy[key])
    && !primary?.setupCommand && !primary?.cleanupCommand
    && primary?.sourceType === "local_path" && primary.cwd && primary.repoUrl === origin(repo) && primary.repoRef === stable, "Unexpected project or workspace policy.");
  return primary;
}

export async function setupProject(options, executor = localProcess, api = paperclip(options.api)) {
  validateInputs(options);
  const { git } = commands(executor);
  const { repo, company } = options;
  const clone = realpathSync(options.clone);
  const base = inspectCheckout(clone, repo, git);
  requireCondition(git(clone, "rev-parse", "HEAD") === base, "The clean clone must start at local-stable.");
  const settings = await api("/instance/settings/experimental");
  requireCondition(settings.enableIsolatedWorkspaces === true, "Enable isolated workspaces on this instance before project setup.");
  const project = await api(`/companies/${company}/projects`, {
    name: `Self-maintenance for ${repo}`, idempotencyKey: `self-development-${repo}`,
    executionWorkspacePolicy: policy,
    workspace: { sourceType: "local_path", isPrimary: true, cwd: clone, repoUrl: origin(repo), repoRef: stable },
  });
  requireCondition(checkProject(project, options).cwd === clone, "Project clone mismatch.");
  return { project: project.id, base };
}

export function withinBudget(actor) {
  const { budgetMonthlyCents: budget, spentMonthlyCents: spent } = actor;
  return !actor.pausedAt && !actor.pauseReason && (!budget || (Number.isFinite(spent) && spent < budget));
}

export async function checkIssue(api, options) {
  const company = await api("/companies/" + options.company);
  requireCondition(company.id === options.company && company.status === "active" && withinBudget(company),
    "Company not eligible for publication.");
  const project = await api(`/projects/${options.project}`);
  const primary = checkProject(project, options);
  requireCondition(!options.clone || primary.cwd === options.clone, "Project checkout changed.");
  const issue = await api(`/issues/${options.issue}`);
  requireCondition(project.id === options.project && issue.id === options.issue
    && issue.companyId === options.company && issue.projectId === options.project
    && !issue.cancelledAt && !issue.archivedAt && !issue.hiddenAt
    && !["cancelled", "canceled", "blocked", "done"].includes(issue.status), "Task outside active project scope.");
  if (issue.assigneeAgentId) {
    requireCondition(uuid.test(issue.assigneeAgentId), "Invalid assignee.");
    const agent = await api("/agents/" + issue.assigneeAgentId);
    requireCondition(agent.id === issue.assigneeAgentId && agent.companyId === options.company &&
      withinBudget(agent) && ["idle", "running", "active"].includes(agent.status), "Assignee not eligible for publication.");
  }
}

export async function recordPullRequest(api, options, number, checks) {
  const { repo, company, project, issue, base, head } = options;
  await checkIssue(api, options);
  const path = `/issues/${issue}/work-products`;
  const url = `https://github.com/${repo}/pull/${number}`;
  const existing = (await api(path)).find(item => item.type === "pull_request" && item.provider === "github" && item.url === url);
  const inScope = item => item.companyId === company && item.issueId === issue && item.projectId === project && uuid.test(item.id);
  requireCondition(!existing || inScope(existing), "Work product scope mismatch.");
  if (existing?.metadata?.headSha !== head) {
    const body = {
      projectId: project, type: "pull_request", provider: "github", externalId: String(number), url,
      title: `${repo} #${number}`, status: "draft",
      summary: `${head} on ${base}. ${checks.exit === 0 ? "Affected verification passed." : "Focused tests passed. Broad verification required."} Awaiting CI and review.`,
      metadata: { baseSha: base, headSha: head, checks },
    };
    const product = existing ? await api(`/work-products/${existing.id}`, body, "PATCH") : await api(path, body);
    requireCondition(inScope(product) && product.url === url && product.metadata?.headSha === head, "Work product write failed.");
  }
  return { url, head };
}
