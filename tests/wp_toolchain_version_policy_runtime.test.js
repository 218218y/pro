import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  collectNodeRuntimePolicyViolations,
  parsePinnedNodeVersion,
  readNodeRuntimePolicy,
} from '../tools/wp_node_runtime_policy.mjs';
import {
  APPROVED_DEV_DEP_RANGES,
  collectToolchainVersionPolicy,
  createFormattedToolchainVersionPolicyMarkdown,
  deriveTsgolintApprovedExactVersion,
  isCaretManifestRangeWithinBounds,
  isTsgolintVersionAlignedWithTypeScript,
  isVersionWithinBounds,
} from '../tools/wp_toolchain_version_policy.mjs';
import {
  parseBoundedSemverRange,
  parseOxcManifestRange,
  versionSatisfiesBoundedRange,
  versionSatisfiesOxcPolicy,
} from '../tools/wp_oxc_version_policy.mjs';

test('Node runtime policy is exact, aligned, and clean on the active toolchain', () => {
  const pinned = parsePinnedNodeVersion(fs.readFileSync('.node-version', 'utf8'));
  const policy = readNodeRuntimePolicy();
  assert.equal(pinned.major, 24);
  assert.equal(policy.version, pinned.version);
  assert.equal(policy.versionFile, '.node-version');
  assert.equal(policy.engineRange, `>=${pinned.version} <25`);
  assert.deepEqual(collectNodeRuntimePolicyViolations(), []);
});

test('Node runtime policy accepts current patches and rejects older patches and other majors', () => {
  assert.throws(() => parsePinnedNodeVersion('24'), /exact Node version/u);
  assert.throws(() => parsePinnedNodeVersion('24.18'), /exact Node version/u);
  assert.match(
    collectNodeRuntimePolicyViolations({ currentNodeVersion: '22.16.0' }).join('\n'),
    /outside supported range/u
  );
  const pinned = readNodeRuntimePolicy();
  for (const currentNodeVersion of [
    pinned.version,
    `${pinned.major}.${pinned.minor}.${pinned.patch + 1}`,
    `${pinned.major}.${pinned.minor + 1}.0`,
  ]) {
    assert.deepEqual(collectNodeRuntimePolicyViolations({ currentNodeVersion }), []);
  }
  const olderVersion =
    pinned.patch > 0
      ? `${pinned.major}.${pinned.minor}.${pinned.patch - 1}`
      : `${pinned.major}.${pinned.minor - 1}.999`;
  assert.match(
    collectNodeRuntimePolicyViolations({ currentNodeVersion: olderVersion }).join('\n'),
    /outside supported range/u
  );
  assert.match(
    collectNodeRuntimePolicyViolations({ currentNodeVersion: '25.0.0' }).join('\n'),
    /outside supported range/u
  );
  for (const currentNodeVersion of ['22.23.4', '23.0.0', '26.13.0', '24.22.3-rc.1']) {
    assert.match(
      collectNodeRuntimePolicyViolations({ currentNodeVersion }).join('\n'),
      /outside supported range/u
    );
  }
});

