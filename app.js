const ZONE = 'Asia/Kolkata'; // Same as TIMEZONE in Code.gs
const EVENING = 17; // From this hour the question is "Did you have tiffin today?", the same as in sw.js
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
const hourOf = date => Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', hourCycle: 'h23' }).format(date));
const rupees = amount => (amount < 0 ? '-₹' : '₹') + Math.abs(amount).toLocaleString('en-IN');
const tiffins = count => count + (count === 1 ? ' tiffin' : ' tiffins');
// Days are written like 2026-12-24, the same as in the date picker and the script.
const keyOf = date => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(date);
const dateOf = key => new Date(key + 'T12:00:00Z');
const dayOfTap = tap => tap.split('@')[1] || keyOf(new Date(Number(tap.includes('_') ? tap.split('_')[1] : tap.slice(1))));
const WORDS = { y: 'Yes', n: 'No', o: 'No tiffin' };
const UPI_RE = /^[\w.-]+@[\w.-]+$/;
const PAY_APPS = [
  ['Google Pay', 'com.google.android.apps.nbu.paisa.user', 'gpay', 'gpay'],
  ['PhonePe', 'com.phonepe.app', 'phonepe', 'phonepe'],
  ['Paytm', 'net.one97.paytm', 'paytmmp', 'paytmmp'],
  ['BHIM', 'in.org.npci.upiapp', 'upi', 'bhim'],
];

const VIEWS = ['today', 'mine', 'settings', 'setup'];
let view = 'today';
let sending = false;
let problem = '';
let retryDelay = 15000;
let retryTimer = 0;
let picked = ''; // The day chosen by the user, or empty for today
let shown = '';  // The day on the screen now
let mineMonth = ''; // The month on the My tiffins page, or empty for the newest
let mineProblem = '';

function applyTheme() {
  const mode = load('theme', '');
  const root = document.documentElement;
  if (mode === 'light' || mode === 'dark') root.dataset.theme = mode;
  else delete root.dataset.theme;
  const dark = mode === 'dark' || (!mode && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach(m => {
    m.content = dark ? '#000000' : '#1c2430';
  });
}
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function make(tag, name, ...children) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  element.append(...children);
  return element;
}

// ---------- Moving between screens ----------
// Today is always the first entry, so the phone's Back button leads there.
function go(next) {
  if (next === view) return;
  if (next !== 'today') closeCallMenu();
  if (next !== 'mine') {
    closePayMenu();
    closePaymentForm();
  }
  const state = history.state || {};
  if (next === 'today') {
    view = next;
    if (state.depth) history.go(-state.depth);
  } else if ((view === 'mine' || next === 'mine') && state.depth) {
    view = next;
    history.replaceState({ view, depth: state.depth }, '');
  } else {
    view = next;
    history.pushState({ view, depth: (state.depth || 0) + 1 }, '');
  }
  render();
  scrollTo(0, 0);
}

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
    save('lunch', {});
    save('friends', {});
    save('first', '');
    save('total', null);
    save('reports', {});
    save('upiId', '');
    save('phone', '');
    save('notice', '');
  }
  save('settings', settings);
  picked = '';
  mineMonth = '';
  problem = '';
  go('today');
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
  const text = await response.text();
  let result;
  try {
    result = JSON.parse(text);
  } catch (e) {
    throw new Error('HTML_RESPONSE');
  }
  if (!result.ok) throw new Error(result.message);
  return result;
}

function explain(error) {
  console.warn('Tiffin:', error);
  if (!navigator.onLine) return 'You are offline.';
  if (error.message === 'HTML_RESPONSE') return 'The sheet script did not respond properly. Check Web app access is Anyone.';
  if (!/^NOT SAVED/.test(error.message)) return 'Could not reach the sheet.';
  if (/lock/i.test(error.message)) return 'The sheet is busy.';
  if (/wrong key/.test(error.message)) return 'Your private link no longer works. Paste the new link in Settings.';
  if (/unknown name|no column/.test(error.message)) return 'Your name is not in the sheet.';
  if (/new version/.test(error.message)) return 'The Google script needs the new version.';
  if (/cannot get reminders/.test(error.message)) return 'This browser cannot get reminders.';
  if (/permission|UrlFetchApp|external_request/i.test(error.message)) {
    return 'The script needs permission to send notifications. In Apps Script run setup (tick Select all permissions), then Deploy > Manage deployments > New version.';
  }
  const detail = error.message.replace(/^NOT SAVED:\s*/, '');
  return detail ? 'The sheet had a problem: ' + detail : 'The sheet had a problem.';
}

