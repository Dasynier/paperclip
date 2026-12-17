import { copyFileSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environment, git, origin, requireCondition, run, taskRef, validateInputs } from "./common.mjs";
import { checkIssue, paperclip, recordPullRequest } from "./project.mjs";
import { validTest } from "./task.mjs";

const privateDir = /^(?:\.paperclip.*|\.gitleaks.*|\.(?:env(?:rc)?|codex|claude|gemini|openai|anthropic|aws|azure|gcloud|kube|ssh|gnupg|docker|config|git-credentials|gitconfig|gitmodules|npmrc|netrc|pypirc|authinfo|auth|tokens?|secrets?)(?:\..*)?|node_modules|dist|coverage|logs?|backups?|kubeconfig|\.?credentials?)$/i;
const privateFile = /(?:^|[._-])(?:auth|oauth|keys?|tokens?|credentials?|secrets?|config|service[-_]?account|private[-_]?key|api[-_]?key)(?:\.[\w-]+)*\.(?:json5?|jsonl|toml|ya?ml|env|cfg|ini|txt)(?:\..*)?$/i;
const privateSuffix = /\.(?:env|pgpass|pg_service\.conf|log|key|token|secret|asc|gpg|pgp|pem|der|p8|pkcs8|ppk|p12|pfx|jks|keystore|keychain|kdbx|db|sqlite3?|dump|bak|tar|tgz|gz|bz2|xz|zst|zip|7z|rar|bundle)(?:\.(?:txt|old|copy))?$/i;

export function isForbiddenPath(file) {
  return /^\.github\/workflows\//i.test(file) || /[\x00-\x1f\\]/.test(file) || file.split("/").some(part => privateDir.test(part)
    || privateFile.test(part) || privateSuffix.test(part) || /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-].*)?$/i.test(part));
}

const privateText = /(?:agent:\/\/|\b(?:localhost|127\.0\.0\.1)\b|\bPAP[A-Z]*-\d+\b|\/(?:Users|home|private\/var|var\/folders)\/|\b(?:refs\/heads|codex)\/[\w.-]+|[\w.+-]+@(?!users\.noreply\.github\.com\b)[\w.-]+\.[a-z]{2,})/i;

function checkIdentities(commit) {
  const headers = commit.split("\n\n", 1)[0].split("\n");
  for (const role of ["author", "committer"]) {
    const lines = headers.filter(line => line.startsWith(role + " "));
    const match = lines[0]?.match(/^\w+ ([\w-]+(?:\[bot\])?) <(?:\d+\+)?([\w-]+(?:\[bot\])?)@users\.noreply\.github\.com> \d+ [+-]\d{4}$/i);
    requireCondition(lines.length === 1 && match && match[1].toLowerCase() === match[2].toLowerCase(),
      "Use a public GitHub login and its noreply email for every author and committer.");
  }
}

// Existing synthetic labels, not a blanket exception for low-entropy test data.
const fixtureLabels = new Set([
  "fixture", "fixture-password-hash", "stale-owner", "inline-source-master-key", "source-jwt-secret",
  "source-signing-secret", "worktree-shared-secret", "worktree-tool-action-secret", "test-token", "wrong",
]);

