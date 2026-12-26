'use strict';

const API_BASE = '';
const TOKEN_KEY = 'campusfix-admin-token';
const STATUSES = ['Reported', 'Assigned', 'In progress', 'Resolved'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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
  const sla = r.sla_hours ?? (r.safety || r.severity >= 5 ? 12 : r.severity === 4 ? 24 : r.severity === 3 ? 48 : 72);
  return (Date.now() - getCreatedAt(r)) / 3600000 > sla;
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
let currentProfile = null;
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
  const settingsBtn = $('#admin-settings-btn');
  if (settingsBtn) settingsBtn.hidden = true;
}

function showAdmin() {
  $('#auth-view').classList.remove('is-active');
  $('#admin-view').classList.add('is-active');
  $('#logout-btn').hidden = false;
  const settingsBtn = $('#admin-settings-btn');
  if (settingsBtn) settingsBtn.hidden = false;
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
    currentProfile = pRes.ok ? await pRes.json() : null;
    renderAdminDashboard(currentProfile);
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
    <div class="stat"><span class="stat-num">${avg ? avg.toFixed(1) + ' h' : '-'}</span><span class="stat-label">Average time to fix</span></div>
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

  const filterVal = $('#admin-status-filter')?.value || 'open';
  const filtered = reports.filter((r) => {
    if (filterVal === 'open') return r.status !== 'Resolved' && r.status !== 'Verified Closed';
    if (filterVal === 'resolved') return r.status === 'Resolved';
    if (filterVal === 'closed') return r.status === 'Verified Closed';
    return true;
  });

  const queue = filtered.slice().sort((a, b) => priority(b) - priority(a));
  $('#queue-body').innerHTML = queue.length ? queue.map((r) => {
    const p = priority(r), lv = level(p);
    const verifText = r.status === 'Resolved' ? `<span class="chip">${r.verifications ?? 0}/3 confirmed</span>` : '';
    const flagText = r.flag_count > 0 ? `<span class="chip overdue">${r.flag_count} flag${r.flag_count > 1 ? 's' : ''}</span>` : '';
    const statusControl = r.status === 'Verified Closed'
      ? '<span class="chip">Verified Closed</span>'
      : `<select data-id="${esc(r.id)}" aria-label="Status for ${esc(r.id)}">
          ${STATUSES.map((s) => `<option ${s === r.status ? 'selected' : ''}>${s}</option>`).join('')}
        </select>`;
    return `<tr class="lb-row" data-id="${esc(r.id)}">
      <td>${badge(p, lv)}</td>
      <td class="issue-cell"><strong>${esc(r.summary)}</strong><span class="muted small">${esc(r.id)}, ${timeAgo(getCreatedAt(r))}</span></td>
      <td>${esc(r.location)}${r.room ? ', ' + esc(r.room) : ''}</td>
      <td>${esc(r.dept)}</td>
      <td>${r.reports || 1}</td>
      <td>
        ${statusControl}
        ${verifText}
        ${flagText}
        ${isOverdue(r) ? '<span class="chip overdue">Overdue</span>' : ''}
      </td></tr>`;
  }).join('') : '<tr><td colspan="6" class="muted">No matching tickets in this view.</td></tr>';
}

function isSafePhotoUrl(url) {
  if (typeof url !== 'string') return false;
  return url.startsWith('data:image/') || url.startsWith('https://');
}

