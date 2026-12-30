import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export class PathEscapeError extends Error {
  constructor(p: string) {
    super(`path is outside the project root: ${p}`);
    this.name = "PathEscapeError";
  }
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveWithin(realRoot: string, abs: string, orig: string, depth: number): Promise<string> {
  if (depth > 20) throw new PathEscapeError(orig);
  if (!isInside(realRoot, abs)) throw new PathEscapeError(orig);

  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      existing = await realpath(existing);
      break;
    } catch {
      // Catch dangling symlinks whose targets don't exist yet (realpath fails with ENOENT,
      // but writing through them would still create a file outside the project root).
      try {
        const st = await lstat(existing);
        if (st.isSymbolicLink()) {
          const target = await readlink(existing);
          const next = path.resolve(path.dirname(existing), target);
          const resolvedLink = await resolveWithin(realRoot, next, orig, depth + 1);
          const combined = path.join(resolvedLink, ...rest);
          if (!isInside(realRoot, combined)) throw new PathEscapeError(orig);
          return combined;
        }
      } catch (e) {
        if (e instanceof PathEscapeError) throw e;
      }
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const resolved = path.join(existing, ...rest);
  if (!isInside(realRoot, resolved)) throw new PathEscapeError(orig);
  return resolved;
}

/**
 * Resolve `p` against `root` and refuse anything outside `root`.
 * Symlinks (including dangling symlinks) are followed and validated against `root`,
 * while paths that don't exist yet (for `write`) still resolve.
 */
export async function safeResolve(root: string, p: string): Promise<string> {
  const realRoot = await realpath(root);
  const abs = path.resolve(realRoot, p);
  return resolveWithin(realRoot, abs, p, 0);
}
