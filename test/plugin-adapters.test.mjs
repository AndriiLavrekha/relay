import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';

const root = process.cwd();

test('CI reports platform exclusions but fails on unexpected test skips', async () => {
  const { default: checkSkips } = await import('../scripts/check-skips.mjs');
  const name = process.platform === 'win32'
    ? 'a symlinked project config is rejected'
    : 'assertOutsideRepository rejects a Windows junction staging parent';
  const skip = (name, reason) => ({ type: 'test:pass', data: { name, skip: reason } });
  let log = '';
  for await (const line of checkSkips([skip(name, true)])) log += line;
  assert.ok(log.includes(name));
  await assert.rejects(async () => {
    for await (const line of checkSkips([skip('broken fixture', 'missing tool')])) log += line;
  }, /unexpected.*skip/i);
  assert.match(log, /broken fixture.*missing tool/);
});

test('package gate rejects missing guide targets and absent CLI commands', async () => {
  const { checkCommands, checkLinks } = await import('../scripts/check-package.mjs');
  assert.throws(() => checkCommands('Usage:\n  relay version\n'), /export/);
  const files = ['docs/user-guide.md', 'examples/sample.json'];
  checkLinks(files[0], '[fixture](../examples/sample.json#section) [link](https://example.com)', files);
  assert.throws(() => checkLinks(files[0], '[missing](missing.md)', files), /missing.md/);
  const guides = new Map([['README.md', '# Install & run']]);
  checkLinks(files[0], '[install](../README.md#install--run)', [...files, 'README.md'], guides);
  assert.throws(() => checkLinks(files[0], '[install](../README.md#removed)', [...files, 'README.md'], guides), /#removed/);
});

async function readJson(relative) {
  return JSON.parse(await readFile(path.join(root, relative), 'utf8'));
}

async function canonicalRuntimeFiles() {
  const src = (await readdir(path.join(root, 'src'))).filter((name) => name.endsWith('.mjs')).sort();
  return ['bin/relay.mjs', ...src.map((name) => `src/${name}`)];
}

for (const provider of ['claude-code', 'codex', 'gemini']) {
  test(`${provider} bundle contains an exact runnable copy of the shared runtime`, async () => {
    const files = await canonicalRuntimeFiles();
    const runtime = path.join(root, 'plugins', provider, 'runtime');
    const bundledModules = (await readdir(path.join(runtime, 'src'))).sort();
    assert.deepEqual(bundledModules, files.slice(1).map((file) => path.basename(file)));
    for (const relative of files) {
      const canonical = await readFile(path.join(root, relative));
      const bundled = await readFile(path.join(root, 'plugins', provider, 'runtime', relative));
      assert.deepEqual(bundled, canonical, `${provider} runtime copy is stale: ${relative}`);
    }

    const bundledPackage = await readJson(`plugins/${provider}/runtime/package.json`);
    const rootPackage = await readJson('package.json');
    assert.equal(bundledPackage.version, rootPackage.version);
    assert.equal(bundledPackage.type, 'module');
    assert.deepEqual(bundledPackage.engines, rootPackage.engines);

    const result = await runProcess(process.execPath, [
      path.join(root, 'plugins', provider, 'runtime', 'bin', 'relay.mjs'),
      'version'
    ], { cwd: root });
    assert.equal(result.stdout.trim(), rootPackage.version);
  });
}

test('Claude Code plugin uses the current plugin manifest and namespaced user skills', async () => {
  const manifest = await readJson('plugins/claude-code/.claude-plugin/plugin.json');
  assert.equal(manifest.name, 'relay');
  assert.equal(manifest.version, (await readJson('package.json')).version);
  assert.equal(manifest.skills, './skills/');

  const canonicalPng = await readFile(path.join(root, 'assets', 'logo.png'));
  const claudeIcon = await readFile(path.join(root, 'plugins', 'claude-code', '.claude-plugin', 'icon.png'));
  assert.deepEqual(claudeIcon, canonicalPng, 'plugins/claude-code/.claude-plugin/icon.png is stale');

  for (const name of ['plan-chatgpt', 'export-chatgpt', 'import-chatgpt']) {
    const skill = await readFile(path.join(root, 'plugins', 'claude-code', 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(skill, new RegExp(`name: ${name}`));
    assert.match(skill, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    assert.match(skill, /runtime\/bin\/relay\.mjs/);
  }
  const planSkill = await readFile(path.join(root, 'plugins', 'claude-code', 'skills', 'plan-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(planSkill, /editable_scope/);
  assert.match(planSkill, /acceptance_criteria/);
  assert.match(planSkill, /host_owned_steps/);
  assert.match(planSkill, /seam/i);
  const exportSkill = await readFile(path.join(root, 'plugins', 'claude-code', 'skills', 'export-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(exportSkill, /editable_scope/);
  assert.match(exportSkill, /acceptance_criteria/);
  assert.match(exportSkill, /relay\.mjs" export/);
  assert.match(exportSkill, /kickoff\.md|--max-tokens/);
  assert.match(exportSkill, /host_owned_steps/);
  assert.match(exportSkill, /CONTEXT_COVERAGE_GAP/);
  const importSkill = await readFile(path.join(root, 'plugins', 'claude-code', 'skills', 'import-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(importSkill, /relay\.mjs" import/);
  assert.match(importSkill, /never/i);
  assert.match(importSkill, /active working tree/i);
  assert.match(importSkill, /review/);
  assert.match(importSkill, /follow-up/);
  assert.match(importSkill, /integrate.*confirm/i);
  assert.match(importSkill, /deferred_to_host/);
  assert.match(importSkill, /REPORT\.md/);
});

test('Codex plugin declares the shared skills and self-contained runtime contract', async () => {
  const manifest = await readJson('plugins/codex/.codex-plugin/plugin.json');
  assert.equal(manifest.name, 'relay');
  assert.equal(manifest.version, (await readJson('package.json')).version);
  assert.equal(manifest.skills, './skills/');
  assert.equal(manifest.interface.displayName, 'Relay');
  assert.equal(manifest.interface.category, 'Developer Tools');
  assert.ok(manifest.interface.shortDescription.length <= 30);

  const canonicalLogo = await readFile(path.join(root, 'assets', 'logo.svg'));
  const codexLogo = await readFile(path.join(root, 'plugins', 'codex', 'assets', 'logo.svg'));
  assert.deepEqual(codexLogo, canonicalLogo, 'plugins/codex/assets/logo.svg is stale');

  for (const name of ['plan-chatgpt', 'export-chatgpt', 'import-chatgpt']) {
    const skill = await readFile(path.join(root, 'plugins', 'codex', 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(skill, new RegExp(`name: ${name}`));
    assert.match(skill, /plugin root/i);
    assert.match(skill, /runtime\/bin\/relay\.mjs/);
  }
  const planSkill = await readFile(path.join(root, 'plugins', 'codex', 'skills', 'plan-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(planSkill, /editable_scope/);
  assert.match(planSkill, /acceptance_criteria/);
  assert.match(planSkill, /host_owned_steps/);
  assert.match(planSkill, /seam/i);
  const exportSkill = await readFile(path.join(root, 'plugins', 'codex', 'skills', 'export-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(exportSkill, /editable_scope/);
  assert.match(exportSkill, /acceptance_criteria/);
  assert.match(exportSkill, / export --delegation /);
  assert.match(exportSkill, /kickoff\.md|--max-tokens/);
  assert.match(exportSkill, /host_owned_steps/);
  assert.match(exportSkill, /CONTEXT_COVERAGE_GAP/);
  const importSkill = await readFile(path.join(root, 'plugins', 'codex', 'skills', 'import-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(importSkill, / import /);
  assert.match(importSkill, /active working tree/i);
  assert.match(importSkill, /review/);
  assert.match(importSkill, /follow-up/);
  assert.match(importSkill, /integrate.*confirm/i);
  assert.match(importSkill, /deferred_to_host/);
  assert.match(importSkill, /REPORT\.md/);
});

test('Gemini plugin declares Antigravity and Gemini CLI manifests, shared skills, and install docs', async () => {
  const rootPackage = await readJson('package.json');
  const manifest = await readJson('plugins/gemini/.gemini-plugin/plugin.json');
  assert.equal(manifest.name, 'relay');
  assert.equal(manifest.version, rootPackage.version);
  assert.equal(manifest.displayName, 'Relay');
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.equal(manifest.category, 'Developer Tools');
  assert.equal(manifest.license, 'MIT');
  assert.ok(manifest.description && manifest.description.length > 10);
  assert.ok(manifest.author?.name);
  assert.ok(manifest.repository);
  assert.ok(manifest.homepage);
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes('gemini'));
  await assert.rejects(readdir(path.join(root, 'plugins', 'gemini', 'commands')), { code: 'ENOENT' });

  const canonicalLogo = await readFile(path.join(root, 'assets', 'logo.svg'));
  const geminiLogo = await readFile(path.join(root, 'plugins', 'gemini', 'assets', 'logo.svg'));
  assert.deepEqual(geminiLogo, canonicalLogo, 'plugins/gemini/assets/logo.svg is stale');

  const ext = await readJson('plugins/gemini/gemini-extension.json');
  assert.equal(ext.name, 'relay');
  assert.equal(ext.version, rootPackage.version);
  assert.ok(ext.description && ext.description.length > 10);

  for (const name of ['plan-chatgpt', 'export-chatgpt', 'import-chatgpt']) {
    const skill = await readFile(path.join(root, 'plugins', 'gemini', 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(skill, new RegExp(`name: ${name}`));
    assert.match(skill, /runtime\/bin\/relay\.mjs/);
    assert.match(skill, /bin\/relay\.mjs/);
  }
  const planSkill = await readFile(path.join(root, 'plugins', 'gemini', 'skills', 'plan-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(planSkill, /editable_scope/);
  assert.match(planSkill, /acceptance_criteria/);
  assert.match(planSkill, /host_owned_steps/);
  assert.match(planSkill, /seam/i);
  const exportSkill = await readFile(path.join(root, 'plugins', 'gemini', 'skills', 'export-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(exportSkill, /--source-agent gemini/);
  assert.match(exportSkill, /editable_scope/);
  assert.match(exportSkill, /acceptance_criteria/);
  assert.match(exportSkill, / export --delegation /);
  assert.match(exportSkill, /kickoff\.md|--max-tokens/);
  assert.match(exportSkill, /host_owned_steps/);
  assert.match(exportSkill, /CONTEXT_COVERAGE_GAP/);
  const importSkill = await readFile(path.join(root, 'plugins', 'gemini', 'skills', 'import-chatgpt', 'SKILL.md'), 'utf8');
  assert.match(importSkill, / import /);
  assert.match(importSkill, /active working tree/i);
  assert.match(importSkill, /review/);
  assert.match(importSkill, /follow-up/);
  assert.match(importSkill, /integrate.*confirm/i);
  assert.match(importSkill, /deferred_to_host/);
  assert.match(importSkill, /REPORT\.md/);

  const readme = await readFile(path.join(root, 'plugins', 'gemini', 'README.md'), 'utf8');
  assert.match(readme, /gemini extensions/);
  assert.match(readme, /agy plugin/);

  const rootExt = await readJson('gemini-extension.json');
  assert.deepEqual(rootExt, ext);

  const pluginsConfig = await readJson('.agents/plugins.json');
  assert.deepEqual(pluginsConfig, {
    entries: [
      {
        path: 'plugins',
        include_only: ['gemini']
      }
    ]
  });

  for (const name of ['plan-chatgpt', 'export-chatgpt', 'import-chatgpt']) {
    const cmd = await readFile(path.join(root, 'commands', `${name}.toml`), 'utf8');
    assert.match(cmd, /description\s*=/);
    assert.match(cmd, /prompt\s*=/);
    assert.match(cmd, /\{\{args\}\}/);

    const pluginSkill = await readFile(path.join(root, 'plugins', 'gemini', 'skills', name, 'SKILL.md'));
    const rootSkill = await readFile(path.join(root, 'skills', name, 'SKILL.md'));
    assert.deepEqual(rootSkill, pluginSkill, `root skills/${name}/SKILL.md is stale`);
  }
});

test('Codex documentation provides an explicit local marketplace install flow', async () => {
  const readme = await readFile(path.join(root, 'plugins', 'codex', 'README.md'), 'utf8');
  assert.match(readme, /codex plugin marketplace add/);
  assert.match(readme, /codex plugin add relay@relay/);
});

test('release package includes verification scripts and architecture documentation', async () => {
  const pkg = await readJson('package.json');
  assert.ok(pkg.files.includes('assets'));
  assert.ok(pkg.files.includes('scripts'));
  assert.ok(pkg.files.includes('docs/architecture.md'));
  assert.ok(pkg.files.includes('docs/user-guide.md'));
  assert.ok(pkg.files.includes('docs/marketplace-publishing.md'));
  assert.ok(pkg.files.includes('docs/releases/v0.2.0.md'));
  assert.ok(pkg.files.includes('docs/releases/v0.3.5.md'));
  assert.ok(pkg.files.includes('docs/releases/v1.0.0.md'));
  assert.ok(pkg.files.includes('CHANGELOG.md'));
  assert.ok(pkg.files.includes('CONTRIBUTING.md'));
  assert.ok(pkg.files.includes('SECURITY.md'));
  assert.ok(pkg.files.includes('gemini-extension.json'));
  assert.ok(pkg.files.includes('commands'));
  assert.ok(pkg.files.includes('skills'));
  assert.ok(pkg.files.includes('docs/superpowers/specs/2026-11-23-gemini-support-design.md'));
});

test('repository ships local marketplace catalogs for both providers', async () => {
  const claudeMarket = await readJson('.claude-plugin/marketplace.json');
  assert.equal(claudeMarket.name, 'relay');
  assert.equal(claudeMarket.plugins[0].name, 'relay');
  assert.equal(claudeMarket.plugins[0].source, './plugins/claude-code');

  const codexMarket = await readJson('.agents/plugins/marketplace.json');
  assert.equal(codexMarket.name, 'relay');
  assert.equal(codexMarket.plugins[0].name, 'relay');
  assert.equal(codexMarket.plugins[0].source.source, 'local');
  assert.equal(codexMarket.plugins[0].source.path, './plugins/codex');
});

test('protocol, example, license, and user documentation ship with the package', async () => {
  const required = [
    '.claude-plugin/marketplace.json',
    '.agents/plugins/marketplace.json',
    '.agents/plugins.json',
    'gemini-extension.json',
    'assets/logo.svg',
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'LICENSE',
    'docs/user-guide.md',
    'docs/marketplace-publishing.md',
    'docs/releases/v1.0.0.md',
    'protocol/TASK-CAPSULE-v1.md',
    'protocol/RESULT-CAPSULE-v1.md',
    'examples/delegation.example.json',
    'plugins/claude-code/README.md',
    'plugins/codex/README.md',
    'plugins/gemini/README.md',
    'docs/releases/v0.2.0.md'
  ];
  for (const relative of required) {
    const content = await readFile(path.join(root, relative), 'utf8');
    assert.ok(content.trim().length > 50, `${relative} must contain substantive documentation`);
  }

  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /Gemini/);
  assert.match(readme, /plan-chatgpt/);
  assert.match(readme, /gemini extensions install/);
  assert.match(readme, /agy plugin install/);

  const architecture = await readFile(path.join(root, 'docs', 'architecture.md'), 'utf8');
  assert.match(architecture, /Gemini/);
  assert.match(architecture, /plan-chatgpt/);

  const example = await readJson('examples/delegation.example.json');
  assert.ok(example.objective);
  assert.ok(example.work_unit);
  assert.ok(example.files && typeof example.files === 'object');
  assert.ok(Array.isArray(example.files.editable) && example.files.editable.length > 0);
  assert.ok(Array.isArray(example.editable_scope) && example.editable_scope.length > 0);
  assert.ok(Array.isArray(example.acceptance_criteria) && example.acceptance_criteria.length > 0);
});

test('protocol documentation describes schema, integrity, statuses, privacy, and evidence contracts', async () => {
  const taskProtocol = await readFile(path.join(root, 'protocol/TASK-CAPSULE-v1.md'), 'utf8');
  const resultProtocol = await readFile(path.join(root, 'protocol/RESULT-CAPSULE-v1.md'), 'utf8');
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');

  assert.match(taskProtocol, /schema_version/);
  assert.match(taskProtocol, /privacy/i);
  assert.match(resultProtocol, /schema_version/);
  assert.match(resultProtocol, /sha256/);
  assert.match(resultProtocol, /size_bytes/);
  assert.match(resultProtocol, /complete.*partial.*blocked.*research-only/s);
  assert.match(resultProtocol, /worker claims/i);
  assert.match(resultProtocol, /local evidence/i);
  assert.match(resultProtocol, /REPORT\.md/);
  assert.match(readme, /--max-tokens/);
  assert.match(readme, /acceptance criteria/i);
});

test('v0.2 documentation records the shipped safety boundaries and deferred transport', async () => {
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  const architecture = await readFile(path.join(root, 'docs', 'architecture.md'), 'utf8');
  const release = await readFile(path.join(root, 'docs', 'releases', 'v0.2.0.md'), 'utf8');
  for (const content of [readme, architecture, release]) {
    assert.match(content, /(external|outside).{0,40}staging/i);
    assert.match(content, /privacy/i);
    assert.match(content, /(block|confirmation)/i);
    assert.match(content, /schema.{0,20}1\.1/i);
    assert.match(content, /receipt/i);
    assert.match(content, /follow-up/i);
    assert.match(content, /integrate.{0,40}confirm/i);
  }
  assert.match(release, /manual file upload/i);
  assert.match(release, /automatic (API|transport).*(deferred|outside)/is);
  assert.match(release, /OS-level sandboxing.*deferred/is);
  assert.match(release, /same-volume fallback/i);
});

test('experimental browser delegation is a Claude Code only, user-invoked, caution-gated skill', async () => {
  const skill = await readFile(path.join(root, 'plugins', 'claude-code', 'skills', 'delegate-chatgpt-browser', 'SKILL.md'), 'utf8');
  assert.match(skill, /name: delegate-chatgpt-browser/);
  assert.match(skill, /disable-model-invocation: true/);
  assert.match(skill, /EXPERIMENTAL/);
  assert.match(skill, /Terms of Use/);
  assert.match(skill, /explicit yes/);
  assert.match(skill, /Never enter credentials/);
  await assert.rejects(readFile(path.join(root, 'plugins', 'codex', 'skills', 'delegate-chatgpt-browser', 'SKILL.md'), 'utf8'), { code: 'ENOENT' });
});
