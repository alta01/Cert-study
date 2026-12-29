/* app.js — Cert Study core quiz engine */
/* All innerHTML assignments use esc() for dynamic content — XSS safe. */

// ── Timer ──────────────────────────────────────────────────────
const Timer = {
  _id:       null,
  _rem:      0,
  _onExpire: null,

  start(seconds, onExpire) {
    this.clear();
    this._rem      = seconds;
    this._onExpire = onExpire;
    this._render();
    this._id = setInterval(() => {
      this._rem--;
      this._render();
      if (this._rem <= 0) { this.clear(); if (this._onExpire) this._onExpire(); }
    }, 1000);
  },

  _render() {
    const el = document.getElementById('timer-display');
    if (!el || el.classList.contains('hidden')) return;
    const m = Math.floor(this._rem / 60);
    const s = this._rem % 60;
    el.textContent = `${m}:${String(s).padStart(2, '0')}`;
    el.className   = `timer-display${this._rem <= 60 ? ' urgent' : ''}`;
  },

  pause() {
    if (this._id) { clearInterval(this._id); this._id = null; }
    return this._rem;
  },

  clear() {
    if (this._id) { clearInterval(this._id); this._id = null; }
    this._rem = 0;
    const el = document.getElementById('timer-display');
    if (el) el.className = 'timer-display hidden';
  },

  getRemaining() { return this._rem; },
};

// ── Session persistence ────────────────────────────────────────
// localStorage is always the source of truth (anonymous mode). When signed in,
// Auth mirrors these to Supabase so sessions/history follow the user across
// devices. All Auth calls are guarded no-ops when signed out / unconfigured.
const SESSION_PREFIX = 'cs_sess_';
const HISTORY_PREFIX = 'cs_hist_';
const HISTORY_CAP    = 200;   // keep the most recent N attempts per exam locally

function sessionKey(code) { return SESSION_PREFIX + (code || 'unknown'); }
function historyKey(code) { return HISTORY_PREFIX + (code || 'unknown'); }

function saveSession() {
  if (!App.settings?.saveProgress || !App.current?.exam?.code) return;
  const data = {
    examCode:       App.current.exam.code,
    poolIds:        App.pool.map(q => q.id),
    scrambleSeed:   App.scrambleSeed || null,
    idx:            App.idx,
    answers:        App.answers,
    settings:       App.settings,
    junior:         App.junior || null,
    timerRemaining: App.settings.timedMode ? Timer.getRemaining() : null,
    savedAt:        Date.now(),
  };
  try { localStorage.setItem(sessionKey(App.current.exam.code), JSON.stringify(data)); }
  catch { /* storage full */ }
  if (typeof Auth !== 'undefined') Auth.pushSession(data);   // fire-and-forget
}

function loadSession(code) {
  try {
    const raw = localStorage.getItem(sessionKey(code));
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function clearSession(code) {
  localStorage.removeItem(sessionKey(code));
  if (typeof Auth !== 'undefined') Auth.deleteSession(code);
}

// ── Attempt history (completed quizzes) ────────────────────────
function loadHistory(code) {
  try {
    const raw = localStorage.getItem(historyKey(code));
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function writeHistory(code, records) {
  const trimmed = records.slice(-HISTORY_CAP);
  try { localStorage.setItem(historyKey(code), JSON.stringify(trimmed)); }
  catch { /* storage full */ }
}

function recordAttempt(record) {
  const list = loadHistory(record.examCode);
  list.push(record);
  writeHistory(record.examCode, list);
  if (typeof Auth !== 'undefined') Auth.saveAttempts([record]);   // fire-and-forget
}

// Read every locally-stored session / history bucket (used by sign-in merge).
function readAllLocalSessions() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(SESSION_PREFIX)) continue;
    try { out.push(JSON.parse(localStorage.getItem(k))); } catch { /* skip */ }
  }
  return out.filter(s => s && s.examCode);
}

function readAllLocalHistory() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(HISTORY_PREFIX)) continue;
    try {
      const arr = JSON.parse(localStorage.getItem(k));
      if (Array.isArray(arr)) out.push(...arr);
    } catch { /* skip */ }
  }
  return out.filter(r => r && r.id && r.examCode);
}

// ── Exam sim: spaced repetition (Leitner) ──────────────────────
// Per-question state in localStorage: cs_srs_<code> = { [qid]: {box, seen,
// correct, wrong, lastSeen, due} }. A correct answer promotes the question one
// box (longer interval); a miss drops it back to box 1 (due immediately, so it
// resurfaces in the next drill). Updated on every answered question, any mode.
const SRS_PREFIX = 'cs_srs_';
const SRS_INTERVALS_DAYS = { 1: 0, 2: 1, 3: 3, 4: 7, 5: 14 };
const DAY_MS = 24 * 60 * 60 * 1000;

function srsKey(code) { return SRS_PREFIX + (code || 'unknown'); }

function loadSrs(code) {
  try {
    const raw = localStorage.getItem(srsKey(code));
    const obj = raw ? JSON.parse(raw) : {};
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch { return {}; }
}

function updateSrs(code, qid, correct) {
  if (!code || qid == null) return;
  const data  = loadSrs(code);
  const entry = data[qid] || { box: 1, seen: 0, correct: 0, wrong: 0, lastSeen: 0, due: 0 };
  entry.seen++;
  if (correct) { entry.correct++; entry.box = Math.min(5, entry.box + 1); }
  else         { entry.wrong++;   entry.box = 1; }
  entry.lastSeen = Date.now();
  entry.due      = entry.lastSeen + SRS_INTERVALS_DAYS[entry.box] * DAY_MS;
  data[qid] = entry;
  try { localStorage.setItem(srsKey(code), JSON.stringify(data)); }
  catch { /* storage full */ }
}

function srsStats(code, questions) {
  const data = loadSrs(code);
  const now  = Date.now();
  const byBox = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let due = 0, unseen = 0;
  (questions || []).forEach(q => {
    const e = data[q.id];
    if (!e) { unseen++; return; }
    byBox[e.box] = (byBox[e.box] || 0) + 1;
    if (e.due <= now) due++;
  });
  return { due, unseen, byBox, tracked: Object.keys(data).length };
}

// ── Exam sim: mock pool + booking gate ─────────────────────────
// Default mock size/time per exam; both are configurable on the setup screen.
// SC-500 real exam is 40-60 questions in 120 minutes; CISSP (CAT) is 100-150
// in 180. A mock counts toward the booking gate only at full size (>= 40).
const MOCK_DEFAULTS = {
  'SC-500': { count: 50,  minutes: 120 },
  'CISSP':  { count: 125, minutes: 180 },
};
const FULL_MOCK_MIN_QUESTIONS = 40;
const BOOKING_GATE_PCT = 85;

function mockDefaults(code) {
  return MOCK_DEFAULTS[code] || { count: 50, minutes: 120 };
}

function parseWeight(weight) {
  const nums = String(weight || '').match(/\d+(?:\.\d+)?/g);
  if (!nums || !nums.length) return null;
  return nums.reduce((s, n) => s + parseFloat(n), 0) / nums.length;   // "25-30%" -> 27.5
}

// Mixed-domain pool sized like the real exam: questions allocated across
// domains in proportion to their blueprint weights (bank share as fallback),
// largest-remainder rounding, shortfalls redistributed to domains with stock.
function buildMockPool(exam, count) {
  const byDomain = new Map();
  exam.questions.forEach(q => {
    if (!byDomain.has(q.domain)) byDomain.set(q.domain, []);
    byDomain.get(q.domain).push(q);
  });
  const domains = [...byDomain.keys()].sort((a, b) => a - b);
  const total   = Math.min(count, exam.questions.length);

  const meta = new Map((exam.exam.domains || []).map(d => [d.number, d]));
  let weights = domains.map(d => parseWeight(meta.get(d)?.weight));
  if (weights.some(w => w == null)) weights = domains.map(d => byDomain.get(d).length);
  const weightSum = weights.reduce((s, w) => s + w, 0) || 1;

  const alloc = domains.map((d, i) => {
    const exact = total * weights[i] / weightSum;
    return { domain: d, take: Math.min(Math.floor(exact), byDomain.get(d).length), frac: exact - Math.floor(exact) };
  });
  let assigned = alloc.reduce((s, a) => s + a.take, 0);
  const byFrac = alloc.slice().sort((a, b) => b.frac - a.frac);
  let i = 0;
  while (assigned < total && byFrac.some(a => a.take < byDomain.get(a.domain).length)) {
    const next = byFrac[i++ % byFrac.length];   // cycle: at most +1 per domain per pass
    if (next.take >= byDomain.get(next.domain).length) continue;
    next.take++; assigned++;
  }

  const pool = [];
  alloc.forEach(a => pool.push(...shuffle(byDomain.get(a.domain).slice()).slice(0, a.take)));
  return shuffle(pool);
}

// Drill pool: due questions first (lowest box, most overdue), then unseen,
// then whatever comes due soonest. Misses land in box 1 due immediately, so
// they lead the next drill.
function buildDrillPool(exam, count) {
  const data = loadSrs(exam.exam.code);
  const now  = Date.now();
  const rank = q => {
    const e = data[q.id];
    if (!e) return [1, 0, 0];                                   // unseen
    if (e.due <= now) return [0, e.box, e.due];                 // due: low box, oldest first
    return [2, e.due, e.box];                                   // not yet due: soonest first
  };
  return exam.questions.slice()
    .sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
    })
    .slice(0, Math.min(count, exam.questions.length));
}