test('Node declaration upgrades stay bounded and require a matching resolved lock version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-types-policy-'));
  try {
    fs.copyFileSync('.node-version', path.join(root, '.node-version'));
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
    const policy = readNodeRuntimePolicy();
    const baseline = parsePinnedNodeVersion(policy.typeDeclarationMinimumVersion);
    const nextVersion = `${baseline.major}.${baseline.minor + 1}.0`;
    const writeFixture = (range, resolvedVersion) => {
      pkg.devDependencies['@types/node'] = range;
      lock.packages[''].devDependencies['@types/node'] = range;
      lock.packages['node_modules/@types/node'].version = resolvedVersion;
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
      fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));
    };
    writeFixture(`^${nextVersion}`, nextVersion);
    assert.deepEqual(collectNodeRuntimePolicyViolations({ root }), []);
    writeFixture(`^${nextVersion}`, baseline.version);
    assert.match(collectNodeRuntimePolicyViolations({ root }).join('\n'), /below manifest minimum/u);
    for (const range of ['^22.0.0', '^25.0.0', '*', '>=24.0.0', '^24.0.0']) {
      writeFixture(range, nextVersion);
      assert.match(collectNodeRuntimePolicyViolations({ root }).join('\n'), /must be a caret range within/u);
    }
    writeFixture(`^${nextVersion}`, '25.0.0');
    assert.match(
      collectNodeRuntimePolicyViolations({ root }).join('\n'),
      /does not match supported Node major/u
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Node policy rejects workflow version-file suffixes and unsupported runtime pins', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-policy-'));
  try {
    for (const name of ['.node-version', 'package.json', 'package-lock.json']) {
      fs.copyFileSync(name, path.join(root, name));
    }
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    const workflow = path.join(root, '.github/workflows/ci.yml');
    fs.writeFileSync(
      workflow,
      "steps:\n  - uses: actions/setup-node@v5\n    with:\n      node-version-file: '.node-version-compat'\n"
    );
    assert.match(
      collectNodeRuntimePolicyViolations({ root }).join('\n'),
      /every actions\/setup-node step must use .node-version/u
    );
    fs.writeFileSync(path.join(root, '.node-version'), '22.23.4\n');
    assert.throws(() => readNodeRuntimePolicy(root), /must pin the supported Node 24 runtime/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('toolchain version policy allows bounded compatible updates', () => {
  const policy = collectToolchainVersionPolicy();
  assert.deepEqual(policy.violations, []);

  const byName = new Map(policy.rows.map(row => [row.name, row]));
  for (const name of ['typescript', '@types/node', 'eslint', 'oxlint', 'oxlint-tsgolint', 'oxc-parser']) {
    const row = byName.get(name);
    assert.ok(row, `${name} should be tracked`);
    assert.equal(row.packageJsonRange, row.approvedRange);
    assert.equal(row.lockRootRange, row.packageJsonRange);
    assert.match(row.resolvedVersion, /^\d+\.\d+\.\d+$/);
    assert.equal(row.resolvedWithinApprovedRange, true);
  }

  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  const activeTsgolintVersion = lock.packages['node_modules/oxlint-tsgolint'].version;
  const activeOxcPolicy = parseOxcManifestRange(pkg.devDependencies['oxc-parser']);
  assert.ok(activeOxcPolicy);
  const baselineRanges = {
    typescript: '7.0.2',
    '@types/node': '^24.19.2',
    eslint: '^10.8.0',
    oxlint: '^1.75.0',
    'oxlint-tsgolint': activeTsgolintVersion,
    'oxc-parser': pkg.devDependencies['oxc-parser'],
  };
  const activeRanges = {
    ...baselineRanges,
    '@types/node': pkg.devDependencies['@types/node'],
    eslint: pkg.devDependencies.eslint,
    oxlint: pkg.devDependencies.oxlint,
  };
  assert.deepEqual(APPROVED_DEV_DEP_RANGES, baselineRanges);
  assert.deepEqual(
    Object.fromEntries([...byName].map(([name, row]) => [name, row.packageJsonRange])),
    activeRanges
  );
  assert.deepEqual(
    Object.fromEntries([...byName].map(([name, row]) => [name, row.approvedRange])),
    activeRanges
  );
  assert.equal(policy.tsgolintTypeScriptAligned, true);
  assert.equal(
    Number.parseInt(byName.get('@types/node').resolvedVersion.split('.')[0], 10),
    policy.nodeRuntimePolicy.major
  );
  const offlineManifest = JSON.parse(fs.readFileSync('vendor/offline/manifest.json', 'utf8'));
  const activeOxcVersion = byName.get('oxc-parser').resolvedVersion;
  assert.equal(versionSatisfiesOxcPolicy(activeOxcVersion, activeOxcPolicy), true);
  const offlineCompatibility = parseBoundedSemverRange(offlineManifest.ast.compatibleProjectRange);
  assert.ok(offlineCompatibility);
  assert.equal(offlineCompatibility.maxExclusiveVersion, activeOxcPolicy.maxExclusiveVersion);
  assert.equal(versionSatisfiesBoundedRange(activeOxcVersion, offlineCompatibility), true);
  assert.equal(versionSatisfiesBoundedRange(offlineManifest.ast.version, offlineCompatibility), true);
});

test('Oxc policy derives each 0.x patch line without a hard-coded minor', () => {
  assert.deepEqual(parseOxcManifestRange('^0.145.3'), {
    manifestRange: '^0.145.3',
    minVersion: '0.145.3',
    maxExclusiveVersion: '0.146.0',
    boundedRange: '>=0.145.3 <0.146.0',
  });
  assert.deepEqual(parseOxcManifestRange('>=0.146.0 <0.147.0'), {
    manifestRange: '>=0.146.0 <0.147.0',
    minVersion: '0.146.0',
    maxExclusiveVersion: '0.147.0',
    boundedRange: '>=0.146.0 <0.147.0',
  });
  assert.equal(parseOxcManifestRange('^1.0.0'), null);
  assert.equal(parseOxcManifestRange('^0.145'), null);
  assert.equal(parseOxcManifestRange('>=0.145.0 <0.147.0'), null);
});

test('bounded caret manifest ranges can advance inside reviewed toolchain windows', () => {
  assert.equal(isCaretManifestRangeWithinBounds('^1.79.0', '1.75.0', '2.0.0'), true);
  assert.equal(isCaretManifestRangeWithinBounds('^1.99.9', '1.75.0', '2.0.0'), true);
  assert.equal(isCaretManifestRangeWithinBounds('^1.74.9', '1.75.0', '2.0.0'), false);
  assert.equal(isCaretManifestRangeWithinBounds('^2.0.0', '1.75.0', '2.0.0'), false);
  assert.equal(isCaretManifestRangeWithinBounds('>=1.79.0 <2.0.0', '1.75.0', '2.0.0'), false);
  assert.equal(isCaretManifestRangeWithinBounds('^24.20.0', '24.19.2', '25.0.0'), true);
  assert.equal(isCaretManifestRangeWithinBounds('^25.0.0', '24.19.2', '25.0.0'), false);
});

test('bounded toolchain windows accept reviewed updates and reject boundary crossings', () => {
  assert.equal(isVersionWithinBounds('7.0.2', '7.0.2', '7.1.0'), true);
  assert.equal(isVersionWithinBounds('7.0.99', '7.0.2', '7.1.0'), true);
  assert.equal(isVersionWithinBounds('7.1.0', '7.0.2', '7.1.0'), false);
  assert.equal(isVersionWithinBounds('0.144.0', '0.144.0', '0.145.0'), true);
  assert.equal(isVersionWithinBounds('0.144.9', '0.144.0', '0.145.0'), true);
  assert.equal(isVersionWithinBounds('0.145.0', '0.144.0', '0.145.0'), false);
  assert.equal(isVersionWithinBounds('latest', '1.0.0', '2.0.0'), false);
});

test('oxlint-tsgolint approved exact pin follows an aligned lockfile revision', () => {
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '7.0.2000'), null);
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '7.0.2001'), '7.0.2001');
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '7.0.2002'), '7.0.2002');
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '7.0.2999'), '7.0.2999');
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '^7.0.2002'), null);
  assert.equal(deriveTsgolintApprovedExactVersion('7.0.2', '7.0.3001'), null);
});

