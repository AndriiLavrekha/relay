#!/usr/bin/env node
// Synthetic sessions only. Each is 500 turns with one Relay skill every 50 turns.
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { git } from './lib.mjs';
import { collectMetrics, readLedger } from '../src/metrics.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'relay-metrics-bench-'));
const paths = [];
const ledger = path.join(root, '.relay', 'metrics.jsonl');
function turn(sessionId, i) {
  const skill = { type: 'tool_use', name: 'Skill', input: { skill: 'relay:import-chatgpt' } };
  const msg = { type: 'text', text: 'result'.repeat(100) };
  const user = { type: 'user', sessionId, message: { content: 'hello'.repeat(100) } };
  const assistant = { type: 'assistant', sessionId, message: {
    id: 'm' + i, model: 'claude-sonnet-5-5', content: i % 50 ? [msg] : [msg, skill], usage: { input_tokens: 100, output_tokens: 50 },
  } };
  return JSON.stringify(user) + '\n' + JSON.stringify(assistant) + '\n';
}

async function measure(name, n, expected) {
  const times = [];
  for (let i = 0; i < n; i++) {
    if (name === 'append') await appendFile(paths[0], turn('s0', 500 + i * 50));
    const start = performance.now();
    const result = await collectMetrics(root, paths);
    times.push(Math.round((performance.now() - start) * 10) / 10);
    assert.equal(result.collected, expected);
  }
  console.log(JSON.stringify({ name, times, ledgerBytes: (await stat(ledger)).size }));
}

try {
  git(['init', '-q'], root);
  await mkdir(path.join(root, '.relay'));
  for (let s = 0; s < 16; s++) {
    const file = path.join(root, 's' + s + '.jsonl');
    await writeFile(file, Array.from({ length: 500 }, (_, i) => turn('s' + s, i)).join(''));
    paths.push(file);
  }
  await measure('initial', 1, 160);
  await measure('unchanged', 5, 0);
  await measure('append', 5, 1);
  assert.equal((await readLedger(root)).usage.size, 165);
} finally {
  await rm(root, { force: true, recursive: true, maxRetries: 3 });
}
