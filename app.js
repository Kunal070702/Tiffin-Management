const ZONE = 'Asia/Kolkata'; // Same as TIMEZONE in Code.gs
const SHOW_MISSED = 6;
const isExtension = location.protocol === 'chrome-extension:';
const canPush = !isExtension && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const $ = id => document.getElementById(id);

// Everything is kept on this device: settings, taps waiting to be sent, and the last known state.
const load = (key, fallback) => JSON.parse(localStorage.getItem('tiffin.' + key)) ?? fallback;
const save = (key, value) => localStorage.setItem('tiffin.' + key, JSON.stringify(value));

const format = (date, options) => new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, ...options }).format(date);
const dayOf = date => format(date, { day: 'numeric', month: 'short', year: 'numeric' });
const shortDay = date => format(date, { day: 'numeric', month: 'short' });
const monthOf = date => format(date, { month: 'short', year: 'numeric' });
const timeOf = date => format(date, { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
const rupees = amount => (amount < 0 ? '-₹' : '₹') + Math.abs(amount).toLocaleString('en-IN');
// Days are written like 2026-12-24, the same as in the date picker and the script.
const keyOf = date => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(date);
const dateOf = key => new Date(key + 'T12:00:00Z');
const dayOfTap = tap => tap.split('@')[1] || keyOf(new Date(Number(tap.slice(1))));

let view = 'widget'; // 'widget', 'mine' or 'setup'
let sending = false;
let problem = '';
let picked = ''; // The day chosen by the user, or empty for today
let shown = '';  // The day on the screen now
let mineMonth = ''; // The month on the My tiffins page, or empty for the newest
let mineProblem = '';

// ---------- Setup ----------
function readLink(text) {
  const params = new URLSearchParams(text.slice(text.indexOf('#') + 1));
  const settings = { name: params.get('name'), key: params.get('key'), api: params.get('api') };
  const valid = settings.name && settings.key &&
    /^https:\/\/script\.google\.com\/[^?#]+\/exec$/.test(settings.api || '');
  return valid ? settings : null;
}

function useLink(text) {
  const settings = readLink(text);
  if (!settings) return false;
  const old = load('settings', null);
  if (old && old.name !== settings.name) {
    // Another person's waiting taps must never be sent under the new name.
    const waiting = load('queue', []).length;
    if (waiting && !confirm(waiting + ' unsent answer(s) from ' + old.name + ' will be removed. Continue?')) return true;
    save('queue', []);
    save('days', {});
    save('total', null);
    save('reports', {});
  }
  save('settings', settings);
  picked = '';
  mineMonth = '';
  view = 'widget';
  return true;
}

// ---------- Talking to the sheet ----------
async function post(params) {
  const settings = load('settings', null);
  const response = await fetch(settings.api, {
    method: 'POST',
    body: new URLSearchParams({ name: settings.name, key: settings.key, ...params }),
    signal: AbortSignal.timeout(40000),
  });
  const result = await response.json();
  if (!result.ok) throw new Error(result.message);
  return result;
}

function explain(error) {
  if (/^NOT SAVED/.test(error.message)) return error.message + '.';
  return navigator.onLine ? 'Could not reach the sheet.' : 'You are offline.';
}

async function send() {
  if (!load('settings', null) || sending) return;
  sending = true;
  render();
  const sent = load('queue', []);
  let ok = false;
  try {
    const result = await post({ taps: sent.join(',') });
    ok = true;
    problem = result.message.startsWith('One tap was skipped') ? result.message : '';
    // Remove only what was sent, so a tap made in the meantime stays.
    save('queue', load('queue', []).filter(tap => !sent.includes(tap)));
    const now = new Date();
    save('total', { month: monthOf(now), count: result.count, amount: result.amount });
    if (!load('queue', []).length) setDays(result.days || load('days', {}));
    if (result.pushKey) save('pushKey', result.pushKey);
  } catch (error) {
    problem = explain(error);
  }
  sending = false;
  render();
  // Someone tapped while the last request was on its way.
  if (ok && load('queue', []).length) return send();
  if (ok) keepReminders();
}

// ---------- Answers ----------
function answer(letter) {
  const now = new Date();
  const today = keyOf(now);
  const late = shown !== today;
  save('queue', [...load('queue', []), letter + now.getTime() + (late ? '@' + shown : '')]);
  setDays({ ...load('days', {}), [shown]: [letter, 'Answered ' + (late ? shortDay(now) + ', ' : '') + timeOf(now)] });
  if (late) picked = shown;
  problem = '';
  render();
  send();
}

function setDays(days) {
  save('days', days);
  const now = new Date();
  if (isExtension) chrome.storage.local.set({ answeredDay: days[keyOf(now)] ? dayOf(now) : '' });
}

// The first day that can still be answered: the 1st of last month.
function firstOpenDay(today) {
  const [year, month] = today.split('-').map(Number);
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 10);
}

// Blank days before today, starting from the first day this person ever answered.
function missedDays(days, today) {
  const start = Object.keys(days).sort()[0];
  const missed = [];
  if (!start) return missed;
  const first = firstOpenDay(today);
  for (const date = dateOf(start < first ? first : start); keyOf(date) < today; date.setUTCDate(date.getUTCDate() + 1)) {
    if (!days[keyOf(date)]) missed.push(keyOf(date));
  }
  return missed;
}

function show(key) {
  const today = keyOf(new Date());
  picked = key && key < today && key >= firstOpenDay(today) ? key : '';
  render();
}

// ---------- My tiffins ----------
async function loadReport() {
  const month = mineMonth;
  mineProblem = 'Loading…';
  render();
  try {
    const report = await post({ action: 'report', month });
    // A script from before this page answers without months.
    if (!report.months) throw new Error('NOT SAVED: the Google script needs the new version');
    const reports = load('reports', {});
    reports[report.month] = { ...report, loaded: Date.now() };
    save('reports', reports);
    if (month === mineMonth) {
      mineMonth = report.month;
      mineProblem = '';
    }
  } catch (error) {
    if (month === mineMonth) mineProblem = explain(error).replace('NOT SAVED: ', '');
  }
  render();
}

function openMine() {
  history.pushState({ mine: true }, ''); // So the phone's Back button returns to the question
  view = 'mine';
  mineMonth = '';
  loadReport();
  scrollTo(0, 0);
}

function renderMine() {
  const reports = load('reports', {});
  const newest = Object.keys(reports).sort().pop();
  const report = reports[mineMonth || newest];
  $('mine-who').textContent = load('settings', {}).name;

  const months = (reports[newest] || {}).months || [];
  $('mine-month').replaceChildren(...months.map(([key, name]) => new Option(name, key)));
  $('mine-month').value = mineMonth || newest || '';
  $('mine-month').disabled = !months.length;

  $('mine-count').textContent = report ? report.count : '–';
  $('mine-bill').textContent = report ? rupees(report.bill) : '–';
  $('mine-balance').textContent = report ? rupees(report.balance) : '–';
  $('mine-balance').classList.toggle('due', !!report && report.balance > 0);
  $('mine-more').textContent = report
    ? 'No: ' + report.no + '  ·  Not answered: ' + report.blank + '  ·  Paid: ' + rupees(report.paid) : '';

  let status = mineProblem;
  if (report && mineProblem && mineProblem !== 'Loading…') {
    const loaded = new Date(report.loaded);
    status += ' Showing data from ' + shortDay(loaded) + ', ' + timeOf(loaded) + '.';
  } else if (report && !mineProblem && !report.days.length) {
    status = 'No answers in this month.';
  }
  $('mine-status').textContent = status;
  $('mine-status').hidden = !status;

  const open = firstOpenDay(keyOf(new Date()));
  $('mine-days').replaceChildren(...(report ? report.days : []).map(([key, letter, price, time]) => {
    const row = document.createElement(key >= open ? 'button' : 'div');
    const cell = (text, name) => {
      const span = document.createElement('span');
      span.textContent = text;
      span.className = name;
      row.append(span);
      return span;
    };
    cell(format(dateOf(key), { day: 'numeric' }) + ' ' + format(dateOf(key), { weekday: 'short' }), 'd');
    cell(letter === 'y' ? '✓' : letter === 'n' ? '✗' : '–', 'mark ' + letter)
      .setAttribute('aria-label', letter === 'y' ? 'Yes' : letter === 'n' ? 'No' : 'Blank');
    cell(letter === 'y' ? rupees(price) : '', 'p');
    cell(letter ? time : 'Not answered', 't');
    if (key >= open) row.onclick = () => { show(key); history.back(); };
    const item = document.createElement('li');
    item.append(row);
    return item;
  }));
}

// ---------- Reminders (phone) ----------
async function subscribe() {
  const worker = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: load('pushKey', '') };
  try {
    return await worker.pushManager.subscribe(options);
  } catch (error) {
    // Made with an older key: replace it
    const old = await worker.pushManager.getSubscription();
    if (!old) throw error;
    await old.unsubscribe();
    return worker.pushManager.subscribe(options);
  }
}

async function turnOnReminders() {
  const say = text => { $('remind-status').textContent = text; };
  if (!load('pushKey', '')) return say('Not ready yet. Check your internet and try again.');
  if (await Notification.requestPermission() !== 'granted') {
    return say('Notifications are blocked. Allow them for this page in Chrome’s site settings.');
  }
  $('remind').disabled = true;
  say('Turning on…');
  try {
    const { endpoint } = await subscribe();
    await post({ action: 'subscribe', endpoint, test: 1 });
    save('reminders', load('settings', {}).name + ' ' + endpoint);
    say('Reminders are on. A test notification is on its way.');
  } catch (error) {
    say(/^NOT SAVED/.test(error.message) ? error.message.replace('NOT SAVED: ', 'Not turned on: ') + '.'
      : 'Could not turn on reminders. Try again later.');
  }
  $('remind').disabled = false;
  render();
}

// The browser can replace its notification address, and the phone can change hands. Keep the script up to date.
async function keepReminders() {
  if (!canPush || !load('reminders', '') || Notification.permission !== 'granted') return;
  try {
    const { endpoint } = await subscribe();
    const current = load('settings', {}).name + ' ' + endpoint;
    if (current === load('reminders', '')) return;
    await post({ action: 'subscribe', endpoint });
    save('reminders', current);
  } catch (error) {
    console.warn('Reminders:', error); // Tried again the next time the widget opens
  }
}

async function turnOffReminders() {
  save('reminders', '');
  $('remind-status').textContent = 'Reminders are off.';
  render();
  const worker = await navigator.serviceWorker.ready;
  const subscription = await worker.pushManager.getSubscription();
  if (!subscription) return;
  await subscription.unsubscribe(); // From here on nothing can reach this phone, even if the next line fails
  await post({ action: 'unsubscribe', endpoint: subscription.endpoint }).catch(() => {});
}

// ---------- Screen ----------
function render() {
  const settings = load('settings', null);
  const now = settings ? view : 'setup';
  for (const id of ['widget', 'mine', 'setup']) $(id).hidden = id !== now;
  if (now === 'widget') renderWidget(settings);
  if (now === 'mine') renderMine();
}

function renderWidget(settings) {
  const now = new Date();
  const today = keyOf(now);
  const days = load('days', {});
  shown = picked || today;
  const date = dateOf(shown);
  $('question').textContent = picked
    ? 'Did you have tiffin on ' + format(date, { weekday: 'short' }) + ', ' + shortDay(date) + '?'
    : 'Do you want tiffin today?';
  $('date').textContent = shortDay(date);
  $('day').textContent = format(date, { weekday: 'long' });
  $('picker').min = firstOpenDay(today);
  $('picker').max = today;
  $('picker').value = shown;
  $('back').hidden = !picked;
  $('who').textContent = settings.name;

  const [letter, note] = days[shown] || ['', ''];
  $('yes').setAttribute('aria-pressed', letter === 'y');
  $('no').setAttribute('aria-pressed', letter === 'n');

  const queue = load('queue', []);
  const word = letter === 'y' ? 'YES' : 'NO';
  const time = note ? ', ' + note.replace('Answered ', '') : '';
  let status = letter ? word + ' saved' + time : 'Not answered yet';
  if (queue.some(tap => dayOfTap(tap) === shown)) {
    status = word + time + '. ' + (sending ? 'Sending…' : (problem || 'Not sent yet.') + ' Kept on this device.');
  } else if (queue.length) {
    status += '. ' + (sending ? 'Sending another day…' : (problem || 'Another day is not sent yet.') + ' Kept on this device.');
  } else if (problem) {
    status += '. ' + problem;
  }
  $('status').textContent = status;

  const missed = missedDays(days, today);
  $('missed').hidden = !missed.length;
  $('missed-days').replaceChildren(...missed.slice(-SHOW_MISSED).map(key => {
    const button = document.createElement('button');
    button.textContent = shortDay(dateOf(key));
    button.onclick = () => show(key);
    return button;
  }));
  if (missed.length > SHOW_MISSED) $('missed-days').append('and ' + (missed.length - SHOW_MISSED) + ' earlier');

  const total = load('total', null);
  $('total').textContent = total && total.month === monthOf(now)
    ? 'This month: ' + total.count + (total.count === 1 ? ' tiffin' : ' tiffins') + ', ' + rupees(total.amount)
    : '';

  const on = canPush && !!load('reminders', '') && Notification.permission === 'granted';
  $('remind').hidden = !canPush || on;
  $('remind-off').hidden = !on;
}

// ---------- Start ----------
$('yes').onclick = () => answer('y');
$('no').onclick = () => answer('n');
$('date').onclick = () => $('picker').showPicker();
$('picker').onchange = () => show($('picker').value);
$('back').onclick = () => show('');
$('open-mine').onclick = openMine;
$('close-mine').onclick = () => history.back();
$('mine-month').onchange = () => { mineMonth = $('mine-month').value; loadReport(); };
$('remind').onclick = turnOnReminders;
$('remind-off').onclick = turnOffReminders;
$('change').onclick = () => {
  view = 'setup';
  render();
  $('link').focus();
};
$('setup').onsubmit = event => {
  event.preventDefault();
  const good = useLink($('link').value.trim());
  $('setup-error').textContent = good ? '' : 'This is not a complete private link.';
  if (!good) return;
  $('link').value = '';
  render();
  send();
};

function openLinkFromAddress() {
  if (location.hash.length < 2) return;
  if (!useLink(location.hash)) $('setup-error').textContent = 'This private link is not complete.';
  history.replaceState(null, '', location.pathname); // Take the key out of the address bar
}
openLinkFromAddress();
window.addEventListener('hashchange', () => { openLinkFromAddress(); render(); send(); });
window.addEventListener('popstate', event => {
  view = event.state && event.state.mine ? 'mine' : 'widget';
  render();
});
window.addEventListener('online', () => { send(); if (view === 'mine') loadReport(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  picked = ''; // Always start at today, so nobody answers for the wrong day
  render();
  send();
  if (view === 'mine') loadReport();
});
setInterval(() => { if (view === 'widget') render(); }, 60000); // Moves on to the next day at midnight

if (isExtension) {
  document.body.classList.add('popup');
  $('reminder-row').hidden = false;
  chrome.storage.local.get('reminder').then(({ reminder }) => { $('reminder').value = reminder || ''; });
  $('reminder').onchange = () => chrome.storage.local.set({ reminder: $('reminder').value });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
}
if (history.state && history.state.mine) { // Reloaded on the My tiffins page
  view = 'mine';
  loadReport();
}
render();
send();
