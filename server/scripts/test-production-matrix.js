// DEV-44 aggregate production-matrix runner.
// Enforces PG17 + deadlines, builds an immutable temp source snapshot (git archive + allowlisted dirty overrides,
// secrets excluded at all depths, external symlinks never copied, lockfile/dependency contract recorded),
// validates fail-closed required check inventory & 60-cell role/viewport/theme coverage, and binds runId.
import { execFile, spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDisposableRoot } from '../tests/helpers/test-db.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CHROMIUM_TMPDIR_MAX = 60;
const MAX_LOG_CHARS = 256 * 1024;
const DEFAULT_CASE_TIMEOUT_MS = 600_000;
const DEFAULT_PG_TIMEOUT_MS = 10_000;

export const VALID_CHECK_STATUSES = Object.freeze(['pass', 'fail', 'blocked']);

export const REQUIRED_EVIDENCE_SAFETY_SUITES = Object.freeze([
  'server/tests/integration/evidence-safety-race.test.js',
  'server/tests/integration/evidence-reconcile-contexts.test.js',
  'server/tests/integration/evidence-upgrade-runtime.test.js',
]);

export const REQUIRED_EMAIL_AUTH_SUITES = Object.freeze([
  'server/tests/integration/email-auth-security.test.js',
]);

export const REQUIRED_MATRIX_CHECK_IDS = Object.freeze([
  'auth-password-geometry-reload',
  'gis-f03-polygon-reload',
  'vietqr-emvco-decode-and-block',
  'evidence-upload-real-readback',
  'evidence-031-contexts',
  'sse-backend-stream',
  'sse-ui-delivery-reconnect',
  'five-roles-matrix-1440-390-light-dark',
  'browser-errors-clean',
]);

export const REQUIRED_ROLES = Object.freeze(['nong-dan', 'htx', 'chu-may', 'tho-lai', 'quan-tri']);
export const REQUIRED_VIEWPORTS = Object.freeze(['1440x900', '390x844']);
export const REQUIRED_THEMES = Object.freeze(['light', 'dark']);
export const REQUIRED_SCREENS_BY_ROLE = Object.freeze({
  'nong-dan': ['F-01', 'F-02', 'F-07'],
  htx: ['H-01', 'H-02', 'H-03'],
  'chu-may': ['P-01', 'P-04', 'P-07'],
  'tho-lai': ['O-01', 'O-03', 'O-08'],
  'quan-tri': ['A-01', 'A-03', 'A-04'],
});

export const REQUIRED_FLOW_SHOTS = Object.freeze([
  'c01-password-geometry-390.png',
  'f03-polygon-reload-1440.png',
  'f09-vietqr-blocked-390.png',
  'f09-vietqr-decoded-390.png',
  'f13-evidence-readback-390.png',
]);

export const EXPECTED_ROLE_SHOT_COUNT = REQUIRED_ROLES.length * REQUIRED_VIEWPORTS.length * REQUIRED_THEMES.length
  * Math.max(...Object.values(REQUIRED_SCREENS_BY_ROLE).map((s) => s.length));

export const SUITE_SETS = {
  matrix: ['server/tests/browser-v2/production-matrix.test.mjs'],
  dev44: [
    'server/tests/browser-v2/production-matrix.test.mjs',
    'server/tests/browser-v2/evidence-context-ui.test.mjs',
    'server/tests/browser-v2/auth-account.test.mjs',
    'server/tests/browser-v2/common-access.test.mjs',
    'server/tests/browser-v2/field-map.test.mjs',
    'server/tests/browser-v2/deposit-vietqr.test.mjs',
    'server/tests/browser-v2/d7-role-ui.test.mjs',
  ],
  all: [
    'server/tests/browser-v2/production-matrix.test.mjs',
    'server/tests/browser-v2/shared-shell-layout.test.mjs',
    'server/tests/browser-v2/landing.test.mjs',
    'server/tests/browser-v2/common-access.test.mjs',
    'server/tests/browser-v2/public-catalog.test.mjs',
    'server/tests/browser-v2/auth-account.test.mjs',
    'server/tests/browser-v2/email-auth-flow.mjs',
    'server/tests/browser-v2/farmer-activity-readback.test.mjs',
    'server/tests/browser-v2/farmer-slice1-flow.test.mjs',
    'server/tests/browser-v2/field-map.test.mjs',
    'server/tests/browser-v2/coop-cluster-map.test.mjs',
    'server/tests/browser-v2/layout-review.test.mjs',
    'server/tests/browser-v2/farmer-edge-roles.test.mjs',
    'server/tests/browser-v2/provider-overview-shift.test.mjs',
    'server/tests/browser-v2/provider-fleet-jobs.test.mjs',
    'server/tests/browser-v2/provider-settlement-claim.test.mjs',
    'server/tests/browser-v2/operator-workforce-filters.test.mjs',
    'server/tests/browser-v2/d7-coop-ui.test.mjs',
    'server/tests/browser-v2/d7-role-ui.test.mjs',
    'server/tests/browser-v2/harvest-journey.mjs',
    'server/tests/browser-v2/deposit-vietqr.test.mjs',
    'server/tests/browser-v2/deposit-lifecycle-timer.test.mjs',
    'server/tests/browser-v2/local-monitoring.test.mjs',
    'server/tests/browser-v2/workforce-path.test.mjs',
    'server/tests/browser-v2/boundary-harvest-facts.mjs',
    'server/tests/browser-v2/admin-platform-controls.test.mjs',
    'server/tests/browser-v2/evidence-context-ui.test.mjs',
    'server/tests/browser-v2/realtime-ui.test.mjs',
    'server/tests/browser-v2/service-management.test.mjs',
    'server/tests/browser-v2/integrated-sse-services-evidence.test.mjs',
    'server/tests/browser-v2/auth-figma-parity.test.mjs',
    'server/tests/browser-v2/ui-figma-common.test.mjs',
    'server/tests/browser-v2/hiring-ui-local.test.mjs',
    'server/tests/browser-v2/ui-hiring-figma.test.mjs',
  ],
};

