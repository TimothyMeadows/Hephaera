'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {selectReviewer, validateReview, requirePass, runReviewLoop} = require('../commands/lib/model-review.cjs');

const workers = [{id: 'builder', model: 'fixture', effort: 'high'}];
const higher = {model: 'fixture', effort: 'xhigh', mode: 'higher-effort'};
const adversarial = {model: 'fixture-critic', effort: 'unknown', mode: 'adversarial'};
function report(subject, reviewer, findings = []) {
  return {schemaVersion: 'hephaera-model-review/v1', subject, workers, reviewer, summary: 'Inspected the candidate against the acceptance criteria.',
    verdict: findings.length ? 'revise' : 'pass', findings};
}

test('prefers adversarial capability and otherwise compares every contributor', () => {
  assert.equal(selectReviewer(workers, [higher, adversarial]), adversarial);
  assert.equal(selectReviewer(workers, [higher]), higher);
  for (const effort of ['unknown', 'xhigh', 'max', 'ultra']) {
    assert.throws(() => selectReviewer([...workers, {id: 'other', model: 'fixture', effort}], [higher]));
  }
});

test('receipt checks bind subject, reviewer independence and outstanding findings', () => {
  const receipt = report('A', {...higher, id: 'critic'});
  assert.equal(requirePass(receipt, 'A', 'builder', 'critic'), receipt);
  assert.throws(() => requirePass(receipt, 'B'));
  assert.throws(() => requirePass(receipt, 'A', 'different-worker', 'critic'));
  assert.throws(() => requirePass({...receipt, reviewer: {...higher, id: 'BUILDER'}}, 'A'));
  assert.throws(() => requirePass({...receipt, findings: ['unresolved']}, 'A'));
  assert.throws(() => validateReview({...receipt, verdict: 'revise'}, 'A'));
});

test('routes revision findings, reviews changed work and discards a stale pass', async () => {
  const recorded = [];
  const host = {
    availableReviewers: async () => [adversarial],
    review: async (candidate, profile) => report(candidate.subject, {...profile, id: 'critic-' + candidate.subject},
      candidate.subject === 'A' ? ['Add the missing input check'] : []),
    record: async receipt => recorded.push(receipt.subject + '/' + receipt.verdict),
    revise: async (candidate, receipt) => {
      assert.deepEqual(receipt.findings, ['Add the missing input check']);
      return {subject: 'B', workers};
    },
    currentSubject: async () => recorded.length === 1 ? 'A' : 'C',
    currentCandidate: async () => ({subject: 'C', workers})
  };
  assert.equal((await runReviewLoop(host, {subject: 'A', workers})).subject, 'C');
  assert.deepEqual(recorded, ['A/revise', 'B/pass', 'C/pass']);
});
