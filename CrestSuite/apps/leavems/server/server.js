const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { init, load, save, nextId } = require('./db');
const multer = require('multer');
const mammoth = require('mammoth');
const pdfParse = require('pdf-parse');
const { seed, DEFAULT_PASSWORD } = require('./seed');
const policy = require('./policy');
const hierarchy = require('./hierarchy');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'leavems-dev-secret-change-in-production';

const app = express();
app.use(express.json({ limit: '4mb' })); // allows small supporting-document attachments
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
const pub = (u, usersOrMap) => {
  if (!u) return null;
  const rep = hierarchy.reportingSummary(u, usersOrMap || load().users);
  return {
    id: u.id, email: u.email, name: u.name, role: u.role, isOwner: u.isOwner,
    managerId: rep.directManagerIds[0] ?? null,
    managerIds: rep.directManagerIds,
    tlOnlyManagerIds: rep.tlOnlyManagerIds,
    teamLeadIds: rep.teamLeadIds,
    effectiveManagerIds: rep.managerIds,
    teamLeadNames: rep.teamLeadNames,
    managerNames: rep.managerNames,
    reportingLabel: rep.reportingLabel,
    joiningDate: u.joiningDate, active: u.active,
    gender: u.gender || ''
  };
};

const GENDERS = ['female', 'male', 'other', ''];

function findUser(id) { return load().users.find(u => u.id === id); }

function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = findUser(payload.id);
    if (!req.user || !req.user.active) return res.status(401).json({ error: 'Account is inactive.' });
    next();
  } catch {
    res.status(401).json({ error: 'Not authenticated.' });
  }
}
const isAdminOrOwner = (u) => !!u && (u.role === 'admin' || u.isOwner);
const adminOnly = (req, res, next) =>
  isAdminOrOwner(req.user) ? next() : res.status(403).json({ error: 'Admin access required.' });

// ---------- tab visibility (admin/owner configurable) ----------
const MANAGED_TABS = [
  { id: 'dashboard', label: 'Dashboard', group: 'Employee' },
  { id: 'apply', label: 'Apply Leave', group: 'Employee' },
  { id: 'my-leaves', label: 'My Requests', group: 'Employee' },
  { id: 'compoff', label: 'Comp-Off', group: 'Employee' },
  { id: 'holidays', label: 'Holiday Calendar', group: 'Employee' },
  { id: 'calendar', label: 'Team Calendar', group: 'Employee' },
  { id: 'ledger', label: 'My Ledger', group: 'Employee' },
  { id: 'notifications', label: 'Notifications (bell icon)', group: 'Employee' },
  { id: 'approvals', label: 'Approvals', group: 'Management' },
  { id: 'team', label: 'My Team', group: 'Management' }
];
const MANAGED_TAB_IDS = new Set(MANAGED_TABS.map(t => t.id));
function getTabVisibility() {
  const saved = (load().settings && load().settings.tabs) || {};
  const out = {};
  for (const t of MANAGED_TABS) out[t.id] = saved[t.id] !== false;
  return out;
}
function isTabEnabledFor(user, tabId) {
  if (isAdminOrOwner(user)) return true;
  if (!MANAGED_TAB_IDS.has(tabId)) return true;
  return getTabVisibility()[tabId] !== false;
}
const requireTab = (tabId) => (req, res, next) =>
  isTabEnabledFor(req.user, tabId)
    ? next()
    : res.status(403).json({ error: 'This tab is currently disabled by your administrator.' });

// In-app notification. Caller is responsible for save().
function notify(userId, text, link) {
  const db = load();
  db.notifications.push({ id: nextId(), userId, text, link: link || null, read: false, createdAt: new Date().toISOString() });
}
function notifyAdmins(text, link, exceptId) {
  load().users.filter(u => u.role === 'admin' && u.active && u.id !== exceptId)
    .forEach(u => notify(u.id, text, link));
}
// Approval-related notifications go to the employee's team leads, respective managers, and all admins.
function notifyApprover(requester, requiresAdmin, text, link, exceptId) {
  const notified = new Set([requester.id, exceptId].filter(Boolean));
  const { teamLeads, managers, admins } = hierarchy.approverRecipients(requester, load().users);
  for (const recipient of [...teamLeads, ...managers, ...admins]) {
    if (!notified.has(recipient.id)) {
      notify(recipient.id, text, link);
      notified.add(recipient.id);
    }
  }
}

// ---------- outgoing email (SMTP via env; defaults suit a local MailHog/Mailpit) ----------
const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'localhost',
  port: Number(process.env.SMTP_PORT) || 1025,
  secure: process.env.SMTP_SECURE === 'true', // implicit TLS
  ...(process.env.SMTP_USER ? { auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } } : {})
});
const MAIL_FROM = process.env.SMTP_FROM || 'CrestSuite Portal <no-reply@crestsuite.local>';
// Fire-and-forget: never blocks the request; failures are logged only.
function sendMail(opts) {
  mailer.sendMail({ from: MAIL_FROM, ...opts })
    .catch(err => console.error('Email send failed:', err.message));
}

// Resolve who a leave request routes to for approval.
function approverInfo(requester, requiresAdmin) {
  if (requiresAdmin) return { approverRole: 'admin' };
  const users = load().users;
  const tlIds = hierarchy.teamLeadIdsOf(requester, users);
  const mgrIds = hierarchy.effectiveManagerIdsOf(requester, users);
  const allApprovers = [...new Set([...tlIds, ...mgrIds])];
  if (allApprovers.length) {
    return { approverUserId: allApprovers[0], approverUserIds: allApprovers };
  }
  return { approverRole: 'admin' }; // safety net
}

function canDecide(me, leave) {
  const users = load().users;
  const requester = users.find(u => u.id === leave.userId);
  return hierarchy.canDecideLeave(me, requester, leave, users);
}

function leaveView(l) {
  const users = load().users;
  const byId = new Map(users.map(x => [x.id, x]));
  const u = byId.get(l.userId);
  const decider = l.decidedBy ? byId.get(l.decidedBy) : null;
  const applier = l.appliedBy && l.appliedBy !== l.userId ? byId.get(l.appliedBy) : null;
  const rep = u ? hierarchy.reportingSummary(u, byId) : null;
  return {
    ...l,
    userName: u ? u.name : '?',
    userEmail: u ? u.email : '?',
    userRole: u ? u.role : null,
    teamLeadNames: rep ? rep.teamLeadNames : [],
    managerNames: rep ? rep.managerNames : [],
    decidedByName: decider ? decider.name : null,
    appliedByName: applier ? applier.name : null,
    typeLabel: policy.typeLabel(l.type)
  };
}

// ---------- auth ----------
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const db = load();
  const user = db.users.find(u => u.email.toLowerCase() === String(email || '').toLowerCase().trim());
  if (!user || !bcrypt.compareSync(password || '', user.passwordHash))
    return res.status(401).json({ error: 'Invalid email or password.' });
  if (!user.active) return res.status(403).json({ error: 'Account is inactive. Contact your administrator.' });
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token, user: pub(user) });
});

app.post('/api/auth/change-password', auth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!bcrypt.compareSync(currentPassword || '', req.user.passwordHash))
    return res.status(400).json({ error: 'Current password is incorrect.' });
  if (!newPassword || newPassword.length < 8)
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  // Re-using the current password is not a password change; checked against the
  // stored hash so it holds even if the client skips its own check.
  if (bcrypt.compareSync(newPassword, req.user.passwordHash))
    return res.status(400).json({ error: 'New password cannot be the same as the current password.' });
  req.user.passwordHash = bcrypt.hashSync(newPassword, 10);
  save();
  res.json({ ok: true });
});

