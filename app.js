const ZONE = 'Asia/Kolkata'; // Same as TIMEZONE in Code.gs
const isExtension = location.protocol === 'chrome-extension:';
const $ = id => document.getElementById(id);

// Everything is kept on this device: settings, taps waiting to be sent, and the last known state.
const load = (key, fallback) => JSON.parse(localStorage.getItem('tiffin.' + key)) ?? fallback;
const save = (key, value) => localStorage.setItem('tiffin.' + key, JSON.stringify(value));

const format = (date, options) => new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, ...options }).format(date);
const dayOf = date => format(date, { day: 'numeric', month: 'short', year: 'numeric' });
const monthOf = date => format(date, { month: 'short', year: 'numeric' });
const timeOf = date => format(date, { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();

let sending = false;
let problem = '';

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
    save('today', null);
    save('total', null);
  }
  save('settings', settings);
  return true;
}

// ---------- Answers ----------
function answer(letter) {
  const now = new Date();
  save('queue', [...load('queue', []), letter + now.getTime()]);
  setToday(letter, 'Answered ' + timeOf(now), now);
  problem = '';
  render();
  send();
}

function setToday(letter, note, now) {
  save('today', { day: dayOf(now), letter, note });
  if (isExtension) chrome.storage.local.set({ answeredDay: letter ? dayOf(now) : '' });
}

async function send() {
  const settings = load('settings', null);
  if (!settings || sending) return;
  sending = true;
  render();
  const sent = load('queue', []);
  let ok = false;
  try {
    const response = await fetch(settings.api, {
      method: 'POST',
      body: new URLSearchParams({ name: settings.name, key: settings.key, taps: sent.join(',') }),
      signal: AbortSignal.timeout(40000),
    });
    const result = await response.json();
    if (!result.ok) throw new Error(result.message);
    ok = true;
    problem = result.message.startsWith('One tap was skipped') ? result.message : '';
    // Remove only what was sent, so a tap made in the meantime stays.
    save('queue', load('queue', []).filter(tap => !sent.includes(tap)));
    const now = new Date();
    save('total', { month: monthOf(now), count: result.count, amount: result.amount });
    if (!load('queue', []).length) setToday(result.today, result.note, now);
  } catch (error) {
    problem = /^NOT SAVED/.test(error.message) ? error.message
      : navigator.onLine ? 'Could not reach the sheet.' : 'You are offline.';
  }
  sending = false;
  render();
  // Someone tapped while the last request was on its way.
  if (ok && load('queue', []).length) send();
}

// ---------- Screen ----------
function render() {
  const settings = load('settings', null);
  $('widget').hidden = !settings;
  $('setup').hidden = !!settings;
  if (!settings) return;

  const now = new Date();
  $('date').textContent = format(now, { day: 'numeric', month: 'short' });
  $('day').textContent = format(now, { weekday: 'long' });
  $('who').textContent = settings.name;

  const saved = load('today', null);
  const today = saved && saved.day === dayOf(now) ? saved : { letter: '', note: '' };
  $('yes').setAttribute('aria-pressed', today.letter === 'y');
  $('no').setAttribute('aria-pressed', today.letter === 'n');

  const waiting = load('queue', []).length;
  const word = today.letter === 'y' ? 'YES' : 'NO';
  const time = today.note.replace('Answered ', '');
  let status = today.letter ? word + ' saved, ' + time : 'Not answered yet';
  if (waiting) {
    status = (today.letter ? word + ', ' + time + '. ' : '') +
      (sending ? 'Sending…' : (problem || 'Not sent yet.') + ' Kept on this device.');
  } else if (problem) {
    status += '. ' + problem;
  }
  $('status').textContent = status;

  const total = load('total', null);
  $('total').textContent = total && total.month === monthOf(now)
    ? 'This month: ' + total.count + (total.count === 1 ? ' tiffin' : ' tiffins') + ', ₹' + total.amount.toLocaleString('en-IN')
    : '';
}

// ---------- Start ----------
$('yes').onclick = () => answer('y');
$('no').onclick = () => answer('n');
$('change').onclick = () => {
  $('widget').hidden = true;
  $('setup').hidden = false;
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
window.addEventListener('online', send);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); send(); } });
setInterval(render, 60000); // Moves on to the next day at midnight

if (isExtension) {
  document.body.classList.add('popup');
  $('reminder-row').hidden = false;
  chrome.storage.local.get('reminder').then(({ reminder }) => { $('reminder').value = reminder || ''; });
  $('reminder').onchange = () => chrome.storage.local.set({ reminder: $('reminder').value });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
}
render();
send();
