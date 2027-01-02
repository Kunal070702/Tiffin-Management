// Chrome extension only: the daily reminder (scheduled in Asia/Kolkata).
function istParts(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(p => [p.type, Number(p.value)]));
  return parts;
}

async function schedule() {
  const { reminder } = await chrome.storage.local.get('reminder');
  await chrome.alarms.clear('tiffin');
  if (!reminder) return;
  const [hour, minute] = reminder.split(':').map(Number);
  const now = new Date();
  const ist = istParts(now);
  const nowSec = ist.hour * 3600 + ist.minute * 60 + ist.second;
  let targetSec = hour * 3600 + minute * 60;
  if (targetSec <= nowSec) targetSec += 86400;
  chrome.alarms.create('tiffin', { when: now.getTime() + (targetSec - nowSec) * 1000 });
}

chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);
chrome.storage.onChanged.addListener(changes => { if (changes.reminder) schedule(); });

chrome.alarms.onAlarm.addListener(async () => {
  await schedule();
  const { answeredDay } = await chrome.storage.local.get('answeredDay');
  const now = new Date();
  const today = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  }).format(now);
  if (answeredDay === today) return;
  const { hour } = istParts(now);
  chrome.notifications.create('tiffin', {
    type: 'basic', iconUrl: 'icon-192.png', title: 'The Tiffin Box',
    message: hour < 17 ? 'Do you want tiffin today?' : 'Did you have tiffin today?',
  });
});

chrome.notifications.onClicked.addListener(() => {
  chrome.notifications.clear('tiffin');
  chrome.tabs.create({ url: 'index.html' });
});
