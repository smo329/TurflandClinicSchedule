'use strict';
/* Turfland Clinic Schedule — vanilla JS SPA, no build step.
   Public views need no login; editors sign in with username + password
   (mapped to synthetic email username@turfland.local in Supabase Auth).
   All data text is rendered via textContent (see el()) — never interpolated
   into innerHTML. */
(function () {

// ---------- tiny DOM helper (textContent only for data) ----------
function el(tag, attrs, children) {
  var node = document.createElement(tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'value') node.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden') node[k] = !!v;
      else node.setAttribute(k, v);
    });
  }
  (children || []).forEach(function (c) {
    if (c === null || c === undefined || c === false) return;
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  });
  return node;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function $(id) { return document.getElementById(id); }

// ---------- date helpers (local dates, YYYY-MM-DD strings) ----------
var DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function parseISO(s) { var p = String(s).slice(0, 10).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
function toISO(d) {
  var m = d.getMonth() + 1, day = d.getDate();
  return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
}
function addDaysISO(iso, n) { var d = parseISO(iso); d.setDate(d.getDate() + n); return toISO(d); }
function mondayOfISO(iso) {
  var d = parseISO(iso); var dow = (d.getDay() + 6) % 7; // Mon=0
  d.setDate(d.getDate() - dow); return toISO(d);
}
function todayISO() { return toISO(new Date()); }
function fmtDate(iso) { if (!iso) return ''; var d = parseISO(iso); return MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear(); }
function fmtShort(iso) { var d = parseISO(iso); return MONTHS[d.getMonth()] + ' ' + d.getDate(); }
function weekdayIdx(iso) { return (parseISO(iso).getDay() + 6) % 7; } // Mon=0..Sun=6

// ---------- state ----------
var cfg = window.TURFLAND_CONFIG || {};
var configReady = cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY &&
  String(cfg.SUPABASE_URL).indexOf('TODO') !== 0 && String(cfg.SUPABASE_ANON_KEY).indexOf('TODO') !== 0;
var sb = null;
var state = {
  view: (function () {
    try {
      var v = new URLSearchParams(window.location.search).get('view');
      return ['week', 'blocks', 'provider', 'coverage'].indexOf(v) !== -1 ? v : 'week';
    } catch (e) { return 'week'; }
  })(),
  people: [], peopleById: {},
  statuses: [], statusById: {},
  settings: {},
  user: null, profile: null,
  weekStart: storedWeek('turfland-week') || mondayOfISO(todayISO()),
  editWeekStart: storedWeek('turfland-edit-week') || storedWeek('turfland-week') || mondayOfISO(todayISO()),
  dismissedSuggestions: {},
  cacheLoaded: false
};
function storedWeek(key) {
  try { var v = window.localStorage.getItem(key); return /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? mondayOfISO(v) : null; }
  catch (e) { return null; }
}
function storeWeek(key, val) { try { window.localStorage.setItem(key, val); } catch (e) {} }
var TEAMS = ['Pink', 'Green', 'Red', 'Blue', 'Purple'];
var TYPES = ['Resident', 'Faculty', 'APP', 'Social Work', 'PharmD', 'Other'];
var OUTAGES_FALLBACK = 'https://bit.ly/dfcmCoverageFY27';

function isEditor() { return !!(state.profile && state.profile.active); }
function isAdmin() { return isEditor() && state.profile.role === 'admin'; }
function outagesUrl() { return state.settings.outages_url || OUTAGES_FALLBACK; }

function showMessage(text, kind) {
  var b = $('global-message');
  if (!text) { b.hidden = true; return; }
  b.hidden = false;
  b.className = 'banner' + (kind ? ' banner-' + kind : '');
  b.textContent = text;
}
function errText(e) { return (e && (e.message || e.error_description || e.code)) ? String(e.message || e.error_description || e.code) : String(e || 'Unknown error'); }

// ---------- status / clinic-total logic ----------
function componentsOf(status) {
  if (!status) return [];
  if (Array.isArray(status.components) && status.components.length) return status.components.map(function (c) { return String(c).trim(); });
  return String(status.name || '').split(',').map(function (c) { return c.trim(); }).filter(Boolean);
}
function hasComponent(status, names) {
  var comps = componentsOf(status).map(function (c) { return c.toLowerCase(); });
  return names.some(function (n) { return comps.indexOf(n.toLowerCase()) !== -1; });
}
var CLINIC_EXCLUSIONS = ['Admin', 'Preceptor', 'Out', 'Inpatient', 'Polk Dalton', 'Shadow/Orient', 'Holiday', 'HOLIDAY', 'FAO'];
function countsInClinicTotal(person, status) {
  if (!person || !status) return false;
  if (person.type === 'Resident') return hasComponent(status, ['Clinic', 'Same Day Clinic']);
  if (person.type === 'Faculty' || person.type === 'APP') {
    // clinic-type statuses, excluding by component (settled definition)
    return !hasComponent(status, CLINIC_EXCLUSIONS);
  }
  return false;
}
function isClinicStatus(status) { return hasComponent(status, ['Clinic', 'Same Day Clinic']); }
function isAbsenceStatus(status) {
  // Derived absences come from Out only. FAO half-days carry no absence date
  // and must not create or extend an absence row (Skyler, Dec 22, 2026).
  return hasComponent(status, ['Out']);
}
var ABSENCE_NOTES = ['Holiday', 'Out- CME', 'Out- Vacation Leave', 'Out- Funeral Leave', 'Out- Bonus Day'];
function absenceNoteSelect(current, label) {
  var sel = el('select', { 'aria-label': label });
  sel.appendChild(el('option', { value: '', text: '— Select note —' }));
  var opts = ABSENCE_NOTES.slice();
  var cur = (current || '').trim();
  if (/^holidays?$/i.test(cur)) cur = 'Holiday';
  if (cur && opts.indexOf(cur) === -1) opts.push(cur); // keep legacy note selectable
  opts.forEach(function (o) { sel.appendChild(el('option', { value: o, text: o })); });
  sel.value = cur;
  return sel;
}
function absenceReason(statusesForPerson) {
  var hasFao = statusesForPerson.some(function (s) { return hasComponent(s, ['FAO']); });
  return hasFao ? 'FAO' : 'OUT';
}
// Collapse [{date,half}] into continuous runs, e.g. "Feb 8 PM–Feb 10 AM",
// "Feb 11–12 All Day", "Feb 25 AM" (dates within one week)
function collapseAbsenceDates(entries, weekStart) {
  var slots = [];
  var seen = {};
  entries.forEach(function (e) {
    var key = e.date + '|' + e.half;
    if (!seen[key]) { seen[key] = true; slots.push(e); }
  });
  slots.sort(function (a, b) {
    return a.date === b.date ? (a.half === 'AM' ? -1 : 1) : (a.date < b.date ? -1 : 1);
  });
  function nextSlot(e) {
    return e.half === 'AM' ? { date: e.date, half: 'PM' }
                           : { date: addDaysISO(e.date, 1), half: 'AM' };
  }
  var parts = [];
  var i = 0;
  while (i < slots.length) {
    var j = i;
    while (j + 1 < slots.length) {
      var n = nextSlot(slots[j]);
      if (n.date === slots[j + 1].date && n.half === slots[j + 1].half) j++;
      else break;
    }
    var a = slots[i], b = slots[j];
    if (a.date === b.date && a.half === 'AM' && b.half === 'PM') {
      parts.push(fmtShort(a.date) + ' All Day');
    } else if (a.half === 'AM' && b.half === 'PM') {
      parts.push(fmtShort(a.date) + '–' + fmtShort(b.date).replace(/^[A-Za-z]+ /, '') + ' All Day');
    } else if (i === j) {
      parts.push(fmtShort(a.date) + ' ' + a.half);
    } else {
      parts.push(fmtShort(a.date) + ' ' + a.half + '–' + fmtShort(b.date) + ' ' + b.half);
    }
    i = j + 1;
  }
  void weekStart;
  return parts.join(', ');
}
function personName(id, raw) {
  if (id && state.peopleById[id]) return state.peopleById[id].display_name;
  return raw || '(unknown)';
}
function sortPeople(a, b) {
  var ao = a.sort_order == null ? 9999 : a.sort_order, bo = b.sort_order == null ? 9999 : b.sort_order;
  if (ao !== bo) return ao - bo;
  return String(a.sort_name || a.display_name).localeCompare(String(b.sort_name || b.display_name));
}
function personActiveInWeek(p, weekStart) {
  var weekEnd = addDaysISO(weekStart, 4);
  if (p.start_date && p.start_date > weekEnd) return false;
  if (p.end_date && p.end_date < weekStart) return false;
  return true;
}

// ---------- data loading (cached reference data) ----------
function loadReferenceData() {
  return Promise.all([
    sb.from('people').select('*').order('sort_order', { ascending: true }).limit(1000),
    sb.from('statuses').select('*').order('sort_order', { ascending: true }).limit(1000),
    sb.from('settings').select('*').limit(200)
  ]).then(function (res) {
    res.forEach(function (r) { if (r.error) throw r.error; });
    state.people = (res[0].data || []).slice().sort(sortPeople);
    state.peopleById = {};
    state.people.forEach(function (p) { state.peopleById[p.id] = p; });
    state.statuses = res[1].data || [];
    state.statusById = {};
    state.statuses.forEach(function (s) { state.statusById[s.id] = s; });
    state.settings = {};
    (res[2].data || []).forEach(function (r) { state.settings[r.key] = r.value; });
    if (state.settings.site_title) {
      document.title = state.settings.site_title;
      $('site-title').textContent = state.settings.site_title;
    }
    state.cacheLoaded = true;
  });
}
// Supabase caps every response at 1,000 rows no matter what limit() asks for,
// so any query that can pass 1,000 rows must page through with range().
function fetchAllRows(makeQuery) {
  var rows = [];
  function page(offset) {
    return makeQuery().range(offset, offset + 999).then(function (r) {
      if (r.error) throw r.error;
      var batch = r.data || [];
      rows = rows.concat(batch);
      return batch.length === 1000 ? page(offset + 1000) : rows;
    });
  }
  return page(0);
}
function fetchAssignments(startISO, endISO, personId) {
  return fetchAllRows(function () {
    var q = sb.from('assignments').select('*').gte('date', startISO).lte('date', endISO)
      .order('date').order('person_id').order('half');
    if (personId) q = q.eq('person_id', personId);
    return q;
  });
}
function assignmentMap(rows) {
  var map = {};
  rows.forEach(function (a) { map[a.person_id + '|' + a.date + '|' + a.half] = a; });
  return map;
}

// ---------- auth ----------
function renderAuth() {
  var area = $('auth-area'); clear(area);
  if (!configReady) { area.appendChild(el('span', { text: 'Setup pending' })); return; }
  if (state.user && state.profile) {
    var wrap = el('span', { class: 'nav-menu-wrap account-wrap' });
    var menu = el('div', { class: 'nav-menu', role: 'menu' });
    menu.appendChild(el('button', { type: 'button', role: 'menuitem', class: 'nav-menu-item',
      onclick: function () { state.view = 'account'; showMessage(''); renderNav(); renderView(); } },
      ['Account settings']));
    menu.appendChild(el('button', { type: 'button', role: 'menuitem', class: 'nav-menu-item',
      onclick: signOut }, ['Sign out']));
    var toggle = el('button', { type: 'button', class: 'secondary account-toggle',
      'aria-haspopup': 'true', 'aria-expanded': 'false',
      onclick: function (ev) {
        ev.stopPropagation();
        var open = wrap.classList.toggle('open');
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      } },
      [(state.profile.display_name || state.profile.username) + ' (' + state.profile.role + ') ▾']);
    wrap.appendChild(toggle);
    wrap.appendChild(menu);
    area.appendChild(wrap);
    document.addEventListener('click', function closeAcct() {
      wrap.classList.remove('open');
      document.removeEventListener('click', closeAcct);
    });
  } else if (state.user && !state.profile) {
    area.appendChild(el('span', { text: 'Signed in — no active editor profile.' }));
    area.appendChild(el('button', { class: 'secondary', type: 'button', onclick: signOut }, ['Sign out']));
  } else {
    var userInput = el('input', { type: 'text', placeholder: 'Username or backup email', 'aria-label': 'Username or backup email', autocomplete: 'username', required: true });
    var passInput = el('input', { type: 'password', placeholder: 'Password', 'aria-label': 'Password', autocomplete: 'current-password', required: true });
    var form = el('form', { 'aria-label': 'Editor sign in' }, [userInput, passInput,
      el('button', { type: 'submit' }, ['Editor sign in'])]);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      signIn(userInput.value.trim(), passInput.value);
    });
    form.classList.add('auth-form');
    var toggle = el('button', { class: 'secondary auth-toggle', type: 'button', onclick: function () {
      area.classList.toggle('auth-open');
      if (area.classList.contains('auth-open')) userInput.focus();
    } }, ['Editor sign in']);
    area.appendChild(toggle);
    area.appendChild(form);
  }
}
function signIn(username, password) {
  if (!username || !password) { showMessage('Enter a username and password.', 'warning'); return; }
  var identifier = username.trim().toLowerCase();
  if (identifier.indexOf('@') !== -1) {
    // Backup email: resolve to the account's sign-in email first
    fetch(cfg.SUPABASE_URL + '/functions/v1/manage-editors', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: cfg.SUPABASE_ANON_KEY,
        Authorization: 'Bearer ' + cfg.SUPABASE_ANON_KEY },
      body: JSON.stringify({ action: 'resolve-login', identifier: identifier })
    }).then(function (r) { return r.json(); })
      .then(function (data) { doSignIn((data && data.email) || identifier, password); })
      .catch(function () { doSignIn(identifier, password); });
    return;
  }
  doSignIn(identifier + '@turfland.local', password);
}
function doSignIn(email, password) {
  sb.auth.signInWithPassword({ email: email, password: password }).then(function (r) {
    if (r.error) throw r.error;
    showMessage('Signed in.', 'ok');
    return refreshSession();
  }).catch(function (e) { showMessage('Sign-in failed: ' + errText(e), 'error'); });
}
function signOut() {
  sb.auth.signOut().then(function () {
    state.user = null; state.profile = null;
    applyTheme('uk-blue'); // signed-out always shows the default scheme
    if (['edit', 'people-editor', 'rotations-editor', 'admin', 'changelog', 'account', 'people'].indexOf(state.view) !== -1) state.view = 'week';
    renderAuth(); renderNav(); renderView();
    showMessage('Signed out.', 'ok');
  });
}
function loadProfile() {
  if (!state.user) { state.profile = null; return Promise.resolve(); }
  return sb.from('profiles').select('*').eq('id', state.user.id).maybeSingle().then(function (r) {
    if (r.error) throw r.error;
    if (!r.data || !r.data.active) {
      state.profile = null;
      showMessage(r.data ? 'Your editor account is inactive. Contact the admin.' : 'No editor profile found for this account. Contact the admin.', 'warning');
      return sb.auth.signOut().then(function () { state.user = null; });
    }
    state.profile = r.data;
  }).catch(function (e) {
    state.profile = null;
    showMessage('Could not load your editor profile: ' + errText(e), 'error');
  });
}
function refreshSession() {
  return sb.auth.getSession().then(function (r) {
    state.user = (r.data && r.data.session && r.data.session.user) || null;
    return loadProfile();
  }).then(function () { renderAuth(); renderNav(); renderView(); });
}

