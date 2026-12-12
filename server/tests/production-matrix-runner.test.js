import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  REPO_ROOT,
  REQUIRED_EMAIL_AUTH_SUITES,
  REQUIRED_EVIDENCE_SAFETY_SUITES,
  REQUIRED_MATRIX_CHECK_IDS,
  REQUIRED_ROLES,
  REQUIRED_SCREENS_BY_ROLE,
  REQUIRED_THEMES,
  REQUIRED_VIEWPORTS,
  SUITE_SETS,
  assertPg17Version,
  collectSourceManifest,
  createFrozenSourceSnapshot,
  hashDependencyTree,
  hashSnapshotTree,
  isExcludedSecretOrIgnoredPath,
  parseMatrixArgs,
  validateMatrixReport,
} from '../scripts/test-production-matrix.js';

const execFileAsync = promisify(execFile);
const ROOT_URL = 'postgresql://agridispatch:***@127.0.0.1:55432/agridispatch_test';

function buildValidMatrixReport({ runId = 'run-123', shotsDir = '/tmp/shots' } = {}) {
  const checks = REQUIRED_MATRIX_CHECK_IDS.map((id) => ({
    id,
    name: id,
    required: true,
    status: 'pass',
    durationMs: 10,
  }));
  const matrixSummary = [];
  const screenshots = [
    'c01-password-geometry-390',
    'f03-polygon-reload-1440',
    'f09-vietqr-blocked-390',
    'f09-vietqr-decoded-390',
    'f13-evidence-readback-390',
  ].map((base) => ({
    name: `${base}.png`,
    path: join(shotsDir, `${base}.png`),
    bytes: 2048,
    sha256: 'a'.repeat(64),
  }));

  for (const role of REQUIRED_ROLES) {
    const screens = REQUIRED_SCREENS_BY_ROLE[role];
    for (const viewport of REQUIRED_VIEWPORTS) {
      const sizeTag = viewport.split('x')[0];
      for (const theme of REQUIRED_THEMES) {
        for (const screen of screens) {
          matrixSummary.push({ role, screen, viewport, theme, ok: true });
          const name = `role-${role}-${screen}-${sizeTag}-${theme}.png`;
          screenshots.push({
            name,
            path: join(shotsDir, name),
            bytes: 4096,
            sha256: 'b'.repeat(64),
          });
        }
      }
    }
  }

  return {
    suite: 'production-matrix',
    runId,
    storageMode: 'local-disk',
    azureVerified: false,
    dbName: 'agridispatch_acct_000000000000_test',
    shotsDir,
    counts: {
      total: checks.length,
      passed: checks.length,
      failed: 0,
      blocked: 0,
      requiredIncomplete: 0,
    },
    checks,
    matrixSummary,
    screenshots,
    status: 'pass',
  };
}

test('parseMatrixArgs validates TEST_DATABASE_URL, mode, freeze/deps flags, TMPDIR length and outDir boundary', () => {
  const cfg = parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--mode', 'matrix'] });
  assert.equal(cfg.mode, 'matrix');
  assert.equal(cfg.freeze, true);
  assert.equal(cfg.depsMode, 'npm-ci');
  assert.deepEqual(cfg.suites, SUITE_SETS.matrix);

  const noFreezeCfg = parseMatrixArgs({
    env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' },
    argv: ['--mode', 'all', '--no-freeze', '--pg-timeout-ms', '8000'],
  });
  assert.equal(noFreezeCfg.freeze, false);
  assert.equal(noFreezeCfg.depsMode, 'npm-ci');
  assert.equal(noFreezeCfg.pgTimeoutMs, 8000);

  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: 'postgresql://u:***@127.0.0.1:5432/prod', TMPDIR: '/tmp' }, argv: [] }), /_test/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--mode', 'bogus'] }), /unknown mode/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--deps-mode', 'link-verified'] }), /deps-mode/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--deps-mode', 'bogus'] }), /deps-mode/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--pg-timeout-ms', '100'] }), /pg-timeout-ms/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: '/tmp' }, argv: ['--out', join(REPO_ROOT, 'out')] }), /outside the repository/);
  assert.throws(() => parseMatrixArgs({ env: { TEST_DATABASE_URL: ROOT_URL, TMPDIR: `/tmp/${'x'.repeat(60)}` }, argv: [] }), /TMPDIR too long/);
});