// ---------- quarterly advance AL settlement notifications ----------
// When a new quarter starts (Q2/Q3/Q4), any approved Annual Leave taken in excess
// of prior-quarter accrued AL is already deducted automatically by policy.balances()
// (accrued + adj + cf - used). This routine records that settlement once per
// user/year/quarter and notifies both the employee and their reporting line.
let _lastSettlementCheckDate = null;
function processAdvanceSettlements(asOfDate) {
  const db = load();
  if (!db || !Array.isArray(db.users)) return 0;
  db.advanceSettlements = db.advanceSettlements || [];
  const today = asOfDate || policy.todayStr();
  const year = policy.yearOf(today);
  const currentQ = policy.quarterOf(today);
  if (currentQ < 2) { _lastSettlementCheckDate = today; return 0; }

  let created = 0;
  for (let q = 2; q <= currentQ; q++) {
    const qStart = `${year}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01`;
    const prevDay = policy.addDays(qStart, -1);
    for (const u of db.users) {
      if (!u.active) continue;
      if (db.advanceSettlements.some(s => s.userId === u.id && s.year === year && s.quarter === q)) continue;
      const prevAccrued = policy.annualAccrued(u, prevDay, year);
      const qAccrued = policy.annualAccrued(u, qStart, year);
      const qCredit = Math.round((qAccrued - prevAccrued) * 100) / 100;
      if (qCredit <= 0) continue;

      const usedBeforeQ = db.leaves
        .filter(l => l.userId === u.id && l.type === 'annual' && l.status === 'approved'
          && policy.yearOf(l.startDate) === year && l.startDate < qStart)
        .reduce((s, l) => s + l.days, 0);
      const adj = policy.sumAdjust(u.id, year, 'annual', 'adjustment');
      const cf = Math.max(0, policy.sumAdjust(u.id, year, 'annual', 'carry_forward'));
      const owedBeforeQ = Math.max(0, usedBeforeQ - (prevAccrued + adj + cf));
      if (owedBeforeQ <= 0) continue;

      const deducted = Math.round(Math.min(owedBeforeQ, qCredit) * 100) / 100;
      const remainingFromCredit = Math.round((qCredit - deducted) * 100) / 100;
      const stillOwed = Math.round((owedBeforeQ - deducted) * 100) / 100;

      db.advanceSettlements.push({
        id: nextId(), userId: u.id, year, quarter: q, qStart,
        credited: qCredit, deducted, remainingFromCredit, stillOwed,
        createdAt: new Date().toISOString()
      });
      const tail = stillOwed > 0
        ? `${stillOwed} advance day(s) still owed for the next quarter.`
        : `${remainingFromCredit} day(s) remaining from this quarter's credit.`;
      notify(u.id, `Q${q} ${year} AL credited (+${qCredit} day(s)). ${deducted} advance day(s) taken earlier were deducted — ${tail}`, '#/ledger');
      notifyApprover(u, false,
        `Q${q} ${year} AL credited for ${u.name} (+${qCredit} day(s)). ${deducted} advance day(s) taken earlier were deducted — ${tail}`,
        '#/admin-reports');
      created++;
    }
  }
  if (created > 0) save();
  _lastSettlementCheckDate = today;
  return created;
}
function ensureAdvanceSettlementsToday() {
  const today = policy.todayStr();
  if (_lastSettlementCheckDate !== today) {
    try { processAdvanceSettlements(today); } catch (e) { console.error('Advance settlement check failed:', e.message); }
  }
}

// ---------- me / dashboard ----------
app.get('/api/me', auth, (req, res) => {
  ensureAdvanceSettlementsToday();
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const year = Number(req.query.year) || new Date().getFullYear();
  const rep = hierarchy.reportingSummary(req.user, byId);
  const pickMini = (id) => {
    const u = byId.get(id);
    return u ? { id: u.id, name: u.name, email: u.email, role: u.role } : null;
  };
  const managers = rep.managerIds.map(pickMini).filter(Boolean);
  const teamLeads = rep.teamLeadIds.map(pickMini).filter(Boolean);
  res.json({
    user: pub(req.user, byId),
    manager: managers[0] || null,
    managers,
    teamLeads,
    balances: policy.balances(req.user, year),
    // Scoped to this user, so a type they cannot use never reaches the browser
    leaveTypes: policy.leaveTypeMap(req.user),
    // Tab visibility settings (admins/owner always see all tabs)
    tabs: getTabVisibility()
  });
});

// ---------- holidays & optional selection ----------
app.get('/api/holidays', auth, (req, res) => {
  const db = load();
  const year = Number(req.query.year) || new Date().getFullYear();
  const holidays = db.holidays.filter(h => h.year === year).sort((a, b) => a.date.localeCompare(b.date));
  const settings = db.settings[String(year)] || { optionalCount: 2 };
  const mySelections = db.optionalSelections.filter(s => s.userId === req.user.id && s.year === year).map(s => s.holidayId);
  const myPendingCancels = (db.optionalCancelRequests || [])
    .filter(r => r.userId === req.user.id && r.year === year && r.status === 'pending')
    .map(r => r.holidayId);
  const years = [...new Set(db.holidays.map(h => h.year))].sort();
  res.json({ year, years, holidays, optionalCount: settings.optionalCount, mySelections, myPendingCancels });
});

app.post('/api/holidays/select', auth, requireTab('holidays'), (req, res) => {
  const { holidayId, selected } = req.body || {};
  const db = load();
  const h = db.holidays.find(x => x.id === holidayId);
  if (!h || h.type !== 'optional') return res.status(400).json({ error: 'Not an optional holiday.' });
  const existing = db.optionalSelections.find(s => s.userId === req.user.id && s.holidayId === holidayId);
  const today = policy.todayStr();
  if (selected) {
    if (existing) return res.json({ ok: true });
    if (h.date <= today)
      return res.status(400).json({ error: 'This optional holiday cannot be selected on or after its date.' });
    const count = db.optionalSelections.filter(s => s.userId === req.user.id && s.year === h.year).length;
    const max = (db.settings[String(h.year)] || { optionalCount: 2 }).optionalCount;
    if (count >= max) return res.status(400).json({ error: `You may choose at most ${max} optional holiday(s) for ${h.year}.` });
    db.optionalSelections.push({ id: nextId(), userId: req.user.id, year: h.year, holidayId });
  } else {
    if (!existing) return res.json({ ok: true });
    if (h.date <= today)
      return res.status(400).json({ error: 'This optional holiday is locked on or after its date. Use "Request cancel" to ask your approver to cancel it.' });
    db.optionalSelections.splice(db.optionalSelections.indexOf(existing), 1);
  }
  // let the manager and admins know the employee's holiday plan changed
  notifyApprover(req.user, false,
    `${req.user.name} ${selected ? 'selected' : 'removed'} the optional holiday ${h.name} (${h.date}).`, '#/calendar');
  save();
  res.json({ ok: true });
});

app.post('/api/holidays/cancel-request', auth, requireTab('holidays'), (req, res) => {
  const { holidayId, reason } = req.body || {};
  const db = load();
  db.optionalCancelRequests = db.optionalCancelRequests || [];
  const h = db.holidays.find(x => x.id === Number(holidayId));
  if (!h || h.type !== 'optional') return res.status(400).json({ error: 'Not an optional holiday.' });
  const today = policy.todayStr();
  if (h.date > today)
    return res.status(400).json({ error: 'Future optional holidays can be unchecked directly without approval.' });
  const existing = db.optionalSelections.find(s => s.userId === req.user.id && s.holidayId === h.id);
  if (!existing) return res.status(400).json({ error: 'You have not selected this optional holiday.' });
  if (db.optionalCancelRequests.find(r => r.userId === req.user.id && r.holidayId === h.id && r.status === 'pending'))
    return res.status(400).json({ error: 'A cancellation request for this holiday is already pending.' });
  const cleanReason = String(reason || '').trim().slice(0, 300);
  if (!cleanReason) return res.status(400).json({ error: 'Please provide a reason for cancelling this optional holiday.' });
  const rec = {
    id: nextId(), userId: req.user.id, holidayId: h.id, year: h.year,
    reason: cleanReason, status: 'pending', createdAt: new Date().toISOString()
  };
  db.optionalCancelRequests.push(rec);
  notifyApprover(req.user, false,
    `${req.user.name} requested to cancel optional holiday ${h.name} (${h.date}): "${cleanReason}".`,
    '#/approvals');
  save();
  res.json(rec);
});