// ---------- navigation ----------
var PUBLIC_VIEWS = [
  ['week', 'Week'], ['blocks', 'Resident Blocks'], ['provider', 'Provider Search'], ['coverage', 'Coverage']
];
function navItems() {
  var items = PUBLIC_VIEWS.slice();
  if (isEditor()) {
    items.push(['people', 'People'], ['edit', 'Edit Week'], ['people-editor', 'People Editor'],
      ['rotations-editor', 'Rotation Blocks'], ['template', 'Master Template'], ['inpatient', 'Inpatient Coverage'], ['changelog', 'Change Log'], ['account', 'Account']);
  }
  if (isAdmin()) items.push(['admin', 'Manage Editors']);
  return items;
}
function renderNav() {
  var nav = $('main-nav'); clear(nav);
  function navBtn(item) {
    return el('button', {
      type: 'button', class: 'nav-btn' + (state.view === item[0] ? ' active' : ''),
      'aria-current': state.view === item[0] ? 'page' : null,
      onclick: function () { state.view = item[0]; showMessage(''); renderNav(); renderView(); }
    }, [item[1]]);
  }
  PUBLIC_VIEWS.forEach(function (item) { nav.appendChild(navBtn(item)); });
  if (!isEditor()) return;
  // Everything editor/admin lives in one dropdown
  var tools = [['edit', 'Edit Week'], ['people', 'People'], ['people-editor', 'People Editor'],
    ['rotations-editor', 'Rotation Blocks'], ['template', 'Master Template'], ['inpatient', 'Inpatient Coverage'],
    ['changelog', 'Change Log']];
  if (isAdmin()) tools.push(['admin', 'Manage Editors']);
  var toolsActive = tools.some(function (t) { return t[0] === state.view; });
  var wrap = el('span', { class: 'nav-menu-wrap' });
  var menu = el('div', { class: 'nav-menu', role: 'menu' });
  tools.forEach(function (item) {
    menu.appendChild(el('button', {
      type: 'button', role: 'menuitem',
      class: 'nav-menu-item' + (state.view === item[0] ? ' active' : ''),
      onclick: function () {
        state.view = item[0]; showMessage(''); renderNav(); renderView();
      }
    }, [item[1]]));
  });
  var toggle = el('button', {
    type: 'button', class: 'nav-btn' + (toolsActive ? ' active' : ''),
    'aria-haspopup': 'true', 'aria-expanded': 'false',
    onclick: function (ev) {
      ev.stopPropagation();
      var open = wrap.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  }, ['Editor Tools ▾']);
  wrap.appendChild(toggle);
  wrap.appendChild(menu);
  nav.appendChild(wrap);
  document.addEventListener('click', function closeMenu() {
    wrap.classList.remove('open');
    document.removeEventListener('click', closeMenu);
  });
}
function loadingInto(main, text) { clear(main); main.appendChild(el('p', { class: 'loading', text: text || 'Loading…' })); }
function errorCard(main, title, e) {
  clear(main);
  main.appendChild(el('div', { class: 'card' }, [
    el('h2', { text: title }),
    el('p', { class: 'error-text', text: errText(e) }),
    el('p', { class: 'muted small', text: 'If the database schema/seed has not been applied yet, data will appear once setup is complete.' })
  ]));
}

// ---------- Week view ----------
function weekToolbar(current, onChange, extra) {
  var dateInput = el('input', { type: 'date', value: current, 'aria-label': 'Pick a date in the week' });
  dateInput.addEventListener('change', function () { if (dateInput.value) onChange(mondayOfISO(dateInput.value)); });
  var bar = el('div', { class: 'toolbar no-print' }, [
    el('button', { type: 'button', class: 'secondary', onclick: function () { onChange(addDaysISO(current, -7)); } }, ['← Prev week']),
    el('button', { type: 'button', class: 'secondary', onclick: function () { onChange(mondayOfISO(todayISO())); } }, ['This week']),
    el('button', { type: 'button', class: 'secondary', onclick: function () { onChange(addDaysISO(current, 7)); } }, ['Next week →']),
    dateInput,
    el('strong', { text: 'Week of ' + fmtDate(current) + ' – ' + fmtDate(addDaysISO(current, 4)) })
  ]);
  (extra || []).forEach(function (n) { bar.appendChild(n); });
  return bar;
}
function printWeek(orientation) {
  // Landscape is the 11x17 (tabloid) wall print; portrait is letter.
  var size = orientation === 'landscape' ? '17in 11in' : '8.5in 11in';
  $('print-page-style').textContent = '@page { size: ' + size + '; margin: ' +
    (orientation === 'landscape' ? '0.35in' : '0.25in') + '; }';
  document.body.classList.remove('print-landscape', 'print-portrait');
  document.body.classList.add('print-' + orientation);
  window.print();
}
function nameList(items) { // items: [{name, tag}]
  if (!items.length) return el('p', { class: 'muted small', text: '—' });
  var ul = el('ul', { class: 'plain-list' });
  items.forEach(function (it) {
    var li = el('li', null, [it.name]);
    if (it.tag) li.appendChild(el('span', { class: 'muted', text: ' (' + it.tag + ')' }));
    ul.appendChild(li);
  });
  return ul;
}
function renderWeek(main) {
  var weekStart = state.weekStart;
  var weekEnd = addDaysISO(weekStart, 4);
  loadingInto(main, 'Loading week…');
  Promise.all([
    fetchAssignments(weekStart, weekEnd),
    sb.from('week_notes').select('*').eq('week_start', weekStart).maybeSingle(),
    sb.from('coverage_notes').select('*').eq('week_start', weekStart).limit(500),
    sb.from('absences_manual').select('*').eq('week_start', weekStart).order('sort_order').limit(500),
    sb.from('rotation_blocks').select('*').lte('start_date', weekEnd).gte('end_date', weekStart).order('start_date').limit(20),
    sb.from('call_schedule').select('*').gte('date', weekStart).lte('date', addDaysISO(weekStart, 6)).order('date').limit(500)
  ]).then(function (res) {
    res.forEach(function (r) { if (r && r.error) throw r.error; });
    var assignments = res[0];
    var weekNotes = res[1].data || null;
    var coverageNotes = res[2].data || [];
    var manualAbsences = res[3].data || [];
    var blocks = res[4].data || [];
    var callRows = res[5].data || [];
    var block = blocks.filter(function (b) { return b.start_date <= weekStart && b.end_date >= weekStart; })[0] || blocks[0] || null;
    var rotationsPromise = block
      ? sb.from('rotations').select('*').eq('block_id', block.id).limit(1000)
      : Promise.resolve({ data: [] });
    return rotationsPromise.then(function (rr) {
      if (rr.error) throw rr.error;
      drawWeek(main, {
        weekStart: weekStart, assignments: assignments, weekNotes: weekNotes,
        coverageNotes: coverageNotes, manualAbsences: manualAbsences,
        block: block, rotations: rr.data || [], callRows: callRows
      });
    });
  }).catch(function (e) { errorCard(main, 'Could not load this week', e); });
}
function holidayName(dateISO) {
  var md = dateISO.slice(5);
  var fixed = { '01-01': "New Year's Day", '07-04': 'Independence Day', '07-03': 'Independence Day (observed)',
    '12-25': 'Christmas Day', '12-24': 'Christmas Eve', '12-31': "New Year's Eve" };
  if (fixed[md]) return fixed[md];
  var dt = parseISO(dateISO), dow = dt.getDay(), day = dt.getDate(), mon = dt.getMonth();
  if (mon === 0 && dow === 1 && day >= 15 && day <= 21) return 'Martin Luther King Jr. Day';
  if (mon === 4 && dow === 1 && day >= 25) return 'Memorial Day';
  if (mon === 8 && dow === 1 && day <= 7) return 'Labor Day';
  if (mon === 10 && dow === 4 && day >= 22 && day <= 28) return 'Thanksgiving';
  if (mon === 10 && dow === 5 && day >= 23 && day <= 29) return 'Thanksgiving (Day After)';
  return 'Holiday';
}
function drawWeek(main, d) {
  clear(main);
  var map = assignmentMap(d.assignments);
  main.appendChild(weekToolbar(d.weekStart, function (w) { state.weekStart = w; storeWeek('turfland-week', w); renderWeek(main); }, [
    el('span', { class: 'spacer' }),
    el('button', { type: 'button', class: 'secondary print-btn', onclick: function () { printWeek('landscape'); } }, ['Print Landscape']),
    el('button', { type: 'button', class: 'secondary print-btn', onclick: function () { printWeek('portrait'); } }, ['Print Portrait'])
  ]));

  // half-day notes lookup (jsonb: object keyed variously, or array)
  function halfDayNote(date, half) {
    var notes = d.weekNotes && d.weekNotes.half_day_notes;
    if (!notes) return '';
    if (Array.isArray(notes)) {
      var hit = notes.filter(function (n) {
        return n && (n.date === date || n.day === DAY_NAMES[weekdayIdx(date)]) && (!n.half || n.half === half);
      })[0];
      return hit ? String(hit.note || hit.text || '') : '';
    }
    if (typeof notes === 'object') {
      var keys = [date + ' ' + half, date + '_' + half, date + half, DAY_NAMES[weekdayIdx(date)] + ' ' + half, half];
      for (var i = 0; i < keys.length; i++) if (notes[keys[i]]) return String(notes[keys[i]]);
    }
    return '';
  }

  var grid = el('div', { class: 'day-grid' });
  var halves = {};
  for (var di = 0; di < 5; di++) {
    (function (di) {
      var date = addDaysISO(d.weekStart, di);
      var card = el('section', { class: 'day-card', 'aria-label': DAY_NAMES[di] + ' ' + fmtDate(date) });
      card.appendChild(el('h3', { text: DAY_NAMES[di] + ' · ' + fmtDate(date) }));
      ['AM', 'PM'].forEach(function (half) {
        var rows = d.assignments.filter(function (a) { return a.date === date && a.half === half; });
        var total = 0;
        var teamLists = {}; TEAMS.forEach(function (t) { teamLists[t] = []; });
        var preceptors = [], socialWork = [], pharmacy = [], specialty = [], inpatient = [];
        var residentSpecialties = {};
        rows.forEach(function (a) {
          var p0 = state.peopleById[a.person_id], s0 = state.statusById[a.status_id];
          if (!p0 || !s0 || p0.type !== 'Resident') return;
          componentsOf(s0).forEach(function (c) {
            if (WITH_RESIDENT_SPECIALTIES.indexOf(c) !== -1) residentSpecialties[c] = true;
          });
        });
        rows.forEach(function (a) {
          var person = state.peopleById[a.person_id];
          var status = state.statusById[a.status_id];
          if (!person || !status) return;
          if (countsInClinicTotal(person, status)) total++;
          if (isClinicStatus(status) && person.team && teamLists[person.team] &&
              ['Resident', 'Faculty', 'APP'].indexOf(person.type) !== -1) {
            teamLists[person.team].push({ name: person.display_name, tag: person.type, sort: person });
          }
          if (hasComponent(status, ['Preceptor'])) preceptors.push({ name: person.display_name, sort: person });
          if (person.type === 'Social Work' && (isClinicStatus(status) || hasComponent(status, ['Social Work']) || status.category === 'clinic')) {
            socialWork.push({ name: person.display_name, tag: status.name, sort: person });
          }
          if (person.type === 'PharmD' && (isClinicStatus(status) || hasComponent(status, ['Pharmacy', 'PharmD']) || status.category === 'clinic')) {
            pharmacy.push({ name: person.display_name, tag: status.name, sort: person });
          }
          if (hasComponent(status, ['Inpatient'])) inpatient.push({ name: person.display_name, sort: person });
          var excluded = hasComponent(status, ['Out', 'Admin', 'Holiday', 'HOLIDAY', 'Inpatient', 'Preceptor']);
          var pureClinic = isClinicStatus(status) && componentsOf(status).every(function (c) {
            return ['clinic', 'same day clinic'].indexOf(c.toLowerCase()) !== -1;
          });
          if (!excluded && !pureClinic && person.type !== 'Social Work' && person.type !== 'PharmD' &&
              (status.category === 'specialty' || status.category === 'other' || status.category === 'call' || !isClinicStatus(status))) {
            var tag = status.name;
            if (person.type === 'Faculty') {
              var spec = componentsOf(status).filter(function (c) {
                return WITH_RESIDENT_SPECIALTIES.indexOf(c) !== -1;
              })[0];
              if (spec) tag = spec + ((residentSpecialties[spec] || hasComponent(status, ['With Resident']))
                ? ', With Resident' : '');
            }
            if (a.note) tag += ' ' + a.note;
            specialty.push({ name: person.display_name, tag: tag, sort: person });
          }
        });
        function sorted(list) { return list.sort(function (x, y) { return sortPeople(x.sort, y.sort); }); }
        var teamCount = TEAMS.reduce(function (n, t) { return n + teamLists[t].length; }, 0);
        var holidayCount = rows.filter(function (a) {
          var st = state.statusById[a.status_id];
          return st && hasComponent(st, ['Holiday', 'HOLIDAY']);
        }).length;
        var isHolidayHalf = teamCount === 0 && holidayCount >= 5;
        halves[di + '|' + half] = { total: total, teamLists: teamLists, preceptors: preceptors,
          socialWork: socialWork, pharmacy: pharmacy, specialty: specialty, inpatient: inpatient,
          holiday: isHolidayHalf ? holidayName(date) : null };
        var halfDiv = el('div', { class: 'half' });
        halfDiv.appendChild(el('div', { class: 'half-head' }, [
          el('h4', { text: half }),
          el('span', { class: 'clinic-total', text: 'Clinic total: ' + total, 'aria-label': 'Clinic total ' + total })
        ]));
        var note = halfDayNote(date, half);
        if (note) halfDiv.appendChild(el('p', { class: 'small', text: note }));
        if (isHolidayHalf) {
          halfDiv.appendChild(el('div', { class: 'holiday-banner', text: holidayName(date) }));
        }
        var teamCols = el('div', { class: 'team-cols' + (isHolidayHalf ? ' hidden' : '') });
        TEAMS.forEach(function (team) {
          var col = el('div', { class: 'team-col team-' + team });
          col.appendChild(el('h5', { text: team + ' Team' }));
          col.appendChild(nameList(sorted(teamLists[team])));
          teamCols.appendChild(col);
        });
        halfDiv.appendChild(teamCols);
        [['Preceptors', preceptors], ['Social Work', socialWork], ['Pharmacy', pharmacy],
         ['Specialty / Other', specialty], ['Inpatient', inpatient]].forEach(function (sec) {
          if (!sec[1].length) return;
          halfDiv.appendChild(el('p', { class: 'section-label', text: sec[0] }));
          halfDiv.appendChild(nameList(sorted(sec[1])));
        });
        card.appendChild(halfDiv);
      });
      grid.appendChild(card);
    })(di);
  }

  // Portrait print sheet: one-page table in the sheet's vertical style
  function namesText(list) {
    return list.slice().sort(function (x, y) { return sortPeople(x.sort, y.sort); })
      .map(function (x) { return x.name; }).join('\n') || 'None';
  }
  var pt = el('table', { class: 'print-portrait-table', 'aria-hidden': 'true' });
  var headRow = el('tr');
  for (var hi = 0; hi < 5; hi++) {
    headRow.appendChild(el('th', { class: 'pt-day', text: DAY_NAMES[hi] + ', ' + fmtShort(addDaysISO(d.weekStart, hi)) }));
  }
  pt.appendChild(headRow);
  ['AM', 'PM'].forEach(function (half) {
    var band = el('tr');
    for (var bi = 0; bi < 5; bi++) band.appendChild(el('th', { class: 'pt-band', text: half }));
    pt.appendChild(band);
    TEAMS.forEach(function (team) {
      var tr = el('tr');
      for (var di2 = 0; di2 < 5; di2++) {
        var h = halves[di2 + '|' + half];
        var td = el('td', { class: 'pt-cell' });
        td.appendChild(el('span', { class: 'pt-team team-bg-' + team, text: team }));
        td.appendChild(el('span', { class: 'pt-names', text: namesText(h.teamLists[team]) }));
        tr.appendChild(td);
      }
      pt.appendChild(tr);
    });
    [['Preceptor', 'preceptors'], ['Social Work', 'socialWork'],
     ['Pharmacy', 'pharmacy'], ['Specialty', 'specialty']].forEach(function (sec) {
      var tr = el('tr');
      for (var di3 = 0; di3 < 5; di3++) {
        var h = halves[di3 + '|' + half];
        var list = h[sec[1]].slice().sort(function (x, y) { return sortPeople(x.sort, y.sort); });
        var text = list.map(function (x) {
          return sec[0] === 'Specialty' && x.tag ? x.name + ' — ' + x.tag : x.name;
        }).join('\n') || 'None';
        var td = el('td', { class: 'pt-cell' });
        td.appendChild(el('span', { class: 'pt-label', text: sec[0] }));
        td.appendChild(el('span', { class: 'pt-names', text: text }));
        tr.appendChild(td);
      }
      pt.appendChild(tr);
    });
  });
  var inRow = el('tr');
  for (var ii = 0; ii < 5; ii++) {
    var names = {};
    ['AM', 'PM'].forEach(function (half) {
      halves[ii + '|' + half].inpatient.forEach(function (x) { names[x.name] = true; });
    });
    inRow.appendChild(el('td', { class: 'pt-inpatient',
      text: 'Inpatient: ' + (Object.keys(names).join(', ') || 'None') }));
  }
  pt.appendChild(inRow);
  main.appendChild(pt);

  // Landscape print sheet: 11x17 table in the sheet's horizontal style + QR
  var lt = el('div', { class: 'print-landscape-sheet', 'aria-hidden': 'true' });
  lt.appendChild(el('div', { class: 'pl-weekof', text: 'Week of ' + fmtDate(d.weekStart) }));
  var ltable = el('table', { class: 'pl-table' });
  var lhead = el('tr');
  for (var li = 0; li < 5; li++) {
    lhead.appendChild(el('th', { text: DAY_NAMES[li] + ', ' + fmtShort(addDaysISO(d.weekStart, li)) }));
  }
  ltable.appendChild(lhead);
  var lrow = el('tr');
  for (var di4 = 0; di4 < 5; di4++) {
    var td = el('td', { class: 'pl-day' });
    var inner = el('div', { class: 'pl-day-inner' });
    td.appendChild(inner);
    ['AM', 'PM'].forEach(function (half) {
      var h = halves[di4 + '|' + half];
      var halfDiv = el('div', { class: 'pl-half' });
      inner.appendChild(halfDiv);
      halfDiv.appendChild(el('div', { class: 'pl-total', text: half + ' Clinic Total: ' + h.total }));
      var teamHead = el('div', { class: 'pl-teams' });
      TEAMS.forEach(function (team) {
        teamHead.appendChild(el('span', { class: 'pl-team-head team-bg-' + team, text: team }));
      });
      halfDiv.appendChild(teamHead);
      var teamNames = el('div', { class: 'pl-teams' });
      TEAMS.forEach(function (team) {
        teamNames.appendChild(el('span', { class: 'pl-team-names', text: namesText(h.teamLists[team]) }));
      });
      halfDiv.appendChild(teamNames);
      halfDiv.appendChild(el('div', { class: 'pl-label', text: half + ' Preceptors' }));
      halfDiv.appendChild(el('div', { class: 'pl-names', text: namesText(h.preceptors) }));
      var swPh = el('div', { class: 'pl-two' });
      swPh.appendChild(el('span', null, [
        el('span', { class: 'pl-label', text: half + ' Social Work' }),
        el('span', { class: 'pl-names', text: namesText(h.socialWork) })]));
      swPh.appendChild(el('span', null, [
        el('span', { class: 'pl-label', text: half + ' Pharmacy' }),
        el('span', { class: 'pl-names', text: namesText(h.pharmacy) })]));
      halfDiv.appendChild(swPh);
      halfDiv.appendChild(el('div', { class: 'pl-label', text: half + ' Specialty' }));
      var spec = h.specialty.slice().sort(function (x, y) { return sortPeople(x.sort, y.sort); });
      if (!spec.length) halfDiv.appendChild(el('div', { class: 'pl-names', text: 'None' }));
      spec.forEach(function (x) {
        var row = el('div', { class: 'pl-two' });
        row.appendChild(el('span', { class: 'pl-names', text: x.name }));
        row.appendChild(el('span', { class: 'pl-names', text: x.tag || '' }));
        halfDiv.appendChild(row);
      });
    });
    var inNames = {};
    ['AM', 'PM'].forEach(function (half) {
      halves[di4 + '|' + half].inpatient.forEach(function (x) { inNames[x.name] = true; });
    });
    inner.appendChild(el('div', { class: 'pl-inpatient',
      text: 'Inpatient: ' + (Object.keys(inNames).join(', ') || 'None') }));
    lrow.appendChild(td);
  }
  ltable.appendChild(lrow);
  lt.appendChild(ltable);
  var qr = el('div', { class: 'pl-qr' });
  qr.appendChild(el('div', null, [
    el('div', { text: "Scan the QR for this week's Outages and Coverage" }),
    el('div', { text: 'Or' }),
    el('div', { text: 'turfland-clinic-schedule.pages.dev/?view=coverage' })
  ]));
  qr.appendChild(el('img', { src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAZoAAAGaAQAAAAAefbjOAAAC4ElEQVR4nO2cS46bQBCGvwpIs2xukKO0bzbKzeAoPkAkWFpq9GfR3cDY2UxmhB0oFpZ5fFK3VKr66wEmPn0MPz7PgEMOOeSQQw45dEzIytECzGaXqcUuk5lZNxtM9YHLU5bn0I4QkiSiJGlsJI0gKeUb0tiIODbaPNe/+J4c+g5oKg7ArGtUfASzmf1MqAeqB3nO8hzaDWofL80mSK2G7jdiMh4S1Bffk0Nfgf5iEQBThxHACOnxkRffk0PfAQVJPUCUBDSSrm9ST5NdhKT0vOU5tDc0mJlZB5AlBOXn/booCjN71vIc2jtqbJVCSIgJINyMocPEnZR48T059BWoZp8jAI3Uh7T8U05GN3fl2efRoVp2qMWGfK0P1UqiErlG0QNejzg+VCyiB2pxqmpMaAShCE3ievfF9+TQV6ClZpmyZ8i20YdErlT2QC5cZrNwizg6tPURfb7SVFmxmkVI9dQt4ujQUn5qElHAcKk1S6aWnHDEa0s53Xl5Du0ObaJGVQppk1zU0OE64jTQ1iIIqWqGkGqRMpROl3rPPk8BFYsoKcWqIousyPWIRUK4jjg+tBmDqCWpEitWebn6CLeI40ObCtXGHyzxo3S6lqzDo8bhoa2PyKJSyulmCSdAURm4sjwbNNib9CsPVr6JoZstB5Ghq47imctzaBdocQXFR2yqUeuRA8boOuIM0Md6RJGXLH1OluZGST3cIk4FhZsRx9mII9iF2dSHmxXJ+fTlObQHtFaxVaYraWQAGrpRxJF8ShRY7PddnkNPgkqTK0hE3QxCwt7HubzBkwcnvK9xCmibZObJqfVWWMZmRu9rnAa6f6erDk0tqQd8mM92izg6tJ2zjB+aXKWovXoQn484KZRfAm4hXs3sMpmVPpjriHNCUcuLnl0jhg5gMltn7v6/PTn0meNOR6zzEfej2a4jzgHd5xr1p4zfrv1QrV8QcIs4MmT+ZTKHHHLIIYcccugfoT/5SbkADs3lSgAAAABJRU5ErkJggg==', alt: 'QR code for outages and coverage' }));
  lt.appendChild(qr);
  main.appendChild(lt);
  main.appendChild(el('a', { class: 'outages-side', href: outagesUrl(), target: '_blank', rel: 'noopener' }, ['Outages / coverage ↗']));
  var gridWrap = el('div', { class: 'day-grid-wrap' });
  gridWrap.appendChild(grid);
  main.appendChild(gridWrap);

  // ---- panels ----
  var panels = el('div', { class: 'panels' });
  panels.appendChild(absencesPanel(d));
  panels.appendChild(rotationsPanel(d));
  main.appendChild(panels);
}
function derivedAbsences(d) {
  // person_id -> {person, entries:[{date,half}], statuses:[]}
  var byPerson = {};
  d.assignments.forEach(function (a) {
    var status = state.statusById[a.status_id];
    if (!status || !isAbsenceStatus(status)) return;
    if (!byPerson[a.person_id]) byPerson[a.person_id] = { person: state.peopleById[a.person_id], entries: [], statuses: [] };
    byPerson[a.person_id].entries.push({ date: a.date, half: a.half });
    byPerson[a.person_id].statuses.push(status);
  });
  return byPerson;
}
function coverageSelect(currentText, ariaLabel) {
  // Multi-person coverage picker: add people one at a time, each shown as its
  // own chip. .value reads/writes the comma-joined storage text.
  var wrap = el('div', { class: 'coverage-picker' });
  var chips = el('div', { class: 'coverage-chips' });
  var sel = el('select', { 'aria-label': ariaLabel });
  sel.appendChild(el('option', { value: '', text: '+ Add coverage…' }));
  state.people.filter(function (p) { return p.active !== false; }).forEach(function (p) {
    sel.appendChild(el('option', { value: p.display_name, text: p.display_name }));
  });
  var selected = (currentText || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  function draw() {
    clear(chips);
    selected.forEach(function (name) {
      var chip = el('span', { class: 'coverage-chip', text: name + ' ' });
      chip.appendChild(el('button', { type: 'button', class: 'chip-x', text: '×',
        'aria-label': 'Remove ' + name + ' from coverage',
        onclick: function () {
          selected = selected.filter(function (x) { return x !== name; });
          draw();
        } }));
      chips.appendChild(chip);
    });
  }
  sel.addEventListener('change', function () {
    if (sel.value && selected.indexOf(sel.value) === -1) selected.push(sel.value);
    sel.value = '';
    draw();
  });
  draw();
  wrap.appendChild(chips);
  wrap.appendChild(sel);
  Object.defineProperty(wrap, 'value', {
    get: function () { return selected.join(', '); },
    set: function (v) {
      selected = (v || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      draw();
    }
  });
  return wrap;
}
function absencesPanel(d) {
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Absences & Coverage' }));
  var covByPerson = {};
  d.coverageNotes.forEach(function (c) { covByPerson[c.person_id] = c; });
  var derived = derivedAbsences(d);
  var rows = [];
  Object.keys(derived).forEach(function (pid) {
    var info = derived[pid];
    var cov = covByPerson[pid] || {};
    rows.push({
      person_id: pid,
      name: info.person ? info.person.display_name : '(unknown)',
      dates: collapseAbsenceDates(info.entries, d.weekStart) || cov.dates_text,
      note: (/^holidays?$/i.test((cov.note_override || '').trim()) ? 'Holiday' : cov.note_override) || absenceReason(info.statuses),
      note_override: cov.note_override || '',
      coverage: cov.coverage_text || '',
      sort: info.person
    });
    delete covByPerson[pid];
  });
  // coverage_notes rows with no derived absence
  Object.keys(covByPerson).forEach(function (pid) {
    var cov = covByPerson[pid];
    if (!cov.coverage_text && !cov.note_override && !cov.dates_text) return;
    rows.push({
      person_id: pid,
      name: personName(pid), dates: cov.dates_text || '', note: cov.note_override || '',
      note_override: cov.note_override || '',
      coverage: cov.coverage_text || '', sort: state.peopleById[pid]
    });
  });
  rows.sort(function (a, b) { return (a.sort && b.sort) ? sortPeople(a.sort, b.sort) : a.name.localeCompare(b.name); });
  d.manualAbsences.forEach(function (m) {
    rows.push({ name: m.display_name, dates: m.dates_text || '', note: m.note || '', coverage: m.coverage_text || '' });
  });
  if (!rows.length) { card.appendChild(el('p', { class: 'muted', text: 'No absences recorded this week.' })); return card; }
  var table = el('table', { 'aria-label': 'Absences and coverage', class: 'absences-table' });
  var thead = el('tr', null, ['Name', 'Dates', 'Note', 'Coverage'].map(function (h) { return el('th', { text: h, scope: 'col' }); }));
  table.appendChild(thead);
  rows.forEach(function (r) {
    if (isEditor() && r.person_id) {
      var noteInput = absenceNoteSelect(r.note_override, 'Absence note for ' + r.name);
      var noteFree = el('input', { type: 'text', placeholder: 'Or custom note…',
        'aria-label': 'Custom absence note for ' + r.name });
      var covSel = coverageSelect(r.coverage, 'Coverage for ' + r.name);
      var saveBtn = el('button', { type: 'button', text: 'Save', onclick: function () {
        saveBtn.disabled = true;
        sb.from('coverage_notes').upsert({
          person_id: r.person_id, week_start: d.weekStart,
          note_override: noteFree.value.trim() || noteInput.value || null,
          coverage_text: covSel.value || null
        }, { onConflict: 'person_id,week_start' }).then(function (res) {
          saveBtn.disabled = false;
          if (res.error) throw res.error;
          showMessage('Absence note saved for ' + r.name + '.', 'ok');
        }).catch(function (e) { saveBtn.disabled = false; showMessage('Save failed: ' + errText(e), 'error'); });
      } });
      var printNote = el('span', { class: 'print-only', text: r.note || '' });
      var printCov = el('span', { class: 'print-only' });
      (r.coverage || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean)
        .forEach(function (name) { printCov.appendChild(el('div', { text: name })); });
      table.appendChild(el('tr', null, [
        el('td', { text: r.name }), el('td', { text: r.dates }),
        el('td', null, [noteInput, noteFree, printNote]), el('td', null, [covSel, saveBtn, printCov])
      ]));
    } else {
      var covCell = el('td');
      (r.coverage || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean)
        .forEach(function (name) { covCell.appendChild(el('div', { text: name })); });
      table.appendChild(el('tr', null, [
        el('td', { text: r.name }), el('td', { text: r.dates }),
        el('td', { text: r.note || '' }), covCell
      ]));
    }
  });
  card.appendChild(el('div', { class: 'table-wrap' }, [table]));
  return card;
}
function rotationsPanel(d) {
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Rotations This Block' }));
  if (!d.block) { card.appendChild(el('p', { class: 'muted', text: 'No rotation block covers this week.' })); return card; }
  card.appendChild(el('p', { class: 'muted small', text: (d.block.label || d.block.header || 'Block') + ' · ' + fmtDate(d.block.start_date) + ' – ' + fmtDate(d.block.end_date) }));
  if (!d.rotations.length) { card.appendChild(el('p', { class: 'muted', text: 'No rotations recorded for this block.' })); return card; }
  var rows = d.rotations.slice().sort(function (a, b) {
    return personName(a.person_id, a.person_raw).localeCompare(personName(b.person_id, b.person_raw));
  });
  var table = el('table', { 'aria-label': 'Rotations this block' });
  table.appendChild(el('tr', null, [el('th', { text: 'Person', scope: 'col' }), el('th', { text: 'Rotation', scope: 'col' })]));
  rows.forEach(function (r) {
    table.appendChild(el('tr', null, [
      el('td', { text: personName(r.person_id, r.person_raw) }),
      el('td', { text: (r.rotation_text || '') + (r.kind ? ' (' + r.kind + ')' : '') })
    ]));
  });
  card.appendChild(el('div', { class: 'table-wrap' }, [table]));
  return card;
}
function callPanel(d) {
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Call Schedule This Week' }));
  if (!d.callRows.length) { card.appendChild(el('p', { class: 'muted', text: 'No call entries this week.' })); return card; }
  var kinds = ['Pediatrics OP', 'Prenatal', 'HS Call', 'Backup', 'OB Call'];
  var seen = {};
  kinds.concat(d.callRows.map(function (r) { return r.kind; })).forEach(function (kind) {
    if (seen[kind]) return; seen[kind] = true;
    var rows = d.callRows.filter(function (r) { return r.kind === kind; });
    if (!rows.length) return;
    card.appendChild(el('h3', { text: kind }));
    card.appendChild(nameList(rows.map(function (r) {
      return { name: DAY_NAMES[weekdayIdx(r.date)] + ' ' + fmtShort(r.date) + ' — ' + personName(r.person_id, r.person_raw) };
    })));
  });
  return card;
}
function notesPanel(d) {
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Week Notes' }));
  var wn = d.weekNotes;
  var any = false;
  if (wn && wn.clinic_notes) { any = true; card.appendChild(el('h3', { text: 'Clinic notes' })); card.appendChild(el('p', { text: wn.clinic_notes })); }
  if (wn && wn.residents_notes) { any = true; card.appendChild(el('h3', { text: 'Residents notes' })); card.appendChild(el('p', { text: wn.residents_notes })); }
  if (wn && wn.stray_notes) {
    var stray = Array.isArray(wn.stray_notes) ? wn.stray_notes : [wn.stray_notes];
    var texts = stray.map(function (s) { return typeof s === 'string' ? s : (s && (s.note || s.text)) || ''; }).filter(Boolean);
    if (texts.length) {
      any = true; card.appendChild(el('h3', { text: 'Other notes' }));
      card.appendChild(nameList(texts.map(function (t) { return { name: t }; })));
    }
  }
  if (!any) card.appendChild(el('p', { class: 'muted', text: 'No week notes.' }));
  card.appendChild(el('p', null, [
    el('a', { href: outagesUrl(), target: '_blank', rel: 'noopener' }, ['Outages / coverage sheet ↗'])
  ]));
  return card;
}

// ---------- Provider Search ----------
function personSelect(id, includeBlank) {
  var sel = el('select', { id: id, 'aria-label': 'Select a person' });
  if (includeBlank) sel.appendChild(el('option', { value: '', text: '— Select person —' }));
  state.people.filter(function (p) { return p.active !== false; }).forEach(function (p) {
    sel.appendChild(el('option', { value: p.id, text: p.display_name + (p.type ? ' · ' + p.type : '') }));
  });
  return sel;
}
function renderProvider(main) {
  clear(main);
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Provider Search' }));
  var search = el('input', { type: 'search', placeholder: 'Search name…', 'aria-label': 'Search people by name' });
  var sel = personSelect('provider-person', true);
  var statusSel = el('select', { 'aria-label': 'Filter by status' });
  statusSel.appendChild(el('option', { value: '', text: 'All statuses' }));
  state.statuses.filter(function (s) { return s.active !== false; }).forEach(function (s) {
    statusSel.appendChild(el('option', { value: s.id, text: s.name }));
  });
  var monthSel = el('select', { 'aria-label': 'Filter by month' });
  monthSel.appendChild(el('option', { value: '', text: 'All months' }));
  var now = new Date();
  for (var i = -12; i <= 12; i++) {
    var d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    var val = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    monthSel.appendChild(el('option', { value: val, text: MONTHS[d.getMonth()] + ' ' + d.getFullYear() }));
  }
  var results = el('div', { 'aria-live': 'polite' });
  var currentRows = [];

  function drawResults() {
    clear(results);
    if (!sel.value) { results.appendChild(el('p', { class: 'muted', text: 'Choose a person to see their schedule.' })); return; }
    var rows = currentRows.filter(function (a) {
      if (statusSel.value && String(a.status_id) !== statusSel.value) return false;
      if (monthSel.value && a.date.slice(0, 7) !== monthSel.value) return false;
      return true;
    });
    if (!rows.length) { results.appendChild(el('p', { class: 'muted', text: 'No half-days match.' })); return; }
    var byMonth = {};
    rows.forEach(function (a) { var m = a.date.slice(0, 7); (byMonth[m] = byMonth[m] || []).push(a); });
    var grid = el('div', { class: 'month-grid' });
    Object.keys(byMonth).sort().forEach(function (m) {
      var parts = m.split('-');
      var mCard = el('section', { class: 'card' });
      mCard.appendChild(el('h3', { text: MONTHS[+parts[1] - 1] + ' ' + parts[0] }));
      var byDate = {};
      byMonth[m].forEach(function (a) { (byDate[a.date] = byDate[a.date] || {})[a.half] = a; });
      var table = el('table', { 'aria-label': 'Schedule for ' + m });
      table.appendChild(el('tr', null, ['Date', 'AM', 'PM'].map(function (h) { return el('th', { text: h, scope: 'col' }); })));
      Object.keys(byDate).sort().forEach(function (date) {
        var tr = el('tr');
        tr.appendChild(el('td', { text: DAY_NAMES[weekdayIdx(date)] + ' ' + fmtShort(date) }));
        ['AM', 'PM'].forEach(function (half) {
          var a = byDate[date][half];
          var td = el('td');
          if (a) {
            var st = state.statusById[a.status_id];
            var chip = el('span', { class: 'status-chip', text: st ? st.name : '(status)' });
            if (st && st.color) chip.style.borderColor = st.color;
            td.appendChild(chip);
            if (a.note) td.appendChild(el('span', { class: 'muted small', text: ' ' + a.note }));
          }
          tr.appendChild(td);
        });
        table.appendChild(tr);
      });
      mCard.appendChild(el('div', { class: 'table-wrap' }, [table]));
      grid.appendChild(mCard);
    });
    results.appendChild(grid);
  }
  function loadPerson() {
    if (!sel.value) { currentRows = []; drawResults(); return; }
    clear(results); results.appendChild(el('p', { class: 'loading', text: 'Loading…' }));
    sb.from('assignments').select('*').eq('person_id', sel.value).order('date').limit(3000)
      .then(function (r) {
        if (r.error) throw r.error;
        currentRows = r.data || []; drawResults();
      }).catch(function (e) { clear(results); results.appendChild(el('p', { class: 'error-text', text: errText(e) })); });
  }
  search.addEventListener('input', function () {
    var q = search.value.trim().toLowerCase();
    Array.prototype.forEach.call(sel.options, function (opt) {
      if (!opt.value) return;
      opt.hidden = q && opt.textContent.toLowerCase().indexOf(q) === -1;
    });
    var firstVisible = Array.prototype.filter.call(sel.options, function (o) { return o.value && !o.hidden; })[0];
    if (q && firstVisible) { sel.value = firstVisible.value; loadPerson(); }
  });
  sel.addEventListener('change', loadPerson);
  statusSel.addEventListener('change', drawResults);
  monthSel.addEventListener('change', drawResults);

  card.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, ['Search ', search]),
    el('label', null, ['Person ', sel]),
    el('label', null, ['Status ', statusSel]),
    el('label', null, ['Month ', monthSel])
  ]));
  card.appendChild(results);
  main.appendChild(card);

  // Single-day lookup + totals
  var tools = el('section', { class: 'card' });
  tools.appendChild(el('h2', { text: 'Single-Day Lookup & Half-Day Totals' }));
  var dayInput = el('input', { type: 'date', value: todayISO(), 'aria-label': 'Lookup date' });
  var dayOut = el('p', { 'aria-live': 'polite' });
  var fromInput = el('input', { type: 'date', value: addDaysISO(todayISO(), -90), 'aria-label': 'Totals from date' });
  var toInput = el('input', { type: 'date', value: addDaysISO(todayISO(), 90), 'aria-label': 'Totals to date' });
  var totalsOut = el('div', { 'aria-live': 'polite' });
  function needPerson() {
    if (!sel.value) { showMessage('Choose a person first.', 'warning'); return false; }
    return true;
  }
  tools.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, ['Date ', dayInput]),
    el('button', { type: 'button', onclick: function () {
      if (!needPerson() || !dayInput.value) return;
      dayOut.textContent = 'Loading…';
      sb.from('assignments').select('*').eq('person_id', sel.value).eq('date', dayInput.value).limit(10)
        .then(function (r) {
          if (r.error) throw r.error;
          var byHalf = {};
          (r.data || []).forEach(function (a) { byHalf[a.half] = state.statusById[a.status_id]; });
          dayOut.textContent = personName(sel.value) + ' on ' + fmtDate(dayInput.value) + ': AM ' +
            (byHalf.AM ? byHalf.AM.name : '(blank)') + ' · PM ' + (byHalf.PM ? byHalf.PM.name : '(blank)');
        }).catch(function (e) { dayOut.textContent = 'Error: ' + errText(e); });
    } }, ['Look up'])
  ]));
  tools.appendChild(dayOut);
  tools.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, ['From ', fromInput]),
    el('label', null, ['To ', toInput]),
    el('button', { type: 'button', onclick: function () {
      if (!needPerson()) return;
      clear(totalsOut); totalsOut.appendChild(el('p', { class: 'loading', text: 'Loading…' }));
      fetchAssignments(fromInput.value, toInput.value, sel.value).then(function (rows) {
        var counts = {};
        rows.forEach(function (a) {
          var st = state.statusById[a.status_id];
          var name = st ? st.name : '(status)';
          counts[name] = (counts[name] || 0) + 1;
        });
        clear(totalsOut);
        var names = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
        if (!names.length) { totalsOut.appendChild(el('p', { class: 'muted', text: 'No half-days in that range.' })); return; }
        var table = el('table', { 'aria-label': 'Half-day totals by status' });
        table.appendChild(el('tr', null, [el('th', { text: 'Status', scope: 'col' }), el('th', { text: 'Half-days', scope: 'col' })]));
        names.forEach(function (n) {
          table.appendChild(el('tr', null, [el('td', { text: n }), el('td', { text: String(counts[n]) })]));
        });
        totalsOut.appendChild(el('div', { class: 'table-wrap' }, [table]));
      }).catch(function (e) { clear(totalsOut); totalsOut.appendChild(el('p', { class: 'error-text', text: errText(e) })); });
    } }, ['Totals by status'])
  ]));
  tools.appendChild(totalsOut);
  main.appendChild(tools);
  drawResults();
}

