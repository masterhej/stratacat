import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, cpSync, writeFileSync, readFileSync, existsSync, readlinkSync, readdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const repository = resolve(import.meta.dirname, '../..');
const sizes = [16, 22, 24, 32, 48, 64, 128, 256];

function copyLauncher(repo) {
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  for (const file of ['stratacat.sh', 'brandbrowser.sh', 'scripts/common.sh']) {
    copyFileSync(join(repository, file), join(repo, file));
  }
}

function launchEnv(root, bin) {
  return {
    HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), PATH: bin,
  };
}

function linkCommands(bin, commands) {
  for (const command of commands) {
    const result = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', command], { encoding: 'utf8' });
    assert.equal(result.status, 0, `missing test prerequisite ${command}`);
    symlinkSync(result.stdout.trim(), join(bin, command));
  }
}

function seedBranding(dest) {
  const real = join(repository, 'overlay/browser/branding/stratacat');
  const legacy = join(repository, 'overlay/browser/branding/brandbrowser');
  if (existsSync(real)) {
    cpSync(real, dest, { recursive: true });
    return;
  }
  if (existsSync(legacy)) {
    cpSync(legacy, dest, { recursive: true });
    return;
  }
  mkdirSync(join(dest, 'content'), { recursive: true });
  for (const size of sizes) {
    writeFileSync(join(dest, `default${size}.png`), `png-${size}`);
  }
  writeFileSync(join(dest, 'content/about-logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
}

test('installs and refreshes desktop integration in an isolated environment', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-desktop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const data = join(root, 'data');
  const cache = join(root, 'cache');
  const bin = join(root, 'bin');
  const log = join(root, 'calls');
  for (const dir of [repo, home, data, cache, bin, join(repo, 'packaging'), join(repo, 'overlay/browser/branding')]) mkdirSync(dir, { recursive: true });
  copyLauncher(repo);
  copyFileSync(join(repository, 'packaging/stratacat.desktop'), join(repo, 'packaging/stratacat.desktop'));
  const overlay = join(repo, 'overlay/browser/branding/stratacat');
  seedBranding(overlay);
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'install', 'mktemp', 'chmod', 'mv', 'rm', 'touch', 'cmp', 'uname']);
  for (const command of ['gtk-update-icon-cache', 'update-desktop-database', 'kbuildsycoca6', 'dbus-send']) {
    writeFileSync(join(bin, command), `#!/bin/bash\nprintf '%s\\n' '${command} '"$*" >> "$TEST_LOG"\n`, { mode: 0o755 });
  }
  const env = { ...launchEnv(root, bin), CDPATH: '.', TEST_LOG: log, DBUS_SESSION_BUS_ADDRESS: 'test:address' };
  const run = (...args) => {
    const result = spawnSync(join(bin, 'bash'), ['repo/brandbrowser.sh', ...args], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
  };
  const staleCache = join(cache, 'icon-cache.kcache');
  writeFileSync(staleCache, 'stale');
  mkdirSync(join(data, 'applications'), { recursive: true });
  writeFileSync(join(data, 'applications/brand-browser.desktop'), 'obsolete\n');
  run('--install-desktop');
  const icons = join(data, 'icons/hicolor');
  for (const size of sizes) {
    assert.deepEqual(readFileSync(join(icons, `${size}x${size}/apps/stratacat.png`)), readFileSync(join(overlay, `default${size}.png`)));
  }
  assert.deepEqual(readFileSync(join(icons, 'scalable/apps/stratacat.svg')), readFileSync(join(overlay, 'content/about-logo.svg')));
  const template = readFileSync(join(repo, 'packaging/stratacat.desktop'), 'utf8');
  const expected = template.replace(/^Exec=stratacat/gm, `Exec="${join(repo, 'stratacat.sh')}"`);
  assert.equal(readFileSync(join(data, 'applications/stratacat.desktop'), 'utf8'), expected);
  assert.equal(existsSync(join(data, 'applications/brand-browser.desktop')), false);
  assert.equal(existsSync(staleCache), false);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.includes(`gtk-update-icon-cache -f -t -q ${icons}`));
  assert.ok(calls.includes(`update-desktop-database ${join(data, 'applications')}`));
  assert.ok(calls.includes('kbuildsycoca6 --noincremental'));
  for (let group = 0; group < 6; group++) assert.ok(calls.includes(`dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged int32:${group}`));

  const obj = join(repo, 'build/cached-source/obj-brand-browser');
  const browser = join(obj, 'dist/bin/stratacat');
  mkdirSync(join(obj, 'dist/bin'), { recursive: true });
  writeFileSync(join(repo, 'build/latest-obj-dir'), obj + '\n');
  writeFileSync(browser, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(icons, '48x48/apps/stratacat.png'), 'outdated');
  run();
  assert.deepEqual(readFileSync(join(icons, '48x48/apps/stratacat.png')), readFileSync(join(overlay, 'default48.png')));

  const desktop = join(data, 'applications/stratacat.desktop');
  writeFileSync(desktop, expected.replaceAll(join(repo, 'stratacat.sh'), '/old/checkout/stratacat.sh'));
  run();
  assert.equal(readFileSync(desktop, 'utf8'), expected);

  rmSync(join(bin, 'cmp'));
  run();

  rmSync(desktop);
  mkdirSync(desktop);
  const legacyDesktop = join(data, 'applications/brand-browser.desktop');
  writeFileSync(legacyDesktop, 'keep until publication succeeds');
  const failed = spawnSync(join(bin, 'bash'), ['repo/stratacat.sh', '--install-desktop'], { cwd: root, env, encoding: 'utf8' });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Could not publish the desktop entry/);
  assert.equal(readFileSync(legacyDesktop, 'utf8'), 'keep until publication succeeds');
});

