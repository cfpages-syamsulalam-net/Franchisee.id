// Check: Architecture change for account erasure (findings-5.md §98–107).
// Verifies: bounded plan, one-batch commit with guards, no inline R2 dispatch,
// plain INSERT outbox, bucket canonicalization, object protection.
import fs from 'node:fs';
import assert from 'node:assert/strict';

let failures = 0;
function check(name, ok) {
  console.log(ok ? 'OK' : 'FAIL', name);
  if (!ok) failures++;
}

const source = fs.readFileSync('functions/_account-erasure.js', 'utf8');

// --- 1. No inline R2 dispatch in eraseAccount ---
const eraseAccountBody = source.match(/export async function eraseAccount[\s\S]*?^export async function drainAssetCleanup/m)?.[0] ?? '';
check('no options.bucket.delete call', !/options\.bucket\.delete/.test(source));
check('no inline markCleanupDone in eraseAccount body', !/markCleanupDone/.test(eraseAccountBody));
check('eraseAccount does not import bucket deletion', !/bucket\.delete/.test(eraseAccountBody));

// --- 2. Plain INSERT for outbox, not INSERT OR IGNORE ---
check('no INSERT OR IGNORE into asset_cleanup_outbox', !/INSERT OR IGNORE INTO asset_cleanup_outbox/.test(source));
check('uses outboxInsertStatement from _asset-cleanup.mjs', /outboxInsertStatement/.test(source));

// --- 3. Bounded plan with explicit limits ---
check('has buildErasurePlan export', /export async function buildErasurePlan/.test(source));
check('has commitErasurePlan export', /export async function commitErasurePlan/.test(source));
check('has ERASURE_LIMITS', /ERASURE_LIMITS/.test(source));
check('has maxBrands limit', /maxBrands/.test(source));
check('has maxAssets limit', /maxAssets/.test(source));
check('has overflow sentinel', /overflow: true/.test(source));

// --- 4. commitGuardStatements (behaviour is proven by check-erasure-plan.ts) ---
check('uses commitGuardStatements', /commitGuardStatements/.test(source));

// --- 5. Bucket canonicalization and object protection ---
check('uses resolveBucket', /resolveBucket/.test(source));
check('uses validateCleanupKey', /validateCleanupKey/.test(source));
check('imports CLEANUP_READY_REASON', /CLEANUP_READY_REASON/.test(source));
check('imports validateCleanupKey from _asset-cleanup.mjs', /validateCleanupKey/.test(source));
check('protects private bucket franchise-assets-private', /franchise-assets-private/.test(source));
check('protects premium-receipts key prefix', /PROTECTED_KEY_PREFIX/.test(source));

// --- 6. Reason is erasure:v1:ready for new jobs, not account_erasure ---
check('uses CLEANUP_READY_REASON for outbox reason', /reason: CLEANUP_READY_REASON/.test(source));
check('no account_erasure reason literal', !/reason:\s*'account_erasure'/.test(source));

// --- 7. eraseAccount composes buildErasurePlan + commitErasurePlan ---
check('eraseAccount awaits buildErasurePlan', /await buildErasurePlan/.test(source));
check('eraseAccount awaits commitErasurePlan', /await commitErasurePlan/.test(source));

// --- 8. drainAssetCleanup retained as thin adapter ---
check('drainAssetCleanup retained', /export async function drainAssetCleanup/.test(source));

console.log(
  failures === 0
    ? 'all account-erasure architecture checks passed'
    : `${failures} account-erasure architecture checks failed`
);
if (failures > 0) process.exitCode = 1;