async function send() {
  if (!load('settings', null) || sending) return;
  clearTimeout(retryTimer);
  sending = true;
  render();
  const sent = load('queue', []);
  let ok = false;
  try {
    const result = await post({ taps: sent.join(',') });
    ok = true;
    problem = '';
    retryDelay = 15000;
    // Remove only what was sent, so a tap made in the meantime stays.
    save('queue', load('queue', []).filter(tap => !sent.includes(tap)));
    const now = new Date();
    save('total', { month: monthOf(now), count: result.count, amount: result.amount });
    if (!load('queue', []).length) {
      setDays(result.days || load('days', {}));
      save('lunch', result.lunch || {});
      save('friends', result.friends || {});
    }
    if (result.phone !== undefined) save('phone', result.phone);
    save('first', result.first || '');
    save('canClear', !!result.skipped); // Older scripts do not know how to clear a day
    if (result.skipped && result.skipped.length) {
      save('notice', [load('notice', ''), ...result.skipped.map(text => text + '.')].filter(Boolean).join(' '));
    }
    if (result.pushKey) save('pushKey', result.pushKey);
  } catch (error) {
    problem = explain(error);
    retryTimer = setTimeout(send, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 300000);
  }
  sending = false;
  render();
  // Someone tapped while the last request was on its way.
  if (ok && load('queue', []).length) return send();
  if (ok) keepReminders();
}

// ---------- Answers ----------
// y is yes, n is no, o is no tiffin today, c clears dinner, l is lunch yes, u is lunch no, f is friend count
function answer(letter, friendCount) {
  const now = new Date();
  const late = shown !== keyOf(now);
  const stamp = letter === 'f' ? 'f' + friendCount + '_' + now.getTime() : letter + now.getTime();
  save('queue', [...load('queue', []), stamp + (late ? '@' + shown : '')]);
  if (letter === 'l' || letter === 'u') {
    const lunch = load('lunch', {});
    if (letter === 'u') delete lunch[shown];
    else lunch[shown] = 'Answered ' + (late ? shortDay(now) + ', ' : '') + timeOf(now);
    save('lunch', lunch);
  } else if (letter === 'f') {
    const friends = load('friends', {});
    if (friendCount <= 0) delete friends[shown];
    else friends[shown] = [friendCount, 'Answered ' + (late ? shortDay(now) + ', ' : '') + timeOf(now)];
    save('friends', friends);
  } else {
    const days = load('days', {});
    if (letter === 'c') delete days[shown];
    else days[shown] = [letter, 'Answered ' + (late ? shortDay(now) + ', ' : '') + timeOf(now)];
    setDays(days);
  }
  if (late) picked = shown;
  problem = '';
  retryDelay = 15000;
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
  const start = [load('first', ''), ...Object.keys(days)].filter(Boolean).sort()[0];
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
    if (!report.months) throw new Error('NOT SAVED: the script needs the new version');
    const reports = load('reports', {});
    reports[report.month] = { ...report, loaded: Date.now() };
    save('reports', reports);
    if (report.phone !== undefined) save('phone', report.phone);
    if (month === mineMonth) {
      mineMonth = report.month;
      mineProblem = '';
    }
  } catch (error) {
    if (month === mineMonth) mineProblem = explain(error);
  }
  render();
}

function openMine() {
  if (view === 'mine') return;
  mineMonth = '';
  closePayMenu();
  closePaymentForm();
  go('mine');
  loadReport();
}

function closePayMenu() {
  $('pay-menu').hidden = true;
  $('pay-now').setAttribute('aria-expanded', 'false');
  $('pay-upi-error').textContent = '';
}

function closePaymentForm() {
  $('payment-form').hidden = true;
  $('payment-status').textContent = '';
  $('payment-status').classList.remove('bad');
}