function fullMockAttempts(code) {
  return loadHistory(code)
    .filter(a => a.settings && a.settings.mode === 'mock' && a.settings.fullMock)
    .sort((a, b) => new Date(a.completedAt) - new Date(b.completedAt));
}

// Booking gate: the last two consecutive full mocks both at 85% or higher.
function bookingGate(code) {
  const mocks = fullMockAttempts(code);
  const lastTwo = mocks.slice(-2);
  return {
    mocks,
    lastTwo,
    ready: lastTwo.length === 2 && lastTwo.every(a => a.pct >= BOOKING_GATE_PCT),
    qualifying: lastTwo.filter(a => a.pct >= BOOKING_GATE_PCT).length,
  };
}

function gateText(code) {
  const gate = bookingGate(code);
  if (gate.ready) {
    return `Booking gate met — last two full mocks at ${gate.lastTwo.map(a => a.pct + '%').join(' and ')} (85%+). Book it.`;
  }
  if (!gate.mocks.length) return 'Booking gate: no full mocks yet. Two consecutive full mocks at 85%+ and you book the real thing.';
  const recent = gate.lastTwo.map(a => a.pct + '%').join(', ');
  return `Booking gate: ${gate.qualifying}/2 — last full mock${gate.lastTwo.length > 1 ? 's' : ''}: ${recent}. Two in a row at 85%+ to book.`;
}

// ── Junior on call: reverse-teach Derek ────────────────────────
// Lucas plays the senior; Derek is the severely incompetent, supremely
// confident junior who is always one click from prod. Questions are drawn
// exactly like Drill (same Leitner SRS, same boxes). A correct answer keeps
// the environment calm. A wrong answer means Derek broke something: an
// incident opens at SEV3, the correct answer is shown as the correction
// Lucas should have given him, and the next question is the fix-it. A wrong
// fix-it escalates severity (SEV3, then SEV2, then SEV1 with the pager
// going off); a correct fix-it closes the incident. Derek dialogue is
// flavor text only. Bank questions and options render as-is.
const JUNIOR_PREFIX = 'cs_junior_';
const DEREK_COMPETENCE_START = 12;
const DEREK_COMPETENCE_CAP   = 38;   // well below competent, permanently
const DEREK_COMPETENCE_FLOOR = 3;

const DEREK_LINES = {
  pre: [
    'Derek: "Quick sanity check before I push this to prod. It worked on my laptop, so really this is a formality."',
    'Derek: "I already wrote the change. I just need you to say the magic words so it is technically reviewed. You are welcome."',
    'Derek: "This is a tiny one. Barely worth a ticket. I have the deploy button open and honestly I am doing you a favor by asking."',
    'Derek: "I tested it in my head and it passed with flying colors. Confirming with you for the audit trail."',
    'Derek: "Before I apply this everywhere at once, does this look right? It looks right to me. It looks great to me."',
    'Derek: "I found a forum post from 2014 that says this is fine. A stranger on the internet agrees with me, so."',
    'Derek: "The change window said Friday afternoon. That is basically a suggestion, and I am basically a genius."',
    'Derek: "I am about to be very efficient. Try to keep up."',
    'Derek: "No rollback plan, but I do have confidence, which has never once been the problem."',
    'Derek: "I skipped staging because staging is slow and prod has the real data. Work smarter, as they say."',
    'Derek: "One click and this is live for everyone. Anything I should know, or shall I accept the applause now?"',
    'Derek: "I named the script final_v2_REAL. That is how you know it is production grade."',
  ],
  fixit: [
    'Derek: "Okay. Hypothetically. If a lesser engineer had broken this, how would we un-break it?"',
    'Derek: "I am looking at the graphs and they are all red. Bold choice by the graphs."',
    'Derek: "I can fix this. I just need you to tell me how, exactly, step by step, so I can execute it flawlessly."',
    'Derek: "The bridge call has 40 people on it. Please make me look calm. Calmer. I have a reputation."',
    'Derek: "I have not touched anything since it broke. Except the one thing. And the other thing. Which were both fine ideas."',
    'Derek: "Good news: I know what I did. Bad news: I also know it was technically your call."',
    'Derek: "Tell me the fix and I will type it exactly. Then we can discuss whose fault the first part was. Yours, probably."',
    'Derek: "I brought snacks to the incident bridge. Leadership. Now what?"',
  ],
  correct: [
    'Derek: "See? Smooth. Another flawless Derek deployment. I will mention your small contribution in the recap."',
    'Derek: "All green. I had it handled the whole time. The supervision was decorative."',
    'Derek: "Deployed, nothing exploded. I am putting this at the top of my self-review. Exceeds expectations, probably."',
    'Derek: "That went exactly as I planned. The plan I am claiming retroactively, but still."',
    'Derek: "Prod is fine. Derek remains undefeated. The asterisk is so small you can barely see it."',
    'Derek: "I followed the runbook. Every step. Some people lead, some people follow runbooks. I do both."',
    'Derek: "Okay, that was the right call. Which I knew. I was testing whether you knew."',
    'Derek: "Change applied, no alarms. I will now accept questions from the press."',
    'Derek: "Huh. Your way worked. Imagine how well my way would have worked."',
    'Derek: "Another save by Derek. With an assist. A small one. Barely worth mentioning, so I will not."',
  ],
  wrong: [
    'Derek: "So. Small update. It is down. I would like to remind everyone that you approved this."',
    'Derek: "In my defense, the button was right there and nobody labeled it. That is a process failure."',
    'Derek: "I did exactly what we said. If the outcome is bad, the instructions were bad. I do not make the rules."',
    'Derek: "The monitoring just lit up like a Christmas tree. Whoever set those thresholds is very dramatic."',
    'Derek: "I may have applied it to prod. And also to the other prod. Efficiency is not a crime."',
    'Derek: "Good news: we have backups. I assume. If not, that is really a team failure."',
    'Derek: "It worked for about nine seconds. I am counting that as a successful deployment with a short lifespan."',
    'Derek: "Before anyone gets mad, I would like to point out that I asked first. This is shared custody of the outage."',
  ],
  resolved: [
    'Derek: "Fixed. By me. The typing was mine and typing is where the magic happens."',
    'Derek: "Green again. I have decided to forgive the system for failing me."',
    'Derek: "Incident closed. Postmortem title: Derek saves the day he may or may not have ruined."',
    'Derek: "Restored. I only panicked for most of it, and panicking is just caring loudly."',
    'Derek: "We are back. I am adding this to my list of heroic recoveries. The list is getting long."',
    'Derek: "Fixed it. Your words, my keyboard, our triumph. Mostly mine, statistically."',
    'Derek: "All clear. I will be over here, not deploying anything, as a gift to the team."',
    'Derek: "Resolved. I even updated the ticket before closing it. Some of us are professionals."',
  ],
  escalate: [
    'Derek: "That made it worse. Your fix, for the record. I just typed it beautifully."',
    'Derek: "Update: the fix needs a fix. I am as shocked as anyone, which is to say not at all."',
    'Derek: "The graphs found a new color. It is also red, but angrier. The graphs are being emotional."',
    'Derek: "More alarms. At some point this becomes a monitoring problem, not a Derek problem."',
    'Derek: "I touched the thing you said not to touch. In fairness, you said it like a suggestion."',
    'Derek: "Scope update: it is not just the one service anymore. I prefer to think of it as reach."',
  ],
  sev1: [
    'Pager: SEV1 declared. Leadership has joined the bridge. Someone just asked who Derek is, and Derek answered at length.',
    'Pager: SEV1. The status page is up, the boss is awake, and your name is in the incident title. Derek is taking notes for his memoir.',
    'Pager: SEV1 declared. A VP is asking for an ETA in the chat. Derek replied with a thumbs up emoji.',
    'Pager: SEV1. Customers are posting about it. Derek has gone very quiet, which everyone agrees is his best contribution so far.',
    'Pager: SEV1 declared. The bridge has a scribe now. Derek keeps saying "for the record" before things that should not be on the record.',
    'Pager: SEV1. Your boss just texted "call me" with no punctuation. Derek says this is probably about his promotion.',
  ],
  incident: [
    'Derek pushed the {domain} change straight to prod on a Friday, then went to get coffee like a man with no enemies. The dashboards noticed before he did.',
    'Derek "tidied up" the {domain} config and deleted the part that was quietly load-bearing. He called it decluttering.',
    'Derek applied the {domain} fix to every environment at once, including the one customers use. He called it consistency.',
    'Derek skipped the backup before the {domain} change because, quote, "backups are for pessimists."',
    'Derek opened the {domain} settings, saw a warning dialog, and clicked through it at record speed. He did not read it. Reading is for people who doubt themselves.',
    'Derek renewed the cert for {domain} and pointed it at the wrong thing, then announced the renewal was complete. Browsers have opinions now.',
    'Derek changed the DNS record for {domain} and set the TTL to something he will regret at leisure. He is very proud of the new record.',
    'Derek widened the firewall rule for {domain} to "any" so he could, quote, "rule out networking." Networking has been ruled in.',
    'Derek ran the {domain} script against prod because the connection string looked similar enough. Similar enough is his whole methodology.',
    'Derek disabled the {domain} alert "temporarily" because it was, quote, "being negative," then shipped the change that needed it.',
  ],
};

