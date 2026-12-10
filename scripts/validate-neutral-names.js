#!/usr/bin/env node
/**
 * validate-neutral-names.js
 *
 * This public repository refers to the projects that use it generically
 * ("a consuming project"). This check fails when a tracked file's content or
 * path names a project the owner has asked to keep out of it.
 *
 * The names are assembled from pieces so this file does not match itself.
 *
 * Usage: node scripts/validate-neutral-names.js [repo-dir]
 * Exit codes: 0 = no match, 1 = one or more matches, 2 = git failed.
 */

'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const NAMES = [['my', 'sudo'], ['anon', 'yome']].map((parts) => parts.join(''));
const PATTERN = NAMES.join('|');

function findMatches(root) {
  const grep = spawnSync('git', ['-C', root, 'grep', '-n', '-i', '-I', '-E', PATTERN], { encoding: 'utf8' });
  if (grep.status !== 0 && grep.status !== 1) {
    return { error: grep.stderr || `git grep exited ${grep.status}` };
  }
  const contents = grep.stdout.split('\n').filter(Boolean);

  const files = spawnSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' });
  if (files.status !== 0) return { error: files.stderr || `git ls-files exited ${files.status}` };
  const re = new RegExp(PATTERN, 'i');
  const paths = files.stdout.split('\n').filter((file) => re.test(file));

  return { contents, paths };
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const result = findMatches(root);
  if (result.error) {
    console.error(`validate-neutral-names: ${result.error}`);
    process.exit(2);
  }
  const { contents, paths } = result;
  if (contents.length || paths.length) {
    console.error('Tracked files name a project this repository refers to generically.');
    console.error('Use "a consuming project" in prose and a neutral name (such as com.example.app) in fixtures.');
    for (const line of contents) console.error(`  ${line.slice(0, 200)}`);
    for (const file of paths) console.error(`  path: ${file}`);
    process.exit(1);
  }
  console.log('No project names found in tracked files — PASSED');
}

module.exports = { findMatches, PATTERN };
