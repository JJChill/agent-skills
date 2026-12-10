#!/usr/bin/env node

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { afterEach, test } = require('node:test');
const { alwaysOnSkills } = require('./lib/skill-lint');

const SKILLS = alwaysOnSkills();
const OUT = 'hooks/probity/AGENTS.template.md';
const FRAME = [
  '# AGENTS.md',
  '',
  '## Project',
  '',
  '<!-- agent-skills:begin -->',
  '## Rules',
  '',
  '{{always-on-rules}}',
  '<!-- agent-skills:end -->',
  '',
].join('\n');
const sandboxes = [];

function writeFile(root, relativePath, content) {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function skill(bullets) {
  return `---\nname: x\n---\n\n# X\n\n## Overview\n\nText.\n\n## Always-On Rules\n\n${bullets.map((b) => `- ${b}`).join('\n')}\n\n## When to Use\n\n- Now\n`;
}

// A sandbox repo with the generator, the linter it reads the section with,
// a frame, and every listed skill holding `bullets`.
function makeSandbox({ frame = FRAME, bullets = ['Do the thing.'] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-skills-agents-template-test-'));
  sandboxes.push(root);
  writeFile(root, 'scripts/generate-agents-template.js', fs.readFileSync(path.join(__dirname, 'generate-agents-template.js')));
  writeFile(root, 'scripts/lib/skill-lint.js', fs.readFileSync(path.join(__dirname, 'lib', 'skill-lint.js')));
  writeFile(root, 'scripts/agents-template/frame.md', frame);
  for (const name of SKILLS) writeFile(root, `skills/${name}/SKILL.md`, skill(bullets));
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'generate-agents-template.js'), ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function read(root, relativePath = OUT) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

afterEach(() => {
  for (const root of sandboxes.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test('writes each listed skill\'s rules between the markers, in the listed order', () => {
  const root = makeSandbox();
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const text = read(root);
  const at = SKILLS.map((name) => text.indexOf(`### ${name}\n\n- Do the thing.`));
  assert.ok(at.every((i) => i > text.indexOf('<!-- agent-skills:begin -->') && i < text.indexOf('<!-- agent-skills:end -->')), text);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(!text.includes('{{always-on-rules}}'));
  assert.match(result.stdout, /lines and \d+ words in the agent-skills block/);
});

test('--check passes when the template is current', () => {
  const root = makeSandbox();
  run(root);
  const result = run(root, '--check');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /AGENTS template is current/);
});

test('--check fails on a hand-edited template', () => {
  const root = makeSandbox();
  run(root);
  writeFile(root, OUT, read(root).replace('Do the thing.', 'Do another thing.'));
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AGENTS\.template\.md differs from what the generator writes \(edited by hand/);
});

test('--check fails when the template is missing', () => {
  const root = makeSandbox();
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /AGENTS\.template\.md is missing; run node scripts\/generate-agents-template\.js/);
});

test('fails when the block is over 60 lines, and writes nothing', () => {
  const extra = Array.from({ length: 60 }, (_, i) => `Line ${i}.`).join('\n');
  const root = makeSandbox({ frame: FRAME.replace('## Rules\n', `## Rules\n${extra}\n`) });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the agent-skills block is \d+ lines; the budget is 60/);
  assert.ok(!fs.existsSync(path.join(root, OUT)));
});

test('fails when the block is over 900 words', () => {
  const long = Array.from({ length: 200 }, () => 'word').join(' ');
  const root = makeSandbox({ bullets: [long, long, long, long, long] });
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /the agent-skills block is \d+ words; the budget is 900/);
});

test('fails when a listed skill has no Always-On Rules section', () => {
  const root = makeSandbox();
  writeFile(root, `skills/${SKILLS[0]}/SKILL.md`, '# X\n\n## Overview\n\nText.\n');
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`skills/${SKILLS[0]}/SKILL\\.md has no ## Always-On Rules section`));
});

test('fails when a section has more than 8 bullets', () => {
  const root = makeSandbox({ bullets: Array.from({ length: 9 }, (_, i) => `Rule ${i}.`) });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /has 9 bullets; the limit is 8/);
});

test('fails when the frame lacks the placeholder', () => {
  const root = makeSandbox({ frame: FRAME.replace('{{always-on-rules}}\n', '') });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /frame\.md must hold <!-- agent-skills:begin -->, \{\{always-on-rules\}\} and <!-- agent-skills:end --> once each/);
});

test('--out writes to the given path and --check reads it there', () => {
  const root = makeSandbox();
  assert.equal(run(root, '--out', 'elsewhere/AGENTS.md').status, 0);
  assert.ok(read(root, 'elsewhere/AGENTS.md').includes('- Do the thing.'));
  assert.ok(!fs.existsSync(path.join(root, OUT)));
  assert.equal(run(root, '--check', '--out', 'elsewhere/AGENTS.md').status, 0);
  assert.equal(run(root, '--bogus').status, 1);
});

test('copies $ sequences in a bullet literally, without pasting frame text', () => {
  const root = makeSandbox({ bullets: ["Quote with $'\\n', read $$ and $& as text, and keep $` too."] });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  const text = read(root);
  assert.ok(text.includes("- Quote with $'\\n', read $$ and $& as text, and keep $` too."), text);
  assert.equal(text.split('<!-- agent-skills:end -->').length, 2);
  assert.equal(text.split('<!-- agent-skills:begin -->').length, 2);
});

test('fails when a section heading appears twice', () => {
  const root = makeSandbox();
  writeFile(root, `skills/${SKILLS[0]}/SKILL.md`, skill(['One.']).replace('## When to Use', '## Always-On Rules\n\n- Two.\n\n## When to Use'));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /## Always-On Rules appears 2 times; keep one section/);
});

test('fails when a section has no bullets', () => {
  const root = makeSandbox({ bullets: [] });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /## Always-On Rules has no bullets/);
});

test('fails when a bullet holds an @ import or an HTML comment', () => {
  const root = makeSandbox({ bullets: ['Read @.env first.', 'Hidden <!-- note --> text.'] });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /bullet holds an @ import/);
  assert.match(result.stderr, /bullet holds an HTML comment or marker/);
});

test('fails when the frame has its markers out of order', () => {
  const swapped = FRAME.replace('<!-- agent-skills:begin -->', '@@B@@').replace('<!-- agent-skills:end -->', '<!-- agent-skills:begin -->').replace('@@B@@', '<!-- agent-skills:end -->');
  const result = run(makeSandbox({ frame: swapped }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /once each, in that order/);
});

test('fails when a listed skill has no SKILL.md', () => {
  const root = makeSandbox();
  fs.rmSync(path.join(root, 'skills', SKILLS[0]), { recursive: true });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`skills/${SKILLS[0]}/SKILL\\.md is missing`));
});

test('--out does not take another flag as its path', () => {
  const root = makeSandbox();
  const result = run(root, '--out', '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--out needs a path/);
});

test('the template in this repository is current', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'generate-agents-template.js'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