function juniorKey(code) { return JUNIOR_PREFIX + (code || 'unknown'); }

function defaultJuniorStats() {
  return {
    incidentsCaused: 0, incidentsResolved: 0, longestCalmStreak: 0,
    competence: DEREK_COMPETENCE_START, daysSinceOutage: 0,
    answers: 0, correct: 0,
  };
}

function loadJuniorStats(code) {
  try {
    const raw = localStorage.getItem(juniorKey(code));
    const obj = raw ? JSON.parse(raw) : {};
    return Object.assign(defaultJuniorStats(),
      (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {});
  } catch { return defaultJuniorStats(); }
}

function saveJuniorStats(code, stats) {
  try { localStorage.setItem(juniorKey(code), JSON.stringify(stats)); }
  catch { /* storage full */ }
}

function newJuniorSession(stats) {
  return {
    calmStreak: 0, longestCalm: 0,
    daysSinceOutage: (stats && stats.daysSinceOutage) || 0,
    incidentsCaused: 0, incidentsResolved: 0,
    incident: null,               // { severity: 3|2|1, domain, domainName, openedBy }
    lastLines: {},                // pool name -> last index, avoids immediate repeats
    currentLineFor: null, currentLine: '',
  };
}

// Random line from a pool, never the same one twice in a row.
function pickDerekLine(state, kind) {
  const pool = DEREK_LINES[kind] || [];
  if (!pool.length) return '';
  let idx = Math.floor(Math.random() * pool.length);
  if (pool.length > 1 && state && state.lastLines[kind] === idx) {
    idx = (idx + 1 + Math.floor(Math.random() * (pool.length - 1))) % pool.length;
  }
  if (state) state.lastLines[kind] = idx;
  return pool[idx];
}

function juniorIncidentNarrative(state, q) {
  const domain = q.domainName || ('Domain ' + q.domain);
  return pickDerekLine(state, 'incident').replace('{domain}', domain);
}

// Pure state transition for one answered question. Mutates session + stats,
// returns an event describing what Derek just did. SRS updates happen in
// submitAnswer via updateSrs, same as every other mode.
function juniorApplyAnswer(state, stats, q, isCorrect) {
  stats.answers++;
  const event = { type: '', severity: null, line: '', narrative: '', pager: '' };

  if (isCorrect) {
    stats.correct++;
    state.calmStreak++;
    state.longestCalm = Math.max(state.longestCalm, state.calmStreak);
    stats.longestCalmStreak = Math.max(stats.longestCalmStreak, state.calmStreak);
    stats.competence = Math.min(DEREK_COMPETENCE_CAP, stats.competence + 0.3);
    if (state.incident) {
      event.type = 'resolved';
      event.severity = state.incident.severity;
      event.line = pickDerekLine(state, 'resolved');
      state.incident = null;
      state.incidentsResolved++;
      stats.incidentsResolved++;
      state.daysSinceOutage = 0;   // the outage just happened; the counter restarts
    } else {
      event.type = 'correct';
      event.line = pickDerekLine(state, 'correct');
      state.daysSinceOutage++;
    }
  } else {
    state.calmStreak = 0;
    state.daysSinceOutage = 0;
    stats.competence = Math.max(DEREK_COMPETENCE_FLOOR, stats.competence - 0.8);
    if (state.incident) {
      state.incident.severity = Math.max(1, state.incident.severity - 1);
      event.type = 'escalated';
      event.severity = state.incident.severity;
      event.line = pickDerekLine(state, 'escalate');
      if (event.severity === 1) event.pager = pickDerekLine(state, 'sev1');
    } else {
      state.incident = {
        severity: 3, domain: q.domain,
        domainName: q.domainName || ('Domain ' + q.domain), openedBy: q.id,
      };
      state.incidentsCaused++;
      stats.incidentsCaused++;
      event.type = 'opened';
      event.severity = 3;
      event.line = pickDerekLine(state, 'wrong');
    }
    event.narrative = juniorIncidentNarrative(state, q);
  }

  stats.daysSinceOutage = state.daysSinceOutage;
  return event;
}

// The next question after a miss is the fix-it. Prefer a remaining pool
// question from the same domain (swap it into the next slot); if the pool
// has none left, draw one more from the bank in SRS order and splice it in,
// extending the session by one. Returns false only if the bank is exhausted.
function ensureJuniorFixIt(q) {
  const nextIdx = App.idx + 1;
  for (let i = nextIdx; i < App.pool.length; i++) {
    if (App.pool[i].domain === q.domain) {
      const t = App.pool[nextIdx]; App.pool[nextIdx] = App.pool[i]; App.pool[i] = t;
      return true;
    }
  }
  if (nextIdx < App.pool.length) return true;   // next pool question is the fix-it
  const inPool = new Set(App.pool.map(p => p.id));
  const candidates = buildDrillPool(App.current, App.current.questions.length)
    .filter(c => !inPool.has(c.id) && !App.answers[c.id]);
  const pick = candidates.find(c => c.domain === q.domain) || candidates[0];
  if (!pick) return false;
  App.pool.splice(nextIdx, 0, applyScramble([pick], App.scrambleSeed)[0]);
  return true;
}

function juniorStatsText(stats) {
  return `Derek so far: ${stats.incidentsCaused} incident${stats.incidentsCaused === 1 ? '' : 's'} caused, ` +
    `${stats.incidentsResolved} resolved, longest calm streak ${stats.longestCalmStreak}, ` +
    `competence ${Math.round(stats.competence)}% (capped, for everyone's safety).`;
}

// Status bar + Derek dialogue above the question. The pre-question line is
// chosen once per question so re-renders do not reshuffle it.
function renderJuniorPanel(keepLine) {
  const panel = document.getElementById('junior-panel');
  if (!panel) return;
  if (!App.settings || App.settings.mode !== 'junior' || !App.junior) {
    panel.classList.add('hidden');
    return;
  }
  const state = App.junior;
  const q = App.pool[App.idx];
  const stats = loadJuniorStats(App.current && App.current.exam && App.current.exam.code);
  if (q && !keepLine && state.currentLineFor !== q.id) {
    state.currentLineFor = q.id;
    state.currentLine = pickDerekLine(state, state.incident ? 'fixit' : 'pre');
  }
  const incidentHtml = state.incident
    ? `<span class="junior-chip junior-sev${state.incident.severity}">SEV${state.incident.severity} incident open: fix it with this one</span>`
    : '<span class="junior-chip junior-calm">No open incident</span>';
  panel.innerHTML =
    `<div class="junior-status">
       <span class="junior-chip">Days since last outage: <strong>${state.daysSinceOutage}</strong></span>
       <span class="junior-chip">Calm streak: <strong>${state.calmStreak}</strong></span>
       <span class="junior-chip">Incidents: <strong>${state.incidentsResolved}/${state.incidentsCaused}</strong> resolved</span>
       ${incidentHtml}
     </div>
     <div class="junior-competence">
       <span>Derek competence</span>
       <div class="junior-meter"><div class="junior-meter-fill" style="width:${Math.round(stats.competence)}%"></div></div>
       <span>${Math.round(stats.competence)}%</span>
     </div>
     <p class="junior-line">${esc(state.currentLine)}</p>`;
  panel.classList.remove('hidden');
}

// ── Toast ──────────────────────────────────────────────────────
function showToast(message, type, duration) {
  type     = type     || 'info';
  duration = duration || 3200;
  const el = document.createElement('div');
  el.className   = `toast toast-${type}`;
  el.textContent = message;
  document.body.appendChild(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('visible')));
  setTimeout(() => {
    el.classList.remove('visible');
    setTimeout(() => el.remove(), 300);
  }, duration);
}

// ── State ──────────────────────────────────────────────────────
const App = {
  exams:    [],
  current:  null,
  pool:     [],
  idx:      0,
  answers:  {},
  settings: {},
  junior:   null,
};

// ── Boot ───────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  wireStaticButtons();
  initAIPanel();
  if (typeof Auth !== 'undefined') {
    await Auth.init();
    Auth.onChange(onAuthChange);
    onAuthChange(Auth.getUser());   // reflect any already-restored session
  }
  await loadFromManifest();
  renderHome();
  showScreen('home');
});