// ---------- Coverage search ----------
function renderCoverage(main) {
  clear(main);
  // Upcoming outages & coverage (QR landing): next 14 days, no search needed
  var upCard = el('section', { class: 'card' });
  upCard.appendChild(el('h2', { text: 'Outages & Coverage — Next 14 Days' }));
  var upOut = el('div', null, [el('p', { class: 'loading', text: 'Loading…' })]);
  upCard.appendChild(upOut);
  main.appendChild(upCard);
  (function () {
    var today = todayISO(), end = addDaysISO(today, 13);
    Promise.all([
      fetchAssignments(today, end),
      sb.from('coverage_notes').select('*').gte('week_start', mondayOfISO(today))
        .lte('week_start', mondayOfISO(end)).limit(500),
      sb.from('absences_manual').select('*').gte('week_start', mondayOfISO(today))
        .lte('week_start', mondayOfISO(end)).order('sort_order').limit(500)
    ]).then(function (res) {
      var covByKey = {};
      (res[1].data || []).forEach(function (c) { covByKey[c.person_id + '|' + c.week_start] = c; });
      var byKey = {};
      (res[0] || []).forEach(function (a) {
        var st = state.statusById[a.status_id];
        if (!st || !isAbsenceStatus(st)) return;
        var key = a.person_id + '|' + mondayOfISO(a.date);
        (byKey[key] = byKey[key] || []).push({ date: a.date, half: a.half });
      });
      var rows = Object.keys(byKey).map(function (key) {
        var pid = key.split('|')[0], wk = key.split('|')[1];
        var cov = covByKey[key] || {};
        return { name: personName(pid), dates: collapseAbsenceDates(byKey[key], wk),
          note: cov.note_override || 'OUT', coverage: cov.coverage_text || '',
          sort: state.peopleById[pid], first: byKey[key].map(function (e) { return e.date; }).sort()[0] };
      });
      (res[2].data || []).forEach(function (m) {
        rows.push({ name: m.display_name, dates: m.dates_text || '', note: m.note || '',
          coverage: m.coverage_text || '', first: m.week_start });
      });
      rows.sort(function (a, b) { return String(a.first).localeCompare(String(b.first)); });
      clear(upOut);
      if (!rows.length) { upOut.appendChild(el('p', { class: 'muted', text: 'No outages in the next 14 days.' })); return; }
      var table = el('table', { 'aria-label': 'Upcoming outages and coverage' });
      table.appendChild(el('tr', null, ['Name', 'Dates', 'Note', 'Coverage'].map(function (h) {
        return el('th', { text: h, scope: 'col' });
      })));
      rows.forEach(function (r) {
        var covCell = el('td');
        (r.coverage || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean)
          .forEach(function (name) { covCell.appendChild(el('div', { text: name })); });
        table.appendChild(el('tr', null, [
          el('td', { text: r.name }), el('td', { text: r.dates }),
          el('td', { text: r.note }), covCell
        ]));
      });
      upOut.appendChild(el('div', { class: 'table-wrap' }, [table]));
    }).catch(function (e) {
      clear(upOut); upOut.appendChild(el('p', { class: 'error-text', text: errText(e) }));
    });
  })();
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'Coverage Search' }));
  card.appendChild(el('p', { class: 'muted', text: 'Search who covered (coverage text) or who was covered for. Coverage text is shown verbatim.' }));
  var input = el('input', { type: 'search', placeholder: 'e.g. Heiman', 'aria-label': 'Search coverage' });
  var out = el('div', { 'aria-live': 'polite' });
  function run() {
    var q = input.value.trim();
    if (!q) { clear(out); out.appendChild(el('p', { class: 'muted', text: 'Enter a name to search.' })); return; }
    clear(out); out.appendChild(el('p', { class: 'loading', text: 'Searching…' }));
    var like = '%' + q.replace(/[%_,()]/g, '') + '%';
    var matchedPeople = state.people.filter(function (p) {
      return p.display_name.toLowerCase().indexOf(q.toLowerCase()) !== -1 ||
        String(p.sort_name || '').toLowerCase().indexOf(q.toLowerCase()) !== -1;
    });
    var queries = [
      sb.from('coverage_notes').select('*').ilike('coverage_text', like).order('week_start').limit(200),
      sb.from('absences_manual').select('*').or('coverage_text.ilike.' + like + ',display_name.ilike.' + like).order('week_start').limit(200)
    ];
    if (matchedPeople.length) {
      queries.push(sb.from('coverage_notes').select('*')
        .in('person_id', matchedPeople.map(function (p) { return p.id; })).order('week_start').limit(200));
    }
    Promise.all(queries).then(function (res) {
      res.forEach(function (r) { if (r.error) throw r.error; });
      var seen = {}, entries = [];
      (res[0].data || []).concat(res[2] ? res[2].data || [] : []).forEach(function (c) {
        var key = c.person_id + '|' + c.week_start;
        if (seen[key]) return; seen[key] = true;
        entries.push({
          week_start: c.week_start, person_id: c.person_id,
          coveredFor: personName(c.person_id), dates_text: c.dates_text || '',
          note: c.note_override || '', coverage: c.coverage_text || ''
        });
      });
      (res[1].data || []).forEach(function (m) {
        entries.push({
          week_start: m.week_start, person_id: null, coveredFor: m.display_name,
          dates_text: m.dates_text || '', note: m.note || '', coverage: m.coverage_text || ''
        });
      });
      entries.sort(function (a, b) { return String(a.week_start).localeCompare(String(b.week_start)); });
      // Derived absence dates/half-days from structured assignments (never parse text)
      var personIds = [];
      entries.forEach(function (e) { if (e.person_id && personIds.indexOf(e.person_id) === -1) personIds.push(e.person_id); });
      var derivedPromise = personIds.length
        ? fetchAllRows(function () {
            return sb.from('assignments').select('*').in('person_id', personIds)
              .order('date').order('person_id').order('half');
          })
        : Promise.resolve([]);
      return derivedPromise.then(function (derivedRows) {
        var absByKey = {};
        (derivedRows || []).forEach(function (a) {
          var st = state.statusById[a.status_id];
          if (!st || !isAbsenceStatus(st)) return;
          var key = a.person_id + '|' + mondayOfISO(a.date);
          (absByKey[key] = absByKey[key] || []).push({ date: a.date, half: a.half });
        });
        var totalHalfDays = 0;
        entries.forEach(function (e) {
          var abs = e.person_id ? (absByKey[e.person_id + '|' + e.week_start] || []) : [];
          e.derivedDates = abs.length ? collapseAbsenceDates(abs, e.week_start) : '';
          e.halfDays = abs.length;
          var isMatchedPerson = matchedPeople.some(function (p) { return p.id === e.person_id; });
          if (isMatchedPerson) totalHalfDays += Math.max(0, abs.length);
        });
        clear(out);
        out.appendChild(el('p', null, [
          el('strong', { text: entries.length + ' coverage entr' + (entries.length === 1 ? 'y' : 'ies') + ' found.' }),
          matchedPeople.length
            ? el('span', { text: ' Derived absence half-days for matched covered-for person(s): ' + totalHalfDays + '.' })
            : el('span', { text: '' })
        ]));
        if (!entries.length) return;
        var table = el('table', { 'aria-label': 'Coverage results' });
        table.appendChild(el('tr', null, ['Week', 'Covered for', 'Dates', 'Note', 'Coverage'].map(function (h) {
          return el('th', { text: h, scope: 'col' });
        })));
        entries.forEach(function (e) {
          table.appendChild(el('tr', null, [
            el('td', { text: fmtDate(e.week_start) }),
            el('td', { text: e.coveredFor }),
            el('td', { text: e.dates_text || e.derivedDates || '' }),
            el('td', { text: e.note }),
            el('td', { text: e.coverage })
          ]));
        });
        out.appendChild(el('div', { class: 'table-wrap' }, [table]));
      });
    }).catch(function (e) { clear(out); out.appendChild(el('p', { class: 'error-text', text: errText(e) })); });
  }
  input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') run(); });
  card.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, ['Search ', input]),
    el('button', { type: 'button', onclick: run }, ['Search'])
  ]));
  card.appendChild(out);
  main.appendChild(card);
}

