// PR-time reachability check: does the stealth browser still clear Cloudflare and reach
// the flight API from this (US datacenter) runner? Runs on every canary PR so a Cloudflare
// tightening that breaks the approach is caught before merge. No incident/Discord side
// effects — just a pass/fail probe. exit 0 = reachable, exit 1 = blocked.
//
// Also logs the live record count + key set + per-key value types for both legs
// (arrivals and departures), unconditionally, on every PR run — issue #83 (types
// added in review: presence alone doesn't cover what checkRecordShape asserts).
// This is evidence for whoever is deriving or reviewing api-canary.mjs's field-list
// contracts (ARRIVALS_FIELDS / DEPARTURES_FIELDS): a standing log line here means
// the next field-list change gets a real sample for free instead of needing its own
// one-off dispatch. Also logs the population guard's real n/blanks/ratio for both
// legs (issue #115 / PR #117 merge precondition) by importing and calling
// checkFieldPopulation directly, so the same day-pool population the canary will
// measure gets observed here first, on real data, with no incident/Discord path.
// Pass/fail stays arrivals-reachability-only (below) — departures and all
// population output are log-only and never fail this job, including when a leg
// comes back empty (0 records is a legitimate off-peak result, not a probe
// failure) or a population check throws on a malformed payload.
import { probeFlightApiPair, isChallengeHtml } from './probe.mjs';
import { checkFieldPopulation } from './api-canary.mjs';

function getTaiwanDate() {
  const tw = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return tw.toISOString().split('T')[0].replace(/-/g, '/');
}

// Same value-shape classifier as api-canary.mjs's checkRecordShape's string|null /
// number|null contract, generalized to report what's actually there instead of
// asserting against a fixed list.
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

// Same index recipe as api-canary.mjs's sampleAndCheckShape (0, 1, 2, middle, last —
// de-duped) so a field that's a string on record 0 and a number on record 200 can't
// hide behind a single-record sample.
function sampleIndices(length) {
  return [...new Set([0, 1, 2, Math.floor(length / 2), length - 1])].filter((i) => i < length);
}

function logLeg(label, { status, body, networkError }) {
  console.log(`[probe] ${label}: status=${status} len=${body?.length ?? 0}`);
  console.log(`[probe] ${label} head: ${(body || networkError || '').replace(/\s+/g, ' ').slice(0, 200)}`);
  const head = (body || '').trimStart();
  if (head.startsWith('[')) {
    try {
      const data = JSON.parse(body);
      console.log(`[probe] ${label} records: ${data.length}`);
      if (data.length === 0) {
        console.log(`[probe] ${label} keys: (empty — no record to sample)`);
        return;
      }
      console.log(`[probe] ${label} keys: ${Object.keys(data[0]).join(', ')}`);
      const idxs = sampleIndices(data.length);
      const typesByKey = new Map();
      for (const i of idxs) {
        for (const [k, v] of Object.entries(data[i])) {
          if (!typesByKey.has(k)) typesByKey.set(k, new Set());
          typesByKey.get(k).add(typeOf(v));
        }
      }
      const typeLine = [...typesByKey.entries()].map(([k, types]) => `${k}:${[...types].join('|')}`).join(', ');
      console.log(`[probe] ${label} types (sampled indices ${idxs.join(', ')}): ${typeLine}`);
      try {
        logSharing(label, data);
      } catch {
        console.log(`[probe] ${label} sharing: not measurable this run`);
      }
    } catch {
      console.log(`[probe] ${label} records: (JSON.parse failed)`);
    }
  }
}

// Issue #189 — codeshare evidence. The quick-dial search reads `sharing` for
// codeshare flight numbers, and the sampled-types line above only ever showed
// the CONTAINER (`sharing:array`) — what an ENTRY looks like had never been
// observed live. Log-only like the rest of this file: how many rows carry a
// non-empty `sharing`, the entry types, and the first few raw values next to
// their own flight number. Never fails this job.
function logSharing(label, data) {
  const nonEmpty = data.filter((r) => Array.isArray(r?.sharing) && r.sharing.length > 0);
  const containers = [...new Set(data.map((r) => typeOf(r?.sharing)))];
  const entryTypes = [...new Set(nonEmpty.flatMap((r) => r.sharing.map(typeOf)))];
  const samples = nonEmpty.slice(0, 5).map((r) => `${r.ACode}${r.FlightNo}=${JSON.stringify(r.sharing)}`);
  console.log(`[probe] ${label} sharing: container=${containers.join('|')} nonEmptyRows=${nonEmpty.length} entryTypes=${entryTypes.join('|') || '(none)'}`);
  console.log(`[probe] ${label} sharing samples: ${samples.join(' ; ') || '(none)'}`);
}

const { arrivals, departures } = await probeFlightApiPair(getTaiwanDate());
logLeg('arrivals', arrivals);
logLeg('departures', departures);

// Population is measurement, not a gate — never let it fail this job. Field/mode
// pairs mirror run()'s own call sites in api-canary.mjs (StopCode/A for arrivals,
// Gate/D for departures); both legs share one instant so they can't disagree about
// "now", same as probeInstant in run().
const popInstant = new Date();
for (const [label, leg, field, mode] of [
  ['Arrivals (AState=A)', arrivals, 'StopCode', 'A'],
  ['Departures (AState=D)', departures, 'Gate', 'D'],
]) {
  try {
    checkFieldPopulation(JSON.parse(leg.body), field, mode, label, popInstant);
  } catch (err) {
    console.log(`[probe] ${label} population: not measurable this run — ${err.message}`);
  }
}

const { status, body } = arrivals;
const head = (body || '').trimStart();
if (status === 200 && head.startsWith('[') && (head.includes('FlightNo') || head.includes('"AState"'))) {
  console.log('✅ PASS — stealth browser cleared Cloudflare and got flight JSON. Playwright canary is viable on GitHub Actions.');
  process.exit(0);
}
if (isChallengeHtml(body)) {
  console.log('[probe] still challenged — Cloudflare blocked the stealth browser. Escalate: rebrowser-playwright → headed+xvfb → CF-solver.');
}
console.log('❌ FAIL — did not get flight data.');
process.exit(1);
