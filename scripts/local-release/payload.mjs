import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Node's recursive copy can apply the controller's private umask to files
// cloned on APFS. File modes are part of the verified package identity.
export function clonePackage(from, to) {
  if (!path.isAbsolute(from) || !path.isAbsolute(to) || !fs.lstatSync(from).isDirectory()
      || fs.lstatSync(to, { throwIfNoEntry: false })) throw new Error("Expected a new payload directory");
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  execFileSync("/bin/cp", [process.platform === "darwin" ? "-cRp" : "-Rp", from, to], { stdio: "pipe" });
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

// Both Git archives and npm payloads may carry relative links. A link that
// depends on its absolute location wouldn't survive moving the whole tree.
export function checkedLink(root, file) {
  const target = fs.readlinkSync(file);
  const invalid = () => new Error(`Link escapes its tree: ${path.relative(root, file)}`);
  if (path.isAbsolute(target)) throw invalid();
  // Check each step before following it. A target such as ../payload/entry
  // can resolve back inside staging today and point elsewhere after promotion.
  let current = path.dirname(file);
  for (const part of target.split(path.sep)) {
    const next = path.resolve(current, part);
    if (!inside(root, next)) throw invalid();
    current = fs.realpathSync.native(next);
    if (!inside(root, current)) throw invalid();
  }
  return target;
}

/** Hash a relocatable tree. Length and type framing disambiguate file boundaries. */
export function digestPayload(payloadPath) {
  if (!fs.lstatSync(payloadPath).isDirectory()) throw new Error("Expected a real payload directory.");
  const root = fs.realpathSync.native(payloadPath);
  const hash = createHash("sha256");
  const hardLinks = new Map();
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const record = (...fields) => hash.update(JSON.stringify(fields) + "\n");
  function walk(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const key = path.relative(root, file);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        record("link", key, checkedLink(root, file));
      } else if (stat.isDirectory()) {
        record("directory", key, stat.mode & 0o7777);
        walk(file);
      } else if (stat.isFile()) {
        if (stat.nlink > 1) {
          const id = `${stat.dev}:${stat.ino}`;
          hardLinks.set(id, (hardLinks.get(id) ?? stat.nlink) - 1);
        }
        record("file", key, stat.mode & 0o7777, stat.size);
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          let total = 0;
          for (let size; (size = fs.readSync(fd, buffer)) > 0;) {
            hash.update(buffer.subarray(0, size));
            total += size;
          }
          if (total !== stat.size) throw new Error(`Payload changed while hashing: ${key}`);
        } finally {
          fs.closeSync(fd);
        }
      } else {
        throw new Error(`Unsupported payload file: ${key}`);
      }
    }
  }
  walk(root);
  if ([...hardLinks.values()].some(remaining => remaining !== 0)) throw new Error("Hard link escapes its payload.");
  return hash.digest("hex");
}
