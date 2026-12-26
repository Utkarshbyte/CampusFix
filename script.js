'use strict';
 
// Automatically use relative path on Vercel (same domain) or connect to localhost:8000 if frontend is run separately
const API_BASE = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') && window.location.port !== '8000'
  ? 'http://127.0.0.1:8000'
  : '';
 
// Default world view when no pins or GPS coordinates are available yet
const WORLD_VIEW = [20, 0];
const WORLD_ZOOM = 2;

const LOCATIONS = [
  { name: 'Academic Block A',  weight: 3 },
  { name: 'Academic Block B',  weight: 3 },
  { name: 'Computer Center',   weight: 3 },
  { name: 'Library',           weight: 2 },
  { name: 'Workshop and Labs', weight: 3 },
  { name: 'Canteen',           weight: 1 },
  { name: 'Hostel',            weight: 2 },
  { name: 'Parking and Gates', weight: 1 },
  { name: 'Other / Outdoor',   weight: 1 },
];
 
const STATUSES = ['Reported', 'Assigned', 'In progress', 'Resolved'];
 
/* ---------- small helpers ---------- */
const $ = (sel) => document.querySelector(sel);
const slug = (s) => s.toLowerCase().replace(/\s+/g, '-');
 
function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Handle Supabase's automatic lowercasing of columns
function getCreatedAt(r) {
  return r.createdAt || r.createdat || Date.now();
}
 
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
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}
 
/* ---------- 2. REPORTS DATA ---------- */
let reports = [];

async function loadReports() {
  try {
    const res = await fetch(`${API_BASE}/api/reports`);
    if (!res.ok) throw new Error('Bad response');
    reports = await res.json();
    if ($('#view-issues').classList.contains('is-active')) {
      initMap();
      renderIssues();
    }
    if ($('#view-leaderboard')?.classList.contains('is-active')) {
      renderLeaderboard();
    }
  } catch (err) {
    toast('Could not reach the server. Make sure main.py is running.');
  }
}
 
/* ---------- 3. PRIORITY SCORE ---------- */
function priority(r) {
  const loc = LOCATIONS.find((l) => l.name.toLowerCase() === String(r.location || '').trim().toLowerCase())?.weight ?? 1;
  const created = getCreatedAt(r);
  const hrs = Math.min(Math.max(0, (Date.now() - created) / 3600000), 48);
  const dupes = Math.min(((r.reports ?? 1) - 1) * 2, 10);
  return Math.round((r.severity ?? 2) * 3 + (r.safety ? 5 : 0) + dupes + loc + hrs / 8);
}

function level(p) {
  if (p >= 24) return 'critical';
  if (p >= 16) return 'high';
  if (p >= 10) return 'medium';
  return 'low';
}

function badge(p, lv) {
  return `<span class="badge badge-${lv}">${lv.charAt(0).toUpperCase() + lv.slice(1)} <b>${p}</b></span>`;
}
 
/* ---------- 4a. NAVIGATION ---------- */
function showView(name) {
  const viewId = name === 'fixed' ? 'issues' : name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('is-active', v.id === 'view-' + viewId));
  document.querySelectorAll('.tab').forEach((t) => {
    const active = t.dataset.view === name;
    t.classList.toggle('is-active', active);
    t.setAttribute('aria-selected', String(active));
  });
  if (name === 'report') {
    initReportMap();
    requestAnimationFrame(() => reportMap && reportMap.invalidateSize());
  }
  if (name === 'issues' || name === 'fixed') {
    const heading = $('#issues-heading');
    const statusSel = $('#filter-status');
    if (name === 'fixed') {
      if (heading) heading.textContent = 'Fixed issues';
      if (statusSel) { statusSel.value = 'fixed'; statusSel.hidden = true; }
    } else {
      if (heading) heading.textContent = 'Live issues';
      if (statusSel) {
        statusSel.hidden = false;
        if (statusSel.value === 'fixed') statusSel.value = 'open';
      }
    }
    initMap();
    if (map) map.invalidateSize();
    renderIssues();
    if (!reports.length) loadReports();
    requestAnimationFrame(() => {
      if (!map) return;
      map.invalidateSize();
      if (markerLayer && markerLayer.getLayers().length > 0) fitAllPins({ quiet: true });
    });
  }
  if (name === 'leaderboard') renderLeaderboard();
  window.scrollTo({ top: 0 });
}
// Listen for tab clicks
document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => showView(t.dataset.view));
});
/* ---------- 4b. REPORT FORM ---------- */
let photoData = null;
let reportMap = null;
let reportPin = null;
let selectedLat = null;
let selectedLng = null;
let userCoords = null;

