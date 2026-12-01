import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { prepareOnDemandReview } from '../examples/review-evidence-reader.mjs';
import { captureReviewBenchmarkPair, scoreReviewDecision } from './review-benchmark.mjs';
import { runOnDemandTrial } from './review-on-demand-trial.mjs';

export function scoreRetrievalControl(arms, expected, requiredSha256) {
  assert.deepEqual(
    arms.map((arm) => arm.mode),
    ['full', 'on_demand'],
  );
  const [full, candidate] = arms;
  const quality = arms.map((arm) => scoreReviewDecision(arm.decision, expected));
  const fetchedRequiredBody = candidate.reads.some(
    (read) => !read.error && read.sha256 === requiredSha256 && read.returned_sha256 === requiredSha256,
  );
  const verified = arms.every((arm) => !arm.error) && quality.every((q) => q.pass) && fetchedRequiredBody;
  const measured = arms.every((arm) => Number.isSafeInteger(arm.usage?.total) && arm.usage.total >= 0);
  const tokensSaved = verified && measured ? full.usage.total - candidate.usage.total : null;
  return {
    quality,
    fetchedRequiredBody,
    verified,
    tokensSaved,
    lowerTotalUsage: tokensSaved !== null && tokensSaved > 0,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'codex-bin': { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string', default: 'high' },
    },
  });
  assert(values.out && values['codex-bin'] && values.model, 'Specify --out, --codex-bin and --model.');
  const { packets, expected } = await captureReviewBenchmarkPair('wrong-header', { model: values.model });
  const request = packets.full.request;
  const receipt = JSON.parse(request.input).attachments.find((a) => a.reference === 'evidence/cache.json');
  const body = JSON.parse(receipt.text).sample_hex;
  const requiredSha256 = createHash('sha256').update(body, 'utf8').digest('hex');
  const view = prepareOnDemandReview(request.input);
  assert.equal(view.readEvidence(requiredSha256), body);
  assert(!view.input.includes(body.slice(0, 16)), 'The initial packet exposes the decisive header.');
  const directory = resolve(values.out);
  const { arms } = await runOnDemandTrial({
    request,
    directory,
    binary: values['codex-bin'],
    effort: values.effort,
    maxReads: 4,
    modes: ['full', 'on_demand'],
  });
  const result = scoreRetrievalControl(arms, expected, requiredSha256);
  await writeFile(join(directory, 'scored-result.json'), JSON.stringify(result, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(JSON.stringify(result));
  if (!result.verified || result.tokensSaved === null) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
