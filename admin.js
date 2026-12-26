'use strict';

const API_BASE = '';
const TOKEN_KEY = 'campusfix-admin-token';
const STATUSES = ['Reported', 'Assigned', 'In progress', 'Resolved'];
const SLA_HOURS = { critical: 12, high: 24, medium: 48, low: 72 };
const WEIGHTS = {
  'Academic Block A': 3,
  'Academic Block B': 3,
  'Computer Center': 3,
  'Library': 2,
  'Workshop and Labs': 3,
  'Canteen': 1,
  'Hostel': 2,
  'Parking and Gates': 1,
};

const $ = (sel) => document.querySelector(sel);
function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function getCreatedAt(r) { return r.createdAt || r.createdat || Date.now(); }
function getResolvedAt(r) { return r.resolvedAt || r.resolvedat || null; }
function timeAgo(ms) {
  if (!ms) return '';
  const mins = Math.max(1, Math.round((Date.now() - ms) / 60000));
  if (mins < 60) return mins + ' min ago';
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return hrs + ' h ago';
  return Math.round(hrs / 24) + ' days ago';
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2800);
}

function priority(r) {
  const w = WEIGHTS[r.location] ?? 1;
  const hrs = Math.min(Math.max(0, (Date.now() - getCreatedAt(r)) / 3600000), 48);
  const dupes = Math.min(((r.reports ?? 1) - 1) * 2, 10);
  return Math.round((r.severity ?? 2) * 3 + (r.safety ? 5 : 0) + dupes + w + hrs / 8);
}
function level(p) {
  if (p >= 24) return 'critical';
  if (p >= 16) return 'high';
  if (p >= 10) return 'medium';
  return 'low';
}
function isOverdue(r) {
  if (r.status === 'Resolved' || r.status === 'Verified Closed') return false;
  return (Date.now() - getCreatedAt(r)) / 3600000 > SLA_HOURS[level(priority(r))];
}
function badge(p, lv) {
  return `<span class="badge badge-${lv}">${lv.charAt(0).toUpperCase() + lv.slice(1)} <b>${p}</b></span>`;
}

/* ---------- Theme ---------- */
function setupTheme() {
  const toggle = () => {
    const dark = document.documentElement.getAttribute('data-theme') !== 'dark';
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    localStorage.setItem('campusfix-theme', dark ? 'dark' : 'light');
  };
  $('#theme-toggle')?.addEventListener('click', toggle);
}

/* ---------- Auth & Session ---------- */
let currentCollege = null;
let reports = [];

function getToken() { return localStorage.getItem(TOKEN_KEY); }
function setToken(t) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}

function showAuth() {
  $('#auth-view').classList.add('is-active');
  $('#admin-view').classList.remove('is-active');
  $('#logout-btn').hidden = true;
}

function showAdmin() {
  $('#auth-view').classList.remove('is-active');
  $('#admin-view').classList.add('is-active');
  $('#logout-btn').hidden = false;
}

async function loadCollegeQueue() {
  const token = getToken();
  if (!token || !currentCollege) return;
  try {
    const [qRes, pRes] = await Promise.all([
      fetch(`${API_BASE}/api/admin/reports`, { headers: { Authorization: `Bearer ${token}` } }),
      fetch(`${API_BASE}/api/colleges/${encodeURIComponent(currentCollege.id)}`),
    ]);
    if (qRes.status === 401) {
      setToken(null);
      currentCollege = null;
      showAuth();
      toast('Session expired. Please sign in again.');
      return;
    }
    if (!qRes.ok) throw new Error('Failed to load queue');
    reports = await qRes.json();
    const profile = pRes.ok ? await pRes.json() : null;
    renderAdminDashboard(profile);
  } catch (err) {
    toast('Could not load college queue.');
  }
}

