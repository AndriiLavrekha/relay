import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { loadProjectConfig } from './config.mjs';
import { AtbError } from './errors.mjs';
import { sha256Text } from './hash.mjs';
import { loadTaskHistory } from './lifecycle.mjs';
import { assertSafeStorageRoot, atbRoot, ensureLocalStorageIgnored, LEGACY_STORAGE_DIR, listStoredTasks, loadStoredTask, safeExistingStorageDir, STORAGE_DIR, writeAtomicJson } from './storage.mjs';

// Local-only usage metrics. Counts tokens in Claude Code session transcripts that were spent while the export/import/plan skills ran,
// attributes them to the task they handled, and keeps an append-only ledger so the numbers survive transcript pruning.
// No prompt or code content is stored: only ids, timestamps and token counts.

// USD per million tokens for Sonnet 5.5, fitted exactly (0% error) to 100 headless runs: cache write (1h) 4, cache read 0.10, output 10.
// Not pinned down by that data: input (about 16 tokens per run, so any price is negligible) and the 5-minute cache write (never used). Both are
// assumptions at the usual 1.25x of 2. Other models report tokens only until you add prices to .relay/config.json:
//   "metricsRates": { "<model>": { "input": n, "cacheWrite5m": n, "cacheWrite1h": n, "cacheRead": n, "output": n } }
export const DEFAULT_RATES = Object.freeze({ 'claude-sonnet-5-5': { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 } });

const SKILL = /^(?:[\w-]+:)?(export|import|plan)-chatgpt$/;
const TASK_ID = /"taskId"\s*:\s*"(atb_[A-Za-z0-9_.-]+)"/;
const ANY_ID = /\batb_[a-z0-9]+_[0-9a-f]{10}\b/g; // fallback when the CLI output was reshaped (piped, truncated): the last id seen in the window
const LEDGER = 'metrics.jsonl';
export const PHASES = ['plan', 'prep', 'export', 'import'];

const emptyTokens = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
const addTokens = (a, b) => { for (const k of Object.keys(a)) a[k] += b[k] ?? 0; return a; };
const sameTokens = (a, b) => Object.keys(emptyTokens()).every((k) => (a?.[k] ?? 0) === (b?.[k] ?? 0));
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text ?? '').join('\n') : '');

function isHumanPrompt(e) {
  if (e.type !== 'user' || e.isSidechain || e.isMeta) return false;
  const c = e.message?.content;
  return typeof c === 'string' || (Array.isArray(c) && c.length > 0 && !c.some((b) => b.type === 'tool_result'));
}

export function costOf(model, usage, rates = DEFAULT_RATES) {
  if (!model || !rates || typeof rates !== 'object') return null;
  let key = Object.hasOwn(rates, model) ? model : null;
  if (!key) {
    for (const m of Object.keys(rates)) {
      if (model.startsWith(`${m}-`) && (!key || m.length > key.length)) key = m;
    }
  }
  if (!key) return null;
  const r = rates[key];
  if (!r || typeof r.input !== 'number' || !Number.isFinite(r.input) || typeof r.output !== 'number' || !Number.isFinite(r.output)) {
    return null;
  }
  // A config entry may give only input/output; cache prices then follow Anthropic's usual multipliers of the input price.
  const w5 = r.cacheWrite5m ?? r.input * 1.25; const w1 = r.cacheWrite1h ?? r.input * 2; const rd = r.cacheRead ?? r.input * 0.1;
  return (
    (usage?.input ?? 0) * r.input
    + (usage?.cacheWrite5m ?? 0) * w5
    + (usage?.cacheWrite1h ?? 0) * w1
    + (usage?.cacheRead ?? 0) * rd
    + (usage?.output ?? 0) * r.output
  ) / 1e6;
}

