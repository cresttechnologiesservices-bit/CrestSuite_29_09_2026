/* CREST Leave Management System — SPA frontend */
(() => {
  const $app = document.getElementById('app');
  let token = localStorage.getItem('lms_token');
  let me = null;            // { user, manager, balances, leaveTypes }
  let approvalCount = 0;
  let unreadCount = 0;

  // ---------- utilities ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ROLE_LABELS = { owner: 'Owner', admin: 'Admin', manager: 'Manager', team_lead: 'Team Lead', employee: 'Employee' };
  const roleLabel = (r, isOwner = false) => isOwner ? 'Owner' : (ROLE_LABELS[r] || r || '');
  const fmt = (d) => d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  const fmtDT = (iso) => iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
  const today = () => new Date().toISOString().slice(0, 10);
  const curYear = () => new Date().getFullYear();

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    document.getElementById('toast-container').appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  // Styled in-app dialogs replacing the browser confirm()/prompt() popups.
  // uiConfirm(message) -> Promise<boolean>; uiPrompt(message) -> Promise<string|null>.
  function uiDialog({ message, withInput = false, confirmLabel = 'Confirm', danger = false }) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;z-index:1000;padding:16px';
      wrap.innerHTML = `
        <div style="background:#fff;border-radius:10px;box-shadow:0 20px 50px rgba(0,0,0,.3);max-width:420px;width:100%;padding:22px">
          <div style="white-space:pre-line;color:#334155;font-size:14px;line-height:1.5">${esc(message)}</div>
          ${withInput ? '<input id="uidlg-input" class="input" style="width:100%;margin-top:12px;padding:8px 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:14px">' : ''}
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px">
            <button id="uidlg-cancel" class="btn btn-sm">Cancel</button>
            <button id="uidlg-ok" class="btn btn-sm ${danger ? 'btn-red' : 'btn-green'}">${esc(confirmLabel)}</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      const input = wrap.querySelector('#uidlg-input');
      const done = (value) => { wrap.remove(); document.removeEventListener('keydown', onKey); resolve(value); };
      const cancelValue = withInput ? null : false;
      const okValue = () => (withInput ? (input.value || '') : true);
      const onKey = (e) => {
        if (e.key === 'Escape') done(cancelValue);
        if (e.key === 'Enter' && withInput) done(okValue());
      };
      document.addEventListener('keydown', onKey);
      wrap.onclick = (e) => { if (e.target === wrap) done(cancelValue); };
      wrap.querySelector('#uidlg-cancel').onclick = () => done(cancelValue);
      wrap.querySelector('#uidlg-ok').onclick = () => done(okValue());
      if (input) input.focus();
    });
  }
  const uiConfirm = (message, opts = {}) => uiDialog({ message, ...opts });
  const uiPrompt = (message, opts = {}) => uiDialog({ message, withInput: true, confirmLabel: 'OK', ...opts });

  async function api(path, opts = {}) {
    const res = await fetch('/leavems/api' + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token) { logout(); throw new Error('Session expired. Please log in again.'); }
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }

  function logout() {
    token = null; me = null;
    localStorage.removeItem('lms_token');
    // Return to the CrestSuite portal launcher (consistent across all apps)
    location.href = '/';
  }

  // ---------- routing ----------
  window.addEventListener('hashchange', render);

  // Leave types come from the API (/me → leaveTypes): built-ins plus any
  // admin-defined custom types, each with { label, color, custom, active }.
  const activeLeaveTypes = () =>
    Object.entries(me?.leaveTypes || {}).filter(([, t]) => t.active !== false);

  const MANAGED_TAB_IDS = ['dashboard', 'apply', 'my-leaves', 'compoff', 'holidays', 'calendar', 'ledger', 'notifications', 'approvals', 'team'];
  const isAdminOrOwner = () => !!me && (me.user.role === 'admin' || me.user.isOwner);
  const isTabEnabled = (id) => isAdminOrOwner() || (me?.tabs?.[id] !== false);
  const isTabOffForOthers = (id) => isAdminOrOwner() && me?.tabs?.[id] === false;

  async function render() {
    if (!token) { renderLogin(); return; }
    try { me = await api('/me'); }
    catch (e) { if (token) { toast(e.message, 'error'); } return; }
    let route = (location.hash || '#/dashboard').slice(2) || 'dashboard';
    const isApprover = ['team_lead', 'manager', 'admin'].includes(me.user.role);
    const isAdmin = isAdminOrOwner();

    // If landing on default dashboard and it is disabled for this user, jump to the first enabled tab
    if (route === 'dashboard' && !isTabEnabled('dashboard')) {
      const firstOpen = MANAGED_TAB_IDS.find(id =>
        id !== 'notifications' &&
        (id !== 'approvals' && id !== 'team' || isApprover) &&
        isTabEnabled(id)
      );
      if (firstOpen) route = firstOpen;
    }

    try {
      const [a, n] = await Promise.all([
        (isApprover && isTabEnabled('approvals')) ? api('/approvals') : Promise.resolve({ leaves: [], compoffs: [] }),
        isTabEnabled('notifications') ? api('/notifications') : Promise.resolve({ unread: 0 })
      ]);
      approvalCount = a.leaves.length + a.compoffs.length + (a.optionalCancels?.length || 0);
      unreadCount = n.unread;
    } catch { approvalCount = 0; unreadCount = 0; }

    const employeeNav = [
      { id: 'dashboard', label: '🏠 Dashboard' },
      { id: 'apply', label: '📝 Apply Leave' },
      { id: 'my-leaves', label: '📋 My Requests' },
      { id: 'compoff', label: '⏱️ Comp-Off' },
      { id: 'holidays', label: '📅 Holiday Calendar' },
      { id: 'calendar', label: '🗓️ Team Calendar' },
      { id: 'ledger', label: '📒 My Ledger' },
    ].filter(n => isTabEnabled(n.id));

    const mgmtNav = isApprover ? [
      { id: 'approvals', label: '✅ Approvals', badge: approvalCount },
      { id: 'team', label: '👥 My Team' }
    ].filter(n => isTabEnabled(n.id)) : [];

    const nav = [
      ...employeeNav,
      ...(mgmtNav.length ? [{ section: me.user.role === 'admin' ? 'Management' : me.user.role === 'manager' ? 'Manager' : 'Team Lead' }, ...mgmtNav] : []),
      ...(isAdmin ? [{ section: 'Administration' },
      { id: 'admin-users', label: '🧑‍💼 Employee Policies' },
      { id: 'admin-holidays', label: '🗓️ Manage Holidays' },
      { id: 'admin-policy', label: '⚙️ Policy Settings' },
      { id: 'admin-reports', label: '📊 Reports' }] : [])
    ];

    $app.innerHTML = `
      <div class="layout">
        <aside class="sidebar">
          <div class="brand">CREST<span>Leave Management</span></div>
          <nav class="nav">
            ${nav.map(n => n.section
      ? `<div class="nav-section">${esc(n.section)}</div>`
      : `<a href="#/${n.id}" class="${route === n.id ? 'active' : ''}${isTabOffForOthers(n.id) ? ' tab-off' : ''}">${n.label}
                  ${n.badge ? `<span class="badge">${n.badge}</span>` : ''}
                  ${isTabOffForOthers(n.id) ? `<span class="tab-off-tag" title="Hidden from non-admin roles">off</span>` : ''}</a>`).join('')}
          </nav>
          <div class="sidebar-user">
            <div class="u-name">${esc(me.user.name)}</div>
            <div class="u-role">${esc(roleLabel(me.user.role))}${me.user.isOwner ? ' · owner' : ''}</div>
            <button id="btn-password">Change password</button>
            <button id="btn-logout">Sign out</button>
          </div>
        </aside>
        <main class="main" id="view"></main>
      </div>`;
    document.getElementById('btn-logout').onclick = logout;
    document.getElementById('btn-password').onclick = () => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal"><h3>Change password</h3>
        <div class="form-grid">
          <div class="field full"><label>Current password</label><input type="password" id="pw-cur"></div>
          <div class="field full"><label>New password (min 8 characters)</label><input type="password" id="pw-new"></div>
          <div class="field full"><label>Confirm new password</label><input type="password" id="pw-conf"></div>
        </div>
        <div class="mt flex">
          <button class="btn btn-primary" id="pw-save">Update password</button>
          <button class="btn btn-ghost" id="pw-cancel">Cancel</button>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#pw-cancel').onclick = () => wrap.remove();
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      wrap.querySelector('#pw-save').onclick = async () => {
        const cur = wrap.querySelector('#pw-cur').value;
        const nw = wrap.querySelector('#pw-new').value;
        if (nw !== wrap.querySelector('#pw-conf').value) { toast('New password does not match.', 'error'); return; }
        // Caught here for immediate feedback; the server enforces it regardless.
        if (nw && nw === cur) { toast('New password cannot be the same as the current password.', 'error'); return; }
        try {
          await api('/auth/change-password', {
            method: 'POST', body: {
              currentPassword: cur, newPassword: nw
            }
          });
          toast('Password updated.', 'success'); wrap.remove();
        } catch (e) { toast(e.message, 'error'); }
      };
    };

    const view = document.getElementById('view');
    const pages = {
      'dashboard': pageDashboard, 'apply': pageApply, 'my-leaves': pageMyLeaves, 'compoff': pageCompoff,
      'holidays': pageHolidays, 'approvals': pageApprovals, 'team': pageTeam,
      'notifications': pageNotifications, 'calendar': pageCalendar, 'ledger': pageLedger,
      'admin-users': pageAdminUsers, 'admin-holidays': pageAdminHolidays, 'admin-reports': pageAdminReports,
      'admin-policy': pageAdminPolicy
    };
    const fn = pages[route] || pageDashboard;
    if (MANAGED_TAB_IDS.includes(route) && !isTabEnabled(route)) {
      const firstOpen = employeeNav[0] || mgmtNav[0];
      view.innerHTML = `
        <div class="card" style="max-width:560px">
          <h3>Tab unavailable</h3>
          <div class="muted" style="margin-bottom:14px">This section is currently disabled by your administrator.</div>
          ${firstOpen ? `<a class="btn btn-primary btn-sm" href="#/${firstOpen.id}">Go to ${esc(firstOpen.label.replace(/^[^\s]+\s+/, ''))}</a>` : ''}
        </div>`;
      return;
    }
    try { await fn(view); } catch (e) { view.innerHTML = `<div class="alert error">${esc(e.message)}</div>`; }
  }

  // ---------- login ----------
  function renderLogin() {
    $app.innerHTML = `
      <div class="login-wrap">
        <div class="login-card">
          <h1>🌴 CREST Leave Management</h1>
          <div class="sub">Sign in with your company account</div>
          <form id="login-form">
            <div class="field" style="margin-bottom:12px">
              <label>Email</label>
              <input type="email" id="login-email" placeholder="you@crestaerospace.com" required autofocus>
            </div>
            <div class="field" style="margin-bottom:18px">
              <label>Password</label>
              <input type="password" id="login-password" required>
            </div>
            <div id="login-error"></div>
            <button class="btn btn-primary" style="width:100%" type="submit">Sign in</button>
          </form>
          <div class="login-hint">
            <b>Test accounts</b> (password <code>Welcome@123</code>):<br>
            Owner: <code>hirkant@gmail.com</code><br>
            Admin: <code>raj@crest-technologies.com</code><br>
            Manager: <code>vishal.bhandary@crestaerospace.com</code><br>
            Employee: <code>amit.sharma@crestaerospace.com</code><br>
            You can change your password from the sidebar after signing in; if you forgot it, an admin can reset it.
          </div>
        </div>
      </div>`;
    document.getElementById('login-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const data = await api('/auth/login', {
          method: 'POST', body: {
            email: document.getElementById('login-email').value,
            password: document.getElementById('login-password').value
          }
        });
        token = data.token; localStorage.setItem('lms_token', token);
        me = null; location.hash = '#/dashboard'; render();
      } catch (err) {
        document.getElementById('login-error').innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
      }
    };
  }

  // ---------- dashboard ----------
  async function pageDashboard(view) {
    me = await api('/me');
    const b = me.balances;
    const now = new Date();
    const weekEnd = new Date(now.getTime() + 6 * 86400000).toISOString().slice(0, 10);
    const calReqs = [api(`/calendar?year=${now.getFullYear()}&month=${now.getMonth() + 1}`)];
    if (weekEnd.slice(0, 7) !== today().slice(0, 7))
      calReqs.push(api(`/calendar?year=${weekEnd.slice(0, 4)}&month=${Number(weekEnd.slice(5, 7))}`));
    const [hol, leaves, ...cals] = await Promise.all([api('/holidays?year=' + curYear()), api('/leaves'), ...calReqs]);
    const outMap = new Map();
    cals.flatMap(c => c.leaves).forEach(l => {
      if (l.startDate <= weekEnd && l.endDate >= today()) outMap.set(l.userId + l.startDate, l);
    });
    const outThisWeek = [...outMap.values()].sort((a, b) => a.startDate.localeCompare(b.startDate));
    const upcoming = hol.holidays.filter(h => h.date >= today() &&
      (h.type === 'mandatory' || hol.mySelections.includes(h.id))).slice(0, 5);
    const recent = leaves.slice(0, 5);
    const cfNote = b.annual.carryForward > 0
      ? (b.annual.carryForwardActive ? `incl. ${b.annual.carryForward} carried forward (use by 30 Jun)` : `${b.annual.carryForward} carry-forward lapsed 30 Jun`) : '';

    const reportingParts = [];
    if (me.teamLeads?.length) reportingParts.push('Team Lead: ' + me.teamLeads.map(x => esc(x.name)).join(', '));
    if (me.managers?.length) reportingParts.push((me.teamLeads?.length ? 'Manager: ' : 'Reports to ') + me.managers.map(x => esc(x.name)).join(', '));
    const reportingLine = reportingParts.length ? reportingParts.join(' · ') : 'Top of reporting line';

    view.innerHTML = `
      <div class="page-head">
        <div><h2>Welcome, ${esc(me.user.name.split(' ')[0])} 👋</h2>
        <div class="sub">Leave year ${b.year} · ${reportingLine}</div></div>
        <div class="page-head-actions">
          ${isTabEnabled('notifications') ? `<a class="btn btn-notif" href="#/notifications" title="Notifications" aria-label="Notifications">🔔${unreadCount ? `<span class="badge">${unreadCount}</span>` : ''}</a>` : ''}
          ${isTabEnabled('apply') ? `<a class="btn btn-primary" href="#/apply">+ Apply for Leave</a>` : ''}
        </div>
      </div>
      <div class="grid cols-4">
        <div class="stat accent"><div class="label">Annual Leave</div>
          <div class="value">${b.annual.available}</div>
          <div class="detail">available of ${b.annual.accrued + (b.annual.carryForwardActive ? b.annual.carryForward : 0) + b.annual.adjustments} accrued · ${b.annual.used} used${b.annual.pending ? ` · ${b.annual.pending} pending` : ''}${b.annual.advanceUsed ? `<br><span style="color:var(--amber);font-weight:600">${b.annual.advanceUsed} advance day(s) — deducted next quarter</span>` : ''}${cfNote ? '<br>' + cfNote : ''}</div></div>
        <div class="stat"><div class="label">Sick Leave</div>
          <div class="value">${b.sick.available}</div>
          <div class="detail">of ${b.sick.entitlement} days · ${b.sick.used} used</div></div>
        <div class="stat"><div class="label">Comp-Off Credits</div>
          <div class="value">${b.compensatory.available}</div>
          <div class="detail">${b.compensatory.credits.length ? 'earliest expires ' + fmt(b.compensatory.credits.map(c => c.expiresAt).sort()[0]) : 'work a non-working day to earn'}</div></div>
        ${b.mpl ? `
        <div class="stat"><div class="label">Menstrual Leave</div>
          <div class="value">${b.mpl.available}</div>
          <div class="detail">of ${b.mpl.perMonth} day(s) this month · ${b.mpl.used} used${b.mpl.pending ? ` · ${b.mpl.pending} pending` : ''}<br>resets on the 1st</div></div>` : ''}
        <div class="stat"><div class="label">Optional Holidays</div>
          <div class="value">${hol.mySelections.length}/${hol.optionalCount}</div>
          <div class="detail">chosen for ${hol.year}${isTabEnabled('holidays') ? ' · <a href="#/holidays">select</a>' : ''}</div></div>
      </div>
      <div class="card" style="margin-top:18px"><h3>Who's out this week</h3>
        ${outThisWeek.length ? `<div class="flex">${outThisWeek.map(l => `
          <div class="out-chip"><b>${esc(l.userName)}${l.userId === me.user.id ? ' (you)' : ''}</b>
            <span class="muted small">${esc(l.typeLabel)} · ${fmt(l.startDate)}${l.startDate !== l.endDate ? ' – ' + fmt(l.endDate) : ''}</span></div>`).join('')}</div>`
        : '<div class="muted small">Nobody on your team is on approved leave in the next 7 days.</div>'}
        ${isTabEnabled('calendar') ? '<div class="muted small mt"><a href="#/calendar">Open the team calendar →</a></div>' : ''}
      </div>
      <div class="grid" style="grid-template-columns: 1fr 1fr;">
        <div class="card mb0"><h3>Upcoming holidays</h3>
          ${upcoming.length ? `<table>${upcoming.map(h => `<tr>
            <td><b>${fmt(h.date)}</b></td><td>${esc(h.name)}</td>
            <td><span class="pill ${h.type}">${h.type === 'optional' ? 'optional ✓' : 'mandatory'}</span></td></tr>`).join('')}</table>`
        : '<div class="empty">No upcoming holidays this year.</div>'}
        </div>
        <div class="card mb0"><h3>Recent requests</h3>
          ${recent.length ? `<table>${recent.map(l => `<tr>
            <td>${esc(l.typeLabel)}</td>
            <td class="small">${fmt(l.startDate)}${l.startDate !== l.endDate ? ' – ' + fmt(l.endDate) : ''}</td>
            <td><span class="pill ${l.status}">${l.status}</span></td></tr>`).join('')}</table>`
        : '<div class="empty">No leave requests yet.</div>'}
        </div>
      </div>`;
  }

  // ---------- apply leave ----------
  let holidayCache = {};
  async function getHolidays(year) {
    if (!holidayCache[year]) holidayCache[year] = await api('/holidays?year=' + year);
    return holidayCache[year];
  }
  async function calcDays(type, start, end) {
    if (!start || !end || end < start) return null;
    if (type === 'maternity')
      return Math.round((new Date(end) - new Date(start)) / 86400000) + 1;
    const years = new Set([+start.slice(0, 4), +end.slice(0, 4)]);
    const skip = new Set();
    for (const y of years) {
      const h = await getHolidays(y);
      h.holidays.forEach(x => { if (x.type === 'mandatory' || h.mySelections.includes(x.id)) skip.add(x.date); });
    }
    let n = 0;
    for (let d = new Date(start + 'T00:00:00Z'); ; d.setUTCDate(d.getUTCDate() + 1)) {
      const s = d.toISOString().slice(0, 10);
      if (s > end) break;
      const dow = d.getUTCDay();
      if (dow !== 0 && dow !== 6 && !skip.has(s)) n++;
    }
    return n;
  }

  async function pageApply(view) {
    const b = me.balances;
    const isAdmin = me.user.role === 'admin';
    const allUsers = isAdmin ? (await api('/admin/users')).filter(u => u.active) : [];
    const approverParts = [];
    if (me.teamLeads?.length) approverParts.push(me.teamLeads.map(x => esc(x.name)).join(', ') + ' (Team Lead)');
    if (me.managers?.length) approverParts.push(me.managers.map(x => esc(x.name)).join(', ') + ' (Manager)');
    const approverLabel = approverParts.length ? approverParts.join(' · ') : 'Director/CEO';
    const leaveTypeEntries = activeLeaveTypes();
    const balanceRows = [];
    if (me.leaveTypes?.annual) {
      balanceRows.push({ key: 'annual', label: me.leaveTypes.annual.label, color: me.leaveTypes.annual.color, value: b.annual.available, unit: 'days', meta: `${b.annual.accrued} accrued${b.annual.pending ? ` · ${b.annual.pending} pending` : ''}` });
    }
    if (me.leaveTypes?.sick) {
      balanceRows.push({ key: 'sick', label: me.leaveTypes.sick.label, color: me.leaveTypes.sick.color, value: b.sick.available, unit: 'days', meta: `of ${b.sick.entitlement}/yr${b.sick.pending ? ` · ${b.sick.pending} pending` : ''}` });
    }
    if (me.leaveTypes?.compensatory) {
      balanceRows.push({ key: 'compensatory', label: me.leaveTypes.compensatory.label, color: me.leaveTypes.compensatory.color, value: b.compensatory.available, unit: b.compensatory.available === 1 ? 'credit' : 'credits', meta: 'valid 6 weeks from work day' });
    }
    if (me.leaveTypes?.mpl && b.mpl) {
      balanceRows.push({ key: 'mpl', label: me.leaveTypes.mpl.label, color: me.leaveTypes.mpl.color, value: b.mpl.available, unit: 'days', meta: `${b.mpl.perMonth}/month · ${b.mpl.month}` });
    }
    if (me.leaveTypes?.bereavement && b.bereavement) {
      balanceRows.push({ key: 'bereavement', label: me.leaveTypes.bereavement.label, color: me.leaveTypes.bereavement.color, value: b.bereavement.maxPerOccasion, unit: 'max', meta: 'days per occasion' });
    }
    if (me.leaveTypes?.paternity && b.paternity) {
      balanceRows.push({ key: 'paternity', label: me.leaveTypes.paternity.label, color: me.leaveTypes.paternity.color, value: Math.max(0, b.paternity.max - b.paternity.used), unit: 'days', meta: `of ${b.paternity.max} paid` });
    }
    Object.entries(b.custom || {}).forEach(([k, cb]) => {
      const def = me.leaveTypes?.[k];
      balanceRows.push({ key: k, label: cb.label, color: def?.color || '#64748b', value: cb.available, unit: 'days', meta: `of ${cb.entitlement}/yr${cb.pending ? ` · ${cb.pending} pending` : ''}` });
    });

    view.innerHTML = `
      <div class="page-head"><div><h2>Apply for Leave</h2>
        <div class="sub">Approver: <b>${approverLabel}</b> · requests over 10 days route to the Director/CEO</div></div></div>
      <div class="apply-layout">
        <div class="card apply-card mb0">
          <form id="apply-form">
            <div class="apply-form-grid">
              ${isAdmin ? `<div class="field full"><label for="f-user">Apply for</label>
                <select id="f-user">
                  <option value="">Myself (${esc(me.user.name)})</option>
                  ${allUsers.filter(u => u.id !== me.user.id).map(u => `<option value="${u.id}">${esc(u.name)} — ${esc(u.email)}</option>`).join('')}
                </select>
                <div class="policy-hint">As an admin you can submit a leave request on any employee's behalf; they will be notified.</div></div>` : ''}
              <div class="field"><label for="f-type">Leave type</label>
                <select id="f-type">${leaveTypeEntries.map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join('')}</select></div>
              <div class="field"><label>Duration</label>
                <div class="apply-days-box" id="f-days">Select dates to see day count</div></div>
              <div class="field"><label for="f-start">Start date</label><input type="date" id="f-start"></div>
              <div class="field"><label for="f-end">End date</label><input type="date" id="f-end"></div>
              <div class="field full apply-field-empty" id="f-extra"></div>
              <div class="field full"><label for="f-reason">Reason</label>
                <textarea id="f-reason" rows="3" placeholder="Brief reason for the leave"></textarea></div>
              <div class="field full">
                <label for="f-file">Supporting document <span class="muted">(optional)</span></label>
                <div class="apply-file-wrap">
                  <label class="apply-file-drop" for="f-file">
                    <input type="file" id="f-file" accept=".pdf,.jpg,.jpeg,.png,.doc,.docx">
                    <div class="apply-file-info">
                      <div class="apply-file-name" id="f-file-name">Click to attach a file</div>
                      <div class="apply-file-sub" id="f-file-sub">PDF, JPG, PNG, DOC, or DOCX · max 2 MB</div>
                    </div>
                    <div class="apply-file-actions">
                      <span class="btn btn-ghost btn-sm">Browse</span>
                      <button type="button" class="btn btn-red btn-sm" id="f-file-clear" style="display:none">Remove</button>
                    </div>
                  </label>
                </div>
              </div>
            </div>
            <div class="mt" id="f-hint"></div>
            <div class="apply-submit-bar">
              <span class="muted small">Requests are submitted for approval immediately.</span>
              <button class="btn btn-primary" type="submit">Submit request</button>
            </div>
          </form>
        </div>
        <aside class="card balance-side mb0">
          <h3>Your Leave Balances</h3>
          <div class="muted small">${b.year} balance overview</div>
          <div class="bal-list" id="bal-list">
            ${balanceRows.length ? balanceRows.map(r => `
              <div class="bal-item" data-bal-key="${esc(r.key)}">
                <div class="bal-item-left">
                  <span class="legend-swatch" style="background:${esc(r.color || '#64748b')};flex-shrink:0"></span>
                  <div style="min-width:0">
                    <div class="bal-item-name" title="${esc(r.label)}">${esc(r.label)}</div>
                    <div class="bal-item-meta">${esc(r.meta)}</div>
                  </div>
                </div>
                <div class="bal-item-val">${r.value}<span>${esc(r.unit)}</span></div>
              </div>`).join('') : '<div class="muted small">No active leave types configured.</div>'}
          </div>
          ${isAdmin ? `<div class="bal-side-note" id="f-behalf-note" style="display:none">Showing <b>your</b> balances. Balance validation runs against the selected employee on submit.</div>` : ''}
        </aside>
      </div>`;

    const $type = document.getElementById('f-type'), $start = document.getElementById('f-start'),
      $end = document.getElementById('f-end'), $extra = document.getElementById('f-extra'),
      $days = document.getElementById('f-days'), $hint = document.getElementById('f-hint'),
      $file = document.getElementById('f-file'), $fileName = document.getElementById('f-file-name'),
      $fileSub = document.getElementById('f-file-sub'), $fileClear = document.getElementById('f-file-clear'),
      $behalf = document.getElementById('f-user'), $behalfNote = document.getElementById('f-behalf-note');

    function syncSelectedBalance() {
      const t = $type.value;
      view.querySelectorAll('[data-bal-key]').forEach(el => {
        el.classList.toggle('active', el.dataset.balKey === t);
      });
    }

    function syncFileLabel() {
      const file = $file.files[0];
      if (!file) {
        $fileName.textContent = 'Click to attach a file';
        $fileSub.textContent = 'PDF, JPG, PNG, DOC, or DOCX · max 2 MB';
        $fileClear.style.display = 'none';
      } else {
        const kb = file.size >= 1024 * 1024
          ? `${(file.size / (1024 * 1024)).toFixed(2)} MB`
          : `${Math.max(1, Math.round(file.size / 1024))} KB`;
        $fileName.textContent = file.name;
        $fileSub.textContent = file.size > 2 * 1024 * 1024 ? `${kb} — exceeds 2 MB limit` : `${kb} · ready to upload`;
        $fileClear.style.display = 'inline-block';
      }
    }

    $file.onchange = syncFileLabel;
    $fileClear.onclick = (e) => { e.preventDefault(); e.stopPropagation(); $file.value = ''; syncFileLabel(); };
    if ($behalf && $behalfNote) {
      $behalf.onchange = () => { $behalfNote.style.display = $behalf.value ? 'block' : 'none'; };
    }

    function renderExtra() {
      const t = $type.value;
      const blocks = {
        sick: `<label class="apply-check-card"><input type="checkbox" id="f-cert">
          <span>I will provide a medical certificate from a registered practitioner (required for 2+ continuous working days).</span></label>`,
        bereavement: `<div class="field"><label for="f-relation">Immediate family member</label>
          <select id="f-relation"><option value="">— select —</option>
          ${['parent', 'parent-in-law', 'spouse', 'child', 'brother', 'sister'].map(r => `<option>${r}</option>`).join('')}</select></div>
          <div class="apply-note mt-2" style="margin-top:10px">Bereavement leave is paid, max 5 workdays, and not deducted from other leave balances.</div>`,
        paternity: `<div class="field"><label for="f-event">Child's date of birth / legal adoption date</label><input type="date" id="f-event"></div>
          <div class="apply-note" style="margin-top:10px">Up to 5 paid days, taken within 4 weeks of birth or legal adoption.</div>`,
        maternity: `<label class="apply-check-card"><input type="checkbox" id="f-third">
          <span>This is my third child or beyond (entitlement 12 weeks instead of 26).</span></label>
          <div class="apply-note" style="margin-top:10px">Counted in calendar days. Inform your manager at least 60 days in advance. AL may be prefixed or suffixed via a separate request.</div>`,
        mpl: `<div class="apply-note">${me.balances?.mpl
          ? `${me.balances.mpl.perMonth} day per calendar month — <b>${me.balances.mpl.available}</b> available for ${me.balances.mpl.month}.`
          : 'One day per calendar month.'} The entitlement resets on the 1st and is never carried over, so a request cannot span two months.</div>`,
        compensatory: `<div class="apply-note">Uses your approved comp-off credits; each credit is valid 6 weeks from the day worked. Cannot be clubbed with other leave.${isTabEnabled('compoff') ? ' <a href="#/compoff">Manage credits →</a>' : ''}</div>`,
        lop: `<div class="apply-note">Loss of Pay is only granted after all leave is exhausted, in exceptional cases, and needs Director/CEO sanction.</div>`,
        annual: `<div class="apply-note">Whole days only (no half days). Days taken beyond your current quarter's accrued balance are deducted automatically from the next quarter's credit (up to your remaining annual entitlement). Policy asks for 90 days' notice for planned leave. Max 5 unused days carry forward, lapsing 30 June.</div>`
      };
      const def = me.leaveTypes?.[t];
      $extra.innerHTML = blocks[t] || (def?.custom
        ? `<div class="apply-note">${esc(def.label)}: flat entitlement of ${def.annualDays} working day(s) per year, no carry-forward.${def.requiresAdmin ? ' Requires Director/CEO approval.' : ''}</div>` : '');
    }

    async function updateDays() {
      const n = await calcDays($type.value, $start.value, $end.value);
      if (n === null) {
        $days.textContent = 'Select dates to see day count';
        $days.classList.remove('has-days');
        $hint.innerHTML = '';
        return;
      }
      const unit = $type.value === 'maternity' ? 'calendar day(s)' : 'working day(s)';
      $days.textContent = `${n} ${unit}`;
      $days.classList.add('has-days');
      const hints = [];
      if ($type.value === 'annual' && $start.value && Number($start.value.slice(0, 4)) === b.year) {
        const curRem = Math.max(0, b.annual.available - b.annual.pending);
        const startQ = Math.floor((Number($start.value.slice(5, 7)) - 1) / 3) + 1;
        const curQ = Math.floor(new Date().getMonth() / 3) + 1;
        // Only show live advance preview for the current quarter (future quarters accrue more before startDate)
        if (startQ === curQ && n > curRem) {
          const adv = n - curRem;
          const nextQ = curQ < 4 ? `Q${curQ + 1} ${b.year}` : 'upcoming accrual';
          hints.push(`<div class="alert warn mb0">${adv} day(s) exceed your current Q${curQ} accrued AL (${curRem} available) and will be deducted from your ${nextQ} AL credit. Your Team Lead, Manager, and Admin will be notified.</div>`);
        }
      }
      if (n > 10 && $type.value !== 'maternity')
        hints.push(`<div class="alert warn mb0">Over 10 days — this request will be routed to the Director/CEO for approval.</div>`);
      $hint.innerHTML = hints.join('');
    }

    $type.onchange = () => { renderExtra(); syncSelectedBalance(); updateDays(); };
    $start.onchange = () => { if (!$end.value || $end.value < $start.value) $end.value = $start.value; updateDays(); };
    $end.onchange = updateDays;
    renderExtra();
    syncSelectedBalance();

    document.getElementById('apply-form').onsubmit = async (e) => {
      e.preventDefault();
      const t = $type.value;
      const meta = {};
      if (t === 'sick') meta.certificate = !!document.getElementById('f-cert')?.checked;
      if (t === 'bereavement') meta.relation = document.getElementById('f-relation')?.value;
      if (t === 'paternity') meta.eventDate = document.getElementById('f-event')?.value;
      if (t === 'maternity') meta.thirdChildOnwards = !!document.getElementById('f-third')?.checked;
      const file = document.getElementById('f-file').files[0];
      if (file) {
        if (file.size > 2 * 1024 * 1024) { toast('Attachment must be under 2 MB.', 'error'); return; }
        meta.attachment = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve({ name: file.name, dataUrl: r.result });
          r.onerror = reject;
          r.readAsDataURL(file);
        });
      }
      const behalfSel = document.getElementById('f-user');
      const behalfId = behalfSel && behalfSel.value ? Number(behalfSel.value) : undefined;
      try {
        const res = await api('/leaves', {
          method: 'POST', body: {
            type: t, startDate: $start.value, endDate: $end.value, userId: behalfId,
            reason: document.getElementById('f-reason').value, meta
          }
        });
        toast(behalfId ? 'Leave request submitted on the employee\'s behalf.' : 'Leave request submitted for approval.', 'success');
        (res.warnings || []).forEach(w => toast(w));
        me = null; location.hash = '#/my-leaves'; render();
      } catch (err) { toast(err.message, 'error'); }
    };
  }

  const attachLink = (l) => l.meta?.attachment
    ? `<a href="${l.meta.attachment.dataUrl}" download="${esc(l.meta.attachment.name)}">📎 ${esc(l.meta.attachment.name)}</a>` : '';

  // ---------- my leaves ----------
  async function pageMyLeaves(view) {
    const leaves = await api('/leaves');
    view.innerHTML = `
      <div class="page-head"><div><h2>My Leave Requests</h2></div>
        ${isTabEnabled('apply') ? '<a class="btn btn-primary" href="#/apply">+ Apply for Leave</a>' : ''}</div>
      <div class="card table-wrap">
        ${leaves.length ? `<table>
          <tr><th>Type</th><th>Dates</th><th>Days</th><th>Status</th><th>Decided by</th><th>Note</th><th></th></tr>
          ${leaves.map(l => `<tr>
            <td><b>${esc(l.typeLabel)}</b>${l.advanceDays > 0 ? `<div class="mt-2"><span class="pill pending">${l.advanceDays} advance day(s)</span></div>` : ''}${l.requiresAdmin ? '<div class="small muted">Director/CEO approval</div>' : ''}
              ${l.appliedByName ? `<div class="small muted">applied by ${esc(l.appliedByName)}</div>` : ''}</td>
            <td class="small">${fmt(l.startDate)}${l.startDate !== l.endDate ? '<br>→ ' + fmt(l.endDate) : ''}</td>
            <td>${l.days}</td>
            <td><span class="pill ${l.status}">${l.status}</span></td>
            <td class="small">${esc(l.decidedByName || '—')}</td>
            <td class="small muted">${esc(l.decisionNote || l.reason || '—')}${l.meta?.attachment ? '<br>' + attachLink(l) : ''}</td>
            <td>${(l.status === 'pending' || (l.status === 'approved' && l.startDate > today()))
        ? `<button class="btn btn-red btn-sm" data-cancel="${l.id}">Withdraw</button>` : ''}</td>
          </tr>`).join('')}</table>` : '<div class="empty">You have not applied for any leave yet.</div>'}
      </div>`;
    view.querySelectorAll('[data-cancel]').forEach(btn => btn.onclick = async () => {
      if (!(await uiConfirm('Withdraw this leave request?', { confirmLabel: 'Withdraw', danger: true }))) return;
      try { await api(`/leaves/${btn.dataset.cancel}/cancel`, { method: 'POST' }); toast('Request withdrawn.', 'success'); me = null; render(); }
      catch (e) { toast(e.message, 'error'); }
    });
  }

  // ---------- comp-off ----------
  async function pageCompoff(view) {
    const list = await api('/compoffs');
    const status = (c) => c.status !== 'approved' ? c.status
      : c.usedByLeaveId ? 'used' : (c.expiresAt < today() ? 'expired' : 'approved');
    view.innerHTML = `
      <div class="page-head"><div><h2>Compensatory Off</h2>
        <div class="sub">Claim a credit for working a non-working day; use it within 6 weeks of the day worked.</div></div></div>
       <div class="card"><h3>Claim a comp-off credit</h3> 
        <form id="co-form" class="form-grid" style="grid-template-columns:1fr 1fr 1fr"> 
          <div class="field"><label>Date worked (weekend / holiday)</label><input type="date" id="co-date" max="${today()}"></div> 
          <div class="field"><label>What did you work on?</label><input type="text" id="co-note" placeholder="e.g. production release support"></div>
          <div class="field"><label>Project</label><input type="text" id="co-project" placeholder="e.g. EducateTrade, TrainIT"></div>  
          <div class="field full" style="text-align:right"><button class="btn btn-primary" type="submit">Submit claim</button></div> 
        </form>
        <div class="muted small mt">Your manager verifies ~8 hours of work were done and that no other benefit was claimed for the day.</div>
      </div>
      <div class="card table-wrap"><h3>My credits</h3>
        ${list.length ? `<table><tr><th>Worked on</th><th>Note</th><th>Project</th><th>Valid until</th><th>Status</th></tr>
           ${list.map(c => `<tr><td><b>${fmt(c.workDate)}</b></td><td class="small">${esc(c.note || '—')}</td><td class="small">${esc(c.project || '—')}</td>
            <td class="small">${fmt(c.expiresAt)}</td>
            <td><span class="pill ${status(c)}">${status(c)}</span></td></tr>`).join('')}</table>`
        : '<div class="empty">No comp-off claims yet.</div>'}
      </div>`;
    document.getElementById('co-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api('/compoffs', {
          method: 'POST', body: {
            workDate: document.getElementById('co-date').value,
            note: document.getElementById('co-note').value,
            project: document.getElementById('co-project').value
          }
        });
        toast('Comp-off claim submitted for manager approval.', 'success'); render();
      } catch (err) { toast(err.message, 'error'); }
    };
  }

  // ---------- holidays ----------
  async function pageHolidays(view, yearArg) {
    const year = yearArg || curYear();
    const data = await api('/holidays?year=' + year);
    const years = data.years.length ? data.years : [year];
    const mand = data.holidays.filter(h => h.type === 'mandatory');
    const opt = data.holidays.filter(h => h.type === 'optional');
    view.innerHTML = `
      <div class="page-head"><div><h2>Holiday Calendar ${year}</h2>
        <div class="sub">${mand.length} mandatory holidays · choose any ${data.optionalCount} optional holiday(s)</div></div>
        <select id="hol-year" class="btn btn-ghost">${years.map(y => `<option ${y === year ? 'selected' : ''}>${y}</option>`).join('')}</select>
      </div>
      <div class="grid" style="grid-template-columns: 1fr 1fr;">
        <div class="card mb0"><h3>Mandatory holidays</h3>
          <table><tr><th>Date</th><th>Day</th><th>Occasion</th></tr>
          ${mand.map(h => `<tr ${h.date < today() ? 'style="opacity:.55"' : ''}>
            <td><b>${fmt(h.date)}</b></td>
            <td class="small">${new Date(h.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long' })}</td>
            <td>${esc(h.name)}</td></tr>`).join('')}</table></div>
        <div class="card mb0"><h3>Optional holidays — ${data.mySelections.length}/${data.optionalCount} chosen</h3>
          ${opt.length ? `<table><tr><th></th><th>Date</th><th>Day</th><th>Occasion</th><th></th></tr>
          ${opt.map(h => {
      const sel = data.mySelections.includes(h.id);
      const pendingCancel = (data.myPendingCancels || []).includes(h.id);
      const locked = h.date <= today();
      const past = h.date < today();
      return `<tr ${past ? 'style="opacity:.7"' : ''}>
              <td><input type="checkbox" data-opt="${h.id}" ${sel ? 'checked' : ''} ${locked ? 'disabled' : ''} title="${locked ? 'Locked on or after the holiday date' : ''}"></td>
              <td><b>${fmt(h.date)}</b></td>
              <td class="small">${new Date(h.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long' })}</td>
              <td>${esc(h.name)}</td>
              <td style="text-align:right;white-space:nowrap">${pendingCancel
          ? '<span class="pill pending">Pending cancellation</span>'
          : (locked && sel
            ? `<button class="btn btn-red btn-sm" data-opt-cancel="${h.id}" data-opt-name="${esc(h.name)}" data-opt-date="${esc(h.date)}">Request cancel</button>`
            : '')}</td></tr>`;
    }).join('')}</table>
          <div class="muted small mt">Selected optional holidays count as holidays for you — they are excluded from your leave day counts. Changes lock on the holiday date; use <b>Request cancel</b> to ask your approver to cancel one.</div>`
        : '<div class="empty">No optional holidays listed for this year.</div>'}
        </div>
      </div>`;
    document.getElementById('hol-year').onchange = (e) => pageHolidays(view, Number(e.target.value));
    view.querySelectorAll('[data-opt]').forEach(cb => cb.onchange = async () => {
      try {
        await api('/holidays/select', { method: 'POST', body: { holidayId: Number(cb.dataset.opt), selected: cb.checked } });
        holidayCache = {}; toast(cb.checked ? 'Optional holiday selected.' : 'Optional holiday removed.', 'success');
        pageHolidays(view, year);
      } catch (e) { cb.checked = !cb.checked; toast(e.message, 'error'); }
    });
    view.querySelectorAll('[data-opt-cancel]').forEach(btn => btn.onclick = async () => {
      const reason = await uiPrompt(`Request cancellation for ${btn.dataset.optName} (${fmt(btn.dataset.optDate)}).\nEnter a reason (e.g. came to office / selected by mistake):`, { confirmLabel: 'Submit request' });
      if (reason === null) return;
      if (!reason.trim()) { toast('Please provide a reason.', 'error'); return; }
      try {
        await api('/holidays/cancel-request', { method: 'POST', body: { holidayId: Number(btn.dataset.optCancel), reason: reason.trim() } });
        toast('Cancellation request sent for approval.', 'success');
        pageHolidays(view, year);
      } catch (e) { toast(e.message, 'error'); }
    });
  }

  // ---------- approvals ----------
  const formatApproverWarning = (w, empName) => String(w || '')
    .replace(/\b(?:your|the)(?: current)? (Q\d+ accrued AL balance)\b/gi, `${empName}'s $1`)
    .replace(/\b(?:your|the) ((?:Q\d+ \d{4}|upcoming accrual) AL credit)\b/gi, 'their $1')
    .replace(/\binform your manager\b/gi, 'inform their manager');

  async function pageApprovals(view) {
    const data = await api('/approvals');
    view.innerHTML = `
      <div class="page-head"><div><h2>Pending Approvals</h2>
        <div class="sub">${data.leaves.length} leave request(s) · ${data.compoffs.length} comp-off claim(s)${data.optionalCancels?.length ? ` · ${data.optionalCancels.length} optional holiday cancel request(s)` : ''}</div></div></div>
      <div class="card table-wrap"><h3>Leave requests</h3>
        ${data.leaves.length ? `<table>
          <tr><th>Employee</th><th>Type</th><th>Dates</th><th>Days</th><th>Reason</th><th>Flags</th><th>Decision</th></tr>
          ${data.leaves.map(l => `<tr>
            <td><b>${esc(l.userName)}</b> ${l.userRole ? `<span class="pill cancelled">${esc(roleLabel(l.userRole))}</span>` : ''}
              <div class="small muted">${esc(l.userEmail)}</div>
              ${l.teamLeadNames?.length ? `<div class="small muted">TL: ${esc(l.teamLeadNames.join(', '))}</div>` : ''}
              <div class="small ${l.agingDays >= 3 ? 'aging' : 'muted'}">applied ${l.agingDays === 0 ? 'today' : l.agingDays + 'd ago'}${l.appliedByName ? ' by ' + esc(l.appliedByName) : ''}</div></td>
            <td>${esc(l.typeLabel)}</td>
            <td class="small">${fmt(l.startDate)}${l.startDate !== l.endDate ? '<br>→ ' + fmt(l.endDate) : ''}</td>
            <td><b>${l.days}</b>${l.advanceDays > 0 ? `<div class="mt-2"><span class="pill pending" title="Exceeds current accrued AL; deducted from next quarter's credit">${l.advanceDays} advance</span></div>` : ''}</td>
            <td class="small muted" style="max-width:180px">${esc(l.reason || '—')}
              ${l.meta?.relation ? `<br>Relation: ${esc(l.meta.relation)}` : ''}
              ${l.meta?.certificate ? '<br>Will provide medical certificate' : ''}
              ${l.meta?.eventDate ? `<br>Child DOB/adoption: ${fmt(l.meta.eventDate)}` : ''}
              ${l.meta?.attachment ? '<br>' + attachLink(l) : ''}</td>
            <td class="small">${l.requiresAdmin ? '<span class="pill pending">Director/CEO</span>' : ''}
              ${(l.overlaps || []).map(o => `<div class="conflict">⚠ ${esc(o.name)} is also out ${fmt(o.startDate)}${o.startDate !== o.endDate ? ' – ' + fmt(o.endDate) : ''}</div>`).join('')}
              ${(l.warnings || []).map(w => `<div class="muted" style="max-width:210px">⚠ ${esc(formatApproverWarning(w, l.userName))}</div>`).join('')}</td>
            <td style="white-space:nowrap">
              <button class="btn btn-green btn-sm" data-dec="approved" data-id="${l.id}">Approve</button>
              <button class="btn btn-red btn-sm" data-dec="rejected" data-id="${l.id}">Reject</button></td>
          </tr>`).join('')}</table>` : '<div class="empty">No pending leave requests. 🎉</div>'}
      </div>
      <div class="card table-wrap"><h3>Comp-off claims</h3>
        ${data.compoffs.length ? `<table>
          <tr><th>Employee</th><th>Worked on</th><th>Note</th><th>Project</th><th>Decision</th></tr>  
          ${data.compoffs.map(c => `<tr>
            <td><b>${esc(c.userName)}</b></td><td>${fmt(c.workDate)}</td><td class="small muted">${esc(c.note || '—')}</td><td class="small">${esc(c.project || '—')}</td>
            <td style="white-space:nowrap">
              <button class="btn btn-green btn-sm" data-codec="approved" data-id="${c.id}">Approve</button>
              <button class="btn btn-red btn-sm" data-codec="rejected" data-id="${c.id}">Reject</button></td>
          </tr>`).join('')}</table>` : '<div class="empty">No pending comp-off claims.</div>'}
      </div>
      <div class="card table-wrap"><h3>Optional holiday cancellation requests</h3>
        ${(data.optionalCancels || []).length ? `<table>
          <tr><th>Employee</th><th>Holiday</th><th>Date</th><th>Reason</th><th>Decision</th></tr>
          ${data.optionalCancels.map(r => `<tr>
            <td><b>${esc(r.userName)}</b> ${r.userRole ? `<span class="pill cancelled">${esc(roleLabel(r.userRole))}</span>` : ''}
              <div class="small muted">${esc(r.userEmail)}</div>
              ${r.teamLeadNames?.length ? `<div class="small muted">TL: ${esc(r.teamLeadNames.join(', '))}</div>` : ''}</td>
            <td>${esc(r.holidayName)}</td>
            <td class="small">${fmt(r.holidayDate)}</td>
            <td class="small muted" style="max-width:240px">${esc(r.reason || '—')}</td>
            <td style="white-space:nowrap">
              <button class="btn btn-green btn-sm" data-optdec="approved" data-id="${r.id}">Approve</button>
              <button class="btn btn-red btn-sm" data-optdec="rejected" data-id="${r.id}">Reject</button></td>
          </tr>`).join('')}</table>` : '<div class="empty">No pending optional holiday cancellation requests.</div>'}
      </div>`;
    view.querySelectorAll('[data-dec]').forEach(btn => btn.onclick = async () => {
      const note = btn.dataset.dec === 'rejected' ? await uiPrompt('Reason for rejection (shown to the employee):') : ((await uiPrompt('Optional note for the employee:')) ?? '');
      if (btn.dataset.dec === 'rejected' && note === null) return;
      try {
        await api(`/leaves/${btn.dataset.id}/decision`, { method: 'POST', body: { decision: btn.dataset.dec, note: note || '' } });
        toast('Request ' + btn.dataset.dec + '.', 'success'); render();
      } catch (e) { toast(e.message, 'error'); }
    });
    view.querySelectorAll('[data-codec]').forEach(btn => btn.onclick = async () => {
      try {
        await api(`/compoffs/${btn.dataset.id}/decision`, { method: 'POST', body: { decision: btn.dataset.codec } });
        toast('Comp-off claim ' + btn.dataset.codec + '.', 'success'); render();
      } catch (e) { toast(e.message, 'error'); }
    });
    view.querySelectorAll('[data-optdec]').forEach(btn => btn.onclick = async () => {
      const note = btn.dataset.optdec === 'rejected'
        ? await uiPrompt('Reason for rejection (shown to the employee):')
        : ((await uiPrompt('Optional note for the employee:')) ?? '');
      if (btn.dataset.optdec === 'rejected' && note === null) return;
      try {
        await api(`/holidays/cancel-request/${btn.dataset.id}/decision`, { method: 'POST', body: { decision: btn.dataset.optdec, note: note || '' } });
        holidayCache = {};
        toast('Optional holiday cancellation ' + btn.dataset.optdec + '.', 'success'); render();
      } catch (e) { toast(e.message, 'error'); }
    });
  }

  async function openLedgerModal(userId, userName, year) {
    try {
      const led = await api(`/ledger?userId=${userId}&year=${year}`);
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal" style="max-width:680px">
        <h3>Leave ledger — ${esc(userName)} (${year})</h3>
        <div class="table-wrap">${ledgerTable(led.entries)}</div>
        <div class="mt"><button class="btn btn-ghost" id="led-close">Close</button></div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#led-close').onclick = () => wrap.remove();
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
    } catch (e) { toast(e.message, 'error'); }
  }

  // ---------- team ----------
  async function pageTeam(view) {
    const year = curYear();
    const [team, teamData] = await Promise.all([api('/team?year=' + year), api('/team/leaves?year=' + year)]);
    const leaves = teamData.leaves || [];
    const teamLeads = team.filter(t => t.user.role === 'team_lead');
    const employees = team.filter(t => t.user.role === 'employee');

    let roleFilter = 'all';
    let tlFilter = 'all';
    let statusFilter = 'all';

    const drawTeam = () => {
      const filteredMembers = team.filter(t => {
        if (roleFilter !== 'all' && t.user.role !== roleFilter) return false;
        if (tlFilter !== 'all') {
          const tlId = Number(tlFilter);
          if (t.user.id !== tlId && !(t.user.teamLeadIds || []).includes(tlId)) return false;
        }
        return true;
      });
      const memberIds = new Set(filteredMembers.map(t => t.user.id));
      const filteredLeaves = leaves.filter(l => {
        if (!memberIds.has(l.userId)) return false;
        if (statusFilter !== 'all' && l.status !== statusFilter) return false;
        return true;
      });

      const subText = me.user.role === 'manager'
        ? `${year} · ${teamLeads.length} team lead${teamLeads.length !== 1 ? 's' : ''} · ${employees.length} employee${employees.length !== 1 ? 's' : ''} reporting to you`
        : me.user.role === 'team_lead'
          ? `${year} · ${team.length} employee${team.length !== 1 ? 's' : ''} assigned to you`
          : `Direct reports and their leave position for ${year}`;

      view.innerHTML = `
        <div class="page-head">
          <div><h2>My Team</h2><div class="sub">${subText}</div></div>
          ${me.user.role === 'manager' && team.length ? `
          <div class="flex">
            <select id="team-role-filter" class="btn btn-ghost">
              <option value="all" ${roleFilter === 'all' ? 'selected' : ''}>All Roles (${team.length})</option> 
              <option value="team_lead" ${roleFilter === 'team_lead' ? 'selected' : ''}>Team Leads (${teamLeads.length})</option>
              <option value="employee" ${roleFilter === 'employee' ? 'selected' : ''}>Employees (${employees.length})</option>
            </select>
            ${teamLeads.length ? `
            <select id="team-tl-filter" class="btn btn-ghost">
              <option value="all" ${tlFilter === 'all' ? 'selected' : ''}>All Team Leads</option>
              ${teamLeads.map(tl => `<option value="${tl.user.id}" ${tlFilter === String(tl.user.id) ? 'selected' : ''}>Under ${esc(tl.user.name)}</option>`).join('')}
            </select>` : ''}
          </div>` : ''}
        </div>
        <div class="card table-wrap"><h3>Team Members & Balances</h3>
          ${filteredMembers.length ? `<table>
            <tr><th>Employee</th><th>Role</th><th>Reporting</th><th>AL available</th><th>AL used</th><th>SL left</th><th>Comp</th><th>Upcoming leave</th><th></th></tr>
            ${filteredMembers.map(t => `<tr>
              <td><b>${esc(t.user.name)}</b><div class="small muted">${esc(t.user.email)}</div></td>
              <td><span class="pill ${t.user.role === 'team_lead' ? 'pending' : 'cancelled'}">${esc(roleLabel(t.user.role))}</span></td>
              <td class="small muted">${esc(t.relation || '—')}</td>
              <td><b>${t.balances.annual.available}</b></td>
              <td>${t.balances.annual.used}</td>
              <td>${t.balances.sick.available}</td>
              <td>${t.balances.compensatory.available}</td>
              <td class="small">${t.upcoming.length ? t.upcoming.map(u => `${fmt(u.startDate)} (${u.days}d ${esc(u.type)})`).join('<br>') : '—'}</td>
              <td><button class="btn btn-ghost btn-sm" data-ledger="${t.user.id}" data-name="${esc(t.user.name)}">Ledger</button></td>
            </tr>`).join('')}</table>` : '<div class="empty">No matching team members.</div>'}
        </div>
        <div class="card table-wrap">
          <div class="flex spread" style="margin-bottom:10px">
            <h3 style="margin-bottom:0">Team Leave Data (${filteredLeaves.length})</h3>
            <select id="team-status-filter" class="btn btn-ghost btn-sm">
              ${[['all', 'All statuses'], ['pending', 'Pending'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled']]
          .map(([v, l]) => `<option value="${v}" ${statusFilter === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </div>
          ${filteredLeaves.length ? `<table>
            <tr><th>Employee</th><th>Role</th><th>Type</th><th>Dates</th><th>Days</th><th>Status</th><th>Decided by</th><th>Note / Reason</th></tr>
            ${filteredLeaves.map(l => `<tr>
              <td><b>${esc(l.userName)}</b>
                ${l.teamLeadNames?.length ? `<div class="small muted">TL: ${esc(l.teamLeadNames.join(', '))}</div>` : ''}</td>
              <td class="small">${esc(roleLabel(l.userRole))}</td>
              <td class="small">${esc(l.typeLabel)}</td>
              <td class="small">${fmt(l.startDate)}${l.startDate !== l.endDate ? ' – ' + fmt(l.endDate) : ''}</td>
              <td>${l.days}</td>
              <td><span class="pill ${l.status}">${l.status}</span></td>
              <td class="small">${esc(l.decidedByName || '—')}</td>
              <td class="small muted">${esc(l.decisionNote || l.reason || '—')}</td>
            </tr>`).join('')}</table>` : '<div class="empty">No leave requests found for this filter.</div>'}
        </div>`;

      const rSel = document.getElementById('team-role-filter');
      if (rSel) rSel.onchange = () => { roleFilter = rSel.value; drawTeam(); };
      const tSel = document.getElementById('team-tl-filter');
      if (tSel) tSel.onchange = () => { tlFilter = tSel.value; drawTeam(); };
      const sSel = document.getElementById('team-status-filter');
      if (sSel) sSel.onchange = () => { statusFilter = sSel.value; drawTeam(); };
      view.querySelectorAll('[data-ledger]').forEach(btn =>
        btn.onclick = () => openLedgerModal(btn.dataset.ledger, btn.dataset.name, year)
      );
    };

    drawTeam();
  }

  // ---------- notifications ----------
  async function pageNotifications(view) {
    const data = await api('/notifications');
    view.innerHTML = `
      <div class="page-head"><div><h2>Notifications</h2>
        <div class="sub">${data.unread ? data.unread + ' unread' : 'You are all caught up'}</div></div>
        ${data.notifications.length ? '<button class="btn btn-ghost" id="notif-clear">Clear all</button>' : ''}</div>
      <div class="card">
        ${data.notifications.length ? data.notifications.map(n => `
          <div class="notif ${n.read ? '' : 'unread'}">
            <div>${esc(n.text)}</div>
            <div class="small muted">${fmtDT(n.createdAt)}${n.link ? ` · <a href="${esc(n.link)}">view</a>` : ''}</div>
          </div>`).join('') : '<div class="empty">No notifications yet.</div>'}
      </div>`;
    const clearBtn = document.getElementById('notif-clear');
    if (clearBtn) clearBtn.onclick = async () => {
      if (!(await uiConfirm('Delete all your notifications? This cannot be undone.', { confirmLabel: 'Delete all', danger: true }))) return;
      try { await api('/notifications/clear', { method: 'POST' }); unreadCount = 0; toast('Notifications cleared.', 'success'); render(); }
      catch (e) { toast(e.message, 'error'); }
    };
    if (data.unread) { try { await api('/notifications/read', { method: 'POST' }); unreadCount = 0; } catch { } }
  }

  // ---------- team calendar ----------
  async function pageCalendar(view, y, m) {
    const now = new Date();
    y = y || now.getFullYear(); m = m || now.getMonth() + 1;
    const data = await api(`/calendar?year=${y}&month=${m}`);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    const typeColors = {};
    Object.entries(me.leaveTypes || {}).forEach(([k, t]) => { typeColors[k] = t.color || '#64748b'; });
    const monthName = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

    let cells = '';
    let peakCount = 0, peakDate = null, totalLeaveDays = 0;
    for (let i = 0; i < firstDow; i++) cells += '<div class="cal-cell blank"></div>';
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dow = new Date(ds + 'T00:00:00Z').getUTCDay();
      const hols = data.holidays.filter(h => h.date === ds);
      const out = data.leaves.filter(l => l.startDate <= ds && l.endDate >= ds);
      if (out.length > peakCount) { peakCount = out.length; peakDate = ds; }
      totalLeaveDays += out.length;
      cells += `<div class="cal-cell ${dow === 0 || dow === 6 ? 'weekend' : ''} ${ds === today() ? 'today' : ''}${out.length ? ' cal-cell-clickable' : ''}" ${out.length ? `data-ds="${ds}"` : ''}>  
        <div class="cal-date">${d}${out.length ? `<span class="cal-count">${out.length} out</span>` : ''}</div>  
        ${hols.map(h => `<div class="cal-holiday ${h.type}">${esc(h.name)}</div>`).join('')}
        ${out.slice(0, 2).map(l => `<div class="cal-chip" style="border-left-color:${typeColors[l.type] || '#64748b'}" title="${esc(l.typeLabel)}">${esc((l.userName || '').split(' ')[0])}${l.userId === me.user.id ? ' (you)' : ''}</div>`).join('')} 
        ${out.length > 2 ? `<div class="cal-chip cal-chip-more" data-ds="${ds}">+${out.length - 2} more</div>` : ''}  
      </div>`;
    }
    const scope = me.user.role === 'admin' ? 'whole organisation'
      : me.user.role === 'manager' ? 'you, your team leads and their teams'
        : me.user.role === 'team_lead' ? 'you, your team and your managers'
          : 'you, your peers, team leads and managers';
    const countSummary = peakCount
      ? `<div class="cal-summary">Leave count this month: <b>${totalLeaveDays}</b> person-day(s) · Busiest day: <b>${fmt(peakDate)}</b> with <b>${peakCount}</b> ${peakCount === 1 ? 'person' : 'people'} out</div>`
      : '<div class="cal-summary">Nobody is on approved leave this month.</div>';
    const legend = `<div class="cal-legend">${activeLeaveTypes().map(([k, t]) =>
      `<span class="legend-item"><span class="legend-swatch" style="background:${typeColors[k]}"></span>${esc(t.label)}</span>`).join('')}</div>`;
    view.innerHTML = `
      <div class="page-head"><div><h2>Team Calendar</h2><div class="sub">Approved leave for ${scope} · holidays included</div></div>
        <div class="flex">
          <button class="btn btn-ghost" id="cal-prev">← Prev</button>
          <b style="min-width:150px;text-align:center;font-size:1.20rem">${monthName}</b>  
          <button class="btn btn-ghost" id="cal-next">Next →</button>
        </div></div>
      <div class="card">
        ${countSummary}
        ${legend}
        <div class="cal-grid">
          ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `<div class="cal-head">${d}</div>`).join('')}
          ${cells}
        </div>
      </div>`;
    document.getElementById('cal-prev').onclick = () => pageCalendar(view, m === 1 ? y - 1 : y, m === 1 ? 12 : m - 1);
    document.getElementById('cal-next').onclick = () => pageCalendar(view, m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1);
    view.querySelectorAll('.cal-chip-more').forEach(chip => {
      chip.onclick = (e) => {
        e.stopPropagation();
        const ds = chip.dataset.ds;
        const dayOut = data.leaves.filter(l => l.startDate <= ds && l.endDate >= ds);
        const wrap = document.createElement('div');
        wrap.className = 'modal-backdrop';
        wrap.innerHTML = `<div class="modal" style="max-width:360px"> 
          <h3>On leave — ${fmt(ds)}</h3>  
          <div class="table-wrap"><table>${dayOut.map(l => `<tr>  
            <td><b>${esc(l.userName)}</b></td>  
            <td class="small" style="border-left:3px solid ${typeColors[l.type] || '#64748b'};padding-left:8px">${esc(l.typeLabel)}</td> 
          </tr>`).join('')}</table></div>  
          <div class="mt"><button class="btn btn-ghost" id="cal-more-close">Close</button></div></div>`;
        document.body.appendChild(wrap);
        wrap.querySelector('#cal-more-close').onclick = () => wrap.remove();
        wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
      };
    });
  }

  // ---------- leave ledger ----------
  function ledgerTable(entries) {
    return entries.length ? `<table><tr><th>Date</th><th>Event</th><th>Leave type</th><th style="text-align:right">Days</th></tr>
      ${entries.map(e => `<tr>
        <td class="small" style="white-space:nowrap">${fmt(e.date)}</td>
        <td>${esc(e.label)}${e.info ? ' <span class="small muted">(entitlement-based, no balance impact)</span>' : ''}</td>
        <td class="small" style="text-transform:capitalize">${esc(e.leaveType)}</td>
        <td style="text-align:right;font-weight:600;color:${e.settlement ? 'var(--muted)' : (e.delta > 0 ? 'var(--green)' : 'var(--red)')}">${e.settlement ? '—' : (e.delta > 0 ? '+' : '') + e.delta}</td>
      </tr>`).join('')}</table>` : '<div class="empty">No ledger entries for this year.</div>';
  }

  async function pageLedger(view, yearArg) {
    const year = yearArg || curYear();
    const data = await api('/ledger?year=' + year);
    view.innerHTML = `
      <div class="page-head"><div><h2>My Leave Ledger</h2>
        <div class="sub">Every credit and debit on your leave account, ${year}</div></div>
        <select id="led-year" class="btn btn-ghost">${[year - 1, year, year + 1].map(yy => `<option ${yy === year ? 'selected' : ''}>${yy}</option>`).join('')}</select></div>
      <div class="card table-wrap">${ledgerTable(data.entries)}</div>`;
    document.getElementById('led-year').onchange = (e) => pageLedger(view, Number(e.target.value));
  }

  // ---------- admin: users ----------
  async function pageAdminUsers(view) {
    const users = await api('/admin/users');
    const roleRank = { admin: 0, manager: 1, team_lead: 2, employee: 3 };
    users.sort((a, b) => (roleRank[a.role] ?? 9) - (roleRank[b.role] ?? 9) || a.name.localeCompare(b.name));
    view.innerHTML = `
      <div class="page-head"><div><h2>Employee Policies</h2>
        <div class="sub">${users.filter(u => u.active).length} active users · personal leave policy overrides</div></div>
        <a class="btn btn-ghost" href="/usermgmt">Manage accounts →</a></div>
      <div class="card mb" style="border-left:3px solid var(--accent)">
        <b>Accounts are managed centrally.</b>
        <div class="small muted mt-2">Adding, editing and removing people — and their roles,
        managers and passwords — now happens in the CrestSuite <a href="/usermgmt">User Management</a>
        app, which covers ClockiT, Leave Management and QMS. This page sets each employee's
        <b>leave policy overrides</b>.</div>
      </div>
      <div class="card table-wrap">
        <table><tr><th>Name</th><th>Email</th><th>Role</th><th>Reports to</th><th>Joined</th><th>Status</th><th></th></tr>
        ${users.map(u => `<tr ${u.active ? '' : 'style="opacity:.5"'}>
          <td><b>${esc(u.name)}</b>${u.isOwner ? ' <span class="pill mandatory">owner</span>' : ''}</td>
          <td class="small">${esc(u.email)}</td>
          <td>${esc(roleLabel(u.role))}</td>
          <td class="small">${esc(u.reportingLabel || u.managerName || '—')}</td>
          <td class="small">${fmt(u.joiningDate)}</td>
          <td><span class="pill ${u.active ? 'approved' : 'cancelled'}">${u.active ? 'active' : 'inactive'}</span>
            ${u.hasPolicyOverrides ? '<div class="mt-2"><span class="pill optional" title="This employee has a personal leave policy">custom policy</span></div>' : ''}</td>
          <td style="white-space:nowrap"><button class="btn btn-ghost btn-sm" data-policy="${u.id}" data-name="${esc(u.name)}">Policy</button></td>
        </tr>`).join('')}</table>
      </div>`;

    view.querySelectorAll('[data-policy]').forEach(btn => btn.onclick = async () => {
      const id = Number(btn.dataset.policy);
      let data;
      try { data = await api(`/admin/users/${id}/policy`); }
      catch (e) { toast(e.message, 'error'); return; }
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal" style="max-width:640px">
        <h3>Personal leave policy — ${esc(btn.dataset.name)}</h3>
        <div class="muted small" style="margin-bottom:14px">Leave a field <b>blank</b> to follow the company-wide rule (shown as placeholder). Enter a value to override it for this employee only.</div>
        <div class="form-grid">
          ${POLICY_FIELDS.map(([k, label]) => `
            <div class="field"><label>${label}</label>
              <input type="number" id="upol-${k}" min="0" placeholder="global: ${data.global[k]}"
                value="${data.overrides[k] !== undefined ? data.overrides[k] : ''}">
            </div>`).join('')}
        </div>
        <div class="mt flex spread">
          <span class="flex">
            <button class="btn btn-primary" id="upol-save">Save personal policy</button>
            <button class="btn btn-ghost" id="upol-cancel">Cancel</button>
          </span>
          <button class="btn btn-red" id="upol-clear">Clear all overrides</button>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#upol-cancel').onclick = () => wrap.remove();
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      const put = async (overrides, okMsg) => {
        try {
          await api(`/admin/users/${id}/policy`, { method: 'PUT', body: { overrides } });
          toast(okMsg, 'success'); wrap.remove(); render();
        } catch (e) { toast(e.message, 'error'); }
      };
      wrap.querySelector('#upol-save').onclick = () => {
        const overrides = {};
        POLICY_FIELDS.forEach(([k]) => {
          const v = wrap.querySelector('#upol-' + k).value.trim();
          if (v !== '') overrides[k] = Number(v);
        });
        put(overrides, Object.keys(overrides).length ? 'Personal policy saved.' : 'All overrides cleared — global rule applies.');
      };
      wrap.querySelector('#upol-clear').onclick = async () => {
        if (await uiConfirm(`Remove all personal policy overrides for ${btn.dataset.name}? The company-wide rule will apply.`, { confirmLabel: 'Clear overrides', danger: true })) put({}, 'Overrides cleared — global rule applies.');
      };
    });
  }

  // ---------- admin: holidays ----------
  async function pageAdminHolidays(view, yearArg) {
    const year = yearArg || curYear();
    const data = await api('/holidays?year=' + year);
    const years = [...new Set([...data.years, year, curYear() + 1])].sort();
    view.innerHTML = `
      <div class="page-head"><div><h2>Manage Holiday Calendar</h2>
        <div class="sub">The calendar is updated every year — add next year's holidays here.</div></div>
        <div class="flex" style="gap:8px;align-items:center">
          <label class="btn btn-primary" style="cursor:pointer;display:flex;align-items:center;gap:6px">
            📂 Upload Holiday Calendar<input type="file" id="ah-upload" accept=".pdf,.doc,.docx" style="display:none">
          </label>
          <select id="ah-year" class="btn btn-ghost">${years.map(y => `<option ${y === year ? 'selected' : ''}>${y}</option>`).join('')}</select>
        </div></div>
      <div class="grid" style="grid-template-columns: 1fr 340px; align-items:start">
        <div class="card mb0 table-wrap">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
            <h3 style="margin:0">Holidays in ${year} (${data.holidays.length})</h3>
            ${data.holidays.length ? `<button class="btn btn-red btn-sm" id="ah-del-all">Delete All</button>` : ''}
          </div>
          ${data.holidays.length ? `<table><tr><th>Date</th><th>Occasion</th><th>Type</th><th></th></tr>
          ${data.holidays.map(h => `<tr>
            <td><b>${fmt(h.date)}</b><div class="small muted">${new Date(h.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long' })}</div></td>
            <td>${esc(h.name)}</td>
            <td><span class="pill ${h.type}">${h.type}</span></td>
            <td style="white-space:nowrap">
              <button class="btn btn-ghost btn-sm" data-edit="${h.id}" data-date="${h.date}" data-name="${esc(h.name)}" data-type="${h.type}">Edit</button>
              <button class="btn btn-red btn-sm" data-del="${h.id}">Remove</button>
            </td></tr>`).join('')}</table>`
        : `<div class="empty">No holidays for ${year} yet — add them on the right.</div>`}
        </div>
        <div>
          <div class="card"><h3>Add holiday</h3>
            <div class="field" style="margin-bottom:10px"><label>Date</label><input type="date" id="ah-date" value="${year}-01-01"></div>
            <div class="field" style="margin-bottom:10px"><label>Occasion</label><input id="ah-name" placeholder="e.g. Diwali"></div>
            <div class="field" style="margin-bottom:14px"><label>Type</label>
              <select id="ah-type"><option value="mandatory">Mandatory</option><option value="optional">Optional</option></select></div>
            <button class="btn btn-primary" id="ah-add" style="width:100%">Add holiday</button>
          </div>
          <div class="card mb0"><h3>Optional holiday allowance</h3>
            <div class="muted small" style="margin-bottom:10px">How many optional holidays may each employee choose in ${year}?</div>
            <div class="flex">
              <input type="number" min="0" max="10" id="ah-count" value="${data.optionalCount}" style="width:80px;border:1px solid #cbd5e1;border-radius:8px;padding:8px 11px">
              <button class="btn btn-primary" id="ah-save-count">Save</button>
            </div>
          </div>
        </div>
      </div>`;
    document.getElementById('ah-year').onchange = (e) => pageAdminHolidays(view, Number(e.target.value));
    document.getElementById('ah-upload').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      try {
        const res = await fetch('/leavems/api/admin/holidays/upload', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + token },
          body: fd
        });
        const data = await res.json();
        if (!res.ok) { toast(data.error || 'Upload failed.', 'error'); return; }
        holidayCache = {};
        toast(`Imported ${data.added} holiday(s)${data.skipped ? ', ' + data.skipped + ' already existed' : ''}.`, 'success');
      } catch (err) { toast(err.message, 'error'); }
      e.target.value = '';
      pageAdminHolidays(view, year);
    };
    document.getElementById('ah-add').onclick = async () => {
      try {
        await api('/admin/holidays', {
          method: 'POST', body: {
            date: document.getElementById('ah-date').value,
            name: document.getElementById('ah-name').value,
            type: document.getElementById('ah-type').value
          }
        });
        holidayCache = {}; toast('Holiday added.', 'success');
        pageAdminHolidays(view, Number(document.getElementById('ah-date').value.slice(0, 4)));
      } catch (e) { toast(e.message, 'error'); }
    };
    document.getElementById('ah-save-count').onclick = async () => {
      try {
        await api('/admin/settings/' + year, { method: 'PUT', body: { optionalCount: Number(document.getElementById('ah-count').value) } });
        holidayCache = {}; toast('Optional holiday allowance updated.', 'success');
      } catch (e) { toast(e.message, 'error'); }
    };
    view.querySelectorAll('[data-edit]').forEach(btn => btn.onclick = () => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal" style="max-width:420px">
        <h3>Edit Holiday</h3>
        <div class="field" style="margin-bottom:10px"><label>Date</label><input type="date" id="eh-date" value="${btn.dataset.date}"></div>
        <div class="field" style="margin-bottom:10px"><label>Occasion</label><input id="eh-name" value="${btn.dataset.name}"></div>
        <div class="field" style="margin-bottom:16px"><label>Type</label>
          <select id="eh-type">
            <option value="mandatory" ${btn.dataset.type === 'mandatory' ? 'selected' : ''}>Mandatory</option>
            <option value="optional" ${btn.dataset.type === 'optional' ? 'selected' : ''}>Optional</option>
          </select></div>
        <div class="flex">
          <button class="btn btn-primary" id="eh-save">Save</button>
          <button class="btn btn-ghost" id="eh-cancel">Cancel</button>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#eh-cancel').onclick = () => wrap.remove();
      wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
      wrap.querySelector('#eh-save').onclick = async () => {
        try {
          await api('/admin/holidays/' + btn.dataset.edit, {
            method: 'PUT', body: {
              date: document.getElementById('eh-date').value,
              name: document.getElementById('eh-name').value,
              type: document.getElementById('eh-type').value
            }
          });
          holidayCache = {}; toast('Holiday updated.', 'success');
          wrap.remove(); pageAdminHolidays(view, year);
        } catch (e) { toast(e.message, 'error'); }
      };
    });
    view.querySelectorAll('[data-del]').forEach(btn => btn.onclick = async () => {
      if (!(await uiConfirm('Remove this holiday? Employee selections of it will also be removed.', { confirmLabel: 'Remove', danger: true }))) return;
      try { await api('/admin/holidays/' + btn.dataset.del, { method: 'DELETE' }); holidayCache = {}; toast('Holiday removed.', 'success'); pageAdminHolidays(view, year); }
      catch (e) { toast(e.message, 'error'); }
    });
    const delAllBtn = document.getElementById('ah-del-all');
    if (delAllBtn) delAllBtn.onclick = async () => {
      if (!(await uiConfirm(`Delete all ${data.holidays.length} holiday(s) for ${year}? This cannot be undone.`, { confirmLabel: 'Delete All', danger: true }))) return;
      try { await api('/admin/holidays?year=' + year, { method: 'DELETE' }); holidayCache = {}; toast('All holidays deleted.', 'success'); pageAdminHolidays(view, year); }
      catch (e) { toast(e.message, 'error'); }
    };
  }

  // ---------- admin: policy settings ----------
  const POLICY_FIELDS = [
    ['annual', 'Annual Leave', 'Accrued quarterly (¼ each quarter), prorated for mid-quarter joiners', 'days / year'],
    ['sick', 'Sick Leave', 'No carry-over; certificate needed for 2+ continuous days', 'days / year'],
    ['bereavement', 'Bereavement Leave', 'Paid, not deducted from other balances', 'days / occasion'],
    ['mplPerMonth', 'Menstrual Leave (MPL)', 'Female employees only; resets monthly, never carried over', 'days / month'],
    ['paternity', 'Paternity Leave', 'Paid leave per child', 'days / child'],
    ['paternityWindowDays', 'Paternity window', 'Must be taken within this period after birth or adoption', 'days'],
    ['maternityWeeks', 'Maternity (first two children)', 'Counted in calendar weeks', 'weeks'],
    ['maternityWeeksThird', 'Maternity (third child onwards)', 'Counted in calendar weeks', 'weeks'],
    ['carryForwardMax', 'AL carry-forward cap', 'Carried days lapse on 30 June', 'max days'],
    ['compoffExpiryDays', 'Comp-off validity', 'Policy default is 42 days (6 weeks) from day worked', 'days'],
    ['adminThreshold', 'Director/CEO approval threshold', 'Requests above this length route to Director/CEO', 'days'],
    ['advanceNoticeDays', 'Planned-leave notice', 'Shorter notice is flagged to the approver, not blocked', 'days']
  ];

  const POLICY_GROUPS = [
    { title: 'Core Leave Entitlements', keys: ['annual', 'sick', 'bereavement', 'mplPerMonth'] },
    { title: 'Parental Leave', keys: ['paternity', 'paternityWindowDays', 'maternityWeeks', 'maternityWeeksThird'] },
    { title: 'Carry-Forward, Comp-Off & Approval Rules', keys: ['carryForwardMax', 'compoffExpiryDays', 'adminThreshold', 'advanceNoticeDays'] }
  ];

  function builtinEntitlementText(key, policy) {
    switch (key) {
      case 'annual': return `${policy.annual} day(s)/year · quarterly`;
      case 'sick': return `${policy.sick} day(s)/year`;
      case 'bereavement': return `Up to ${policy.bereavement} day(s)/occasion`;
      case 'mpl': return `${policy.mplPerMonth} day(s)/month (female)`;
      case 'paternity': return `${policy.paternity} day(s) within ${policy.paternityWindowDays}d`;
      case 'maternity': return `${policy.maternityWeeks} wks (${policy.maternityWeeksThird} wks 3rd+)`;
      case 'compensatory': return `Earned credits (${policy.compoffExpiryDays}d expiry)`;
      case 'lop': return 'After AL is exhausted';
      default: return 'Policy governed';
    }
  }

  function builtinApprovalText(key, policy) {
    if (key === 'lop') return 'Director/CEO';
    if (key === 'maternity') return 'Manager / Director/CEO';
    return `Manager (>${policy.adminThreshold}d → Admin)`;
  }

  async function pageAdminPolicy(view) {
    const [{ policy, defaults }, types, tabCfg] = await Promise.all([api('/admin/policy'), api('/admin/leave-types'), api('/admin/tabs')]);
    const fieldMap = Object.fromEntries(POLICY_FIELDS.map(f => [f[0], f]));
    const safeHex = (c) => /^#[0-9a-fA-F]{6}/.test(c || '') ? c.slice(0, 7) : '#64748b';

    view.innerHTML = `
      <div class="page-head"><div><h2>Policy Settings — global rule</h2>
        <div class="sub">Applies to every employee without a personal override · set per-employee policies from <a href="#/admin-users">Employee Policies</a></div></div></div>
      <div class="policy-wrap">
        <div class="card">
          <div class="card-head-bar">
            <div>
              <h3>Global Policy Values</h3>
              <div class="sub">Adjust default leave counts, carry-forward caps, validity windows, and approval thresholds across the organisation.</div>
            </div>
          </div>
          ${POLICY_GROUPS.map(g => `
            <div class="policy-section">
              <div class="policy-section-title">${esc(g.title)}</div>
              <div class="policy-grid">
                ${g.keys.map(k => {
                  const [, label, hint, unit] = fieldMap[k];
                  return `
                    <div class="field">
                      <div class="policy-field-head">
                        <label for="pol-${k}">${esc(label)}</label>
                        <span class="default-chip">default ${defaults[k]}</span>
                      </div>
                      <div class="policy-input-wrap">
                        <input type="number" id="pol-${k}" value="${policy[k]}" min="0">
                        <span class="policy-unit">${esc(unit)}</span>
                      </div>
                      ${hint ? `<div class="policy-hint">${esc(hint)}</div>` : ''}
                    </div>`;
                }).join('')}
              </div>
            </div>`).join('')}
          <div class="card-footer-bar">
            <span class="muted small">Employees with a personal override keep their override for those values.</span>
            <div class="flex">
              <button class="btn btn-ghost" id="pol-reset">Restore defaults</button>
              <button class="btn btn-primary" id="pol-save">Save global policy</button>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head-bar">
            <div>
              <h3>Leave Types</h3>
              <div class="sub">Built-in types follow the PTO policy values above. Custom types get a flat annual entitlement (working days, no carry-forward) and appear in Apply Leave and the team calendar.</div>
            </div>
            <button class="btn btn-primary btn-sm" id="lt-add">+ Add leave type</button>
          </div>
          <div class="table-wrap">
            <table class="policy-table">
              <thead>
                <tr><th>Type</th><th>Entitlement</th><th>Approval</th><th>Status</th><th style="text-align:right">Actions</th></tr>
              </thead>
              <tbody>
                ${types.builtin.map(t => `<tr>
                  <td>
                    <div class="type-name-cell">
                      <span class="legend-swatch" style="background:${esc(t.color)}"></span>
                      <b>${esc(t.label)}</b>
                      <span class="type-badge">built-in</span>
                    </div>
                  </td>
                  <td class="small">${esc(builtinEntitlementText(t.key, policy))}</td>
                  <td class="small muted">${esc(builtinApprovalText(t.key, policy))}</td>
                  <td><span class="pill approved">active</span></td>
                  <td style="text-align:right;white-space:nowrap">
                    <button class="btn-icon edit" data-bi-edit="${t.key}" data-bi-label="${esc(t.label)}" data-bi-color="${esc(safeHex(t.color))}" title="Edit"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 19.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z"/></svg></button>
                    <button class="btn-icon delete" data-bi-del="${t.key}" data-bi-label="${esc(t.label)}" title="Delete"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg></button>
                  </td>
                </tr>`).join('')}
                ${types.custom.map(t => `<tr ${t.active === false ? 'style="opacity:.55"' : ''}>
                  <td>
                    <div class="type-name-cell">
                      <span class="legend-swatch" style="background:${esc(t.color)}"></span>
                      <b>${esc(t.label)}</b>
                      <span class="type-badge custom">custom</span>
                    </div>
                  </td>
                  <td class="small">${t.annualDays} day(s)/year</td>
                  <td class="small muted">${t.requiresAdmin ? 'Director/CEO' : 'Manager'}</td>
                  <td><span class="pill ${t.active === false ? 'cancelled' : 'approved'}">${t.active === false ? 'inactive' : 'active'}</span></td>
                  <td style="text-align:right;white-space:nowrap">
                    <button class="btn-icon edit" data-lt-edit="${t.id}" title="Edit"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 19.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z"/></svg></button>
                    <button class="btn-icon delete" data-lt-del="${t.id}" data-lt-label="${esc(t.label)}" title="Delete"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg></button>
                  </td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
          ${types.custom.length ? '' : '<div class="muted small mt">No custom leave types added yet — click <b>+ Add leave type</b> to create one.</div>'}
        </div>

        <div class="card">
          <div class="card-head-bar">
            <div>
              <h3>Sidebar Tabs</h3>
              <div class="sub">Enable or disable LMS tabs for non-admin roles (Employees, Team Leads, and Managers). Admins and the Owner always retain full access to every tab.</div>
            </div>
          </div>
          <div class="table-wrap">
            <table class="policy-table">
              <thead>
                <tr><th>Tab</th><th>Section</th><th>Visibility</th><th style="text-align:right">Enabled</th></tr>
              </thead>
              <tbody>
                ${tabCfg.tabs.map(t => {
                  const on = tabCfg.enabled[t.id] !== false;
                  return `<tr>
                    <td><b>${esc(t.label)}</b></td>
                    <td class="small muted">${esc(t.group)}</td>
                    <td><span class="pill ${on ? 'approved' : 'cancelled'}" data-tab-status="${t.id}">${on ? 'visible' : 'hidden'}</span></td>
                    <td style="text-align:right">
                      <label class="switch" title="Toggle ${esc(t.label)}">
                        <input type="checkbox" data-tab-toggle="${t.id}" ${on ? 'checked' : ''}>
                        <span class="slider"></span>
                      </label>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
          <div class="card-footer-bar">
            <span class="muted small">Changes apply on the user's next page load or refresh.</span>
            <div class="flex">
              <button class="btn btn-ghost" id="tabs-enable-all">Enable all</button>
              <button class="btn btn-primary" id="tabs-save">Save tab settings</button>
            </div>
          </div>
        </div>
      </div>`;

    const openTypeModal = (t) => {
      const isNew = !t;
      t = t || { label: '', annualDays: 5, requiresAdmin: false, color: '#0f766e' };
      const col = safeHex(t.color);
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal"><h3>${isNew ? 'Add leave type' : 'Edit ' + esc(t.label)}</h3>
        <div class="apply-form-grid">
          <div class="field"><label for="lt-label">Label</label><input id="lt-label" value="${esc(t.label)}" placeholder="e.g. Study Leave"></div>
          <div class="field"><label for="lt-days">Annual entitlement (working days)</label><input type="number" id="lt-days" min="0" max="365" value="${t.annualDays}"></div>
          <div class="field"><label>Calendar colour</label>
            <div class="color-swatch-wrap" style="min-height:40px">
              <div class="color-swatch" id="lt-swatch" style="background:${esc(col)}" title="Click to pick a colour">
                <input type="color" id="lt-color" value="${esc(col)}">
              </div>
              <span class="color-swatch-hex" id="lt-hex">${esc(col)}</span>
            </div>
          </div>
          <div class="field"><label>Approval rule</label>
            <div class="policy-modal-check">
              <label class="checkbox-row"><input type="checkbox" id="lt-admin" ${t.requiresAdmin ? 'checked' : ''}>
                Requires Director/CEO approval</label>
            </div>
          </div>
        </div>
        <div class="policy-hint mt">Flat entitlement per calendar year, counted in working days, no carry-forward.</div>
        <div class="card-footer-bar">
          <div></div>
          <div class="flex">
            <button class="btn btn-ghost" id="lt-cancel">Cancel</button>
            <button class="btn btn-primary" id="lt-save">${isNew ? 'Create type' : 'Save changes'}</button>
          </div>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#lt-cancel').onclick = () => wrap.remove();
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      const ltColorInput = wrap.querySelector('#lt-color');
      const ltSwatch = wrap.querySelector('#lt-swatch');
      const ltHex = wrap.querySelector('#lt-hex');
      ltColorInput.oninput = () => { ltSwatch.style.background = ltColorInput.value; ltHex.textContent = ltColorInput.value; };
      wrap.querySelector('#lt-save').onclick = async () => {
        const body = {
          label: wrap.querySelector('#lt-label').value,
          annualDays: Number(wrap.querySelector('#lt-days').value),
          color: ltColorInput.value,
          requiresAdmin: wrap.querySelector('#lt-admin').checked
        };
        try {
          if (isNew) await api('/admin/leave-types', { method: 'POST', body });
          else await api('/admin/leave-types/' + t.id, { method: 'PUT', body });
          toast(isNew ? 'Leave type created.' : 'Leave type updated.', 'success');
          wrap.remove(); me = null; render();
        } catch (e) { toast(e.message, 'error'); }
      };
    };
    document.getElementById('lt-add').onclick = () => openTypeModal(null);
    view.querySelectorAll('[data-lt-edit]').forEach(btn =>
      btn.onclick = () => openTypeModal(types.custom.find(x => x.id === Number(btn.dataset.ltEdit))));
    view.querySelectorAll('[data-lt-del]').forEach(btn => btn.onclick = async () => {
      if (!(await uiConfirm(`Permanently delete "${btn.dataset.ltLabel}"? This cannot be undone.`, { confirmLabel: 'Delete', danger: true }))) return;
      try {
        await api('/admin/leave-types/' + btn.dataset.ltDel, { method: 'DELETE' });
        toast('Leave type deleted.', 'success'); me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    });
    view.querySelectorAll('[data-bi-edit]').forEach(btn => btn.onclick = () => {
      const col = safeHex(btn.dataset.biColor);
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal" style="max-width:440px"><h3>Edit ${esc(btn.dataset.biLabel)}</h3>
        <div class="apply-form-grid">
          <div class="field full"><label for="bi-label">Label</label><input id="bi-label" value="${esc(btn.dataset.biLabel)}"></div>
          <div class="field full"><label>Calendar colour</label>
            <div class="color-swatch-wrap" style="min-height:40px">
              <div class="color-swatch" id="bi-swatch" style="background:${esc(col)}" title="Click to pick a colour">
                <input type="color" id="bi-color" value="${esc(col)}">
              </div>
              <span class="color-swatch-hex" id="bi-hex">${esc(col)}</span>
            </div>
          </div>
        </div>
        <div class="card-footer-bar">
          <div></div>
          <div class="flex">
            <button class="btn btn-ghost" id="bi-cancel">Cancel</button>
            <button class="btn btn-primary" id="bi-save">Save</button>
          </div>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#bi-cancel').onclick = () => wrap.remove();
      wrap.onclick = e => { if (e.target === wrap) wrap.remove(); };
      const biColorInput = wrap.querySelector('#bi-color');
      const biSwatch = wrap.querySelector('#bi-swatch');
      const biHex = wrap.querySelector('#bi-hex');
      biColorInput.oninput = () => { biSwatch.style.background = biColorInput.value; biHex.textContent = biColorInput.value; };
      wrap.querySelector('#bi-save').onclick = async () => {
        try {
          await api('/admin/builtin-leave-types/' + btn.dataset.biEdit, {
            method: 'PUT', body: {
              label: wrap.querySelector('#bi-label').value,
              color: biColorInput.value
            }
          });
          toast('Leave type updated.', 'success'); wrap.remove(); me = null; render();
        } catch (e) { toast(e.message, 'error'); }
      };
    });
    view.querySelectorAll('[data-bi-del]').forEach(btn => btn.onclick = async () => {
      if (!(await uiConfirm(`Permanently delete "${btn.dataset.biLabel}"? Employees will no longer be able to apply for this leave type.`, { confirmLabel: 'Delete', danger: true }))) return;
      try {
        await api('/admin/builtin-leave-types/' + btn.dataset.biDel, { method: 'DELETE' });
        toast('Leave type deleted.', 'success'); me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    });
    document.getElementById('pol-save').onclick = async () => {
      const body = {};
      POLICY_FIELDS.forEach(([k]) => body[k] = Number(document.getElementById('pol-' + k).value));
      try {
        await api('/admin/policy', { method: 'PUT', body });
        toast('Policy updated for all employees.', 'success');
        me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    };
    document.getElementById('pol-reset').onclick = async () => {
      if (!(await uiConfirm('Restore all policy values to the PTO policy document defaults?', { confirmLabel: 'Restore defaults' }))) return;
      try {
        await api('/admin/policy', { method: 'PUT', body: defaults });
        toast('Policy restored to defaults.', 'success');
        me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    };
    view.querySelectorAll('[data-tab-toggle]').forEach(chk => {
      chk.onchange = () => {
        const pill = view.querySelector(`[data-tab-status="${chk.dataset.tabToggle}"]`);
        if (!pill) return;
        pill.className = 'pill ' + (chk.checked ? 'approved' : 'cancelled');
        pill.textContent = chk.checked ? 'visible' : 'hidden';
      };
    });
    document.getElementById('tabs-save').onclick = async () => {
      const enabled = {};
      view.querySelectorAll('[data-tab-toggle]').forEach(chk => {
        enabled[chk.dataset.tabToggle] = chk.checked;
      });
      try {
        await api('/admin/tabs', { method: 'PUT', body: { enabled } });
        toast('Tab visibility settings saved.', 'success');
        me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    };
    document.getElementById('tabs-enable-all').onclick = async () => {
      const enabled = {};
      tabCfg.tabs.forEach(t => { enabled[t.id] = true; });
      try {
        await api('/admin/tabs', { method: 'PUT', body: { enabled } });
        toast('All tabs enabled.', 'success');
        me = null; render();
      } catch (e) { toast(e.message, 'error'); }
    };
  }

  // ---------- admin: reports ----------
  async function pageAdminReports(view, yearArg) {
    const year = yearArg || curYear();
    const data = await api('/admin/report?year=' + year);
    view.innerHTML = `
      <div class="page-head"><div><h2>Reports - ${data.year}</h2>
        <div class="sub">Organisation-wide leave balances and history</div></div>
        <div class="flex">
          <select id="rep-year" class="btn btn-ghost">${[year - 1, year, year + 1].map(y => `<option ${y === year ? 'selected' : ''}>${y}</option>`).join('')}</select>
          <button class="btn btn-ghost" id="btn-export-bal">⬇ Balances CSV</button>
          <button class="btn btn-ghost" id="btn-export-leaves">⬇ Requests CSV</button>
          <button class="btn btn-ghost" id="btn-yearend">Run year-end carry-forward</button>
          <button class="btn btn-primary" id="btn-adjust">Balance adjustment</button>
        </div></div>
      <div class="card table-wrap"><h3>Balances</h3>
        <table><tr><th>Employee</th><th>Role</th><th>Reports to</th><th>AL accrued</th><th>CF</th><th>AL used</th><th>AL avail</th><th>SL left</th><th>Comp</th><th>LOP</th><th>Bradford</th><th></th></tr>
        ${data.rows.map(r => `<tr>
          <td><b>${esc(r.user.name)}</b><div class="small muted">${esc(r.user.email)}</div></td>
          <td>${esc(roleLabel(r.user.role))}</td>
          <td class="small">${esc(r.managerName || '—')}</td>
          <td>${r.balances.annual.accrued}</td>
          <td>${r.balances.annual.carryForward}${r.balances.annual.carryForwardActive ? '' : ' <span class="small muted">(lapsed)</span>'}</td>
          <td>${r.balances.annual.used}</td>
          <td><b>${r.balances.annual.available}</b>${r.balances.annual.advanceUsed ? `<div class="small" style="color:var(--amber);font-weight:600">${r.balances.annual.advanceUsed} advance</div>` : ''}</td>
          <td>${r.balances.sick.available}</td>
          <td>${r.balances.compensatory.available}</td>
          <td>${r.balances.lopTaken}</td>
          <td>${r.bradford > 0 ? `<span class="${r.bradford >= 50 ? 'bradford-high' : ''}" title="Bradford factor (spells² × sick days) — higher = more disruptive absence pattern">${r.bradford}</span>` : '—'}</td>
          <td><button class="btn btn-ghost btn-sm" data-ledger="${r.user.id}" data-name="${esc(r.user.name)}">Ledger</button></td>
        </tr>`).join('')}</table>
        <div class="muted small mt">Bradford factor = spells² × total sick days this year; ≥ 50 (highlighted) suggests a pattern of frequent short absences worth a conversation.</div>
      </div>
      <div class="card table-wrap"><h3>All leave requests</h3>
        ${data.leaves.length ? `<table><tr><th>Employee</th><th>Type</th><th>Dates</th><th>Days</th><th>Status</th><th>Applied</th><th>Decided by</th></tr>
        ${data.leaves.map(l => `<tr>
          <td><b>${esc(l.userName)}</b></td><td class="small">${esc(l.typeLabel)}</td>
          <td class="small">${fmt(l.startDate)}${l.startDate !== l.endDate ? ' – ' + fmt(l.endDate) : ''}</td>
          <td>${l.days}</td><td><span class="pill ${l.status}">${l.status}</span></td>
          <td class="small">${fmtDT(l.createdAt)}</td><td class="small">${esc(l.decidedByName || '—')}</td>
        </tr>`).join('')}</table>` : '<div class="empty">No leave requests yet.</div>'}
      </div>`;

    const download = async (path, filename) => {
      const res = await fetch('/leavems/api' + path, { headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) { toast('Export failed.', 'error'); return; }
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = filename; a.click();
      URL.revokeObjectURL(a.href);
    };
    document.getElementById('rep-year').onchange = (e) => pageAdminReports(view, Number(e.target.value));
    document.getElementById('btn-export-bal').onclick = () => download(`/admin/export/balances?year=${data.year}`, `leave-balances-${data.year}.csv`);
    document.getElementById('btn-export-leaves').onclick = () => download(`/admin/export/leaves?year=${data.year}`, `leave-requests-${data.year}.csv`);

    document.getElementById('btn-yearend').onclick = async () => {
      const fromYear = data.year - 0;
      if (!(await uiConfirm(`Run year-end processing for ${fromYear}?\n\nEach active employee's unused Annual Leave (max 5 days) will be carried forward to ${fromYear + 1}, lapsing 30 June ${fromYear + 1}. Already-processed employees are skipped.`, { confirmLabel: 'Run year-end' }))) return;
      try {
        const r = await api('/admin/yearend', { method: 'POST', body: { fromYear } });
        toast(`Year-end done: carry-forward granted to ${r.processed} employee(s).`, 'success');
        render();
      } catch (e) { toast(e.message, 'error'); }
    };

    view.querySelectorAll('[data-ledger]').forEach(btn => btn.onclick = async () => {
      try {
        const led = await api(`/ledger?userId=${btn.dataset.ledger}&year=${data.year}`);
        const wrap = document.createElement('div');
        wrap.className = 'modal-backdrop';
        wrap.innerHTML = `<div class="modal" style="max-width:680px">
          <h3>Leave ledger — ${esc(btn.dataset.name)} (${data.year})</h3>
          <div class="table-wrap">${ledgerTable(led.entries)}</div>
          <div class="mt"><button class="btn btn-ghost" id="led-close">Close</button></div></div>`;
        document.body.appendChild(wrap);
        wrap.querySelector('#led-close').onclick = () => wrap.remove();
        wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      } catch (e) { toast(e.message, 'error'); }
    });

    document.getElementById('btn-adjust').onclick = () => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<div class="modal"><h3>Balance adjustment</h3>
        <div class="muted small" style="margin-bottom:12px">Use <b>carry-forward</b> to grant AL carried from last year (max 5, lapses 30 June). Use <b>adjustment</b> to correct a balance (positive or negative days).</div>
        <div class="form-grid">
          <div class="field full"><label>Employee</label><select id="adj-user">
            ${data.rows.map(r => `<option value="${r.user.id}">${esc(r.user.name)} — ${esc(r.user.email)}</option>`).join('')}</select></div>
          <div class="field"><label>Kind</label><select id="adj-kind">
            <option value="carry_forward">Carry-forward (AL)</option><option value="adjustment">Adjustment</option></select></div>
          <div class="field"><label>Leave type</label><select id="adj-type">
            <option value="annual">Annual</option><option value="sick">Sick</option></select></div>
          <div class="field"><label>Days (+/−)</label><input type="number" id="adj-days" value="1" step="1"></div>
          <div class="field"><label>Year</label><input type="number" id="adj-year" value="${data.year}"></div>
          <div class="field full"><label>Note</label><input id="adj-note" placeholder="Reason for adjustment"></div>
        </div>
        <div class="mt flex">
          <button class="btn btn-primary" id="adj-save">Apply</button>
          <button class="btn btn-ghost" id="adj-cancel">Cancel</button>
        </div></div>`;
      document.body.appendChild(wrap);
      wrap.querySelector('#adj-cancel').onclick = () => wrap.remove();
      wrap.onclick = (e) => { if (e.target === wrap) wrap.remove(); };
      wrap.querySelector('#adj-save').onclick = async () => {
        try {
          await api('/admin/adjustments', {
            method: 'POST', body: {
              userId: Number(wrap.querySelector('#adj-user').value),
              kind: wrap.querySelector('#adj-kind').value,
              leaveType: wrap.querySelector('#adj-type').value,
              days: Number(wrap.querySelector('#adj-days').value),
              year: Number(wrap.querySelector('#adj-year').value),
              note: wrap.querySelector('#adj-note').value
            }
          });
          toast('Adjustment applied.', 'success'); wrap.remove(); render();
        } catch (e) { toast(e.message, 'error'); }
      };
    };
  }

  render();
})();
