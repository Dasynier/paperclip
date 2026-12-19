import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { activateRelease, recoverRelease } from "./activate.mjs";
import { stagePackage } from "./build.mjs";
import { loadTask, localClient, loopback, reflectMerge, watchTasks } from "./events.mjs";
import { createLaunchdSupervisor } from "./launchd.mjs";
import { digestPayload } from "./payload.mjs";
import { approvalFor, digest, fullSha, inspectRelease, protectedTip, revisionChecks, uuid, validateSource } from "./policy.mjs";
import { privateDirectory, readPrivate, taskRecord, writePrivate } from "./receipts.mjs";
import { checkAssets, rehearseCandidate } from "./rehearse.mjs";
import { check, payloadInfo, store } from "./store.mjs";
import { checkRevision, githubClient } from "./verify.mjs";
import { refreshMirror } from "./workspace.mjs";

const terminal = new Set(["closed", "superseded", "rejected", "untrusted", "failed_ci", "failed_build",
  "failed_rehearsal", "failed", "manual", "rolled_back", "deployed"]);

function file(config, section, id) {
  return path.join(privateDirectory(path.join(config.stateDir, section)), id + ".json");
}

function reference(issue, number) {
  check(uuid.test(issue) && Number.isSafeInteger(number) && number > 0, "invalid_task");
  return issue + "-" + number;
}

function binding(config, issue, number) {
  return file(config, "bindings", reference(issue, number));
}

// Called by the trusted publisher. Never infer a trusted branch or head from
// an issue's URL, metadata, a GitHub comment or a WebSocket message.
export function registerTask(config, { issue, number, head, base, branch }) {
  validateSource(config);
  check(uuid.test(config.companyId) && uuid.test(config.projectId) && fullSha.test(head) && fullSha.test(base)
    && head !== base && /^codex\/[a-z][a-z0-9-]{1,70}$/.test(branch), "invalid_publication");
  const output = binding(config, issue, number);
  const value = { issue, number, head, base, branch, repo: config.repo, repoId: config.repoId,
    companyId: config.companyId, projectId: config.projectId };
  const old = readPrivate(output);
  if (old) check(isDeepStrictEqual(old, value), "publication_conflict");
  else writePrivate(output, value);
}

function enabled(config) {
  return !fs.lstatSync(path.join(config.stateDir, "disabled"), { throwIfNoEntry: false });
}

export function approve(config, { issue, number, sha, currentDigest, packageDigest, compatibleFrom }) {
  const ref = reference(issue, number);
  const request = readPrivate(file(config, "requests", ref));
  check(enabled(config) && fullSha.test(sha) && fullSha.test(compatibleFrom) && digest.test(packageDigest) && digest.test(currentDigest) &&
    request?.currentSha === compatibleFrom &&
    request?.sha === sha && request.digest === packageDigest && request.currentDigest === currentDigest &&
    request.instanceId === config.instanceId && request.baseUrl === config.baseUrl && request.issueId === issue &&
    request.number === number && request.repoId === config.repoId && request.repo === config.repo &&
    request.companyId === config.companyId && request.projectId === config.projectId &&
    request.installHome === config.installHome && request.instanceHome === config.instanceHome,
  "approval_does_not_match");
  writePrivate(file(config, "approvals", ref), { proposal: request, compatibleFrom, compatibleThrough: sha });
}

function runtime(config, api, issueId, supervisor) {
  return {
    ...config, supervisor, ttlMs: 300_000, startTimeoutMs: 120_000, reportTimeoutMs: 90_000,
    smoke: async ({ baseUrl, payloadPath }) => {
      const issue = await api("/issues/" + issueId);
      return issue.id === issueId && issue.companyId === config.companyId && issue.projectId === config.projectId
        && await checkAssets(baseUrl, payloadPath);
    },
  };
}

