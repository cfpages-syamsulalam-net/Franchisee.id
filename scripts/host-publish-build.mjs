import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  captureHostHookContext,
  classifyHostBuild,
  HOST_PRODUCTION,
  hostD1Env,
  prepareHostReceipt,
  prepareProductionDistribution,
  readStagedPublicExportRows,
  sealHostDistribution,
} from './d1-static-publish-poller.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT, 'dist');
const BUILD_TIMEOUT_MS = 20 * 60 * 1000;

function defaultSiteBuild(env) {
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const result = spawnSync(command, ['run', 'build:astro:site'], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
    windowsHide: true,
    shell: process.platform === 'win32',
    timeout: BUILD_TIMEOUT_MS,
  });
  if (result.error) throw new Error(`site build could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`site build failed with exit code ${result.status ?? 'unknown'}`);
}

async function runWithDistBackup({ distDir, label, log, run }) {
  const resolvedDist = path.resolve(distDir);
  const backupParent = path.dirname(resolvedDist);
  fs.mkdirSync(backupParent, { recursive: true, mode: 0o700 });
  const safeLabel = String(label || 'build').replace(/[^A-Za-z0-9_-]/g, '') || 'build';
  const backupDir = fs.mkdtempSync(path.join(backupParent, `.dist-backup-${safeLabel}-`));
  const savedDist = path.join(backupDir, 'previous-dist');
  const hadPrevious = fs.existsSync(resolvedDist);
  let moved = false;
  let succeeded = false;
  let preserveBackup = false;
  try {
    if (hadPrevious) {
      fs.renameSync(resolvedDist, savedDist);
      moved = true;
    }
    const result = await run();
    succeeded = true;
    return result;
  } finally {
    if (!succeeded) {
      if (moved) {
        try {
          if (fs.existsSync(resolvedDist)) {
            fs.rmSync(resolvedDist, { recursive: true, force: true });
          }
          fs.renameSync(savedDist, resolvedDist);
        } catch (restoreError) {
          preserveBackup = true;
          const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
          const msg = `host_publish_restore_failed recovery_path=${savedDist} error=${detail}`;
          try { log(msg); } catch { /* ignore log error */ }
          try { process.stderr.write(`${msg}\n`); } catch { /* ignore stderr error */ }
        }
      } else if (!hadPrevious && fs.existsSync(resolvedDist)) {
        try {
          fs.rmSync(resolvedDist, { recursive: true, force: true });
        } catch {
          // leave original error intact
        }
      }
      // When hadPrevious && !moved, backup rename failed: leave resolvedDist completely untouched.
    }
    if (!preserveBackup && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
}

export async function runHostPublishBuild(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const distDir = options.distDir || DIST_DIR;
  const rootDir = options.rootDir || ROOT;
  const log = options.log || ((line) => process.stdout.write(`${line}\n`));
  const runSiteBuild = options.runSiteBuild || defaultSiteBuild;

  const buildMode = classifyHostBuild(env);
  if (buildMode !== 'production') {
    await runSiteBuild(env);
    return { mode: buildMode, receipt: null };
  }
  // One staged production build inside one backup/rollback boundary, with or without a hook attempt.
  const context = await captureHostHookContext(env, fetchImpl);
  const stagingParent = options.stagingParentDir
    ? path.resolve(options.stagingParentDir)
    : path.dirname(path.resolve(distDir));
  fs.mkdirSync(stagingParent, { recursive: true, mode: 0o700 });
  const stageName = context ? context.attemptId.replace(/[^A-Za-z0-9_-]/g, '') : 'ordinary';
  const stageDir = fs.mkdtempSync(path.join(stagingParent, `.host-publish-${stageName}-`));
  const exportStagingFile = path.join(stageDir, 'public-export.json');
  try {
    return await runWithDistBackup({
      distDir,
      label: context ? context.attemptId : 'normal',
      log,
      run: async () => {
        await runSiteBuild({
          ...env,
          CLOUDFLARE_ACCOUNT_ID: HOST_PRODUCTION.accountId,
          CLOUDFLARE_D1_DATABASE_ID: HOST_PRODUCTION.databaseId,
          PUBLISH_EXPORT_STAGING_FILE: exportStagingFile,
        });
        const shared = {
          fetchImpl,
          stagingParentDir: stageDir,
          renderRootDir: options.renderRootDir || rootDir,
          renderExpected: options.renderExpected,
          log,
        };
        if (!context) {
          if (!fs.existsSync(exportStagingFile)) throw new Error('production build did not write the staged public export');
          const production = await prepareProductionDistribution({
            ...shared,
            distDir,
            rows: readStagedPublicExportRows(exportStagingFile),
            cfg: HOST_PRODUCTION,
            env: hostD1Env(env),
            reserveReceiptFile: false,
          });
          log('host_publish_receipt=none');
          return { mode: 'normal', receipt: null, pageHistory: production.pageHistory };
        }
        const prepared = await prepareHostReceipt(env, context, distDir, {
          ...shared,
          exportStagingFile: fs.existsSync(exportStagingFile) ? exportStagingFile : undefined,
          now: options.now,
        });
        const sealed = await sealHostDistribution(env, context, distDir, { fetchImpl });
        log(`host_publish_receipt=sealed attempt=${context.attemptId} routes=${sealed.routes} files=${sealed.files}`);
        return { mode: 'hook', attemptId: context.attemptId, prepared, sealed };
      },
    });
  } finally {
    if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runHostPublishBuild().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'host publish build failed'}\n`);
    process.exitCode = 1;
  });
}
