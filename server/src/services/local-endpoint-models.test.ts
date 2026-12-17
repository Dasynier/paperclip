import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { discoverLocalEndpointModels, LocalModelDiscoveryError } from "./local-endpoint-models.js";

let server: Server | undefined;

async function endpoint(handler: RequestListener) {
  server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return `http://127.0.0.1:${address.port}/v1`;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

it("preserves Magpie order and IDs, ignores duplicates and invalid rows, and keeps useful labels", async () => {
  let path: string | undefined;
  const baseUrl = await endpoint((req, res) => {
    path = req.url;
    res.end(JSON.stringify({ has_more: false, data: [
      { id: " group/smart-split ", magpie_label: "智能分流", display_name: "Other" },
      { id: "zcode/GLM-5.4", magpie_label: "GLM-5.4" },
      { id: "zcode/GLM-5.4", name: "Duplicate" },
      { id: "local/Name", name: "x".repeat(200) },
      { id: "local/name", display_name: "Custom" },
      { id: "   " }, { id: 42 }, { id: "line\nbreak" }, { id: "x".repeat(257) }, null,
    ] }));
  });
  await expect(discoverLocalEndpointModels({ baseUrl: baseUrl + "/", auth: "none" })).resolves.toEqual([
    { id: "group/smart-split", label: "group/smart-split · 智能分流" },
    { id: "zcode/GLM-5.4" }, { id: "local/Name" }, { id: "local/name", label: "local/name · Custom" },
  ]);
  expect(path).toBe("/v1/models");
});

it.each([
  ["none", undefined, undefined],
  ["bearer", "Bearer test-key", undefined],
  ["api_key", undefined, "test-key"],
] as const)("uses only the selected authentication method (%s) on localhost", async (auth, bearer, key) => {
  let headers: IncomingHttpHeaders = {};
  const baseUrl = (await endpoint((req, res) => {
    headers = req.headers;
    res.end('{"data":[{"id":"m"}]}');
  })).replace("127.0.0.1", "localhost");
  await discoverLocalEndpointModels({ baseUrl, auth, apiKey: "test-key" });
  expect(headers.host).toBe(new URL(baseUrl).host);
  expect(headers.authorization).toBe(bearer);
  expect(headers["x-api-key"]).toBe(key);
});

it.each([
  "https://example.org/v1", "http://localhost.example.org/v1", "file:///tmp/test",
  "http://user:private@127.0.0.1", "http://localhost?token=private", "https://[::1]/#private", "bad-url",
])("rejects an unsafe endpoint before connecting (%s)", async (baseUrl) => {
  await expect(discoverLocalEndpointModels({ baseUrl, auth: "none" })).rejects.toThrow("requires a local");
});

it("does not follow redirects or expose sensitive provider output", async () => {
  const paths: Array<string | undefined> = [];
  const baseUrl = await endpoint((req, res) => {
    paths.push(req.url);
    res.writeHead(302, { Location: "/redirect?value=private" });
    res.end("private");
  });
  const error = await discoverLocalEndpointModels({ baseUrl, auth: "bearer", apiKey: "private" }).catch(e => e);
  expect(error).toBeInstanceOf(LocalModelDiscoveryError);
  expect(error.message).toMatch(/HTTP 302/);
  expect(error.message).not.toContain("private");
  expect(paths).toEqual(["/v1/models"]);
});

it.each([
  ["malformed JSON", "private", "invalid JSON"],
  ["unexpected response", '{"other":"private"}', "did not return a model list"],
  ["empty catalog", '{"data":[]}', "no usable models"],
  ["partial list", '{"has_more":true,"data":[{"id":"m"}]}', "incomplete"],
  ["too many IDs", JSON.stringify({ data: Array.from({length: 201}, (_, n) => ({ id: String(n) })) }), "too many"],
  ["oversize response", "x".repeat(1024 * 1024 + 1), "too large"],
])("rejects a %s instead of replacing existing models", async (_, body, message) => {
  const baseUrl = await endpoint((_, res) => {
    res.write(body.slice(0, 1));
    res.end(body.slice(1));
  });
  await expect(discoverLocalEndpointModels({ baseUrl, auth: "none" })).rejects.toThrow(message);
});

it("aborts a stalled body while other requests can finish", async () => {
  const baseUrl = await endpoint((req, res) => {
    if (req.url === "/v1/models") res.write('{"data":');
    else res.end("responsive");
  });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
  const pending = expect(discoverLocalEndpointModels({ baseUrl, auth: "none" })).rejects.toThrow("timed out");
  expect(await (await fetch(baseUrl)).text()).toBe("responsive");
  await pending;
});