function _getPosition(options) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve([pos.coords.latitude, pos.coords.longitude]),
      (err) => reject(err),
      options
    );
  });
}

async function requestUserCoords() {
  if (!navigator.geolocation) {
    throw new Error('Geolocation not supported. Search your campus or tap the map.');
  }

  // 1. Try high-accuracy GPS (fast on phones)
  try {
    const coords = await _getPosition({ enableHighAccuracy: true, timeout: 5000, maximumAge: 120000 });
    userCoords = coords;
    return coords;
  } catch (err) {
    if (err && err.code === 1) {
      throw new Error('Location permission denied.');
    }
  }

  // 2. Fall back to Wi-Fi / network geolocation (no inaccurate IP guessing)
  try {
    const coords = await _getPosition({ enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
    userCoords = coords;
    return coords;
  } catch (err) {
    if (err && err.code === 1) {
      throw new Error('Location permission denied.');
    }
  }

  throw new Error('Location unavailable on this device. Search your campus or tap the map.');
}

function updatePinReadout(customText) {
  const el = $('#pin-readout');
  const clearBtn = $('#clear-pin-btn');
  if (selectedLat !== null && selectedLng !== null) {
    if (el) {
      el.textContent = `Pin dropped at ${selectedLat.toFixed(5)}, ${selectedLng.toFixed(5)}`;
      el.classList.add('has-pin');
    }
    if (clearBtn) clearBtn.hidden = false;
  } else {
    if (el) {
      el.textContent = customText || 'Search your campus or tap the map to drop a pin';
      el.classList.remove('has-pin');
    }
    if (clearBtn) clearBtn.hidden = true;
  }
}

function clearReportPin(customText) {
  selectedLat = null;
  selectedLng = null;
  if (reportPin && reportMap) {
    reportMap.removeLayer(reportPin);
    reportPin = null;
  }
  updatePinReadout(customText);
}

function setReportPin(lat, lng, { center = false, zoom = 16 } = {}) {
  selectedLat = Number(lat);
  selectedLng = Number(lng);
  updatePinReadout();
  if (!reportMap || typeof L === 'undefined') return;

  const latlng = [selectedLat, selectedLng];
  if (!reportPin) {
    const icon = L.divIcon({
      className: '',
      iconSize: [30, 30],
      iconAnchor: [15, 30],
      html: '<span class="pin pin-report"><i></i></span>',
    });
    reportPin = L.marker(latlng, { icon, draggable: true }).addTo(reportMap);
    reportPin.on('dragend', () => {
      const pos = reportPin.getLatLng();
      selectedLat = pos.lat;
      selectedLng = pos.lng;
      updatePinReadout();
    });
  } else {
    reportPin.setLatLng(latlng);
  }

  if (center) {
    reportMap.setView(latlng, Math.max(reportMap.getZoom(), zoom));
  }
}

function initReportMap() {
  if (reportMap || typeof L === 'undefined' || !$('#report-map')) return;
  reportMap = L.map('report-map').setView(WORLD_VIEW, WORLD_ZOOM);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  }).addTo(reportMap);
  reportMap.on('click', (e) => {
    setReportPin(e.latlng.lat, e.latlng.lng);
  });
}

let colleges = [];

