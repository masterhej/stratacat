import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const digest = value => createHash('sha256').update(value).digest('hex');
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseLock(text) {
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    values[key] = rawValue.replace(/^"(.*)"$/, '$1');
  }
  return values;
}

const pinnedLock = parseLock(readFileSync(join(root, 'upstream.lock'), 'utf8'));
const expected = {
  UBLOCK_ORIGIN_ID: 'uBlock0@raymondhill.net',
  UBLOCK_ORIGIN_VERSION: pinnedLock.UBLOCK_ORIGIN_VERSION,
  UBLOCK_ORIGIN_XPI: 'uBlock0@raymondhill.net.xpi',
  UBLOCK_ORIGIN_URL: pinnedLock.UBLOCK_ORIGIN_URL,
  UBLOCK_ORIGIN_SHA256: pinnedLock.UBLOCK_ORIGIN_SHA256,
  LOCALCDN_ID: '{b86e4813-687a-43e6-ab65-0bde4ab75758}',
  LOCALCDN_VERSION: pinnedLock.LOCALCDN_VERSION,
  LOCALCDN_XPI: '{b86e4813-687a-43e6-ab65-0bde4ab75758}.xpi',
  LOCALCDN_URL: pinnedLock.LOCALCDN_URL,
  LOCALCDN_SHA256: pinnedLock.LOCALCDN_SHA256,
};
const extensions = [
  { name: 'ublock', prefix: 'UBLOCK_ORIGIN', slugPrefix: 'ublock_origin', content: 'valid uBlock Origin xpi' },
  { name: 'localcdn', prefix: 'LOCALCDN', slugPrefix: 'localcdn_fork_of_decentraleyes', content: 'valid LocalCDN xpi' },
];

function isolatedEnv(dir) {
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
  for (const [key, subdir] of Object.entries({
    HOME: 'home', XDG_CONFIG_HOME: 'config-home', XDG_DATA_HOME: 'data-home', XDG_CACHE_HOME: 'cache-home',
  })) {
    env[key] = join(dir, subdir);
    mkdirSync(env[key]);
  }
  for (const key of Object.keys(env)) {
    if (/^(STRATACAT|BRANDBROWSER)_/.test(key)) delete env[key];
  }
  return env;
}

function fixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ublock-packaging-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, 'bin'));
    for (const file of ['common.sh', 'fetch-upstream.sh']) {
      copyFileSync(join(root, 'scripts', file), join(dir, 'scripts', file));
    }
    let lock = readFileSync(join(root, 'upstream.lock'), 'utf8')
      .replace(/^UPSTREAM_SHA256=.*$/m, `UPSTREAM_SHA256=${digest('valid archive')}`);
    for (const { prefix, content } of extensions) {
      lock = lock.replace(new RegExp(`^${prefix}_SHA256=.*$`, 'm'), `${prefix}_SHA256="${digest(content)}"`);
    }
    writeFileSync(join(dir, 'upstream.lock'), lock);
    const env = isolatedEnv(dir);
    fn(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function bash(dir, env, script) {
  return spawnSync('bash', ['-c', script], { cwd: dir, env, encoding: 'utf8' });
}

function buildFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'brandbrowser-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const objDir = join(dir, 'build', 'obj');
  const binDir = join(objDir, 'dist', 'bin');
  const marker = join(binDir, 'browser', '.purgecaches');
  mkdirSync(join(binDir, 'browser'), { recursive: true });
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'bin'));
  for (const file of ['build.sh', 'package.sh']) {
    copyFileSync(join(root, 'scripts', file), join(dir, 'scripts', file));
  }
  // Stub Mach and unrelated asset installs while exercising the XPI installs.
  writeFileSync(join(dir, 'scripts', 'common.sh'), `
repo_dir=$PWD
stratacat_version=1.1.0
linux_platform() { echo "\${FIXTURE_PLATFORM:-linux}"; }
patchelf() {
    if [[ $# == 3 && $1 == --add-needed && $2 == libscudo.so && -x $3 ]]; then
        printf '%s' "$2" >> "$3"
    elif [[ $# == 3 && $1 == --set-rpath && $2 == '$ORIGIN' && -f $3 ]]; then
        printf '|rpath=%s' "$2" >> "$3"
    else
        exit 1
    fi
}
build_dir="$repo_dir/build"
obj_dir="$build_dir/obj"
desktop_icon_sizes=(16 22 24 32 48 64 128 256)
UBLOCK_ORIGIN_XPI='${expected.UBLOCK_ORIGIN_XPI}'
ublock_xpi="$build_dir/$UBLOCK_ORIGIN_XPI"
LOCALCDN_XPI='${expected.LOCALCDN_XPI}'
localcdn_xpi="$build_dir/$LOCALCDN_XPI"
die() { printf '%s\\n' "$*" >&2; exit 1; }
enter_source() { :; }
require_build() { :; }
latest_build_pointer() { printf '%s/latest-obj-dir\\n' "$build_dir"; }
ensure_ublock_xpi() { printf '%s' '${extensions[0].content}' > "$ublock_xpi"; }
ensure_localcdn_xpi() { printf '%s' '${extensions[1].content}' > "$localcdn_xpi"; }
verify_ublock_xpi() { printf '%s  %s\\n' '${digest(extensions[0].content)}' "$1" | sha256sum --check --status; }
verify_localcdn_xpi() { printf '%s  %s\\n' '${digest(extensions[1].content)}' "$1" | sha256sum --check --status; }
install() {
    if [[ \${4-} == */distribution/extensions/* || \${4-} == */systemd/* || \${4-} == */docs/agent/* ]]; then
        command install "$@"
    fi
}
run_mach() {
    if [[ $1 == package && -e "$obj_dir/dist/bin/browser/.purgecaches" ]]; then
        die "Cache marker survived until Mach packaging"
    fi
    if [[ $* == build ]]; then
        bash -c 'printf "build %s\\n" "$MOZ_BUILD_DATE"'
        if [[ \${FIX_BUILD_IDS:-1} == 1 ]]; then
            printf '#define MOZ_BUILDID %s\\n' "$MOZ_BUILD_DATE" > "$obj_dir/buildid.h"
            printf '[App]\\nBuildID=%s\\n' "$MOZ_BUILD_DATE" > "$obj_dir/dist/bin/application.ini"
            cp -- "$BASH" "$obj_dir/dist/bin/stratacat"
            printf '\\0%s\\0' "$MOZ_BUILD_DATE" >> "$obj_dir/dist/bin/stratacat"
            printf '\\0%s\\0' "$MOZ_BUILD_DATE" > "$obj_dir/dist/bin/libxul.so"
        fi
    else
        if [[ $1 == package ]]; then
            printf 'replaced cache' > "$ublock_xpi"
            printf 'replaced cache' > "$localcdn_xpi"
        fi
        printf '%s\\n' "$*"
    fi
}
`);
  writeFileSync(join(dir, 'bin', 'go'), `#!/bin/bash
[[ $GOAMD64 == v1 ]] || exit 1
[[ " $* " == *" -trimpath "* && " $* " == *" -buildvcs=false "* ]] || exit 1
printf '%s\\n' "$@" | grep -Fxq -- '-ldflags=-s -w' || exit 1
while [[ "$1" != -o ]]; do shift; done
printf 'go build %s\\n' "$3"
cp -- "$BASH" "$2"
`, { mode: 0o755 });
  const env = { ...isolatedEnv(dir), STRATACAT_PREBUILT_AGENT: '1', STRATACAT_PREBUILT_VPN_BRIDGE: '1' };
  delete env.MOZ_BUILD_DATE;
  const run = (args, overrides = {}) => execFileSync('bash', args, {
    cwd: dir,
    env: { ...env, ...overrides },
    encoding: 'utf8',
  }).trim().split('\n');
  return { dir, objDir, binDir, marker, run, env };
}

