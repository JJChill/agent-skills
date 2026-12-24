#!/usr/bin/env node
/**
 * validate-neutral-names.js
 *
 * This public repository refers to the projects that use it generically
 * ("a consuming project"). This check fails when a tracked file's content or
 * path names a project the owner has asked to keep out of it, or holds
 * personal information: a private name, a home folder path, an email address,
 * or another repository of the owner.
 *
 * The project names are assembled from pieces so this file does not match
 * itself. Private names are listed by hash.
 *
 * Usage: node scripts/validate-neutral-names.js [repo-dir]
 * Exit codes: 0 = no match, 1 = one or more matches, 2 = git failed.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const NAMES = [['my', 'sudo'], ['anon', 'yome']].map((parts) => parts.join(''));
const PATTERN = NAMES.join('|');

// A path from someone's machine: the account name after /Users/ or /home/, in a
// Windows path, or in a Claude Code transcript folder (/-Users-<account>-…).
const HOME_PATHS = [
  /(?<![\w.}])[\\/]+(?:Users|home)[\\/]+([A-Za-z0-9][\w.-]*)/g,
  /(?<![\w-])-(?:Users|home)-([A-Za-z0-9]+)/g,
];
const PLACEHOLDER_ACCOUNTS = new Set(['me', 'you', 'u', 'user', 'developer', 'example', 'runner', 'node']);

// Reserved example domains (RFC 2606), git's SSH user and no-reply addresses name nobody.
// A `|` in front marks a Kotlin ABI signature (`|name@com.x.Type`), not an address.
const EMAIL = /(?<![\w.%+|-])[\w.%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g;
const IMPERSONAL_EMAIL = /^git@|^noreply@|@(?:.+\.)?example\.(?:com|org|net)$|\.(?:example|invalid|test)$|@users\.noreply\.github\.com$/i;

// Names of people and private projects, as hashes so that this file doesn't
// publish them. Short names can be guessed back, so this is discretion, not
// secrecy. To add one (lower case, hyphenated if it has two words):
//   node -p "require('./scripts/validate-neutral-names.js').hashName('the-name')"
const NAME_HASHES = new Set([
  '9821114eb9e8622a',
  '604ab5a104746b0c',
  '5d62b0cbc8f77622',
  '8be0b5445fca6eb1',
  'c82e7859b36d2b39',
  '8a3d849268fd4f3b',
  '34b1df95aadc37aa',
]);

// The owner's other repositories are private. These are this repository and its npm packages.
const OWNER_REPOSITORY = /\bjjchill\/([\w.-]+)/gi;
const PUBLIC_REPOSITORY = /^(?:agent-skills(?:\.git)?|probity-rules|not-installed-anywhere)\.?$/i;
// An issue reference (`<name>#<n>`) with no owner in front: only this repository's name, and the placeholder `repo`, are fine.
const BARE_ISSUE = /(?<![\w/.-])(?!(?:repo|agent-skills)#)[A-Za-z][\w-]*#\d+\b/;

function findMatches(root) {
  const grep = spawnSync('git', ['-C', root, 'grep', '-n', '-i', '-I', '-E', PATTERN], { encoding: 'utf8' });
  if (grep.status !== 0 && grep.status !== 1) {
    return { error: grep.stderr || `git grep exited ${grep.status}` };
  }
  const contents = grep.stdout.split('\n').filter(Boolean);

  const files = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' });
  if (files.status !== 0) return { error: files.stderr || `git ls-files exited ${files.status}` };
  const re = new RegExp(PATTERN, 'i');
  const tracked = files.stdout.split('\0').filter(Boolean);
  const paths = tracked.filter((file) => re.test(file));

  return { contents, paths, personal: findPersonal(root, tracked) };
}

/** Each personal detail in the tracked files, as `file:line: kind`. The text itself is left out, so a CI log doesn't repeat it. */
function findPersonal(root, tracked) {
  const found = [];
  for (const [index, file] of tracked.entries()) {
    for (const kind of personalKinds(file)) found.push(`path of tracked file ${index + 1}: ${kind} (git ls-files | sed -n ${index + 1}p)`);
    const full = path.join(root, file);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || !(stat.isFile() || stat.isSymbolicLink())) continue;
    // Git stores a symlink's target as its content, so the target is public too.
    const text = stat.isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full, 'utf8');
    if (text.includes('\0')) continue;
    text.split('\n').forEach((line, index) => {
      for (const kind of personalKinds(line)) found.push(`${file}:${index + 1}: ${kind}`);
    });
  }
  return found;
}

function hashName(name) {
  return createHash('sha256').update(name).digest('hex').slice(0, 16);
}

/** The lower-case words of a line, with camelCase split, each also without a trailing number, and each neighbouring pair as `a-b` and `ab`. */
function wordsOf(line) {
  const words = new Set();
  const spaced = line.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
  for (const [compound] of spaced.matchAll(/[a-z0-9]+(?:[-_ ][a-z0-9]+)*/g)) {
    const parts = compound.split(/[-_ ]/);
    parts.forEach((part, index) => {
      words.add(part).add(part.replace(/\d+$/, ''));
      if (index > 0) words.add(`${parts[index - 1]}-${part}`).add(`${parts[index - 1]}${part}`);
    });
  }
  return words;
}

function personalKinds(line, nameHashes = NAME_HASHES) {
  const kinds = [];
  if ([...wordsOf(line)].some((word) => nameHashes.has(hashName(word)))) kinds.push('private name');
  for (const [, account] of HOME_PATHS.flatMap((pattern) => [...line.matchAll(pattern)])) {
    if (!PLACEHOLDER_ACCOUNTS.has(account.toLowerCase())) kinds.push('home folder path');
  }
  for (const [address] of line.matchAll(EMAIL)) {
    if (!IMPERSONAL_EMAIL.test(address)) kinds.push('email address');
  }
  for (const [, repository] of line.matchAll(OWNER_REPOSITORY)) {
    if (!PUBLIC_REPOSITORY.test(repository)) kinds.push('another repository of the owner');
  }
  if (BARE_ISSUE.test(line)) kinds.push('issue of an unnamed repository');
  return kinds;
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const result = findMatches(root);
  if (result.error) {
    console.error(`validate-neutral-names: ${result.error}`);
    process.exit(2);
  }
  const { contents, paths, personal } = result;
  if (contents.length || paths.length) {
    console.error('Tracked files name a project this repository refers to generically.');
    console.error('Use "a consuming project" in prose and a neutral name (such as com.example.app) in fixtures.');
    for (const line of contents) console.error(`  ${line.slice(0, 200)}`);
    for (const file of paths) console.error(`  path: ${file}`);
  }
  if (personal.length) {
    console.error('Tracked files hold personal information, which this public repository keeps out.');
    console.error('Use a placeholder: /Users/me/…, ~/…, "the owner", a@example.com, "a consuming project".');
    for (const place of personal) console.error(`  ${place}`);
  }
  if (contents.length || paths.length || personal.length) process.exit(1);
  console.log('No project names or personal information found in tracked files — PASSED');
}

module.exports = { findMatches, hashName, personalKinds, PATTERN };