async function loadColleges() {
  try {
    const res = await fetch(`${API_BASE}/api/colleges`);
    if (!res.ok) return;
    colleges = await res.json();
    const sel = $('#college-select');
    const filterSel = $('#filter-college');
    if (sel) {
      const current = sel.value;
      sel.innerHTML = '<option value="">Choose your college</option>' +
        colleges.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}${c.city ? ' (' + esc(c.city) + ')' : ''}</option>`).join('') +
        '<option value="__other__">+ Other college (type name)</option>';
      if (current) sel.value = current;
    }
    if (filterSel) {
      const currentF = filterSel.value || 'all';
      filterSel.innerHTML = '<option value="all">All colleges</option>' +
        colleges.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      filterSel.value = currentF;
    }
  } catch (_) {}
}

function setupForm() {
  const collegeSel = $('#college-select');
  const customWrap = $('#college-custom-wrap');
  collegeSel?.addEventListener('change', () => {
    if (customWrap) customWrap.hidden = collegeSel.value !== '__other__';
  });

  $('#location').innerHTML = '<option value="">Choose a place</option>' +
    LOCATIONS.map((l) => `<option>${esc(l.name)}</option>`).join('');
 
  // Image compression to prevent huge payload crashes
  $('#photo').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    const img = new Image();
    const reader = new FileReader();

    reader.onerror = () => toast('Could not read that image file.');
    img.onerror = () => toast('Unsupported or corrupted image file.');

    reader.onload = () => {
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const MAX_WIDTH = 800;
        const scale = Math.min(1, MAX_WIDTH / img.width);
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));

        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        photoData = canvas.toDataURL('image/jpeg', 0.7);
        $('#photo-preview').src = photoData;
        $('#photo-preview').hidden = false;
        $('#drop-empty').hidden = true;
        const removeBtn = $('#remove-photo-btn');
        if (removeBtn) removeBtn.hidden = false;
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  $('#remove-photo-btn')?.addEventListener('click', () => {
    photoData = null;
    $('#photo').value = '';
    $('#photo-preview').src = '';
    $('#photo-preview').hidden = true;
    $('#drop-empty').hidden = false;
    $('#remove-photo-btn').hidden = true;
  });

  initReportMap();
  updatePinReadout();

  $('#clear-pin-btn')?.addEventListener('click', () => clearReportPin());

  const useLocBtn = $('#use-location-btn');
  useLocBtn?.addEventListener('click', async () => {
    useLocBtn.disabled = true;
    useLocBtn.textContent = 'Locating...';
    try {
      const [lat, lng] = await requestUserCoords();
      initReportMap();
      setReportPin(lat, lng, { center: true, zoom: 17 });
    } catch (err) {
      toast(err.message);
    } finally {
      useLocBtn.disabled = false;
      useLocBtn.textContent = 'Use my location';
    }
  });
 
  const searchInput = $('#map-search-input');
  const searchBtn = $('#map-search-btn');
  async function searchPlace() {
    const q = searchInput.value.trim();
    if (!q) return;
    searchBtn.disabled = true;
    searchBtn.textContent = '...';
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
      if (!res.ok) throw new Error('Search failed');
      const items = await res.json();
      if (!items.length) {
        toast('Place not found. Try a broader name.');
        return;
      }
      const lat = Number(items[0].lat);
      const lng = Number(items[0].lon);
      initReportMap();
      clearReportPin('Centered on search result. Tap the map to drop your exact pin.');
      if (reportMap) {
        reportMap.setView([lat, lng], 16);
        toast('Found! Tap the map to drop your exact pin.');
      }
    } catch (err) {
      toast('Could not search right now.');
    } finally {
      searchBtn.disabled = false;
      searchBtn.textContent = 'Find';
    }
  }
  searchBtn.addEventListener('click', searchPlace);
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); searchPlace(); }
  });

  setupVoice();
  $('#report-form').addEventListener('submit', onSubmit);
}
 
function setupVoice() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('#voice-wrap').hidden = true; return; }
  let rec = null;
  const btn = $('#voice-btn');

  const resetBtn = () => {
    rec = null;
    btn.textContent = 'Speak';
    btn.classList.remove('is-listening');
  };

  btn.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new SR();
    rec.lang = $('#voice-lang').value;
    rec.interimResults = false;
    rec.onresult = (e) => {
      const said = e.results?.[0]?.[0]?.transcript;
      if (!said) return;
      const box = $('#description');
      box.value = (box.value ? box.value + ' ' : '') + said;
    };
    rec.onerror = (e) => {
      const code = e?.error;
      if (code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        toast('Microphone permission denied.');
      } else if (code === 'network') {
        toast('Voice recognition requires an internet connection.');
      } else if (code === 'no-speech') {
        toast('No speech detected. Try again.');
      } else {
        toast('Could not hear that. Try again.');
      }
    };
    rec.onend = resetBtn;
    try {
      rec.start();
      btn.textContent = 'Listening...';
      btn.classList.add('is-listening');
    } catch (err) {
      resetBtn();
      toast('Could not start voice input.');
    }
  });
}
 
async function submitPayload(payload) {
  $('#report-form').hidden = true;
  const box = $('#result');
  box.hidden = false;
  box.innerHTML = '<div class="thinking"><div class="spinner"></div><span>AI is sorting your report...</span></div>';

  const outcome = await createReport(payload);
  if (!outcome.ok) {
    showReportError(outcome.error, payload);
    return;
  }
  if (payload.college_name) loadColleges();
  showResult(outcome.data);
}

async function onSubmit(e) {
  e.preventDefault();
  const description = $('#description').value.trim();
  const location = $('#location').value;
  const room = $('#room').value.trim();
  const err = $('#form-error');
 
  const collegeSel = $('#college-select');
  const collegeVal = collegeSel ? collegeSel.value : '';
  const collegeCustom = $('#college-custom')?.value.trim() || '';
  const college_id = collegeVal && collegeVal !== '__other__' ? collegeVal : null;
  const college_name = collegeVal === '__other__' ? collegeCustom : null;

  if (!college_id && !college_name) {
    err.textContent = 'Select your college or enter its name.';
    return;
  }
  if (description.length < 5) { err.textContent = 'Describe the problem in a few words.'; return; }
  if (!location) { err.textContent = 'Choose where the problem is.'; return; }
  err.textContent = '';

  await submitPayload({
    description,
    location,
    room,
    photo: photoData,
    lat: selectedLat,
    lng: selectedLng,
    college_id,
    college_name,
  });
}
 
async function createReport({ description, location, room, photo, lat, lng, college_id, college_name }) {
  try {
    const res = await fetch(`${API_BASE}/api/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description, location, room, photo, lat, lng, college_id, college_name }),
    });
    if (!res.ok) {
      let detail = `Server returned ${res.status}`;
      try {
        const body = await res.json();
        if (body && body.detail) detail = String(body.detail);
      } catch (_) {}
      throw new Error(detail);
    }
    const data = await res.json();
    await loadReports();
    return { ok: true, data };
  } catch (err) {
    toast('Could not send report. Please try again.');
    return { ok: false, error: err?.message || 'Server not reachable. Ensure main.py is running.' };
  }
}

