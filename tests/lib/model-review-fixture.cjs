'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {mediaReviewSubject} = require('../../commands/lib/media-pipeline-state.cjs');

function modelReceipt(subject, reviewer, passed, workers = ['fixture-worker']) {
  return {schemaVersion:'hephaera-model-review/v1', subject,
    workers:workers.map(id => ({id, model:'fixture-worker-model', effort:'low'})),
    reviewer:{id:reviewer, model:'fixture-review-model', effort:'high', mode:'higher-effort'},
    verdict:passed ? 'pass' : 'revise', findings:passed ? [] : ['Revise this synthetic candidate.'],
    summary:'Synthetic model invocation for contract tests.'};
}

function mediaEvidence(root, name, domain, value) {
  const receipt = modelReceipt(mediaReviewSubject(domain,value), value.reviewer, value.verdict === 'accepted');
  const relative = name + '.receipt.json';
  const bytes = Buffer.from(JSON.stringify(receipt) + '\n');
  fs.mkdirSync(path.dirname(path.join(root,relative)), {recursive:true});
  fs.writeFileSync(path.join(root,relative), bytes);
  return {...value, sourceEvidence:{path:relative, sha256:crypto.createHash('sha256').update(bytes).digest('hex')}};
}
module.exports = {modelReceipt, mediaEvidence};
if (require.main === module) {
  const [subject, file, verdict, ...workers] = process.argv.slice(2);
  fs.writeFileSync(file, JSON.stringify(modelReceipt(subject, 'independent-reviewer', verdict === 'pass', workers)));
}