test('lock pins the official uBlock Origin and LocalCDN releases', () => {
  const lockText = readFileSync(join(root, 'upstream.lock'), 'utf8');
  const lock = parseLock(lockText);
  for (const { prefix, slugPrefix } of extensions) {
    const id = expected[`${prefix}_ID`];
    const xpi = expected[`${prefix}_XPI`];
    const version = lock[`${prefix}_VERSION`];
    const url = lock[`${prefix}_URL`];
    const sha256 = lock[`${prefix}_SHA256`];
    assert.equal(lock[`${prefix}_ID`], id);
    assert.equal(lock[`${prefix}_XPI`], xpi);
    assert.equal(xpi, `${id}.xpi`);
    assert.match(version ?? '', /^[0-9]+(?:\.[0-9]+)+$/);
    assert.match(
      url ?? '',
      new RegExp(`^https://addons\\.mozilla\\.org/firefox/downloads/file/[0-9]+/${slugPrefix}-${escapeRegExp(version)}(?:-[a-z0-9+]+)?\\.xpi$`),
    );
    assert.match(sha256 ?? '', /^[a-f0-9]{64}$/);
    for (const [key, value] of [
      [`${prefix}_ID`, id],
      [`${prefix}_VERSION`, version],
      [`${prefix}_XPI`, xpi],
      [`${prefix}_URL`, url],
      [`${prefix}_SHA256`, sha256],
    ]) {
      assert.match(lockText, new RegExp(`^${key}="${escapeRegExp(value)}"$`, 'm'));
    }
  }
});

test('packaging scripts have valid bash syntax', () => {
  for (const file of ['common.sh', 'fetch-upstream.sh', 'build.sh', 'package.sh']) {
    execFileSync('bash', ['-n', join(root, 'scripts', file)]);
  }
});

test('common.sh resolves the repository with CDPATH set', () => fixture((dir, env) => {
  const result = bash(dirname(dir), { ...env, CDPATH: '.' }, `source "${dir.split('/').at(-1)}/scripts/common.sh"; printf '%s\\n' "$repo_dir"`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), dir);
}));

test('common.sh --linux-platform recognizes glibc and musl ldd output', () => fixture((dir, env) => {
  writeFileSync(join(dir, 'bin/ldd'), '#!/bin/sh\ntest "$1" = --version || exit 2\necho "$VERSION" >&2\nexit "$STATUS"\n', { mode: 0o755 });
  for (const [version, status, platform] of [['ldd (GNU libc)', '0', 'linux'], ['musl libc (x86_64)', '1', 'alpine']]) {
    const result = bash(dir, { ...env, VERSION: version, STATUS: status }, 'bash scripts/common.sh --linux-platform');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, platform + '\n');
  }
}));

test('update_linux_checksums replaces stale entries and preserves unrelated artifacts', () => fixture((dir, env) => {
  const sums = join(dir, 'SHA256SUMS');
  const preserved = digest('other') + '  other.tar.xz\n';
  writeFileSync(sums, preserved + digest('old') + '  release.apk\n');
  writeFileSync(join(dir, 'release.apk'), 'apk');
  writeFileSync(join(dir, 'release.tar.xz'), 'tarball');
  const result = bash(dir, env, 'source scripts/common.sh; update_linux_checksums . release.apk release.tar.xz');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(sums, 'utf8'), preserved + digest('apk') + '  release.apk\n' + digest('tarball') + '  release.tar.xz\n');
}));

test('faster builds mark the Gecko cache for purging and full builds clear the marker', t => {
  const { dir, objDir, marker, run } = buildFixture(t);
  assert.deepEqual(run(['scripts/build.sh', '--faster']), ['build faster']);
  assert.ok(existsSync(marker));
  const [build] = run(['scripts/build.sh']);
  assert.match(build, /^build [0-9]{14}$/);
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(join(dir, 'build/latest-obj-dir'), 'utf8').trim(), objDir);
  const buildDate = '20261205010101';
  assert.deepEqual(run(['scripts/build.sh'], { MOZ_BUILD_DATE: buildDate }), [`build ${buildDate}`]);
});

