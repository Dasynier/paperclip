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
evidence. It can restore the recorded previous package when safe. A
`manual` result blocks new releases. Preserve both packages, pause changes
and inspect the journal and backups. Never toggle versions repeatedly or
restore a live database automatically.

Run the failure and recovery tests only in a disposable sandbox with
workspace dependencies installed. The launchd tests use a simulated service
manager.

```sh
node --test --test-concurrency=1 scripts/local-release/{activate,backup,launchd}.test.mjs
```
