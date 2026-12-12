import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAcceptanceEvidence } from '../src/evidence.mjs';
import { validateDelegationRequest } from '../src/delegation.mjs';

test('named criteria require exact local checks while legacy criteria retain text matching', () => {
  const task = { delegation: { acceptance_criteria: [
    'Tests pass',
    { id: 'api', text: 'Tests pass', owner: 'worker', checks: ['api-test'] },
    { id: 'both', text: 'Lint passes', owner: 'worker', checks: ['lint', 'api-test'] },
    { id: 'gate', text: 'Sign off', owner: 'host' },
    { id: 'workspace', text: 'pnpm test the workspace', owner: 'worker', checks: ['ui-test'] },
  ] }, manifest: { host_owned_steps: ['Workspace build'] } };
  const result = { manifest: { status: 'complete', acceptance_criteria: [
    { id: 'gate', claim: 'done' }, { id: 'workspace', claim: 'deferred_to_host' }, { id: 'api', claim: 'passed' },
  ] } };
  const evaluate = (options = {}) => buildAcceptanceEvidence(task, result, {
    validation: { passed: true, results: [{ name: 'ui-test', status: 'PASS' }, { name: 'lint', status: 'PASS' }], ...options },
  }).criteria;
  const criteria = evaluate();
  assert.deepEqual(criteria.map((c) => c.status), ['verified', 'unverified', 'unverified', 'deferred_to_host', 'verified']);
  assert.deepEqual(criteria.map((c) => c.workerClaim), [null, 'passed', null, 'done', 'deferred_to_host']);
  assert.equal(criteria[1].id, 'api');
  assert.equal(criteria[1].owner, 'worker');
  assert.deepEqual(criteria[1].checks, ['api-test']);
  assert.match(criteria[1].localEvidence.join(' '), /api-test/);
  assert.equal(evaluate({ partial: true })[4].status, 'unverified');
  assert.equal(evaluate({ blocked: true })[4].status, 'blocked');
  assert.equal(evaluate({ passed: false, results: [{ name: 'api-test', status: 'FAIL' }] })[1].status, 'unmet');
  assert.equal(evaluate({ results: [{ name: 'lint', status: 'PASS' }, { name: 'api-test', status: 'PASS' }] })[2].status, 'verified');
});

test('structured criteria validate names, owners, check arrays and collisions with positional IDs', () => {
  const parse = (acceptance_criteria) => validateDelegationRequest({ objective: 'A', work_unit: 'B', editable_scope: ['src/**'], acceptance_criteria });
  assert.deepEqual(parse(['One', { text: 'Two' }]).acceptance_criteria, ['One', { id: 'criterion-2', text: 'Two', owner: 'worker' }]);
  for (const bad of [
    { id: 'criterion-1', text: 'Two' }, { text: '' }, { text: 'A', id: 3 }, { text: 'A', owner: 'unknown' },
    { text: 'A', checks: [] }, { text: 'A', checks: [''] }, { text: 'A', checks: 'test' }, { text: 'A', check: 'test' }, null,
  ]) assert.throws(() => parse(['One', bad]), { code: 'INVALID_DELEGATION' });
});

test('staging a file proves only its staging and passing lint does not prove tests passed', () => {
  const task = { delegation: { acceptance_criteria: [
    'src/a.js handles empty input', 'src/a.js is staged', 'src/a.js and src/b.js are staged',
    'Tests pass', 'Lint passes', 'Tests for src/a.js pass', 'Local validation passes',
  ] } };
  const local = {
    files: [{ path: 'src/a.js', appliedToStaging: true }, { path: 'src/b.js', appliedToStaging: false }],
    validation: { passed: true, results: [{ name: 'lint', status: 'PASS' }] },
  };
  const evidence = buildAcceptanceEvidence(task, { manifest: {} }, local);
  assert.deepEqual(evidence.criteria.map((c) => c.status), ['unverified', 'verified', 'unmet', 'unverified', 'verified', 'unverified', 'verified']);
  assert.equal(buildAcceptanceEvidence({}, { manifest: {} }).overallStatus, 'unverified');
});

test('buildAcceptanceEvidence separates worker claims from local evidence', () => {
  const task = {
    delegation: {
      acceptance_criteria: ['src/a.js is staged', 'The implementation is complete'],
    },
  };
  const result = {
    manifest: {
      status: 'partial',
      acceptance_criteria: ['Worker says src/a.js is staged', 'Worker says implementation is complete'],
      validation: { executed: [{ name: 'test', status: 'PASS' }] },
    },
    report: '# Summary\nPartial implementation returned.\n',
  };
  const localState = {
    files: [
      { path: 'src/a.js', status: 'CLEAN_UNCHANGED', appliedToStaging: true },
      { path: 'src/b.js', status: 'LOCAL_CHANGED', appliedToStaging: false },
    ],
    conflicts: [{ path: 'src/b.js', status: 'LOCAL_CHANGED' }],
    validation: { passed: true, partial: true, blocked: false, results: [{ name: 'test', status: 'PASS' }] },
  };

  const evidence = buildAcceptanceEvidence(task, result, localState);
  assert.equal(evidence.criteria.length, 2);
  assert.equal(evidence.criteria[0].status, 'verified');
  assert.equal(evidence.criteria[0].workerClaim, 'Worker says src/a.js is staged');
  assert.ok(evidence.criteria[0].localEvidence.some((item) => /staged/i.test(item)));
  assert.equal(evidence.criteria[1].status, 'unverified');
  assert.ok(evidence.criteria[1].localEvidence.some((item) => /no deterministic/i.test(item)));
  assert.equal(evidence.overallStatus, 'unverified');
});

test('buildAcceptanceEvidence blocks criteria when local validation is blocked', () => {
  const evidence = buildAcceptanceEvidence(
    { delegation: { acceptance_criteria: ['Tests pass'] } },
    { manifest: { status: 'blocked', validation: { executed: [{ name: 'test', status: 'PASS' }] } }, report: null },
    { files: [], conflicts: [], validation: { blocked: true, reason: 'VALIDATION_CONFIG_CHANGED', results: [] } }
  );

  assert.equal(evidence.criteria[0].status, 'blocked');
  assert.match(evidence.criteria[0].localEvidence.join(' '), /blocked/i);
});