// One row per (session, skill invocation, phase). Phases: plan (plan-chatgpt), prep (export skill until the exporter runs: reading the
// repo, bounding the task, writing the delegation), export (the exporter run and the hand-off), import (import-chatgpt through integrate).
export function parseTranscript(text, rates = DEFAULT_RATES) {
  const msgs = new Map();
  let group = null; let sessionId = null;
  for (const line of text.split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    sessionId ??= e.sessionId ?? e.session_id ?? null;
    if (isHumanPrompt(e)) { group = null; continue; }
    if (e.type === 'user') {
      if (group && Array.isArray(e.message?.content)) for (const b of e.message.content) {
        if (b.type !== 'tool_result') continue;
        const t = textOf(b.content);
        group.taskId ??= TASK_ID.exec(t)?.[1] ?? null;
        group.seen = [...t.matchAll(ANY_ID)].at(-1)?.[0] ?? group.seen;
      }
      continue;
    }
    if (e.type !== 'assistant' || !e.message) continue;
    let after = null;
    for (const b of e.message.content ?? []) {
      if (b.type !== 'tool_use') continue;
      const skill = b.name === 'Skill' ? SKILL.exec(b.input?.skill ?? '') : null;
      const cmd = String(b.input?.command ?? '');
      if (skill) group = { id: e.message.id ?? e.uuid, kind: skill[1], phase: skill[1] === 'export' ? 'prep' : skill[1], taskId: null };
      else if (group?.phase === 'prep' && /\b(?:relay|agent-task-bridge)(?:\.mjs)?\b/.test(cmd) && /\bexport\b/.test(cmd)) after = 'export';
    }
    const u = e.message.usage;
    const id = e.message.id ?? e.requestId ?? e.uuid;
    if (group && u && id) {
      const prev = msgs.get(id)?.usage ?? { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
      const cc = u.cache_creation;
      const next = {
        input: Math.max(prev.input, u.input_tokens ?? 0), cacheRead: Math.max(prev.cacheRead, u.cache_read_input_tokens ?? 0), output: Math.max(prev.output, u.output_tokens ?? 0),
        cacheWrite5m: Math.max(prev.cacheWrite5m, cc ? cc.ephemeral_5m_input_tokens ?? 0 : u.cache_creation_input_tokens ?? 0),
        cacheWrite1h: Math.max(prev.cacheWrite1h, cc?.ephemeral_1h_input_tokens ?? 0),
      };
      msgs.set(id, { group, phase: group.phase, usage: next, model: e.message.model, at: e.timestamp });
    }
    if (after) group.phase = after;
  }
  const rows = new Map();
  for (const m of msgs.values()) {
    const key = `${sessionId}|${m.group.id}|${m.phase}`;
    const row = rows.get(key) ?? { key, sessionId, taskId: null, phase: m.phase, messages: 0, tokens: emptyTokens(), costUsd: 0, costComplete: true, models: new Set(), startedAt: m.at, endedAt: m.at };
    row.messages++;
    addTokens(row.tokens, { input: m.usage.input, cacheWrite: m.usage.cacheWrite5m + m.usage.cacheWrite1h, cacheRead: m.usage.cacheRead, output: m.usage.output });
    const c = costOf(m.model, m.usage, rates);
    if (c === null) row.costComplete = false; else row.costUsd += c;
    if (m.model) row.models.add(m.model);
    if (m.at < row.startedAt) row.startedAt = m.at;
    if (m.at > row.endedAt) row.endedAt = m.at;
    row.taskId = m.group.taskId ?? (m.group.kind === 'plan' ? null : m.group.seen ?? null);
    rows.set(key, row);
  }
  return [...rows.values()].map((r) => ({ ...r, models: [...r.models] }));
}

async function readJson(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }

export async function loadRates(repoRoot) {
  const cfg = await loadProjectConfig(repoRoot);
  return { ...DEFAULT_RATES, ...(cfg?.metricsRates ?? {}) };
}

export async function readLedger(repoRoot) {
  await assertSafeStorageRoot(repoRoot, STORAGE_DIR);
  const legacyDir = await safeExistingStorageDir(repoRoot, LEGACY_STORAGE_DIR);
  const usage = new Map(); const notes = new Map();
  for (const dir of [legacyDir, atbRoot(repoRoot)].filter(Boolean)) {
    let text = '';
    try { text = await readFile(path.join(dir, LEDGER), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.kind === 'usage') usage.set(r.key, r); else if (r.kind === 'note') notes.set(r.taskId, r);
    }
  }
  return { usage, notes };
}

async function appendLedger(repoRoot, records) {
  if (!records.length) return;
  await ensureLocalStorageIgnored(repoRoot);
  await mkdir(atbRoot(repoRoot), { recursive: true });
  await appendFile(path.join(atbRoot(repoRoot), LEDGER), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

async function fileStamp(file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return null;
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.birthtimeMs].join(':');
}

// Only collect for repos with current or legacy Relay storage.
export async function collectMetrics(repoRoot, transcriptPaths) {
  const hasPrimary = Boolean(await safeExistingStorageDir(repoRoot, STORAGE_DIR));
  const hasLegacy = Boolean(await safeExistingStorageDir(repoRoot, LEGACY_STORAGE_DIR));
  if (!hasPrimary && !hasLegacy) return { collected: 0, scanned: 0 };
  const rates = await loadRates(repoRoot);
  const ledger = path.join(atbRoot(repoRoot), LEDGER);
  const index = path.join(atbRoot(repoRoot), 'metrics-scan.json');
  const rateKey = sha256Text(JSON.stringify(rates));
  const cached = await readJson(index);
  const last = await fileStamp(ledger);
  const valid = last && cached?.ledger === last && cached.rateKey === rateKey;
  const stamps = valid && cached.files && typeof cached.files === 'object' && !Array.isArray(cached.files) ? cached.files : {};
  let usage;
  let changed = false;
  const fresh = []; let scanned = 0;
  for (const file of new Set(transcriptPaths)) {
    const key = sha256Text(path.resolve(file));
    const stamp = await fileStamp(file);
    if (!stamp || stamp === stamps[key]) continue;
    // A later tool result can attribute earlier messages. Reparse changed sessions as a unit.
    let text; try { text = await readFile(file, 'utf8'); } catch { continue; }
    stamps[key] = stamp;
    changed = true;
    if (!text.includes('-chatgpt')) continue;
    usage ??= (await readLedger(repoRoot)).usage;
    scanned++;
    for (const row of parseTranscript(text, rates)) {
      const old = usage.get(row.key);
      if (old && sameTokens(old.tokens, row.tokens) && old.taskId === row.taskId
        && old.startedAt === row.startedAt && old.endedAt === row.endedAt
        && JSON.stringify(old.models) === JSON.stringify(row.models)
        && old.costUsd === row.costUsd && old.costComplete === row.costComplete && old.messages === row.messages) continue;
      usage.set(row.key, row);
      fresh.push({ v: 1, kind: 'usage', ...row, collectedAt: new Date().toISOString() });
    }
  }
  await appendLedger(repoRoot, fresh);
  if (changed && (last || fresh.length)) {
    try {
      await writeAtomicJson(index, { rateKey, ledger: await fileStamp(ledger), files: stamps });
    } catch {
      // The ledger is authoritative. A failed scan cache write only requires rescanning next time.
    }
  }
  return { collected: fresh.length, scanned };
}

export async function projectTranscripts(repoRoot) {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'), 'projects', path.resolve(repoRoot).replace(/[^A-Za-z0-9]/g, '-'));
  try { return (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)); } catch { return []; }
}

export async function recordNote(repoRoot, taskId, claudeEstimateUsd) {
  if (!(claudeEstimateUsd >= 0) || !Number.isFinite(claudeEstimateUsd)) throw new AtbError('INVALID_ARGUMENT', '--claude-estimate must be a non-negative number of USD');
  await loadStoredTask(repoRoot, taskId);
  await appendLedger(repoRoot, [{ v: 1, kind: 'note', taskId, claudeEstimateUsd, at: new Date().toISOString() }]);
}

const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : null; };

