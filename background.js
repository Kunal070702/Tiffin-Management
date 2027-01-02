// Chrome extension only: the daily reminder.
async function schedule() {
  const { reminder } = await chrome.storage.local.get('reminder');
  await chrome.alarms.clear('tiffin');
  if (!reminder) return;
  const [hour, minute] = reminder.split(':').map(Number);
  const next = new Date();
  next.setHours(hour, minute, 0, 0);
  if (next <= new Date()) next.setDate(next.getDate() + 1);
  chrome.alarms.create('tiffin', { when: next.getTime() });
}

chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(schedule);
chrome.storage.onChanged.addListener(changes => { if (changes.reminder) schedule(); });

chrome.alarms.onAlarm.addListener(async () => {
  await schedule();
  const { answeredDay } = await chrome.storage.local.get('answeredDay');
  const today = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  }).format(new Date());
  if (answeredDay === today) return;
  chrome.notifications.create('tiffin', {
    type: 'basic', iconUrl: 'icon-192.png', title: 'The Tiffin Box', message: 'Do you want tiffin today?',
  });
});

chrome.notifications.onClicked.addListener(() => {
  chrome.notifications.clear('tiffin');
  chrome.tabs.create({ url: 'index.html' });
});
