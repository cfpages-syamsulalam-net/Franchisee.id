// Return scheduling: can the scheduled worker still finish every open check before its hard end, even with one run
// lost? Every function here works on rows already read and a given `now`; the plan is kept in memory only and nothing
// is written.

// .github/workflows/brand-proof-verifier.yaml: one job at minutes 19 and 49 of every hour (UTC), five minutes at most,
// two checks at most.
const FIRST_RUN_MS = 19 * 60 * 1000;
const RUN_EVERY_MS = 30 * 60 * 1000;
const RUN_MS = 5 * 60 * 1000;
const POSITIONS_PER_RUN = 2;
// maintenance_tick recovers at most two expired leases, and a run whose recovery page is full claims nothing.
const RECOVERIES_PER_RUN = 2;
// The time kept between the target shown to the applicant and the hard end: it covers a missed run and completion.
const TARGET_MARGIN_MS = 6 * 3600 * 1000;
const START_WINDOW_MS = 24 * 3600 * 1000;
const RETRY_MS = 900 * 1000; // the backoff after a failed check (BUDGET.INFRA_RETRY_BACKOFF_SECONDS)
const MAX_OPEN_CHECKS = 40;
// No file of these is waiting: one that can no longer finish even alone needs no position, its upload is refused.
const NOTHING_SENT = new Set(["started", "awaiting_signature"]);

// Every open check, of any day, soonest first (index idx_brand_proofs_due_timeout). One more than the limit, so that
// a full queue is seen. Binds the time now.
export const OPEN_CHECKS_SQL = `SELECT id, state, upload_deadline_at, challenge_expires_at, next_eligible_at,
    lease_expires_at, infra_retry_count
  FROM brand_proofs
  WHERE state IN ('started','certificate_check','awaiting_signature','letter_check')
    AND upload_deadline_at IS NOT NULL AND upload_deadline_at >= ?
  ORDER BY upload_deadline_at, id LIMIT ${MAX_OPEN_CHECKS + 1}`;

const ms = (stored) => Date.parse(`${String(stored).replace(" ", "T")}Z`);
const stored = (value) => new Date(value).toISOString().replace("T", " ").slice(0, 19);

// The two times of one revision, in stored UTC: the hard end is the upload deadline or, if sooner, the end of its
// challenge; the target is six hours before it. Shared by the letter, status, history, download and screens.
export function returnWindow(proof) {
  const hard = [proof?.upload_deadline_at, proof?.challenge_expires_at].filter(Boolean).sort()[0] || null;
  const at = hard ? ms(hard) : Number.NaN;
  return { hard_deadline_at: hard, target_at: Number.isFinite(at) ? stored(at - TARGET_MARGIN_MS) : null };
}

// The first scheduled run strictly after `at` (milliseconds).
const nextRun = (at) => FIRST_RUN_MS + (Math.floor((at - FIRST_RUN_MS) / RUN_EVERY_MS) + 1) * RUN_EVERY_MS;

// The tick a run belongs to: the last scheduled one at or before the server clock, in stored UTC. Both claims of a
// run take only what was due then, so that the second never sees more than the plan did.
export const runCutoff = (now) => stored(nextRun(now.getTime()) - RUN_EVERY_MS);

// A worker echoes the tick its maintenance was answered with. A cycle may straddle a tick, so the one of up to a run's
// length ago is still its own. Null: a stale, later or malformed one. Without an echo the server's own tick applies.
export function acceptedCutoff(echoed, now) {
  if (echoed === undefined) return runCutoff(now);
  return [runCutoff(now), runCutoff(new Date(now.getTime() - RUN_MS))].includes(echoed) ? echoed : null;
}

// Whether work due at `eligible` belongs to the run of `tick`. The planner and the claim share this rule.
const isDue = (eligible, tick) => eligible <= tick;

