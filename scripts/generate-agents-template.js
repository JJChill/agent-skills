#!/usr/bin/env node
/**
 * Builds the AGENTS.md template that Probity projects copy, from the
 * `## Always-On Rules` section of each skill listed in lib/skill-lint.js
 * (alwaysOnSkills), set into scripts/agents-template/frame.md.
 *
 *   node scripts/generate-agents-template.js [--out <path>]   write the template
 *   node scripts/generate-agents-template.js --check [--out <path>]
 *
 * The default output is hooks/probity/AGENTS.template.md. The block between
 * the agent-skills markers is loaded into every session of a project that
 * uses the template, so it has a budget: at most 60 lines and 900 words.
 * Either mode fails when the block is over budget or a skill's section is
 * missing or malformed; --check also fails when the file on disk differs from
 * what a run would write.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { parseAlwaysOnRules, alwaysOnSkills } = require('./lib/skill-lint');

const ROOT = path.resolve(__dirname, '..');
const FRAME = path.join(ROOT, 'scripts', 'agents-template', 'frame.md');
const DEFAULT_OUT = path.join(ROOT, 'hooks', 'probity', 'AGENTS.template.md');
const PLACEHOLDER = '{{always-on-rules}}';
const BEGIN = '<!-- agent-skills:begin -->';
const END = '<!-- agent-skills:end -->';
const MAX_LINES = 60;
const MAX_WORDS = 900;
const REGENERATE = 'run node scripts/generate-agents-template.js';

function toPosix(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function once(text, needle) {
  const at = text.indexOf(needle);
  return at !== -1 && text.indexOf(needle, at + needle.length) === -1 ? at : -1;
}

// Returns { text, lines, words, errors }. text is null when it can't be built.
function build(skills = alwaysOnSkills()) {
  const errors = [];
  const frame = fs.readFileSync(FRAME, 'utf8').replace(/\r\n/g, '\n');
  const [begin, slot, end] = [BEGIN, PLACEHOLDER, END].map((needle) => once(frame, needle));
  if (begin === -1 || slot === -1 || end === -1 || !(begin < slot && slot < end)) {
    errors.push(`${toPosix(FRAME)} must hold ${BEGIN}, ${PLACEHOLDER} and ${END} once each, in that order`);
    return { text: null, lines: 0, words: 0, errors };
  }

  const sections = [];
  for (const skill of skills) {
    const file = path.join(ROOT, 'skills', skill, 'SKILL.md');
    if (!fs.existsSync(file)) {
      errors.push(`skills/${skill}/SKILL.md is missing`);
      continue;
    }
    const rules = parseAlwaysOnRules(fs.readFileSync(file, 'utf8'));
    if (!rules.found) {
      errors.push(`skills/${skill}/SKILL.md has no ## Always-On Rules section`);
      continue;
    }
    errors.push(...rules.errors.map((error) => `skills/${skill}/SKILL.md: ${error}`));
    sections.push(`### ${skill}\n\n${rules.bullets.map((bullet) => `- ${bullet}`).join('\n')}`);
  }

  // split/join, not replace: a replacement string would expand $$, $& and $'
  // in a bullet, and $' would paste the end marker into the block.
  const text = frame.split(PLACEHOLDER).join(sections.join('\n\n'));
  if (once(text, BEGIN) === -1 || once(text, END) === -1) {
    errors.push(`the generated template must hold ${BEGIN} and ${END} exactly once each; a skill's rules added another`);
    return { text: null, lines: 0, words: 0, errors };
  }
  const block = text.slice(text.indexOf(BEGIN), text.indexOf(END) + END.length);
  const lines = block.split('\n').length;
  const words = block.replace(/<!--[\s\S]*?-->/g, ' ').split(/\s+/).filter(Boolean).length;
  if (lines > MAX_LINES) errors.push(`the agent-skills block is ${lines} lines; the budget is ${MAX_LINES}`);
  if (words > MAX_WORDS) errors.push(`the agent-skills block is ${words} words; the budget is ${MAX_WORDS}`);
  return { text, lines, words, errors };
}

function main(args = process.argv.slice(2)) {
  let check = false;
  let out = DEFAULT_OUT;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') check = true;
    else if (args[i] === '--out' && args[i + 1] && !args[i + 1].startsWith('--')) out = path.resolve(args[++i]);
    else {
      console.error(args[i] === '--out' ? '--out needs a path' : `Unknown argument: ${args[i]}`);
      return 1;
    }
  }

  const { text, lines, words, errors } = build();
  if (errors.length) {
    for (const error of errors) console.error(`  ✗  ${error}`);
    return 1;
  }
  const summary = `${lines} lines and ${words} words in the agent-skills block (budget ${MAX_LINES} lines, ${MAX_WORDS} words)`;

  if (check) {
    if (!fs.existsSync(out)) {
      console.error(`  ✗  ${toPosix(out)} is missing; ${REGENERATE}`);
      return 1;
    }
    if (fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n') !== text) {
      console.error(`  ✗  ${toPosix(out)} differs from what the generator writes (edited by hand, or a skill's Always-On Rules changed); ${REGENERATE}`);
      return 1;
    }
    console.log(`AGENTS template is current: ${summary}.`);
    return 0;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  console.log(`Wrote ${toPosix(out)}: ${summary}.`);
  return 0;
}

process.exitCode = main();
