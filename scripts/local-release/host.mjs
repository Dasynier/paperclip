#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { approve, controller, registerTask } from "./controller.mjs";
import { localClient } from "./events.mjs";
import { fullSha, uuid, validateSource } from "./policy.mjs";
import { privateDirectory, readPrivate } from "./receipts.mjs";
import { checkRevision } from "./verify.mjs";
import { publishTask, verifyForDelivery, verifyTask } from "./workspace.mjs";

process.umask(0o077);
const args = Object.fromEntries(["config", "issue", "head", "sha", "base", "pr", "branch", "digest", "current-digest",
  "compatible-from", "workspace", "server", "database", "slug", "title", "body"].map(key => [key, { type: "string" }]));

async function main() {
  const { values, positionals } = parseArgs({ options: { ...args, test: { type: "string", multiple: true } }, allowPositionals: true });
  if (positionals.length !== 1 || !path.isAbsolute(values.config ?? "")) throw new Error("Invalid invocation");
  const [action] = positionals;
  const config = readPrivate(values.config);
  validateSource(config);
  const state = privateDirectory(config.stateDir);
  if (!Array.isArray(config.protectedPorts) || config.protectedPorts.length < 2 ||
      !config.protectedPorts.includes(Number(new URL(config.baseUrl).port))) throw new Error("Missing protected service ports");
  const stop = path.join(state, "disabled");
  const { issue, head, base, sha, branch, workspace, test } = values;
  const number = Number(values.pr);
  if (action === "disable") {
    fs.writeFileSync(stop, "Disabled by operator\n", { mode: 0o600, flag: "a", flush: true });
    return { enabled: false };
  }
  if (action === "enable") {
    fs.rmSync(stop, { force: true });
    return { enabled: true };
  }
  if (action === "status") {
    const journal = readPrivate(path.join(state, "release.json"));
    let receipt, proposal;
    if (issue !== undefined || values.pr !== undefined) {
      if (!uuid.test(issue) || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid task");
      const key = issue + "-" + number + ".json";
      receipt = readPrivate(path.join(state, "tasks", key));
      proposal = readPrivate(path.join(state, "requests", key));
    }
    return { enabled: !fs.existsSync(stop), phase: journal?.active?.phase, blocked: Boolean(journal?.blocked),
      lastResult: journal?.lastResult?.status, lastGood: journal?.lastGood?.sha, receipt, proposal };
  }
  if (action === "recover") return controller(config).recover();
  if (action === "watch") {
    const abort = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => abort.abort());
    return controller(config).watch(abort.signal);
  }
  if (fs.lstatSync(stop, { throwIfNoEntry: false })) throw new Error("Controller disabled");
  if (action === "check") {
    if (!fullSha.test(sha) || !fullSha.test(base)) throw new Error("Expected exact revisions");
    return checkRevision(config, { sha, base, pr: values.pr === undefined ? undefined : number });
  }
  if (!uuid.test(issue)) throw new Error("Expected an issue");
  if (action === "init" || action === "verify") {
    const options = { issue, base, head, workspace, test, repo: config.repo,
      ports: { server: Number(values.server), database: Number(values.database) } };
    if (action === "init") return verifyTask(config, action, options);
    const result = await verifyForDelivery(config, options, localClient(config.baseUrl, config.apiKey));
    process.exitCode = result.exit;
    return result;
  }
  if (action === "deliver") {
    const work = readPrivate(path.join(state, "workspaces", issue + ".json"));
    if (work?.base !== base || !head || !test?.length) throw new Error("Missing task checks");
    const result = await verifyForDelivery(config, { issue, base, head, test, repo: config.repo,
      workspace: work.workspace, ports: work.ports }, localClient(config.baseUrl, config.apiKey));
    if (result.head !== head) throw new Error("Verification incomplete");
  }
  if (action === "publish" || action === "deliver") {
    return publishTask(config, { issue, base, head, slug: values.slug, title: values.title, body: values.body }, {
      api: localClient(config.baseUrl, config.apiKey), onPullRequest: pin => registerTask(config, pin),
    });
  }
  if (action === "bind") {
    registerTask(config, { issue, number, head, base, branch });
    return { registered: true };
  }
  if (action === "approve") {
    approve(config, { issue, number, sha, currentDigest: values["current-digest"],
      packageDigest: values.digest, compatibleFrom: values["compatible-from"] });
    return { approved: sha };
  }
  if (action === "process") {
    const operation = controller(config);
    await operation.recover();
    return { pending: await operation.processTask(issue) };
  }
  throw new Error("Unsupported command");
}

try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result));
} catch (error) {
  // Never echo command output, credential-bearing API errors or configuration.
  const reason = /^[a-z_]{1,64}$/.test(error.message) ? error.message : "check_private_state";
  console.error("Local release operation stopped (" + reason + ").");
  process.exitCode = 1;
}