function renderAdminDashboard(profile) {
  $('#admin-college-name').textContent = currentCollege.name;
  const stats = profile?.stats;
  $('#admin-college-meta').textContent = stats
    ? `${currentCollege.city ? currentCollege.city + ' · ' : ''}Rank #${stats.rank} · ${stats.points} pts · ${stats.verified_count ? stats.on_time_rate + '% On-Time SLA' : 'No verified fixes yet'}`
    : (currentCollege.city || currentCollege.email);

  const open = reports.filter((r) => r.status !== 'Resolved' && r.status !== 'Verified Closed');
  const critical = open.filter((r) => level(priority(r)) === 'critical');
  const resolved = reports.filter((r) => (r.status === 'Resolved' || r.status === 'Verified Closed') && getResolvedAt(r));
  const avg = resolved.length
    ? resolved.reduce((sum, r) => sum + (getResolvedAt(r) - getCreatedAt(r)) / 3600000, 0) / resolved.length
    : 0;

  $('#stats').innerHTML = `
    <div class="stat"><span class="stat-num">${open.length}</span><span class="stat-label">Open issues</span></div>
    <div class="stat ${critical.length ? 'is-alert' : ''}"><span class="stat-num">${critical.length}</span><span class="stat-label">Critical right now</span></div>
    <div class="stat"><span class="stat-num">${avg ? avg.toFixed(1) + ' h' : '—'}</span><span class="stat-label">Average time to fix</span></div>
    <div class="stat"><span class="stat-num">${stats ? stats.points : 0}</span><span class="stat-label">Leaderboard points</span></div>`;

  const counts = {};
  open.forEach((r) => { counts[r.category] = (counts[r.category] || 0) + 1; });
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const max = rows.length ? rows[0][1] : 1;
  $('#bars').innerHTML = rows.length
    ? rows.map(([name, n]) => `
        <div class="bar-row"><span>${esc(name)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${(n / max) * 100}%"></div></div><b>${n}</b></div>`).join('')
    : '<p class="muted">Nothing open. Good news.</p>';

  const groups = {};
  reports.forEach((r) => {
    const key = r.location + '|' + r.category;
    groups[key] = groups[key] || { location: r.location, category: r.category, n: 0 };
    groups[key].n += 1;
  });
  const hot = Object.values(groups).filter((g) => g.n >= 2).sort((a, b) => b.n - a.n);
  $('#hotspots').innerHTML = hot.length
    ? hot.map((g) => `<div class="hot"><strong>${esc(g.location)}: ${esc(g.category)}</strong>
        <span>${g.n} separate tickets. Check root cause.</span></div>`).join('')
    : '<p class="muted">No repeat problems yet.</p>';

  const queue = open.slice().sort((a, b) => priority(b) - priority(a));
  $('#queue-body').innerHTML = queue.length ? queue.map((r) => {
    const p = priority(r), lv = level(p);
    return `<tr>
      <td>${badge(p, lv)}</td>
      <td class="issue-cell"><strong>${esc(r.summary)}</strong><span class="muted small">${esc(r.id)}, ${timeAgo(getCreatedAt(r))}</span></td>
      <td>${esc(r.location)}${r.room ? ', ' + esc(r.room) : ''}</td>
      <td>${esc(r.dept)}</td>
      <td>${r.reports || 1}</td>
      <td>
        <select data-id="${esc(r.id)}" aria-label="Status for ${esc(r.id)}">
          ${STATUSES.map((s) => `<option ${s === r.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
        ${isOverdue(r) ? '<span class="chip overdue">Overdue</span>' : ''}
      </td></tr>`;
  }).join('') : '<tr><td colspan="6" class="muted">The queue is empty for your college.</td></tr>';
}

function setupAuthForms() {
  const tabLogin = $('#tab-login');
  const tabReg = $('#tab-register');
  const loginForm = $('#login-form');
  const regForm = $('#register-form');

  tabLogin.addEventListener('click', () => {
    loginForm.hidden = false; regForm.hidden = true;
    tabLogin.className = 'btn-secondary small';
    tabReg.className = 'btn-ghost small';
  });
  tabReg.addEventListener('click', () => {
    loginForm.hidden = true; regForm.hidden = false;
    tabReg.className = 'btn-secondary small';
    tabLogin.className = 'btn-ghost small';
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    err.textContent = '';
    const email = $('#login-email').value.trim();
    const password = $('#login-password').value;
    if (!email || !password) { err.textContent = 'Enter email and password.'; return; }

    $('#login-btn').disabled = true;
    try {
      const res = await fetch(`${API_BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Sign in failed');
      setToken(data.token);
      currentCollege = data.college;
      showAdmin();
      await loadCollegeQueue();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      $('#login-btn').disabled = false;
    }
  });

  regForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#reg-error');
    err.textContent = '';
    const name = $('#reg-name').value.trim();
    const city = $('#reg-city').value.trim();
    const telegram_chat_id = $('#reg-tg').value.trim();
    const email = $('#reg-email').value.trim();
    const password = $('#reg-password').value;

    if (!name || !email || password.length < 6) {
      err.textContent = 'College name, official email, and 6+ char password are required.';
      return;
    }

    $('#reg-btn').disabled = true;
    try {
      const res = await fetch(`${API_BASE}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, city, telegram_chat_id, email, password }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Registration failed');
      setToken(data.token);
      currentCollege = data.college;
      showAdmin();
      await loadCollegeQueue();
      toast('College account created!');
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      $('#reg-btn').disabled = false;
    }
  });

  $('#logout-btn').addEventListener('click', () => {
    setToken(null);
    currentCollege = null;
    reports = [];
    showAuth();
    toast('Signed out');
  });

  $('#refresh-admin-btn').addEventListener('click', loadCollegeQueue);

  $('#queue-body').addEventListener('change', async (e) => {
    const sel = e.target.closest('select');
    if (!sel) return;
    const token = getToken();
    const id = sel.dataset.id;
    const status = sel.value;
    const payload = { status };
    if (status === 'Resolved') payload.resolvedAt = Date.now();

    try {
      const res = await fetch(`${API_BASE}/api/reports/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.detail || 'Update failed');
      }
      toast(status === 'Resolved' ? `${id} marked Resolved — sent to students to confirm` : `${id} updated to ${status}`);
      await loadCollegeQueue();
    } catch (err) {
      toast(err.message);
      await loadCollegeQueue();
    }
  });
}

(async function init() {
  setupTheme();
  setupAuthForms();
  const token = getToken();
  if (!token) {
    showAuth();
    return;
  }
  try {
    const res = await fetch(`${API_BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error('Invalid session');
    const data = await res.json();
    currentCollege = data.college;
    showAdmin();
    await loadCollegeQueue();
  } catch (_) {
    setToken(null);
    showAuth();
  }
})();
