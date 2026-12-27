import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { OWNER_REVIEW_REASON, queueOwnerReview, reviewedProfileStatements } from '../functions/_profile-owner-review.js';

const req = createRequire(__filename);
const { decideListingPhoneSync, validateStoredWhatsappPair } = req('../functions/_phone-dial.js') as {
  decideListingPhoneSync: (
    listingPhone: string | null | undefined,
    comparisonPair: { country_code: string | null | undefined; whatsapp: string | null | undefined } | null,
    nextWhatsapp: string | null | undefined,
    context: 'pending' | 'owner',
  ) => { kind: 'copy' | 'independent' | 'empty' | 'unresolved'; before: string | null; after: string | null };
  validateStoredWhatsappPair: (pair: { country_code: string; whatsapp: string }) => {
    ok: boolean;
    country_code?: string;
    national?: string;
    whatsapp?: string;
  };
};

async function main() {
const state: { pending: null | Record<string, unknown>; inserted: Array<{ sql: string; values: unknown[] }>; updated: unknown[] | null; shared: boolean } = {
  pending: null, inserted: [], updated: null, shared: false,
};
const db = { prepare(sql: string) { return { sql, values: [] as unknown[], bind(...values: unknown[]) {
  this.values = values; return this;
}, async first() {
  if (sql.includes('SELECT id, old_value, suggested_value FROM listing_edit_suggestions')) return state.pending;
  if (sql.includes('SELECT * FROM listing_contacts')) return null;
  if (sql.includes('SELECT 1 AS hit FROM franchisor_profiles')) return null;
  if (sql.includes('SELECT fp.*')) return {
    id: 'profile-1', country_code: '+62', whatsapp: '628120000001', website_url: 'https://old.invalid',
  };
  if (sql.includes('SELECT COUNT(*) AS total FROM franchises')) return { total: state.shared && !sql.includes('AND f.owner_user_id = ?') ? 2 : 1 };
  throw new Error('Unrecognised first query: ' + sql);
}, async all() { return { results: [{ id: 'listing-1' }] }; },
async run() { state.updated = this.values; return { meta: { changes: 1 } }; },
}; }, async batch(statements: Array<{ sql: string; values: unknown[] }>) {
  state.inserted = statements; return statements.map(() => ({ meta: { changes: 1 } }));
} };
const actor = { id: 'owner-1' };
const queued = await queueOwnerReview(db as never, actor, 'listing-1', { phone: 'new-phone' }, { phone: 'old-phone' }, 'json_diff');
assert.equal(queued.pending, true);
assert.equal(state.inserted.filter((item) => item.sql.includes('INSERT INTO listing_edit_suggestions')).length, 1);
assert.equal(state.inserted[0].values[4], 'json_diff');
assert.equal(state.inserted[0].values[7], OWNER_REVIEW_REASON);
assert(!state.inserted.some((item) => item.sql.includes('UPDATE franchises')));
state.pending = { id: 'pending-1', old_value: JSON.stringify({ phone: 'old-phone' }), suggested_value: JSON.stringify({ phone: 'new-phone' }) };
const merged = await queueOwnerReview(db as never, actor, 'listing-1', { cover_url: 'https://assets.invalid/new' }, { cover_url: null }, 'json_diff');
assert.equal(merged.existing, true);
assert.equal(state.updated, null);
const suggestion = {
  id: 'pending-1',
  franchise_id: 'listing-1',
  suggested_by_user_id: 'owner-1',
  old_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: '628120000001' }),
  suggested_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: '081234567890' }),
};
const statements = await reviewedProfileStatements(db as never, suggestion, { profile_whatsapp: '081234567890' }, 'admin-1');
assert(Array.isArray(statements) && statements.some((item: { sql: string }) => item.sql.includes('UPDATE franchisor_profiles')));
assert(Array.isArray(statements) && statements.some((item: { sql: string }) => item.sql.includes('site_rebuild_requests')));
const invalidSuggestion = {
  ...suggestion,
  suggested_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: 'new-phone' }),
};
const invalidPair = await reviewedProfileStatements(db as never, invalidSuggestion, { profile_whatsapp: 'new-phone' }, 'admin-1');
assert.deepEqual(invalidPair, { invalid: true, field: 'whatsapp', message: 'Periksa nomor WhatsApp dan kode negara.' });
const splitSuggestion = {
  ...suggestion,
  suggested_value: JSON.stringify({ profile_country_code: '+65', profile_whatsapp: '6581234567' }),
};
const splitPair = await reviewedProfileStatements(db as never, splitSuggestion, { profile_whatsapp: '6581234567' }, 'admin-1');
assert.deepEqual(splitPair, { invalid: true, field: 'whatsapp', message: 'Periksa nomor WhatsApp dan kode negara.' });
// Round 7: unchanged country_code selected alone on a WhatsApp-only change must be refused.
const waOnlySuggestion = {
  ...suggestion,
  old_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: '628120000001' }),
  suggested_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: '628120000002' }),
};
const unchangedCcOnly = await reviewedProfileStatements(db as never, waOnlySuggestion, { profile_country_code: '+62' }, 'admin-1');
assert.deepEqual(unchangedCcOnly, { invalid: true, field: 'country_code', message: 'Periksa nomor WhatsApp dan kode negara.' });
// Round 7: approving the actual changed member on a WhatsApp-only change succeeds.
const waOnlyAllowed = await reviewedProfileStatements(db as never, waOnlySuggestion, { profile_whatsapp: '628120000002' }, 'admin-1');
assert(Array.isArray(waOnlyAllowed) && waOnlyAllowed.some((item: { sql: string }) => item.sql.includes('UPDATE franchisor_profiles')));
// Round 7: older partial ambiguous Myanmar proposal must return null (stale).
const partialMmSuggestion = {
  ...suggestion,
  old_value: JSON.stringify({ profile_country_code: '+95', profile_whatsapp: '9590000000' }),
  suggested_value: JSON.stringify({ profile_whatsapp: '9591234567' }),
};
assert.equal(await reviewedProfileStatements(db as never, partialMmSuggestion, { profile_whatsapp: '9591234567' }, 'admin-1'), null);
// Round 7: explicit removal handling stays allowed for a complete pair proposal.
const removeWaSuggestion = {
  ...suggestion,
  old_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: '628120000001' }),
  suggested_value: JSON.stringify({ profile_country_code: '+62', profile_whatsapp: null }),
};
const removeWaAllowed = await reviewedProfileStatements(db as never, removeWaSuggestion, { profile_whatsapp: null }, 'admin-1');
assert(Array.isArray(removeWaAllowed) && removeWaAllowed.some((item: { sql: string }) => item.sql.includes('UPDATE franchisor_profiles')));
state.shared = true;
assert.equal(await reviewedProfileStatements(db as never, suggestion, { profile_whatsapp: '081234567890' }, 'admin-1'), null);
await assert.rejects(() => reviewedProfileStatements(db as never, suggestion, { profile_owner_user_id: 'attacker' }, 'admin-1'));

