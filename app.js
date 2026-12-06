'use strict';

const $ = id => document.getElementById(id);
const metrics = { map50: 'mAP@50', map5095: 'mAP@50–95', precision: 'Precision', recall: 'Recall' };
const stages = ['Data', 'Compose', 'Review'];
const labels = { title: 'Chart title', notes: 'Research notes', metric: 'Metric', baseline: 'Baseline model',
  selected: 'Highlighted model', stage: 'Workflow step', inspector: 'Inspector visibility',
  position: 'Scroll position', dataset: 'Source data' };
const hex = bytes => Array.from(crypto.getRandomValues(new Uint8Array(bytes)),
  byte => byte.toString(16).padStart(2, '0')).join('');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const links = new URLSearchParams(location.hash.slice(1));
const board = links.get('board');
const key = links.get('key');
const linked = /^[a-f0-9]{24}$/.test(board ?? '') && /^[a-f0-9]{64}$/.test(key ?? '');
const endpoint = '/api/boards/' + board;
let journalKey;
let journal;
let timer;
let running = false;
let rerun = false;
let online = navigator.onLine !== false;
let apiError = '';
let storageError = false;
let renderedConflicts = '';
let renderedChart = '';
let shownPosition;
let restoringPosition = false;
let positionFrame;
let createAttempt;
let offlineReady = false;

function boardUrl(id, credential) {
  return location.origin + '/#' + new URLSearchParams({board: id, key: credential});
}

async function request(path, body) {
  const headers = {};
  if (linked) headers.Authorization = 'Bearer ' + key;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4500), cache: 'no-store'
  });
  const result = await response.json();
  if (response.ok || response.status === 409 && result.state) return { result, conflict: !response.ok };
  throw Object.assign(new Error(result.error ?? 'Server request failed.'), {status: response.status});
}

function persist() {
  try {
    localStorage.setItem(journalKey, JSON.stringify({...journal, updated: Date.now()}));
    storageError = false;
  } catch {
    storageError = true;
  }
}

function holdJournal(name) {
  return new Promise(resolve => {
    navigator.locks.request(name, {ifAvailable: true}, lock => {
      resolve(Boolean(lock));
      if (lock) return new Promise(() => {});
    }).catch(() => resolve(false));
  });
}

async function openJournal() {
  const prefix = 'rb:journal:' + board + ':' +
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))),
      byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 24) + ':';
  try {
    const previous = sessionStorage.getItem(prefix);
    const candidates = Object.keys(localStorage).filter(name => name.startsWith(prefix)).flatMap(name => {
      try { return [{name, value: JSON.parse(localStorage.getItem(name))}]; } catch { return []; }
    }).filter(candidate => candidate.value?.state && candidate.value.pending)
      .sort((a, b) => Number(b.name === previous) - Number(a.name === previous)
        || Number(Boolean(Object.keys(b.value.pending).length)) - Number(Boolean(Object.keys(a.value.pending).length))
        || b.value.updated - a.value.updated);
    for (const {name, value} of candidates) {
      if (navigator.locks ? await holdJournal(name) : name === previous) {
        journalKey = name;
        journal = value;
        break;
      }
    }
  } catch {
    storageError = true;
  }
  if (!journalKey) {
    journalKey = prefix + hex(16);
    if (navigator.locks) await holdJournal(journalKey);
    journal = {state: null, revision: -1, role: null, pending: {}, flight: null};
  }
  try { sessionStorage.setItem(prefix, journalKey); } catch { /* The journal remains recoverable by key. */ }
}

function values() {
  return Object.fromEntries(Object.entries(journal.state).map(([field, remote]) =>
    [field, journal.pending[field]?.value ?? remote.value]));
}

function renderStatus() {
  const pending = journal ? Object.values(journal.pending) : [];
  const conflicts = pending.filter(edit => edit.conflict).length;
  const problem = storageError || Boolean(apiError) || !online || conflicts > 0;
  $('status').dataset.kind = problem ? 'problem' : 'normal';
  $('status').textContent = storageError ? 'Local storage unavailable'
    : apiError ? 'Sync error'
    : !online ? offlineReady ? 'Offline · local draft' : 'Offline · keep tab open'
    : conflicts ? 'Conflict needs review'
    : journal?.state ? pending.length || journal.flight ? 'Syncing…' : 'Synced'
    : linked ? 'Connecting…' : '';
  $('status').title = apiError;
}

function patch(field, value, redraw = true) {
  if (journal?.role !== 'editor' || equal(value, values()[field])) return;
  const current = journal.pending[field];
  journal.pending[field] = {value, base: current?.base ?? journal.state[field].version,
    id: hex(16), conflict: current?.conflict ?? false};
  persist();
  if (redraw) render();
  else renderStatus();
  schedule();
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(sync, 220);
}