test('packaging checks BuildIDs, installs both XPIs, and excludes the Gecko cache marker', async t => {
  const buildId = '20261205010101';
  const olderId = '20261204010101';
  for (const [name, options] of Object.entries({
    'matching BuildIDs': {},
    'musl release tarball': { musl: true, hasBin: true },
    'musl release tarball without stratacat-bin': { musl: true },
    'missing BuildID header': { omitHeader: true, rebuild: true },
    'application.ini mismatch': { staleIni: true, rebuild: true },
    'cache marker': { markCache: true, rebuild: true },
    'stale executable': { staleBinary: 'stratacat', rebuild: true },
    'stale libxul with a caller-supplied build date': {
      staleBinary: 'libxul.so', rebuild: true, buildDate: '20261201010101',
    },
    'missing BuildID': { omitHeader: true, omitIniId: true, rebuild: true },
    'missing BuildID files': { omitHeader: true, omitIni: true, rebuild: true },
    'rebuild still leaves mismatched IDs': { staleIni: true, markCache: true, failRebuild: true },
    'prebuilt flags set to zero build both helpers': { buildHelpers: true },
    'nonexecutable prebuilt helper': { invalidHelper: true },
  })) {
    await t.test(name, t => {
      const { dir, objDir, binDir, marker, run, env } = buildFixture(t);
      const applicationIni = options.omitIniId ? '[App]\n' : `[App]\nBuildID=${options.staleIni ? olderId : buildId}\n`;
      if (!options.omitIni) {
        writeFileSync(join(binDir, 'application.ini'), applicationIni);
      }
      if (!options.omitHeader) {
        writeFileSync(join(objDir, 'buildid.h'), `#define MOZ_BUILDID ${buildId}\n`);
      }
      const nativeElf = readFileSync('/bin/true');
      writeFileSync(join(binDir, 'stratacat'), Buffer.concat([
        nativeElf, Buffer.from(`\0${options.staleBinary === 'stratacat' ? olderId : buildId}\0`),
      ]), { mode: 0o755 });
      writeFileSync(join(binDir, 'libxul.so'), `\0${options.staleBinary === 'libxul.so' ? olderId : buildId}\0`);
      if (options.markCache) {
        writeFileSync(marker, '');
      }

      const branding = join(dir, 'overlay/browser/branding/stratacat');
      mkdirSync(join(branding, 'content'), { recursive: true });
      const realBranding = join(root, 'overlay/browser/branding/stratacat');
      const legacyBranding = join(root, 'overlay/browser/branding/brandbrowser');
      const brandingSource = existsSync(realBranding) ? realBranding : legacyBranding;
      for (const size of [16, 22, 24, 32, 48, 64, 128, 256]) {
        const iconName = `default${size}.png`;
        const source = join(brandingSource, iconName);
        writeFileSync(join(branding, iconName), existsSync(source) ? readFileSync(source) : `png${size}`);
      }
      const svgSource = join(brandingSource, 'content/about-logo.svg');
      writeFileSync(
        join(branding, 'content/about-logo.svg'),
        existsSync(svgSource) ? readFileSync(svgSource) : '<svg xmlns="http://www.w3.org/2000/svg"/>',
      );
      mkdirSync(join(dir, 'packaging/systemd'), { recursive: true });
      writeFileSync(join(dir, 'packaging/systemd/stratacat-agentd.service'), '[Unit]\nDescription=Test\n');
      mkdirSync(join(dir, 'docs/agent'), { recursive: true });
      writeFileSync(join(dir, 'docs/agent/MCP_CONFIG.md'), '# MCP Config\n');
      writeFileSync(join(dir, 'docs/agent/COOKBOOK.md'), '# Cookbook\n');
      mkdirSync(join(dir, 'build', 'bin'));
      if (!options.buildHelpers) {
        for (const binary of ['stratacat-agent', 'stratacat-vpn-bridge']) {
          writeFileSync(join(dir, 'build', 'bin', binary), nativeElf, { mode: options.invalidHelper ? 0o644 : 0o755 });
        }
      }
      const payload = join(dir, 'payload');
      const app = join(payload, 'stratacat');
      mkdirSync(join(app, 'browser'), { recursive: true });
      writeFileSync(join(app, 'application.ini'), applicationIni);
      writeFileSync(join(app, 'stratacat'), nativeElf, { mode: 0o755 });
      if (options.hasBin) writeFileSync(join(app, 'stratacat-bin'), nativeElf, { mode: 0o755 });
      writeFileSync(join(app, 'browser', '.purgecaches'), '');
      const inputTarball = join(objDir, 'dist', 'stratacat-fixture.tar.xz');
      execFileSync('tar', ['-cJf', inputTarball, '-C', payload, 'stratacat']);

      const overrides = options.buildDate ? { MOZ_BUILD_DATE: options.buildDate } : {};
      if (options.failRebuild || options.invalidHelper) {
        const result = bash(dir, { ...env, FIX_BUILD_IDS: '0' }, 'bash scripts/package.sh');
        assert.notEqual(result.status, 0, result.stderr);
        if (options.failRebuild) {
          assert.match(result.stderr, /BuildID mismatch after rebuilding/);
          assert.doesNotMatch(result.stdout, /^package$/m);
          assert.ok(existsSync(marker));
        } else {
          assert.match(result.stderr, /must be an executable ELF/);
        }
        assert.equal(existsSync(join(dir, 'dist/SHA256SUMS')), false);
        return;
      }
      if (options.buildHelpers) {
        Object.assign(overrides, { STRATACAT_PREBUILT_AGENT: '0', STRATACAT_PREBUILT_VPN_BRIDGE: '0' });
      }
      if (options.musl) overrides.FIXTURE_PLATFORM = 'alpine';
      const output = run(['scripts/package.sh'], overrides);
      const artifact = output.pop();
      const arch = execFileSync('uname', ['-m'], { encoding: 'utf8' }).trim();
      assert.equal(artifact, join(dir, 'dist', `stratacat-1.1.0-linux${options.musl ? '-musl' : ''}-${arch}.tar.xz`));
      if (options.rebuild) {
        const build = output.shift();
        if (options.buildDate) {
          assert.equal(build, `build ${options.buildDate}`);
        } else {
          assert.match(build, /^build [0-9]{14}$/);
        }
      }
      assert.deepEqual(output, options.buildHelpers
        ? ['package', 'go build ./cmd/brandbrowser-vpn-bridge', 'go build ./cmd/brandbrowser-agent']
        : ['package']);
      assert.equal(existsSync(marker), false);
      const files = execFileSync('tar', ['-tJf', artifact], { encoding: 'utf8' }).trim().split('\n');
      assert.ok(files.includes('stratacat/application.ini'));
      assert.ok(!files.includes('stratacat/browser/.purgecaches'));
      if (options.musl) {
        const patched = Buffer.concat([nativeElf, Buffer.from('libscudo.so|rpath=$ORIGIN')]);
        for (const binary of options.hasBin ? ['stratacat', 'stratacat-bin'] : ['stratacat']) {
          assert.deepEqual(execFileSync('tar', ['-xJOf', artifact, 'stratacat/' + binary]), patched);
        }
      }
      for (const { prefix, content } of extensions) {
        const file = `stratacat/distribution/extensions/${expected[`${prefix}_XPI`]}`;
        assert.equal(execFileSync('tar', ['-xJOf', artifact, file], { encoding: 'utf8' }), content);
      }
      assert.equal(
        execFileSync('tar', ['-xJOf', artifact, 'stratacat/systemd/stratacat-agentd.service'], { encoding: 'utf8' }),
        '[Unit]\nDescription=Test\n',
      );
      assert.equal(
        execFileSync('tar', ['-xJOf', artifact, 'stratacat/docs/agent/MCP_CONFIG.md'], { encoding: 'utf8' }),
        '# MCP Config\n',
      );
      assert.equal(
        execFileSync('tar', ['-xJOf', artifact, 'stratacat/docs/agent/COOKBOOK.md'], { encoding: 'utf8' }),
        '# Cookbook\n',
      );
    });
  }
});

