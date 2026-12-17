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