// Round 8 & Round 9: pure decideListingPhoneSync checks with explicit context ('pending' | 'owner')
assert.deepEqual(
  decideListingPhoneSync(null, { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'empty', before: null, after: null },
);
assert.deepEqual(
  decideListingPhoneSync('WA: 0812 3456 789', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'copy', before: 'WA: 0812 3456 789', after: '918123456789' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 (WhatsApp)', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'copy', before: '08123456789 (WhatsApp)', after: '918123456789' },
);
assert.deepEqual(
  decideListingPhoneSync('+62 8123456789', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'independent', before: '+62 8123456789', after: '+62 8123456789' },
);
assert.deepEqual(
  decideListingPhoneSync('0215551234', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'independent', before: '0215551234', after: '0215551234' },
);
assert.deepEqual(
  decideListingPhoneSync('9591234567', { country_code: '+95', whatsapp: '959591234567' }, '959591234568', 'owner'),
  { kind: 'independent', before: '9591234567', after: '9591234567' },
);
assert.deepEqual(
  decideListingPhoneSync('959591234567', { country_code: '+95', whatsapp: '959591234567' }, '959591234568', 'owner'),
  { kind: 'copy', before: '959591234567', after: '959591234568' },
);
assert.deepEqual(
  decideListingPhoneSync('6281234567892', { country_code: '+62', whatsapp: '6281234567892' }, null, 'owner'),
  { kind: 'copy', before: '6281234567892', after: null },
);
assert.deepEqual(
  decideListingPhoneSync('WA: 0812 3456 789 / 0215551234', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'copy', before: 'WA: 0812 3456 789 / 0215551234', after: '918123456789 / 0215551234' },
);
assert.deepEqual(
  decideListingPhoneSync('WA: 0812 3456 789 / 0215551234', { country_code: '+91', whatsapp: '918123456789' }, null, 'pending'),
  { kind: 'copy', before: 'WA: 0812 3456 789 / 0215551234', after: '0215551234' },
);
assert.deepEqual(
  decideListingPhoneSync('0215551234 / WA: 0812 3456 789 / 0215555678', { country_code: '+91', whatsapp: '918123456789' }, null, 'pending'),
  { kind: 'copy', before: '0215551234 / WA: 0812 3456 789 / 0215555678', after: '0215551234 / 0215555678' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 0215551234', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'unresolved', before: '08123456789 0215551234', after: '08123456789 0215551234' },
);
assert.deepEqual(
  decideListingPhoneSync('WA 08123456789', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'unresolved', before: 'WA 08123456789', after: 'WA 08123456789' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 (0215551234)', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'unresolved', before: '08123456789 (0215551234)', after: '08123456789 (0215551234)' },
);
// Round 9 controls: different-country explicit number (+62 (0)...), genuine ID copy, office labels, and owner vs pending
assert.deepEqual(
  decideListingPhoneSync('+62 (0)812 3456 7800', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'independent', before: '+62 (0)812 3456 7800', after: '+62 (0)812 3456 7800' },
);
assert.deepEqual(
  decideListingPhoneSync('+62 (0)812 3456 7800', { country_code: '+91', whatsapp: '918123456782' }, '918123456783', 'owner'),
  { kind: 'independent', before: '+62 (0)812 3456 7800', after: '+62 (0)812 3456 7800' },
);
assert.deepEqual(
  decideListingPhoneSync('0062 (0)812 3456 7800', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'independent', before: '0062 (0)812 3456 7800', after: '0062 (0)812 3456 7800' },
);
assert.deepEqual(
  decideListingPhoneSync('+62 (0)812 3456 7800', { country_code: '+62', whatsapp: '6281234567800' }, '6281234567801', 'owner'),
  { kind: 'copy', before: '+62 (0)812 3456 7800', after: '6281234567801' },
);
assert.deepEqual(
  decideListingPhoneSync('0215551234 (Kantor)', { country_code: '+855', whatsapp: '855215551234' }, '855215551234', 'pending'),
  { kind: 'independent', before: '0215551234 (Kantor)', after: '0215551234 (Kantor)' },
);
assert.deepEqual(
  decideListingPhoneSync('0215551234 (Kantor)', { country_code: '+855', whatsapp: '855215551234' }, '855215551235', 'owner'),
  { kind: 'independent', before: '0215551234 (Kantor)', after: '0215551234 (Kantor)' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 (Kantor)', { country_code: '+91', whatsapp: '918123456789' }, null, 'owner'),
  { kind: 'independent', before: '08123456789 (Kantor)', after: '08123456789 (Kantor)' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 (Kantor)', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'independent', before: '08123456789 (Kantor)', after: '08123456789 (Kantor)' },
);
assert.deepEqual(
  decideListingPhoneSync('WA: 0812 3456 789', { country_code: '+91', whatsapp: '918123456789' }, '918123456790', 'owner'),
  { kind: 'independent', before: 'WA: 0812 3456 789', after: 'WA: 0812 3456 789' },
);
assert.deepEqual(
  decideListingPhoneSync('WA: 081234567893 / +65 8123 4567', { country_code: '+62', whatsapp: '6281234567893' }, null, 'owner'),
  { kind: 'copy', before: 'WA: 081234567893 / +65 8123 4567', after: '+65 8123 4567' },
);
assert.deepEqual(
  decideListingPhoneSync('08123456789 (Kantor)', { country_code: '+62', whatsapp: '628123456789' }, '628123456790', 'owner'),
  { kind: 'unresolved', before: '08123456789 (Kantor)', after: '08123456789 (Kantor)' },
);
assert.deepEqual(
  decideListingPhoneSync('+44 20 7946 0958', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'unresolved', before: '+44 20 7946 0958', after: '+44 20 7946 0958' },
);
assert.deepEqual(
  decideListingPhoneSync('+62 00812 3456 7800', { country_code: '+91', whatsapp: '918123456789' }, '918123456789', 'pending'),
  { kind: 'unresolved', before: '+62 00812 3456 7800', after: '+62 00812 3456 7800' },
);
assert.throws(
  () => decideListingPhoneSync('0215551234', { country_code: '+62', whatsapp: '628123456789' }, null, undefined as never),
  TypeError,
);
// Round 10 controls: low-variety Singapore numbers remain structurally independent of Indian WA
const sgPair = validateStoredWhatsappPair({ country_code: '+65', whatsapp: '6565655656' });
assert.equal(sgPair.ok, true);
assert.equal(sgPair.national, '65655656');
for (const phone of ['6565655656', '+65 6565 5656', '0065 6565 5656']) {
  const inPair = { country_code: '+91', whatsapp: '916565655656' };
  assert.deepEqual(
    decideListingPhoneSync(phone, inPair, null, 'owner'),
    { kind: 'independent', before: phone, after: phone },
  );
  assert.deepEqual(
    decideListingPhoneSync(phone, inPair, '916565655657', 'owner'),
    { kind: 'independent', before: phone, after: phone },
  );
  assert.deepEqual(
    decideListingPhoneSync(phone, inPair, '916565655656', 'pending'),
    { kind: 'independent', before: phone, after: phone },
  );
}
console.log('Owner changes queue private review and profile approval validates ownership');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
