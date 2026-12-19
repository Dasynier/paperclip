import { createHash } from "node:crypto";

const workflow = ".github/workflows/local-stable.yml";
const positive = id => Number.isSafeInteger(id) && id > 0;
const untrusted = { state: "untrusted" };
const failed = { state: "failed_ci" };

export async function actionsChecks(config, { sha, base, pr, branch }, read, required) {
  const event = pr ? "pull_request" : "push";
  const page = await read(`/actions/runs?head_sha=${sha}&event=${event}&per_page=100`);
  if (!Array.isArray(page.workflow_runs) || page.total_count !== page.workflow_runs.length) return untrusted;
  const runs = page.workflow_runs.filter(run => run.path === workflow);
  if (runs.length === 0) return { state: "checking" };
  const [run] = runs;
  const matches = repo => repo?.id === config.repoId && repo.full_name === config.repo;
  if (runs.length !== 1 || !positive(run.id) || !positive(run.check_suite_id) || !positive(run.run_attempt) ||
      !matches(run.repository) || !matches(run.head_repository) || run.event !== event ||
      run.head_sha !== sha || run.head_branch !== branch ||
      run.display_title !== `local-stable ${event} ${pr ?? 0} ${base} ${sha}`) return untrusted;
  if (run.status !== "completed") return { state: "checking" };
  if (run.conclusion !== "success") return failed;

  const file = await read(`/contents/${workflow}?ref=${sha}`);
  if (file.path !== workflow || file.type !== "file" || file.encoding !== "base64" ||
      typeof file.content !== "string" ||
      createHash("sha256").update(file.content, "base64").digest("hex") !== config.actionsWorkflowSha256) return untrusted;
  const suite = await read(`/check-suites/${run.check_suite_id}`);
  if (suite.id !== run.check_suite_id || suite.app?.slug !== "github-actions" || suite.app.id !== 15368 ||
      !matches(suite.repository) || suite.head_sha !== sha || suite.head_branch !== branch) return untrusted;

  const result = await read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!Array.isArray(result.jobs) || result.total_count !== result.jobs.length) return untrusted;
  const checks = {};
  for (const key of required) {
    const jobs = result.jobs.filter(job => job.name === "paperclip/local-stable/" + key);
    const [job] = jobs;
    if (jobs.length !== 1 || !positive(job.id) || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
        job.head_sha !== sha || job.head_branch !== branch) return untrusted;
    if (job.status !== "completed" || job.conclusion !== "success") return failed;
    if (job.runner_group_name !== "GitHub Actions" || !Array.isArray(job.steps) || !job.steps.length) return untrusted;
    if (job.steps.some(step => step.status !== "completed" || step.conclusion !== "success")) return failed;
    checks[key] = job.id;
  }
  if (new Set(Object.values(checks)).size !== required.length) return untrusted;
  return { state: "qualified", checks };
}