export function controller(config, services = {}) {
  validateSource(config);
  loopback(config.baseUrl);
  privateDirectory(config.stateDir);
  check(uuid.test(config.companyId) && uuid.test(config.projectId), "invalid_project");
  const api = services.api ?? localClient(config.baseUrl, config.apiKey);
  const github = services.github ?? githubClient(config);
  const verify = services.verify ?? checkRevision;
  const build = services.build ?? stagePackage;
  const rehearse = services.rehearse ?? rehearseCandidate;
  const supervisor = () => services.supervisor ?? createLaunchdSupervisor(config.launchd);
  const active = issue => loadTask(config, issue, api);
  const evidence = sha => readPrivate(file(config, "checks", sha));
  const inspect = pin => inspectRelease(config, pin.number, github, evidence, pin.branch);
  const lock = fn => store.withInstallStoreLock(fn, { lockPath: path.join(config.stateDir, "controller.lock") }, { initialize: false });
  const installed = () => store.assertManagedInstallStore(store.resolveInstallStorePaths({ paperclipHome: config.installHome }));

  async function handle(pin) {
    const { issue, number, head, base } = pin;
    registerTask(config, pin);
    const record = taskRecord(config, issue, number);
    const ref = reference(issue, number);
    const post = async (state, details = {}) => {
      record.set({ state, ...details });
      await record.deliver(api);
      return !terminal.has(state);
    };
    await record.deliver(api);
    if (terminal.has(record.current?.state) || !enabled(config)) return false;
    const eligible = async () => enabled(config) && (await active(issue))?.numbers.includes(number) === true;
    if (!await eligible()) return false;
    const approvalFile = file(config, "approvals", ref);
    if (record.current?.state === "awaiting_approval" && !readPrivate(approvalFile)) return true;

    let release = await inspect(pin);
    if ((release.head && head !== release.head) || (release.base && base !== release.base)) return post("rejected");
    if (release.state === "review") {
      if (!config.actionsWorkflowSha256 && !evidence(head)) {
        await post("checking_pr", { sha: head });
        try { await verify(config, { sha: head, base, pr: number }); }
        catch { return post("failed_ci", { sha: head }); }
      }
      const revision = { sha: head, base, pr: number, branch: pin.branch };
      const { state } = await revisionChecks(config, revision, github, evidence);
      if (state === "checking") return post("checking_pr", { sha: head });
      return post(state === "qualified" ? "review" : state, { sha: head });
    }
    const { sha } = release;
    if (!config.actionsWorkflowSha256 && release.state === "checking" && !evidence(sha)) {
      await post("checking", { sha });
      try { await verify(config, { sha, base }); }
      catch { return post("failed_ci", { sha }); }
      release = await inspect(pin);
    }
    if (release.state !== "qualified") return post(release.state, { sha });
    if (release.head !== head || release.base !== base || release.sha !== sha) return post("rejected");
    const task = await active(issue);
    if (!enabled(config) || !task?.numbers.includes(number)) return false;
    await reflectMerge(config, task, pin, release, api);
    if (config.mirror) refreshMirror(config, sha);

    // The install journal is authoritative even if power failed between
    // activation and writing the task-specific receipt.
    const journal = readPrivate(path.join(config.stateDir, "release.json"));
    const prior = journal?.receipts?.find(r => r.key === config.repoId + ":" + sha && r.repo === config.repo);
    if (prior) return post(prior.status, { sha, reason: prior.reason, running: prior.runningSha });
    if (journal?.blocked) return post("manual", { sha, reason: "recovery_required" });
    if (journal?.active) return post("deferred", { sha, reason: "recovery_required" });
    let candidate;
    const requestFile = file(config, "requests", ref);
    const requested = readPrivate(requestFile);
    if (!requested) await post("building", { sha });
    try { candidate = await build(config, release); }
    catch { return post("failed_build", { sha }); }
    const proofFile = file(config, "rehearsals", sha);
    const proof = readPrivate(proofFile);
    if (!proof || proof.digest !== candidate.digest || proof.sha !== sha) {
      if (!await eligible()) return false;
      const root = fs.mkdtempSync(path.join(services.scratch ?? "/private/tmp", "pc-smoke."));
      try {
        const acceptance = await rehearse(candidate, root);
        check(acceptance.sha === sha && acceptance.digest === candidate.digest, "wrong_rehearsal");
        writePrivate(proofFile, acceptance);
      } catch { return post("failed_rehearsal", { sha }); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
    const previous = installed().payloadPath;
    const currentSha = payloadInfo(previous).sha;
    const current = requested?.currentDigest ?? digestPayload(previous);
    const proposal = { ...approvalFor(config, release, candidate, current, issue, number), currentSha };
    if (requested && !isDeepStrictEqual(proposal, requested)) return post("untrusted", { sha });
    if (!requested) writePrivate(requestFile, proposal);
    const approved = () => enabled(config) && isDeepStrictEqual(
      { proposal, compatibleFrom: currentSha, compatibleThrough: sha }, readPrivate(approvalFile));
    if (!approved()) return post("awaiting_approval", { sha, running: currentSha });
    if (!await eligible()) return false;
    const result = await activateRelease({
      ...runtime(config, api, issue, supervisor()), candidate, requestId: ref, expectedCurrentDigest: current,
      beforeDrain: eligible, localEnabled: approved,
      compatibility: input => input.current.sha === currentSha && input.candidate.sha === sha && approved(),
      confirmTarget: async () => await protectedTip(github, sha) === "protected" && approved(),
      authorize: async () => approved() && isDeepStrictEqual(release, await inspect(pin)) && approved(),
    });
    return post(result.status, { sha, reason: result.reason, running: result.runningSha });
  }

  const processTask = issue => lock(async () => {
    if (!enabled(config)) return false;
    const task = await active(issue);
    let pending = false;
    for (const number of task?.numbers ?? []) {
      const pin = readPrivate(binding(config, issue, number));
      if (!pin || pin.issue !== issue || pin.number !== number) continue;
      if (await handle(pin)) pending = true;
    }
    return pending;
  });

  async function recover() {
    return lock(async () => {
      const journal = readPrivate(path.join(config.stateDir, "release.json"));
      const requestId = journal?.active?.requestId ?? journal?.lastResult?.requestId;
      if (!requestId) return null;
      const [issue, number] = requestId.split(/-(?=\d+$)/);
      check(reference(issue, Number(number)) === requestId, "invalid_recovery");
      const result = journal.active
        ? await recoverRelease(runtime(config, api, issue, supervisor()))
        : journal.lastResult;
      if (result) {
        const receipt = taskRecord(config, issue, Number(number));
        receipt.set({ state: result.status, sha: result.sha, reason: result.reason, running: result.runningSha });
        try { await receipt.deliver(api); }
        catch { /* Catch-up redelivers the durable receipt after the board is reachable. */ }
      }
      return result;
    });
  }

  return {
    processTask, recover,
    async watch(signal) {
      await recover();
      if (!signal.aborted) await watchTasks(config, api, processTask, signal, services.openSocket);
    },
  };
}
