import fs from "node:fs";
import path from "node:path";
import type { CommandRunner } from "./install.js";

type ReleasePackageEntry = { dir: string; name: string };

export function resolveGitInstallWorkspacePackages(checkoutPath: string): ReleasePackageEntry[] {
  const manifestPath = path.join(checkoutPath, "scripts", "release-package-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as ReleasePackageEntry[];
  const packageByName = new Map(manifest.map((entry) => [entry.name, entry]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: ReleasePackageEntry[] = [];

  const visit = (packageName: string): void => {
    if (visited.has(packageName)) return;
    if (visiting.has(packageName)) throw new Error(`Circular workspace dependency while staging ${packageName}.`);
    const entry = packageByName.get(packageName);
    if (!entry) throw new Error(`Git install cannot stage workspace dependency ${packageName}; it is missing from scripts/release-package-manifest.json.`);
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(entry.dir) || entry.dir.split("/").some(part => part === ".." || part === ".")) {
      throw new Error(`Invalid release package directory for ${packageName}.`);
    }
    visiting.add(packageName);
    const packageJson = JSON.parse(fs.readFileSync(path.join(checkoutPath, entry.dir, "package.json"), "utf8")) as Record<string, unknown>;
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
      const dependencies = packageJson[section];
      if (!dependencies || typeof dependencies !== "object") continue;
      for (const dependencyName of Object.keys(dependencies)) {
        if (dependencyName.startsWith("@paperclipai/")) visit(dependencyName);
      }
    }
    visiting.delete(packageName);
    visited.add(packageName);
    ordered.push(entry);
  };

  visit("@paperclipai/server");
  return ordered;
}

function payloadEntrypoint(payloadPath: string): string {
  return path.join(payloadPath, "node_modules", "paperclipai", "dist", "index.js");
}

export async function smokePayload(payloadPath: string, expectedVersion: string, runCommand: CommandRunner): Promise<void> {
  const entrypoint = payloadEntrypoint(payloadPath);
  if (!fs.existsSync(entrypoint)) throw new Error(`Installed package is missing its CLI entrypoint: ${entrypoint}`);
  const result = await runCommand(process.execPath, [entrypoint, "--version"], { maxBuffer: 1024 * 1024 });
  const reportedVersion = result.stdout.trim().split(/\s+/)[0];
  if (reportedVersion !== expectedVersion) {
    throw new Error(`Installed CLI smoke check reported ${reportedVersion || "no version"}; expected ${expectedVersion}.`);
  }
}

export function gitArchiveUrl(repo: string, sha: string): string {
  return `https://codeload.github.com/${repo}/tar.gz/${sha}`;
}

type PackageMetadata = {
  version: string;
  files?: string[];
  bundleDependencies?: string[];
  bundledDependencies?: string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

function readPackage(directory: string): PackageMetadata {
  return JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
}

// Release builds unify the versions before staging. A Git install uses the source
// versions, so the server may need a different version of e.g. the plugin SDK.
function pinStagedWorkspaces(directory: string, versions: Map<string, string>): void {
  const manifest = readPackage(directory);
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const dependencies = manifest[field];
    if (!dependencies) continue;
    for (const [name, version] of versions) {
      if (Object.hasOwn(dependencies, name)) dependencies[name] = version;
    }
  }
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
}

/** Only builds the supplied fresh archive checkout. The caller owns install, smoke and activation. */
export async function buildGitWorkspace(
  stagingRoot: string,
  runCommand: CommandRunner,
  environment: NodeJS.ProcessEnv,
  sha: string,
  workspaceConcurrency?: number,
): Promise<{ version: string; tarballs: string[] }> {
  const checkout = path.join(stagingRoot, "source");
  // Some build scripts call bare pnpm even when only corepack is installed.
  const shim = path.join(stagingRoot, "pnpm-bin");
  fs.mkdirSync(shim, { mode: 0o700 });
  const env = {
    ...environment,
    PATH: [shim, environment.PATH].filter(Boolean).join(path.delimiter),
    GIT_CEILING_DIRECTORIES: stagingRoot,
  };
  const options = { cwd: checkout, maxBuffer: 32 * 1024 * 1024, env };
  await runCommand("corepack", ["enable", "pnpm", "--install-directory", shim], options);
  await runCommand("corepack", ["pnpm", "install", "--frozen-lockfile"], options);

  const build = { ...options, env: { ...env, PAPERCLIP_BUILD_COMMIT: sha, PAPERCLIP_README_ASSET_REF: sha } };
  await runCommand("bash", ["scripts/build-npm.sh", "--skip-checks", "--skip-typecheck"], build);
  const concurrency = workspaceConcurrency === undefined ? [] : [`--workspace-concurrency=${workspaceConcurrency}`];
  await runCommand("corepack", ["pnpm", "-r", ...concurrency, "--filter", "@paperclipai/server...", "--if-present", "run", "build"], build);
  const { version } = readPackage(path.join(checkout, "cli"));
  const packages = resolveGitInstallWorkspacePackages(checkout);
  const versions = new Map(packages.map(({ dir, name }) => [name, readPackage(path.join(checkout, dir)).version]));

  for (const [index, { dir, name }] of packages.entries()) {
    const packageDir = path.join(checkout, dir);
    const manifest = readPackage(packageDir);
    // Match release.sh. The bundled server is packed outside the workspace,
    // where its ordinary prepack script cannot run.
    if (manifest.files?.includes("skills") && ["server", "packages/adapters/claude-local", "packages/adapters/codex-local"].includes(dir)) {
      fs.cpSync(path.join(checkout, "skills"), path.join(packageDir, "skills"), { recursive: true });
    }
    if ((manifest.bundleDependencies ?? manifest.bundledDependencies ?? []).length > 0) {
      if (name === "@paperclipai/server" && manifest.files?.includes("ui-dist")) {
        await runCommand("corepack", ["pnpm", "--filter", name, "run", "prepare:ui-dist"], build);
      }
      const staged = path.join(stagingRoot, `workspace-package-${index}`);
      await runCommand(process.execPath, [path.join(checkout, "scripts", "prepare-bundled-package.mjs"), packageDir, staged], build);
      pinStagedWorkspaces(staged, versions);
      await runCommand("npm", ["pack", staged, "--ignore-scripts", "--pack-destination", stagingRoot], build);
    } else {
      await runCommand("corepack", ["pnpm", "--dir", dir, "pack", "--pack-destination", stagingRoot], {
        ...build, env: { ...build.env, PAPERCLIP_RELEASE_REUSE_UI_DIST: "1" },
      });
    }
  }
  await runCommand("npm", ["pack", "--pack-destination", stagingRoot], { ...build, cwd: path.join(checkout, "cli") });
  const expected = ["paperclipai", ...versions.keys()].map(name =>
    path.join(stagingRoot, `${name.replace(/^@/, "").replace("/", "-")}-${versions.get(name) ?? version}.tgz`));
  if (expected.some(file => !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile())) {
    throw new Error("Git install packaging did not produce every expected workspace tarball.");
  }
  return { version, tarballs: expected };
}
