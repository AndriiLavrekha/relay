import { AtbError } from './errors.mjs';
import { normalizeRepoPath, validateScopePattern } from './path-safety.mjs';

const ROLES = ['editable', 'reference', 'contract', 'validation', 'configuration'];

export const DEFAULT_HOST_OWNED_STEPS = Object.freeze([
  'Authoritative monorepo/workspace test & build gates',
  'Live services, databases, and network credentials',
  'Git commit, branch creation, and repository push',
]);

function requiredString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new AtbError('INVALID_DELEGATION', `Delegation ${name} is required`);
  return value.trim();
}

function stringList(value, name, { required = false } = {}) {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new AtbError('INVALID_DELEGATION', `Delegation ${name} must be an array of non-empty strings`);
  }
  if (required && value.length === 0) throw new AtbError('INVALID_DELEGATION', `Delegation ${name} cannot be empty`);
  return value.map((item) => item.trim());
}

export function validateAcceptanceCriteria(values = []) {
  if (!Array.isArray(values)) throw new AtbError('INVALID_DELEGATION', 'acceptance_criteria must be an array');
  const ids = new Set();
  return values.map((value, index) => {
    const name = `acceptance_criteria[${index}]`;
    const id = value?.id === undefined ? `criterion-${index + 1}` : requiredString(value.id, `${name}.id`);
    if (ids.has(id)) throw new AtbError('INVALID_DELEGATION', `Duplicate acceptance criterion ID: ${id}`);
    ids.add(id);
    if (typeof value === 'string') return requiredString(value, name);
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some((key) => !['id', 'text', 'owner', 'checks'].includes(key))) {
      throw new AtbError('INVALID_DELEGATION', `${name} must be a string or a criterion with id, text, owner and checks`);
    }
    const { owner = 'worker' } = value;
    if (!['worker', 'host'].includes(owner)) throw new AtbError('INVALID_DELEGATION', `${name}.owner must be worker or host`);
    const criterion = { id, text: requiredString(value.text, `${name}.text`), owner };
    if (value.checks !== undefined) criterion.checks = stringList(value.checks, `${name}.checks`, { required: true });
    return criterion;
  });
}

export function formatCriterion(value) {
  if (typeof value === 'string') return value;
  const checks = value.checks?.length ? ` (local checks — ${value.checks.join(', ')})` : '';
  return `[${value.id}] [${value.owner}] ${value.text}${checks}`;
}

export function validateDelegationRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AtbError('INVALID_DELEGATION', 'Delegation request must be an object');
  const workType = typeof value.work_type === 'string' && value.work_type.trim() ? value.work_type.trim() : 'code';
  const filesInput = value.files ?? {};
  if (typeof filesInput !== 'object' || Array.isArray(filesInput)) throw new AtbError('INVALID_DELEGATION', 'Delegation files must be an object');
  const files = {};
  for (const role of ROLES) files[role] = stringList(filesInput[role], `files.${role}`).map(normalizeRepoPath);
  const editableScope = stringList(value.editable_scope, 'editable_scope', { required: workType === 'code' }).map(validateScopePattern);
  return {
    objective: requiredString(value.objective, 'objective'),
    work_unit: requiredString(value.work_unit, 'work_unit'),
    work_type: workType,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : requiredString(value.work_unit, 'work_unit'),
    current_work_state: typeof value.current_work_state === 'string' ? value.current_work_state.trim() : '',
    deliverables: stringList(value.deliverables, 'deliverables'),
    editable_scope: editableScope,
    acceptance_criteria: validateAcceptanceCriteria(value.acceptance_criteria),
    non_goals: stringList(value.non_goals, 'non_goals'),
    architecture_context: typeof value.architecture_context === 'string' ? value.architecture_context.trim() : '',
    host_owned_steps: value.host_owned_steps === undefined
      ? [...DEFAULT_HOST_OWNED_STEPS]
      : stringList(value.host_owned_steps, 'host_owned_steps'),
    files,
  };
}

export const FILE_ROLES = Object.freeze(ROLES);
