import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scripts = ['package-deb.sh', 'package-arch.sh', 'package-alpine.sh'].map(file => join(root, 'scripts', file));
const binaries = ['stratacat', 'stratacat-agent', 'stratacat-vpn-bridge'];
const icons = [16, 22, 24, 32, 48, 64, 128, 256].map(size => `${size}x${size}/apps/stratacat.png`);
icons.push('scalable/apps/stratacat.svg');
const documents = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
const agentDocs = ['COOKBOOK.md', 'MCP_CONFIG.md', 'QUICKSTART.md'];
const systemdUnit = '[Unit]\nDescription=Stratacat Headless Local AI Agent Runtime\n';
const run = (file, args, options) => execFileSync(file, args, { encoding: 'utf8', ...options });

test('distro packagers are executable and have valid Bash syntax', () => {
  for (const script of scripts) {
    assert.equal(lstatSync(script).mode & 0o111, 0o111);
    run('bash', ['-n', script]);
    assert.match(run(script, ['--help']), /--tarball PATH.*--output-dir DIR.*--version VER/);
  }
});

test('Arch PKGBUILD and .SRCINFO describe the same Stratacat release', () => {
  const archDir = join(root, 'packaging/arch');
  const fields = {
    pkgdesc: ['Multi-profile privacy browser with per-profile fail-closed VPN and background AI agent'],
    pkgver: ['1.2.1'],
    pkgrel: ['1'],
    url: ['https://cyberfracture.com'],
    arch: ['x86_64'],
    license: ['MPL-2.0'],
    depends: ['gtk3', 'dbus-glib', 'libxt', 'mime-types', 'nss', 'ttf-font', 'alsa-lib', 'libx11', 'libxcb'],
    optdepends: ['openvpn: per-profile OpenVPN namespace routing', 'keepassxc: native messaging password integration'],
    provides: ['stratacat'],
    conflicts: ['stratacat-bin'],
    options: ['!strip', '!debug'],
    source: ['https://github.com/masterhej/stratacat/releases/download/v1.2.1/stratacat-1.2.1-linux-x86_64.tar.xz'],
    sha256sums: null,
    pkgname: ['stratacat'],
  };
  const readRecipe = [
    'source "$1"',
    'shift',
    'declare -F package >/dev/null',
    'for key; do',
    '  declare -n values="$key"',
    '  for value in "${values[@]}"; do printf "%s = %s\\n" "$key" "$value"; done',
    'done',
  ].join('\n');
  const recipeLines = run('bash', ['-euc', readRecipe, 'bash', join(archDir, 'PKGBUILD'), ...Object.keys(fields)]).trim().split('\n');
  const shaLine = recipeLines.find(line => line.startsWith('sha256sums = '));
  assert.match(shaLine ?? '', /^sha256sums = [0-9a-f]{64}$/, 'PKGBUILD pins a 64-hex SHA-256 checksum');
  fields.sha256sums = [shaLine.slice('sha256sums = '.length)];
  const expected = Object.entries(fields).flatMap(([key, values]) => values.map(value => `${key} = ${value}`));
  const srcinfo = readFileSync(join(archDir, '.SRCINFO'), 'utf8').split('\n').map(line => line.trim()).filter(Boolean);
  assert.deepEqual(recipeLines, expected);
  assert.deepEqual(srcinfo, ['pkgbase = stratacat', ...expected]);
});

