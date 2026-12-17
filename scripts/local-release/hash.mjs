import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { digestPayload } from "./payload.mjs";

if (!isMainThread && workerData?.purpose === "paperclip-payload-digest") {
  parentPort.postMessage(digestPayload(workerData.directory));
}

// Hash complete trees on separate threads so a slow disk does not block the
// operator's event loop, timeouts, child exit events or a second read-only hash.
export function hashPackage(directory) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      env: {}, execArgv: [], workerData: { purpose: "paperclip-payload-digest", directory },
    });
    let result;
    worker.once("message", value => { result = value; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code === 0 && /^[0-9a-f]{64}$/.test(result)) resolve(result);
      else reject(new Error("Package hashing failed"));
    });
  });
}