function showReportError(message, payload) {
  $('#result').innerHTML = `
    <h2>Could not send report</h2>
    <p class="muted">${esc(message)}</p>
    <div class="result-note">Your report details are still saved in the form. You can retry now or go back to edit.</div>
    <div class="result-actions">
      <button type="button" class="btn-secondary" id="retry-submit-btn">Retry</button>
      <button type="button" class="btn-ghost" id="back-to-form-btn">Back to form</button>
    </div>`;
  $('#retry-submit-btn').addEventListener('click', () => submitPayload(payload));
  $('#back-to-form-btn').addEventListener('click', () => {
    $('#result').hidden = true;
    $('#report-form').hidden = false;
  });
}
 
function showResult({ merged, report: r }) {
  const p = priority(r), lv = level(p);
  $('#result').innerHTML = `
    <h2>${merged ? 'Added to an existing report' : 'Report sent: ' + esc(r.id)}</h2>
    <p class="muted">${esc(r.summary)}</p>
    ${merged ? `<div class="result-note">This matches an open issue at ${esc(r.location)}. Instead of a duplicate ticket, your report was added. ${r.reports} students have now reported it, which raises its priority.</div>` : ''}
    <dl class="facts">
      <div><dt>Category</dt><dd>${esc(r.category)}</dd></div>
      <div><dt>Sent to</dt><dd>${esc(r.dept)}</dd></div>
      <div><dt>Severity</dt><dd>${r.severity} of 5</dd></div>
      <div><dt>Safety risk</dt><dd>${r.safety ? 'Yes, flagged urgent' : 'No'}</dd></div>
      <div><dt>Priority</dt><dd>${badge(p, lv)}</dd></div>
    </dl>
    <div class="result-actions">
      <button class="btn-secondary" id="track-btn">Track this issue</button>
      <button class="btn-ghost" id="again-btn">Report another issue</button>
    </div>`;
 
  $('#track-btn').addEventListener('click', () => { showView('issues'); focusIssue(r.id); });
  $('#again-btn').addEventListener('click', resetForm);
}
 
function resetForm() {
  $('#report-form').reset();
  photoData = null;
  const customWrap = $('#college-custom-wrap');
  if (customWrap) customWrap.hidden = true;
  const removePhotoBtn = $('#remove-photo-btn');
  if (removePhotoBtn) removePhotoBtn.hidden = true;
  clearReportPin();
  if (reportMap) {
    reportMap.setView(WORLD_VIEW, WORLD_ZOOM);
    requestAnimationFrame(() => reportMap && reportMap.invalidateSize());
  }
  $('#photo-preview').src = '';
  $('#photo-preview').hidden = true;
  $('#drop-empty').hidden = false;
  $('#result').hidden = true;
  $('#report-form').hidden = false;
}
 