test('release mozconfigs choose one test policy and scope ThinLTO linker jobs to Linux', () => {
  const linux = 'linux-x86_64';
  const alpine = 'alpine-x86_64';
  for (const target of [linux, alpine, 'macos-arm64', 'macos-x86_64', 'windows-x86_64']) {
    for (const disabled of [false, true]) {
      const options = run('sh', ['-ec', [
        'ac_add_options() { echo "$1"; }',
        'mk_add_options() { :; }',
        '. "$STRATACAT_REPO_DIR/scripts/mozconfig"',
        'echo "$LDFLAGS"',
      ].join('\n')], {
        env: {
          ...process.env, STRATACAT_REPO_DIR: root, STRATACAT_DISABLE_TESTS: disabled ? '1' : '0',
          STRATACAT_MOZCONFIG: join(root, 'config', `mozconfig.${target}`),
          STRATACAT_LTO: 'thin', STRATACAT_SCCACHE: '1', STRATACAT_THINLTO_JOBS: '3', LDFLAGS: '-existing',
        },
      }).trim().split('\n');
      const expectedTests = disabled || target === alpine ? ['--disable-tests'] : target === linux ? ['--enable-tests'] : [];
      assert.deepEqual(options.filter(option => /^--(enable|disable)-tests$/.test(option)), expectedTests);
      assert.ok(options.includes('--enable-lto=thin') && options.includes('--with-ccache=sccache'));
      if (target === 'windows-x86_64') {
        assert.ok(!options.some(option => option.startsWith('--enable-linker=')));
      }
      assert.equal(options.at(-1), [linux, alpine].includes(target) ? '-existing -Wl,--thinlto-jobs=3' : '-existing');
    }
  }
});

function fixture(t, host) {
  const dir = mkdtempSync(join(tmpdir(), 'stratacat distro-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, 'stratacat');
  mkdirSync(app);
  for (const binary of binaries) {
    writeFileSync(join(app, binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  writeFileSync(join(app, 'application.ini'), '[App]\nName=Stratacat\n');
  writeFileSync(join(app, 'stratacat.desktop'), '[Desktop Entry]\nExec=stratacat %u\nIcon=stratacat\n');
  for (const icon of icons) {
    const path = join(app, 'icons/hicolor', icon);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, icon);
  }
  for (const doc of documents) {
    writeFileSync(join(app, doc), doc.repeat(200));
  }
  mkdirSync(join(app, 'systemd'), { recursive: true });
  writeFileSync(join(app, 'systemd/stratacat-agentd.service'), systemdUnit);
  mkdirSync(join(app, 'docs/agent'), { recursive: true });
  for (const doc of agentDocs) {
    writeFileSync(join(app, 'docs/agent', doc), `# ${doc}\n`);
  }
  const tarball = join(dir, `stratacat-1.2.1-linux-${host}.tar.xz`);
  run('tar', ['-cJf', tarball, '-C', dir, 'stratacat']);
  return { dir, tarball };
}

test('Alpine packaging validates musl and publishes the verified APK path', t => {
  const { dir, tarball } = fixture(t, 'musl-x86_64');
  const bin = join(dir, 'bin');
  const output = join(dir, 'package output');
  mkdirSync(bin);
  const stub = (name, script) => writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + script, { mode: 0o755 });
  stub('patchelf', `test "$1" = --print-interpreter && test -x "$2" || exit 1
echo "$FIXTURE_LOADER"
`);
  stub('fakeroot', 'export FIXTURE_FAKEROOT=1\nexec "$@"\n');
  stub('apk', `case "$1" in
    version) test "$2" = --check && test "$3" = 1.2.1 || exit 1; echo "valid version" ;;
    mkpkg)
      test "$FIXTURE_FAKEROOT" = "$EXPECT_FAKEROOT"
      test "$2" = --files && test "$4" = --output || exit 1
      tar -cf "$5" -C "$3" .
      ;;
    verify) test "$2" = --allow-untrusted && tar -tf "$3" > /dev/null && echo verified > "$VERIFY_LOG" ;;
    *) exit 1 ;;
esac
`);
  const env = {
    ...process.env, PATH: bin + ':' + process.env.PATH, FIXTURE_LOADER: '/lib/ld-musl-x86_64.so.1',
    FIXTURE_FAKEROOT: '0', EXPECT_FAKEROOT: process.geteuid() === 0 ? '0' : '1', VERIFY_LOG: join(dir, 'verified'),
  };
  const args = ['--tarball', tarball, '--output-dir', output, '--version', '1.2.1'];
  const artifact = join(output, 'stratacat-1.2.1-r0.apk');
  assert.equal(run(scripts[2], args, { env }), artifact + '\n');
  assert.equal(readFileSync(env.VERIFY_LOG, 'utf8'), 'verified\n');
  const desktop = run('tar', ['-xOf', artifact, './usr/share/applications/stratacat.desktop']);
  assert.match(desktop, /^Exec=\/usr\/bin\/stratacat %u$/m);
  for (const doc of agentDocs) {
    assert.equal(run('tar', ['-xOf', artifact, `./usr/share/doc/stratacat/agent/${doc}`]), `# ${doc}\n`);
  }

  rmSync(artifact);
  const invalid = spawnSync(scripts[2], args, { env: { ...env, FIXTURE_LOADER: '/lib64/ld-linux-x86-64.so.2' } });
  assert.equal(invalid.status, 1);
  assert.deepEqual(readdirSync(output), []);
  mkdirSync(artifact);
  const conflict = spawnSync(scripts[2], args, { env, encoding: 'utf8' });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /Expected a file/);
  assert.deepEqual(readdirSync(artifact), []);
});

function fallbackEnv(dir) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const command of [
    'ar', 'awk', 'bash', 'cat', 'chmod', 'dirname', 'find', 'install', 'ln',
    'mkdir', 'mktemp', 'mv', 'od', 'rm', 'sed', 'tar', 'uname', 'xz',
  ]) {
    const path = run('bash', ['-c', 'command -v "$1"', 'bash', command]).trim();
    symlinkSync(path, join(bin, command));
  }
  return { ...process.env, PATH: bin };
}

