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


// outcome: true/'promote' (box up), false/'demote' (box 1), or 'keep'
// (seen, box unchanged, due tomorrow). Junior mode uses 'keep' when Lucas
// picks the right action but teaches Derek the wrong reason: the action
// landed, the lesson did not, so the question comes back soon without
// being treated as a full miss.
function updateSrs(code, qid, outcome) {
  if (!code || qid == null) return;
  const data  = loadSrs(code);
  const entry = data[qid] || { box: 1, seen: 0, correct: 0, wrong: 0, lastSeen: 0, due: 0 };
  entry.seen++;
  if (outcome === true || outcome === 'promote') {
    entry.correct++; entry.box = Math.min(5, entry.box + 1);
  } else if (outcome === 'keep') {
    entry.partial = (entry.partial || 0) + 1;
  } else {
    entry.wrong++; entry.box = 1;
  }
  entry.lastSeen = Date.now();
  entry.due = entry.lastSeen +
    (outcome === 'keep' ? DAY_MS : SRS_INTERVALS_DAYS[entry.box] * DAY_MS);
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
// exactly like Drill (same Leitner SRS, same boxes). The loop is teaching,
// not just answering: Derek states his (wrong) gut instinct, Lucas picks
// what Derek should do, then Derek asks why and Lucas picks the
// explanation. Right action + right explanation writes a solid lesson
// into Derek's runbook. Right action + wrong explanation means Derek
// ships the right thing for the wrong reason and writes the wrong lesson
// down, confidently. Wrong action breaks prod: an incident opens at SEV3,
// escalates on wrong fix-its (SEV2, then SEV1 with the pager), and closes
// on a correct fix-it. Later questions make Derek cite his runbook,
// including the bad lessons, and teaching him right on a cited bad lesson
// repairs it. Facility damage accumulates across the shift in the
// animatic and only partly decays: scars stay. Bank questions and options
// render as-is; explanations come from the bank's own rationales.
const JUNIOR_PREFIX = 'cs_junior_';
const DEREK_COMPETENCE_START = 12;
const DEREK_COMPETENCE_CAP   = 38;   // well below competent, permanently
const DEREK_COMPETENCE_FLOOR = 3;
const DEREK_RUNBOOK_CAP = 200;
const DEREK_CITATION_GAP = 3;        // cite the runbook at most every 3rd question
const DEREK_DAMAGE_LABELS = ['intact', 'scuffed', 'smoking', 'on fire', 'dire'];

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
    teachAnswers: 0, teachCorrect: 0,
    lessonsTaught: 0, lessonsRepaired: 0,
    runbook: [],                  // Derek's lessons, solid/shaky/wrong
  };
}


