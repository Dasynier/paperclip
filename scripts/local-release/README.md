# Local releases

Use a separate operator process to deploy a reviewed revision of a public
Paperclip fork. Keep the operator's files and the running instance outside
all development, test and package build sandboxes. A linked worktree
separates edits. It does not isolate a process or its credentials.

## Prepare a package

`prepareCandidate(options)` in `prepare.mjs` builds one Git archive in an
isolated builder. It does not change an install manifest, the active link,
the service, or a database. Run this module from a pinned tool copy with
Node 24.24.0, pnpm 9.15.4, npm, Git, tar and the repository's Rust toolchain.
The host must verify the repository ID, approved revision and check results
before it calls the builder.

- Set `repo` to the public owner and repository, `repoId` to the positive
  numeric GitHub ID and `sha` to the full 40-character commit ID.
- Use new absolute paths for `scratchRoot` and `installRoot` inside the
  builder. Keep `scratchRoot` short so tsx can open its Unix socket. Use a
  private copy of the package and Rust caches for `cacheRoot`. Grant no
  access to an operator home, Git credentials, deployment files or services.
- Supply `archivePath` only for an archive the operator created with
  `git archive` after checking the exact Git object. The archive needs a
  single root directory and a Git commit header. Otherwise the builder
  verifies the GitHub repository ID and requests the archive by commit.
- Supply absolute trusted tool directories in `toolDirs`. On macOS, pass
  `sdkRoot` and `deploymentTarget` together to select the local SDK and
  host macOS version.

The builder uses the frozen lockfile, builds the workspace and packs the
CLI and its dependencies. It checks the server build stamp, static UI,
Runner daemon, CLI and Codex entry point. It returns a private record with
the repository, commit, version, lockfile hash, tool versions, payload path
and tree digest. Never send the build log to GitHub. It can contain local
paths or child process output.

Treat the result as untrusted until the host verifies the commit, lockfile,
package paths and digest independently. Recheck the digest after copying
the package. A modified file, mode or link changes the package identity.
Never reuse a failed build directory or overwrite an existing Git payload.

Run the focused builder tests from a disposable checkout with the workspace
dependencies installed. Use a sandbox even for tests with synthetic data.

```sh
node --test scripts/local-release/prepare.test.mjs
```

## Switch and recover an installation

Use `activateRelease` and `recoverRelease` from `activate.mjs` in a trusted
operator process. Keep that process independent of the server it restarts.
The package slot is `cli/installs/git/<full commit>` under the managed install
home. Keep the previous package in place, including local customizations.
Resolve the CLI store from this home even when the server has a different
state directory. The operator must own the directories from the CLI root
through the package root. Group or other write access blocks promotion.
The controller checks these permissions separately from the content digest
and checks the destination again immediately before switching the link.

Before activation, supply the candidate record, the expected SHA-256 digest
of the running package, a unique request ID, and the instance settings.
The operator must verify approval, source and compatibility with the installed
revision. Pass these decisions as the callbacks documented on
`activateRelease`. Recheck the branch and local stop switch immediately
before changing the active link. Give `smoke` a read-only check against the
intended instance, including the UI and an authorized task.

The macOS supervisor supports an explicitly configured job submitted to the
current user's GUI domain. It checks the service label, executable paths,
arguments, start time, database process and restart intent before stopping
that job. Use a private working directory outside any Git checkout so a
parent repository cannot change the reported version. This driver expects
the service environment wrapper and the managed CLI shim to remain stable.

The operator checks the embedded PostgreSQL instance, migration files and
recorded history. A migration change, plugin migrations or missing evidence
requires manual review. An active run or pending wake postpones deployment.
The operator backs up the current package and install manifest, drains new
work for a bounded interval, and backs up instance files and the database.
Keep these backups and `release.json` private. A task drain does not stop
all user writes. Use a separate maintenance window for schema changes.

After the switch, verify the new process, commit, package, readiness, UI,
task and handoff report. Replay the same request after an interrupted
acknowledgment. On operator startup run `recoverRelease` before admitting a
new request. It compares the journal, link, manifest, process and database
evidence. It can restore the recorded previous package when safe.

