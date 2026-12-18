const MENU_ID = 'COLLECT_COMMIT';
const AGENT_MENU_ID = 'COLLECT_AGENT_MESSAGE';
const STORAGE_KEY = 'weeklyCommits';

const URL_PATTERNS = [
  '*://*.atlassian.net/browse/*',
  '*://*.atlassian.net/jira/browse/*'
];

chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);

function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Collect GIT commit message',
      contexts: ['all'],
      documentUrlPatterns: URL_PATTERNS
    });
    chrome.contextMenus.create({
      id: AGENT_MENU_ID,
      title: 'Collect cursor agent message',
      contexts: ['all'],
      documentUrlPatterns: URL_PATTERNS
    });
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  if (info.menuItemId === MENU_ID) {
    sendToContent(tab.id, 'GET_CASE_DATA', false, (caseObj) => handleCollect(caseObj, tab.id));
  } else if (info.menuItemId === AGENT_MENU_ID) {
    sendToContent(tab.id, 'GET_AGENT_MESSAGE', false, (data) => handleAgentMessage(data, tab.id));
  }
});

function sendToContent(tabId, request, isRetry, onData) {
  chrome.tabs.sendMessage(tabId, { request }, (data) => {
    if (chrome.runtime.lastError) {
      // Content script not present yet (page opened before install / not injected).
      if (!isRetry) {
        chrome.scripting.executeScript(
          { target: { tabId }, files: ['js/content.js'] },
          () => {
            if (chrome.runtime.lastError) {
              notify('Error', 'Cannot access this page. Open a JIRA case page and try again.');
              return;
            }
            sendToContent(tabId, request, true, onData);
          }
        );
      } else {
        notify('Error', 'No case data found. Try reloading the page.');
      }
      return;
    }
    if (!data) {
      notify('Error', 'No case data found. Open a JIRA case page.');
      return;
    }
    onData(data);
  });
}

function handleAgentMessage(data, tabId) {
  copyToClipboard(tabId, data.text);
  notify('Copied', `${data.caseKey} agent message copied to clipboard.`);
}

// Monday as the first day of the week (ISO). Returns YYYY-MM-DD.
function getWeekStartKey(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = d.getDay(); // 0=Sun..6=Sat
  const diff = (day === 0 ? -6 : 1 - day);
  d.setDate(d.getDate() + diff);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

// Match shared.js formatLinePlain: "[KEY] title"
function formatCommitLine(caseKey, commit) {
  const re = new RegExp('^\\s*\\[?' + caseKey.replace('-', '\\-') + '\\]?\\s*');
  const title = commit.replace(re, '').trim();
  return `[${caseKey}] ${title}`;
}

function handleCollect(caseObj, tabId) {
  const weekKey = getWeekStartKey(new Date());
  const line = formatCommitLine(caseObj.caseKey, caseObj.gitCommitString);

  chrome.storage.local.get({ [STORAGE_KEY]: {} }, (res) => {
    const data = res[STORAGE_KEY] || {};
    const week = data[weekKey] || [];

    const exists = week.some((item) => item.caseKey === caseObj.caseKey);
    if (exists) {
      copyToClipboard(tabId, line);
      notify('Already added', `${caseObj.caseKey} is already in this week's list. Copied to clipboard.`);
      return;
    }

    week.push({
      caseKey: caseObj.caseKey,
      commit: caseObj.gitCommitString,
      url: caseObj.url,
      addedAt: Date.now()
    });
    data[weekKey] = week;

    chrome.storage.local.set({ [STORAGE_KEY]: data }, () => {
      copyToClipboard(tabId, line);
      notify('Collected', line);
    });
  });
}

function copyToClipboard(tabId, text) {
  chrome.scripting.executeScript({
    target: { tabId },
    func: (str) => {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    },
    args: [text]
  });
}

let notificationTimeout = null;
function notify(title, message) {
  const id = 'commit-collector';
  chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: '/img/icon-128.png',
    title,
    message,
    priority: 1
  });
  if (notificationTimeout) clearTimeout(notificationTimeout);
  notificationTimeout = setTimeout(() => chrome.notifications.clear(id), 3000);
}

function parseIssueStatusInfo(json) {
  const fields = json && json.fields ? json.fields : {};
  const status = fields.status && fields.status.name ? fields.status.name : '';
  const assignee = fields.assignee && fields.assignee.displayName ? fields.assignee.displayName : '';
  return { status, assignee };
}

async function fetchIssueStatus(origin, caseKey) {
  try {
    const resp = await fetch(`${origin}/rest/api/2/issue/${caseKey}?fields=status,assignee`, {
      headers: { Accept: 'application/json' }
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const json = await resp.json();
    return parseIssueStatusInfo(json);
  } catch (e) {
    return null;
  }
}

async function fetchIssueStatusViaTab(origin, caseKey) {
  const tabs = await chrome.tabs.query({ url: '*://*.atlassian.net/*' });
  const tab = tabs.find((t) => t.url && t.url.startsWith(origin));
  if (!tab || !tab.id) return null;

  const ask = () =>
    new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, { request: 'FETCH_STATUS', caseKey }, (resp) => {
        if (chrome.runtime.lastError) resolve(null);
        else resolve(resp);
      });
    });

  let info = await ask();
  if (info !== null) return info;

  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['js/content.js'] });
  } catch (e) {
    return null;
  }
  return ask();
}

async function fetchStatusWithFallback(origin, caseKey) {
  const fromBg = await fetchIssueStatus(origin, caseKey);
  if (fromBg !== null) return fromBg;
  return fetchIssueStatusViaTab(origin, caseKey);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.request === 'FETCH_STATUS') {
    fetchStatusWithFallback(msg.origin, msg.caseKey).then(sendResponse);
    return true;
  }
});

createMenu();