app.post('/api/holidays/cancel-request/:id/decision', auth, requireTab('approvals'), (req, res) => {
  const { decision, note } = req.body || {};
  if (!['approved', 'rejected'].includes(decision))
    return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  const db = load();
  db.optionalCancelRequests = db.optionalCancelRequests || [];
  const rec = db.optionalCancelRequests.find(r => r.id === Number(req.params.id));
  if (!rec) return res.status(404).json({ error: 'Cancellation request not found.' });
  if (rec.status !== 'pending') return res.status(400).json({ error: 'Request is not pending.' });
  const requester = findUser(rec.userId);
  if (!requester || !hierarchy.isApproverFor(req.user, requester, db.users))
    return res.status(403).json({ error: 'You are not authorised to decide this request.' });
  const h = db.holidays.find(x => x.id === rec.holidayId);
  if (decision === 'approved') {
    const selIdx = db.optionalSelections.findIndex(s => s.userId === rec.userId && s.holidayId === rec.holidayId);
    if (selIdx !== -1) db.optionalSelections.splice(selIdx, 1);
  }
  rec.status = decision;
  rec.decidedBy = req.user.id;
  rec.decidedAt = new Date().toISOString();
  rec.decisionNote = String(note || '').trim().slice(0, 300);
  const label = h ? `${h.name} (${h.date})` : 'optional holiday';
  notify(rec.userId,
    `Your request to cancel optional holiday ${label} was ${decision} by ${req.user.name}${decision === 'approved' ? '. Your optional holiday slot is now free to reuse.' : ''}${rec.decisionNote ? ` Note: "${rec.decisionNote}"` : ''}`,
    '#/holidays');
  notifyApprover(requester, false,
    `${requester.name}'s request to cancel optional holiday ${label} was ${decision} by ${req.user.name}.`,
    '#/approvals', req.user.id);
  save();
  res.json(rec);
});

// admin: manage holiday calendar (updated every year)
app.post('/api/admin/holidays', auth, adminOnly, (req, res) => {
  const { date, name, type } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'Invalid date.' });
  if (!name || !['mandatory', 'optional'].includes(type)) return res.status(400).json({ error: 'Name and type (mandatory/optional) are required.' });
  const db = load();
  if (db.holidays.find(h => h.date === date)) return res.status(400).json({ error: 'A holiday already exists on that date.' });
  const h = { id: nextId(), year: policy.yearOf(date), date, name: name.trim(), type };
  db.holidays.push(h);
  if (!db.settings[String(h.year)]) db.settings[String(h.year)] = { optionalCount: 2 };
  save();
  res.json(h);
});

app.put('/api/admin/holidays/:id', auth, adminOnly, (req, res) => {
  const { date, name, type } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'Invalid date.' });
  if (!name || !['mandatory', 'optional'].includes(type)) return res.status(400).json({ error: 'Name and type are required.' });
  const db = load();
  const h = db.holidays.find(h => h.id === Number(req.params.id));
  if (!h) return res.status(404).json({ error: 'Holiday not found.' });
  const clash = db.holidays.find(x => x.date === date && x.id !== h.id);
  if (clash) return res.status(400).json({ error: 'Another holiday already exists on that date.' });
  h.date = date; h.name = name.trim(); h.type = type; h.year = policy.yearOf(date);
  save();
  res.json({ ok: true });
});

app.delete('/api/admin/holidays', auth, adminOnly, (req, res) => {
  const year = Number(req.query.year);
  if (!year) return res.status(400).json({ error: 'Year is required.' });
  const db = load();
  const ids = new Set(db.holidays.filter(h => h.year === year).map(h => h.id));
  if (!ids.size) return res.status(404).json({ error: 'No holidays found for that year.' });
  db.holidays = db.holidays.filter(h => !ids.has(h.id));
  for (let i = db.optionalSelections.length - 1; i >= 0; i--)
    if (ids.has(db.optionalSelections[i].holidayId)) db.optionalSelections.splice(i, 1);
  save();
  res.json({ deleted: ids.size });
});

app.delete('/api/admin/holidays/:id', auth, adminOnly, (req, res) => {
  const db = load();
  const idx = db.holidays.findIndex(h => h.id === Number(req.params.id));
  if (idx === -1) return res.status(404).json({ error: 'Holiday not found.' });
  const h = db.holidays[idx];
  db.holidays.splice(idx, 1);
  // drop any employee selections of a removed optional holiday
  for (let i = db.optionalSelections.length - 1; i >= 0; i--)
    if (db.optionalSelections[i].holidayId === h.id) db.optionalSelections.splice(i, 1);
  save();
  res.json({ ok: true });
});

// admin: upload holiday calendar from PDF or Word doc
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

function parseHolidayText(text) {
  const lines = text.split(/\r?\n/).map(l => l.replace(/\t/g, ' ').replace(/ {2,}/g, ' ').trim()).filter(Boolean);
  const results = [];
  let currentType = 'mandatory';
  const MONTHS = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
  const DATE_RE = /\b(\d{1,2})\s*(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{4})\b/i;
  function toISO(day, mon, year) {
    const key = mon.toLowerCase().slice(0, 3);
    const entry = Object.entries(MONTHS).find(([n]) => n.startsWith(key));
    if (!entry) return null;
    return year + '-' + String(entry[1]).padStart(2, '0') + '-' + String(Number(day)).padStart(2, '0');
  }
  function cleanName(raw) {
    // Remove the date portion, then strip a leading day-of-week word only (not mid-name)
    return raw.replace(DATE_RE, '').replace(/\s{2,}/g, ' ').trim()
      .replace(/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b\s*/i, '').replace(/\s{2,}/g, ' ').trim();
  }
  let pendingIso = null;
  let pendingName = null;
  for (const line of lines) {
    if (/mandatory\s*holiday/i.test(line)) { currentType = 'mandatory'; pendingIso = null; pendingName = null; continue; }
    if (/optional\s*holiday/i.test(line)) { currentType = 'optional'; pendingIso = null; pendingName = null; continue; }
    if (/^(date|day|occasion|holiday\s*list|sl\.?\s*no|[-|\s]+)$/i.test(line)) continue;
    const m = line.match(DATE_RE);
    if (m) {
      if (pendingIso && pendingName) results.push({ iso: pendingIso, name: pendingName, type: currentType });
      const iso = toISO(m[1], m[2], m[3]);
      if (!iso) { pendingIso = null; pendingName = null; continue; }
      const name = cleanName(line);
      pendingIso = iso;
      pendingName = name || null;
    } else if (pendingIso) {
      // pendingName = pendingName ? pendingName + ' ' + line.trim() : line.trim();
      const trimmed = line.trim();
      // skip standalone day-of-week lines (e.g. "Thursday") — they are not the festival name
      if (/^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(trimmed)) continue;
      pendingName = pendingName ? pendingName + ' ' + trimmed : trimmed;
      results.push({ iso: pendingIso, name: pendingName, type: currentType });
      pendingIso = null; pendingName = null;
    }
  }
  if (pendingIso && pendingName) results.push({ iso: pendingIso, name: pendingName, type: currentType });
  return results;
}



