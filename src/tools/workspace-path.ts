import * as fs from "node:fs";
import * as path from "node:path";
import treeKill from "tree-kill";

export class WorkspacePathError extends Error {
  readonly code = "WORKSPACE_PATH_ESCAPE";

  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  if (candidate === realRoot) {
    return true;
  }
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Resolves `targetPath` relative to `workspaceRoot` and guarantees via
 * `fs.realpathSync` that neither `..` traversal nor symlinks (including
 * dangling symlinks) can escape `workspaceRoot`.
 */
export function resolveWorkspacePath(workspaceRoot: string, targetPath = "."): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.resolve(realRoot, targetPath);

  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    stat = null;
  }

  if (stat !== null) {
    if (stat.isSymbolicLink()) {
      // If the symlink target exists, realpathSync resolves the entire chain.
      // If it is a dangling symlink, resolve its link target against its parent's realpath.
      try {
        const realTarget = fs.realpathSync(candidate);
        if (!isWithinRoot(realRoot, realTarget)) {
          throw new WorkspacePathError(
            `Path "${targetPath}" escapes workspace root via symlink.`,
          );
        }
        return realTarget;
      } catch (err) {
        if (err instanceof WorkspacePathError) throw err;
        const parentReal = fs.realpathSync(path.dirname(candidate));
        const linkTarget = fs.readlinkSync(candidate);
        const resolvedLink = path.resolve(parentReal, linkTarget);
        if (!isWithinRoot(realRoot, resolvedLink)) {
          throw new WorkspacePathError(
            `Dangling symlink "${targetPath}" points outside workspace root.`,
          );
        }
        return resolvedLink;
      }
    }

    const realCandidate = fs.realpathSync(candidate);
    if (!isWithinRoot(realRoot, realCandidate)) {
      throw new WorkspacePathError(`Path "${targetPath}" escapes workspace root.`);
    }
    return realCandidate;
  }

  // Target does not exist yet: walk up to the nearest existing ancestor,
  // resolve its realpath, and re-join the remaining segments.
  const trailingSegments: string[] = [];
  let cursor = candidate;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      const finalPath = path.resolve(realAncestor, ...trailingSegments.reverse());
      if (!isWithinRoot(realRoot, finalPath)) {
        throw new WorkspacePathError(`Path "${targetPath}" escapes workspace root.`);
      }
      return finalPath;
    } catch (err) {
      if (err instanceof WorkspacePathError) throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new WorkspacePathError(`Path "${targetPath}" escapes workspace root.`);
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
  return new Promise((resolve) => {
    treeKill(pid, signal, () => {
      resolve();
    });
  });
}