function upiQuery(upiId, upiName, due, month) {
  const note = 'Tiffin ' + format(dateOf(month + '-01'), { month: 'short', year: 'numeric' }) + ' - ' + load('settings', {}).name;
  return [
    'pa=' + encodeURIComponent(upiId).replace(/%40/g, '@'),
    'pn=' + encodeURIComponent((upiName || '').trim() || 'Tiffin'),
    'am=' + encodeURIComponent(Number.isInteger(due) ? String(due) : due.toFixed(2)),
    'cu=INR',
    'tn=' + encodeURIComponent(note),
  ].join('&');
}

async function copyText(text, button) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const tmp = make('textarea');
    tmp.value = text;
    document.body.append(tmp);
    tmp.select();
    document.execCommand('copy');
    tmp.remove();
  }
  button.textContent = 'Copied!';
}

function renderPayApps(upiId, upiName, due, month) {
  const isAndroid = /Android/i.test(navigator.userAgent);
  const hasUpi = UPI_RE.test(upiId);
  $('pay-upi-info').hidden = !hasUpi;
  $('pay-upi-text').textContent = hasUpi ? upiId : '';
  $('pay-copy-upi').textContent = 'Copy';
  $('pay-upi-form').hidden = hasUpi;
  const query = hasUpi ? upiQuery(upiId, upiName, due, month) : '';
  const items = [];
  if (hasUpi) {
    const all = make('a', 'primary', 'All UPI apps');
    all.href = 'upi://pay?' + query;
    all.setAttribute('role', 'menuitem');
    all.onclick = () => setTimeout(closePayMenu, 150);
    items.push(all);
  }
  PAY_APPS.forEach(([label, pkg, androidScheme, iosScheme]) => {
    const link = make('a', '', label);
    link.setAttribute('role', 'menuitem');
    link.href = hasUpi && isAndroid
      ? 'intent://pay?' + query + '#Intent;scheme=upi;package=' + pkg + ';action=android.intent.action.VIEW;end;'
      : isAndroid
        ? 'intent://#Intent;scheme=' + androidScheme + ';package=' + pkg + ';end;'
        : iosScheme + '://';
    link.onclick = () => setTimeout(closePayMenu, 150);
    items.push(link);
  });
  $('pay-apps').replaceChildren(...items);
}

function lid(letter) {
  const element = make('span', 'lid ' + (letter || 'blank'));
  if (letter) element.innerHTML = '<svg><use href="#i-' + (letter === 'y' ? 'yes' : letter === 'n' ? 'no' : 'off') + '"/></svg>';
  return element;
}