// Called on initial load and whenever the signed-in user changes.
let _mergedThisSession = false;
async function onAuthChange(user) {
  renderAccount(user);
  if (user && !_mergedThisSession) {
    _mergedThisSession = true;
    await syncMergeOnSignIn();
    renderHome();                                   // refresh resume badges
    if (isScreenActive('progress')) openProgress(); // refresh open dashboard
    showToast('Signed in — progress synced', 'success');
  } else if (!user) {
    _mergedThisSession = false;
  }
}

// Merge local (anonymous) data up on sign-in and pull the user's remote data
// down, so localStorage and Supabase converge. Idempotent (dedupe by id).
async function syncMergeOnSignIn() {
  if (typeof Auth === 'undefined' || !Auth.isSignedIn()) return;

  // Attempts: push local-only up, then union everything back into localStorage.
  const localAttempts = readAllLocalHistory();
  const remoteAttempts = await Auth.fetchAttempts();
  const remoteIds = new Set(remoteAttempts.map(a => a.id));
  const localOnly = localAttempts.filter(a => !remoteIds.has(a.id));
  if (localOnly.length) await Auth.saveAttempts(localOnly);

  const byExam = {};
  for (const a of [...localAttempts, ...remoteAttempts]) {
    (byExam[a.examCode] ||= new Map()).set(a.id, a);
  }
  for (const [code, m] of Object.entries(byExam)) {
    const arr = [...m.values()].sort((x, y) => new Date(x.completedAt) - new Date(y.completedAt));
    writeHistory(code, arr);
  }

  // Sessions: reconcile by savedAt — newer wins in both directions.
  const remoteSessions = await Auth.pullSessions();
  const remoteByCode = new Map(remoteSessions.map(s => [s.examCode, s]));
  const localByCode  = new Map(readAllLocalSessions().map(s => [s.examCode, s]));
  const codes = new Set([...remoteByCode.keys(), ...localByCode.keys()]);
  for (const code of codes) {
    const rs = remoteByCode.get(code);
    const ls = localByCode.get(code);
    if (rs && (!ls || rs.savedAt > ls.savedAt)) {
      try { localStorage.setItem(sessionKey(code), JSON.stringify(rs)); } catch { /* full */ }
    } else if (ls && (!rs || ls.savedAt > rs.savedAt)) {
      await Auth.pushSession(ls);
    }
  }
}

async function loadFromManifest() {
  // Load from registered manifests (manifest.json + optional data/exams/index.json)
  for (const src of ['manifest.json', 'data/exams/index.json']) {
    try {
      const res = await fetch(src);
      if (!res.ok) continue;
      const manifest = await res.json();
      for (const entry of (manifest.exams || [])) {
        try {
          const r = await fetch(entry.file);
          if (!r.ok) continue;
          const data = await r.json();
          data._meta = entry;
          if (!App.exams.find(e => e.exam.code === data.exam.code)) App.exams.push(data);
        } catch { /* skip bad file */ }
      }
    } catch { /* source not found */ }
  }
  // Auto-discover: parse directory listing served by Python http.server / VS Code Live Server
  await scanExamsDir();
}

async function scanExamsDir() {
  try {
    const res = await fetch('data/exams/');
    if (!res.ok) return;
    const html = await res.text();
    // Extract bare .json filenames from href attributes (no path separators = top-level files only)
    const found = [];
    const re = /href="([^"/]+\.json)"/gi;
    let m;
    while ((m = re.exec(html)) !== null) found.push(m[1]);
    for (const name of found) {
      const path = 'data/exams/' + name;
      try {
        const r = await fetch(path);
        if (!r.ok) continue;
        const data = await r.json();
        if (!data?.exam?.code || !Array.isArray(data?.questions)) continue;
        if (!App.exams.find(e => e.exam.code === data.exam.code)) {
          data._meta = { file: path, title: data.exam.name, category: data.exam.category || '' };
          App.exams.push(data);
        }
      } catch { /* skip */ }
    }
  } catch { /* directory listing not available — that's fine */ }
}

// ── Exam loading ───────────────────────────────────────────────
window.loadExamData = function(data) {
  if (!data?.exam || !Array.isArray(data?.questions)) {
    alert('Invalid exam file — missing exam or questions fields.');
    return;
  }
  const exists = App.exams.findIndex(e => e.exam.code === data.exam.code);
  if (exists >= 0) App.exams[exists] = data;
  else App.exams.push(data);
  renderHome();
  showScreen('home');
};

document.getElementById('file-input')?.addEventListener('change', e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    try { window.loadExamData(JSON.parse(ev.target.result)); }
    catch { alert('Could not parse JSON file.'); }
  };
  reader.readAsText(file);
  e.target.value = '';
});

// ── Home ───────────────────────────────────────────────────────
function renderHome() {
  const grid = document.getElementById('exam-grid');
  if (!grid) return;

  if (App.exams.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '<p><strong>No exams loaded yet.</strong></p><p>Load a JSON exam file below, or use the AI Assistant to generate one.</p>';
    grid.replaceChildren(empty);
    return;
  }

  grid.innerHTML = App.exams.map((exam, i) => {
    const meta     = exam._meta || {};
    const category = meta.category || exam.exam.category || '';
    const qCount   = exam.questions.length;
    const domains  = (exam.exam.domains || []).length;
    const session  = loadSession(exam.exam.code);
    const catHtml  = category
      ? `<div class="exam-card-category">${esc(category)}</div>`
      : '';
    const sessHtml = session
      ? `<div class="exam-card-session"><span class="resume-badge">In progress · Q${session.idx + 1}/${session.poolIds.length}</span></div>`
      : '';
    const actHtml  = session
      ? `<button class="btn-primary btn-sm" data-exam-idx="${i}" data-action="resume">Resume →</button>
         <button class="btn-secondary btn-sm" data-exam-idx="${i}" data-action="new">New quiz</button>`
      : `<button class="btn-primary" data-exam-idx="${i}" data-action="study">Study →</button>`;
    return `<div class="exam-card">
      ${catHtml}
      <div class="exam-card-title">${esc(exam.exam.name)}</div>
      <div class="exam-card-meta">${qCount} question${qCount !== 1 ? 's' : ''} · ${domains} domain${domains !== 1 ? 's' : ''} · Pass ${exam.exam.passingScore}/${exam.exam.maxScore}</div>
      ${sessHtml}
      <div class="exam-card-actions">${actHtml}</div>
    </div>`;
  }).join('');
}

window.openSetup = function(examIdx) {
  App.current = App.exams[examIdx];
  renderSetup();
  showScreen('setup');
};

// ── Resume saved session ───────────────────────────────────────
function startQuizFromSession(session) {
  App.settings = Object.assign({}, session.settings);
  App.junior   = App.settings.mode === 'junior'
    ? (session.junior || newJuniorSession(loadJuniorStats(App.current.exam.code)))
    : null;
  App.answers  = Object.assign({}, session.answers);
  App.idx      = session.idx;

  const byId = new Map(App.current.questions.map(q => [q.id, q]));
  App.scrambleSeed = session.scrambleSeed || null;   // sessions saved before scrambling existed stay unscrambled
  App.pool   = applyScramble(session.poolIds.map(id => byId.get(id)).filter(Boolean), App.scrambleSeed);

  if (App.pool.length === 0) {
    clearSession(App.current.exam.code);
    alert('Saved session could not be restored. Starting fresh.');
    openSetup(App.exams.indexOf(App.current));
    return;
  }

  // Advance to first unanswered question
  while (App.idx < App.pool.length && App.answers[App.pool[App.idx] && App.pool[App.idx].id]) App.idx++;

  if (App.idx >= App.pool.length) { showResults(); return; }

  renderQuestion();
  showScreen('quiz');

  if (App.settings.timedMode && session.timerRemaining > 0) {
    document.getElementById('timer-display').classList.remove('hidden');
    Timer.start(session.timerRemaining, handleTimerExpiry);
  }
}