function inside(parent, child) {
  const target = resolve(child);
  return target === resolve(parent) || target.startsWith(resolve(parent) + sep);
}

function runSafeId(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolveExec, rejectExec) => {
    execFile(bin, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) rejectExec(Object.assign(err, { stdout, stderr }));
      else resolveExec({ stdout, stderr });
    });
  });
}

export function isExcludedSecretOrIgnoredPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return true;
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => seg === '..' || seg === '.')) return true;
  const segments = norm.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (['.git', 'node_modules', '.terraform', '.ci-ephemeral', 'coverage', 'system-results'].includes(seg)) {
      return true;
    }
    if (/^\.env(?:\.|$)/i.test(seg) && seg.toLowerCase() !== '.env.example') return true;
    if (/^(?:kubeconfig.*|.*-kubeconfig|backend\.hcl)$/i.test(seg)) return true;
    if (/\.(?:pem|key|p12|pfx|tfstate(?:\..*)?|tfplan)$/i.test(seg)) return true;
    if (/\.tfvars(?:\.json)?$/i.test(seg) && !/\.tfvars\.example$/i.test(seg)) return true;
  }
  return false;
}

export function parseMatrixArgs({ env = process.env, argv = [] } = {}) {
  const rootUrl = parseDisposableRoot(env.TEST_DATABASE_URL ?? '').href;
  let mode = 'dev44';
  let outArg = null;
  let caseTimeoutMs = DEFAULT_CASE_TIMEOUT_MS;
  let pgTimeoutMs = DEFAULT_PG_TIMEOUT_MS;
  let freeze = true;
  let depsMode = 'npm-ci';

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--mode') mode = argv[++i] ?? '';
    else if (flag === '--out') outArg = argv[++i] ?? '';
    else if (flag === '--timeout-ms') caseTimeoutMs = Number(argv[++i]);
    else if (flag === '--pg-timeout-ms') pgTimeoutMs = Number(argv[++i]);
    else if (flag === '--freeze') freeze = true;
    else if (flag === '--no-freeze') freeze = false;
    else if (flag === '--deps-mode') depsMode = argv[++i] ?? '';
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!Object.hasOwn(SUITE_SETS, mode)) throw new Error(`unknown mode: ${mode}`);
  if (!Number.isFinite(caseTimeoutMs) || caseTimeoutMs < 5000) throw new Error('invalid --timeout-ms');
  if (!Number.isFinite(pgTimeoutMs) || pgTimeoutMs < 1000) throw new Error('invalid --pg-timeout-ms (minimum 1000ms)');
  if (depsMode !== 'npm-ci') {
    throw new Error(`invalid --deps-mode: ${depsMode} (only npm-ci supported)`);
  }
  const tmpBase = env.TMPDIR ?? tmpdir();
  if (!isAbsolute(tmpBase) || inside(REPO_ROOT, tmpBase)) throw new Error('TMPDIR must be outside the repository');
  if (tmpBase.length > CHROMIUM_TMPDIR_MAX) {
    throw new Error(`TMPDIR too long for Chromium (${tmpBase.length} > ${CHROMIUM_TMPDIR_MAX} chars)`);
  }
  const outDir = outArg === null ? join(resolve(tmpBase), 'agri-production-matrix-results') : resolve(outArg);
  if (inside(REPO_ROOT, outDir)) throw new Error('--out must be outside the repository');
  return {
    rootUrl,
    mode,
    suites: SUITE_SETS[mode],
    outDir,
    tmpBase: resolve(tmpBase),
    chromiumBin: env.CHROMIUM_BIN || 'chromium',
    caseTimeoutMs,
    pgTimeoutMs,
    freeze,
    depsMode,
  };
}

function parsePorcelainZ(statusBuf) {
  const tokens = statusBuf.toString('utf8').split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (code.startsWith('R') || code.startsWith('C')) {
      const oldPath = tokens[i + 1];
      i++;
      if (oldPath) entries.push({ code: 'D ', relPath: oldPath });
    }
    if (relPath) entries.push({ code, relPath });
  }
  return entries;
}

async function resolveSafeSymlink(repoRoot, absPath, repoReal = null) {
  const target = await readlink(absPath);
  const resolved = resolve(dirname(absPath), target);
  if (!inside(repoRoot, resolved)) return { target, resolved, internal: false };
  const rootReal = repoReal || (await realpath(repoRoot));
  // Check nearest existing ancestor of target so chained internal->external symlinks are caught too.
  let probe = resolved;
  while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
  const targetReal = existsSync(probe) ? await realpath(probe) : probe;
  return { target, resolved, internal: inside(rootReal, targetReal) };
}