function renderMine() {
  const reports = load('reports', {});
  const newest = Object.keys(reports).sort().pop();
  const month = mineMonth || newest || keyOf(new Date()).slice(0, 7);
  const report = reports[month];
  const loading = mineProblem === 'Loading…';

  // Months, newest first
  const months = ((reports[newest] || {}).months || []).map(m => m[0]);
  const place = months.indexOf(month);
  $('mine-title').textContent = format(dateOf(month + '-01'), { month: 'long', year: 'numeric' });
  $('earlier').disabled = place === -1 || place === months.length - 1;
  $('later').disabled = place < 1;
  $('earlier').onclick = () => openMonth(months[place + 1]);
  $('later').onclick = () => openMonth(months[place - 1]);

  // What is left to pay
  const number = value => report ? String(value(report)) : '–';
  const older = (report && report.older) || 0;
  const due = report ? report.balance + older : 0;
  const isNewest = place < 1;
  $('due-label').textContent = due < 0 ? 'Paid in advance' : 'Left to pay' + (isNewest ? '' : ' up to this month');
  $('due').textContent = report ? rupees(Math.abs(due)) : '–';
  const localUpi = load('upiId', '').trim();
  const sheetUpi = ((report && report.upiId) || '').trim();
  const upiId = localUpi || sheetUpi;
  const showPay = !!report && due > 0;
  $('pay-now').hidden = !showPay;
  if (showPay) {
    renderPayApps(upiId, report.upiName, due, month);
  } else {
    closePayMenu();
  }
  $('paid-bar').style.width = report && report.bill > 0 ? Math.min(100, 100 * report.paid / report.bill) + '%' : '0';
  $('paid-text').textContent = report ? rupees(report.paid) + ' paid of ' + rupees(report.bill) + ' this month' +
    (older > 0 ? ', and ' + rupees(older) + ' due from earlier months' : older < 0 ? ', and ' + rupees(-older) + ' paid extra earlier' : '') : '';

  let status = mineProblem;
  if (report && mineProblem && !loading) {
    const loaded = new Date(report.loaded);
    status += ' Showing data from ' + shortDay(loaded) + ', ' + timeOf(loaded) + '.';
  }
  $('mine-status').textContent = status;

  $('mine-count').textContent = number(r => r.count);
  $('mine-no').textContent = number(r => r.no);
  $('mine-blank').textContent = number(r => r.blank);

  renderCalendar(month, report);

  // The last six months
  const past = (report && report.history) || [];
  const most = Math.max(1, ...past.map(h => h[1]));
  $('history-box').hidden = past.length < 2;
  $('history').replaceChildren(...past.map(([key, count]) => {
    const bar = make('i');
    bar.style.height = Math.round(80 * count / most) + 'px';
    const button = make('button', '', String(count), bar, make('span', '', format(dateOf(key + '-01'), { month: 'short' })));
    button.setAttribute('aria-label', format(dateOf(key + '-01'), { month: 'long', year: 'numeric' }) + ', ' + tiffins(count));
    if (key === month) button.setAttribute('aria-current', 'true');
    button.onclick = () => openMonth(key);
    return button;
  }));

  // The bill
  const monthList = (report && report.months) || [];
  $('open-pay-form').hidden = !report || !monthList.length;
  $('open-pay-form').disabled = !(due > 0);
  if (!(due > 0)) closePaymentForm();
  if (report && monthList.length) {
    $('pay-month').replaceChildren(...monthList.map(([key, name]) => {
      const opt = make('option', '', name);
      opt.value = key;
      if (key === month) opt.selected = true;
      return opt;
    }));
  }
  const line = (label, amount, name) => make('div', name || '', make('dt', '', label), make('dd', '', rupees(amount)));
  $('bill').replaceChildren(...(report ? [
    line(tiffins(report.count), report.bill),
    ...(report.payments || []).map(([day, amount]) => line('Paid' + (day ? ' on ' + shortDay(dateOf(day)) : ''), -amount)),
    ...(older ? [line(older > 0 ? 'From earlier months' : 'Paid extra earlier', older)] : []),
    line(due < 0 ? 'Paid in advance' : 'Left to pay', Math.abs(due), 'sum'),
  ] : []));

  $('mine-days').replaceChildren(...(report ? report.days : []).map(([key, letter, price, time, lunch, fc]) => {
    const extras = [];
    if (lunch) extras.push('Lunch');
    if (fc > 0) extras.push(fc + ' Friend');
    const base = WORDS[letter] || '';
    const label = base && extras.length ? base + ' + ' + extras.join(' + ')
      : base ? base : extras.length ? extras.join(' + ') : '–';
    const note = letter ? time : (lunch || fc > 0 ? 'Extra tiffin ordered' : 'Not answered');
    return make('li', '',
      make('span', '', format(dateOf(key), { weekday: 'short' }) + ' ' + format(dateOf(key), { day: 'numeric' })),
      make('span', '', label),
      make('span', '', price > 0 ? rupees(price) : ''),
      make('span', '', note));
  }));
}

function openMonth(month) {
  mineMonth = month;
  closePayMenu();
  closePaymentForm();
  loadReport();
}