function loadJuniorStats(code) {
  try {
    const raw = localStorage.getItem(juniorKey(code));
    const obj = raw ? JSON.parse(raw) : {};
    const stats = Object.assign(defaultJuniorStats(),
      (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {});
    if (!Array.isArray(stats.runbook)) stats.runbook = [];
    return stats;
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
    anim: 'idle',                 // animatic state: idle|celebrate|panic|sev1|resolved
    currentLineFor: null, currentLine: '',
    damage: 0, damagePeak: 0,     // facility damage, scars never fully decay
    plan: null,                   // per-question belief/citation, set once
    teach: null,                  // pending teach step after an action pick
    questionsSeen: 0, lastCitationAt: -DEREK_CITATION_GAP + 1,
    lessonsTaught: 0, lessonsSolid: 0, lessonsShaky: 0, lessonsWrong: 0,
    lessonsRepaired: 0, teachCorrect: 0, teachTotal: 0,
    runbookOpen: false,
    shiftSeed: Math.random().toString(36).slice(2, 10),
  };
}

// Sessions saved by older builds lack the teaching fields; fill defaults
// without losing incident/streak state.
function normalizeJuniorSession(state, stats) {
  if (!state || typeof state !== 'object') return newJuniorSession(stats);
  return Object.assign(newJuniorSession(stats), state);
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

// ── Content-tied Derek narration ───────────────────────────────
// Derek narrates the actual question: what he is about to do (from the
// bank's topic, falling back to the domain name), then what he did with
// the option Lucas picked. Bank stems/options are quoted, never rewritten;
// em dashes are swapped for commas so dialogue stays dash-free.
function derekClean(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .replace(/\s*[—–]\s*/g, ', ')
    .trim();
}

// What this question is about, in Derek's words. SC-500 topics look like
// "PIM — eligible vs active assignments"; render as "PIM: eligible vs...".
function derekSubject(q) {
  if (q && q.topic) {
    const parts = String(q.topic).split(/\s*[—–]\s*/);
    const text = parts.length > 1
      ? derekClean(parts[0]) + ': ' + derekClean(parts.slice(1).join(', '))
      : derekClean(q.topic);
    return { text, specific: true };
  }
  return {
    text: derekClean((q && q.domainName) || ('Domain ' + (q && q.domain))),
    specific: false,
  };
}

// The option Lucas picked is what Derek actually does. Quote it tightly:
// full text when short, first clause when the bank writes paragraphs.
function derekOptionText(q, key) {
  let t = derekClean(q && q.options && q.options[key]);
  if (t.length > 140) {
    const cut = t.slice(0, 140);
    const idx = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(', and '),
                         cut.lastIndexOf('. '));
    t = (idx > 70 ? cut.slice(0, idx) : cut.slice(0, cut.lastIndexOf(' '))) + '…';
  }
  return t.replace(/\.$/, '');
}

const DEREK_CONTENT_LINES = {
  pre: [
    'Derek: "Okay, {subject}. I have a plan, it is already typed up, and it is beautiful. Sanity-check it before I ship it. By sanity-check I mean agree with me."',
    'Derek: "Quick one on {subject}. I know exactly what I am doing here, which is why I am asking you to confirm it in writing."',
    'Derek: "I am about to make a change involving {subject}. It worked in my head. Confirm the approach and I will push it everywhere at once."',
    'Derek: "{subject}. I read half a doc page and I am now the team expert. Tell me my approach is right so we can move on with our lives."',
    'Derek: "Before I touch {subject} in prod: my plan is ready, my confidence is total, my rollback plan is a vibe. Anything to add?"',
    'Derek: "Sanity check on {subject}. I already told the channel it is handled, so ideally your answer keeps me honest."',
    'Derek: "Here is the situation with {subject}. I have a strong opinion and a deploy window. One of those is about to win."',
  ],
  fixit: [
    'Derek: "Still on fire over here. My fix involves {subject}. Tell me the right move and I will type it exactly, heroically."',
    'Derek: "The incident bridge wants a plan. Mine is about {subject} and it is flawless, pending your approval. Approve fast."',
    'Derek: "Okay, {subject}. This is how we un-break it, probably. Confirm before I touch anything else."',
    'Derek: "Graphs are still red. I am looking at {subject} for the fix. Point me at the right option and watch me work."',
    'Derek: "Forty people on the bridge and all of them are looking at me. {subject}: what is the move? Make me look calm."',
  ],
  correct: [
    'Derek: "Done. I went with this: {chosen}. All green. Another flawless Derek deployment, with a small assist from you."',
    'Derek: "Shipped it: {chosen}. Nothing exploded. I will mention your contribution in the recap. Briefly."',
    'Derek: "Applied exactly that: {chosen}. Prod is fine, Derek remains undefeated, the asterisk is tiny."',
    'Derek: "That worked: {chosen}. See? My plan, your confirmation, our triumph. Mostly mine, statistically."',
    'Derek: "Deployed: {chosen}. No alarms, no drama. I am putting this at the top of my self-review."',
  ],
  resolved: [
    'Derek: "Fixed. I did what you told me: {chosen}. Incident closed. The typing was mine, and typing is where the magic happens."',
    'Derek: "Green again. The fix was this: {chosen}. Postmortem title: Derek saves the day he may or may not have ruined."',
    'Derek: "Restored. The fix: {chosen}. I only panicked for most of it, and panicking is just caring loudly."',
    'Derek: "Incident closed. I applied {chosen} exactly as instructed. Your words, my keyboard, our triumph."',
  ],
  wrong: [
    'Derek: "So I did the thing: {chosen}. It is down now. I would like to remind everyone that you approved this."',
    'Derek: "Update: I shipped this: {chosen}. The dashboards are red. In my defense, the button was right there."',
    'Derek: "I applied this: {chosen}. To prod. And also to the other prod. Efficiency is not a crime, but apparently this is."',
    'Derek: "Good news: I did exactly what we said. This: {chosen}. Bad news: it broke. If the outcome is bad, the instructions were bad."',
    'Derek: "It worked for about nine seconds after I did this: {chosen}. I am counting that as a successful deployment with a short lifespan."',
  ],
  escalate: [
    'Derek: "I tried the fix: {chosen}. That made it worse. Your fix, for the record. I just typed it beautifully."',
    'Derek: "Update: I applied this: {chosen}. The fix now needs a fix. I am as shocked as anyone, which is to say not at all."',
    'Derek: "I did this: {chosen}. More alarms. At some point this becomes a monitoring problem, not a Derek problem."',
    'Derek: "Scope update: this did not help: {chosen}. And and it is not just the one service anymore. I prefer to think of it as reach."',
  ],
};

function pickContentLine(state, kind, q, chosenText) {
  const pool = DEREK_CONTENT_LINES[kind] || [];
  if (!pool.length) return '';
  const key = 'content-' + kind;
  let idx = Math.floor(Math.random() * pool.length);
  if (pool.length > 1 && state && state.lastLines[key] === idx) {
    idx = (idx + 1 + Math.floor(Math.random() * (pool.length - 1))) % pool.length;
  }
  if (state) state.lastLines[key] = idx;
  return pool[idx]
    .replace('{subject}', derekSubject(q).text)
    .replace('{chosen}', chosenText || '');
}

// Generic flavor as seasoning: sometimes Derek adds a second smug sentence.
function derekSeason(state, kind, line) {
  if (!line || Math.random() > 0.4) return line;
  const generic = pickDerekLine(state, kind)
    .replace(/^Derek: "/, '').replace(/"$/, '');
  if (!generic) return line;
  const words = generic.toLowerCase().split(/\W+/).filter(Boolean);
  for (let i = 0; i + 4 <= words.length; i++) {
    if (line.toLowerCase().includes(words.slice(i, i + 4).join(' '))) return line;
  }
  return line.replace(/"$/, ' ' + generic + '"');
}

function juniorPreLine(state, q) {
  return pickContentLine(state, state && state.incident ? 'fixit' : 'pre', q, '');
}

function juniorIncidentNarrative(state, q, chosenText) {
  const domain = q.domainName || ('Domain ' + q.domain);
  const flavor = pickDerekLine(state, 'incident').replace('{domain}', domain);
  return 'Derek shipped "' + chosenText + '" for ' + derekSubject(q).text +
    ', straight to prod, no staging, no rollback. ' + flavor;
}

// ── Facility damage ────────────────────────────────────────────
// Cumulative across the shift. Wrong actions and wrong lessons damage
// the office; good teaching and incident resolutions repair some of it,
// but the scar floor means it never returns to pristine mid-shift:
// after any incident the best it gets is stage 1 (scuffed), after a
// stage 3 fire the floor is stage 2 (smoking).
function juniorDamageStage(state) {
  const d = (state && state.damage) || 0;
  return Math.max(0, Math.min(4, Math.floor(d)));
}
function juniorAddDamage(state, amount) {
  state.damage = Math.min(4.49, (state.damage || 0) + amount);
  state.damagePeak = Math.max(state.damagePeak || 0, juniorDamageStage(state));
  return juniorDamageStage(state);
}
function juniorDecayDamage(state, amount) {
  const peak = state.damagePeak || 0;
  const floor = peak >= 3 ? 2 : peak >= 1 ? 1 : 0;
  state.damage = Math.max(floor, (state.damage || 0) - amount);
  return juniorDamageStage(state);
}

// ── Teach step: explanation options from the bank's rationales ──
// SC-500 carries a rationale per option, so the teach options are those
// four explanations (correct one justifies the right action, the others
// explain why the tempting wrong actions fail), markers stripped and
// order shuffled so position gives nothing away. CISSP has one rationale
// per question, so the correct explanation is its key sentence and the
// distractors are key sentences from other questions in the same domain,
// length-matched so the right one cannot be spotted by verbosity.
function derekSentences(text) {
  const t = derekClean(text);
  const out = [];
  let start = 0;
  for (let i = 0; i < t.length; i++) {
    if ('.!?'.includes(t[i]) && (i === t.length - 1 || t[i + 1] === ' ')) {
      const s = t.slice(start, i + 1).trim();
      if (s) out.push(s);
      start = i + 1;
    }
  }
  const tail = t.slice(start).trim();
  if (tail) out.push(tail);
  return out.length ? out : [t];
}

// One explanation, trimmed to a comparable length: whole sentences up to
// the cap, never a mid-sentence cut unless the first sentence is huge.
function derekExplanationText(text, cap) {
  let t = derekClean(text).replace(/^(Correct|Incorrect)\.\s*/i, '');
  const limit = cap || 210;
  if (t.length <= limit) return t;
  const sentences = derekSentences(t);
  let out = sentences[0];
  for (let i = 1; i < sentences.length && (out + ' ' + sentences[i]).length <= limit; i++) {
    out += ' ' + sentences[i];
  }
  if (out.length > limit + 60) {
    const cut = out.slice(0, limit);
    out = cut.slice(0, cut.lastIndexOf(' ')) + '…';
  }
  return out;
}

function derekKeySentence(text) {
  const sentences = derekSentences(text);
  let out = sentences[0] || '';
  if (out.length < 70 && sentences[1]) out += ' ' + sentences[1];
  return derekExplanationText(out);
}

function derekWordSet(text) {
  return new Set(derekClean(text).toLowerCase().split(/[^a-z0-9]+/)
    .filter(w => w.length > 3));
}

function buildTeachOptions(q, bankQuestions, seedKey) {
  const keys = Object.keys(q.options || {}).sort();
  let options = null;
  let source = 'rationale';
  if (q.optionRationales &&
      keys.every(k => (q.optionRationales[k] || '').trim().length > 10)) {
    source = 'optionRationales';
    options = keys.map(k => ({
      text: derekExplanationText(q.optionRationales[k]),
      correct: k === q.answer,
    }));
  } else {
    const correctText = derekKeySentence(q.rationale || '');
    const topicWords = derekWordSet((q.topic || '') + ' ' + correctText);
    const candidates = (bankQuestions || [])
      .filter(c => c.id !== q.id && c.domain === q.domain && c.rationale)
      .map(c => {
        const text = derekKeySentence(c.rationale);
        const words = derekWordSet((c.topic || '') + ' ' + text);
        let shared = 0;
        words.forEach(w => { if (topicWords.has(w)) shared++; });
        return {
          text,
          score: Math.abs(Math.log((text.length + 1) / (correctText.length + 1)))
                 - Math.min(shared, 6) * 0.06,
          tie: hashSeed((seedKey || '') + ':teachcand:' + q.id + ':' + c.id),
        };
      })
      .filter(c => c.text && c.text !== correctText && !/\bOption [A-D]\b/.test(c.text))
      .sort((a, b) => a.score - b.score || a.tie - b.tie);
    const picked = [];
    const seenText = new Set([correctText]);
    for (const c of candidates) {
      if (picked.length >= 3) break;
      if (seenText.has(c.text)) continue;
      seenText.add(c.text);
      picked.push({ text: c.text, correct: false });
    }
    options = [{ text: correctText, correct: true }].concat(picked);
  }
  const rand = seededRandom(hashSeed((seedKey || '') + ':teach:' + q.id));
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = options[i]; options[i] = options[j]; options[j] = t;
  }
  return { options, source };
}

// Derek's gut instinct: the wrong option most similar to the right one,
// the tempting distractor he would have shipped on his own.
function derekBeliefKey(q, seedKey) {
  const correctWords = derekWordSet(q.options[q.answer] || '');
  const wrong = Object.keys(q.options || {}).filter(k => k !== q.answer);
  let best = wrong[0], bestScore = -Infinity;
  wrong.forEach(k => {
    const words = derekWordSet(q.options[k] || '');
    let shared = 0;
    words.forEach(w => { if (correctWords.has(w)) shared++; });
    const jitter = (hashSeed((seedKey || '') + ':belief:' + q.id + ':' + k) % 100) / 400;
    const score = shared + jitter;
    if (score > bestScore) { bestScore = score; best = k; }
  });
  return best;
}

const DEREK_BELIEF_REASONS = [
  'it is simpler, and simpler is basically secure',
  'it covers everything in one move, which is efficient',
  'the defaults are basically a recommendation from the vendor',
  'it worked in the lab, and prod is just a bigger lab',
  'nobody has complained about it yet, which is the same as approval',
  'it is what the forum post said, and that person had a profile picture',
  'more access means fewer tickets, and tickets are the real vulnerability',
  'it is faster, and the business loves fast',
  'if it were wrong, someone would have stopped me by now',
  'it looks like what a senior would do, probably',
];

// ── Derek's runbook ────────────────────────────────────────────
// The progress artifact: every teach step writes or updates a lesson.
// Solid = right action taught for the right reason. Shaky = right reason,
// wrong action (Derek is confused but the principle is on paper). Wrong =
// Lucas taught a wrong reason and Derek wrote it down with confidence.
function juniorRecordLesson(state, stats, q, teach) {
  const status = teach.actionCorrect && teach.correct ? 'solid'
    : !teach.actionCorrect && teach.correct ? 'shaky' : 'wrong';
  const lesson = teach.correct ? teach.correctText : teach.chosenText;
  if (!Array.isArray(stats.runbook)) stats.runbook = [];
  const id = 'q' + q.id;
  let entry = stats.runbook.find(e => e.id === id);
  const repaired = !!(entry && entry.status !== 'solid' && status === 'solid');
  const degraded = !!(entry && entry.status === 'solid' && status !== 'solid');
  if (!entry) {
    entry = { id, qid: q.id, repairs: 0, timesCited: 0 };
    stats.runbook.push(entry);
  }
  entry.domain = q.domain;
  entry.domainName = q.domainName || ('Domain ' + q.domain);
  entry.topic = q.topic || null;
  entry.subject = derekSubject(q).text;
  entry.lesson = lesson;
  entry.status = status;
  entry.taughtAt = Date.now();
  if (repaired) entry.repairs = (entry.repairs || 0) + 1;
  stats.runbook.sort((a, b) => (a.taughtAt || 0) - (b.taughtAt || 0));
  if (stats.runbook.length > DEREK_RUNBOOK_CAP) {
    stats.runbook = stats.runbook.slice(-DEREK_RUNBOOK_CAP);
  }
  state.lessonsTaught++;
  stats.lessonsTaught = (stats.lessonsTaught || 0) + 1;
  if (status === 'solid') state.lessonsSolid++;
  else if (status === 'shaky') state.lessonsShaky++;
  else state.lessonsWrong++;
  if (repaired) {
    state.lessonsRepaired++;
    stats.lessonsRepaired = (stats.lessonsRepaired || 0) + 1;
  }
  return { entry, status, repaired, degraded };
}

function juniorRunbookCounts(stats) {
  const book = (stats && stats.runbook) || [];
  return {
    total: book.length,
    solid: book.filter(e => e.status === 'solid').length,
    shaky: book.filter(e => e.status === 'shaky').length,
    wrong: book.filter(e => e.status === 'wrong').length,
  };
}

function juniorRunbookHtml(stats, limit) {
  const book = ((stats && stats.runbook) || []).slice().reverse();
  if (!book.length) {
    return '<p class="junior-runbook-empty">Nothing written yet. ' +
      'Teach him something and he will write it down. Possibly wrong.</p>';
  }
  const shown = book.slice(0, limit || 12);
  const items = shown.map(e =>
    `<li class="junior-lesson junior-lesson--${esc(e.status)}">
       <span class="junior-lesson-badge">${esc(e.status)}</span>
       <span class="junior-lesson-body"><strong>${esc(e.subject)}</strong>
       <span class="junior-lesson-text">${esc(e.lesson)}</span></span>
     </li>`).join('');
  const more = book.length > shown.length
    ? `<li class="junior-lesson-more">and ${book.length - shown.length} older lesson${book.length - shown.length === 1 ? '' : 's'} in the book</li>`
    : '';
  return `<ul class="junior-runbook-list">${items}${more}</ul>`;
}

// Derek applies his runbook, including the bad parts. Same topic beats
// same domain; a wrong or shaky lesson beats a solid one at the same
// level, because that is where the teaching payoff is. Capped to at most
// one citation every DEREK_CITATION_GAP questions.
function findRunbookCitation(state, stats, q) {
  if (state.questionsSeen - state.lastCitationAt < DEREK_CITATION_GAP) return null;
  const book = (stats && stats.runbook) || [];
  const rank = e => {
    const sameTopic = !!(q.topic && e.topic && e.topic === q.topic);
    const sameDomain = e.domain === q.domain;
    if (!sameTopic && !sameDomain) return null;
    return (sameTopic ? 0 : 2) + (e.status === 'solid' ? 1 : 0);
  };
  let best = null, bestRank = Infinity;
  book.forEach(e => {
    const r = rank(e);
    if (r != null && r < bestRank) { bestRank = r; best = e; }
  });
  return best;
}

function derekLessonQuote(entry) {
  let t = derekClean(entry.lesson);
  if (t.length > 150) {
    const cut = t.slice(0, 150);
    t = cut.slice(0, cut.lastIndexOf(' ')) + '…';
  }
  return t;
}

// Per-question plan, chosen once: Derek's stated belief or runbook
// citation plus the pre-question line. Stored on the session so
// re-renders and resumes never reshuffle what he said.
function ensureJuniorPlan(state, stats, q) {
  if (state.plan && state.plan.qid === q.id) return state.plan;
  state.questionsSeen++;
  const beliefKey = derekBeliefKey(q, state.shiftSeed);
  const citation = findRunbookCitation(state, stats, q);
  const plan = {
    qid: q.id, beliefKey,
    beliefText: derekOptionText(q, beliefKey),
    citationId: citation ? citation.id : null,
    citationStatus: citation ? citation.status : null,
  };
  if (citation) {
    state.lastCitationAt = state.questionsSeen;
    citation.timesCited = (citation.timesCited || 0) + 1;
    const quote = derekLessonQuote(citation);
    plan.line = citation.status === 'solid'
      ? `Derek: "Okay, ${derekSubject(q).text}. Per your runbook: \"${quote}\" So that is the move, right? I have it laminated and everything."`
      : `Derek: "Okay, ${derekSubject(q).text}. Per your runbook: \"${quote}\" You taught me that. I have been applying it everywhere. Everywhere."`;
  } else {
    const reason = DEREK_BELIEF_REASONS[
      hashSeed(state.shiftSeed + ':reason:' + q.id) % DEREK_BELIEF_REASONS.length];
    plan.reason = reason;
    plan.line = juniorPreLine(state, q).replace(/"$/,
      ` My gut says: ${plan.beliefText}, because ${reason}. Talk me out of it."`);
  }
  state.plan = plan;
  state.currentLineFor = q.id;
  state.currentLine = plan.line;
  return plan;
}

const DEREK_TEACH_PROMPTS = [
  'Derek: "Hold on. Before I ship it, why? Explain it like I am going to quote you in the runbook, because I am."',
  'Derek: "Okay, but why that one and not mine? Give me the reason. I will write it down word for word."',
  'Derek: "Wait, I need the why for the change ticket. And for my understanding. Mostly the ticket."',
  'Derek: "Convince me. What makes that the right move? I am taking notes and I take them confidently."',
  'Derek: "Before this goes anywhere: why does that work? Teach me. I am a sponge. A confident sponge."',
];

function juniorTeachPrompt(state, q) {
  const plan = state.plan;
  if (plan && plan.citationId && plan.citationStatus !== 'solid') {
    return 'Derek: "But you said the runbook thing. So which is it? ' +
      'Explain why, slowly, and I will fix the book. In pen."';
  }
  return DEREK_TEACH_PROMPTS[
    hashSeed(state.shiftSeed + ':teachprompt:' + q.id) % DEREK_TEACH_PROMPTS.length];
}

// Derek repeats the lesson back as he writes it. Wrong lessons get
// repeated with total confidence, which is the whole problem.
function juniorRepeatLine(state, q, teach, lesson) {
  const quote = derekLessonQuote(lesson.entry);
  if (lesson.repaired) {
    return `Derek: "Huh. So the runbook was wrong. Updating it now: \"${quote}\" ` +
      'I will be telling people I caught this myself."';
  }
  if (lesson.status === 'solid') {
    return `Derek: "Writing it in the runbook: \"${quote}\" ` +
      'See? I learn. I am basically senior now."';
  }
  if (lesson.status === 'shaky') {
    return `Derek: "Wait. That is not what we just did. Writing down your version anyway: \"${quote}\" ` +
      'Confusing. I will apply it creatively."';
  }
  return `Derek: "Got it. Runbook says: \"${quote}\" ` +
    'I will be applying that everywhere from now on. Everywhere."';
}

// ── Derek animatic ─────────────────────────────────────────────
// A little inline-SVG scene: Derek at his terminal, server rack beside
// him. Pure CSS animation keyed off the container state class; no assets,
// nothing blocks the question flow. States: idle (typing, green rack),
// celebrate (smug, arms up), panic (red rack, glitching screen, sweat),
// sev1 (panic plus the pager buzzing), resolved (relieved, green again).
const DEREK_ANIM_LABELS = {
  idle: 'Derek typing at his terminal, rack lights green',
  celebrate: 'Derek celebrating and taking credit',
  panic: 'Derek panicking, rack lights red, screen glitching',
  sev1: 'SEV1: Derek panicking while the pager buzzes',
  resolved: 'Derek relieved, rack lights green again',
};

function derekAnimaticHtml(anim, damageStage) {
  const state = DEREK_ANIM_LABELS[anim] ? anim : 'idle';
  const dmg = Math.max(0, Math.min(4, damageStage || 0));
  const label = DEREK_ANIM_LABELS[state] +
    (dmg ? `, facility damage stage ${dmg} (${DEREK_DAMAGE_LABELS[dmg]})` : '');
  return `<div class="derek-anim derek-anim--${state} derek-damage-${dmg}" role="img" aria-label="${esc(label)}">
  <svg viewBox="0 0 340 150" aria-hidden="true" focusable="false">
    <rect x="2" y="2" width="336" height="132" rx="8" class="da-wall"/>
    <g class="da-ceiling-light">
      <line x1="170" y1="2" x2="170" y2="12" class="da-light-cord"/>
      <path d="M152 20 L188 20 L180 11 L160 11 Z" class="da-light-shade"/>
      <circle cx="170" cy="23" r="4" class="da-bulb"/>
    </g>
    <g class="da-sign">
      <rect x="12" y="14" width="86" height="30" rx="3" class="da-sign-board"/>
      <text x="55" y="27" text-anchor="middle" class="da-sign-text">DAYS SINCE</text>
      <text x="55" y="39" text-anchor="middle" class="da-sign-text">LAST OUTAGE</text>
    </g>
    <g class="da-stickies">
      <rect x="112" y="18" width="13" height="13" class="da-sticky da-sticky-a"/>
      <rect x="128" y="26" width="13" height="13" class="da-sticky da-sticky-b"/>
      <rect x="214" y="16" width="13" height="13" class="da-sticky da-sticky-c"/>
      <rect x="230" y="30" width="13" height="13" class="da-sticky da-sticky-a"/>
    </g>
    <g class="da-coworker">
      <circle cx="34" cy="86" r="8" class="da-coworker-head"/>
      <path d="M34 94 L30 112 M30 112 L20 128 M30 112 L42 124 M33 100 L46 94 M33 100 L22 108" class="da-coworker-body"/>
      <path d="M6 92 h14 M2 102 h16 M8 112 h12" class="da-motion"/>
    </g>
    <g class="da-boss">
      <circle cx="238" cy="52" r="13" class="da-boss-head"/>
      <path d="M220 132 L224 78 Q238 68 252 78 L256 132 Z" class="da-boss-body"/>
      <path d="M224 92 L252 104 M252 92 L224 104" class="da-boss-arms"/>
    </g>
    <line x1="8" y1="134" x2="332" y2="134" class="da-floor"/>
    <path d="M60 138 q30 -7 58 0 q26 6 52 -1 q30 -7 62 0" class="da-cables"/>
    <g class="da-rack">
      <circle cx="295" cy="11" r="6" class="da-beacon"/>
      <rect x="288" y="16" width="14" height="5" class="da-rack-frame"/>
      <rect x="266" y="21" width="58" height="113" rx="6" class="da-rack-frame"/>
      <rect x="274" y="29" width="42" height="19" rx="3" class="da-rack-unit da-unit-1"/>
      <rect x="274" y="54" width="42" height="19" rx="3" class="da-rack-unit da-unit-2"/>
      <rect x="274" y="79" width="42" height="19" rx="3" class="da-rack-unit da-unit-3"/>
      <rect x="274" y="104" width="42" height="19" rx="3" class="da-rack-unit da-unit-4"/>
      <circle cx="281" cy="38" r="3" class="da-light da-light-1"/>
      <circle cx="281" cy="63" r="3" class="da-light da-light-2"/>
      <circle cx="281" cy="88" r="3" class="da-light da-light-3"/>
      <circle cx="281" cy="113" r="3" class="da-light da-light-4"/>
      <line x1="290" y1="38" x2="310" y2="38" class="da-slot"/>
      <line x1="290" y1="63" x2="310" y2="63" class="da-slot"/>
      <line x1="290" y1="88" x2="310" y2="88" class="da-slot"/>
      <line x1="290" y1="113" x2="310" y2="113" class="da-slot"/>
      <g class="da-fire">
        <path d="M282 104 q-5 -14 3 -22 q2 7 6 9 q-1 -10 5 -16 q8 10 5 20 q6 -3 7 -9 q7 9 2 18 Z" class="da-flame da-flame-outer"/>
        <path d="M289 104 q-3 -9 2 -14 q4 5 4 9 q3 -4 3 -8 q5 7 1 13 Z" class="da-flame da-flame-inner"/>
      </g>
      <g class="da-smoke">
        <path d="M284 24 q-6 -8 0 -14 q6 -6 2 -12" class="da-smoke-wisp da-smoke-1"/>
        <path d="M300 24 q6 -8 0 -14 q-6 -6 -2 -12" class="da-smoke-wisp da-smoke-2"/>
      </g>
    </g>
    <g class="da-sprinkler">
      <line x1="252" y1="6" x2="330" y2="6" class="da-sprinkler-pipe"/>
      <path d="M262 12 v7 M282 12 v9 M302 12 v7 M320 12 v9" class="da-drops"/>
      <path d="M272 26 v6 M292 28 v6 M312 26 v6" class="da-drops da-drops-2"/>
    </g>
    <g class="da-monitor">
      <rect x="132" y="48" width="78" height="54" rx="5" class="da-monitor-frame"/>
      <rect x="138" y="54" width="66" height="42" rx="3" class="da-screen"/>
      <g class="da-code">
        <rect x="144" y="61" width="34" height="4" rx="2"/>
        <rect x="150" y="69" width="44" height="4" rx="2"/>
        <rect x="144" y="77" width="26" height="4" rx="2"/>
        <rect x="150" y="85" width="38" height="4" rx="2"/>
      </g>
      <g class="da-screen-error">
        <line x1="158" y1="62" x2="184" y2="88"/>
        <line x1="184" y1="62" x2="158" y2="88"/>
      </g>
      <path d="M156 76 L167 87 L188 63" class="da-screen-check"/>
      <rect x="163" y="102" width="16" height="8" class="da-monitor-frame"/>
    </g>
    <rect x="52" y="110" width="168" height="7" rx="3" class="da-desk"/>
    <rect x="62" y="117" width="7" height="17" class="da-desk"/>
    <rect x="202" y="117" width="7" height="17" class="da-desk"/>
    <rect x="98" y="104" width="66" height="6" rx="3" class="da-keyboard"/>
    <ellipse cx="86" cy="111" rx="17" ry="3" class="da-spill"/>
    <g class="da-mug">
      <rect x="64" y="96" width="14" height="14" rx="3"/>
      <path d="M78 100 q8 3 0 8" fill="none"/>
    </g>
    <g class="da-derek">
      <rect x="76" y="80" width="48" height="34" rx="14" class="da-hoodie"/>
      <g class="da-arm da-arm-l">
        <path d="M82 88 Q66 102 94 107" class="da-arm-path"/>
        <circle cx="95" cy="107" r="5" class="da-hand"/>
      </g>
      <g class="da-arm da-arm-r">
        <path d="M118 88 Q132 100 122 107" class="da-arm-path"/>
        <circle cx="121" cy="107" r="5" class="da-hand"/>
      </g>
      <circle cx="100" cy="54" r="25" class="da-head"/>
      <path d="M75 52 Q76 28 100 28 Q124 28 125 52 Q114 40 100 41 Q86 40 75 52Z" class="da-hair"/>
      <g class="da-face da-face-idle">
        <circle cx="91" cy="55" r="2.6" class="da-eye"/>
        <circle cx="109" cy="55" r="2.6" class="da-eye"/>
        <path d="M92 67 Q100 72 108 67" class="da-mouth"/>
      </g>
      <g class="da-face da-face-smug">
        <path d="M86 54 L96 56" class="da-lid"/>
        <path d="M104 56 L114 54" class="da-lid"/>
        <path d="M92 68 Q103 71 111 63" class="da-mouth"/>
      </g>
      <g class="da-face da-face-panic">
        <circle cx="91" cy="54" r="5.5" class="da-eye-white"/>
        <circle cx="109" cy="54" r="5.5" class="da-eye-white"/>
        <circle cx="91" cy="55" r="2.2" class="da-eye"/>
        <circle cx="109" cy="55" r="2.2" class="da-eye"/>
        <path d="M85 45 L96 49" class="da-lid"/>
        <path d="M115 45 L104 49" class="da-lid"/>
        <ellipse cx="100" cy="69" rx="5" ry="7" class="da-mouth-open"/>
      </g>
      <path d="M70 44 q5 8 0 12 q-5 -4 0 -12" class="da-sweat da-sweat-1"/>
      <path d="M131 40 q5 8 0 12 q-5 -4 0 -12" class="da-sweat da-sweat-2"/>
    </g>
    <g class="da-pager">
      <rect x="14" y="108" width="32" height="22" rx="5" class="da-pager-body"/>
      <rect x="19" y="113" width="15" height="8" rx="2" class="da-pager-screen"/>
      <circle cx="40" cy="117" r="2.6" class="da-pager-btn"/>
      <path d="M8 104 q-5 8 0 16" class="da-buzz"/>
      <path d="M52 104 q5 8 0 16" class="da-buzz"/>
    </g>
    <rect x="2" y="2" width="336" height="132" rx="8" class="da-dim"/>
    <rect x="2" y="2" width="336" height="132" rx="8" class="da-emergency"/>
  </svg>
</div>`;
}

// Pure state transition for one answered question. Mutates session + stats,
// returns an event describing what Derek just did. SRS updates happen in
// submitAnswer via updateSrs, same as every other mode.
// Pure state transition for one taught question. Mutates session + stats,
// returns an event describing what Derek just did. teach carries the
// explanation outcome: { correct, chosenText, correctText }. Competence
// is driven by teaching quality: right action + right reason teaches him
// (+0.6), right action + wrong reason barely registers (+0.1, wrong
// lesson written), wrong action + right reason still breaks prod but the
// principle lands (-0.4), both wrong is the full Derek (-0.8).
function juniorApplyAnswer(state, stats, q, isCorrect, selected, teach) {
  stats.answers++;
  const chosenText = derekOptionText(q, selected);
  const event = { type: '', severity: null, line: '', narrative: '', pager: '',
                  chosen: chosenText, subject: derekSubject(q).text,
                  teachCorrect: teach ? !!teach.correct : null,
                  lessonStatus: null, repaired: false, repeatLine: '',
                  damageStage: juniorDamageStage(state) };

  if (teach) {
    teach.actionCorrect = isCorrect;
    const lesson = juniorRecordLesson(state, stats, q, teach);
    event.lessonStatus = lesson.status;
    event.repaired = lesson.repaired;
    event.degraded = lesson.degraded;
    event.lessonEntry = lesson.entry;
    event.repeatLine = juniorRepeatLine(state, q, teach, lesson);
    state.teachTotal++;
    stats.teachAnswers = (stats.teachAnswers || 0) + 1;
    if (teach.correct) {
      state.teachCorrect++;
      stats.teachCorrect = (stats.teachCorrect || 0) + 1;
    }
  }

  if (isCorrect) {
    stats.correct++;
    state.calmStreak++;
    state.longestCalm = Math.max(state.longestCalm, state.calmStreak);
    stats.longestCalmStreak = Math.max(stats.longestCalmStreak, state.calmStreak);
    const gain = !teach ? 0.3 : teach.correct ? 0.6 : 0.1;
    stats.competence = Math.min(DEREK_COMPETENCE_CAP, stats.competence + gain);
    if (state.incident) {
      event.type = 'resolved';
      event.severity = state.incident.severity;
      event.line = derekSeason(state, 'resolved',
        pickContentLine(state, 'resolved', q, chosenText));
      state.anim = 'resolved';
      state.incident = null;
      state.incidentsResolved++;
      stats.incidentsResolved++;
      state.daysSinceOutage = 0;   // the outage just happened; the counter restarts
      juniorDecayDamage(state, 0.5);
    } else {
      event.type = 'correct';
      event.line = derekSeason(state, 'correct',
        pickContentLine(state, 'correct', q, chosenText));
      state.anim = 'celebrate';
      state.daysSinceOutage++;
      if (!teach || teach.correct) juniorDecayDamage(state, 0.2);
    }
    if (teach && !teach.correct) juniorAddDamage(state, 0.34);
  } else {
    state.calmStreak = 0;
    state.daysSinceOutage = 0;
    const loss = !teach ? 0.8 : teach.correct ? 0.4 : 0.8;
    stats.competence = Math.max(DEREK_COMPETENCE_FLOOR, stats.competence - loss);
    if (state.incident) {
      state.incident.severity = Math.max(1, state.incident.severity - 1);
      event.type = 'escalated';
      event.severity = state.incident.severity;
      event.line = derekSeason(state, 'escalate',
        pickContentLine(state, 'escalate', q, chosenText));
      state.anim = event.severity === 1 ? 'sev1' : 'panic';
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
      event.line = derekSeason(state, 'wrong',
        pickContentLine(state, 'wrong', q, chosenText));
      state.anim = 'panic';
    }
    event.narrative = juniorIncidentNarrative(state, q, chosenText);
    juniorAddDamage(state, 1.0);
    if (teach && !teach.correct) juniorAddDamage(state, 0.34);
  }

  event.damageStage = juniorDamageStage(state);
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
  const book = juniorRunbookCounts(stats);
  return `Derek so far: ${stats.incidentsCaused} incident${stats.incidentsCaused === 1 ? '' : 's'} caused, ` +
    `${stats.incidentsResolved} resolved, longest calm streak ${stats.longestCalmStreak}, ` +
    `competence ${Math.round(stats.competence)}% (capped, for everyone's safety). ` +
    `Runbook: ${book.total} lesson${book.total === 1 ? '' : 's'} ` +
    `(${book.solid} solid, ${book.shaky} shaky, ${book.wrong} wrong).`;
}

// Status bar + Derek dialogue above the question. The pre-question line is
// chosen once per question so re-renders do not reshuffle it.
// Status bar + animatic + Derek dialogue + runbook above the question.
// The per-question plan (belief or runbook citation) is chosen once so
// re-renders do not reshuffle what Derek said.
function renderJuniorPanel(keepLine) {
  const panel = document.getElementById('junior-panel');
  if (!panel) return;
  if (!App.settings || App.settings.mode !== 'junior' || !App.junior) {
    panel.classList.add('hidden');
    return;
  }
  const state = App.junior;
  const q = App.pool[App.idx];
  const code = App.current && App.current.exam && App.current.exam.code;
  const stats = loadJuniorStats(code);
  if (q && !keepLine && (!state.plan || state.plan.qid !== q.id)) {
    const plan = ensureJuniorPlan(state, stats, q);
    if (plan.citationId) saveJuniorStats(code, stats);
  }
  // Animatic state: the answer just given wins (keepLine), otherwise an
  // open incident keeps Derek panicking and a calm shift idles. Facility
  // damage is cumulative and shows regardless.
  const anim = (keepLine && state.anim) ? state.anim
    : state.incident ? (state.incident.severity === 1 ? 'sev1' : 'panic')
    : 'idle';
  const dmg = juniorDamageStage(state);
  const incidentHtml = state.incident
    ? `<span class="junior-chip junior-sev${state.incident.severity}">SEV${state.incident.severity} incident open: fix it with this one</span>`
    : '<span class="junior-chip junior-calm">No open incident</span>';
  const book = juniorRunbookCounts(stats);
  panel.innerHTML =
    `<div class="junior-status">
       <span class="junior-chip">Days since last outage: <strong>${state.daysSinceOutage}</strong></span>
       <span class="junior-chip">Calm streak: <strong>${state.calmStreak}</strong></span>
       <span class="junior-chip">Incidents: <strong>${state.incidentsResolved}/${state.incidentsCaused}</strong> resolved</span>
       <span class="junior-chip junior-damage junior-damage-${dmg}">Facility damage: stage ${dmg} (${DEREK_DAMAGE_LABELS[dmg]})</span>
       ${incidentHtml}
     </div>
     ${derekAnimaticHtml(anim, dmg)}
     <div class="junior-competence">
       <span>Derek competence</span>
       <div class="junior-meter"><div class="junior-meter-fill" style="width:${Math.round(stats.competence)}%"></div></div>
       <span>${Math.round(stats.competence)}%</span>
     </div>
     <p class="junior-line">${esc(state.currentLine)}</p>
     <details class="junior-runbook" ${state.runbookOpen ? 'open' : ''}>
       <summary>Derek's runbook: ${book.total} lesson${book.total === 1 ? '' : 's'} (${book.solid} solid, ${book.shaky} shaky, ${book.wrong} wrong)</summary>
       ${juniorRunbookHtml(stats)}
     </details>`;
  const details = panel.querySelector('.junior-runbook');
  if (details) details.addEventListener('toggle', () => {
    state.runbookOpen = details.open;
  });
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
    ? normalizeJuniorSession(session.junior, loadJuniorStats(App.current.exam.code))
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

  // Advance to first unanswered question, but stop on a pending teach
  // step: Derek is still waiting to hear why.
  while (App.idx < App.pool.length && App.pool[App.idx] &&
         App.answers[App.pool[App.idx].id] &&
         !(App.junior && App.junior.teach &&
           App.junior.teach.qid === App.pool[App.idx].id)) App.idx++;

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
    'Derek, your severely incompetent junior, is about to push to prod. He states his gut instinct, you pick the move, ' +
    'then he asks why and you pick the explanation he writes in his runbook. Teach him wrong and he will quote you later. ' +
    'Wrong moves break prod and damage the office. ' +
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

  // Resume mid-teach: action already picked, Derek still waiting on why.
  if (App.settings.mode === 'junior' && App.junior && App.junior.teach &&
      App.junior.teach.qid === q.id) {
    lockActionOptions(App.junior.teach.selected, false);
    submit.classList.add('hidden');
    showTeachStep(q);
  }
}

function submitAnswer() {
  var radio = document.querySelector('input[name="q-ans"]:checked');
  var sel   = radio && radio.value;
  if (!sel) return;

  var q         = App.pool[App.idx];
  var isCorrect = sel === q.answer;
  App.answers[q.id] = { selected: sel, correct: isCorrect };

  if (App.settings.mode === 'mock') {
    updateSrs(App.current && App.current.exam && App.current.exam.code, q.id, isCorrect);
    // Exam conditions: record and move on. No reveal, no explanation, no
    // going back — the breakdown and misses wait on the results screen.
    if (App.settings.saveProgress) saveSession();
    if (App.idx === App.pool.length - 1) { showResults(); return; }
    App.idx++;
    if (App.settings.saveProgress) saveSession();
    renderQuestion();
    return;
  }

  if (App.settings.mode === 'junior' && App.junior) {
    // Teaching loop: the action is picked but Derek has not shipped it
    // yet. He asks why first, and the explanation pick decides what he
    // writes in the runbook. SRS waits for the teach outcome.
    var built = buildTeachOptions(q, App.current.questions, App.junior.shiftSeed);
    App.junior.teach = {
      qid: q.id, selected: sel, actionCorrect: isCorrect,
      options: built.options, source: built.source,
    };
    App.junior.currentLine = juniorTeachPrompt(App.junior, q);
    lockActionOptions(sel, false);
    document.getElementById('btn-submit').classList.add('hidden');
    renderJuniorPanel(true);
    showTeachStep(q);
    if (App.settings.saveProgress) saveSession();
    return;
  }

  updateSrs(App.current && App.current.exam && App.current.exam.code, q.id, isCorrect);
  finishReveal(q, sel, isCorrect, null);
}

function lockActionOptions(sel, reveal) {
  var q = App.pool[App.idx];
  document.querySelectorAll('input[name="q-ans"]').forEach(r => {
    r.disabled = true;
    r.closest('.opt-label').classList.add('locked');
    if (r.value === sel) r.checked = true;
  });
  document.querySelectorAll('.opt-label').forEach(label => {
    label.classList.toggle('opt-selected', label.dataset.key === sel);
    if (reveal) {
      var k = label.dataset.key;
      if (k === q.answer) label.classList.add('opt-correct');
      else if (k === sel && sel !== q.answer) label.classList.add('opt-incorrect');
    }
  });
}

// Derek asks why. Lucas picks the explanation; that pick is the lesson.
function showTeachStep(q) {
  var teach = App.junior.teach;
  var banner = document.getElementById('exp-banner');
  var body   = document.getElementById('exp-body');
  banner.className = 'teach';
  banner.textContent = 'Teach Derek: why is that the move?';
  body.innerHTML =
    `<p class="junior-teach-intro">Derek has not shipped anything yet. ` +
    `Pick the explanation he writes in the runbook. Pick wrong and he ` +
    `learns the wrong lesson, confidently, forever.</p>` +
    `<div class="q-options junior-teach-options">` +
    teach.options.map((o, i) =>
      `<label class="opt-label" data-idx="${i}">
         <input type="radio" name="teach-ans" value="${i}" />
         <span class="opt-text">${esc(o.text)}</span>
       </label>`).join('') +
    `</div>
     <button id="btn-teach" class="btn-primary" disabled>Teach Derek →</button>`;
  document.getElementById('explanation').classList.remove('hidden');
  body.querySelectorAll('input[name="teach-ans"]').forEach(r =>
    r.addEventListener('change', () => {
      document.getElementById('btn-teach').disabled = false;
      body.querySelectorAll('.opt-label').forEach(l => l.classList.remove('opt-selected'));
      r.closest('.opt-label').classList.add('opt-selected');
    })
  );
  document.getElementById('btn-teach').onclick = submitTeach;
}

function submitTeach() {
  var teach = App.junior && App.junior.teach;
  if (!teach) return;
  var radio = document.querySelector('input[name="teach-ans"]:checked');
  if (!radio) return;
  var q = App.pool[App.idx];
  var picked = teach.options[parseInt(radio.value, 10)];
  var correctOption = teach.options.find(o => o.correct);
  var outcome = {
    correct: !!picked.correct,
    chosenText: picked.text,
    correctText: correctOption ? correctOption.text : '',
  };
  // SRS: both right promotes, right action + wrong reason keeps the box
  // (due tomorrow), wrong action demotes regardless of the explanation.
  var srsOutcome = teach.actionCorrect
    ? (outcome.correct ? 'promote' : 'keep') : 'demote';
  updateSrs(App.current.exam.code, q.id, srsOutcome);

  var jStats = loadJuniorStats(App.current.exam.code);
  var event = juniorApplyAnswer(App.junior, jStats, q,
    teach.actionCorrect, teach.selected, outcome);
  saveJuniorStats(App.current.exam.code, jStats);
  App.junior.teach = null;
  App.junior.currentLine = event.line;
  if (!teach.actionCorrect) ensureJuniorFixIt(q);
  renderJuniorPanel(true);
  finishReveal(q, teach.selected, teach.actionCorrect, event);
}

function finishReveal(q, sel, isCorrect, juniorEvent) {
  lockActionOptions(sel, true);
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

// Derek reaction + incident card + runbook card layered over the normal
// explanation. The correct answer is framed as the correction Lucas
// gives him; the teach outcome shows what actually got written down.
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
      <p>Facility damage is now stage ${event.damageStage} (${DEREK_DAMAGE_LABELS[event.damageStage]}).
      Next question is the fix. Get it right to close this incident; get it wrong and it escalates.</p>
    </div>`;
  } else if (event.type === 'resolved') {
    card = `<div class="junior-incident resolved">
      <strong>Incident resolved</strong>
      <p>Derek applied the fix exactly as told: ${esc(event.chosen)}. The days-since-outage counter restarts at zero, because of course it does.
      Facility damage: stage ${event.damageStage} (${DEREK_DAMAGE_LABELS[event.damageStage]}). The scars stay.</p>
    </div>`;
  }

  var teachCard = '';
  if (event.lessonStatus) {
    var headline = event.repaired ? 'Runbook lesson repaired'
      : event.lessonStatus === 'solid' ? 'Lesson written: solid'
      : event.lessonStatus === 'shaky' ? 'Lesson written: shaky'
      : 'Lesson written: wrong';
    var note = event.lessonStatus === 'solid'
      ? 'Right move, right reason. Derek actually learned something. Mark the calendar.'
      : event.lessonStatus === 'shaky'
      ? 'Right reason, wrong move. The principle is on paper and Derek is confused, which for him is progress.'
      : isCorrect
      ? 'Right move, wrong reason. Derek shipped it and learned the wrong lesson. He will quote you later.'
      : 'Wrong move, wrong reason. Derek wrote it down anyway. This will come back.';
    teachCard = `<div class="junior-lesson-card junior-lesson-card--${event.lessonStatus}">
      <strong>${headline}</strong>
      <p>${esc(note)}</p>
      <p class="junior-repeat">${esc(event.repeatLine)}</p>
    </div>`;
  }
  if (card || teachCard) body.innerHTML = card + teachCard + body.innerHTML;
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
        damageStage: juniorDamageStage(App.junior),
        lessonsTaught: App.junior.lessonsTaught,
        lessonsSolid: App.junior.lessonsSolid,
        lessonsShaky: App.junior.lessonsShaky,
        lessonsWrong: App.junior.lessonsWrong,
        lessonsRepaired: App.junior.lessonsRepaired,
        teachCorrect: App.junior.teachCorrect,
        teachTotal: App.junior.teachTotal,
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
      `${j.daysSinceOutage} day${j.daysSinceOutage === 1 ? '' : 's'} since last outage, ` +
      `facility damage stage ${juniorDamageStage(j)} (${DEREK_DAMAGE_LABELS[juniorDamageStage(j)]}). ` +
      `Lessons taught: ${j.lessonsTaught} (${j.lessonsSolid} solid, ${j.lessonsShaky} shaky, ${j.lessonsWrong} wrong)` +
      (j.lessonsRepaired ? `, ${j.lessonsRepaired} bad lesson${j.lessonsRepaired === 1 ? '' : 's'} repaired` : '') +
      (j.incident ? `. And a SEV${j.incident.severity} still open. He is your problem again tomorrow.` : '. Environment survived the shift. Mostly.');
    gateBanner.className = 'gate-banner' + (!j.incident && j.incidentsCaused === j.incidentsResolved ? ' ready' : '');
  } else if (App.settings.mode === 'mock') {
    var gate = bookingGate(App.current.exam.code);
    gateBanner.textContent = gateText(App.current.exam.code);
    gateBanner.className = 'gate-banner' + (gate.ready ? ' ready' : '');
  } else {
    gateBanner.className = 'gate-banner hidden';
  }

  var runbookEl = document.getElementById('junior-runbook-results');
  if (runbookEl) {
    if (App.settings.mode === 'junior') {
      var jStats = loadJuniorStats(App.current.exam.code);
      var book = juniorRunbookCounts(jStats);
      runbookEl.innerHTML =
        `<h2>Derek's runbook</h2>
         <p class="progress-hint">${book.total} lesson${book.total === 1 ? '' : 's'} on file: ` +
        `${book.solid} solid, ${book.shaky} shaky, ${book.wrong} wrong. ` +
        `The wrong ones will be quoted back at you.</p>` +
        juniorRunbookHtml(jStats, 20);
      runbookEl.classList.remove('hidden');
    } else {
      runbookEl.innerHTML = '';
      runbookEl.classList.add('hidden');
    }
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
