import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { gitArchiveUrl } from "../../cli/src/commands/install-git.ts";
import { checkedLink } from "./payload.mjs";

export function checkIdentity({ repo, repoId, sha }) {
  if (typeof repo !== "string" || !/^[\w-]+\/[\w.-]+$/.test(repo) || [".", ".."].includes(repo.split("/")[1])) {
    throw new Error("Expected an owner/name repository.");
  }
  if (!["number", "string"].includes(typeof repoId) || !/^[1-9]\d*$/.test(repoId) || !Number.isSafeInteger(Number(repoId))) {
    throw new Error("Expected a GitHub repository ID.");
  }
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("Expected a full approved commit SHA.");
}

async function download({ repo, repoId, sha }, archive, fetchImpl) {
  const request = async url => {
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(180_000) });
    if (!response.ok || response.redirected) throw new Error(`GitHub source request failed (${response.status}).`);
    return response;
  };
  const metadata = await (await request(`https://api.github.com/repos/${repo}`)).json();
  if (metadata.id !== Number(repoId) || metadata.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw new Error("GitHub repository identity changed.");
  }
  const response = await request(gitArchiveUrl(repo, sha));
  await pipeline(response.body, fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }));
}

// Git's global pax header (also read by git get-tar-commit-id) identifies
// the commit even if two source trees have the same package versions.
async function checkGitArchive(archive, sha) {
  const blob = await fs.openAsBlob(archive);
  const header = Buffer.alloc(1024);
  let received = 0;
  for await (const chunk of blob.stream().pipeThrough(new DecompressionStream("gzip"))) {
    received += Buffer.from(chunk).copy(header, received);
    if (received === header.length) break;
  }
  if (received !== header.length || header[156] !== 0x67 || header.toString("utf8", 512, 564) !== `52 comment=${sha}\n`) {
    throw new Error("Git archive does not identify the approved commit.");
  }
}

/** archivePath, when supplied, is an operator-trusted git archive from an independently verified fetch. */
export async function extractSource({ repo, repoId, sha, archivePath }, stagingRoot, fetchImpl, run) {
  const archive = path.join(stagingRoot, "source.tar.gz");
  if (archivePath !== undefined) {
    if (!path.isAbsolute(archivePath) || !fs.lstatSync(archivePath).isFile()) throw new Error("Expected a trusted source archive.");
    fs.copyFileSync(archivePath, archive, fs.constants.COPYFILE_EXCL);
  } else {
    await download({ repo, repoId, sha }, archive, fetchImpl);
  }
  await checkGitArchive(archive, sha);

  const prefix = `${repo.split("/")[1]}-${sha}/`;
  const { stdout } = await run("/usr/bin/tar", ["-tzf", archive], { cwd: stagingRoot, maxBuffer: 32 * 1024 * 1024 });
  const blocked = new Set(["..", ".", ".git", ".env", ".paperclip", "node_modules", "dist", "ui-dist", "target"]);
  for (const member of stdout.trimEnd().split("\n")) {
    if (!member.startsWith(prefix) || member.split("/").some(part => blocked.has(part.toLowerCase()))) {
      throw new Error("Unexpected source archive path or prebuilt output.");
    }
  }
  // Keep tar's default traversal and symlink protections. Extract into an
  // otherwise empty private directory and check links before any build runs.
  const checkout = path.join(stagingRoot, "source");
  fs.mkdirSync(checkout, { mode: 0o700 });
  await run("/usr/bin/tar", ["-xzkf", archive, "--strip-components=1", "--no-same-owner", "--no-same-permissions", "-C", checkout], { cwd: stagingRoot });
  for (const entry of fs.readdirSync(checkout, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) checkedLink(checkout, file);
    else if (!entry.isDirectory() && (!entry.isFile() || fs.lstatSync(file).nlink !== 1)) throw new Error("Unexpected source archive file.");
  }
  return checkout;
}