function renderCalendar(month, report) {
  const today = keyOf(new Date()), open = firstOpenDay(today);
  const days = Object.fromEntries((report ? report.days : []).map(d => [d[0], d]));
  const [year, number] = month.split('-').map(Number);
  const cells = [];
  for (let d = 1; d <= new Date(Date.UTC(year, number, 0)).getUTCDate(); d++) {
    const key = month + '-' + String(d).padStart(2, '0');
    const canOpen = !!report && key >= open && key <= today;
    const cell = make(canOpen ? 'button' : 'div', key === today ? 'now' : '', String(d));
    const [, letter, price, time, lunch, fc] = days[key] || [];
    if (days[key]) cell.append(lid(letter)); else cell.classList.add('none');
    const tags = [];
    if (lunch) tags.push('+L');
    if (fc > 0) tags.push('+' + fc + 'F');
    if (tags.length) cell.append(make('em', 'lunch-dot', tags.join(' ')));
    if (canOpen) {
      cell.setAttribute('aria-label', [format(dateOf(key), { weekday: 'long', day: 'numeric', month: 'long' }),
      WORDS[letter] || 'Not answered', lunch ? 'Lunch ordered' : '', fc > 0 ? fc + ' for friend' : '', price > 0 ? rupees(price) : '', time].filter(Boolean).join(', '));
      cell.onclick = () => { show(key); go('today'); };
    }
    cells.push(cell);
  }
  const first = dateOf(month + '-01').getUTCDay();
  if (cells.length) cells[0].style.gridColumnStart = (first + 6) % 7 + 1; // Weeks start on Monday
  $('calendar').replaceChildren(...cells);
  $('calendar-help').hidden = month < open.slice(0, 7) || !report;
}

// ---------- Reminders (phone) ----------
const remindersOn = () => canPush && !!load('reminders', '') && Notification.permission === 'granted';
const remindersBlocked = () => canPush && Notification.permission === 'denied';

function sayReminders(text) {
  $('remind-status').textContent = text;
  $('push-status').textContent = text;
}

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
  if (!load('pushKey', '')) return sayReminders('Not ready yet. Check your internet and try again.');
  if (await Notification.requestPermission() !== 'granted') {
    return sayReminders('Notifications are blocked. Allow them for this page in Chrome’s site settings.');
  }
  $('remind').disabled = $('push-toggle').disabled = true;
  sayReminders('Turning on…');
  try {
    const { endpoint } = await subscribe();
    await post({ action: 'subscribe', endpoint, test: 1 });
    save('reminders', load('settings', {}).name + ' ' + endpoint);
    sayReminders('Reminders are on. A test notification is on its way.');
  } catch (error) {
    const failed = /failed \((\d+)\)/.exec(error.message);
    sayReminders(failed ? 'The test notification failed (' + failed[1] + '). Try again later.'
      : 'Could not turn on reminders. ' + explain(error));
  }
  $('remind').disabled = $('push-toggle').disabled = false;
  render();
}

// The browser can replace its notification address, and the phone can change hands. Keep the script up to date.
async function keepReminders() {
  if (!remindersOn()) return;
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
  save('remindLater', true);
  sayReminders('Reminders are off.');
  render();
  const worker = await navigator.serviceWorker.ready;
  const subscription = await worker.pushManager.getSubscription();
  if (!subscription) return;
  await subscription.unsubscribe(); // From here on nothing can reach this phone, even if the next line fails
  await post({ action: 'unsubscribe', endpoint: subscription.endpoint }).catch(() => { });
}

// ---------- Screen ----------
function render() {
  const settings = load('settings', null);
  const now = settings ? view : 'setup';
  for (const id of VIEWS) $(id).hidden = id !== now;
  $('tabs').hidden = now !== 'today' && now !== 'mine';
  for (const id of ['today', 'mine']) {
    if (id === now) $('tab-' + id).setAttribute('aria-current', 'page'); else $('tab-' + id).removeAttribute('aria-current');
  }
  $('close-setup').hidden = !settings;
  if (now === 'today') renderToday(settings);
  if (now === 'mine') renderMine();
  if (now === 'settings') {
    $('who').textContent = settings.name;
    const mode = load('theme', '');
    $('theme-state').textContent = mode === 'light' ? 'Light' : mode === 'dark' ? 'Dark (black)' : 'Follows device';
    $('theme-pick').querySelectorAll('button').forEach(btn => {
      btn.setAttribute('aria-pressed', btn.dataset.themePick === mode);
    });
    $('push-row').hidden = !canPush;
    $('push-state').textContent = remindersOn() ? 'On, morning and night' : remindersBlocked() ? 'Blocked in browser settings' : 'Off';
    $('push-toggle').hidden = remindersBlocked();
    $('push-toggle').textContent = remindersOn() ? 'Turn off' : 'Turn on';
    const localUpi = load('upiId', '');
    $('upi-input').value = localUpi;
    const latest = Object.values(load('reports', {})).pop();
    const sheetUpi = ((latest && latest.upiId) || '').trim();
    $('upi-hint').textContent = !localUpi && sheetUpi
      ? 'Using sheet UPI ID (' + sheetUpi + '). Enter one here to override.'
      : 'For the Pay now button in My tiffins';
  }
}