test('SUITE_SETS.all includes all runnable browser-v2 suites including lane additions', () => {
  for (const laneSuite of [
    'server/tests/browser-v2/evidence-context-ui.test.mjs',
    'server/tests/browser-v2/deposit-lifecycle-timer.test.mjs',
    'server/tests/browser-v2/realtime-ui.test.mjs',
    'server/tests/browser-v2/realtime-offline.test.mjs',
    'server/tests/browser-v2/service-management.test.mjs',
  ]) {
    assert.equal(SUITE_SETS.all.includes(laneSuite), true, `SUITE_SETS.all missing ${laneSuite}`);
  }
  assert.equal(SUITE_SETS.all.includes('server/tests/browser-v2/cdp.mjs'), false);
  assert.equal(SUITE_SETS.all.includes('server/tests/browser-v2/production-matrix-cdp.mjs'), false);
});

test('all modes include mandatory evidence safety and email auth security suites', () => {
  assert.deepEqual(REQUIRED_EVIDENCE_SAFETY_SUITES, [
    'server/tests/integration/evidence-safety-race.test.js',
    'server/tests/integration/evidence-reconcile-contexts.test.js',
    'server/tests/integration/evidence-upgrade-runtime.test.js',
  ]);
  for (const suite of REQUIRED_EVIDENCE_SAFETY_SUITES) {
    assert.equal(existsSync(join(REPO_ROOT, suite)), true, `missing required evidence safety suite ${suite}`);
  }
  assert.deepEqual(REQUIRED_EMAIL_AUTH_SUITES, [
    'server/tests/integration/email-auth-security.test.js',
  ]);
  for (const suite of REQUIRED_EMAIL_AUTH_SUITES) {
    assert.equal(existsSync(join(REPO_ROOT, suite)), true, `missing required email auth suite ${suite}`);
  }
});

test('SUITE_SETS.all covers every runnable browser-v2 entrypoint on disk', async () => {
  const dir = join(REPO_ROOT, 'server', 'tests', 'browser-v2');
  const files = (await import('node:fs/promises')).readdir(dir);
  const helpers = new Set(['cdp.mjs', 'production-matrix-cdp.mjs']);
  const expected = (await files)
    .filter((f) => (f.endsWith('.mjs') || f.endsWith('.js')) && !helpers.has(f))
    .map((f) => `server/tests/browser-v2/${f}`)
    .sort();
  const actual = [...SUITE_SETS.all].sort();
  assert.deepEqual(actual, expected);
});

test('queryPgVersion enforces deadline against unresponsive socket', async () => {
  const net = await import('node:net');
  const { queryPgVersion } = await import('../scripts/test-production-matrix.js');
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    // Intentionally accept TCP connection and never respond to PG startup packet
  });
  server.unref();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const started = Date.now();
  try {
    await assert.rejects(
      queryPgVersion(`postgresql://agridispatch:x@127.0.0.1:${port}/agridispatch_test`, 1000),
      /deadline|timeout|terminated/i,
    );
    assert.ok(Date.now() - started < 4000, 'queryPgVersion did not abort near deadline');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  }
});

test('assertPg17Version enforces PostgreSQL major 17 fail-closed', () => {
  assert.deepEqual(assertPg17Version(170012, 'PostgreSQL 17.12 on x86_64-pc-linux-musl'), { major: 17, serverVersionNum: 170012 });
  assert.throws(() => assertPg17Version(160008, 'PostgreSQL 16.8'), /PostgreSQL major 17 required/);
  assert.throws(() => assertPg17Version(180000, 'PostgreSQL 18.0'), /PostgreSQL major 17 required/);
  assert.throws(() => assertPg17Version(NaN, 'unknown'), /PostgreSQL major 17 required/);
});