async function inspectSafeRepoPath(repoRoot, relPath, repoReal) {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const absPath = resolve(repoRoot, norm);
  if (!inside(repoRoot, absPath)) return { ok: false, reason: 'outside-root' };
  const segments = norm.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const curRel = segments.slice(0, i + 1).join('/');
    const curAbs = join(repoRoot, curRel);
    const lst = await lstat(curAbs).catch((err) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!lst) return { ok: true, kind: 'deleted', absPath };
    const isLeaf = i === segments.length - 1;
    if (!isLeaf) {
      if (lst.isSymbolicLink()) {
        const link = await resolveSafeSymlink(repoRoot, curAbs, repoReal);
        return {
          ok: false,
          reason: link.internal ? 'ancestor-symlink' : 'external-symlink',
          at: curRel,
        };
      }
      if (!lst.isDirectory()) return { ok: false, reason: 'ancestor-not-dir', at: curRel };
      const curReal = await realpath(curAbs);
      if (!inside(repoReal, curReal)) return { ok: false, reason: 'ancestor-realpath-escape', at: curRel };
    } else {
      if (lst.isSymbolicLink()) {
        const link = await resolveSafeSymlink(repoRoot, curAbs, repoReal);
        if (!link.internal) return { ok: false, reason: 'external-symlink', at: curRel };
        return { ok: true, kind: 'symlink', lst, link, absPath };
      }
      const curReal = await realpath(curAbs);
      if (!inside(repoReal, curReal)) return { ok: false, reason: 'realpath-escape', at: curRel };
      return { ok: true, kind: lst.isDirectory() ? 'dir' : 'file', lst, absPath };
    }
  }
  return { ok: false, reason: 'empty-path' };
}

