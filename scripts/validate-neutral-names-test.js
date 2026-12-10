#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const SCRIPT = path.join(__dirname, 'validate-neutral-names.js');
const NAME = ['My', 'Sudo'].join('');
const OTHER = ['ANON', 'YOME'].join('');
const dirs = [];

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neutral-names-'));
  dirs.push(dir);
  spawnSync('git', ['init', '-q', dir]);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  spawnSync('git', ['-C', dir, 'add', '-A']);
  return dir;
}

function run(dir) {
  return spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
}

test('passes a repository with neutral names', () => {
  const result = run(repo({ 'a.md': 'Seen in a consuming project.\n', 'b.ts': "const pkg = 'com.example.app'\n" }));
  assert.equal(result.status, 0, result.stderr);
});

test('fails on a name in any letter case, in content', () => {
  const result = run(repo({ 'notes.md': `fixed in ${NAME.toLowerCase()}-core\n`, 'x.kt': `package com.${OTHER}.app\n` }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /notes\.md:1:/);
  assert.match(result.stderr, /x\.kt:1:/);
});

test('fails on a name in a tracked path', () => {
  const result = run(repo({ [`sdk/${NAME}/Reader.kt`]: 'class Reader\n' }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path: sdk\//);
});

test('ignores untracked files', () => {
  const dir = repo({ 'a.md': 'neutral\n' });
  fs.writeFileSync(path.join(dir, 'scratch.md'), `${NAME}\n`);
  assert.equal(run(dir).status, 0);
});

test('this script and its test do not name the projects themselves', () => {
  const pattern = new RegExp(require(SCRIPT).PATTERN, 'i');
  for (const file of [SCRIPT, __filename]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), pattern, file);
  }
});