function closeCallMenu() {
  $('call-menu').hidden = true;
  $('call-btn').setAttribute('aria-expanded', 'false');
  $('call-number-box').hidden = true;
  $('call-copy').textContent = 'Copy';
}

function renderToday(settings) {
  const now = new Date();
  const today = keyOf(now);
  const days = load('days', {});
  shown = picked || today;
  const date = dateOf(shown);
  $('hello').textContent = 'Hi ' + settings.name;
  const phone = load('phone', '').trim();
  const dial = phone.replace(/[^\d+]/g, '');
  $('call-wrap').hidden = !dial;
  if (dial) {
    $('call-direct').href = 'tel:' + dial;
    $('call-number').textContent = phone;
  } else {
    closeCallMenu();
  }
  $('question').textContent = picked ? 'Did you have tiffin on ' + shortDay(date) + '?'
    : hourOf(now) < EVENING ? 'Do you want tiffin today?' : 'Did you have tiffin today?';
  $('date-text').textContent = format(date, { weekday: 'long' }) + ', ' + shortDay(date);
  $('picker').min = firstOpenDay(today);
  $('picker').max = today;
  $('picker').value = shown;
  $('back').hidden = !picked;

  const [letter, note] = days[shown] || ['', ''];
  $('yes').setAttribute('aria-pressed', letter === 'y');
  $('no').setAttribute('aria-pressed', letter === 'n');
  $('off').setAttribute('aria-pressed', letter === 'o');
  $('clear').hidden = !letter || !load('canClear', false);

  const queue = load('queue', []);
  const waiting = queue.some(tap => 'ynoc'.includes(tap[0]) && dayOfTap(tap) === shown);
  const word = letter ? WORDS[letter] + ', ' : '';
  const time = (note || '').replace('Answered ', '');
  $('status').textContent = waiting ? (letter ? word : 'Cleared, ') + (sending ? 'saving…' : 'not sent yet')
    : letter ? word + 'saved ' + (picked && !time.includes(',') ? 'at ' : picked ? 'on ' : 'at ') + time : 'Not answered yet';

  const lunchNote = load('lunch', {})[shown] || '';
  const lunchWaiting = queue.some(tap => (tap[0] === 'l' || tap[0] === 'u') && dayOfTap(tap) === shown);
  $('lunch').setAttribute('aria-pressed', String(!!lunchNote));
  $('lunch-state').textContent = lunchWaiting ? (lunchNote ? 'Yes, saving…' : 'No, saving…')
    : lunchNote ? 'Yes · ' + lunchNote.replace('Answered ', '') : 'No (default)';

  const [friendCount, friendNote] = load('friends', {})[shown] || [0, ''];
  const friendWaiting = queue.some(tap => tap[0] === 'f' && dayOfTap(tap) === shown);
  $('friend-row').dataset.active = String(friendCount > 0);
  $('friend-count').textContent = String(friendCount);
  $('friend-minus').disabled = friendCount <= 0;
  $('friend-plus').disabled = friendCount >= 20;
  $('friend-state').textContent = friendWaiting ? friendCount + ', saving…'
    : friendCount > 0 ? friendCount + ' · ' + friendNote.replace('Answered ', '') : '0 (none)';

  // Not for the first try: it nearly always works
  $('trouble').hidden = !problem;
  $('trouble-text').textContent = problem + (queue.length
    ? ' Your answer is kept on this device and will be sent again by itself.' : ' These are the last numbers from the sheet.');
  $('retry').disabled = sending;
  $('retry').textContent = sending ? 'Trying…' : 'Try again';
  $('notice').hidden = !load('notice', '');
  $('notice-text').textContent = load('notice', '');

  const missed = missedDays(days, today).filter(key => key !== shown);
  $('missed').hidden = !missed.length;
  $('missed-title').textContent = missed.length + (missed.length === 1 ? ' day' : ' days') + ' to fill in';
  $('missed-days').textContent = missed.slice(0, 3).map(key => shortDay(dateOf(key))).join(', ') + (missed.length > 3 ? '…' : '');
  $('missed').onclick = () => { show(missed[0]); scrollTo(0, 0); };

  const total = load('total', null);
  const current = total && total.month === monthOf(now);
  $('month').hidden = !current;
  if (current) {
    $('month-count').textContent = tiffins(total.count);
    $('month-title').textContent = 'In ' + format(now, { month: 'long' });
    $('month-amount').textContent = rupees(total.amount);
  }

  $('remind-box').hidden = !canPush || remindersOn() || remindersBlocked() || load('remindLater', false);
}