for (const { name, prefix, content } of extensions) {
  const verify = `verify_${name}_xpi "$${name}_xpi"`;
  const ensure = `ensure_${name}_xpi`;

  test(`${name} verifies and reuses a matching XPI offline`, () => fixture((dir, env) => {
    const downloads = join(dir, 'build', 'downloads');
    mkdirSync(downloads, { recursive: true });
    const xpi = join(downloads, expected[`${prefix}_XPI`]);
    writeFileSync(xpi, content);
    writeFileSync(join(dir, 'bin', 'curl'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    let result = bash(dir, env, `source scripts/common.sh; ${verify}; ${ensure}`);
    assert.equal(result.status, 0, result.stderr);
    writeFileSync(xpi, 'wrong');
    result = bash(dir, env, `source scripts/common.sh; ${verify}`);
    assert.notEqual(result.status, 0);
  }));

  test(`${name} removes mismatched and failed partial downloads`, () => fixture((dir, env) => {
    const curl = join(dir, 'bin', 'curl');
    const downloads = join(dir, 'build', 'downloads');
    for (const [exitCode, message] of [[0, /SHA-256 mismatch/], [1, /Failed to download/]]) {
      writeFileSync(curl, `#!/bin/sh\nwhile [ "$1" != "--output" ]; do shift; done\nprintf partial > "$2"\nexit ${exitCode}\n`, { mode: 0o755 });
      const result = bash(dir, env, `source scripts/common.sh; ${ensure}`);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, message);
      assert.deepEqual(readdirSync(downloads), []);
    }
  }));
}

test('fetch downloads both extensions when the Firefox archive is cached', () => fixture((dir, env) => {
  const downloads = join(dir, 'build', 'downloads');
  mkdirSync(downloads, { recursive: true });
  const lockText = readFileSync(join(root, 'upstream.lock'), 'utf8');
  const tarballMatch = lockText.match(/^UPSTREAM_TARBALL="?([^"\r\n]+)"?$/m);
  assert.ok(tarballMatch, 'UPSTREAM_TARBALL missing from upstream.lock');
  const archive = join(downloads, tarballMatch[1]);
  writeFileSync(archive, 'valid archive');
  writeFileSync(join(downloads, expected.LOCALCDN_XPI), 'stale xpi');
  writeFileSync(join(dir, 'bin', 'curl'), `#!/bin/sh
while [ "$1" != "--output" ]; do shift; done
case "$3" in
${extensions.map(({ prefix, content }) => `    '${expected[`${prefix}_URL`]}') printf '%s' '${content}' > "$2" ;;`).join('\n')}
    *) exit 99 ;;
esac
`, { mode: 0o755 });
  const result = bash(dir, env, 'bash scripts/fetch-upstream.sh');
  assert.equal(result.status, 0, result.stderr);
  const xpis = extensions.map(({ prefix, content }) => {
    const xpi = join(downloads, expected[`${prefix}_XPI`]);
    assert.equal(readFileSync(xpi, 'utf8'), content);
    return xpi;
  });
  assert.deepEqual(result.stdout.trim().split('\n'), [archive, ...xpis]);
}));

