'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

const schemaVersion = 'hephaera-model-review/v1';
const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const validText = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const key = value => value.normalize('NFKC').toLowerCase();

function readReviewCriteria(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 65536) throw new Error('Review criteria must be a regular UTF-8 file of at most 64 KiB.');
  const text = new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(file)).trim();
  if (!text || text.includes('\0')) throw new Error('Review requires explicit text acceptance criteria.');
  return {text, sha256: crypto.createHash('sha256').update(text).digest('hex')};
}

function checkProfile(profile, needsIdentity) {
  if (!profile || !validText(profile.model) || (needsIdentity && !validText(profile.id)) ||
      !(efforts.includes(profile.effort) || profile.effort === 'unknown')) {
    throw new Error('Review requires actual host model, effort and invocation metadata.');
  }
}

function checkWorkers(workers) {
  if (!Array.isArray(workers) || !workers.length) throw new Error('Missing candidate worker identities.');
  for (const worker of workers) checkProfile(worker, true);
  if (new Set(workers.map(worker => key(worker.id))).size !== workers.length) {
    throw new Error('Worker invocation identities must be unique.');
  }
}

function eligible(workers, reviewer) {
  if (reviewer.mode === 'adversarial') return true;
  return reviewer.mode === 'higher-effort' && workers.every(worker =>
    efforts.includes(worker.effort) && efforts.indexOf(reviewer.effort) > efforts.indexOf(worker.effort));
}

// The session host supplies its available profiles, including the dedicated adversarial capability.
function selectReviewer(workers, available) {
  checkWorkers(workers);
  if (!Array.isArray(available)) throw new Error('Reviewer capabilities are unavailable.');
  for (const profile of available) checkProfile(profile, false);
  const profile = available.find(item => item.mode === 'adversarial') ||
    available.find(item => eligible(workers, item));
  if (!profile) throw new Error('No independent adversarial model or strictly higher effort is available.');
  return profile;
}

function validateReview(receipt, subject) {
  if (!validText(subject) || receipt?.schemaVersion !== schemaVersion || receipt.subject !== subject) {
    throw new Error('Review does not match the current candidate.');
  }
  checkWorkers(receipt.workers);
  const reviewer = receipt.reviewer;
  checkProfile(reviewer, true);
  if (receipt.workers.some(worker => key(worker.id) === key(reviewer.id)) || !eligible(receipt.workers, reviewer)) {
    throw new Error('Use an independent adversarial reviewer or a strictly higher reasoning effort.');
  }
  if (!validText(receipt.summary) || !Array.isArray(receipt.findings) || !receipt.findings.every(validText) ||
      !['revise', 'pass'].includes(receipt.verdict) || (receipt.verdict === 'pass') !== (receipt.findings.length === 0)) {
    throw new Error('A revision needs actionable findings. A pass requires a summary and no outstanding findings.');
  }
  return receipt;
}

function requirePass(receipt, subject, workerId, reviewerId) {
  validateReview(receipt, subject);
  if (workerId !== undefined && !receipt.workers.some(worker => worker.id === workerId) ||
      reviewerId !== undefined && receipt.reviewer.id !== reviewerId) throw new Error('Review invocation identity differs.');
  if (receipt.verdict !== 'pass') throw new Error('Revise candidate: ' + receipt.findings.join('\n'));
  return receipt;
}

// Host ports execute actual model calls and persist each round before any further work.
async function runReviewLoop(host, initial) {
  let candidate = initial;
  const reviewers = new Set();
  const contributors = new Set();
  for (;;) {
    host.signal?.throwIfAborted();
    checkWorkers(candidate.workers);
    for (const worker of candidate.workers) {
      if (reviewers.has(key(worker.id))) throw new Error('A reviewer cannot join the worker team in the same review loop.');
      contributors.add(key(worker.id));
    }
    const profile = selectReviewer(candidate.workers, await host.availableReviewers(candidate));
    const review = await host.review(candidate, profile);
    const receipt = validateReview({schemaVersion, subject: review.subject, workers: candidate.workers,
      reviewer: review.reviewer, verdict: review.verdict, summary: review.summary, findings: review.findings}, candidate.subject);
    if (profile.model !== receipt.reviewer.model || profile.effort !== receipt.reviewer.effort ||
        profile.mode !== receipt.reviewer.mode || reviewers.has(key(receipt.reviewer.id)) || contributors.has(key(receipt.reviewer.id))) {
      throw new Error('Reviewer invocation did not match the selected fresh profile.');
    }
    reviewers.add(key(receipt.reviewer.id));
    await host.record(receipt);
    host.signal?.throwIfAborted();
    if (await host.currentSubject() !== receipt.subject) {
      candidate = await host.currentCandidate();
      continue;
    }
    if (receipt.verdict === 'pass') return receipt;
    const revised = await host.revise(candidate, receipt);
    if (revised.subject === receipt.subject) throw new Error('Worker must submit a changed candidate for a new review.');
    candidate = revised;
  }
}

module.exports = {readReviewCriteria, selectReviewer, validateReview, requirePass, runReviewLoop};

if (require.main === module) {
  try {
    const [command, file, ...args] = process.argv.slice(2);
    const review = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    if (command === 'verify-range' && args.length === 4) {
      const [base, head, root, criteriaFile] = args;
      const receipt = requirePass(review(), head);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || base !== receipt.base || base === head) {
        throw new Error('Review does not match the intended target base and candidate head.');
      }
      const criteriaPath = path.relative(root, criteriaFile).split(path.sep).join('/');
      if (criteriaPath !== receipt.criteriaPath || readReviewCriteria(criteriaFile).sha256 !== receipt.criteriaSha256) {
        throw new Error('The review does not match the current criteria file and contents.');
      }
      console.log('Model review passed for ' + base + '..' + head);
    } else if (command === 'verify' && [1, 3].includes(args.length)) {
      requirePass(review(), ...args);
      console.log('Model review passed for ' + args[0]);
    } else {
      throw new Error('Usage: node model-review.cjs verify RECEIPT SUBJECT [WORKER_ID REVIEWER_ID] | verify-range RECEIPT BASE HEAD ROOT CRITERIA_FILE');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