// ── Setup ──────────────────────────────────────────────────────
function renderSetup() {
  const exam = App.current;
  document.getElementById('setup-exam-title').textContent = exam.exam.code
    ? exam.exam.code + ' — ' + exam.exam.name
    : exam.exam.name;

  document.getElementById('domain-filters').innerHTML = (exam.exam.domains || []).map(d =>
    `<label>
      <input type="checkbox" class="domain-cb" value="${d.number}" checked />
      <span class="domain-tag">Domain ${d.number}: ${esc(d.name)}</span>
      <span class="domain-weight">${esc(d.weight || '')}</span>
    </label>`
  ).join('');

  document.getElementById('btn-all').onclick  = () => document.querySelectorAll('.domain-cb').forEach(cb => { cb.checked = true; });
  document.getElementById('btn-none').onclick = () => document.querySelectorAll('.domain-cb').forEach(cb => { cb.checked = false; });

  document.querySelector('input[name="q-count"][value="all"]').checked = true;
  document.querySelector('input[name="quiz-mode"][value="practice"]').checked = true;
  const defaults = mockDefaults(exam.exam.code);
  document.getElementById('mock-count').value   = Math.min(defaults.count, exam.questions.length);
  document.getElementById('mock-minutes').value = defaults.minutes;
  document.getElementById('mock-hint').textContent =
    `Mixed across all ${exam.exam.domains?.length || 0} domains in blueprint proportion, answers scrambled, no feedback or live score until you finish. ` +
    `Mocks of ${FULL_MOCK_MIN_QUESTIONS}+ questions count toward the booking gate.`;
  const stats = srsStats(exam.exam.code, exam.questions);
  document.getElementById('drill-hint').textContent =
    `${stats.due} due now · ${stats.unseen} unseen · ${stats.tracked} tracked. Misses drop to box 1 and lead the next drill.`;
  document.getElementById('gate-hint').textContent = gateText(exam.exam.code);
  document.getElementById('junior-hint').textContent =
    'Derek, your severely incompetent junior, is about to push to prod. Answer right and he does it your way. ' +
    'Answer wrong and something breaks: you get the incident, the correction, and a fix-it question to close it out. ' +
    juniorStatsText(loadJuniorStats(exam.exam.code));
  document.querySelectorAll('input[name="quiz-mode"]').forEach(r => { r.onchange = renderModeOpts; });
  renderModeOpts();
  document.getElementById('opt-randomize').checked     = false;
  document.getElementById('opt-scramble').checked      = true;
  document.getElementById('opt-explain').checked       = true;
  document.getElementById('opt-show-links').checked    = true;
  document.getElementById('opt-save-progress').checked = true;
  document.getElementById('opt-timed').checked         = false;
  document.getElementById('timer-opts').classList.add('hidden');
}

function renderModeOpts() {
  const mode = (document.querySelector('input[name="quiz-mode"]:checked') || {}).value || 'practice';
  document.getElementById('mock-opts').classList.toggle('hidden', mode !== 'mock');
  document.getElementById('drill-opts').classList.toggle('hidden', mode !== 'drill');
  document.getElementById('junior-opts').classList.toggle('hidden', mode !== 'junior');
  document.getElementById('btn-start').textContent =
    mode === 'mock' ? 'Start mock exam →'
    : mode === 'drill' ? 'Start drill →'
    : mode === 'junior' ? 'Start shift with Derek →'
    : 'Start Quiz →';
}

function gatherSettings() {
  const mode = (document.querySelector('input[name="quiz-mode"]:checked') || {}).value || 'practice';
  const settings = {
    mode:         mode,
    mockCount:    parseInt(document.getElementById('mock-count').value) || 50,
    mockMinutes:  parseInt(document.getElementById('mock-minutes').value) || 120,
    drillCount:   parseInt(document.getElementById('drill-count').value) || 20,
    juniorCount:  parseInt(document.getElementById('junior-count').value) || 20,
    domains:      Array.from(document.querySelectorAll('.domain-cb:checked')).map(cb => parseInt(cb.value)),
    countMode:    (document.querySelector('input[name="q-count"]:checked') || {}).value || 'all',
    customCount:  parseInt(document.getElementById('custom-count').value) || 20,
    randomize:    document.getElementById('opt-randomize').checked    || false,
    scrambleAnswers: document.getElementById('opt-scramble').checked  !== false,
    showExplain:  document.getElementById('opt-explain').checked      !== false,
    showLinks:    document.getElementById('opt-show-links').checked   !== false,
    saveProgress: document.getElementById('opt-save-progress').checked !== false,
    timedMode:    document.getElementById('opt-timed').checked        || false,
    timerMinutes: parseInt(document.getElementById('timer-minutes').value) || 90,
  };
  if (mode === 'mock') {
    // Exam conditions: every domain, always timed, no feedback until results.
    settings.domains      = (App.current.exam.domains || []).map(d => d.number);
    settings.timedMode    = true;
    settings.timerMinutes = settings.mockMinutes;
    settings.showExplain  = false;
  } else if (mode === 'drill') {
    settings.domains   = (App.current.exam.domains || []).map(d => d.number);
    settings.timedMode = false;
  } else if (mode === 'junior') {
    // Same SRS draw as Drill, untimed, and the correction always shows:
    // telling Derek what he should have done is the whole game.
    settings.domains     = (App.current.exam.domains || []).map(d => d.number);
    settings.timedMode   = false;
    settings.showExplain = true;
  }
  return settings;
}

// ── Quiz ───────────────────────────────────────────────────────
function startQuiz(retryPool) {
  App.settings = gatherSettings();
  App.answers  = {};
  App.idx      = 0;

  var pool;
  if (retryPool) {
    pool = retryPool;
  } else if (App.settings.mode === 'mock') {
    pool = buildMockPool(App.current, App.settings.mockCount);
  } else if (App.settings.mode === 'drill') {
    pool = buildDrillPool(App.current, App.settings.drillCount);
  } else if (App.settings.mode === 'junior') {
    pool = buildDrillPool(App.current, App.settings.juniorCount);
  } else {
    pool = App.current.questions.filter(q => App.settings.domains.includes(q.domain));
    if (App.settings.randomize) pool = shuffle(pool.slice());
    if (App.settings.countMode === 'custom') pool = pool.slice(0, App.settings.customCount);
  }

  if (pool.length === 0) { alert('No questions match the selected filters.'); return; }

  App.scrambleSeed = App.settings.scrambleAnswers ? newScrambleSeed() : null;
  App.pool = applyScramble(pool, App.scrambleSeed);
  App.junior = App.settings.mode === 'junior'
    ? newJuniorSession(loadJuniorStats(App.current.exam.code))
    : null;

  if (App.settings.timedMode) {
    document.getElementById('timer-display').classList.remove('hidden');
    Timer.start(App.settings.timerMinutes * 60, handleTimerExpiry);
  } else {
    Timer.clear();
  }

  renderQuestion();
  showScreen('quiz');
  if (App.settings.saveProgress) saveSession();
}

function handleTimerExpiry() {
  // Time's up: everything unanswered counts as a miss, exam-style.
  App.pool.forEach(q => {
    if (!App.answers[q.id]) {
      App.answers[q.id] = { selected: null, correct: false };
      updateSrs(App.current && App.current.exam && App.current.exam.code, q.id, false);
    }
  });
  clearSession(App.current && App.current.exam && App.current.exam.code);
  showResults();
}

function renderQuestion() {
  var q        = App.pool[App.idx];
  var total    = App.pool.length;
  var answered = Object.keys(App.answers).length;
  var correct  = Object.values(App.answers).filter(a => a.correct).length;

  document.getElementById('q-label').textContent      = 'Q ' + (App.idx + 1) + ' / ' + total;
  document.getElementById('progress-bar').style.width = ((App.idx / total) * 100) + '%';
  document.getElementById('score-live').textContent   = App.settings.mode === 'mock'
    ? answered + ' answered'                              // no live score under exam conditions
    : correct + ' / ' + answered;
  document.getElementById('q-badge').textContent      = 'Domain ' + q.domain;
  document.getElementById('q-topic').textContent      = q.topic || '';
  document.getElementById('q-text').innerHTML         = esc(q.question).replace(/\n/g, '<br>');
  renderJuniorPanel();

  var optWrap = document.getElementById('q-options');
  optWrap.innerHTML = Object.entries(q.options).map(([k, v]) =>
    `<label class="opt-label" data-key="${esc(k)}">
      <input type="radio" name="q-ans" value="${esc(k)}" />
      <span class="opt-key">${esc(k)}</span>
      <span class="opt-text">${esc(v)}</span>
    </label>`
  ).join('');

  optWrap.querySelectorAll('input').forEach(r =>
    r.addEventListener('change', () => {
      document.getElementById('btn-submit').disabled = false;
      optWrap.querySelectorAll('.opt-label').forEach(l => l.classList.remove('opt-selected'));
      r.closest('.opt-label').classList.add('opt-selected');
    })
  );

  var submit = document.getElementById('btn-submit');
  var next   = document.getElementById('btn-next');
  submit.disabled = true;
  submit.textContent = App.settings.mode === 'mock'
    ? (App.idx === total - 1 ? 'Finish exam →' : 'Next →')
    : 'Submit';
  submit.classList.remove('hidden');
  next.classList.add('hidden');
  document.getElementById('explanation').classList.add('hidden');
  submit.onclick = submitAnswer;
}

