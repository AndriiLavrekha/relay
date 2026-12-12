import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../src/process.mjs';

export function checkCommands(help) {
  const commands = [
    'export', 'import', 'task show', 'review', 'follow-up', 'integrate', 'recover', 'cleanup',
    'inspect-task', 'inspect-result', 'validate', 'status', 'metrics', 'metrics note', 'metrics collect', 'version',
  ];
  for (const command of commands) {
    assert.match(help, new RegExp(`^\\s*relay ${command}(?:\\s|$)`, 'm'), `Missing CLI command: ${command}`);
  }
}

export function checkLinks(guide, text, files, guides = new Map()) {
  for (const [, href] of text.matchAll(/\]\(([^\s)]+)/g)) {
    if (/^(?:[a-z]+:|\/\/)/i.test(href)) continue;
    const [file, fragment] = href.split('#');
    const target = file ? path.posix.join(path.posix.dirname(guide), decodeURIComponent(file.split('?')[0])) : guide;
    assert.ok(files.includes(target) || (target.endsWith('/') && files.some((file) => file.startsWith(target))),
      `${guide} links to missing package entry ${href}`);
    if (fragment && guides.has(target)) {
      // shortcut: the guides use unique ATX headings, adopt a Markdown parser if anchor formats expand.
      const anchors = [...guides.get(target).matchAll(/^#{1,6} (.+)$/gm)]
        .map(([, heading]) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replaceAll(' ', '-'));
      assert.ok(anchors.includes(decodeURIComponent(fragment)), `${guide} links to missing heading ${href}`);
    }
  }
}

export async function installPackage(projectRoot, destination) {
  const npmCli = process.env.npm_execpath ?? (process.platform === 'win32' && path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'));
  const npm = (args, cwd) => npmCli ? runProcess(process.execPath, [npmCli, ...args], { cwd }) : runProcess('npm', args, { cwd });
  const packed = await npm(['pack', '--ignore-scripts', '--json', '--pack-destination', destination], projectRoot);
  const [tarball] = JSON.parse(packed.stdout);
  const files = tarball.files.map(({ path }) => path.replaceAll('\\', '/'));
  assert.ok(!files.some((file) => /^(?:project-progress|\.relay|\.agent-task-bridge|bench\/results)\//.test(file)), 'Local data in package');
  await npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', '--prefix', destination, path.join(destination, tarball.filename)], destination);
  const installed = path.join(destination, 'node_modules', tarball.name);
  await access(path.join(destination, 'node_modules', '.bin', process.platform === 'win32' ? 'relay.cmd' : 'relay'));
  const guides = new Map();
  for (const guide of files.filter((file) => file.endsWith('.md'))) {
    guides.set(guide, await readFile(path.join(installed, guide), 'utf8'));
  }
  for (const [guide, text] of guides) checkLinks(guide, text, files, guides);
  return installed;
}