function openTicketModal(id) {
  const r = reports.find((item) => item.id === id);
  if (!r) return;
  const modal = $('#ticket-modal');
  $('#ticket-modal-title').textContent = r.summary || 'Ticket Details';
  $('#ticket-modal-sub').textContent = `${r.id} · ${r.status} · ${timeAgo(getCreatedAt(r))}`;

  const coords = r.lat != null && r.lng != null
    ? `${Number(r.lat).toFixed(5)}, ${Number(r.lng).toFixed(5)}`
    : 'Not pinned';
  const photoHtml = isSafePhotoUrl(r.photo)
    ? `<div style="margin-top:14px;"><img src="${esc(r.photo)}" alt="Issue photo" style="width:100%; max-height:280px; object-fit:cover; border-radius:10px; border:1px solid var(--line);"></div>`
    : '';

  $('#ticket-modal-body').innerHTML = `
    <p style="margin-bottom:14px;">${esc(r.description || 'No additional description provided.')}</p>
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px;">
      <div class="profile-stat"><span>Category</span><strong>${esc(r.category || '-')}</strong></div>
      <div class="profile-stat"><span>Severity</span><strong>${esc(r.severity ?? '-')}/5</strong></div>
      <div class="profile-stat"><span>Safety risk</span><strong>${r.safety ? 'Yes' : 'No'}</strong></div>
      <div class="profile-stat"><span>Verifications</span><strong>${r.verifications ?? 0}/3</strong></div>
      <div class="profile-stat"><span>Flags</span><strong>${r.flag_count ?? 0}</strong></div>
      <div class="profile-stat"><span>Coordinates</span><strong>${esc(coords)}</strong></div>
    </div>
    ${photoHtml}
  `;
  modal.hidden = false;
}

function renderServiceRows(items) {
  const list = $('#admin-service-list');
  list.innerHTML = items.map((item) => {
    const cls = item.ok === true ? 'is-ok' : item.ok === false ? 'is-fail' : 'is-pending';
    const label = item.ok === true ? (item.latency_ms != null ? `OK (${item.latency_ms}ms)` : 'Configured') : item.ok === false ? 'Issue' : 'Checking';
    return `<div class="service-row">
      <div><strong>${esc(item.name)}</strong><span class="muted small" data-detail>${esc(item.detail)}</span></div>
      <span class="service-pill ${cls}">${esc(label)}</span>
    </div>`;
  }).join('');
}