function takeSnapshot(result) {
  if (result.revision >= journal.revision) {
    journal.state = result.state;
    journal.revision = result.revision;
    journal.role = result.role;
  }
}

async function sync() {
  if (!linked || !journal) return;
  if (running) { rerun = true; return; }
  running = true;
  try {
    if (!journal.flight && !Object.values(journal.pending).some(edit => !edit.conflict)) {
      const {result} = await request(endpoint);
      takeSnapshot(result);
    }
    while (journal.role === 'editor') {
      if (!journal.flight) {
        const next = Object.entries(journal.pending).find(([, edit]) => !edit.conflict);
        if (!next) break;
        const [field, {base, value, id}] = next;
        journal.flight = {field, base, value, id};
        persist();
      }
      const sent = journal.flight;
      const {result, conflict} = await request(endpoint, sent);
      takeSnapshot(result);
      const pending = journal.pending[sent.field];
      if (pending) {
        if (conflict) {
          pending.conflict = !equal(pending.value, journal.state[sent.field].value);
          if (!pending.conflict) delete journal.pending[sent.field];
        } else if (pending.id === sent.id) {
          delete journal.pending[sent.field];
        } else {
          pending.base = result.applied;
        }
      }
      journal.flight = null;
      persist();
      render();
    }
    online = true;
    if (apiError && !$('notice').hidden && $('notice').textContent === apiError) notice('');
    apiError = '';
    persist();
    render();
  } catch (error) {
    online = Boolean(error.status);
    apiError = error.status ? error.message : '';
    if (!journal.state || apiError) {
      if (!journal.state) $('landingError').textContent = apiError || 'Connection unavailable. Reconnect to open this workspace.';
      else notice(apiError);
    }
    renderStatus();
  } finally {
    running = false;
    if (rerun) { rerun = false; schedule(); }
  }
}

function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function modelOptions(id, rows, value) {
  const select = $(id);
  const names = rows.map(row => row.model);
  if (!names.includes(value)) names.unshift(value);
  if (!equal(Array.from(select.options, option => option.value), names)) {
    select.replaceChildren(...names.map(name =>
      new Option(rows.some(row => row.model === name) ? name : 'Unavailable · ' + name, name)));
  }
  select.value = value;
}

const pct = number => new Intl.NumberFormat(undefined, {style: 'percent', maximumFractionDigits: 2}).format(number);
const difference = number => Math.abs(number) < 1e-10 ? '0 pp'
  : new Intl.NumberFormat(undefined, {signDisplay: 'always', maximumFractionDigits: 2}).format(number * 100) + ' pp';

function drawChart(state) {
  const canvas = $('chart');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 1 || height < 1) return;
  const dpr = devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const left = 46, top = 15, bottom = height - 30, right = width - 10;
  const rows = state.dataset;
  const max = Math.max(0.2, Math.ceil(Math.max(...rows.map(row => row[state.metric])) * 5) / 5);
  ctx.font = '11px system-ui';
  ctx.textBaseline = 'middle';
  for (let step = 0; step <= 4; step++) {
    const y = bottom - step * (bottom - top) / 4;
    ctx.fillStyle = '#a4b5c9';
    ctx.textAlign = 'right';
    ctx.fillText(pct(max * step / 4), left - 8, y);
    ctx.strokeStyle = '#2a394b';
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
  }
  const slot = (right - left) / rows.length;
  const bar = Math.min(76, slot * .62);
  rows.forEach((row, index) => {
    const x = left + slot * (index + .5);
    const size = row[state.metric] / max * (bottom - top);
    ctx.fillStyle = row.model === state.selected ? '#5cdad1' : '#7697cc';
    ctx.fillRect(x - bar / 2, bottom - size, bar, size);
    if (slot > 22) {
      ctx.fillStyle = '#a4b5c9';
      ctx.textAlign = 'center';
      ctx.fillText(row.model, x, bottom + 15, slot - 4);
    }
  });
}

function renderChart(state) {
  const baseline = state.dataset.find(row => row.model === state.baseline);
  const selected = state.dataset.find(row => row.model === state.selected);
  $('delta').textContent = baseline && selected
    ? difference(selected[state.metric] - baseline[state.metric]) : 'Select two available models';
  const signature = JSON.stringify([state.dataset, state.metric, state.baseline, state.selected]);
  if (signature === renderedChart) return;
  renderedChart = signature;
  $('results').replaceChildren(...state.dataset.map(row => {
    const tr = document.createElement('tr');
    tr.dataset.selected = row.model === state.selected;
    const value = row[state.metric];
    for (const text of [row.model, pct(value), baseline ? difference(value - baseline[state.metric]) : '—']) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    return tr;
  }));
  drawChart(state);
}