function submitAnswer() {
  var radio = document.querySelector('input[name="q-ans"]:checked');
  var sel   = radio && radio.value;
  if (!sel) return;

  var q         = App.pool[App.idx];
  var isCorrect = sel === q.answer;
  App.answers[q.id] = { selected: sel, correct: isCorrect };
  updateSrs(App.current && App.current.exam && App.current.exam.code, q.id, isCorrect);

  if (App.settings.mode === 'mock') {
    // Exam conditions: record and move on. No reveal, no explanation, no
    // going back — the breakdown and misses wait on the results screen.
    if (App.settings.saveProgress) saveSession();
    if (App.idx === App.pool.length - 1) { showResults(); return; }
    App.idx++;
    if (App.settings.saveProgress) saveSession();
    renderQuestion();
    return;
  }

  var juniorEvent = null;
  if (App.settings.mode === 'junior' && App.junior) {
    var jStats = loadJuniorStats(App.current.exam.code);
    juniorEvent = juniorApplyAnswer(App.junior, jStats, q, isCorrect);
    saveJuniorStats(App.current.exam.code, jStats);
    if (!isCorrect) ensureJuniorFixIt(q);   // next question becomes the fix-it
    renderJuniorPanel(true);
  }

  document.querySelectorAll('input[name="q-ans"]').forEach(r => {
    r.disabled = true;
    r.closest('.opt-label').classList.add('locked');
  });
  document.querySelectorAll('.opt-label').forEach(label => {
    var k = label.dataset.key;
    if (k === q.answer)               label.classList.add('opt-correct');
    else if (k === sel && !isCorrect) label.classList.add('opt-incorrect');
  });

  document.getElementById('btn-submit').classList.add('hidden');
  if (App.settings.showExplain) showExplanation(q, sel, isCorrect);
  if (juniorEvent) decorateJuniorExplanation(q, isCorrect, juniorEvent);
  if (App.settings.saveProgress) saveSession();

  var next   = document.getElementById('btn-next');
  var isLast = App.idx === App.pool.length - 1;
  next.textContent = isLast ? 'See results →'
    : (App.junior && App.junior.incident) ? 'Fix it with Derek →'
    : 'Next →';
  next.classList.remove('hidden');
  next.onclick = isLast ? showResults : function() {
    App.idx++;
    if (App.settings.saveProgress) saveSession();
    renderQuestion();
  };
}

// Derek reaction + incident card layered over the normal explanation. The
// correct answer is framed as the correction Lucas gives him.
function decorateJuniorExplanation(q, isCorrect, event) {
  var banner = document.getElementById('exp-banner');
  var body   = document.getElementById('exp-body');
  banner.className   = isCorrect ? 'correct' : 'incorrect';
  banner.textContent = (isCorrect ? '✓ ' : '✗ ') + event.line;

  var card = '';
  if (event.type === 'opened' || event.type === 'escalated') {
    card = `<div class="junior-incident sev${event.severity}">
      <strong>SEV${event.severity} incident ${event.type === 'opened' ? 'opened' : 'escalated'}</strong>
      <p>${esc(event.narrative)}</p>
      ${event.pager ? '<p class="junior-pager">' + esc(event.pager) + '</p>' : ''}
      <p><strong>What you should have told him:</strong> ${esc(q.answer)}. ${esc(q.options[q.answer])}</p>
      <p>Next question is the fix. Get it right to close this incident; get it wrong and it escalates.</p>
    </div>`;
  } else if (event.type === 'resolved') {
    card = `<div class="junior-incident resolved">
      <strong>Incident resolved</strong>
      <p>Derek applied the fix exactly as told. The days-since-outage counter restarts at zero, because of course it does.</p>
    </div>`;
  }
  if (card) body.innerHTML = card + body.innerHTML;
}

function showExplanation(q, selected, isCorrect) {
  var banner = document.getElementById('exp-banner');
  var body   = document.getElementById('exp-body');

  banner.className  = isCorrect ? 'correct' : 'incorrect';
  banner.textContent = isCorrect
    ? '✓ Correct'
    : '✗ Incorrect — correct answer: ' + esc(q.answer);

  var html = '';

  if (q.optionRationales) {
    html = Object.entries(q.options).map(([k, text]) => {
      var isAns = k === q.answer;
      var rat   = q.optionRationales[k] || '';
      return `<div class="exp-option ${isAns ? 'exp-correct' : 'exp-wrong'}">
        <strong>${esc(k)}. ${esc(text)}</strong>
        ${rat ? '<p>' + esc(rat) + '</p>' : ''}
      </div>`;
    }).join('');
  } else {
    html = '<p class="exp-fallback">' + esc(q.rationale || '') + '</p>';
  }

  if (App.settings.showLinks && Array.isArray(q.references) && q.references.length > 0) {
    var valid = q.references.filter(r => r && typeof r.url === 'string' && r.url.startsWith('https://'));
    if (valid.length > 0) {
      var links = valid.map(r =>
        `<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.text || r.url)}</a>`
      ).join('');
      html += '<div class="exp-links"><strong>References</strong>' + links + '</div>';
    }
  }

  body.innerHTML = html;
  document.getElementById('explanation').classList.remove('hidden');
}

