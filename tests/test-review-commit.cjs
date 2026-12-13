'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {reviewCommit, parseEvents, codexHost} = require('../commands/review-commit.cjs');

const thread = crypto.randomUUID();
const decision = {base: 'aaa', subject: 'bbb', verdict: 'pass', summary: 'Reviewed the full change.', findings: []};
const events = [
  {type: 'thread.started', thread_id: thread}, {type: 'turn.started'},
  {type: 'item.completed', item: {type: 'agent_message', text: JSON.stringify(decision)}},
  {type: 'turn.completed'}
];
const stream = list => list.map(value => JSON.stringify(value)).join('\n');

test('uses host thread identity and final structured decision only after successful completion', () => {
  assert.deepEqual(parseEvents(stream(events)), {id: thread, decision});
  for (const invalid of [events.slice(0, -1), events.slice(1), [...events, {type: 'error'}],
    [events[0], events[0], ...events.slice(1)], [events[0], events[1], {type: 'turn.failed'}],
    [events[0], events[1], {type: 'item.completed', item: {type: 'agent_message', text: 'not JSON'}}, events[3]]]) {
    assert.throws(() => parseEvents(stream(invalid)));
  }
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-review-fixture-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
  git('init', '-q');
  git('config', 'user.email', 'review@fixture.invalid');
  git('config', 'user.name', 'Fixture');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  function commit(value) {
    fs.writeFileSync(path.join(root, 'code.js'), value);
    git('add', 'code.js');
    git('commit', '-qm', 'candidate');
    return git('rev-parse', 'HEAD');
  }
  const base = commit('export const count = 1;\n');
  const head = commit('export const count = 2;\n');
  const workers = [{id: 'fixture-builder', model: 'model', effort: 'medium'}];
  fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify(workers));
  fs.writeFileSync(path.join(root, 'criteria.txt'), 'The count must be two.');
  const options = {root, workers: 'workers.json', criteria: 'criteria.txt', base, head, model: 'model',
    effort: 'high', receipt: '.hephaera/.cache/tasks/example/reviews/round1.json'};
  const host = {
    catalog: () => ({models: [{slug: 'model', supported_reasoning_levels: [{effort: 'high'}]}]}),
    review: () => ({id: thread, decision: {...decision, base, patchBase: base, subject: head}})
  };
  return {root, options, host, commit, git, review: () => reviewCommit(options, () => host)};
}

test('catalog discovery and inference retain the configured provider and disable host integrations', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-provider-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const requests = [];
  const host = codexHost(directory, 'private-host', {exe: 'codex', args: []}, (exe, args, options) => {
    assert.equal(options.cwd, directory);
    assert.ok(args.includes('model_provider="private-host"'));
    assert.ok(!args.includes('--ignore-user-config'));
    for (const disabled of ['plugins={}', 'notify=[]', 'hooks', 'apps', 'shell_tool']) assert.ok(args.includes(disabled));
    if (args.includes('mcp')) {
      return JSON.stringify([{name: 'fixture_tool', enabled: !args.includes('mcp_servers.fixture_tool.enabled=false')}]);
    }
    assert.ok(args.includes('mcp_servers.fixture_tool.enabled=false'));
    requests.push(options.input);
    return args.includes('debug') ? '{"models":[]}' : stream(events);
  });
  host.catalog();
  host.review({model: 'model', effort: 'high'}, 'private fixture');
  assert.deepEqual(requests, [undefined, 'private fixture']);
});

test('a diverged destination binds its exact tip and the source-side changes since the common ancestor', t => {
  const f = fixture(t);
  const {base: common, head} = f.options;
  f.git('checkout', '-q', '--detach', common);
  const target = f.commit('export const unrelated = true;\n');
  f.git('checkout', '-q', '--detach', head);
  f.options.base = target;
  f.host.review = (profile, prompt) => {
    const packet = JSON.parse(prompt.split('\n').at(-1));
    assert.equal(packet.base, target);
    assert.equal(packet.patchBase, common);
    assert.ok(packet.patch.includes('const count = 2'));
    assert.ok(!packet.patch.includes('const unrelated'));
    return {id: thread, decision: {...decision, base: target, patchBase: common, subject: head}};
  };
  const receipt = f.review();
  assert.equal(receipt.base, target);
  assert.equal(receipt.patchBase, common);
});