test('oxlint-tsgolint version encoding stays aligned with the pinned TypeScript release', () => {
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.0.2000'), true);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.0.2001'), true);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.0.2999'), true);

  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '0.25.0'), false);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.0.3001'), false);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.1.2001'), false);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2', '7.0.2'), false);
  assert.equal(isTsgolintVersionAlignedWithTypeScript('7.0.2-beta.1', '7.0.2001'), false);
});

test('toolchain version policy keeps removed TypeScript ESLint packages absent', () => {
  const policy = collectToolchainVersionPolicy();
  assert.deepEqual(policy.forbiddenPackageLabels, [
    'TS ESLint parser package',
    'TS ESLint plugin package',
    'TypeScript 6 compatibility package',
  ]);
  assert.equal(policy.forbiddenPackages.length, 3);
});

test('dependency refresh scripts synchronize policy docs and offline package vendors', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const scripts = pkg.scripts || {};

  assert.equal(
    scripts['deps:update:sync-generated'],
    'npm run vendor:offline:packages:refresh && npm run lint:rule-matrix && npm run toolchain:version-policy:sync'
  );
  assert.equal(
    scripts['toolchain:version-policy:sync'],
    'node tools/wp_toolchain_version_policy.mjs --fail-on-violations --out docs/TOOLCHAIN_VERSION_POLICY.md'
  );
  assert.equal(
    scripts['vendor:offline:packages:refresh'],
    'node tools/wp_refresh_offline_npm_vendor.mjs --all && npm run vendor:offline:oxc:refresh'
  );
  assert.equal(
    scripts['vendor:offline:packages:check'],
    'node tools/wp_refresh_offline_npm_vendor.mjs --all --check && npm run vendor:offline:oxc:check'
  );
  assert.equal(
    scripts['vendor:offline:tsx-tests:check-plan'],
    'node tools/wp_refresh_offline_npm_vendor.mjs --profile tsx-tests --check-plan'
  );
  for (const scriptName of ['deps:update:safe', 'deps:update:recommended']) {
    assert.match(
      scripts[scriptName] || '',
      /&& npm run deps:update:sync-generated$/u,
      `${scriptName} must refresh generated dependency policy docs`
    );
  }
  assert.match(scripts['deps:update:recommended'] || '', /npm update .*oxc-parser/u);
  assert.equal(
    scripts['deps:update:oxc'],
    'npm install --save-dev --save-exact=false --save-prefix="^" oxc-parser@0 && npm run deps:update:sync-generated && npm run deps:update:oxc:verify'
  );
  assert.match(scripts['deps:update:oxc:verify'] || '', /wp_ast_adapter_runtime\.test\.js/u);
  assert.match(scripts['deps:update:oxc:verify'] || '', /offline_repair_toolchain_contracts\.test\.js/u);
});

test('toolchain version policy generated docs are current', async () => {
  const policy = collectToolchainVersionPolicy();
  const expected = await createFormattedToolchainVersionPolicyMarkdown(policy);
  const current = fs.readFileSync('docs/TOOLCHAIN_VERSION_POLICY.md', 'utf8');
  assert.equal(current, expected);
});
