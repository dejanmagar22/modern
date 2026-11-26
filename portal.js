(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (n == null || n === '' ? '—' : (Number(n) > 0 ? '+' : '') + Number(n).toFixed(2));
  const fmtAxis = (n) => (n == null ? '—' : n + '°');
  const fmtAgeSex = (age, gender) => {
    const a = (age != null && age !== '') ? `${age}y` : '';
    const g = (gender === 'M' || gender === 'F') ? gender : '';
    if (a && g) return `${a}/${g}`;
    if (a) return a;
    if (g) return g;
    return '—';
  };
  const today = () => new Date().toLocaleDateString('en-CA');

  let customers = [];
  let current = null; // selected customer with prescriptions
  let currentUser = null;

  /* ---------- API ---------- */
  function newIdempotencyKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function setFormSubmitting(form, isBusy, busyLabel = 'Saving…') {
    if (!form) return;
    form.dataset.submitting = isBusy ? '1' : '';
    const btn = form.querySelector('button[type="submit"]');
    if (!btn) return;
    if (isBusy) {
      if (!btn.dataset.origText) btn.dataset.origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = busyLabel;
      btn.classList.add('opacity-60', 'cursor-not-allowed');
    } else {
      btn.disabled = false;
      if (btn.dataset.origText) btn.textContent = btn.dataset.origText;
      btn.classList.remove('opacity-60', 'cursor-not-allowed');
    }
  }

  async function api(url, method = 'GET', body, extraHeaders = null) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (extraHeaders) Object.assign(headers, extraHeaders);
    const res = await fetch(url, {
      method,
      headers: Object.keys(headers).length ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !url.startsWith('/api/auth/login')) {
      showLoginScreen();
      throw new Error('Please sign in.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }

  function showAuthenticatedState() {
    if (!currentUser) return;
    $('#userName').textContent = currentUser.name || currentUser.username;
    $('#userRole').textContent = `[${currentUser.role}]`;
    $('#userBadge')?.classList.remove('hidden');
    $('#logoutBtn')?.classList.remove('hidden');
    $('#loginScreen')?.classList.add('hidden');
    $('#portalMain')?.classList.remove('hidden');
    // Show Staff Accounts, Showcase Frames, and Offline Backup button for owners only
    const staffBtn = $('#manageStaffBtn');
    if (staffBtn) {
      if (currentUser.role === 'owner') staffBtn.classList.remove('hidden');
      else staffBtn.classList.add('hidden');
    }
    const showcaseBtn = $('#manageShowcaseBtn');
    if (showcaseBtn) {
      if (currentUser.role === 'owner') showcaseBtn.classList.remove('hidden');
      else showcaseBtn.classList.add('hidden');
    }
    const exportWrap = $('#exportMenuWrap');
    if (exportWrap) {
      if (currentUser.role === 'owner') {
        exportWrap.classList.remove('hidden');
        exportWrap.classList.add('sm:inline-block');
      } else {
        exportWrap.classList.add('hidden');
        exportWrap.classList.remove('sm:inline-block');
      }
    }
  }

  const TAB_AUTH_KEY = 'mo_tab_auth';
  const tabChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('mo_portal_tab') : null;
  if (tabChannel) {
    tabChannel.addEventListener('message', (e) => {
      if (e.data === 'PING_ACTIVE_TAB' && currentUser) {
        tabChannel.postMessage('TAB_ALREADY_ACTIVE');
      }
    });
  }

  function hasAnotherActiveTab() {
    if (!tabChannel) return Promise.resolve(false);
    return new Promise((resolve) => {
      let resolved = false;
      const onMsg = (e) => {
        if (e.data === 'TAB_ALREADY_ACTIVE' && !resolved) {
          resolved = true;
          tabChannel.removeEventListener('message', onMsg);
          resolve(true);
        }
      };
      tabChannel.addEventListener('message', onMsg);
      tabChannel.postMessage('PING_ACTIVE_TAB');
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          tabChannel.removeEventListener('message', onMsg);
          resolve(false);
        }
      }, 60);
    });
  }

  function showLoginScreen() {
    currentUser = null;
    current = null;
    customers = [];
    try { sessionStorage.removeItem(TAB_AUTH_KEY); } catch (_) {}
    $('#userBadge')?.classList.add('hidden');
    $('#logoutBtn')?.classList.add('hidden');
    $('#manageStaffBtn')?.classList.add('hidden');
    $('#manageShowcaseBtn')?.classList.add('hidden');
    $('#exportMenuWrap')?.classList.add('hidden');
    $('#exportMenuWrap')?.classList.remove('sm:inline-block');
    $('#customerModal')?.classList.add('hidden');
    $('#rxModal')?.classList.add('hidden');
    $('#staffModal')?.classList.add('hidden');
    $('#showcaseModal')?.classList.add('hidden');
    if ($('#showcaseModal')) $('#showcaseModal').style.display = '';
    $('#loginScreen')?.classList.remove('hidden');
    $('#portalMain')?.classList.add('hidden');
    if ($('#customerList')) $('#customerList').innerHTML = '';
    if ($('#detail')) $('#detail').innerHTML = '<div class="p-10 text-center text-sm text-stone-400">Select a customer, or add a new one.</div>';
    if ($('#search')) $('#search').value = '';
    if ($('#login_pass')) $('#login_pass').value = '';
  }

  async function checkAuth() {
    try {
      // Require explicit login per browser tab (new tabs have empty sessionStorage)
      let tabAuthorized = false;
      try { tabAuthorized = sessionStorage.getItem(TAB_AUTH_KEY) === '1'; } catch (_) {}
      if (!tabAuthorized || (await hasAnotherActiveTab())) {
        showLoginScreen();
        history.replaceState({ view: 'login' }, '', window.location.href);
        return;
      }
      const data = await api('/api/auth/me');
      currentUser = data.user;
      showAuthenticatedState();
      // Ensure there's a login state behind the dashboard in the history stack
      if (!history.state || history.state.view !== 'dashboard') {
        history.replaceState({ view: 'login' }, '', window.location.href);
        history.pushState({ view: 'dashboard' }, '', window.location.href);
      }
      await loadList();
    } catch (_) {
      showLoginScreen();
      history.replaceState({ view: 'login' }, '', window.location.href);
    }
  }

  // Handle Login Submit
  $('#loginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#loginSubmitBtn');
    const errBox = $('#loginError');
    errBox.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    try {
      const username = $('#login_user').value.trim();
      const password = $('#login_pass').value;
      const data = await api('/api/auth/login', 'POST', { username, password });
      currentUser = data.user;
      try { sessionStorage.setItem(TAB_AUTH_KEY, '1'); } catch (_) {}
      showAuthenticatedState();
      toast(`Signed in as ${currentUser.name || currentUser.username}`);
      // Push the dashboard state so Back button pops back to login
      history.pushState({ view: 'dashboard' }, '', window.location.href);
      await loadList();
    } catch (err) {
      errBox.textContent = err.message || 'Invalid username or password.';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In →';
    }
  });

  // Handle Back Button navigation: lock session and return to login screen
  window.addEventListener('popstate', async (event) => {
    if (event.state?.view !== 'dashboard') {
      if (currentUser) {
        try {
          await api('/api/auth/logout', 'POST');
        } catch (_) {}
        showLoginScreen();
        history.replaceState({ view: 'login' }, '', window.location.href);
        toast('Session locked on Back navigation. Please sign in again.');
      } else {
        showLoginScreen();
      }
    }
  });

  // Protect against bfcache (Back-Forward Cache)
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      checkAuth();
    }
  });

  // Password visibility toggles
  function wirePasswordToggle(buttonSelector, inputSelector, root = document) {
    const btn = typeof buttonSelector === 'string' ? $(buttonSelector, root) : buttonSelector;
    const inp = typeof inputSelector === 'string' ? $(inputSelector, root) : inputSelector;
    if (!btn || !inp) return;
    btn.addEventListener('click', () => {
      const isPass = inp.type === 'password';
      inp.type = isPass ? 'text' : 'password';
      btn.setAttribute('aria-label', isPass ? 'Hide password' : 'Show password');
      btn.querySelector('.eyeIcon')?.classList.toggle('hidden', isPass);
      btn.querySelector('.eyeSlashIcon')?.classList.toggle('hidden', !isPass);
      const mainEye = btn.querySelector('#eyeIcon');
      const mainSlash = btn.querySelector('#eyeSlashIcon');
      if (mainEye) mainEye.classList.toggle('hidden', isPass);
      if (mainSlash) mainSlash.classList.toggle('hidden', !isPass);
    });
  }

  wirePasswordToggle('#toggleLoginPass', '#login_pass');
  wirePasswordToggle('#toggleNewStaffPass', '#new_staff_pass');

  // Leaving the portal (logo / Website button) ends the session, so pressing Back asks for credentials again
  document.querySelectorAll('header a[href="index.html"]').forEach((link) => {
    link.addEventListener('click', async (e) => {
      if (!currentUser) return; // not signed in: normal navigation
      e.preventDefault();
      const target = link.getAttribute('href');
      try {
        await Promise.race([
          fetch('/api/auth/logout', { method: 'POST', keepalive: true }),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch (_) {}
      showLoginScreen();
      window.location.href = target;
    });
  });

  // Handle Logout
  $('#logoutBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', 'POST');
    } catch (_) {}
    showLoginScreen();
    history.replaceState({ view: 'login' }, '', window.location.href);
    toast('Signed out successfully.');
  });

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('translate-y-24', 'opacity-0');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('translate-y-24', 'opacity-0'), 3000);
  }

  /* ---------- customer list ---------- */
  async function loadList() {
    const q = $('#search').value.trim();
    customers = await api('/api/customers?q=' + encodeURIComponent(q));
    $('#listMeta').textContent = `${customers.length} customer${customers.length === 1 ? '' : 's'}`;
    $('#customerList').innerHTML = customers.length
      ? customers.map((c, idx) => {
        const tag = fmtAgeSex(c.age, c.gender);
        const sn = idx + 1;
        return `
        <li>
          <button data-id="${c.id}" class="w-full text-left px-4 py-3.5 hover:bg-stone-50 transition-colors ${current && current.id === c.id ? 'bg-stone-100' : ''}">
            <div class="flex items-baseline justify-between gap-3">
              <span class="text-sm font-medium truncate"><span class="text-stone-400 font-normal mr-1.5">${sn}.</span>${esc(c.name)}</span>
              <span class="text-[10px] tracking-[0.1em] text-stone-400 shrink-0">${esc(c.code)}</span>
            </div>
            <div class="text-xs text-stone-500 mt-0.5">${tag !== '—' ? `<span class="font-medium text-stone-800">${tag}</span> · ` : ''}${esc(c.mobile)}</div>
            <div class="text-[11px] text-stone-400 mt-0.5">${c.last_visit ? 'Last exam ' + esc(c.last_visit) : 'No exams yet'} · ${c.rx_count} Rx</div>
          </button>
        </li>`;
      }).join('')
      : '<li class="p-8 text-center text-sm text-stone-400">No customers found.</li>';
  }

  async function select(id) {
    current = await api('/api/customers/' + id);
    renderDetail();
    loadList();
  }

  /* ---------- detail ---------- */
  function rxTable(r) {
    return `
      <table class="w-full text-sm text-center border border-stone-200">
        <thead class="bg-stone-50 text-[10px] tracking-[0.12em] uppercase text-stone-500">
          <tr><th class="p-2 text-left w-16"></th><th class="p-2">SPH</th><th class="p-2">CYL</th><th class="p-2">AXIS</th><th class="p-2">ADD</th><th class="p-2">BCVA</th></tr>
        </thead>
        <tbody class="tabular-nums">
          <tr class="border-t border-stone-100"><th class="p-2 text-left font-semibold">OD</th><td>${fmt(r.od_sph)}</td><td>${fmt(r.od_cyl)}</td><td>${fmtAxis(r.od_axis)}</td><td>${r.od_add == null ? '—' : fmt(r.od_add)}</td><td class="font-medium text-stone-800">${esc(r.od_va) || '—'}</td></tr>
          <tr class="border-t border-stone-100"><th class="p-2 text-left font-semibold">OS</th><td>${fmt(r.os_sph)}</td><td>${fmt(r.os_cyl)}</td><td>${fmtAxis(r.os_axis)}</td><td>${r.os_add == null ? '—' : fmt(r.os_add)}</td><td class="font-medium text-stone-800">${esc(r.os_va) || '—'}</td></tr>
        </tbody>
      </table>`;
  }

  /* ---------- clinical history helpers ---------- */
  const LOCK_HOURS = 48;
  const numOrNull = (v) => (v == null || v === '' ? null : Number(v));
  function createdMs(r) {
    if (!r || !r.created_at) return null;
    const s = String(r.created_at);
    const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
    return Number.isNaN(t) ? null : t;
  }
  function isLocked(r) {
    if (currentUser && currentUser.role === 'owner') return false;
    const t = createdMs(r);
    return t != null && Date.now() - t > LOCK_HOURS * 3600 * 1000;
  }
  function rxActions(r) {
    if (isLocked(r)) {
      return `
        <button data-act="print-rx" class="text-stone-700 hover:text-gold">Print</button>
        <span class="text-stone-400" title="Records older than ${LOCK_HOURS} hours can only be changed by the owner.">Locked</span>`;
    }
    return `
      <button data-act="print-rx" class="text-stone-700 hover:text-gold">Print</button>
      <button data-act="edit-rx" class="text-stone-700 hover:text-gold">Edit</button>
      <button data-act="delete-rx" class="text-red-700 hover:text-red-900">Delete</button>`;
  }

  function renderDetail() {
    const c = current;
    if (!c) {
      $('#detail').innerHTML = '<div class="p-10 text-center text-sm text-stone-400">Select a customer, or add a new one.</div>';
      return;
    }
    const snIndex = customers.findIndex((x) => x.id === c.id);
    const snPrefix = snIndex !== -1 ? `<span class="text-stone-400 font-light mr-2">${snIndex + 1}.</span>` : '';
    $('#detail').innerHTML = `
      <div class="p-6 border-b border-stone-200">
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div>
            <span class="text-[10px] font-semibold tracking-[0.16em] uppercase text-gold">${esc(c.code)}</span>
            <h2 class="text-2xl font-light mt-1">${snPrefix}${esc(c.name)}</h2>
          </div>
          <div class="flex gap-2">
            <button data-act="export-patient" class="btn btn-line" title="Download standalone offline record file (.html)">Save File</button>
            <button data-act="print-patient" class="btn btn-line" title="Print or save as PDF full clinical history">Print All</button>
            <button data-act="edit-customer" class="btn btn-line">Edit</button>
            ${currentUser && currentUser.role === 'owner' ? '<button data-act="delete-customer" class="btn btn-danger">Delete</button>' : ''}
          </div>
        </div>
        <dl class="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-5 text-sm">
          <div><dt class="lbl">Age / Sex</dt><dd class="font-medium text-stone-900">${fmtAgeSex(c.age, c.gender)}${c.gender ? `<span class="text-xs font-normal text-stone-500 ml-1">(${c.gender === 'M' ? 'Male' : 'Female'})</span>` : ''}</dd></div>
          <div><dt class="lbl">Mobile</dt><dd>${esc(c.mobile)}</dd></div>
          <div><dt class="lbl">Email</dt><dd class="break-all">${esc(c.email) || '—'}</dd></div>
          <div><dt class="lbl">Registered</dt><dd>${esc(String(c.created_at || '').slice(0, 10))}</dd></div>
          <div class="col-span-2 sm:col-span-4"><dt class="lbl">Address</dt><dd>${esc(c.address) || '—'}</dd></div>
        </dl>
      </div>
      <div class="p-6">
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-sm font-semibold tracking-[0.12em] uppercase">Prescription history <span class="ml-2 text-stone-400 font-normal normal-case tracking-normal">${c.prescriptions.length} checkup${c.prescriptions.length === 1 ? '' : 's'}</span></h3>
          <div class="flex gap-2">
            ${c.prescriptions.length ? '<button data-act="clone-rx" class="btn btn-line" title="Start a new checkup pre-filled with the latest values">Clone last visit</button>' : ''}
            <button data-act="new-rx" class="btn btn-dark">+ New checkup</button>
          </div>
        </div>
        <div class="space-y-5">
          ${c.prescriptions.length ? c.prescriptions.map((r, i) => `
            <article class="border border-stone-200 p-4" data-rx="${r.id}">
              <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div class="text-sm"><span class="font-medium">${esc(r.visit_date)}</span>
                  ${i === 0 ? '<span class="ml-2 text-[9px] font-bold tracking-[0.14em] uppercase bg-stone-900 text-white px-2 py-0.5">Latest</span>' : ''}
                  <span class="text-stone-500"> · ${esc(r.doctor) || 'Doctor not set'}</span></div>
                <div class="flex gap-3 text-[10px] font-semibold tracking-[0.1em] uppercase">
                  ${rxActions(r)}
                </div>
              </div>
              ${rxTable(r)}
              <p class="text-xs text-stone-500 mt-3">PD: <b class="text-stone-800">${r.pd == null ? '—' : r.pd + ' mm'}</b>${r.notes ? ' · ' + esc(r.notes) : ''}</p>
            </article>`).join('')
            : '<p class="text-sm text-stone-400 text-center py-6">No prescriptions recorded yet.</p>'}
        </div>
      </div>`;
  }

  /* ---------- modals ---------- */
  const openModal = (m) => { m.classList.remove('hidden'); m.classList.add('flex'); };
  const closeModal = (m) => { if (!m) return; m.classList.add('hidden'); m.classList.remove('flex'); m.style.display = ''; };

  function fillSelects() {
    const build = (min, max, blank) => {
      const o = [`<option value="">${blank}</option>`];
      for (let v = max; v >= min - 1e-9; v -= 0.25) {
        const n = Math.round(v * 100) / 100;
        o.push(`<option value="${n}">${n === 0 ? '0.00 (PL)' : (n > 0 ? '+' : '') + n.toFixed(2)}</option>`);
      }
      return o.join('');
    };
    document.querySelectorAll('#rxForm select').forEach((s) => {
      const k = s.dataset.kind;
      if (k === 'sph') s.innerHTML = build(-20, 20, '—');
      if (k === 'cyl') s.innerHTML = build(-10, 10, '—');
      if (k === 'add') {
        const o = ['<option value="">—</option>'];
        for (let v = 0.75; v <= 4 + 1e-9; v += 0.25) o.push(`<option value="${v}">+${v.toFixed(2)}</option>`);
        s.innerHTML = o.join('');
      }
      if (k === 'va') {
        const vaList = ['—', '6/6', '6/6 (p)', '6/9', '6/9 (p)', '6/12', '6/18', '6/24', '6/36', '6/60', '< 6/60', 'CF', 'HM', 'PL', 'NPL'];
        s.innerHTML = vaList.map((v) => `<option value="${v === '—' ? '' : v}">${v}</option>`).join('');
      }
    });
  }

  function formData(form) {
    const o = {};
    new FormData(form).forEach((v, k) => { o[k] = k.endsWith('_axis') ? String(v).replace(/\D/g, '') : v; });
    return o;
  }

  /* ---------- axis degree formatting ---------- */
  function setAxis(el, v) {
    const d = String(v ?? '').replace(/\D/g, '').slice(0, 3);
    el.value = d ? d + '°' : '';
  }
  function clampAxisCaret(el) {
    const n = el.value.replace(/\D/g, '').length;
    if (el.selectionStart > n || el.selectionEnd > n) el.setSelectionRange(n, n);
  }
  function bindAxis(el) {
    el.addEventListener('input', () => {
      let d = el.value.replace(/\D/g, '').slice(0, 3);
      if (Number(d) > 180) d = d.slice(0, -1);
      el.value = d ? d + '°' : '';
      el.setSelectionRange(d.length, d.length);
    });
    ['focus', 'click', 'keyup'].forEach((ev) => el.addEventListener(ev, () => clampAxisCaret(el)));
  }

  /* ---------- SPH & CYL center navigation at 0.00 (PL) ---------- */
  function bindPowerNav(s) {
    // When clicked/tapped, if empty, snap to 0.00 (PL) before menu opens so the popup is centered at Plano
    s.addEventListener('pointerdown', () => {
      if (!s.value) s.value = '0';
    });

    // Keyboard navigation:
    // Backspace / Delete -> clear back to — (empty)
    s.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        s.value = '';
        s.dispatchEvent(new Event('change'));
      }
    });
  }

  function setGender(val) {
    const clean = (val === 'M' || val === 'F') ? val : '';
    const hidden = $('#c_gender');
    if (hidden) hidden.value = clean;
    document.querySelectorAll('.gender-pill').forEach((btn) => {
      const active = btn.dataset.val === clean;
      btn.classList.toggle('bg-stone-900', active);
      btn.classList.toggle('text-white', active);
      btn.classList.toggle('hover:text-white', active);
      btn.classList.toggle('text-stone-600', !active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
    });
    updateAgeSexUI();
  }

  function updateAgeSexUI() {
    const age = $('#c_age') ? $('#c_age').value.trim() : '';
    const gender = $('#c_gender') ? $('#c_gender').value : '';
    const tag = (age !== '' || gender !== '') ? fmtAgeSex(age, gender) : '';
    const badge = $('#c_age_sex_tag');
    if (badge) {
      if (tag && tag !== '—') {
        badge.textContent = tag;
        badge.classList.remove('hidden');
      } else {
        badge.textContent = '';
        badge.classList.add('hidden');
      }
    }
  }

  function openCustomerForm(c) {
    const f = $('#customerForm');
    f.reset();
    f.id.value = c ? c.id : '';
    f.dataset.idemKey = c ? '' : newIdempotencyKey();
    setFormSubmitting(f, false);
    if (c) {
      ['name', 'age', 'mobile', 'email', 'address'].forEach((k) => { f[k].value = c[k] ?? ''; });
      setGender(c.gender ?? '');
    } else {
      setGender('');
    }
    $('#customerFormTitle').textContent = c ? 'Edit customer' : 'New customer';
    f.querySelector('.formError').textContent = '';
    updateAgeSexUI();
    openModal($('#customerModal'));
    setTimeout(() => {
      f.name.focus();
      if (f.name.value) f.name.select();
    }, 60);
  }

  function ensureSelectValue(selectEl, val) {
    if (!selectEl) return;
    if (val == null || val === '') { selectEl.value = ''; return; }
    const strVal = String(val);
    const exists = Array.from(selectEl.options).some(o => o.value === strVal);
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = strVal;
      opt.textContent = strVal;
      selectEl.appendChild(opt);
    }
    selectEl.value = strVal;
  }

  function openRxForm(r, opts = {}) {
    const clone = Boolean(opts.clone);
    const f = $('#rxForm');
    f.reset();
    f.id.value = r && !clone ? r.id : '';
    f.dataset.idemKey = (r && !clone) ? '' : newIdempotencyKey();
    setFormSubmitting(f, false);
    f.visit_date.value = r && !clone ? r.visit_date : today();
    if (r) {
      ['doctor', 'notes'].forEach((k) => { f[k].value = (clone && k === 'notes') ? '' : (r[k] ?? ''); });
      ['od_sph', 'od_cyl', 'od_axis', 'od_add', 'od_va', 'os_sph', 'os_cyl', 'os_axis', 'os_add', 'os_va', 'pd']
        .forEach((k) => {
          if (f[k].tagName === 'SELECT') {
            ensureSelectValue(f[k], r[k]);
          } else {
            f[k].value = r[k] ?? '';
          }
        });
    } else {
      // New checkup: default SPH to 0.00 (PL) so navigation starts centered at Plano
      f.od_sph.value = '0';
      f.os_sph.value = '0';
    }
    ['od_axis', 'os_axis'].forEach((k) => setAxis(f[k], f[k].value));
    $('#rxFormTitle').textContent = clone ? 'New checkup (cloned from last visit)' : (r ? 'Edit prescription' : 'New prescription');
    f.querySelector('.formError').textContent = '';
    openModal($('#rxModal'));
    setTimeout(() => {
      const target = f.visit_date.value ? f.doctor : f.visit_date;
      target.focus();
      if (typeof target.select === 'function' && target.value) target.select();
    }, 60);
  }

  /* ---------- print card ---------- */
  function printRx(r) {
    const c = current;
    const snIndex = customers.findIndex((x) => x.id === c.id);
    const snPrefix = snIndex !== -1 ? `${snIndex + 1}. ` : '';
    const rxIdx = current.prescriptions.findIndex((x) => x.id === r.id);
    const prevRx = rxIdx !== -1 ? current.prescriptions[rxIdx + 1] : null;
    const prevLine = prevRx
      ? `<p style="font-size:12px;color:#555">Previous Rx (${esc(prevRx.visit_date)}): OD ${fmt(prevRx.od_sph)} / ${fmt(prevRx.od_cyl)} × ${fmtAxis(prevRx.od_axis)}${prevRx.od_va ? ' (BCVA ' + esc(prevRx.od_va) + ')' : ''} · OS ${fmt(prevRx.os_sph)} / ${fmt(prevRx.os_cyl)} × ${fmtAxis(prevRx.os_axis)}${prevRx.os_va ? ' (BCVA ' + esc(prevRx.os_va) + ')' : ''}</p>`
      : '';
    $('#rxCard').innerHTML = `
      <div style="font-family:Inter,sans-serif;max-width:640px;margin:0 auto;padding:32px;color:#111">
        <div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #111;padding-bottom:12px">
          <div style="font-size:18px;letter-spacing:.14em;font-weight:500">MODERN OPTICAL</div>
          <div style="font-size:11px;letter-spacing:.16em;text-transform:uppercase">Eyeglass prescription</div>
        </div>
        <table style="width:100%;font-size:13px;margin:18px 0;border-collapse:collapse">
          <tr><td style="padding:3px 0;color:#666;width:90px">Patient</td><td><b>${snPrefix}${esc(c.name)}</b></td><td style="color:#666;width:90px">ID</td><td>${esc(c.code)}</td></tr>
          <tr><td style="padding:3px 0;color:#666">Age / Sex</td><td><b>${fmtAgeSex(c.age, c.gender)}</b></td><td style="color:#666">Mobile</td><td>${esc(c.mobile)}</td></tr>
          <tr><td style="padding:3px 0;color:#666">Exam date</td><td>${esc(r.visit_date)}</td><td style="color:#666">Doctor</td><td>${esc(r.doctor) || '—'}</td></tr>
          <tr><td style="padding:3px 0;color:#666;vertical-align:top">Address</td><td colspan="3">${esc(c.address) || '—'}</td></tr>
        </table>
        <table style="width:100%;text-align:center;font-size:15px;border-collapse:collapse;border:1px solid #111">
          <thead><tr style="background:#eee;font-size:11px;letter-spacing:.12em"><th style="padding:8px;text-align:left"></th><th>SPH</th><th>CYL</th><th>AXIS</th><th>ADD</th><th>BCVA</th></tr></thead>
          <tbody>
            <tr style="border-top:1px solid #111"><th style="padding:10px;text-align:left">OD (Right)</th><td>${fmt(r.od_sph)}</td><td>${fmt(r.od_cyl)}</td><td>${fmtAxis(r.od_axis)}</td><td>${r.od_add == null ? '—' : fmt(r.od_add)}</td><td>${esc(r.od_va) || '—'}</td></tr>
            <tr style="border-top:1px solid #111"><th style="padding:10px;text-align:left">OS (Left)</th><td>${fmt(r.os_sph)}</td><td>${fmt(r.os_cyl)}</td><td>${fmtAxis(r.os_axis)}</td><td>${r.os_add == null ? '—' : fmt(r.os_add)}</td><td>${esc(r.os_va) || '—'}</td></tr>
          </tbody>
        </table>
        <p style="font-size:13px;margin-top:14px">PD: <b>${r.pd == null ? '—' : r.pd + ' mm'}</b></p>
        ${r.notes ? `<p style="font-size:13px">Notes: ${esc(r.notes)}</p>` : ''}
        ${prevLine}
        <p style="font-size:11px;color:#666;margin-top:40px;border-top:1px solid #ccc;padding-top:8px">OD = right eye · OS = left eye · Valid for 12 months from exam date.</p>
      </div>`;
    window.print();
  }

  /* ---------- print full patient history ---------- */
  function printFullPatient(c) {
    const snIndex = customers.findIndex((x) => x.id === c.id);
    const snPrefix = snIndex !== -1 ? `${snIndex + 1}. ` : '';
    const rxs = c.prescriptions || [];
    $('#rxCard').innerHTML = `
      <div style="font-family:Inter,sans-serif;max-width:760px;margin:0 auto;padding:32px;color:#111">
        <div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #111;padding-bottom:12px;margin-bottom:16px">
          <div>
            <div style="font-size:20px;letter-spacing:.14em;font-weight:600">MODERN OPTICAL</div>
            <div style="font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:#8A6A2F;margin-top:2px">Clinical Patient History</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:12px;font-weight:600">${esc(c.code)}</div>
            <div style="font-size:10px;color:#666">Printed on ${today()}</div>
          </div>
        </div>
        <table style="width:100%;font-size:13px;margin-bottom:24px;border-collapse:collapse;background:#faf9f6;padding:12px;border:1px solid #e5e5e5">
          <tr><td style="padding:6px 10px;color:#666;width:100px">Patient</td><td><b>${snPrefix}${esc(c.name)}</b></td><td style="color:#666;width:90px">Age / Sex</td><td><b>${fmtAgeSex(c.age, c.gender)}</b></td></tr>
          <tr><td style="padding:6px 10px;color:#666">Mobile</td><td><b>${esc(c.mobile)}</b></td><td style="color:#666">Email</td><td>${esc(c.email) || '—'}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Address</td><td colspan="3">${esc(c.address) || '—'}</td></tr>
        </table>

        <div style="font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;margin-bottom:12px;color:#333">Examination History (${rxs.length})</div>
        ${rxs.length ? rxs.map((r, i) => `
          <div style="margin-bottom:20px;border:1px solid #111;padding:14px;page-break-inside:avoid">
            <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px">
              <div>
                <span style="font-size:14px;font-weight:700">Exam Date: ${esc(r.visit_date)}</span>
                ${i === 0 ? '<span style="font-size:9px;font-weight:700;background:#111;color:#fff;padding:2px 6px;margin-left:8px;text-transform:uppercase;letter-spacing:.1em">Latest</span>' : ''}
              </div>
              <div style="font-size:12px;color:#555">${r.doctor ? 'Doctor / Optometrist: <b>' + esc(r.doctor) + '</b>' : ''}</div>
            </div>
            <table style="width:100%;text-align:center;font-size:14px;border-collapse:collapse;border:1px solid #ccc;margin-bottom:8px">
              <thead><tr style="background:#f5f5f5;font-size:10px;letter-spacing:.1em"><th style="padding:6px;text-align:left;width:70px"></th><th>SPH</th><th>CYL</th><th>AXIS</th><th>ADD</th><th>BCVA</th></tr></thead>
              <tbody>
                <tr style="border-top:1px solid #eee"><th style="padding:8px;text-align:left">OD (R)</th><td>${fmt(r.od_sph)}</td><td>${fmt(r.od_cyl)}</td><td>${fmtAxis(r.od_axis)}</td><td>${r.od_add == null ? '—' : fmt(r.od_add)}</td><td><b>${esc(r.od_va) || '—'}</b></td></tr>
                <tr style="border-top:1px solid #eee"><th style="padding:8px;text-align:left">OS (L)</th><td>${fmt(r.os_sph)}</td><td>${fmt(r.os_cyl)}</td><td>${fmtAxis(r.os_axis)}</td><td>${r.os_add == null ? '—' : fmt(r.os_add)}</td><td><b>${esc(r.os_va) || '—'}</b></td></tr>
              </tbody>
            </table>
            <div style="font-size:12px;color:#555;display:flex;gap:18px">
              <span>PD: <b>${r.pd == null ? '—' : r.pd + ' mm'}</b></span>
              ${r.notes ? `<span>Notes: ${esc(r.notes)}</span>` : ''}
            </div>
          </div>
        `).join('') : '<p style="font-size:13px;color:#888">No examinations recorded yet.</p>'}
        <p style="font-size:11px;color:#777;margin-top:30px;border-top:1px solid #ddd;padding-top:8px">Modern Optical Atelier · Kathmandu, Nepal · Inquiries: 980-4438774 · modernoptical18@gmail.com</p>
      </div>`;
    window.print();
  }

  /* ---------- download single patient offline file ---------- */
  function exportSinglePatientFile(c) {
    const rxs = c.prescriptions || [];
    const safeName = (c.name || 'patient').replace(/[^a-z0-9]/gi, '_');
    const fileName = `${safeName}-${c.code || 'MO'}.html`;
    const docHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(c.name)} — Modern Optical Clinical Record</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Inter", sans-serif; background: #FAF9F6; color: #1c1917; padding: 24px; line-height: 1.5; }
    .card { max-width: 780px; margin: 0 auto; background: #fff; border: 1px solid #e7e5e4; box-shadow: 0 4px 20px rgba(0,0,0,0.06); padding: 36px; }
    .brand { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #1c1917; padding-bottom: 16px; margin-bottom: 24px; }
    .brand-title { font-size: 20px; font-weight: 600; letter-spacing: 0.14em; text-transform: uppercase; }
    .brand-sub { font-size: 10px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: #8A6A2F; margin-top: 3px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 18px; font-size: 11px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; background: #1c1917; color: #fff; border: none; cursor: pointer; text-decoration: none; }
    .btn:hover { background: #44403c; }
    .patient-box { background: #fafaf9; border: 1px solid #e7e5e4; padding: 18px; margin-bottom: 24px; display: grid; grid-template-columns: 1fr 1fr; gap: 12px; font-size: 13px; }
    .lbl { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.12em; color: #78716c; margin-bottom: 2px; }
    .rx-box { border: 1px solid #e7e5e4; padding: 18px; margin-bottom: 18px; background: #fff; }
    .rx-box.latest { border-color: #8A6A2F; }
    .rx-head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 12px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: center; border: 1px solid #e7e5e4; margin-bottom: 10px; font-variant-numeric: tabular-nums; }
    th, td { padding: 9px 8px; border: 1px solid #e7e5e4; }
    th { background: #fafaf9; font-size: 10px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #78716c; }
    th.eye { text-align: left; padding-left: 14px; font-weight: 600; color: #1c1917; }
    .meta-row { display: flex; gap: 20px; font-size: 12px; color: #57534e; margin-top: 6px; }
    @media print {
      body { background: #fff; padding: 0; }
      .card { box-shadow: none; border: none; padding: 0; }
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div>
        <div class="brand-title">Modern Optical</div>
        <div class="brand-sub">Clinical Eyewear &amp; Refraction Atelier</div>
      </div>
      <div style="text-align:right">
        <button type="button" onclick="window.print()" class="btn no-print">Print</button>
        <div style="font-size:11px;color:#78716c;margin-top:6px">${esc(c.code)}</div>
      </div>
    </div>

    <div class="patient-box">
      <div><div class="lbl">Patient Name</div><strong style="font-size:16px;">${esc(c.name)}</strong></div>
      <div><div class="lbl">Age / Sex</div><strong>${fmtAgeSex(c.age, c.gender)}</strong></div>
      <div><div class="lbl">Mobile</div><strong>${esc(c.mobile)}</strong></div>
      <div><div class="lbl">Email</div>${esc(c.email) || '—'}</div>
      <div style="grid-column: span 2"><div class="lbl">Address</div>${esc(c.address) || '—'}</div>
    </div>

    <div class="lbl" style="margin-bottom:12px;font-size:11px;">Clinical Examinations (${rxs.length})</div>
    ${rxs.map((r, i) => `
      <div class="rx-box ${i === 0 ? 'latest' : ''}">
        <div class="rx-head">
          <div><strong style="font-size:14px;">Exam Date: ${esc(r.visit_date)}</strong> ${i === 0 ? '<span style="font-size:9px;background:#8A6A2F;color:#fff;padding:2px 6px;margin-left:6px;font-weight:700;text-transform:uppercase;">Latest</span>' : ''}</div>
          <div style="font-size:12px;color:#78716c;">${r.doctor ? 'Dr: <strong>' + esc(r.doctor) + '</strong>' : ''}</div>
        </div>
        <table>
          <thead><tr><th style="width:70px;text-align:left;padding-left:14px;">Eye</th><th>SPH</th><th>CYL</th><th>AXIS</th><th>ADD</th><th>BCVA</th></tr></thead>
          <tbody>
            <tr><th class="eye">OD (Right)</th><td>${fmt(r.od_sph)}</td><td>${fmt(r.od_cyl)}</td><td>${fmtAxis(r.od_axis)}</td><td>${r.od_add == null ? '—' : fmt(r.od_add)}</td><td><strong>${esc(r.od_va) || '—'}</strong></td></tr>
            <tr><th class="eye">OS (Left)</th><td>${fmt(r.os_sph)}</td><td>${fmt(r.os_cyl)}</td><td>${fmtAxis(r.os_axis)}</td><td>${r.os_add == null ? '—' : fmt(r.os_add)}</td><td><strong>${esc(r.os_va) || '—'}</strong></td></tr>
          </tbody>
        </table>
        <div class="meta-row">
          <span><strong>PD:</strong> ${r.pd == null ? '—' : r.pd + ' mm'}</span>
          ${r.notes ? `<span><strong>Notes:</strong> ${esc(r.notes)}</span>` : ''}
        </div>
      </div>
    `).join('')}

    <div style="font-size:11px;color:#a8a29e;margin-top:32px;border-top:1px solid #e7e5e4;padding-top:12px;text-align:center;">
      Modern Optical Atelier · Kathmandu, Nepal · Tel: 980-4438774 · Record Generated: ${today()}
    </div>
  </div>
</body>
</html>`;

    const blob = new Blob([docHtml], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 500);
    toast(`Saved file: ${fileName}`);
  }

  /* ---------- events ---------- */
  $('#search').addEventListener('input', () => { clearTimeout($('#search')._t); $('#search')._t = setTimeout(loadList, 200); });
  $('#newCustomerBtn').addEventListener('click', () => openCustomerForm(null));
  $('#customerList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (b) select(b.dataset.id);
  });

  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closeModal(b.closest('[id$="Modal"]'))));
  document.querySelectorAll('[id$="Modal"]').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) closeModal(m); }));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.querySelectorAll('[id$="Modal"]').forEach(closeModal); });

  $('#customerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, err = f.querySelector('.formError');
    if (f.dataset.submitting === '1') return;
    const data = formData(f);
    const isNew = !data.id;
    err.textContent = '';

    // Family-safe exact duplicate guardrail: warn only when BOTH name and mobile match an existing customer
    if (isNew) {
      const normName = String(data.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const normMobile = String(data.mobile || '').replace(/\D/g, '');
      if (normName && normMobile.length >= 7) {
        const dup = customers.find((c) =>
          String(c.name || '').trim().toLowerCase().replace(/\s+/g, ' ') === normName &&
          String(c.mobile || '').replace(/\D/g, '') === normMobile
        );
        if (dup) {
          const ok = confirm(
            `A customer named "${dup.name}" with mobile ${dup.mobile} already exists (${dup.code || 'ID ' + dup.id}).\n\n` +
            `Click OK to create a separate record anyway, or Cancel to go back.`
          );
          if (!ok) return;
        }
      }
    }

    setFormSubmitting(f, true, 'Saving…');
    try {
      const headers = isNew && f.dataset.idemKey ? { 'X-Idempotency-Key': f.dataset.idemKey } : null;
      const saved = data.id
        ? await api('/api/customers/' + data.id, 'PUT', data)
        : await api('/api/customers', 'POST', data, headers);
      f.dataset.idemKey = '';
      closeModal($('#customerModal'));
      toast(isNew ? 'Customer saved · Opening prescription' : 'Customer updated · Opening prescription');
      await select(saved.id);
      // Directly navigate to prescription section
      setTimeout(() => openRxForm(null), 120);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      setFormSubmitting(f, false);
    }
  });

  ['od_axis', 'os_axis'].forEach((k) => bindAxis($('#rxForm')[k]));
  ['od_sph', 'os_sph', 'od_cyl', 'os_cyl'].forEach((k) => {
    const el = $('#rxForm')[k];
    if (el) bindPowerNav(el);
  });

  $('#copyOD').addEventListener('click', () => {
    const f = $('#rxForm');
    ['sph', 'cyl', 'axis', 'add', 'va'].forEach((k) => { f['os_' + k].value = f['od_' + k].value; });
  });

  $('#rxForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target, err = f.querySelector('.formError');
    if (f.dataset.submitting === '1') return;
    const data = formData(f);
    err.textContent = '';
    setFormSubmitting(f, true, 'Saving…');
    try {
      const headers = !data.id && f.dataset.idemKey ? { 'X-Idempotency-Key': f.dataset.idemKey } : null;
      if (data.id) await api('/api/prescriptions/' + data.id, 'PUT', data);
      else await api(`/api/customers/${current.id}/prescriptions`, 'POST', data, headers);
      f.dataset.idemKey = '';
      closeModal($('#rxModal'));
      toast('Prescription saved');
      await select(current.id);
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      setFormSubmitting(f, false);
    }
  });

  $('#detail').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || !current) return;
    const art = b.closest('[data-rx]');
    const rx = art ? current.prescriptions.find((r) => r.id === Number(art.dataset.rx)) : null;
    try {
      switch (b.dataset.act) {
        case 'export-patient': exportSinglePatientFile(current); break;
        case 'print-patient': printFullPatient(current); break;
        case 'edit-customer': openCustomerForm(current); break;
        case 'delete-customer':
          if (!currentUser || currentUser.role !== 'owner') {
            toast('Only the owner can delete patient records.');
            break;
          }
          if (confirm(`Delete ${current.name} and all their prescriptions? This cannot be undone.`)) {
            await api('/api/customers/' + current.id, 'DELETE');
            current = null; renderDetail(); await loadList(); toast('Customer deleted');
          }
          break;
        case 'new-rx': openRxForm(null); break;
        case 'clone-rx': openRxForm(current.prescriptions[0], { clone: true }); break;
        case 'edit-rx': openRxForm(rx); break;
        case 'print-rx': printRx(rx); break;
        case 'delete-rx':
          if (confirm('Delete this prescription?')) {
            await api('/api/prescriptions/' + rx.id, 'DELETE');
            toast('Prescription deleted'); await select(current.id);
          }
          break;
      }
    } catch (ex) { toast(ex.message); }
  });

  /* ---------- age & gender interactive handlers ---------- */
  $('#c_age').addEventListener('input', updateAgeSexUI);
  $('#c_age').addEventListener('keydown', (e) => {
    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      setGender('M');
      $('#c_mobile').focus();
      $('#c_mobile').select?.();
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      setGender('F');
      $('#c_mobile').focus();
      $('#c_mobile').select?.();
    }
  });

  $('#genderGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.gender-pill');
    if (!btn) return;
    const currentVal = $('#c_gender').value;
    const newVal = btn.dataset.val;
    setGender(currentVal === newVal ? '' : newVal);
  });

  $('#genderGroup').addEventListener('keydown', (e) => {
    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      setGender('M');
    } else if (e.key === 'f' || e.key === 'F') {
      e.preventDefault();
      setGender('F');
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setGender('M');
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setGender('F');
    }
  });

  /* ---------- Enter-key serial focus navigation ---------- */
  function enableEnterNavigation(form, selectors) {
    form.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      if (e.repeat || form.dataset.submitting === '1') {
        e.preventDefault();
        return;
      }

      // Allow multiline text in textarea when Shift is held
      if (e.target.tagName === 'TEXTAREA' && e.shiftKey) return;

      // Ctrl+Enter or Cmd+Enter submits the form immediately from any field
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.dispatchEvent(new Event('submit', { cancelable: true }));
        }
        return;
      }

      const elements = selectors
        .map((s) => form.querySelector(s))
        .filter((el) => el && !el.disabled && el.offsetParent !== null);

      const matchedTarget = elements.find((el) => el === e.target || el.contains(e.target));
      const idx = elements.indexOf(matchedTarget);
      if (idx === -1) return;

      // Shift+Enter on non-textarea fields moves backwards
      if (e.shiftKey && e.target.tagName !== 'TEXTAREA') {
        e.preventDefault();
        const prev = elements[idx - 1];
        if (prev) {
          prev.focus();
          if (typeof prev.select === 'function' && prev.tagName !== 'BUTTON') {
            prev.select();
          }
        }
        return;
      }

      // Plain Enter moves forward to the next field in sequence
      e.preventDefault();
      const next = elements[idx + 1];
      if (next) {
        next.focus();
        if (typeof next.select === 'function' && next.tagName !== 'BUTTON') {
          next.select();
        }
      } else {
        // Last field in sequence: automatically submit form
        if (typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else {
          form.dispatchEvent(new Event('submit', { cancelable: true }));
        }
      }
    });
  }

  // Setup Enter key navigation for customer form: Name -> Age -> Gender -> Mobile -> Email -> Address -> (auto submit)
  enableEnterNavigation($('#customerForm'), [
    '#c_name',
    '#c_age',
    '#genderGroup',
    '#c_mobile',
    '#c_email',
    '#c_address',
  ]);

  // Setup Enter key navigation for prescription form
  enableEnterNavigation($('#rxForm'), [
    '#r_date',
    '#r_doc',
    '[name="od_sph"]',
    '[name="od_cyl"]',
    '[name="od_axis"]',
    '[name="od_add"]',
    '[name="os_sph"]',
    '[name="os_cyl"]',
    '[name="os_axis"]',
    '[name="os_add"]',
    '#r_pd',
    '#r_notes',
    'button[type="submit"]',
  ]);

  fillSelects();
  checkAuth();

  /* ========== Staff Accounts Modal (Owner Only) ========== */
  const staffModal = $('#staffModal');
  const staffList = $('#staffList');
  const addStaffForm = $('#addStaffForm');
  const addStaffError = $('#addStaffError');

  function openStaffModal() {
    if (!staffModal) return;
    staffModal.classList.remove('hidden');
    staffModal.style.display = 'flex';
    loadStaffList();
  }
  function closeStaffModal() {
    if (!staffModal) return;
    staffModal.classList.add('hidden');
    staffModal.style.display = '';
    // Close any open edit panels
    staffList.querySelectorAll('.staff-edit-panel').forEach(p => p.remove());
    // Reset add form
    if (addStaffForm) addStaffForm.reset();
    if (addStaffError) addStaffError.textContent = '';
    const details = $('#addStaffDetails');
    if (details) details.removeAttribute('open');
  }

  let loadedStaffUsers = [];

  async function loadStaffList() {
    if (!staffList) return;
    try {
      const users = await api('/api/users');
      loadedStaffUsers = users || [];
      if (!loadedStaffUsers.length) {
        staffList.innerHTML = '<div class="p-4 text-sm text-stone-400 text-center">No accounts found.</div>';
        return;
      }
      staffList.innerHTML = loadedStaffUsers.map(u => `
        <div class="staff-row px-4 py-3 flex items-center justify-between" data-uid="${u.id}">
          <div>
            <div class="text-sm font-medium">${esc(u.name)}</div>
            <div class="text-xs text-stone-500">@${esc(u.username)} · <span class="text-[9px] uppercase tracking-wider font-bold ${u.role === 'owner' ? 'text-gold' : 'text-stone-500'}">${esc(u.role)}</span></div>
          </div>
          <button class="staff-edit-btn text-[10px] font-semibold tracking-[0.1em] uppercase text-gold hover:text-stone-900 border border-stone-200 px-3 py-1.5 hover:border-stone-400 transition-colors" data-uid="${u.id}">Edit</button>
        </div>
      `).join('');
    } catch (e) {
      staffList.innerHTML = `<div class="p-4 text-sm text-red-600 text-center">${esc(e.message)}</div>`;
    }
  }

  function renderEditPanel(uid) {
    // Close any existing edit panels first
    staffList.querySelectorAll('.staff-edit-panel').forEach(p => p.remove());

    const row = staffList.querySelector(`.staff-row[data-uid="${uid}"]`);
    if (!row) return;

    // Use loaded user object directly rather than parsing DOM text with regex
    const userObj = loadedStaffUsers.find(u => Number(u.id) === Number(uid));
    const currentName = userObj ? userObj.name : '';
    const currentUsername = userObj ? userObj.username : '';
    const canDelete = userObj && currentUser && Number(userObj.id) !== Number(currentUser.id);

    const panel = document.createElement('div');
    panel.className = 'staff-edit-panel bg-stone-50 border-t border-stone-200 px-4 py-4 space-y-3';
    panel.innerHTML = `
      <div class="text-[10px] font-semibold tracking-[0.12em] uppercase text-stone-500 mb-2">Edit Account</div>
      <div><label class="lbl">Display Name</label><input class="inp edit-name" value="${esc(currentName)}"></div>
      <div class="grid grid-cols-2 gap-3">
        <div><label class="lbl">Username</label><input class="inp edit-username" value="${esc(currentUsername)}"></div>
        <div>
          <label class="lbl">New Password <span class="text-stone-400 font-normal lowercase tracking-normal text-[10px]">(leave blank to keep)</span></label>
          <div class="relative flex items-center">
            <input class="inp edit-password pr-9" type="password" placeholder="••••••••">
            <button type="button" class="edit-toggle-pass absolute right-0 pr-2.5 h-full flex items-center text-stone-400 hover:text-stone-700 transition-colors focus:outline-none" aria-label="Show password">
              <svg class="eyeIcon w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              </svg>
              <svg class="eyeSlashIcon w-4 h-4 hidden" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l18 18" />
              </svg>
            </button>
          </div>
        </div>
      </div>
      <div class="edit-error text-xs text-red-600 font-medium min-h-[16px]"></div>
      <div class="flex justify-between items-center pt-1">
        <div>
          ${canDelete ? '<button type="button" class="btn btn-danger edit-delete !h-8 !px-3">Remove Account</button>' : ''}
        </div>
        <div class="flex gap-3">
          <button type="button" class="btn btn-line edit-cancel">Cancel</button>
          <button type="button" class="btn btn-dark edit-save">Save Changes</button>
        </div>
      </div>
    `;
    row.after(panel);

    wirePasswordToggle(panel.querySelector('.edit-toggle-pass'), panel.querySelector('.edit-password'), panel);

    panel.querySelector('.edit-cancel').addEventListener('click', () => panel.remove());
    if (canDelete) {
      panel.querySelector('.edit-delete')?.addEventListener('click', async () => {
        if (!confirm(`Delete account "@${userObj.username}" (${userObj.name})? This will invalidate their sessions immediately.`)) return;
        try {
          await api('/api/users/' + uid, 'DELETE');
          panel.remove();
          toast(`Account "@${userObj.username}" removed.`);
          loadStaffList();
        } catch (e) {
          panel.querySelector('.edit-error').textContent = e.message;
        }
      });
    }
    panel.querySelector('.edit-save').addEventListener('click', async () => {
      const errEl = panel.querySelector('.edit-error');
      errEl.textContent = '';
      const newName = panel.querySelector('.edit-name').value.trim();
      const newUsername = panel.querySelector('.edit-username').value.trim();
      const newPassword = panel.querySelector('.edit-password').value;

      if (!newName || !newUsername) {
        errEl.textContent = 'Name and username are required.';
        return;
      }
      if (newPassword && newPassword.length < 8) {
        errEl.textContent = 'Password must be at least 8 characters.';
        return;
      }

      try {
        const payload = { name: newName, username: newUsername };
        if (newPassword) payload.password = newPassword;
        const result = await api('/api/users/' + uid, 'PUT', payload);
        panel.remove();
        toast(result.passwordUpdated ? `${result.name} updated (password reset)` : `${result.name} updated`);
        loadStaffList();
      } catch (e) {
        errEl.textContent = e.message;
      }
    });
  }

  // Event listeners
  $('#manageStaffBtn')?.addEventListener('click', openStaffModal);
  $('#staffModalClose')?.addEventListener('click', closeStaffModal);
  staffModal?.addEventListener('click', (e) => {
    if (e.target === staffModal) closeStaffModal();
  });

  // Offline Backup dropdown toggle
  const exportMenuBtn = $('#exportMenuBtn');
  const exportDropdown = $('#exportDropdown');
  exportMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    exportDropdown?.classList.toggle('hidden');
  });
  document.addEventListener('click', () => {
    exportDropdown?.classList.add('hidden');
  });

  // Edit button delegation
  staffList?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('.staff-edit-btn');
    if (editBtn) {
      const uid = editBtn.dataset.uid;
      renderEditPanel(uid);
    }
  });

  // Add new staff form
  addStaffForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (addStaffForm.dataset.submitting === '1') return;
    if (addStaffError) addStaffError.textContent = '';
    const name = $('#new_staff_name')?.value.trim();
    const username = $('#new_staff_user')?.value.trim();
    const password = $('#new_staff_pass')?.value;
    if (!name || !username || !password) {
      if (addStaffError) addStaffError.textContent = 'All fields are required.';
      return;
    }
    if (!/^[a-z0-9._-]{3,32}$/i.test(username)) {
      if (addStaffError) addStaffError.textContent = 'Username must be 3–32 characters (a-z, 0-9, ., _, -).';
      return;
    }
    if (password.length < 8) {
      if (addStaffError) addStaffError.textContent = 'Password must be at least 8 characters.';
      return;
    }
    setFormSubmitting(addStaffForm, true, 'Creating…');
    try {
      await api('/api/users', 'POST', { name, username, password, role: 'staff' });
      addStaffForm.reset();
      const details = $('#addStaffDetails');
      if (details) details.removeAttribute('open');
      toast(`Staff account "${username}" created.`);
      loadStaffList();
    } catch (err) {
      if (addStaffError) addStaffError.textContent = err.message;
    } finally {
      setFormSubmitting(addStaffForm, false);
    }
  });

  /* ---------- Homepage Showcase Management (Owner Only) ---------- */
  const showcaseModal = $('#showcaseModal');
  const showcaseContainer = $('#showcaseContainer');
  const tabSunwearBtn = $('#tabSunwearBtn');
  const tabOpticalBtn = $('#tabOpticalBtn');
  const addNewFrameBtn = $('#addNewFrameBtn');
  const newFrameCard = $('#newFrameCard');
  const newFrameForm = $('#newFrameForm');
  const newFrameFileInput = $('#newFrameFileInput');
  const newPreviewImg = $('#newPreviewImg');
  const newPreviewBadge = $('#newPreviewBadge');
  const newUploadPrompt = $('#newUploadPrompt');
  const newCompressionMeta = $('#newCompressionMeta');
  const newFrameError = $('#newFrameError');
  const newCharCounter = $('#newCharCounter');
  const newPresetPills = $('#newPresetPills');
  const newTagInput = $('#new_tag');
  const newNameInput = $('#new_name');
  const newDetailsInput = $('#new_details');

  let loadedShowcase = [];
  let activeShowcaseCategory = 'sunwear';
  const newUploadedImages = {}; // id -> base64 dataUrl
  let stagedNewFrameImage = null; // dataUrl for new frame form

  function compressImage(file, maxDimension = 900, quality = 0.85) {
    return new Promise((resolve, reject) => {
      if (!file || !file.type.startsWith('image/')) {
        return reject(new Error('Please select a valid image file.'));
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Failed to decode image.'));
        img.onload = () => {
          let { width, height } = img;
          if (width > maxDimension || height > maxDimension) {
            if (width > height) {
              height = Math.round((height * maxDimension) / width);
              width = maxDimension;
            } else {
              width = Math.round((width * maxDimension) / height);
              height = maxDimension;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);

          let dataUrl = canvas.toDataURL('image/webp', quality);
          if (!dataUrl.startsWith('data:image/webp')) {
            dataUrl = canvas.toDataURL('image/jpeg', quality);
          }
          resolve(dataUrl);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function openShowcaseModal() {
    if (!showcaseModal) return;
    showcaseModal.classList.remove('hidden');
    showcaseModal.style.display = 'flex';
    closeNewFrameForm();
    setCategoryTab('sunwear');
    loadShowcase();
  }

  function closeShowcaseModal() {
    if (!showcaseModal) return;
    showcaseModal.classList.add('hidden');
    showcaseModal.style.display = '';
    closeNewFrameForm();
  }

  function updateCounts() {
    const sunwearCount = loadedShowcase.filter(i => i.category === 'sunwear').length;
    const opticalCount = loadedShowcase.filter(i => i.category === 'optical').length;
    if ($('#sunwearCount')) $('#sunwearCount').textContent = sunwearCount;
    if ($('#opticalCount')) $('#opticalCount').textContent = opticalCount;
    if ($('#showcaseTotalCount')) $('#showcaseTotalCount').textContent = `${loadedShowcase.length} Live Frames`;
  }

  function setCategoryTab(category) {
    activeShowcaseCategory = category;
    if (category === 'sunwear') {
      tabSunwearBtn?.classList.add('bg-stone-950', 'text-white', 'shadow-xs');
      tabSunwearBtn?.classList.remove('text-stone-600', 'hover:text-stone-950', 'bg-transparent');
      tabOpticalBtn?.classList.remove('bg-stone-950', 'text-white', 'shadow-xs');
      tabOpticalBtn?.classList.add('text-stone-600', 'hover:text-stone-950', 'bg-transparent');
    } else {
      tabOpticalBtn?.classList.add('bg-stone-950', 'text-white', 'shadow-xs');
      tabOpticalBtn?.classList.remove('text-stone-600', 'hover:text-stone-950', 'bg-transparent');
      tabSunwearBtn?.classList.remove('bg-stone-950', 'text-white', 'shadow-xs');
      tabSunwearBtn?.classList.add('text-stone-600', 'hover:text-stone-950', 'bg-transparent');
    }
    closeNewFrameForm();
    renderShowcaseCards();
  }

  async function loadShowcase() {
    if (!showcaseContainer) return;
    try {
      showcaseContainer.innerHTML = '<div class="p-12 text-center text-sm text-stone-400 col-span-3">Loading showcase slots…</div>';
      const items = await api('/api/showcase');
      loadedShowcase = Array.isArray(items) ? items : [];
      updateCounts();
      renderShowcaseCards();
    } catch (e) {
      showcaseContainer.innerHTML = `<div class="p-12 text-center text-sm text-red-600 col-span-3">Failed to load showcase: ${esc(e.message)}</div>`;
    }
  }

  const PRESET_TAGS = {
    sunwear: ['SUNWEAR', 'NEW ARRIVAL', 'POLARIZED', 'LIMITED EDITION'],
    optical: ['POWER FRAME', 'TITANIUM', 'BLUE-CUT', 'BEST SELLER']
  };

  /* --- Add New Frame Form Handlers --- */
  function openNewFrameForm() {
    if (!newFrameCard) return;
    newFrameCard.classList.remove('hidden');
    const catLabel = $('#newFrameCategoryLabel');
    if (catLabel) catLabel.textContent = `• ${activeShowcaseCategory.toUpperCase()}`;
    if (newTagInput) newTagInput.value = activeShowcaseCategory === 'optical' ? 'POWER FRAME' : 'SUNWEAR';
    if (newNameInput) newNameInput.value = '';
    if (newDetailsInput) newDetailsInput.value = '';
    if (newCharCounter) newCharCounter.textContent = '0 / 120';
    if (newFrameError) newFrameError.textContent = '';
    stagedNewFrameImage = null;
    if (newPreviewImg) {
      newPreviewImg.src = '';
      newPreviewImg.classList.add('hidden');
    }
    if (newPreviewBadge) {
      newPreviewBadge.textContent = newTagInput?.value || '';
      newPreviewBadge.classList.add('hidden');
    }
    if (newUploadPrompt) newUploadPrompt.classList.remove('hidden');
    if (newCompressionMeta) {
      newCompressionMeta.textContent = 'Auto-optimized to fast-loading WebP';
      newCompressionMeta.className = 'text-[10px] text-stone-400 mt-1.5 px-0.5';
    }

    // Populate preset pills
    if (newPresetPills) {
      const presets = PRESET_TAGS[activeShowcaseCategory] || [];
      newPresetPills.innerHTML = presets.map(p => `
        <button type="button" class="preset-new-tag-btn text-[8.5px] font-medium tracking-wider uppercase px-2 py-0.5 bg-stone-100 hover:bg-stone-200 text-stone-600 hover:text-stone-900 transition-colors rounded-xs border border-stone-200/60" data-val="${p}">
          + ${p}
        </button>
      `).join('');
      newPresetPills.querySelectorAll('.preset-new-tag-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          if (newTagInput) newTagInput.value = btn.dataset.val;
          if (newPreviewBadge) {
            newPreviewBadge.textContent = btn.dataset.val;
            if (stagedNewFrameImage) newPreviewBadge.classList.remove('hidden');
          }
        });
      });
    }

    newFrameCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    newNameInput?.focus();
  }

  function closeNewFrameForm() {
    if (!newFrameCard) return;
    newFrameCard.classList.add('hidden');
    stagedNewFrameImage = null;
    if (newFrameForm) newFrameForm.reset();
  }

  // Setup Add Frame listeners once
  addNewFrameBtn?.addEventListener('click', () => {
    if (newFrameCard?.classList.contains('hidden')) openNewFrameForm();
    else closeNewFrameForm();
  });
  $('#cancelNewFrameBtn')?.addEventListener('click', closeNewFrameForm);
  $('#cancelNewFrameBtn2')?.addEventListener('click', closeNewFrameForm);

  newTagInput?.addEventListener('input', () => {
    if (newPreviewBadge) {
      newPreviewBadge.textContent = newTagInput.value.trim().toUpperCase() || 'FRAME';
    }
  });
  newDetailsInput?.addEventListener('input', () => {
    if (newCharCounter) {
      const len = newDetailsInput.value.length;
      newCharCounter.textContent = `${len} / 120`;
      if (len > 120) newCharCounter.classList.add('text-amber-600', 'font-semibold');
      else newCharCounter.classList.remove('text-amber-600', 'font-semibold');
    }
  });

  const newDropzone = $('.new-dropzone');
  async function handleNewPhotoFile(file) {
    if (!file) return;
    if (newFrameError) newFrameError.textContent = '';
    if (newCompressionMeta) {
      newCompressionMeta.className = 'text-[10px] text-stone-500 mt-1.5 px-0.5 font-medium';
      newCompressionMeta.textContent = 'Compressing image…';
    }
    try {
      const webp = await compressImage(file, 900, 0.85);
      stagedNewFrameImage = webp;
      if (newPreviewImg) {
        newPreviewImg.src = webp;
        newPreviewImg.classList.remove('hidden');
      }
      if (newUploadPrompt) newUploadPrompt.classList.add('hidden');
      if (newPreviewBadge) {
        newPreviewBadge.textContent = newTagInput?.value.trim().toUpperCase() || 'FEATURED';
        newPreviewBadge.classList.remove('hidden');
      }
      const origKb = (file.size / 1024).toFixed(0);
      const webpKb = (Math.round(webp.length * 0.75) / 1024).toFixed(0);
      if (newCompressionMeta) {
        newCompressionMeta.className = 'text-[10px] text-emerald-700 mt-1.5 px-0.5 font-medium';
        newCompressionMeta.textContent = `✓ Optimized: ${origKb}KB → ${webpKb}KB WebP`;
      }
    } catch (err) {
      if (newFrameError) newFrameError.textContent = err.message;
    }
  }

  newFrameFileInput?.addEventListener('change', (e) => {
    handleNewPhotoFile(e.target.files?.[0]);
  });
  if (newDropzone) {
    ['dragenter', 'dragover'].forEach(ev => {
      newDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        newDropzone.classList.add('ring-2', 'ring-gold', 'border-gold');
      });
    });
    ['dragleave', 'drop'].forEach(ev => {
      newDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        newDropzone.classList.remove('ring-2', 'ring-gold', 'border-gold');
      });
    });
    newDropzone.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) handleNewPhotoFile(file);
    });
    newDropzone.addEventListener('click', (e) => {
      if (e.target !== newFrameFileInput) newFrameFileInput?.click();
    });
  }

  newFrameForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (newFrameError) newFrameError.textContent = '';
    const name = newNameInput?.value.trim();
    if (!name) {
      if (newFrameError) newFrameError.textContent = 'Frame model name is required.';
      newNameInput?.focus();
      return;
    }
    if (!stagedNewFrameImage) {
      if (newFrameError) newFrameError.textContent = 'Please choose or drop a frame photo.';
      return;
    }

    const saveBtn = $('#saveNewFrameBtn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Publishing…';
    }

    try {
      const tag = newTagInput?.value.trim() || (activeShowcaseCategory === 'optical' ? 'POWER FRAME' : 'SUNWEAR');
      const details = newDetailsInput?.value.trim() || '';
      const payload = {
        category: activeShowcaseCategory,
        tag,
        name,
        details,
        image_url: stagedNewFrameImage,
        display_order: loadedShowcase.length + 1
      };
      const created = await api('/api/showcase', 'POST', payload);
      loadedShowcase.push(created);
      updateCounts();
      closeNewFrameForm();
      renderShowcaseCards();
      toast(`Frame "${name}" published to homepage!`);
    } catch (err) {
      if (newFrameError) newFrameError.textContent = err.message;
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Publish Frame';
      }
    }
  });

  /* --- Render Existing Cards --- */
  function renderShowcaseCards() {
    if (!showcaseContainer) return;
    const items = loadedShowcase.filter(item => item.category === activeShowcaseCategory);
    if (!items.length) {
      showcaseContainer.innerHTML = `
        <div class="p-12 text-center text-sm text-stone-400 col-span-3 border-2 border-dashed border-stone-200 rounded-sm">
          <p class="mb-3">No ${activeShowcaseCategory === 'sunwear' ? 'sunglasses' : 'optical power frames'} currently added.</p>
          <button type="button" class="btn btn-dark !h-8 !px-4 !text-[10px]" onclick="document.querySelector('#addNewFrameBtn')?.click()">
            + Add First Frame
          </button>
        </div>
      `;
      return;
    }

    showcaseContainer.innerHTML = items.map((item, idx) => {
      const displayImg = newUploadedImages[item.id] || item.image_url;
      const isOptical = item.category === 'optical';
      const badgeStyle = isOptical
        ? 'bg-white/95 backdrop-blur-sm text-stone-900 border border-stone-200 shadow-2xs'
        : 'bg-stone-950/85 backdrop-blur-sm text-white shadow-2xs';

      const currentDetails = item.details || '';
      const charCount = currentDetails.length;
      const presets = PRESET_TAGS[item.category] || [];

      return `
        <div class="bg-white border border-stone-200/90 rounded-sm shadow-xs hover:shadow-md transition-all duration-300 flex flex-col justify-between overflow-hidden group/card" data-id="${item.id}">
          <div class="p-5">
            <!-- Card Meta Header -->
            <div class="flex items-center justify-between pb-3 border-b border-stone-100 mb-4">
              <div class="flex items-center gap-2">
                <span class="text-[10px] font-mono font-bold tracking-widest text-stone-950 uppercase">FRAME #${idx + 1}</span>
                <span class="text-[9px] uppercase tracking-wider text-gold font-bold">&bull; ${esc(item.category)}</span>
              </div>
              <div class="flex items-center gap-1.5">
                <span class="unsaved-indicator hidden text-[9px] uppercase tracking-wider text-amber-700 bg-amber-50 border border-amber-200/80 px-2 py-0.5 rounded-xs font-semibold">● Modified</span>
                <span class="synced-indicator text-[9px] uppercase tracking-wider text-stone-400 bg-stone-100 px-2 py-0.5 rounded-xs font-medium">Synced</span>
              </div>
            </div>

            <!-- Image Dropzone with Luxury Overlay -->
            <div class="image-dropzone relative aspect-[4/3] bg-stone-100 border border-stone-200 overflow-hidden rounded-xs group/img cursor-pointer transition-all duration-300" title="Click or drag &amp; drop to change photo">
              <!-- Live Badge -->
              <span class="preview-badge absolute top-3 left-3 z-10 text-[9px] font-semibold tracking-wider uppercase px-2.5 py-0.5 rounded-xs transition-colors duration-200 ${badgeStyle}">
                ${esc(item.tag || (isOptical ? 'POWER FRAME' : 'SUNWEAR'))}
              </span>

              <!-- Image -->
              <img src="${esc(displayImg)}" alt="${esc(item.name)}" class="preview-img w-full h-full object-cover object-center group-hover/img:scale-105 transition-transform duration-500" />

              <!-- Hover / Drag Overlay -->
              <div class="drop-overlay absolute inset-0 bg-stone-950/65 backdrop-blur-[2px] opacity-0 group-hover/img:opacity-100 transition-opacity duration-300 flex flex-col items-center justify-center text-white p-4 text-center pointer-events-none">
                <svg class="w-6 h-6 mb-1.5 text-white/90" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
                  <circle cx="12" cy="13" r="3" />
                </svg>
                <span class="text-[10px] font-semibold tracking-[0.14em] uppercase">Change Photo</span>
                <span class="text-[9px] text-stone-300 font-light mt-0.5">Click or drag &amp; drop image</span>
              </div>
            </div>

            <!-- Hidden File Input -->
            <input type="file" accept="image/*" class="slot-file-input hidden" id="file_frame_${item.id}">

            <!-- Photo Compression Sub-row -->
            <div class="flex items-center justify-between text-[10px] mt-2 px-0.5">
              <span class="slot-compression-meta text-stone-400 text-[10px] truncate max-w-[210px]">
                ${newUploadedImages[item.id] ? '✓ Optimized WebP staged' : 'Auto-optimized to fast WebP'}
              </span>
              <label for="file_frame_${item.id}" class="text-[9px] font-semibold uppercase tracking-wider text-gold hover:text-stone-900 cursor-pointer shrink-0">
                Browse Photo
              </label>
            </div>

            <!-- Inputs Section -->
            <div class="space-y-3.5 mt-4">
              <!-- Tag Input with Presets -->
              <div>
                <label class="lbl" for="tag_frame_${item.id}">Tag / Badge</label>
                <input class="inp !py-2 !text-xs slot-tag uppercase tracking-wider font-medium" id="tag_frame_${item.id}" value="${esc(item.tag || '')}" placeholder="e.g. ${isOptical ? 'POWER FRAME' : 'SUNWEAR'}">
                <div class="flex flex-wrap gap-1 mt-1.5">
                  ${presets.map(p => `
                    <button type="button" class="preset-tag-btn text-[8.5px] font-medium tracking-wider uppercase px-2 py-0.5 bg-stone-100 hover:bg-stone-200 text-stone-600 hover:text-stone-900 transition-colors rounded-xs border border-stone-200/60" data-val="${p}">
                      + ${p}
                    </button>
                  `).join('')}
                </div>
              </div>

              <!-- Frame Name -->
              <div>
                <label class="lbl" for="name_frame_${item.id}">Frame Model Name *</label>
                <input class="inp !py-2 !text-xs slot-name font-medium text-stone-950" id="name_frame_${item.id}" value="${esc(item.name || '')}" placeholder="e.g. The Alabaster Aviator">
              </div>

              <!-- Details & Specs -->
              <div>
                <div class="flex items-center justify-between mb-1">
                  <label class="lbl !mb-0" for="details_frame_${item.id}">Details &amp; Specs</label>
                  <span class="char-counter text-[9px] text-stone-400 font-mono">${charCount} / 120</span>
                </div>
                <textarea class="inp !py-2 !text-xs slot-details resize-none leading-relaxed text-stone-700" id="details_frame_${item.id}" rows="2" placeholder="e.g. Handcrafted double-bridge titanium frame with UV400 polarized lenses.">${esc(currentDetails)}</textarea>
              </div>
            </div>
          </div>

          <!-- Card Footer & Actions -->
          <div class="px-5 py-4 bg-stone-50/70 border-t border-stone-200/70">
            <div class="slot-msg text-[11px] min-h-[16px] mb-2 font-medium truncate"></div>
            <div class="flex items-center justify-between gap-2">
              <button type="button" class="btn btn-line !h-8 !px-3 !text-[9px] text-red-600 hover:text-white hover:bg-red-600 hover:border-red-600 border-stone-200 slot-delete-btn" title="Remove this frame from homepage">
                Delete
              </button>
              <button type="button" class="btn btn-dark !h-8 !px-4 !text-[10px] slot-save-btn">
                Save Changes
              </button>
            </div>
          </div>
        </div>
      `;
    }).join('');

    // Attach slot listeners
    items.forEach(item => {
      const card = showcaseContainer.querySelector(`[data-id="${item.id}"]`);
      if (!card) return;

      const fileInput = card.querySelector('.slot-file-input');
      const dropzone = card.querySelector('.image-dropzone');
      const previewImg = card.querySelector('.preview-img');
      const previewBadge = card.querySelector('.preview-badge');
      const tagInput = card.querySelector('.slot-tag');
      const nameInput = card.querySelector('.slot-name');
      const detailsInput = card.querySelector('.slot-details');
      const charCounter = card.querySelector('.char-counter');
      const metaEl = card.querySelector('.slot-compression-meta');
      const msgEl = card.querySelector('.slot-msg');
      const saveBtn = card.querySelector('.slot-save-btn');
      const deleteBtn = card.querySelector('.slot-delete-btn');
      const unsavedIndicator = card.querySelector('.unsaved-indicator');
      const syncedIndicator = card.querySelector('.synced-indicator');

      function markDirty() {
        unsavedIndicator?.classList.remove('hidden');
        syncedIndicator?.classList.add('hidden');
        saveBtn?.classList.remove('opacity-80');
        saveBtn?.classList.add('ring-1', 'ring-gold/50');
      }

      function markClean() {
        unsavedIndicator?.classList.add('hidden');
        syncedIndicator?.classList.remove('hidden');
        saveBtn?.classList.remove('ring-1', 'ring-gold/50');
      }

      // Live tag badge update
      tagInput.addEventListener('input', () => {
        const val = tagInput.value.trim().toUpperCase();
        previewBadge.textContent = val || (item.category === 'optical' ? 'POWER FRAME' : 'SUNWEAR');
        markDirty();
      });

      // Preset tag buttons
      card.querySelectorAll('.preset-tag-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          tagInput.value = btn.dataset.val;
          previewBadge.textContent = btn.dataset.val;
          markDirty();
        });
      });

      // Name & Details dirty triggers
      nameInput.addEventListener('input', markDirty);
      detailsInput.addEventListener('input', () => {
        const len = detailsInput.value.length;
        if (charCounter) {
          charCounter.textContent = `${len} / 120`;
          if (len > 120) charCounter.classList.add('text-amber-600', 'font-semibold');
          else charCounter.classList.remove('text-amber-600', 'font-semibold');
        }
        markDirty();
      });

      // Process uploaded/dropped photo file
      async function handlePhotoFile(file) {
        if (!file) return;
        msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-stone-500';
        msgEl.textContent = 'Compressing image…';
        try {
          const webpData = await compressImage(file, 900, 0.85);
          newUploadedImages[item.id] = webpData;
          previewImg.src = webpData;
          const origKb = (file.size / 1024).toFixed(0);
          const webpKb = (Math.round(webpData.length * 0.75) / 1024).toFixed(0);
          metaEl.textContent = `✓ ${origKb}KB → ${webpKb}KB WebP`;
          metaEl.classList.add('text-emerald-700', 'font-medium');
          msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-emerald-700';
          msgEl.textContent = 'Photo ready. Click "Save Changes" to publish.';
          markDirty();
        } catch (err) {
          msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-red-600';
          msgEl.textContent = err.message;
        }
      }

      // File input change
      fileInput.addEventListener('change', (e) => {
        handlePhotoFile(e.target.files?.[0]);
      });

      // Drag and drop onto image dropzone
      ['dragenter', 'dragover'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.add('ring-2', 'ring-gold', 'border-gold', 'scale-[1.01]');
        });
      });
      ['dragleave', 'drop'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.remove('ring-2', 'ring-gold', 'border-gold', 'scale-[1.01]');
        });
      });
      dropzone.addEventListener('drop', (e) => {
        const dt = e.dataTransfer;
        const file = dt?.files?.[0];
        if (file) handlePhotoFile(file);
      });
      dropzone.addEventListener('click', (e) => {
        if (e.target !== fileInput) fileInput.click();
      });

      // Save handler
      saveBtn.addEventListener('click', async () => {
        msgEl.textContent = '';
        const name = nameInput.value.trim();
        const tag = tagInput.value.trim();
        const details = detailsInput.value.trim();
        if (!name) {
          msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-red-600';
          msgEl.textContent = 'Frame name is required.';
          nameInput.focus();
          return;
        }

        saveBtn.disabled = true;
        saveBtn.innerHTML = `
          <svg class="animate-spin -ml-1 mr-1.5 h-3 w-3 text-white inline-block" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
          </svg>
          Saving…
        `;

        try {
          const currentImg = newUploadedImages[item.id] || item.image_url;
          const payload = {
            name,
            tag,
            details,
            category: item.category,
            image_url: currentImg
          };

          const updated = await api(`/api/showcase/${item.id}`, 'PUT', payload);
          // Update local state
          const idx = loadedShowcase.findIndex(s => s.id === item.id);
          if (idx !== -1) loadedShowcase[idx] = updated;
          Object.assign(item, updated);
          delete newUploadedImages[item.id];

          markClean();
          msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-emerald-700';
          msgEl.textContent = '✓ Saved & live on homepage.';
          saveBtn.textContent = '✓ Saved';
          toast(`"${name}" updated.`);
          setTimeout(() => {
            saveBtn.textContent = 'Save Changes';
          }, 2000);
        } catch (err) {
          msgEl.className = 'slot-msg text-[11px] min-h-[16px] mb-2 font-medium text-red-600';
          msgEl.textContent = err.message;
          saveBtn.textContent = 'Save Changes';
        } finally {
          saveBtn.disabled = false;
        }
      });

      // Delete handler
      deleteBtn.addEventListener('click', async () => {
        if (!confirm(`Delete frame "${item.name}" from the homepage showcase?`)) return;
        deleteBtn.disabled = true;
        try {
          await api(`/api/showcase/${item.id}`, 'DELETE');
          loadedShowcase = loadedShowcase.filter(s => s.id !== item.id);
          delete newUploadedImages[item.id];
          updateCounts();
          renderShowcaseCards();
          toast(`"${item.name}" removed from showcase.`);
        } catch (err) {
          alert('Failed to delete frame: ' + err.message);
          deleteBtn.disabled = false;
        }
      });
    });
  }

  // Showcase events
  $('#manageShowcaseBtn')?.addEventListener('click', openShowcaseModal);
  $('#showcaseModalClose')?.addEventListener('click', closeShowcaseModal);
  tabSunwearBtn?.addEventListener('click', () => setCategoryTab('sunwear'));
  tabOpticalBtn?.addEventListener('click', () => setCategoryTab('optical'));
  showcaseModal?.addEventListener('click', (e) => {
    if (e.target === showcaseModal) closeShowcaseModal();
  });

})();