// ---------- People directory ----------
function renderPeople(main) {
  clear(main);
  var card = el('section', { class: 'card' });
  card.appendChild(el('h2', { text: 'People Directory' }));
  var search = el('input', { type: 'search', placeholder: 'Search name…', 'aria-label': 'Search people' });
  var typeSel = el('select', { 'aria-label': 'Filter by type' });
  typeSel.appendChild(el('option', { value: '', text: 'All types' }));
  TYPES.forEach(function (t) { typeSel.appendChild(el('option', { value: t, text: t })); });
  var teamSel = el('select', { 'aria-label': 'Filter by team' });
  teamSel.appendChild(el('option', { value: '', text: 'All teams' }));
  TEAMS.forEach(function (t) { teamSel.appendChild(el('option', { value: t, text: t })); });
  var out = el('div');
  function draw() {
    clear(out);
    var q = search.value.trim().toLowerCase();
    var rows = state.people.filter(function (p) {
      if (typeSel.value && p.type !== typeSel.value) return false;
      if (teamSel.value && p.team !== teamSel.value) return false;
      if (q && (p.display_name + ' ' + (p.sort_name || '')).toLowerCase().indexOf(q) === -1) return false;
      return true;
    });
    var table = el('table', { 'aria-label': 'People directory' });
    table.appendChild(el('tr', null, ['Name', 'Type', 'Team', 'PGY', 'Start', 'End', 'Active'].map(function (h) {
      return el('th', { text: h, scope: 'col' });
    })));
    rows.forEach(function (p) {
      table.appendChild(el('tr', null, [
        el('td', { text: p.display_name }),
        el('td', { text: p.type || '' }),
        el('td', { text: p.team || p.team_raw || '' }),
        el('td', { text: p.pgy == null ? '' : String(p.pgy) }),
        el('td', { text: p.start_date ? fmtDate(p.start_date) : '' }),
        el('td', { text: p.end_date ? fmtDate(p.end_date) : '' }),
        el('td', { text: p.active === false ? 'No' : 'Yes' })
      ]));
    });
    out.appendChild(el('p', { class: 'muted small', text: rows.length + ' people' }));
    out.appendChild(el('div', { class: 'table-wrap' }, [table]));
  }
  [search, typeSel, teamSel].forEach(function (n) { n.addEventListener('input', draw); n.addEventListener('change', draw); });
  card.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, ['Search ', search]),
    el('label', null, ['Type ', typeSel]),
    el('label', null, ['Team ', teamSel])
  ]));
  card.appendChild(out);
  main.appendChild(card);
  draw();
}

// ---------- Edit Week ----------
var RESIDENT_STATUSES = ['Clinic', 'Admin', 'Out', 'Polk Dalton', 'Same Day Clinic',
  'Pediatrics', 'Transform Health', 'Derm', 'OBGYN', 'Inter. Med.', 'Inpatient',
  'Holiday', 'Called In', 'FAO'];
// "With Resident" is auto-derived in the week view (a resident in the same
// specialty clinic that half-day), so it is not a pickable faculty status.
var FACULTY_STATUSES = ['Clinic', 'Preceptor', 'Admin', 'Out', 'Inpatient', 'Holiday',
  'Derm', 'Inter. Med.', 'OBGYN', 'Pediatrics', 'Polk Dalton', 'Same Day Clinic',
  'Sports Med.', 'Transform Health', 'FAO'];
var APP_STATUSES = ['Clinic', 'Same Day Clinic', 'Admin', 'Out', 'Holiday', 'Shadow/Orient', 'Called In'];
var SOCIAL_WORK_STATUSES = ['Clinic', 'Admin', 'Out', 'Holiday', 'Called In', 'Shadow/Orient'];
var PHARMD_STATUSES = ['Clinic', 'Out', 'Called In', 'Holiday'];
var WITH_RESIDENT_SPECIALTIES = ['Derm', 'Inter. Med.', 'OBGYN', 'Pediatrics',
  'Polk Dalton', 'Sports Med.', 'Transform Health'];
