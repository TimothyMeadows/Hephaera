'use strict';

const fs = require('node:fs');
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
    const bytes = fs.readFileSync(round);
    const start = bytes.indexOf(header);
    const end = bytes.indexOf(separator, start + header.length);
    if (start === -1 || end === -1) throw new Error('Missing retained model review receipt or critic report.');
    const receipt = JSON.parse(bytes.subarray(start + header.length, end).toString('utf8'));
    check(bytes.subarray(end + separator.length), receipt, subject, builder, critic, roundVerdict);
  } else if (operation === 'verify-plan') {
    const [file, subject, approver] = args;
    requirePass(JSON.parse(fs.readFileSync(file, 'utf8')), subject, undefined, approver);
  } else {
    throw new Error('Expected append, verify or verify-plan.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