test('extension policies configure uBlock Origin and LocalCDN to coexist', () => {
  const { policies } = JSON.parse(readFileSync(join(root, 'config', 'policies.json'), 'utf8'));
  const managed = policies['3rdparty'].Extensions;
  const { adminSettings } = managed[expected.UBLOCK_ORIGIN_ID];
  assert.equal(typeof adminSettings, 'string');
  const admin = JSON.parse(adminSettings);
  assert.equal(admin.userSettings.advancedUserEnabled, true);
  assert.equal(Object.hasOwn(admin, 'userFilters'), false);
  assert.equal(Object.hasOwn(admin, 'netWhitelist'), false);

  // Firefox CDN mappings from LocalCDN 2.6.87 core/mappings.js.
  const domains = `
    ajax.googleapis.com ajax.aspnetcdn.com ajax.microsoft.com cdnjs.cloudflare.com
    code.jquery.com cdn.jsdelivr.net fonts.googleapis.com yastatic.net
    yandex.st apps.bdimg.com libs.baidu.com cdn.staticfile.org
    cdn.bootcss.com mat1.gtimg.com lib.sinaapp.com upcdn.b0.upaiyun.com
    stackpath.bootstrapcdn.com maxcdn.bootstrapcdn.com netdna.bootstrapcdn.com use.fontawesome.com
    ajax.cloudflare.com akamai-webcdn.kgstatic.net gitcdn.github.io vjs.zencdn.net
    cdn.plyr.io cdn.materialdesignicons.com cdn.ravenjs.com js.appboycdn.com
    cdn.embed.ly cdn.datatables.net mathjax.rstudio.com cdn.mathjax.org
    code.createjs.com sdn.geekzu.org ajax.proxy.ustclug.org unpkg.com
    pagecdn.io cdnjs.loli.net ajax.loli.net fonts.loli.net
    lib.baomitu.com cdn.bootcdn.net fonts.gstatic.com ajax.loli.net.cdn.cloudflare.net
    akamai-webcdn.kgstatic.net.edgesuite.net apps.bdimg.jomodns.com cdn.bootcdn.net.maoyundns.com cdn.bootcss.com.maoyundns.com
    cdn.embed.ly.cdn.cloudflare.net cdn.jsdelivr.net.cdn.cloudflare.net cdnjs.loli.net.cdn.cloudflare.net cds.s5x3j6q5.hwcdn.net
    developer.n.shifen.com dualstack.osff.map.fastly.net fonts.loli.net.cdn.cloudflare.net gateway.cname.ustclug.org
    gstaticadssl.l.google.com iduwdjf.qiniudns.com jsdelivr.map.fastly.net lb.sae.sina.com.cn
    lib.baomitu.com.qh-cdn.com mat1.gtimg.com.tegsea.tc.qq.com materialdesignicons.b-cdn.net mscomajax.vo.msecnd.net
    sdn.inbond.gslb.geekzu.org use.fontawesome.com.cdn.cloudflare.net vo.aicdn.com
  `.trim().split(/\s+/);
  assert.equal(domains.length, 67);
  const behindTheScene = ['*', 'inline-script', '1p-script', '3p-script', '3p-frame', 'image', '3p'];
  const expectedRules = [
    ...behindTheScene.map(type => `behind-the-scene * ${type} noop`),
    ...domains.map(domain => `* ${domain} * noop`),
  ];
  const rules = admin.dynamicFilteringString.split('\n');
  assert.equal(rules.length, expectedRules.length);
  assert.deepEqual(new Set(rules), new Set(expectedRules));

  assert.deepEqual(managed[expected.LOCALCDN_ID], {
    hideWelcomePage: true,
    updateNotification: 0,
    disablePrefetch: true,
    stripMetadata: true,
    blockMissing: false,
    showIconBadge: true,
  });
});