Before the journal reaches `switching`, a `manual` result ends that request
and leaves other requests eligible. From `switching` onward, a `manual`
result also blocks new releases. Preserve both packages, pause changes and
inspect the journal and backups. Never toggle versions repeatedly or restore
a live database automatically.

Run the failure and recovery tests only in a disposable sandbox with
workspace dependencies installed. The launchd tests use a simulated service
manager.

```sh
node --test --test-concurrency=1 scripts/local-release/{activate,backup,launchd}.test.mjs
```

## Run the local controller

The macOS driver in `host.mjs` connects the
[maintenance task](../self-development/README.md) to the release process.
It runs outside Paperclip. Pin a reviewed copy of the tree and its
dependencies in a private operator directory. Run a frozen install in
a separate sandbox, build the shared package, then make the tool copy
read-only to development jobs. The controller imports the install store
and the restart intent writer from its own copy. Upgrading the application
never upgrades that copy.

Use an absolute path to an operator-owned, single-link JSON file with mode
`0600` outside every checkout. Keep state and caches in separate private
directories with mode `0700`. Use a distinct state directory for each
installation and instance. Supply these settings.

| Fields | Value |
| --- | --- |
| `repo`, `repoId` | Exact public GitHub owner/name and numeric repository ID |
| `actionsWorkflowSha256` | Optional SHA-256 of the reviewed `.github/workflows/local-stable.yml` to require GitHub Actions checks |
| `companyId`, `projectId` | UUIDs from the dedicated maintenance project |
| `mirror` | Clean, non-shallow project clone at `origin/local-stable` |
| `gitleaks`, `cacheRoot` | Trusted Gitleaks v8 binary and reviewed build caches for Corepack, pnpm, npm, Cargo and rustup |
| `stateDir`, `cwd` | Private controller state and a neutral working directory outside Git |
| `installHome`, `instanceHome`, `instanceId`, `configPath` | Managed installation home, server state home, instance name and exact instance configuration |
| `baseUrl`, `protectedPorts` | Exact loopback HTTP origin and an array of protected ports including the live API and PostgreSQL |
| `env`, `backupPaths` | Minimal service home and tool path for backup commands, plus regular files to preserve such as the wrapper and shim |
| `launchd` | The GUI user ID in `uid`, service `label`, `serviceEnvironment`, `shim`, `serviceLog`, `serviceErr`, `databaseDir`, original managed npm package in `originalPayloadPath`, and the same `configPath`, `cwd` and `installHome` |

Use absolute canonical paths. Configure `launchd.neutralCwdOnRollback` if
the original wrapper enters an unrelated Git repository. The operator
process needs local board access, including the event socket, and an
authenticated GitHub CLI. The publisher can push a new task branch and
create a draft PR. The watcher reads the repository. It writes commit
statuses only when it runs the checks locally. Neither command merges
PRs or changes repository permissions.
Keep credentials out of command lines, tracked files, logs and task prompts.

Set `CONTROL` to the pinned `host.mjs` and `CONFIG` to the private JSON file.
Run the watcher as a separate supervised process with a fixed Node path
and private log files. A user LaunchAgent can run the following command at
login. Keep the launch configuration and its working directory outside
the project and the managed install.

```sh
node "$CONTROL" watch --config "$CONFIG"
```

### Use GitHub Actions for release checks

Review the workflow at a trusted revision. Run the following command in
the reviewed checkout. Copy the 64 lowercase hex digits into
`actionsWorkflowSha256` in the private configuration and restart the watcher.

```sh
git show HEAD:.github/workflows/local-stable.yml | shasum -a 256
```

The watcher checks the workflow digest and GitHub Actions identity for
both the PR head and the push to `local-stable`. The workflow's run name
binds the event, PR number (zero for a push), base SHA and head SHA.
The latest attempt must contain a successful GitHub-hosted job for each
of `paperclip/local-stable/build`, `paperclip/local-stable/typecheck` and
`paperclip/local-stable/test`. Each step in these jobs must pass.
If you rerun a workflow, rerun all jobs.
The approval covers the job IDs of both runs. A new attempt changes the
IDs and invalidates the previous approval.