async function openSettingsModal() {
  if (!currentCollege) return;
  const emailNote = $('#settings-email-note');
  if (emailNote) {
    emailNote.textContent = currentCollege.email
      ? `Urgent issues are emailed to ${currentCollege.email}.`
      : 'Urgent issues automatically email your registered address.';
  }
  $('#settings-city').value = currentCollege.city || '';
  $('#settings-tg').value = currentCollege.telegram_chat_id || '';
  $('#settings-error').textContent = '';
  const tgBox = $('#tg-connect-box');
  if (tgBox) tgBox.hidden = true;
  $('#settings-modal').hidden = false;

  try {
    const res = await fetch(`${API_BASE}/api/health`);
    if (!res.ok) throw new Error('Health check unavailable');
    const h = await res.json();
    renderServiceRows([
      { name: 'API', ok: h.status === 'ok', detail: h.app || 'FastAPI' },
      { name: 'Database', ok: !!h.db_configured, detail: h.db_configured ? 'Supabase configured' : 'Not configured' },
      { name: 'Gemini AI', ok: !!h.ai_configured, detail: h.ai_configured ? `Model: ${h.ai_model || 'configured'}` : 'Not configured' },
      { name: 'Email', ok: !!h.email_configured, detail: h.email_configured ? h.email_provider : 'RESEND_API_KEY or SMTP missing' },
      { name: 'Telegram', ok: !!h.telegram_configured, detail: h.telegram_configured ? 'Bot token configured' : 'TELEGRAM_BOT_TOKEN missing' },
    ]);
  } catch (err) {
    renderServiceRows([{ name: 'Health Check', ok: false, detail: err.message }]);
  }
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
    tabLogin.setAttribute('aria-selected', 'true');
    tabReg.setAttribute('aria-selected', 'false');
    $('#login-error').textContent = '';
    $('#reg-error').textContent = '';
  });
  tabReg.addEventListener('click', () => {
    loginForm.hidden = true; regForm.hidden = false;
    tabReg.className = 'btn-secondary small';
    tabLogin.className = 'btn-ghost small';
    tabReg.setAttribute('aria-selected', 'true');
    tabLogin.setAttribute('aria-selected', 'false');
    $('#login-error').textContent = '';
    $('#reg-error').textContent = '';
  });

  document.querySelectorAll('.pw-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? 'Hide' : 'Show';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    err.textContent = '';
    const email = $('#login-email').value.trim();
    const password = $('#login-password').value;
    if (!EMAIL_RE.test(email) || !password) { err.textContent = 'Enter a valid email and password.'; return; }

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

    if (name.length < 2 || !EMAIL_RE.test(email) || password.length < 6) {
      err.textContent = 'College name (2+ chars), valid official email, and 6+ char password are required.';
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
    currentProfile = null;
    reports = [];
    $('#login-password').value = '';
    $('#reg-password').value = '';
    showAuth();
    toast('Signed out');
  });

  $('#refresh-admin-btn').addEventListener('click', loadCollegeQueue);
  $('#admin-status-filter')?.addEventListener('change', () => renderAdminDashboard(currentProfile));
  $('#admin-settings-btn')?.addEventListener('click', openSettingsModal);

  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => {
      const m = document.getElementById(el.dataset.closeModal);
      if (m) m.hidden = true;
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const tm = $('#ticket-modal');
      const sm = $('#settings-modal');
      if (tm && !tm.hidden) tm.hidden = true;
      if (sm && !sm.hidden) sm.hidden = true;
    }
  });

  $('#college-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#settings-error');
    err.textContent = '';
    const city = $('#settings-city').value.trim();
    const telegram_chat_id = $('#settings-tg').value.trim();
    const saveBtn = $('#settings-save-btn');
    saveBtn.disabled = true;
    try {
      const res = await fetch(`${API_BASE}/api/auth/college`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getToken()}`,
        },
        body: JSON.stringify({ city, telegram_chat_id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Could not update settings');
      currentCollege = data.college;
      toast('College settings saved');
      await loadCollegeQueue();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      saveBtn.disabled = false;
    }
  });

  $('#tg-connect-btn')?.addEventListener('click', async () => {
    const btn = $('#tg-connect-btn');
    const err = $('#settings-error');
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Preparing...';
    try {
      const res = await fetch(`${API_BASE}/api/auth/telegram/connect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Could not start Telegram connect');
      $('#tg-dm-link').href = data.dm_url;
      $('#tg-group-link').href = data.group_url;
      $('#tg-connect-box').hidden = false;
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
      btn.textContent = '1-Click Connect';
    }
  });

  $('#tg-verify-btn')?.addEventListener('click', async () => {
    const btn = $('#tg-verify-btn');
    const err = $('#settings-error');
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Checking...';
    try {
      const res = await fetch(`${API_BASE}/api/auth/telegram/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Verification failed');
      $('#settings-tg').value = data.telegram_chat_id;
      currentCollege.telegram_chat_id = data.telegram_chat_id;
      $('#tg-connect-box').hidden = true;
      toast(`Telegram connected (${data.chat_label})!`);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify & Save';
    }
  });

  $('#test-services-btn')?.addEventListener('click', async () => {
    const btn = $('#test-services-btn');
    btn.disabled = true;
    renderServiceRows([{ name: 'Running live checks...', ok: null, detail: 'Testing API, Database, AI, Email, Telegram' }]);
    try {
      const res = await fetch(`${API_BASE}/api/health/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Service test failed');
      const labels = { api: 'API', database: 'Database', ai: 'Gemini AI', email: 'Email', telegram: 'Telegram' };
      const items = Object.entries(data).map(([key, val]) => ({
        name: labels[key] || key,
        ok: !!val.ok,
        detail: val.detail || '',
        latency_ms: val.latency_ms,
      }));
      renderServiceRows(items);
    } catch (ex) {
      renderServiceRows([{ name: 'Service Test', ok: false, detail: ex.message }]);
    } finally {
      btn.disabled = false;
    }
  });

  $('#queue-body').addEventListener('click', (e) => {
    if (e.target.closest('select')) return;
    const row = e.target.closest('tr[data-id]');
    if (row) openTicketModal(row.dataset.id);
  });

  $('#queue-body').addEventListener('change', async (e) => {
    const sel = e.target.closest('select');
    if (!sel) return;
    const token = getToken();
    const id = sel.dataset.id;
    const status = sel.value;
    const payload = { status };
    if (status === 'Resolved') payload.resolvedAt = Date.now();

    sel.disabled = true;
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
      toast(status === 'Resolved' ? `${id} marked Resolved, sent to students to confirm` : `${id} updated to ${status}`);
      await loadCollegeQueue();
    } catch (err) {
      toast(err.message);
      await loadCollegeQueue();
    } finally {
      sel.disabled = false;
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