/* ---------- 4c. LIVE ISSUES + MAP ---------- */
let map = null;
let markerLayer = null;
let userLocMarker = null;
const markers = {};
let triedIssuesGeo = false;

function getReportCoords(r) {
  if (r.lat === null || r.lat === undefined || r.lat === '') return null;
  if (r.lng === null || r.lng === undefined || r.lng === '') return null;
  const lat = Number(r.lat);
  const lng = Number(r.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return [lat, lng];
}
 
function initMap() {
  if (map || typeof L === 'undefined') return;
  map = L.map('map').setView(userCoords || WORLD_VIEW, userCoords ? 15 : WORLD_ZOOM);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  markerLayer = L.featureGroup().addTo(map);
}

function fitAllPins({ quiet = false } = {}) {
  if (!map || !markerLayer) return false;
  const layers = markerLayer.getLayers();
  if (layers.length) {
    map.fitBounds(markerLayer.getBounds(), { padding: [40, 40], maxZoom: 17 });
    return true;
  }
  if (userCoords) {
    map.setView(userCoords, 15);
  } else {
    map.setView(WORLD_VIEW, WORLD_ZOOM);
  }
  if (!quiet) toast('No pinned issues to fit.');
  return false;
}
 
function visibleReports() {
  const s = $('#filter-status').value;
  const col = $('#filter-college')?.value || 'all';
  const c = $('#filter-category').value;
  return (reports || [])
    .filter((r) => {
      if (s === 'all') return true;
      if (s === 'open') return r.status !== 'Verified Closed';
      if (s === 'fixed') return r.status === 'Verified Closed';
      return r.status === s;
    })
    .filter((r) => col === 'all' || String(r.college_id ?? '') === col)
    .filter((r) => c === 'all' || r.category === c)
    .sort((a, b) => priority(b) - priority(a));
}
 
function ticketCard(r) {
  const p = priority(r), lv = level(p);
  const created = getCreatedAt(r);
  const hasPin = Boolean(getReportCoords(r));
  const safePhoto = typeof r.photo === 'string' && (r.photo.startsWith('data:image/') || r.photo.startsWith('https://'))
    ? r.photo
    : '';
  return `
  <article class="ticket ${lv === 'critical' && r.status !== 'Resolved' && r.status !== 'Verified Closed' ? 'is-critical' : ''}" data-id="${esc(r.id)}" tabindex="0">
    <div class="ticket-top"><span class="ticket-id">${esc(r.id)}</span>${badge(p, lv)}</div>
    ${safePhoto ? `<div class="ticket-photo"><img src="${esc(safePhoto)}" alt="Report photo" style="width:100%; border-radius:6px; margin:8px 0; max-height:160px; object-fit:cover;" /></div>` : ''}
    <h3>${esc(r.summary)}</h3>
    <div class="ticket-meta">
      <span>${esc(r.location)}${r.room ? ', ' + esc(r.room) : ''}</span>
      <span class="chip">${esc(r.category)}</span>
    </div>
    <div class="ticket-foot" style="justify-content: space-between; width: 100%;">
      <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <span class="chip status-${slug(r.status)}">${esc(r.status)}</span>
        ${!hasPin ? '<span class="chip">No map pin</span>' : ''}
        ${r.reports > 1 ? `<span>${r.reports} reports</span>` : ''}
        <span>${timeAgo(created)}</span>
      </div>
      ${r.status === 'Resolved' ? `
      <div style="display: flex; gap: 6px; margin-top: 8px; width: 100%;">
        <button type="button" class="btn-secondary small verify-btn" style="flex: 1; padding: 6px;" data-id="${esc(r.id)}">Confirm fix (${Math.min(r.verifications || 0, 3)}/3)</button>
        <button type="button" class="btn-ghost small flag-btn" style="padding: 6px;" data-id="${esc(r.id)}">Not fixed</button>
      </div>` : ''}
      ${r.status === 'Verified Closed' ? `
      <div style="display: flex; gap: 6px; margin-top: 8px; width: 100%;">
        <button type="button" class="btn-ghost small flag-btn" style="width: 100%; padding: 6px;" data-id="${esc(r.id)}">Not fixed yet</button>
      </div>` : ''}
    </div>
  </article>`;
}
 
function renderIssues() {
  const list = visibleReports();
  $('#ticket-list').innerHTML = list.length
    ? list.map(ticketCard).join('')
    : '<div class="empty">No issues match these filters.</div>';
 
  if (!markerLayer) return;
  markerLayer.clearLayers();
  Object.keys(markers).forEach((k) => delete markers[k]);
  list.forEach((r) => {
    const coords = getReportCoords(r);
    if (!coords) return;
    const p = priority(r), lv = level(p);
    const icon = L.divIcon({
      className: '', iconSize: [30, 30], iconAnchor: [15, 30], popupAnchor: [0, -28],
      html: `<span class="pin pin-${lv}"><i>${p}</i></span>`,
    });
    const m = L.marker(coords, { icon })
      .bindPopup(`<strong>${esc(r.summary)}</strong><br>${esc(r.location)}${r.room ? ', ' + esc(r.room) : ''}<br>${esc(r.status)}`)
      .addTo(markerLayer);
    m.on('click', () => highlightTicket(r.id));
    markers[r.id] = m;
  });

  const pinCount = markerLayer.getLayers().length;
  const fitBtn = $('#fit-pins-btn');
  if (fitBtn) fitBtn.disabled = pinCount === 0;

  if (pinCount > 0) {
    fitAllPins({ quiet: true });
  } else if (userCoords && map) {
    map.setView(userCoords, 15);
  } else if (map) {
    map.setView(WORLD_VIEW, WORLD_ZOOM);
    if (!triedIssuesGeo && navigator.geolocation) {
      triedIssuesGeo = true;
      requestUserCoords()
        .then((coords) => {
          if (map && markerLayer && markerLayer.getLayers().length === 0) {
            map.setView(coords, 15);
          }
        })
        .catch(() => {});
    }
  }
}
 
function highlightTicket(id) {
  const sid = String(id);
  document.querySelectorAll('.ticket').forEach((t) => t.classList.toggle('is-focus', t.dataset.id === sid));
  const el = document.querySelector(`.ticket[data-id="${CSS.escape(sid)}"]`);
  if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
 
function focusIssue(id) {
  const sid = String(id);
  if (!document.querySelector(`.ticket[data-id="${CSS.escape(sid)}"]`)) {
    const r = (reports || []).find((x) => String(x.id) === sid);
    if ($('#filter-status').value !== 'fixed') {
      $('#filter-status').value = r && r.status === 'Verified Closed' ? 'fixed' : 'open';
    }
    $('#filter-category').value = 'all';
    if ($('#filter-college')) $('#filter-college').value = 'all';
    renderIssues();
  }
  highlightTicket(sid);
  const m = markers[sid];
  if (m && map) {
    map.invalidateSize();
    map.flyTo(m.getLatLng(), 17, { duration: 0.8 });
    m.openPopup();
  } else {
    toast('This report has no map pin.');
  }
}
 
function setupIssues() {
  const catOptions = ["Electrical", "Plumbing and water", "IT and Wi-Fi", "Lab equipment", "Furniture", "Cleanliness", "Civil and structure", "Safety and security", "General"];
  $('#filter-category').innerHTML = '<option value="all">All categories</option>' + catOptions.map((c) => `<option>${esc(c)}</option>`).join('');
  
  $('#filter-status').addEventListener('change', renderIssues);
  $('#filter-college')?.addEventListener('change', renderIssues);
  $('#filter-category').addEventListener('change', renderIssues);

  $('#fit-pins-btn')?.addEventListener('click', () => fitAllPins());
  const myLocBtn = $('#my-loc-btn');
  myLocBtn?.addEventListener('click', async () => {
    myLocBtn.disabled = true;
    myLocBtn.textContent = 'Locating...';
    try {
      const coords = await requestUserCoords();
      initMap();
      if (map) {
        if (userLocMarker) map.removeLayer(userLocMarker);
        userLocMarker = L.circleMarker(coords, {
          radius: 8,
          color: '#ffffff',
          weight: 2,
          fillColor: '#2446c7',
          fillOpacity: 1,
        }).bindPopup('You are here').addTo(map);
        map.invalidateSize();
        map.flyTo(coords, 16, { duration: 0.8 });
      }
    } catch (err) {
      toast(err.message);
    } finally {
      myLocBtn.disabled = false;
      myLocBtn.textContent = 'My location';
    }
  });
 
  const list = $('#ticket-list');
  list.addEventListener('click', async (e) => {
    // Handle Verify
    const verifyBtn = e.target.closest('.verify-btn');
    if (verifyBtn) {
      e.stopPropagation();
      const origText = verifyBtn.textContent;
      verifyBtn.disabled = true;
      verifyBtn.textContent = '...';
      try {
        const res = await fetch(`${API_BASE}/api/reports/${encodeURIComponent(verifyBtn.dataset.id)}/verify`, { method: 'POST' });
        if (!res.ok) throw new Error('Verify failed');
        const updated = await res.json();
        toast(updated?.status === 'Verified Closed' ? 'Fix confirmed! Moved to Fixed issues.' : 'Fix confirmed!');
        await loadReports();
        renderIssues();
      } catch (err) {
        toast('Error confirming fix.');
      } finally {
        verifyBtn.disabled = false;
        verifyBtn.textContent = origText;
      }
      return;
    }
    // Handle Flag
    const flagBtn = e.target.closest('.flag-btn');
    if (flagBtn) {
      e.stopPropagation();
      if (!confirm('Mark this issue as not fixed yet? Staff will be alerted.')) return;
      const origText = flagBtn.textContent;
      flagBtn.disabled = true;
      flagBtn.textContent = '...';
      try {
        const res = await fetch(`${API_BASE}/api/reports/${encodeURIComponent(flagBtn.dataset.id)}/flag`, { method: 'POST' });
        if (!res.ok) throw new Error('Flag failed');
        toast('Reopened: marked as not fixed yet.');
        await loadReports();
        renderIssues();
      } catch (err) {
        toast('Error reopening issue.');
      } finally {
        flagBtn.disabled = false;
        flagBtn.textContent = origText;
      }
      return;
    }
    // Handle regular ticket click
    const t = e.target.closest('.ticket');
    if (t) focusIssue(t.dataset.id);
  });

  list.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const t = e.target.closest('.ticket');
    if (!t) return;
    e.preventDefault();
    focusIssue(t.dataset.id);
  });
}
 