export async function buildReport(repoRoot) {
  const { usage, notes } = await readLedger(repoRoot);
  const byTask = new Map();
  for (const r of usage.values()) {
    const id = r.taskId ?? (r.phase === 'plan' ? '(planning)' : '(unattributed)');
    const t = byTask.get(id) ?? { taskId: id, phases: {}, tokens: emptyTokens(), costUsd: 0, costComplete: true };
    const p = t.phases[r.phase] ?? { messages: 0, tokens: emptyTokens(), costUsd: 0, costComplete: true };
    p.messages += r.messages; addTokens(p.tokens, r.tokens); p.costUsd += r.costUsd; p.costComplete &&= r.costComplete;
    t.phases[r.phase] = p; addTokens(t.tokens, r.tokens); t.costUsd += r.costUsd; t.costComplete &&= r.costComplete;
    byTask.set(id, t);
  }
  const stored = new Map((await listStoredTasks(repoRoot)).map((t) => [t.taskId, t]));
  const tasks = [];
  for (const t of byTask.values()) {
    const meta = stored.get(t.taskId);
    const row = { ...t, title: meta?.title ?? null, createdAt: meta?.createdAt ?? null, lifecycle: null, integrated: false, imports: 0, validationPassed: null, capsuleTokens: null, waitMinutes: null, claudeEstimateUsd: notes.get(t.taskId)?.claudeEstimateUsd ?? null };
    if (meta) {
      const { task, imports, latest } = await loadTaskHistory(repoRoot, t.taskId);
      row.lifecycle = latest?.state ?? null;
      const legacyDir = await safeExistingStorageDir(repoRoot, LEGACY_STORAGE_DIR);
      const summary = (await readJson(path.join(atbRoot(repoRoot), 'tasks', t.taskId, 'summary.json')))
        ?? (legacyDir ? await readJson(path.join(legacyDir, 'tasks', t.taskId, 'summary.json')) : null);
      row.capsuleTokens = summary?.context?.estimated_tokens ?? null;
      const primaryImports = path.join(atbRoot(repoRoot), 'tasks', t.taskId, 'imports');
      const legacyImports = legacyDir ? path.join(legacyDir, 'tasks', t.taskId, 'imports') : null;
      row.imports = imports.length;
      const first = imports[0]?.events?.[0]?.at;
      for (const { importId: id, state } of imports) {
        if (state === 'integrated') row.integrated = true;
        const rep = (await readJson(path.join(primaryImports, id, 'report.json')))
          ?? (legacyImports ? await readJson(path.join(legacyImports, id, 'report.json')) : null);
        const passed = rep?.validation?.passed;
        if (typeof passed === 'boolean') row.validationPassed = (row.validationPassed ?? true) && passed;
      }
      const exportedAt = task?.events?.[0]?.at;
      if (first && exportedAt) row.waitMinutes = Math.round((Date.parse(first) - Date.parse(exportedAt)) / 60000);
    }
    row.savingPct = row.claudeEstimateUsd && row.costComplete ? Math.round((1 - row.costUsd / row.claudeEstimateUsd) * 100) : null;
    tasks.push(row);
  }
  tasks.sort((a, b) => String(a.createdAt ?? 'z').localeCompare(String(b.createdAt ?? 'z')));
  const real = tasks.filter((t) => t.createdAt);
  const integrated = real.filter((t) => t.integrated);
  const spent = real.reduce((s, t) => s + t.costUsd, 0);
  return {
    tasks,
    totals: {
      tasks: real.length, integrated: integrated.length, costUsd: spent, costComplete: real.every((t) => t.costComplete),
      medianCostUsd: median(real.map((t) => t.costUsd)), costPerIntegratedUsd: integrated.length ? spent / integrated.length : null,
      medianSavingPct: median(real.map((t) => t.savingPct).filter((p) => p !== null)),
    },
  };
}