export async function collectSourceManifest(repoRoot = REPO_ROOT) {
  const repoReal = await realpath(repoRoot);
  const { stdout: headOut } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
  const { stdout: branchOut } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const { stdout: statusBuf } = await execFileAsync(
    'git',
    ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { encoding: 'buffer' },
  );

  const entries = parsePorcelainZ(statusBuf);
  const dirtyFiles = [];
  const excludedSecrets = [];
  const excludedExternalSymlinks = [];

  for (const { code, relPath } of entries) {
    if (isExcludedSecretOrIgnoredPath(relPath)) {
      excludedSecrets.push(relPath);
      continue;
    }
    const inspected = await inspectSafeRepoPath(repoRoot, relPath, repoReal);
    if (!inspected.ok) {
      if (inspected.reason === 'external-symlink' || inspected.reason === 'ancestor-symlink') {
        excludedExternalSymlinks.push(inspected.at || relPath);
      }
      continue;
    }
    if (inspected.kind === 'deleted') {
      dirtyFiles.push({ path: relPath, gitStatus: code, kind: 'deleted', bytes: 0, sha256: null });
    } else if (inspected.kind === 'symlink') {
      dirtyFiles.push({
        path: relPath,
        gitStatus: code,
        kind: 'symlink',
        bytes: Buffer.byteLength(inspected.link.target),
        sha256: createHash('sha256').update(`symlink:${inspected.link.target}`).digest('hex'),
      });
    } else if (inspected.kind === 'file') {
      const bytes = await readFile(inspected.absPath);
      dirtyFiles.push({
        path: relPath,
        gitStatus: code,
        kind: 'file',
        bytes: inspected.lst.size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    } else if (inspected.kind === 'dir') {
      dirtyFiles.push({ path: relPath, gitStatus: code, kind: 'dir', bytes: 0, sha256: null });
    }
  }

  dirtyFiles.sort((a, b) => a.path.localeCompare(b.path));
  excludedSecrets.sort();
  excludedExternalSymlinks.sort();
  const manifestHash = createHash('sha256').update(JSON.stringify({ head: headOut.trim(), dirtyFiles })).digest('hex');
  return {
    headSha: headOut.trim(),
    branch: branchOut.trim(),
    clean: dirtyFiles.length === 0,
    dirtyCount: dirtyFiles.length,
    dirtyManifestSha256: manifestHash,
    dirtyFiles,
    excludedSecrets,
    excludedExternalSymlinks,
  };
}

export async function hashSnapshotTree(rootDir) {
  const entries = [];
  async function walk(curRel) {
    const absDir = curRel ? join(rootDir, curRel) : rootDir;
    const dirents = await readdir(absDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const rel = curRel ? posix.join(curRel, d.name) : d.name;
      if (rel === 'node_modules' || rel.startsWith('node_modules/')) continue;
      if (isExcludedSecretOrIgnoredPath(rel)) {
        throw new Error(`secret or excluded path found inside snapshot: ${rel}`);
      }
      const abs = join(rootDir, rel);
      const lst = await lstat(abs);
      if (lst.isSymbolicLink()) {
        const link = await resolveSafeSymlink(rootDir, abs);
        if (!link.internal) throw new Error(`external symlink found inside snapshot: ${rel}`);
        entries.push({ path: rel, kind: 'symlink', sha256: createHash('sha256').update(`symlink:${link.target}`).digest('hex') });
      } else if (lst.isDirectory()) {
        await walk(rel);
      } else if (lst.isFile()) {
        const bytes = await readFile(abs);
        entries.push({ path: rel, kind: 'file', bytes: lst.size, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  }
  await walk('');
  const sha256 = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  return { fileCount: entries.length, sha256 };
}

async function copySafeDirtyDirectory(repoRoot, srcDir, snapRoot, relBase, repoReal, excludedSecrets, excludedExternalSymlinks) {
  const dirents = await readdir(srcDir, { withFileTypes: true });
  for (const d of dirents) {
    const rel = posix.join(relBase, d.name);
    if (isExcludedSecretOrIgnoredPath(rel)) {
      excludedSecrets.push(rel);
      continue;
    }
    const inspected = await inspectSafeRepoPath(repoRoot, rel, repoReal);
    if (!inspected.ok) {
      if (/symlink/.test(inspected.reason)) excludedExternalSymlinks.push(inspected.at || rel);
      continue;
    }
    const absDst = join(snapRoot, rel);
    if (inspected.kind === 'dir') {
      await copySafeDirtyDirectory(repoRoot, join(repoRoot, rel), snapRoot, rel, repoReal, excludedSecrets, excludedExternalSymlinks);
    } else if (inspected.kind === 'symlink') {
      await mkdir(dirname(absDst), { recursive: true });
      await rm(absDst, { force: true, recursive: true });
      await symlink(inspected.link.target, absDst);
    } else if (inspected.kind === 'file') {
      await mkdir(dirname(absDst), { recursive: true });
      await copyFile(inspected.absPath, absDst);
      await chmod(absDst, inspected.lst.mode & 0o777);
    }
  }
}

// Only tracked paths that are vetted (no secret pattern, no symlink or submodule, no symlinked ancestor) may enter
// the archive. Excluded bytes therefore never land on disk even temporarily.
async function vettedTrackedPaths(repoRoot, repoReal) {
  const { stdout } = await execFileAsync(
    'git',
    ['-C', repoRoot, 'ls-tree', '-r', '-z', '--full-tree', 'HEAD'],
    { encoding: 'buffer' },
  );
  const paths = [];
  const excluded = [];
  for (const record of stdout.toString('utf8').split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const mode = record.slice(0, tab).split(' ')[0];
    const relPath = record.slice(tab + 1);
    if (isExcludedSecretOrIgnoredPath(relPath)) {
      excluded.push(relPath);
      continue;
    }
    if (mode === '120000' || mode === '160000') {
      excluded.push(relPath);
      continue;
    }
    const inspected = await inspectSafeRepoPath(repoRoot, relPath, repoReal);
    if (!inspected.ok) {
      excluded.push(inspected.at || relPath);
      continue;
    }
    paths.push(relPath);
  }
  return { paths, excluded };
}

export async function hashDependencyTree(rootDir, snapshotRoot = rootDir) {
  const snapReal = await realpath(snapshotRoot);
  const entries = [];
  async function walk(curRel) {
    const absDir = curRel ? join(rootDir, curRel) : rootDir;
    const dirents = await readdir(absDir, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const rel = curRel ? posix.join(curRel, d.name) : d.name;
      const abs = join(rootDir, rel);
      const lst = await lstat(abs);
      if (lst.isSymbolicLink()) {
        const target = await readlink(abs);
        const resolved = resolve(dirname(abs), target);
        let probe = resolved;
        while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
        const targetReal = existsSync(probe) ? await realpath(probe) : probe;
        if (!inside(snapReal, targetReal)) throw new Error(`external symlink found inside dependency tree: ${rel} -> ${target}`);
        entries.push({ path: rel, kind: 'symlink', sha256: createHash('sha256').update(`symlink:${target}`).digest('hex') });
      } else if (lst.isDirectory()) {
        await walk(rel);
      } else if (lst.isFile()) {
        const bytes = await readFile(abs);
        entries.push({ path: rel, kind: 'file', bytes: lst.size, sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  }
  await walk('');
  return { fileCount: entries.length, sha256: createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
}

export async function createFrozenSourceSnapshot({ repoRoot = REPO_ROOT, snapshotDir, depsMode = 'npm-ci' }) {
  if (!snapshotDir || inside(repoRoot, snapshotDir)) {
    throw new Error('snapshotDir must be an isolated directory outside repoRoot');
  }
  await rm(snapshotDir, { recursive: true, force: true });
  await mkdir(snapshotDir, { recursive: true, mode: 0o700 });

  const repoReal = await realpath(repoRoot);
  const { stdout: headOut } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', 'HEAD']);
  const { stdout: branchOut } = await execFileAsync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const headSha = headOut.trim();
  const branch = branchOut.trim();

  // Extract only vetted tracked HEAD paths; secrets and escaping symlinks never enter the archive.
  const vetted = await vettedTrackedPaths(repoRoot, repoReal);
  const archiveTar = `${snapshotDir}.tar`;
  try {
    for (let i = 0; i < vetted.paths.length; i += 200) {
      await execFileAsync('git', ['-C', repoRoot, 'archive', '--format=tar', `--output=${archiveTar}`, headSha, '--', ...vetted.paths.slice(i, i + 200)]);
      await execFileAsync('tar', ['-xf', archiveTar, '-C', snapshotDir]);
    }
  } finally {
    await rm(archiveTar, { force: true });
  }

  // Overlay dirty allowlisted files without copying secrets or external symlinks.
  const { stdout: statusBuf } = await execFileAsync(
    'git',
    ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { encoding: 'buffer' },
  );
  const excludedSecrets = [...vetted.excluded];
  const excludedExternalSymlinks = [];
  for (const { relPath } of parsePorcelainZ(statusBuf)) {
    if (isExcludedSecretOrIgnoredPath(relPath)) {
      excludedSecrets.push(relPath);
      continue;
    }
    const inspected = await inspectSafeRepoPath(repoRoot, relPath, repoReal);
    if (!inspected.ok) {
      if (/symlink/.test(inspected.reason)) excludedExternalSymlinks.push(inspected.at || relPath);
      continue;
    }
    const absDst = resolve(snapshotDir, relPath);
    if (!inside(snapshotDir, absDst)) continue;
    if (inspected.kind === 'deleted') {
      await rm(absDst, { recursive: true, force: true });
    } else if (inspected.kind === 'dir') {
      await copySafeDirtyDirectory(repoRoot, inspected.absPath, snapshotDir, relPath, repoReal, excludedSecrets, excludedExternalSymlinks);
    } else if (inspected.kind === 'symlink') {
      await mkdir(dirname(absDst), { recursive: true });
      await rm(absDst, { recursive: true, force: true });
      await symlink(inspected.link.target, absDst);
    } else if (inspected.kind === 'file') {
      await mkdir(dirname(absDst), { recursive: true });
      await copyFile(inspected.absPath, absDst);
      await chmod(absDst, inspected.lst.mode & 0o777);
    }
  }

  // No post-extraction deletion pass: excluded bytes never entered the archive. Verify the invariant instead.
  const tree = await hashSnapshotTree(snapshotDir);
  const lockPath = join(snapshotDir, 'package-lock.json');
  const pkgPath = join(snapshotDir, 'package.json');
  const lockfileSha256 = existsSync(lockPath)
    ? createHash('sha256').update(await readFile(lockPath)).digest('hex')
    : null;
  const packageJsonSha256 = existsSync(pkgPath)
    ? createHash('sha256').update(await readFile(pkgPath)).digest('hex')
    : null;

  let cleanInstall = false;
  let dependencyTreeBefore = null;
  let dependencyTreeAfter = null;
  if (depsMode === 'npm-ci') {
    if (!lockfileSha256) throw new Error('package-lock.json required for npm-ci snapshot dependency install');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const linked = Object.entries(lock.packages ?? {})
      .filter(([, meta]) => Boolean(meta) && (meta.link === true || /^(file:|link:)/.test(meta.resolved ?? '')))
      .map(([name]) => name || '(root)');
    if (linked.length) throw new Error(`package-lock.json contains local/link dependencies: ${linked.join(', ')}`);
    await execFileAsync('npm', ['ci', '--no-audit', '--no-fund'], {
      cwd: snapshotDir,
      timeout: 600_000,
      env: {
        PATH: process.env.PATH ?? '',
        LANG: process.env.LANG ?? 'C.UTF-8',
        HOME: join(dirname(snapshotDir), `npm-home-${runSafeId(snapshotDir)}`),
        npm_config_cache: process.env.npm_config_cache || join(process.env.HOME ?? tmpdir(), '.npm'),
        npm_config_update_notifier: 'false',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
      },
    });
    cleanInstall = true;
    dependencyTreeBefore = await hashDependencyTree(join(snapshotDir, 'node_modules'), snapshotDir);
  }

  return {
    snapshotDir,
    headSha,
    branch,
    snapshotSha256: tree.sha256,
    fileCount: tree.fileCount,
    excludedSecrets: [...new Set(excludedSecrets)].sort(),
    excludedExternalSymlinks: [...new Set(excludedExternalSymlinks)].sort(),
    dependencyContract: {
      depsMode,
      cleanInstall,
      nodeVersion: process.version,
      lockfileSha256,
      packageJsonSha256,
      dependencyTreeBefore,
      dependencyTreeAfter,
    },
  };
}

export function assertPg17Version(serverVersionNum, versionText = '') {
  const num = Number(serverVersionNum);
  const major = Number.isInteger(num) ? Math.floor(num / 10000) : NaN;
  if (major !== 17 || (versionText && !/^PostgreSQL 17\b/.test(versionText))) {
    throw new Error(`PostgreSQL major 17 required, got ${Number.isFinite(major) ? major : 'unknown'} (${versionText || 'no version'})`);
  }
  return { major: 17, serverVersionNum: num };
}

export async function queryPgVersion(rootUrl, timeoutMs = DEFAULT_PG_TIMEOUT_MS) {
  // Loaded lazily so the frozen snapshot is created before any live dependency module is imported.
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    connectionString: rootUrl,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    statement_timeout: timeoutMs,
  });
  let timer = null;
  try {
    const connectAndQuery = (async () => {
      await client.connect();
      const { rows } = await client.query("SELECT version() AS version, current_setting('server_version_num')::int AS server_version_num");
      const version = rows[0]?.version ?? 'unknown';
      const serverVersionNum = rows[0]?.server_version_num;
      const parsed = assertPg17Version(serverVersionNum, version);
      return { version, ...parsed };
    })();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // Destroy the socket so the pending connect/query promise cannot keep the event loop alive.
        try { client.connection?.stream?.destroy(); } catch { /* socket already closed */ }
        reject(new Error(`PostgreSQL preflight exceeded ${timeoutMs}ms deadline`));
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([connectAndQuery, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
    await client.end().catch(() => {});
  }
}

export function validateMatrixReport(report, { expectedRunId = null, checkFilesOnDisk = false, expectedShotsDir = null } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, errors: ['matrix-report.json missing or not an object'], requiredIncomplete: [{ id: 'matrix-report-missing', status: 'fail', reason: 'matrix-report.json missing or invalid' }] };
  }
  if (report.suite !== 'production-matrix') errors.push(`unexpected suite: ${report.suite}`);
  if (expectedRunId && report.runId !== expectedRunId) errors.push(`runId mismatch: expected ${expectedRunId}, got ${report.runId}`);
  if (report.storageMode !== 'local-disk') errors.push(`storageMode must be local-disk, got ${report.storageMode}`);
  if (report.azureVerified !== false) errors.push(`azureVerified must be false for local-disk matrix, got ${report.azureVerified}`);

  if (!Array.isArray(report.checks) || report.checks.length === 0) {
    errors.push('checks array missing or empty');
    return { ok: false, errors, requiredIncomplete: [{ id: 'checks-empty', status: 'fail', reason: 'checks array missing or empty' }] };
  }

  const seenIds = new Set();
  const byId = new Map();
  for (const c of report.checks) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) {
      errors.push('check entry missing string id');
      continue;
    }
    if (!REQUIRED_MATRIX_CHECK_IDS.includes(c.id)) errors.push(`unknown check id: ${c.id}`);
    if (seenIds.has(c.id)) errors.push(`duplicate check id: ${c.id}`);
    seenIds.add(c.id);
    if (typeof c.required !== 'boolean') errors.push(`check ${c.id} missing boolean required flag`);
    if (!VALID_CHECK_STATUSES.includes(c.status)) errors.push(`check ${c.id} has unknown status: ${c.status}`);
    byId.set(c.id, c);
  }

  for (const reqId of REQUIRED_MATRIX_CHECK_IDS) {
    const item = byId.get(reqId);
    if (!item) errors.push(`missing required check: ${reqId}`);
    else if (item.required !== true) errors.push(`required check ${reqId} must have required=true`);
  }

  const passed = report.checks.filter((c) => c.status === 'pass');
  const failed = report.checks.filter((c) => c.status === 'fail');
  const blocked = report.checks.filter((c) => c.status === 'blocked');
  const requiredIncomplete = report.checks.filter((c) => c.required && c.status !== 'pass');

  if (!report.counts || typeof report.counts !== 'object') {
    errors.push('counts object missing');
  } else {
    if (report.counts.total !== report.checks.length) errors.push('counts.total mismatch');
    if (report.counts.passed !== passed.length) errors.push('counts.passed mismatch');
    if (report.counts.failed !== failed.length) errors.push('counts.failed mismatch');
    if (report.counts.blocked !== blocked.length) errors.push('counts.blocked mismatch');
    if (report.counts.requiredIncomplete !== requiredIncomplete.length) errors.push('counts.requiredIncomplete mismatch');
  }

  const expectedStatus = requiredIncomplete.length === 0 && errors.length === 0 ? 'pass' : 'fail';
  if (report.status !== (requiredIncomplete.length === 0 ? 'pass' : 'fail')) {
    errors.push(`report.status (${report.status}) inconsistent with requiredIncomplete (${requiredIncomplete.length})`);
  }
  if (report.status === 'pass' && expectedStatus !== 'pass') {
    errors.push('report.status cannot be pass with validation errors');
  }

  // Verify full 60-cell role/viewport/theme coverage & every required screenshot if five-roles check passed.
  const fiveRoles = byId.get('five-roles-matrix-1440-390-light-dark');
  if (fiveRoles && fiveRoles.status === 'pass') {
    const summary = Array.isArray(report.matrixSummary) ? report.matrixSummary : [];
    const cellKeys = new Set();
    for (const cell of summary) {
      if (!cell || cell.ok !== true) continue;
      const key = `${cell.role}|${cell.screen}|${cell.viewport}|${cell.theme}`;
      if (cellKeys.has(key)) errors.push(`duplicate 5-role matrix combination: ${key}`);
      cellKeys.add(key);
    }
    const expectedShots = new Set(REQUIRED_FLOW_SHOTS);
    let roleShotCount = 0;
    for (const role of REQUIRED_ROLES) {
      const screens = REQUIRED_SCREENS_BY_ROLE[role];
      for (const viewport of REQUIRED_VIEWPORTS) {
        const sizeTag = viewport.split('x')[0];
        for (const theme of REQUIRED_THEMES) {
          for (const screen of screens) {
            const key = `${role}|${screen}|${viewport}|${theme}`;
            if (!cellKeys.has(key)) errors.push(`missing 5-role matrix combination: ${key}`);
            expectedShots.add(`role-${role}-${screen}-${sizeTag}-${theme}.png`);
            roleShotCount += 1;
          }
        }
      }
    }
    if (roleShotCount !== EXPECTED_ROLE_SHOT_COUNT) errors.push(`role shot inventory ${roleShotCount} != ${EXPECTED_ROLE_SHOT_COUNT}`);
    const shots = Array.isArray(report.screenshots) ? report.screenshots : [];
    const shotNames = new Set();
    for (const s of shots) {
      if (!s || typeof s.name !== 'string' || !/^[0-9a-f]{64}$/.test(s.sha256 || '') || !(s.bytes > 1000)) {
        errors.push(`invalid screenshot metadata: ${s?.name ?? 'unknown'}`);
        continue;
      }
      if (!expectedShots.has(s.name)) errors.push(`unexpected screenshot name: ${s.name}`);
      if (shotNames.has(s.name)) errors.push(`duplicate screenshot name: ${s.name}`);
      shotNames.add(s.name);
    }
    for (const reqShot of expectedShots) {
      if (!shotNames.has(reqShot)) errors.push(`missing required screenshot: ${reqShot}`);
    }
    if (shots.length !== expectedShots.size) errors.push(`screenshot count ${shots.length} != ${expectedShots.size}`);
    if (checkFilesOnDisk) {
      const shotsRoot = expectedShotsDir || report.shotsDir;
      if (!shotsRoot || !isAbsolute(shotsRoot)) {
        errors.push(`shotsDir must be an absolute path, got ${shotsRoot}`);
      } else {
        const rootReal = existsSync(shotsRoot) ? realpathSync(shotsRoot) : null;
        if (!rootReal) errors.push(`shotsDir missing on disk: ${shotsRoot}`);
        for (const s of shots) {
          if (!s?.path || !isAbsolute(s.path)) {
            errors.push(`screenshot path must be absolute: ${s?.path ?? s?.name}`);
            continue;
          }
          if (!existsSync(s.path)) {
            errors.push(`screenshot file missing on disk: ${s.path}`);
            continue;
          }
          const lst = lstatSync(s.path);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            errors.push(`screenshot must be a regular non-symlink file: ${s.path}`);
            continue;
          }
          if (!rootReal || !inside(rootReal, realpathSync(s.path))) {
            errors.push(`screenshot outside run shotsDir: ${s.path}`);
            continue;
          }
          const bytes = readFileSync(s.path);
          if (bytes.length !== s.bytes) errors.push(`screenshot size mismatch for ${s.name}: ${bytes.length} != ${s.bytes}`);
          if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) errors.push(`screenshot is not a PNG: ${s.name}`);
          if (createHash('sha256').update(bytes).digest('hex') !== s.sha256) errors.push(`screenshot sha256 mismatch: ${s.name}`);
        }
      }
    }
  }

  return { ok: errors.length === 0 && requiredIncomplete.length === 0, errors, requiredIncomplete };
}

function redact(text, secrets) {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('[REDACTED]');
  return out;
}

async function runSuite(relPath, execRoot, cfg, extraEnv, logPath, secrets) {
  const absScript = resolve(execRoot, relPath);
  if (!existsSync(absScript)) {
    return { suite: relPath, status: 'fail', exitCode: null, durationMs: 0, error: `Missing suite file: ${relPath}`, logPath };
  }
  const started = Date.now();
  const child = spawn(process.execPath, [absScript], {
    cwd: execRoot,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      LANG: process.env.LANG ?? 'C.UTF-8',
      TMPDIR: cfg.tmpBase,
      CHROMIUM_BIN: cfg.chromiumBin,
      TEST_DATABASE_URL: cfg.rootUrl,
      ...extraEnv,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const append = (chunk) => {
    output += chunk.toString('utf8');
    if (output.length > MAX_LOG_CHARS) output = output.slice(-MAX_LOG_CHARS);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
    setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, 5000).unref();
  }, cfg.caseTimeoutMs);

  const exit = await new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
    child.once('error', (err) => resolveExit({ code: 1, signal: null, error: err.message }));
  });
  clearTimeout(timer);

  const safeLog = redact(output, secrets);
  await writeFile(logPath, safeLog, { mode: 0o600 });
  const durationMs = Date.now() - started;
  const passed = !timedOut && exit.code === 0 && !exit.error;
  return {
    suite: relPath,
    status: passed ? 'pass' : 'fail',
    exitCode: exit.code,
    signal: exit.signal,
    timedOut,
    durationMs,
    logPath,
    logTail: safeLog.split('\n').slice(-20).join('\n'),
  };
}

export async function runProductionMatrix(cfg) {
  const runId = randomUUID();
  const startedAt = Date.now();
  await mkdir(cfg.outDir, { recursive: true, mode: 0o700 });
  const logsDir = join(cfg.outDir, 'logs');
  const shotsDir = join(cfg.outDir, 'shots');
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await mkdir(shotsDir, { recursive: true, mode: 0o700 });

  const source = await collectSourceManifest(REPO_ROOT);
  const browserOut = await execFileAsync(cfg.chromiumBin, ['--version'], { timeout: 15_000 });
  const secrets = [decodeURIComponent(new URL(cfg.rootUrl).password)];

  const matrixReportPath = join(cfg.outDir, 'matrix-report.json');
  await rm(matrixReportPath, { force: true });

  let snapshot = null;
  let execRoot = REPO_ROOT;
  let snapshotSha256After = null;
  let dependencySha256After = null;
  let immutableVerified = false;

  try {
    if (cfg.freeze) {
      const snapshotDir = join(cfg.tmpBase, `agri-snap-${runId.slice(0, 12)}`);
      snapshot = await createFrozenSourceSnapshot({
        repoRoot: REPO_ROOT,
        snapshotDir,
        depsMode: cfg.depsMode,
      });
      execRoot = snapshot.snapshotDir;
    }
    const pgInfo = await queryPgVersion(cfg.rootUrl, cfg.pgTimeoutMs);

    const suiteResults = [];
    // Evidence safety is a mandatory backend gate for every DEV-44 mode, not an optional CI side suite.
    for (const relPath of REQUIRED_EVIDENCE_SAFETY_SUITES) {
      const slug = relPath.split('/').pop().replace(/\.m?js$/, '');
      const res = await runSuite(relPath, execRoot, cfg, {}, join(logsDir, `${slug}.log`), secrets);
      suiteResults.push({ ...res, required: true, category: 'evidence-safety' });
    }
    for (const relPath of REQUIRED_EMAIL_AUTH_SUITES) {
      const slug = relPath.split('/').pop().replace(/\.m?js$/, '');
      const res = await runSuite(relPath, execRoot, cfg, {}, join(logsDir, `${slug}.log`), secrets);
      suiteResults.push({ ...res, required: true, category: 'email-auth-security' });
    }
    for (const relPath of cfg.suites) {
      const slug = relPath.split('/').pop().replace(/\.m?js$/, '');
      const suiteShots = join(shotsDir, slug);
      await mkdir(suiteShots, { recursive: true, mode: 0o700 });
      const extraEnv = {
        MATRIX_REPORT_PATH: matrixReportPath,
        MATRIX_RUN_ID: runId,
        PRODUCTION_MATRIX_SHOTS: suiteShots,
        AUTH_ACCOUNT_SHOTS: suiteShots,
        COMMON_ACCESS_SHOTS: suiteShots,
        FIELD_MAP_SHOTS: suiteShots,
        DEPOSIT_SHOTS: suiteShots,
        LAYOUT_SHOTS: suiteShots,
        ADMIN_PLATFORM_SHOTS: suiteShots,
        SHELL_SHOTS: suiteShots,
        EVIDENCE_SHOTS: suiteShots,
        REALTIME_UI_SHOTS: suiteShots,
        SERVICE_MGMT_SHOTS: suiteShots,
        INTEGRATED_V2_SHOTS: suiteShots,
        LANDING_SHOTS: suiteShots,
        PUBLIC_CATALOG_SHOTS: suiteShots,
        PROVIDER_FLEET_SHOTS: suiteShots,
        PROVIDER_SHOTS: suiteShots,
        FARMER_SLICE1_SHOTS: suiteShots,
        SETTLEMENT_SHOTS: suiteShots,
        COOP_MAP_SHOTS: suiteShots,
        FARMER_EDGE_SHOTS: suiteShots,
        WORKFORCE_FILTER_SHOTS: suiteShots,
        SHOT_DIR: suiteShots,
      };
      const res = await runSuite(relPath, execRoot, cfg, extraEnv, join(logsDir, `${slug}.log`), secrets);
      suiteResults.push(res);
    }

    if (snapshot) {
      snapshotSha256After = (await hashSnapshotTree(snapshot.snapshotDir)).sha256;
      if (snapshot.dependencyContract.cleanInstall) {
        dependencySha256After = (await hashDependencyTree(join(snapshot.snapshotDir, 'node_modules'), snapshot.snapshotDir)).sha256;
      }
      snapshot.dependencyContract.dependencyTreeAfter = dependencySha256After
        ? { sha256: dependencySha256After, matchesBefore: dependencySha256After === snapshot.dependencyContract.dependencyTreeBefore?.sha256 }
        : null;
      immutableVerified = snapshotSha256After === snapshot.snapshotSha256
        && (!snapshot.dependencyContract.cleanInstall
          || snapshot.dependencyContract.dependencyTreeAfter?.matchesBefore === true);
    }

    const sourceAfter = await collectSourceManifest(REPO_ROOT);

    let matrixReport = null;
    if (existsSync(matrixReportPath)) {
      matrixReport = JSON.parse(await readFile(matrixReportPath, 'utf8'));
    }

    const matrixSuitePath = 'server/tests/browser-v2/production-matrix.test.mjs';
    const expectsMatrixReport = cfg.suites.includes(matrixSuitePath);
    const matrixShotsDir = join(shotsDir, matrixSuitePath.split('/').pop().replace(/\.m?js$/, ''));
    const reportValidation = expectsMatrixReport
      ? validateMatrixReport(matrixReport, { expectedRunId: runId, checkFilesOnDisk: true, expectedShotsDir: matrixShotsDir })
      : { ok: true, errors: [], requiredIncomplete: [] };

    const allSuitesPassed = suiteResults.every((r) => r.status === 'pass');
    const snapshotOk = !snapshot || immutableVerified;
    const overallPass = allSuitesPassed && reportValidation.ok && snapshotOk;

    const summary = {
      status: overallPass ? 'pass' : 'fail',
      runId,
      mode: cfg.mode,
      storageMode: 'local-disk',
      azureVerified: false,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      environment: {
        nodeVersion: process.version,
        chromiumVersion: browserOut.stdout.trim(),
        pgVersion: pgInfo.version,
        pgMajor: pgInfo.major,
        pgServerVersionNum: pgInfo.serverVersionNum,
      },
      source: {
        ...source,
        dirtyManifestAfterSha256: sourceAfter.dirtyManifestSha256,
        worktreeUnchangedDuringRun: sourceAfter.dirtyManifestSha256 === source.dirtyManifestSha256,
        frozenSnapshot: snapshot ? {
          enabled: true,
          snapshotSha256Before: snapshot.snapshotSha256,
          snapshotSha256After,
          immutableVerified,
          fileCount: snapshot.fileCount,
          excludedSecrets: snapshot.excludedSecrets,
          excludedExternalSymlinks: snapshot.excludedExternalSymlinks,
          dependencyContract: snapshot.dependencyContract,
        } : {
          enabled: false,
          reason: 'run-against-live-worktree (--no-freeze)',
        },
      },
      suites: suiteResults,
      matrixReportSummary: matrixReport ? {
        counts: matrixReport.counts,
        requiredIncomplete: reportValidation.requiredIncomplete,
        validationErrors: reportValidation.errors,
        screenshotCount: matrixReport.screenshots?.length ?? 0,
        shotsDir: matrixReport.shotsDir,
      } : {
        counts: null,
        requiredIncomplete: reportValidation.requiredIncomplete,
        validationErrors: reportValidation.errors,
        screenshotCount: 0,
        shotsDir: null,
      },
    };

    const outFile = join(cfg.outDir, 'production-matrix-results.json');
    await writeFile(outFile, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    await chmod(outFile, 0o600);
    return { summary, outFile };
  } finally {
    if (snapshot?.snapshotDir) {
      await rm(snapshot.snapshotDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cfg = parseMatrixArgs({ env: process.env, argv: process.argv.slice(2) });
    const { summary, outFile } = await runProductionMatrix(cfg);
    console.log(JSON.stringify({
      status: summary.status,
      runId: summary.runId,
      mode: summary.mode,
      storageMode: summary.storageMode,
      azureVerified: summary.azureVerified,
      pgMajor: summary.environment.pgMajor,
      headSha: summary.source.headSha,
      dirtyCount: summary.source.dirtyCount,
      dirtyManifestSha256: summary.source.dirtyManifestSha256,
      frozenSnapshot: summary.source.frozenSnapshot,
      suites: summary.suites.map((s) => ({ suite: s.suite, status: s.status, exitCode: s.exitCode, durationMs: s.durationMs })),
      matrixCounts: summary.matrixReportSummary?.counts ?? null,
      requiredIncomplete: summary.matrixReportSummary?.requiredIncomplete ?? [],
      validationErrors: summary.matrixReportSummary?.validationErrors ?? [],
      outFile,
    }, null, 2));
    process.exitCode = summary.status === 'pass' ? 0 : 1;
  } catch (error) {
    console.error(`production-matrix-runner: ${error.message}`);
    process.exitCode = 2;
  }
}