// When a file taken now for an immediate check is due: now. Where dropping the fraction would put it on a tick that has
// already started, it is one second later, so that it belongs to the next run.
export function immediateDue(now) {
  const at = stored(now.getTime());
  return at === runCutoff(now) ? stored(now.getTime() + 1000) : at;
}

// The latest run that is more than five minutes overdue.
const overdueRun = (at) => nextRun(at - RUN_MS - 1) - RUN_EVERY_MS;

// The worker has reported itself ready for every run that is overdue.
export function isReady(lastReadyAt, now) {
  return Boolean(lastReadyAt) && ms(lastReadyAt) >= overdueRun(now.getTime());
}

// Until when a plan made at `now` stays true: the next run, or the moment a started run becomes overdue.
export function planValidUntil(now) {
  const at = now.getTime();
  return stored(Math.min(nextRun(at), nextRun(overdueRun(at)) + RUN_MS));
}

function jobOf(row, at) {
  // The hard end of returnWindow, without formatting a date for every row of the plan.
  const { upload_deadline_at: upload, challenge_expires_at: challenge } = row;
  const hard = ms(challenge && !(upload && upload < challenge) ? challenge : upload);
  const target = hard - TARGET_MARGIN_MS;
  const letter = row.state === "letter_check" || row.state === "awaiting_signature";
  // When it falls due, which is also the claim's tie-break before the ID: the stored time of a queued check, now for
  // a certificate not sent yet, and not before the target for a letter still to be signed.
  let eligible = at;
  if (row.state === "awaiting_signature") eligible = Math.max(at, target);
  else if (row.state !== "started" && row.next_eligible_at) eligible = ms(row.next_eligible_at);
  // A leased check comes back only after a run has recovered it (recoverExpiredAttempts) and after the backoff.
  return { id: row.id, hard, target, letter, eligible, lease: row.lease_expires_at ? ms(row.lease_expires_at) : 0 };
}

// The order of claimAttempt within one kind of work: the sooner hard end, then the sooner due time, then the ID.
const inOrder = (a, b) => a.hard - b.hard || a.eligible - b.eligible || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function insert(list, job) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (inOrder(list[middle], job) < 0) low = middle + 1;
    else high = middle;
  }
  list.splice(low, 0, job);
}

const firstDue = (list, run) => {
  for (let index = 0; index < list.length; index += 1) {
    if (!list[index].lease && isDue(list[index].eligible, run)) return index;
  }
  return -1;
};

// One pass over the runs after `at`. `lost` is a run that never happens, `margin` the time that must lie between a
// run's start and the hard end of what is still open. Adds to `missed` what cannot finish, and to `used` (when given)
// the runs that did something. The jobs themselves are never changed, so every pass starts from the same lists.
function simulate(plan, at, lost, margin, missed, used) {
  const letters = plan.letters.slice();
  const certificates = plan.certificates.slice();
  const leased = plan.leased.slice();
  let run = nextRun(at);
  while (letters.length || certificates.length) {
    // Both lists are in order of the hard end, so what can no longer finish is at their heads.
    while (letters.length && !(run + margin < letters[0].hard)) missed.add(letters.shift().id);
    while (certificates.length && !(run + margin < certificates[0].hard)) missed.add(certificates.shift().id);
    let worked = false;
    if (run !== lost) {
      let recovered = 0;
      while (recovered < RECOVERIES_PER_RUN && leased.length && leased[0].lease < run) {
        const job = leased.shift();
        const list = job.letter ? letters : certificates;
        const index = list.indexOf(job);
        if (index < 0) continue;
        list.splice(index, 1);
        insert(list, { ...job, lease: 0, eligible: run + RUN_MS + RETRY_MS });
        recovered += 1;
        worked = true;
      }
      for (let position = 0; position < POSITIONS_PER_RUN && recovered < RECOVERIES_PER_RUN; position += 1) {
        // Letters before certificates.
        let list = letters;
        let index = firstDue(list, run);
        if (index < 0) {
          list = certificates;
          index = firstDue(list, run);
        }
        if (index < 0) break;
        const [job] = list.splice(index, 1);
        // A certificate is followed by its own later return run, no earlier than the target.
        if (!job.letter) insert(letters, { ...job, letter: true, eligible: Math.max(run + RUN_MS, job.target) });
        worked = true;
      }
    }
    if (worked) used?.add(run);
    if (worked || run === lost) {
      run += RUN_EVERY_MS;
      continue;
    }
    // Nothing was due: go on at the first run that can do something.
    let soonest = Infinity;
    for (const list of [letters, certificates]) {
      for (const job of list) soonest = Math.min(soonest, job.lease || job.eligible - 1);
    }
    run = Math.max(run + RUN_EVERY_MS, nextRun(soonest));
  }
}