// Gitleaks does not recognize every provider or low-entropy local credential.
function credentialLiteral(text, file) {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i.test(text)) return true;
  const source = /\.(?:[cm]?[jt]sx?|rs|go|py|java|rb|sh)$/i.test(file);
  const fixture = /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file);
  const sensitive = key => /(?:token|secret|password|passwd|passphrase|authorization|apikey|privatekey|masterkey|accesskey|sessionkey|signingkey|credentials?)$/.test(key);
  const normalize = name => name.toLowerCase().replace(/[-_.]/g, "");
  const dataKey = key => sensitive(key) || /^(?:key|auth|bearer|cookie)$/.test(key);
  if (/^\s*[\[{]/.test(text)) {
    let found = false;
    try {
      JSON.parse(text, (key, value) => {
        if (dataKey(normalize(key)) && typeof value === "string" && value.trim()) found = true;
        return value;
      });
      return found;
    } catch {
      if (/\.json$/i.test(file)) return true;
    }
  }
  const headers = /\bauthorization["']?\s*[:=]\s*(?:Bearer|Basic)[ \t]+([^\s"'`\\]+)/gi;
  for (const [, value] of text.matchAll(headers)) {
    if (!source || !/^\$\{[a-z_$][\w.$]*\}$/i.test(value)) return true;
  }
  // A preceding label can contain the next assignment. Do not consume it
  // while testing the label, or the second field escapes inspection.
  const fields = /(?=(?:^[ \t]*|[{,;(:=][ \t]*|[ \t](?!["']))["']?([a-z_][\w.-]*)["']?[ \t]*[:=]\s*(?:(["'`])([^\r\n"'`]+)\2|([^\s,;{}"'`]+)))/gim;
  for (const [, name, quote, literal, raw] of text.matchAll(fields)) {
    const key = normalize(name);
    if (!dataKey(key)) continue;
    const value = (literal ?? raw).trim();
    if (!value || /^(?:null|false|true|bearer|\$\{[^}]+\})$/i.test(value)) continue;
    if (source && (!quote || (quote === "`" && /^(?:Bearer )?\$\{/.test(value))
      || (key === "auth" && /^(?:none|api_key|oauth)$/.test(value)))) continue;
    if (fixture && fixtureLabels.has(value)) continue;
    if (source && key === "password" && value === "paperclip") continue;
    return true;
  }
  return false;
}

function readEvidence(options) {
  const stat = lstatSync(options.evidence);
  requireCondition(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), "Expected private operator evidence.");
  const receipt = JSON.parse(readFileSync(options.evidence, "utf8"));
  const { exit, focused } = receipt;
  requireCondition(["repo", "issue", "base", "head"].every(key => receipt[key] === options[key])
    && receipt.ci === "required" && Array.isArray(focused) && focused.every(validTest)
    && (exit === 0 || (exit === 2 && focused.length)), "Verification evidence missing or stale.");
  return { exit, focused, ci: "required" };
}

function readBody(path) {
  const body = readFileSync(path, "utf8").replace(/<!--[\s\S]*?-->/g, "").trim();
  const sections = body.split(/^## /m);
  const headings = ["Thinking Path", "Linked Issues or Issue Description", "What Changed", "Verification", "Risks", "Model Used", "Checklist"];
  requireCondition(headings.every(heading => sections.some(section => section.startsWith(heading + "\n")
    && /\w/.test(section.slice(heading.length)))), "Fill in all PR template sections.");
  return body;
}

// Scan object bytes in an empty, trusted bare repository. Never use a checkout,
// diff textconv, attributes, ignore files or Gitleaks policy from the task.
export function scanOutgoing(cwd, options, body) {
  const { company, project, issue, base, head, slug, title } = options;
  const decode = bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const scan = (text, file) => {
    const input = file ? `${file}\n${text}` : text;
    requireCondition(!input.includes("\0") && ![company, project, issue].some(id => input.toLowerCase().includes(id))
      && (file || !privateText.test(text)) && !credentialLiteral(text, file), "Binary or private data in outbound content.");
    run(cwd, options.gitleaks ?? "gitleaks", ["stdin", "--no-banner", "--redact", "--ignore-gitleaks-allow"],
      { input, label: "Outbound secret scan" });
  };
  scan(`${slug}\n${title}\n${body}`);
  const seen = new Set();
  for (const commit of git(cwd, "rev-list", `${base}..${head}`).split("\n")) {
    const metadata = decode(run(cwd, "git", ["cat-file", "commit", commit]).stdout);
    checkIdentities(metadata);
    scan(metadata);
    const changes = decode(run(cwd, "git", ["diff-tree", "--root", "--no-commit-id", "--no-renames",
      "-r", "-m", "--raw", "--no-abbrev", "-z", commit]).stdout).split("\0");
    for (let index = 0; index < changes.length - 1; index += 2) {
      const [, mode, , object, status] = changes[index].split(" ");
      const file = changes[index + 1];
      requireCondition(file && !privateText.test(file) && !isForbiddenPath(file), "Forbidden outgoing path.");
      if (status === "D") continue;
      requireCondition(["100644", "100755"].includes(mode), "Only regular source files can be published.");
      const key = `${object}:${file}`;
      if (seen.has(key)) continue;
      scan(decode(run(cwd, "git", ["cat-file", "blob", object]).stdout), file);
      seen.add(key);
    }
  }
}

export function importTask(cwd, options) {
  const { base, head, issue } = options;
  const bundle = join(cwd, "task.bundle");
  requireCondition(lstatSync(options.bundle).isFile(), "Expected a regular bundle file.");
  copyFileSync(options.bundle, bundle);
  requireCondition(git(cwd, "bundle", "list-heads", bundle) === `${head} ${taskRef(issue)}`, "Unexpected task bundle.");
  git(cwd, "bundle", "verify", bundle);
  git(cwd, "bundle", "unbundle", bundle);
  git(cwd, "fsck", "--strict", "--no-dangling", head);
  git(cwd, "merge-base", "--is-ancestor", base, head);
}

async function github(cwd, options, body, beforeWrite) {
  const { repo, repoId, head, base, title, slug } = options;
  const branch = `codex/${slug}`;
  const ref = `refs/heads/${branch}`;
  const url = origin(repo);
  const env = { ...environment(process.env.HOME), GH_PROMPT_DISABLED: "1",
    ...(process.env.GH_TOKEN && { GH_TOKEN: process.env.GH_TOKEN }) };
  const request = (path, data) => JSON.parse(run(cwd, "gh", [
    "api", "--hostname", "github.com", `repos/${repo}${path}`, ...(data ? ["--input", "-"] : []),
  ], { env, input: JSON.stringify(data), label: "GitHub request" }).stdout);
  const remote = request("");
  requireCondition(remote.full_name === repo && remote.id === repoId && remote.visibility === "public", "Expected the approved public repository.");
  const current = git(cwd, "-c", "http.version=HTTP/1.1", "ls-remote", "--heads", url, ref);
  requireCondition(!current || current === `${head}\t${ref}`, "Public branch already has different commits.");
  requireCondition(git(cwd, "-c", "http.version=HTTP/1.1", "ls-remote", "--heads", url, "refs/heads/local-stable") === `${base}\trefs/heads/local-stable`,
    "Stable branch advanced. Verify again.");
  if (!current) {
    await beforeWrite();
    run(cwd, "git", ["-c", "http.version=HTTP/1.1", "-c", "credential.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential",
      "-c", "http.followRedirects=false", "push", "--no-follow-tags", url, `${head}:${ref}`],
    { env, label: "Task branch push" });
  }
  const owner = repo.split("/")[0];
  const open = request(`/pulls?state=open&base=local-stable&head=${encodeURIComponent(owner + ":" + branch)}`);
  requireCondition(Array.isArray(open) && open.length <= 1, "Ambiguous PR lookup.");
  if (!open.length) await beforeWrite();
  const pr = open[0] ?? request("/pulls", { title, body, base: "local-stable", head: branch, draft: true });
  requireCondition(pr.base.repo.id === repoId && pr.head.repo.id === repoId && pr.head.ref === branch && pr.head.sha === head
    && pr.base.ref === "local-stable" && pr.base.sha === base && Number.isSafeInteger(pr.number) && pr.number > 0,
  "GitHub PR does not match checked commits.");
  return pr.number;
}

export async function publish(options, { onPullRequest, client } = {}) {
  validateInputs(options);
  const { repo, repoId, base, slug, title } = options;
  requireCondition(Number.isSafeInteger(repoId) && repoId > 0, "Expected a positive numeric --repo-id.");
  requireCondition(/^[a-z][a-z0-9-]{1,70}$/.test(slug) && title.trim() && !/[\r\n]/.test(title), "Invalid public branch or title.");
  const checks = readEvidence(options);
  const body = readBody(options.body);
  const api = client ?? paperclip(options.api);
  await checkIssue(api, options);
  const cwd = mkdtempSync(join(tmpdir(), "self-development-"));
  try {
    git(cwd, "init", "--bare", "--template=");
    git(cwd, "-c", "http.version=HTTP/1.1", "-c", "http.followRedirects=false", "fetch", "--no-tags", "--depth=1",
      origin(repo), "refs/heads/local-stable:refs/remotes/origin/local-stable");
    requireCondition(git(cwd, "rev-parse", "refs/remotes/origin/local-stable") === base, "Stable branch changed. Verify again.");
    importTask(cwd, options);
    scanOutgoing(cwd, options, body);
    const number = await github(cwd, options, body, () => checkIssue(api, options));
    await onPullRequest?.({ issue: options.issue, number, head: options.head, base, branch: "codex/" + slug });
    return await recordPullRequest(api, options, number, checks);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
