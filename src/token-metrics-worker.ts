import { parentPort } from 'node:worker_threads';
import { countReferenceTokens } from './tokens.js';

const port = parentPort!;
port.on('message', (job: { key: string; text: string } | null) => {
  if (!job) return port.close();
  const { key, text } = job;
  try {
    port.postMessage({ key, count: countReferenceTokens(text) });
  } catch {
    port.postMessage({ key, count: null });
  }
});