/* ---------- 4d. LEADERBOARD & COLLEGE PROFILES ---------- */
async function renderLeaderboard() {
  const tbody = $('#leaderboard-body');
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="7" class="muted">Loading college standings...</td></tr>';
  try {
    const res = await fetch(`${API_BASE}/api/leaderboard`);
    if (!res.ok) throw new Error('Bad response');
    const rows = await res.json();
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted">No colleges on the board yet. Submit a report to get started.</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((c) => `
      <tr class="lb-row" data-college-id="${esc(c.id)}" tabindex="0">
        <td><strong>#${c.rank}</strong></td>
        <td>
          <strong>${esc(c.name)}</strong>
          ${c.city ? `<span class="muted small"> · ${esc(c.city)}</span>` : ''}
          ${!c.claimed ? ' <span class="chip">Unclaimed</span>' : ''}
        </td>
        <td><span class="badge badge-medium"><b>${c.points}</b> pts</span></td>
        <td>${c.verified_count ? `${c.on_time_rate}%` : '-'}</td>
        <td>${c.verified_count} / ${c.total_reports}</td>
        <td>${c.avg_fix_hours !== null ? `${c.avg_fix_hours} h` : '-'}</td>
        <td>${c.flag_count ? `<span class="chip overdue">${c.flag_count}</span>` : '0'}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">Could not load leaderboard.</td></tr>';
  }
}