With this setting the controller waits for Actions and refuses the local
`check` command. Without it, the watcher requires local verification
records that match the three GitHub status IDs for each revision.
Both modes keep pre-push tests, package assembly, rehearsal and the
decision to switch on the operator's host.

### Hand off a change

Use the worktree created for the issue. Set `BASE` to the full commit at
`origin/local-stable`. Select two unused ports. Initialize the task once
before editing, then commit the changes in that task's worktree using a
public author identity. Keep the agent in an isolated environment without
operator or service access. The built-in sandbox applies to the commands
the operator launches. It does not constrain unrelated tools or agents.

```sh
node "$CONTROL" init --config "$CONFIG" --issue "$ISSUE" --base "$BASE" \
  --workspace "$WORKTREE" --server "$TEST_HTTP" --database "$TEST_PG"

HEAD_SHA=$(git -C "$WORKTREE" rev-parse HEAD)
node "$CONTROL" deliver --config "$CONFIG" --issue "$ISSUE" --base "$BASE" \
  --head "$HEAD_SHA" --test "$TEST_FILE" --body "$PR_BODY_FILE" \
  --slug "$PUBLIC_SLUG" --title "$PUBLIC_TITLE"
```

The trusted publisher checks task eligibility and verifies the exact
committed head. Repeat `--test` for additional test files. To inspect the
bundle before publication, use `verify` with the same issue, workspace,
base, ports, head and tests, then `publish` with the public fields, issue,
base and head. Exit 2 from `verify` requires broader checks. A successful
focused test can produce a bundle, but every publication still requires
independent qualification. Test failures produce a private task receipt.
An agent may submit one fresh correction after a failure. A second failure
requires operator review. Reusing an old head cannot clear the failure.

The watcher accepts work product events as hints and reads back the
authorized project and task. A URL written on a task cannot register
a release. Only the trusted publisher or an operator using `bind` can pin
a task, PR number, branch, base and head. The watcher checks the exact PR
head, waits for independent review and merge, then checks the actual merge
commit again. It requires matching file trees, branch protection and
successful checks at both revisions. It marks
the matching draft PR card as merged, fetches the verified Git object
again, builds a fresh package and tests it with a disposable database,
task and attachment. A separate release record shows which commit is
running and which commit awaits approval. Check this record to confirm
deployment or rollback.

### Decide whether to switch

```sh
node "$CONTROL" status --config "$CONFIG" --issue "$ISSUE" --pr "$PR"
```

Compare the proposal to the checked PR, the current and candidate digests,
the instance and the entire change since the running version. Stop if the
packages, application state or migration history are incompatible. Only
after the operator approves those exact values, record the decision.

```sh
node "$CONTROL" approve --config "$CONFIG" --issue "$ISSUE" --pr "$PR" \
  --sha "$MERGED_SHA" --digest "$PACKAGE_DIGEST" \
  --compatible-from "$RUNNING_SHA" --current-digest "$RUNNING_DIGEST"
```

The watcher retries pending work with backoff. With the watcher stopped,
`process --issue "$ISSUE"` handles one task. Use `--config "$CONFIG"` with
every action. The local `disable` switch prevents new work and activation.
Review outstanding approvals before `enable`. Run `recover` to reconcile
an interrupted handoff even when disabled. Keep the journal, approvals
and backups private. Failed delivery of a release receipt can be retried
without repeating the installation.

### Validate a deployment

Run `node --test --test-concurrency=1 scripts/local-release/*.test.mjs`
in a disposable checkout. Use `exerciseUpdate` with a new, empty, private
root, a copy of the previous package and the candidate. Run it again in
another new root with `failStartup: true`. Both runs check the task,
attachment, handoff and duplicate request. Use an external health probe
to record the outage and compare it to a restart of the previous package.
These drills never authorize a live upgrade.
