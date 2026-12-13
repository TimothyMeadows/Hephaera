'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {requirePass, validateReview} = require('./model-review.cjs');

const header = Buffer.from('\n## Model review receipt\n');
const separator = Buffer.from('\n## Reviewed critic report\n');

function check(bytes, receipt, subject, builder, critic, roundVerdict) {
  validateReview(receipt, subject);
  const expected = {pass: 'pass', fail: 'revise'}[roundVerdict];
  if (receipt.verdict !== expected || receipt.reviewer.id !== critic || !receipt.workers.some(worker => worker.id === builder)) {
    throw new Error('Review invocation or verdict differs from the recorded round.');
  }
  const normalized = text => text.replace(/\r\n/g, '\n').trim();
  if (normalized(bytes.toString('utf8')) !== normalized(receipt.summary)) {
    throw new Error('The critic report differs from the review returned by the selected invocation.');
  }
}

function retained(bytes) {
  const start = bytes.indexOf(header);
  const end = bytes.indexOf(separator, start + header.length);
  if (start === -1 || end === -1) throw new Error('Missing retained model review receipt or critic report.');
  return {receipt: JSON.parse(bytes.subarray(start + header.length, end).toString('utf8')),
    report: bytes.subarray(end + separator.length)};
}

function planReceiptName(subject) {
  return crypto.createHash('sha256').update(subject + '\n').digest('hex') + '.json';
}

function verifyRoles(gauntlet, staged) {
  const builders = new Set();
  const critics = new Set();
  const key = id => id.normalize('NFKC').toLowerCase();
  function addCritic(id) {
    const normalized = key(id);
    if (critics.has(normalized)) throw new Error('Critic invocation was reused: ' + id);
    critics.add(normalized);
  }
  const plans = path.join(gauntlet, 'plan-reviews');
  if (fs.existsSync(plans)) {
    for (const entry of fs.readdirSync(plans, {withFileTypes: true})) {
      if (!/^[0-9a-f]{64}\.json$/i.test(entry.name)) continue;
      if (!entry.isFile()) throw new Error('Expected a regular plan receipt: ' + entry.name);
      const plan = JSON.parse(fs.readFileSync(path.join(plans, entry.name), 'utf8'));
      validateReview(plan, plan.subject);
      const name = planReceiptName(plan.subject);
      if (!plan.subject.startsWith('gauntlet/' + path.basename(gauntlet) + '/plan/') || name !== entry.name) {
        throw new Error('Plan receipt does not match its Gauntlet or retained subject.');
      }
      for (const worker of plan.workers) builders.add(key(worker.id));
      addCritic(plan.reviewer.id);
    }
  }
  const directory = path.join(gauntlet, 'rounds');
  function readRound(file) {
    const bytes = fs.readFileSync(file);
    const metadata = bytes.toString('utf8').split(/^## Round Metadata\r?$/m)[1]?.split(/^## /m)[0] || '';
    const field = name => {
      const match = metadata.match(new RegExp('^- ' + name + ': ([^\\r\\n]+)\\r?$', 'm'));
      if (!match) throw new Error('Missing round metadata field ' + name);
      return match[1];
    };
    builders.add(key(field('Builder ID')));
    addCritic(field('Critic ID'));
    if (field('Verdict') !== 'blocked') {
      for (const worker of retained(bytes).receipt.workers) builders.add(key(worker.id));
    }
  }
  if (fs.existsSync(directory)) {
    for (const unit of fs.readdirSync(directory, {withFileTypes: true})) {
      if (!unit.isDirectory()) continue;
      const unitPath = path.join(directory, unit.name);
      for (const entry of fs.readdirSync(unitPath, {withFileTypes: true})) {
        if (entry.isFile() && /^round-\d+\.md$/.test(entry.name)) readRound(path.join(unitPath, entry.name));
      }
    }
  }
  if (staged) readRound(staged);
  for (const critic of critics) {
    if (builders.has(critic)) throw new Error('A Gauntlet worker cannot also serve as a critic: ' + critic);
  }
}

try {
  const [operation, ...args] = process.argv.slice(2);
  const [round, subject, builder, critic, roundVerdict, source, expectedHash, receiptFile] = args;
  if (operation === 'append') {
    const bytes = fs.readFileSync(source);
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    check(bytes, receipt, subject, builder, critic, roundVerdict);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
      throw new Error('The critic report changed during review.');
    }
    fs.appendFileSync(round, Buffer.concat([header, Buffer.from(JSON.stringify(receipt)), separator, bytes]));
  } else if (operation === 'verify') {
    const {receipt, report} = retained(fs.readFileSync(round));
    check(report, receipt, subject, builder, critic, roundVerdict);
  } else if (operation === 'verify-roles') {
    verifyRoles(...args);
  } else if (operation === 'verify-plan') {
    const [file, subject, approver] = args;
    const name = planReceiptName(subject);
    if (path.basename(file) !== name || !fs.readdirSync(path.dirname(file)).includes(name)) {
      throw new Error('Expected the canonical plan receipt filename: ' + name);
    }
    requirePass(JSON.parse(fs.readFileSync(file, 'utf8')), subject, undefined, approver);
  } else {
    throw new Error('Expected append, verify or verify-plan.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
