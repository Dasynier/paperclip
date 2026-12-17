import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { aiRoutingModelsSchema, type AiProviderRouting } from "@paperclipai/shared";
import { isLoopbackHost } from "../url-utils.js";

const MAX_CATALOG_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5_000;

/** Only these messages are safe to surface. Never expose transport errors or a provider response. */
export class LocalModelDiscoveryError extends Error {}

function parseModels(body: unknown): AiProviderRouting["models"] {
  if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
    throw new LocalModelDiscoveryError("The local endpoint did not return a model list.");
  }
  if ("has_more" in body && body.has_more === true) {
    throw new LocalModelDiscoveryError("The local endpoint returned an incomplete model list.");
  }

  const seen = new Set<string>();
  const models: AiProviderRouting["models"] = [];
  for (const entry of body.data) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || seen.has(id) || /\p{Cc}/u.test(id) || !aiRoutingModelsSchema.element.safeParse({ id }).success) continue;
    seen.add(id);
    const name = [entry.magpie_label, entry.display_name, entry.name]
      .find((value): value is string => typeof value === "string" && !!value.trim())?.trim();
    // Several providers may share a display name. Keep the routable ID visible in the picker.
    if (name && name !== id && !id.endsWith(`/${name}`) && !/\p{Cc}/u.test(name)) {
      const labeled = aiRoutingModelsSchema.element.safeParse({ id, label: `${id} · ${name}` });
      if (labeled.success) {
        models.push(labeled.data);
        continue;
      }
    }
    models.push({ id });
  }
  if (!models.length) throw new LocalModelDiscoveryError("The local endpoint returned no usable models.");
  if (!aiRoutingModelsSchema.safeParse(models).success) {
    throw new LocalModelDiscoveryError("The local endpoint returned too many models.");
  }
  return models;
}

async function requestCatalog(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  // Dial loopback directly, including for localhost. Preserve the Host and TLS identity.
  // A one-request Node client bypasses global proxy agents and never follows redirects.
  const get = url.protocol === "https:" ? httpsGet : httpGet;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      agent: false,
      signal,
      headers: { ...headers, Host: url.host, Accept: "application/json" },
      ...(url.hostname === "localhost" ? { hostname: "127.0.0.1", servername: "localhost" } : {}),
    }, resolve).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new LocalModelDiscoveryError(`Could not load local models (HTTP ${response.statusCode}).`);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_CATALOG_BYTES) throw new LocalModelDiscoveryError("The local model list is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new LocalModelDiscoveryError("The local endpoint returned invalid JSON.");
  }
}

export async function discoverLocalEndpointModels({ baseUrl, auth, apiKey }: {
  baseUrl: string;
  auth: string;
  apiKey?: string | null;
}): Promise<AiProviderRouting["models"]> {
  const url = URL.parse(baseUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || !isLoopbackHost(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new LocalModelDiscoveryError("Model discovery requires a local HTTP or HTTPS endpoint.");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/models";
  const headers: Record<string, string> = {};
  if (auth !== "none") {
    if (!apiKey?.trim()) throw new LocalModelDiscoveryError("Reconnect the local endpoint to provide an API key.");
    if (auth === "bearer") headers.Authorization = `Bearer ${apiKey}`;
    else if (auth === "api_key") headers["x-api-key"] = apiKey;
    else throw new LocalModelDiscoveryError("Unsupported local endpoint authentication.");
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    return parseModels(await requestCatalog(url, headers, signal));
  } catch (error) {
    if (error instanceof LocalModelDiscoveryError) throw error;
    throw new LocalModelDiscoveryError(signal.aborted
      ? "The local model request timed out."
      : "Could not reach the local model endpoint. Check that the server is running.");
  }
}
