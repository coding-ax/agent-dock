import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export function isInsideRoot(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export function resolveDeployTarget(platform, rootDir, stagingDir) {
  // pnpm resolves a relative deploy target against cwd (repoRoot). On Windows,
  // passing an absolute path across drives (e.g. C:\Temp when the repo is on
  // D:\) can be mangled by pnpm deploy, so use a path relative to repoRoot.
  return platform === 'win32' ? relative(rootDir, stagingDir) : stagingDir;
}

/**
 * pnpm deploy leaves a few workspace symlinks behind (for example
 * `node_modules/.pnpm/node_modules/@agent-dock/cli` pointing back at the
 * monorepo). They may resolve fine next to the workspace but break once the
 * runtime is copied into the app, and electron-builder's deep code signature
 * aborts on a dangling link. The runtime must be self-contained, so remove
 * every link whose target is missing or outside the deployed directory.
 */
export function pruneExternalSymlinks(dir) {
  const root = realpathSync(dir);
  let removed = 0;
  const walk = current => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        let target = null;
        try {
          target = realpathSync(path);
        } catch {
          // dangling link: target does not exist
        }
        if (target == null || !isInsideRoot(root, target)) {
          rmSync(path, { force: true });
          removed += 1;
          console.log(`[desktop-runtime] pruned external symlink ${path} -> ${target ?? '(missing)'}`);
        }
      } else if (entry.isDirectory()) {
        walk(path);
      }
    }
  };
  walk(dir);
  return removed;
}