app.post('/api/admin/holidays/upload', auth, adminOnly, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  const mime = req.file.mimetype;
  let text = '';
  try {
    if (mime === 'application/pdf' || req.file.originalname.endsWith('.pdf')) {
      const data = await pdfParse(req.file.buffer);
      text = data.text;
    } else if (mime.includes('wordprocessingml') || mime.includes('msword') || req.file.originalname.match(/\.docx?$/i)) {
      const result = await mammoth.extractRawText({ buffer: req.file.buffer });
      text = result.value;
    } else {
      return res.status(400).json({ error: 'Only PDF or Word (.doc/.docx) files are supported.' });
    }
  } catch (e) {
    return res.status(500).json({ error: 'Could not read file: ' + e.message });
  }

  const parsed = parseHolidayText(text);
  if (!parsed.length) return res.status(422).json({ error: 'No holidays found in the file. Make sure dates are in a recognisable format (e.g. "1st January 2026").' });

  const db = load();
  let added = 0, skipped = 0;
  for (const { iso, name, type } of parsed) {
    if (db.holidays.find(h => h.date === iso)) { skipped++; continue; }
    db.holidays.push({ id: nextId(), year: policy.yearOf(iso), date: iso, name, type });
    added++;
  }
  save();
  res.json({ added, skipped, total: parsed.length });
});

app.put('/api/admin/settings/:year', auth, adminOnly, (req, res) => {
  const year = String(Number(req.params.year));
  const n = Number(req.body.optionalCount);
  if (!Number.isInteger(n) || n < 0 || n > 10) return res.status(400).json({ error: 'Optional holiday count must be 0-10.' });
  const db = load();
  db.settings[year] = { ...(db.settings[year] || {}), optionalCount: n };
  save();
  res.json({ ok: true });
});

// ---------- leave requests ----------
app.get('/api/leaves', auth, (req, res) => {
  const db = load();
  const mine = db.leaves.filter(l => l.userId === req.user.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(mine.map(leaveView));
});

app.post('/api/leaves', auth, requireTab('apply'), (req, res) => {
  const { type, startDate, endDate, reason, meta, userId } = req.body || {};
  // Admins/owner may apply on behalf of any user
  let target = req.user;
  if (userId && Number(userId) !== req.user.id) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only admins can apply leave on behalf of another employee.' });
    target = findUser(Number(userId));
    if (!target || !target.active) return res.status(400).json({ error: 'Employee not found or inactive.' });
  }
  if (meta && meta.attachment) {
    const a = meta.attachment;
    if (!a.name || typeof a.dataUrl !== 'string' || !a.dataUrl.startsWith('data:') || a.dataUrl.length > 2_800_000)
      return res.status(400).json({ error: 'Attachment must be a file under ~2 MB.' });
    a.name = String(a.name).slice(0, 120);
  }
  let result;
  try {
    result = policy.validateApplication(target, { type, startDate, endDate, meta });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message });
  }
  const db = load();
  const leave = {
    id: nextId(), userId: target.id, appliedBy: req.user.id, type, startDate, endDate,
    days: result.days, reason: (reason || '').trim(), meta: meta || {},
    advanceDays: result.advanceDays || 0,
    requiresAdmin: result.requiresAdmin, ...approverInfo(target, result.requiresAdmin),
    status: 'pending', createdAt: new Date().toISOString(),
    warnings: result.warnings
  };
  db.leaves.push(leave);
  const onBehalf = target.id !== req.user.id;
  const advNote = leave.advanceDays > 0
    ? ` (${leave.advanceDays} advance day(s) — will be deducted from next quarter's AL credit)`
    : '';
  notifyApprover(target, leave.requiresAdmin,
    `${target.name} requested ${leave.days} day(s) of ${policy.typeLabel(type)} (${startDate} → ${endDate})${advNote}${onBehalf ? ` — applied by ${req.user.name} on their behalf` : ''}.`,
    '#/approvals', req.user.id);
  if (onBehalf)
    notify(target.id, `${req.user.name} applied for ${leave.days} day(s) of ${policy.typeLabel(type)} (${startDate} → ${endDate})${advNote} on your behalf.`, '#/my-leaves');
  save();
  res.json({ leave: leaveView(leave), warnings: result.warnings });
});

app.post('/api/leaves/:id/cancel', auth, requireTab('my-leaves'), (req, res) => {
  const db = load();
  const leave = db.leaves.find(l => l.id === Number(req.params.id));
  if (!leave || leave.userId !== req.user.id) return res.status(404).json({ error: 'Request not found.' });
  if (leave.status === 'pending') leave.status = 'cancelled';
  else if (leave.status === 'approved' && leave.startDate > policy.todayStr()) leave.status = 'cancelled';
  else return res.status(400).json({ error: 'Only pending requests or approved future leave can be cancelled.' });
  leave.cancelledAt = new Date().toISOString();
  notifyApprover(req.user, leave.requiresAdmin,
    `${req.user.name} cancelled their ${policy.typeLabel(leave.type)} request (${leave.startDate} → ${leave.endDate}).`, '#/approvals');
  save();
  res.json(leaveView(leave));
});

// ---------- approvals ----------
app.get('/api/approvals', auth, requireTab('approvals'), (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const pending = db.leaves.filter(l => l.status === 'pending' && canDecide(req.user, l));
  const compPending = db.compoffs.filter(c => {
    if (c.status !== 'pending') return false;
    const u = byId.get(c.userId);
    return hierarchy.isApproverFor(req.user, u, byId);
  }).map(c => {
    const u = byId.get(c.userId);
    const rep = u ? hierarchy.reportingSummary(u, byId) : null;
    return {
      ...c,
      userName: u ? u.name : '?',
      userRole: u ? u.role : null,
      teamLeadNames: rep ? rep.teamLeadNames : [],
    };
  });
  const now = Date.now();
  const withContext = pending.map(l => {
    const requester = byId.get(l.userId);
    // other approved leave in the same team overlapping these dates — coverage conflict signal
    const overlaps = db.leaves.filter(o => {
      if (o.status !== 'approved' || o.userId === l.userId) return false;
      if (!(o.startDate <= l.endDate && o.endDate >= l.startDate)) return false;
      const other = byId.get(o.userId);
      if (!hierarchy.sharesTeam(requester, other, byId)) return false;
      return req.user.role === 'admin' || hierarchy.canViewLeaveData(req.user, other, byId);
    }).map(o => ({ name: (byId.get(o.userId) || {}).name, type: o.type, startDate: o.startDate, endDate: o.endDate }));
    return { ...leaveView(l), agingDays: Math.floor((now - Date.parse(l.createdAt)) / 86400000), overlaps };
  });
  const optionalCancels = (db.optionalCancelRequests || []).filter(r => {
    if (r.status !== 'pending') return false;
    const u = byId.get(r.userId);
    return u && hierarchy.isApproverFor(req.user, u, byId);
  }).map(r => {
    const u = byId.get(r.userId);
    const h = db.holidays.find(x => x.id === r.holidayId);
    const rep = u ? hierarchy.reportingSummary(u, byId) : null;
    return {
      ...r,
      userName: u ? u.name : '?',
      userEmail: u ? u.email : '?',
      userRole: u ? u.role : null,
      teamLeadNames: rep ? rep.teamLeadNames : [],
      holidayName: h ? h.name : '?',
      holidayDate: h ? h.date : ''
    };
  }).sort((a, b) => a.holidayDate.localeCompare(b.holidayDate));
  res.json({
    leaves: withContext.sort((a, b) => a.startDate.localeCompare(b.startDate)),
    compoffs: compPending,
    optionalCancels
  });
});