function describe(value) {
  if (Array.isArray(value)) {
    return value.map(row => row.model + ' (' + Object.keys(metrics).map(metric => pct(row[metric])).join(', ') + ')').join(' · ');
  }
  return typeof value === 'boolean' ? value ? 'Visible' : 'Hidden' : value === '' ? '(empty)' : String(metrics[value] ?? value);
}

function resolveConflict(field, keepLocal) {
  const edit = journal.pending[field];
  if (!edit?.conflict) return;
  if (keepLocal) {
    journal.pending[field] = {...edit, base: journal.state[field].version, id: hex(16), conflict: false};
  } else {
    delete journal.pending[field];
  }
  persist();
  render();
  schedule();
}

function renderConflicts() {
  const conflicts = Object.entries(journal.pending).filter(([, edit]) => edit.conflict);
  const signature = JSON.stringify(conflicts.map(([field, edit]) => [field, edit, journal.state[field]]));
  if (signature === renderedConflicts) return;
  renderedConflicts = signature;
  const box = $('conflicts');
  box.hidden = !conflicts.length;
  box.replaceChildren();
  if (!conflicts.length) return;
  const heading = document.createElement('h2');
  heading.textContent = 'Resolve conflicting edits';
  box.append(heading);
  for (const [field, edit] of conflicts) {
    const item = document.createElement('div');
    item.className = 'conflict-item';
    const title = document.createElement('strong');
    title.textContent = labels[field];
    const detail = document.createElement('div');
    detail.textContent = 'This device: ' + describe(edit.value) + ' | Synced: ' + describe(journal.state[field].value);
    item.append(title, detail);
    for (const [label, keep] of [['Keep this device', true], ['Use synced version', false]]) {
      const button = document.createElement('button');
      button.textContent = label;
      button.setAttribute('aria-label', label + ' for ' + labels[field]);
      button.onclick = () => resolveConflict(field, keep);
      item.append(button);
    }
    box.append(item);
  }
}

function restorePosition(position) {
  if (shownPosition === position) return;
  shownPosition = position;
  restoringPosition = true;
  cancelAnimationFrame(positionFrame);
  positionFrame = requestAnimationFrame(() => {
    const surface = $('surface');
    surface.scrollTop = Math.round((surface.scrollHeight - surface.clientHeight) * position / 1000);
    positionFrame = requestAnimationFrame(() => { restoringPosition = false; });
  });
}

function render() {
  renderStatus();
  if (!journal?.state) return;
  const state = values();
  const editor = journal.role === 'editor';
  const index = stages.indexOf(state.stage);
  $('landing').hidden = true;
  $('workspace').hidden = false;
  $('share').hidden = !editor;
  $('role').textContent = editor ? 'Editor access' : 'Read-only access';
  $('revision').textContent = 'Synced revision ' + journal.revision;
  $('step').textContent = 'Step ' + (index + 1) + ' of 3';
  $('pageTitle').textContent = ['Experiment data', 'Compose comparison', 'Review comparison'][index];
  $('chartHeading').textContent = state.title.trim() || 'Untitled comparison';
  $('metricPill').textContent = $('metricColumn').textContent = metrics[state.metric];
  $('inspector').hidden = !state.inspector;
  $('editorLayout').classList.toggle('expanded', !state.inspector);
  $('toggleInspector').textContent = state.inspector ? 'Hide inspector' : 'Show inspector';
  $('toggleInspector').setAttribute('aria-expanded', state.inspector);
  $('toggleInspector').disabled = !editor;
  for (const button of document.querySelectorAll('[data-stage]')) {
    if (button.dataset.stage === state.stage) button.setAttribute('aria-current', 'step');
    else button.removeAttribute('aria-current');
    button.disabled = !editor;
  }
  for (const panel of document.querySelectorAll('[data-panel]')) panel.hidden = panel.dataset.panel !== state.stage;
  for (const id of ['title', 'metric', 'notes', 'baseline', 'selected', 'import']) $(id).disabled = !editor;
  for (const id of ['title', 'metric', 'notes']) if ($(id).value !== state[id]) $(id).value = state[id];
  modelOptions('baseline', state.dataset, state.baseline);
  modelOptions('selected', state.dataset, state.selected);
  $('next').hidden = index === 2 || !editor;
  renderChart(state);
  renderConflicts();
  restorePosition(state.position);
}

function goTo(stage) {
  patch('stage', stage);
  patch('position', 0, false);
  shownPosition = undefined;
  restorePosition(0);
}

