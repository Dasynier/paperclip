# Deliver a Paperclip maintenance task

Run `cli.mjs` from a reviewed, read-only copy of this directory. Supply absolute
paths and a trusted toolchain on `PATH`. Pin Node 24.24.0 and pnpm 9.15.4.
Use a dedicated clone of the approved **public** GitHub repository. Keep the
operator's checkout, credentials, installed service and data outside the task
environment. A Git worktree and an environment allowlist alone do not isolate
untrusted code. Use a separate sandbox or VM without access to the host's
loopback interface, keychain or service manager.

## Configure the project

Enable isolated workspaces in the intended Paperclip instance first. Run this
step as an operator with access to the local board. Set `API` to the exact
`http://127.0.0.1:PORT` origin, `COMPANY` to the company UUID and `REPO` to
`owner/repository`. Use an empty destination for the clone. The local execution
environment must see the same clone path.

```sh
git clone --branch local-stable "https://github.com/$REPO.git" "$CLONE"
node "$TOOL/cli.mjs" project --api "$API" --company "$COMPANY" --repo "$REPO" --clone "$CLONE"
```

Save the returned project UUID in trusted configuration. Repeating the command
reuses the project's creation key. Restrict task intake to this company and
project. Keep normal task assignment, checkout, approval and budget controls.
The project uses `git_worktree` at `origin/local-stable`, with issue overrides
disabled. Paperclip creates the local branch `codex/<issue UUID>`.

## Prepare and check a task

Use a separate, empty, mode-0700 `TEST_ROOT` for this test installation. Keep
it outside the worktrees. Its port registry is shared by these synthetic
instances. Each issue gets its own home, database, storage and keys. Pass
`ISSUE`, the resolved worktree and the original full base SHA from the launcher.
Run the following in the task sandbox with no production variables or dotenv
files. Do not load credentials in this step. Set the Git author and committer
names to their public GitHub logins. Use the corresponding
`LOGIN@users.noreply.github.com` or `ID+LOGIN@users.noreply.github.com` emails.

```sh
node "$TOOL/cli.mjs" init --repo "$REPO" --issue "$ISSUE" --workspace "$WORK" \
  --base "$BASE" --test-root "$TEST_ROOT"

# After committing the fix and regression test, pin HEAD to the full commit ID.
node "$TOOL/cli.mjs" verify --repo "$REPO" --issue "$ISSUE" --workspace "$WORK" \
  --base "$BASE" --head "$HEAD" --test-root "$TEST_ROOT" --bundle "$OUT/task.bundle" \
  --test "$REGRESSION_TEST"
```

`init` runs the repository preflight and `worktree init --empty` with an
empty source. A retry validates the saved instance and reuses it. Inspect
unexpected state separately. Never force a reinitialization over data.
`verify` runs `pnpm verify --base origin/local-stable --no-cache`. Repeat
`--test` for tracked relative `.test.mjs` (Node) or `.test.ts[x]` (Vitest)
files. Use a fresh output directory for each attempt. Logs stay private in
`TEST_ROOT/home/<issue UUID>/run-*/checks.log`.

If the sandbox denies process enumeration, the trusted host can import
`task` from `task.mjs` and call `task(command, options, {run, ports})`.
Use `"init"` or `"verify"` and the same option names as the CLI, including
`"test-root"`. Supply focused tests as an array in `test`. Reserve two distinct
unprivileged ports in the sandbox and reuse the same `{server, database}`
pair. This path provisions an explicitly empty config without querying host
processes. Keep `TEST_ROOT/<issue UUID>.binding.json` outside sandbox writes.

The synchronous `run(file, args, {cwd, env, log, statuses})` must run each
command in the task sandbox, including Git. Use the supplied environment with
the sandbox's trusted toolchain. Return `{status, stdout}` and preserve empty
output. When `log` is present, redirect both output streams to that private
file descriptor. Fail closed on a signal or spawn error.

| Exit | Meaning | Handoff |
| --- | --- | --- |
| 0 | Selected checks and any requested focused tests passed | Bundle and JSON, CI pending |
| 1 | Setup, validation or a test failed | Stop and correct the failure |
| 2 | Selection needs broader CI | Only executed, successful focused tests permit a draft and a bundle. The verification exit remains 2 |

Have the **trusted launcher** capture the verifier's stdout and exit status
through its private channel. Save the JSON in a fresh mode-0600 file that the
task cannot write. Never accept an agent-authored receipt, task-supplied paths,
or command arguments from an issue. The receipt supports local handoff only. It gives no
signature or CI approval. Transfer only the bundle to the publisher alongside
that trusted receipt. Review all outgoing commits, author identities, paths
and PR text for public disclosure.