// ---------- Start ----------
for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) $('weekdays').append(make('span', '', day));
$('call-btn').onclick = event => {
  event.stopPropagation();
  const open = $('call-menu').hidden;
  $('call-menu').hidden = !open;
  $('call-btn').setAttribute('aria-expanded', String(open));
  if (!open) closeCallMenu();
};
$('call-view').onclick = () => {
  $('call-number-box').hidden = !$('call-number-box').hidden;
  $('call-copy').textContent = 'Copy';
};
$('call-copy').onclick = () => copyText(load('phone', '').trim(), $('call-copy'));
$('call-direct').onclick = () => setTimeout(closeCallMenu, 150);
$('pay-copy-upi').onclick = () => {
  const reports = load('reports', {});
  const newest = Object.keys(reports).sort().pop();
  const report = reports[mineMonth || newest || keyOf(new Date()).slice(0, 7)];
  const upiId = load('upiId', '').trim() || ((report && report.upiId) || '').trim();
  copyText(upiId, $('pay-copy-upi'));
};
$('pay-now').onclick = event => {
  event.stopPropagation();
  const open = $('pay-menu').hidden;
  $('pay-menu').hidden = !open;
  $('pay-now').setAttribute('aria-expanded', String(open));
  $('pay-upi-error').textContent = '';
};
document.addEventListener('click', event => {
  if (!$('pay-menu').hidden && !event.target.closest('.pay-wrap')) closePayMenu();
  if (!$('call-menu').hidden && !event.target.closest('.call-wrap')) closeCallMenu();
});
$('pay-upi-form').onsubmit = event => {
  event.preventDefault();
  const value = $('pay-upi').value.trim();
  if (!UPI_RE.test(value)) {
    $('pay-upi-error').textContent = 'Enter a valid UPI ID, like name@bank.';
    return;
  }
  $('pay-upi-error').textContent = '';
  save('upiId', value);
  const reports = load('reports', {});
  const newest = Object.keys(reports).sort().pop();
  const month = mineMonth || newest || keyOf(new Date()).slice(0, 7);
  const report = reports[month];
  const due = report ? report.balance + (report.older || 0) : 0;
  closePayMenu();
  render();
  if (report && due > 0) location.href = 'upi://pay?' + upiQuery(value, report.upiName, due, month);
};
$('open-pay-form').onclick = () => {
  const reports = load('reports', {});
  const newest = Object.keys(reports).sort().pop();
  const month = mineMonth || newest || keyOf(new Date()).slice(0, 7);
  const report = reports[month];
  const months = (report && report.months) || [];
  const place = months.findIndex(m => m[0] === month);
  let suggest = 0, targetMonth = month;
  if (report) {
    if (report.balance > 0) {
      suggest = report.balance;
    } else if ((report.older || 0) > 0 && place !== -1 && months[place + 1]) {
      suggest = report.older;
      targetMonth = months[place + 1][0];
    }
  }
  $('pay-amount').value = suggest > 0 ? String(Number.isInteger(suggest) ? suggest : suggest.toFixed(2)) : '';
  $('pay-date').value = keyOf(new Date());
  $('pay-date').max = keyOf(new Date());
  $('pay-month').value = targetMonth;
  $('payment-status').textContent = '';
  $('payment-status').classList.remove('bad');
  $('payment-form').hidden = !$('payment-form').hidden;
  if (!$('payment-form').hidden) $('pay-amount').focus();
};
$('cancel-payment').onclick = closePaymentForm;
$('payment-form').onsubmit = async event => {
  event.preventDefault();
  const amount = Number($('pay-amount').value);
  const date = $('pay-date').value;
  const month = $('pay-month').value;
  const status = $('payment-status');
  if (!(amount > 0)) {
    status.textContent = 'Enter a valid amount.';
    status.classList.add('bad');
    return;
  }
  $('save-payment').disabled = true;
  status.classList.remove('bad');
  status.textContent = 'Saving payment…';
  try {
    const report = await post({ action: 'pay', amount, date, month });
    if (!report.months) throw new Error('NOT SAVED: the script needs the new version');
    const reports = load('reports', {});
    reports[report.month] = { ...report, loaded: Date.now() };
    save('reports', reports);
    mineMonth = report.month;
    closePaymentForm();
    render();
  } catch (error) {
    status.textContent = explain(error);
    status.classList.add('bad');
  }
  $('save-payment').disabled = false;
};
$('yes').onclick = () => answer('y');
$('no').onclick = () => answer('n');
$('off').onclick = () => answer('o');
$('lunch').onclick = () => answer(load('lunch', {})[shown] ? 'u' : 'l');
$('friend-minus').onclick = () => {
  const current = (load('friends', {})[shown] || [0])[0];
  if (current > 0) answer('f', current - 1);
};
$('friend-plus').onclick = () => {
  const current = (load('friends', {})[shown] || [0])[0];
  if (current < 20) answer('f', current + 1);
};
$('clear').onclick = () => answer('c');
$('date').onclick = () => $('picker').showPicker();
$('picker').onchange = () => show($('picker').value);
$('back').onclick = () => show('');
$('retry').onclick = () => { retryDelay = 15000; send(); };
$('notice-ok').onclick = () => { save('notice', ''); render(); };
$('month').onclick = openMine;
$('tab-mine').onclick = openMine;
$('tab-today').onclick = () => { show(''); go('today'); };
$('open-settings').onclick = () => {
  sayReminders('');
  $('upi-status').textContent = '';
  $('upi-status').classList.remove('bad');
  go('settings');
};
$('theme-pick').onclick = event => {
  const btn = event.target.closest('button[data-theme-pick]');
  if (!btn) return;
  save('theme', btn.dataset.themePick);
  applyTheme();
  render();
};
$('upi-form').onsubmit = event => {
  event.preventDefault();
  const value = $('upi-input').value.trim();
  const status = $('upi-status');
  if (value && !UPI_RE.test(value)) {
    status.textContent = 'Enter a valid UPI ID, like name@bank.';
    status.classList.add('bad');
    return;
  }
  save('upiId', value);
  status.classList.remove('bad');
  status.textContent = value ? 'UPI ID saved on this device.' : 'Device UPI ID cleared.';
  render();
};
$('close-settings').onclick = () => go('today');
$('close-setup').onclick = () => history.back();
$('remind').onclick = turnOnReminders;
$('remind-later').onclick = () => { save('remindLater', true); sayReminders('You can turn them on in Settings.'); render(); };
$('push-toggle').onclick = () => remindersOn() ? turnOffReminders() : turnOnReminders();
$('change').onclick = () => {
  go('setup');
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
  const link = location.hash;
  history.replaceState(history.state, '', location.pathname); // Take the key out of the address bar
  if (!useLink(link)) $('setup-error').textContent = 'This private link is not complete.';
}
if (history.state && VIEWS.includes(history.state.view)) view = history.state.view; // Reloaded on another screen
openLinkFromAddress();
window.addEventListener('hashchange', () => { openLinkFromAddress(); render(); send(); });
window.addEventListener('popstate', event => {
  view = (event.state && event.state.view) || 'today';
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
setInterval(() => { if (view === 'today') render(); }, 60000); // Moves on to the next day at midnight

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
if (view === 'mine') loadReport();