test('isExcludedSecretOrIgnoredPath filters secrets at all depths while keeping example templates', () => {
  assert.equal(isExcludedSecretOrIgnoredPath('.env'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('server/.env.local'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('infra/secrets/app.key'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('certs/ca.pem'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('infra/prod.tfvars'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('kubeconfig-prod'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('node_modules/pg/index.js'), true);
  assert.equal(isExcludedSecretOrIgnoredPath('../outside'), true);

  assert.equal(isExcludedSecretOrIgnoredPath('.env.example'), false);
  assert.equal(isExcludedSecretOrIgnoredPath('infra/prod.tfvars.example'), false);
  assert.equal(isExcludedSecretOrIgnoredPath('server/src/app.js'), false);
});

test('collectSourceManifest binds git HEAD and excludes nested secrets and external symlinks', async (t) => {
  if (existsSync(join(REPO_ROOT, '.git'))) {
    const manifest = await collectSourceManifest(REPO_ROOT);
    assert.match(manifest.headSha, /^[0-9a-f]{40}$/);
    assert.match(manifest.dirtyManifestSha256, /^[0-9a-f]{64}$/);
    assert.equal(Array.isArray(manifest.dirtyFiles), true);
    assert.equal(manifest.dirtyFiles.some((f) => isExcludedSecretOrIgnoredPath(f.path)), false);
  }
  const work = await mkdtemp(join(tmpdir(), 'agri-manifest-test-'));
  const repoDir = join(work, 'repo');
  const outsideDir = join(work, 'outside');
  t.after(() => rm(work, { recursive: true, force: true }));
  await mkdir(join(repoDir, 'server', 'sub'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE');
  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.test']);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  await writeFile(join(repoDir, 'server', 'app.js'), 'export const v = 1;\n');
  await execFileAsync('git', ['-C', repoDir, 'add', '.']);
  await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  await writeFile(join(repoDir, 'server', 'sub', '.env.production'), 'DB_PASS=nope\n');
  await symlink(join(outsideDir, 'secret.txt'), join(repoDir, 'server', 'ext-link.txt'));
  const fixtureManifest = await collectSourceManifest(repoDir);
  assert.match(fixtureManifest.headSha, /^[0-9a-f]{40}$/);
  assert.match(fixtureManifest.dirtyManifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(fixtureManifest.dirtyFiles.some((f) => isExcludedSecretOrIgnoredPath(f.path)), false);
  assert.equal(fixtureManifest.excludedSecrets.includes('server/sub/.env.production'), true);
  assert.equal(fixtureManifest.excludedExternalSymlinks.includes('server/ext-link.txt'), true);
});

test('createFrozenSourceSnapshot isolates base + dirty files, strips nested secrets, blocks external symlinks, and detects tampering', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'agri-snap-test-'));
  const repoDir = join(work, 'repo');
  const outsideDir = join(work, 'outside');
  const snapDir = join(work, 'snapshot');
  t.after(() => rm(work, { recursive: true, force: true }));

  await mkdir(join(repoDir, 'server', 'sub'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE');

  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.test']);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);

  const lockContent = JSON.stringify({ name: 'test-app', lockfileVersion: 3, packages: {} }, null, 2);
  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2));
  await writeFile(join(repoDir, 'package-lock.json'), lockContent);
  await writeFile(join(repoDir, '.env.example'), 'PORT=3000\n');
  await writeFile(join(repoDir, 'server', 'app.js'), 'export const v = 1;\n');
  await writeFile(join(repoDir, 'server', 'to-delete.js'), 'delete me\n');
  await execFileAsync('git', ['-C', repoDir, 'add', '.']);
  await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);

  // Dirty modifications + untracked files + nested .env + external symlink + deletion
  await writeFile(join(repoDir, 'server', 'app.js'), 'export const v = 2;\n');
  await writeFile(join(repoDir, 'server', 'sub', 'new.js'), 'export const added = true;\n');
  await writeFile(join(repoDir, '.env'), 'SECRET=123\n');
  await writeFile(join(repoDir, 'server', 'sub', '.env.production'), 'DB_PASS=nope\n');
  await writeFile(join(repoDir, 'server', 'sub', 'leak.key'), 'PRIVATE_KEY\n');
  await symlink(join(outsideDir, 'secret.txt'), join(repoDir, 'server', 'ext-link.txt'));
  await rm(join(repoDir, 'server', 'to-delete.js'));

  const snap = await createFrozenSourceSnapshot({
    repoRoot: repoDir,
    snapshotDir: snapDir,
    depsMode: 'none',
  });

  assert.equal(existsSync(join(snapDir, '.env')), false, 'root .env must not be copied');
  assert.equal(existsSync(join(snapDir, 'server', 'sub', '.env.production')), false, 'nested .env must not be copied');
  assert.equal(existsSync(join(snapDir, 'server', 'sub', 'leak.key')), false, 'nested .key must not be copied');
  assert.equal(existsSync(join(snapDir, 'server', 'ext-link.txt')), false, 'external symlink must not be copied');
  assert.equal(existsSync(join(snapDir, 'server', 'to-delete.js')), false, 'deleted tracked file must stay deleted');
  assert.equal(existsSync(join(snapDir, '.env.example')), true, '.env.example must remain');
  assert.equal(await readFile(join(snapDir, 'server', 'app.js'), 'utf8'), 'export const v = 2;\n');
  assert.equal(await readFile(join(snapDir, 'server', 'sub', 'new.js'), 'utf8'), 'export const added = true;\n');
  assert.equal(snap.excludedSecrets.includes('.env'), true);
  assert.equal(snap.excludedSecrets.includes('server/sub/.env.production'), true);
  assert.equal(snap.excludedExternalSymlinks.includes('server/ext-link.txt'), true);
  assert.equal(snap.dependencyContract.lockfileSha256, createHash('sha256').update(lockContent).digest('hex'));

  const before = await hashSnapshotTree(snapDir);
  assert.equal(before.sha256, snap.snapshotSha256);

  // Tampering inside snapshot is detected
  await writeFile(join(snapDir, 'server', 'app.js'), 'export const v = 999;\n');
  const after = await hashSnapshotTree(snapDir);
  assert.notEqual(after.sha256, before.sha256);
});

test('validateMatrixReport fails closed on empty, missing, duplicate, unknown status, required=false, count mismatch, and missing coverage', () => {
  const valid = buildValidMatrixReport();
  assert.deepEqual(validateMatrixReport(valid, { expectedRunId: 'run-123' }), {
    ok: true,
    errors: [],
    requiredIncomplete: [],
  });

  // Empty report / empty checks
  assert.equal(validateMatrixReport({}, { expectedRunId: 'run-123' }).ok, false);
  assert.equal(validateMatrixReport({ suite: 'production-matrix', runId: 'run-123', checks: [] }, { expectedRunId: 'run-123' }).ok, false);

  // Run ID mismatch
  assert.equal(validateMatrixReport(buildValidMatrixReport({ runId: 'other' }), { expectedRunId: 'run-123' }).ok, false);

  // Storage mode tampering (e.g. claiming azure instead of local-disk)
  const azureClaim = buildValidMatrixReport();
  azureClaim.storageMode = 'azure-blob';
  assert.equal(validateMatrixReport(azureClaim, { expectedRunId: 'run-123' }).ok, false);

  // Missing required check (e.g. evidence-031-contexts dropped)
  const missingReq = buildValidMatrixReport();
  missingReq.checks = missingReq.checks.filter((c) => c.id !== 'evidence-031-contexts');
  missingReq.counts.total -= 1;
  missingReq.counts.passed -= 1;
  assert.equal(validateMatrixReport(missingReq, { expectedRunId: 'run-123' }).ok, false);

  // Required check downgraded to required: false (fail-open attempt)
  const downgraded = buildValidMatrixReport();
  downgraded.checks.find((c) => c.id === 'evidence-031-contexts').required = false;
  assert.equal(validateMatrixReport(downgraded, { expectedRunId: 'run-123' }).ok, false);

  // Duplicate check ID
  const dup = buildValidMatrixReport();
  dup.checks.push({ ...dup.checks[0] });
  dup.counts.total += 1;
  dup.counts.passed += 1;
  assert.equal(validateMatrixReport(dup, { expectedRunId: 'run-123' }).ok, false);

  // Unknown status (e.g. skip)
  const unknownStatus = buildValidMatrixReport();
  unknownStatus.checks[0].status = 'skip';
  assert.equal(validateMatrixReport(unknownStatus, { expectedRunId: 'run-123' }).ok, false);

  // Required check blocked while status claims pass
  const fakePass = buildValidMatrixReport();
  fakePass.checks.find((c) => c.id === 'sse-ui-delivery-reconnect').status = 'blocked';
  assert.equal(validateMatrixReport(fakePass, { expectedRunId: 'run-123' }).ok, false);

  // Incomplete 60-cell matrix coverage
  const partialMatrix = buildValidMatrixReport();
  partialMatrix.matrixSummary.pop();
  assert.equal(validateMatrixReport(partialMatrix, { expectedRunId: 'run-123' }).ok, false);

  // Missing required screenshot (any of 60 role shots)
  const missingShot = buildValidMatrixReport();
  missingShot.screenshots = missingShot.screenshots.filter((s) => s.name !== 'role-quan-tri-A-01-390-dark.png');
  assert.equal(validateMatrixReport(missingShot, { expectedRunId: 'run-123' }).ok, false);

  const missingSecondScreenShot = buildValidMatrixReport();
  missingSecondScreenShot.screenshots = missingSecondScreenShot.screenshots.filter((s) => s.name !== 'role-nong-dan-F-02-1440-light.png');
  assert.equal(validateMatrixReport(missingSecondScreenShot, { expectedRunId: 'run-123' }).ok, false);

  // Unknown check ID rejected even when counts match
  const unknownId = buildValidMatrixReport();
  unknownId.checks.push({ id: 'extra-unknown-check', name: 'extra', required: false, status: 'pass', durationMs: 1 });
  unknownId.counts.total += 1;
  unknownId.counts.passed += 1;
  assert.equal(validateMatrixReport(unknownId, { expectedRunId: 'run-123' }).ok, false);
});

test('createFrozenSourceSnapshot and collectSourceManifest block ancestor symlink traversal, exclude tracked HEAD secrets before archive, and hash node_modules', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'agri-ancestor-test-'));
  const repoDir = join(work, 'repo');
  const outsideDir = join(work, 'outside');
  const snapDir = join(work, 'snapshot');
  t.after(() => rm(work, { recursive: true, force: true }));

  await mkdir(join(repoDir, 'server', 'sub'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'child.txt'), 'OUTSIDE_LEAKED_BYTES');

  await execFileAsync('git', ['init', '-b', 'main', repoDir]);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.test']);
  await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);

  await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2));
  await writeFile(join(repoDir, 'package-lock.json'), JSON.stringify({ name: 'test-app', lockfileVersion: 3, packages: {} }, null, 2));
  await writeFile(join(repoDir, 'server', 'sub', 'child.txt'), 'SAFE_TRACKED_BYTES');
  await writeFile(join(repoDir, '.env.tracked'), 'SHOULD_NEVER_BE_ARCHIVED=1\n');
  await execFileAsync('git', ['-C', repoDir, 'add', '.']);
  await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);

  // Replace tracked directory server/sub with a symlink pointing outside repoRoot!
  await rm(join(repoDir, 'server', 'sub'), { recursive: true, force: true });
  await symlink(outsideDir, join(repoDir, 'server', 'sub'));

  const manifest = await collectSourceManifest(repoDir);
  assert.equal(manifest.excludedExternalSymlinks.includes('server/sub'), true);
  assert.equal(
    manifest.dirtyFiles.some((f) => f.path === 'server/sub/child.txt' && f.kind === 'file'),
    false,
    'collectSourceManifest must never read tracked child through an ancestor symlink',
  );

  const snap = await createFrozenSourceSnapshot({ repoRoot: repoDir, snapshotDir: snapDir, depsMode: 'none' });
  assert.equal(snap.excludedSecrets.includes('.env.tracked'), true);
  assert.equal(existsSync(join(snapDir, '.env.tracked')), false, 'tracked secret must be excluded before archive');
  const childPath = join(snapDir, 'server', 'sub', 'child.txt');
  if (existsSync(childPath)) {
    assert.notEqual(await readFile(childPath, 'utf8'), 'OUTSIDE_LEAKED_BYTES');
  }

  // Dependency tree hashing detects tampering and rejects external symlinks
  await mkdir(join(snapDir, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(snapDir, 'node_modules', 'pkg', 'index.js'), 'export const ok = 1;\n');
  const depsBefore = await hashDependencyTree(join(snapDir, 'node_modules'), snapDir);
  assert.equal(depsBefore.fileCount, 1);
  await writeFile(join(snapDir, 'node_modules', 'pkg', 'index.js'), 'export const ok = 2;\n');
  const depsAfter = await hashDependencyTree(join(snapDir, 'node_modules'), snapDir);
  assert.notEqual(depsAfter.sha256, depsBefore.sha256);

  await symlink(outsideDir, join(snapDir, 'node_modules', 'pkg', 'escape'));
  await assert.rejects(() => hashDependencyTree(join(snapDir, 'node_modules'), snapDir), /external symlink/i);
});