function installedKiB(dir) {
  return readdirSync(dir).reduce((size, name) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    return size + (stat.isDirectory() ? 1 + installedKiB(path) : Math.ceil(stat.size / 1024));
  }, 0);
}

const hasDpkgDeb = spawnSync('bash', ['-c', 'command -v dpkg-deb'], { stdio: 'ignore' }).status === 0;
for (const fallback of [true, false]) {
  const builder = fallback ? 'ar fallback' : 'dpkg-deb';
  test(`Debian package contains the expected control and payload via ${builder}`, t => {
    if (!fallback && !hasDpkgDeb) {
      t.skip('dpkg-deb is unavailable');
      return;
    }
    const host = run('uname', ['-m']).trim();
    const architecture = { x86_64: 'amd64', aarch64: 'arm64' }[host];
    if (!architecture) {
      t.skip(`Stratacat does not package ${host}`);
      return;
    }
    const { dir, tarball } = fixture(t, host);
    const output = join(dir, 'package output');
    mkdirSync(output);
    const existingChecksums = join(output, 'SHA256SUMS');
    writeFileSync(existingChecksums, 'release checksums\n');
    const args = ['--tarball', tarball, '--output-dir', output];
    if (!fallback) args.push('--version', '1.2.2~rc1');
    const version = fallback ? '1.2.1' : '1.2.2~rc1';
    const deb = run(scripts[0], args, { env: fallback ? fallbackEnv(dir) : process.env }).trim();
    assert.equal(deb, join(output, `stratacat_${version}_${architecture}.deb`));
    assert.deepEqual(readdirSync(output).sort(), ['SHA256SUMS', `stratacat_${version}_${architecture}.deb`]);
    assert.equal(readFileSync(existingChecksums, 'utf8'), 'release checksums\n');

    assert.deepEqual(run('ar', ['t', deb]).trim().split('\n'), ['debian-binary', 'control.tar.xz', 'data.tar.xz']);
    assert.equal(run('ar', ['p', deb, 'debian-binary']), '2.0\n');
    run('ar', ['x', deb], { cwd: dir });
    for (const name of ['control', 'data']) {
      mkdirSync(join(dir, name));
      const archive = join(dir, `${name}.tar.xz`);
      const listing = run('tar', ['--numeric-owner', '-tvJf', archive]);
      for (const line of listing.trim().split('\n')) assert.match(line, /^\S+\s+0\/0\s/);
      run('tar', ['--no-same-owner', '-xJf', archive, '-C', join(dir, name)]);
    }

    const payload = join(dir, 'data');
    const control = readFileSync(join(dir, 'control/control'), 'utf8');
    const fields = Object.fromEntries(control.trimEnd().split('\n')
      .filter(line => !line.startsWith(' ')).map(line => line.split(/: (.*)/s).slice(0, 2)));
    assert.equal(fields.Package, 'stratacat');
    assert.equal(fields.Version, version);
    assert.equal(fields.Architecture, architecture);
    assert.equal(fields.Maintainer, 'CYBER FRACTURE <security@cyberfracture.com>');
    assert.equal(fields.Homepage, 'https://cyberfracture.com');
    assert.equal(fields.Section, 'web');
    assert.equal(fields.Priority, 'optional');
    assert.equal(fields['Installed-Size'], String(installedKiB(payload)));
    assert.equal(fields.Description, 'Multi-profile privacy browser');
    for (const dependency of [
      'libgtk-3-0t64 | libgtk-3-0', 'libxt6t64 | libxt6',
      'libasound2t64 | libasound2', 'libx11-xcb1', 'ca-certificates',
    ]) {
      assert.ok(fields.Depends.split(', ').includes(dependency), dependency);
    }
    assert.ok(!fields.Depends.split(', ').includes('libdbus-glib-1-2'));
    for (const script of ['postinst', 'postrm']) {
      const path = join(dir, 'control', script);
      assert.equal(lstatSync(path).mode & 0o777, 0o755);
      const contents = readFileSync(path, 'utf8');
      assert.match(contents, /gtk-update-icon-cache .* \|\| true/);
      assert.match(contents, /update-desktop-database .* \|\| true/);
    }

    assert.deepEqual(readdirSync(payload).sort(), ['opt', 'usr']);
    for (const binary of binaries) {
      assert.equal(lstatSync(join(payload, 'opt/stratacat', binary)).mode & 0o777, 0o755);
      assert.equal(readlinkSync(join(payload, 'usr/bin', binary)), `/opt/stratacat/${binary}`);
    }
    const share = join(payload, 'usr/share');
    assert.match(readFileSync(join(share, 'applications/stratacat.desktop'), 'utf8'), /^Exec=\/usr\/bin\/stratacat %u$/m);
    for (const icon of icons) {
      assert.equal(readFileSync(join(share, 'icons/hicolor', icon), 'utf8'), icon);
    }
    for (const doc of documents) {
      assert.equal(readFileSync(join(share, 'doc/stratacat', doc), 'utf8'), doc.repeat(200));
    }
    const unitPath = join(payload, 'usr/lib/systemd/user/stratacat-agentd.service');
    assert.equal(lstatSync(unitPath).mode & 0o777, 0o644);
    assert.equal(readFileSync(unitPath, 'utf8'), systemdUnit);
    for (const doc of agentDocs) {
      const docPath = join(share, 'doc/stratacat/agent', doc);
      assert.equal(lstatSync(docPath).mode & 0o777, 0o644);
      assert.equal(readFileSync(docPath, 'utf8'), `# ${doc}\n`);
    }
  });
}

test('Arch PKGBUILD package() installs systemd user unit and agent docs', t => {
  const { dir, tarball } = fixture(t, 'x86_64');
  const srcdir = join(dir, 'src');
  const pkgdir = join(dir, 'pkg');
  mkdirSync(srcdir);
  mkdirSync(pkgdir);
  run('tar', ['-xJf', tarball, '-C', srcdir]);
  run('bash', ['-euc', 'source "$1"; package', 'bash', join(root, 'packaging/arch/PKGBUILD')], {
    env: { ...process.env, srcdir, pkgdir },
  });
  const unitPath = join(pkgdir, 'usr/lib/systemd/user/stratacat-agentd.service');
  assert.equal(lstatSync(unitPath).mode & 0o777, 0o644);
  assert.equal(readFileSync(unitPath, 'utf8'), systemdUnit);
  for (const doc of agentDocs) {
    const docPath = join(pkgdir, 'usr/share/doc/stratacat/agent', doc);
    assert.equal(lstatSync(docPath).mode & 0o777, 0o644);
    assert.equal(readFileSync(docPath, 'utf8'), `# ${doc}\n`);
  }
});