## Publish from the trusted operator host

Use the approved tool copy, an authenticated GitHub CLI with access to the
intended repository, and Gitleaks v8 on the operator's PATH. A scoped
`GH_TOKEN` may be supplied here. `--gitleaks /absolute/path` selects a specific
binary. Fill in the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md)
outside the task checkout. Choose public text and a fresh descriptive slug
without internal identifiers or local branch paths. Set `REPO_ID` to the
numeric GitHub repository ID pinned in trusted operator settings. Keep this ID
independent of the task, its checkout and its verification receipt.

```sh
node "$TOOL/cli.mjs" publish --repo "$REPO" --repo-id "$REPO_ID" --api "$API" --company "$COMPANY" \
  --project "$PROJECT" --issue "$ISSUE" --base "$BASE" --head "$HEAD" \
  --bundle "$BUNDLE" --evidence "$EVIDENCE" --slug "$PUBLIC_SLUG" \
  --title "$PUBLIC_TITLE" --body "$PR_BODY_FILE"
```

The publisher imports the bundle into a fresh bare repository. It checks the
pinned base and head, examines every outgoing commit and changed blob, and
rejects binary, sensitive and generated files. It also refuses changes under
`.github/workflows/`, including deletions. It checks for credential paths,
literal secrets and private commit identities even if Gitleaks reports no
findings. Gitleaks uses its default rules outside the checkout. A missing
scanner or failed check stops delivery. Review the actual content before
publishing, since scanners can miss secrets and sensitive context.

The publisher checks the approved public repository name and numeric ID
before pushing and checks both repositories on the returned PR. It rechecks
task eligibility before each GitHub write. It pushes only the checked SHA to `codex/<public slug>`, opens a
draft against `local-stable`, and links the PR, commits and verification
evidence to the issue. Retry the same inputs after a transient write failure.
A changed base needs fresh verification. A different head needs a new slug.

## Qualify a commit on an isolated Mac

Import `qualify` from the trusted operator copy of `ci.mjs`. Fetch the exact
commit and comparison base into a clean, disposable clone. For an open PR,
pass its number, head SHA and current `local-stable` base SHA. For a merged
change, omit `pr` and use the new branch tip and the previous tip. Run fresh
checks even when the merge has the same tree as the reviewed commit.

```js
const evidence = await qualify({
  repo, repoId, sha, base, pr, source, logsDir, run, github,
});
```

- `repoId` and `pr` are numbers. `source` and the private `logsDir` are absolute
  directories. Keep logs and the returned evidence outside the sandbox.
- `run(file, args, { cwd })` executes the exact argument vector in the sandbox
  and throws on failure. Return raw Git output in `{ stdout }`, preserving NUL
  separators. Keep command logs private. Block host files, service managers
  including `launchctl`, the keychain and access to running services. Isolate
  test fixtures from the host even when they require local sockets.
- Give the sandbox a clean environment and a trusted toolchain. Allow only
  necessary package downloads during frozen install and server build. To run
  Cargo offline after warming the registry, retain an isolated `CARGO_HOME`
  and pinned `RUSTUP_HOME` for the same trust boundary and set
  `CARGO_NET_OFFLINE=true`. Leave Cargo's target directory inside each checkout.
- `github(route, body?)` is a separate authenticated host request scoped to
  `/repos/OWNER/REPO`. Return parsed JSON from GET or, for a supplied body,
  POST. Only the host needs GitHub read access and commit status write access.
  Never expose its credentials or client to the sandbox.

Every run builds the server dependency graph, UI and CLI sequentially.
Tool changes check JavaScript syntax and CLI types, run the standalone Node
suites and exercise the installer and worktree tests. Model changes check
shared, server, UI and CLI types, verify SDK pins and run six focused
server and UI suites, including OpenAPI coverage.

Changes to the stable Vitest launcher, its two launcher suites, the test
process tree or its PostgreSQL command suite trigger tool checks, all five
package type checks, both launcher suites and the database shutdown tests.
The hosted PR workflow still covers the wider impact of test infrastructure
changes. Any additional path outside these scopes requires a fresh
`pnpm verify --base <base> --no-cache` pass. Exit 2 blocks qualification
until the scope is covered explicitly.

The host checks the repository, PR or branch and checkout before and after
execution. It posts pending and final commit statuses under
`paperclip/local-stable/typecheck`, `paperclip/local-stable/test` and
`paperclip/local-stable/build`. Only complete success returns a receipt with
the repo, ID, SHA, base, three status IDs and timestamp. Store it privately
and recheck the IDs and revision before use. These checks grant no merge or
deployment authority. No GitHub Actions workflow is required.