app.post('/api/leaves/:id/decision', auth, requireTab('approvals'), (req, res) => {
  const { decision, note } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Decision must be approved or rejected.' });
  const db = load();
  const leave = db.leaves.find(l => l.id === Number(req.params.id));
  if (!leave) return res.status(404).json({ error: 'Request not found.' });
  if (leave.status !== 'pending') return res.status(400).json({ error: 'Request is not pending.' });
  if (!canDecide(req.user, leave)) return res.status(403).json({ error: 'You are not authorised to decide this request.' });

  if (decision === 'approved' && ['annual', 'sick'].includes(leave.type)) {
    // re-check balance at approval time (other requests may have been approved meanwhile)
    const requester = findUser(leave.userId);
    const asOf = leave.startDate > policy.todayStr() ? leave.startDate : policy.todayStr();
    const bal = policy.balances(requester, policy.yearOf(leave.startDate), asOf);
    if (leave.type === 'annual') {
      if (leave.days > bal.annual.yearAvailable)
        return res.status(400).json({ error: `Cannot approve: the employee's remaining annual leave entitlement for ${bal.year} is ${bal.annual.yearAvailable} day(s), less than the ${leave.days} requested.` });
      const currentAvail = bal.annual.available;
      leave.advanceDays = Math.max(0, leave.days - currentAvail);
    } else if (leave.days > bal.sick.available) {
      return res.status(400).json({ error: `Cannot approve: the employee's sick leave balance is now ${bal.sick.available} day(s), less than the ${leave.days} requested.` });
    }
  }
  if (decision === 'approved' && leave.type === 'compensatory') {
    // consume the oldest valid comp-off credits
    const credits = policy.compoffCredits(leave.userId, leave.startDate)
      .filter(c => c.expiresAt >= leave.endDate)
      .sort((a, b) => a.workDate.localeCompare(b.workDate));
    if (credits.length < leave.days) return res.status(400).json({ error: 'The employee no longer has enough valid comp-off credits.' });
    credits.slice(0, leave.days).forEach(c => {
      const rec = db.compoffs.find(x => x.id === c.id);
      rec.usedByLeaveId = leave.id;
    });
  }
  leave.status = decision;
  leave.decidedBy = req.user.id;
  leave.decidedAt = new Date().toISOString();
  leave.decisionNote = (note || '').trim();
  const requester = findUser(leave.userId);
  const advDecisionNote = leave.advanceDays > 0 && decision === 'approved'
    ? ` (${leave.advanceDays} advance day(s) will be deducted from next quarter's AL credit)`
    : '';
  notify(leave.userId,
    `Your ${policy.typeLabel(leave.type)} request (${leave.startDate} → ${leave.endDate}) was ${decision} by ${req.user.name}${advDecisionNote}${leave.decisionNote ? ': "' + leave.decisionNote + '"' : '.'}`,
    '#/my-leaves');
  // keep the manager and admins in the loop on every decision
  notifyApprover(requester, leave.requiresAdmin,
    `${requester.name}'s ${policy.typeLabel(leave.type)} request (${leave.startDate} → ${leave.endDate}) was ${decision} by ${req.user.name}${advDecisionNote}.`,
    '#/approvals', req.user.id);
  if (decision === 'approved' && leave.type === 'annual' && leave.startDate < `${policy.yearOf(policy.todayStr())}-${String((policy.quarterOf(policy.todayStr()) - 1) * 3 + 1).padStart(2, '0')}-01`) {
    try { processAdvanceSettlements(); } catch (e) { console.error('Advance settlement check failed:', e.message); }
  }
  // email the employee (async, never blocks the response); CC their managers /
  // team leads when an admin or manager decided so the reporting line stays informed
  const { teamLeads, managers } = hierarchy.approverRecipients(requester, db.users);
  const ccSet = new Set();
  if (req.user.role === 'admin') {
    for (const r of [...managers, ...teamLeads]) {
      if (r.id !== req.user.id && r.id !== requester.id && r.email) ccSet.add(r.email);
    }
  } else if (req.user.role === 'manager') {
    for (const r of teamLeads) {
      if (r.id !== req.user.id && r.id !== requester.id && r.email) ccSet.add(r.email);
    }
  }
  const ccEmails = [...ccSet];
  sendMail({
    to: requester.email,
    ...(ccEmails.length ? { cc: ccEmails } : {}),
    subject: `Leave ${decision}: ${policy.typeLabel(leave.type)} ${leave.startDate} → ${leave.endDate}`,
    text: `Hi ${requester.name},\n\nYour ${policy.typeLabel(leave.type)} request for ${leave.days} day(s) ` +
      `(${leave.startDate} → ${leave.endDate}) was ${decision} by ${req.user.name}.` +
      (leave.decisionNote ? `\n\nNote from the approver: "${leave.decisionNote}"` : '') +
      `\n\n— CrestSuite Leave Management`
  });
  save();
  res.json(leaveView(leave));
});

// ---------- comp-off credits ----------
app.get('/api/compoffs', auth, requireTab('compoff'), (req, res) => {
  const db = load();
  res.json(db.compoffs.filter(c => c.userId === req.user.id).sort((a, b) => b.workDate.localeCompare(a.workDate)));
});

app.post('/api/compoffs', auth, requireTab('compoff'), (req, res) => {
  const { workDate, note, project } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate || '')) return res.status(400).json({ error: 'Invalid work date.' });
  if (workDate > policy.todayStr()) return res.status(400).json({ error: 'Work date cannot be in the future.' });
  // must be a NON-working day (weekend or holiday)
  if (policy.workingDays(workDate, workDate, req.user.id) === 1)
    return res.status(400).json({ error: 'Comp-off is only for work done on a non-working day (weekend or holiday).' });
  const db = load();
  if (db.compoffs.find(c => c.userId === req.user.id && c.workDate === workDate && c.status !== 'rejected'))
    return res.status(400).json({ error: 'You already have a comp-off claim for that date.' });
  const expiresAt = policy.addDays(workDate, policy.cfgFor(req.user).compoffExpiryDays);
  const c = {
    id: nextId(), userId: req.user.id, workDate, note: (note || '').trim(),
    project: (project || '').trim(), status: 'pending', expiresAt, usedByLeaveId: null, createdAt: new Date().toISOString()
  }; //
  db.compoffs.push(c);
  notifyApprover(req.user, false, `${req.user.name} claimed a comp-off credit for working on ${workDate}.`, '#/approvals');
  save();
  res.json(c);
});

app.post('/api/compoffs/:id/decision', auth, requireTab('approvals'), (req, res) => {
  const { decision } = req.body || {};
  if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'Invalid decision.' });
  const db = load();
  const c = db.compoffs.find(x => x.id === Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Not found.' });
  if (c.status !== 'pending') return res.status(400).json({ error: 'Not pending.' });
  const u = findUser(c.userId);
  if (!hierarchy.isApproverFor(req.user, u, db.users))
    return res.status(403).json({ error: 'Not authorised.' });
  c.status = decision;
  c.decidedBy = req.user.id;
  c.decidedAt = new Date().toISOString();
  notify(c.userId, `Your comp-off claim for ${c.workDate} was ${decision} by ${req.user.name}.${decision === 'approved' ? ` Use it before ${c.expiresAt}.` : ''}`, '#/compoff');
  save();
  res.json(c);
});