// The ids whose work would not finish before its hard end. First the plan as it should go, keeping one run in hand
// before every hard end. Then, for each run that had work, the same queue with that run lost: a lost run pushes work
// behind letters that fall due meanwhile, which the half hour in hand does not show.
export function unfinished(rows, now) {
  const at = now.getTime();
  const jobs = rows.map((row) => jobOf(row, at)).sort(inOrder);
  const plan = {
    letters: jobs.filter((job) => job.letter),
    certificates: jobs.filter((job) => !job.letter),
    leased: jobs.filter((job) => job.lease).sort((a, b) => a.lease - b.lease || (a.id < b.id ? -1 : 1)),
  };
  const missed = new Set();
  const used = new Set();
  simulate(plan, at, 0, RUN_MS + RUN_EVERY_MS, missed, used);
  for (const lost of used) simulate(plan, at, lost, RUN_MS, missed, null);
  return missed;
}

// With more than three hours left a check alone always fits, so only the later ones are simulated.
const stillPossible = (row, now) => !(NOTHING_SENT.has(row.state)
  && jobOf(row, now.getTime()).hard - now.getTime() < 3 * 3600 * 1000 && unfinished([row], now).size);

// Whether one more check may be booked: not above 40 open with it, and it and all other work still finish in time.
export function canBook(rows, now) {
  if (rows.length >= MAX_OPEN_CHECKS) return false;
  const proposal = { id: "~new", state: "started", upload_deadline_at: stored(now.getTime() + START_WINDOW_MS) };
  return unfinished([...rows.filter((row) => stillPossible(row, now)), proposal], now).size === 0;
}

// What to do with a file handed in now for this revision (`proof`, as just read):
// - accept: queue it, due at `eligibleAt`. It can still be worked before its hard end, and no open check that would
//   have finished is made to miss. That is now (immediateDue); for a letter returned before its target, when now would
//   push another check out, it is the target the plan already kept for it.
// - busy: such an early letter did not fit its own kept place either. Nothing is decided; it is sent again later.
// - closed: at or after the target there is no time left for it.
export function planUpload(rows, proof, now) {
  const signed = proof.state === "awaiting_signature";
  const others = rows.filter((row) => row.id !== proof.id && stillPossible(row, now));
  let baseline;
  // What misses with the revision as it stands, simulated once and only when needed.
  const missedBefore = () => (baseline ||= unfinished(stillPossible(proof, now) ? [...others, proof] : others, now));
  const dueAt = immediateDue(now);
  const after = unfinished([...others, {
    ...proof, state: signed ? "letter_check" : "certificate_check", next_eligible_at: dueAt, lease_expires_at: null,
  }], now);
  if (!after.has(proof.id) && (!after.size || [...after].every((id) => missedBefore().has(id)))) {
    return { kind: "accept", eligibleAt: dueAt };
  }
  const { target_at: target } = returnWindow(proof);
  if (!signed || stored(now.getTime()) > target) return { kind: "closed" };
  // An unsigned letter is planned as due at its target, so keeping that time leaves the plan exactly as it was.
  return missedBefore().has(proof.id) ? { kind: "busy" } : { kind: "accept", eligibleAt: target };
}
