import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * Where a write to `path` really lands (issue #221). A symlink at an
 * excluded path (`**\/build/**`, `spikes/**`) can point at an in-scope
 * file, and a write through it changes that file, so scope is judged on
 * the landing, not on the path as written.
 *
 * An existing path resolves with `realpathSync`. A symlink, dangling or
 * not, resolves to its target, read from the directory that holds it,
 * through any chain. A path that doesn't exist yet resolves its parent
 * the same way and keeps its own name. A loop, or a path that can't be
 * read, gives the path as far as it resolved.
 */
export function landingPath(path: string, depth = 0): string {
  const absolute = resolve(path)
  if (depth > 40) return absolute
  let isLink: boolean
  try {
    isLink = lstatSync(absolute).isSymbolicLink()
  } catch {
    const parent = dirname(absolute)
    return parent === absolute ? absolute : join(landingPath(parent, depth + 1), basename(absolute))
  }
  if (!isLink) {
    try {
      return realpathSync(absolute)
    } catch {
      return absolute
    }
  }
  const parent = dirname(absolute)
  const realParent = parent === absolute ? parent : landingPath(parent, depth + 1)
  try {
    return landingPath(resolve(realParent, readlinkSync(absolute)), depth + 1)
  } catch {
    return join(realParent, basename(absolute))
  }
}

/** `child` relative to `parent` when it lies inside it, else undefined. */
function inside(parent: string, child: string): string | undefined {
  const rel = relative(parent, child)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : undefined
}

/**
 * `path` (absolute) where it lands, spelled under `root` as given (so
 * globs anchored at `root` still match), when it lands inside `root`.
 * A landing outside `root` keeps `path` unchanged: the link is judged as
 * written, as before #221.
 */
export function landedWithin(root: string, path: string): string {
  const rel = inside(landingPath(root), landingPath(path))
  if (rel === undefined) return path
  const landed = join(resolve(root), rel)
  // The same file spelled the same way: keep the caller's own string.
  return landed === resolve(path) ? path : landed
}