let lastModalTrigger = null;

async function openCollegeProfile(collegeId) {
  const modal = $('#college-modal');
  const title = $('#college-modal-title');
  const sub = $('#college-modal-sub');
  const body = $('#college-profile-body');
  if (!modal) return;

  lastModalTrigger = document.activeElement;
  modal.hidden = false;
  $('#college-close')?.focus();
  title.textContent = 'Loading profile...';
  sub.textContent = '';
  body.innerHTML = '<p class="muted">Fetching college record...</p>';

  try {
    const res = await fetch(`${API_BASE}/api/colleges/${encodeURIComponent(collegeId)}`);
    if (!res.ok) throw new Error('Not found');
    const data = await res.json();
    const c = data.college;
    const s = data.stats;
    const list = data.reports || [];

    title.textContent = c.name;
    sub.textContent = `${c.city ? c.city + ' · ' : ''}Rank #${c.rank} · ${c.claimed ? 'Verified college account' : 'Unclaimed profile'}`;

    const sevLabels = { 5: 'Critical (12h SLA)', 4: 'High (24h SLA)', 3: 'Medium (48h SLA)', 2: 'Low (72h SLA)', 1: 'Minor (72h SLA)' };
    body.innerHTML = `
      <div class="profile-stats">
        <div class="profile-stat"><b>${s.points}</b><span>Points</span></div>
        <div class="profile-stat"><b>${s.verified_count ? s.on_time_rate + '%' : '-'}</b><span>SLA Obedience</span></div>
        <div class="profile-stat"><b>${s.avg_fix_hours !== null ? s.avg_fix_hours + ' h' : '-'}</b><span>Avg Fix Time</span></div>
        <div class="profile-stat"><b>${s.flag_count}</b><span>Not-Fixed Flags</span></div>
      </div>

      <div class="profile-section">
        <h3>SLA Obedience by Severity</h3>
        <div class="table-scroll">
          <table>
            <thead>
              <tr><th>Severity</th><th>Total</th><th>Verified</th><th>On-Time SLA</th><th>Avg Fix</th></tr>
            </thead>
            <tbody>
              ${s.by_severity.map((row) => `
                <tr>
                  <td>${sevLabels[row.severity] || 'Severity ' + row.severity}</td>
                  <td>${row.total}</td>
                  <td>${row.verified}</td>
                  <td>${row.on_time_rate !== null ? row.on_time_rate + '%' : '-'}</td>
                  <td>${row.avg_fix_hours !== null ? row.avg_fix_hours + ' h' : '-'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="profile-section">
        <h3>Recent Issues (${list.length})</h3>
        <div class="profile-issues">
          ${list.length ? list.map((r) => `
            <div class="profile-issue-row">
              <div>
                <strong>${esc(r.summary)}</strong>
                <span class="muted small">${esc(r.location)}${r.room ? ', ' + esc(r.room) : ''} · Severity ${r.severity || 2}</span>
              </div>
              <span class="chip status-${slug(r.status)}">${esc(r.status)}</span>
            </div>
          `).join('') : '<p class="muted small">No issues reported yet.</p>'}
        </div>
      </div>
    `;
  } catch (err) {
    title.textContent = 'College Profile';
    body.innerHTML = '<p class="muted">Could not load this college profile.</p>';
  }
}

function setupLeaderboard() {
  $('#refresh-lb-btn')?.addEventListener('click', renderLeaderboard);
  $('#leaderboard-body')?.addEventListener('click', (e) => {
    const row = e.target.closest('.lb-row');
    if (row) openCollegeProfile(row.dataset.collegeId);
  });
  $('#leaderboard-body')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.lb-row');
    if (!row) return;
    e.preventDefault();
    openCollegeProfile(row.dataset.collegeId);
  });

  const modal = $('#college-modal');
  const close = () => {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if (window.location.hash.startsWith('#college=')) {
      history.replaceState(null, '', window.location.pathname + window.location.search + '#leaderboard');
    }
    if (lastModalTrigger && typeof lastModalTrigger.focus === 'function') {
      lastModalTrigger.focus();
      lastModalTrigger = null;
    }
  };
  $('#college-close')?.addEventListener('click', close);
  $('#college-backdrop')?.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && !modal.hidden) close();
  });
  modal?.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || modal.hidden) return;
    const focusables = Array.from(
      modal.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
    ).filter((el) => !el.hidden && el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}
 
/* ---------- 5. THEME ---------- */
function applyTheme(dark) {
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  localStorage.setItem('campusfix-theme', dark ? 'dark' : 'light');
}

function setupTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  applyTheme(isDark);
  const toggle = () => applyTheme(document.documentElement.getAttribute('data-theme') !== 'dark');
  $('#theme-toggle')?.addEventListener('click', toggle);
}

/* ---------- START ---------- */
(async function start() {
  setupTheme();
  setupForm();
  setupIssues();
  setupLeaderboard();

  const hash = window.location.hash || '';
  if (hash === '#leaderboard') {
    showView('leaderboard');
  } else if (hash.startsWith('#college=')) {
    const cid = decodeURIComponent(hash.slice('#college='.length));
    showView('leaderboard');
    if (cid) openCollegeProfile(cid);
  }

  await Promise.all([loadColleges(), loadReports()]);
})();