const usd = (n, complete = true) => (complete ? `$${n.toFixed(2)}` : `>=$${n.toFixed(2)}`);
const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const inTok = (t) => t.input + t.cacheWrite + t.cacheRead;

export function formatMetrics({ tasks, totals }) {
  if (!tasks.length) return 'No delegation usage recorded yet. Run an export or import with the Relay skills in Claude Code, then run `metrics` again.';
  const out = [];
  for (const t of tasks) {
    const previous = t.integrated && t.lifecycle !== 'integrated' ? ', earlier import integrated' : '';
    out.push(`${t.taskId}${t.title ? `  "${t.title}"` : ''}${t.lifecycle ? `  [${t.lifecycle}${previous}]` : ''}`);
    for (const ph of PHASES) {
      const p = t.phases[ph]; if (!p) continue;
      out.push(`  ${ph.padEnd(7)} ${usd(p.costUsd, p.costComplete).padStart(8)}   ${k(inTok(p.tokens)).padStart(7)} in (${k(p.tokens.cacheRead)} cached)  ${k(p.tokens.output).padStart(6)} out  ${p.messages} msgs`);
    }
    out.push(`  total   ${usd(t.costUsd, t.costComplete).padStart(8)}   ${k(inTok(t.tokens)).padStart(7)} in  ${k(t.tokens.output).padStart(6)} out`);
    const facts = [t.capsuleTokens ? `capsule ~${k(t.capsuleTokens)} tokens` : null, t.imports ? `${t.imports} import(s)` : null, t.validationPassed === null ? null : `validation ${t.validationPassed ? 'passed' : 'FAILED'}`, t.waitMinutes === null ? null : `ChatGPT wait ${t.waitMinutes} min`].filter(Boolean);
    if (facts.length) out.push(`  ${facts.join(' | ')}`);
    if (t.claudeEstimateUsd !== null) out.push(`  your Claude estimate ${usd(t.claudeEstimateUsd)}${t.savingPct === null ? '' : ` -> saving ${t.savingPct}%`}`);
    out.push('');
  }
  const s = totals;
  out.push(`${s.tasks} task(s), ${s.integrated} integrated. Claude spent on orchestration: ${usd(s.costUsd, s.costComplete)}${s.medianCostUsd === null ? '' : `, median ${usd(s.medianCostUsd, s.costComplete)} per task`}${s.costPerIntegratedUsd === null ? '' : `, ${usd(s.costPerIntegratedUsd, s.costComplete)} per integrated task`}.`);
  if (s.medianSavingPct !== null) out.push(`Median saving vs your Claude estimates: ${s.medianSavingPct}%.`);
  out.push('Cost is list price from transcript token counts (">=" marks models without a known price). ChatGPT time and cost are not included. Add what Claude would have spent with `metrics note <task-id> --claude-estimate <usd>`.');
  return out.join('\n');
}