test('policies allow Visual Search and address bar controls and lock Sidebar and PiP off', () => {
  const { policies } = JSON.parse(readFileSync(join(root, 'config', 'policies.json'), 'utf8'));
  const { Preferences: preferences, FirefoxSuggest: suggest } = policies;
  assert.equal(Object.hasOwn(policies, 'VisualSearchEnabled'), false);
  assert.equal(Object.hasOwn(suggest, 'Locked'), false);
  assert.equal(Object.hasOwn(preferences, 'browser.urlbar.suggest.engines'), false);
  assert.equal(Object.hasOwn(preferences, 'browser.urlbar.suggest.quickactions'), false);
  assert.deepEqual(preferences['browser.tabs.insertRelatedAfterCurrent'], {
    Value: false,
    Status: 'default',
  });

  // Firefox Policies.sys.mjs allowedPrefixes & allowedSecurityPrefs used by this distribution.
  const allowedPrefixes = [
    'browser.',
    'datareporting.policy.',
    'dom.',
    'extensions.',
    'layout.',
    'media.',
    'network.',
    'pdfjs.',
    'places.',
    'privacy.userContext.enabled',
    'privacy.userContext.ui.enabled',
    'sidebar.',
    'signon.',
  ];
  const allowedSecurityPrefs = new Set(['security.OCSP.enabled']);
  for (const key of Object.keys(preferences)) {
    const allowed = allowedSecurityPrefs.has(key) || allowedPrefixes.some(prefix => key.startsWith(prefix));
    assert.ok(allowed, `Disallowed preference ${key}`);
  }

  const lockedPreferences = {
    'browser.urlbar.quicksuggest.online.enabled': false,
    'sidebar.revamp': false,
    'sidebar.verticalTabs': false,
    'sidebar.visibility': 'hide-sidebar',
    'media.videocontrols.picture-in-picture.enabled': false,
    'media.videocontrols.picture-in-picture.video-toggle.enabled': false,
    'media.videocontrols.picture-in-picture.enable-when-switching-tabs.enabled': false,
  };
  for (const [key, value] of Object.entries(lockedPreferences)) {
    assert.deepEqual(preferences[key], { Value: value, Status: 'locked' }, key);
  }
});
