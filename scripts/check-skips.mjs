// Dynamic skips indicate a missing CI fixture, even if they are fine on a developer checkout.
const platformExclusions = new Set(process.platform === 'win32' ? [
  'loadLifecycle refuses a symlinked .relay storage root',
  'a symlinked project config is rejected',
  'export refuses a symlinked internal storage root',
  'export rejects selected context reached through a symlink',
  'import quarantines a returned file whose staging path crosses a repository symlink',
  'assertOutsideRepository rejects a symbolic-link staging parent',
] : [
  'resolveStagingParent uses the physical repository drive through a Windows junction alias',
  'resolveStagingParent derives a canonical fallback root on the non-Windows branch',
  'assertOutsideRepository rejects a Windows junction staging parent',
]);

export default async function* checkSkips(source) {
  let unexpected = 0;
  for await (const { type, data } of source) {
    if (type !== 'test:pass' || !data.skip) continue;
    const allowed = data.skip === true && platformExclusions.has(data.name);
    if (!allowed) unexpected++;
    yield `${allowed ? 'Platform exclusion' : 'Unexpected skip'} — ${data.name} (${data.skip === true ? process.platform : data.skip})\n`;
  }
  if (unexpected) throw new Error(`${unexpected} unexpected test skip(s)`);
}
