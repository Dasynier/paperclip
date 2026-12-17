import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validatePorts } from "../self-development/task-sandbox.mjs";
import { privateDirectory, readPrivate } from "./receipts.mjs";

export function protectedPortsFor(config, issue) {
  const blocked = new Set(config.protectedPorts);
  const dir = privateDirectory(path.join(config.stateDir, "workspaces"));
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json") || name === issue + ".json") continue;
    const other = readPrivate(path.join(dir, name));
    for (const port of validatePorts(other.ports)) blocked.add(port);
  }
  // Also protect pending setups. They have no workspace record yet.
  const pending = privateDirectory(path.join(config.stateDir, "ports"));
  for (const name of fs.readdirSync(pending)) {
    if (!/^\d+\.json$/.test(name)) continue;
    const owner = readPrivate(path.join(pending, name));
    if (owner && owner.issue !== issue) blocked.add(Number.parseInt(name, 10));
  }
  return [...blocked];
}

function literal(s) {
  if (!path.isAbsolute(s) || /[\u0000-\u001f]/.test(s)) throw new Error("Invalid sandbox path");
  return JSON.stringify(fs.realpathSync.native(s));
}

export function sandboxCommand({ writes, reads, ports = [], build = false, test = false, protectedPorts = [] }, file, args) {
  if (process.platform !== "darwin") throw new Error("A macOS sandbox is required by this host driver");
  if ([...ports, ...protectedPorts].some(port => !Number.isInteger(port) || port < 1024 || port > 65535)
      || ports.some(port => protectedPorts.includes(port)) || (test && (build || protectedPorts.length < 2))) {
    throw new Error("Invalid sandbox port isolation");
  }
  const ancestors = new Set();
  const allow = (dir, operations) => {
    for (let p = path.dirname(dir); p !== "/"; p = path.dirname(p)) ancestors.add(p);
    return `(allow ${operations} (subpath ${literal(dir)}))`;
  };
  const paths = [
    ...[...reads, path.dirname(path.dirname(process.execPath))].map(dir => allow(dir, "file-read*")),
    ...writes.map(dir => allow(dir, "file-read* file-write* network-inbound network-outbound")),
  ];
  if (writes.some(dir => dir === "/" || dir === os.homedir())) throw new Error("Refusing an unrestricted sandbox");
  const network = test ? [
    '(allow network-outbound (remote tcp "localhost:*") (remote udp "localhost:*"))',
    '(allow network-inbound (local tcp "*:*") (local udp "*:*"))',
    '(allow file-read* file-write* network-inbound network-outbound (regex #"^/private/tmp/[.]s[.]PGSQL[.][0-9][0-9][0-9][0-9][0-9]([.]lock)?$"))',
    ...protectedPorts.flatMap(port => [
      `(deny network-outbound (remote tcp "localhost:${port}") (remote udp "localhost:${port}"))`,
      `(deny network-inbound (local tcp "*:${port}") (local udp "*:${port}"))`,
      `(deny file-read* file-write* network* (literal "/private/tmp/.s.PGSQL.${port}") (literal "/private/tmp/.s.PGSQL.${port}.lock"))`,
    ]),
  ] : build ? [
    '(allow network-outbound (remote tcp "*:443") (remote udp "*:53") (literal "/private/var/run/mDNSResponder"))',
    '(deny network-outbound (remote tcp "localhost:*"))',
  ] : ports.flatMap(port => [
    `(allow network-inbound (local tcp "localhost:${port}"))`,
    `(allow network-outbound (remote tcp "localhost:${port}"))`,
    `(allow file-read* file-write* network-inbound network-outbound (literal "/private/tmp/.s.PGSQL.${port}") (literal "/private/tmp/.s.PGSQL.${port}.lock"))`,
  ]);
  const profile = [
    "(version 1)", "(allow default)",
    '(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/opt/homebrew/var") (subpath "/private/var") (subpath "/private/tmp"))',
    // Durable storage fsyncs every ancestor, including a nested rehearsal's
    // scratch directory. Grant only directory handles, never entire subtrees.
    ...Array.from(ancestors).filter(p => p === "/private/tmp" || p.startsWith("/private/tmp/pc-"))
      .map(p => `(allow file-read* (literal ${literal(p)}))`),
    "(deny file-write* network-inbound network-outbound)",
    '(allow network-outbound (literal "/private/var/run/mDNSResponder") (literal "/private/var/run/mDNSResponderHelper") (literal "/private/var/run/mDNSResponder.socket"))',
    '(allow file-read* (literal "/private/var/select/sh"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero") (subpath "/dev/fd"))',
    '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.systemevents"))',
    '(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/security") (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/usr/bin/ssh"))',
    ...Array.from(ancestors, p => `(allow file-read-metadata (literal ${literal(p)}))`),
    ...paths, ...network,
  ].join("\n");
  return ["/usr/bin/sandbox-exec", ["-p", profile, file, ...args]];
}