// ── Results ────────────────────────────────────────────────────
function showResults() {
  Timer.clear();
  clearSession(App.current && App.current.exam && App.current.exam.code);

  var total   = App.pool.length;
  var correct = Object.values(App.answers).filter(a => a.correct).length;
  var pct     = Math.round((correct / total) * 100);

  var arc = document.getElementById('ring-arc');
  var r = 50, circ = 2 * Math.PI * r;
  arc.style.strokeDasharray  = circ;
  arc.style.strokeDashoffset = circ;
  setTimeout(() => { arc.style.strokeDashoffset = circ * (1 - pct / 100); }, 80);

  document.getElementById('res-pct').textContent      = pct + '%';
  document.getElementById('res-fraction').textContent = correct + ' out of ' + total + ' correct';

  var stats = {};
  App.pool.forEach(q => {
    if (!stats[q.domain]) stats[q.domain] = { name: q.domainName || 'Domain ' + q.domain, c: 0, t: 0 };
    stats[q.domain].t++;
    if (App.answers[q.id] && App.answers[q.id].correct) stats[q.domain].c++;
  });

  // Persist this completed attempt to history (local always, Supabase if signed in).
  recordAttempt({
    id:          (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : ('a-' + Date.now() + '-' + Math.random().toString(16).slice(2)),
    examCode:    App.current.exam.code,
    examName:    App.current.exam.name,
    total:       total,
    correct:     correct,
    pct:         pct,
    domains:     Object.entries(stats).map(([num, d]) => ({ number: +num, name: d.name, correct: d.c, total: d.t })),
    settings:    {
      domains: App.settings.domains,
      countMode: App.settings.countMode,
      timedMode: App.settings.timedMode,
      mode: App.settings.mode || 'practice',
      questionCount: total,
      fullMock: App.settings.mode === 'mock' && total >= FULL_MOCK_MIN_QUESTIONS,
      junior: App.settings.mode === 'junior' && App.junior ? {
        incidentsCaused: App.junior.incidentsCaused,
        incidentsResolved: App.junior.incidentsResolved,
        longestCalm: App.junior.longestCalm,
        daysSinceOutage: App.junior.daysSinceOutage,
        incidentOpen: !!App.junior.incident,
      } : null,
    },
    completedAt: new Date().toISOString(),
  });

  document.getElementById('results-title').textContent =
    App.settings.mode === 'mock' ? 'Mock exam results'
    : App.settings.mode === 'drill' ? 'Drill results'
    : App.settings.mode === 'junior' ? 'Junior on call results'
    : 'Results';

  // Booking gate, evaluated after this attempt is recorded so a second
  // consecutive 85%+ full mock flips it immediately.
  var gateBanner = document.getElementById('gate-banner');
  if (App.settings.mode === 'junior' && App.junior) {
    var j = App.junior;
    gateBanner.textContent =
      `Derek report: ${j.incidentsCaused} incident${j.incidentsCaused === 1 ? '' : 's'} caused, ` +
      `${j.incidentsResolved} resolved, longest calm streak ${j.longestCalm}, ` +
      `${j.daysSinceOutage} day${j.daysSinceOutage === 1 ? '' : 's'} since last outage` +
      (j.incident ? `, and a SEV${j.incident.severity} still open. He is your problem again tomorrow.` : '. Environment survived the shift.');
    gateBanner.className = 'gate-banner' + (!j.incident && j.incidentsCaused === j.incidentsResolved ? ' ready' : '');
  } else if (App.settings.mode === 'mock') {
    var gate = bookingGate(App.current.exam.code);
    gateBanner.textContent = gateText(App.current.exam.code);
    gateBanner.className = 'gate-banner' + (gate.ready ? ' ready' : '');
  } else {
    gateBanner.className = 'gate-banner hidden';
  }

  document.getElementById('domain-breakdown').innerHTML = Object.entries(stats)
    .sort(([a], [b]) => +a - +b)
    .map(([num, d]) => {
      var p = Math.round((d.c / d.t) * 100);
      return `<div class="domain-stat">
        <div class="domain-stat-label">Domain ${num}: ${esc(d.name)}</div>
        <div class="mini-bar"><div class="mini-bar-fill ${p >= 70 ? 'pass' : 'fail'}" style="width:${p}%"></div></div>
        <div class="domain-stat-score">${d.c}/${d.t} (${p}%)</div>
      </div>`;
    }).join('');

  var wrong      = App.pool.filter(q => App.answers[q.id] && !App.answers[q.id].correct);
  var retryBtn   = document.getElementById('btn-retry-wrong');
  var wrongPanel = document.getElementById('wrong-panel');

  if (wrong.length > 0) {
    retryBtn.disabled = false;
    retryBtn.dataset.wrongIds = JSON.stringify(wrong.map(q => q.id));
    document.getElementById('wrong-list').innerHTML = wrong.map(q => {
      var userAns = App.answers[q.id].selected;
      return `<div class="wrong-item">
        <p><strong>Q${q.id}.</strong> ${esc(q.question)}</p>
        ${userAns
          ? '<p class="wrong-answer">You chose: ' + esc(userAns) + ' — ' + esc(q.options[userAns]) + '</p>'
          : '<p class="wrong-answer">Not answered (time expired)</p>'}
        <p class="correct-answer">Correct: ${esc(q.answer)} — ${esc(q.options[q.answer])}</p>
      </div>`;
    }).join('');
    wrongPanel.classList.remove('hidden');
  } else {
    retryBtn.disabled = true;
    wrongPanel.classList.add('hidden');
  }

  showScreen('results');
}

// ── Retry wrong ────────────────────────────────────────────────
function retryWrong() {
  var ids    = JSON.parse(document.getElementById('btn-retry-wrong').dataset.wrongIds || '[]');
  var wrongQ = App.current.questions.filter(q => ids.includes(q.id));
  if (wrongQ.length) startQuiz(wrongQ);
}

// ── Progress dashboard ─────────────────────────────────────────
function openProgress() {
  var sel = document.getElementById('progress-exam-select');
  var withHistory = App.exams.filter(e => loadHistory(e.exam.code).length > 0);
  var list = withHistory.length ? withHistory : App.exams;

  sel.innerHTML = list.map(e =>
    `<option value="${esc(e.exam.code)}">${esc(e.exam.code)} — ${esc(e.exam.name)}</option>`
  ).join('');

  var codes   = list.map(e => e.exam.code);
  var initial = (App.current && codes.includes(App.current.exam.code)) ? App.current.exam.code : codes[0];
  if (initial) sel.value = initial;

  showScreen('progress');
  renderProgress(initial);
}

async function renderProgress(code) {
  var body  = document.getElementById('progress-body');
  var empty = document.getElementById('progress-empty');
  var note  = document.getElementById('progress-sync-note');

  var signedIn = typeof Auth !== 'undefined' && Auth.isSignedIn();
  var enabled  = typeof Auth !== 'undefined' && Auth.isEnabled();
  note.textContent = signedIn ? 'Synced to your account'
                   : enabled  ? 'Local only — sign in to sync across devices'
                   : 'Stored locally on this device';

  var attempts = code ? loadHistory(code) : [];
  if (code && signedIn) {
    var remote = await Auth.fetchAttempts(code);
    var m = new Map();
    attempts.concat(remote).forEach(a => m.set(a.id, a));
    attempts = Array.from(m.values());
  }
  attempts.sort((a, b) => new Date(a.completedAt) - new Date(b.completedAt));
  if (code && signedIn) writeHistory(code, attempts);   // keep local cache warm

  renderProgressExamSim(code);

  if (!attempts.length) {
    body.classList.add('hidden');
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  body.classList.remove('hidden');

  renderProgressSummary(attempts);
  renderProgressTrend(attempts);
  renderProgressDomains(attempts);
}

// Booking gate, recent full mocks, and drill queue for the selected exam.
// Per-domain accuracy lives in "Domain mastery" below; this card is the
// exam-sim scoreboard at a glance.
function renderProgressExamSim(code) {
  var gateEl  = document.getElementById('progress-gate');
  var mocksEl = document.getElementById('progress-mocks');
  var drillEl = document.getElementById('progress-drill');
  if (!gateEl || !code) return;

  var gate = bookingGate(code);
  gateEl.innerHTML = `<div class="gate-banner${gate.ready ? ' ready' : ''}">${esc(gateText(code))}</div>`;

  var recent = gate.mocks.slice(-5).reverse();
  mocksEl.innerHTML = recent.length
    ? '<h3 class="exam-sim-subhead">Recent full mocks</h3>' + recent.map(a =>
        `<div class="focus-item">
          <span class="focus-dom">${esc(new Date(a.completedAt).toLocaleDateString())} · ${a.total} questions</span>
          <span class="mock-pct ${a.pct >= BOOKING_GATE_PCT ? 'pass' : 'fail'}">${a.pct}%</span>
        </div>`
      ).join('')
    : '<p class="progress-hint">No full mocks yet — run one from the setup screen (Mock exam mode).</p>';

  var exam  = App.exams.find(e => e.exam.code === code);
  var stats = srsStats(code, exam ? exam.questions : []);
  var juniorEl = document.getElementById('progress-junior');
  if (juniorEl) {
    juniorEl.innerHTML =
      '<h3 class="exam-sim-subhead">Junior on call</h3>' +
      `<p class="progress-hint">${esc(juniorStatsText(loadJuniorStats(code)))} ` +
      `Days since last outage: ${loadJuniorStats(code).daysSinceOutage}.</p>`;
  }
  drillEl.innerHTML =
    '<h3 class="exam-sim-subhead">Drill queue</h3>' +
    `<p class="progress-hint">${stats.due} due now · ${stats.unseen} unseen · ${stats.tracked} tracked ` +
    `(box 1: ${stats.byBox[1]}, 2: ${stats.byBox[2]}, 3: ${stats.byBox[3]}, 4: ${stats.byBox[4]}, 5: ${stats.byBox[5]})</p>`;
}

function renderProgressSummary(attempts) {
  var latest = attempts[attempts.length - 1];
  var first  = attempts[0];
  var best    = Math.max.apply(null, attempts.map(a => a.pct));
  var avg     = Math.round(attempts.reduce((s, a) => s + a.pct, 0) / attempts.length);
  var delta   = latest.pct - first.pct;
  var trendStr = attempts.length > 1 ? (delta >= 0 ? '+' : '') + delta + '%' : '—';

  var chips = [
    ['Attempts', attempts.length],
    ['Latest',   latest.pct + '%'],
    ['Best',     best + '%'],
    ['Average',  avg + '%'],
    ['Trend',    trendStr],
  ];
  document.getElementById('progress-summary').innerHTML = chips.map(([label, val]) =>
    `<div class="stat-chip"><span class="stat-chip-val">${esc(String(val))}</span><span class="stat-chip-label">${esc(label)}</span></div>`
  ).join('');
}

function renderProgressTrend(attempts) {
  var W = 320, H = 120, pad = 24, n = attempts.length;
  var xs = i => n <= 1 ? W / 2 : pad + (i * (W - 2 * pad) / (n - 1));
  var ys = p => (H - pad) - (p / 100) * (H - 2 * pad);
  var pts = attempts.map((a, i) => [xs(i), ys(a.pct)]);
  var poly = pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  var y70 = ys(70).toFixed(1);

  var dots = pts.map((p, i) => {
    var a   = attempts[i];
    var when = new Date(a.completedAt).toLocaleDateString();
    return `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3.5" class="trend-dot ${a.pct >= 70 ? 'pass' : 'fail'}"><title>${esc(when)}: ${a.pct}%</title></circle>`;
  }).join('');

  document.getElementById('progress-trend').innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" class="trend-svg" role="img" aria-label="Score trend across attempts">
      <line x1="${pad}" y1="${y70}" x2="${W - pad}" y2="${y70}" class="trend-target"/>
      ${n > 1 ? `<polyline points="${poly}" class="trend-line"/>` : ''}
      ${dots}
    </svg>`;
}

function renderProgressDomains(attempts) {
  var agg = {};
  attempts.forEach(a => (a.domains || []).forEach(d => {
    if (!agg[d.number]) agg[d.number] = { name: d.name || ('Domain ' + d.number), c: 0, t: 0 };
    agg[d.number].c += d.correct || 0;
    agg[d.number].t += d.total   || 0;
  }));

  var rows = Object.entries(agg).map(([num, d]) => ({
    num: +num, name: d.name, c: d.c, t: d.t, pct: d.t ? Math.round(d.c / d.t * 100) : 0,
  })).sort((a, b) => a.num - b.num);

  document.getElementById('progress-domains').innerHTML = rows.map(d =>
    `<div class="domain-stat">
      <div class="domain-stat-label">Domain ${d.num}: ${esc(d.name)}</div>
      <div class="mini-bar"><div class="mini-bar-fill ${d.pct >= 70 ? 'pass' : 'fail'}" style="width:${d.pct}%"></div></div>
      <div class="domain-stat-score">${d.c}/${d.t} (${d.pct}%)</div>
    </div>`
  ).join('');

  var weak = rows.filter(d => d.pct < 70).sort((a, b) => a.pct - b.pct);
  document.getElementById('progress-focus').innerHTML = weak.length
    ? weak.map(d =>
        `<div class="focus-item"><span class="focus-dom">Domain ${d.num}: ${esc(d.name)}</span><span class="focus-pct">${d.pct}%</span></div>`
      ).join('')
    : '<p class="progress-hint">All domains above 70% — great work! Keep it up.</p>';
}

function isScreenActive(name) {
  var s = document.getElementById('screen-' + name);
  return !!(s && s.classList.contains('active'));
}

// ── Static button wiring ───────────────────────────────────────
function wireStaticButtons() {
  // Exam grid — persistent event delegation (survives re-renders, no once:true)
  document.getElementById('exam-grid').addEventListener('click', e => {
    var btn = e.target.closest('[data-exam-idx]');
    if (!btn) return;
    var idx    = parseInt(btn.dataset.examIdx, 10);
    var exam   = App.exams[idx];
    if (!exam) return;
    var action = btn.dataset.action;

    if (action === 'resume') {
      App.current = exam;
      var session = loadSession(exam.exam.code);
      if (session) startQuizFromSession(session);
      else openSetup(idx);
    } else {
      if (action === 'new') clearSession(exam.exam.code);
      openSetup(idx);
    }
  });

  document.getElementById('btn-start').addEventListener('click', () => startQuiz());
  document.getElementById('btn-back-setup').addEventListener('click', () => { renderHome(); showScreen('home'); });

  // Timed mode toggle
  document.getElementById('opt-timed').addEventListener('change', e => {
    document.getElementById('timer-opts').classList.toggle('hidden', !e.target.checked);
  });

  // Quiz exit — save progress if enabled
  document.getElementById('btn-back-quiz').addEventListener('click', () => {
    var hasProgress = App.idx > 0 || Object.keys(App.answers).length > 0;
    if (App.settings && App.settings.saveProgress) {
      if (hasProgress) {
        Timer.pause();
        saveSession();
        showToast('Progress saved — resume from the home screen', 'success');
      }
      Timer.clear();
      renderHome();
      showScreen('home');
    } else {
      if (confirm('Exit quiz? Progress will be lost.')) {
        Timer.clear();
        clearSession(App.current && App.current.exam && App.current.exam.code);
        renderHome();
        showScreen('home');
      }
    }
  });

  document.getElementById('btn-back-results').addEventListener('click', () => { renderHome(); showScreen('home'); });
  document.getElementById('btn-new-quiz').addEventListener('click', () => { renderSetup(); showScreen('setup'); });
  document.getElementById('btn-retry-wrong').addEventListener('click', retryWrong);

  document.getElementById('btn-retry-conn').addEventListener('click', () => {
    if (typeof AI !== 'undefined') AI.checkConnection();
  });

  // ── Account control ──────────────────────────────────────────
  document.getElementById('btn-signin')?.addEventListener('click', () => {
    if (typeof Auth !== 'undefined') Auth.signInWithGoogle();
  });
  document.getElementById('btn-account')?.addEventListener('click', () => {
    document.getElementById('account-menu')?.classList.toggle('hidden');
  });
  document.getElementById('btn-signout')?.addEventListener('click', () => {
    document.getElementById('account-menu')?.classList.add('hidden');
    if (typeof Auth !== 'undefined') Auth.signOut();
    showToast('Signed out — local progress kept on this device', 'info');
  });
  // Dismiss the account menu when clicking elsewhere.
  document.addEventListener('click', e => {
    var ctrl = document.getElementById('account-control');
    if (ctrl && !ctrl.contains(e.target)) document.getElementById('account-menu')?.classList.add('hidden');
  });

  // ── Progress ─────────────────────────────────────────────────
  document.getElementById('btn-progress').addEventListener('click', openProgress);
  document.getElementById('btn-back-progress').addEventListener('click', () => { renderHome(); showScreen('home'); });
  document.getElementById('progress-exam-select').addEventListener('change', e => renderProgress(e.target.value));
}

// ── Account rendering ──────────────────────────────────────────
function renderAccount(user) {
  var control = document.getElementById('account-control');
  if (!control) return;
  if (typeof Auth === 'undefined' || !Auth.isEnabled()) { control.classList.add('hidden'); return; }
  control.classList.remove('hidden');

  var signin  = document.getElementById('btn-signin');
  var account = document.getElementById('btn-account');
  var menu    = document.getElementById('account-menu');

  if (user) {
    signin.classList.add('hidden');
    account.classList.remove('hidden');
    document.getElementById('account-name').textContent  = user.name;
    document.getElementById('account-email').textContent = user.email;
    var av = document.getElementById('account-avatar');
    if (user.avatar) { av.src = user.avatar; av.classList.remove('hidden'); }
    else av.classList.add('hidden');
  } else {
    signin.classList.remove('hidden');
    account.classList.add('hidden');
    menu.classList.add('hidden');
  }
}

// ── Screen transitions ─────────────────────────────────────────
function showScreen(name) {
  var current = document.querySelector('.screen.active');
  var next    = document.getElementById('screen-' + name);
  if (!next || current === next) return;

  if (current) {
    current.classList.remove('visible');
    setTimeout(() => current.classList.remove('active'), 200);
  }
  next.classList.add('active');
  requestAnimationFrame(() => requestAnimationFrame(() => next.classList.add('visible')));
}

// ── Util ───────────────────────────────────────────────────────
// ── Answer-order scrambling ───────────────────────────────────
// Stored decks keep a fixed A/B/C/D layout. At quiz time each question is
// re-keyed with a per-session seed so the correct letter is not predictable.
// The seed is saved with the session, so a resumed quiz reproduces the exact
// same layout and previously selected letters still line up.
const ABOVE_REF  = /\b(all|none|both|neither)\b[^.]{0,20}\babove\b/i;
const OPTION_SRC = String.raw`\b(Options?|Choices?|Answers?|options?|choices?|answers?)(\s+)((?:\(?[A-D]\)?(?:\s*(?:,|and|or|&)\s*)?)+)`;   // "Option C", "Options A and B"
const OPTION_REF = new RegExp(OPTION_SRC);
const BARE_REF   = /\([A-D]\)|\b[A-D] (and|or) [A-D]\b/;                                                                            // case-sensitive: "a or b" is just prose

function hashSeed(str) {
  var h = 2166136261;
  for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function seededRandom(seed) {   // mulberry32
  var a = seed >>> 0;
  return function() {
    a = (a + 0x6D2B79F5) >>> 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Explanatory text may point at options by letter ("Option C ..."). Those
// mentions are rewritten to follow the scramble; anything else that depends on
// letter positions makes the question unsafe to scramble.
function remapLetterRefs(text, map) {
  return String(text).replace(new RegExp(OPTION_SRC, 'g'), (m, word, space, letters) =>
    word + space + letters.replace(/[A-D]/g, l => map[l] || l));
}

function dependsOnLetters(q) {
  var stem    = [q.question || ''].concat(Object.values(q.options || {}));
  var explain = [q.rationale || ''].concat(Object.values(q.optionRationales || {}));
  return stem.some(t => ABOVE_REF.test(t) || OPTION_REF.test(t) || BARE_REF.test(t))
      || explain.some(t => ABOVE_REF.test(t) || BARE_REF.test(String(t).replace(new RegExp(OPTION_SRC, 'g'), '')));
}

// Returns a copy of q with options re-keyed in a seeded random order, and
// answer / optionRationales / letter mentions remapped to match. Questions
// whose wording depends on letter positions ("A and B", "all of the above")
// are returned unchanged.
function scrambleQuestion(q, seed) {
  if (!seed || !q.options || typeof q.options !== 'object') return q;
  var keys = Object.keys(q.options).sort();
  if (keys.length < 2 || !keys.includes(q.answer) || dependsOnLetters(q)) return q;

  var rand  = seededRandom(hashSeed(seed + ':' + q.id));
  var order = keys.slice();                       // order[i] = original key shown at position i
  for (var i = order.length - 1; i > 0; i--) {
    var j = Math.floor(rand() * (i + 1));
    var t = order[i]; order[i] = order[j]; order[j] = t;
  }

  var map = {}, options = {}, optionRationales = q.optionRationales ? {} : undefined;
  order.forEach((oldKey, i) => { map[oldKey] = keys[i]; });
  order.forEach(oldKey => {
    options[map[oldKey]] = q.options[oldKey];
    if (optionRationales && q.optionRationales[oldKey] !== undefined) {
      optionRationales[map[oldKey]] = remapLetterRefs(q.optionRationales[oldKey], map);
    }
  });

  var out = Object.assign({}, q, { options: options, answer: map[q.answer] });
  if (optionRationales) out.optionRationales = optionRationales;
  if (q.rationale) out.rationale = remapLetterRefs(q.rationale, map);
  return out;
}

function applyScramble(pool, seed) {
  return seed ? pool.map(q => scrambleQuestion(q, seed)) : pool;
}

function newScrambleSeed() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function shuffle(arr) {
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function esc(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // Relative URL so the SW registers at the correct scope under any base path.
    navigator.serviceWorker.register('sw.js').catch(() => { /* ignore — works without SW */ });
  });
}
