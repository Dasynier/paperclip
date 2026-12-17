import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { activateRelease } from "./activate.mjs";
import { localClient } from "./events.mjs";
import { clonePackage, digestPayload } from "./payload.mjs";
import { privateDirectory } from "./receipts.mjs";
import {
  checkAssets, checkExample, createRehearsal, fixtureKey, makeExample, rehearsalSupervisor, waitForInstance,
} from "./rehearse.mjs";
import { check, payloadInfo, store } from "./store.mjs";

// These drills always create a new managed installation, new DB and new
// operator journal. A rollback drill never marks the actual release failed.
export async function exerciseUpdate({ previous, candidate, root, failStartup = false, onPhase, observe }) {
  privateDirectory(root);
  check(!fs.readdirSync(root).length, "expected_empty_directory");
  const installHome = privateDirectory(path.join(root, "operator"));
  const stateDir = privateDirectory(path.join(root, "journal"));
  const paths = store.resolveInstallStorePaths({ paperclipHome: installHome, homeDir: installHome });
  store.initializeInstallStore(paths);
  const { sha, version } = payloadInfo(previous.payloadPath);
  check(previous.version === version && ["npm", "git"].includes(previous.source), "invalid_previous");
  const installed = store.payloadPathFor(paths, previous.source, previous.source === "npm" ? version : sha);
  const selected = store.payloadPathFor(paths, "git", candidate.sha);
  onPhase?.("copying");
  clonePackage(previous.payloadPath, installed);
  clonePackage(candidate.payloadPath, selected);
  const manifest = { ...previous, payloadPath: installed, previous: [] };
  store.flipCurrentAtomic(installed, paths);
  store.writeInstallManifestAtomic(manifest, paths);
  const expectedCurrentDigest = digestPayload(previous.payloadPath);
  check(digestPayload(installed) === expectedCurrentDigest && digestPayload(selected) === candidate.digest, "clone_mismatch");

  const instance = await createRehearsal(path.join(root, "service"));
  const sup = rehearsalSupervisor(instance);
  try {
    onPhase?.("starting_previous");
    await sup.start({ payloadPath: installed });
    await waitForInstance(instance, sup, sha);
    const apiKey = await fixtureKey(instance);
    const api = localClient(instance.baseUrl, apiKey);
    const sample = await makeExample(api);
    check(await checkExample(api, sample) && await checkAssets(instance.baseUrl, installed), "previous_unhealthy");
    const requestId = randomUUID();
    const opts = {
      ...instance, stateDir, installHome, requestId, apiKey, expectedCurrentDigest, onPhase,
      candidate: { ...candidate, payloadPath: selected },
      startTimeoutMs: 150_000, reportTimeoutMs: 90_000, ttlMs: 300_000,
      supervisor: {
        ...sup,
        async start(input) {
          check(fs.realpathSync(paths.currentPath) === input.payloadPath, "link_mismatch");
          if (failStartup && !input.rollback) throw new Error("Simulated launch failure");
          return sup.start(input);
        },
      },
      authorize: input => input.requestId === requestId && input.candidate.digest === candidate.digest &&
        input.candidate.sha === candidate.sha && input.current.digest === expectedCurrentDigest,
      compatibility: () => true, // Only synthetic, empty run history.
      smoke: async ({ baseUrl, payloadPath }) => await checkAssets(baseUrl, payloadPath) && await checkExample(api, sample),
    };
    if (observe) await observe({ instance, api, sample, opts });
    const result = await activateRelease(opts);
    if (!["deployed", "rolled_back"].includes(result.status)) return result;
    const pid = sup.status()?.pid;
    const duplicate = await activateRelease(opts);
    check(duplicate.duplicate && sup.status()?.pid === pid && result.newPid === pid && result.oldPid !== pid, "duplicate_restart");
    check(await checkExample(api, sample), "example_missing");
    return { ...result, duplicateSuppressed: true, attachmentVerified: true };
  } finally { await sup.close(); }
}
