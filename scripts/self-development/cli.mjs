#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DeliveryError, localProcess, requireCondition, validateInputs } from "./common.mjs";
import { setupProject } from "./project.mjs";
import { publish } from "./publish.mjs";
import { task } from "./task.mjs";

const taskArgs = ["issue", "base", "workspace", "test-root"];
const required = {
  project: ["api", "company", "clone"],
  init: taskArgs,
  verify: [...taskArgs, "head", "bundle"],
  publish: ["repo-id", "api", "company", "project", "issue", "base", "head", "bundle", "evidence", "slug", "title", "body"],
};

process.umask(0o077);
try {
  const [command, ...args] = process.argv.slice(2);
  requireCondition(Object.hasOwn(required, command), "Expected project, init, verify or publish. See scripts/self-development/README.md.");
  const keys = ["repo", ...required[command]];
  const options = Object.fromEntries(keys.map(key => [key, { type: "string" }]));
  if (command === "verify") options.test = { type: "string", multiple: true };
  if (command === "publish") options.gitleaks = { type: "string" };
  const { values } = parseArgs({ options, args });
  for (const key of keys) requireCondition(values[key], `Missing --${key}.`);
  if (command === "publish") {
    requireCondition(/^[1-9]\d*$/.test(values["repo-id"]), "Expected a positive decimal --repo-id.");
    values.repoId = Number(values["repo-id"]);
  }
  validateInputs(values);
  const result = command === "project" ? await setupProject(values)
    : command === "publish" ? await publish(values)
    : task(command, values, localProcess);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.exit ?? 0;
} catch (error) {
  // Child output, API responses, invalid argument values and paths may be sensitive.
  console.error(error instanceof DeliveryError ? error.message : "Delivery stopped. Check arguments, private inputs and local service.");
  process.exitCode = 1;
}