test('validateMatrixReport verifies real PNG files on disk within run shotsDir and rejects /dev/null or tampered bytes', async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'agri-shots-val-'));
  const shotsDir = join(work, 'shots');
  await mkdir(shotsDir, { recursive: true });
  t.after(() => rm(work, { recursive: true, force: true }));

  const validPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(1200, 0x41),
  ]);
  const validSha = createHash('sha256').update(validPng).digest('hex');
  const report = buildValidMatrixReport({ runId: 'run-123', shotsDir });
  for (const s of report.screenshots) {
    await writeFile(s.path, validPng);
    s.bytes = validPng.length;
    s.sha256 = validSha;
  }

  assert.equal(
    validateMatrixReport(report, { expectedRunId: 'run-123', checkFilesOnDisk: true, expectedShotsDir: shotsDir }).ok,
    true,
  );

  // /dev/null spoof rejected
  const devNullReport = globalThis.structuredClone(report);
  devNullReport.screenshots[0].path = '/dev/null';
  assert.equal(
    validateMatrixReport(devNullReport, { expectedRunId: 'run-123', checkFilesOnDisk: true, expectedShotsDir: shotsDir }).ok,
    false,
  );

  // Non-PNG bytes rejected
  const fakePngReport = globalThis.structuredClone(report);
  const badBytes = Buffer.alloc(1500, 0x58);
  await writeFile(fakePngReport.screenshots[0].path, badBytes);
  fakePngReport.screenshots[0].bytes = badBytes.length;
  fakePngReport.screenshots[0].sha256 = createHash('sha256').update(badBytes).digest('hex');
  assert.equal(
    validateMatrixReport(fakePngReport, { expectedRunId: 'run-123', checkFilesOnDisk: true, expectedShotsDir: shotsDir }).ok,
    false,
  );

  // Symlink shot rejected
  await rm(fakePngReport.screenshots[0].path);
  await symlink('/dev/null', fakePngReport.screenshots[0].path);
  assert.equal(
    validateMatrixReport(fakePngReport, { expectedRunId: 'run-123', checkFilesOnDisk: true, expectedShotsDir: shotsDir }).ok,
    false,
  );
});