test('includes committed gitlinks even if local Git preferences ignore submodules', t => {
  const f = fixture(t);
  f.git('config', 'diff.ignoreSubmodules', 'all');
  f.git('update-index', '--add', '--cacheinfo', '160000,' + f.options.head + ',dependency');
  f.options.head = f.commit('export const count = 3;\n');
  f.host.review = (profile, prompt) => {
    const packet = JSON.parse(prompt.split('\n').at(-1));
    assert.match(packet.patch, /Subproject commit [a-f0-9]+/);
    return {id: thread, decision: {...decision, base: packet.base, patchBase: packet.patchBase, subject: packet.subject}};
  };
  assert.equal(f.review().subject, f.options.head);
});

test('requires the project root even when Git discovers a repository from a nested directory', t => {
  const f = fixture(t);
  f.options.root = path.join(f.root, 'nested');
  fs.mkdirSync(f.options.root);
  assert.throws(f.review, /must identify the Git project root/);
});

test('reviews a Windows project addressed by its short directory name', {skip: process.platform !== 'win32'}, t => {
  const f = fixture(t);
  const alias = execFileSync('cmd.exe', ['/d', '/c', 'for %I in (.) do @echo %~fsI'], {
    cwd: f.root, encoding: 'utf8', windowsHide: true
  }).trim();
  if (path.relative(alias, f.root) === '') return t.skip('8.3 aliases are disabled on this fixture volume');
  f.options.root = alias;
  assert.equal(f.review().verdict, 'pass');
});

test('reviews committed bytes despite dirty worktree and records an immutable pass or revision decision', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'code.js'), 'SECRET UNCOMMITTED NOTE');
  const pass = f.host.review();
  f.host.review = (profile, prompt) => {
    assert.equal(profile.mode, 'higher-effort');
    assert.ok(prompt.includes('const count = 2'));
    assert.ok(!prompt.includes('SECRET UNCOMMITTED NOTE'));
    return pass;
  };
  const current = f.review();
  assert.equal(current.verdict, 'pass');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, f.options.receipt))), {
    ...pass.decision, schemaVersion: 'hephaera-model-review/v1', workers: [{id: 'fixture-builder', model: 'model', effort: 'medium'}],
    reviewer: {id: thread, effort: 'high', model: 'model', mode: 'higher-effort'},
    criteriaPath: 'criteria.txt', criteriaSha256: crypto.createHash('sha256').update('The count must be two.').digest('hex')
  });
  assert.throws(f.review, /already exists/);
  f.options.receipt = '.hephaera/.cache/tasks/example/reviews/round2.json';
  f.host.review = () => ({id: crypto.randomUUID(), decision: {...pass.decision, verdict: 'revise', findings: ['code.js needs coverage for zero.']}});
  assert.equal(f.review().findings.length, 1);
});

test('refuses unsupported settings, equal effort, output escape, wrong subject and head drift', t => {
  const f = fixture(t);
  Object.assign(f.options, {model: 'unavailable'});
  assert.throws(f.review, /does not advertise/);
  Object.assign(f.options, {model: 'model', effort: 'medium'});
  assert.throws(f.review, /higher effort/);
  Object.assign(f.options, {effort: 'high', receipt: 'receipt.json'});
  assert.throws(f.review, /beneath the relevant task/);
  f.options.receipt = '.hephaera/.cache/tasks/x/round1.json';
  const pass = f.host.review();
  f.host.review = () => ({...pass, decision: {...pass.decision, subject: 'different'}});
  assert.throws(f.review, /different commit range/);
  f.host.review = () => { f.commit('export const count = 3;\n'); return pass; };
  assert.throws(f.review, /no longer the current commit/);
  assert.ok(!fs.existsSync(path.join(f.root, f.options.receipt)));
});