function statusSelect(currentId, ariaLabel, person) {
  var sel = el('select', { 'aria-label': ariaLabel });
  sel.appendChild(el('option', { value: '', text: '—' }));
  var allowed = !person ? null
    : person.type === 'Resident' ? RESIDENT_STATUSES
    : person.type === 'Faculty' ? FACULTY_STATUSES
    : person.type === 'APP' ? APP_STATUSES
    : person.type === 'Social Work' ? SOCIAL_WORK_STATUSES
    : person.type === 'PharmD' ? PHARMD_STATUSES : null;
  var list = state.statuses.filter(function (s) {
    if (String(s.id) === String(currentId)) return true; // never hide an existing value
    if (s.active === false) return false;
    return !allowed || allowed.indexOf(s.name) !== -1;
  });
  if (allowed) list.sort(function (a, b) {
    var ia = allowed.indexOf(a.name), ib = allowed.indexOf(b.name);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  list
    .forEach(function (s) {
      sel.appendChild(el('option', { value: s.id, text: s.name, selected: String(s.id) === String(currentId) }));
    });
  if (currentId) sel.value = currentId;
  return sel;
}

// Out popup: note type / free text, coverage, and date range in one step
function openOutDialog(person, date, half, onDone) {
  var outStatus = state.statuses.filter(function (s) { return s.name === 'Out'; })[0];
  var overlay = el('div', { class: 'modal-overlay' });
  var box = el('div', { class: 'modal-box card', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'Mark ' + person.display_name + ' out' });
  box.appendChild(el('h3', { text: person.display_name + ' — Out' }));
  var noteSel = absenceNoteSelect('', 'Absence note');
  var freeText = el('input', { type: 'text', placeholder: 'Or type a custom note…',
    'aria-label': 'Custom absence note' });
  var covSel = coverageSelect('', 'Coverage for ' + person.display_name);
  var startDate = el('input', { type: 'date', value: date, 'aria-label': 'Start date' });
  var startHalf = el('select', { 'aria-label': 'Start half' }, [
    el('option', { value: 'AM', text: 'AM' }), el('option', { value: 'PM', text: 'PM' })]);
  startHalf.value = half;
  var endDate = el('input', { type: 'date', value: date, 'aria-label': 'End date' });
  var endHalf = el('select', { 'aria-label': 'End half' }, [
    el('option', { value: 'AM', text: 'AM' }), el('option', { value: 'PM', text: 'PM' })]);
  endHalf.value = half;
  function field(label, control) {
    return el('div', { class: 'field' }, [el('label', { text: label }), control]);
  }
  box.appendChild(field('Note', noteSel));
  box.appendChild(field('Custom note (optional, overrides dropdown)', freeText));
  box.appendChild(field('Coverage', covSel));
  box.appendChild(el('div', { class: 'field-row' }, [
    field('From', el('span', { class: 'date-half' }, [startDate, startHalf])),
    field('Through', el('span', { class: 'date-half' }, [endDate, endHalf]))
  ]));
  box.appendChild(el('p', { class: 'small muted',
    text: 'Applies Out to every weekday half-day in the range and adds the absence note/coverage below.' }));
  var msg = el('p', { class: 'small', 'aria-live': 'polite' });
  box.appendChild(msg);
  function close(result) { overlay.remove(); onDone(result); }
  var saveBtn = el('button', { type: 'button', text: 'Save absence', onclick: function () {
    var note = freeText.value.trim() || noteSel.value || null;
    var slots = [];
    var cur = startDate.value, guard = 0;
    if (!cur || !endDate.value || endDate.value < cur) {
      msg.textContent = 'Check the date range.'; return;
    }
    while (cur <= endDate.value && guard++ < 120) {
      var dow = parseISO(cur).getDay();
      if (dow >= 1 && dow <= 5) {
        ['AM', 'PM'].forEach(function (h) {
          if (cur === startDate.value && h === 'AM' && startHalf.value === 'PM') return;
          if (cur === endDate.value && h === 'PM' && endHalf.value === 'AM') return;
          slots.push({ person_id: person.id, date: cur, half: h, status_id: outStatus.id,
            source: 'editor', updated_by: state.user ? state.user.id : null,
            updated_at: new Date().toISOString() });
        });
      }
      cur = addDaysISO(cur, 1);
    }
    if (!slots.length) { msg.textContent = 'No weekday half-days in that range.'; return; }
    saveBtn.disabled = true; msg.textContent = 'Saving…';
    var weeks = {};
    slots.forEach(function (sl) { weeks[mondayOfISO(sl.date)] = true; });
    sb.from('assignments').upsert(slots, { onConflict: 'person_id,date,half' })
      .then(function (r) {
        if (r.error) throw r.error;
        return Promise.all(Object.keys(weeks).map(function (wk) {
          return sb.from('coverage_notes').upsert({
            person_id: person.id, week_start: wk,
            note_override: note, coverage_text: covSel.value || null
          }, { onConflict: 'person_id,week_start' });
        }));
      }).then(function (res) {
        res.forEach(function (r) { if (r.error) throw r.error; });
        showMessage(person.display_name + ' marked out (' + slots.length + ' half-days).', 'ok');
        close(true);
      }).catch(function (e) {
        saveBtn.disabled = false;
        msg.textContent = 'Save failed: ' + errText(e);
      });
  } });
  box.appendChild(el('div', { class: 'toolbar' }, [saveBtn,
    el('button', { type: 'button', class: 'secondary', text: 'Cancel',
      onclick: function () { close(false); } })]));
  overlay.appendChild(box);
  overlay.addEventListener('click', function (ev) { if (ev.target === overlay) close(false); });
  document.body.appendChild(overlay);
  noteSel.focus();
}


// FAO popup: free-text time range (e.g. 2-4 PM)
function openFaoDialog(person, date, half, statusId, onDone) {
  var overlay = el('div', { class: 'modal-overlay' });
  var box = el('div', { class: 'modal-box card', role: 'dialog', 'aria-modal': 'true',
    'aria-label': 'FAO time for ' + person.display_name });
  box.appendChild(el('h3', { text: person.display_name + ' — FAO' }));
  box.appendChild(el('p', { class: 'small muted',
    text: DAY_NAMES[weekdayIdx(date)] + ' ' + fmtDate(date) + ' ' + half }));
  var timeInput = el('input', { type: 'text', placeholder: 'e.g. 2-4 PM',
    'aria-label': 'FAO time range' });
  box.appendChild(el('div', { class: 'field' }, [
    el('label', { text: 'Time range' }), timeInput]));
  var msg = el('p', { class: 'small', 'aria-live': 'polite' });
  box.appendChild(msg);
  function close(result) { overlay.remove(); onDone(result); }
  var saveBtn = el('button', { type: 'button', text: 'Save FAO', onclick: function () {
    saveBtn.disabled = true; msg.textContent = 'Saving…';
    sb.from('assignments').upsert({
      person_id: person.id, date: date, half: half, status_id: statusId,
      note: timeInput.value.trim() || null, source: 'editor',
      updated_by: state.user ? state.user.id : null,
      updated_at: new Date().toISOString()
    }, { onConflict: 'person_id,date,half' }).then(function (r) {
      if (r.error) throw r.error;
      showMessage(person.display_name + ' FAO saved' +
        (timeInput.value.trim() ? ' (' + timeInput.value.trim() + ')' : '') + '.', 'ok');
      close(true);
    }).catch(function (e) {
      saveBtn.disabled = false;
      msg.textContent = 'Save failed: ' + errText(e);
    });
  } });
  box.appendChild(el('div', { class: 'toolbar' }, [saveBtn,
    el('button', { type: 'button', class: 'secondary', text: 'Cancel',
      onclick: function () { close(false); } })]));
  overlay.appendChild(box);
  overlay.addEventListener('click', function (ev) { if (ev.target === overlay) close(false); });
  document.body.appendChild(overlay);
  timeInput.focus();
}

function upsertAssignment(personId, date, half, statusId, source) {
  if (!statusId) {
    return sb.from('assignments').delete()
      .eq('person_id', personId).eq('date', date).eq('half', half)
      .then(function (r) { if (r.error) throw r.error; });
  }
  return sb.from('assignments').upsert({
    person_id: personId, date: date, half: half, status_id: statusId,
    source: source || 'editor',
    updated_by: state.user ? state.user.id : null,
    updated_at: new Date().toISOString()
  }, { onConflict: 'person_id,date,half' }).then(function (r) { if (r.error) throw r.error; });
}
function fm3PrepDay(startISO) {
  // Settled rule: Mon->prior Fri, Tue->prior Fri, Wed-Fri->-2d, Sat->Tue, Sun->Fri
  var dow = parseISO(startISO).getDay(); // Sun=0
  var back = { 0: 2, 1: 3, 2: 4, 3: 2, 4: 2, 5: 2, 6: 4 }[dow];
  return addDaysISO(startISO, -back);
}

// Stack AM/PM selects into one column per day + name filter
function stackGrid(table) {
  var rows = table.querySelectorAll('tr');
  rows.forEach(function (tr, ri) {
    var cells = Array.prototype.slice.call(tr.children);
    if (cells.length !== 11) { // group rows span all
      if (cells.length === 1 && cells[0].colSpan === 11) cells[0].colSpan = 6;
      return;
    }
    for (var d = 0; d < 5; d++) {
      var am = cells[1 + d * 2], pm = cells[2 + d * 2];
      if (ri === 0) {
        am.textContent = am.textContent.replace(/ AM$/, '');
        pm.remove();
      } else {
        var amKids = Array.prototype.slice.call(am.childNodes);
        var pmKids = Array.prototype.slice.call(pm.childNodes);
        clear(am);
        am.appendChild(el('label', { class: 'half-label', text: 'AM' }));
        amKids.forEach(function (k) { am.appendChild(k); });
        am.appendChild(el('label', { class: 'half-label', text: 'PM' }));
        pmKids.forEach(function (k) { am.appendChild(k); });
        pm.remove();
      }
    }
  });
}
function gridFilter(table, placeholder) {
  var input = el('input', { type: 'search', placeholder: placeholder || 'Filter by name…',
    'aria-label': 'Filter people by name', class: 'grid-filter' });
  input.addEventListener('input', function () {
    var q = input.value.trim().toLowerCase();
    table.querySelectorAll('tr').forEach(function (tr, ri) {
      if (ri === 0) return;
      var first = tr.children[0];
      if (!first) return;
      if (first.colSpan > 1) { tr.style.display = q ? 'none' : ''; return; }
      tr.style.display = (!q || first.textContent.toLowerCase().indexOf(q) !== -1) ? '' : 'none';
    });
  });
  return input;
}

function renderEditWeek(main) {
  var weekStart = state.editWeekStart;
  var weekEnd = addDaysISO(weekStart, 4);
  loadingInto(main, 'Loading editor…');
  return Promise.all([
    fetchAssignments(weekStart, weekEnd),
    sb.from('week_notes').select('*').eq('week_start', weekStart).maybeSingle(),
    sb.from('coverage_notes').select('*').eq('week_start', weekStart).limit(500),
    sb.from('absences_manual').select('*').eq('week_start', weekStart).order('sort_order').limit(500),
    sb.from('call_schedule').select('*').eq('kind', 'HS Call').eq('date', addDaysISO(weekStart, -1)).limit(50),
    sb.from('fm3_blocks').select('*').gte('start_date', weekStart).lte('start_date', addDaysISO(weekStart, 10)).limit(100)
  ]).then(function (res) {
    res.forEach(function (r) { if (r && r.error) throw r.error; });
    drawEditWeek(main, {
      weekStart: weekStart, assignments: res[0], weekNotes: res[1].data || null,
      coverageNotes: res[2].data || [], manualAbsences: res[3].data || [],
      hsCall: res[4].data || [], fm3: res[5].data || []
    });
  }).catch(function (e) { errorCard(main, 'Could not load the editor', e); });
}
function drawEditWeek(main, d) {
  clear(main);
  var map = assignmentMap(d.assignments);
  var statusLine = el('p', { class: 'small', 'aria-live': 'polite', text: '' });
  main.appendChild(el('h2', { text: 'Edit Week' }));
  main.appendChild(weekToolbar(d.weekStart, function (w) { state.editWeekStart = w; storeWeek('turfland-edit-week', w); renderEditWeek(main); }));
  main.appendChild(statusLine);
  // Resident:preceptor ratio bar (target 3:1), updates as cells change
  var ratioWrap = el('div', { class: 'card ratio-card' });
  main.appendChild(ratioWrap);
  function drawRatio() {
    clear(ratioWrap);
    var table = el('table', { class: 'ratio-table', 'aria-label': 'Resident to preceptor ratio' });
    var head = el('tr', null, [el('th', { text: '' })]);
    for (var di = 0; di < 5; di++) {
      var th = el('th', { text: DAY_NAMES[di] + ' ' + fmtShort(addDaysISO(d.weekStart, di)) });
      th.colSpan = 2; head.appendChild(th);
    }
    table.appendChild(head);
    var sub = el('tr', null, [el('th', { text: '' })]);
    for (var di2 = 0; di2 < 10; di2++) sub.appendChild(el('th', { text: di2 % 2 ? 'PM' : 'AM' }));
    table.appendChild(sub);
    var counts = [];
    for (var di3 = 0; di3 < 5; di3++) {
      ['AM', 'PM'].forEach(function (half) {
        var date = addDaysISO(d.weekStart, di3);
        var residents = 0, preceptors = 0;
        state.people.forEach(function (person) {
          var a = map[person.id + '|' + date + '|' + half];
          if (!a) return;
          var st = state.statusById[a.status_id];
          if (!st) return;
          if (person.type === 'Resident' && isClinicStatus(st)) residents++;
          if (hasComponent(st, ['Preceptor'])) preceptors++;
        });
        counts.push({ residents: residents, preceptors: preceptors });
      });
    }
    var totRow = el('tr', null, [el('td', { class: 'ratio-label', text: 'Total Residents' })]);
    counts.forEach(function (c) { totRow.appendChild(el('td', { text: String(c.residents) })); });
    table.appendChild(totRow);
    var ratioRow = el('tr', null, [el('td', { class: 'ratio-label', text: 'Resident:Preceptor Ratio' })]);
    counts.forEach(function (c) {
      var text, cls;
      if (!c.preceptors) { text = c.residents ? 'No Preceptors' : '—'; cls = c.residents ? 'ratio-bad' : ''; }
      else {
        var r = c.residents / c.preceptors;
        text = String(Math.round(r * 100) / 100);
        cls = r > 3 ? 'ratio-bad' : 'ratio-ok';
      }
      ratioRow.appendChild(el('td', { class: cls, text: text }));
    });
    table.appendChild(ratioRow);
    ratioWrap.appendChild(el('div', { class: 'table-wrap' }, [table]));
  }
  drawRatio();

  // Auto-rule suggestions (fill blanks only, never overwrite)
  var outStatus = state.statuses.filter(function (s) { return s.name === 'Out'; })[0];
  var suggestions = [];
  d.hsCall.forEach(function (c) {
    if (!c.person_id) return;
    suggestions.push({
      key: 'hs|' + c.person_id + '|' + d.weekStart, person_id: c.person_id, date: d.weekStart,
      label: personName(c.person_id, c.person_raw) + ' — Out Mon ' + fmtShort(d.weekStart) + ' AM/PM (post HS call ' + fmtShort(c.date) + ')',
      note: 'OUT - Post HS Call', source: 'auto_ob'
    });
  });
  d.fm3.forEach(function (f) {
    if (!f.person_id || !f.start_date) return;
    var prep = fm3PrepDay(f.start_date);
    if (prep < d.weekStart || prep > addDaysISO(d.weekStart, 4)) return;
    suggestions.push({
      key: 'fm3|' + f.person_id + '|' + prep, person_id: f.person_id, date: prep,
      label: personName(f.person_id, f.person_raw) + ' — Out ' + DAY_NAMES[weekdayIdx(prep)] + ' ' + fmtShort(prep) +
        ' AM/PM (FM3 prep, block starts ' + fmtShort(f.start_date) + ')',
      note: 'OUT - FM3', source: 'auto_fm3'
    });
  });
  suggestions = suggestions.filter(function (s) {
    if (state.dismissedSuggestions[s.key]) return false;
    return !map[s.person_id + '|' + s.date + '|AM'] || !map[s.person_id + '|' + s.date + '|PM'];
  });
  if (suggestions.length && outStatus) {
    var sugCard = el('section', { class: 'card' });
    sugCard.appendChild(el('h3', { text: 'Auto-rule suggestions (blank cells only)' }));
    suggestions.forEach(function (s) {
      var row = el('div', { class: 'suggestion' }, [
        el('span', { text: s.label }),
        el('span', null, [
          el('button', { type: 'button', onclick: function () {
            var jobs = ['AM', 'PM'].filter(function (half) { return !map[s.person_id + '|' + s.date + '|' + half]; })
              .map(function (half) { return upsertAssignment(s.person_id, s.date, half, outStatus.id, s.source); });
            Promise.all(jobs).then(function () {
              return sb.from('coverage_notes').select('*')
                .eq('person_id', s.person_id).eq('week_start', d.weekStart).maybeSingle();
            }).then(function (r) {
              if (r.error) throw r.error;
              if (r.data && r.data.note_override) return null;
              return sb.from('coverage_notes').upsert({
                person_id: s.person_id, week_start: d.weekStart,
                coverage_text: r.data ? r.data.coverage_text : null,
                dates_text: r.data ? r.data.dates_text : null,
                note_override: s.note
              }, { onConflict: 'person_id,week_start' }).then(function (rr) { if (rr.error) throw rr.error; });
            }).then(function () {
              showMessage('Applied: ' + s.label, 'ok');
              renderEditWeek(main);
            }).catch(function (e) { showMessage('Could not apply suggestion: ' + errText(e), 'error'); });
          } }, ['Apply']),
          ' ',
          el('button', { type: 'button', class: 'secondary', onclick: function () {
            state.dismissedSuggestions[s.key] = true; row.remove();
          } }, ['Dismiss'])
        ])
      ]);
      sugCard.appendChild(row);
    });
    main.appendChild(sugCard);
  }

  // Apply defaults
  var showAll = el('input', { type: 'checkbox', id: 'edit-show-all', 'aria-label': 'Show all people regardless of start/end dates' });
  var gridWrap = el('div');
  function drawGrid() {
    clear(gridWrap);
    var people = state.people.filter(function (p) {
      if (p.active === false && !showAll.checked) return false;
      return showAll.checked || personActiveInWeek(p, d.weekStart);
    }).slice().sort(function (a, b) {
      var ta = TYPES.indexOf(a.type), tb = TYPES.indexOf(b.type);
      if (ta !== tb) return ta - tb;
      var ga = a.team || a.team_raw || '', gb = b.team || b.team_raw || '';
      if (ga !== gb) return ga.localeCompare(gb);
      return sortPeople(a, b);
    });
    var table = el('table', { class: 'edit-grid', 'aria-label': 'Edit week grid' });
    var head = el('tr', null, [el('th', { text: 'Person', scope: 'col' })]);
    for (var di = 0; di < 5; di++) {
      ['AM', 'PM'].forEach(function (half) {
        head.appendChild(el('th', { scope: 'col', text: DAY_NAMES[di] + ' ' + fmtShort(addDaysISO(d.weekStart, di)) + ' ' + half }));
      });
    }
    table.appendChild(head);
    var lastGroup = null;
    people.forEach(function (person) {
      var group = person.type + (person.team ? ' · ' + person.team : (person.team_raw ? ' · ' + person.team_raw : ''));
      if (group !== lastGroup) {
        lastGroup = group;
        var gr = el('tr', { class: 'group-row' });
        var td = el('td', { text: group }); td.colSpan = 11;
        gr.appendChild(td); table.appendChild(gr);
      }
      var tr = el('tr');
      tr.appendChild(el('td', { text: person.display_name }));
      for (var di2 = 0; di2 < 5; di2++) {
        (function (di2) {
          ['AM', 'PM'].forEach(function (half) {
            var date = addDaysISO(d.weekStart, di2);
            var existing = map[person.id + '|' + date + '|' + half];
            var sel = statusSelect(existing ? existing.status_id : '',
              person.display_name + ' ' + DAY_NAMES[di2] + ' ' + half + ' status', person);
            sel.addEventListener('change', function () {
              var chosen = sel.value ? state.statusById[sel.value] : null;
              if (chosen && hasComponent(chosen, ['FAO'])) {
                var prevFaoId = map[person.id + '|' + date + '|' + half]
                  ? map[person.id + '|' + date + '|' + half].status_id : '';
                openFaoDialog(person, date, half, sel.value, function (saved) {
                  if (saved) {
                    map[person.id + '|' + date + '|' + half] =
                      { person_id: person.id, date: date, half: half, status_id: sel.value };
                    drawRatio();
                  } else {
                    sel.value = prevFaoId;
                  }
                });
                return;
              }
              if (chosen && chosen.name === 'Out') {
                var prevId = map[person.id + '|' + date + '|' + half]
                  ? map[person.id + '|' + date + '|' + half].status_id : '';
                openOutDialog(person, date, half, function (saved) {
                  if (saved) {
                    var y = window.scrollY;
                    renderEditWeek(main).then(function () { window.scrollTo(0, y); });
                  } else {
                    sel.value = prevId;
                  }
                });
                return;
              }
              var prev = map[person.id + '|' + date + '|' + half];
              var prevStatus = prev ? state.statusById[prev.status_id] : null;
              var newStatus = sel.value ? state.statusById[sel.value] : null;
              var absenceChange = isAbsenceStatus(prevStatus) || isAbsenceStatus(newStatus);
              sel.disabled = true;
              statusLine.textContent = 'Saving ' + person.display_name + ' ' + DAY_NAMES[di2] + ' ' + half + '…';
              upsertAssignment(person.id, date, half, sel.value || null, 'editor').then(function () {
                sel.disabled = false;
                sel.classList.add('cell-saved'); sel.classList.remove('cell-error');
                statusLine.textContent = 'Saved ' + person.display_name + ' ' + DAY_NAMES[di2] + ' ' + half + '.';
                if (sel.value) map[person.id + '|' + date + '|' + half] = { person_id: person.id, date: date, half: half, status_id: sel.value };
                else delete map[person.id + '|' + date + '|' + half];
                drawRatio();
                if (absenceChange) {
                  // Refresh so the Absence Coverage Notes list below picks up
                  // the new/removed absence without a manual reload.
                  var y = window.scrollY;
                  renderEditWeek(main).then(function () { window.scrollTo(0, y); });
                }
              }).catch(function (e) {
                sel.disabled = false;
                sel.classList.add('cell-error');
                statusLine.textContent = 'Save failed: ' + errText(e);
              });
            });
            tr.appendChild(el('td', null, [sel]));
          });
        })(di2);
      }
      table.appendChild(tr);
    });
    stackGrid(table);
    gridWrap.appendChild(gridFilter(table));
    gridWrap.appendChild(el('div', { class: 'edit-grid-wrap' }, [table]));
  }
  showAll.addEventListener('change', drawGrid);
  main.appendChild(el('div', { class: 'toolbar' }, [
    el('label', null, [showAll, ' Show all people (ignore start/end dates)']),
    el('button', { type: 'button', class: 'secondary', onclick: function () {
      sb.from('default_patterns').select('*').limit(2000).then(function (r) {
        if (r.error) throw r.error;
        var jobs = [];
        (r.data || []).forEach(function (p) {
          if (p.weekday < 1 || p.weekday > 5) return;
          var date = addDaysISO(d.weekStart, p.weekday - 1);
          if (!map[p.person_id + '|' + date + '|' + p.half]) {
            jobs.push({ person_id: p.person_id, date: date, half: p.half, status_id: p.status_id });
          }
        });
        if (!jobs.length) { showMessage('No blank cells match default patterns this week.', 'ok'); return null; }
        if (!window.confirm('Fill ' + jobs.length + ' blank cell(s) from default patterns? Existing entries are never overwritten.')) return null;
        return Promise.all(jobs.map(function (j) {
          return upsertAssignment(j.person_id, j.date, j.half, j.status_id, 'default');
        })).then(function () {
          showMessage('Applied defaults to ' + jobs.length + ' cell(s).', 'ok');
          renderEditWeek(main);
        });
      }).catch(function (e) { showMessage('Apply defaults failed: ' + errText(e), 'error'); });
    } }, ['Apply defaults (fill blanks only)'])
  ]));
  main.appendChild(gridWrap);
  drawGrid();

  // Coverage note editing per absent person (+ anyone with a coverage row)
  var covCard = el('section', { class: 'card' });
  covCard.appendChild(el('h3', { text: 'Absence Coverage Notes' }));
  var derived = derivedAbsences(d);
  var covByPerson = {};
  d.coverageNotes.forEach(function (c) { covByPerson[c.person_id] = c; });
  var covPersonIds = {};
  Object.keys(derived).forEach(function (id) { covPersonIds[id] = true; });
  Object.keys(covByPerson).forEach(function (id) { covPersonIds[id] = true; });
  var covIds = Object.keys(covPersonIds);
  if (!covIds.length) covCard.appendChild(el('p', { class: 'muted', text: 'No absences this week.' }));
  covIds.forEach(function (pid) {
    var cov = covByPerson[pid] || {};
    var derivedText = derived[pid] ? collapseAbsenceDates(derived[pid].entries, d.weekStart) : '';
    var noteInput = absenceNoteSelect(cov.note_override || '', 'Absence note for ' + personName(pid));
    var coverageInput = coverageSelect(cov.coverage_text || '', 'Coverage for ' + personName(pid));
    covCard.appendChild(el('div', { class: 'field-row' }, [
      el('div', { class: 'field' }, [el('label', { text: personName(pid) }),
        el('p', { class: 'muted', text: derivedText || cov.dates_text || '—' })]),
      el('div', { class: 'field' }, [el('label', { text: 'Note' }), noteInput]),
      el('div', { class: 'field' }, [el('label', { text: 'Coverage' }), coverageInput]),
      el('div', { class: 'field' }, [el('label', { text: ' ' }),
        el('button', { type: 'button', onclick: function () {
          sb.from('coverage_notes').upsert({
            person_id: pid, week_start: d.weekStart,
            dates_text: cov.dates_text || null,
            note_override: noteFree.value.trim() || noteInput.value || null,
            coverage_text: coverageInput.value || null
          }, { onConflict: 'person_id,week_start' }).then(function (r) {
            if (r.error) throw r.error;
            showMessage('Coverage saved for ' + personName(pid) + '.', 'ok');
          }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
        } }, ['Save'])])
    ]));
  });
  main.appendChild(covCard);

  // Manual absence rows
  var manualCard = el('section', { class: 'card' });
  manualCard.appendChild(el('h3', { text: 'Manual Absence Rows (Other- …)' }));
  function manualRow(m) {
    var nameI = el('input', { type: 'text', value: m ? m.display_name : '', placeholder: 'Other- Name', 'aria-label': 'Manual absence name' });
    var datesI = el('input', { type: 'text', value: m ? m.dates_text || '' : '', placeholder: 'Dates text', 'aria-label': 'Manual absence dates' });
    var noteI = el('input', { type: 'text', value: m ? m.note || '' : '', placeholder: 'Note', 'aria-label': 'Manual absence note' });
    var covI = coverageSelect(m ? m.coverage_text || '' : '', 'Manual absence coverage');
    var actions = el('span', null, [
      el('button', { type: 'button', onclick: function () {
        var payload = {
          week_start: d.weekStart, display_name: nameI.value.trim(),
          dates_text: datesI.value || null, note: noteI.value || null,
          coverage_text: covI.value || null,
          sort_order: m ? m.sort_order
            : d.manualAbsences.reduce(function (mx, x) { return Math.max(mx, x.sort_order || 0); }, 0) + 1
        };
        if (!payload.display_name) { showMessage('Manual absence needs a name.', 'warning'); return; }
        var q = m ? sb.from('absences_manual').update(payload).eq('id', m.id)
                  : sb.from('absences_manual').insert(payload);
        q.then(function (r) {
          if (r.error) throw r.error;
          showMessage('Manual absence saved.', 'ok'); renderEditWeek(main);
        }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
      } }, [m ? 'Save' : 'Add'])
    ]);
    if (m) {
      actions.appendChild(document.createTextNode(' '));
      actions.appendChild(el('button', { type: 'button', class: 'danger', onclick: function () {
        if (!window.confirm('Delete this manual absence row?')) return;
        sb.from('absences_manual').delete().eq('id', m.id).then(function (r) {
          if (r.error) throw r.error;
          showMessage('Deleted.', 'ok'); renderEditWeek(main);
        }).catch(function (e) { showMessage('Delete failed: ' + errText(e), 'error'); });
      } }, ['Delete']));
    }
    return el('div', { class: 'field-row' }, [
      el('div', { class: 'field' }, [el('label', { text: 'Name' }), nameI]),
      el('div', { class: 'field' }, [el('label', { text: 'Dates' }), datesI]),
      el('div', { class: 'field' }, [el('label', { text: 'Note' }), noteI]),
      el('div', { class: 'field' }, [el('label', { text: 'Coverage' }), covI]),
      el('div', { class: 'field' }, [el('label', { text: ' ' }), actions])
    ]);
  }
  d.manualAbsences.forEach(function (m) { manualCard.appendChild(manualRow(m)); });
  manualCard.appendChild(manualRow(null));
  main.appendChild(manualCard);
}

// ---------- People editor ----------
function textField(label, value, attrs) {
  var input = el('input', Object.assign({ type: 'text', value: value == null ? '' : value, 'aria-label': label }, attrs || {}));
  return { wrap: el('div', { class: 'field' }, [el('label', { text: label }), input]), input: input };
}
function selectField(label, options, value) {
  var sel = el('select', { 'aria-label': label });
  options.forEach(function (o) {
    sel.appendChild(el('option', { value: o[0], text: o[1], selected: String(o[0]) === String(value == null ? '' : value) }));
  });
  if (value != null) sel.value = value;
  return { wrap: el('div', { class: 'field' }, [el('label', { text: label }), sel]), input: sel };
}
function renderPeopleEditor(main) {
  clear(main);
  main.appendChild(el('h2', { text: 'People Editor' }));
  var editing = null;
  var formCard = el('section', { class: 'card' });
  var listCard = el('section', { class: 'card' });
  main.appendChild(formCard); main.appendChild(listCard);

  function drawForm() {
    clear(formCard);
    var p = editing || {};
    formCard.appendChild(el('h3', { text: editing ? 'Edit ' + p.display_name : 'Add person' }));
    var displayName = textField('Display name', p.display_name);
    var sortName = textField('Sort name', p.sort_name);
    var type = selectField('Type', TYPES.map(function (t) { return [t, t]; }), p.type || 'Resident');
    var team = selectField('Team', [['', '(none)']].concat(TEAMS.map(function (t) { return [t, t]; })), p.team || '');
    var teamRaw = textField('Team (raw, e.g. ZZ-Other)', p.team_raw);
    var pgy = textField('PGY', p.pgy, { type: 'number', min: '1', max: '9' });
    var start = textField('Start date', p.start_date, { type: 'date' });
    var end = textField('End date', p.end_date, { type: 'date' });
    var sortOrder = textField('Sort order', p.sort_order, { type: 'number' });
    var active = selectField('Active', [['true', 'Yes'], ['false', 'No']], p.active === false ? 'false' : 'true');
    formCard.appendChild(el('div', { class: 'field-row' }, [displayName.wrap, sortName.wrap, type.wrap, team.wrap, teamRaw.wrap]));
    formCard.appendChild(el('div', { class: 'field-row' }, [pgy.wrap, start.wrap, end.wrap, sortOrder.wrap, active.wrap]));
    formCard.appendChild(el('div', { class: 'toolbar' }, [
      el('button', { type: 'button', onclick: function () {
        var payload = {
          display_name: displayName.input.value.trim(),
          sort_name: sortName.input.value.trim() || displayName.input.value.trim(),
          type: type.input.value,
          team: team.input.value || null,
          team_raw: teamRaw.input.value.trim() || team.input.value || null,
          pgy: pgy.input.value === '' ? null : +pgy.input.value,
          start_date: start.input.value || null,
          end_date: end.input.value || null,
          sort_order: sortOrder.input.value === '' ? null : +sortOrder.input.value,
          active: active.input.value === 'true'
        };
        if (!payload.display_name) { showMessage('Display name is required.', 'warning'); return; }
        var q = editing ? sb.from('people').update(payload).eq('id', editing.id)
                        : sb.from('people').insert(payload);
        q.then(function (r) {
          if (r.error) throw r.error;
          showMessage('Person saved.', 'ok');
          editing = null;
          return loadReferenceData().then(function () { drawForm(); drawList(); });
        }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
      } }, [editing ? 'Save changes' : 'Add person']),
      editing ? el('button', { type: 'button', class: 'secondary', onclick: function () { editing = null; drawForm(); } }, ['Cancel']) : null
    ]));
  }
  function drawList() {
    clear(listCard);
    listCard.appendChild(el('h3', { text: 'All people (' + state.people.length + ')' }));
    var table = el('table', { 'aria-label': 'People editor list' });
    table.appendChild(el('tr', null, ['Name', 'Type', 'Team', 'PGY', 'Start', 'End', 'Active', ''].map(function (h) {
      return el('th', { text: h, scope: 'col' });
    })));
    state.people.forEach(function (p) {
      table.appendChild(el('tr', null, [
        el('td', { text: p.display_name }), el('td', { text: p.type || '' }),
        el('td', { text: p.team || p.team_raw || '' }),
        el('td', { text: p.pgy == null ? '' : String(p.pgy) }),
        el('td', { text: p.start_date || '' }), el('td', { text: p.end_date || '' }),
        el('td', { text: p.active === false ? 'No' : 'Yes' }),
        el('td', null, [
          el('button', { type: 'button', class: 'secondary', onclick: function () { editing = p; drawForm(); window.scrollTo(0, 0); } }, ['Edit']),
          ' ',
          p.active === false
            ? el('button', { type: 'button', class: 'secondary', onclick: function () { setActive(p, true); } }, ['Reactivate'])
            : el('button', { type: 'button', class: 'danger', onclick: function () {
                if (window.confirm('Deactivate ' + p.display_name + '? Their schedule history is kept.')) setActive(p, false);
              } }, ['Deactivate'])
        ])
      ]));
    });
    listCard.appendChild(el('div', { class: 'table-wrap' }, [table]));
  }
  function setActive(p, active) {
    sb.from('people').update({ active: active }).eq('id', p.id).then(function (r) {
      if (r.error) throw r.error;
      return loadReferenceData();
    }).then(function () { drawForm(); drawList(); showMessage('Updated ' + p.display_name + '.', 'ok'); })
      .catch(function (e) { showMessage('Update failed: ' + errText(e), 'error'); });
  }
  drawForm(); drawList();
}


// ---------- Resident Blocks ----------
function renderResidentBlocks(main) {
  loadingInto(main, 'Loading resident blocks…');
  Promise.all([
    sb.from('rotation_blocks').select('*').order('start_date').limit(200),
    sb.from('rotations').select('*').limit(2000)
  ]).then(function (res) {
    if (res[0].error) throw res[0].error;
    if (res[1].error) throw res[1].error;
    var allBlocks = res[0].data || [];
    function fiscalYear(iso) {
      var y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7));
      return m >= 7 ? y + 1 : y; // FY27 = Jul 2026-Jun 2027
    }
    var years = [];
    allBlocks.forEach(function (b) {
      var fy = fiscalYear(b.start_date);
      if (years.indexOf(fy) === -1) years.push(fy);
    });
    years.sort();
    var currentFY = fiscalYear(todayISO());
    if (!state.blocksFY || years.indexOf(state.blocksFY) === -1) {
      state.blocksFY = years.indexOf(currentFY) !== -1 ? currentFY : years[years.length - 1];
    }
    var blocks = allBlocks.filter(function (b) {
      return fiscalYear(b.start_date) === state.blocksFY;
    });
    var cellMap = {};
    (res[1].data || []).forEach(function (r) {
      if (!r.person_id || !r.block_id) return;
      var key = r.person_id + '|' + r.block_id;
      if (!cellMap[key]) cellMap[key] = [];
      cellMap[key].push(r);
    });
    clear(main);
    main.appendChild(el('h2', { text: 'Resident Blocks' }));
    if (isEditor()) main.appendChild(el('p', { class: 'muted small',
      text: 'Free text — click a cell, type the rotation, and tab/click away to save. Clear a cell to remove it.' }));
    if (years.length > 1) {
      var fySel = el('select', { 'aria-label': 'Fiscal year' });
      years.forEach(function (fy) {
        fySel.appendChild(el('option', { value: String(fy), text: 'FY' + String(fy).slice(2) +
          ' (Jul ' + (fy - 1) + '–Jun ' + fy + ')' + (fy === currentFY ? ' — current' : '') }));
      });
      fySel.value = String(state.blocksFY);
      fySel.addEventListener('change', function () {
        state.blocksFY = Number(fySel.value);
        renderResidentBlocks(main);
      });
      main.appendChild(el('div', { class: 'toolbar' }, [
        el('label', { text: 'Fiscal year ' }), fySel]));
    }
    var today = todayISO();
    var residents = state.people.filter(function (p) {
      return p.type === 'Resident' && p.active !== false;
    });
    [1, 2, 3, 4].forEach(function (pgy) {
      var group = residents.filter(function (p) { return p.pgy === pgy; })
        .sort(function (a, b) { return sortPeople(a, b); });
      if (!group.length) return;
      var card = el('section', { class: 'card' });
      var table = el('table', { class: 'blocks-table', 'aria-label': 'PGY' + pgy + ' resident blocks' });
      var head = el('tr', null, [el('th', { text: 'Resident' })].concat(blocks.map(function (b) {
        var current = b.start_date <= today && b.end_date >= today;
        return el('th', { class: current ? 'current-block' : '',
          text: (b.label || 'Block') + (b.header ? ' · ' + b.header : '') });
      })));
      table.appendChild(head);
      var sub = el('tr', null, [el('th', { text: 'PGY' + pgy })].concat(blocks.map(function (b) {
        return el('th', { class: 'muted small', text: fmtShort(b.start_date) + '–' + fmtShort(b.end_date) });
      })));
      table.appendChild(sub);
      group.forEach(function (person) {
        var tr = el('tr');
        tr.appendChild(el('td', { class: 'block-name team-bg-' + (person.team || ''),
          text: person.sort_name || person.display_name }));
        blocks.forEach(function (b) {
          var rows = cellMap[person.id + '|' + b.id] || [];
          var mainRow = rows.filter(function (r) { return r.kind === 'block'; })[0] || rows[0] || null;
          var extra = rows.filter(function (r) { return r !== mainRow; })
            .map(function (r) { return r.rotation_text; }).filter(Boolean).join(' / ');
          var text = mainRow ? (mainRow.rotation_text || '') : '';
          if (isEditor()) {
            var input = el('input', { type: 'text', class: 'block-cell', value: text,
              'aria-label': person.display_name + ' ' + (b.label || 'block') + ' rotation' });
            input.addEventListener('change', function () {
              var val = input.value.trim();
              input.disabled = true;
              var q;
              if (!val && mainRow) q = sb.from('rotations').delete().eq('id', mainRow.id);
              else if (mainRow) q = sb.from('rotations').update({ rotation_text: val }).eq('id', mainRow.id);
              else if (val) q = sb.from('rotations').insert({
                person_id: person.id, person_raw: person.sort_name || person.display_name,
                block_id: b.id, rotation_text: val, kind: 'block' }).select().single();
              else { input.disabled = false; return; }
              q.then(function (r) {
                input.disabled = false;
                if (r.error) throw r.error;
                if (r.data && r.data.id) mainRow = r.data;
                if (!val) mainRow = null;
                input.classList.add('cell-saved');
                showMessage('Saved ' + person.display_name + ' ' + (b.label || '') + '.', 'ok');
              }).catch(function (e) {
                input.disabled = false; input.classList.add('cell-error');
                showMessage('Save failed: ' + errText(e), 'error');
              });
            });
            var td = el('td', null, [input]);
            if (extra) td.appendChild(el('div', { class: 'muted small', text: extra }));
            tr.appendChild(td);
          } else {
            tr.appendChild(el('td', { text: [text, extra].filter(Boolean).join(' / ') }));
          }
        });
        table.appendChild(tr);
      });
      card.appendChild(el('div', { class: 'table-wrap' }, [table]));
      main.appendChild(card);
    });
  }).catch(function (e) { errorCard(main, 'Could not load resident blocks', e); });
}

// ---------- Rotation blocks editor ----------
function renderRotationsEditor(main) {
  loadingInto(main, 'Loading rotation blocks…');
  sb.from('rotation_blocks').select('*').order('start_date').limit(200).then(function (r) {
    if (r.error) throw r.error;
    drawRotationsEditor(main, r.data || []);
  }).catch(function (e) { errorCard(main, 'Could not load rotation blocks', e); });
}
function drawRotationsEditor(main, blocks) {
  clear(main);
  main.appendChild(el('h2', { text: 'Rotation Blocks' }));
  var editingBlock = null;
  var blockForm = el('section', { class: 'card' });
  var listCard = el('section', { class: 'card' });
  main.appendChild(blockForm); main.appendChild(listCard);

  function reload() { renderRotationsEditor(main); }
  function drawBlockForm() {
    clear(blockForm);
    var b = editingBlock || {};
    blockForm.appendChild(el('h3', { text: editingBlock ? 'Edit block' : 'Add block' }));
    var label = textField('Label', b.label);
    var header = textField('Header', b.header);
    var start = textField('Start date', b.start_date, { type: 'date' });
    var end = textField('End date', b.end_date, { type: 'date' });
    blockForm.appendChild(el('div', { class: 'field-row' }, [label.wrap, header.wrap, start.wrap, end.wrap]));
    blockForm.appendChild(el('div', { class: 'toolbar' }, [
      el('button', { type: 'button', onclick: function () {
        var payload = {
          label: label.input.value.trim() || null, header: header.input.value.trim() || null,
          start_date: start.input.value || null, end_date: end.input.value || null
        };
        if (!payload.start_date || !payload.end_date) { showMessage('Block needs start and end dates.', 'warning'); return; }
        var q = editingBlock ? sb.from('rotation_blocks').update(payload).eq('id', editingBlock.id)
                             : sb.from('rotation_blocks').insert(payload);
        q.then(function (r) {
          if (r.error) throw r.error;
          showMessage('Block saved.', 'ok'); reload();
        }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
      } }, [editingBlock ? 'Save block' : 'Add block']),
      editingBlock ? el('button', { type: 'button', class: 'secondary', onclick: function () { editingBlock = null; drawBlockForm(); } }, ['Cancel']) : null
    ]));
  }
  function drawList() {
    clear(listCard);
    if (!blocks.length) { listCard.appendChild(el('p', { class: 'muted', text: 'No rotation blocks yet.' })); return; }
    blocks.forEach(function (block) {
      var section = el('div');
      section.appendChild(el('h3', { text: (block.label || block.header || 'Block') + ' · ' + fmtDate(block.start_date) + ' – ' + fmtDate(block.end_date) }));
      var startInput = el('input', { type: 'date', value: block.start_date || '',
        'aria-label': 'Start date for ' + (block.label || 'block') });
      var endInput = el('input', { type: 'date', value: block.end_date || '',
        'aria-label': 'End date for ' + (block.label || 'block') });
      section.appendChild(el('div', { class: 'toolbar' }, [
        startInput, el('span', { text: '–' }), endInput,
        el('button', { type: 'button', class: 'secondary', onclick: function () {
          if (!startInput.value || !endInput.value) { showMessage('Block needs start and end dates.', 'warning'); return; }
          sb.from('rotation_blocks').update({ start_date: startInput.value, end_date: endInput.value })
            .eq('id', block.id).then(function (r) {
              if (r.error) throw r.error;
              showMessage('Block dates saved: ' + fmtDate(startInput.value) + ' – ' + fmtDate(endInput.value) + '.', 'ok');
              reload();
            }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
        } }, ['Save dates (' + fmtShort(block.start_date) + ' – ' + fmtShort(block.end_date) + ')']),
        el('button', { type: 'button', class: 'danger', onclick: function () {
          if (!window.confirm('Delete this block and its rotations?')) return;
          sb.from('rotations').delete().eq('block_id', block.id).then(function (r) {
            if (r.error) throw r.error;
            return sb.from('rotation_blocks').delete().eq('id', block.id);
          }).then(function (r) {
            if (r.error) throw r.error;
            showMessage('Block deleted.', 'ok'); reload();
          }).catch(function (e) { showMessage('Delete failed: ' + errText(e), 'error'); });
        } }, ['Delete block'])
      ]));
      var rotWrap = el('div', null, [el('p', { class: 'loading small', text: 'Loading rotations…' })]);
      section.appendChild(rotWrap);
      sb.from('rotations').select('*').eq('block_id', block.id).limit(1000).then(function (r) {
        if (r.error) throw r.error;
        clear(rotWrap);
        var table = el('table', { 'aria-label': 'Rotations in block' });
        table.appendChild(el('tr', null, ['Person', 'Rotation', ''].map(function (h) { return el('th', { text: h, scope: 'col' }); })));
        (r.data || []).forEach(function (rot) {
          var rotInput = el('input', { type: 'text', value: rot.rotation_text || '',
            'aria-label': 'Rotation for ' + personName(rot.person_id, rot.person_raw) });
          rotInput.addEventListener('change', function () {
            rotInput.disabled = true;
            sb.from('rotations').update({ rotation_text: rotInput.value.trim() || null })
              .eq('id', rot.id).then(function (rr) {
                rotInput.disabled = false;
                if (rr.error) throw rr.error;
                rotInput.classList.add('cell-saved');
                showMessage('Rotation saved for ' + personName(rot.person_id, rot.person_raw) + '.', 'ok');
              }).catch(function (e) {
                rotInput.disabled = false; rotInput.classList.add('cell-error');
                showMessage('Save failed: ' + errText(e), 'error');
              });
          });
          table.appendChild(el('tr', null, [
            el('td', { text: personName(rot.person_id, rot.person_raw) }),
            el('td', null, [rotInput]),
            el('td', null, [el('button', { type: 'button', class: 'danger', onclick: function () {
              sb.from('rotations').delete().eq('id', rot.id).then(function (rr) {
                if (rr.error) throw rr.error;
                showMessage('Rotation deleted.', 'ok'); reload();
              }).catch(function (e) { showMessage('Delete failed: ' + errText(e), 'error'); });
            } }, ['Delete'])])
          ]));
        });
        rotWrap.appendChild(el('div', { class: 'table-wrap' }, [table]));
        // add rotation row
        var personSel = personSelect(null, true);
        personSel.setAttribute('aria-label', 'Rotation person');
        var rawName = el('input', { type: 'text', placeholder: '…or raw name', 'aria-label': 'Raw person name' });
        var rotText = el('input', { type: 'text', placeholder: 'Rotation text', 'aria-label': 'Rotation text' });
        rotWrap.appendChild(el('div', { class: 'toolbar' }, [
          personSel, rawName, rotText,
          el('button', { type: 'button', onclick: function () {
            if (!personSel.value && !rawName.value.trim()) { showMessage('Pick a person or enter a raw name.', 'warning'); return; }
            sb.from('rotations').insert({
              person_id: personSel.value || null,
              person_raw: rawName.value.trim() || null,
              block_id: block.id,
              rotation_text: rotText.value.trim() || null,
              kind: 'block'
            }).then(function (rr) {
              if (rr.error) throw rr.error;
              showMessage('Rotation added.', 'ok'); reload();
            }).catch(function (e) { showMessage('Add failed: ' + errText(e), 'error'); });
          } }, ['Add rotation'])
        ]));
      }).catch(function (e) { clear(rotWrap); rotWrap.appendChild(el('p', { class: 'error-text', text: errText(e) })); });
      listCard.appendChild(section);
    });
  }
  drawBlockForm(); drawList();
}

// ---------- Change log (editors + admin) ----------
function renderChangeLog(main) {
  loadingInto(main, 'Loading change log…');
  Promise.all([
    sb.from('change_log').select('*').order('created_at', { ascending: false }).limit(200),
    sb.from('profiles').select('id,username,display_name').limit(200)
  ]).then(function (res) {
      var r = res[0];
      if (r.error) throw r.error;
      var actorNames = {};
      (res[1].data || []).forEach(function (p) {
        actorNames[p.id] = p.display_name || p.username;
      });
      clear(main);
      main.appendChild(el('h2', { text: 'Change Log (latest 200)' }));
      var rows = r.data || [];
      if (!rows.length) { main.appendChild(el('p', { class: 'muted', text: 'No changes recorded yet.' })); return; }
      var table = el('table', { 'aria-label': 'Change log' });
      table.appendChild(el('tr', null, ['When', 'Actor', 'Table', 'Record', 'Old', 'New'].map(function (h) {
        return el('th', { text: h, scope: 'col' });
      })));
      rows.forEach(function (row) {
        table.appendChild(el('tr', null, [
          el('td', { text: row.created_at ? new Date(row.created_at).toLocaleString() : '' }),
          el('td', { text: actorNames[row.actor] || row.actor || '' }),
          el('td', { text: row.table_name || '' }),
          el('td', { text: row.record_key || '' }),
          el('td', { text: row.old_value == null ? '' : String(row.old_value) }),
          el('td', { text: row.new_value == null ? '' : String(row.new_value) })
        ]));
      });
      main.appendChild(el('div', { class: 'table-wrap' }, [table]));
    }).catch(function (e) { errorCard(main, 'Could not load the change log', e); });
}

// ---------- Admin: statuses, settings, editors ----------
function callManageEditors(body) {
  return sb.auth.getSession().then(function (r) {
    var session = r.data && r.data.session;
    if (!session) throw new Error('Not signed in.');
    return fetch(cfg.SUPABASE_URL + '/functions/v1/manage-editors', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + session.access_token,
        'apikey': cfg.SUPABASE_ANON_KEY
      },
      body: JSON.stringify(body)
    });
  }).then(function (resp) {
    return resp.json().catch(function () { return {}; }).then(function (data) {
      if (!resp.ok) throw new Error((data && (data.error || data.message)) || ('Request failed (' + resp.status + ')'));
      return data;
    });
  });
}
function renderAdmin(main) {
  clear(main);
  main.appendChild(el('h2', { text: 'Manage Editors' }));

  // Statuses editor
  var statusCard = el('section', { class: 'card' });
  statusCard.appendChild(el('h3', { text: 'Statuses' }));
  var editingStatus = null;
  var statusForm = el('div');
  var statusList = el('div');
  statusCard.appendChild(statusForm); statusCard.appendChild(statusList);
  main.appendChild(statusCard);
  function drawStatusForm() {
    clear(statusForm);
    var s = editingStatus || {};
    var name = textField('Name (verbatim, composites included)', s.name);
    var category = selectField('Category',
      ['clinic', 'preceptor', 'absence', 'specialty', 'call', 'other'].map(function (c) { return [c, c]; }),
      s.category || 'other');
    var components = textField('Components (comma list)', componentsOf(s).join(', '));
    var counts = selectField('Counts in clinic total', [['true', 'Yes'], ['false', 'No']], s.counts_in_clinic_total ? 'true' : 'false');
    var absence = selectField('Is absence', [['true', 'Yes'], ['false', 'No']], s.is_absence ? 'true' : 'false');
    var color = textField('Color (hex, e.g. #92D050)', s.color);
    var sortOrder = textField('Sort order', s.sort_order, { type: 'number' });
    var active = selectField('Active', [['true', 'Yes'], ['false', 'No']], s.active === false ? 'false' : 'true');
    statusForm.appendChild(el('div', { class: 'field-row' }, [name.wrap, category.wrap, components.wrap]));
    statusForm.appendChild(el('div', { class: 'field-row' }, [counts.wrap, absence.wrap, color.wrap, sortOrder.wrap, active.wrap]));
    statusForm.appendChild(el('div', { class: 'toolbar' }, [
      el('button', { type: 'button', onclick: function () {
        var payload = {
          name: name.input.value.trim(),
          category: category.input.value,
          components: components.input.value.split(',').map(function (c) { return c.trim(); }).filter(Boolean),
          counts_in_clinic_total: counts.input.value === 'true',
          is_absence: absence.input.value === 'true',
          color: color.input.value || null,
          sort_order: sortOrder.input.value === '' ? null : +sortOrder.input.value,
          active: active.input.value === 'true'
        };
        if (!payload.name) { showMessage('Status name is required.', 'warning'); return; }
        if (!payload.components.length) payload.components = [payload.name];
        var q = editingStatus ? sb.from('statuses').update(payload).eq('id', editingStatus.id)
                              : sb.from('statuses').insert(payload);
        q.then(function (r) {
          if (r.error) throw r.error;
          editingStatus = null;
          return loadReferenceData();
        }).then(function () { drawStatusForm(); drawStatusList(); showMessage('Status saved.', 'ok'); })
          .catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
      } }, [editingStatus ? 'Save status' : 'Add status']),
      editingStatus ? el('button', { type: 'button', class: 'secondary', onclick: function () { editingStatus = null; drawStatusForm(); } }, ['Cancel']) : null
    ]));
  }
  function drawStatusList() {
    clear(statusList);
    var table = el('table', { 'aria-label': 'Statuses list' });
    table.appendChild(el('tr', null, ['Name', 'Category', 'Components', 'Counts', 'Absence', 'Color', 'Sort', 'Active', ''].map(function (h) {
      return el('th', { text: h, scope: 'col' });
    })));
    state.statuses.forEach(function (s) {
      table.appendChild(el('tr', null, [
        el('td', { text: s.name }), el('td', { text: s.category || '' }),
        el('td', { text: componentsOf(s).join(', ') }),
        el('td', { text: s.counts_in_clinic_total ? 'Yes' : 'No' }),
        el('td', { text: s.is_absence ? 'Yes' : 'No' }),
        el('td', { text: s.color || '' }),
        el('td', { text: s.sort_order == null ? '' : String(s.sort_order) }),
        el('td', { text: s.active === false ? 'No' : 'Yes' }),
        el('td', null, [el('button', { type: 'button', class: 'secondary', onclick: function () {
          editingStatus = s; drawStatusForm(); window.scrollTo(0, 0);
        } }, ['Edit'])])
      ]));
    });
    statusList.appendChild(el('div', { class: 'table-wrap' }, [table]));
  }
  drawStatusForm(); drawStatusList();

  // Settings
  var settingsCard = el('section', { class: 'card' });
  settingsCard.appendChild(el('h3', { text: 'Settings' }));
  var outages = textField('Outages URL', state.settings.outages_url || OUTAGES_FALLBACK, { type: 'url' });
  var siteTitle = textField('Site title', state.settings.site_title || 'Turfland Clinic Schedule');
  settingsCard.appendChild(el('div', { class: 'field-row' }, [outages.wrap, siteTitle.wrap]));
  settingsCard.appendChild(el('button', { type: 'button', onclick: function () {
    Promise.all([
      sb.from('settings').upsert({ key: 'outages_url', value: outages.input.value.trim() }, { onConflict: 'key' }),
      sb.from('settings').upsert({ key: 'site_title', value: siteTitle.input.value.trim() }, { onConflict: 'key' })
    ]).then(function (res) {
      res.forEach(function (r) { if (r.error) throw r.error; });
      return loadReferenceData();
    }).then(function () { showMessage('Settings saved.', 'ok'); })
      .catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
  } }, ['Save settings']));
  main.appendChild(settingsCard);

  // Manage editors (Edge Function, admin only)
  var editorsCard = el('section', { class: 'card' });
  editorsCard.appendChild(el('h3', { text: 'Manage Editors' }));
  var editorsOut = el('div', { 'aria-live': 'polite' });
  function loadEditors() {
    clear(editorsOut);
    editorsOut.appendChild(el('p', { class: 'loading', text: 'Loading editors…' }));
    callManageEditors({ action: 'list' }).then(function (data) {
      var editors = (data && (data.editors || data.profiles || data.data)) || (Array.isArray(data) ? data : []);
      clear(editorsOut);
      if (!editors.length) { editorsOut.appendChild(el('p', { class: 'muted', text: 'No editor accounts returned.' })); return; }
      var table = el('table', { 'aria-label': 'Editor accounts' });
      table.appendChild(el('tr', null, ['Username', 'Display name', 'Role', 'Active', 'Actions'].map(function (h) {
        return el('th', { text: h, scope: 'col' });
      })));
      editors.forEach(function (ed) {
        var actions = el('span');
        var resetBtn = el('button', { type: 'button', class: 'secondary', onclick: function () {
          var pw = window.prompt('New password for ' + ed.username + ':');
          if (!pw) return;
          callManageEditors({ action: 'reset-password', username: ed.username, password: pw })
            .then(function () { showMessage('Password reset for ' + ed.username + '.', 'ok'); })
            .catch(function (e) { showMessage('Reset failed: ' + errText(e), 'error'); });
        } }, ['Reset password']);
        actions.appendChild(resetBtn);
        actions.appendChild(document.createTextNode(' '));
        if (ed.active === false) {
          actions.appendChild(el('button', { type: 'button', class: 'secondary', onclick: function () {
            callManageEditors({ action: 'reactivate', username: ed.username })
              .then(function () { showMessage(ed.username + ' reactivated.', 'ok'); loadEditors(); })
              .catch(function (e) { showMessage('Reactivate failed: ' + errText(e), 'error'); });
          } }, ['Reactivate']));
        } else {
          actions.appendChild(el('button', { type: 'button', class: 'danger', onclick: function () {
            if (!window.confirm('Deactivate editor ' + ed.username + '?')) return;
            callManageEditors({ action: 'deactivate', username: ed.username })
              .then(function () { showMessage(ed.username + ' deactivated.', 'ok'); loadEditors(); })
              .catch(function (e) { showMessage('Deactivate failed: ' + errText(e), 'error'); });
          } }, ['Deactivate']));
        }
        table.appendChild(el('tr', null, [
          el('td', { text: ed.username || '' }),
          el('td', { text: ed.display_name || '' }),
          el('td', { text: ed.role || '' }),
          el('td', { text: ed.active === false ? 'No' : 'Yes' }),
          el('td', null, [actions])
        ]));
      });
      editorsOut.appendChild(el('div', { class: 'table-wrap' }, [table]));
    }).catch(function (e) {
      clear(editorsOut);
      editorsOut.appendChild(el('p', { class: 'error-text', text: 'Could not list editors: ' + errText(e) }));
    });
  }
  var newUsername = textField('New username', '');
  var newDisplay = textField('Display name', '');
  var newPassword = textField('Password', '', { type: 'password', autocomplete: 'new-password' });
  var newRole = selectField('Role', [['editor', 'Editor'], ['admin', 'Manage Editors']], 'editor');
  editorsCard.appendChild(el('div', { class: 'field-row' }, [newUsername.wrap, newDisplay.wrap, newPassword.wrap, newRole.wrap]));
  editorsCard.appendChild(el('div', { class: 'toolbar' }, [
    el('button', { type: 'button', onclick: function () {
      callManageEditors({
        action: 'create',
        username: newUsername.input.value.trim().toLowerCase(),
        display_name: newDisplay.input.value.trim(),
        password: newPassword.input.value,
        role: newRole.input.value
      }).then(function () {
        showMessage('Editor created.', 'ok');
        newUsername.input.value = ''; newDisplay.input.value = ''; newPassword.input.value = '';
        loadEditors();
      }).catch(function (e) { showMessage('Create failed: ' + errText(e), 'error'); });
    } }, ['Create editor']),
    el('button', { type: 'button', class: 'secondary', onclick: loadEditors }, ['Refresh list'])
  ]));
  editorsCard.appendChild(editorsOut);
  main.appendChild(editorsCard);
  // Statuses/settings are rarely needed: tuck them under Advanced
  var advanced = el('details', { class: 'card admin-advanced' }, [
    el('summary', { text: 'Advanced: statuses & site settings' })]);
  main.appendChild(advanced);
  advanced.appendChild(statusCard);
  advanced.appendChild(settingsCard);
  loadEditors();
}


// ---------- Master Template ----------
function renderTemplate(main) {
  loadingInto(main, 'Loading master template…');
  sb.from('default_patterns').select('*').limit(3000).then(function (r) {
    if (r.error) throw r.error;
    clear(main);
    var patterns = {};
    (r.data || []).forEach(function (p) {
      patterns[p.person_id + '|' + p.weekday + '|' + p.half + '|' + (p.week_group || 'all')] = p.status_id;
    });
    main.appendChild(el('h2', { text: 'Master Template' }));
    main.appendChild(el('p', { class: 'muted',
      text: 'The usual weekly schedule. Edit cells here once, then stamp the template onto a date range below. Stamping never touches Out/Holiday entries already in place unless you choose overwrite.' }));

    // Stamp panel
    var stampCard = el('section', { class: 'card' });
    stampCard.appendChild(el('h3', { text: 'Stamp template to a date range' }));
    var fromWeek = el('input', { type: 'date', value: mondayOfISO(todayISO()), 'aria-label': 'Stamp from week' });
    var toWeek = el('input', { type: 'date', value: mondayOfISO(todayISO()), 'aria-label': 'Stamp through week' });
    var mode = el('select', { 'aria-label': 'Stamp mode' }, [
      el('option', { value: 'blanks', text: 'Fill blank cells only' }),
      el('option', { value: 'overwrite', text: 'Overwrite existing (keeps Out/Holiday)' }),
      el('option', { value: 'overwrite-all', text: 'Overwrite everything' })
    ]);
    var stampMsg = el('p', { class: 'small', 'aria-live': 'polite' });
    var stampBtn = el('button', { type: 'button', text: 'Stamp template', onclick: function () {
      var start = mondayOfISO(fromWeek.value), end = mondayOfISO(toWeek.value);
      if (!fromWeek.value || !toWeek.value || end < start) {
        stampMsg.textContent = 'Check the date range.'; return;
      }
      var weeks = [];
      for (var w = start; w <= end && weeks.length < 60; w = addDaysISO(w, 7)) weeks.push(w);
      stampBtn.disabled = true; stampMsg.textContent = 'Checking existing schedule…';
      fetchAssignments(start, addDaysISO(end, 4))
        .then(function (existingRows) {
          var existing = {};
          (existingRows || []).forEach(function (a) {
            existing[a.person_id + '|' + a.date + '|' + a.half] = a.status_id;
          });
          var jobs = [];
          weeks.forEach(function (wk) {
            Object.keys(patterns).forEach(function (key) {
              var parts = key.split('|');
              var person = state.peopleById[parts[0]];
              if (!person || person.active === false) return;
              var date = addDaysISO(wk, Number(parts[1]) - 1);
              var weekOfMonth = Math.ceil(Number(date.slice(8, 10)) / 7);
              var group = parts[3] || 'all';
              if (group === 'odd' && weekOfMonth % 2 === 0) return;
              if (group === 'even' && weekOfMonth % 2 === 1) return;
              if (person.start_date && date < person.start_date) return;
              if (person.end_date && date > person.end_date) return;
              var cur = existing[parts[0] + '|' + date + '|' + parts[2]];
              if (cur === patterns[key]) return;
              if (cur && mode.value === 'blanks') return;
              if (cur && mode.value === 'overwrite') {
                var curStatus = state.statusById[cur];
                if (curStatus && hasComponent(curStatus, ['Out', 'Holiday'])) return;
              }
              jobs.push({ person_id: parts[0], date: date, half: parts[2],
                status_id: patterns[key], source: 'template',
                updated_by: state.user ? state.user.id : null,
                updated_at: new Date().toISOString() });
            });
          });
          if (!jobs.length) {
            stampBtn.disabled = false;
            stampMsg.textContent = 'Nothing to stamp — those weeks already match.';
            return null;
          }
          if (!window.confirm('Stamp ' + jobs.length + ' cell(s) across ' + weeks.length +
              ' week(s)? Mode: ' + mode.options[mode.selectedIndex].text + '.')) {
            stampBtn.disabled = false; stampMsg.textContent = ''; return null;
          }
          stampMsg.textContent = 'Stamping ' + jobs.length + ' cells…';
          var chunks = [];
          for (var i = 0; i < jobs.length; i += 500) chunks.push(jobs.slice(i, i + 500));
          return chunks.reduce(function (chain, chunk) {
            return chain.then(function () {
              return sb.from('assignments').upsert(chunk,
                { onConflict: 'person_id,date,half' }).then(function (rr) {
                if (rr.error) throw rr.error;
              });
            });
          }, Promise.resolve()).then(function () {
            stampBtn.disabled = false;
            stampMsg.textContent = 'Stamped ' + jobs.length + ' cell(s) across ' + weeks.length + ' week(s).';
            showMessage('Template stamped.', 'ok');
          });
        }).catch(function (e) {
          stampBtn.disabled = false;
          stampMsg.textContent = 'Stamp failed: ' + errText(e);
        });
    } });
    stampCard.appendChild(el('div', { class: 'field-row' }, [
      el('div', { class: 'field' }, [el('label', { text: 'From week of' }), fromWeek]),
      el('div', { class: 'field' }, [el('label', { text: 'Through week of' }), toWeek]),
      el('div', { class: 'field' }, [el('label', { text: 'Mode' }), mode])
    ]));
    stampCard.appendChild(el('div', { class: 'toolbar' }, [stampBtn]));
    stampCard.appendChild(stampMsg);
    main.appendChild(stampCard);

    // Rotation block templates (FM1, FM2, Peds, ...)
    var rotCard = el('section', { class: 'card' });
    rotCard.appendChild(el('h3', { text: 'Rotation block templates' }));
    rotCard.appendChild(el('p', { class: 'muted small',
      text: 'A standard week for a rotation (FM1, FM2, Peds…). Set the pattern once, then apply it to a resident for a block or date range. Known rules are pre-filled: Peds = Pediatrics Thu AM, Prenatal = Tue AM.' }));
    var rotBody = el('div');
    rotCard.appendChild(rotBody);
    main.appendChild(rotCard);
    function loadRotationTemplates() {
      Promise.all([
        sb.from('rotation_templates').select('*').order('name').limit(200),
        sb.from('rotation_template_cells').select('*').limit(2000),
        sb.from('rotation_blocks').select('*').order('start_date').limit(200)
      ]).then(function (res) {
        res.forEach(function (r) { if (r.error) throw r.error; });
        var templates = res[0].data || [], cells = res[1].data || [], blocks = res[2].data || [];
        clear(rotBody);
        if (!state.rotTemplateId && templates.length) state.rotTemplateId = templates[0].id;
        var tSel = el('select', { 'aria-label': 'Rotation template' });
        templates.forEach(function (t) {
          tSel.appendChild(el('option', { value: t.id, text: t.name }));
        });
        tSel.value = state.rotTemplateId || '';
        tSel.addEventListener('change', function () {
          state.rotTemplateId = tSel.value; loadRotationTemplates();
        });
        var newName = el('input', { type: 'text', placeholder: 'New template name (e.g. FM1)',
          'aria-label': 'New template name' });
        rotBody.appendChild(el('div', { class: 'toolbar' }, [tSel, newName,
          el('button', { type: 'button', class: 'secondary', text: 'Add template', onclick: function () {
            var name = newName.value.trim();
            if (!name) return;
            sb.from('rotation_templates').insert({ name: name }).select('*').single()
              .then(function (r) {
                if (r.error) throw r.error;
                state.rotTemplateId = r.data.id;
                showMessage('Template "' + name + '" created.', 'ok');
                loadRotationTemplates();
              }).catch(function (e) { showMessage('Create failed: ' + errText(e), 'error'); });
          } }),
          el('button', { type: 'button', class: 'danger', text: 'Delete template', onclick: function () {
            var t = templates.filter(function (x) { return x.id === tSel.value; })[0];
            if (!t || !window.confirm('Delete template "' + t.name + '"?')) return;
            sb.from('rotation_templates').delete().eq('id', t.id).then(function (r) {
              if (r.error) throw r.error;
              state.rotTemplateId = null;
              showMessage('Template deleted.', 'ok');
              loadRotationTemplates();
            }).catch(function (e) { showMessage('Delete failed: ' + errText(e), 'error'); });
          } })
        ]));
        var cellMap = {};
        cells.forEach(function (c) {
          if (c.template_id === tSel.value) cellMap[c.weekday + '|' + c.half] = c.status_id;
        });
        var grid = el('table', { 'aria-label': 'Rotation template pattern' });
        var head = el('tr', null, [el('th', { text: 'Pattern' })]);
        for (var di = 0; di < 5; di++) ['AM', 'PM'].forEach(function (half) {
          head.appendChild(el('th', { text: DAY_NAMES[di] + ' ' + half }));
        });
        grid.appendChild(head);
        var row = el('tr', null, [el('td', { text: (templates.filter(function (t) {
          return t.id === tSel.value; })[0] || {}).name || '' })]);
        for (var wd = 1; wd <= 5; wd++) (function (wd) { ['AM', 'PM'].forEach(function (half) {
          var sel = statusSelect(cellMap[wd + '|' + half] || '',
            'Template ' + DAY_NAMES[wd - 1] + ' ' + half, null);
          sel.addEventListener('change', function () {
            if (!sel.value) {
              delete cellMap[wd + '|' + half];
              sb.from('rotation_template_cells').delete()
                .eq('template_id', tSel.value).eq('weekday', wd).eq('half', half)
                .then(function (r) { if (r.error) throw r.error; })
                .catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
            } else {
              cellMap[wd + '|' + half] = sel.value;
              sb.from('rotation_template_cells').upsert({
                template_id: tSel.value, weekday: wd, half: half, status_id: sel.value
              }, { onConflict: 'template_id,weekday,half' })
                .then(function (r) { if (r.error) throw r.error; sel.classList.add('cell-saved'); })
                .catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
            }
          });
          row.appendChild(el('td', null, [sel]));
        }); })(wd);
        grid.appendChild(row);
        stackGrid(grid);
        rotBody.appendChild(el('div', { class: 'edit-grid-wrap' }, [grid]));

        // Apply to resident + block/range
        var residentSel = el('select', { 'aria-label': 'Resident' });
        state.people.filter(function (p) { return p.type === 'Resident' && p.active !== false; })
          .sort(sortPeople).forEach(function (p) {
            residentSel.appendChild(el('option', { value: p.id, text: p.display_name }));
          });
        var blockSel = el('select', { 'aria-label': 'Block' });
        blockSel.appendChild(el('option', { value: '', text: '— or use dates below —' }));
        blocks.forEach(function (b) {
          blockSel.appendChild(el('option', { value: b.id,
            text: (b.label || 'Block') + ' · ' + fmtShort(b.start_date) + '–' + fmtShort(b.end_date) }));
        });
        var fromD = el('input', { type: 'date', 'aria-label': 'Apply from' });
        var toD = el('input', { type: 'date', 'aria-label': 'Apply through' });
        var applyMode = el('select', { 'aria-label': 'Apply mode' }, [
          el('option', { value: 'blanks', text: 'Fill blank cells only' }),
          el('option', { value: 'overwrite', text: 'Overwrite existing (keeps Out/Holiday)' }),
          el('option', { value: 'overwrite-all', text: 'Overwrite everything' })
        ]);
        var applyMsg = el('p', { class: 'small', 'aria-live': 'polite' });
        var applyBtn = el('button', { type: 'button', text: 'Apply template', onclick: function () {
          var block = blocks.filter(function (b) { return b.id === blockSel.value; })[0];
          var start = block ? block.start_date : fromD.value;
          var end = block ? block.end_date : toD.value;
          if (!start || !end || end < start) { applyMsg.textContent = 'Pick a block or a date range.'; return; }
          if (!Object.keys(cellMap).length) { applyMsg.textContent = 'This template has no pattern cells yet.'; return; }
          applyBtn.disabled = true; applyMsg.textContent = 'Checking existing schedule…';
          fetchAssignments(start, end, residentSel.value).then(function (rows) {
            var existing = {};
            rows.forEach(function (a) { existing[a.date + '|' + a.half] = a.status_id; });
            var jobs = [];
            for (var cur = start; cur <= end; cur = addDaysISO(cur, 1)) {
              var dow = parseISO(cur).getDay();
              if (dow < 1 || dow > 5) continue;
              ['AM', 'PM'].forEach(function (half) {
                var statusId = cellMap[dow + '|' + half];
                if (!statusId) return;
                var curId = existing[cur + '|' + half];
                if (curId === statusId) return;
                if (curId && applyMode.value === 'blanks') return;
                if (curId && applyMode.value === 'overwrite') {
                  var cs = state.statusById[curId];
                  if (cs && hasComponent(cs, ['Out', 'Holiday'])) return;
                }
                jobs.push({ person_id: residentSel.value, date: cur, half: half,
                  status_id: statusId, source: 'rotation-template',
                  updated_by: state.user ? state.user.id : null,
                  updated_at: new Date().toISOString() });
              });
            }
            // Date-based rules: FM3 last-Friday-off + HS Call Monday-off
            var templateName = (templates.filter(function (t) {
              return t.id === tSel.value; })[0] || {}).name || '';
            var outStatus = state.statuses.filter(function (x) { return x.name === 'Out'; })[0];
            function addOffDay(dateISO, why) {
              ['AM', 'PM'].forEach(function (half) {
                var curId = existing[dateISO + '|' + half];
                if (curId === outStatus.id) return;
                if (curId && applyMode.value === 'blanks') return;
                jobs = jobs.filter(function (j) {
                  return !(j.date === dateISO && j.half === half);
                });
                jobs.push({ person_id: residentSel.value, date: dateISO, half: half,
                  status_id: outStatus.id, source: 'rule:' + why,
                  updated_by: state.user ? state.user.id : null,
                  updated_at: new Date().toISOString() });
              });
            }
            var ruleNotes = [];
            if (/^fm3$/i.test(templateName.trim()) && block) {
              var sortedBlocks = blocks.slice().sort(function (a, b) {
                return a.start_date < b.start_date ? -1 : 1;
              });
              var isLastBlock = sortedBlocks[sortedBlocks.length - 1].id === block.id;
              var endDow = parseISO(block.end_date).getDay();
              if (isLastBlock) {
                if (endDow !== 5) {
                  var monday = addDaysISO(block.end_date, (8 - endDow) % 7 || 7);
                  addOffDay(monday, 'fm3-last-block-monday');
                  ruleNotes.push('FM3 last block: Mon ' + fmtShort(monday) + ' off');
                }
              } else {
                var friday = addDaysISO(block.end_date, -((endDow + 2) % 7));
                addOffDay(friday, 'fm3-last-friday');
                ruleNotes.push('FM3: Fri ' + fmtShort(friday) + ' off');
              }
            }
            return sb.from('call_schedule').select('*')
              .eq('kind', 'HS Call').eq('person_id', residentSel.value)
              .gte('date', addDaysISO(start, -7)).lte('date', end).limit(200)
              .then(function (cr) {
                if (cr.error) throw cr.error;
                (cr.data || []).forEach(function (c) {
                  var dow = parseISO(c.date).getDay();
                  var monday = addDaysISO(c.date, (8 - dow) % 7 || 7);
                  if (monday < start || monday > addDaysISO(end, 7)) return;
                  addOffDay(monday, 'post-hs-call');
                  ruleNotes.push('Post-HS-call: Mon ' + fmtShort(monday) + ' off');
                });
                return finishApply(jobs, ruleNotes);
              });
            function finishApply(jobs, ruleNotes) {
            if (!jobs.length) {
              applyBtn.disabled = false;
              applyMsg.textContent = 'Nothing to apply — already matches.';
              return null;
            }
            if (!window.confirm('Apply ' + jobs.length + ' cell(s) to ' +
                personName(residentSel.value) + ', ' + fmtDate(start) + '–' + fmtDate(end) + '?' +
                (ruleNotes.length ? '\n\nRules included:\n• ' + ruleNotes.join('\n• ') : ''))) {
              applyBtn.disabled = false; applyMsg.textContent = ''; return null;
            }
            return sb.from('assignments').upsert(jobs,
              { onConflict: 'person_id,date,half' }).then(function (r) {
              if (r.error) throw r.error;
              applyBtn.disabled = false;
              applyMsg.textContent = 'Applied ' + jobs.length + ' cell(s).';
              showMessage('Rotation template applied.', 'ok');
            });
            }
          }).catch(function (e) {
            applyBtn.disabled = false;
            applyMsg.textContent = 'Apply failed: ' + errText(e);
          });
        } });
        rotBody.appendChild(el('div', { class: 'field-row' }, [
          el('div', { class: 'field' }, [el('label', { text: 'Resident' }), residentSel]),
          el('div', { class: 'field' }, [el('label', { text: 'Block' }), blockSel]),
          el('div', { class: 'field' }, [el('label', { text: 'From' }), fromD]),
          el('div', { class: 'field' }, [el('label', { text: 'Through' }), toD]),
          el('div', { class: 'field' }, [el('label', { text: 'Mode' }), applyMode])
        ]));
        rotBody.appendChild(el('div', { class: 'toolbar' }, [applyBtn]));
        rotBody.appendChild(applyMsg);
      }).catch(function (e) {
        clear(rotBody);
        rotBody.appendChild(el('p', { class: 'error-text', text: 'Could not load rotation templates: ' + errText(e) }));
      });
    }
    loadRotationTemplates();


    // Template grid
    var statusLine = el('p', { class: 'small', 'aria-live': 'polite' });
    main.appendChild(statusLine);
    var table = el('table', { 'aria-label': 'Master template' });
    var head = el('tr', null, [el('th', { scope: 'col', text: 'Person' })]);
    for (var di = 0; di < 5; di++) {
      ['AM', 'PM'].forEach(function (half) {
        head.appendChild(el('th', { scope: 'col', text: DAY_NAMES[di] + ' ' + half }));
      });
    }
    table.appendChild(head);
    var people = state.people.filter(function (p) { return p.active !== false; })
      .sort(sortPeople);
    var lastGroup = null;
    people.forEach(function (person) {
      var group = person.type + (person.team ? ' · ' + person.team : '');
      if (group !== lastGroup) {
        lastGroup = group;
        var gr = el('tr', { class: 'group-row' });
        var gtd = el('td', { text: group }); gtd.colSpan = 11;
        gr.appendChild(gtd); table.appendChild(gr);
      }
      var tr = el('tr', null, [el('td', { text: person.display_name })]);
      for (var wd = 1; wd <= 5; wd++) (function (wd) {
        ['AM', 'PM'].forEach(function (half) {
          var td = el('td');
          var hasVariant = patterns[person.id + '|' + wd + '|' + half + '|odd'] ||
            patterns[person.id + '|' + wd + '|' + half + '|even'];
          var groups = hasVariant ? [['odd', '1st/3rd/5th'], ['even', '2nd/4th']]
            : [['all', '']];
          groups.forEach(function (g) {
            var group = g[0];
            var key = person.id + '|' + wd + '|' + half + '|' + group;
            if (g[1]) td.appendChild(el('label', { class: 'half-label', text: g[1] }));
            var sel = statusSelect(patterns[key] || '',
              person.display_name + ' template ' + DAY_NAMES[wd - 1] + ' ' + half + ' ' + g[1], person);
            sel.addEventListener('change', function () {
              sel.disabled = true;
              var done = function () { sel.disabled = false; };
              if (!sel.value) {
                delete patterns[key];
                sb.from('default_patterns').delete()
                  .eq('person_id', person.id).eq('weekday', wd).eq('half', half)
                  .eq('week_group', group)
                  .then(function (rr) {
                    done();
                    if (rr.error) throw rr.error;
                    statusLine.textContent = 'Template cleared: ' + person.display_name + ' ' + DAY_NAMES[wd - 1] + ' ' + half + '.';
                  }).catch(function (e) { statusLine.textContent = 'Save failed: ' + errText(e); });
              } else {
                patterns[key] = sel.value;
                sb.from('default_patterns').upsert({
                  person_id: person.id, weekday: wd, half: half, status_id: sel.value,
                  week_group: group
                }, { onConflict: 'person_id,weekday,half,week_group' }).then(function (rr) {
                  done();
                  if (rr.error) throw rr.error;
                  sel.classList.add('cell-saved');
                  statusLine.textContent = 'Template saved: ' + person.display_name + ' ' + DAY_NAMES[wd - 1] + ' ' + half + '.';
                }).catch(function (e) { statusLine.textContent = 'Save failed: ' + errText(e); });
              }
            });
            td.appendChild(sel);
          });
          tr.appendChild(td);
        });
      })(wd);
      table.appendChild(tr);
    });
    stackGrid(table);
    main.appendChild(gridFilter(table));
    main.appendChild(el('div', { class: 'edit-grid-wrap' }, [table]));
  }).catch(function (e) { errorCard(main, 'Could not load the master template', e); });
}


// ---------- Inpatient Coverage ----------
function renderInpatient(main) {
  clear(main);
  main.appendChild(el('h2', { text: 'Inpatient Coverage' }));
  main.appendChild(el('p', { class: 'muted small',
    text: 'Pick the covering faculty for a week (Sat–Fri, handed off Friday PM after clinic closes — all day Friday is Inpatient) and the calendar updates Mon–Fri. Expand a week to change individual days.' }));
  var wrap = el('div');
  main.appendChild(wrap);
  var today = todayISO();
  var fyStartYear = Number(today.slice(5, 7)) >= 7 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;
  var fyStart = fyStartYear + '-07-01', fyEnd = (fyStartYear + 1) + '-06-30';
  sb.from('inpatient_coverage').select('*').gte('date', fyStart).lte('date', fyEnd)
    .order('date').limit(500).then(function (r) {
    if (r.error) throw r.error;
    var byDate = {};
    (r.data || []).forEach(function (c) { byDate[c.date] = c.person_id; });
    var faculty = state.people.filter(function (p) {
      return p.type === 'Faculty' && p.active !== false;
    }).sort(sortPeople);
    var inpatientStatus = state.statuses.filter(function (x) { return x.name === 'Inpatient'; })[0];
    function personSelect(value, label) {
      var sel = el('select', { 'aria-label': label });
      sel.appendChild(el('option', { value: '', text: '— none —' }));
      faculty.forEach(function (p) {
        sel.appendChild(el('option', { value: p.id, text: p.display_name }));
      });
      sel.value = value || '';
      return sel;
    }
    function applyCoverage(dates, personId) {
      var weekdayCheck = dates.filter(function (date) {
        var dow = parseISO(date).getDay(); return dow >= 1 && dow <= 5;
      });
      var check = (personId && weekdayCheck.length)
        ? fetchAssignments(weekdayCheck[0], weekdayCheck[weekdayCheck.length - 1], personId)
        : Promise.resolve([]);
      return check.then(function (rows) {
        var conflicts = rows.filter(function (a) {
          return weekdayCheck.indexOf(a.date) !== -1 &&
            (!inpatientStatus || a.status_id !== inpatientStatus.id);
        });
        if (conflicts.length) {
          var lines = conflicts.map(function (a) {
            var st = state.statusById[a.status_id];
            return '• ' + fmtShort(a.date) + ' ' + a.half + ': ' + (st ? st.name : 'scheduled');
          });
          if (!window.confirm(personName(personId) + ' already has ' + conflicts.length +
              ' clinic/leave half-day(s) scheduled:\n\n' + lines.join('\n') +
              '\n\nOverwrite with Inpatient?')) {
            throw new Error('__cancelled__');
          }
        }
        return applyCoverageNow(dates, personId);
      });
    }
    function applyCoverageNow(dates, personId) {
      var covJobs = dates.map(function (date) {
        return { date: date, person_id: personId || null,
          updated_by: state.user ? state.user.id : null,
          updated_at: new Date().toISOString() };
      });
      var weekdayDates = dates.filter(function (date) {
        var dow = parseISO(date).getDay(); return dow >= 1 && dow <= 5;
      });
      var assignJobs = [];
      if (personId && inpatientStatus) {
        weekdayDates.forEach(function (date) {
          ['AM', 'PM'].forEach(function (half) {
            assignJobs.push({ person_id: personId, date: date, half: half,
              status_id: inpatientStatus.id, source: 'inpatient-coverage',
              updated_by: state.user ? state.user.id : null,
              updated_at: new Date().toISOString() });
          });
        });
      }
      var prevPeople = [];
      dates.forEach(function (date) {
        var prev = byDate[date];
        if (prev && prev !== personId && prevPeople.indexOf(prev) === -1) prevPeople.push(prev);
      });
      var clearPrev = Promise.resolve();
      if (prevPeople.length && inpatientStatus && weekdayDates.length) {
        clearPrev = sb.from('assignments').delete()
          .in('person_id', prevPeople).eq('status_id', inpatientStatus.id)
          .in('date', weekdayDates)
          .then(function (rr) { if (rr.error) throw rr.error; });
      }
      return clearPrev.then(function () {
        return sb.from('inpatient_coverage').upsert(covJobs, { onConflict: 'date' });
      }).then(function (rr) {
          if (rr.error) throw rr.error;
          dates.forEach(function (date) { byDate[date] = personId || null; });
          if (!assignJobs.length) return null;
          return sb.from('assignments').upsert(assignJobs,
            { onConflict: 'person_id,date,half' }).then(function (r2) {
            if (r2.error) throw r2.error;
          });
        });
    }
    var table = el('table', { 'aria-label': 'Inpatient coverage by week' });
    table.appendChild(el('tr', null, [
      el('th', { text: 'Week (Sat–Fri)' }), el('th', { text: 'Covering faculty' }),
      el('th', { text: 'Days' })]));
    var firstMonday = addDaysISO(mondayOfISO(fyStart), -2); // Saturday start
    for (var wk = firstMonday; wk <= fyEnd; wk = addDaysISO(wk, 7)) {
      (function (wk) {
        var days = [];
        for (var i = 0; i < 7; i++) days.push(addDaysISO(wk, i));
        var covering = days.map(function (d) { return byDate[d]; }).filter(Boolean);
        var uniform = covering.length && covering.every(function (x) { return x === covering[0]; })
          ? covering[0] : '';
        var sel = personSelect(uniform, 'Inpatient week of ' + fmtDate(wk));
        var isCurrent = today >= wk && today <= addDaysISO(wk, 6);
        sel.addEventListener('change', function () {
          sel.disabled = true;
          applyCoverage(days, sel.value).then(function () {
            sel.disabled = false; sel.classList.add('cell-saved');
            showMessage('Inpatient week of ' + fmtDate(wk) + ' updated' +
              (sel.value ? ' — ' + personName(sel.value) : ' — cleared') + '.', 'ok');
            renderInpatient(main);
          }).catch(function (e) {
            sel.disabled = false;
            if (errText(e) !== '__cancelled__') showMessage('Save failed: ' + errText(e), 'error');
            renderInpatient(main);
          });
        });
        var details = el('details');
        details.appendChild(el('summary', { text: covering.length && !uniform
          ? 'Mixed — edit days' : 'Edit days' }));
        var dayGrid = el('div', { class: 'field-row' });
        days.forEach(function (date) {
          var dSel = personSelect(byDate[date] || '', 'Inpatient ' + fmtDate(date));
          dSel.addEventListener('change', function () {
            dSel.disabled = true;
            applyCoverage([date], dSel.value).then(function () {
              dSel.disabled = false; dSel.classList.add('cell-saved');
              showMessage('Inpatient ' + fmtDate(date) + ' updated.', 'ok');
            }).catch(function (e) {
              dSel.disabled = false;
              showMessage('Save failed: ' + errText(e), 'error');
            });
          });
          dayGrid.appendChild(el('div', { class: 'field' }, [
            el('label', { text: ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][parseISO(date).getDay()] +
              ' ' + fmtShort(date) }), dSel]));
        });
        details.appendChild(dayGrid);
        var tr = el('tr', isCurrent ? { class: 'current-row' } : null, [
          el('td', { text: fmtShort(wk) + ' – ' + fmtShort(addDaysISO(wk, 6)) +
            (isCurrent ? ' (this week)' : '') }),
          el('td', null, [sel]),
          el('td', null, [details])
        ]);
        table.appendChild(tr);
      })(wk);
    }
    wrap.appendChild(el('div', { class: 'edit-grid-wrap' }, [table]));
  }).catch(function (e) { errorCard(wrap, 'Could not load inpatient coverage', e); });
}

// ---------- view router + init ----------
var THEMES = [
  ['uk-blue', 'UK Blue'], ['dark', 'Dark'], ['slate', 'Slate'],
  ['teal', 'Teal'], ['plum', 'Plum'], ['contrast', 'High Contrast']
];
function applyTheme(name) {
  var valid = THEMES.some(function (t) { return t[0] === name; });
  document.documentElement.dataset.theme = valid ? name : 'uk-blue';
  try { localStorage.setItem('turfland-theme', document.documentElement.dataset.theme); } catch (e) {}
}
function renderAccount(main) {
  clear(main);
  var card = el('div', { class: 'card' });
  card.appendChild(el('h2', { text: 'Account' }));
  card.appendChild(el('p', { text: 'Signed in as ' + (state.profile.display_name || state.profile.username) +
    ' (' + state.profile.username + ', ' + state.profile.role + ').' }));
  card.appendChild(el('h3', { text: 'Display name' }));
  var nameInput = el('input', { type: 'text', value: state.profile.display_name || '',
    placeholder: 'Your name', 'aria-label': 'Display name' });
  card.appendChild(el('div', { class: 'toolbar' }, [nameInput,
    el('button', { type: 'button', onclick: function () {
      sb.from('profiles').update({ display_name: nameInput.value.trim() || null })
        .eq('id', state.profile.id).then(function (r) {
          if (r.error) throw r.error;
          state.profile.display_name = nameInput.value.trim() || null;
          renderAuth();
          showMessage('Display name saved.', 'ok');
        }).catch(function (e) { showMessage('Save failed: ' + errText(e), 'error'); });
    } }, ['Save name'])]));
  card.appendChild(el('h3', { text: 'Username' }));
  var usernameInput = el('input', { type: 'text', value: state.profile.username,
    'aria-label': 'Username', autocomplete: 'username' });
  card.appendChild(el('div', { class: 'toolbar' }, [usernameInput,
    el('button', { type: 'button', onclick: function () {
      var next = usernameInput.value.trim().toLowerCase();
      if (next === state.profile.username) { showMessage('That is already your username.', 'warning'); return; }
      callManageEditors({ action: 'change-username', new_username: next }).then(function () {
        state.profile.username = next;
        renderAuth(); renderAccount(main);
        showMessage('Username changed to ' + next + '. Use it next time you sign in.', 'ok');
      }).catch(function (e) { showMessage('Could not change username: ' + errText(e), 'error'); });
    } }, ['Change username'])]));
  card.appendChild(el('h3', { text: 'Backup email sign-in' }));
  card.appendChild(el('p', { class: 'small muted',
    text: 'Optional. If set, you can sign in with this email address instead of your username (same password).' }));
  var backupInput = el('input', { type: 'email', value: state.profile.backup_email || '',
    placeholder: 'you@example.com', 'aria-label': 'Backup email', autocomplete: 'email' });
  card.appendChild(el('div', { class: 'toolbar' }, [backupInput,
    el('button', { type: 'button', onclick: function () {
      callManageEditors({ action: 'set-backup-email', backup_email: backupInput.value.trim() })
        .then(function () {
          state.profile.backup_email = backupInput.value.trim() || null;
          showMessage(state.profile.backup_email
            ? 'Backup email saved. You can sign in with it now.'
            : 'Backup email removed.', 'ok');
        }).catch(function (e) { showMessage('Could not save backup email: ' + errText(e), 'error'); });
    } }, ['Save backup email'])]));
  card.appendChild(el('h3', { text: 'Color scheme' }));
  var themeRow = el('div', { class: 'toolbar theme-row' });
  THEMES.forEach(function (t) {
    var btn = el('button', { type: 'button',
      class: 'theme-swatch theme-' + t[0] + ((state.profile.theme || 'uk-blue') === t[0] ? ' selected' : ''),
      onclick: function () {
        applyTheme(t[0]);
        state.profile.theme = t[0];
        themeRow.querySelectorAll('.theme-swatch').forEach(function (b) { b.classList.remove('selected'); });
        btn.classList.add('selected');
        sb.from('profiles').update({ theme: t[0] }).eq('id', state.profile.id)
          .then(function (r) { if (r.error) throw r.error; showMessage('Color scheme saved to your account.', 'ok'); })
          .catch(function (e) { showMessage('Theme applied here, but saving failed: ' + errText(e), 'warning'); });
      } }, [t[1]]);
    themeRow.appendChild(btn);
  });
  card.appendChild(themeRow);
  card.appendChild(el('h3', { text: 'Change password' }));
  var pw1 = el('input', { type: 'password', placeholder: 'New password', 'aria-label': 'New password', autocomplete: 'new-password' });
  var pw2 = el('input', { type: 'password', placeholder: 'Confirm new password', 'aria-label': 'Confirm new password', autocomplete: 'new-password' });
  var form = el('form', { 'aria-label': 'Change password' }, [pw1, pw2,
    el('button', { type: 'submit' }, ['Change password'])]);
  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (!pw1.value || pw1.value.length < 8) { showMessage('Password must be at least 8 characters.', 'warning'); return; }
    if (pw1.value !== pw2.value) { showMessage('Passwords do not match.', 'warning'); return; }
    sb.auth.updateUser({ password: pw1.value }).then(function (r) {
      if (r.error) throw r.error;
      pw1.value = ''; pw2.value = '';
      showMessage('Password changed.', 'ok');
    }).catch(function (e) { showMessage('Could not change password: ' + errText(e), 'error'); });
  });
  card.appendChild(form);
  main.appendChild(card);
}
function renderView() {
  var main = $('app');
  if (!configReady) {
    clear(main);
    main.appendChild(el('div', { class: 'card' }, [
      el('h2', { text: 'Setup needed' }),
      el('p', { text: 'Add the Supabase URL and publishable/anon key to config.js, then reload. The schedule will appear here once connected.' })
    ]));
    return;
  }
  if (!state.cacheLoaded) { loadingInto(main); return; }
  switch (state.view) {
    case 'week': renderWeek(main); break;
    case 'blocks': renderResidentBlocks(main); break;
    case 'provider': renderProvider(main); break;
    case 'coverage': renderCoverage(main); break;
    case 'people': if (isEditor()) renderPeople(main); else state.view = 'week', renderWeek(main); break;
    case 'edit': if (isEditor()) renderEditWeek(main); else state.view = 'week', renderWeek(main); break;
    case 'people-editor': if (isEditor()) renderPeopleEditor(main); else state.view = 'week', renderWeek(main); break;
    case 'rotations-editor': if (isEditor()) renderRotationsEditor(main); else state.view = 'week', renderWeek(main); break;
    case 'changelog': if (isEditor()) renderChangeLog(main); else state.view = 'week', renderWeek(main); break;
    case 'admin': if (isAdmin()) renderAdmin(main); else state.view = 'week', renderWeek(main); break;
    case 'template': if (isEditor()) renderTemplate(main); else state.view = 'week', renderWeek(main); break;
    case 'inpatient': if (isEditor()) renderInpatient(main); else state.view = 'week', renderWeek(main); break;
    case 'account': if (isEditor()) renderAccount(main); else state.view = 'week', renderWeek(main); break;
    default: renderWeek(main);
  }
}
function init() {
  applyTheme('uk-blue');
  if (!configReady) {
    var banner = $('setup-banner');
    banner.hidden = false;
    banner.textContent = 'Setup pending: config.js still has TODO Supabase values. Add the project URL and publishable/anon key to connect the schedule.';
    renderAuth(); renderNav(); renderView();
    return;
  }
  if (!window.supabase || !window.supabase.createClient) {
    showMessage('Could not load the Supabase library. Check your connection and reload.', 'error');
    return;
  }
  sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  renderAuth(); renderNav();
  loadingInto($('app'));
  loadReferenceData().then(function () {
    return refreshSession();
  }).catch(function (e) {
    // Graceful error state (e.g. schema/seed not applied yet): still try auth,
    // and show a clear message instead of a blank/crashed page.
    state.cacheLoaded = true;
    showMessage('Could not load schedule data: ' + errText(e) + ' — if setup is still in progress, check back shortly.', 'error');
    return refreshSession().catch(function () { renderAuth(); renderNav(); renderView(); });
  });
  sb.auth.onAuthStateChange(function (event) {
    if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') {
      // refreshSession is also called explicitly after sign-in/out; this keeps
      // other tabs / token refreshes in sync without double-rendering views
      // the user is actively editing.
      sb.auth.getSession().then(function (r) {
        var user = (r.data && r.data.session && r.data.session.user) || null;
        if ((user && user.id) !== (state.user && state.user.id)) refreshSession();
      });
    }
  });
}
document.addEventListener('DOMContentLoaded', init);

})();
