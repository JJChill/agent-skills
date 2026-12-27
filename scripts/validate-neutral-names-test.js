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

test('fails on a home folder path that names a real account', () => {
  const account = ['/Users', 'dana', 'src'].join('/');
  const result = run(repo({ 'a.md': `ok: /Users/me/src and /home/user/src\nran in ${account}\n` }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a\.md:2: home folder path/);
  assert.doesNotMatch(result.stderr, /a\.md:1:/);
});

test('finds a real account in a Windows path and in a Claude Code transcript folder name', () => {
  const { personalKinds } = require(SCRIPT);
  const forms = [['C:', 'Users', 'dana', 'src'].join('\\'), ['C:', 'Users', 'dana', 'src'].join('\\\\'), ['~/.claude/projects/', 'Users', 'dana', 'src'].join('-')];
  for (const line of forms) assert.deepEqual(personalKinds(line), ['home folder path'], line);
  for (const line of ['C:\\Users\\me\\src', '~/.claude/projects/-home-user/x', '/home/node/app', "router.get('/users/search')"]) {
    assert.deepEqual(personalKinds(line), [], line);
  }
});

test('fails on an email address outside the reserved example domains', () => {
  const address = ['dana', 'mail.com'].join('@');
  const allowed = 'a@example.com b@x.example.org c@probity.invalid git@github.com noreply@anthropic.com 1+dana@users.noreply.github.com';
  const result = run(repo({ 'a.md': `${allowed}\nwrite to ${address}\n` }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a\.md:2: email address/);
  assert.doesNotMatch(result.stderr, /a\.md:1:/);
});

test('passes a Kotlin ABI signature, which only looks like an email address', () => {
  const result = run(repo({ 'a.ts': '// com.x.domain/canApprove|canApprove@com.x.domain.Viewer(){}[0]\n' }));
  assert.equal(result.status, 0, result.stderr);
});

test('fails on another repository of the owner of this one', () => {
  const other = ['JJChill', 'some-app'].join('/');
  const result = run(repo({ 'a.md': `JJChill/agent-skills, @jjchill/probity-rules\nseen in ${other}#12\n` }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /a\.md:2: another repository of the owner/);
  assert.doesNotMatch(result.stderr, /a\.md:1:/);
});

test('finds a name listed only by its hash, alone or inside a longer word', () => {
  const { personalKinds, hashName } = require(SCRIPT);
  const names = new Set([hashName('dana'), hashName('side-project')]);
  for (const line of ["on Dana's machine", 'danaMac', 'DANA_HOME', 'the side-project repo', 'side-project-8b']) {
    assert.deepEqual(personalKinds(line, names), ['private name'], line);
  }
  assert.deepEqual(personalKinds('Dana and dana', names), ['private name'], 'one report per line');
  assert.deepEqual(personalKinds('a bandana for a project on the side', names), []);
});

test('finds a hashed name written with an inner capital, a space, or a number after it', () => {
  const { personalKinds, hashName } = require(SCRIPT);
  const names = new Set([hashName('dana'), hashName('workbench'), hashName('side-project')]);
  for (const line of ['WorkBench', 'the side project repo', 'SideProject', 'dana2']) {
    assert.deepEqual(personalKinds(line, names), ['private name'], line);
  }
});

test('fails on personal information in a tracked path', () => {
  const folder = ['dana', 'mail.com'].join('@');
  const result = run(repo({ [`notes/${folder}/a.md`]: 'neutral\n' }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /path of tracked file 1: email address/);
});

test('fails on an owner repository whose name only starts like a public one, and on a bare cross-repository reference', () => {
  const { personalKinds } = require(SCRIPT);
  const longer = ['JJChill', 'agent-skills-private'].join('/');
  assert.deepEqual(personalKinds(`see ${longer}.`), ['another repository of the owner']);
  assert.deepEqual(personalKinds(['fixed in side-app', '33'].join('#')), ['issue of an unnamed repository']);
  for (const line of ['See JJChill/agent-skills.', 'git@github.com:JJChill/agent-skills.git', 'group/sub/repo#4', 'repo#4', '#33', 'agent-skills#33']) {
    assert.deepEqual(personalKinds(line), [], line);
  }
});

test('reads a file with a non-ASCII name, and the target of a symlink', () => {
  const target = ['/Users', 'dana', 'z'].join('/');
  const dir = repo({ 'café.md': `${target}\n` });
  fs.symlinkSync(target, path.join(dir, 'link'));
  spawnSync('git', ['-C', dir, 'add', '-A']);
  const result = run(dir);
  assert.match(result.stderr, /café\.md:1: home folder path/);
  assert.match(result.stderr, /link:1: home folder path/);
});

test('this script and its test do not name the projects themselves', () => {
  const pattern = new RegExp(require(SCRIPT).PATTERN, 'i');
  for (const file of [SCRIPT, __filename]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), pattern, file);
  }
});
