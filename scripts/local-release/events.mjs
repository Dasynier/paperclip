import { setTimeout as delay } from "node:timers/promises";
import { withinBudget } from "../self-development/project.mjs";
import { fullSha, uuid } from "./policy.mjs";

export function loopback(origin) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
    throw new Error("Expected the exact local Paperclip origin");
  }
  return origin;
}

export function localClient(baseUrl, apiKey) {
  const origin = loopback(baseUrl);
  return async (route, method = "GET", body, headersOut) => {
    const multipart = body instanceof FormData;
    const response = await fetch(origin + "/api" + route, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: {
        Origin: origin, ...(multipart ? {} : { "Content-Type": "application/json" }),
        ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
      },
      body: multipart || body === undefined ? body : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Local request failed (${response.status})`);
    headersOut?.(response.headers);
    return route.endsWith("/content") ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
}

export function eventIssue(event, companyId) {
  if (event?.companyId !== companyId || event.type !== "activity.logged" ||
      !["issue.work_product_created", "issue.work_product_updated"].includes(event.payload?.action) ||
      !uuid.test(event.payload.entityId)) return null;
  return event.payload.entityId;
}

function inProject(config, record) {
  return record.companyId === config.companyId && record.projectId === config.projectId;
}

export function pullNumbers(config, issue, products) {
  if (!inProject(config, issue) || issue.cancelledAt || ["cancelled", "canceled", "blocked"].includes(issue.status)) return [];
  const numbers = new Set();
  for (const product of products) {
    if (!inProject(config, product) || product.issueId !== issue.id ||
        product.type !== "pull_request" || product.provider !== "github" ||
        !/^[1-9]\d*$/.test(product.externalId) ||
        !Number.isSafeInteger(Number(product.externalId)) ||
        product.url !== `https://github.com/${config.repo}/pull/${product.externalId}` ||
        ["archived", "changes_requested", "failed"].includes(product.status) ||
        product.reviewState === "changes_requested") continue;
    numbers.add(Number(product.externalId));
  }
  return [...numbers];
}

// Only update the original draft card after both commits pass verification.
// The separate release receipt tracks approval, activation and any rollback.
export async function reflectMerge(config, task, pin, release, api) {
  if (release.state !== "qualified" || !fullSha.test(release.sha) || release.head !== pin.head || release.base !== pin.base ||
      task.issue.id !== pin.issue) throw new Error("Unverified merge");
  const matches = task.products.filter(product =>
    uuid.test(product.id) && product.metadata?.headSha === pin.head && product.metadata?.baseSha === pin.base &&
    pullNumbers(config, task.issue, [product]).includes(pin.number));
  if (matches.length !== 1 || matches[0].status !== "draft") return;
  const [draft] = matches;
  const summary = "Merged as " + release.sha + ". Isolated checks passed for both commits. " +
    "See the release record for deployment status.";
  const updated = await api("/work-products/" + draft.id, "PATCH", { status: "merged", summary });
  if (updated?.id !== draft.id || updated.status !== "merged" || !inProject(config, updated) ||
      updated.issueId !== pin.issue) throw new Error("Merge update not confirmed");
}

export async function loadTask(config, issueId, api) {
  if (!uuid.test(issueId)) throw new Error("Invalid task ID");
  const issue = await api("/issues/" + issueId);
  if (issue.id !== issueId || !inProject(config, issue) || issue.status === "cancelled" ||
      issue.archivedAt || issue.hiddenAt) return null;
  const products = await api(`/issues/${issueId}/work-products`);
  const numbers = pullNumbers(config, issue, products);
  if (!numbers.length) return null;
  const company = await api("/companies/" + config.companyId);
  const project = await api("/projects/" + config.projectId);
  if (company.id !== config.companyId || company.status !== "active" || !withinBudget(company) ||
      project.id !== config.projectId || project.companyId !== config.companyId ||
      project.pausedAt || project.archivedAt || ["cancelled", "canceled", "paused"].includes(project.status)) return null;
  if (issue.assigneeAgentId) {
    if (!uuid.test(issue.assigneeAgentId)) return null;
    const agent = await api("/agents/" + issue.assigneeAgentId);
    if (agent.companyId !== config.companyId || agent.id !== issue.assigneeAgentId ||
        !withinBudget(agent) || !["active", "idle", "running"].includes(agent.status)) return null;
  }
  return { issue, products, numbers };
}

export async function catchUp(config, api, enqueue) {
  let offset = 0;
  do {
    let next = null;
    const issues = await api(
      `/companies/${config.companyId}/issues?projectId=${config.projectId}&limit=100&offset=${offset}`,
      "GET", undefined, headers => {
        if (headers.get("X-Paperclip-Has-More") === "true") {
          next = Number(headers.get("X-Paperclip-Next-Offset"));
          if (!Number.isSafeInteger(next) || next <= offset) throw new Error("Invalid issue cursor");
        }
      },
    );
    for (const issue of issues) {
      if (uuid.test(issue.id) && inProject(config, issue) && issue.status !== "cancelled") enqueue(issue.id);
    }
    offset = next;
  } while (offset !== null);
}

async function connected(config, api, enqueue, signal, openSocket) {
  const address = loopback(config.baseUrl).replace("http:", "ws:");
  const ws = openSocket(`${address}/api/companies/${config.companyId}/events/ws`);
  const close = () => ws.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    await new Promise((resolve, reject) => {
      const timed = setTimeout(() => reject(new Error("Event connection timed out")), 15_000);
      ws.onclose = () => { clearTimeout(timed); resolve(); };
      ws.onerror = () => { clearTimeout(timed); reject(new Error("Event connection failed")); };
      ws.onmessage = message => {
        if (typeof message.data !== "string") return;
        try {
          const id = eventIssue(JSON.parse(message.data), config.companyId);
          if (id) enqueue(id);
        } catch { reject(new Error("Invalid event")); }
      };
      ws.onopen = () => {
        clearTimeout(timed);
        catchUp(config, api, enqueue).catch(reject);
      };
    });
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export async function watchTasks(config, api, handle, signal, openSocket = url => new WebSocket(url)) {
  const queued = new Set();
  const pending = new Map();
  const enqueue = id => queued.add(id);
  const receive = async () => {
    while (!signal.aborted) {
      try { await connected(config, api, enqueue, signal, openSocket); }
      catch { console.error("Paperclip event channel unavailable. Reconnecting."); }
      if (!signal.aborted) await delay(3_000);
    }
  };
  const listener = receive();
  while (!signal.aborted) {
    for (const [id, when] of pending) if (when.at <= Date.now()) enqueue(id);
    const id = queued.values().next().value;
    if (!id) { await delay(300); continue; }
    queued.delete(id);
    const previous = pending.get(id);
    let retry = true;
    try { retry = await handle(id); }
    catch { console.error("Task check unavailable. Retrying locally."); }
    if (retry) {
      const wait = Math.min(300_000, (previous?.wait ?? 5_000) * 2);
      pending.set(id, { wait, at: Date.now() + wait });
    } else pending.delete(id);
  }
  await listener;
}