// ---------- notifications ----------
app.get('/api/notifications', auth, requireTab('notifications'), (req, res) => {
  const db = load();
  const mine = db.notifications.filter(n => n.userId === req.user.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
  res.json({ notifications: mine, unread: mine.filter(n => !n.read).length });
});

app.post('/api/notifications/read', auth, requireTab('notifications'), (req, res) => {
  const db = load();
  db.notifications.forEach(n => { if (n.userId === req.user.id) n.read = true; });
  save();
  res.json({ ok: true });
});

app.post('/api/notifications/clear', auth, requireTab('notifications'), (req, res) => {
  const db = load();
  for (let i = db.notifications.length - 1; i >= 0; i--)
    if (db.notifications[i].userId === req.user.id) db.notifications.splice(i, 1);
  save();
  res.json({ ok: true });
});

// ---------- team calendar (who's out) ----------
app.get('/api/calendar', auth, (req, res, next) =>
  (isTabEnabledFor(req.user, 'calendar') || isTabEnabledFor(req.user, 'dashboard'))
    ? next()
    : res.status(403).json({ error: 'This tab is currently disabled by your administrator.' }),
  (req, res) => {
  const db = load();
  const year = Number(req.query.year) || new Date().getFullYear();
  const month = Number(req.query.month) || new Date().getMonth() + 1;
  const first = `${year}-${String(month).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

  const byId = new Map(db.users.map(u => [u.id, u]));
  const visible = hierarchy.calendarVisibleUsers(req.user, db.users);
  const visibleIds = new Set(visible.map(u => u.id));

  // A gender-restricted type (e.g. menstrual leave) is shown as a generic
  // absence to colleagues it does not apply to — they can still see the person
  // is away. The employee themselves, and the team leads/managers/admins who
  // approve and report on it, see the real type.
  const allTypes = policy.leaveTypeMap();
  const showsRealType = (l) => {
    const def = allTypes[l.type];
    if (!def || !def.gender) return true;
    const target = byId.get(l.userId);
    if (hierarchy.canViewLeaveData(req.user, target, byId)) return true;
    return policy.typeAllowedFor(def, req.user);
  };

  const leaves = db.leaves.filter(l => l.status === 'approved' && visibleIds.has(l.userId)
    && l.startDate <= last && l.endDate >= first)
    .map(l => showsRealType(l)
      ? {
        userId: l.userId, userName: (byId.get(l.userId) || {}).name, type: l.type,
        typeLabel: policy.typeLabel(l.type), startDate: l.startDate, endDate: l.endDate
      }
      : {
        userId: l.userId, userName: (byId.get(l.userId) || {}).name, type: 'private',
        typeLabel: 'On leave', startDate: l.startDate, endDate: l.endDate
      });
  const holidays = db.holidays.filter(h => h.date >= first && h.date <= last);
  res.json({ year, month, first, last, people: visible.map(u => pub(u, byId)), leaves, holidays });
});

// ---------- leave ledger ----------
app.get('/api/ledger', auth, requireTab('ledger'), (req, res) => {
  const db = load();
  const userId = req.query.userId ? Number(req.query.userId) : req.user.id;
  const u = db.users.find(x => x.id === userId);
  if (!u) return res.status(404).json({ error: 'User not found.' });
  if (!hierarchy.canViewLeaveData(req.user, u, db.users))
    return res.status(403).json({ error: 'You are not authorised to view this leave ledger.' });
  const year = Number(req.query.year) || new Date().getFullYear();
  res.json({ user: pub(u, db.users), year, entries: policy.ledger(u, year) });
});

// ---------- team (manager / team lead) ----------
app.get('/api/team', auth, requireTab('team'), (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const year = Number(req.query.year) || new Date().getFullYear();
  const reports = hierarchy.teamMembersFor(req.user, db.users);
  res.json(reports.map(u => {
    const rep = hierarchy.reportingSummary(u, byId);
    return {
      user: pub(u, byId),
      relation: u.role === 'team_lead'
        ? 'Team Lead'
        : (rep.teamLeadNames.length ? `Team Lead: ${rep.teamLeadNames.join(', ')}` : 'Direct report'),
      balances: policy.balances(u, year),
      upcoming: db.leaves.filter(l => l.userId === u.id && l.status === 'approved' && l.endDate >= policy.todayStr())
        .map(l => ({ type: l.type, startDate: l.startDate, endDate: l.endDate, days: l.days }))
    };
  }));
});

app.get('/api/team/leaves', auth, requireTab('team'), (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const year = req.query.year ? Number(req.query.year) : null;
  const members = hierarchy.teamMembersFor(req.user, db.users);
  const memberIds = new Set(members.map(u => u.id));
  const leaves = db.leaves
    .filter(l => memberIds.has(l.userId) && (!year || policy.yearOf(l.startDate) === year))
    .map(leaveView)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const compoffs = db.compoffs
    .filter(c => memberIds.has(c.userId) && (!year || policy.yearOf(c.workDate) === year))
    .map(c => {
      const u = byId.get(c.userId);
      const decider = c.decidedBy ? byId.get(c.decidedBy) : null;
      return { ...c, userName: u ? u.name : '?', userRole: u ? u.role : null, decidedByName: decider ? decider.name : null };
    })
    .sort((a, b) => b.workDate.localeCompare(a.workDate));
  res.json({ leaves, compoffs });
});

// ---------- admin: users ----------
app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  res.json(db.users.map(u => {
    const p = pub(u, byId);
    return {
      ...p,
      managerName: p.reportingLabel || null,
      hasPolicyOverrides: Object.keys(u.policyOverrides || {}).length > 0
    };
  }));
});

app.post('/api/admin/users', auth, adminOnly, (req, res) => {
  const { email, name, role, joiningDate, password, gender } = req.body || {};
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email || '')) return res.status(400).json({ error: 'Valid email required.' });
  if (gender !== undefined && !GENDERS.includes(String(gender || '').toLowerCase()))
    return res.status(400).json({ error: 'Gender must be female, male or other.' });
  if (!hierarchy.ROLES.includes(role)) return res.status(400).json({ error: 'Role must be admin, manager, team_lead or employee.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(joiningDate || '')) return res.status(400).json({ error: 'Joining date required (YYYY-MM-DD).' });
  const db = load();
  if (db.users.find(u => u.email.toLowerCase() === email.toLowerCase()))
    return res.status(400).json({ error: 'A user with that email already exists.' });
  const u = {
    id: nextId(), email: email.trim(), name: (name || '').trim() || email.split('@')[0],
    role, isOwner: false, managerId: null, managerIds: [], teamLeadIds: [],
    joiningDate, passwordHash: bcrypt.hashSync(password || DEFAULT_PASSWORD, 10), active: true,
    gender: String(gender || '').toLowerCase()
  };
  try { hierarchy.applyReportingUpdate(u, req.body || {}, db, { isCreate: true }); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  db.users.push(u);
  save();
  res.json(pub(u, db.users));
});

app.put('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const db = load();
  const u = findUser(Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'User not found.' });
  if (u.isOwner && !req.user.isOwner) return res.status(403).json({ error: 'Only the owner can modify the owner account.' });
  const { name, role, managerId, managerIds, tlOnlyManagerIds, teamLeadIds, joiningDate, active, resetPassword, gender } = req.body || {};
  if (name !== undefined) u.name = String(name).trim() || u.name;
  if (gender !== undefined) {
    const g = String(gender || '').toLowerCase();
    if (!GENDERS.includes(g)) return res.status(400).json({ error: 'Gender must be female, male or other.' });
    u.gender = g;
  }
  if (role !== undefined || managerId !== undefined || managerIds !== undefined || tlOnlyManagerIds !== undefined || teamLeadIds !== undefined) {
    try { hierarchy.applyReportingUpdate(u, req.body || {}, db, { isCreate: false }); }
    catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  }
  if (joiningDate !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(joiningDate)) return res.status(400).json({ error: 'Invalid joining date.' });
    u.joiningDate = joiningDate;
  }
  if (active !== undefined) {
    if (u.isOwner && !active) return res.status(400).json({ error: 'The owner account cannot be deactivated.' });
    u.active = !!active;
  }
  if (resetPassword) u.passwordHash = bcrypt.hashSync(DEFAULT_PASSWORD, 10);
  save();
  res.json(pub(u, db.users));
});

app.delete('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const db = load();
  const u = findUser(Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'User not found.' });
  if (u.isOwner) return res.status(400).json({ error: 'The owner account cannot be removed.' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own account.' });
  // re-parent this person's reports so the structure stays intact
  hierarchy.cleanupDeletedUser(u, db);
  const drop = (arr, key = 'userId') => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i][key] === u.id) arr.splice(i, 1);
  };
  drop(db.leaves); drop(db.compoffs); drop(db.optionalSelections); drop(db.adjustments); drop(db.notifications);
  db.users.splice(db.users.indexOf(u), 1);
  save();
  res.json({ ok: true });
});

// ---------- admin: policy settings (leave counts per type) ----------
app.get('/api/admin/policy', auth, adminOnly, (req, res) => {
  res.json({ policy: policy.cfg(), defaults: policy.DEFAULT_POLICY });
});

const POLICY_LIMITS = {
  annual: [0, 60], sick: [0, 30], bereavement: [0, 15], paternity: [0, 30], mplPerMonth: [0, 5],
  paternityWindowDays: [1, 180], maternityWeeks: [1, 52], maternityWeeksThird: [1, 52],
  compoffExpiryDays: [7, 365], carryForwardMax: [0, 30], adminThreshold: [1, 60], advanceNoticeDays: [0, 365]
};
// Validate a partial policy object. Throws {status, message} on bad values.
function validatePolicyValues(body) {
  const next = {};
  for (const [key, [lo, hi]] of Object.entries(POLICY_LIMITS)) {
    if (body[key] === undefined || body[key] === null || body[key] === '') continue;
    const n = Number(body[key]);
    if (!Number.isInteger(n) || n < lo || n > hi) {
      const e = new Error(`${key} must be an integer between ${lo} and ${hi}.`);
      e.status = 400; throw e;
    }
    next[key] = n;
  }
  return next;
}

app.put('/api/admin/policy', auth, adminOnly, (req, res) => {
  let next;
  try { next = validatePolicyValues(req.body || {}); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const db = load();
  db.settings.policy = { ...(db.settings.policy || {}), ...next };
  save();
  res.json({ policy: policy.cfg() });
});

// ---------- admin: tab visibility ----------
app.get('/api/admin/tabs', auth, adminOnly, (req, res) => {
  res.json({ tabs: MANAGED_TABS, enabled: getTabVisibility() });
});

app.put('/api/admin/tabs', auth, adminOnly, (req, res) => {
  const incoming = (req.body || {}).enabled;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
    return res.status(400).json({ error: 'Invalid tab settings payload.' });
  const db = load();
  db.settings.tabs = db.settings.tabs || {};
  for (const [key, val] of Object.entries(incoming)) {
    if (!MANAGED_TAB_IDS.has(key)) continue;
    if (typeof val !== 'boolean')
      return res.status(400).json({ error: `Tab setting for "${key}" must be a boolean.` });
    db.settings.tabs[key] = val;
  }
  save();
  res.json({ tabs: MANAGED_TABS, enabled: getTabVisibility() });
});

// ---------- admin: custom leave types ----------
// Built-in types stay code-defined (their rules are policy-specific); admins can
// add generic types with a flat annual entitlement, no carry-forward.
// Validate a leave-type body. Throws {status, message} on bad values.
function validateLeaveTypeBody(body) {
  const err = (message) => { const e = new Error(message); e.status = 400; throw e; };
  const label = String(body.label || '').trim();
  if (!label || label.length > 60) err('Label is required (max 60 characters).');
  const days = Number(body.annualDays);
  if (!Number.isInteger(days) || days < 0 || days > 365) err('Annual entitlement must be an integer between 0 and 365.');
  const color = String(body.color || '#64748b').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) err('Color must be a hex value like #0f766e.');
  return { label, annualDays: days, color, requiresAdmin: !!body.requiresAdmin };
}

app.get('/api/admin/leave-types', auth, adminOnly, (req, res) => {
  const overrides = policy.builtinOverrides();
  res.json({
    builtin: Object.entries(policy.LEAVE_TYPES).map(([key, t]) => ({
      key, ...t,
      label: (overrides[key] && overrides[key].label) || t.label,
      color: (overrides[key] && overrides[key].color) || t.color,
      deleted: !!(overrides[key] && overrides[key].deleted)
    })).filter(t => !t.deleted),
    custom: policy.customLeaveTypes()
  });
});

app.put('/api/admin/builtin-leave-types/:key', auth, adminOnly, (req, res) => {
  const key = req.params.key;
  if (!policy.LEAVE_TYPES[key]) return res.status(404).json({ error: 'Built-in leave type not found.' });
  const { label, color } = req.body || {};
  if (!label || !label.trim()) return res.status(400).json({ error: 'Label is required.' });
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: 'Color must be a hex value like #0f766e.' });
  const db = load();
  db.settings.builtinOverrides = db.settings.builtinOverrides || {};
  db.settings.builtinOverrides[key] = { ...(db.settings.builtinOverrides[key] || {}), label: label.trim(), color: color || policy.LEAVE_TYPES[key].color };
  save();
  res.json({ ok: true });
});

app.delete('/api/admin/builtin-leave-types/:key', auth, adminOnly, (req, res) => {
  const key = req.params.key;
  if (!policy.LEAVE_TYPES[key]) return res.status(404).json({ error: 'Built-in leave type not found.' });
  const db = load();
  db.settings.builtinOverrides = db.settings.builtinOverrides || {};
  db.settings.builtinOverrides[key] = { deleted: true };
  save();
  res.json({ ok: true });
});

app.post('/api/admin/leave-types', auth, adminOnly, (req, res) => {
  let vals;
  try { vals = validateLeaveTypeBody(req.body || {}); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  const types = policy.customLeaveTypes();
  const id = nextId();
  let key = 'custom-' + vals.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!key.replace('custom-', '') || policy.leaveTypeMap()[key]) key = 'custom-' + id;
  const t = { id, key, ...vals, active: true, createdAt: new Date().toISOString() };
  types.push(t);
  save();
  res.json(t);
});

app.put('/api/admin/leave-types/:id', auth, adminOnly, (req, res) => {
  const t = policy.customLeaveTypes().find(x => x.id === Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Leave type not found.' });
  const body = req.body || {};
  let vals;
  try { vals = validateLeaveTypeBody({ ...t, ...body }); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  Object.assign(t, vals);
  if (body.active !== undefined) t.active = !!body.active; // deactivate keeps history; key stays stable
  save();
  res.json(t);
});

app.delete('/api/admin/leave-types/:id', auth, adminOnly, (req, res) => {
  const types = policy.customLeaveTypes();
  const idx = types.findIndex(x => x.id === Number(req.params.id));
  if (idx === -1) return res.status(404).json({ error: 'Leave type not found.' });
  types.splice(idx, 1);
  save();
  res.json({ ok: true });
});

// ---------- admin: per-employee policy overrides ----------
app.get('/api/admin/users/:id/policy', auth, adminOnly, (req, res) => {
  const u = findUser(Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'User not found.' });
  res.json({
    user: pub(u),
    global: policy.cfg(),
    overrides: u.policyOverrides || {},
    effective: policy.cfgFor(u)
  });
});

// Body: { overrides: { annual: 24, ... } } — full replacement; omitted/blank keys revert to the global rule.
app.put('/api/admin/users/:id/policy', auth, adminOnly, (req, res) => {
  const u = findUser(Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'User not found.' });
  let overrides;
  try { overrides = validatePolicyValues((req.body || {}).overrides || {}); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  if (Object.keys(overrides).length) u.policyOverrides = overrides;
  else delete u.policyOverrides;
  notify(u.id, Object.keys(overrides).length
    ? `${req.user.name} set a personal leave policy for you (${Object.entries(overrides).map(([k, v]) => `${k}: ${v}`).join(', ')}). Other values follow the company rule.`
    : `${req.user.name} removed your personal leave policy — the company-wide rule now applies to you.`, '#/ledger');
  save();
  res.json({ overrides: u.policyOverrides || {}, effective: policy.cfgFor(u) });
});

// ---------- admin: balance adjustments & reports ----------
app.post('/api/admin/adjustments', auth, adminOnly, (req, res) => {
  const { userId, year, kind, leaveType, days, note } = req.body || {};
  const u = findUser(Number(userId));
  if (!u) return res.status(400).json({ error: 'User not found.' });
  if (!['carry_forward', 'adjustment'].includes(kind)) return res.status(400).json({ error: 'Kind must be carry_forward or adjustment.' });
  if (!['annual', 'sick'].includes(leaveType)) return res.status(400).json({ error: 'Leave type must be annual or sick.' });
  const n = Number(days);
  if (!Number.isFinite(n) || n === 0) return res.status(400).json({ error: 'Days must be a non-zero number.' });
  if (kind === 'carry_forward') {
    if (leaveType !== 'annual') return res.status(400).json({ error: 'Carry-forward applies to annual leave only.' });
    const db0 = load();
    const existing = db0.adjustments.filter(a => a.userId === u.id && a.year === Number(year) && a.kind === 'carry_forward')
      .reduce((s, a) => s + a.days, 0);
    const cfMax = policy.cfgFor(u).carryForwardMax;
    if (existing + n > cfMax)
      return res.status(400).json({ error: `Carry-forward cannot exceed ${cfMax} days (already ${existing}).` });
  }
  const db = load();
  db.adjustments.push({
    id: nextId(), userId: u.id, year: Number(year), kind, leaveType, days: n,
    note: (note || '').trim(), byUserId: req.user.id, createdAt: new Date().toISOString()
  });
  notify(u.id, `Your ${leaveType} leave balance for ${year} was ${kind === 'carry_forward' ? 'credited with a carry-forward of' : 'adjusted by'} ${n > 0 ? '+' : ''}${n} day(s) by ${req.user.name}.`, '#/ledger');
  save();
  res.json({ ok: true });
});

app.get('/api/admin/report', auth, adminOnly, (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const year = Number(req.query.year) || new Date().getFullYear();
  const rows = db.users.filter(u => u.active).map(u => {
    // Bradford factor S² × D over the year's approved sick leave — flags frequent short absences
    const spells = db.leaves.filter(l => l.userId === u.id && l.type === 'sick' && l.status === 'approved' && policy.yearOf(l.startDate) === year);
    const sickDays = spells.reduce((s, l) => s + l.days, 0);
    const p = pub(u, byId);
    return {
      user: p,
      managerName: p.reportingLabel || null,
      balances: policy.balances(u, year),
      bradford: spells.length * spells.length * sickDays
    };
  });
  const allLeaves = db.leaves.filter(l => policy.yearOf(l.startDate) === year).map(leaveView).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json({ year, rows, leaves: allLeaves });
});

// ---------- admin: CSV exports ----------
function toCsv(rows) {
  const escCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return rows.map(r => r.map(escCell).join(',')).join('\r\n');
}

app.get('/api/admin/export/balances', auth, adminOnly, (req, res) => {
  const db = load();
  const byId = new Map(db.users.map(u => [u.id, u]));
  const year = Number(req.query.year) || new Date().getFullYear();
  const rows = [['Name', 'Email', 'Role', 'Reports to', 'Joining date', 'AL accrued', 'AL carry-forward', 'AL used', 'AL available', 'SL used', 'SL available', 'Comp-off credits', 'LOP days']];
  db.users.filter(u => u.active).forEach(u => {
    const b = policy.balances(u, year);
    const rep = hierarchy.reportingSummary(u, byId);
    rows.push([u.name, u.email, hierarchy.roleLabel(u.role, u.isOwner), rep.reportingLabel || '', u.joiningDate,
    b.annual.accrued, b.annual.carryForward, b.annual.used, b.annual.available,
    b.sick.used, b.sick.available, b.compensatory.available, b.lopTaken]);
  });
  res.type('text/csv').set('Content-Disposition', `attachment; filename="leave-balances-${year}.csv"`).send(toCsv(rows));
});

app.get('/api/admin/export/leaves', auth, adminOnly, (req, res) => {
  const db = load();
  const year = Number(req.query.year) || new Date().getFullYear();
  const rows = [['Employee', 'Email', 'Leave type', 'Start', 'End', 'Days', 'Status', 'Applied on', 'Decided by', 'Decision note', 'Reason']];
  db.leaves.filter(l => policy.yearOf(l.startDate) === year).forEach(l => {
    const u = findUser(l.userId) || {};
    rows.push([u.name, u.email, policy.typeLabel(l.type), l.startDate, l.endDate, l.days, l.status,
    (l.createdAt || '').slice(0, 10), l.decidedBy ? (findUser(l.decidedBy) || {}).name : '', l.decisionNote || '', l.reason || '']);
  });
  res.type('text/csv').set('Content-Disposition', `attachment; filename="leave-requests-${year}.csv"`).send(toCsv(rows));
});

// ---------- admin: year-end carry-forward processing ----------
app.post('/api/admin/yearend', auth, adminOnly, (req, res) => {
  const fromYear = Number(req.body.fromYear);
  if (!Number.isInteger(fromYear) || fromYear < 2000) return res.status(400).json({ error: 'Valid fromYear required.' });
  const db = load();
  const tag = `Year-end carry-forward from ${fromYear}`;
  const results = [];
  db.users.filter(u => u.active).forEach(u => {
    if (db.adjustments.find(a => a.userId === u.id && a.year === fromYear + 1 && a.kind === 'carry_forward' && a.note === tag))
      return; // already processed — idempotent
    // remaining AL at 31 Dec (own-year carry-forward has lapsed by then)
    const b = policy.balances(u, fromYear, `${fromYear}-12-31`);
    const remaining = b.annual.accrued + b.annual.adjustments - b.annual.used;
    const existingCf = db.adjustments.filter(a => a.userId === u.id && a.year === fromYear + 1 && a.kind === 'carry_forward')
      .reduce((s, a) => s + a.days, 0);
    const carry = Math.min(policy.cfgFor(u).carryForwardMax - existingCf, Math.max(0, remaining));
    if (carry <= 0) return;
    db.adjustments.push({
      id: nextId(), userId: u.id, year: fromYear + 1, kind: 'carry_forward', leaveType: 'annual',
      days: carry, note: tag, byUserId: req.user.id, createdAt: new Date().toISOString()
    });
    notify(u.id, `${carry} unused Annual Leave day(s) from ${fromYear} were carried forward to ${fromYear + 1}. They lapse on 30 June ${fromYear + 1}.`, '#/ledger');
    results.push({ user: u.name, carried: carry });
  });
  save();
  res.json({ processed: results.length, results });
});

// ---------- fallback ----------
app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Run advance AL settlement check periodically (every 6 hours) so notifications fire
// even if nobody hits /api/me right when a new quarter begins.
setInterval(() => {
  try { processAdvanceSettlements(); } catch (e) { console.error('Advance settlement check failed:', e.message); }
}, 6 * 60 * 60 * 1000).unref();

if (require.main === module) {
  (async () => {
    await init();
    seed(); // no-op if data already exists
    processAdvanceSettlements();
    app.listen(PORT, () => console.log(`LeaveMS running at http://localhost:${PORT}`));
  })().catch((err) => { console.error(err); process.exit(1); });
}

module.exports = app;