$('surface').addEventListener('scroll', () => {
  if (restoringPosition || journal?.role !== 'editor') return;
  const surface = $('surface');
  const extent = surface.scrollHeight - surface.clientHeight;
  if (extent < 1) return;
  shownPosition = Math.max(0, Math.min(1000, Math.round(surface.scrollTop * 1000 / extent)));
  patch('position', shownPosition, false);
}, {passive: true});

for (const button of document.querySelectorAll('[data-stage]')) button.onclick = () => goTo(button.dataset.stage);
$('next').onclick = () => goTo(stages[stages.indexOf(values().stage) + 1]);
$('toggleInspector').onclick = () => patch('inspector', !values().inspector);
for (const field of ['title', 'notes', 'metric', 'baseline', 'selected']) {
  $(field).addEventListener(['title', 'notes'].includes(field) ? 'input' : 'change', () => patch(field, $(field).value.toWellFormed()));
}

function download(name, data) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('template').onclick = () => download('experiment-data.json', values().dataset);
$('export').onclick = () => download('resumeboard-draft.json', {...values(), formatVersion: 1});

function validRows(rows) {
  const columns = Object.keys(metrics);
  return Array.isArray(rows) && rows.length >= 1 && rows.length <= 100
    && rows.every(row => row && Object.keys(row).length === 5 && typeof row.model === 'string'
      && row.model.trim() && Array.from(row.model).length <= 80 && Array.from(row.model).every(
        char => char.codePointAt(0) < 0xD800 || char.codePointAt(0) > 0xDFFF)
      && columns.every(column => Number.isFinite(row[column]) && row[column] >= 0 && row[column] <= 1))
    && new Set(rows.map(row => row.model)).size === rows.length;
}

$('import').onchange = async () => {
  const file = $('import').files[0];
  if (!file) return;
  try {
    if (file.size > 256_000) throw new Error('Choose a JSON file below 256 KB.');
    const rows = JSON.parse(await file.text());
    if (!validRows(rows)) throw new Error('Use the JSON template. Include 1–100 unique model names and all four metrics as decimals from 0 to 1.');
    const state = values();
    patch('dataset', rows);
    if (!rows.some(row => row.model === state.baseline)) patch('baseline', rows[0].model);
    if (!rows.some(row => row.model === state.selected)) patch('selected', rows.at(-1).model);
    notice('Imported ' + rows.length + ' models.');
  } catch (error) {
    notice(error instanceof SyntaxError ? 'The file contains invalid JSON.' : error.message);
  } finally {
    $('import').value = '';
  }
};

$('share').onclick = () => {
  $('editUrl').value = boardUrl(board, key);
  let viewKey;
  try { viewKey = localStorage.getItem('rb:view:' + board); } catch { /* Editor link still works. */ }
  $('viewRow').hidden = !viewKey;
  if (viewKey) $('viewUrl').value = boardUrl(board, viewKey);
  $('copyMessage').textContent = '';
  $('links').showModal();
};
for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    const input = $(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(input.value);
      $('copyMessage').textContent = 'Link copied.';
    } catch {
      input.focus();
      input.select();
      $('copyMessage').textContent = 'Link selected. Copy it using your device’s copy command.';
    }
  };
}

$('create').onclick = async () => {
  $('create').disabled = true;
  $('landingError').textContent = '';
  try {
    try { createAttempt ??= JSON.parse(sessionStorage.getItem('rb:create')); } catch { /* Retry in memory. */ }
    createAttempt ??= {edit: hex(32), view: hex(32)};
    try { sessionStorage.setItem('rb:create', JSON.stringify(createAttempt)); } catch { /* Retry in memory. */ }
    const {result} = await request('/api/boards', createAttempt);
    try {
      localStorage.setItem('rb:view:' + result.id, createAttempt.view);
      sessionStorage.removeItem('rb:create');
    } catch { /* The editor link can still be opened. */ }
    location.href = boardUrl(result.id, createAttempt.edit);
  } catch (error) {
    $('landingError').textContent = error.status ? error.message : 'Cannot reach the server. Reconnect and try again.';
    $('create').disabled = false;
  }
};

window.addEventListener('hashchange', () => location.reload());
window.addEventListener('online', sync);
window.addEventListener('offline', () => { online = false; renderStatus(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
new ResizeObserver(() => { if (journal?.state) drawChart(values()); }).observe($('chart'));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => { offlineReady = true; renderStatus(); }).catch(() => {});
}

async function start() {
  if (!linked) return;
  $('create').hidden = true;
  try {
    await openJournal();
    render();
    await sync();
    setInterval(sync, 2200);
  } catch {
    $('landingError').textContent = 'Open this workspace over HTTPS or localhost to enable device sync.';
  }
}
start();