test('concurrent launches share a verified extraction and keep prior digest directories', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-extraction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const payload = join(root, 'payload');
  const dist = join(repo, 'dist');
  for (const dir of [bin, dist, join(payload, 'stratacat', 'browser')]) {
    mkdirSync(dir, { recursive: true });
  }
  copyLauncher(repo);
  linkCommands(bin, ['bash', 'cp', 'dirname', 'flock', 'ln', 'mkdir', 'mktemp', 'mv', 'rm', 'touch', 'uname', 'tar', 'xz', 'sha256sum']);

  const env = launchEnv(root, bin);
  const arch = execFileSync(join(bin, 'uname'), ['-m'], { env, encoding: 'utf8' }).trim();
  const tarball = join(dist, `stratacat-1.2.1-linux-${arch}.tar.xz`);
  const sums = join(dist, 'SHA256SUMS');
  const marker = join(dist, 'app', 'stratacat', 'browser', '.purgecaches');
  const pack = version => {
    writeFileSync(join(payload, 'stratacat', 'stratacat'), `#!/bin/bash\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
    execFileSync(join(bin, 'tar'), ['-cJf', tarball, '-C', payload, 'stratacat'], { env });
  };
  const launch = () => execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' }).trim();

  pack('first');
  const checksum = () => createHash('sha256').update(readFileSync(tarball)).digest('hex');
  const firstTree = join(dist, `app-${checksum()}`);
  writeFileSync(sums, `${checksum()}  ${tarball.split('/').at(-1)}\n`);
  const launchAsync = () => promisify(execFile)(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  const launched = await Promise.all([launchAsync(), launchAsync()]);
  assert.deepEqual(launched.map(({ stdout }) => stdout.trim()), ['first', 'first']);
  assert.ok(existsSync(marker));

  rmSync(marker);
  rmSync(sums);
  assert.equal(launch(), 'first');
  assert.equal(existsSync(marker), false);

  pack('updated');
  writeFileSync(sums, `${'0'.repeat(64)}  ${tarball.split('/').at(-1)}\n`);
  const rejected = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /SHA-256 mismatch/);
  assert.equal(rejected.stdout, '');
  assert.equal(existsSync(join(dist, `app-${checksum()}`)), false);

  writeFileSync(sums, `${checksum()}  ${tarball.split('/').at(-1)}\n`);
  assert.equal(launch(), 'updated');
  assert.ok(existsSync(marker));
  assert.ok(existsSync(join(firstTree, 'stratacat/stratacat')));
});

test('stratacat.sh auto-migrates a legacy brandbrowser profile once', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const legacy = join(config, 'mozilla/brandbrowser/profile');
  const dest = join(config, 'mozilla/stratacat');
  const migrated = join(dest, 'profile');
  mkdirSync(home, { recursive: true });
  mkdirSync(legacy, { recursive: true });
  mkdirSync(dest, { recursive: true });
  mkdirSync(join(repo, 'build/obj-stratacat/dist/bin'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(legacy, 'compatibility.ini'), 'stale-compat');
  mkdirSync(join(legacy, 'startupCache'));
  writeFileSync(join(legacy, 'startupCache/cache.txt'), 'stale-cache');
  writeFileSync(join(legacy, 'prefs.js'), 'user_pref("ok", true);\n');
  copyLauncher(repo);
  const browser = join(repo, 'build/obj-stratacat/dist/bin/stratacat');
  writeFileSync(browser, "#!/bin/bash\nprintf '%s\\n' migrated\n", { mode: 0o755 });
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'uname', 'cp', 'flock', 'realpath', 'stat']);

  const env = { ...launchEnv(root, bin), XDG_CONFIG_HOME: config };
  const launch = (...args) => execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh'), ...args], { env, encoding: 'utf8' }).trim();
  rmSync(join(bin, 'realpath'));
  const missingTool = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  assert.equal(missingTool.status, 0, missingTool.stderr);
  assert.match(missingTool.stderr, /automatic profile migration skipped.*realpath/);
  assert.equal(existsSync(migrated), false);
  const explicit = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh'), '--migrate-legacy'], { env, encoding: 'utf8' });
  assert.notEqual(explicit.status, 0);
  assert.match(explicit.stderr, /Install realpath before running --migrate-legacy/);
  linkCommands(bin, ['realpath']);
  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(migrated, 'prefs.js'), 'utf8'), 'user_pref("ok", true);\n');
  assert.equal(existsSync(join(migrated, 'compatibility.ini')), false);
  assert.equal(existsSync(join(migrated, 'startupCache')), false);
  assert.equal(readFileSync(join(legacy, 'compatibility.ini'), 'utf8'), 'stale-compat');
  assert.equal(existsSync(join(legacy, 'startupCache/cache.txt')), true);
  assert.equal(readdirSync(join(config, 'mozilla')).some(name => name.startsWith('stratacat.migrating.')), false);

  writeFileSync(join(migrated, 'prefs.js'), 'user_pref("kept", true);\n');
  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(migrated, 'prefs.js'), 'utf8'), 'user_pref("kept", true);\n');

  const mozLegacy = join(home, '.mozilla/brandbrowser');
  mkdirSync(mozLegacy, { recursive: true });
  writeFileSync(join(mozLegacy, 'prefs.js'), 'legacy-home');
  writeFileSync(join(mozLegacy, 'compatibility.ini'), 'home-stale');
  const isolated = join(root, 'isolated-profile');
  assert.equal(launch('--profile', isolated), 'migrated');
  assert.equal(launch('--profile=' + isolated), 'migrated');
  assert.equal(launch('-profile', isolated), 'migrated');
  assert.equal(existsSync(join(home, '.mozilla/stratacat')), false);
  assert.equal(launch(), 'migrated');
  assert.equal(readFileSync(join(home, '.mozilla/stratacat/prefs.js'), 'utf8'), 'legacy-home');
  assert.equal(existsSync(join(home, '.mozilla/stratacat/compatibility.ini')), false);
  assert.equal(readFileSync(join(mozLegacy, 'prefs.js'), 'utf8'), 'legacy-home');
});

test('stratacat.sh replaces a harmless stub, strips profile locks, and rebinds the default profile', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-rebind-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const legacyRoot = join(config, 'mozilla/brandbrowser');
  const destRoot = join(config, 'mozilla/stratacat');
  const prof0 = join(legacyRoot, 'aaaa.default');
  const prof1 = join(legacyRoot, 'bbbb.default-esr');
  for (const dir of [home, prof0, prof1, join(destRoot, 'firefox-mpris'), join(repo, 'build/obj-stratacat/dist/bin'), bin]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(legacyRoot, 'installs.ini'), '[OLDHASH1234]\nDefault=bbbb.default-esr\nLocked=1\n');
  writeFileSync(
    join(legacyRoot, 'profiles.ini'),
    '[InstallOLDHASH1234]\nDefault=bbbb.default-esr\nLocked=1\n\n[Profile0]\nName=default\nIsRelative=1\nPath=aaaa.default\nDefault=1\n\n[Profile1]\nName=default-esr\nIsRelative=1\nPath=bbbb.default-esr\n\n[General]\nStartWithLastProfile=1\nVersion=2\n',
  );
  writeFileSync(join(prof1, 'compatibility.ini'), '[Compatibility]\nLastVersion=153.8.0\nLastPlatformDir=/old/brand-browser\n');
  writeFileSync(join(prof1, 'prefs.js'), 'user_pref("keep", true);\n');
  mkdirSync(join(prof1, 'nested/startupCache'), { recursive: true });
  writeFileSync(join(prof1, 'nested/startupCache/cache.txt'), 'nested data');
  writeFileSync(join(prof1, 'nested/lock'), 'nested data');
  const staleLock = '127.0.1.1:+999999999';
  symlinkSync(staleLock, join(legacyRoot, 'lock'));
  symlinkSync(staleLock, join(prof1, 'lock'));
  writeFileSync(join(prof1, '.parentlock'), '');
  copyLauncher(repo);
  const browser = join(repo, 'build/obj-stratacat/dist/bin/stratacat');
  writeFileSync(browser, "#!/bin/bash\nprintf '%s\\n' rebound\n", { mode: 0o755 });
  linkCommands(bin, ['bash', 'dirname', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'uname', 'cp', 'flock', 'realpath', 'readlink', 'stat']);

  const env = { ...launchEnv(root, bin), XDG_CONFIG_HOME: config };
  const launch = () => spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  writeFileSync(join(destRoot, 'user-data'), 'keep the existing profile directory');
  const nonempty = launch();
  assert.equal(nonempty.status, 0, nonempty.stderr);
  assert.match(nonempty.stderr, /skipping automatic migration.*--migrate-legacy/);
  assert.equal(readFileSync(join(destRoot, 'user-data'), 'utf8'), 'keep the existing profile directory');
  assert.equal(existsSync(join(destRoot, 'profiles.ini')), false);
  rmSync(join(destRoot, 'user-data'));

  const locked = spawnSync(join(bin, 'flock'), ['-x', join(prof1, '.parentlock'), join(bin, 'bash'), join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  assert.equal(locked.status, 0, locked.stderr);
  assert.match(locked.stderr, /Profile is locked/);
  assert.equal(existsSync(join(destRoot, 'profiles.ini')), false);

  const { status, stdout, stderr } = launch();
  assert.equal(status, 0, stderr);
  const out = stdout.trim();
  assert.equal(out, 'rebound');

  assert.equal(existsSync(join(destRoot, 'installs.ini')), false, 'stale installs.ini is dropped');
  assert.equal(existsSync(join(legacyRoot, 'installs.ini')), true, 'original backup stays untouched');
  const reboundIni = readFileSync(join(destRoot, 'profiles.ini'), 'utf8');
  assert.doesNotMatch(reboundIni, /\[InstallOLDHASH1234\]/);
  assert.match(reboundIni, /\[Profile1\][\s\S]*Path=bbbb\.default-esr[\s\S]*Default=1/);
  assert.doesNotMatch(reboundIni, /\[Profile0\][\s\S]*Default=1[\s\S]*\[Profile1\]/);
  const compat = readFileSync(join(destRoot, 'bbbb.default-esr/compatibility.ini'), 'utf8');
  assert.equal(compat, '[Compatibility]\nLastVersion=0\n');
  assert.equal(readFileSync(join(destRoot, 'bbbb.default-esr/prefs.js'), 'utf8'), 'user_pref("keep", true);\n');
  assert.ok(!readdirSync(destRoot).includes('lock'), 'the dangling root lock is removed');
  assert.deepEqual(readdirSync(join(destRoot, 'bbbb.default-esr')).sort(), ['compatibility.ini', 'nested', 'prefs.js']);
  assert.equal(readFileSync(join(destRoot, 'bbbb.default-esr/nested/startupCache/cache.txt'), 'utf8'), 'nested data');
  assert.equal(readFileSync(join(destRoot, 'bbbb.default-esr/nested/lock'), 'utf8'), 'nested data');
  assert.equal(readlinkSync(join(legacyRoot, 'lock')), staleLock);
  assert.equal(readlinkSync(join(prof1, 'lock')), staleLock);
  assert.ok(existsSync(join(prof1, '.parentlock')));
  assert.equal(existsSync(join(destRoot, 'firefox-mpris')), false);
  assert.deepEqual(readdirSync(join(config, 'mozilla')).sort(), ['brandbrowser', 'stratacat']);

  const secondLaunch = launch();
  assert.equal(secondLaunch.status, 0, secondLaunch.stderr);
  assert.equal(secondLaunch.stdout.trim(), 'rebound');
  assert.equal(secondLaunch.stderr, '');

  rmSync(destRoot, { recursive: true });
  symlinkSync(legacyRoot, destRoot);
  const linkedDest = launch();
  assert.equal(linkedDest.status, 0, linkedDest.stderr);
  assert.match(linkedDest.stderr, /skipping automatic migration.*--migrate-legacy/);
  assert.equal(readlinkSync(destRoot), legacyRoot);
  rmSync(destRoot);

  writeFileSync(join(legacyRoot, 'installs.ini'), '[OLDHASH1234]\nDefault=missing\n');
  const legacyIni = readFileSync(join(legacyRoot, 'profiles.ini'), 'utf8');
  writeFileSync(join(legacyRoot, 'profiles.ini'), legacyIni.replace('Default=bbbb.default-esr', 'Default=missing'));
  const fallback = launch();
  assert.equal(fallback.status, 0, fallback.stderr);
  const [profile0, profile1] = readFileSync(join(destRoot, 'profiles.ini'), 'utf8').split('[Profile1]');
  assert.match(profile0, /Path=aaaa\.default\nDefault=1/);
  assert.doesNotMatch(profile1, /Default=1/);

  rmSync(destRoot, { recursive: true });
  symlinkSync(home, join(legacyRoot, 'external-profile'));
  writeFileSync(join(legacyRoot, 'profiles.ini'), '[Profile0]\nIsRelative=1\nPath=external-profile\n');
  const external = launch();
  assert.equal(external.status, 0, external.stderr);
  assert.match(external.stderr, /Cannot migrate external profile path/);
  assert.equal(existsSync(destRoot), false);
});

test('stratacat.sh --migrate-legacy backs up and reimports without launching', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-force-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const mozilla = join(config, 'mozilla');
  const legacy = join(mozilla, 'brandbrowser');
  const dest = join(mozilla, 'stratacat');
  const browserDir = join(repo, 'build/obj-stratacat/dist/bin');
  for (const dir of [home, bin, join(legacy, 'profile'), join(dest, 'profile'), browserDir]) {
    mkdirSync(dir, { recursive: true });
  }
  const profiles = '[Profile0]\nName=default\nIsRelative=1\nPath=profile\nDefault=1\n';
  writeFileSync(join(legacy, 'profiles.ini'), profiles);
  writeFileSync(join(legacy, 'profile/prefs.js'), 'legacy prefs');
  writeFileSync(join(dest, 'profiles.ini'), '# Current profiles\n');
  writeFileSync(join(dest, 'profile/prefs.js'), 'current prefs');
  writeFileSync(join(browserDir, 'stratacat'), '#!/bin/bash\nexit 99\n', { mode: 0o755 });
  copyLauncher(repo);
  linkCommands(bin, ['bash', 'cp', 'date', 'dirname', 'flock', 'mkdir', 'mktemp', 'mv', 'realpath', 'rm', 'stat']);

  const env = { ...launchEnv(root, bin), XDG_CONFIG_HOME: config };
  const output = execFileSync(join(bin, 'bash'), [join(repo, 'stratacat.sh'), '--migrate-legacy'], { env, encoding: 'utf8' });
  const backups = readdirSync(mozilla).filter(name => name.startsWith('stratacat.backup.'));
  assert.equal(backups.length, 1);
  assert.match(backups[0], /^stratacat\.backup\.\d{8}-\d{6}\.\d+$/);
  const backup = join(mozilla, backups[0]);
  assert.ok(output.includes(backup), 'the command reports the backup path');
  assert.equal(readFileSync(join(backup, 'profiles.ini'), 'utf8'), '# Current profiles\n');
  assert.equal(readFileSync(join(backup, 'profile/prefs.js'), 'utf8'), 'current prefs');
  assert.equal(readFileSync(join(dest, 'profile/prefs.js'), 'utf8'), 'legacy prefs');
  assert.match(readFileSync(join(dest, 'profiles.ini'), 'utf8'), /Default=1/);
  assert.equal(readFileSync(join(legacy, 'profiles.ini'), 'utf8'), profiles);
  assert.equal(readFileSync(join(legacy, 'profile/prefs.js'), 'utf8'), 'legacy prefs');
});

test('stratacat.sh exports MOZ_LEGACY_PROFILES=1 and promotes populated dedicated profiles over empty stubs', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-stable-profile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const config = join(root, 'xdg-config');
  const bin = join(root, 'bin');
  const dest = join(config, 'mozilla/stratacat');
  const emptyStub = join(dest, 'aaaa.default');
  const realProfile = join(dest, 'bbbb.default-default');
  const browserDir = join(repo, 'build/obj-stratacat/dist/bin');
  for (const dir of [home, bin, emptyStub, realProfile, browserDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(realProfile, 'brands.sqlite'), 'real catalog');
  writeFileSync(join(dest, 'installs.ini'), '[OLDHASH1]\nDefault=bbbb.default-default\nLocked=1\n');
  writeFileSync(
    join(dest, 'profiles.ini'),
    '[InstallOLDHASH1]\nDefault=bbbb.default-default\nLocked=1\n\n[Profile0]\nName=default\nIsRelative=1\nPath=aaaa.default\nDefault=1\n\n[Profile1]\nName=default-default\nIsRelative=1\nPath=bbbb.default-default\n\n[General]\nStartWithLastProfile=1\nVersion=2\n',
  );
  copyLauncher(repo);
  writeFileSync(
    join(browserDir, 'stratacat'),
    "#!/bin/bash\nprintf 'MOZ_LEGACY_PROFILES=%s\\n' \"${MOZ_LEGACY_PROFILES:-}\"\n",
    { mode: 0o755 },
  );
  linkCommands(bin, ['bash', 'dirname', 'flock', 'mkdir', 'mktemp', 'mv', 'realpath', 'readlink', 'rm', 'stat', 'uname']);

  const env = { ...launchEnv(root, bin), XDG_CONFIG_HOME: config };
  const first = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), 'MOZ_LEGACY_PROFILES=1');
  const updated = readFileSync(join(dest, 'profiles.ini'), 'utf8');
  assert.match(updated, /\[Profile1\][\s\S]*Path=bbbb\.default-default\nDefault=1/);
  assert.doesNotMatch(updated, /\[Profile0\][\s\S]*Default=1[\s\S]*\[Profile1\]/);

  // Once Default=1 points at a populated profile, never override it even if installs.ini disagrees.
  const thirdProfile = join(dest, 'cccc.default-default-1');
  mkdirSync(thirdProfile, { recursive: true });
  writeFileSync(join(thirdProfile, 'brands.sqlite'), 'newer empty');
  writeFileSync(join(dest, 'installs.ini'), '[NEWHASH2]\nDefault=cccc.default-default-1\nLocked=1\n');
  const second = spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], { env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), 'MOZ_LEGACY_PROFILES=1');
  assert.match(readFileSync(join(dest, 'profiles.ini'), 'utf8'), /Path=bbbb\.default-default\nDefault=1/);
});

test('stratacat.sh prefers newer local builds over stale tarballs and honors explicit overrides', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stratacat-precedence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const payload = join(root, 'payload');
  const dist = join(repo, 'dist');
  const objDir = join(repo, 'build/obj-stratacat');
  const localBinDir = join(objDir, 'dist/bin');
  const localBrowserDir = join(localBinDir, 'browser');
  const altObjDir = join(root, 'alt-obj');
  const altBinDir = join(altObjDir, 'dist/bin');
  for (const dir of [
    bin,
    dist,
    join(payload, 'stratacat/browser'),
    join(payload, 'stratacat/icons/hicolor/48x48/apps'),
    localBrowserDir,
    altBinDir,
    join(repo, 'packaging'),
    join(repo, 'overlay/browser/branding'),
    join(root, 'home'),
    join(root, 'data'),
    join(root, 'cache'),
    join(root, 'config'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  copyLauncher(repo);
  copyFileSync(join(repository, 'packaging/stratacat.desktop'), join(repo, 'packaging/stratacat.desktop'));
  const overlay = join(repo, 'overlay/browser/branding/stratacat');
  seedBranding(overlay);
  linkCommands(bin, ['bash', 'chmod', 'cmp', 'cp', 'dirname', 'flock', 'install', 'ln', 'mkdir', 'mktemp', 'mv', 'rm', 'touch', 'uname', 'tar', 'xz', 'sha256sum']);

  const env = launchEnv(root, bin);
  const arch = execFileSync(join(bin, 'uname'), ['-m'], { env, encoding: 'utf8' }).trim();
  const tarball = join(dist, `stratacat-1.2.1-linux-${arch}.tar.xz`);
  const sums = join(dist, 'SHA256SUMS');
  const pointer = join(repo, 'build/latest-obj-dir');
  const localExe = join(localBinDir, 'stratacat');
  const localPlatform = join(localBinDir, 'platform.ini');
  const altExe = join(altBinDir, 'stratacat');

  writeFileSync(localExe, "#!/bin/bash\nprintf 'local\\n'\n", { mode: 0o755 });
  writeFileSync(localPlatform, '[Build]\nBuildID=20261212073200\n');
  writeFileSync(pointer, `${objDir}\n`);
  writeFileSync(altExe, "#!/bin/bash\nprintf 'override\\n'\n", { mode: 0o755 });

  writeFileSync(join(payload, 'stratacat/stratacat'), "#!/bin/bash\nprintf 'packaged\\n'\n", { mode: 0o755 });
  writeFileSync(join(payload, 'stratacat/icons/hicolor/48x48/apps/stratacat.png'), 'stale-packaged-icon');
  execFileSync(join(bin, 'tar'), ['-cJf', tarball, '-C', payload, 'stratacat'], { env });
  const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex');
  const validSums = `${digest}  ${tarball.split('/').at(-1)}\n`;
  writeFileSync(sums, validSums);

  const setTime = (path, seconds) => utimesSync(path, seconds, seconds);
  const setLocalTimes = (seconds) => {
    for (const p of [localExe, localPlatform, localBrowserDir, pointer]) setTime(p, seconds);
  };
  const launch = (extraEnv = {}) => spawnSync(join(bin, 'bash'), [join(repo, 'stratacat.sh')], {
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
  });

  // 1. Packaged tarball newer than local build -> launches verified packaged tarball.
  setLocalTimes(1_700_000_000);
  setTime(tarball, 1_700_000_100);
  let res = launch();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'packaged');
  assert.equal(res.stderr, '');
  const installedIcon = join(root, 'data/icons/hicolor/48x48/apps/stratacat.png');
  assert.equal(readFileSync(installedIcon, 'utf8'), 'stale-packaged-icon');

  // 2. Local --faster build updates platform.ini / latest-obj-dir (while stratacat binary stays older) ->
  //    prefers local build, does not extract stale tarball, and refreshes icons from overlay branding.
  writeFileSync(sums, `${'0'.repeat(64)}  ${tarball.split('/').at(-1)}\n`);
  setTime(localPlatform, 1_700_000_200);
  setTime(pointer, 1_700_000_200);
  res = launch();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'local');
  assert.equal(res.stderr, '');
  assert.deepEqual(readFileSync(installedIcon), readFileSync(join(overlay, 'default48.png')));

  // 3. Explicit STRATACAT_USE_PACKAGED=1 forces packaged tarball even when local build is newer.
  writeFileSync(sums, validSums);
  res = launch({ STRATACAT_USE_PACKAGED: '1' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'packaged');

  // 4. Explicit STRATACAT_OBJ_DIR forces that local build even when packaged tarball is newer.
  setTime(altExe, 1_700_000_000);
  setTime(tarball, 1_700_000_300);
  res = launch({ STRATACAT_OBJ_DIR: altObjDir });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'override');

  // 5. Combining conflicting overrides fails fast.
  res = launch({ STRATACAT_OBJ_DIR: altObjDir, STRATACAT_USE_PACKAGED: '1' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Cannot combine STRATACAT_USE_PACKAGED=1/);

  // 6. Without flock: newer local build launches cleanly without warning; older local build warns.
  rmSync(join(bin, 'flock'));
  setLocalTimes(1_700_000_400);
  res = launch();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'local');
  assert.equal(res.stderr, '');

  setLocalTimes(1_700_000_000);
  res = launch();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), 'local');
  assert.match(res.stderr, /Install flock to use the packaged browser/);

  // 7. STRATACAT_USE_PACKAGED=1 fails clearly when the packaged tarball is absent.
  linkCommands(bin, ['flock']);
  rmSync(tarball);
  res = launch({ STRATACAT_USE_PACKAGED: '1' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Packaged browser not found/);
});
