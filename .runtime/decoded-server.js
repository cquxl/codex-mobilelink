#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { URL } = require('url');

// ChatGPT 26.x no longer exposes the old Electron CDP port.  Keep a tiny,
// read-only Windows UI Automation watcher beside the bridge so the web/mobile
// client can still follow the task selected in the real desktop window.
// server.js evaluates this file through Module.wrap and passes the project
// root as __dirname.  The watcher assets therefore live one level below in
// .runtime, even though this source file itself is also stored there.
// Keep the bridge on the same state channel as the live observer.  This avoids
// silently falling back to an obsolete task title after a hot reload.
const CHATGPT_UIA_STATE_FILE = path.join(__dirname, '.runtime', 'chatgpt-uia-state-test2.json');
const CHATGPT_UIA_WATCHER_SCRIPT = path.join(__dirname, '.runtime', 'chatgpt-uia-watcher.ps1');
const CHATGPT_UIA_SELECT_SCRIPT = path.join(__dirname, '.runtime', 'chatgpt-uia-select.ps1');
const CHATGPT_UIA_SEND_SCRIPT = path.join(__dirname, '.runtime', 'chatgpt-uia-send.ps1');
const CHATGPT_UIA_NEW_THREAD_SCRIPT = path.join(__dirname, '.runtime', 'chatgpt-uia-new-thread.ps1');
const CHATGPT_UIA_DRAFT_WORKER_SCRIPT = path.join(__dirname, '.runtime', 'chatgpt-uia-draft-worker.ps1');
const CHATGPT_UIA_DRAFT_COMMAND_FILE = path.join(__dirname, '.runtime', 'chatgpt-uia-draft-command.json');
const CHATGPT_UIA_DRAFT_STATE_FILE = path.join(__dirname, '.runtime', 'chatgpt-uia-draft-state.json');
const CHATGPT_UIA_WATCHER_LOG = path.join(__dirname, '.runtime', 'chatgpt-uia-watcher.log');
let chatGptUiaWatcherHealthTimer = null;
let chatGptUiaWatcherChild = null;
let chatGptUiaWatcherStartedAt = 0;
let chatGptUiaWatcherPauseDepth = 0;
let chatGptUiaDraftWorkerChild = null;
let lastChatGptUiaActivation = { threadId: '', at: 0 };
let lastChatGptUiaNewThreadActivation = { at: 0, scope: '', projectName: '' };
function logChatGptUiaWatcher(event, detail = '') {
  try {
    fs.appendFileSync(CHATGPT_UIA_WATCHER_LOG, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      event,
      detail: String(detail || '').slice(0, 1200),
    })}\n`, 'utf8');
  } catch {}
}
function startChatGptUiaWatcher() {
  if (process.platform !== 'win32' || !fs.existsSync(CHATGPT_UIA_WATCHER_SCRIPT)) return;
  if (chatGptUiaWatcherPauseDepth > 0) return;
  if (chatGptUiaWatcherChild && chatGptUiaWatcherChild.exitCode === null) {
    return;
  }
  try {
    // Resolve PowerShell explicitly.  The bridge is often launched by a
    // hidden startup task whose PATH does not include System32; in that case
    // spawn('powershell.exe') silently fails and the web client keeps an old
    // task title forever.
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const child = spawn(powershell, [
      '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', CHATGPT_UIA_WATCHER_SCRIPT,
      '-OutputFile', CHATGPT_UIA_STATE_FILE,
      '-IntervalMs', '500',
    ], { windowsHide: true, detached: false, stdio: 'ignore', cwd: path.dirname(CHATGPT_UIA_WATCHER_SCRIPT) });
    chatGptUiaWatcherChild = child;
    chatGptUiaWatcherStartedAt = Date.now();
    child.once('error', error => logChatGptUiaWatcher('spawn-error', error?.message || error));
    child.once('exit', (code, signal) => {
      if (chatGptUiaWatcherChild === child) chatGptUiaWatcherChild = null;
      logChatGptUiaWatcher('exit', `code=${code}; signal=${signal || ''}`);
    });
    child.unref();
    logChatGptUiaWatcher('spawn', `pid=${child.pid || 0}`);
  } catch (error) {
    logChatGptUiaWatcher('start-error', error?.message || error);
  }
}
function startChatGptUiaDraftWorker() {
  if (process.platform !== 'win32' || !fs.existsSync(CHATGPT_UIA_DRAFT_WORKER_SCRIPT)) return;
  if (chatGptUiaDraftWorkerChild && chatGptUiaDraftWorkerChild.exitCode === null) return;
  try {
    if (Date.now() - fs.statSync(CHATGPT_UIA_DRAFT_STATE_FILE).mtimeMs < 2000) return;
  } catch {}
  try {
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const child = spawn(powershell, [
      '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', CHATGPT_UIA_DRAFT_WORKER_SCRIPT,
      '-CommandFile', CHATGPT_UIA_DRAFT_COMMAND_FILE,
      '-WatcherStateFile', CHATGPT_UIA_STATE_FILE,
      '-DraftStateFile', CHATGPT_UIA_DRAFT_STATE_FILE,
      '-IntervalMs', '120',
    ], { windowsHide: true, detached: false, stdio: 'ignore', cwd: path.dirname(CHATGPT_UIA_DRAFT_WORKER_SCRIPT) });
    chatGptUiaDraftWorkerChild = child;
    child.once('error', error => logChatGptUiaWatcher('draft-worker-spawn-error', error?.message || error));
    child.once('exit', (code, signal) => {
      if (chatGptUiaDraftWorkerChild === child) chatGptUiaDraftWorkerChild = null;
      logChatGptUiaWatcher('draft-worker-exit', `code=${code}; signal=${signal || ''}`);
    });
    child.unref();
    logChatGptUiaWatcher('draft-worker-spawn', `pid=${child.pid || 0}`);
  } catch (error) {
    logChatGptUiaWatcher('draft-worker-start-error', error?.message || error);
  }
}
function pauseChatGptUiaWatcher() {
  chatGptUiaWatcherPauseDepth += 1;
  const child = chatGptUiaWatcherChild;
  if (!child || child.exitCode !== null) return true;
  chatGptUiaWatcherChild = null;
  try { child.kill('SIGTERM'); } catch {}
  logChatGptUiaWatcher('pause-for-send', `pid=${child.pid || 0}`);
  return true;
}
function resumeChatGptUiaWatcher() {
  chatGptUiaWatcherPauseDepth = Math.max(0, chatGptUiaWatcherPauseDepth - 1);
  if (chatGptUiaWatcherPauseDepth === 0) startChatGptUiaWatcher();
}
function readChatGptUiaSnapshotFile(file, maxAgeMs = 12000) {
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!value || value.available !== true || Number(value.windowHandle) <= 0) return null;
    return value;
  } catch {
    return null;
  }
}
function readChatGptUiaRawSnapshot(maxAgeMs = 12000) {
  try {
    const stat = fs.statSync(CHATGPT_UIA_STATE_FILE);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
    const value = JSON.parse(fs.readFileSync(CHATGPT_UIA_STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return value && Number(value.windowHandle) > 0 ? value : null;
  } catch {
    return null;
  }
}
function readChatGptUiaSnapshot(maxAgeMs = 12000) {
  if (process.platform !== 'win32') return null;
  const snapshot = readChatGptUiaSnapshotFile(CHATGPT_UIA_STATE_FILE, maxAgeMs);
  if (!snapshot) return null;
  try {
    const stat = fs.statSync(CHATGPT_UIA_DRAFT_STATE_FILE);
    if (Date.now() - stat.mtimeMs <= 2000) {
      const draftState = JSON.parse(fs.readFileSync(CHATGPT_UIA_DRAFT_STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (draftState?.ok && Number(draftState.windowHandle) === Number(snapshot.windowHandle)) {
        snapshot.draftCommandId = String(draftState.appliedCommandId || '');
        snapshot.draftThreadId = String(draftState.appliedThreadId || '');
        snapshot.draftError = String(draftState.error || '');
        const observedAt = Date.parse(String(draftState.composerObservedAt || ''));
        if (Number.isFinite(observedAt) && Date.now() - observedAt <= 2000) {
          snapshot.composerText = String(draftState.composerText || '');
          if (Array.isArray(draftState.composerAttachments)) {
            snapshot.composerAttachments = draftState.composerAttachments.slice(0, 20);
          }
          snapshot.composerObservedAt = String(draftState.composerObservedAt || '');
        }
      }
    }
  } catch {}
  return snapshot;
}
async function readChatGptUiaSnapshotFresh() {
  if (process.platform !== 'win32' || !fs.existsSync(CHATGPT_UIA_WATCHER_SCRIPT)) return null;
  const file = path.join(path.dirname(CHATGPT_UIA_STATE_FILE), `chatgpt-uia-query-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  try {
    const result = await runCommandOutput(powershell, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', CHATGPT_UIA_WATCHER_SCRIPT,
      '-OutputFile', file,
      '-IntervalMs', '1',
      '-Once',
    ], 10000);
    if (!result.ok) return null;
    return readChatGptUiaSnapshotFile(file, 15000);
  } finally {
    try { fs.unlinkSync(file); } catch {}
  }
}

// Keep a lightweight title -> task lookup for the live ChatGPT window.  The
// new ChatGPT shell no longer exposes CDP by default, so making every 800 ms
// foreground-follow poll wait for CDP and then rescan all session files adds
// several seconds of latency.  handleThreads refreshes this snapshot; the
// gui-status route can then resolve the UIA title synchronously.
let chatGptUiaThreadLookup = { at: 0, threads: [] };
let codexDesktopLogRouteState = {
  file: '',
  size: 0,
  threadId: '',
  at: 0,
  discoveredAt: 0,
};

function findLatestCodexDesktopLogFile() {
  const packagesRoot = path.join(String(process.env.LOCALAPPDATA || ''), 'Packages');
  if (!fs.existsSync(packagesRoot)) return '';
  const candidates = [];
  let packageNames = [];
  try { packageNames = fs.readdirSync(packagesRoot).filter(name => /^OpenAI\.Codex_/i.test(name)); } catch {}
  for (const packageName of packageNames) {
    const logsRoot = path.join(packagesRoot, packageName, 'LocalCache', 'Local', 'Codex', 'Logs');
    if (!fs.existsSync(logsRoot)) continue;
    const stack = [{ dir: logsRoot, depth: 0 }];
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(current.dir, entry.name);
        if (entry.isDirectory() && current.depth < 4) {
          stack.push({ dir: full, depth: current.depth + 1 });
        } else if (entry.isFile() && /codex-desktop-.*-t0-.*\.log$/i.test(entry.name)) {
          try { candidates.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs }); } catch {}
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.file || '';
}

function readCodexDesktopActiveThreadId() {
  if (process.platform !== 'win32') return '';
  const now = Date.now();
  if (!codexDesktopLogRouteState.file || now - codexDesktopLogRouteState.discoveredAt > 2500) {
    const latest = findLatestCodexDesktopLogFile();
    codexDesktopLogRouteState.discoveredAt = now;
    if (latest && latest !== codexDesktopLogRouteState.file) {
      codexDesktopLogRouteState.file = latest;
      codexDesktopLogRouteState.size = 0;
      codexDesktopLogRouteState.threadId = '';
      codexDesktopLogRouteState.at = 0;
    }
  }
  const file = codexDesktopLogRouteState.file;
  if (!file) return codexDesktopLogRouteState.threadId || '';
  try {
    const stat = fs.statSync(file);
    if (stat.size < codexDesktopLogRouteState.size) codexDesktopLogRouteState.size = 0;
    if (stat.size > codexDesktopLogRouteState.size) {
      const firstRead = codexDesktopLogRouteState.size === 0;
      const maxRead = firstRead ? 64 * 1024 * 1024 : 2 * 1024 * 1024;
      const start = firstRead ? Math.max(0, stat.size - maxRead) : Math.max(codexDesktopLogRouteState.size, stat.size - maxRead);
      const length = stat.size - start;
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
      const text = buffer.toString('utf8');
      // Resume/capture log entries can arrive several seconds after their
      // task has already become inactive.  Treating those delayed entries as
      // navigation makes the web client jump back to the previous task,
      // especially when two tasks share the same display title.  The desktop
      // app's view-activity event is the only log record that states which
      // immutable conversation id is actually visible now.
      const activityPattern = /thread_stream_view_activity_changed\s+active=(true|false)\s+conversationId=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ig;
      let match;
      let sawActivity = false;
      let latestId = firstRead ? '' : codexDesktopLogRouteState.threadId;
      const activeIds = new Set(latestId ? [latestId] : []);
      while ((match = activityPattern.exec(text))) {
        sawActivity = true;
        const id = match[2];
        if (match[1].toLowerCase() === 'true') {
          activeIds.add(id);
          latestId = id;
        } else {
          activeIds.delete(id);
          if (latestId === id) latestId = '';
        }
      }
      if (!latestId && activeIds.size) latestId = [...activeIds].pop() || '';
      if (sawActivity) {
        codexDesktopLogRouteState.threadId = isCodexThreadId(latestId) ? latestId : '';
        codexDesktopLogRouteState.at = now;
      }
      codexDesktopLogRouteState.size = stat.size;
    }
  } catch {}
  return codexDesktopLogRouteState.threadId || '';
}

function normalizeChatGptTaskTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function scoreChatGptTaskTitleMatch(wantedValue, candidateValue) {
  const wanted = normalizeChatGptTaskTitle(wantedValue);
  const candidate = normalizeChatGptTaskTitle(candidateValue);
  if (!wanted || !candidate) return 0;
  if (wanted === candidate) return 100;
  const wantedCompact = wanted.replace(/\s+/g, '');
  const candidateCompact = candidate.replace(/\s+/g, '');
  if (wantedCompact === candidateCompact) return 98;
  if (wanted.includes(candidate) || candidate.includes(wanted)) return 92;
  if (wantedCompact.includes(candidateCompact) || candidateCompact.includes(wantedCompact)) return 90;
  const wantedTokens = wanted.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  const candidateTokens = candidate.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  let overlap = 0;
  const wantedSet = new Set(wantedTokens);
  for (const token of candidateTokens) {
    if (token.length >= 2 && wantedSet.has(token)) overlap += 1;
  }
  if (overlap > 0) return 60 + Math.min(overlap * 8, 24);
  return 0;
}

function chatGptVisibleTitleMatchesTarget(wantedValue, candidateValue) {
  if (scoreChatGptTaskTitleMatch(wantedValue, candidateValue) >= 90) return true;
  const wanted = normalizeChatGptTaskTitle(wantedValue).replace(/(?:\.{3}|…)+$/u, '').trim();
  const candidate = normalizeChatGptTaskTitle(candidateValue).replace(/(?:\.{3}|…)+$/u, '').trim();
  if (!wanted || !candidate) return false;
  const shorter = wanted.length <= candidate.length ? wanted : candidate;
  const longer = wanted.length <= candidate.length ? candidate : wanted;
  return shorter.length >= 8 && longer.startsWith(shorter);
}

function pickBestChatGptThreadMatch(wantedTitle, threads = [], desktopUi = null) {
  const wanted = normalizeChatGptTaskTitle(wantedTitle);
  if (!wanted) return null;
  const ranked = (threads || [])
    .map(item => {
      const title = item?.name || item?.title || '';
      const score = scoreChatGptTaskTitleMatch(wanted, title);
      return score > 0 ? { item, score } : null;
    })
    .filter(Boolean)
    .sort((a, b) =>
      b.score - a.score
      || Number(b.item?.effectiveUpdatedMs || b.item?.guardianSortMs || b.item?.mtimeMs || 0)
        - Number(a.item?.effectiveUpdatedMs || a.item?.guardianSortMs || a.item?.mtimeMs || 0)
    );
  if (!ranked.length) return null;
  const exact = ranked.filter(row => row.score >= 98);
  const visibleTexts = (Array.isArray(desktopUi?.visibleAssistantTexts) ? desktopUi.visibleAssistantTexts : [])
    .map(item => normalizeHistoryText(item?.text || item || ''))
    .filter(text => text.length >= 10);
  // Resolve the desktop identity by conversation content even when the
  // current lookup happens to contain only one same-title task. A filtered
  // account snapshot is not proof that another same-title session does not
  // exist.
  if (exact.length && visibleTexts.length) {
    const scored = exact.map(row => {
      let contentScore = 0;
      try {
        const history = parseCodexThreadHistory(row.item.id, 100);
        const historyTexts = new Set((history.messages || [])
          .map(message => normalizeHistoryText(message?.text || ''))
          .filter(Boolean));
        for (const text of visibleTexts) {
          if (historyTexts.has(text)) contentScore += Math.min(200, 20 + text.length);
        }
      } catch {}
      return { ...row, contentScore };
    }).sort((a, b) => b.contentScore - a.contentScore || b.score - a.score);
    if (scored[0]?.contentScore > 0 && (scored.length === 1 || scored[0].contentScore > (scored[1]?.contentScore || 0))) return scored[0].item;
  }
  if (exact.length === 1 && lastChatGptUiaActivation.threadId === exact[0].item.id) return exact[0].item;
  return null;
}

function resolveChatGptUiaActiveThread() {
  const desktopUi = readChatGptUiaSnapshot();
  // The watcher may keep the last readable title while the desktop header is
  // animating.  That value is useful for diagnostics but must never drive a
  // foreground-thread switch, or the web page can jump back to an old task.
  if (!desktopUi) return null;
  // The official desktop log records the immutable conversation/session id
  // on every route change. It is the authority for desktop -> web following;
  // display titles are deliberately never used as identity because multiple
  // tasks may have exactly the same title.
  const loggedThreadId = readCodexDesktopActiveThreadId();
  const recentActivationId = isCodexThreadId(lastChatGptUiaActivation.threadId)
    && Date.now() - Number(lastChatGptUiaActivation.at || 0) < 2 * 60 * 1000
    ? lastChatGptUiaActivation.threadId
    : '';
  const recentActivationTitle = recentActivationId ? resolveChatGptThreadTitle(recentActivationId) : '';
  const visibleStillMatchesRecentActivation = Boolean(recentActivationTitle && desktopUi.currentTitle
    && chatGptVisibleTitleMatchesTarget(recentActivationTitle, desktopUi.currentTitle));
  // The desktop route log can lag behind an official deep-link switch. Keep
  // the freshly selected session while the visible header still matches it;
  // a genuine manual desktop switch changes that header and releases the log.
  const exactThreadId = visibleStillMatchesRecentActivation
    ? recentActivationId
    : (isCodexThreadId(loggedThreadId) ? loggedThreadId : recentActivationId);
  if (!exactThreadId) return null;
  const exactThread = (chatGptUiaThreadLookup.threads || []).find(item => item?.id === exactThreadId) || {
    id: exactThreadId,
    name: String(desktopUi.currentTitle || ''),
    title: String(desktopUi.currentTitle || ''),
  };
  if (lastChatGptUiaActivation.threadId !== exactThreadId) {
    lastChatGptUiaActivation = { threadId: exactThreadId, at: Date.now() };
  }
  return {
    thread: exactThread,
    desktopUi,
  };
}
if (!readChatGptUiaSnapshot(15000)) startChatGptUiaWatcher();
startChatGptUiaDraftWorker();
// Keep the observer alive across bridge hot reloads and transient UIA errors.
// The watcher itself owns a named mutex, so this is safe even if a previous
// instance is still alive; a second launch exits immediately.
if (process.platform === 'win32') {
  chatGptUiaWatcherHealthTimer = setInterval(() => {
    if (!readChatGptUiaSnapshot(15000)) startChatGptUiaWatcher();
    startChatGptUiaDraftWorker();
  }, 5000);
  chatGptUiaWatcherHealthTimer.unref?.();
}

const IS_MAC = process.platform === 'darwin';
const IS_WINDOWS = process.platform === 'win32';
const LOCAL_PLATFORM = IS_WINDOWS ? 'windows' : (IS_MAC ? 'mac' : process.platform);
const LOCAL_PLATFORM_LABEL = IS_WINDOWS ? 'Windows' : (IS_MAC ? 'Mac' : process.platform);
const APP_NAME = process.env.CODEX_MINI_APP_NAME || 'Codex Mini';
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.MOBILE_TYPER_TOKEN || crypto.randomBytes(12).toString('base64url');
const RELAY_BASES_RAW = Object.prototype.hasOwnProperty.call(process.env, 'CODEX_MINI_RELAY_BASES')
  ? process.env.CODEX_MINI_RELAY_BASES
  : 'http://47.110.74.238/codex-mini';
const RELAY_BASES = RELAY_BASES_RAW
  .split(',')
  .map(value => value.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const LOCAL_ONLY_MODE = process.env.CODEX_MINI_LOCAL_ONLY === '1';
const BETA_MODE = process.env.CODEX_MINI_BETA === '1';
const LICENSE_API_BASE = (process.env.CODEX_MINI_LICENSE_API_BASE || 'http://47.110.74.238').replace(/\/+$/, '');
const BETA_RELAY_PUBLIC_BASE = (process.env.CODEX_MINI_BETA_RELAY_BASE || 'http://47.110.74.238/codex-mini-beta').replace(/\/+$/, '');
const BETA_TUNNEL_BASE = (process.env.CODEX_MINI_BETA_TUNNEL_BASE || BETA_RELAY_PUBLIC_BASE).replace(/\/+$/, '');
const CODEX_MINI_LICENSE_PUBLIC_KEY_BASE64 = process.env.CODEX_MINI_LICENSE_PUBLIC_KEY_BASE64 || 'ol0nBI8Zkkxe9SguTtIEpZ/UQUbjpGTyTxCRER36i0Y=';
const DIRECT_A1_HOSTS = (process.env.CODEX_MINI_DIRECT_A1_HOSTS || '47.110.74.238,localhost,127.0.0.1,::1').split(',').map(item => item.trim()).filter(Boolean);
ensureNoProxyHosts(DIRECT_A1_HOSTS);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = Number(process.env.CODEX_MINI_MAX_BODY_BYTES || 512 * 1024 * 1024);
const MAX_TEXT_LENGTH = 8000;
const MAX_ATTACHMENTS = Number(process.env.CODEX_MINI_MAX_ATTACHMENTS || 0);
const MAX_ATTACHMENT_BYTES = Number(process.env.CODEX_MINI_MAX_ATTACHMENT_BYTES || 0);
const REMOTE_PROJECT_SSH_TIMEOUT_MS = Math.max(3000, Number(process.env.CODEX_MINI_REMOTE_PROJECT_SSH_TIMEOUT_MS || 12000));
const REMOTE_PROJECT_MAX_ENTRIES = Math.max(20, Math.min(1000, Number(process.env.CODEX_MINI_REMOTE_PROJECT_MAX_ENTRIES || 400)));
const REMOTE_PROJECT_DIR_CACHE_MS = Math.max(0, Number(process.env.CODEX_MINI_REMOTE_PROJECT_DIR_CACHE_MS || 20000));
const BETA_TUNNEL_POLL_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_POLL_MS || 25000);
const BETA_TUNNEL_IDLE_REPOLL_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_IDLE_REPOLL_MS || 25);
const BETA_TUNNEL_JOB_REPOLL_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_JOB_REPOLL_MS || 0);
const BETA_TUNNEL_LOCK_STALE_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_LOCK_STALE_MS || 60000);
const BETA_TUNNEL_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 0 });
const BETA_TUNNEL_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 0 });
const BETA_LOCAL_FORWARD_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8, timeout: 0 });
// 瞬时网络/relay 错误的指数退避区间：单次出错只退避本 worker，0.5s→10s 快速重连
const BETA_TUNNEL_MIN_BACKOFF_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_MIN_BACKOFF_MS || 500);
const BETA_TUNNEL_MAX_BACKOFF_MS = Number(process.env.CODEX_MINI_BETA_TUNNEL_MAX_BACKOFF_MS || 10000);
// P2/P5：本机想要的并发 poll 数 + 是否启用流式回传。实际生效值取 min(本机想要, relay 通过 relayCaps 公告的)。
// 老 relay 不公告 relayCaps → 自动退回单 worker + base64，对老 relay 不会断。
const BETA_TUNNEL_DESIRED_CONCURRENCY = Math.max(1, Math.min(Number(process.env.CODEX_MINI_BETA_TUNNEL_CONCURRENCY) || 4, 16));
const BETA_TUNNEL_STREAM = process.env.CODEX_MINI_BETA_TUNNEL_STREAM !== '0';
const UPLOAD_DIR = path.join(os.tmpdir(), 'codex-mini-uploads');
const UPLOAD_CACHE_RETENTION_MS = Number(process.env.CODEX_MINI_UPLOAD_CACHE_RETENTION_MS || 7 * 24 * 60 * 60 * 1000);
const UPLOAD_CACHE_CLEANUP_INTERVAL_MS = Number(process.env.CODEX_MINI_UPLOAD_CACHE_CLEANUP_INTERVAL_MS || 24 * 60 * 60 * 1000);
const STATE_DIR = process.env.CODEX_MINI_STATE_DIR || path.join(os.homedir(), BETA_MODE ? '.codex-mini-beta' : '.codex-mini');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
// ChatGPT/Codex 26.x can switch between the beta and stable bridge profiles
// without restarting the desktop app.  During that transition the worker may
// read one profile while the desktop sidebar writes the other.  Keep the
// sidebar pin state available from both profile files so the web/mobile view
// cannot silently lose the desktop pins.
function codexMiniStateFileCandidates() {
  // The bridge deliberately overrides USERPROFILE/HOME so Codex session files
  // are read from the currently selected Cockpit Tools account.  The mobile
  // sidebar state, however, belongs to the real Windows profile.  LOCALAPPDATA
  // is not overridden, so use it to recover C:\\Users\\<name> reliably.
  const windowsProfileRoot = IS_WINDOWS && process.env.LOCALAPPDATA
    ? path.resolve(process.env.LOCALAPPDATA, '..', '..')
    : '';
  const candidates = [
    STATE_FILE,
    path.join(os.homedir(), '.codex-mini-beta', 'state.json'),
    path.join(os.homedir(), '.codex-mini', 'state.json'),
    windowsProfileRoot ? path.join(windowsProfileRoot, '.codex-mini-beta', 'state.json') : '',
    windowsProfileRoot ? path.join(windowsProfileRoot, '.codex-mini', 'state.json') : '',
  ];
  return [...new Set(candidates.filter(Boolean).map(file => path.resolve(file)))];
}

function readAuthoritativePinnedThreadIds() {
  const ids = new Set();
  for (const file of codexMiniStateFileCandidates()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const id of Array.isArray(parsed?.pinnedThreadIds) ? parsed.pinnedThreadIds : []) {
        if (isCodexThreadId(id)) ids.add(id);
      }
    } catch {}
  }
  // The desktop sidebar stores its own pin set in .codex-global-state.json.
  // Mirror it here so a profile/account switch cannot make web/mobile lose
  // desktop-pinned conversations when the bridge state is empty.
  for (const file of codexGlobalStateFileCandidates()) {
    const parsed = readJsonObjectFile(file);
    for (const id of Array.isArray(parsed['pinned-thread-ids']) ? parsed['pinned-thread-ids'] : []) {
      if (isCodexThreadId(id)) ids.add(id);
    }
  }
  return ids;
}
// 「本机密码」二次验证：只把密码的 scrypt 哈希 + 随机盐存到这里，绝不存明文；
// 与 state.json 分开存放，避免被 state 的字段白名单清洗掉。
const SECURITY_FILE = path.join(STATE_DIR, 'security.json');
const BETA_TUNNEL_LOCK_FILE = path.join(STATE_DIR, 'beta-tunnel-owner.json');
const GENERATED_IMAGE_DIR = path.join(STATE_DIR, 'generated-images');
const TASK_COMPLETION_NOTIFY_STORE_FILE = path.join(STATE_DIR, 'completion-notifications.json');

function ensureNoProxyHosts(hosts) {
  const items = new Set();
  for (const name of ['NO_PROXY', 'no_proxy']) {
    for (const item of String(process.env[name] || '').split(',')) {
      const trimmed = item.trim();
      if (trimmed) items.add(trimmed);
    }
  }
  for (const host of hosts || []) {
    const trimmed = String(host || '').trim();
    if (trimmed) items.add(trimmed);
  }
  if (!items.size) return;
  const value = [...items].join(',');
  process.env.NO_PROXY = value;
  process.env.no_proxy = value;
}

// ===== 前端资源热更新：从 A1 拉「签名清单」，验签 + 校验每个文件 sha256 后，把新前端
// 覆盖到本地 web-cache，serveStatic 优先用 web-cache，连不上 / 验签失败 / 文件损坏一律回退
// App 内置 public/。只热更前端静态资源（index.html 等），不碰后台逻辑；清单需用配套私钥签名。
// 注意：Windows 默认指向独立频道 codex-mini-web-win（与 Mac 的 codex-mini-web 分开），
// 避免把 Mac 前端包推到 Windows 覆盖掉 Windows 专属前端；该频道未发布时拉取 404 → 始终回退内置 public。 =====
// 前端热更新默认关闭（康总 2026-06-17 决定）：避免「热更前端 + 旧后端」版本错配——
// 依赖新后端接口的前端功能（如 @/斜杠候选菜单、待发送队列）在后端未升级时会调不到接口而报错。
// 统一改为前后端跟随安装包一起更新、永远同版本。需要时可设 CODEX_MINI_WEB_UPDATE=1 临时开。
const WEB_UPDATE_ENABLED = process.env.CODEX_MINI_WEB_UPDATE === '1';
const WEB_UPDATE_MANIFEST_URL = process.env.CODEX_MINI_WEB_UPDATE_URL || 'http://47.110.74.238/codex-mini-web-win/manifest.json';
const WEB_CACHE_DIR = path.join(STATE_DIR, 'web-cache');
const WEB_UPDATE_CHECK_INTERVAL_MS = Number(process.env.CODEX_MINI_WEB_UPDATE_INTERVAL_MS || 6 * 60 * 60 * 1000);
const WEB_UPDATE_SAFE_EXT = new Set(['.html', '.webmanifest', '.css', '.js', '.json', '.png', '.svg', '.ico', '.webp', '.jpg', '.jpeg']);
const WEB_UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAo1D98zCMplyU4IY8eUy2MASgzGYxI+O27YtPqPTyZBc=
-----END PUBLIC KEY-----`;
let WEB_CACHE_VERSION = 0;

function existingDirectory(value) {
  const dir = String(value || '').trim();
  if (!dir) return '';
  try {
    const resolved = path.resolve(dir);
    return fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : '';
  } catch {
    return '';
  }
}

function uniqueExistingDirectories(values) {
  const seen = new Set();
  const dirs = [];
  for (const value of values) {
    const dir = existingDirectory(value);
    if (!dir) continue;
    const key = IS_WINDOWS ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function discoverCodexSwitcherHomeDirs() {
  if (!IS_WINDOWS) return [];
  const roots = [
    path.join(os.homedir(), 'Documents', 'CodexSwitcher', 'profiles'),
    'D:\\Codex\\CodexSwitcher\\profiles',
  ];
  const dirs = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      dirs.push(path.join(root, entry.name, '.codex'));
    }
  }
  return dirs;
}

function resolveNativeUserHomeDirs() {
  const candidates = [];
  if (IS_WINDOWS) {
    // A launcher may point USERPROFILE/HOME at a CodexSwitcher profile while
    // Codex Desktop continues writing live sessions under the real Windows
    // account. Derive that account independently so duplicate session IDs are
    // resolved using the newest actual session file.
    const homeDrivePath = `${process.env.HOMEDRIVE || ''}${process.env.HOMEPATH || ''}`;
    if (homeDrivePath) candidates.push(homeDrivePath);
    for (const appDataDir of [process.env.LOCALAPPDATA, process.env.APPDATA]) {
      if (!appDataDir) continue;
      candidates.push(path.resolve(appDataDir, '..', '..'));
    }
  }
  candidates.push(os.homedir());
  return uniqueExistingDirectories(candidates);
}

function resolveCodexHomeDirs() {
  const envHomes = String(process.env.CODEX_HOME || process.env.CODEX_HOME_DIR || '')
    .split(path.delimiter)
    .map(item => item.trim())
    .filter(Boolean);
  return uniqueExistingDirectories([
    ...envHomes,
    ...resolveNativeUserHomeDirs().map(dir => path.join(dir, '.codex')),
    ...discoverCodexSwitcherHomeDirs(),
  ]);
}

const CODEX_HOME_DIRS = resolveCodexHomeDirs();
const CODEX_SESSIONS_DIRS = uniqueExistingDirectories(CODEX_HOME_DIRS.map(dir => path.join(dir, 'sessions')));
const CODEX_SESSION_INDEX_FILES = CODEX_HOME_DIRS.map(dir => path.join(dir, 'session_index.jsonl')).filter(file => {
  try { return fs.existsSync(file) && fs.statSync(file).isFile(); } catch { return false; }
});
const CODEX_SESSIONS_DIR = CODEX_SESSIONS_DIRS[0] || path.join(os.homedir(), '.codex', 'sessions');
const CODEX_SESSION_INDEX = CODEX_SESSION_INDEX_FILES[0] || path.join(os.homedir(), '.codex', 'session_index.jsonl');
const CODEX_DESKTOP_LOGS_DIR = process.env.CODEX_DESKTOP_LOGS_DIR || (
  IS_MAC
    ? path.join(os.homedir(), 'Library', 'Logs', 'com.openai.codex')
    : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Codex', 'logs')
);
const CODEX_SESSION_TAIL_BYTES = 5 * 1024 * 1024;
const CODEX_ACTIVITY_TAIL_BYTES = 512 * 1024;
const CODEX_ACTIVITY_LOOKBACK_BYTES = CODEX_SESSION_TAIL_BYTES;
const CODEX_RUNTIME_STALE_MS = 2 * 60 * 60 * 1000;
const CODEX_HISTORY_TAIL_BYTES = 128 * 1024 * 1024;
const CODEX_TITLE_SCAN_BYTES = 12 * 1024 * 1024;
const MAX_HISTORY_MESSAGES = 120;
const GUI_FAILURE_REPORT_LIMIT = 80;
const GUI_FAILURE_LOG_SCAN_BYTES = 2 * 1024 * 1024;
const GUI_FAILURE_LOG_RECENT_MS = 15 * 60 * 1000;
const RECENT_SEND_TTL_MS = 5 * 60 * 1000;
const TASK_COMPLETION_NOTIFY_POLL_MS = Number(process.env.CODEX_MINI_TASK_COMPLETION_NOTIFY_POLL_MS || 4000);
const TASK_COMPLETION_NOTIFY_SCAN_LIMIT = Number(process.env.CODEX_MINI_TASK_COMPLETION_NOTIFY_SCAN_LIMIT || 240);
const TASK_COMPLETION_NOTIFY_RECENT_MS = Number(process.env.CODEX_MINI_TASK_COMPLETION_NOTIFY_RECENT_MS || 7 * 24 * 60 * 60 * 1000);
const CODEX_THREAD_SYNC_FRESH_MS = 5000;
const CODEX_CDP_THREAD_SETTLE_MS = 560;
const CODEX_CDP_ACTIVE_THREAD_SETTLE_MS = Number(process.env.CODEX_MINI_CDP_ACTIVE_THREAD_SETTLE_MS || 140);
const CODEX_COMMAND_SETTLE_MS = 180;
const CODEX_CDP_HOST = process.env.CODEX_MINI_CDP_HOST || 'localhost';
const CODEX_CDP_PORT = Number(process.env.CODEX_MINI_CDP_PORT || 39252);
// 连接 CDP 时按候选端口自动探测：默认含桥接端口、Codex++ 端口，以及新版 ChatGPT/Codex 常用端口。
// 可用 CODEX_MINI_CDP_PORTS（逗号分隔）覆盖。注意这只影响“连接哪个已运行的 Codex”，我们自己拉起 Codex 仍用 CODEX_CDP_PORT。
const CODEX_CDP_PORT_CANDIDATES = (() => {
  const fromEnv = String(process.env.CODEX_MINI_CDP_PORTS || '')
    .split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
  return [...new Set(fromEnv.length ? fromEnv : [CODEX_CDP_PORT, 39253, 39252, 9229, 50598])];
})();
let codexCdpActivePort = 0; // 最近一次成功连上的端口，下轮优先尝试，全部失败后清空
const CODEX_CDP_TIMEOUT_MS = Number(process.env.CODEX_MINI_CDP_TIMEOUT_MS || 45000);
const CONTROLLED_CODEX_ABNORMAL_CODE = 'CONTROLLED_CODEX_ABNORMAL';
const CONTROLLED_CODEX_ABNORMAL_MESSAGE = '受控 Codex 异常，请在电脑界面打开受控 Codex';
const NORMAL_CODEX_EXECUTABLE_PATH = process.env.CODEX_DESKTOP_EXECUTABLE_PATH || (
  IS_WINDOWS
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'ChatGPT', 'ChatGPT.exe')
    : '/Applications/Codex.app/Contents/MacOS/Codex'
);
const CODEX_PLUS_APP_PATH_FRAGMENT = '/Applications/Codex Plus.app/';
const CODEX_MINI_APP_PATH_FRAGMENT = '/Applications/Codex Mini.app/';
const SUPPORTS_KEEP_AWAKE = (IS_MAC && fs.existsSync('/usr/bin/caffeinate')) || IS_WINDOWS;
const ENABLE_A1_TUNNEL = process.env.CODEX_MINI_DISABLE_A1_TUNNEL !== '1';
const ENABLE_TASK_COMPLETION_IMESSAGE = IS_MAC && process.env.CODEX_MINI_DISABLE_IMESSAGE_NOTIFY !== '1';
const CODEX_SESSION_FILE_CACHE_MS = 1200;
const CODEX_THREAD_LIST_CACHE_MS = 1200;
const CODEX_PROJECT_ORDER_CACHE_MS = 2500;
const CODEX_REMOTE_THREAD_LIST_CACHE_MS = Number(process.env.CODEX_MINI_REMOTE_THREAD_LIST_CACHE_MS || 15000);
const CODEX_REMOTE_THREAD_LIST_FAILURE_CACHE_MS = Number(process.env.CODEX_MINI_REMOTE_THREAD_LIST_FAILURE_CACHE_MS || 60000);
const CODEX_ACCOUNT_SCOPE_STALE_MS = Number(process.env.CODEX_MINI_ACCOUNT_SCOPE_STALE_MS || 10 * 60 * 1000);
const CODEX_REMOTE_HISTORY_TIMEOUT_MS = Number(process.env.CODEX_MINI_REMOTE_HISTORY_TIMEOUT_MS || 12000);
const ENABLE_REMOTE_SSH_HOST_THREAD_SCAN = process.env.CODEX_MINI_REMOTE_SSH_HOST_THREAD_SCAN === '1';
const CODEX_HISTORY_INITIAL_TAIL_BYTES = 8 * 1024 * 1024;
const COMMON_MODEL_TARGETS = {
  'official-5.6-sol': { id: 'gpt-5.6-sol', version: '5.6-sol', source: 'official', label: '5.6 Sol', displayName: '5.6 Sol' },
  'official-5.6-terra': { id: 'gpt-5.6-terra', version: '5.6-terra', source: 'official', label: '5.6 Terra', displayName: '5.6 Terra' },
  'official-5.6-luna': { id: 'gpt-5.6-luna', version: '5.6-luna', source: 'official', label: '5.6 Luna', displayName: '5.6 Luna' },
  'official-5.5': { id: 'gpt-5.5', version: '5.5', source: 'official', label: '5.5', displayName: 'GPT-5.5' },
  'official-5.4': { id: 'gpt-5.4', version: '5.4', source: 'official', label: '5.4', displayName: 'GPT-5.4' },
  'official-5.4-mini': { id: 'gpt-5.4-mini', version: '5.4-mini', source: 'official', label: '5.4 Mini', displayName: '5.4 Mini' },
  'official-5.3-codex': { id: 'gpt-5.3-codex', version: '5.3', source: 'official', label: '5.3', displayName: 'GPT-5.3-Codex' },
  'official-5.2': { id: 'gpt-5.2', version: '5.2', source: 'official', label: '5.2', displayName: 'GPT-5.2' },
  'relay-5.5': { id: 'aimami_relay_7b88c03bae', version: '5.5', source: 'relay', label: '5.5', displayName: 'LR_5.5（中转）' },
  'relay-5.4': { id: 'aimami_relay_5a4253ddfa', version: '5.4', source: 'relay', label: '5.4', displayName: 'LR_5.4（中转）' },
  'relay-v2.5': { id: 'aimami_relay_39b7fb759d', version: 'v2.5', source: 'relay', label: 'V2.5', displayName: 'mimo-v2.5（中转）' },
  'relay-v2.5-pro': { id: 'aimami_relay_4a00ce000d', version: 'v2.5-pro', source: 'relay', label: 'V2.5 Pro', displayName: 'mimo-v2.5-pro（中转）' },
  'relay-v4': { id: 'aimami_relay_44e0f92761', version: 'v4', source: 'relay', label: 'V4', displayName: 'deepseek-v4-flash（中转）' },
  'relay-v4-pro': { id: 'aimami_relay_2496da78eb', version: 'v4-pro', source: 'relay', label: 'V4 Pro', displayName: 'deepseek-v4-pro（中转）' },
};

const PERMISSION_MODE_TARGETS = {
  request: { key: 'request', label: '请求批准', displayName: '请求批准', aliases: ['请求批准', '请求审批', 'Ask for approval', 'Ask'] },
  auto: { key: 'auto', label: '替我审批', displayName: '替我审批', aliases: ['替我审批', '自动审批', 'Auto', 'Suggest'] },
  full: { key: 'full', label: '完全访问权限', displayName: '完全访问权限', aliases: ['完全访问权限', '完全访问', 'Full access'] },
  custom: { key: 'custom', label: '自定义 (config.toml)', displayName: '自定义 (config.toml)', aliases: ['自定义 (config.toml)', '自定义', 'config.toml', 'Custom'] },
};
const REASONING_MODE_TARGETS = {
  low: { key: 'low', value: 'low', label: '低', displayName: '低' },
  medium: { key: 'medium', value: 'medium', label: '中', displayName: '中' },
  high: { key: 'high', value: 'high', label: '高', displayName: '高' },
  xhigh: { key: 'xhigh', value: 'xhigh', label: '超高', displayName: '超高' },
};
const SPEED_MODE_TARGETS = {
  standard: { key: 'standard', label: '标准', displayName: '标准', aliases: ['标准', 'Standard', 'Normal'] },
  fast: { key: 'fast', label: '快速', displayName: '快速', aliases: ['快速', 'Fast'] },
};
const recentSendRequests = new Map();
const composerDraftAttachmentCache = new Map();
const recentSendFingerprints = new Map();
const windowsUiaSendRuns = new Map();
const WINDOWS_UIA_SEND_RUNS_FILE = path.join(__dirname, '.runtime', 'windows-uia-send-runs.json');
try {
  const saved = JSON.parse(fs.readFileSync(WINDOWS_UIA_SEND_RUNS_FILE, 'utf8'));
  const cutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;
  for (const [threadId, runs] of Object.entries(saved?.threads || {})) {
    if (!isCodexThreadId(threadId) || !Array.isArray(runs)) continue;
    const kept = runs.filter(item => item && Number(item.createdAt) >= cutoff).slice(-500);
    if (kept.length) windowsUiaSendRuns.set(threadId, kept);
  }
} catch {}
// Keep the dedupe window short: it covers an automatic retry/reconnect without
// blocking a user who intentionally sends the same text again later.
const RECENT_SEND_FINGERPRINT_TTL_MS = 15 * 1000;
let lastCodexThreadActivation = { threadId: '', at: 0 };
let codexSessionFilesCache = { at: 0, files: [] };
let threadIndexCache = { mtimeMs: 0, size: 0, byId: null };
const sessionMetaCache = new Map();
const firstUserMessageCache = new Map();
const firstUserMessageAtCache = new Map();
const latestUserMessageAtCache = new Map();
const runtimeSummaryCache = new Map();
const codexThreadListCache = new Map();
let codexCurrentAccountThreadScopeCache = { at: 0, scope: null };
let codexCurrentAccountThreadScopeInFlight = null;
let lastGoodCodexAccountThreadScope = { at: 0, scope: null };
let modelCatalogCache = { mtimeMs: -1, path: '', models: null };
let keepAwakeProcess = null;
let keepAwakeStartedAt = '';
let keepAwakeUserActiveTimer = null;
let keepAwakeUserActiveProcess = null;
let cdpTitleStatusRefreshInFlight = false;
let cdpTitleStatusLastAt = 0;
let cdpTitleStatusWatcherStarted = false;
let cdpTitleStatusWatcherBusy = false;
let cdpTitleStatusLastRequestId = '';
let cdpTitleStatusLastOpenAppRequestId = '';
let codexProjectOrderCache = { at: 0, projects: [] };
let codexRemoteSidebarThreadCache = { at: 0, threads: [] };
const remoteThreadMetaCache = new Map();
const remoteSessionFileCache = new Map();
const remoteHostThreadListCache = new Map();
let taskCompletionNotifyTimer = null;
let taskCompletionNotifyStartedAt = 0;
let taskCompletionNotifyBusy = false;
const taskCompletionNotifyInFlight = new Set();

function fileCacheSignature(stat) {
  return stat ? `${stat.size}:${stat.mtimeMs}` : '';
}

function boundedSet(map, key, value, limit = 300) {
  if (map.size >= limit && !map.has(key)) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
  return value;
}

function invalidateCodexThreadListCache() {
  codexThreadListCache.clear();
}

// 只用于只读 CDP DOM 读取：短 TTL 合并手机/平板多页面的高频轮询，任何 POST 操作后整体失效
const cdpReadMicroCache = new Map();

function invalidateCdpReadMicroCache() {
  cdpReadMicroCache.clear();
}

function cdpReadShared(key, ttlMs, reader) {
  const now = Date.now();
  const entry = cdpReadMicroCache.get(key);
  if (entry) {
    if (entry.promise) return entry.promise;
    if (now - entry.at <= ttlMs) return Promise.resolve(entry.value);
  }
  const promise = Promise.resolve()
    .then(reader)
    .then(value => {
      boundedSet(cdpReadMicroCache, key, { at: Date.now(), value }, 60);
      return value;
    })
    .catch(error => {
      cdpReadMicroCache.delete(key);
      throw error;
    });
  boundedSet(cdpReadMicroCache, key, { at: now, promise }, 60);
  return promise;
}

function invalidateCodexThreadDiscoveryCaches(options = {}) {
  invalidateCodexThreadListCache();
  codexCurrentAccountThreadScopeCache = { at: 0, scope: null };
  // 保留失败退避标记，force 刷新不应让刚失联的 SSH 主机每轮都重新等连接超时
  for (const [key, entry] of remoteHostThreadListCache) {
    if (!entry || !entry.failed) remoteHostThreadListCache.delete(key);
  }
  if (!options.deep) return;
  codexSessionFilesCache = { at: 0, files: [] };
  threadIndexCache = { mtimeMs: 0, size: 0, byId: null };
  sessionMetaCache.clear();
  firstUserMessageCache.clear();
  firstUserMessageAtCache.clear();
  runtimeSummaryCache.clear();
}

function isKeepAwakeActive() {
  return Boolean(keepAwakeProcess && keepAwakeProcess.exitCode === null && !keepAwakeProcess.killed);
}

function isKeepAwakeDesired() {
  return Boolean(readCodexMiniState().keepAwakeDesired);
}

function setKeepAwakeDesired(enabled) {
  const state = readCodexMiniState();
  return writeCodexMiniState({ ...state, keepAwakeDesired: Boolean(enabled) });
}

function ensureKeepAwakeDesired() {
  if (!BETA_MODE || !SUPPORTS_KEEP_AWAKE || !isKeepAwakeDesired() || isKeepAwakeActive()) return;
  try {
    startKeepAwake({ persist: false });
  } catch (error) {
    console.warn('Codex Mini failed to restore keep-awake:', error?.message || error);
  }
}

function keepAwakeStatus() {
  ensureKeepAwakeDesired();
  const enabled = isKeepAwakeActive();
  return {
    enabled,
    available: SUPPORTS_KEEP_AWAKE,
    desired: isKeepAwakeDesired(),
    startedAt: enabled ? keepAwakeStartedAt : '',
    command: SUPPORTS_KEEP_AWAKE ? (IS_WINDOWS ? 'SetThreadExecutionState display+system required loop' : 'caffeinate -dims + caffeinate -u -t 86400') : '',
    prevents: IS_WINDOWS
      ? ['system-idle-sleep', 'display-idle-sleep']
      : [
          'system-idle-sleep',
          'display-idle-sleep',
          'system-sleep-on-ac-power',
          'disk-idle-sleep',
          'screen-saver-by-user-active-assertion',
        ],
  };
}

function isKeepAwakeUserActiveActive() {
  return Boolean(keepAwakeUserActiveProcess && keepAwakeUserActiveProcess.exitCode === null && !keepAwakeUserActiveProcess.killed);
}

function startKeepAwakeUserActiveAssertion(caffeinatePath = '/usr/bin/caffeinate') {
  if (!isKeepAwakeActive()) return;
  if (isKeepAwakeUserActiveActive()) return;
  const child = spawn(caffeinatePath, ['-u', '-t', '86400'], { stdio: 'ignore' });
  keepAwakeUserActiveProcess = child;
  child.on('exit', () => {
    if (keepAwakeUserActiveProcess === child) keepAwakeUserActiveProcess = null;
  });
  child.on('error', () => {
    if (keepAwakeUserActiveProcess === child) keepAwakeUserActiveProcess = null;
  });
}

function startKeepAwakeUserActivePulse(caffeinatePath = '/usr/bin/caffeinate') {
  if (keepAwakeUserActiveTimer) return;
  startKeepAwakeUserActiveAssertion(caffeinatePath);
  keepAwakeUserActiveTimer = setInterval(() => startKeepAwakeUserActiveAssertion(caffeinatePath), 30000);
  keepAwakeUserActiveTimer.unref?.();
}

function stopKeepAwakeUserActivePulse() {
  if (keepAwakeUserActiveTimer) clearInterval(keepAwakeUserActiveTimer);
  keepAwakeUserActiveTimer = null;
  const child = keepAwakeUserActiveProcess;
  keepAwakeUserActiveProcess = null;
  if (child && child.exitCode === null && !child.killed) {
    try { child.kill('SIGTERM'); } catch {}
  }
}

function startKeepAwake(options = {}) {
  if (options.persist !== false) setKeepAwakeDesired(true);
  if (isKeepAwakeActive()) return keepAwakeStatus();
  if (!SUPPORTS_KEEP_AWAKE) {
    const error = new Error('这台 Mac 没有找到 caffeinate，无法阻止休眠。');
    error.code = 'CAFFEINATE_NOT_FOUND';
    throw error;
  }
  let child;
  if (IS_WINDOWS) {
    const script = [
      'Add-Type -TypeDefinition @\'',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public static class CodexMiniPower {',
      '  [DllImport("kernel32.dll", SetLastError=true)]',
      '  public static extern uint SetThreadExecutionState(uint esFlags);',
      '}',
      '\'@',
      '$flags = [uint32]2147483651',
      'while ($true) {',
      '  [CodexMiniPower]::SetThreadExecutionState($flags) | Out-Null',
      '  Start-Sleep -Seconds 25',
      '}',
    ].join('\n');
    child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    const caffeinatePath = '/usr/bin/caffeinate';
    child = spawn(caffeinatePath, ['-dims'], { stdio: 'ignore' });
    startKeepAwakeUserActivePulse(caffeinatePath);
  }
  keepAwakeProcess = child;
  keepAwakeStartedAt = new Date().toISOString();
  child.on('exit', () => {
    if (keepAwakeProcess === child) {
      keepAwakeProcess = null;
      keepAwakeStartedAt = '';
      stopKeepAwakeUserActivePulse();
    }
  });
  child.on('error', () => {
    if (keepAwakeProcess === child) {
      keepAwakeProcess = null;
      keepAwakeStartedAt = '';
      stopKeepAwakeUserActivePulse();
    }
  });
  return keepAwakeStatus();
}

function stopKeepAwake(options = {}) {
  if (options.persist !== false) setKeepAwakeDesired(false);
  const child = keepAwakeProcess;
  keepAwakeProcess = null;
  keepAwakeStartedAt = '';
  stopKeepAwakeUserActivePulse();
  if (child && child.exitCode === null && !child.killed) {
    if (IS_WINDOWS) {
      try {
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {
        try { child.kill('SIGTERM'); } catch {}
      }
    } else {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
  return keepAwakeStatus();
}

function cleanupKeepAwake() {
  stopKeepAwake({ persist: false });
}

function readCodexConfigText() {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
  } catch {
    return '';
  }
}

function tomlStringValue(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = text.match(new RegExp(`^\\s*${escaped}\\s*=\\s*"([^"]*)"\\s*$`, 'm'));
  return match ? match[1] : '';
}

function labelFromModelName(name = '') {
  const text = String(name || '').trim();
  if (!text) return '';
  if (/mini/i.test(text)) return 'mini';
  const versionMatch = text.match(/(?:^|[^0-9A-Za-z])(5\.\d+)(?!\d)/);
  if (versionMatch) return versionMatch[1];
  return text
    .replace(/[（(].*?[）)]/g, '')
    .replace(/^GPT-/i, '')
    .replace(/^gpt-/i, '')
    .replace(/^codex-/i, '')
    .trim() || text;
}

function modelSourceFromIdOrName(id = '', displayName = '') {
  const text = `${id} ${displayName}`.trim();
  if (/^gpt-/i.test(String(id || '').trim()) || /^GPT-?/i.test(String(displayName || '').trim())) return 'official';
  if (/中转|LR_|CX_|mimo|deepseek|aimami_relay/i.test(text)) return 'relay';
  return 'local';
}

function modelVersionFromIdOrName(id = '', displayName = '') {
  const displayText = String(displayName || '').trim();
  const idText = String(id || '').trim();
  const text = `${displayText} ${idText}`.trim();
  if (/mini/i.test(displayText) || /mini/i.test(idText)) return 'mini';
  const versionMatch = displayText.match(/(?:^|[^0-9A-Za-z])(5\.\d+)(?!\d)/)
    || idText.match(/(?:^|[^0-9A-Za-z])(5\.\d+)(?!\d)/);
  if (versionMatch) return versionMatch[1];
  if (/v?2\.5.*pro/i.test(displayText)) return 'v2.5-pro';
  if (/v?2\.5/i.test(displayText)) return 'v2.5';
  if (/(?:^|[^0-9A-Za-z])v?4(?:[^0-9A-Za-z].*pro|$)/i.test(displayText)) return 'v4-pro';
  if (/(?:^|[^0-9A-Za-z])v?4(?![0-9A-Za-z])/i.test(displayText)) return 'v4';
  return '';
}

function normalizeModelOption(row = {}) {
  const id = String(row.slug || row.id || row.model || '').trim();
  if (!id) return null;
  const displayName = String(row.display_name || row.name || row.label || id).trim();
  const source = modelSourceFromIdOrName(id, displayName);
  const version = modelVersionFromIdOrName(id, displayName);
  return {
    key: id,
    id,
    label: labelFromModelName(displayName || id),
    displayName: displayName || id,
    source,
    version,
  };
}

function readModelCatalogOptions() {
  const configText = readCodexConfigText();
  const catalogPath = tomlStringValue(configText, 'model_catalog_json');
  const resolvedPath = catalogPath.startsWith('~') ? path.join(os.homedir(), catalogPath.slice(1)) : catalogPath;
  const fallback = () => {
    const current = tomlStringValue(configText, 'model');
    return current ? [{ key: current, id: current, label: labelFromModelName(current), displayName: current, source: 'local' }] : [];
  };
  if (!resolvedPath) return fallback();
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return fallback();
  }
  if (modelCatalogCache.models && modelCatalogCache.path === resolvedPath && modelCatalogCache.mtimeMs === stat.mtimeMs) {
    return modelCatalogCache.models;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    const models = (Array.isArray(parsed.models) ? parsed.models : [])
      .filter(row => row && row.visibility !== 'hide')
      .map(normalizeModelOption)
      .filter(Boolean);
    modelCatalogCache = { path: resolvedPath, mtimeMs: stat.mtimeMs, models };
    return models.length ? models : fallback();
  } catch {
    return fallback();
  }
}

function findModelOption(id = '') {
  const targetId = String(id || '').trim();
  if (!targetId) return null;
  return readModelCatalogOptions().find(item => item.id === targetId || item.key === targetId || item.displayName === targetId || item.label === targetId) || null;
}

const TOP_CONTROL_KEYS = ['context', 'newThread', 'permission', 'reasoning', 'model', 'route'];
const REQUIRED_TOP_CONTROL_KEYS = new Set();

function defaultTopControlsSettings() {
  return {
    order: [...TOP_CONTROL_KEYS],
    visible: Object.fromEntries(TOP_CONTROL_KEYS.map(key => [key, true])),
  };
}

function normalizeTopControlsSettings(value = {}) {
  const defaults = defaultTopControlsSettings();
  const source = value && typeof value === 'object' ? value : {};
  const order = [];
  for (const key of Array.isArray(source.order) ? source.order : []) {
    if (TOP_CONTROL_KEYS.includes(key) && !order.includes(key)) order.push(key);
  }
  for (const key of defaults.order) {
    if (!order.includes(key)) order.push(key);
  }
  const visibleSource = source.visible && typeof source.visible === 'object' ? source.visible : {};
  const visible = {};
  for (const key of TOP_CONTROL_KEYS) {
    visible[key] = REQUIRED_TOP_CONTROL_KEYS.has(key)
      ? true
      : (typeof visibleSource[key] === 'boolean' ? visibleSource[key] : defaults.visible[key]);
  }
  return { order, visible };
}

function normalizeProjectSortMode(value) {
  return value === 'codex' ? 'codex' : 'recent';
}

function defaultAppearanceSettings() {
  return {
    colorFlowEnabled: true,
    signatureColorEnabled: true,
    signatureEnabled: true,
    signatureText: '',
    projectSortMode: 'recent',
    theme: 'light',
    topControls: defaultTopControlsSettings(),
  };
}

function defaultTaskCompletionNotifySettings() {
  return {
    enabled: false,
    channel: 'imessage',
    recipient: '',
  };
}

function normalizeTaskCompletionNotifySettings(value = {}) {
  const defaults = defaultTaskCompletionNotifySettings();
  const source = value && typeof value === 'object' ? value : {};
  const channel = String(source.channel || defaults.channel).trim().toLowerCase();
  return {
    enabled: source.enabled === true,
    channel: channel === 'imessage' ? 'imessage' : defaults.channel,
    recipient: typeof source.recipient === 'string' ? source.recipient.trim().slice(0, 120) : defaults.recipient,
  };
}

function normalizeAppearanceSettings(value = {}) {
  const defaults = defaultAppearanceSettings();
  const source = value && typeof value === 'object' ? value : {};
  const signatureText = typeof source.signatureText === 'string' ? source.signatureText.trim().slice(0, 80) : defaults.signatureText;
  return {
    colorFlowEnabled: typeof source.colorFlowEnabled === 'boolean' ? source.colorFlowEnabled : defaults.colorFlowEnabled,
    signatureColorEnabled: typeof source.signatureColorEnabled === 'boolean' ? source.signatureColorEnabled : defaults.signatureColorEnabled,
    signatureEnabled: typeof source.signatureEnabled === 'boolean' ? source.signatureEnabled : defaults.signatureEnabled,
    signatureText,
    projectSortMode: normalizeProjectSortMode(source.projectSortMode || defaults.projectSortMode),
    theme: source.theme === 'light' ? 'light' : 'dark',
    topControls: normalizeTopControlsSettings(source.topControls),
  };
}

function currentAppearanceSettings() {
  return normalizeAppearanceSettings(readCodexMiniState().appearanceSettings);
}

function emptyCodexMiniState() {
  return {
    pinnedThreadIds: [],
    archivedThreadIds: [],
    titleOverrides: {},
    guiFailureReports: {},
    activeThreadId: '',
    activeThreadSource: '',
    activeThreadTitle: '',
    activeThreadUpdatedAt: '',
    syncRevision: 0,
    codexMiniDeviceId: '',
    codexMiniLicenseToken: '',
    codexMiniLicenseActivatedAt: '',
    keepAwakeDesired: false,
    remoteThreadHosts: [],
    appearanceSettings: defaultAppearanceSettings(),
    taskCompletionNotify: defaultTaskCompletionNotifySettings(),
  };
}

function readCodexMiniState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const normalized = {
      pinnedThreadIds: Array.isArray(parsed.pinnedThreadIds) ? parsed.pinnedThreadIds.filter(isCodexThreadId) : [],
      archivedThreadIds: Array.isArray(parsed.archivedThreadIds) ? parsed.archivedThreadIds.filter(isCodexThreadId) : [],
      titleOverrides: parsed.titleOverrides && typeof parsed.titleOverrides === 'object' ? parsed.titleOverrides : {},
      guiFailureReports: normalizeGuiFailureReports(parsed.guiFailureReports),
      activeThreadId: isCodexThreadId(parsed.activeThreadId) ? parsed.activeThreadId : '',
      activeThreadSource: typeof parsed.activeThreadSource === 'string' ? parsed.activeThreadSource : '',
      activeThreadTitle: typeof parsed.activeThreadTitle === 'string' ? parsed.activeThreadTitle : '',
      activeThreadUpdatedAt: typeof parsed.activeThreadUpdatedAt === 'string' ? parsed.activeThreadUpdatedAt : '',
      syncRevision: Number.isFinite(Number(parsed.syncRevision)) ? Number(parsed.syncRevision) : 0,
      codexMiniDeviceId: typeof parsed.codexMiniDeviceId === 'string' ? parsed.codexMiniDeviceId : '',
      codexMiniLicenseToken: typeof parsed.codexMiniLicenseToken === 'string' ? parsed.codexMiniLicenseToken : '',
      codexMiniLicenseActivatedAt: typeof parsed.codexMiniLicenseActivatedAt === 'string' ? parsed.codexMiniLicenseActivatedAt : '',
      keepAwakeDesired: parsed.keepAwakeDesired === true,
      remoteThreadHosts: normalizeRemoteThreadHosts(parsed.remoteThreadHosts),
      appearanceSettings: normalizeAppearanceSettings(parsed.appearanceSettings),
      taskCompletionNotify: normalizeTaskCompletionNotifySettings(parsed.taskCompletionNotify),
    };
    if ('codexMiniRemoteAdminToken' in parsed || 'codexMiniRemoteAdminTokenCreatedAt' in parsed) {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true });
        fs.writeFileSync(STATE_FILE, `${JSON.stringify(normalized, null, 2)}
`, 'utf8');
      } catch {}
    }
    return normalized;
  } catch {
    return emptyCodexMiniState();
  }
}

function writeCodexMiniState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const normalized = {
    pinnedThreadIds: [...new Set((state.pinnedThreadIds || []).filter(isCodexThreadId))],
    archivedThreadIds: [...new Set((state.archivedThreadIds || []).filter(isCodexThreadId))],
    titleOverrides: state.titleOverrides && typeof state.titleOverrides === 'object' ? state.titleOverrides : {},
    guiFailureReports: normalizeGuiFailureReports(state.guiFailureReports),
    activeThreadId: isCodexThreadId(state.activeThreadId) ? state.activeThreadId : '',
    activeThreadSource: typeof state.activeThreadSource === 'string' ? state.activeThreadSource : '',
    activeThreadTitle: typeof state.activeThreadTitle === 'string' ? state.activeThreadTitle : '',
    activeThreadUpdatedAt: typeof state.activeThreadUpdatedAt === 'string' ? state.activeThreadUpdatedAt : '',
    syncRevision: Number.isFinite(Number(state.syncRevision)) ? Number(state.syncRevision) : 0,
    codexMiniDeviceId: typeof state.codexMiniDeviceId === 'string' ? state.codexMiniDeviceId : '',
    codexMiniLicenseToken: typeof state.codexMiniLicenseToken === 'string' ? state.codexMiniLicenseToken : '',
    codexMiniLicenseActivatedAt: typeof state.codexMiniLicenseActivatedAt === 'string' ? state.codexMiniLicenseActivatedAt : '',
    keepAwakeDesired: state.keepAwakeDesired === true,
    remoteThreadHosts: normalizeRemoteThreadHosts(state.remoteThreadHosts),
    appearanceSettings: normalizeAppearanceSettings(state.appearanceSettings),
    taskCompletionNotify: normalizeTaskCompletionNotifySettings(state.taskCompletionNotify),
  };
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  // Keep only the lightweight pin list mirrored between stable/beta profiles.
  // The rest of each profile (license, appearance, remote hosts, etc.) stays
  // isolated so switching accounts/devices cannot overwrite its credentials.
  for (const mirrorFile of codexMiniStateFileCandidates()) {
    if (path.resolve(mirrorFile) === path.resolve(STATE_FILE) || !fs.existsSync(mirrorFile)) continue;
    try {
      const mirror = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
      if (!mirror || typeof mirror !== 'object') continue;
      mirror.pinnedThreadIds = normalized.pinnedThreadIds;
      fs.writeFileSync(mirrorFile, `${JSON.stringify(mirror, null, 2)}\n`, 'utf8');
    } catch {}
  }
  invalidateCodexThreadListCache();
  return normalized;
}

function updateCodexMiniActiveThread(threadId, source = 'bridge', extras = {}) {
  const id = isCodexThreadId(threadId) ? threadId : '';
  const state = readCodexMiniState();
  const previousId = isCodexThreadId(state.activeThreadId) ? state.activeThreadId : '';
  const previousTitle = String(state.activeThreadTitle || '').trim();
  const nextTitle = typeof extras.title === 'string'
    ? String(extras.title || '').trim().slice(0, 240)
    : previousTitle;
  const nextSource = typeof source === 'string' && source.trim() ? source.trim() : 'bridge';
  const same = previousId === id
    && String(state.activeThreadSource || '') === nextSource
    && previousTitle === nextTitle;
  if (same && !extras.force) return state;
  state.activeThreadId = id;
  state.activeThreadSource = nextSource;
  state.activeThreadTitle = nextTitle;
  state.activeThreadUpdatedAt = new Date().toISOString();
  state.syncRevision = (Number(state.syncRevision) || 0) + 1;
  return writeCodexMiniState(state);
}

function touchCodexMiniSyncRevision(extra = {}) {
  const state = readCodexMiniState();
  state.syncRevision = (Number(state.syncRevision) || 0) + 1;
  if (typeof extra.activeThreadId !== 'undefined') {
    state.activeThreadId = isCodexThreadId(extra.activeThreadId) ? extra.activeThreadId : '';
  }
  if (typeof extra.activeThreadSource === 'string') {
    state.activeThreadSource = extra.activeThreadSource;
  }
  if (typeof extra.activeThreadTitle === 'string') {
    state.activeThreadTitle = extra.activeThreadTitle.trim().slice(0, 240);
  }
  if (typeof extra.activeThreadUpdatedAt === 'string') {
    state.activeThreadUpdatedAt = extra.activeThreadUpdatedAt;
  } else if (extra.activeThreadId) {
    state.activeThreadUpdatedAt = new Date().toISOString();
  }
  return writeCodexMiniState(state);
}


function base64UrlDecode(value = '') {
  let base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
  base64 += '='.repeat((4 - base64.length % 4) % 4);
  return Buffer.from(base64, 'base64');
}

function getCodexMiniDeviceId() {
  const state = readCodexMiniState();
  if (state.codexMiniDeviceId) return state.codexMiniDeviceId;
  state.codexMiniDeviceId = crypto.randomUUID();
  writeCodexMiniState(state);
  return state.codexMiniDeviceId;
}



function ed25519PublicKeyFromRawBase64(rawBase64) {
  const raw = Buffer.from(rawBase64 || '', 'base64');
  if (raw.length !== 32) return null;
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return crypto.createPublicKey({ key: Buffer.concat([prefix, raw]), format: 'der', type: 'spki' });
}

function verifyCodexMiniLicenseToken(token = '') {
  const normalized = String(token || '').replace(/\s+/g, '');
  const parts = normalized.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const key = ed25519PublicKeyFromRawBase64(CODEX_MINI_LICENSE_PUBLIC_KEY_BASE64);
    if (!key) return null;
    const ok = crypto.verify(null, Buffer.from(parts[0], 'utf8'), key, base64UrlDecode(parts[1]));
    if (!ok) return null;
    return JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
  } catch {
    return null;
  }
}

function codexMiniEntitlementFromToken(token = '', deviceId = getCodexMiniDeviceId()) {
  const payload = verifyCodexMiniLicenseToken(token);
  if (!payload || payload.product !== 'codex-mini') return { active: false, reason: 'NO_LICENSE' };
  if (payload.deviceId && payload.deviceId !== deviceId) return { active: false, reason: 'DEVICE_MISMATCH', payload };
  const expiresAt = payload.expiresAt || '';
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) return { active: false, reason: 'EXPIRED', payload };
  return { active: true, reason: '', plan: payload.plan || 'unknown', expiresAt, limits: payload.limits || {}, payload };
}

function codexMiniLimitsForPlan(plan = '') {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const bytes = plan === 'trial' ? 200 * mb : plan === 'monthly' ? 2 * gb : plan === 'quarterly' ? 6 * gb : (plan === 'annual' || plan === 'lifetime') ? 24 * gb : 0;
  return { bytes, maxImageBytes: 5 * mb, maxRequestBytes: 20 * mb, imageHourlyLimit: 10, imageDailyLimit: 50 };
}

function currentCodexMiniEntitlement() {
  const state = readCodexMiniState();
  const deviceId = getCodexMiniDeviceId();
  const token = state.codexMiniLicenseToken || '';
  const entitlement = codexMiniEntitlementFromToken(token, deviceId);
  return { deviceId, token: entitlement.active ? token : '', licenseToken: entitlement.active ? token : '', ...entitlement };
}

function codexMiniPurchaseURLs() {
  const base = (process.env.CODEX_MINI_PURCHASE_BASE_URL || '').trim();
  const plans = ['monthly', 'quarterly', 'annual'];
  const out = {};
  for (const plan of plans) {
    const explicit = (process.env[`CODEX_MINI_${plan.toUpperCase()}_PURCHASE_URL`] || '').trim();
    const sku = (process.env[`CODEX_MINI_${plan.toUpperCase()}_SKU_ID`] || '').trim();
    if (explicit) out[plan] = explicit;
    else if (base && sku) out[plan] = `${base}${base.includes('?') ? '&' : '?'}sku=${encodeURIComponent(sku)}`;
    else if (base) out[plan] = base;
  }
  return out;
}

async function codexMiniRemoteEntitlement(deviceId = getCodexMiniDeviceId()) {
  if (!LICENSE_API_BASE) return null;
  const response = await licenseApiFetch(`/api/codex-mini/entitlements/${encodeURIComponent(deviceId)}`, { method: 'GET', timeoutMs: 2200 });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || data.error || `授权状态查询失败：HTTP ${response.status}`);
  return data;
}

async function licenseApiFetch(pathname, options = {}) {
  const url = new URL(pathname, `${LICENSE_API_BASE}/`);
  const timeoutMs = Number(options.timeoutMs || 0);
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      signal: controller?.signal,
      method: options.method || 'GET',
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function handleCodexMiniLicenseStatus(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const entitlement = currentCodexMiniEntitlement();
  let remote = null;
  try { remote = await codexMiniRemoteEntitlement(entitlement.deviceId); } catch {}
  return json(res, 200, {
    ok: true,
    ...entitlement,
    remoteActive: Boolean(remote?.active),
    purchaseURLs: Object.keys(codexMiniPurchaseURLs()).length ? codexMiniPurchaseURLs() : (remote?.purchaseURLs || {}),
    licenseApiBase: LICENSE_API_BASE,
  });
}

async function handleCodexMiniTrial(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const deviceId = getCodexMiniDeviceId();
  try {
    const response = await licenseApiFetch('/api/codex-mini/trials/start', { method: 'POST', body: { deviceID: deviceId } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.valid || !data.licenseToken) throw new Error(data.message || data.error || '试用授权失败');
    const entitlement = codexMiniEntitlementFromToken(data.licenseToken, deviceId);
    if (!entitlement.active) throw new Error('授权服务器返回的试用 token 无效');
    const state = readCodexMiniState();
    state.codexMiniDeviceId = deviceId;
    state.codexMiniLicenseToken = data.licenseToken;
    state.codexMiniLicenseActivatedAt = new Date().toISOString();
    writeCodexMiniState(state);
    startBetaTunnelSoon();
    return json(res, 200, { ok: true, message: '7 天 Pro 会员试用已开启', deviceId, ...entitlement });
  } catch (error) {
    return json(res, 502, { ok: false, code: 'LICENSE_SERVER_FAILED', message: error.message || '连接授权服务器失败。' });
  }
}

async function handleCodexMiniLicenseActivate(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  let payload = {};
  try { payload = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: '请求格式不正确。' }); }
  const licenseKey = String(payload.licenseKey || '').trim();
  if (!licenseKey) return json(res, 400, { ok: false, code: 'EMPTY_LICENSE', message: '请先粘贴授权码。' });
  const deviceId = getCodexMiniDeviceId();
  try {
    const response = await licenseApiFetch('/api/codex-mini/licenses/activate', { method: 'POST', body: { licenseKey, deviceID: deviceId } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.valid || !data.licenseToken) throw new Error(data.message || data.error || '授权码激活失败');
    const entitlement = codexMiniEntitlementFromToken(data.licenseToken, deviceId);
    if (!entitlement.active) throw new Error('授权服务器返回的 licenseToken 无效');
    const state = readCodexMiniState();
    state.codexMiniDeviceId = deviceId;
    state.codexMiniLicenseToken = data.licenseToken;
    state.codexMiniLicenseActivatedAt = new Date().toISOString();
    writeCodexMiniState(state);
    startBetaTunnelSoon();
    return json(res, 200, { ok: true, deviceId, ...entitlement, reason: data.reason || entitlement.reason || '', message: data.message || '授权码激活成功，已绑定当前设备。' });
  } catch (error) {
    return json(res, 502, { ok: false, code: 'LICENSE_ACTIVATE_FAILED', message: error.message || '授权码激活失败。' });
  }
}



let betaTunnelStarted = false;
let betaTunnelTimer = null;
let betaTunnelWorkers = 0;
let betaTunnelWorkerSeq = 0; // 单调递增的 worker 编号，仅用于日志（活跃数用 betaTunnelWorkers）
let betaTunnelLockLost = false; // 互斥锁被别的实例抢走时置位：停整池且不重启，防多实例 tight loop
// relay 通过 poll 响应公告的能力（老 relay 不公告 → 维持单槽 + base64）
let betaRelayCaps = { stream: false, maxConcurrency: 1 };
// 写请求（非 GET，会改 CDP）串行执行的链，防并发 /send 抢同一个 Codex 输入框打架；读请求(GET)放开并发
let betaWriteChain = Promise.resolve();

function betaRelayBaseForDevice(deviceId = getCodexMiniDeviceId()) {
  return `${BETA_RELAY_PUBLIC_BASE}/${encodeURIComponent(deviceId)}`;
}

function startBetaTunnelSoon() {
  if (!BETA_MODE || !ENABLE_A1_TUNNEL) return;
  if (betaTunnelTimer) return;
  betaTunnelTimer = setTimeout(() => {
    betaTunnelTimer = null;
    startBetaTunnel();
  }, 250);
}

function startBetaTunnel() {
  if (!BETA_MODE || !ENABLE_A1_TUNNEL || betaTunnelStarted) return;
  const entitlement = currentCodexMiniEntitlement();
  if (!entitlement.active || !entitlement.licenseToken) return;
  betaTunnelStarted = true;
  betaTunnelLockLost = false;
  betaRelayCaps = { stream: false, maxConcurrency: 1 };
  // 先起 1 个 worker；第一次 poll 学到 relayCaps.maxConcurrency 后再扩到 min(想要, relay 支持)
  ensureBetaTunnelWorkers(1);
}

// 维持 worker 池：每个 worker 是一条独立的 poll→处理 循环。多 worker = relay 端多槽并发。
function ensureBetaTunnelWorkers(target) {
  if (!betaTunnelStarted) return;
  const want = Math.max(1, Math.min(Math.floor(Number(target) || 1), BETA_TUNNEL_DESIRED_CONCURRENCY));
  while (betaTunnelWorkers < want) {
    betaTunnelWorkers++;
    const id = ++betaTunnelWorkerSeq;
    betaTunnelWorker(id).catch(error => console.error(`[codex-mini-beta] tunnel worker ${id} crashed:`, error && error.message || error));
  }
}

const BETA_TUNNEL_OWNER_ID = `${process.pid}:${PORT}:${crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 12)}`;

function processIsAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isFinite(numericPid) || numericPid <= 0) return false;
  try {
    process.kill(numericPid, 0);
    return true;
  } catch {
    return false;
  }
}

function readBetaTunnelLock() {
  try {
    return JSON.parse(fs.readFileSync(BETA_TUNNEL_LOCK_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeBetaTunnelLock(entitlement) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const payload = {
    ownerId: BETA_TUNNEL_OWNER_ID,
    pid: process.pid,
    port: PORT,
    tokenHash: crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 16),
    projectRoot: __dirname,
    deviceId: entitlement.deviceId,
    updatedAt: new Date().toISOString(),
    updatedAtMs: Date.now(),
  };
  fs.writeFileSync(BETA_TUNNEL_LOCK_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function refreshBetaTunnelLock(entitlement) {
  if (!entitlement || !entitlement.deviceId) return false;
  const current = readBetaTunnelLock();
  const now = Date.now();
  const currentOwner = String(current?.ownerId || '');
  const currentPid = Number(current?.pid || 0);
  const currentDeviceId = String(current?.deviceId || '');
  const currentUpdatedAtMs = Number(current?.updatedAtMs || 0);
  const stale = !Number.isFinite(currentUpdatedAtMs) || currentUpdatedAtMs <= 0 || now - currentUpdatedAtMs > BETA_TUNNEL_LOCK_STALE_MS;
  const sameOwner = currentOwner === BETA_TUNNEL_OWNER_ID;
  const differentDevice = currentDeviceId && currentDeviceId !== entitlement.deviceId;
  if (!current || sameOwner || differentDevice || stale || !processIsAlive(currentPid)) {
    writeBetaTunnelLock(entitlement);
    return true;
  }
  if (current.port !== PORT || currentOwner !== BETA_TUNNEL_OWNER_ID) {
    console.warn(`[codex-mini-beta] tunnel already owned by pid ${currentPid} on port ${current.port}; this port ${PORT} will not poll A1`);
  }
  return false;
}

function releaseBetaTunnelLock() {
  const current = readBetaTunnelLock();
  if (String(current?.ownerId || '') !== BETA_TUNNEL_OWNER_ID) return;
  try { fs.unlinkSync(BETA_TUNNEL_LOCK_FILE); } catch {}
}

// 每个 worker 是一条独立 poll→处理 循环。多 worker = relay 端多槽并发（P2）。
// 集成 Windows 互斥锁：每轮 refreshBetaTunnelLock，被别的实例抢走就停整池且不重启（betaTunnelLockLost）。
async function betaTunnelWorker(id) {
  let backoffMs = 0;
  try {
    while (betaTunnelStarted) {
      const entitlement = currentCodexMiniEntitlement();
      if (!entitlement.active || !entitlement.licenseToken) { betaTunnelStarted = false; return; }
      // Windows 特有：多 node 实例可能抢同一 relay，靠文件锁让单一实例 poll；非持锁实例退出且不重启
      if (!refreshBetaTunnelLock(entitlement)) { betaTunnelLockLost = true; betaTunnelStarted = false; return; }
      let polled;
      try {
        polled = await pollBetaTunnel(entitlement);
        backoffMs = 0; // 成功一次就清掉退避
      } catch (error) {
        // 单次 poll 出错只退避本 worker，不掀翻整池：0.5s→1s→2s…封顶 10s，成功即归零
        backoffMs = backoffMs ? Math.min(backoffMs * 2, BETA_TUNNEL_MAX_BACKOFF_MS) : BETA_TUNNEL_MIN_BACKOFF_MS;
        console.warn(`[codex-mini-beta] tunnel worker ${id} poll error, retry in ${backoffMs}ms:`, error && error.message || error);
        await delay(backoffMs);
        continue;
      }
      // 每次 poll 都按本次响应重新确定能力：老 relay 不公告 relayCaps（含灰度回滚/降级）就回退保守默认，
      // 避免「学到 stream:true 后永不降级、对降级回老版的 relay 仍发流式」导致请求挂死
      if (polled.relayCaps && typeof polled.relayCaps === 'object') {
        const n = Number(polled.relayCaps.maxConcurrency);
        betaRelayCaps = { stream: polled.relayCaps.stream === true, maxConcurrency: (Number.isFinite(n) && n >= 1) ? n : 1 };
        if (betaRelayCaps.maxConcurrency > 1) ensureBetaTunnelWorkers(betaRelayCaps.maxConcurrency);
      } else {
        betaRelayCaps = { stream: false, maxConcurrency: 1 };
      }
      const job = polled.request;
      if (job && job.requestId) {
        try { await handleBetaTunnelJob(entitlement, job); }
        catch (error) { console.warn(`[codex-mini-beta] tunnel worker ${id} job ${job.requestId} error:`, error && error.message || error); }
      } else if (BETA_TUNNEL_IDLE_REPOLL_MS > 0) {
        await delay(BETA_TUNNEL_IDLE_REPOLL_MS);
      }
    }
  } finally {
    betaTunnelWorkers = Math.max(0, betaTunnelWorkers - 1);
    if (betaTunnelWorkers === 0) {
      betaTunnelStarted = false;
      releaseBetaTunnelLock(); // 只有 owner 才真的删锁
      const ent = currentCodexMiniEntitlement();
      // 仍有效授权才安排重启：被别的实例抢锁(lockLost)用慢速心跳(=stale窗口)重试——既能在 owner 死后接管、
      // 又不 tight-loop 抢同一 relay；瞬时错误/授权变化则快速重启。
      if (ent.active && ent.licenseToken) {
        const retryMs = betaTunnelLockLost ? Math.max(5000, BETA_TUNNEL_LOCK_STALE_MS) : Math.max(2000, BETA_TUNNEL_MIN_BACKOFF_MS);
        setTimeout(startBetaTunnelSoon, retryMs);
      }
    }
  }
}

function betaTunnelRequestJson(pathname, payload = {}, options = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(`${BETA_TUNNEL_BASE}${pathname}`);
    } catch (error) {
      reject(error);
      return;
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const timeoutMs = Number(options.timeoutMs || 30000);
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: 'POST',
      path: `${target.pathname}${target.search}`,
      agent: isHttps ? BETA_TUNNEL_HTTPS_AGENT : BETA_TUNNEL_HTTP_AGENT,
      timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        connection: 'keep-alive',
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = {}; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, headers: res.headers, data, raw });
      });
    });
    req.on('timeout', () => req.destroy(new Error('A1 tunnel request timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function pollBetaTunnel(entitlement) {
  const response = await betaTunnelRequestJson('/tunnel/poll', {
    deviceId: entitlement.deviceId,
    licenseToken: entitlement.licenseToken,
    appName: APP_NAME,
    platform: LOCAL_PLATFORM,
    platformLabel: LOCAL_PLATFORM_LABEL,
    osRelease: os.release(),
    // 向 relay 声明本机能力；老 relay 忽略 caps、也不回 relayCaps，本机据此退回单槽+base64
    caps: { maxConcurrency: BETA_TUNNEL_DESIRED_CONCURRENCY, stream: BETA_TUNNEL_STREAM },
  }, { timeoutMs: Math.max(35000, BETA_TUNNEL_POLL_MS + 10000) });
  const data = response.data || {};
  if (!response.ok) throw new Error(data.message || data.error || `A1 tunnel poll failed: ${response.status}`);
  return { request: data.request || null, relayCaps: data.relayCaps || null };
}

function handleBetaTunnelJob(entitlement, job) {
  // 写请求（非 GET，会经 CDP 改 Codex）串行执行，防并发抢同一个输入框打架；读请求(GET)放开并发。
  const isWrite = String(job.method || 'GET').toUpperCase() !== 'GET';
  if (!isWrite) return doBetaTunnelJob(entitlement, job);
  const run = () => doBetaTunnelJob(entitlement, job);
  const p = betaWriteChain.then(run, run);
  betaWriteChain = p.catch(() => {}); // 链不因单次失败断掉
  return p;
}

async function doBetaTunnelJob(entitlement, job) {
  // relay 公告支持流式 → 走流式回传（不缓冲整体、relay 直接 pipe 给手机）；否则走老的 base64 路径。
  if (betaRelayCaps.stream) {
    try {
      await streamBetaTunnelJob(entitlement, job);
      return;
    } catch (error) {
      // 仅当「本机转发还没开始流」时才会走到这里（连不上本机等）→ 回退 base64 把 502 回传给手机，避免干等
      console.warn(`[codex-mini-beta] stream job ${job.requestId} failed, fallback base64:`, error && error.message || error);
      await betaTunnelRespondBase64(entitlement, job.requestId, 502, { 'content-type': 'application/json; charset=utf-8' },
        Buffer.from(JSON.stringify({ ok: false, code: 'LOCAL_FORWARD_FAILED', message: error.message || '本机转发失败。' }), 'utf8'));
      return;
    }
  }
  return handleBetaTunnelJobBase64(entitlement, job);
}

// 老的缓冲式回传（与旧版逐字节一致）：本机响应收齐 → base64 → POST /tunnel/respond
async function handleBetaTunnelJobBase64(entitlement, job) {
  let result;
  try {
    result = await forwardBetaTunnelJob(job);
  } catch (error) {
    result = {
      status: 502,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: Buffer.from(JSON.stringify({ ok: false, code: 'LOCAL_FORWARD_FAILED', message: error.message || '本机转发失败。' }), 'utf8'),
    };
  }
  await betaTunnelRespondBase64(entitlement, job.requestId, result.status || 200, result.headers, result.body);
}

async function betaTunnelRespondBase64(entitlement, requestId, status, headersObj, bodyBuffer) {
  const headers = {};
  for (const [key, value] of Object.entries(headersObj || {})) {
    const lower = key.toLowerCase();
    if (['set-cookie', 'transfer-encoding', 'connection', 'content-length'].includes(lower)) continue;
    if (Array.isArray(value)) headers[key] = value.join(', ');
    else if (value != null) headers[key] = String(value);
  }
  const response = await betaTunnelRequestJson('/tunnel/respond', {
    deviceId: entitlement.deviceId,
    licenseToken: entitlement.licenseToken,
    requestId,
    status: status || 200,
    headers,
    bodyBase64: Buffer.from(bodyBuffer || '').toString('base64'),
  }, { timeoutMs: 30000 });
  if (!response.ok) {
    const data = response.data || {};
    // 本机已执行完，respond 失败只记录跳过，不掀翻 worker（过期 404 / 配额 429 / relay 5xx 等都跳过）
    console.warn(`[codex-mini-beta] tunnel respond failed (${response.status} ${data.code || ''}) for job ${requestId}, skip`);
  }
}

// P5 流式回传：本机响应直接 pipe 到 relay 的 /tunnel/respond-stream，全程不在内存缓冲整体。
// 只有「连本机都没连上 / 还没拿到本机响应」时才 reject，让上层回退 base64；一旦开始流就只截断不回退。
function streamBetaTunnelJob(entitlement, job) {
  return new Promise((resolve, reject) => {
    const method = String(job.method || 'GET').toUpperCase();
    const requestPath = String(job.path || '/').startsWith('/') ? String(job.path || '/') : '/';
    const body = job.bodyBase64 ? Buffer.from(String(job.bodyBase64), 'base64') : Buffer.alloc(0);
    const headers = { ...(job.headers || {}) };
    delete headers.host;
    headers.host = `127.0.0.1:${PORT}`;
    headers['x-codex-mini-beta-relay'] = '1';
    if (body.length) headers['content-length'] = String(body.length);
    let settled = false;
    let started = false; // 是否已拿到本机响应并开始往 relay 流；此后只截断、不再回退 base64 重发（防写请求二次执行）
    let relayReqRef = null;
    let watchdog = null;
    const finish = (err) => { if (settled) return; settled = true; if (watchdog) clearTimeout(watchdog); err ? reject(err) : resolve(); };
    // 流开始后中断：不回退 base64 重发，改给手机发一个快速 502，避免手机干等到 120s 超时
    const truncate = () => {
      if (settled) return;
      betaTunnelRespondBase64(entitlement, job.requestId, 502, { 'content-type': 'application/json; charset=utf-8' },
        Buffer.from(JSON.stringify({ ok: false, code: 'STREAM_INTERRUPTED', message: '回传中断' }), 'utf8')).catch(() => {});
      finish();
    };

    const localReq = http.request({ host: '127.0.0.1', port: PORT, method, path: requestPath, headers, timeout: 120000, agent: BETA_LOCAL_FORWARD_AGENT }, localRes => {
      started = true; // 已拿到本机响应：从这一刻起任何错误只截断，不再回退 base64
      const upstreamHeaders = {};
      for (const [key, value] of Object.entries(localRes.headers || {})) {
        const lower = key.toLowerCase();
        if (['set-cookie', 'transfer-encoding', 'connection', 'content-length'].includes(lower)) continue;
        upstreamHeaders[key] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      let relayTarget;
      try { relayTarget = new URL(`${BETA_TUNNEL_BASE}/tunnel/respond-stream`); }
      catch { try { localRes.destroy(); } catch {} return truncate(); }
      const isHttps = relayTarget.protocol === 'https:';
      const transport = isHttps ? https : http;
      const streamHeaders = {
        'content-type': 'application/octet-stream',
        'x-cm-device-id': entitlement.deviceId,
        'x-cm-license': entitlement.licenseToken,
        'x-cm-request-id': job.requestId,
        'x-cm-status': String(localRes.statusCode || 200),
        'x-cm-headers': Buffer.from(JSON.stringify(upstreamHeaders), 'utf8').toString('base64'),
        connection: 'keep-alive',
        'transfer-encoding': 'chunked',
      };
      const contentLength = localRes.headers['content-length'];
      if (contentLength != null) streamHeaders['x-cm-content-length'] = String(contentLength);
      const relayReq = transport.request({
        protocol: relayTarget.protocol,
        hostname: relayTarget.hostname,
        port: relayTarget.port || undefined,
        method: 'POST',
        path: `${relayTarget.pathname}${relayTarget.search}`,
        agent: isHttps ? BETA_TUNNEL_HTTPS_AGENT : BETA_TUNNEL_HTTP_AGENT,
        timeout: 130000,
        headers: streamHeaders,
      }, relayRes => { relayRes.resume(); relayRes.on('end', () => finish()); relayRes.on('error', () => finish()); });
      relayReqRef = relayReq;
      relayReq.on('timeout', () => relayReq.destroy(new Error('relay respond-stream timeout')));
      // 已拿到本机响应：到 relay 的连接失败/中途出错都只截断（不重发本机请求）
      relayReq.on('error', () => { try { localRes.destroy(); } catch {} truncate(); });
      localRes.on('error', () => { try { relayReq.destroy(); } catch {} truncate(); });
      localRes.pipe(relayReq);
    });
    localReq.on('timeout', () => localReq.destroy(new Error('local service timeout')));
    // 还没拿到本机响应（连不上本机/超时）→ reject 让上层回退 base64（本机请求尚未执行，重发安全）；
    // 已开始流之后本机 socket 出错 → 只截断，不回退（避免写请求二次执行）
    localReq.on('error', (error) => { started ? truncate() : finish(error); });
    // 兜底看门狗：本机/relay 响应中途 stall（既不 end 也不 error，如长流上游卡住）时，到点强制收尾、
    // 释放被占的 relay 并发槽，避免挂死的 worker 永久占槽拖垮整池。135s 在手机侧 120s 超时之后，不误杀正常响应。
    watchdog = setTimeout(() => {
      if (settled) return;
      try { localReq.destroy(new Error('stream watchdog timeout')); } catch {}
      try { if (relayReqRef) relayReqRef.destroy(new Error('stream watchdog timeout')); } catch {}
      started ? truncate() : finish(new Error('stream watchdog timeout'));
    }, 135000);
    if (body.length) localReq.write(body);
    localReq.end();
  });
}

function forwardBetaTunnelJob(job) {
  return new Promise((resolve, reject) => {
    const method = String(job.method || 'GET').toUpperCase();
    const requestPath = String(job.path || '/').startsWith('/') ? String(job.path || '/') : '/';
    const body = job.bodyBase64 ? Buffer.from(String(job.bodyBase64), 'base64') : Buffer.alloc(0);
    const headers = { ...(job.headers || {}) };
    delete headers.host;
    headers.host = `127.0.0.1:${PORT}`;
    headers['x-codex-mini-beta-relay'] = '1';
    if (body.length) headers['content-length'] = String(body.length);
    const upstream = http.request({ host: '127.0.0.1', port: PORT, method, path: requestPath, headers, timeout: 120000, agent: BETA_LOCAL_FORWARD_AGENT }, upstreamRes => {
      const chunks = [];
      upstreamRes.on('data', chunk => chunks.push(chunk));
      upstreamRes.on('end', () => resolve({ status: upstreamRes.statusCode || 200, headers: upstreamRes.headers, body: Buffer.concat(chunks) }));
    });
    upstream.on('timeout', () => upstream.destroy(new Error('local service timeout')));
    upstream.on('error', reject);
    if (body.length) upstream.write(body);
    upstream.end();
  });
}

function normalizeGuiFailureReports(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [threadId, rows] of Object.entries(value)) {
    if (!isCodexThreadId(threadId) || !Array.isArray(rows)) continue;
    const normalizedRows = rows
      .map(row => ({
        turnId: typeof row.turnId === 'string' ? row.turnId : '',
        text: truncateText(normalizeHistoryText(row.text || ''), 2000),
        capturedAt: typeof row.capturedAt === 'string' ? row.capturedAt : '',
        completedAt: typeof row.completedAt === 'string' ? row.completedAt : '',
        source: typeof row.source === 'string' ? row.source : 'unknown',
      }))
      .filter(row => row.text)
      .slice(-GUI_FAILURE_REPORT_LIMIT);
    if (normalizedRows.length) out[threadId] = normalizedRows;
  }
  return out;
}

function setThreadSetMembership(list, threadId, enabled) {
  const set = new Set((Array.isArray(list) ? list : []).filter(isCodexThreadId));
  if (enabled) set.add(threadId);
  else set.delete(threadId);
  return [...set];
}

function truncateText(value, max = 700) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(item => item && (item.text || item.message || '')).filter(Boolean).join('\\n');
}

function decodePossiblyEncodedPath(value = '') {
  let text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('file://')) {
    try { text = new URL(text).pathname; } catch { text = text.replace(/^file:\/\//, ''); }
  }
  try { text = decodeURIComponent(text); } catch {}
  text = text.replace(/^~(?=\/)/, os.homedir());
  return text;
}

function normalizeLocalFileReference(value = '') {
  let text = decodePossiblyEncodedPath(value)
    .replace(/[\s`'"<>]+$/g, '')
    .replace(/[)\]}.。,，;；:：!！?？）】》、]+$/g, '')
    .trim();
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(text);
  if (!path.isAbsolute(text) && !isWindowsAbsolute) return '';
  return isWindowsAbsolute ? text.replace(/\//g, '\\') : path.normalize(text);
}

const RESPONSE_ATTACHMENT_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'svg',
  'pdf', 'zip', 'txt', 'md', 'markdown', 'html', 'htm', 'css', 'js', 'mjs', 'cjs',
  'ts', 'tsx', 'jsx', 'py', 'sh', 'swift', 'plist', 'yml', 'yaml', 'toml', 'xml',
  'csv', 'json', 'docx', 'xlsx', 'pptx', 'psd', 'psb',
  'mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a', 'dmg', 'stl', '3mf', 'bin',
];
const RESPONSE_ATTACHMENT_EXT_PATTERN = RESPONSE_ATTACHMENT_EXTENSIONS.join('|');
const RESPONSE_ATTACHMENT_LOCAL_PATH_PATTERN = String.raw`(?:file:\/\/)?\/(?:Users|var|tmp|private|Volumes)\/[^\n\r<>"'\x60()\[\]（）【】。。，,，;；:：!！?？、]*?\.(?:${RESPONSE_ATTACHMENT_EXT_PATTERN})(?=$|[\s)\]}.。,，;；:：!！?？）】》、])`;
const MARKDOWN_LOCAL_FILE_LINK_PATTERN = String.raw`\[([^\]\n]+)\]\s*\(((?:file:\/\/)?(?:\/(?:Users|var|tmp|private|Volumes|Applications|mnt|home)\/|[A-Za-z]:[\\/])[^)\n\r]+)\)`;

function extractLocalFileReferencesFromText(text = '') {
  const out = [];
  const add = value => {
    const normalized = normalizeLocalFileReference(value);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  };
  const source = String(text || '');
  const markdownLinkRe = /!?\[[^\]]*\]\(([^)\n]+)\)/g;
  let match;
  while ((match = markdownLinkRe.exec(source))) add(match[1]);

  const bareRe = new RegExp(RESPONSE_ATTACHMENT_LOCAL_PATH_PATTERN, 'gi');
  while ((match = bareRe.exec(source))) add(match[0]);
  return out;
}

function stripCodexAppDirectives(text = '') {
  let value = String(text || '').replace(/\r\n/g, '\n');
  value = value
    .split('\n')
    .filter(line => !/^\s*::[a-z][a-z0-9-]*\{.*\}\s*$/i.test(line))
    .join('\n')
    .replace(/```[a-z0-9_-]*[ \t]*\n[ \t\n]*```/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return value;
}

function stripResponseAttachmentReferences(text = '') {
  let value = stripCodexAppDirectives(text);
  const markdownImageLocalFileLinkRe = new RegExp(
    String.raw`!\[[^\]]*\]\s*\((?:file:\/\/)?(?:\/(?:Users|var|tmp|private|Volumes|Applications|mnt|home)\/|[A-Za-z]:[\\/])[^)\n\r]+\)`,
    'gi'
  );
  value = value.replace(markdownImageLocalFileLinkRe, '');
  const markdownLocalLinks = [];
  value = value.replace(new RegExp(MARKDOWN_LOCAL_FILE_LINK_PATTERN, 'gi'), match => {
    const token = `@@CODEX_MINI_LOCAL_LINK_${markdownLocalLinks.length}@@`;
    markdownLocalLinks.push(match);
    return token;
  });
  value = value.replace(new RegExp(RESPONSE_ATTACHMENT_LOCAL_PATH_PATTERN, 'gi'), '');
  value = value.replace(/@@CODEX_MINI_LOCAL_LINK_(\d+)@@/g, (_, index) => markdownLocalLinks[Number(index)] || '');
  value = value
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, '').replace(/^[ \t]*[()[\]，,。.;；:：-]+[ \t]*$/g, ''))
    .filter(line => !/^[ \t]*\[[^\]\n]+\.(?:png|jpe?g|gif|webp|heic|svg|pdf|zip|txt|md|csv|json|docx|xlsx|pptx|psd|psb|mp4|mov|webm|mp3|wav|m4a|dmg|stl|3mf|bin)\][ \t]*$/i.test(line))
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return value;
}

function mimeForFilePath(filePath = '') {
  return mimeTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function responseAttachmentLimitFor(kind = 'file') {
  return kind === 'image' ? IMAGE_ATTACHMENT_BYTES : VIDEO_OR_FILE_ATTACHMENT_BYTES;
}

function responseAttachmentCanInline(mime = '', name = '', kind = '') {
  const value = String(mime || '').toLowerCase();
  const fileName = String(name || '').toLowerCase();
  if (kind === 'image') return true;
  return value.startsWith('text/')
    || value.includes('json')
    || fileName.endsWith('.md')
    || fileName.endsWith('.markdown')
    || fileName.endsWith('.txt')
    || fileName.endsWith('.log')
    || fileName.endsWith('.csv');
}

function responseAttachmentFromPath(filePath = '', threadId = '') {
  const normalized = normalizeLocalFileReference(filePath);
  if (!normalized) return null;
  let stat;
  try { stat = fs.statSync(normalized); } catch { stat = null; }
  const name = path.basename(normalized);
  const mime = mimeForFilePath(normalized);
  const kind = attachmentKindFromMime(mime, name);
  const missing = !stat || !stat.isFile();
  const size = missing ? 0 : stat.size;
  const tooLarge = !missing && size > responseAttachmentLimitFor(kind);
  const params = new URLSearchParams({ thread: threadId, path: normalized });
  const previewParams = new URLSearchParams({ thread: threadId, path: normalized, inline: '1' });
  return {
    name,
    mime,
    kind,
    size,
    missing,
    tooLarge,
    limit: responseAttachmentLimitFor(kind),
    downloadPath: `/codex/file?${params.toString()}`,
    previewPath: responseAttachmentCanInline(mime, name, kind) && !tooLarge ? `/codex/file?${previewParams.toString()}` : '',
  };
}

function mergeAttachmentRows(rows = []) {
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    if (!item) continue;
    const key = item.downloadPath || item.previewPath || item.name || JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function extractResponseAttachments(text = '', threadId = '') {
  return extractLocalFileReferencesFromText(text)
    .map(filePath => responseAttachmentFromPath(filePath, threadId))
    .filter(Boolean);
}

function isImageGenerationToolName(name = '') {
  const normalized = String(name || '').split('.').pop().replace(/[-_]/g, '').toLowerCase();
  return normalized === 'imagegen' || normalized === 'imagegeneration' || normalized === 'generateimage';
}

function generatedImageExtensionFromMime(mime = '') {
  const value = String(mime || '').toLowerCase();
  if (value === 'image/jpeg' || value === 'image/jpg') return 'jpg';
  if (value === 'image/webp') return 'webp';
  if (value === 'image/gif') return 'gif';
  if (value === 'image/svg+xml') return 'svg';
  return 'png';
}

function generatedImagePathFromBase64(base64 = '', mime = 'image/png', threadId = '') {
  if (!isCodexThreadId(threadId)) return '';
  const normalizedBase64 = String(base64 || '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(normalizedBase64)) return '';
  const estimatedBytes = Math.floor(normalizedBase64.length * 3 / 4);
  if (estimatedBytes > IMAGE_ATTACHMENT_BYTES) return '';
  let buffer;
  try { buffer = Buffer.from(normalizedBase64, 'base64'); } catch { return ''; }
  if (!buffer.length || buffer.length > IMAGE_ATTACHMENT_BYTES) return '';
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const ext = generatedImageExtensionFromMime(mime);
  const dir = path.join(GENERATED_IMAGE_DIR, threadId);
  const filePath = path.join(dir, `ai-generated-${hash.slice(0, 16)}.${ext}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, buffer);
    return filePath;
  } catch {
    return '';
  }
}

function extractDataImageUrlsDeep(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') {
    if (!value.includes('data:image/')) return out;
    const re = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)/gi;
    let match;
    while ((match = re.exec(value))) {
      out.push(`data:${match[1].toLowerCase()};base64,${String(match[2] || '').replace(/\s+/g, '')}`);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractDataImageUrlsDeep(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value)) extractDataImageUrlsDeep(item, out);
  }
  return out;
}

function generatedImagePathFromDataUrl(dataUrl = '', threadId = '') {
  const match = String(dataUrl || '').match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return '';
  const mime = match[1].toLowerCase();
  return generatedImagePathFromBase64(match[2], mime, threadId);
}

function generatedImageAttachmentsFromToolOutput(payload = {}, toolName = '', threadId = '') {
  if (!isImageGenerationToolName(toolName)) return [];
  const dataUrls = extractDataImageUrlsDeep(payload.output || payload.result || payload.content || []);
  return mergeAttachmentRows(dataUrls
    .map(dataUrl => generatedImagePathFromDataUrl(dataUrl, threadId))
    .filter(Boolean)
    .map(filePath => responseAttachmentFromPath(filePath, threadId))
    .filter(Boolean));
}

function generatedImageAttachmentsFromEvent(payload = {}, threadId = '') {
  if (!isCodexThreadId(threadId) || payload.type !== 'image_generation_end') return [];
  const attachments = [];

  const savedPath = normalizeLocalFileReference(payload.saved_path || payload.savedPath || '');
  if (savedPath) {
    const attachment = responseAttachmentFromPath(savedPath, threadId);
    if (attachment && attachment.kind === 'image' && !attachment.tooLarge) attachments.push(attachment);
  }
  if (attachments.length) return mergeAttachmentRows(attachments);

  const result = payload.result || payload.image || payload.data || '';
  if (typeof result === 'string') {
    const filePath = result.startsWith('data:image/')
      ? generatedImagePathFromDataUrl(result, threadId)
      : generatedImagePathFromBase64(result, payload.mime || payload.mime_type || 'image/png', threadId);
    const attachment = responseAttachmentFromPath(filePath, threadId);
    if (attachment && attachment.kind === 'image' && !attachment.tooLarge) attachments.push(attachment);
  } else {
    const dataUrls = extractDataImageUrlsDeep(result);
    for (const dataUrl of dataUrls) {
      const attachment = responseAttachmentFromPath(generatedImagePathFromDataUrl(dataUrl, threadId), threadId);
      if (attachment && attachment.kind === 'image' && !attachment.tooLarge) attachments.push(attachment);
    }
  }

  return mergeAttachmentRows(attachments);
}

function safeContentDispositionName(name = 'attachment') {
  return String(name || 'attachment').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 180) || 'attachment';
}

function contentDispositionValue(inline, name = 'attachment') {
  return `${inline ? 'inline' : 'attachment'}; filename="${safeContentDispositionName(name)}"; filename*=UTF-8''${encodeURIComponent(name || 'attachment')}`;
}

function normalizeHistoryText(value) {
  return String(value || '').replace(/\r\n/g, '\n').trim();
}

function isInternalCodexHandoffText(value = '') {
  const text = String(value || '').replace(/\r\n/g, '\n').trim();
  if (!text) return false;
  if (/Another language model started to solve this problem and produced a summary of its thinking process/i.test(text)) return true;

  const markers = [
    /^Handoff summary\b/im,
    /^Summary\b/im,
    /^Current user issue\b/im,
    /^Current progress\b/im,
    /^Current code progress\b/im,
    /^Current task\b/im,
    /^Key project rules\b/im,
    /^Key decisions made\b/im,
    /^Key changes\b/im,
    /^Branch \/ Git state\b/im,
    /^Testing history\b/im,
    /^Test Plan\b/im,
    /^What remains to be done\b/im,
    /^Recommended next steps\b/im,
    /^Useful references\b/im,
    /^Likely next action\b/im,
    /^Need do next\b/im,
    /^Recommended next steps:/im,
    /^Important prior fixes:/im,
    /^Project rules\/constraints:/im,
    /^Current accepted final base project/im,
    /^Important completed changes:/im,
    /^Latest user request:/im,
    /^Analysis already done:/im,
    /^FCP state at compaction:/im,
    /^Important repo\/context:/im,
    /^Current actual progress\b/im,
    /^Needed implementation plan:/im,
    /^Potential code shape\b/im,
    /^Previous mistake\/context:/im,
    /^Useful exact commands:/im,
    /^current investigation\b/im,
    /^Need answer\b/im,
    /^Need summarize\b/im,
    /^No tools needed\b/im,
    /^There is no final changes?\b/im,
    /^Final oververbosity\b/im,
    /^Be careful:/im,
    /^Need be careful:/im,
    /^(?:\d+\.\s*)?Final answer should say:/im,
    /^Remember:\s*no secret\/token\/password in chat\b/im,
    /Final response must mention:/i,
    /Final reply in Chinese/i,
    /Do not over-explain/i,
    /\bIf user asks for token\/password\b/i,
    /\bsend via iMessage\b/i,
    /\bgateway session model overrides\b/i,
    /^commit hash\b/im,
    /scrollTop=\d+/i,
    /Use this to build on the work that has already been done/i,
  ];
  const score = markers.reduce((count, pattern) => count + (pattern.test(text) ? 1 : 0), 0);
  if (/(?:^|\n)\s*(?:\d+\.\s*)?Final answer should say:/i.test(text) && /Remember:\s*no secret\/token\/password in chat\b/i.test(text)) return true;
  if (/Remember:\s*no secret\/token\/password in chat\b/i.test(text) && /\b(?:redaction|token\/password|send via iMessage|instead of chat)\b/i.test(text)) return true;
  if (/^Previous mistake\/context:/im.test(text) && /(internal handoff|isInternalCodexHandoffText|Useful exact commands|Need be careful|modal instructions|same validations)/i.test(text)) return true;
  if (/^Useful exact commands:/im.test(text) && /(npm run check|git diff --check|inline scripts|same validations)/i.test(text)) return true;
  if (/^Needed implementation plan:/im.test(text) && /(apply same changes|implementation plan|validate|commit)/i.test(text)) return true;
  const planningSignals = [
    /previous assistant already/i,
    /\bcurrent git status\b/i,
    /\bNeed (?:answer|include|summarize|mention|say)\b/i,
    /\bFinal oververbosity\b/i,
    /\bcheckpoint summary\b/i,
    /\bNo tools needed\b/i,
    /\bThere is no final changes?\b/i,
    /\bthe next LLM should continue\b/i,
    /\bcurrent turn\b/i,
    /\bcurrent task\b/i,
    /\bthis summary\b/i,
    /\bcommit hash\b/i,
    /\bsame validations\b/i,
    /\bno secret\/token\/password in chat\b/i,
    /\bsend via iMessage\b/i,
  ].reduce((count, pattern) => count + (pattern.test(text) ? 1 : 0), 0);
  if (/^current investigation\b/im.test(text) && planningSignals >= 2) return true;
  if (planningSignals >= 4 && /\b(?:LLM|assistant|current task|checkpoint|commit|git status|final response)\b/i.test(text)) return true;
  return score >= 2 && /(handoff summary|another language model|recommended next steps|current user issue|what remains to be done|need do next|final answer should say|final response must mention|final reply in chinese|current progress|current code progress|current actual progress|latest user request|previous mistake\/context|needed implementation plan|useful exact commands|be careful|need be careful|current investigation|final oververbosity|no secret\/token\/password in chat|send via iMessage)/i.test(text);
}

function stripInternalCodexHandoffSections(value = '') {
  let text = normalizeHistoryText(value);
  if (!text) return '';
  const withoutFinalPlan = text.replace(/^\s*[\s\S]*?(?:^|\n)\s*(?:\d+\.\s*)?Final answer should say:\s*[\s\S]*?(?:^|\n)\s*Remember:\s*no secret\/token\/password in chat\.[\s\S]*?(?:instead of chat\.?|instead of chat)\s*/im, '').trim();
  if (withoutFinalPlan !== text) return withoutFinalPlan;
  return text;
}

function sanitizeAssistantHistoryText(value = '') {
  const text = stripInternalCodexHandoffSections(value);
  return isInternalCodexHandoffText(text) ? '' : text;
}

function normalizeInternalCompareText(value = '') {
  return normalizeHistoryText(value).replace(/\s+/g, ' ').trim();
}

function compactedSummaryBody(value = '') {
  const text = normalizeHistoryText(value);
  if (!text) return '';
  const match = text.match(/Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\s*([\s\S]+)$/i);
  return match ? match[1].trim() : '';
}

function addInternalCompareText(set, value = '') {
  const normalized = normalizeInternalCompareText(value);
  if (normalized.length >= 240) set.add(normalized);
}

function collectCompactedInternalTexts(items = []) {
  const out = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || item.type !== 'compacted') continue;
    const message = item.payload && typeof item.payload.message === 'string' ? item.payload.message : '';
    if (!message) continue;
    addInternalCompareText(out, message);
    addInternalCompareText(out, compactedSummaryBody(message));
  }
  return out;
}

function isCompactedInternalText(value = '', compactedTexts = null) {
  if (!compactedTexts || !compactedTexts.size) return false;
  const normalized = normalizeInternalCompareText(value);
  if (normalized.length < 240) return false;
  if (compactedTexts.has(normalized)) return true;
  for (const hidden of compactedTexts) {
    if (!hidden || hidden.length < 240) continue;
    if (hidden.includes(normalized) || normalized.includes(hidden)) return true;
  }
  return false;
}

function sanitizeAssistantHistoryTextForItems(value = '', compactedTexts = null) {
  const text = sanitizeAssistantHistoryText(value);
  return isCompactedInternalText(text, compactedTexts) ? '' : text;
}

function normalizeTurnMatchText(value = '') {
  return normalizeHistoryText(value).replace(/\s+/g, ' ').trim();
}

function turnUserTextMatches(actual = '', expected = '') {
  const a = normalizeTurnMatchText(actual);
  const e = normalizeTurnMatchText(expected);
  if (!e) return true;
  if (!a) return false;
  return a === e || a.includes(e) || e.includes(a);
}

function turnIdFromStatusItem(item = {}) {
  const payload = item && item.payload && typeof item.payload === 'object' ? item.payload : {};
  if (typeof payload.turn_id === 'string' && payload.turn_id) return payload.turn_id;
  const passthrough = payload.internal_chat_message_metadata_passthrough;
  if (passthrough && typeof passthrough === 'object' && typeof passthrough.turn_id === 'string' && passthrough.turn_id) {
    return passthrough.turn_id;
  }
  return '';
}

function isTaskStartedItem(item = {}) {
  const payload = item && item.payload && typeof item.payload === 'object' ? item.payload : {};
  return item.type === 'event_msg' && payload.type === 'task_started';
}

function isTurnTerminalItem(item = {}, turnId = '') {
  const payload = item && item.payload && typeof item.payload === 'object' ? item.payload : {};
  if (item.type !== 'event_msg') return false;
  const itemTurnId = turnIdFromStatusItem(item);
  if (turnId && itemTurnId && itemTurnId !== turnId) return false;
  return payload.type === 'task_complete' || isTerminalFailurePayload(payload);
}

function extractPlainTextDeep(value, seen = new Set()) {
  if (value == null) return [];
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);

  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) out.push(...extractPlainTextDeep(item, seen));
    return out;
  }

  for (const key of ['message', 'detail', 'details', 'error', 'reason', 'description', 'status', 'code', 'title', 'text']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) out.push(...extractPlainTextDeep(value[key], seen));
  }
  return out;
}

function isFailureLikePayload(payload = {}) {
  const type = String(payload.type || '').toLowerCase();
  const status = String(payload.status || '').toLowerCase();
  const code = String(payload.code || '').toLowerCase();
  return (
    /(?:error|fail|failed|failure|timeout|rate_limit|unavailable|overload|abort|cancel|interrupt)/.test(type) ||
    /(?:error|fail|failed|failure|timeout|rate_limit|unavailable|overload|abort|cancel|interrupt)/.test(status) ||
    /(?:error|fail|failed|failure|timeout|rate_limit|unavailable|overload|abort|cancel|interrupt)/.test(code) ||
    payload.error != null ||
    payload.detail != null ||
    payload.details != null ||
    payload.reason != null
  );
}

function isTerminalFailurePayload(payload = {}) {
  if (!payload || typeof payload !== 'object') return false;
  const type = String(payload.type || '').toLowerCase();
  return (
    type === 'turn_aborted' ||
    /(?:^|_)(?:failed|failure|error|timeout|cancelled|canceled|aborted|interrupted)$/.test(type) ||
    (
      isFailureLikePayload(payload) &&
      /(?:abort|cancel|interrupt|fail|error|timeout|unavailable|overload)/.test(type)
    )
  );
}

function extractFailureTextFromPayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || !isFailureLikePayload(payload)) return '';
  const text = extractPlainTextDeep(payload)
    .map(value => normalizeHistoryText(value))
    .filter(Boolean)
    .filter(value => !/^(true|false|null|undefined)$/i.test(value))
    .join('\\n');
  return truncateText(text, 1600);
}

function emptyCodexFailureText() {
  return 'Codex GUI 这次没有返回可显示回复。会话日志也没有写入可读取的失败提示原文；请在电脑 Codex GUI 查看原始失败提示。';
}

function decodeLogQuotedValue(value) {
  const raw = String(value || '');
  if (!raw) return '';
  try {
    return JSON.parse(`"${raw.replace(/"/g, '\\"')}"`);
  } catch {
    return raw.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

function safeParseJsonText(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractJsonAssignment(line, key) {
  const marker = `${key}=`;
  const start = line.indexOf(marker);
  if (start < 0) return null;
  const open = line.indexOf('{', start + marker.length);
  if (open < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return line.slice(open, i + 1);
    }
  }
  return null;
}

function extractDesktopLogFailureText(line) {
  const raw = String(line || '');
  if (!/(?:\berror\b|failed|failure|Forbidden|unexpected status|channel affinity|AiMaMi|revoked|Unauthorized)/i.test(raw)) return '';
  if (/(?:git\.command\.complete|worker_rpc_response_error|Conversation state not found|Received turn\/(?:started|completed) for unknown conversation|Item not found in turn state)/i.test(raw)) return '';
  const candidates = [];
  for (const key of ['error', 'result']) {
    const jsonText = extractJsonAssignment(raw, key);
    const parsed = jsonText ? safeParseJsonText(jsonText) : null;
    const directText = parsed && typeof parsed === 'object'
      ? normalizeHistoryText(parsed.message || parsed.detail || parsed.error || parsed.reason || '')
      : '';
    const text = parsed ? (directText || extractFailureTextFromPayload(parsed) || truncateText(extractPlainTextDeep(parsed).map(value => normalizeHistoryText(value)).filter(Boolean).join('\n'), 2000)) : '';
    if (text) candidates.push(text);
  }
  for (const key of ['errorMessage', 'message', 'detail']) {
    const match = raw.match(new RegExp(`(?:^|\\s)${key}="((?:\\\\.|[^"])*)"`, 'i'));
    if (match) candidates.push(decodeLogQuotedValue(match[1]));
  }
  if (!candidates.length && /(?:unexpected status|Forbidden|channel affinity|AiMaMi)/i.test(raw)) {
    candidates.push(raw.replace(/^\S+\s+\w+\s+\[[^\]]+\]\s*/, '').trim());
  }
  const text = uniqueList(candidates
    .map(value => normalizeHistoryText(value))
    .filter(Boolean)
    .filter(value => !/^Request failed$/i.test(value)))
    .join('\\n');
  return truncateText(text, 2000);
}

function scoreDesktopFailureLine(line, text, options = {}) {
  const raw = String(line || '');
  const failure = String(text || '');
  if (!failure) return 0;
  let score = 1;
  const threadId = isCodexThreadId(options.threadId) ? options.threadId : '';
  const turnId = typeof options.turnId === 'string' ? options.turnId : '';
  if (threadId && raw.includes(threadId)) score += 80;
  if (turnId && raw.includes(turnId)) score += 80;
  if (/Structured turn failed/i.test(failure)) score += 55;
  if (/unexpected status|Forbidden|channel affinity|AiMaMi/i.test(failure)) score += 45;
  if (/refresh token was revoked|log out and sign in again|access token could not be refreshed/i.test(failure)) score += 45;
  if (/Failed to generate thread title/i.test(raw) && /Structured turn failed/i.test(failure)) score += 25;
  if (/Conversation state not found|unknown conversation|Failed to write temporary index tree snapshot|remote\.upstream\.url/i.test(failure)) score -= 80;
  return score;
}

function recentCodexDesktopLogFiles(referenceMs = Date.now()) {
  return walkFiles(CODEX_DESKTOP_LOGS_DIR, file => file.endsWith('.log'))
    .map(file => {
      try {
        const stat = fs.statSync(file);
        return { file, mtimeMs: stat.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter(item => item.mtimeMs >= referenceMs - GUI_FAILURE_LOG_RECENT_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 40)
    .map(item => item.file);
}

function findCodexDesktopFailureText(options = {}) {
  const threadId = isCodexThreadId(options.threadId) ? options.threadId : '';
  const turnId = typeof options.turnId === 'string' ? options.turnId : '';
  const startedMs = Date.parse(options.startedAt || '') || 0;
  const completedMs = Date.parse(options.completedAt || '') || Date.now();
  const minMs = startedMs ? startedMs - 60 * 1000 : completedMs - GUI_FAILURE_LOG_RECENT_MS;
  const maxMs = completedMs + 2 * 60 * 1000;
  const matches = [];
  for (const file of recentCodexDesktopLogFiles(completedMs)) {
    let lines;
    try {
      lines = readTailLinesWithLimit(file, GUI_FAILURE_LOG_SCAN_BYTES);
    } catch {
      continue;
    }
    for (const line of lines) {
      const lineMs = Date.parse(line.slice(0, 24));
      if (Number.isFinite(lineMs) && (lineMs < minMs || lineMs > maxMs)) continue;
      const text = extractDesktopLogFailureText(line);
      const score = scoreDesktopFailureLine(line, text, options);
      if (score >= 50) matches.push({ text, lineMs: Number.isFinite(lineMs) ? lineMs : 0, score });
    }
  }
  matches.sort((a, b) => b.score - a.score || b.lineMs - a.lineMs);
  return matches[0] ? matches[0].text : '';
}

function findStoredGuiFailureText(threadId, options = {}) {
  if (!isCodexThreadId(threadId)) return '';
  const rows = readCodexMiniState().guiFailureReports[threadId] || [];
  const turnId = typeof options.turnId === 'string' ? options.turnId : '';
  if (turnId) {
    const exact = [...rows].reverse().find(row => row.turnId === turnId && row.text);
    if (exact) return exact.text;
  }
  const completedMs = Date.parse(options.completedAt || '') || 0;
  if (completedMs) {
    const close = [...rows].reverse().find(row => {
      const rowMs = Date.parse(row.completedAt || row.capturedAt || '') || 0;
      return row.text && rowMs && Math.abs(rowMs - completedMs) <= GUI_FAILURE_LOG_RECENT_MS;
    });
    if (close) return close.text;
  }
  const latest = rows[rows.length - 1];
  return latest && latest.text ? latest.text : '';
}

function storeGuiFailureText(threadId, report = {}) {
  if (!isCodexThreadId(threadId)) return '';
  const text = truncateText(normalizeHistoryText(report.text || ''), 2000);
  if (!text || text === emptyCodexFailureText()) return '';
  const state = readCodexMiniState();
  const rows = state.guiFailureReports[threadId] || [];
  const turnId = typeof report.turnId === 'string' ? report.turnId : '';
  const completedAt = typeof report.completedAt === 'string' ? report.completedAt : '';
  const existingIndex = rows.findIndex(row => (turnId && row.turnId === turnId) || (completedAt && row.completedAt === completedAt && row.text === text));
  const row = {
    turnId,
    text,
    capturedAt: new Date().toISOString(),
    completedAt,
    source: typeof report.source === 'string' ? report.source : 'codex_desktop',
  };
  if (existingIndex >= 0) rows[existingIndex] = { ...rows[existingIndex], ...row };
  else rows.push(row);
  state.guiFailureReports[threadId] = rows.slice(-GUI_FAILURE_REPORT_LIMIT);
  writeCodexMiniState(state);
  return text;
}

function resolveFailureTextForTurn(threadId, options = {}) {
  const sessionText = normalizeHistoryText(options.failureText || '');
  if (sessionText) {
    storeGuiFailureText(threadId, { ...options, text: sessionText, source: 'codex_session' });
    return sessionText;
  }
  const storedText = findStoredGuiFailureText(threadId, options);
  if (storedText) return storedText;
  const desktopText = findCodexDesktopFailureText({ ...options, threadId });
  if (desktopText) return storeGuiFailureText(threadId, { ...options, text: desktopText, source: 'codex_desktop_log' }) || desktopText;
  return '';
}

function cleanUserHistoryText(value) {
  const text = normalizeHistoryText(value).replace(
    /(?:\\n|\r?\n)*<image\s+name=\[Image\s+#\d+\]\s+path="[^"]*"\s*>(?:\\n|\r?\n)*<\/image>(?:\\n|\r?\n)*/gi,
    ''
  ).trim();
  const marker = '## My request for Codex:';
  const index = text.indexOf(marker);
  if (index >= 0) return normalizeHistoryText(text.slice(index + marker.length));
  return normalizeHistoryText(text.replace(/# Files mentioned by the user:[\s\S]*$/i, ''));
}

function isPlaceholderThreadName(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return true;
  return [
    '未命名线程',
    '未命名',
    'untitled',
    'untitled thread',
    'new thread',
  ].includes(text);
}

function safeRemoteSshAlias(value = '') {
  const alias = String(value || '').replace(/^remote-ssh-discovered:/, '').trim();
  return /^[A-Za-z0-9._-]+$/.test(alias) ? alias : '';
}

function normalizeRemoteThreadHostId(value = '') {
  return String(value || '').trim();
}

function normalizeRemoteThreadHosts(value = []) {
  const rows = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    const remoteHostId = normalizeRemoteThreadHostId(item && (item.remoteHostId || item.hostId) || '');
    const remoteAlias = safeRemoteSshAlias(item && (item.remoteAlias || remoteHostId) || '');
    if (!remoteAlias) continue;
    const key = remoteHostId || `remote-ssh-discovered:${remoteAlias}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      remoteHostId: key,
      remoteAlias,
      projectName: String(item && (item.projectName || item.label) || remoteAlias).trim().slice(0, 80) || remoteAlias,
      remoteProjectId: String(item && (item.remoteProjectId || item.projectId) || '').trim().slice(0, 120),
      updatedAt: typeof item?.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
    });
  }
  return out.slice(0, 20);
}

function primaryRemoteThreadHost(value = []) {
  return normalizeRemoteThreadHosts(value)[0] || null;
}

function summarizeThreadTitle(value, maxLength = 34) {
  let text = cleanUserHistoryText(value)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, '[key]')
    .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g, '[token]')
    .replace(/https?:\/\/\S+/g, '[link]')
    .replace(/[#>*_[\]()~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength).trim()}…`;
}

function cleanSidebarThreadTitle(value = '') {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+(?:刚刚|昨天|前天|\d+\s*(?:秒|分钟|小时|天|周|个月|年)|\d+\s*分)\s*$/, '')
    .trim();
}

function relativeSidebarTimeMs(value = '') {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const now = Date.now();
  let match = text.match(/(\d+)\s*秒\s*$/);
  if (match) return now - Number(match[1]) * 1000;
  match = text.match(/(\d+)\s*(?:分钟|分)\s*$/);
  if (match) return now - Number(match[1]) * 60 * 1000;
  match = text.match(/(\d+)\s*小时\s*$/);
  if (match) return now - Number(match[1]) * 60 * 60 * 1000;
  match = text.match(/(\d+)\s*天\s*$/);
  if (match) return now - Number(match[1]) * 24 * 60 * 60 * 1000;
  match = text.match(/(\d+)\s*周\s*$/);
  if (match) return now - Number(match[1]) * 7 * 24 * 60 * 60 * 1000;
  if (/刚刚$/.test(text)) return now;
  if (/昨天$/.test(text)) return now - 24 * 60 * 60 * 1000;
  if (/前天$/.test(text)) return now - 2 * 24 * 60 * 60 * 1000;
  return 0;
}

function walkFiles(dir, predicate, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function listCodexSessionFiles(options = {}) {
  const now = Date.now();
  if (!options.force && codexSessionFilesCache.files.length && now - codexSessionFilesCache.at <= CODEX_SESSION_FILE_CACHE_MS) {
    return codexSessionFilesCache.files;
  }
  const files = [];
  for (const dir of CODEX_SESSIONS_DIRS.length ? CODEX_SESSIONS_DIRS : [CODEX_SESSIONS_DIR]) {
    walkFiles(dir, file => file.endsWith('.jsonl'), files);
  }
  codexSessionFilesCache = { at: now, files };
  return files;
}

function threadIdFromSessionFile(file) {
  return (path.basename(file || '').match(/([a-f0-9]{8}-[a-f0-9-]{27,})\.jsonl$/i) || [])[1] || '';
}

function normalizeComparableMessage(value) {
  return cleanUserHistoryText(value).replace(/\s+/g, ' ').trim();
}

function findLatestCodexSessionFile(options = {}) {
  const excludeThreadId = isCodexThreadId(options.excludeThreadId) ? options.excludeThreadId : '';
  const afterMs = Number(options.afterMs) || 0;
  const expectedCwd = validLocalDirectory(options.cwd || '');
  const files = listCodexSessionFiles(afterMs ? { force: true } : {});
  let best = null;
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const threadId = threadIdFromSessionFile(file);
      if (excludeThreadId && threadId === excludeThreadId) continue;
      if (afterMs && stat.mtimeMs < afterMs - 2500) continue;
      if (expectedCwd) {
        const metaCwd = validLocalDirectory(readSessionMeta(file).cwd || '');
        if (metaCwd !== expectedCwd) continue;
      }
      if (!best || stat.mtimeMs > best.mtimeMs) best = { file, mtimeMs: stat.mtimeMs };
    } catch {
      // ignore disappearing files
    }
  }
  return best && best.file;
}

function findCodexSessionFileByName(name) {
  if (!name || name.includes('/') || name.includes('..')) return null;
  const files = listCodexSessionFiles();
  return files.find(file => path.basename(file) === name) || null;
}

function findCodexSessionFileByThreadId(threadId) {
  if (!isCodexThreadId(threadId)) return null;
  const files = listCodexSessionFiles();
  let best = null;
  for (const file of files) {
    if (!path.basename(file).includes(threadId)) continue;
    try {
      const stat = fs.statSync(file);
      if (!best || stat.mtimeMs > best.mtimeMs) best = { file, mtimeMs: stat.mtimeMs };
    } catch {}
  }
  return best && best.file;
}

function latestCodexSessionFilesByThreadId(files = []) {
  const latestById = new Map();
  for (const file of files) {
    const threadId = threadIdFromSessionFile(file);
    if (!isCodexThreadId(threadId)) continue;
    try {
      const stat = fs.statSync(file);
      const previous = latestById.get(threadId);
      if (!previous || stat.mtimeMs > previous.mtimeMs || (stat.mtimeMs === previous.mtimeMs && stat.size > previous.size)) {
        latestById.set(threadId, { file, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    } catch {
      // Ignore session copies that disappear during discovery.
    }
  }
  return [...latestById.values()].map(item => item.file);
}

function isCodexThreadId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9-]{27,}$/i.test(value);
}

function readThreadIndex() {
  const indexFiles = CODEX_SESSION_INDEX_FILES.length ? CODEX_SESSION_INDEX_FILES : [CODEX_SESSION_INDEX];
  const stats = [];
  for (const file of indexFiles) {
    try {
      const stat = fs.statSync(file);
      stats.push(`${file}:${stat.mtimeMs}:${stat.size}`);
    } catch {}
  }
  const signature = stats.join('|');
  if (
    signature &&
    threadIndexCache.byId &&
    threadIndexCache.signature === signature
  ) {
    return new Map(threadIndexCache.byId);
  }
  const byId = new Map();
  for (const indexFile of indexFiles) {
    let lines = [];
    try {
      lines = fs.readFileSync(indexFile, 'utf8').split('\n').filter(Boolean);
    } catch {
      continue;
    }
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (!item.id) continue;
        const previous = byId.get(item.id);
        const previousMs = Date.parse(previous?.updatedAt || '') || 0;
        const nextMs = Date.parse(item.updated_at || '') || 0;
        if (previous && previousMs > nextMs) continue;
        byId.set(item.id, {
          id: item.id,
          name: item.thread_name || '',
          updatedAt: item.updated_at || '',
        });
      } catch {}
    }
  }
  if (signature) threadIndexCache = { signature, byId: new Map(byId) };
  return byId;
}

function findFirstCodexUserMessage(file, maxBytes = CODEX_TITLE_SCAN_BYTES) {
  let stat;
  try { stat = fs.statSync(file); } catch { return ''; }
  const cacheKey = `${file}:${fileCacheSignature(stat)}:${maxBytes}`;
  if (firstUserMessageCache.has(cacheKey)) return firstUserMessageCache.get(cacheKey);
  const limit = Math.min(stat.size, maxBytes);
  const chunkSize = 64 * 1024;
  const maxLineBytes = 2 * 1024 * 1024;
  let fd;
  let carry = '';
  let skippingLongLine = false;

  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(chunkSize);
    let offset = 0;
    while (offset < limit) {
      const bytes = fs.readSync(fd, buffer, 0, Math.min(chunkSize, limit - offset), offset);
      if (!bytes) break;
      offset += bytes;
      let text = buffer.toString('utf8', 0, bytes);

      if (skippingLongLine) {
        const newline = text.indexOf('\n');
        if (newline < 0) continue;
        text = text.slice(newline + 1);
        skippingLongLine = false;
      }

      carry += text;
      if (carry.length > maxLineBytes) {
        const newline = carry.indexOf('\n');
        if (newline < 0) {
          carry = '';
          skippingLongLine = true;
          continue;
        }
      }

      let newlineIndex;
      while ((newlineIndex = carry.indexOf('\n')) >= 0) {
        const line = carry.slice(0, newlineIndex);
        carry = carry.slice(newlineIndex + 1);
        if (!line.trim()) continue;
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        const payload = item.payload || {};
        if (item.type === 'event_msg' && payload.type === 'user_message') {
          const title = summarizeThreadTitle(payload.message || '');
          if (title) return boundedSet(firstUserMessageCache, cacheKey, title);
        }
      }
    }

    if (carry.trim() && carry.length <= maxLineBytes) {
      try {
        const item = JSON.parse(carry);
        const payload = item.payload || {};
        if (item.type === 'event_msg' && payload.type === 'user_message') {
          return boundedSet(firstUserMessageCache, cacheKey, summarizeThreadTitle(payload.message || ''));
        }
      } catch {}
    }
  } catch {
    return '';
  } finally {
    if (typeof fd === 'number') {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return boundedSet(firstUserMessageCache, cacheKey, '');
}

function findCodexUserMessageAt(file, { latest = false, maxBytes = CODEX_TITLE_SCAN_BYTES } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { return ''; }
  const cache = latest ? latestUserMessageAtCache : firstUserMessageAtCache;
  const scanBytes = latest ? Math.min(stat.size, Math.max(CODEX_SESSION_TAIL_BYTES, 16 * 1024 * 1024)) : Math.min(stat.size, maxBytes);
  const cacheKey = `${file}:${fileCacheSignature(stat)}:${latest ? 'latest' : `first:${maxBytes}`}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const chunkSize = 64 * 1024;
  const maxLineBytes = 2 * 1024 * 1024;
  let fd;
  let carry = '';
  let skippingLongLine = false;
  let found = '';

  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(chunkSize);
    let offset = latest ? Math.max(0, stat.size - scanBytes) : 0;
    const limit = latest ? stat.size : scanBytes;
    if (offset > 0) {
      const bytes = fs.readSync(fd, buffer, 0, Math.min(chunkSize, limit - offset), offset);
      const text = buffer.toString('utf8', 0, bytes);
      const newline = text.indexOf('\n');
      if (newline >= 0) carry = text.slice(newline + 1);
      else skippingLongLine = true;
      offset += bytes;
    }

    while (offset < limit) {
      const bytes = fs.readSync(fd, buffer, 0, Math.min(chunkSize, limit - offset), offset);
      if (!bytes) break;
      offset += bytes;
      let text = buffer.toString('utf8', 0, bytes);

      if (skippingLongLine) {
        const newline = text.indexOf('\n');
        if (newline < 0) continue;
        text = text.slice(newline + 1);
        skippingLongLine = false;
      }

      carry += text;
      if (carry.length > maxLineBytes) {
        const newline = carry.indexOf('\n');
        if (newline < 0) {
          carry = '';
          skippingLongLine = true;
          continue;
        }
      }

      let newlineIndex;
      while ((newlineIndex = carry.indexOf('\n')) >= 0) {
        const line = carry.slice(0, newlineIndex);
        carry = carry.slice(newlineIndex + 1);
        if (!line.trim()) continue;
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        const payload = item.payload || {};
        if (item.type === 'event_msg' && payload.type === 'user_message' && item.timestamp) {
          if (!latest) return boundedSet(cache, cacheKey, item.timestamp);
          found = item.timestamp;
        }
      }
    }

    if (carry.trim() && carry.length <= maxLineBytes) {
      try {
        const item = JSON.parse(carry);
        const payload = item.payload || {};
        if (item.type === 'event_msg' && payload.type === 'user_message' && item.timestamp) {
          if (!latest) return boundedSet(cache, cacheKey, item.timestamp);
          found = item.timestamp;
        }
      } catch {}
    }
  } catch {
    return '';
  } finally {
    if (typeof fd === 'number') {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return boundedSet(cache, cacheKey, found);
}

function findFirstCodexUserMessageAt(file, maxBytes = CODEX_TITLE_SCAN_BYTES) {
  return findCodexUserMessageAt(file, { latest: false, maxBytes });
}

function findLatestCodexUserMessageAt(file) {
  return findCodexUserMessageAt(file, { latest: true });
}

function readSessionMeta(file) {
  let stat = null;
  try { stat = fs.statSync(file); } catch {}
  const cacheKey = stat ? `${file}:${fileCacheSignature(stat)}` : '';
  if (cacheKey && sessionMetaCache.has(cacheKey)) return sessionMetaCache.get(cacheKey);
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(64 * 1024);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const lines = buffer.toString('utf8', 0, bytes).split('\n').filter(Boolean).slice(0, 80);
      for (const line of lines) {
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        if (item.type === 'session_meta' && item.payload) return cacheKey ? boundedSet(sessionMetaCache, cacheKey, item.payload) : item.payload;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return cacheKey ? boundedSet(sessionMetaCache, cacheKey, {}) : {};
}

function isSubagentSessionMeta(meta = {}) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.thread_source === 'subagent') return true;
  const source = meta.source;
  if (source && typeof source === 'object' && source.subagent) return true;
  return Boolean(meta.parent_thread_id && (meta.agent_nickname || meta.agent_role || meta.multi_agent_version));
}

function userMessageMatchScore(file, sinceMs = 0, text = '') {
  const expected = normalizeComparableMessage(text);
  const items = readJsonlTailObjects(file, CODEX_TITLE_SCAN_BYTES);
  let score = 0;
  for (const item of items) {
    const payload = item.payload || {};
    if (item.type !== 'event_msg' || payload.type !== 'user_message') continue;
    const t = Date.parse(item.timestamp || '');
    if (sinceMs && Number.isFinite(t) && t < sinceMs - 2500) continue;
    const actual = normalizeComparableMessage(payload.message || '');
    if (!actual && expected) continue;
    score = Math.max(score, 10);
    if (Number.isFinite(t)) score += Math.max(0, Math.min(25, Math.round((t - sinceMs) / 1000) + 20));
    if (expected && actual) {
      if (actual === expected) score += 100;
      else if (actual.includes(expected) || expected.includes(actual)) score += 70;
    }
  }
  return score;
}

function findCodexSessionFileForNewSend(options = {}) {
  const sinceMs = Number(options.sinceMs) || 0;
  const text = typeof options.text === 'string' ? options.text : '';
  const expectedCwd = validLocalDirectory(options.cwd || '');
  const excludeThreadId = isCodexThreadId(options.excludeThreadId) ? options.excludeThreadId : '';
  const files = listCodexSessionFiles({ force: true });
  let best = null;
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const threadId = threadIdFromSessionFile(file);
      if (excludeThreadId && threadId === excludeThreadId) continue;
      if (sinceMs && stat.mtimeMs < sinceMs - 2500) continue;
      let score = userMessageMatchScore(file, sinceMs, text);
      if (score <= 0 && text.trim()) continue;
      const metaCwd = validLocalDirectory(readSessionMeta(file).cwd || '');
      if (expectedCwd) {
        if (metaCwd !== expectedCwd) continue;
        score += 35;
      }
      score += Math.max(0, Math.min(20, Math.round((stat.mtimeMs - sinceMs) / 1000) + 10));
      if (!best || score > best.score || (score === best.score && stat.mtimeMs > best.mtimeMs)) {
        best = { file, score, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // ignore disappearing files
    }
  }
  return best && best.file;
}

async function waitForCodexSessionFileForNewSend(options = {}, timeoutMs = 2600) {
  const deadline = Date.now() + timeoutMs;
  let file = null;
  while (Date.now() <= deadline) {
    file = findCodexSessionFileForNewSend(options);
    if (file) return file;
    await delay(220);
  }
  return findCodexSessionFileForNewSend(options);
}

function readJsonlTailObjects(file, maxBytes) {
  let stat;
  try { stat = fs.statSync(file); } catch { return []; }
  const start = Math.max(0, stat.size - maxBytes);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (typeof fd === 'number') {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function summarizeCodexRuntimeItems(items, stat = null) {
  let status = 'idle';
  let active = false;
  let startedAt = '';
  let completedAt = '';
  let updatedAt = stat ? new Date(stat.mtimeMs).toISOString() : '';
  let turnId = '';
  let sawRuntimeActivity = false;
  let sawTaskMarker = false;

  for (const item of items) {
    const payload = item.payload || {};
    if (item.timestamp) updatedAt = item.timestamp;
    if (item.type === 'response_item' || (item.type === 'event_msg' && payload.type && !String(payload.type).startsWith('task_'))) {
      sawRuntimeActivity = true;
    }
    if (item.type === 'turn_context' && payload.turn_id) turnId = payload.turn_id;
    if (item.type === 'event_msg' && payload.type === 'task_started') {
      sawTaskMarker = true;
      status = 'running';
      active = true;
      startedAt = item.timestamp || startedAt;
      completedAt = '';
      turnId = payload.turn_id || turnId;
      updatedAt = item.timestamp || updatedAt;
    }
    if (item.type === 'event_msg' && payload.type === 'task_complete') {
      sawTaskMarker = true;
      status = 'complete';
      active = false;
      completedAt = item.timestamp || completedAt;
      updatedAt = item.timestamp || updatedAt;
    }
    if (item.type === 'event_msg' && isTerminalFailurePayload(payload)) {
      sawTaskMarker = true;
      status = 'error';
      active = false;
      completedAt = item.timestamp || completedAt;
      turnId = payload.turn_id || turnId;
      updatedAt = item.timestamp || updatedAt;
    }
  }

  return { status, active, startedAt, completedAt, updatedAt, turnId, sawRuntimeActivity, sawTaskMarker };
}

function quickCodexRuntimeFromFile(file, stat = null) {
  let fileStat = stat;
  if (!fileStat) {
    try { fileStat = fs.statSync(file); } catch { fileStat = null; }
  }
  const cacheKey = fileStat ? `${file}:${fileCacheSignature(fileStat)}` : '';
  if (cacheKey && runtimeSummaryCache.has(cacheKey)) return runtimeSummaryCache.get(cacheKey);
  const isFresh = fileStat ? Date.now() - fileStat.mtimeMs <= CODEX_RUNTIME_STALE_MS : false;
  let runtime = summarizeCodexRuntimeItems(readJsonlTailObjects(file, CODEX_ACTIVITY_TAIL_BYTES), fileStat);

  if (
    runtime.status === 'idle' &&
    runtime.sawRuntimeActivity &&
    !runtime.sawTaskMarker &&
    isFresh &&
    fileStat &&
    fileStat.size > CODEX_ACTIVITY_TAIL_BYTES
  ) {
    runtime = summarizeCodexRuntimeItems(readJsonlTailObjects(file, CODEX_ACTIVITY_LOOKBACK_BYTES), fileStat);
  }

  if (runtime.status === 'idle' && runtime.sawRuntimeActivity && !runtime.sawTaskMarker && isFresh) {
    runtime.status = 'running';
    runtime.active = true;
  }
  if (runtime.status === 'running' && fileStat && !isFresh) {
    runtime.status = 'idle';
    runtime.active = false;
  }

  const { status, active, startedAt, completedAt, updatedAt, turnId } = runtime;
  return cacheKey
    ? boundedSet(runtimeSummaryCache, cacheKey, { status, active, startedAt, completedAt, updatedAt, turnId }, 600)
    : { status, active, startedAt, completedAt, updatedAt, turnId };
}

function latestCodexThreadSnippet(file) {
  const items = readJsonlTailObjects(file, CODEX_ACTIVITY_TAIL_BYTES);
  const compactedTexts = collectCompactedInternalTexts(items);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i] || {};
    const payload = item.payload || {};
    let text = '';

    if (item.type === 'event_msg') {
      if (payload.type === 'user_message') text = cleanUserHistoryText(payload.message || '');
      else if (payload.type === 'agent_message') text = sanitizeAssistantHistoryTextForItems(payload.message || '', compactedTexts);
      else if (payload.type === 'task_started') text = '开始处理新的任务';
      else if (payload.type === 'task_complete') text = sanitizeAssistantHistoryTextForItems(payload.last_agent_message || '', compactedTexts) || '回复完成';
      else text = extractFailureTextFromPayload(payload);
    } else if (item.type === 'response_item') {
      if (payload.type === 'reasoning') text = extractReasoningText(payload);
      else if (payload.type === 'function_call') text = formatToolCall(payload);
      else if (payload.type === 'message') text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
    }

    text = stripResponseAttachmentReferences(normalizeHistoryText(text))
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) {
      return {
        text: truncateText(text, 140),
        at: item.timestamp || '',
      };
    }
  }
  return { text: '', at: '' };
}

function envBool(name, fallback = false) {
  if (!Object.prototype.hasOwnProperty.call(process.env, name)) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || '').trim().toLowerCase());
}

function taskCompletionNotifySettings() {
  const stateSettings = normalizeTaskCompletionNotifySettings(readCodexMiniState().taskCompletionNotify);
  const envRecipient = String(
    process.env.CODEX_MINI_TASK_COMPLETION_IMESSAGE_TO ||
    process.env.CODEX_MINI_IMESSAGE_NOTIFY_TO ||
    ''
  ).trim();
  const envEnabled = Object.prototype.hasOwnProperty.call(process.env, 'CODEX_MINI_TASK_COMPLETION_NOTIFY_ENABLED')
    ? envBool('CODEX_MINI_TASK_COMPLETION_NOTIFY_ENABLED', false)
    : Object.prototype.hasOwnProperty.call(process.env, 'CODEX_MINI_IMESSAGE_NOTIFY_ENABLED')
      ? envBool('CODEX_MINI_IMESSAGE_NOTIFY_ENABLED', false)
      : stateSettings.enabled;

  return {
    enabled: envEnabled,
    channel: 'imessage',
    recipient: envRecipient || stateSettings.recipient,
  };
}

function readTaskCompletionNotifyStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(TASK_COMPLETION_NOTIFY_STORE_FILE, 'utf8'));
    const sent = parsed.sent && typeof parsed.sent === 'object' ? parsed.sent : {};
    return { sent };
  } catch {
    return { sent: {} };
  }
}

function writeTaskCompletionNotifyStore(store = {}) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const sentSource = store.sent && typeof store.sent === 'object' ? store.sent : {};
  const cutoff = Date.now() - TASK_COMPLETION_NOTIFY_RECENT_MS;
  const rows = Object.entries(sentSource)
    .map(([key, value]) => {
      const sentAt = typeof value === 'string' ? value : value?.sentAt || '';
      return { key, sentAt, ms: Date.parse(sentAt) || 0 };
    })
    .filter(row => row.key && (!row.ms || row.ms >= cutoff))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 1000);
  const sent = Object.fromEntries(rows.map(row => [row.key, row.sentAt || new Date().toISOString()]));
  fs.writeFileSync(TASK_COMPLETION_NOTIFY_STORE_FILE, `${JSON.stringify({ sent }, null, 2)}\n`, 'utf8');
  return { sent };
}

function taskCompletionAlreadyNotified(key) {
  if (!key) return true;
  return Object.prototype.hasOwnProperty.call(readTaskCompletionNotifyStore().sent, key);
}

function markTaskCompletionNotified(key) {
  if (!key) return;
  const store = readTaskCompletionNotifyStore();
  store.sent[key] = new Date().toISOString();
  writeTaskCompletionNotifyStore(store);
}

function formatNotifyDuration(ms) {
  const value = Number(ms) || 0;
  if (!value) return '';
  const seconds = Math.max(1, Math.round(value / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) return restSeconds ? `${minutes}分${restSeconds}秒` : `${minutes}分钟`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `${hours}小时${restMinutes}分钟` : `${hours}小时`;
}

function cleanNotificationSummary(text = '') {
  return stripResponseAttachmentReferences(normalizeHistoryText(text))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function displayTitleForCompletion(file, threadId, fallback = '') {
  const state = readCodexMiniState();
  const override = state.titleOverrides && state.titleOverrides[threadId];
  if (override && typeof override.name === 'string' && override.name.trim()) {
    return summarizeThreadTitle(override.name, 28);
  }
  const indexed = readThreadIndex().get(threadId);
  if (indexed && !isPlaceholderThreadName(indexed.name)) return summarizeThreadTitle(indexed.name, 28);
  return summarizeThreadTitle(fallback || findFirstCodexUserMessage(file) || 'Codex', 28) || 'Codex';
}

function taskCompletionsForNotification(file) {
  const threadId = threadIdFromSessionFile(file);
  if (!isCodexThreadId(threadId)) return [];

  const items = readJsonlTailObjects(file, Math.max(CODEX_SESSION_TAIL_BYTES, CODEX_ACTIVITY_LOOKBACK_BYTES));
  const compactedTexts = collectCompactedInternalTexts(items);
  let currentTurnId = '';
  let currentStartedAt = '';
  let currentUserTitle = '';
  let latestUserTitle = '';
  let latestAssistantText = '';
  const completions = [];

  for (const item of items) {
    const payload = item.payload || {};
    if (item.type === 'event_msg' && payload.type === 'user_message') {
      const title = summarizeThreadTitle(payload.message || '', 28);
      if (title) latestUserTitle = title;
    }
    if (item.type === 'event_msg' && payload.type === 'task_started') {
      currentTurnId = payload.turn_id || '';
      currentStartedAt = item.timestamp || '';
      currentUserTitle = latestUserTitle;
      latestAssistantText = '';
    }
    if (item.type === 'turn_context' && payload.turn_id) currentTurnId = payload.turn_id || currentTurnId;
    if (item.type === 'event_msg' && payload.type === 'agent_message' && payload.message) {
      latestAssistantText = sanitizeAssistantHistoryTextForItems(payload.message, compactedTexts);
    }
    if (item.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
      const text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
      if (text) latestAssistantText = text;
    }
    if (item.type === 'event_msg' && payload.type === 'task_complete') {
      const completedAt = item.timestamp || '';
      const completedMs = Date.parse(completedAt) || 0;
      const startedMs = Date.parse(currentStartedAt) || 0;
      const turnId = payload.turn_id || currentTurnId || '';
      const key = `${threadId}:${turnId || currentStartedAt || completedAt}`;
      const title = displayTitleForCompletion(file, threadId, currentUserTitle || latestUserTitle);
      completions.push({
        key,
        threadId,
        title,
        startedAt: currentStartedAt,
        completedAt,
        completedMs,
        durationMs: startedMs && completedMs ? Math.max(0, completedMs - startedMs) : 0,
        summary: cleanNotificationSummary(sanitizeAssistantHistoryTextForItems(payload.last_agent_message || '', compactedTexts) || latestAssistantText || 'Codex 已完成回复'),
      });
    }
  }

  return completions;
}

function buildTaskCompletionNotificationMessage(completion) {
  const rawTitle = summarizeThreadTitle(completion.title || 'Codex', 28) || 'Codex';
  const title = `任务已完成：${rawTitle}`;
  const summary = wrapNotificationSummary(completion.summary || 'Codex 已完成回复');
  const duration = formatNotifyDuration(completion.durationMs);
  const summaryLines = summary.split('\n').filter(Boolean);
  const lines = [title, `完成情况：${summaryLines.shift() || 'Codex 已完成回复'}`];
  lines.push(...summaryLines);
  if (duration) lines.push(`用时：${duration}`);
  return lines.join('\n');
}

function wrapNotificationSummary(text = '', options = {}) {
  const maxLength = Number(options.maxLength) || 220;
  const lineLength = Number(options.lineLength) || 42;
  const maxLines = Number(options.maxLines) || 6;
  const summary = truncateText(cleanNotificationSummary(text), maxLength) || 'Codex 已完成回复';
  const normalized = summary
    .replace(/\s+([-*•]\s+)/g, '\n$1')
    .replace(/\s*(。|！|？|；|;|!|\?)\s*/g, '$1\n')
    .replace(/\s*(，|、)\s*/g, '$1');
  const lines = [];
  for (const rawPart of normalized.split('\n')) {
    const part = rawPart.trim();
    if (!part) continue;
    let current = '';
    for (const token of part.match(new RegExp(`.{1,${lineLength}}`, 'g')) || [part]) {
      if (!current) current = token;
      else if ((current + token).length <= lineLength) current += token;
      else {
        lines.push(current);
        current = token;
      }
    }
    if (current) lines.push(current);
    if (lines.length >= maxLines) break;
  }
  return lines.slice(0, maxLines).join('\n') || summary;
}

function sendIMessage(recipient, message) {
  const address = String(recipient || '').trim();
  if (!address) return Promise.reject(new Error('iMessage recipient is empty'));
  const script = `
on run argv
  set targetAddress to item 1 of argv
  set bodyText to item 2 of argv
  tell application "Messages"
    set targetService to 1st service whose service type = iMessage
    set targetBuddy to buddy targetAddress of targetService
    send bodyText to targetBuddy
  end tell
end run
`;
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script, address, message], { timeout: 15000 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${error.message}${stderr ? `: ${String(stderr).trim()}` : ''}`;
        reject(error);
        return;
      }
      resolve(String(stdout || '').trim());
    });
  });
}

async function checkTaskCompletionNotifications() {
  if (taskCompletionNotifyBusy) return;
  const settings = taskCompletionNotifySettings();
  if (!settings.enabled || !settings.recipient || TASK_COMPLETION_NOTIFY_POLL_MS <= 0) return;
  taskCompletionNotifyBusy = true;
  try {
    const now = Date.now();
    const startedAt = taskCompletionNotifyStartedAt || now;
    const files = listCodexSessionFiles({ force: true })
      .map(file => {
        try {
          const stat = fs.statSync(file);
          return { file, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(10, TASK_COMPLETION_NOTIFY_SCAN_LIMIT));

    for (const row of files) {
      if (row.mtimeMs < startedAt - TASK_COMPLETION_NOTIFY_RECENT_MS) break;
      const completions = taskCompletionsForNotification(row.file);
      for (const completion of completions) {
        if (!completion || !completion.completedMs) continue;
        if (completion.completedMs < startedAt - 2000) continue;
        if (completion.completedMs < now - TASK_COMPLETION_NOTIFY_RECENT_MS) continue;
        if (taskCompletionNotifyInFlight.has(completion.key) || taskCompletionAlreadyNotified(completion.key)) continue;

        taskCompletionNotifyInFlight.add(completion.key);
        try {
          await sendIMessage(settings.recipient, buildTaskCompletionNotificationMessage(completion));
          markTaskCompletionNotified(completion.key);
        } finally {
          taskCompletionNotifyInFlight.delete(completion.key);
        }
      }
    }
  } catch (error) {
    console.warn('Codex Mini task completion iMessage notification failed:', error?.message || error);
  } finally {
    taskCompletionNotifyBusy = false;
  }
}

function startTaskCompletionNotificationWatcher() {
  if (!ENABLE_TASK_COMPLETION_IMESSAGE || taskCompletionNotifyTimer || TASK_COMPLETION_NOTIFY_POLL_MS <= 0) return;
  taskCompletionNotifyStartedAt = Date.now();
  const firstRun = setTimeout(() => {
    checkTaskCompletionNotifications().catch(error => {
      console.warn('Codex Mini task completion notification startup check failed:', error?.message || error);
    });
  }, 1500);
  firstRun.unref?.();
  taskCompletionNotifyTimer = setInterval(() => {
    checkTaskCompletionNotifications().catch(error => {
      console.warn('Codex Mini task completion notification check failed:', error?.message || error);
    });
  }, TASK_COMPLETION_NOTIFY_POLL_MS);
  taskCompletionNotifyTimer.unref?.();
}

function displayPathName(cwd) {
  if (!cwd) return '对话';
  const normalized = path.normalize(cwd);
  if (normalized === os.homedir()) return '~';
  if (normalized === path.parse(normalized).root) return normalized;
  return path.basename(normalized) || normalized;
}

function classifyThreadProject(cwd) {
  const normalized = cwd ? path.normalize(cwd) : '';
  const codexScratchRoot = path.join(os.homedir(), 'Documents', 'Codex');
  const relativeToScratch = normalized ? path.relative(codexScratchRoot, normalized) : '';
  const normalizedForMatch = normalized.replace(/\\/g, '/');
  const isGeneratedProjectless = Boolean(
    normalized &&
    (
      (relativeToScratch &&
        !relativeToScratch.startsWith('..') &&
        !path.isAbsolute(relativeToScratch) &&
        /^\d{4}-\d{2}-\d{2}(?:$|[\\/])/.test(relativeToScratch))
      || /\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(?:\/|$)/i.test(normalizedForMatch)
    )
  );

  if (!normalized || isGeneratedProjectless) {
    return {
      isProjectThread: false,
      projectKey: 'conversation',
      projectName: '对话',
      projectPath: '',
    };
  }

  return {
    isProjectThread: true,
    projectKey: normalized,
    projectName: displayPathName(normalized),
    projectPath: normalized,
  };
}

function listCodexThreads(limit = 80, options = {}) {
  const normalizedLimit = Math.max(1, Math.min(500, Number(limit) || 80));
  const force = Boolean(options.force);
  const syncRestoredArchived = Boolean(options.syncRestoredArchived);
  const includeSubagents = Boolean(options.includeSubagents);
  const allowedThreadIds = options.allowedThreadIds instanceof Set ? options.allowedThreadIds : null;
  const scopeKey = allowedThreadIds ? [...allowedThreadIds].sort().join(',') : 'all';
  const cacheKey = `${normalizedLimit}:${syncRestoredArchived ? 'sync' : 'normal'}:${includeSubagents ? 'with-subagents' : 'no-subagents'}:${scopeKey}`;
  if (force) invalidateCodexThreadDiscoveryCaches({ deep: true });
  const cached = codexThreadListCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at <= CODEX_THREAD_LIST_CACHE_MS) return cached.threads;
  let miniState = readCodexMiniState();
  const sessionFiles = listCodexSessionFiles({ force });
  if (syncRestoredArchived && Array.isArray(miniState.archivedThreadIds) && miniState.archivedThreadIds.length) {
    const activeSessionThreadIds = new Set(sessionFiles.map(threadIdFromSessionFile).filter(isCodexThreadId));
    const nextArchivedThreadIds = miniState.archivedThreadIds.filter(id => !activeSessionThreadIds.has(id));
    if (nextArchivedThreadIds.length !== miniState.archivedThreadIds.length) {
      miniState = writeCodexMiniState({ ...miniState, archivedThreadIds: nextArchivedThreadIds });
    }
  }
  const pinnedThreadIds = new Set(miniState.pinnedThreadIds || []);
  const archivedThreadIds = new Set(miniState.archivedThreadIds || []);
  const titleOverrides = miniState.titleOverrides || {};
  const byId = readThreadIndex();
  for (const file of latestCodexSessionFilesByThreadId(sessionFiles)) {
    const match = path.basename(file).match(/([a-f0-9]{8}-[a-f0-9-]{27,})\.jsonl$/i);
    if (!match) continue;
    const id = match[1];
    try {
      const stat = fs.statSync(file);
      const meta = readSessionMeta(file);
      if (!includeSubagents && isSubagentSessionMeta(meta)) continue;
      const runtime = quickCodexRuntimeFromFile(file, stat);
      const latestSnippet = latestCodexThreadSnippet(file);
      const firstUserMessageAt = findFirstCodexUserMessageAt(file);
      const latestUserMessageAt = findLatestCodexUserMessageAt(file);
      const project = classifyThreadProject(meta.cwd || '');
      const existing = byId.get(id) || { id, name: '', updatedAt: '' };
      const fallbackName = isPlaceholderThreadName(existing.name) ? findFirstCodexUserMessage(file) : '';
      existing.name = isPlaceholderThreadName(existing.name) ? (fallbackName || '未命名线程') : existing.name;
      existing.nameSource = fallbackName && existing.name === fallbackName ? 'first_user_message' : 'index';
      const override = titleOverrides[id];
      if (override && typeof override.name === 'string' && override.name.trim()) {
        const overrideTime = Date.parse(override.renamedAt || '') || 0;
        const indexTime = Date.parse(existing.updatedAt || '') || 0;
        if (!indexTime || !overrideTime || indexTime <= overrideTime + 2000 || existing.name === override.name || isPlaceholderThreadName(existing.name)) {
          existing.name = override.name.trim();
          existing.nameSource = 'codex_mini_override';
        }
      }
      existing.sessionFile = path.basename(file);
      existing.mtimeMs = stat.mtimeMs;
      existing.updatedAt = existing.updatedAt || meta.timestamp || new Date(stat.mtimeMs).toISOString();
      existing.effectiveUpdatedMs = Math.max(Date.parse(existing.updatedAt) || 0, stat.mtimeMs || 0);
      existing.cwd = meta.cwd || '';
      existing.source = meta.source || '';
      existing.threadSource = meta.thread_source || '';
      existing.runtimeStatus = runtime.status;
      existing.runtimeActive = runtime.active;
      existing.runtimeStartedAt = runtime.startedAt;
      existing.runtimeCompletedAt = runtime.completedAt;
      existing.runtimeUpdatedAt = runtime.updatedAt;
      existing.runtimeTurnId = runtime.turnId;
      existing.latestSnippet = latestSnippet.text;
      existing.latestSnippetAt = latestSnippet.at;
      existing.firstUserMessageAt = firstUserMessageAt || existing.firstUserMessageAt || meta.timestamp || existing.updatedAt || '';
      existing.latestUserMessageAt = latestUserMessageAt || existing.latestUserMessageAt || existing.firstUserMessageAt || meta.timestamp || existing.updatedAt || '';
      existing.pinned = pinnedThreadIds.has(id);
      Object.assign(existing, project);
      byId.set(id, existing);
    } catch {}
  }
  const threads = [...byId.values()]
    .filter(item => item.sessionFile && !archivedThreadIds.has(item.id) && (!allowedThreadIds || allowedThreadIds.has(item.id)))
    .map(item => {
      const effectiveUpdatedMs = item.effectiveUpdatedMs || Math.max(Date.parse(item.updatedAt) || 0, item.mtimeMs || 0);
      const userSortMs = Math.max(
        Date.parse(item.latestUserMessageAt || '') || 0,
        Date.parse(item.runtimeStartedAt || '') || 0,
        Date.parse(item.firstUserMessageAt || '') || 0
      );
      const guardianSortMs = userSortMs || effectiveUpdatedMs;
      return { ...item, effectiveUpdatedMs, effectiveUpdatedAt: new Date(effectiveUpdatedMs).toISOString(), guardianSortMs };
    })
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.guardianSortMs - a.guardianSortMs || b.effectiveUpdatedMs - a.effectiveUpdatedMs)
    .slice(0, normalizedLimit);
  boundedSet(codexThreadListCache, cacheKey, { at: Date.now(), threads }, 20);
  return threads;
}

function rememberRemoteThreadMeta(item = {}) {
  if (!isCodexThreadId(item.id) || !item.remoteHostId) return;
  boundedSet(remoteThreadMetaCache, item.id, {
    id: item.id,
    remoteHostId: item.remoteHostId,
    remoteAlias: item.remoteAlias || safeRemoteSshAlias(item.remoteHostId),
    projectName: item.projectName || '',
    projectId: item.remoteProjectId || '',
    name: item.name || '',
  }, 500);
}

function rememberRemoteThreadMetaFromPayload(payload = {}, threadId = '') {
  const id = isCodexThreadId(threadId) ? threadId : (isCodexThreadId(payload.id) ? payload.id : '');
  if (!id) return;
  const remoteAlias = safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || '');
  const remoteHostId = normalizeRemoteThreadHostId(payload.remoteHostId || '') || (remoteAlias ? `remote-ssh-discovered:${remoteAlias}` : '');
  if (!remoteHostId) return;
  rememberRemoteThreadMeta({
    id,
    remoteHostId,
    remoteAlias,
    remoteProjectId: payload.remoteProjectId || payload.projectId || '',
    projectName: payload.projectName || '',
    name: payload.name || payload.title || '',
  });
}

function rememberRemoteThreadHost(item = {}) {
  const host = normalizeRemoteThreadHosts([item])[0];
  if (!host) return;
  const state = readCodexMiniState();
  const current = normalizeRemoteThreadHosts(state.remoteThreadHosts);
  const next = [host, ...current.filter(item => item.remoteHostId !== host.remoteHostId && item.remoteAlias !== host.remoteAlias)].slice(0, 20);
  writeCodexMiniState({ ...state, remoteThreadHosts: next });
}

function remoteThreadFromSessionSummary(summary = {}, host = {}) {
  const id = String(summary.id || '').trim();
  if (!isCodexThreadId(id)) return null;
  const remoteAlias = safeRemoteSshAlias(host.remoteAlias || host.remoteHostId || '');
  if (!remoteAlias) return null;
  const remoteHostId = host.remoteHostId || `remote-ssh-discovered:${remoteAlias}`;
  const updatedMs = Number(summary.mtimeMs) || Date.parse(summary.updatedAt || summary.timestamp || '') || Date.now();
  // 同一台 SSH 主机上可能有多个 Codex 项目（不同工作目录）。会话文件本身不带“桌面项目”信息，
  // 若用 host 记住的单一 projectName，会把整台主机的会话都并进同一个项目（客户反馈：同主机的第二个项目被吞）。
  // 改用每个会话自己的 cwd 区分项目：projectKey 以 cwd 为准，projectName 取 cwd 末段目录名。
  const cwd = String(summary.cwd || '').trim();
  const cwdName = cwd ? (cwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '') : '';
  const projectName = cwdName || host.projectName || remoteAlias;
  const projectDiscriminator = cwd || host.remoteProjectId || projectName;
  const name = String(summary.name || '').replace(/\s+/g, ' ').trim() || '未命名线程';
  return {
    id,
    name,
    nameSource: summary.nameSource || 'remote_session',
    updatedAt: new Date(updatedMs).toISOString(),
    effectiveUpdatedMs: updatedMs,
    effectiveUpdatedAt: new Date(updatedMs).toISOString(),
    guardianSortMs: updatedMs,
    mtimeMs: updatedMs,
    cwd: summary.cwd || '',
    source: 'remote_ssh_session',
    threadSource: 'remote_ssh',
    sessionFile: '',
    remoteSessionFile: summary.remoteSessionFile || '',
    latestSnippet: summary.latestSnippet || name,
    latestSnippetAt: new Date(updatedMs).toISOString(),
    firstUserMessageAt: summary.firstUserMessageAt || summary.timestamp || new Date(updatedMs).toISOString(),
    latestUserMessageAt: summary.latestUserMessageAt || summary.timestamp || new Date(updatedMs).toISOString(),
    runtimeStatus: 'idle',
    runtimeActive: false,
    pinned: false,
    isProjectThread: true,
    projectKey: `remote:${remoteHostId}:${projectDiscriminator}`,
    projectName,
    projectPath: cwd,
    remoteProjectId: host.remoteProjectId || '',
    remoteHostId,
    remoteAlias,
    domThreadId: `local:${id}`,
    isRemoteThread: true,
  };
}

async function runRemoteSshOutput(remoteAlias, script, timeoutMs = CODEX_REMOTE_HISTORY_TIMEOUT_MS) {
  const alias = safeRemoteSshAlias(remoteAlias);
  if (!alias) return { ok: false, stdout: '', stderr: 'bad remote alias' };
  return runCommandOutput(sshCommandPath(), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', alias, script], timeoutMs);
}

async function runRemoteSshBuffer(remoteAlias, script, timeoutMs = CODEX_REMOTE_HISTORY_TIMEOUT_MS, maxBuffer = 8 * 1024 * 1024) {
  const alias = safeRemoteSshAlias(remoteAlias);
  if (!alias) return { ok: false, stdout: Buffer.alloc(0), stderr: 'bad remote alias' };
  return runCommandBuffer(sshCommandPath(), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', alias, script], timeoutMs, maxBuffer);
}

async function listRemoteHostThreads(host = {}, options = {}) {
  const remoteAlias = safeRemoteSshAlias(host.remoteAlias || host.remoteHostId || '');
  if (!remoteAlias) return [];
  const cacheKey = `${remoteAlias}:${options.limit || 40}`;
  const cached = remoteHostThreadListCache.get(cacheKey);
  if (cached) {
    const age = Date.now() - cached.at;
    // 主机刚失败过就退避，不要每轮都等 SSH 连接超时拖慢线程列表；force 也只允许 15 秒后重试
    const ttl = cached.failed
      ? (options.force ? 15000 : CODEX_REMOTE_THREAD_LIST_FAILURE_CACHE_MS)
      : (options.force ? 0 : CODEX_REMOTE_THREAD_LIST_CACHE_MS);
    if (ttl && age <= ttl) return cached.threads;
  }
  const script = `python3 - <<'PY'
import glob, json, os, re, sqlite3
titles = {}
database = os.path.expanduser("~/.codex/state_5.sqlite")
if os.path.isfile(database):
    try:
        connection = sqlite3.connect("file:" + database + "?mode=ro", uri=True)
        for thread_id, title in connection.execute("select id, title from threads where archived = 0"):
            if thread_id and title:
                titles[str(thread_id)] = str(title).strip()
        connection.close()
    except Exception:
        titles = {}
rows = []
for f in glob.glob(os.path.expanduser("~/.codex/sessions/**/*.jsonl"), recursive=True):
    try:
        st = os.stat(f)
    except OSError:
        continue
    rows.append((st.st_mtime, f))
rows.sort(reverse=True)
out = []
for mtime, f in rows[:${Math.max(1, Math.min(80, Number(options.limit) || 40))}]:
    match = re.search(r"([a-f0-9]{8}-[a-f0-9-]{27,})\\.jsonl$", os.path.basename(f), re.I)
    if not match:
        continue
    tid = match.group(1)
    meta = {}
    first_user = ""
    try:
        with open(f, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                try:
                    item = json.loads(line)
                except Exception:
                    continue
                payload = item.get("payload") or {}
                if item.get("type") == "session_meta":
                    meta = payload
                if not first_user and item.get("type") == "event_msg" and payload.get("type") == "user_message":
                    first_user = " ".join(str(payload.get("message") or "").split())
                if meta and first_user:
                    break
    except Exception:
        pass
    indexed_title = titles.get(tid, "")
    out.append({
        "id": tid,
        "name": indexed_title or first_user[:80] or meta.get("title") or "未命名线程",
        "nameSource": "remote_index" if indexed_title else ("first_user_message" if first_user else "remote_session"),
        "cwd": meta.get("cwd") or "",
        "timestamp": meta.get("timestamp") or "",
        "updatedAt": meta.get("timestamp") or "",
        "mtimeMs": int(mtime * 1000),
        "remoteSessionFile": f,
        "latestSnippet": first_user[:160],
    })
# Windows OpenSSH can decode UTF-8 command output with a legacy code page.
# Keep the transport ASCII-only; JSON.parse restores the original Unicode.
print(json.dumps(out, ensure_ascii=True))
PY`;
  const result = await runRemoteSshOutput(remoteAlias, script);
  if (!result.ok) {
    // SSH 不可达时沿用上次成功列表，远程线程不因主机瞬断而从手机端消失
    const staleThreads = cached && Array.isArray(cached.threads) ? cached.threads : [];
    boundedSet(remoteHostThreadListCache, cacheKey, { at: Date.now(), threads: staleThreads, failed: true }, 50);
    return staleThreads;
  }
  let parsed = [];
  try { parsed = JSON.parse(result.stdout || '[]'); } catch { parsed = []; }
  const threads = Array.isArray(parsed)
    ? parsed.map(item => remoteThreadFromSessionSummary(item, host)).filter(Boolean)
    : [];
  boundedSet(remoteHostThreadListCache, cacheKey, { at: Date.now(), threads, failed: false }, 50);
  for (const thread of threads) rememberRemoteThreadMeta(thread);
  return threads;
}

async function listConfiguredRemoteThreads(options = {}) {
  const hosts = normalizeRemoteThreadHosts(options.hosts || readCodexMiniState().remoteThreadHosts);
  const groups = await Promise.all(hosts.map(host => listRemoteHostThreads(host, { force: options.force, limit: options.limit }).catch(() => [])));
  return groups.flat();
}

async function waitForRemoteCodexThreadForNewSend(options = {}, timeoutMs = 30000) {
  const remoteAlias = safeRemoteSshAlias(options.remoteAlias || '');
  if (!remoteAlias) return null;
  const expectedText = String(options.text || '').replace(/\s+/g, ' ').trim();
  const expectedCwd = String(options.cwd || '').trim();
  const sinceMs = Number(options.sinceMs) || Date.now() - 3000;
  const host = {
    remoteAlias,
    remoteHostId: normalizeRemoteThreadHostId(options.remoteHostId || '') || `remote-ssh-discovered:${remoteAlias}`,
    projectName: String(options.projectName || '').trim(),
  };
  const deadline = Date.now() + timeoutMs;
  do {
    const threads = await listRemoteHostThreads(host, { force: true, limit: 80 }).catch(() => []);
    const candidates = threads.filter(thread => {
      if ((Number(thread.mtimeMs) || Date.parse(thread.updatedAt || '') || 0) < sinceMs - 3000) return false;
      const haystack = `${thread.name || ''}\n${thread.latestSnippet || ''}`.replace(/\s+/g, ' ').trim();
      if (expectedText && !haystack.includes(expectedText.slice(0, 120))) return false;
      if (expectedCwd && thread.cwd && thread.cwd !== expectedCwd) {
        const expectedName = expectedCwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '';
        if (!expectedName || !String(thread.cwd).replace(/[\\/]+$/, '').endsWith(`/${expectedName}`)) return false;
      }
      return true;
    }).sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0));
    if (candidates[0]) return candidates[0];
    await delay(900);
  } while (Date.now() <= deadline);
  return null;
}

async function cdpReadRemoteSidebarThreads(options = {}) {
  const force = Boolean(options.force);
  const now = Date.now();
  if (!force && codexRemoteSidebarThreadCache.threads.length && now - codexRemoteSidebarThreadCache.at <= CODEX_REMOTE_THREAD_LIST_CACHE_MS) {
    return codexRemoteSidebarThreadCache.threads;
  }
  if (force && codexRemoteSidebarThreadCache.threads.length && now - codexRemoteSidebarThreadCache.at <= 5000) {
    return codexRemoteSidebarThreadCache.threads;
  }
  const rows = await withCodexCdp(async client => {
    const result = await cdpEvaluate(client, `(async () => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const clickProjectToggle = el => {
        el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        try { el.focus?.({ preventScroll: true }); } catch {}
        const rect = el.getBoundingClientRect();
        const base = {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
          clientX: rect.left + Math.max(36, Math.min(rect.width - 8, rect.width * 0.22)),
          clientY: rect.top + Math.max(2, Math.min(rect.height - 2, rect.height / 2)),
        };
        for (const event of [
          new PointerEvent('pointerdown', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }),
          new MouseEvent('mousedown', { ...base, buttons: 1 }),
          new PointerEvent('pointerup', { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 }),
          new MouseEvent('mouseup', { ...base, buttons: 0 }),
          new MouseEvent('click', base),
        ]) el.dispatchEvent(event);
      };
      const projectElements = () => [...document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label]')].filter(visible);
      const remoteProjectCandidates = projectElements()
        .filter(el => {
          const id = el.getAttribute('data-app-action-sidebar-project-id') || '';
          const label = el.getAttribute('data-app-action-sidebar-project-label') || normalize(el.innerText);
          if (!id || id.startsWith('/')) return false;
          if (/^(任务|对话|置顶|项目|设置)$/.test(label)) return false;
          return el.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || el.getAttribute('aria-expanded') === 'false';
        })
        .map(el => ({
          id: el.getAttribute('data-app-action-sidebar-project-id') || '',
          label: el.getAttribute('data-app-action-sidebar-project-label') || normalize(el.innerText),
        }));
      for (const item of remoteProjectCandidates) {
        const row = projectElements().find(el => (el.getAttribute('data-app-action-sidebar-project-id') || '') === item.id);
        if (row && (row.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || row.getAttribute('aria-expanded') === 'false')) {
          clickProjectToggle(row);
          await sleep(260);
        }
      }
      if (remoteProjectCandidates.length) await sleep(360);

      // 远程项目即使展开，其线程列表仍可能被侧边栏“展开显示”按钮折叠，只露出少数几条（客户反馈：默认约 5 条）。
      // 点开远程项目区域内的“展开显示”，把完整远程线程加载进 DOM；多轮以应对展开后又冒出的下一个按钮。
      const nearestProjectId = top => {
        const rows = projectElements().map(el => ({
          id: el.getAttribute('data-app-action-sidebar-project-id') || '',
          top: el.getBoundingClientRect().top,
        })).sort((a, b) => a.top - b.top);
        let current = '';
        for (const p of rows) { if (p.top <= top + 1) current = p.id || ''; else break; }
        return current;
      };
      for (let pass = 0; pass < 4; pass += 1) {
        const expandButtons = [...document.querySelectorAll('button')]
          .filter(b => visible(b) && normalize(b.innerText) === '展开显示');
        let clicked = 0;
        for (const btn of expandButtons) {
          // 只点远程项目（本地项目 id 以 / 开头）下的“展开显示”，不动本地侧边栏
          const pid = nearestProjectId(btn.getBoundingClientRect().top);
          if (pid && !pid.startsWith('/')) { clickProjectToggle(btn); clicked += 1; await sleep(140); }
        }
        if (!clicked) break;
        await sleep(280);
      }

      const projectRows = projectElements().map(el => {
          const rect = el.getBoundingClientRect();
          return {
            label: el.getAttribute('data-app-action-sidebar-project-label') || normalize(el.innerText),
            id: el.getAttribute('data-app-action-sidebar-project-id') || '',
            top: rect.top,
          };
        })
        .sort((a, b) => a.top - b.top);
      const projectForTop = top => {
        let current = null;
        for (const project of projectRows) {
          if (project.top <= top + 1) current = project;
          else break;
        }
        return current || {};
      };
      return [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
        .filter(visible)
        .map(el => {
          const rect = el.getBoundingClientRect();
          const project = projectForTop(rect.top);
          return {
            rawId: el.getAttribute('data-app-action-sidebar-thread-id') || '',
            hostId: el.getAttribute('data-app-action-sidebar-thread-host-id') || '',
            active: el.getAttribute('data-app-action-sidebar-thread-active') || '',
            title: el.getAttribute('data-app-action-sidebar-thread-title') || '',
            text: normalize(el.innerText).slice(0, 220),
            projectName: project.label || '',
            projectId: project.id || '',
          };
        })
        .filter(item => item.hostId && item.hostId !== 'local' && item.rawId);
    })()`);
    return Array.isArray(result) ? result : [];
  });
  const threads = rows
    .map(row => {
      const id = normalizeCodexDomThreadId(row.rawId || '');
      const hostId = normalizeRemoteThreadHostId(row.hostId || '');
      const remoteAlias = safeRemoteSshAlias(hostId);
      if (!isCodexThreadId(id) || !remoteAlias) return null;
      const updatedMs = relativeSidebarTimeMs(row.text) || Date.now();
      const name = cleanSidebarThreadTitle(row.title || row.text) || '未命名线程';
      const projectName = row.projectName || remoteAlias;
      return {
        id,
        name,
        nameSource: row.title ? 'codex_sidebar_title' : 'codex_sidebar_text',
        updatedAt: new Date(updatedMs).toISOString(),
        effectiveUpdatedMs: updatedMs,
        effectiveUpdatedAt: new Date(updatedMs).toISOString(),
        guardianSortMs: updatedMs,
        mtimeMs: updatedMs,
        cwd: '',
        source: 'codex_desktop_sidebar',
        threadSource: 'remote_ssh',
        sessionFile: '',
        remoteSessionFile: '',
        latestSnippet: cleanSidebarThreadTitle(row.text || name),
        latestSnippetAt: new Date(updatedMs).toISOString(),
        firstUserMessageAt: new Date(updatedMs).toISOString(),
        latestUserMessageAt: new Date(updatedMs).toISOString(),
        runtimeStatus: row.active === 'true' ? 'active' : 'idle',
        runtimeActive: false,
        pinned: false,
        isProjectThread: true,
        projectKey: `remote:${hostId}:${row.projectId || projectName}`,
        projectName,
        projectPath: '',
        remoteProjectId: row.projectId || '',
        remoteHostId: hostId,
        remoteAlias,
        domThreadId: row.rawId,
        isRemoteThread: true,
      };
    })
    .filter(Boolean);
  codexRemoteSidebarThreadCache = { at: Date.now(), threads };
  for (const thread of threads) {
    rememberRemoteThreadMeta(thread);
    rememberRemoteThreadHost(thread);
  }
  return threads;
}

async function listCodexThreadsWithRemote(limit = 80, options = {}) {
  const normalizedLimit = Math.max(1, Math.min(500, Number(limit) || 80));
  const localThreads = listCodexThreads(normalizedLimit, options);
  const allowedRemoteThreadIds = options.allowedRemoteThreadIds instanceof Set ? options.allowedRemoteThreadIds : null;
  let remoteThreads = [];
  const configuredRemoteHosts = normalizeRemoteThreadHosts(readCodexMiniState().remoteThreadHosts);
  if (!allowedRemoteThreadIds || allowedRemoteThreadIds.size) {
    try {
      const remoteLimit = allowedRemoteThreadIds
        ? Math.max(allowedRemoteThreadIds.size, normalizedLimit)
        : normalizedLimit;
      remoteThreads = await listConfiguredRemoteThreads({ hosts: configuredRemoteHosts, force: options.force, limit: remoteLimit });
    } catch {
      remoteThreads = [];
    }
    if (!remoteThreads.length && !configuredRemoteHosts.length) {
      try {
        const discovered = await cdpReadRemoteSidebarThreads({ force: false });
        remoteThreads = discovered.length ? discovered : remoteThreads;
      } catch {}
    }
  }
  if (allowedRemoteThreadIds) {
    // 远程线程跟随 Codex 桌面侧边栏过滤：只显示侧边栏当前账号下出现的远程线程，不把 SSH 上所有会话都倒出来。
    // allowedRemoteThreadIds 由 handleThreads 用“展开后的完整侧边栏远程列表”填好（见那里的折叠展开逻辑），
    // 所以这里按白名单过滤即可，既只显示桌面侧边栏有的、又不会被折叠时只露出的少数几条限制。
    remoteThreads = remoteThreads.filter(item => allowedRemoteThreadIds.has(item.id));
    const covered = new Set(remoteThreads.map(item => item.id));
    if (covered.size < allowedRemoteThreadIds.size && codexRemoteSidebarThreadCache.threads.length) {
      for (const item of codexRemoteSidebarThreadCache.threads) {
        if (allowedRemoteThreadIds.has(item.id) && !covered.has(item.id)) {
          remoteThreads.push(item);
          covered.add(item.id);
        }
      }
    }
  }
  // 名字以 Codex 桌面端为准：SSH 直读拿到的是服务器原始信息（cwd 目录名 + 会话首句），
  // 用 CDP 读到的桌面侧边栏项目别名 / 线程标题 / 项目分组按线程 id 覆盖，让手机端与桌面端完全一致。
  // 用 map 生成新对象，避免污染 listRemoteHostThreads 的缓存条目。
  if (codexRemoteSidebarThreadCache.threads.length) {
    const domById = new Map(codexRemoteSidebarThreadCache.threads.map(item => [item.id, item]));
    remoteThreads = remoteThreads.map(remote => {
      const dom = domById.get(remote.id);
      if (!dom) return remote;
      const remoteProjectName = String(remote.projectName || '').trim();
      const domProjectName = String(dom.projectName || '').trim();
      const remoteProjectPath = String(remote.projectPath || remote.cwd || '').trim();
      const domProjectPath = String(dom.projectPath || '').trim();
      const remoteHasAuthoritativeCwdProject = Boolean(remote.isRemoteThread && remoteProjectPath && remoteProjectName);
      const domProjectMatchesRemote = !domProjectName
        || domProjectName === remoteProjectName
        || (domProjectPath && domProjectPath === remoteProjectPath)
        || (remoteProjectPath && remoteProjectPath.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() === domProjectName);
      const keepRemoteProjectIdentity = remoteHasAuthoritativeCwdProject && !domProjectMatchesRemote;
      return {
        ...remote,
        name: dom.name || remote.name,
        nameSource: dom.name ? (dom.nameSource || remote.nameSource) : remote.nameSource,
        latestSnippet: dom.latestSnippet || remote.latestSnippet,
        projectName: keepRemoteProjectIdentity ? remote.projectName : (dom.projectName || remote.projectName),
        projectKey: keepRemoteProjectIdentity ? remote.projectKey : (dom.projectKey || remote.projectKey),
        remoteProjectId: keepRemoteProjectIdentity ? remote.remoteProjectId : (dom.remoteProjectId || remote.remoteProjectId),
      };
    });
  }
  const byId = new Map(localThreads.map(item => [item.id, item]));
  for (const remote of remoteThreads) {
    if (!isCodexThreadId(remote.id) || byId.has(remote.id)) continue;
    byId.set(remote.id, remote);
  }
  return [...byId.values()]
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.guardianSortMs || 0) - (a.guardianSortMs || 0) || (b.effectiveUpdatedMs || 0) - (a.effectiveUpdatedMs || 0))
    .slice(0, normalizedLimit);
}

// Codex 桌面端左侧线程侧栏的“显示/隐藏边栏”开关：展开时 aria-label 为「隐藏边栏」(英文 Hide sidebar)，
// 收起时为「显示边栏」(英文 Show sidebar)。收起侧栏会把线程行（[data-app-action-sidebar-thread-id]）从
// DOM 卸载，导致账号范围读到空白名单、且切换/发送/新建找不到线程行。这里提供按需展开→读完→恢复原状的能力；
// 本来就展开的不动它。aria-label 用中英多语兜底，适配不同语言的 Codex Desktop（Windows 实机以中文为主）。
const CODEX_SIDEBAR_TOGGLE_FINDER = `[...document.querySelectorAll('button,[role="button"]')].find(el => { const l = (el.getAttribute('aria-label') || '').trim(); return (l === '隐藏边栏' || l === '显示边栏' || /^(hide|show)\\s+sidebar$/i.test(l)) && el.getBoundingClientRect().width > 0; })`;

async function cdpReadSidebarOpenState(client) {
  // 'open'（展开）/ 'collapsed'（收起）/ 'unknown'（找不到开关，不要去动）
  try {
    return await cdpEvaluate(client, `(() => {
      const el = ${CODEX_SIDEBAR_TOGGLE_FINDER};
      if (!el) return 'unknown';
      const l = (el.getAttribute('aria-label') || '').trim();
      if (l === '隐藏边栏' || /^hide\\s+sidebar$/i.test(l)) return 'open';
      if (l === '显示边栏' || /^show\\s+sidebar$/i.test(l)) return 'collapsed';
      return 'unknown';
    })()`);
  } catch {
    return 'unknown';
  }
}

async function cdpClickSidebarToggle(client) {
  return cdpEvaluate(client, `(() => { const el = ${CODEX_SIDEBAR_TOGGLE_FINDER}; if (!el) return false; el.click(); return true; })()`);
}

// 仅当侧栏当前是收起态时才展开它，并轮询等待线程行挂载（展开有动画，线程行约 1.5s 后才出现）。
// 返回 true 表示“这次是我们展开的”，调用方读完后应调用 cdpRestoreSidebarCollapsed 恢复收起。
async function cdpExpandSidebarForRead(client) {
  const state = await cdpReadSidebarOpenState(client);
  if (state !== 'collapsed') return false; // 已展开或状态未知：不去动用户的侧栏
  const clicked = await cdpClickSidebarToggle(client).catch(() => false);
  if (!clicked) return false;
  for (let i = 0; i < 14; i++) {
    await delay(160);
    const rows = await cdpEvaluate(client, `document.querySelectorAll('[data-app-action-sidebar-thread-id]').length`).catch(() => 0);
    if (Number(rows) > 0) break;
  }
  return true;
}

// 仅在 cdpExpandSidebarForRead 返回 true（确实是我们展开的）时调用，把侧栏收回原来的收起状态。
async function cdpRestoreSidebarCollapsed(client) {
  const state = await cdpReadSidebarOpenState(client);
  if (state === 'open') await cdpClickSidebarToggle(client).catch(() => {});
}

async function cdpReadCurrentAccountThreadScope(options = {}) {
  const force = Boolean(options.force);
  const expandIfCollapsed = Boolean(options.expandIfCollapsed);
  const now = Date.now();
  if (!force && codexCurrentAccountThreadScopeCache.scope && now - codexCurrentAccountThreadScopeCache.at <= CODEX_THREAD_LIST_CACHE_MS) {
    return { ...codexCurrentAccountThreadScopeCache.scope, cached: true };
  }
  // 多个页面同时轮询时合并为同一次 CDP DOM 读取（冷启动按需展开侧栏时也避免被多个轮询重复触发）
  if (!force && codexCurrentAccountThreadScopeInFlight) return codexCurrentAccountThreadScopeInFlight;
  let inFlight;
  inFlight = cdpReadCurrentAccountThreadScopeNow({ expandIfCollapsed }).finally(() => {
    if (codexCurrentAccountThreadScopeInFlight === inFlight) codexCurrentAccountThreadScopeInFlight = null;
  });
  codexCurrentAccountThreadScopeInFlight = inFlight;
  return inFlight;
}

async function cdpReadCurrentAccountThreadScopeNow(options = {}) {
  const expandIfCollapsed = options.expandIfCollapsed === true;
  let scope;
  try {
    scope = await withCodexCdp(async client => {
    let expandedByUs = false;
    if (expandIfCollapsed) expandedByUs = await cdpExpandSidebarForRead(client).catch(() => false);
    try {
    const result = await cdpEvaluate(client, `(() => {
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const threadIdFromValue = value => {
        const match = String(value || '').match(/[a-f0-9]{8}-[a-f0-9-]{27,}/i);
        return match ? match[0] : '';
      };
      const visible = ${cdpVisibleHelperSource()};
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-thread-id],[data-app-action-sidebar-thread-row]')];
      const sectionRows = [...document.querySelectorAll('[role="heading"],h1,h2,h3,h4,div,span')]
        .filter(visible)
        .map(el => ({ text: normalize(el.innerText || el.textContent), top: el.getBoundingClientRect().top }))
        // 新版 ChatGPT/Codex 把原来的“对话”分区改名为“任务”。同时保留旧名称，
        // 让同一桥接包兼容升级前后的桌面端。
        .filter(item => /^(置顶|项目|任务|对话)$/.test(item.text))
        .sort((a, b) => a.top - b.top);
      const projectRows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label]')]
        .filter(visible)
        .map(el => {
          const rawText = normalize(el.innerText || el.textContent);
          const label = el.getAttribute('data-app-action-sidebar-project-label') || rawText;
          const remoteMatch = rawText.match(/\\b([A-Za-z0-9_.-]+(?:_via_[A-Za-z0-9_.-]+)?)\\s*$/);
          return {
            id: el.getAttribute('data-app-action-sidebar-project-id') || '',
            label,
            rawText,
            path: el.getAttribute('data-app-action-sidebar-project-path') || '',
            remoteAlias: remoteMatch && remoteMatch[1] !== label ? remoteMatch[1] : '',
            top: el.getBoundingClientRect().top,
          };
        })
        .filter(item => item.label && !/^(置顶|项目|任务|对话|设置)$/.test(item.label))
        .sort((a, b) => a.top - b.top);
      const sectionForTop = top => {
        let current = '';
        for (const section of sectionRows) {
          if (section.top <= top + 1) current = section.text;
          else break;
        }
        return current;
      };
      const projectForTop = top => {
        let current = null;
        for (const project of projectRows) {
          if (project.top <= top + 1) current = project;
          else break;
        }
        return current || {};
      };
      const threads = [];
      const seen = new Set();
      const remoteThreadIds = [];
      const remoteSeen = new Set();
      let visibleCount = 0;
      let domIndex = 0;
      for (const row of rows) {
        const hostId = row.getAttribute('data-app-action-sidebar-thread-host-id') || '';
        const rawId = row.getAttribute('data-app-action-sidebar-thread-id') || row.dataset?.appActionSidebarThreadId || '';
        const id = threadIdFromValue(rawId);
        if (!id) continue;
        const rect = row.getBoundingClientRect();
        const section = sectionForTop(rect.top);
        const project = projectForTop(rect.top);
        if (hostId && hostId !== 'local') {
          if (!remoteSeen.has(id)) {
            remoteSeen.add(id);
            remoteThreadIds.push(id);
          }
          continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const isVisible = visible(row);
        if (isVisible) visibleCount += 1;
        threads.push({
          id,
          rawId,
          visible: isVisible,
          active: row.getAttribute('data-app-action-sidebar-thread-active') === 'true'
            || row.getAttribute('aria-current') === 'page'
            || row.getAttribute('aria-selected') === 'true',
          title: normalize(row.getAttribute('data-app-action-sidebar-thread-title') || row.innerText || row.textContent).slice(0, 180),
          section,
          pinned: section === '置顶',
          isProjectThread: section === '项目',
          isConversationThread: section === '任务' || section === '对话',
          projectName: section === '项目' ? (project.label || '') : '',
          projectPath: section === '项目' ? (project.path || project.id || '') : '',
          projectKey: section === '项目' ? (project.path || project.id || project.label || '') : '',
          domIndex: domIndex++,
        });
      }
      let remoteCollapsedProjectCount = 0;
      for (const el of document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label]')) {
        const projectId = el.getAttribute('data-app-action-sidebar-project-id') || '';
        if (!projectId || projectId.startsWith('/')) continue;
        const label = el.getAttribute('data-app-action-sidebar-project-label') || normalize(el.innerText);
        if (/^(任务|对话|置顶|项目|设置|打开设置|文件|编辑|视图|帮助|输出)$/.test(label)) continue;
        if (/^已处理\b|^已发送\b|^正在(?:运行|思考|编辑)|^运行\b/.test(label)) continue;
        if (el.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || el.getAttribute('aria-expanded') === 'false') remoteCollapsedProjectCount += 1;
      }
      const active = threads.find(item => item.active) || null;
      return {
        ok: true,
        available: threads.length > 0,
        threadIds: threads.map(item => item.id),
        threadCount: threads.length,
        visibleCount,
        remoteThreadIds,
        remoteCollapsedProjectCount,
        activeThreadId: active ? active.id : '',
        sidebarProjects: projectRows.map((project, index) => ({
          id: project.id || '',
          label: project.label || '',
          rawText: project.rawText || project.label || '',
          path: project.path || '',
          remoteAlias: project.remoteAlias || '',
          domIndex: index,
        })),
        sidebarThreads: threads,
        samples: threads.slice(0, 12),
      };
    })()`);
    return result && result.ok ? result : { ok: false, available: false, threadIds: [], threadCount: 0, visibleCount: 0, remoteThreadIds: [], remoteCollapsedProjectCount: 0, activeThreadId: '', samples: [] };
    } finally {
      // 只有这次是我们展开的才收回去；用户本来就开着的保持原样
      if (expandedByUs) await cdpRestoreSidebarCollapsed(client).catch(() => {});
    }
    });
  } catch (error) {
    // CDP 瞬时不可用时回退最近一次成功的账号范围，避免线程列表被瞬时清空、手机端选中线程跳走
    if (lastGoodCodexAccountThreadScope.scope && Date.now() - lastGoodCodexAccountThreadScope.at <= CODEX_ACCOUNT_SCOPE_STALE_MS) {
      return { ...lastGoodCodexAccountThreadScope.scope, cached: true, stale: true };
    }
    throw error;
  }

  const normalizedIds = uniqueList((scope.threadIds || []).map(normalizeCodexDomThreadId).filter(isCodexThreadId), 1000);
  const normalizedRemoteIds = uniqueList((scope.remoteThreadIds || []).map(normalizeCodexDomThreadId).filter(isCodexThreadId), 1000);
  const normalizedScope = {
    ok: true,
    available: normalizedIds.length > 0,
    source: 'codex-dom-current-account-local',
    threadIds: normalizedIds,
    threadCount: normalizedIds.length,
    visibleCount: Number(scope.visibleCount) || 0,
    remoteThreadIds: normalizedRemoteIds,
    remoteThreadCount: normalizedRemoteIds.length,
    remoteCollapsedProjectCount: Number(scope.remoteCollapsedProjectCount) || 0,
    activeThreadId: normalizeCodexDomThreadId(scope.activeThreadId || ''),
    sidebarProjects: [],
    sidebarThreads: [],
    samples: Array.isArray(scope.samples) ? scope.samples : [],
    updatedAt: new Date().toISOString(),
  };
  if (Array.isArray(scope.sidebarThreads)) {
    normalizedScope.sidebarThreads = (scope.sidebarThreads || [])
      .map(item => ({
        id: normalizeCodexDomThreadId(item.id || ''),
        title: String(item.title || '').trim(),
        section: String(item.section || '').trim(),
        pinned: item.pinned === true,
        isProjectThread: item.isProjectThread === true,
        isConversationThread: item.isConversationThread === true,
        projectName: String(item.projectName || '').trim(),
        projectPath: String(item.projectPath || '').trim(),
        projectKey: String(item.projectKey || '').trim(),
        domIndex: Number(item.domIndex) || 0,
      }))
      .filter(item => isCodexThreadId(item.id));
  }
  if (Array.isArray(scope.sidebarProjects)) {
    normalizedScope.sidebarProjects = (scope.sidebarProjects || [])
      .map(item => ({
        id: String(item.id || '').trim(),
        label: String(item.label || '').trim(),
        rawText: String(item.rawText || item.label || '').trim(),
        path: String(item.path || '').trim(),
        remoteAlias: String(item.remoteAlias || '').trim(),
        pinned: item.pinned === true,
        domIndex: Number(item.domIndex) || 0,
      }))
      .filter(item => item.label
        && !/^(置顶|项目|任务|对话|设置|文件|编辑|视图|帮助|输出)$/.test(item.label)
        && !/^已处理\b|^已发送\b|^正在运行\b|^运行\b/.test(item.label));
  }
  // 收起侧栏时线程行被卸载，DOM 读到空白名单。这种空结果既不能覆盖兜底快照，也不能直接返回
  // 去把手机端线程全过滤掉：stale 窗口内有上一次非空快照就复用它，让收起侧栏时列表保持稳定，
  // 等下次展开/刷新拿到新的非空白名单再刷新它。
  if (normalizedIds.length === 0 && lastGoodCodexAccountThreadScope.scope
    && Date.now() - lastGoodCodexAccountThreadScope.at <= CODEX_ACCOUNT_SCOPE_STALE_MS) {
    return { ...lastGoodCodexAccountThreadScope.scope, cached: true, stale: true };
  }
  codexCurrentAccountThreadScopeCache = { at: Date.now(), scope: normalizedScope };
  // 只在读到非空白名单时更新兜底快照，避免空结果污染 lastGoodCodexAccountThreadScope
  if (normalizedIds.length > 0) {
    lastGoodCodexAccountThreadScope = { at: Date.now(), scope: normalizedScope };
  }
  return { ...normalizedScope, cached: false };
}

async function handleThreads(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 80));
  const force = url.searchParams.get('force') === '1';
  const syncRestoredArchived = force || url.searchParams.get('syncRestoredArchived') === '1';
  const includeSubagents = url.searchParams.get('includeSubagents') === '1';
  const includeAllSessions = url.searchParams.get('includeAllSessions') === '1';
  const currentAccountOnly = !includeAllSessions && url.searchParams.get('currentAccountOnly') === '1';
  let threadScope = null;
  let allowedThreadIds = null;
  let allowedRemoteThreadIds = null;
  if (currentAccountOnly) {
    try {
      // 侧栏收起时线程行会从 DOM 卸载导致读到空：冷启动（还没有可用兜底快照）或用户点“刷新线程”(force=1)
      // 时按需展开侧栏一次、读完再恢复原状；日常 4.5s 轮询且已有快照时不展开，靠快照稳定显示、不抖动侧栏。
      const haveGoodScope = Boolean(lastGoodCodexAccountThreadScope.scope)
        && Date.now() - lastGoodCodexAccountThreadScope.at <= CODEX_ACCOUNT_SCOPE_STALE_MS;
      threadScope = await cdpReadCurrentAccountThreadScope({ force, expandIfCollapsed: force || !haveGoodScope });
      allowedThreadIds = new Set(threadScope.threadIds || []);
      allowedRemoteThreadIds = new Set(threadScope.remoteThreadIds || []);
      if (allowedRemoteThreadIds.size > 0 || (Number(threadScope.remoteCollapsedProjectCount) || 0) > 0) {
        // 远程项目即使在侧边栏展开，其线程列表也可能被“展开显示”按钮折叠，只露出少数几条（客户反馈：默认约 5 条）。
        // 所以只要侧边栏出现过远程线程、或有折叠的远程项目，就调 cdpReadRemoteSidebarThreads 展开读取完整远程列表并入白名单：
        // 既保持“只显示桌面侧边栏有的远程线程”，又不被折叠数量限制。该函数自带缓存/TTL，
        // force=false 时 TTL 内复用快照、不会每轮真点击；force=1 时才强制重新展开。
        try {
          const discovered = await cdpReadRemoteSidebarThreads({ force });
          for (const item of discovered) {
            if (isCodexThreadId(item.id)) allowedRemoteThreadIds.add(item.id);
          }
        } catch {
          // 展开失败时退回最近快照，至少不丢已知的远程线程
          for (const item of codexRemoteSidebarThreadCache.threads) {
            if (isCodexThreadId(item.id)) allowedRemoteThreadIds.add(item.id);
          }
        }
      }
    } catch (error) {
      const explained = explainTargetError(error, 'codex');
      // 如果切换账号/重启 Codex 后 CDP 暂时不可用，不能把列表过滤成空。
      // 回退到本机/远程 session 扫描结果，手机端至少能继续看到历史线程。
      allowedThreadIds = null;
      allowedRemoteThreadIds = null;
      threadScope = { ok: false, available: false, fallbackAllSessions: true, source: 'codex-dom-current-account-local', ...explained };
    }
  }
  // 新版 ChatGPT 没有 CDP 调试端口时，侧栏 DOM 项目无法读取；但项目本身已经
  // 持久化在当前账号的 .codex-global-state.json。把它作为稳定兜底并入响应，
  // 这样没有任何任务的 SSH 项目也不会从网页/手机端消失。
  try {
    const persistedProjects = readPersistedCodexSidebarProjects();
    if (persistedProjects.length) {
      if (!threadScope) threadScope = { ok: false, available: false, source: 'codex-global-state' };
      const existing = Array.isArray(threadScope.sidebarProjects) ? threadScope.sidebarProjects : [];
      const existingByKey = new Map(existing.map(item => [
        `${item.remoteHostId || item.remoteAlias || ''}|${item.path || item.projectPath || item.label || ''}`,
        item,
      ]));
      const keys = new Set(existingByKey.keys());
      threadScope.sidebarProjects = [...existing];
      for (const project of persistedProjects) {
        const key = `${project.remoteHostId || project.remoteAlias || ''}|${project.path || project.projectPath || project.label || ''}`;
        if (keys.has(key)) {
          const current = existingByKey.get(key);
          if (current && project.pinned === true) current.pinned = true;
          continue;
        }
        keys.add(key);
        threadScope.sidebarProjects.push(project);
      }
      threadScope.sidebarProjects.sort((a, b) => (Number(a.domIndex) || 999999) - (Number(b.domIndex) || 999999));
      threadScope.projectSource = 'codex-global-state+desktop-dom';
    }
  } catch {
    // 项目状态读取失败时继续返回已有线程，不影响正常聊天。
  }
  let threads = await listCodexThreadsWithRemote(limit, { force, syncRestoredArchived, includeSubagents, allowedThreadIds, allowedRemoteThreadIds });
  // 桌面端新建任务在新版 ChatGPT 中可能还没来得及写入侧栏 DOM，但 session_index/session
  // 已经落盘。把最近创建的本机线程并入当前响应，避免手机端只能看到旧任务或跳回旧窗口。
  if (currentAccountOnly && threadScope?.available !== false && allowedThreadIds instanceof Set) {
    try {
      const visibleIds = new Set(threads.map(item => item.id));
      const recentCutoff = Date.now() - 20 * 60 * 1000;
      const recentLocal = listCodexThreads(Math.max(limit * 2, 240), { force: true, syncRestoredArchived, includeSubagents })
        .filter(item => !item.isRemoteThread && !visibleIds.has(item.id) && Number(item.effectiveUpdatedMs || item.mtimeMs || 0) >= recentCutoff);
      if (recentLocal.length) threads = [...threads, ...recentLocal].sort((a, b) => (b.guardianSortMs || b.effectiveUpdatedMs || 0) - (a.guardianSortMs || a.effectiveUpdatedMs || 0)).slice(0, limit);
    } catch {
      // 侧栏白名单仍是主路径，补充扫描失败时保持原列表。
    }
  }
  if (threadScope && Array.isArray(threadScope.sidebarThreads) && threadScope.sidebarThreads.length) {
    const pinnedThreadIds = readAuthoritativePinnedThreadIds();
    const domById = new Map(threadScope.sidebarThreads.map(item => [item.id, item]));
    threads = threads.map(item => {
      const dom = domById.get(item.id);
      if (!dom) return item;
      const isConversation = dom.isConversationThread === true || dom.section === '任务' || dom.section === '对话';
      const isProject = dom.isProjectThread === true || dom.section === '项目';
      return {
        ...item,
        name: dom.title && !/^\d+\s*(条|个)?$/.test(dom.title) ? dom.title : item.name,
        // 新版 ChatGPT 侧栏的 DOM 不再稳定暴露置顶属性，且在部分版本会把
        // 已置顶任务返回为 false。保留桥接状态中的置顶标记，只有明确置顶
        // 或桥接状态置顶时才显示置顶，避免网页/手机端被错误清空。
        pinned: dom.pinned === true || pinnedThreadIds.has(item.id),
        isProjectThread: isProject ? true : isConversation ? false : item.isProjectThread,
        projectName: isProject ? (dom.projectName || item.projectName || '') : isConversation ? '对话' : item.projectName,
        projectPath: isProject ? (dom.projectPath || item.projectPath || '') : isConversation ? '' : item.projectPath,
        projectKey: isProject ? (dom.projectKey || dom.projectPath || dom.projectName || item.projectKey || '') : isConversation ? 'conversation' : item.projectKey,
        sidebarSection: dom.section || '',
        sidebarIndex: Number(dom.domIndex) || 0,
      };
    }).sort((a, b) => {
      const ai = Number.isFinite(Number(a.sidebarIndex)) ? Number(a.sidebarIndex) : 999999;
      const bi = Number.isFinite(Number(b.sidebarIndex)) ? Number(b.sidebarIndex) : 999999;
      if (ai !== bi) return ai - bi;
      return (b.guardianSortMs || 0) - (a.guardianSortMs || 0);
    });
  }
  // Apply the persisted desktop pin set after every local/remote/DOM merge.
  // Otherwise a late sidebar merge from ChatGPT 26.x can overwrite a true pin
  // with the DOM's unstable `false` value and move the task into the ordinary
  // task list on phone/web.
  const authoritativePinnedThreadIds = readAuthoritativePinnedThreadIds();
  if (authoritativePinnedThreadIds.size) {
    threads = threads.map(item => ({
      ...item,
      pinned: authoritativePinnedThreadIds.has(item.id) || item.pinned === true,
    }));
  }
  // Keep a rolling title lookup instead of replacing it with every response.
  // The phone asks for both a full list and several small project/task lists;
  // a late small request used to evict the visible desktop task and made
  // gui-status fall back to an unrelated recent thread.
  const nextUiaRows = threads.map(item => ({
      id: item.id,
      name: item.name || item.title || '',
      title: item.title || item.name || '',
      effectiveUpdatedMs: Number(item.effectiveUpdatedMs || 0),
      guardianSortMs: Number(item.guardianSortMs || 0),
      mtimeMs: Number(item.mtimeMs || 0),
    }));
  const mergedUiaRows = new Map();
  for (const item of Array.isArray(chatGptUiaThreadLookup.threads) ? chatGptUiaThreadLookup.threads : []) {
    if (item?.id) mergedUiaRows.set(item.id, item);
  }
  for (const item of nextUiaRows) {
    if (item?.id) mergedUiaRows.set(item.id, item);
  }
  chatGptUiaThreadLookup = {
    at: Date.now(),
    threads: [...mergedUiaRows.values()]
      .sort((a, b) => Number(b.effectiveUpdatedMs || b.guardianSortMs || b.mtimeMs || 0)
        - Number(a.effectiveUpdatedMs || a.guardianSortMs || a.mtimeMs || 0))
      .slice(0, 1200),
  };
  // ChatGPT 26.x no longer exposes the selected task through the old CDP
  // endpoint.  A lightweight Windows UIA watcher reads the title shown in the
  // live desktop content header.  Resolve that visible title back to the
  // newest matching session and make it authoritative for web/mobile follow.
  // The latest-session heuristic remains only as a short-lived fallback.
  let canonicalState = readCodexMiniState();
  let activeThreadId = '';
  let activeThreadSource = '';
  let activeThreadTitle = '';
  const desktopUi = readChatGptUiaSnapshot();
  if (desktopUi && desktopUi.currentTitle) {
    const bestActive = pickBestChatGptThreadMatch(desktopUi.currentTitle, chatGptUiaThreadLookup.threads || [], desktopUi);
    if (bestActive) {
      activeThreadId = bestActive.id;
      activeThreadTitle = String(desktopUi.currentTitle || bestActive.name || bestActive.title || '').trim();
      activeThreadSource = 'windows-uia-current-task';
      canonicalState = updateCodexMiniActiveThread(activeThreadId, activeThreadSource, { title: activeThreadTitle });
    }
    const normalizeTitle = value => normalizeChatGptTaskTitle(value);
    const pinnedTitles = new Set((desktopUi.pinnedTitles || []).map(normalizeTitle).filter(Boolean));
    if (pinnedTitles.size) {
      threads = threads.map(item => ({
        ...item,
        pinned: item.pinned === true || pinnedTitles.has(normalizeTitle(item.name || item.title)),
      }));
    }
  }
  if (!activeThreadId && isCodexThreadId(canonicalState.activeThreadId) && threads.some(item => item.id === canonicalState.activeThreadId)) {
    activeThreadId = canonicalState.activeThreadId;
    activeThreadSource = canonicalState.activeThreadSource || 'bridge-state';
    activeThreadTitle = String(canonicalState.activeThreadTitle || threads.find(item => item.id === activeThreadId)?.name || threads.find(item => item.id === activeThreadId)?.title || '').trim();
  }
  try {
    if (!activeThreadId) {
      const live = parseCodexStatus({});
      if (live && isCodexThreadId(live.threadId)) {
        activeThreadId = live.threadId;
        activeThreadTitle = String(live.title || '').trim();
        activeThreadSource = 'latest-session-fallback';
        canonicalState = updateCodexMiniActiveThread(activeThreadId, activeThreadSource, { title: activeThreadTitle });
      }
    }
  } catch {}
  if (activeThreadId) {
    threads = threads.map(item => ({ ...item, runtimeActive: item.id === activeThreadId, active: item.id === activeThreadId }));
  }
  const message = currentAccountOnly && threadScope && threadScope.available === false
    ? (threads.length ? '当前 Codex 账号范围暂时无法确认，已显示可读取的本机/远程线程' : '暂时无法读取当前 Codex 账号的线程列表')
    : '';
  return json(res, 200, {
    ok: true,
    threads,
    activeThreadId,
    activeThreadSource,
    activeThreadTitle,
    stateActiveThreadId: canonicalState.activeThreadId || '',
    stateActiveThreadSource: canonicalState.activeThreadSource || '',
    stateActiveThreadTitle: canonicalState.activeThreadTitle || '',
    stateActiveThreadUpdatedAt: canonicalState.activeThreadUpdatedAt || '',
    syncRevision: Number(canonicalState.syncRevision) || 0,
    ...(desktopUi ? { desktopUi: {
      available: desktopUi.available === true,
      currentTitle: String(desktopUi.currentTitle || ''),
      updatedAt: String(desktopUi.updatedAt || ''),
    } } : {}),
    ...(threadScope ? { threadScope } : {}),
    ...(message ? { message } : {}),
  });
}

function readTailLines(file) {
  const stat = fs.statSync(file);
  const start = Math.max(0, stat.size - CODEX_SESSION_TAIL_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return text.split('\n').filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function readStatusLines(file) {
  return readTailLinesWithLimit(file, CODEX_STATUS_TAIL_BYTES);
}

function readTailLinesWithLimit(file, maxBytes) {
  const stat = fs.statSync(file);
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text.split('\n').filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function countCodexHistoryMessages(lines, maxNeeded = MAX_HISTORY_MESSAGES) {
  let count = 0;
  let currentTurn = null;
  const need = Math.max(1, Math.min(Number(maxNeeded) || MAX_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES));
  const items = lines.map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const compactedTexts = collectCompactedInternalTexts(items);
  const compacted = latestCompactedReplacementHistory(items);
  if (compacted) {
    for (const row of compactedUserHistoryRows(compacted.history, compacted.timestamp)) {
      if (row.text || row.attachments.length) count += 1;
      if (count >= need) return count;
    }
  }
  const scanItems = compacted ? items.slice(compacted.index + 1) : items;
  for (const item of scanItems) {
    const payload = item.payload || {};
    if (item.type === 'event_msg' && payload.type === 'task_started') {
      currentTurn = { hasAssistant: false };
      continue;
    }
    if (item.type === 'event_msg' && payload.type === 'user_message') {
      const text = cleanUserHistoryText(payload.message);
      const attachments = extractUserAttachments(payload);
      if (text || attachments.length) count += 1;
    } else if (item.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant' && payload.phase === 'final_answer') {
      const text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
      if (text) {
        count += 1;
        if (currentTurn) currentTurn.hasAssistant = true;
      }
    } else if (item.type === 'event_msg' && payload.type === 'task_complete') {
      const rawLastMessage = normalizeHistoryText(payload.last_agent_message || '');
      const lastMessage = sanitizeAssistantHistoryTextForItems(rawLastMessage, compactedTexts);
      if (currentTurn && !currentTurn.hasAssistant && !isInternalCodexHandoffText(rawLastMessage)) count += lastMessage ? 1 : 1;
      currentTurn = null;
    } else if (item.type === 'event_msg' && isTerminalFailurePayload(payload)) {
      if (currentTurn && !currentTurn.hasAssistant) count += 1;
      currentTurn = null;
    }
    if (count >= need) return count;
  }
  return count;
}

function latestCompactedReplacementHistory(items = []) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const history = item?.type === 'compacted' && Array.isArray(item?.payload?.replacement_history)
      ? item.payload.replacement_history
      : null;
    if (history?.length) return { index, history, timestamp: item.timestamp || '' };
  }
  return null;
}

function isInjectedCompactedUserContext(value = '') {
  const text = String(value || '').trim();
  if (!text) return true;
  return /^(?:<recommended_plugins>|# AGENTS\.md instructions|<environment_context>|<available_skills>|<skills_instructions>|<apps_instructions>|<plugins_instructions>)/i.test(text)
    || (text.includes('<environment_context>') && text.includes('# AGENTS.md'));
}

function compactedUserHistoryRows(history = [], fallbackTimestamp = '') {
  const rows = [];
  for (const entry of Array.isArray(history) ? history : []) {
    if (!entry || entry.type !== 'message' || entry.role !== 'user') continue;
    const rawText = extractMessageText(entry.content);
    if (isInjectedCompactedUserContext(rawText)) continue;
    const text = cleanUserHistoryText(rawText);
    const attachments = extractUserAttachments({ message: rawText });
    if (!text && !attachments.length) continue;
    rows.push({
      text,
      attachments,
      timestamp: entry.timestamp
        || entry.internal_chat_message_metadata_passthrough?.timestamp
        || fallbackTimestamp
        || '',
    });
  }
  return rows;
}

function readHistoryLinesAdaptive(file, desiredMessages = MAX_HISTORY_MESSAGES) {
  const stat = fs.statSync(file);
  const maxBytes = Math.min(stat.size, CODEX_HISTORY_TAIL_BYTES);
  const desired = Math.max(1, Math.min(Number(desiredMessages) || MAX_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES));

  if (maxBytes <= CODEX_HISTORY_INITIAL_TAIL_BYTES * 6) {
    return { lines: readTailLinesWithLimit(file, maxBytes), stat, scannedBytes: maxBytes };
  }

  const initialBytes = Math.min(CODEX_HISTORY_INITIAL_TAIL_BYTES, maxBytes);
  const initialLines = readTailLinesWithLimit(file, initialBytes);
  if (countCodexHistoryMessages(initialLines, desired) >= desired) {
    return { lines: initialLines, stat, scannedBytes: initialBytes };
  }

  return { lines: readTailLinesWithLimit(file, maxBytes), stat, scannedBytes: maxBytes };
}

function extractUserAttachments(payload) {
  const paths = [];
  const pushPath = value => {
    const text = String(value || '').trim();
    // Accept both POSIX and native Windows paths recorded by Codex desktop.
    if (!text || (!text.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(text))) return;
    paths.push(text);
  };
  for (const key of ['local_images', 'images']) {
    if (!Array.isArray(payload[key])) continue;
    for (const item of payload[key]) {
      if (typeof item === 'string') pushPath(item);
      else if (item && typeof item.path === 'string') pushPath(item.path);
      else if (item && typeof item.filePath === 'string') pushPath(item.filePath);
    }
  }

  const message = String(payload && payload.message || '');
  const filesIndex = message.search(/^# Files mentioned by the user:\s*$/mi);
  if (filesIndex >= 0) {
    const afterFiles = message.slice(filesIndex);
    const requestIndex = afterFiles.search(/^## My request for Codex:\s*$/mi);
    const filesBlock = requestIndex >= 0 ? afterFiles.slice(0, requestIndex) : afterFiles;
    for (const line of filesBlock.split(/\r?\n/)) {
      const match = line.match(/^##\s+[^:]+:\s*((?:\/|[A-Za-z]:[\\/])[^\r\n]+?)\s*$/);
      if (match) paths.push(match[1]);
    }
  }

  const uniquePaths = [];
  const seen = new Set();
  for (const value of paths) {
    const normalized = normalizeLocalFileReference(value);
    if (!normalized) continue;
    const key = IS_WINDOWS ? normalized.toLocaleLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    uniquePaths.push(normalized);
    if (uniquePaths.length >= 30) break;
  }
  return uniquePaths;
}

const HISTORY_ATTACHMENT_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.psd': 'image/vnd.adobe.photoshop',
  '.psb': 'image/vnd.adobe.photoshop',
  '.3mf': 'model/3mf',
  '.stl': 'model/stl',
};

function mimeForHistoryAttachment(filePath = '') {
  return HISTORY_ATTACHMENT_MIME_BY_EXT[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream';
}

function historyAttachmentFromPath(filePath, threadId = '') {
  const name = path.basename(String(filePath || '')) || 'attachment';
  const mime = mimeForHistoryAttachment(name);
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch {}
  const kind = attachmentKindFromMime(mime, name);
  // Historical user attachments used to expose only a local file name.  The
  // web/mobile renderer therefore had no safe URL to load the image from.
  // Reuse the same scoped attachment URL as live messages so both clients can
  // render the exact desktop attachment without copying the file.
  const resolved = responseAttachmentFromPath(filePath, threadId);
  return resolved
    ? { ...resolved, filePath, type: mime }
    : { filePath, name, mime, type: mime, size, kind };
}

function summarizeHistoryAttachmentKinds(attachments = []) {
  const counts = { image: 0, video: 0, file: 0 };
  for (const item of attachments) counts[item.kind === 'image' ? 'image' : item.kind === 'video' ? 'video' : 'file'] += 1;
  return [
    counts.image ? `${counts.image} 张图片` : '',
    counts.video ? `${counts.video} 个视频` : '',
    counts.file ? `${counts.file} 个文件` : '',
  ].filter(Boolean).join('、') || `${attachments.length} 个附件`;
}

function parseCodexThreadHistoryFile(threadId, file, limit = MAX_HISTORY_MESSAGES, options = {}) {
  const messages = [];
  let currentTurn = null;
  function historyDurationText(startedAt = '', completedAt = '') {
    const startMs = Date.parse(startedAt || '');
    const endMs = Date.parse(completedAt || '');
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return '';
    const total = Math.max(0, Math.floor((endMs - startMs) / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }
  function historyCompleteLabel(startedAt = '', completedAt = '') {
    const duration = historyDurationText(startedAt, completedAt);
    return duration ? `Codex · 已处理 ${duration}` : 'Codex';
  }
  function historyFailureLabel(startedAt = '', completedAt = '') {
    const duration = historyDurationText(startedAt, completedAt);
    return duration ? `Codex · 失败 ${duration}` : 'Codex';
  }
  function turnSteps(turn) {
    return Array.isArray(turn?.steps) ? turn.steps.slice(-30) : [];
  }
  function pushTurnStep(turn, step) {
    if (!turn || !step || !['start', 'thinking', 'tool', 'complete', 'error'].includes(step.kind)) return;
    if (step.kind === 'thinking') {
      const key = String(step.text || 'thinking').replace(/\s+/g, ' ').trim().toLowerCase();
      if (turn.seenThinking?.has(key)) return;
      const previousIndex = [...turn.steps].map(item => item.kind).lastIndexOf('thinking');
      const previous = previousIndex >= 0 ? turn.steps[previousIndex] : null;
      const previousKey = String(previous?.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (previousKey && (key.includes(previousKey) || previousKey.includes(key))) {
        if (key.length > previousKey.length) turn.steps[previousIndex] = step;
        turn.seenThinking?.add(key);
        return;
      }
      turn.seenThinking?.add(key);
    }
    if (step.kind === 'tool' && step.callId) turn.toolStepIndexById?.set(step.callId, turn.steps.length);
    turn.steps.push(step);
  }
  const historyTail = readHistoryLinesAdaptive(file, limit);
  const historyItems = historyTail.lines.map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const compactedTexts = collectCompactedInternalTexts(historyItems);
  const compacted = latestCompactedReplacementHistory(historyItems);
  if (compacted) {
    for (const row of compactedUserHistoryRows(compacted.history, compacted.timestamp)) {
      const attachmentRows = row.attachments.map(filePath => historyAttachmentFromPath(filePath, threadId));
      messages.push({
        role: 'user',
        label: attachmentRows.length ? `你 · ${summarizeHistoryAttachmentKinds(attachmentRows)}` : '你',
        text: row.text || (attachmentRows.length ? ' ' : ''),
        attachments: attachmentRows,
        timestamp: row.timestamp || '',
      });
    }
  }
  const scanHistoryItems = compacted ? historyItems.slice(compacted.index + 1) : historyItems;
  for (const item of scanHistoryItems) {
    const payload = item.payload || {};

    if (item.type === 'event_msg' && payload.type === 'task_started') {
      currentTurn = { hasAssistant: false, assistantIndex: -1, failureText: '', startedAt: item.timestamp || '', turnId: payload.turn_id || '', toolNamesByCallId: new Map(), toolStepIndexById: new Map(), generatedAttachments: [], steps: [], seenThinking: new Set() };
      pushTurnStep(currentTurn, stepFromEvent(item, { compactedTexts }));
      continue;
    }

    if (currentTurn && item.type === 'event_msg') {
      currentTurn.failureText = currentTurn.failureText || extractFailureTextFromPayload(payload);
      const generated = generatedImageAttachmentsFromEvent(payload, threadId);
      if (generated.length) currentTurn.generatedAttachments = mergeAttachmentRows([...(currentTurn.generatedAttachments || []), ...generated]);
    }

    if (currentTurn && item.type === 'turn_context') {
      currentTurn.turnId = payload.turn_id || currentTurn.turnId;
    }

    if (currentTurn && item.type === 'response_item' && payload.type === 'function_call' && payload.call_id) {
      currentTurn.toolNamesByCallId.set(payload.call_id, payload.name || '');
    }

    if (currentTurn && item.type === 'response_item' && payload.type === 'function_call_output' && payload.call_id) {
      const stepIndex = currentTurn.toolStepIndexById?.get(payload.call_id);
      const callName = currentTurn.toolNamesByCallId.get(payload.call_id) || '';
      if (Number.isInteger(stepIndex) && currentTurn.steps[stepIndex] && String(callName).split('.').pop() === 'apply_patch') {
        currentTurn.steps[stepIndex].text = '已编辑文件';
      }
      const generated = generatedImageAttachmentsFromToolOutput(payload, currentTurn.toolNamesByCallId.get(payload.call_id) || '', threadId);
      if (generated.length) currentTurn.generatedAttachments = mergeAttachmentRows([...(currentTurn.generatedAttachments || []), ...generated]);
    }

    if (currentTurn) pushTurnStep(currentTurn, stepFromEvent(item, { compactedTexts }));

    if (item.type === 'event_msg' && payload.type === 'user_message') {
      const text = cleanUserHistoryText(payload.message);
      const attachmentRows = extractUserAttachments(payload).map(filePath => historyAttachmentFromPath(filePath, threadId));
      if (text || attachmentRows.length) {
        messages.push({
          role: 'user',
          label: attachmentRows.length ? `你 · ${summarizeHistoryAttachmentKinds(attachmentRows)}` : '你',
          text: text || (attachmentRows.length ? ' ' : ''),
          attachments: attachmentRows,
          timestamp: item.timestamp || '',
        });
      }
      continue;
    }

    if (item.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
      const isFinal = payload.phase === 'final_answer';
      if (!isFinal) continue;
      const text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
      if (text) {
        const attachments = mergeAttachmentRows([...(currentTurn?.generatedAttachments || []), ...extractResponseAttachments(text, threadId)]);
        const visibleText = stripResponseAttachmentReferences(text);
        if (!visibleText && !attachments.length) continue;
        const assistantIndex = messages.length;
        messages.push({
          role: 'assistant',
          label: 'Codex',
          text: visibleText || ' ',
          attachments,
          steps: turnSteps(currentTurn),
          timestamp: item.timestamp || '',
        });
        if (currentTurn) {
          currentTurn.hasAssistant = true;
          currentTurn.assistantIndex = assistantIndex;
        }
      }
      continue;
    }

    if (item.type === 'event_msg' && payload.type === 'task_complete') {
      const rawLastMessage = normalizeHistoryText(payload.last_agent_message || '');
      const lastMessage = sanitizeAssistantHistoryTextForItems(rawLastMessage, compactedTexts);
      const completedAt = item.timestamp || '';
      if (currentTurn && !currentTurn.hasAssistant) {
        const failureText = resolveFailureTextForTurn(threadId, {
          turnId: currentTurn.turnId || '',
          startedAt: currentTurn.startedAt || '',
          completedAt,
          failureText: currentTurn.failureText || '',
        });
        const generatedAttachments = currentTurn.generatedAttachments || [];
        if (!lastMessage && !failureText && !generatedAttachments.length && isInternalCodexHandoffText(rawLastMessage)) {
          currentTurn = null;
          continue;
        }
        const assistantText = lastMessage || failureText || (generatedAttachments.length ? '' : emptyCodexFailureText());
        const attachments = mergeAttachmentRows([...generatedAttachments, ...extractResponseAttachments(assistantText, threadId)]);
        const visibleText = stripResponseAttachmentReferences(assistantText);
        messages.push({
          role: 'assistant',
          label: failureText ? historyFailureLabel(currentTurn.startedAt, completedAt) : historyCompleteLabel(currentTurn.startedAt, completedAt),
          text: visibleText || (attachments.length ? ' ' : emptyCodexFailureText()),
          attachments,
          steps: turnSteps(currentTurn),
          timestamp: completedAt || currentTurn.startedAt || '',
        });
      } else if (currentTurn && currentTurn.hasAssistant && currentTurn.assistantIndex >= 0 && messages[currentTurn.assistantIndex]) {
        messages[currentTurn.assistantIndex].label = historyCompleteLabel(currentTurn.startedAt, completedAt);
        messages[currentTurn.assistantIndex].attachments = mergeAttachmentRows([...(messages[currentTurn.assistantIndex].attachments || []), ...(currentTurn.generatedAttachments || [])]);
        messages[currentTurn.assistantIndex].steps = turnSteps(currentTurn);
        if (!messages[currentTurn.assistantIndex].text && messages[currentTurn.assistantIndex].attachments.length) messages[currentTurn.assistantIndex].text = ' ';
      }
      currentTurn = null;
    }

    if (item.type === 'event_msg' && isTerminalFailurePayload(payload)) {
      const failureText = normalizeHistoryText(extractFailureTextFromPayload(payload) || currentTurn?.failureText || '');
      if (currentTurn && !currentTurn.hasAssistant) {
        messages.push({
          role: 'assistant',
          label: historyFailureLabel(currentTurn.startedAt, item.timestamp || ''),
          text: failureText || emptyCodexFailureText(),
          steps: turnSteps(currentTurn),
          timestamp: item.timestamp || currentTurn.startedAt || '',
        });
      } else if (currentTurn && currentTurn.hasAssistant && currentTurn.assistantIndex >= 0 && messages[currentTurn.assistantIndex]) {
        messages[currentTurn.assistantIndex].label = historyFailureLabel(currentTurn.startedAt, item.timestamp || '');
        messages[currentTurn.assistantIndex].steps = turnSteps(currentTurn);
      }
      currentTurn = null;
    }
  }

  return {
    ok: true,
    available: true,
    threadId,
    sessionFile: path.basename(file),
    remote: Boolean(options.remote),
    remoteHostId: options.remoteHostId || '',
    remoteAlias: options.remoteAlias || '',
    remoteSessionFile: options.remoteSessionFile || '',
    truncated: historyTail.stat.size > CODEX_HISTORY_TAIL_BYTES,
    messages: messages.slice(-Math.max(1, Math.min(Number(limit) || MAX_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES))),
  };
}

function parseCodexThreadHistory(threadId, limit = MAX_HISTORY_MESSAGES) {
  const file = findCodexSessionFileByThreadId(threadId);
  if (!file) {
    return {
      ok: true,
      available: false,
      threadId,
      sessionFile: '',
      messages: [],
      message: '没有找到所选线程的 Codex 会话文件。',
    };
  }
  return parseCodexThreadHistoryFile(threadId, file, limit);
}

function remoteHistoryCachePath(threadId, alias) {
  const safeAlias = safeRemoteSshAlias(alias) || 'remote';
  return path.join(STATE_DIR, 'remote-sessions', safeAlias, `${threadId}.jsonl`);
}

function shellSingleQuote(value = '') {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function findRemoteCodexSessionFile(threadId, alias) {
  if (!isCodexThreadId(threadId)) return '';
  const remoteAlias = safeRemoteSshAlias(alias);
  if (!remoteAlias) return '';
  const cacheKey = `${remoteAlias}:${threadId}`;
  const cached = remoteSessionFileCache.get(cacheKey);
  if (cached && cached.file && Date.now() - cached.at <= 30000) return cached.file;
  const script = `find ~/.codex/sessions -type f -name '*${threadId}.jsonl' 2>/dev/null | sort | tail -n 1`;
  const result = await runRemoteSshOutput(remoteAlias, script);
  const file = result.ok ? result.stdout.trim().split('\n').filter(Boolean).pop() || '' : '';
  if (file && !file.includes('\0') && file.endsWith(`${threadId}.jsonl`)) {
    boundedSet(remoteSessionFileCache, cacheKey, { at: Date.now(), file }, 300);
    return file;
  }
  return '';
}

async function fetchRemoteCodexSessionFile(threadId, remoteMeta = {}) {
  const remoteAlias = safeRemoteSshAlias(remoteMeta.remoteAlias || remoteMeta.remoteHostId || '');
  if (!isCodexThreadId(threadId) || !remoteAlias) return null;
  const remoteFile = await findRemoteCodexSessionFile(threadId, remoteAlias);
  if (!remoteFile) return null;
  const remoteReadCommand = `tail -c ${CODEX_HISTORY_TAIL_BYTES} -- ${shellSingleQuote(remoteFile)}`;
  const result = await runRemoteSshBuffer(remoteAlias, remoteReadCommand, CODEX_REMOTE_HISTORY_TIMEOUT_MS, CODEX_HISTORY_TAIL_BYTES + 1024 * 1024);
  if (!result.ok || !result.stdout.length) return null;
  const localFile = remoteHistoryCachePath(threadId, remoteAlias);
  fs.mkdirSync(path.dirname(localFile), { recursive: true });
  fs.writeFileSync(localFile, result.stdout);
  return {
    localFile,
    remoteFile,
    remoteAlias,
    remoteHostId: remoteMeta.remoteHostId || `remote-ssh-discovered:${remoteAlias}`,
  };
}

async function parseRemoteCodexThreadHistory(threadId, limit = MAX_HISTORY_MESSAGES) {
  let meta = remoteThreadMetaCache.get(threadId) || null;
  if (!meta) {
    const hosts = normalizeRemoteThreadHosts(readCodexMiniState().remoteThreadHosts);
    for (const host of hosts) {
      const remoteFile = await findRemoteCodexSessionFile(threadId, host.remoteAlias).catch(() => '');
      if (remoteFile) {
        meta = {
          id: threadId,
          remoteHostId: host.remoteHostId,
          remoteAlias: host.remoteAlias,
          projectName: host.projectName,
          remoteProjectId: host.remoteProjectId,
        };
        rememberRemoteThreadMeta(meta);
        break;
      }
    }
  }
  if (!meta) return null;
  const fetched = await fetchRemoteCodexSessionFile(threadId, meta);
  if (!fetched) {
    return {
      ok: true,
      available: false,
      remote: true,
      threadId,
      sessionFile: '',
      messages: [],
      message: '没有从远程 SSH 主机读取到这个线程的 Codex 会话文件。',
      remoteHostId: meta.remoteHostId || '',
      remoteAlias: meta.remoteAlias || '',
    };
  }
  return parseCodexThreadHistoryFile(threadId, fetched.localFile, limit, {
    remote: true,
    remoteHostId: fetched.remoteHostId,
    remoteAlias: fetched.remoteAlias,
    remoteSessionFile: fetched.remoteFile,
  });
}

async function remoteCodexStatusOptions(threadId) {
  if (!isCodexThreadId(threadId)) return null;
  let meta = remoteThreadMetaCache.get(threadId) || null;
  if (!meta) {
    const hosts = normalizeRemoteThreadHosts(readCodexMiniState().remoteThreadHosts);
    for (const host of hosts) {
      const remoteFile = await findRemoteCodexSessionFile(threadId, host.remoteAlias).catch(() => '');
      if (remoteFile) {
        meta = {
          id: threadId,
          remoteHostId: host.remoteHostId,
          remoteAlias: host.remoteAlias,
          projectName: host.projectName,
          remoteProjectId: host.remoteProjectId,
        };
        rememberRemoteThreadMeta(meta);
        break;
      }
    }
  }
  if (!meta) return null;
  const fetched = await fetchRemoteCodexSessionFile(threadId, meta);
  if (!fetched) return null;
  return {
    file: fetched.localFile,
    remote: true,
    remoteHostId: fetched.remoteHostId,
    remoteAlias: fetched.remoteAlias,
    remoteSessionFile: fetched.remoteFile,
    sinceSkewMs: 3000,
  };
}

async function handleThreadHistory(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const threadId = url.searchParams.get('thread') || '';
    if (!isCodexThreadId(threadId)) {
      return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
    }
    const historyLimit = url.searchParams.get('limit') || MAX_HISTORY_MESSAGES;
    const localHistory = mergeWindowsUiaHistory(parseCodexThreadHistory(threadId, historyLimit), threadId, historyLimit);
    if (localHistory.available) return json(res, 200, localHistory);
    const remoteHistory = await parseRemoteCodexThreadHistory(threadId, historyLimit);
    return json(res, 200, mergeWindowsUiaHistory(remoteHistory || localHistory, threadId, historyLimit));
  } catch (error) {
    return json(res, 500, { ok: false, code: 'CODEX_HISTORY_FAILED', message: '读取 Codex 聊天记录失败。', detail: String(error && error.message || error) });
  }
}

function extractReasoningText(payload) {
  const parts = [];
  if (Array.isArray(payload.summary)) {
    for (const item of payload.summary) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
      else if (item && typeof item.summary === 'string') parts.push(item.summary);
    }
  }
  if (Array.isArray(payload.content)) {
    for (const item of payload.content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
    }
  }
  if (typeof payload.text === 'string') parts.push(payload.text);
  const visible = parts.map(x => String(x).trim()).filter(Boolean).join('\\n');
  return visible;
}

function parseToolArguments(payload) {
  const raw = payload.arguments || payload.input || '';
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return { raw: String(raw) }; }
}

function shellQuotePattern() {
  return String.raw`(?:(?:"[^"]+")|(?:'[^']+')|(?:\\\S|\S)+)`;
}

function stripShellQuotes(value) {
  let text = String(value || '').trim();
  while ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1);
  }
  return text.replace(/\\([\s"'])/g, '$1');
}

function shortPath(value) {
  const text = stripShellQuotes(value).replace(/^~\//, '~/');
  if (!text) return '';
  const home = os.homedir();
  const normalized = text.startsWith(home) ? `~${text.slice(home.length)}` : text;
  if (/^[./~\w-].*\.(?:js|ts|tsx|jsx|html|css|json|jsonl|md|txt|sh|swift|py|yml|yaml|webmanifest|png|jpg|jpeg|gif|svg)$/i.test(normalized)) {
    return normalized.replace(/^\.\//, '');
  }
  return normalized.replace(/^\.\//, '');
}


function isLikelyToolFile(value) {
  const text = stripShellQuotes(value);
  if (!text || text.startsWith('-') || text.startsWith('<') || /^\d+$/.test(text)) return false;
  if (/^[A-Z_]+$/.test(text)) return false;
  return /[./~]/.test(text) || /\.[A-Za-z0-9]{1,12}$/.test(text);
}

function uniqueList(values, limit = 3) {
  const out = [];
  for (const value of values) {
    const text = shortPath(value);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function joinToolTargets(values) {
  const list = uniqueList(values, 4);
  if (!list.length) return '';
  return list.join(', ');
}

function extractCommandFiles(cmd) {
  const files = [];
  const token = shellQuotePattern();
  const commandPatterns = [
    new RegExp(String.raw`\bsed\s+(?:-[A-Za-z]+\s+)?${token}\s+(${token})`, 'g'),
    new RegExp(String.raw`\bnl\s+(?:-[A-Za-z]+\s+)*(${token})`, 'g'),
    new RegExp(String.raw`\b(?:cat|head|tail)\s+(?:-[A-Za-z0-9]+\s+)*(?:-n\s+\d+\s+)?(${token})`, 'g'),
  ];
  for (const re of commandPatterns) {
    let match;
    while ((match = re.exec(cmd))) files.push(match[1]);
  }
  const redirectMatch = cmd.match(/<\s*([^\s|;&]+)/);
  if (redirectMatch && !/<<\s*$/.test(cmd.slice(Math.max(0, redirectMatch.index - 3), redirectMatch.index + 1))) files.push(redirectMatch[1]);
  return uniqueList(files.filter(isLikelyToolFile), 4);
}

function extractSearchTargets(cmd) {
  const afterGlob = cmd.replace(/--glob\s+(?:"[^"]+"|'[^']+'|\S+)/g, '');
  const matches = [...afterGlob.matchAll(/(?:^|\s)([./~\w-][^\s|;&]*\.(?:js|ts|tsx|jsx|html|css|json|jsonl|md|txt|sh|swift|py|yml|yaml|webmanifest))(?:\s|$)/gi)];
  return uniqueList(matches.map(match => match[1]), 4);
}

function truncateCommand(cmd, max = 120) {
  const oneLine = String(cmd || '').split('\n')[0].replace(/\s+/g, ' ').trim();
  const home = os.homedir();
  const text = oneLine.startsWith(home) ? `~${oneLine.slice(home.length)}` : oneLine.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '~');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function patchStats(patch) {
  const files = [];
  let added = 0;
  let removed = 0;
  for (const line of String(patch || '').split('\n')) {
    const fileMatch = line.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/) || line.match(/^@@\s+(.+?)\s*$/);
    if (fileMatch && !fileMatch[1].startsWith('@@')) files.push(fileMatch[1].trim());
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('***')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { files: uniqueList(files, 20), added, removed };
}

function patchExcerptForFile(patch = '', fileName = '') {
  const wanted = String(fileName || '').replace(/\\/g, '/').trim();
  if (!wanted) return '';
  const lines = String(patch || '').split('\n');
  const picked = [];
  let active = false;
  for (const line of lines) {
    const marker = line.match(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/);
    if (marker) {
      const current = String(marker[1] || '').replace(/\\/g, '/').trim();
      active = current === wanted || current.endsWith(`/${wanted}`) || wanted.endsWith(`/${current}`);
      if (active) picked.push(line);
      continue;
    }
    if (/^\*\*\* End Patch/.test(line)) {
      if (active) picked.push(line);
      active = false;
      continue;
    }
    if (active && !/^\*\*\* Begin Patch/.test(line)) picked.push(line);
  }
  return picked.join('\n').trim();
}

function formatToolCall(payload, options = {}) {
  const rawName = String(payload.name || 'tool');
  const name = rawName.split('.').pop();
  const args = parseToolArguments(payload);

  if (name === 'exec_command') {
    const cmd = String(args.cmd || args.raw || '').trim();
    const files = extractCommandFiles(cmd);
    if (files.length) return `Read ${files.join(', ')}`;

    if (/\b(?:rg|grep)\b/.test(cmd)) {
      const targets = joinToolTargets(extractSearchTargets(cmd));
      return targets ? `Search ${targets}` : 'Search project files';
    }
    if (/\bfind\b/.test(cmd)) return 'Find files';
    if (/\bls\b/.test(cmd)) return 'List files';
    if (/\bgit\s+diff\b/.test(cmd)) return `Review diff${joinToolTargets(extractSearchTargets(cmd)) ? ` in ${joinToolTargets(extractSearchTargets(cmd))}` : ''}`;
    if (/\bgit\s+status\b/.test(cmd)) return 'Check git status';
    if (/\bgit\b/.test(cmd)) return `Run git: ${truncateCommand(cmd, 90)}`;
    if (/\b(?:node --check|npm run check)\b/.test(cmd)) return 'Run checks';
    if (/\bcurl\b/.test(cmd)) return `Check endpoint: ${truncateCommand(cmd, 100)}`;
    if (/\b(?:npm start|node\s+server\.js)\b/.test(cmd)) return 'Start local service';
    if (/\.codex\/sessions|session_index\.jsonl|Codex session/.test(cmd)) return 'Inspect Codex session log';
    if (/\b(?:python3|node\s+-)\b/.test(cmd)) return `Run script: ${truncateCommand(cmd, 90)}`;
    return `Run: ${truncateCommand(cmd) || 'local command'}`;
  }

  if (name === 'apply_patch') {
    const patch = typeof args.raw === 'string' ? args.raw : String(payload.arguments || '');
    const stats = patchStats(patch);
    const target = stats.files.length ? stats.files.join(', ') : 'files';
    const delta = stats.added || stats.removed ? ` +${stats.added} -${stats.removed}` : '';
    return `${options.complete ? '已编辑' : '正在编辑'} ${target}${delta}`;
  }

  if (name === 'write_stdin') return 'Read command output';
  if (name === 'view_image') return `View image${args.path ? ` ${shortPath(args.path)}` : ''}`;
  if (name === 'read_mcp_resource') return `Read resource${args.uri ? ` ${shortPath(args.uri)}` : ''}`;
  if (name.includes('browser') || name.includes('chrome')) return 'Check browser page';
  return `${rawName}${Object.keys(args).length ? ` ${truncateText(JSON.stringify(args), 120)}` : ''}`;
}

function decodeJavascriptStringLiteral(value = '') {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      if (raw.startsWith('"')) return JSON.parse(raw);
      return raw.slice(1, -1).replace(/\\'/g, "'").replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
    }
  } catch { /* fall through */ }
  return raw;
}

function quotedJavascriptValue(input = '', key = '') {
  const source = String(input || '');
  const escapedKey = String(key || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`${escapedKey}\\s*[:=]\\s*("(?:\\\\.|[^"\\\\])*")`, 's'));
  return match ? decodeJavascriptStringLiteral(match[1]) : '';
}

function planItemsFromCustomInput(input = '') {
  const source = String(input || '');
  const items = [];
  const pattern = /\{\s*["']?step["']?\s*:\s*("(?:\\.|[^"\\])*")\s*,\s*["']?status["']?\s*:\s*("(?:\\.|[^"\\])*")\s*\}/gs;
  let match;
  while ((match = pattern.exec(source))) {
    const step = decodeJavascriptStringLiteral(match[1]);
    const status = decodeJavascriptStringLiteral(match[2]);
    if (step) items.push({ step, status: /^(completed|in_progress|pending)$/.test(status) ? status : 'pending' });
  }
  return items;
}

function customToolCallStep(payload = {}, timestamp = '') {
  const input = String(payload.input || payload.arguments || '');
  const callId = payload.call_id || payload.id || '';
  const toolMatch = input.match(/tools\.([\w_]+)\s*\(/);
  const toolName = toolMatch?.[1] || String(payload.name || 'tool');
  if (toolName === 'update_plan') {
    const planItems = planItemsFromCustomInput(input);
    const active = planItems.find(item => item.status === 'in_progress') || planItems.find(item => item.status === 'pending') || planItems[planItems.length - 1];
    return {
      kind: 'plan', label: '计划', text: active?.step || '更新执行计划', planItems,
      callId, toolName, time: timestamp,
    };
  }
  if (toolName === 'apply_patch') {
    const patch = quotedJavascriptValue(input, 'const\\s+patch') || quotedJavascriptValue(input, 'patch');
    const stats = patchStats(patch);
    const target = stats.files.length ? stats.files.join(', ') : '文件';
    const delta = stats.added || stats.removed ? ` +${stats.added} -${stats.removed}` : '';
    return {
      kind: 'tool', label: '改动', text: `正在编辑 ${target}${delta}`, callId, toolName, time: timestamp,
      change: { files: stats.files, added: stats.added, removed: stats.removed, status: 'in_progress', patch },
    };
  }
  if (toolName === 'shell_command') {
    const command = quotedJavascriptValue(input, 'command');
    return {
      kind: 'tool', label: '工具', text: formatToolCall({ name: 'exec_command', arguments: JSON.stringify({ cmd: command }) }),
      detail: command, callId, toolName, time: timestamp,
    };
  }
  if (toolName === 'web__run') return { kind: 'tool', label: '检索', text: '检索官方资料', callId, toolName, time: timestamp };
  if (toolName === 'view_image') return { kind: 'tool', label: '工具', text: '查看图片', callId, toolName, time: timestamp };
  return { kind: 'tool', label: '工具', text: String(toolName || '执行工具').replace(/__/g, ' · '), callId, toolName, time: timestamp };
}

const statusPlanCache = new Map();

function latestPlanStepFromText(text = '') {
  const source = String(text || '');
  let marker = source.lastIndexOf('tools.update_plan');
  while (marker >= 0) {
    const lineStart = source.lastIndexOf('\n', marker) + 1;
    const newline = source.indexOf('\n', marker);
    const lineEnd = newline >= 0 ? newline : source.length;
    try {
      const item = JSON.parse(source.slice(lineStart, lineEnd));
      const step = stepFromEvent(item, { compactedTexts: [] });
      if (step && step.kind === 'plan' && Array.isArray(step.planItems) && step.planItems.length) return step;
    } catch { /* marker may occur in quoted diagnostic output; continue backwards */ }
    marker = source.lastIndexOf('tools.update_plan', Math.max(0, marker - 1));
  }
  return null;
}

function cachedLatestPlanStep(file) {
  try {
    const stat = fs.statSync(file);
    let cached = statusPlanCache.get(file);
    if (!cached || stat.size < cached.offset) {
      // One bounded backwards lookup covers image-heavy turns whose plan has
      // fallen outside the normal lightweight status tail.  Subsequent calls
      // read only newly appended bytes.
      const maxInitialBytes = 160 * 1024 * 1024;
      const start = Math.max(0, stat.size - maxInitialBytes);
      const fd = fs.openSync(file, 'r');
      let text = '';
      try {
        const buffer = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        text = buffer.toString('utf8');
        if (start > 0) {
          const newline = text.indexOf('\n');
          text = newline >= 0 ? text.slice(newline + 1) : '';
        }
      } finally { fs.closeSync(fd); }
      cached = { offset: stat.size, pending: '', step: latestPlanStepFromText(text) };
      statusPlanCache.set(file, cached);
      return cached.step;
    }
    if (stat.size > cached.offset) {
      const fd = fs.openSync(file, 'r');
      let text = cached.pending || '';
      try {
        const buffer = Buffer.alloc(stat.size - cached.offset);
        fs.readSync(fd, buffer, 0, buffer.length, cached.offset);
        text += buffer.toString('utf8');
      } finally { fs.closeSync(fd); }
      const lastNewline = text.lastIndexOf('\n');
      const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
      const discovered = latestPlanStepFromText(complete);
      if (discovered) cached.step = discovered;
      cached.pending = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
      cached.offset = stat.size;
    }
    return cached.step || null;
  } catch { return null; }
}


function contextUsageFromItems(items) {
  let windowTokens = 0;
  let latestUsage = null;
  let updatedAt = '';

  for (const item of items) {
    const payload = item.payload || {};
    if (item.type === 'event_msg' && payload.type === 'task_started') {
      const value = Number(payload.model_context_window || 0);
      if (Number.isFinite(value) && value > 0) windowTokens = value;
    }
    if (item.type !== 'event_msg' || payload.type !== 'token_count') continue;
    const info = payload.info || {};
    const value = Number(info.model_context_window || 0);
    if (Number.isFinite(value) && value > 0) windowTokens = value;
    const usage = info.last_token_usage || info.current_token_usage || null;
    if (usage && typeof usage === 'object') {
      latestUsage = usage;
      updatedAt = item.timestamp || updatedAt;
    }
  }

  if (!latestUsage || !windowTokens) {
    return {
      available: false,
      usedTokens: 0,
      windowTokens: windowTokens || 0,
      remainingTokens: windowTokens || 0,
      percent: null,
      updatedAt,
    };
  }

  const inputTokens = Number(latestUsage.input_tokens || 0) || 0;
  const outputTokens = Number(latestUsage.output_tokens || 0) || 0;
  const totalTokens = Number(latestUsage.total_tokens || 0) || 0;
  let usedTokens = totalTokens || (inputTokens + outputTokens) || inputTokens;
  if (usedTokens > windowTokens * 1.15 && inputTokens > 0 && inputTokens <= windowTokens * 1.15) {
    usedTokens = inputTokens + outputTokens;
  }
  usedTokens = Math.max(0, Math.round(usedTokens));
  const percent = Math.max(0, Math.min(100, (usedTokens / windowTokens) * 100));

  return {
    available: true,
    usedTokens,
    windowTokens,
    remainingTokens: Math.max(0, Math.round(windowTokens - usedTokens)),
    percent,
    updatedAt,
  };
}

function modelInfoFromId(modelId = '', updatedAt = '') {
  const id = String(modelId || '').trim();
  const target = Object.values(COMMON_MODEL_TARGETS).find(item => item.id === id);
  if (target) return { available: true, id, version: target.version, source: target.source, label: target.label, displayName: target.displayName, updatedAt };
  const option = findModelOption(id);
  if (option) return { ...option, available: true, updatedAt };

  if (id === 'gpt-5.5') return { available: true, id, version: '5.5', source: 'official', label: '5.5', displayName: 'GPT-5.5', updatedAt };
  if (id === 'gpt-5.4') return { available: true, id, version: '5.4', source: 'official', label: '5.4', displayName: 'GPT-5.4', updatedAt };
  if (id === 'gpt-5.4-mini') return { available: true, id, version: 'mini', source: 'official', label: 'mini', displayName: 'GPT-5.4 Mini', updatedAt };
  if (id === 'gpt-5.3-codex') return { available: true, id, version: '5.3', source: 'official', label: '5.3', displayName: 'GPT-5.3 Codex', updatedAt };
  if (id === 'gpt-5.2') return { available: true, id, version: '5.2', source: 'official', label: '5.2', displayName: 'GPT-5.2', updatedAt };

  return {
    available: Boolean(id),
    id,
    version: '',
    source: id.startsWith('gpt-') ? 'official' : id ? 'unknown' : '',
    label: '',
    displayName: id,
    updatedAt,
  };
}

function modelInfoFromDisplayName(displayName = '', updatedAt = '') {
  const text = String(displayName || '').replace(/\s+/g, ' ').trim();
  if (!text) return modelInfoFromId('', updatedAt);
  const family56Match = text.match(/^(?:GPT[-\s]*)?(5\.6)\s+(Sol|Terra|Luna)$/i);
  if (family56Match) {
    const family = family56Match[2].toLowerCase();
    const display = `${family56Match[1]} ${family56Match[2][0].toUpperCase()}${family56Match[2].slice(1).toLowerCase()}`;
    return { available: true, id: `gpt-${family56Match[1]}-${family}`, version: `${family56Match[1]}-${family}`, source: 'official', label: display, displayName: display, updatedAt };
  }
  const bareVersionMatch = text.match(/^v?\d+(?:\.\d+)?(?:\s*pro)?$/i);
  if (bareVersionMatch) {
    const version = text.match(/\b(5\.\d+)\b/)?.[1] || text;
    if (version === '5.2' || version === '5.3') {
      return { available: true, id: `gpt-${version}`, version, source: 'official', label: version, displayName: text, updatedAt };
    }
    return { available: false, id: text, version: text, source: 'unknown', label: text, displayName: text, updatedAt };
  }
  const common = Object.values(COMMON_MODEL_TARGETS).find(item => item.displayName === text || item.id === text);
  if (common) return { available: true, id: common.id, version: common.version, source: common.source, label: common.label, displayName: common.displayName, updatedAt };
  const option = readModelCatalogOptions().find(item => item.displayName === text || item.id === text);
  if (option) return { ...option, available: true, updatedAt };
  const officialMatch = text.match(/^GPT-?(\d+(?:\.\d+)?)(?:[-\s]?(Mini|Codex))?/i);
  if (officialMatch) {
    const version = officialMatch[2] && /mini/i.test(officialMatch[2]) ? 'mini' : officialMatch[1];
    return { available: true, id: text.toLowerCase().replace(/\s+/g, '-'), version, source: 'official', label: version, displayName: text, updatedAt };
  }
  const officialShortMatch = text.match(/^(?:gpt[-\s]*)?(5\.\d+)(?:[-\s]?(Mini|Codex))?$/i);
  if (officialShortMatch && !/中转|LR_|CX_|mimo|deepseek|aimami_relay/i.test(text)) {
    const version = officialShortMatch[2] && /mini/i.test(officialShortMatch[2]) ? 'mini' : officialShortMatch[1];
    const suffix = officialShortMatch[2] ? `-${officialShortMatch[2].toLowerCase()}` : '';
    return { available: true, id: `gpt-${officialShortMatch[1]}${suffix}`, version, source: 'official', label: version, displayName: text, updatedAt };
  }
  return { available: true, id: text, version: '', source: /中转|LR_|CX_|mimo|deepseek/i.test(text) ? 'relay' : 'unknown', label: text, displayName: text, updatedAt };
}

function currentModelFromItems(items) {
  let modelId = '';
  let updatedAt = '';
  for (const item of items) {
    const payload = item.payload || {};
    if (item.type === 'session_meta' && payload.model) {
      modelId = payload.model;
      updatedAt = item.timestamp || payload.timestamp || updatedAt;
    }
    if (item.type === 'turn_context' && payload.model) {
      modelId = payload.model;
      updatedAt = item.timestamp || updatedAt;
    }
  }
  return modelInfoFromId(modelId, updatedAt);
}

function reasoningModeFromValue(value = '', updatedAt = '') {
  const raw = String(value || '').trim().toLowerCase();
  const aliases = {
    low: 'low',
    '低': 'low',
    medium: 'medium',
    med: 'medium',
    middle: 'medium',
    '中': 'medium',
    high: 'high',
    '高': 'high',
    xhigh: 'xhigh',
    'x-high': 'xhigh',
    'extra-high': 'xhigh',
    extreme: 'xhigh',
    max: 'xhigh',
    '超高': 'xhigh',
    '极高': 'xhigh',
  };
  const key = aliases[raw] || '';
  const target = key ? REASONING_MODE_TARGETS[key] : null;
  return {
    available: Boolean(target || raw),
    key: target?.key || '',
    value: target?.value || raw,
    label: target?.label || '',
    displayName: target?.displayName || value || '',
    updatedAt,
  };
}

function currentReasoningModeFromItems(items) {
  let value = '';
  let updatedAt = '';
  for (const item of items) {
    const payload = item.payload || {};
    const settings = payload.collaboration_mode && typeof payload.collaboration_mode === 'object'
      ? payload.collaboration_mode.settings || {}
      : {};
    const reasoning = payload.reasoning && typeof payload.reasoning === 'object' ? payload.reasoning : {};
    const next = payload.reasoning_effort || payload.reasoningMode || payload.reasoning_mode || settings.reasoning_effort || reasoning.effort || '';
    if (item.type === 'turn_context' && next) {
      value = next;
      updatedAt = item.timestamp || updatedAt;
    }
  }
  return reasoningModeFromValue(value, updatedAt);
}

function stepFromEvent(item, options = {}) {
  const payload = item.payload || {};
  const compactedTexts = options.compactedTexts || null;
  if (item.type === 'event_msg') {
    const failureText = extractFailureTextFromPayload(payload);
    if (failureText) return { kind: 'error', label: '失败', text: failureText, time: item.timestamp };
    if (payload.type === 'task_started') return { kind: 'start', label: '开始', text: '开始处理这条消息', time: item.timestamp };
    if (payload.type === 'task_complete') return { kind: 'complete', label: '完成', text: '回复完成', time: item.timestamp };
    // ChatGPT 26.7+ mirrors structured commentary into this legacy event.
    // Rendering both causes duplicate mobile guidance and raw command echoes.
    if (payload.type === 'agent_message') return null;
    return null;
  }

  if (item.type === 'response_item') {
    if (payload.type === 'reasoning') {
      const text = sanitizeAssistantHistoryTextForItems(extractReasoningText(payload), compactedTexts);
      return text ? { kind: 'thinking', label: '思考', text, time: item.timestamp } : null;
    }
    if (payload.type === 'function_call') {
      const toolName = payload.name || 'tool';
      if (String(toolName).split('.').pop() === 'apply_patch') {
        const args = parseToolArguments(payload);
        const patch = typeof args.raw === 'string' ? args.raw : String(payload.arguments || '');
        const stats = patchStats(patch);
        return {
          kind: 'tool', label: '改动', text: formatToolCall(payload), callId: payload.call_id || '', toolName,
          time: item.timestamp,
          change: { files: stats.files, added: stats.added, removed: stats.removed, status: 'in_progress', patch },
        };
      }
      return {
        kind: 'tool', label: '工具', text: formatToolCall(payload), callId: payload.call_id || '', toolName,
        detail: String(parseToolArguments(payload).cmd || payload.arguments || ''), time: item.timestamp,
      };
    }
    if (payload.type === 'custom_tool_call') return customToolCallStep(payload, item.timestamp);
    if (payload.type === 'message') {
      const text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
      if (text && payload.role === 'assistant' && payload.phase === 'commentary') return { kind: 'thinking', label: '思考', text: truncateText(text, 1200), time: item.timestamp };
      if (text && payload.role === 'assistant') return { kind: payload.phase === 'final_answer' ? 'final' : 'assistant', label: '回复', text: truncateText(text, 1200), time: item.timestamp };
    }
  }
  return null;
}

function parseCodexStatus(options = {}) {
  const sinceMs = options.since ? Date.parse(options.since) : 0;
  const sinceSkewMs = Math.max(0, Math.min(Number(options.sinceSkewMs) || 0, 30 * 60 * 1000));
  const effectiveSinceMs = sinceMs ? Math.max(0, sinceMs - sinceSkewMs) : 0;
  const wantsExactSession = Boolean(options.threadId || options.sessionFile);
  const requestedFile = options.file || (options.threadId ? findCodexSessionFileByThreadId(options.threadId) : options.sessionFile ? findCodexSessionFileByName(options.sessionFile) : null);
  const file = requestedFile || (wantsExactSession ? null : findLatestCodexSessionFile({
    afterMs: options.expectNewThread ? sinceMs : 0,
    excludeThreadId: options.excludeThreadId || '',
    cwd: options.cwd || '',
  }));
  if (!file) {
    return {
      ok: true,
      available: false,
      active: Boolean(options.expectNewThread && sinceMs),
      status: wantsExactSession ? 'missing' : options.expectNewThread && sinceMs ? 'waiting' : 'idle',
      threadId: options.threadId || '',
      sessionFile: options.sessionFile || '',
      remote: Boolean(options.remote),
      remoteHostId: options.remoteHostId || '',
      remoteAlias: options.remoteAlias || '',
      remoteSessionFile: options.remoteSessionFile || '',
      message: wantsExactSession ? '没有找到所选线程的 Codex 会话文件。' : '还没有找到 Codex 会话文件。',
      steps: [],
      preview: options.expectNewThread && sinceMs ? '已发送，等待 Codex 创建新线程记录…' : '还没有找到这个线程的回复记录。',
      final: '',
      durationMs: 0,
    };
  }

  const rawItems = [];
  for (const line of readStatusLines(file)) {
    try { rawItems.push(JSON.parse(line)); } catch { /* ignore partial/corrupt lines */ }
  }

  let startIndex = -1;
  if (sinceMs) {
    for (let i = 0; i < rawItems.length; i += 1) {
      const t = Date.parse(rawItems[i].timestamp || '');
      if (Number.isFinite(t) && t >= sinceMs) {
        startIndex = i;
        break;
      }
    }
  }
  if (startIndex < 0 && effectiveSinceMs && effectiveSinceMs !== sinceMs) {
    for (let i = 0; i < rawItems.length; i += 1) {
      const t = Date.parse(rawItems[i].timestamp || '');
      if (Number.isFinite(t) && t >= effectiveSinceMs) {
        startIndex = i;
        break;
      }
    }
  }

  if (startIndex < 0) {
    // Prefer the latest actual user message.  ChatGPT may emit additional
    // turn_context records during context compaction while the same task is
    // still running; using the newest context record as the boundary would
    // discard earlier plan/thinking/tool events from that very same task.
    for (let i = rawItems.length - 1; i >= 0; i -= 1) {
      const boundaryPayload = rawItems[i].payload || {};
      if (rawItems[i].type === 'event_msg' && boundaryPayload.type === 'user_message') {
        startIndex = i;
        break;
      }
    }
    if (startIndex < 0) {
      for (let i = rawItems.length - 1; i >= 0; i -= 1) {
        const boundaryPayload = rawItems[i].payload || {};
        const isModernTurnBoundary = rawItems[i].type === 'turn_context';
        const isLegacyTurnBoundary = rawItems[i].type === 'event_msg' && boundaryPayload.type === 'task_started';
        if (isModernTurnBoundary || isLegacyTurnBoundary) {
          startIndex = i;
          break;
        }
      }
    }
  }
  if (startIndex < 0) startIndex = Math.max(0, rawItems.length - 400);

  // If watching a specific send, begin at the first task_started after that send when possible.
  if (sinceMs) {
    let exactTaskStartIndex = -1;
    for (let i = startIndex; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      const t = Date.parse(item.timestamp || '');
      if (Number.isFinite(t) && t >= sinceMs && item.type === 'event_msg' && item.payload && item.payload.type === 'task_started') {
        exactTaskStartIndex = i;
        break;
      }
    }
    if (exactTaskStartIndex >= 0) {
      startIndex = exactTaskStartIndex;
    } else if (effectiveSinceMs && effectiveSinceMs !== sinceMs) {
      let skewedTaskStartIndex = -1;
      for (let i = startIndex; i < rawItems.length; i += 1) {
        const item = rawItems[i];
        const t = Date.parse(item.timestamp || '');
        if (Number.isFinite(t) && t >= effectiveSinceMs && item.type === 'event_msg' && item.payload && item.payload.type === 'task_started') {
          skewedTaskStartIndex = i;
        }
      }
      if (skewedTaskStartIndex >= 0) startIndex = skewedTaskStartIndex;
    }
  }

  const startItem = rawItems[startIndex] || {};
  const watchTurnId = isTaskStartedItem(startItem) ? turnIdFromStatusItem(startItem) : '';
  const turnItems = [];
  for (let i = startIndex; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (sinceMs) {
      const t = Date.parse(item.timestamp || '');
      if (Number.isFinite(t) && t < effectiveSinceMs) continue;
    }

    if (i > startIndex && isTaskStartedItem(item)) {
      const nextTurnId = turnIdFromStatusItem(item);
      if (!watchTurnId || !nextTurnId || nextTurnId !== watchTurnId) break;
    }

    const itemTurnId = turnIdFromStatusItem(item);
    if (watchTurnId && itemTurnId && itemTurnId !== watchTurnId) continue;

    turnItems.push(item);
    if (isTurnTerminalItem(item, watchTurnId)) break;
  }
  const compactedTexts = collectCompactedInternalTexts(rawItems);

  let active = Boolean(sinceMs);
  let completed = false;
  let turnId = watchTurnId || null;
  let final = '';
  let preview = '';
  let startedAt = '';
  let completedAt = '';
  let sawTaskStarted = false;
  let failureText = '';
  let emptyComplete = false;
  let turnUserMessage = '';
  let turnUserMessageAt = '';
  let turnUserLabel = '';
  let turnUserAttachments = [];
  let expectedUserMatched = !normalizeTurnMatchText(options.expectedUserText || '');
  const steps = [];
  const seenThinking = new Set();
  const toolCallsById = new Map();
  const toolStepIndexById = new Map();
  const generatedAttachments = [];
  // Resolve the session thread before parsing user attachments.  Desktop-
  // originated user messages can be present even when no task is running;
  // using the later declaration here triggered a TDZ error and broke /status.
  const threadId = threadIdFromSessionFile(file);

  for (const item of turnItems) {
    const payload = item.payload || {};
    failureText = failureText || extractFailureTextFromPayload(payload);
    if (item.type === 'event_msg' && payload.type === 'task_started') {
      active = true;
      sawTaskStarted = true;
      turnId = payload.turn_id || turnId;
      startedAt = startedAt || item.timestamp || '';
    }
    if (item.type === 'turn_context') turnId = payload.turn_id || turnId;
    if (item.type === 'event_msg' && payload.type === 'user_message') {
      // 桌面端直接发送的消息也写在这轮日志里，带回手机端补成用户气泡
      const userText = cleanUserHistoryText(payload.message || '');
      const userAttachments = extractUserAttachments(payload).map(filePath => historyAttachmentFromPath(filePath, threadId));
      if (userText || userAttachments.length) {
        turnUserMessage = userText || ' ';
        turnUserMessageAt = item.timestamp || '';
        turnUserLabel = userAttachments.length ? `你 · ${summarizeHistoryAttachmentKinds(userAttachments)}` : '你';
        turnUserAttachments = userAttachments;
        if (!expectedUserMatched && turnUserTextMatches(userText, options.expectedUserText || '')) expectedUserMatched = true;
      }
    }
    if (item.type === 'event_msg' && payload.type === 'task_complete') {
      active = false;
      completed = true;
      completedAt = item.timestamp || completedAt;
      const rawLastMessage = normalizeHistoryText(payload.last_agent_message || '');
      const lastMessage = sanitizeAssistantHistoryTextForItems(rawLastMessage, compactedTexts);
      final = lastMessage || final;
      if (!lastMessage && !final && !preview && sawTaskStarted && !isInternalCodexHandoffText(rawLastMessage)) emptyComplete = true;
    }
    if (item.type === 'event_msg' && isTerminalFailurePayload(payload)) {
      active = false;
      completed = true;
      completedAt = item.timestamp || completedAt;
      turnId = payload.turn_id || turnId;
    }
    if (item.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant' && payload.phase === 'final_answer') {
      active = false;
      completed = true;
      completedAt = item.timestamp || completedAt;
    }

    if (item.type === 'event_msg') {
      const generated = generatedImageAttachmentsFromEvent(payload, threadIdFromSessionFile(file));
      if (generated.length) generatedAttachments.push(...generated);
    }

    if (item.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') && payload.call_id && toolStepIndexById.has(payload.call_id)) {
      const callPayload = toolCallsById.get(payload.call_id);
      const callName = callPayload?.type === 'custom_tool_call'
        ? (String(callPayload.input || '').match(/tools\.([\w_]+)\s*\(/)?.[1] || callPayload.name || '')
        : String(callPayload?.name || '').split('.').pop();
      if (callPayload && callName === 'apply_patch') {
        const stepIndex = toolStepIndexById.get(payload.call_id);
        if (steps[stepIndex]) {
          steps[stepIndex].text = steps[stepIndex].text.replace(/^正在编辑/, '已编辑');
          if (steps[stepIndex].change) steps[stepIndex].change.status = 'completed';
        }
      }
      const generated = generatedImageAttachmentsFromToolOutput(payload, callPayload?.name || '', threadIdFromSessionFile(file));
      if (generated.length) generatedAttachments.push(...generated);
    }

    const step = stepFromEvent(item, { compactedTexts });
    if (!step) continue;
    if (step.kind === 'thinking') {
      const key = String(step.text || 'thinking').replace(/\s+/g, ' ').trim().toLowerCase();
      if (seenThinking.has(key)) continue;
      const previousIndex = [...steps].map(item => item.kind).lastIndexOf('thinking');
      const previous = previousIndex >= 0 ? steps[previousIndex] : null;
      const previousKey = String(previous?.text || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (previousKey && (key.includes(previousKey) || previousKey.includes(key))) {
        if (key.length > previousKey.length) steps[previousIndex] = step;
        seenThinking.add(key);
        continue;
      }
      seenThinking.add(key);
    }
    if ((step.kind === 'assistant' || step.kind === 'final') && step.text) preview = step.text;
    if (step.kind === 'final' && step.text) final = step.text;
    if (['start', 'thinking', 'tool', 'plan', 'complete', 'error'].includes(step.kind)) {
      if (step.kind === 'tool' && step.callId) {
        toolCallsById.set(step.callId, payload);
        toolStepIndexById.set(step.callId, steps.length);
      }
      steps.push(step);
    }
  }

  // ChatGPT 26.7+ no longer emits the legacy task_started event for every
  // desktop-originated turn.  Treat a recent modern turn_context/user_message
  // segment without a terminal answer as live so mobile clients can attach to
  // the in-flight task and render its incremental tool/thinking events.
  if (!completed && !active) {
    const modernTurn = turnItems.some(item => item.type === 'turn_context'
      || (item.type === 'event_msg' && item.payload && item.payload.type === 'user_message'));
    const latestTurnMs = turnItems.reduce((latest, item) => {
      const value = Date.parse(item.timestamp || '');
      return Number.isFinite(value) ? Math.max(latest, value) : latest;
    }, 0);
    if (modernTurn && latestTurnMs && Date.now() - latestTurnMs < 3 * 60 * 1000) active = true;
  }

  const context = contextUsageFromItems(rawItems);
  const model = currentModelFromItems(rawItems);
  const reasoningMode = currentReasoningModeFromItems(rawItems);
  const failed = completed && !final && (emptyComplete || Boolean(failureText));
  const finalFailureText = failed
    ? (resolveFailureTextForTurn(threadId, { turnId, startedAt, completedAt, failureText }) || emptyCodexFailureText())
    : '';
  const statusSteps = steps.slice(-60);
  if (failed && finalFailureText && !statusSteps.some(step => step.kind === 'error' && step.text === finalFailureText)) {
    statusSteps.push({ kind: 'error', label: '失败', text: finalFailureText, time: completedAt || new Date(fs.statSync(file).mtimeMs).toISOString() });
  }
  const lastStep = statusSteps[statusSteps.length - 1] || steps[steps.length - 1];
  const status = failed ? 'error' : completed ? 'complete' : active ? 'running' : 'idle';
  const waiting = sinceMs && !steps.length;
  const startMs = Date.parse(startedAt || '') || sinceMs || 0;
  const endMs = completedAt ? Date.parse(completedAt) : Date.now();
  const durationMs = startMs ? Math.max(0, endMs - startMs) : 0;
  const visiblePreview = final || preview || finalFailureText || (waiting ? '已发送，等待 Codex 开始回复…' : active ? 'Codex 正在回复…' : '暂无可显示回复。');
  const attachments = mergeAttachmentRows([...generatedAttachments, ...extractResponseAttachments(final || preview || finalFailureText || '', threadId)]);
  const visibleFinal = final ? stripResponseAttachmentReferences(final) : final;
  const cleanedPreview = stripResponseAttachmentReferences(visiblePreview) || (attachments.length ? ' ' : (final ? '' : visiblePreview));
  // Plans can be older than the compact 60-step process feed.  Resolve the
  // latest plan directly from this turn's raw event range as a fallback so the
  // native plan card remains stable throughout long tool-heavy tasks.
  const boundaryMs = Date.parse(startItem.timestamp || '') || 0;
  const latestPlanFromRaw = [...rawItems].reverse().find(item => {
    const value = Date.parse(item.timestamp || '');
    if (boundaryMs && Number.isFinite(value) && value < boundaryMs) return false;
    const candidate = stepFromEvent(item, { compactedTexts });
    return candidate && candidate.kind === 'plan' && Array.isArray(candidate.planItems) && candidate.planItems.length;
  });
  const cachedPlan = cachedLatestPlanStep(file);
  const cachedPlanMs = Date.parse(cachedPlan?.time || '') || 0;
  const cachedPlanInCurrentTurn = cachedPlan && (!boundaryMs || cachedPlanMs >= boundaryMs) ? cachedPlan : null;
  const latestPlanStep = [...steps].reverse().find(step => step.kind === 'plan' && Array.isArray(step.planItems) && step.planItems.length)
    || (latestPlanFromRaw ? stepFromEvent(latestPlanFromRaw, { compactedTexts }) : null)
    || cachedPlanInCurrentTurn;
  const planItems = latestPlanStep?.planItems || [];
  const planCompleted = planItems.filter(item => item.status === 'completed').length;
  const planCurrentIndex = Math.max(0, planItems.findIndex(item => item.status === 'in_progress'));
  const plan = {
    available: Boolean(planItems.length),
    items: planItems,
    completed: planCompleted,
    total: planItems.length,
    currentIndex: planCurrentIndex,
    progress: planItems.length ? Math.round((planCompleted / planItems.length) * 100) : 0,
  };
  const changeMap = new Map();
  for (const step of steps) {
    if (!step.change) continue;
    for (const fileName of step.change.files || ['文件']) {
      const current = changeMap.get(fileName) || { file: fileName, added: 0, removed: 0, status: 'in_progress', patches: [] };
      current.added += Number(step.change.added || 0);
      current.removed += Number(step.change.removed || 0);
      const excerpt = patchExcerptForFile(step.change.patch || '', fileName);
      if (excerpt && !current.patches.includes(excerpt)) current.patches.push(excerpt);
      if (step.change.status === 'completed') current.status = 'completed';
      changeMap.set(fileName, current);
    }
  }
  const changes = [...changeMap.values()].map(change => ({
    ...change,
    patch: change.patches.join('\n\n'),
    patches: undefined,
  })).slice(-20);
  if (!expectedUserMatched && options.expectedUserText) {
    return {
      ok: true,
      available: true,
      active: true,
      status: 'waiting',
      turnId,
      sessionFile: path.basename(file),
      threadId,
      remote: Boolean(options.remote),
      remoteHostId: options.remoteHostId || '',
      remoteAlias: options.remoteAlias || '',
      remoteSessionFile: options.remoteSessionFile || '',
      updatedAt: new Date(fs.statSync(file).mtimeMs).toISOString(),
      startedAt: '',
      completedAt: '',
      durationMs: sinceMs ? Math.max(0, Date.now() - sinceMs) : 0,
      context,
      model,
      reasoningMode,
      processText: '',
      preview: '已发送，等待 Codex 开始处理这条消息…',
      final: '',
      error: '',
      attachments: [],
      steps: [],
      plan: { available: false, items: [], completed: 0, total: 0, currentIndex: 0, progress: 0 },
      changes: [],
      expectedUserMatched: false,
      turnUserMessage,
      turnUserMessageAt,
      turnUserLabel,
      turnUserAttachments,
    };
  }
  return {
    ok: true,
    available: true,
    active: waiting ? true : active,
    status: waiting ? 'waiting' : status,
    turnId,
    sessionFile: path.basename(file),
    threadId,
    remote: Boolean(options.remote),
    remoteHostId: options.remoteHostId || '',
    remoteAlias: options.remoteAlias || '',
    remoteSessionFile: options.remoteSessionFile || '',
    updatedAt: lastStep ? lastStep.time : new Date(fs.statSync(file).mtimeMs).toISOString(),
    startedAt,
    completedAt,
    durationMs,
    context,
    model,
    reasoningMode,
    processText: statusSteps.map(step => `${step.label || '事件'}：${step.text || ''}`).join('\\n'),
    preview: cleanedPreview,
    final: visibleFinal || '',
    error: finalFailureText,
    attachments,
    steps: statusSteps,
    plan,
    changes,
    expectedUserMatched,
    turnUserMessage,
    turnUserMessageAt,
    turnUserLabel,
    turnUserAttachments,
  };
}

async function handleCodexStatus(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const options = {
      since: url.searchParams.get('since') || '',
      sessionFile: url.searchParams.get('session') || '',
      threadId: url.searchParams.get('thread') || '',
      expectNewThread: url.searchParams.get('expectNewThread') === '1',
      excludeThreadId: url.searchParams.get('excludeThread') || '',
      cwd: url.searchParams.get('cwd') || '',
      expectedUserText: url.searchParams.get('expectedUserText') || '',
      clientRequestId: url.searchParams.get('clientRequestId') || '',
      remoteAlias: url.searchParams.get('remoteAlias') || '',
      remoteHostId: url.searchParams.get('remoteHostId') || '',
    };
    if (options.expectNewThread && options.remoteAlias) {
      const remoteThread = await waitForRemoteCodexThreadForNewSend({
        remoteAlias: options.remoteAlias,
        remoteHostId: options.remoteHostId,
        cwd: options.cwd,
        text: options.expectedUserText,
        sinceMs: Date.parse(options.since || '') || Date.now() - 30000,
      }, 1500);
      if (remoteThread) {
        rememberRemoteThreadMeta(remoteThread);
        const remoteOptions = await remoteCodexStatusOptions(remoteThread.id);
        if (remoteOptions) {
          const remoteStatus = parseCodexStatus({ ...options, ...remoteOptions, threadId: remoteThread.id, expectNewThread: false });
          return json(res, 200, await enrichStatusWithLivePreview(remoteStatus, { ...options, ...remoteOptions, threadId: remoteThread.id, expectNewThread: false }));
        }
      }
    }
    const localStatus = parseCodexStatus(options);
    if (
      options.expectNewThread &&
      !options.remoteAlias &&
      (!localStatus.available || localStatus.status === 'waiting') &&
      !options.threadId
    ) {
      try {
        const guiStatus = await cdpReadCodexGuiStatus('');
        const guiThreadId = isCodexThreadId(guiStatus.activeThreadId) ? guiStatus.activeThreadId : '';
        if (guiThreadId && guiThreadId !== options.excludeThreadId) {
          const guiLocalStatus = parseCodexStatus({ ...options, threadId: guiThreadId, expectNewThread: false, excludeThreadId: '' });
          if (guiLocalStatus.available) return json(res, 200, await enrichStatusWithLivePreview(guiLocalStatus, { ...options, threadId: guiThreadId, expectNewThread: false, excludeThreadId: '' }));
        }
      } catch {
        // 如果 GUI 状态读取失败，保留原本的等待状态。
      }
    }
    if (localStatus.available || !options.threadId || options.expectNewThread) {
      return json(res, 200, await enrichStatusWithLivePreview(localStatus, options));
    }
    const remoteOptions = await remoteCodexStatusOptions(options.threadId);
    if (!remoteOptions) return json(res, 200, localStatus);
    const remoteStatus = parseCodexStatus({ ...options, ...remoteOptions });
    return json(res, 200, await enrichStatusWithLivePreview(remoteStatus, { ...options, ...remoteOptions }));
  } catch (error) {
    return json(res, 500, { ok: false, code: 'CODEX_STATUS_FAILED', message: '读取 Codex 回复状态失败。', detail: String(error && error.message || error) });
  }
}

async function handleCodexGuiStatus(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const threadId = url.searchParams.get('thread') || '';
    const debug = url.searchParams.get('debug') === '1';
    if (threadId && !isCodexThreadId(threadId)) {
      return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
    }
    let uiaActive = resolveChatGptUiaActiveThread();
    // gui-status is polled before the first full /threads request on a cold
    // browser/mobile launch.  Seed the rolling title map directly from the
    // local session index so the authoritative UIA title can still resolve
    // immediately instead of returning CONTROLLED_CODEX_ABNORMAL once.
    const canonicalState = readCodexMiniState();
    const rawDesktopUi = readChatGptUiaSnapshot();
    if (!threadId && rawDesktopUi?.titleSource === 'last-good-title') {
      return json(res, 200, {
        ok: true,
        available: false,
        controlAvailable: false,
        degraded: true,
        source: 'windows-uia-stale-title',
        activeThreadId: '',
        activeThreadSource: 'windows-uia-stale-title',
        message: '桌面窗口标题正在切换，暂不使用旧标题覆盖网页选择。',
      });
    }
    if (!threadId && !uiaActive) {
      try {
        const desktopUi = readChatGptUiaSnapshot();
        if (desktopUi?.currentTitle) {
          const seed = listCodexThreads(240, { force: true, includeSubagents: true });
          const existing = new Map((chatGptUiaThreadLookup.threads || []).filter(item => item?.id).map(item => [item.id, item]));
          for (const item of seed) {
            if (!item?.id) continue;
            existing.set(item.id, {
              id: item.id,
              name: item.name || item.title || '',
              title: item.title || item.name || '',
              effectiveUpdatedMs: Number(item.effectiveUpdatedMs || 0),
              guardianSortMs: Number(item.guardianSortMs || 0),
              mtimeMs: Number(item.mtimeMs || 0),
            });
          }
          chatGptUiaThreadLookup = { at: Date.now(), threads: [...existing.values()].slice(0, 1200) };
          uiaActive = resolveChatGptUiaActiveThread();
        }
      } catch {}
      if (!uiaActive && isCodexThreadId(canonicalState.activeThreadId)) {
        const known = (chatGptUiaThreadLookup.threads || []).find(item => item?.id === canonicalState.activeThreadId);
        return json(res, 200, {
          ok: true,
          available: true,
          controlAvailable: false,
          degraded: false,
          activeThreadId: canonicalState.activeThreadId,
          activeThreadTitle: String(canonicalState.activeThreadTitle || known?.name || known?.title || ''),
          activeThreadSource: canonicalState.activeThreadSource || 'bridge-state',
          source: canonicalState.activeThreadSource || 'bridge-state',
          syncRevision: Number(canonicalState.syncRevision) || 0,
          desktopUi: {
            available: false,
            currentTitle: String(canonicalState.activeThreadTitle || known?.name || known?.title || ''),
            updatedAt: String(canonicalState.activeThreadUpdatedAt || ''),
          },
        });
      }
    }
    if (!threadId && uiaActive && isCodexThreadId(uiaActive.thread.id)) {
      const nextState = updateCodexMiniActiveThread(uiaActive.thread.id, 'windows-uia-current-task', {
        title: String(uiaActive.desktopUi.currentTitle || uiaActive.thread.name || ''),
      });
      let desktopComposerText = String(uiaActive.desktopUi.composerText || '').trim();
      if (/^(?:Work with ChatGPT|Ask anything|Message(?: ChatGPT)?|要求后续变更|发送消息给.*|随心输入)$/i.test(desktopComposerText)) desktopComposerText = '';
      return json(res, 200, {
        ok: true,
        available: true,
        controlAvailable: false,
        degraded: false,
        activeThreadId: uiaActive.thread.id,
        activeThreadTitle: String(uiaActive.desktopUi.currentTitle || uiaActive.thread.name || ''),
        source: 'windows-uia-current-task',
        activeThreadSource: 'windows-uia-current-task',
        stateActiveThreadId: nextState.activeThreadId || '',
        stateActiveThreadSource: nextState.activeThreadSource || '',
        stateActiveThreadTitle: nextState.activeThreadTitle || '',
        syncRevision: Number(nextState.syncRevision) || 0,
        desktopUi: {
          available: uiaActive.desktopUi.available === true,
          currentTitle: String(uiaActive.desktopUi.currentTitle || ''),
          composerText: desktopComposerText,
          composerAttachments: Array.isArray(uiaActive.desktopUi.composerAttachments)
            ? uiaActive.desktopUi.composerAttachments.slice(0, 20)
            : [],
          visibleAssistantTexts: Array.isArray(uiaActive.desktopUi.visibleAssistantTexts)
            ? uiaActive.desktopUi.visibleAssistantTexts.slice(-24)
            : [],
          updatedAt: String(uiaActive.desktopUi.updatedAt || ''),
        },
      });
    }
    const status = await cdpReadShared(`gui-status:${threadId}`, 1200, () => cdpReadCodexGuiStatus(threadId));
    if (!debug && status) {
      delete status.scrollers;
      delete status.visibleRows;
      delete status.editors;
    }
    return json(res, 200, status);
  } catch (error) {
    // 新版 ChatGPT 默认不再暴露 CDP 端口。这个接口只用于读取“当前窗口”
    // 的辅助信息，不能因为它失败就让网页把整条任务标成失败；任务记录同步
    // 仍然可以正常工作。
    const explained = explainTargetError(error, 'codex');
    return json(res, 200, {
      ok: true,
      available: false,
      controlAvailable: false,
      degraded: true,
      code: explained.code || 'CODEX_CDP_UNAVAILABLE',
      message: '桌面窗口控制通道暂不可用，已切换到任务记录同步。',
    });
  }
}

async function handleSelectThread(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const isRemoteThread = payload.isRemoteThread === true || Boolean(safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || '') || normalizeRemoteThreadHostId(payload.remoteHostId || ''));
  if (!isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }
  rememberRemoteThreadMetaFromPayload(payload, threadId);

  try {
    await activateCodexThread(threadId, { allowTitleFallback: isRemoteThread });
    if (IS_WINDOWS && (lastChatGptUiaActivation.threadId !== threadId
      || Date.now() - Number(lastChatGptUiaActivation.at || 0) > 30000)) {
      const error = new Error(`Desktop session ${threadId} was not confirmed`);
      error.code = 'CHATGPT_UIA_SESSION_NOT_CONFIRMED';
      throw error;
    }
    const canonicalState = updateCodexMiniActiveThread(threadId, 'web-select', {
      title: typeof payload.title === 'string' ? payload.title : (typeof payload.threadTitle === 'string' ? payload.threadTitle : ''),
    });
    return json(res, 200, {
      ok: true,
      threadId,
      activeThreadId: canonicalState.activeThreadId || threadId,
      activeThreadSource: canonicalState.activeThreadSource || 'web-select',
      activeThreadTitle: canonicalState.activeThreadTitle || '',
      syncRevision: Number(canonicalState.syncRevision) || 0,
      message: '已切换到所选 Codex 线程。',
    });
  } catch (error) {
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, {
      ok: false,
      ...explained,
      remoteThread: isRemoteThread,
      message: isRemoteThread
        ? '没有在 Codex Desktop 侧栏中确认选中这个 SSH 线程，已停止，避免发到错误窗口。'
        : (explained.message || '没有在 Codex Desktop 侧栏中确认选中这个线程。'),
    });
  }
}


const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...corsHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,x-mobile-typer-token,x-codex-mini-unlock',
    'access-control-allow-private-network': 'true',
  };
}

function options(res) {
  res.writeHead(204, corsHeaders());
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (MAX_BODY_BYTES > 0 && size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求内容太大，请减少附件或分批发送。'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function isAuthorized(req) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const fromHeader = req.headers['x-mobile-typer-token'];
  const fromQuery = url.searchParams.get('token');
  const fromCookie = parseCookies(req.headers.cookie || '').codexMiniToken;
  if (fromHeader === TOKEN || fromQuery === TOKEN || fromCookie === TOKEN) return true;
  return false;
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

// ===== 本机密码（二次验证）：在 token 之上再加一道门 =====
// 设计原则：密码经 scrypt + 16 字节随机盐做单向哈希后，只存哈希和盐，不存明文。
// 解锁凭证绑定当前密码哈希，改密码或关闭后旧凭证会立刻失效。
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

function readSecurityConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SECURITY_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        lock: parsed.lock && typeof parsed.lock === 'object' ? parsed.lock : null,
        login: parsed.login && typeof parsed.login === 'object' ? parsed.login : null,
      };
    }
  } catch {}
  return { lock: null, login: null };
}

function writeSecurityConfig(config) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${SECURITY_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, SECURITY_FILE);
  try { fs.chmodSync(SECURITY_FILE, 0o600); } catch {}
}

function securityLockEnabled() {
  const lock = readSecurityConfig().lock;
  return Boolean(lock && lock.enabled && lock.hash && lock.salt);
}

function hashLockPassword(password, saltBuf, params = SCRYPT_PARAMS) {
  return crypto.scryptSync(String(password), saltBuf, params.keylen, { N: params.N, r: params.r, p: params.p });
}

function hashSecurityPassword(password, saltBuf, params = SCRYPT_PARAMS) {
  return crypto.scryptSync(String(password), saltBuf, params.keylen, { N: params.N, r: params.r, p: params.p });
}

function setLockPassword(password) {
  const current = readSecurityConfig();
  const salt = crypto.randomBytes(16);
  const hash = hashLockPassword(password, salt);
  const prev = current.lock;
  const cookieSecret = (prev && typeof prev.cookieSecret === 'string' && prev.cookieSecret)
    ? prev.cookieSecret
    : crypto.randomBytes(32).toString('hex');
  const lock = {
    enabled: true,
    algo: 'scrypt',
    n: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keylen: SCRYPT_PARAMS.keylen,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
    cookieSecret,
    updatedAt: new Date().toISOString(),
  };
  writeSecurityConfig({ ...current, lock });
  return lock;
}

function disableLockPassword() {
  const current = readSecurityConfig();
  writeSecurityConfig({ ...current, lock: null });
}

function verifyLockPassword(password) {
  const lock = readSecurityConfig().lock;
  if (!lock || !lock.hash || !lock.salt) return false;
  let candidate;
  try {
    candidate = crypto.scryptSync(String(password), Buffer.from(lock.salt, 'hex'), lock.keylen || 32, {
      N: lock.n || 16384,
      r: lock.r || 8,
      p: lock.p || 1,
    });
  } catch {
    return false;
  }
  const stored = Buffer.from(lock.hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

function expectedUnlockProof() {
  const lock = readSecurityConfig().lock;
  if (!lock || !lock.enabled || !lock.hash || !lock.cookieSecret) return '';
  return crypto.createHmac('sha256', lock.cookieSecret).update(`unlock:${lock.hash}`).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(sa), Buffer.from(sb));
  } catch {
    return false;
  }
}

function isLoopbackRequest(req) {
  const address = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '').trim().toLowerCase();
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function isLocalControlPanelEndpoint(req) {
  const method = String(req.method || 'GET').toUpperCase();
  const u = String(req.url || '');
  if (!isLoopbackRequest(req)) return false;
  if (method === 'GET' && u.startsWith('/codex-mini/license')) return true;
  if (method === 'POST' && u.startsWith('/codex-mini/trial')) return true;
  if (method === 'POST' && u.startsWith('/codex-mini/activate')) return true;
  if (method === 'POST' && u.startsWith('/codex/cdp-launch')) return true;
  if ((method === 'GET' || method === 'POST') && u.startsWith('/codex/controlled-codex')) return true;
  if ((method === 'GET' || method === 'POST') && u.startsWith('/codex/keep-awake')) return true;
  return false;
}

function isUnlocked(req) {
  const expected = expectedUnlockProof();
  if (!expected) return true;
  const fromHeader = req.headers['x-codex-mini-unlock'];
  return timingSafeEqualHex(fromHeader, expected);
}

function lockGateBlocks(req) {
  if (req.method === 'OPTIONS') return false;
  if (!securityLockEnabled()) return false;
  if (isUnlocked(req)) return false;
  if (isLocalControlPanelEndpoint(req) && isAuthorized(req)) return false;
  const u = req.url || '';
  if (u.startsWith('/codex/security')) return false;
  if (u.startsWith('/codex/health')) return false;
  if (u.startsWith('/codex/config')) return false;
  if (req.method === 'GET' && u.startsWith('/codex/appearance-settings')) return false;
  if (req.method === 'GET' || req.method === 'HEAD') {
    const isApi = u.startsWith('/codex') || u.startsWith('/send');
    if (!isApi) return false;
  }
  return true;
}

async function handleSecurity(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const u = req.url || '';
  if (req.method === 'GET') {
    const enabled = securityLockEnabled();
    const unlocked = isUnlocked(req);
    const payload = { ok: true, enabled, unlocked };
    if (enabled && unlocked) payload.proof = expectedUnlockProof();
    return json(res, 200, payload);
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const password = typeof payload.password === 'string' ? payload.password : '';
  const currentPassword = typeof payload.currentPassword === 'string' ? payload.currentPassword : '';

  if (u.startsWith('/codex/security/unlock')) {
    if (!securityLockEnabled()) return json(res, 200, { ok: true, enabled: false, unlocked: true });
    if (!verifyLockPassword(password)) {
      await delay(400);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '密码不正确' });
    }
    const proof = expectedUnlockProof();
    return json(res, 200, { ok: true, enabled: true, unlocked: true, proof });
  }

  if (u.startsWith('/codex/security/set')) {
    const trimmed = password.trim();
    if (trimmed.length < 4) return json(res, 400, { ok: false, code: 'WEAK_PASSWORD', message: '密码至少要 4 位' });
    if (securityLockEnabled() && !verifyLockPassword(currentPassword)) {
      await delay(400);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '当前密码不正确' });
    }
    setLockPassword(trimmed);
    const proof = expectedUnlockProof();
    return json(res, 200, { ok: true, enabled: true, unlocked: true, message: '本机密码已开启', proof });
  }

  if (u.startsWith('/codex/security/disable')) {
    if (securityLockEnabled() && !verifyLockPassword(currentPassword)) {
      await delay(400);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '当前密码不正确' });
    }
    disableLockPassword();
    return json(res, 200, { ok: true, enabled: false, unlocked: true, message: '本机密码已关闭' });
  }

  return json(res, 404, { ok: false, code: 'NOT_FOUND', message: '未知的安全接口' });
}

function loginEnabled() {
  const login = readSecurityConfig().login;
  return Boolean(login && login.enabled && login.hash && login.salt && login.sessionSecret);
}

function currentLoginConfig() {
  const login = readSecurityConfig().login;
  if (!login || !login.enabled) return null;
  return login;
}

function loginUsername(login = currentLoginConfig()) {
  return String(login?.username || 'codex').trim() || 'codex';
}

function setLoginCredentials(username, password) {
  const current = readSecurityConfig();
  const salt = crypto.randomBytes(16);
  const hash = hashSecurityPassword(password, salt);
  const prev = current.login;
  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const login = {
    enabled: true,
    username: String(username || 'codex').trim() || 'codex',
    algo: 'scrypt',
    n: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keylen: SCRYPT_PARAMS.keylen,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
    sessionSecret,
    createdAt: prev?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  writeSecurityConfig({ ...current, login });
  return login;
}

function disableLoginCredentials() {
  const current = readSecurityConfig();
  writeSecurityConfig({ ...current, login: null });
}

function revokeLoginSessions() {
  const current = readSecurityConfig();
  const login = current.login;
  if (!login || !login.enabled) return null;
  const next = { ...login, sessionSecret: crypto.randomBytes(32).toString('hex'), updatedAt: new Date().toISOString() };
  writeSecurityConfig({ ...current, login: next });
  return next;
}

function verifyLoginPassword(username, password) {
  const login = currentLoginConfig();
  if (!login || !login.hash || !login.salt) return false;
  if (String(username || '').trim() !== loginUsername(login)) return false;
  let candidate;
  try {
    candidate = crypto.scryptSync(String(password || ''), Buffer.from(login.salt, 'hex'), login.keylen || 32, {
      N: login.n || 16384,
      r: login.r || 8,
      p: login.p || 1,
    });
  } catch {
    return false;
  }
  const stored = Buffer.from(login.hash, 'hex');
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

function expectedLoginProof(login = currentLoginConfig()) {
  if (!login || !login.enabled || !login.hash || !login.sessionSecret) return '';
  return crypto.createHmac('sha256', login.sessionSecret).update(`login:${login.username}:${login.hash}`).digest('hex');
}

function isLoginUnlocked(req) {
  const expected = expectedLoginProof();
  if (!expected) return true;
  const fromHeader = req.headers['x-codex-mini-login'];
  return timingSafeEqualHex(fromHeader, expected);
}

function loginGateBlocks(req) {
  if (req.method === 'OPTIONS') return false;
  if (!loginEnabled()) return false;
  if (isLoginUnlocked(req)) return false;
  const u = req.url || '';
  if (u.startsWith('/codex/login')) return false;
  if (u.startsWith('/codex/security')) return false;
  if (u.startsWith('/codex/health')) return false;
  if (u.startsWith('/codex/config')) return false;
  if (req.method === 'GET' && u.startsWith('/codex/appearance-settings')) return false;
  if (req.method === 'GET' || req.method === 'HEAD') {
    const isApi = u.startsWith('/codex') || u.startsWith('/send');
    if (!isApi) return false;
  }
  return true;
}

async function handleLogin(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const u = req.url || '';
  if (req.method === 'GET') {
    const login = currentLoginConfig();
    const enabled = Boolean(login);
    const unlocked = !enabled || isLoginUnlocked(req);
    return json(res, 200, {
      ok: true,
      enabled,
      unlocked,
      username: enabled ? loginUsername(login) : 'codex',
      rememberSupported: true,
    });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  if (u.startsWith('/codex/login/auth')) {
    const username = typeof payload.username === 'string' ? payload.username : '';
    const password = typeof payload.password === 'string' ? payload.password : '';
    if (!loginEnabled()) return json(res, 200, { ok: true, enabled: false, unlocked: true });
    if (!verifyLoginPassword(username, password)) {
      await delay(500);
      return json(res, 401, { ok: false, code: 'BAD_LOGIN', message: '账号或密钥不正确' });
    }
    return json(res, 200, {
      ok: true,
      enabled: true,
      unlocked: true,
      username: loginUsername(),
      proof: expectedLoginProof(),
      message: '登录成功',
    });
  }

  if (u.startsWith('/codex/login/set')) {
    const username = String(payload.username || '').trim() || 'codex';
    const password = String(payload.password || '').trim();
    const currentPassword = String(payload.currentPassword || '');
    if (username.length < 2 || username.length > 32) return json(res, 400, { ok: false, code: 'BAD_USERNAME', message: '账号名长度应为 2-32 位' });
    if (password.length < 4) return json(res, 400, { ok: false, code: 'WEAK_PASSWORD', message: '密钥至少要 4 位' });
    if (loginEnabled() && !verifyLoginPassword(loginUsername(), currentPassword)) {
      await delay(500);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '当前密钥不正确' });
    }
    const login = setLoginCredentials(username, password);
    return json(res, 200, {
      ok: true,
      enabled: true,
      unlocked: true,
      username: loginUsername(login),
      proof: expectedLoginProof(login),
      message: '登录保护已开启',
    });
  }

  if (u.startsWith('/codex/login/disable')) {
    const currentPassword = String(payload.currentPassword || '');
    if (loginEnabled() && !verifyLoginPassword(loginUsername(), currentPassword)) {
      await delay(500);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '当前密钥不正确' });
    }
    disableLoginCredentials();
    return json(res, 200, { ok: true, enabled: false, unlocked: true, username: 'codex', message: '登录保护已关闭' });
  }

  if (u.startsWith('/codex/login/revoke')) {
    const currentPassword = String(payload.currentPassword || '');
    if (loginEnabled() && !verifyLoginPassword(loginUsername(), currentPassword)) {
      await delay(500);
      return json(res, 401, { ok: false, code: 'BAD_PASSWORD', message: '当前密钥不正确' });
    }
    const login = revokeLoginSessions();
    return json(res, 200, { ok: true, enabled: Boolean(login), unlocked: false, username: loginUsername(login), message: '已清除所有记住登录' });
  }

  if (u.startsWith('/codex/login/logout')) {
    return json(res, 200, { ok: true, enabled: loginEnabled(), unlocked: false, username: loginUsername(), message: '已退出登录' });
  }

  return json(res, 404, { ok: false, code: 'NOT_FOUND', message: '未知的登录接口' });
}

function cleanupRecentSendRequests() {
  const cutoff = Date.now() - RECENT_SEND_TTL_MS;
  for (const [id, entry] of recentSendRequests) {
    if (!entry || entry.createdAt < cutoff) recentSendRequests.delete(id);
  }
  const fingerprintCutoff = Date.now() - RECENT_SEND_FINGERPRINT_TTL_MS;
  for (const [fingerprint, entry] of recentSendFingerprints) {
    if (!entry || entry.createdAt < fingerprintCutoff) recentSendFingerprints.delete(fingerprint);
  }
}

function cleanupUploadCache(now = Date.now()) {
  if (!Number.isFinite(UPLOAD_CACHE_RETENTION_MS) || UPLOAD_CACHE_RETENTION_MS <= 0) return;
  let entries;
  try { entries = fs.readdirSync(UPLOAD_DIR, { withFileTypes: true }); } catch { return; }
  const cutoff = now - UPLOAD_CACHE_RETENTION_MS;
  for (const entry of entries) {
    const filePath = path.join(UPLOAD_DIR, entry.name);
    let stat;
    try { stat = fs.statSync(filePath); } catch { continue; }
    const lastTouched = stat.mtimeMs || 0;
    if (!lastTouched || lastTouched >= cutoff) continue;
    try { fs.rmSync(filePath, { recursive: true, force: true }); } catch {}
  }
}

function startUploadCacheCleanup() {
  cleanupUploadCache();
  if (!Number.isFinite(UPLOAD_CACHE_CLEANUP_INTERVAL_MS) || UPLOAD_CACHE_CLEANUP_INTERVAL_MS <= 0) return;
  setInterval(cleanupUploadCache, UPLOAD_CACHE_CLEANUP_INTERVAL_MS).unref?.();
}

function normalizeClientRequestId(value) {
  const id = String(value || '').trim();
  return /^[a-zA-Z0-9._:-]{8,120}$/.test(id) ? id : '';
}

function sendRequestFingerprint({ text = '', target = '', threadId = '', remoteAlias = '', remoteHostId = '', expectedCwd = '', attachments = [] } = {}) {
  const normalizedText = String(text || '').replace(/\s+/g, ' ').trim();
  const attachmentKey = (Array.isArray(attachments) ? attachments : [])
    .map(item => `${item?.name || ''}:${item?.size || ''}:${item?.mime || item?.type || ''}`)
    .join('|');
  return [target, threadId, remoteAlias, remoteHostId, expectedCwd, normalizedText, attachmentKey].join('\u001f');
}

function explainTargetError(error, target) {
  const raw = String(error && (error.message || error.stderr) || '');
  if (target === 'codex') {
    if (error && error.code === CONTROLLED_CODEX_ABNORMAL_CODE) {
      return {
        code: CONTROLLED_CODEX_ABNORMAL_CODE,
        message: CONTROLLED_CODEX_ABNORMAL_MESSAGE,
        detail: raw,
      };
    }
    return {
      code: 'CODEX_CDP_FAILED',
      message: '已经收到请求，但没能通过 CDP DOM 控制 Codex。请确认受控 Codex 或 Codex 加加(Codex++) 已开启，且 CDP 调试端口可连接。',
      detail: raw,
    };
  }
  return {
    code: 'UNSUPPORTED_TARGET',
    message: '当前版本已移除旧 macOS 自动化，只支持通过 CDP DOM 控制 Codex。',
    detail: raw,
  };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function runCommandOutput(command, args = [], timeoutMs = 1200) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error });
    });
  });
}

// 新版 ChatGPT/Codex 不一定启动 CDP 调试端口。此时仍然使用同一个 CODEX_HOME
// 通过官方 CLI 写入同一批 session jsonl，让桌面、网页和手机端继续看到同一条任务。
function resolveCodexCliCommand() {
  const explicit = String(process.env.CODEX_MINI_CODEX_COMMAND || '').trim();
  if (explicit) return { command: explicit, argsPrefix: [] };
  if (IS_WINDOWS) {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const ps1 = path.join(appData, 'npm', 'codex.ps1');
    if (fs.existsSync(ps1)) return { command: 'powershell.exe', argsPrefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1] };
    const cmd = path.join(appData, 'npm', 'codex.cmd');
    if (fs.existsSync(cmd)) return { command: cmd, argsPrefix: [] };
  }
  return { command: IS_WINDOWS ? 'codex.cmd' : 'codex', argsPrefix: [] };
}

function codexHomeForSessionFile(sessionFile = '') {
  const raw = String(sessionFile || '').trim();
  if (!raw) return '';
  let resolved = '';
  try { resolved = path.resolve(raw); } catch {}
  if (!resolved) return '';
  for (const home of CODEX_HOME_DIRS) {
    let root = '';
    try { root = path.resolve(home); } catch {}
    if (!root) continue;
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (resolved.toLowerCase().startsWith(prefix.toLowerCase())) return home;
  }
  return '';
}

function codexFallbackHome({ sessionFile = '' } = {}) {
  const bySession = codexHomeForSessionFile(sessionFile);
  if (bySession) return bySession;
  // Account switching changes the active profile's auth.json without changing
  // the ChatGPT process command line. Pick the most recently used profile for
  // new sessions instead of always writing to the first (often stale) home.
  let newest = null;
  for (const home of CODEX_HOME_DIRS) {
    try {
      const auth = path.join(home, 'auth.json');
      const stat = fs.statSync(auth);
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { home, mtimeMs: stat.mtimeMs };
    } catch {}
  }
  return newest?.home || CODEX_HOME_DIRS[0] || String(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function codexFallbackCwd(expectedCwd = '') {
  const requested = validLocalDirectory(expectedCwd);
  if (requested) return requested;
  const scratch = path.join(os.homedir(), 'Documents', 'Codex', new Date().toISOString().slice(0, 10), 'mobile-task');
  try { fs.mkdirSync(scratch, { recursive: true }); } catch {}
  return scratch;
}

const CODEX_CLI_FALLBACK_LOG = path.join(__dirname, 'codex-cli-fallback.log');
function appendCodexCliFallbackLog(event = {}) {
  try {
    fs.appendFileSync(CODEX_CLI_FALLBACK_LOG, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...event,
    })}\n`, 'utf8');
  } catch {}
}

function spawnCodexCli(args = [], cwd = '', sessionFile = '') {
  const target = resolveCodexCliCommand();
  const env = { ...process.env, CODEX_HOME: codexFallbackHome({ sessionFile }) };
  const child = spawn(target.command, [...target.argsPrefix, ...args], {
    cwd: cwd || process.cwd(),
    env,
    windowsHide: true,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const capture = (chunk, kind) => {
      const value = String(chunk || '');
      if (kind === 'stderr') stderr = `${stderr}${value}`.slice(-6000);
      else stdout = `${stdout}${value}`.slice(-6000);
    };
    child.stdout?.on('data', chunk => capture(chunk, 'stdout'));
    child.stderr?.on('data', chunk => capture(chunk, 'stderr'));
    const fail = (error, code = 'CODEX_CLI_FALLBACK_FAILED') => {
      if (settled) return;
      settled = true;
      const detail = String(stderr || stdout || error?.message || error || 'Codex CLI 未能启动。').trim();
      const wrapped = new Error(detail);
      wrapped.code = code;
      wrapped.detail = detail;
      appendCodexCliFallbackLog({ event: 'failed', code, pid: child.pid || 0, detail: detail.slice(0, 1200) });
      reject(wrapped);
    };
    child.once('error', error => fail(error));
    child.once('spawn', () => {
      appendCodexCliFallbackLog({ event: 'spawn', pid: child.pid || 0 });
      // spawn 事件只代表进程被创建，不能当作“消息已发送”。给 CLI 一个短暂
      // 的启动窗口；若它立即退出，向前端明确返回失败，避免网页无限转圈。
      setTimeout(() => {
        if (settled) return;
        settled = true;
        appendCodexCliFallbackLog({ event: 'started', pid: child.pid || 0 });
        try { child.unref(); } catch {}
        resolve({ ok: true, pid: child.pid });
      }, 1600);
    });
    child.once('exit', (code, signal) => {
      if (settled) {
        appendCodexCliFallbackLog({ event: 'exit-after-start', pid: child.pid || 0, code, signal: signal || '' });
        return;
      }
      if (code === 0) {
        settled = true;
        appendCodexCliFallbackLog({ event: 'exit-ok', pid: child.pid || 0 });
        resolve({ ok: true, pid: child.pid, completed: true });
      } else {
        fail(new Error(`Codex CLI 已退出（${code ?? signal ?? 'unknown'}）。`));
      }
    });
  });
}

function isCodexCdpUnavailableError(error) {
  const text = `${error?.code || ''} ${error?.message || ''} ${error?.detail || ''}`;
  return error?.code === 'CODEX_CDP_FAILED'
    || /CONTROLLED_CODEX_ABNORMAL|CDP|DOM|调试端口|受控 Codex|受控.*Codex/i.test(text);
}

const codexCliFallbackRuns = new Map();
async function waitForSessionTextAfterOffset(sessionFile = '', beforeSize = 0, text = '', timeoutMs = 5200) {
  if (!sessionFile || !String(text || '').trim()) return false;
  const needle = String(text).trim().slice(0, 160);
  const deadline = Date.now() + Math.max(250, Number(timeoutMs) || 0);
  while (Date.now() < deadline) {
    try {
      const stat = fs.statSync(sessionFile);
      if (stat.size > beforeSize) {
        const fd = fs.openSync(sessionFile, 'r');
        const length = stat.size - beforeSize;
        const buffer = Buffer.alloc(Math.min(length, 4 * 1024 * 1024));
        fs.readSync(fd, buffer, 0, buffer.length, beforeSize);
        fs.closeSync(fd);
        if (buffer.toString('utf8').includes(needle)) return true;
      }
    } catch {}
    await delay(250);
  }
  return false;
}

async function runCodexCliFallback({ threadId = '', text = '', cwd = '', attachments = [], expectNewThread = false, sessionFile = '' } = {}) {
  const key = expectNewThread ? `new:${cwd || 'conversation'}` : `thread:${threadId}`;
  const prior = codexCliFallbackRuns.get(key);
  if (prior) return prior;
  const run = (async () => {
    const workdir = codexFallbackCwd(cwd);
    const imageArgs = [];
    for (const item of attachments || []) {
      if (item?.kind === 'image' && item.filePath) imageArgs.push('-i', item.filePath);
    }
    const prompt = String(text || '').trim() || '请处理附件。';
    const args = expectNewThread
      ? ['exec', '--json', '--skip-git-repo-check', '-C', workdir, ...imageArgs, prompt]
      : ['exec', 'resume', '--json', '--skip-git-repo-check', ...imageArgs, threadId, prompt];
    let beforeSize = 0;
    if (sessionFile) {
      try { beforeSize = fs.statSync(sessionFile).size; } catch {}
    }
    const started = await spawnCodexCli(args, workdir, sessionFile);
    // 现有任务必须先确认用户消息已经追加到同一个 JSONL 会话，再向网页
    // 返回成功。否则 CLI 进程虽被创建，实际会因账号/会话异常立即结束，
    // 前端就会出现“已发送但一直等待”的假状态。
    if (!expectNewThread && sessionFile) {
      const confirmed = await waitForSessionTextAfterOffset(sessionFile, beforeSize, prompt, 45000);
      if (!confirmed) {
        const error = new Error('Codex CLI 已启动，但没有确认消息写入当前桌面任务。');
        error.code = 'CODEX_CLI_MESSAGE_NOT_CONFIRMED';
        error.detail = error.message;
        appendCodexCliFallbackLog({ event: 'message-not-confirmed', pid: started.pid || 0 });
        throw error;
      }
    }
    return { ...started, messageConfirmed: !expectNewThread && !!sessionFile };
  })();
  codexCliFallbackRuns.set(key, run);
  try { return await run; } finally {
    setTimeout(() => { if (codexCliFallbackRuns.get(key) === run) codexCliFallbackRuns.delete(key); }, 3000);
  }
}

function runCommandBuffer(command, args = [], timeoutMs = 1200, maxBuffer = 8 * 1024 * 1024) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer, encoding: 'buffer' }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: stdout || Buffer.alloc(0), stderr: stderr ? String(stderr) : '', error });
    });
  });
}

function sshCommandPath() {
  const explicit = String(process.env.CODEX_MINI_SSH_COMMAND || '').trim();
  if (explicit) return explicit;
  if (IS_WINDOWS) {
    const systemSsh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(systemSsh)) return systemSsh;
  }
  if (IS_MAC && fs.existsSync('/usr/bin/ssh')) return '/usr/bin/ssh';
  return 'ssh';
}

async function normalCodexProcessIsRunning() {
  if (IS_WINDOWS) {
    const result = await runCommandOutput('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      [
        '$ErrorActionPreference = "SilentlyContinue"',
        "$items = Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('Codex.exe','ChatGPT.exe') -and ([string]$_.ExecutablePath -replace '/', '\\') -match '\\\\app\\\\(?:Codex|ChatGPT)\\.exe$' } | Select-Object -ExpandProperty CommandLine",
        'if ($items) { $items | ForEach-Object { $_ } }',
      ].join('; '),
    ], 2200);
    const output = `${result.stdout}\n${result.stderr}`;
    return output.split('\n').some(line => {
      const command = line.trim();
      if (!command) return false;
      if (/codex mini/i.test(command)) return false;
      if (/\s--type=/.test(command)) return false;
      return /(?:codex|chatgpt)(?:\.exe)?/i.test(command);
    });
  }
  if (!IS_MAC) return false;
  const result = await runCommandOutput('/bin/ps', ['-axo', 'command='], 1400);
  const output = `${result.stdout}\n${result.stderr}`;
  return output.split('\n').some(line => {
    const command = line.trim();
    if (!command.includes(NORMAL_CODEX_EXECUTABLE_PATH)) return false;
    if (command.includes(CODEX_PLUS_APP_PATH_FRAGMENT)) return false;
    if (command.includes(CODEX_MINI_APP_PATH_FRAGMENT)) return false;
    return true;
  });
}

function codexCdpLauncherScriptPath() {
  return path.join(__dirname, 'scripts', IS_WINDOWS ? 'launch-main-codex-cdp.ps1' : 'launch-main-codex-cdp.sh');
}

async function isCodexCdpReady() {
  try {
    await getCodexCdpPage();
    return true;
  } catch {
    return false;
  }
}

async function getCodexCdpPageFast(timeoutMs = 220) {
  const configuredHost = cdpHostForUrl(CODEX_CDP_HOST);
  const hostCandidates = [configuredHost, '[::1]', '127.0.0.1', 'localhost']
    .map(cdpHostForUrl)
    .filter(host => host && host !== 'localhost')
    .filter((host, index, list) => list.indexOf(host) === index);
  const portCandidates = [...new Set([codexCdpActivePort, ...CODEX_CDP_PORT_CANDIDATES].filter(port => port > 0))];
  for (const port of portCandidates) {
    for (const host of hostCandidates) {
      try {
        const targets = await fetchJsonWithTimeout(`http://${host}:${port}/json/list`, timeoutMs);
        const page = targets.find(target => target.type === 'page' && target.url === 'app://-/index.html')
          || targets.find(target => target.type === 'page' && String(target.url || '').startsWith('app://-/index.html') && !/hotkey-window/i.test(String(target.url || '')))
          || targets.find(target => target.type === 'page' && !/hotkey-window/i.test(String(target.url || '')));
        if (page && page.webSocketDebuggerUrl) {
          codexCdpActivePort = port;
          return page;
        }
      } catch {}
    }
  }
  return null;
}

async function isCodexCdpReadyForLaunch() {
  return Boolean(await getCodexCdpPageFast().catch(() => null));
}

function spawnControlledCodexLaunch(args) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const outPath = path.join(STATE_DIR, 'cdp-launch-async.out.log');
  const errPath = path.join(STATE_DIR, 'cdp-launch-async.err.log');
  const outFd = fs.openSync(outPath, 'a');
  const errFd = fs.openSync(errPath, 'a');
  try {
    fs.writeSync(outFd, `\n[${new Date().toISOString()}] launch ${args.join(' ')}\n`);
    const child = spawn('powershell.exe', args, {
      cwd: __dirname,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
    child.unref();
    return child.pid || 0;
  } finally {
    try { fs.closeSync(outFd); } catch {}
    try { fs.closeSync(errFd); } catch {}
  }
}

async function focusControlledCodexWindow(options = {}) {
  if (!IS_WINDOWS) return { ok: false, message: '' };
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$shell = New-Object -ComObject WScript.Shell',
    "$proc = Get-Process -Name 'ChatGPT','Codex' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Sort-Object StartTime -Descending | Select-Object -First 1",
    'if ($proc -and $shell.AppActivate($proc.Id)) { Write-Output "Focused Codex window"; exit 0 }',
    'if ($shell.AppActivate("ChatGPT")) { Write-Output "Activated ChatGPT Codex window"; exit 0 }',
    'if ($shell.AppActivate("Codex")) { Write-Output "Activated Codex window"; exit 0 }',
    'Write-Output "Controlled Codex CDP is ready"',
  ].join('\n');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script];
  if (options.wait === false) {
    const child = spawn('powershell.exe', args, { windowsHide: true, detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true, message: '受控 Codex 窗口正在打开。' };
  }
  const result = await runCommandOutput('powershell.exe', args, 1600);
  const message = `${result.stdout}\n${result.stderr}`.trim();
  return { ok: result.ok, message };
}

async function launchControlledCodex(options = {}) {
  if (await isCodexCdpReadyForLaunch()) {
    const waitForReady = options.waitForReady !== false;
    const focus = await focusControlledCodexWindow({ wait: waitForReady }).catch(error => ({ ok: false, message: String(error && error.message || error) }));
    return { ok: true, alreadyReady: true, waitForReady, message: focus.message || '受控 Codex 已打开。' };
  }

  // The bridge must not auto-launch or force-restart Codex Desktop. On Windows
  // Store builds this can surface native setup popups (for example
  // codex-windows-sandbox-setup.exe) and disrupt the user's active desktop app.
  // Keep Codex user-controlled: report the missing CDP endpoint and let the user
  // restart Codex manually if needed.
  const noAutoLaunchError = new Error('受控 Codex 未连接。桥接服务不会自动启动或重启 Codex，请手动打开带 CDP 的 Codex 桌面端后重试。');
  noAutoLaunchError.code = CONTROLLED_CODEX_ABNORMAL_CODE;
  throw noAutoLaunchError;

  if (!IS_WINDOWS) {
    const error = new Error('CDP launch endpoint is currently implemented for Windows only.');
    error.code = 'CDP_LAUNCH_UNSUPPORTED';
    throw error;
  }

  const scriptPath = codexCdpLauncherScriptPath();
  if (!fs.existsSync(scriptPath)) {
    const error = new Error(`CDP launch script was not found: ${scriptPath}`);
    error.code = 'CDP_LAUNCH_SCRIPT_MISSING';
    throw error;
  }

  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-CdpPort',
    String(CODEX_CDP_PORT),
    '-ReadyTimeoutSeconds',
    '35',
    '-OpenAfterPrepare',
  ];
  if (options.waitForReady === false) {
    args.push('-NoWaitForReady');
  }
  if (options.forceRestart) {
    args.push('-ForceRestart');
  }
  if (process.env.CODEX_DESKTOP_EXECUTABLE_PATH) {
    args.push('-CodexExe', process.env.CODEX_DESKTOP_EXECUTABLE_PATH);
  }

  if (options.waitForReady === false) {
    const pid = spawnControlledCodexLaunch(args);
    return {
      ok: true,
      alreadyReady: false,
      waitForReady: false,
      message: pid > 0 ? `受控 Codex 正在打开，加载完成后会自动连接。` : '受控 Codex 正在打开，加载完成后会自动连接。',
    };
  }

  const result = await runCommandOutput('powershell.exe', args, options.waitForReady === false ? 12000 : 44000);
  const detail = `${result.stdout}\n${result.stderr}`.trim();
  if (!result.ok) {
    const error = new Error(detail || 'Failed to launch Codex with CDP.');
    error.code = 'CDP_LAUNCH_FAILED';
    error.detail = detail;
    throw error;
  }

  return {
    ok: true,
    alreadyReady: false,
    waitForReady: options.waitForReady !== false,
    message: detail || 'Opened Codex with CDP.',
  };
}

async function handleCodexCdpLaunch(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: '请求格式不正确。' });
  }

  try {
    const result = await launchControlledCodex({
      forceRestart: payload.forceRestart === true,
      waitForReady: payload.waitForReady !== false,
    });
    return json(res, 200, {
      ok: true,
      cdpPort: codexCdpActivePort || CODEX_CDP_PORT,
      ...result,
    });
  } catch (error) {
    return json(res, 500, {
      ok: false,
      code: error.code || 'CDP_LAUNCH_FAILED',
      message: error.message || '启动受控 Codex 失败。',
      detail: error.detail || String(error && error.message || error),
      cdpPort: codexCdpActivePort || CODEX_CDP_PORT,
    });
  }
}

async function handleControlledCodex(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  if (!BETA_MODE || !IS_WINDOWS) {
    return json(res, 404, { ok: false, code: 'NOT_AVAILABLE', ready: false, message: '受控 Codex 仅支持 Windows 版。' });
  }
  const entitlement = currentCodexMiniEntitlement();
  if (!entitlement.active) {
    return json(res, 403, { ok: false, code: 'PRO_REQUIRED', ready: false, message: '仅 Pro 用户可远程启用受控 Codex。' });
  }

  if (req.method === 'GET') {
    const ready = await isCodexCdpReadyForLaunch().catch(() => false);
    return json(res, 200, {
      ok: true,
      ready,
      message: ready ? '受控 Codex 已启用' : '受控 Codex 未启用',
    });
  }

  try {
    const result = await launchControlledCodex({ waitForReady: false });
    const ready = await isCodexCdpReadyForLaunch().catch(() => false);
    return json(res, 200, {
      ok: true,
      ready: ready || result.alreadyReady === true,
      ...result,
      message: result.message || (ready ? '受控 Codex 已启用' : '受控 Codex 正在打开，加载完成后会自动连接。'),
    });
  } catch (error) {
    return json(res, 500, {
      ok: false,
      ready: false,
      code: error.code || 'CONTROLLED_CODEX_LAUNCH_FAILED',
      message: error.message || '受控 Codex 启动失败。',
      detail: error.detail || String(error && error.message || error),
    });
  }
}

function controlledCodexAbnormalError(cause) {
  const reason = String(cause && cause.message || cause || '').trim();
  const error = new Error(reason ? `${CONTROLLED_CODEX_ABNORMAL_MESSAGE}。${reason}` : CONTROLLED_CODEX_ABNORMAL_MESSAGE);
  error.code = CONTROLLED_CODEX_ABNORMAL_CODE;
  return error;
}

function hasFreshCodexThreadActivation(threadId) {
  return Boolean(
    isCodexThreadId(threadId) &&
    lastCodexThreadActivation.threadId === threadId &&
    Date.now() - lastCodexThreadActivation.at <= CODEX_THREAD_SYNC_FRESH_MS
  );
}

async function fetchJsonWithTimeout(url, timeoutMs = CODEX_CDP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function cdpHostForUrl(host = CODEX_CDP_HOST) {
  const raw = String(host || '').trim() || 'localhost';
  if (raw.startsWith('[') && raw.endsWith(']')) return raw;
  return raw.includes(':') ? `[${raw}]` : raw;
}

// Windows 专属：动态发现正在运行的旧 Codex.exe 或新版 ChatGPT.exe 真实使用的 --remote-debugging-port。
// 用于兜底——万一 Codex 加加(Codex++)在设置里把 debug_port 从默认 9229 改成了别的端口，
// 静态候选 [39252,9229] 全部探测失败时，仍能读出真实端口并连上。带 4 秒短缓存，避免频繁起 PowerShell。
let windowsCodexDebugPortsCache = { at: 0, ports: [] };
async function discoverWindowsCodexDebugPorts() {
  if (!IS_WINDOWS) return [];
  const now = Date.now();
  if (now - windowsCodexDebugPortsCache.at < 4000) return windowsCodexDebugPortsCache.ports;
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    "if (-not (Get-Process -Name 'Codex','ChatGPT' -ErrorAction SilentlyContinue)) { exit 0 }",
    "$ports = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('Codex.exe','ChatGPT.exe') } | ForEach-Object {",
    '  $cmd = [string]$_.CommandLine',
    "  if ($cmd -and ($cmd -match '--remote-debugging-port=(\\d+)')) { [int]$Matches[1] }",
    '})',
    '$ports | Sort-Object -Unique | ForEach-Object { Write-Output $_ }',
  ].join('\n');
  let ports = [];
  try {
    const result = await runCommandOutput('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], 3500);
    ports = String(result.stdout || '').split(/\r?\n/).map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
  } catch {}
  windowsCodexDebugPortsCache = { at: now, ports };
  return ports;
}

let windowsVisibleCodexDebugPortsCache = { at: 0, ports: [] };
async function discoverWindowsVisibleCodexDebugPorts() {
  if (!IS_WINDOWS) return [];
  const now = Date.now();
  if (now - windowsVisibleCodexDebugPortsCache.at < 2000) return windowsVisibleCodexDebugPortsCache.ports;
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in @("Codex.exe","ChatGPT.exe") })',
    'foreach ($proc in $procs) {',
    '  $cmd = [string]$proc.CommandLine',
    '  if (-not $cmd -or $cmd -notmatch "--remote-debugging-port=(\\d+)") { continue }',
    '  $port = [int]$Matches[1]',
    '  $gp = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue',
    '  $score = 0',
    '  if ($gp -and $gp.MainWindowHandle -ne 0) { $score += 10000 }',
    '  if ($cmd -notmatch "\\.runtime\\\\codex-cdp-profile") { $score += 1000 }',
    '  if ($cmd -notmatch "--user-data-dir=") { $score += 100 }',
    '  if ($cmd -match "AppData\\\\Roaming\\\\Codex") { $score += 50 }',
    '  Write-Output ("{0}|{1}|{2}" -f $score,$port,$proc.ProcessId)',
    '}',
  ].join('\n');
  let rows = [];
  try {
    const result = await runCommandOutput('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], 3500);
    rows = String(result.stdout || '').split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const [score, port, pid] = line.split('|').map(value => Number(value));
        return { score, port, pid };
      })
      .filter(row => Number.isInteger(row.port) && row.port > 0);
  } catch {}
  const ports = rows
    .sort((a, b) => (b.score - a.score) || (b.pid - a.pid))
    .map(row => row.port)
    .filter((port, index, list) => list.indexOf(port) === index);
  windowsVisibleCodexDebugPortsCache = { at: now, ports };
  return ports;
}

async function getCodexCdpPage() {
  const hostCandidates = [CODEX_CDP_HOST, '[::1]', '127.0.0.1', 'localhost']
    .map(cdpHostForUrl)
    .filter((host, index, list) => host && list.indexOf(host) === index);
  // 端口候选：Windows 上优先控制当前有主窗口的 Codex，而不是之前自动拉起的隔离 profile。
  const visiblePorts = await discoverWindowsVisibleCodexDebugPorts().catch(() => []);
  const portCandidates = [...new Set([...visiblePorts, codexCdpActivePort, ...CODEX_CDP_PORT_CANDIDATES].filter(port => port > 0))];
  const errors = [];
  const tryPorts = async (ports) => {
    for (const port of ports) {
      for (const host of hostCandidates) {
        try {
          const targets = await fetchJsonWithTimeout(`http://${host}:${port}/json/list`, Math.min(CODEX_CDP_TIMEOUT_MS, 1500));
          // 精确匹配主窗优先；Codex 加加会多开 hotkey-window，回退匹配时显式排除它。
          const page = targets.find(target => target.type === 'page' && target.url === 'app://-/index.html')
            || targets.find(target => target.type === 'page' && String(target.url || '').startsWith('app://-/index.html') && !/hotkey-window/i.test(String(target.url || '')))
            || targets.find(target => target.type === 'page' && !/hotkey-window/i.test(String(target.url || '')));
          if (page && page.webSocketDebuggerUrl) {
            codexCdpActivePort = port;
            return page;
          }
          errors.push(`${host}:${port}: no page target`);
        } catch (error) {
          errors.push(`${host}:${port}: ${error.message || error}`);
        }
      }
    }
    return null;
  };
  let page = await tryPorts(portCandidates);
  if (page) return page;
  // 静态候选全部失败：Windows 上动态发现正在运行的 Codex 真实调试端口（兼容 Codex++ 改过端口），再试一轮。
  let discovered = [];
  if (IS_WINDOWS) {
    discovered = (await discoverWindowsCodexDebugPorts().catch(() => []))
      .filter(port => port > 0 && !portCandidates.includes(port));
    if (discovered.length) {
      page = await tryPorts(discovered);
      if (page) return page;
    }
  }
  codexCdpActivePort = 0; // 全部失败，清掉缓存端口，下轮重新全量探测
  const allTriedPorts = [...new Set([...portCandidates, ...discovered])];
  const fallbackError = new Error(`Codex CDP 页面不可用，请先打开 Codex Mini 启动受控 Codex，或确认 Codex 加加(Codex++)已开启。尝试端口：${allTriedPorts.join(',') || CODEX_CDP_PORT}。详情：${errors.join('；')}`);
  if (await normalCodexProcessIsRunning().catch(() => false)) {
    throw controlledCodexAbnormalError(fallbackError);
  }
  throw fallbackError;
}

async function connectCodexCdp() {
  if (typeof WebSocket !== 'function') throw new Error('当前 Node 运行时不支持 WebSocket，无法连接 CDP。');
  // 页面目标能拿到说明 Codex 正在运行；WebSocket 握手 / Runtime.enable 的瞬时失败重试一次通常即可恢复
  let page = await getCodexCdpPage();
  try {
    return await openCodexCdpClient(page);
  } catch {
    await delay(150);
    page = await getCodexCdpPage();
    return openCodexCdpClient(page);
  }
}

async function openCodexCdpClient(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  const eventWaiters = new Map();
  ws.onmessage = event => {
    let message;
    try {
      message = JSON.parse(String(event.data || '{}'));
    } catch {
      return;
    }
    if (message.method && eventWaiters.has(message.method)) {
      const waiters = eventWaiters.get(message.method) || [];
      eventWaiters.delete(message.method);
      for (const waiter of waiters) waiter.resolve(message.params || {});
    }
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
    }
  };
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Codex CDP WebSocket 连接超时。')), CODEX_CDP_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = error => {
      clearTimeout(timer);
      reject(error);
    };
  }).catch(error => {
    try { ws.close(); } catch {}
    throw error;
  });
  const client = {
    page,
    call(method, params = {}, timeoutMs = CODEX_CDP_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} 超时。`));
        }, timeoutMs);
        pending.set(id, {
          resolve(value) {
            clearTimeout(timer);
            resolve(value);
          },
          reject(error) {
            clearTimeout(timer);
            reject(error);
          },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    waitForEvent(method, timeoutMs = CODEX_CDP_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const wrapped = { resolve: null };
        const timer = setTimeout(() => {
          const waiters = (eventWaiters.get(method) || []).filter(item => item !== wrapped);
          if (waiters.length) eventWaiters.set(method, waiters);
          else eventWaiters.delete(method);
          reject(new Error(`CDP ${method} 事件超时。`));
        }, timeoutMs);
        wrapped.resolve = value => { clearTimeout(timer); resolve(value); };
        const waiters = eventWaiters.get(method) || [];
        waiters.push(wrapped);
        eventWaiters.set(method, waiters);
      });
    },
    close() {
      try {
        ws.close();
      } catch {}
    },
  };
  try {
    await client.call('Runtime.enable');
  } catch (error) {
    client.close();
    throw error;
  }
  await client.call('Input.setIgnoreInputEvents', { ignore: false }).catch(() => {});
  return client;
}

async function withCodexCdp(fn) {
  const client = await connectCodexCdp();
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

async function cdpEvaluate(client, expression, timeoutMs = CODEX_CDP_TIMEOUT_MS) {
  const result = await client.call('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, timeoutMs);
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    const exception = details.exception || {};
    const description = exception.description || exception.value || details.text || 'Codex CDP DOM 执行失败。';
    throw new Error(String(description).slice(0, 1200));
  }
  return result.result && result.result.value;
}

function normalizeCodexDomThreadId(value = '') {
  const text = String(value || '').trim();
  const match = text.match(/[a-f0-9]{8}-[a-f0-9-]{27,}/i);
  if (match) return match[0];
  return text.replace(/^local:/, '').replace(/^cloud:/, '');
}

async function cdpReadActiveThreadFast(client) {
  const result = await cdpEvaluate(client, `(() => {
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const normalizeThreadId = value => String(value || '').trim().replace(/^local:/, '').replace(/^cloud:/, '');
    const activeRow = document.querySelector('[data-app-action-sidebar-thread-active="true"][data-app-action-sidebar-thread-id]')
      || document.querySelector('[aria-current="page"][data-app-action-sidebar-thread-id]')
      || document.querySelector('[aria-selected="true"][data-app-action-sidebar-thread-id]')
      || null;
    const rawActiveThreadId = activeRow ? (activeRow.getAttribute('data-app-action-sidebar-thread-id') || '') : '';
    const activeThreadId = normalizeThreadId(rawActiveThreadId);
    return {
      ok: Boolean(activeThreadId),
      activeThreadId,
      rawActiveThreadId,
      activeThreadText: activeRow ? normalize(activeRow.innerText || activeRow.textContent).slice(0, 180) : '',
    };
  })()`);
  return {
    ...result,
    activeThreadId: normalizeCodexDomThreadId(result?.activeThreadId || ''),
    rawActiveThreadId: result?.rawActiveThreadId || '',
  };
}

function codexMiniTitleStatusPayload() {
  const keep = keepAwakeStatus();
  return {
    appName: APP_NAME,
    apiBase: `http://127.0.0.1:${PORT}`,
    token: TOKEN,
    service: {
      online: true,
      label: 'Mini',
      fallbackLabel: 'Mini',
    },
    keepAwake: {
      available: Boolean(BETA_MODE && SUPPORTS_KEEP_AWAKE),
      enabled: Boolean(keep.enabled),
      label: keep.enabled ? '保持亮屏已开启' : '已关闭保持亮屏',
    },
    updatedAt: new Date().toISOString(),
  };
}

function scheduleCodexMiniTitleStatusRefresh(options = {}) {
  const now = Date.now();
  if (!options.force && now - cdpTitleStatusLastAt < 1800) return;
  if (cdpTitleStatusRefreshInFlight) return;
  cdpTitleStatusRefreshInFlight = true;
  cdpTitleStatusLastAt = now;
  withCodexCdp(async client => {
    await cdpInjectCodexMiniTitleStatus(client);
  }).catch(() => {}).finally(() => {
    cdpTitleStatusRefreshInFlight = false;
  });
}

async function cdpInjectCodexMiniTitleStatus(client) {
  const payload = codexMiniTitleStatusPayload();
  return cdpEvaluate(client, `(() => {
    const payload = ${JSON.stringify(payload)};
    const ROOT_ID = 'codex-mini-title-status-root';
    const UI_VERSION = 'title-status-v26-top-menu-after-help-175-44-20260610';
    let host = document.getElementById(ROOT_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = ROOT_ID;
      document.documentElement.appendChild(host);
    }
    host.style.cssText = [
      'position:fixed',
      'top:44px',
      'left:175px',
      'z-index:2147483647',
      'width:max-content',
      'height:26px',
      'pointer-events:auto',
      '-webkit-app-region:no-drag',
      'user-select:none'
    ].join(';');
    const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
    if (root.__codexMiniUiVersion !== UI_VERSION) {
      if (host.__codexMiniCompactTimer) clearInterval(host.__codexMiniCompactTimer);
      if (host.__codexMiniCompactRaf) cancelAnimationFrame(host.__codexMiniCompactRaf);
      host.__codexMiniMutationObserver?.disconnect?.();
      host.__codexMiniFastListenersInstalled = false;
      root.innerHTML = \`
        <style>
          :host { all: initial; }
          .wrap {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            height: 26px;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
            -webkit-font-smoothing: antialiased;
          }
          .service-pill {
            height: 26px;
            box-sizing: border-box;
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 0 8px;
            border-radius: 999px;
            color: rgba(235, 255, 241, .96);
            background: rgba(43, 185, 84, .22);
            border: 1px solid rgba(74, 222, 128, .40);
            box-shadow: 0 0 14px rgba(34, 197, 94, .12), inset 0 1px 0 rgba(255,255,255,.10);
            font-size: 11.5px;
            font-weight: 750;
            line-height: 1;
            letter-spacing: -.18px;
            white-space: nowrap;
            pointer-events: auto;
            cursor: pointer;
            appearance: none;
            -webkit-app-region: no-drag;
          }
          .service-pill:hover { background: rgba(43, 185, 84, .30); border-color: rgba(74, 222, 128, .55); }
          .service-pill:active { transform: scale(.97); }
          .dot, .compact-dot {
            width: 7px;
            height: 7px;
            flex: 0 0 auto;
            border-radius: 999px;
            background: #3ee56f;
            box-shadow: 0 0 9px rgba(62, 229, 111, .75);
          }
          .compact-dot { display: none; width: 8px; height: 8px; }
          :host(.is-light) .service-pill {
            color: rgba(14, 111, 54, .98);
            background: rgba(241, 253, 246, .94);
            border-color: rgba(34, 197, 94, .50);
            box-shadow: 0 1px 5px rgba(15, 23, 42, .12), inset 0 1px 0 rgba(255,255,255,.88);
          }
          :host(.is-light) .dot, :host(.is-light) .compact-dot {
            background: #22c55e;
            box-shadow: 0 0 0 1px rgba(34, 197, 94, .24), 0 0 8px rgba(34, 197, 94, .42);
          }
          .keep-btn {
            width: 26px;
            height: 26px;
            box-sizing: border-box;
            display: inline-grid;
            place-items: center;
            padding: 0;
            border-radius: 999px;
            border: 1px solid rgba(185, 196, 211, .28);
            background: rgba(185, 196, 211, .10);
            color: rgba(232, 238, 247, .70);
            appearance: none;
            cursor: pointer;
            -webkit-app-region: no-drag;
            pointer-events: auto;
          }
          .keep-btn:hover { background: rgba(185, 196, 211, .16); }
          :host(.is-light) .keep-btn {
            color: rgba(30, 41, 59, .74);
            background: rgba(255, 255, 255, .84);
            border-color: rgba(100, 116, 139, .34);
            box-shadow: 0 1px 5px rgba(15, 23, 42, .10), inset 0 1px 0 rgba(255,255,255,.88);
          }
          :host(.is-light) .keep-btn:hover { background: rgba(248, 250, 252, .96); }
          .keep-btn:active { transform: scale(.93); }
          .keep-btn.is-on {
            color: rgba(31, 25, 9, .82);
            background: rgba(255, 230, 138, .88);
            border-color: rgba(255, 230, 138, .48);
            box-shadow: 0 0 16px rgba(255, 214, 138, .22);
          }
          .keep-btn.is-busy { opacity: .62; cursor: wait; }
          .keep-btn[hidden] { display: none; }
          .keep-btn svg { width: 14px; height: 14px; display: block; fill: none; stroke: currentColor; stroke-width: 2.1; stroke-linecap: round; stroke-linejoin: round; }
          :host(.is-compact) { pointer-events: none; }
          :host(.is-compact) .wrap { display: none; }
        </style>
        <div class="wrap" part="wrap">
          <span class="compact-dot" title="Mini"></span>
          <button class="service-pill" type="button" data-service title="打开 Codex Mini" aria-label="打开 Codex Mini"><span class="dot"></span><span data-service-text>Mini</span></button>
        </div>
      \`;
      const serviceButton = root.querySelector('[data-service]');
      serviceButton?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        window.__codexMiniOpenAppRequest = {
          id: String(Date.now()) + '-' + Math.random().toString(36).slice(2),
          at: Date.now(),
        };
      }, { capture: true });
      const keepButton = root.querySelector('[data-keep]');
      keepButton?.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const state = window.__codexMiniTitleStatusPayload || payload;
        if (!state.keepAwake?.available || keepButton.classList.contains('is-busy')) return;
        const nextEnabled = !state.keepAwake.enabled;
        keepButton.classList.add('is-busy');
        const nextState = {
          ...state,
          keepAwake: {
            ...state.keepAwake,
            enabled: nextEnabled,
            label: nextEnabled ? '保持亮屏已开启' : '已关闭保持亮屏',
          },
          updatedAt: new Date().toISOString(),
        };
        window.__codexMiniTitleStatusUpdate?.(nextState);
        window.__codexMiniKeepAwakeRequest = {
          id: String(Date.now()) + '-' + Math.random().toString(36).slice(2),
          enabled: nextEnabled,
          at: Date.now(),
        };
        const done = () => keepButton.classList.remove('is-busy');
        setTimeout(done, 1100);
      }, { capture: true });
      root.__codexMiniUiVersion = UI_VERSION;
    }
    const visible = el => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const updateCapsuleTone = () => {
      const html = document.documentElement;
      const dark = html.classList.contains('electron-dark') || html.classList.contains('dark');
      const light = html.classList.contains('electron-light') || html.classList.contains('light') || (!dark && window.matchMedia?.('(prefers-color-scheme: light)')?.matches);
      host.classList.toggle('is-light', Boolean(light));
    };
    const restoreSidebarShift = () => {
      const shiftedNodes = [...document.querySelectorAll('[data-codex-mini-sidebar-shifted]')];
      const remembered = window.__codexMiniSidebarShiftRoot;
      if (remembered && remembered.isConnected && !shiftedNodes.includes(remembered)) shiftedNodes.push(remembered);
      for (const shifted of shiftedNodes) {
        shifted.style.transform = shifted.dataset.codexMiniOriginalTransform || '';
        shifted.style.transition = shifted.dataset.codexMiniOriginalTransition || '';
        shifted.removeAttribute('data-codex-mini-sidebar-shifted');
        delete shifted.dataset.codexMiniOriginalTransform;
        delete shifted.dataset.codexMiniOriginalTransition;
      }
      window.__codexMiniSidebarShiftRoot = null;
    };
    const fixedTitleStatusPosition = () => ({ left: 175, top: 44 });
    const updateCompact = () => {
      updateCapsuleTone();
      restoreSidebarShift();
      const visibleThreads = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
        .filter(el => {
          const rect = el.getBoundingClientRect();
          return visible(el) && rect.left < 280 && rect.width > 120 && rect.top > 40;
        });
      const navButtons = [...document.querySelectorAll('button')]
        .filter(el => {
          const rect = el.getBoundingClientRect();
          const text = String(el.innerText || el.getAttribute('aria-label') || el.title || '').trim();
          return visible(el) && rect.left < 100 && rect.width > 96 && rect.top > 36 && /快速对话|新对话|搜索|插件|自动化/.test(text);
        })
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const sidebarExpanded = navButtons.length >= 2 || visibleThreads.length > 0;
      host.classList.toggle('is-compact', !sidebarExpanded);
      if (!sidebarExpanded) {
        host.style.display = 'none';
        return;
      }
      host.classList.remove('is-compact');
      host.style.display = 'block';
      const position = fixedTitleStatusPosition();
      host.style.left = position.left + 'px';
      host.style.top = position.top + 'px';
      host.style.bottom = 'auto';
    };
    const scheduleCompactUpdate = () => {
      if (host.__codexMiniCompactRaf) cancelAnimationFrame(host.__codexMiniCompactRaf);
      host.__codexMiniCompactRaf = requestAnimationFrame(() => {
        host.__codexMiniCompactRaf = 0;
        updateCompact();
      });
    };
    if (host.__codexMiniCompactTimer) clearInterval(host.__codexMiniCompactTimer);
    host.__codexMiniCompactTimer = setInterval(updateCompact, 80);
    if (!host.__codexMiniFastListenersInstalled) {
      window.addEventListener('resize', scheduleCompactUpdate, { passive: true });
      document.addEventListener('click', () => {
        scheduleCompactUpdate();
        setTimeout(scheduleCompactUpdate, 40);
        setTimeout(scheduleCompactUpdate, 120);
        setTimeout(scheduleCompactUpdate, 260);
      }, true);
      const observer = new MutationObserver(() => scheduleCompactUpdate());
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'aria-expanded', 'aria-hidden', 'data-state'] });
      host.__codexMiniMutationObserver = observer;
      host.__codexMiniFastListenersInstalled = true;
    }
    window.__codexMiniTitleStatusUpdate = nextPayload => {
      window.__codexMiniTitleStatusPayload = nextPayload;
      const keepButton = root.querySelector('[data-keep]');
      const serviceText = root.querySelector('[data-service-text]');
      if (serviceText) serviceText.textContent = nextPayload.service?.online ? (nextPayload.service?.label || 'Mini') : (nextPayload.service?.fallbackLabel || 'Mini');
      if (keepButton) {
        const available = Boolean(nextPayload.keepAwake?.available);
        const enabled = Boolean(nextPayload.keepAwake?.enabled);
        keepButton.hidden = !available;
        keepButton.classList.toggle('is-on', enabled);
        const label = nextPayload.keepAwake?.label || (enabled ? '保持亮屏已开启' : '已关闭保持亮屏');
        keepButton.title = label;
        keepButton.setAttribute('aria-label', label);
      }
      updateCompact();
    };
    window.__codexMiniTitleStatusUpdate(payload);
    return { ok: true, injected: true, keepAwake: payload.keepAwake, version: UI_VERSION };
  })()`);
}

function openCodexMiniAppFromTitleStatus() {
  const appPath = '/Applications/Codex Mini.app';
  const args = fs.existsSync(appPath) ? [appPath] : ['-a', 'Codex Mini'];
  const child = spawn('/usr/bin/open', args, { stdio: 'ignore', detached: true });
  child.on('error', error => {
    console.error('[codex-mini] failed to open Codex Mini app from title status:', error && error.message || error);
  });
  child.unref?.();
}

function startCodexMiniTitleStatusWatcher() {
  if (cdpTitleStatusWatcherStarted || !BETA_MODE) return;
  cdpTitleStatusWatcherStarted = true;
  setInterval(() => {
    pollCodexMiniTitleStatusRequest().catch(() => {});
  }, 900).unref?.();
}

async function pollCodexMiniTitleStatusRequest() {
  if (cdpTitleStatusWatcherBusy) return;
  cdpTitleStatusWatcherBusy = true;
  try {
    const requests = await withCodexCdp(client => cdpEvaluate(client, `(() => {
      const keepReq = window.__codexMiniKeepAwakeRequest || null;
      const openReq = window.__codexMiniOpenAppRequest || null;
      const result = { keepAwake: null, openApp: null };
      if (keepReq && keepReq.id) {
        result.keepAwake = { id: String(keepReq.id), enabled: Boolean(keepReq.enabled), at: Number(keepReq.at || 0) };
        window.__codexMiniKeepAwakeRequestHandledId = result.keepAwake.id;
        window.__codexMiniKeepAwakeRequest = null;
      }
      if (openReq && openReq.id) {
        result.openApp = { id: String(openReq.id), at: Number(openReq.at || 0) };
        window.__codexMiniOpenAppRequestHandledId = result.openApp.id;
        window.__codexMiniOpenAppRequest = null;
      }
      return result.keepAwake || result.openApp ? result : null;
    })()`));
    const openRequest = requests?.openApp || null;
    if (openRequest && openRequest.id && openRequest.id !== cdpTitleStatusLastOpenAppRequestId) {
      cdpTitleStatusLastOpenAppRequestId = openRequest.id;
      openCodexMiniAppFromTitleStatus();
    }
    const request = requests?.keepAwake || null;
    if (!request || !request.id || request.id === cdpTitleStatusLastRequestId) return;
    cdpTitleStatusLastRequestId = request.id;
    request.enabled ? startKeepAwake() : stopKeepAwake();
    scheduleCodexMiniTitleStatusRefresh({ force: true });
  } finally {
    cdpTitleStatusWatcherBusy = false;
  }
}

async function cdpReadCodexGuiStatus(threadId = '') {
  return withCodexCdp(async client => {
    await cdpInjectCodexMiniTitleStatus(client).catch(() => null);
    const result = await cdpEvaluate(client, `(() => {
      const wantedThreadId = ${jsLiteral(threadId)};
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const normalizeThreadId = value => String(value || '').trim().replace(/^local:/, '').replace(/^cloud:/, '');
      const reasoningLabels = ['极低', '低', '中', '高', '超高'];
      const permissionLabels = ['请求批准', '替我审批', '完全访问权限', '完全访问', '自定义 (config.toml)', '自定义'];
      const activeRow = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
        .filter(el => el.getAttribute('role') === 'button' || el.hasAttribute('data-app-action-sidebar-thread-row'))
        .find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true' || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true') || null;
      const rawActiveThreadId = activeRow ? (activeRow.getAttribute('data-app-action-sidebar-thread-id') || '') : '';
      const activeThreadId = normalizeThreadId(rawActiveThreadId);
      const activeThreadText = activeRow ? normalize(activeRow.innerText).slice(0, 180) : '';
      const triggers = [...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
        .filter(visible)
        .map(button => ({ text: normalize(button.innerText), rect: button.getBoundingClientRect() }))
        .filter(item => item.text)
        .sort((a, b) => b.rect.y - a.rect.y || b.rect.x - a.rect.x);
      const footerText = triggers[0]?.text || '';
      const footerParts = footerText.split(' ').filter(Boolean);
      const maybeReasoning = footerParts[footerParts.length - 1] || '';
      const reasoningLabel = reasoningLabels.includes(maybeReasoning) ? maybeReasoning : '';
      const modelDisplayName = reasoningLabel ? footerParts.slice(0, -1).join(' ') : footerText;
      const permissionButton = [...document.querySelectorAll('button')]
        .filter(visible)
        .map(button => ({ text: normalize(button.innerText), rect: button.getBoundingClientRect() }))
        .filter(item => permissionLabels.some(label => item.text === label || item.text.includes(label)) && item.rect.y > window.innerHeight * 0.45)
        .sort((a, b) => b.rect.y - a.rect.y || a.rect.x - b.rect.x)[0] || null;
      const permissionText = permissionButton ? permissionButton.text : '';
      const scrollers = [document.scrollingElement, document.documentElement, document.body, ...document.querySelectorAll('*')]
        .filter(el => {
          try {
            if (!el) return false;
            const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, width: window.innerWidth, height: window.innerHeight };
            return (el.scrollLeft > 0 || el.scrollHeight > el.clientHeight + 40) && rect.left < 620 && rect.height > 80;
          } catch { return false; }
        })
        .map(el => {
          const rect = el.getBoundingClientRect();
          return { tag: el.tagName || '', id: el.id || '', className: String(el.className || '').slice(0, 80), scrollLeft: el.scrollLeft, scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
        })
        .slice(0, 20);
      const visibleRows = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id],[data-app-action-sidebar-project-row]')]
        .filter(visible)
        .map(el => {
          const rect = el.getBoundingClientRect();
          return {
            id: el.getAttribute('data-app-action-sidebar-thread-id') || '',
            active: el.getAttribute('data-app-action-sidebar-thread-active') || '',
            project: el.getAttribute('data-app-action-sidebar-project-label') || '',
            collapsed: el.getAttribute('data-app-action-sidebar-project-collapsed') || el.getAttribute('aria-expanded') || '',
            text: normalize(el.innerText || el.textContent).slice(0, 120),
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
          };
        })
        .slice(0, 80);
      const editors = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')]
        .filter(visible)
        .map(el => {
          const rect = el.getBoundingClientRect();
          const root = el.closest('form') || el.closest('[data-testid]') || el.parentElement;
          return {
            tag: el.tagName,
            className: String(el.className || '').slice(0, 120),
            aria: el.getAttribute('aria-label') || '',
            placeholder: el.getAttribute('placeholder') || '',
            text: normalize(el.innerText || el.value || '').slice(0, 180),
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            root: root ? { tag: root.tagName, className: String(root.className || '').slice(0, 120), testId: root.getAttribute('data-testid') || '' } : null,
            buttons: root ? [...root.querySelectorAll('button,[role="button"]')].filter(visible).map(button => normalize([button.innerText, button.getAttribute('aria-label'), button.title].filter(Boolean).join(' '))).filter(Boolean).slice(0, 16) : [],
            nearbyButtons: [...document.querySelectorAll('button,[role="button"]')].filter(button => {
              if (!visible(button)) return false;
              const buttonRect = button.getBoundingClientRect();
              return buttonRect.right >= rect.left - 120 && buttonRect.left <= rect.right + 160 && buttonRect.bottom >= rect.top - 120 && buttonRect.top <= rect.bottom + 140;
            }).map(button => {
              const buttonRect = button.getBoundingClientRect();
              return { text: normalize(button.innerText), aria: button.getAttribute('aria-label') || '', title: button.title || '', disabled: Boolean(button.disabled || button.getAttribute('aria-disabled') === 'true'), rect: { x: buttonRect.x, y: buttonRect.y, w: buttonRect.width, h: buttonRect.height } };
            }),
          };
        });
      return {
        ok: true,
        activeThreadId,
        rawActiveThreadId,
        activeThreadText,
        requestedThreadId: wantedThreadId,
        activeThreadMatches: wantedThreadId ? activeThreadId === wantedThreadId : null,
        footerText,
        modelDisplayName,
        reasoningLabel,
        permissionText,
        triggerCount: triggers.length,
        scrollers,
        visibleRows,
        editors,
      };
    })()`);
    const updatedAt = new Date().toISOString();
    return {
      ok: true,
      available: Boolean(result && result.ok),
      ...(result || {}),
      activeThreadId: normalizeCodexDomThreadId(result?.activeThreadId || ''),
      requestedThreadId: normalizeCodexDomThreadId(threadId || result?.requestedThreadId || ''),
      activeThreadMatches: threadId ? normalizeCodexDomThreadId(result?.activeThreadId || '') === normalizeCodexDomThreadId(threadId) : result?.activeThreadMatches,
      model: modelInfoFromDisplayName(result?.modelDisplayName || '', updatedAt),
      reasoningMode: reasoningModeFromValue(result?.reasoningLabel || '', updatedAt),
      permissionMode: permissionModeFromDisplayName(result?.permissionText || '', updatedAt),
      updatedAt,
    };
  });
}

async function cdpReadCodexLivePreview(threadId = '') {
  return withCodexCdp(async client => {
    const result = await cdpEvaluate(client, `(() => {
      const wantedThreadId = ${jsLiteral(threadId)};
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\u200b/g, '').replace(/\\s+/g, ' ').trim();
      const normalizeThreadId = value => String(value || '').trim().replace(/^local:/, '').replace(/^cloud:/, '');
      const activeRow = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
        .filter(el => el.getAttribute('role') === 'button' || el.hasAttribute('data-app-action-sidebar-thread-row'))
        .find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true' || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true') || null;
      const rawActiveThreadId = activeRow ? (activeRow.getAttribute('data-app-action-sidebar-thread-id') || '') : '';
      const activeThreadId = normalizeThreadId(rawActiveThreadId);
      if (wantedThreadId && activeThreadId && activeThreadId !== normalizeThreadId(wantedThreadId)) {
        return { ok: true, available: false, reason: 'thread_mismatch', activeThreadId, requestedThreadId: wantedThreadId };
      }

      const all = [...document.querySelectorAll('*')];
      const editor = all
        .filter(el => visible(el) && (el.matches?.('.ProseMirror,[contenteditable="true"],textarea,input')))
        .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0] || null;
      const editorRoot = editor ? (editor.closest('form') || editor.closest('[data-composer-overlay-floating-ui]') || editor.parentElement || editor) : null;
      const composerTop = editorRoot ? editorRoot.getBoundingClientRect().top : window.innerHeight;
      const scrollers = all
        .filter(el => {
          if (!visible(el)) return false;
          const rect = el.getBoundingClientRect();
          const cls = String(el.className || '');
          const isLikelyThread = cls.includes('thread-scroll-container') || cls.includes('overflow-y-auto');
          return rect.left > 180 && rect.width > 360 && rect.height > 240 && (isLikelyThread || el.scrollHeight > el.clientHeight + 160);
        })
        .map(el => {
          const rect = el.getBoundingClientRect();
          const cls = String(el.className || '');
          const score = (cls.includes('thread-scroll-container') ? 100000 : 0) + rect.width * rect.height + Math.min(el.scrollHeight, 8000);
          return { el, rect, score };
        })
        .sort((a, b) => b.score - a.score);
      const main = scrollers[0]?.el || document.scrollingElement || document.body;
      const mainRect = scrollers[0]?.rect || main.getBoundingClientRect?.() || { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight };
      const badWhole = /^(发送消息给|随心输入|完全访问|请求批准|替我审批|5\\.5|超高|高|中|低|添加文件|听写|停止|滚动到底部|查看详细过程|复制|点赞|点踩|展开显示|已运行\\s+\\d+\\s+条命令)$/;
      const badPart = /(发送消息给 Codex Mini|随心输入|滚动到底部|添加文件等内容|跳转到用户消息|Codex Mini By Walker|\\d+\\s*个文件已更改|\\d+\\s+files?\\s+changed|^[+\\-]\\d+\\s*[+\\-]\\d+$|正在编辑)/i;
      const selector = [
        '[data-message-author-role]',
        '[data-testid*="message"]',
        '[data-testid*="conversation"]',
        'article',
        'main p',
        'main li',
        'main pre',
        'main code',
        'main div'
      ].join(',');
      const candidates = [];
      for (const el of [...main.querySelectorAll(selector)]) {
        if (!visible(el)) continue;
        if (editorRoot && editorRoot.contains(el)) continue;
        if (el.closest('textarea,input,.ProseMirror,[contenteditable="true"]')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom < mainRect.top + 8 || rect.top > Math.min(composerTop - 8, window.innerHeight - 36)) continue;
        if (rect.left < mainRect.left + 36 || rect.width < 120 || rect.height < 12) continue;
        let text = normalize(el.innerText || el.textContent);
        if (!text || text.length < 10) continue;
        if (badWhole.test(text) || badPart.test(text)) continue;
        if (/^你\\s*(·|$)/.test(text) || /^Codex mini$/i.test(text)) continue;
        if (text.length > 6000) text = text.slice(-6000);
        const childTexts = [...el.children].map(child => normalize(child.innerText || child.textContent)).filter(t => t.length > 14);
        const maxChildLen = childTexts.reduce((m, t) => Math.max(m, t.length), 0);
        if (childTexts.length >= 2 && text.length > Math.max(120, maxChildLen * 1.35)) continue;
        const controls = el.querySelectorAll('button,[role="button"],input,textarea,select').length;
        const score = rect.bottom + Math.min(text.length, 1600) / 18 - controls * 140 + (text.includes('已运行') || text.includes('正在运行') ? -30 : 0);
        candidates.push({
          text,
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          height: rect.height,
          score,
          tag: el.tagName,
          cls: String(el.className || '').slice(0, 80),
        });
      }
      if (!candidates.length) {
        const fallback = normalize(main.innerText || main.textContent).slice(-3000);
        return { ok: true, available: Boolean(fallback), text: fallback, source: 'desktop-dom-fallback', activeThreadId, requestedThreadId: wantedThreadId, candidates: [] };
      }
      const maxBottom = Math.max(...candidates.map(item => item.bottom));
      const clusterFloor = maxBottom - Math.max(280, window.innerHeight * 0.38);
      const seen = new Set();
      const selected = candidates
        .filter(item => item.bottom >= clusterFloor)
        .sort((a, b) => a.top - b.top || a.left - b.left)
        .filter(item => {
          const key = item.text.replace(/\\s+/g, ' ').slice(0, 240);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(-8);
      const text = selected.map(item => item.text).join('\\n\\n').slice(-5000).trim();
      return { ok: true, available: Boolean(text), text, source: 'desktop-dom', activeThreadId, requestedThreadId: wantedThreadId, candidates: selected.slice(-5) };
    })()`);
    const updatedAt = new Date().toISOString();
    return {
      ok: true,
      available: Boolean(result && result.available && result.text),
      text: String(result?.text || '').trim(),
      source: result?.source || 'desktop-dom',
      activeThreadId: normalizeCodexDomThreadId(result?.activeThreadId || ''),
      requestedThreadId: normalizeCodexDomThreadId(threadId || result?.requestedThreadId || ''),
      candidates: Array.isArray(result?.candidates) ? result.candidates : [],
      reason: result?.reason || '',
      updatedAt,
    };
  });
}

function isGenericCodexRunningPreview(text = '') {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return true;
  return /^(Codex 正在回复…?|已发送，等待 Codex|还没有找到这个线程的回复记录|暂无可显示回复|已发送，等待 Codex 创建新线程记录)/.test(value);
}

async function enrichStatusWithLivePreview(status, options = {}) {
  const uiaRun = activeWindowsUiaSendRun(status?.threadId || options.threadId || '', options.clientRequestId || '');
  let uiaSnapshot = readChatGptUiaSnapshot(12000);
  const uiaRunTitle = uiaRun ? resolveChatGptThreadTitle(uiaRun.threadId || status?.threadId || options.threadId || '') : '';
  if (uiaRun && (!uiaSnapshot || scoreChatGptTaskTitleMatch(uiaRunTitle, uiaSnapshot.currentTitle) < 98)) {
    uiaSnapshot = await readChatGptUiaSnapshotFresh();
  }
  status = enrichStatusWithWindowsUiaRun(status, options, uiaSnapshot);
  if (!status || !status.available || status.status === 'complete' || status.status === 'error') return status;
  if (!status.active && status.status !== 'running' && status.status !== 'waiting') return status;
  const threadId = status.threadId || options.threadId || '';
  if (!threadId && !options.expectNewThread) return status;
  try {
    const live = await cdpReadShared(`live-preview:${threadId || options.remoteSessionFile || 'active'}`, 450, () => cdpReadCodexLivePreview(threadId));
    if (!live?.available || !live.text) return status;
    return {
      ...status,
      livePreview: live.text,
      livePreviewSource: live.source || 'desktop-dom',
      livePreviewUpdatedAt: live.updatedAt || new Date().toISOString(),
      preview: isGenericCodexRunningPreview(status.preview) ? live.text : status.preview,
      updatedAt: live.updatedAt || status.updatedAt,
    };
  } catch (error) {
    return status;
  }
}

function permissionModeFromDisplayName(value = '', updatedAt = new Date().toISOString()) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const compact = text.toLowerCase();
  if (/config\.toml|自定义/.test(compact)) return { ...PERMISSION_MODE_TARGETS.custom, available: true, displayText: text || PERMISSION_MODE_TARGETS.custom.label, updatedAt };
  if (/完全访问/.test(text) || /full access/i.test(text)) return { ...PERMISSION_MODE_TARGETS.full, available: true, displayText: text || PERMISSION_MODE_TARGETS.full.label, updatedAt };
  if (/替我审批/.test(text) || /auto|suggest/i.test(text)) return { ...PERMISSION_MODE_TARGETS.auto, available: true, displayText: text || PERMISSION_MODE_TARGETS.auto.label, updatedAt };
  if (/请求批准|请求审批/.test(text) || /ask/i.test(text)) return { ...PERMISSION_MODE_TARGETS.request, available: true, displayText: text || PERMISSION_MODE_TARGETS.request.label, updatedAt };
  return { key: 'unknown', label: text || '未知', displayName: text || '未知', available: false, displayText: text, updatedAt };
}

async function cdpSwitchPermissionMode(threadId = '', targetKey = '') {
  const target = PERMISSION_MODE_TARGETS[String(targetKey || '').trim()] || null;
  if (!target) {
    const error = new Error('权限模式不正确。');
    error.status = 400;
    error.code = 'BAD_PERMISSION_MODE';
    throw error;
  }
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 180 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const target = ${JSON.stringify(target)};
      const allTargets = ${JSON.stringify(PERMISSION_MODE_TARGETS)};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const labels = Object.values(allTargets).flatMap(item => [item.label, item.displayName, ...(item.aliases || [])]).filter(Boolean);
      const matchesAnyMode = text => labels.some(label => normalize(text) === normalize(label) || normalize(text).includes(normalize(label)));
      const matchesTarget = text => [target.label, target.displayName, ...(target.aliases || [])].filter(Boolean).some(label => normalize(text) === normalize(label) || normalize(text).includes(normalize(label)));
      const getTrigger = () => [...document.querySelectorAll('button')]
        .filter(visible)
        .map(button => ({ button, text: normalize(button.innerText || button.getAttribute('aria-label') || button.title), rect: button.getBoundingClientRect() }))
        .filter(item => item.text && matchesAnyMode(item.text) && item.rect.y > window.innerHeight * 0.45)
        .sort((a, b) => b.rect.y - a.rect.y || a.rect.x - b.rect.x)[0] || null;
      let trigger = getTrigger();
      if (!trigger) return { ok: false, reason: '找不到 Codex 底部权限按钮' };
      const beforeText = trigger.text;
      if (matchesTarget(beforeText)) return { ok: true, alreadySelected: true, beforeText, afterText: beforeText, clickedText: '' };

      domClick(trigger.button);
      await sleep(240);
      let menuItems = [];
      const deadline = Date.now() + 1600;
      let targetItem = null;
      while (Date.now() < deadline && !targetItem) {
        await sleep(100);
        menuItems = [...document.querySelectorAll('[role="menuitem"],[cmdk-item],button')]
          .filter(visible)
          .map(item => ({ item, text: normalize(item.innerText || item.getAttribute('aria-label') || item.title), role: item.getAttribute('role') || '', rect: item.getBoundingClientRect() }))
          .filter(entry => entry.text && matchesAnyMode(entry.text));
        targetItem = menuItems.find(entry => matchesTarget(entry.text)) || null;
      }
      if (!targetItem) {
        return { ok: false, reason: '找不到目标权限菜单项', targetKey: target.key, beforeText, items: menuItems.map(item => item.text).slice(0, 20) };
      }
      domClick(targetItem.item);
      let afterText = '';
      const afterDeadline = Date.now() + 2000;
      while (Date.now() < afterDeadline) {
        await sleep(120);
        trigger = getTrigger();
        afterText = trigger ? trigger.text : '';
        if (matchesTarget(afterText)) break;
      }
      if (!matchesTarget(afterText)) return { ok: false, reason: '已点击目标权限，但 Codex 页脚没有确认切换成功', targetKey: target.key, beforeText, clickedText: targetItem.text, afterText };
      return { ok: true, targetKey: target.key, beforeText, clickedText: targetItem.text, afterText };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || `CDP 权限模式切换失败：${target.label}`);
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

async function cdpReadApprovalPrompt(threadId = '') {
  return withCodexCdp(async client => {
    const selected = { ok: true, skipped: true, noThreadSwitch: true, requestedThreadId: threadId || '' };
    const result = await cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const buttonText = el => normalize(el.innerText || el.getAttribute('aria-label') || el.title);
      const normalizeThreadId = value => String(value || '').trim().replace(/^local:/, '').replace(/^cloud:/, '');
      const requestedThreadId = normalizeThreadId(${jsLiteral(threadId)});
      const readActiveThread = () => {
        const activeRow = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
          .filter(el => el.getAttribute('role') === 'button' || el.hasAttribute('data-app-action-sidebar-thread-row'))
          .find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true' || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true') || null;
        const activeThreadId = normalizeThreadId(activeRow ? (activeRow.getAttribute('data-app-action-sidebar-thread-id') || '') : '');
        return { activeThreadId, activeThreadText: activeRow ? normalize(activeRow.innerText || activeRow.textContent).slice(0, 180) : '' };
      };
      const activeThread = readActiveThread();
      if (requestedThreadId && activeThread.activeThreadId !== requestedThreadId) {
        return { ok: true, available: false, threadMismatch: true, requestedThreadId, ...activeThread };
      }
      const allowPattern = /允许|批准|同意|确认|继续|执行|运行|^是$|^1[.、。]?\\s*是$|yes|allow|approve|confirm|continue|run/i;
      const allowAlwaysPattern = /不再(?:询问|问)|以后.*(?:不再|都|总是|始终|允许)|始终|总是|每次|一直|类似|always|don'?t ask|do not ask/i;
      const denyPattern = /拒绝|不允许|取消|^否|请告知|如何调整|deny|reject|no|cancel/i;
      const submitPattern = /^提交\\s*⏎$/;
      const skipPattern = /^跳过$/;
      const isButtonLike = item => {
        const tag = String(item?.tag || item?.control?.tagName || '').toUpperCase();
        const role = String(item?.role || item?.control?.getAttribute?.('role') || '').toLowerCase();
        return tag === 'BUTTON' || role === 'button';
      };
      const isSubmitButton = item => isButtonLike(item) && submitPattern.test(normalize(item?.text || ''));
      const isSkipButton = item => isButtonLike(item) && skipPattern.test(normalize(item?.text || ''));
      const promptPattern = /用户要求做|用户请求|是否允许|是否要|是否继续|需要.*(?:允许|批准|确认)|批准|审批|权限|命令|工具|sandbox|approval|permission|confirm/i;
      const strongPromptPattern = /用户要求做|用户请求|是否允许|是否要|是否继续|需要.*(?:允许|批准|确认)|Codex .*?(?:想要|需要|请求)|批准|审批|approval|permission/i;
      const promptTitlePattern = /^(是否允许|是否要|是否继续|用户要求做|用户请求|Codex .*?(?:想要|需要|请求)|.*\\?)\\b/i;
      const approvalControlSelector = 'button,[role="button"],[role="radio"],[role="option"],[aria-checked],label,[tabindex],textarea,input[type="text"],input:not([type]),[contenteditable="true"]';
      const allControlsFor = root => [...root.querySelectorAll(approvalControlSelector)]
        .filter(visible)
        .map((control, index) => {
          const rect = control.getBoundingClientRect();
          return { control, index, text: buttonText(control), role: control.getAttribute('role') || '', tag: control.tagName || '', disabled: Boolean(control.disabled || control.getAttribute('aria-disabled') === 'true'), checked: control.getAttribute('aria-checked') || '', rect: { w: rect.width, h: rect.height } };
        })
        .filter(item => item.text && item.text.length <= 220 && item.rect.w >= 24 && item.rect.h > 0 && item.rect.h <= 140);
      const buttonsFor = root => allControlsFor(root)
        .filter(item => /^(BUTTON|LABEL)$/i.test(item.tag || '') || /button|radio|option/.test(item.role) || item.control.hasAttribute('aria-checked') || classifyChoice(item))
        .filter(item => !isSkipButton(item));
      const textInputsFor = root => [...root.querySelectorAll('textarea,input[type="text"],input:not([type]),[contenteditable="true"]')].filter(visible);
      const isChoiceOrActionLine = line => {
        const text = normalize(line);
        if (!text) return true;
        if (/^[123][.、。]?$/.test(text)) return true;
        if (/^(?:[123][.、。]?\\s*)?(?:是|否|拒绝|允许|允许一次|以后不问|不再询问|总是允许|提交|跳过|发送|回复)(?:$|[，,：:]|\\s*$)/i.test(text)) return true;
        if (/^(?:跳过|提交|发送|回复|展开)$/i.test(text)) return true;
        return false;
      };
      const isAssistantStatusLine = line => {
        const text = normalize(line);
        return /^(?:生效方式|当前是否已生效|用户需要做什么|我本轮没有自动|我本轮没有|已改源码|已构建|已安装|已同步|已重启|已验证|验证|生效|用户需要操作|用户操作|无需操作)(?:$|[：:，,]|\\s)/.test(text)
          || /^任务已完成[：:]/.test(text)
          || /^完成情况[：:]/.test(text)
          || /^用时[：:]/.test(text)
          || /^Codex Mini Pro By/i.test(text);
      };
      const isCommandLine = line => {
        const text = normalize(line);
        return /^(?:\\/bin\\/\\w+\\s+-lc\\s+['"]?)?(?:mkdir|cp|mv|rm|python3?|node|npm|git|bash|zsh|sh|shasum|chmod|cat|sed|awk|rg)\\b/i.test(text)
          || /^(?:\\.{1,2}\\/|~\\/|\\/[\\w./ -]*|(?:[\\w.-]+\\/)+)[^\\s]*(?:\\.sh|\\.js|\\.py|\\.command)(?:\\s|$)/i.test(text)
          || /^(?:\\.\\/)?scripts\\/[\\w./-]+(?:\\s|$)/i.test(text)
          || (/\\$HOME|\\/Users\\/|~\\/|&&/.test(text) && /\\b(?:mkdir|cp|mv|rm|python3?|node|npm|git|bash|zsh|shasum)\\b/i.test(text));
      };
      const semanticTextLinesFor = root => {
        const blockedSelector = 'button,[role="button"],[role="radio"],[role="option"],[aria-checked],label,textarea,input,[contenteditable="true"],pre,code,kbd,samp';
        const lines = [];
        try {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
              const value = normalize(node.nodeValue || '');
              if (!value) return NodeFilter.FILTER_REJECT;
              const parent = node.parentElement;
              if (!parent || !visible(parent)) return NodeFilter.FILTER_REJECT;
              const blocked = parent.closest(blockedSelector);
              if (blocked && blocked !== root) return NodeFilter.FILTER_REJECT;
              return NodeFilter.FILTER_ACCEPT;
            },
          });
          while (walker.nextNode()) lines.push(normalize(walker.currentNode.nodeValue || ''));
        } catch (_) {}
        return lines;
      };
      const promptLineFor = (root, buttons = []) => {
        const buttonTexts = new Set(buttons.map(item => normalize(item.text)).filter(Boolean));
        const raw = String(root.innerText || root.textContent || '');
        const seenLines = new Set();
        const lines = [...semanticTextLinesFor(root), ...raw.split(/\\n+/)]
          .map(line => normalize(line))
          .filter(Boolean)
          .filter(line => {
            const key = line.toLowerCase();
            if (seenLines.has(key)) return false;
            seenLines.add(key);
            return true;
          })
          .filter(line => !buttonTexts.has(line))
          .filter(line => !isAssistantStatusLine(line))
          .filter(line => !isChoiceOrActionLine(line))
          .filter(line => !isCommandLine(line));
        const scored = lines.map((line, index) => {
          let score = 0;
          if (/需要|请|是否|允许|批准|确认|用户要求|用户请求|Codex .*?(?:想要|需要|请求)|\\?$/.test(line)) score += 120;
          if (/功能|同步|运行副本|入口|读取|修改|执行|继续|操作|命令/.test(line)) score += 35;
          if (/\\/Users\\/|\\$HOME|\\b(?:mkdir|cp|mv|rm|python3?|node|npm|git|bash|zsh|shasum)\\b|&&/.test(line)) score -= 90;
          if (/^[123][.、。]?/.test(line)) score -= 120;
          score -= Math.max(0, line.length - 220) / 4;
          score -= index;
          return { line, score };
        }).sort((a, b) => b.score - a.score);
        return scored[0]?.line || '';
      };
      const displayTextFor = (root, buttons = []) => {
        const promptLine = promptLineFor(root, buttons);
        if (promptLine) return promptLine.slice(0, 2400);
        const buttonTexts = new Set(buttons.map(item => normalize(item.text)).filter(Boolean));
        const raw = String(root.innerText || root.textContent || '');
        const lines = raw.split(/\\n+/)
          .map(line => normalize(line))
          .filter(Boolean)
          .filter(line => !buttonTexts.has(line))
          .filter(line => !isChoiceOrActionLine(line));
        const compact = lines.join('\\n').trim();
        return (compact || normalize(raw)).slice(0, 2400);
      };
      const rankSummary = item => {
        const text = normalize(item?.text || '');
        let score = 0;
        if (item?.promptText) score += 180;
        if (/是否允许|是否要|需要.*是否允许|用户要求做|用户请求|Codex .*?(?:想要|需要|请求)/.test(text)) score += 120;
        if (/\\/Users\\/|~\\/|\\b(?:mv|cp|rm|mkdir|python|python3|node|npm|git|bash|zsh)\\b/.test(text)) score += 45;
        if (Array.isArray(item?.choices) && item.choices.length >= 2) score += 25;
        if (/^(?:[123][.、。]?\\s*)?(?:是|否)?$/.test(text) && !/是否允许|是否要|用户要求做|用户请求/.test(text)) score -= 180;
        if (/^(?:1[.、。]?\\s*)?是(?:\\s|$)/.test(text) && !/是否允许|是否要|用户要求做|用户请求/.test(text)) score -= 80;
        score -= Math.max(0, text.length - 1800) / 80;
        return score;
      };
      const classifyChoice = item => {
        const text = normalize(item.text);
        if (!text || submitPattern.test(text) || skipPattern.test(text)) return '';
        const tag = String(item.tag || item.control?.tagName || '').toUpperCase();
        const role = String(item.role || item.control?.getAttribute?.('role') || '');
        const numberedChoice = /^[123][.、。](?:\\s*|$)/.test(text);
        const shortYesNo = /^(是|否|yes|no)$/i.test(text);
        const interactiveChoice = /^(BUTTON|LABEL)$/i.test(tag) || /button|radio|option/.test(role) || item.control?.hasAttribute?.('aria-checked');
        const focusableChoice = item.control?.hasAttribute?.('tabindex') && (numberedChoice || shortYesNo);
        const choiceShape = interactiveChoice || focusableChoice;
        if (!choiceShape || (promptTitlePattern.test(text) && !/^[123][.、。](?:\\s*|$)/.test(text))) return '';
        if (/^3[.、。](?:\\s*|$)/.test(text)) return 'deny';
        if (/^2[.、。](?:\\s*|$)/.test(text)) return 'allowAlways';
        if (allowAlwaysPattern.test(text)) return 'allowAlways';
        if (denyPattern.test(text)) return 'deny';
        if (/^(?:1[.、。]\\s*)?是$/.test(text) || /^1[.、。](?:\\s*|$)/.test(text)) return 'allow';
        if (allowPattern.test(text) && text.length <= 24) return 'allow';
        return '';
      };
      const summarize = (root, source) => {
        const text = normalize(root.innerText || root.textContent || '');
        if (!text || !promptPattern.test(text)) return null;
        const buttons = buttonsFor(root).map(({ index, text, disabled, role, checked, tag }) => ({ index, text, disabled, role, checked, tag }));
        const displayChoiceText = value => normalize(value).replace(/^[123][.、。]\s*/, '');
        const choices = buttons
          .map(item => ({ ...item, rawText: item.text, text: displayChoiceText(item.text), type: classifyChoice(item) }))
          .filter(item => item.type);
        const hasApprovalButtons = buttons.some(item => allowPattern.test(item.text) && !isSubmitButton(item)) && buttons.some(item => denyPattern.test(item.text));
        const hasChoiceSubmit = choices.length >= 2 && buttons.some(item => isSubmitButton(item));
        const hasChoiceSet = choices.some(item => item.type === 'allow') && choices.some(item => item.type === 'allowAlways' || item.type === 'deny');
        const hasStrongCardPrompt = source !== 'approval-card' || strongPromptPattern.test(text);
        if (!hasStrongCardPrompt) return null;
        if (!hasApprovalButtons && !hasChoiceSubmit && !hasChoiceSet) return null;
        const rect = root.getBoundingClientRect();
        const promptText = promptLineFor(root, buttons);
        return {
          ok: true,
          available: true,
          source: hasChoiceSubmit ? 'approval-card' : source,
          text: displayTextFor(root, buttons),
          promptText,
          rawText: text.slice(0, 2400),
          threadId: activeThread.activeThreadId || requestedThreadId,
          requestedThreadId,
          activeThreadId: activeThread.activeThreadId,
          activeThreadText: activeThread.activeThreadText,
          buttons,
          choices,
          allowLabel: choices.find(item => item.type === 'allow')?.text || buttons.find(item => allowPattern.test(item.text) && !isSubmitButton(item))?.text || '',
          allowAlwaysLabel: choices.find(item => item.type === 'allowAlways')?.text || '',
          denyLabel: choices.find(item => item.type === 'deny')?.text || buttons.find(item => denyPattern.test(item.text))?.text || '',
          submitLabel: buttons.find(item => isSubmitButton(item))?.text || '',
          hasTextInput: textInputsFor(root).length > 0,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        };
      };
      const summarizeCodexApprovalSurface = root => {
        const titleEl = root.querySelector('.text-base.font-medium') || [...root.querySelectorAll('div,span')]
          .filter(visible)
          .find(el => {
            if (el.closest('button,[role="button"],[role="radio"],textarea,input,pre,code,kbd,samp')) return false;
            const text = normalize(el.innerText || el.textContent || '');
            return text && /是否允许|是否要|是否继续|用户要求做|用户请求|Codex .*?(?:想要|需要|请求)/.test(text);
          });
        const promptText = normalize(titleEl?.innerText || titleEl?.textContent || promptLineFor(root, []));
        if (!promptText) return null;
        const radioControls = [...root.querySelectorAll('button[role="radio"]')]
          .filter(visible)
          .map((control, index) => {
            const rect = control.getBoundingClientRect();
            const label = normalize(control.getAttribute('aria-label') || control.innerText || control.textContent || '');
            return { control, index, text: label, role: control.getAttribute('role') || '', tag: control.tagName || '', disabled: Boolean(control.disabled || control.getAttribute('aria-disabled') === 'true'), checked: control.getAttribute('aria-checked') || '', rect: { w: rect.width, h: rect.height } };
          })
          .filter(item => item.text);
        const textInput = [...root.querySelectorAll('textarea,input[type="text"],input:not([type]),[contenteditable="true"]')].filter(visible)[0] || null;
        const denyText = normalize(textInput?.getAttribute?.('placeholder') || textInput?.innerText || textInput?.value || '');
        const actionButtons = [...root.querySelectorAll('button')]
          .filter(visible)
          .map((control, index) => ({ index, text: normalize(control.innerText || control.textContent || control.getAttribute('aria-label') || ''), disabled: Boolean(control.disabled || control.getAttribute('aria-disabled') === 'true'), role: control.getAttribute('role') || '', tag: control.tagName || '', checked: control.getAttribute('aria-checked') || '' }))
          .filter(item => item.text);
        const choices = [];
        if (radioControls[0]) choices.push({ index: radioControls[0].index, text: radioControls[0].text, disabled: radioControls[0].disabled, role: radioControls[0].role, checked: radioControls[0].checked, type: 'allow' });
        if (radioControls[1]) choices.push({ index: radioControls[1].index, text: radioControls[1].text, disabled: radioControls[1].disabled, role: radioControls[1].role, checked: radioControls[1].checked, type: 'allowAlways' });
        if (denyText) choices.push({ index: 2, text: denyText, disabled: false, role: 'textbox', checked: '', type: 'deny' });
        if (choices.length < 2) return null;
        const rect = root.getBoundingClientRect();
        return {
          ok: true,
          available: true,
          source: 'approval-surface',
          text: promptText.slice(0, 2400),
          promptText: promptText.slice(0, 2400),
          rawText: normalize(root.innerText || root.textContent || '').slice(0, 2400),
          threadId: activeThread.activeThreadId || requestedThreadId,
          requestedThreadId,
          activeThreadId: activeThread.activeThreadId,
          activeThreadText: activeThread.activeThreadText,
          buttons: actionButtons,
          choices,
          allowLabel: choices.find(item => item.type === 'allow')?.text || '',
          allowAlwaysLabel: choices.find(item => item.type === 'allowAlways')?.text || '',
          denyLabel: choices.find(item => item.type === 'deny')?.text || '',
          submitLabel: actionButtons.find(item => isSubmitButton(item))?.text || '',
          skipLabel: actionButtons.find(item => isSkipButton(item))?.text || '',
          hasTextInput: Boolean(textInput),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        };
      };
      const codexApprovalSurface = [...document.querySelectorAll('[data-codex-approval-surface]')]
        .filter(visible)
        .map(root => summarizeCodexApprovalSurface(root))
        .find(Boolean);
      if (codexApprovalSurface) return codexApprovalSurface;
      const dialog = [...document.querySelectorAll('[role="alertdialog"],[role="dialog"]')]
        .filter(visible)
        .map(root => summarize(root, root.getAttribute('role') || 'dialog'))
        .find(Boolean);
      if (dialog) return dialog;
      return { ok: true, available: false, requestedThreadId, activeThreadId: activeThread.activeThreadId, activeThreadText: activeThread.activeThreadText };
    })()`);
    return { ok: true, selected, ...(result || { available: false }) };
  });
}

async function cdpActOnApprovalPrompt(threadId = '', action = '', text = '') {
  return withCodexCdp(async client => {
    const selected = { ok: true, skipped: true, noThreadSwitch: true, requestedThreadId: threadId || '' };
    const result = await cdpEvaluate(client, `(async () => {
      const requestedAction = ${jsLiteral(action)};
      const requestedText = ${JSON.stringify(String(text || '').slice(0, MAX_TEXT_LENGTH))};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = value => String(value || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const buttonText = el => normalize(el.innerText || el.getAttribute('aria-label') || el.title);
      const clickOnce = el => {
        if (!el) return;
        el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        try { el.focus?.({ preventScroll: true }); } catch {}
        try { el.click?.(); } catch {
          const rect = el.getBoundingClientRect();
          el.dispatchEvent(new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: window,
            button: 0,
            clientX: rect.left + Math.max(1, Math.min(rect.width - 1, rect.width / 2)),
            clientY: rect.top + Math.max(1, Math.min(rect.height - 1, rect.height / 2)),
          }));
        }
      };
      const normalizeThreadId = value => String(value || '').trim().replace(/^local:/, '').replace(/^cloud:/, '');
      const requestedThreadId = normalizeThreadId(${jsLiteral(threadId)});
      const readActiveThread = () => {
        const activeRow = [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
          .filter(el => el.getAttribute('role') === 'button' || el.hasAttribute('data-app-action-sidebar-thread-row'))
          .find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true' || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true') || null;
        const activeThreadId = normalizeThreadId(activeRow ? (activeRow.getAttribute('data-app-action-sidebar-thread-id') || '') : '');
        return { activeThreadId, activeThreadText: activeRow ? normalize(activeRow.innerText || activeRow.textContent).slice(0, 180) : '' };
      };
      const activeThread = readActiveThread();
      if (requestedThreadId && activeThread.activeThreadId !== requestedThreadId) {
        return { ok: false, reason: '这个 Codex 审批卡片不属于当前手机正在查看的线程，已阻止跨线程操作', code: 'APPROVAL_THREAD_MISMATCH', requestedThreadId, ...activeThread };
      }
      const allowPattern = /允许|批准|同意|确认|继续|执行|运行|^是$|^1[.、。]?\\s*是$|yes|allow|approve|confirm|continue|run/i;
      const allowAlwaysPattern = /不再(?:询问|问)|以后.*(?:不再|都|总是|始终|允许)|始终|总是|每次|一直|类似|always|don'?t ask|do not ask/i;
      const denyPattern = /拒绝|不允许|取消|^否|请告知|如何调整|deny|reject|no|cancel/i;
      const submitPattern = /^提交\\s*⏎$/;
      const skipPattern = /^跳过$/;
      const isButtonLike = item => {
        const tag = String(item?.tag || item?.control?.tagName || '').toUpperCase();
        const role = String(item?.role || item?.control?.getAttribute?.('role') || '').toLowerCase();
        return tag === 'BUTTON' || role === 'button';
      };
      const isSubmitButton = item => isButtonLike(item) && submitPattern.test(normalize(item?.text || ''));
      const isSkipButton = item => isButtonLike(item) && skipPattern.test(normalize(item?.text || ''));
      const promptPattern = /用户要求做|用户请求|是否允许|是否要|是否继续|需要.*(?:允许|批准|确认)|批准|审批|权限|命令|工具|sandbox|approval|permission|confirm/i;
      const strongPromptPattern = /用户要求做|用户请求|是否允许|是否要|是否继续|需要.*(?:允许|批准|确认)|Codex .*?(?:想要|需要|请求)|批准|审批|approval|permission/i;
      const promptTitlePattern = /^(是否允许|是否要|是否继续|用户要求做|用户请求|Codex .*?(?:想要|需要|请求)|.*\\?)\\b/i;
      const approvalControlSelector = 'button,[role="button"],[role="radio"],[role="option"],[aria-checked],label,[tabindex],textarea,input[type="text"],input:not([type]),[contenteditable="true"]';
      const controlsFor = root => [...root.querySelectorAll(approvalControlSelector)]
        .filter(visible)
        .map(control => {
          const rect = control.getBoundingClientRect();
          return { control, text: buttonText(control) || normalize(control.getAttribute?.('placeholder') || control.value || ''), role: control.getAttribute('role') || '', tag: control.tagName || '', disabled: Boolean(control.disabled || control.getAttribute('aria-disabled') === 'true'), rect: { w: rect.width, h: rect.height } };
        })
        .filter(item => item.text && item.text.length <= 220 && item.rect.w >= 24 && item.rect.h > 0 && item.rect.h <= 140 && !item.disabled && !isSkipButton(item))
        .filter(item => /^(BUTTON|LABEL|TEXTAREA|INPUT)$/i.test(item.tag || '') || /button|radio|option/.test(item.role) || item.control.hasAttribute('aria-checked') || classifyChoice(item) || isSubmitButton(item));
      const inputsFor = root => [...root.querySelectorAll('textarea,input[type="text"],input:not([type]),[contenteditable="true"]')].filter(visible);
      const rankRoot = root => {
        const text = normalize(root?.innerText || root?.textContent || '');
        const rect = root?.getBoundingClientRect?.() || { width: 0, height: 0 };
        let score = 0;
        if (/是否允许|是否要|需要.*是否允许|用户要求做|用户请求|Codex .*?(?:想要|需要|请求)/.test(text)) score += 120;
        if (/\\/Users\\/|~\\/|\\b(?:mv|cp|rm|mkdir|python|python3|node|npm|git|bash|zsh)\\b/.test(text)) score += 45;
        if (/提交|发送|回复/.test(text)) score += 15;
        if (/^(?:1[.、。]?\\s*)?是(?:\\s|$)/.test(text) && !/是否允许|是否要|用户要求做|用户请求/.test(text)) score -= 80;
        score -= Math.max(0, text.length - 2600) / 80;
        return score + Math.min(20, (rect.width * rect.height) / 50000);
      };
      const classifyChoice = item => {
        const text = normalize(item.text);
        if (!text || submitPattern.test(text) || skipPattern.test(text)) return '';
        const tag = String(item.tag || item.control?.tagName || '').toUpperCase();
        const role = String(item.role || item.control?.getAttribute?.('role') || '');
        const numberedChoice = /^[123][.、。](?:\\s*|$)/.test(text);
        const shortYesNo = /^(是|否|yes|no)$/i.test(text);
        const interactiveChoice = /^(BUTTON|LABEL)$/i.test(tag) || /button|radio|option/.test(role) || item.control?.hasAttribute?.('aria-checked');
        const focusableChoice = item.control?.hasAttribute?.('tabindex') && (numberedChoice || shortYesNo);
        const choiceShape = interactiveChoice || focusableChoice;
        if (/^(TEXTAREA|INPUT)$/i.test(tag) && denyPattern.test(text)) return 'deny';
        if (!choiceShape || (promptTitlePattern.test(text) && !/^[123][.、。](?:\\s*|$)/.test(text))) return '';
        if (/^3[.、。](?:\\s*|$)/.test(text)) return 'deny';
        if (/^2[.、。](?:\\s*|$)/.test(text)) return 'allowAlways';
        if (allowAlwaysPattern.test(text)) return 'allowAlways';
        if (denyPattern.test(text)) return 'deny';
        if (/^(?:1[.、。]\\s*)?是$/.test(text) || /^1[.、。](?:\\s*|$)/.test(text)) return 'allow';
        if (allowPattern.test(text) && text.length <= 24) return 'allow';
        return '';
      };
      const isPromptRoot = root => {
        const text = normalize(root.innerText || root.textContent || '');
        if (!text || !promptPattern.test(text) || !strongPromptPattern.test(text)) return false;
        const controls = controlsFor(root);
        const hasApprovalButtons = controls.some(item => allowPattern.test(item.text) && !isSubmitButton(item)) && controls.some(item => denyPattern.test(item.text));
        const choices = controls.map(item => classifyChoice(item)).filter(Boolean);
        const hasChoiceSubmit = choices.length >= 2 && controls.some(item => isSubmitButton(item));
        const hasChoiceSet = choices.includes('allow') && (choices.includes('allowAlways') || choices.includes('deny'));
        return hasApprovalButtons || hasChoiceSubmit || hasChoiceSet;
      };
      const findPromptRoot = () => {
        const surface = [...document.querySelectorAll('[data-codex-approval-surface]')].filter(visible).find(isPromptRoot);
        if (surface) return surface;
        const dialog = [...document.querySelectorAll('[role="alertdialog"],[role="dialog"]')].filter(visible).find(isPromptRoot);
        if (dialog) return dialog;
        return null;
      };
      const root = findPromptRoot();
      if (!root) return { ok: false, reason: '当前没有可操作的 Codex 审批弹窗或审批卡片' };
      let controls = controlsFor(root);
      const input = inputsFor(root)[0] || null;
      const clickableFor = item => {
        const direct = item.control;
        const tag = String(item?.tag || direct?.tagName || '').toUpperCase();
        if (/^(TEXTAREA|INPUT)$/i.test(tag) && classifyChoice(item) === 'deny') {
          const denyRow = direct?.closest?.('.group, [class*="items-start"], [class*="justify-between"]');
          if (denyRow && root.contains(denyRow)) return denyRow;
        }
        const parent = direct?.closest?.('button,[role="button"],[role="radio"],[role="option"],[aria-checked],[tabindex],label');
        return parent && root.contains(parent) ? parent : direct;
      };
      let usedDenyFallbackText = false;
      const writeInputText = (value, options = {}) => {
        let textValue = String(value || '');
        if (options.denyFallback && !textValue.trim()) {
          textValue = '拒绝';
          usedDenyFallbackText = true;
        }
        if (!input) return false;
        input.focus();
        if (input.isContentEditable) {
          input.textContent = textValue;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: textValue }));
        } else {
          const proto = Object.getPrototypeOf(input);
          const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
          if (descriptor?.set) descriptor.set.call(input, textValue);
          else input.value = textValue;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      };
      const denyChoiceFor = () => controls.find(item => classifyChoice(item) === 'deny') || controls.find(item => denyPattern.test(item.text));
      const activateDenyChoice = async () => {
        const denyChoice = denyChoiceFor();
        if (denyChoice) {
          domClick(clickableFor(denyChoice));
          await sleep(80);
        }
        if (input) {
          const denyInputItem = { control: input, text: normalize(input.getAttribute?.('placeholder') || input.value || ''), role: input.getAttribute?.('role') || '', tag: input.tagName || '' };
          domClick(clickableFor(denyInputItem));
          input.focus();
          writeInputText(requestedText, { denyFallback: true });
        }
        await sleep(100);
        // The desktop submit button may be disabled before the third option is selected
        // or before textarea content is written. Re-read controls after activation.
        for (let attempt = 0; attempt < 8; attempt += 1) {
          controls = controlsFor(root);
          if (controls.some(item => isSubmitButton(item))) break;
          await sleep(80);
        }
      };
      if (requestedAction === 'deny') {
        await activateDenyChoice();
      } else if (requestedText && input) {
        writeInputText(requestedText);
        await sleep(100);
        for (let attempt = 0; attempt < 8; attempt += 1) {
          controls = controlsFor(root);
          if (controls.some(item => isSubmitButton(item))) break;
          await sleep(80);
        }
      }
      const promptTextBefore = normalize(root.innerText || root.textContent || '');
      const submit = controls.find(item => isSubmitButton(item)) || null;
      const interactiveScore = item => {
        const tag = String(item.tag || item.control?.tagName || '').toUpperCase();
        const role = String(item.role || item.control?.getAttribute?.('role') || '');
        let score = 0;
        if (/radio|option/.test(role)) score += 80;
        if (/button/.test(role) || tag === 'BUTTON') score += 70;
        if (item.control?.hasAttribute?.('aria-checked')) score += 60;
        if (item.control?.hasAttribute?.('tabindex')) score += 45;
        if (tag === 'LABEL') score += 35;
        if (tag === 'DIV') score += 10;
        if (tag === 'SPAN') score -= 20;
        score -= Math.min(30, String(item.text || '').length / 20);
        return score;
      };
      const choices = controls
        .map(item => ({ ...item, type: classifyChoice(item), score: interactiveScore(item) }))
        .filter(item => item.type)
        .sort((a, b) => b.score - a.score || a.text.length - b.text.length);
      let target = null;
      let targetType = '';
      if (requestedAction === 'deny' || requestedAction === 'submit') target = submit;
      else if (requestedAction === 'allowAlways') target = choices.find(item => item.type === 'allowAlways') || controls.find(item => /^2[.、。](?:\\s*|$)/.test(item.text)) || controls.find(item => allowAlwaysPattern.test(item.text)) || choices.find(item => item.type === 'allow') || controls.find(item => allowPattern.test(item.text) && !isSubmitButton(item));
      else if (requestedAction === 'allow') target = choices.find(item => item.type === 'allow') || controls.find(item => allowPattern.test(item.text) && !isSubmitButton(item));
      if (!target) return { ok: false, reason: '找不到对应的审批操作按钮', action: requestedAction, buttons: controls.map(item => item.text).slice(0, 24), hasTextInput: Boolean(input) };
      targetType = classifyChoice(target) || (isSubmitButton(target) ? 'submit' : 'button');
      const targetEl = clickableFor(target);
      if (isSubmitButton(target)) clickOnce(targetEl);
      else domClick(targetEl);
      await sleep(320);
      let submittedBy = '';
      let missingSubmitAfterChoice = false;
      let gone = false;
      let changed = false;
      for (let attempt = 0; attempt < 14; attempt += 1) {
        await sleep(180);
        if (!document.body.contains(root) || !visible(root)) { gone = true; break; }
        const nowText = normalize(root.innerText || root.textContent || '');
        changed = nowText && nowText !== promptTextBefore;
        if (!isPromptRoot(root)) { gone = true; break; }
        if (changed && !/是否允许|用户要求做|批准|审批/.test(nowText)) { gone = true; break; }
      }
      const clickedRealControl = Boolean(submittedBy || targetType === 'submit' || missingSubmitAfterChoice || /^(BUTTON|LABEL)$/i.test(target.tag || '') || /button|radio|option/.test(target.role || ''));
      if (!gone && !changed && !clickedRealControl) return { ok: false, reason: '已经点击，但 Codex 审批卡片没有变化，未确认提交成功；请在电脑端确认该卡片是否仍在', action: requestedAction, clickedText: target.text, clickedType: targetType, submittedBy, hadTextInput: Boolean(input), submittedText: Boolean(requestedText && input), usedDenyFallbackText, requestedThreadId, activeThreadId: activeThread.activeThreadId };
      return { ok: true, action: requestedAction, clickedText: target.text, clickedType: targetType, submittedBy, missingSubmitAfterChoice, promptGone: gone, promptChanged: changed, promptUnchangedAfterSubmit: !gone && !changed, requestedThreadId, activeThreadId: activeThread.activeThreadId, hadTextInput: Boolean(input), submittedText: Boolean(requestedText && input), usedDenyFallbackText };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || 'Codex 审批操作失败');
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

async function cdpReadCodexProjectOrder(options = {}) {
  const force = Boolean(options.force);
  const now = Date.now();
  if (!force && codexProjectOrderCache.projects.length && now - codexProjectOrderCache.at <= CODEX_PROJECT_ORDER_CACHE_MS) {
    return { ok: true, available: true, projects: codexProjectOrderCache.projects, cached: true, updatedAt: new Date(codexProjectOrderCache.at).toISOString() };
  }
  const projects = await withCodexCdp(async client => {
    const result = await cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const cleanLabel = value => normalize(value)
        .replace(/^在\\s+(.+?)\\s+中开始新对话.*$/, '$1')
        .replace(/\\s+的项目操作$/, '')
        .replace(/^展开项目\\s+/, '')
        .replace(/^收起项目\\s+/, '')
        .replace(/^项目\\s+/, '')
        .trim();
      const isNoiseLabel = label => !label
        || label.length > 80
        || /^(对话|置顶|本地|来源|项目|设置|打开设置|添加新项目|环境信息|选择环境|对话操作|次要操作|文件|编辑|视图|帮助|输出|暂无对话)$/.test(label)
        || /操作$/.test(label)
        || /^正在(?:运行|思考|编辑)/.test(label)
        || /^已(?:编辑|探索|运行|处理|发送)\\s/.test(label)
        || /^运行\\b/.test(label)
        || /\\d+\\s*(?:次搜索|个列表|条命令)/.test(label);
      const seen = new Set();
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label],[data-app-action-sidebar-project-path],[aria-expanded][role="button"],button[aria-expanded]')]
        .filter(el => visible(el))
        .map(el => {
          const rect = el.getBoundingClientRect();
          const explicit = el.hasAttribute('data-app-action-sidebar-project-row')
            || el.hasAttribute('data-app-action-sidebar-project-label')
            || el.hasAttribute('data-app-action-sidebar-project-path');
          const rawText = normalize(el.innerText || el.textContent);
          const label = cleanLabel(
            el.getAttribute('data-app-action-sidebar-project-label')
            || el.getAttribute('aria-label')
            || rawText
          );
          const projectPath = normalize(
            el.getAttribute('data-app-action-sidebar-project-path')
            || el.getAttribute('data-project-path')
            || el.dataset?.appActionSidebarProjectPath
            || ''
          );
          return { label, projectPath, top: rect.top, left: rect.left, rawText: rawText.slice(0, 160), explicit };
        })
        .filter(item => (item.projectPath || !isNoiseLabel(item.label)) && (item.explicit || item.rawText || item.projectPath))
        .sort((a, b) => a.top - b.top || a.left - b.left);
      const projects = [];
      for (const item of rows) {
        const key = item.projectPath || item.label;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        projects.push({
          index: projects.length,
          label: item.label,
          projectPath: item.projectPath,
          rawText: item.rawText,
        });
      }
      return projects;
    })()`);
    return Array.isArray(result) ? result : [];
  });
  codexProjectOrderCache = { at: Date.now(), projects };
  return { ok: true, available: true, projects, cached: false, updatedAt: new Date(codexProjectOrderCache.at).toISOString() };
}

async function handleCodexProjectOrder(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const force = url.searchParams.get('force') === '1';
    const result = await cdpReadCodexProjectOrder({ force });
    return json(res, 200, result);
  } catch (error) {
    const explained = explainTargetError(error, 'codex');
    // New ChatGPT builds no longer expose the legacy CDP project DOM.  Keep
    // project ordering usable by falling back to the current account's
    // persisted global state instead of returning an empty project list.
    const persistedProjects = readPersistedCodexSidebarProjects();
    if (persistedProjects.length) {
      return json(res, 200, {
        ok: true,
        available: true,
        source: 'codex-global-state',
        projects: persistedProjects.map((project, index) => ({
          ...project,
          index,
        })),
        fallback: true,
        warning: explained.message,
      });
    }
    return json(res, 200, { ok: false, available: false, ...explained, projects: [], message: '暂时无法读取 Codex 项目顺序' });
  }
}

function configuredRemoteProjectHosts() {
  const fallback = [{ alias: 'L40', label: 'L40', root: '/data/xl' }];
  const raw = String(process.env.CODEX_MINI_REMOTE_PROJECT_HOSTS || '').trim();
  let configured = [];
  try {
    const parsed = raw ? JSON.parse(raw) : [];
    const rows = Array.isArray(parsed) ? parsed : [];
    configured = rows.map(item => ({
      alias: String(item?.alias || '').trim(),
      label: String(item?.label || item?.alias || '').trim(),
      root: path.posix.normalize(String(item?.root || '/').trim() || '/'),
    })).filter(item => /^[A-Za-z0-9._-]{1,80}$/.test(item.alias) && item.root.startsWith('/'));
  } catch {
    configured = raw.split(',').map(row => {
      const [aliasRaw, rootRaw] = row.split('=');
      const alias = String(aliasRaw || '').trim();
      const root = path.posix.normalize(String(rootRaw || '/').trim() || '/');
      return { alias, label: alias, root };
    }).filter(item => /^[A-Za-z0-9._-]{1,80}$/.test(item.alias) && item.root.startsWith('/'));
  }
  const merged = new Map();
  for (const item of configured) merged.set(item.alias, item);
  const projectPathsByAlias = new Map();
  const discoveredLabels = new Map();
  for (const stateFile of codexGlobalStateFileCandidates()) {
    const state = readJsonObjectFile(stateFile);
    const connections = Array.isArray(state['codex-managed-remote-connections'])
      ? state['codex-managed-remote-connections']
      : [];
    for (const connection of connections) {
      const alias = safeRemoteSshAlias(connection?.alias || String(connection?.hostId || '').replace(/^remote-ssh-discovered:/, ''));
      if (!alias) continue;
      discoveredLabels.set(alias, String(connection?.displayName || alias).trim() || alias);
    }
    const projects = Array.isArray(state['remote-projects']) ? state['remote-projects'] : [];
    for (const project of projects) {
      const alias = safeRemoteSshAlias(String(project?.hostId || '').replace(/^remote-ssh-discovered:/, ''));
      const remotePath = path.posix.normalize(String(project?.remotePath || '').trim() || '/');
      if (!alias || !remotePath.startsWith('/')) continue;
      if (!projectPathsByAlias.has(alias)) projectPathsByAlias.set(alias, []);
      projectPathsByAlias.get(alias).push(remotePath);
      if (!discoveredLabels.has(alias)) discoveredLabels.set(alias, alias);
    }
  }
  const inferRoot = paths => {
    for (const remotePath of paths || []) {
      const parts = String(remotePath || '').split('/').filter(Boolean);
      if (parts.length >= 2) return `/${parts[0]}/${parts[1]}`;
      if (parts.length === 1) return `/${parts[0]}`;
    }
    return '/';
  };
  for (const [alias, label] of discoveredLabels) {
    const existing = merged.get(alias);
    if (existing) {
      merged.set(alias, { ...existing, label: existing.label || label });
      continue;
    }
    merged.set(alias, {
      alias,
      label,
      root: inferRoot(projectPathsByAlias.get(alias)),
    });
  }
  if (!merged.size) {
    for (const item of fallback) merged.set(item.alias, item);
  }
  return [...merged.values()];
}

function remoteProjectHostByAlias(alias = '') {
  const wanted = String(alias || '').trim();
  return configuredRemoteProjectHosts().find(item => item.alias === wanted) || null;
}

function safeRemoteProjectPath(host, value = '') {
  const root = path.posix.normalize(String(host?.root || '/'));
  const requested = path.posix.normalize(String(value || root).trim() || root);
  if (!requested.startsWith('/')) {
    const error = new Error('远程项目路径必须是绝对路径。');
    error.status = 400;
    error.code = 'REMOTE_PATH_INVALID';
    throw error;
  }
  if (requested !== root && !requested.startsWith(`${root.replace(/\/+$/, '')}/`)) {
    const error = new Error(`只能浏览允许的远程目录：${root}`);
    error.status = 403;
    error.code = 'REMOTE_PATH_OUTSIDE_ROOT';
    throw error;
  }
  return requested;
}

function execFileResult(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      windowsHide: true,
      timeout: options.timeout || REMOTE_PROJECT_SSH_TIMEOUT_MS,
      maxBuffer: options.maxBuffer || 2 * 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function listRemoteProjectDirectory(host, requestedPath = '') {
  const remotePath = safeRemoteProjectPath(host, requestedPath);
  const cacheKey = `${host.alias}\n${remotePath}`;
  const cached = remoteProjectDirectoryCache.get(cacheKey);
  if (cached && REMOTE_PROJECT_DIR_CACHE_MS > 0 && Date.now() - cached.at <= REMOTE_PROJECT_DIR_CACHE_MS) {
    return { ...cached.value, cached: true };
  }
  const payload = Buffer.from(remotePath, 'utf8').toString('base64');
  const script = [
    'import base64,json,os,sys',
    `p=base64.b64decode(${JSON.stringify(payload)}).decode("utf-8")`,
    `limit=${REMOTE_PROJECT_MAX_ENTRIES}`,
    'if not os.path.isdir(p):',
    ' print(json.dumps({"ok":False,"code":"NOT_DIRECTORY","message":"远程路径不是文件夹"},ensure_ascii=False));sys.exit(0)',
    'items=[]',
    'with os.scandir(p) as rows:',
    ' for row in rows:',
    '  try:',
    '   if not row.is_dir(follow_symlinks=True): continue',
    '   items.append({"name":row.name,"path":os.path.join(p,row.name).replace("//","/"),"hidden":row.name.startswith("."),"symlink":row.is_symlink()})',
    '  except OSError: pass',
    'items.sort(key=lambda x:(x["hidden"],x["name"].lower()))',
    'print(json.dumps({"ok":True,"path":p,"items":items[:limit],"truncated":len(items)>limit},ensure_ascii=False))',
  ].join('\n');
  const scriptPayload = Buffer.from(script, 'utf8').toString('base64');
  const remoteCommand = `python3 -c "import base64;exec(base64.b64decode('${scriptPayload}'))"`;
  let result;
  try {
    result = await execFileResult(IS_WINDOWS ? 'ssh.exe' : 'ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '-o', 'ConnectionAttempts=1',
      host.alias,
      remoteCommand,
    ]);
  } catch (error) {
    const explained = new Error(`连接远程主机 ${host.label || host.alias} 失败：${String(error.stderr || error.message || error).trim().slice(0, 300)}`);
    explained.status = 502;
    explained.code = 'REMOTE_SSH_FAILED';
    throw explained;
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch {
    const error = new Error(`远程主机 ${host.label || host.alias} 返回了无法识别的目录数据。`);
    error.status = 502;
    error.code = 'REMOTE_DIRECTORY_BAD_RESPONSE';
    throw error;
  }
  if (!parsed?.ok) {
    const error = new Error(parsed?.message || '无法读取远程目录。');
    error.status = parsed?.code === 'NOT_DIRECTORY' ? 404 : 502;
    error.code = parsed?.code || 'REMOTE_DIRECTORY_FAILED';
    throw error;
  }
  const parentCandidate = path.posix.dirname(remotePath);
  const value = {
    ok: true,
    host: { alias: host.alias, label: host.label, root: host.root },
    path: remotePath,
    parent: remotePath === host.root ? '' : safeRemoteProjectPath(host, parentCandidate),
    items: Array.isArray(parsed.items) ? parsed.items : [],
    truncated: parsed.truncated === true,
    cached: false,
  };
  if (REMOTE_PROJECT_DIR_CACHE_MS > 0) remoteProjectDirectoryCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

let remoteProjectMutationChain = Promise.resolve();
const remoteProjectDirectoryCache = new Map();
let remoteProjectWizardSession = null;

function runRemoteProjectMutationExclusive(fn) {
  const run = remoteProjectMutationChain.catch(() => {}).then(fn);
  remoteProjectMutationChain = run.catch(() => {});
  return run;
}

function codexGlobalStateFileCandidates() {
  const fromEnv = String(process.env.CODEX_GLOBAL_STATE_FILE || '')
    .split(path.delimiter)
    .map(item => item.trim())
    .filter(Boolean);
  return uniqueExistingDirectories(CODEX_HOME_DIRS)
    .map(dir => path.join(dir, '.codex-global-state.json'))
    .concat(fromEnv)
    .filter(Boolean);
}

function readJsonObjectFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readPersistedCodexSidebarProjects() {
  const candidates = codexGlobalStateFileCandidates()
    .map(file => {
      try {
        const stat = fs.statSync(file);
        return { file, mtimeMs: Number(stat.mtimeMs) || 0, state: readJsonObjectFile(file) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const active = candidates.find(item => {
    const state = item.state || {};
    return (Array.isArray(state['project-order']) && state['project-order'].length)
      || (Array.isArray(state['remote-projects']) && state['remote-projects'].length);
  });
  if (!active) return [];

  const state = active.state || {};
  const remoteProjects = Array.isArray(state['remote-projects']) ? state['remote-projects'] : [];
  const pinnedProjectIds = new Set((Array.isArray(state['pinned-project-ids']) ? state['pinned-project-ids'] : []).map(value => String(value || '').trim()));
  const connections = Array.isArray(state['codex-managed-remote-connections'])
    ? state['codex-managed-remote-connections']
    : [];
  const connectionByHostId = new Map(connections.map(item => [String(item?.hostId || ''), item]));
  const remoteById = new Map(remoteProjects.map(item => [String(item?.id || ''), item]));
  const ordered = Array.isArray(state['project-order']) ? state['project-order'].map(String) : [];
  const result = [];
  const seen = new Set();

  const appendRemote = (project, domIndex) => {
    if (!project) return;
    const id = String(project.id || '').trim();
    const hostId = String(project.hostId || '').trim();
    const remoteAlias = safeRemoteSshAlias(hostId.replace(/^remote-ssh-discovered:/, ''));
    const remotePath = path.posix.normalize(String(project.remotePath || '').trim() || '/');
    const connection = connectionByHostId.get(hostId) || {};
    const label = String(project.label || '').trim()
      || remotePath.split('/').filter(Boolean).pop()
      || remoteAlias
      || '远程项目';
    const key = `remote:${hostId || remoteAlias}:${remotePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({
      id,
      label,
      rawText: label,
      path: remotePath,
      projectPath: remotePath,
      projectKey: key,
      remoteAlias,
      remoteHostId: hostId,
      remoteLabel: String(connection.displayName || remoteAlias || '').trim(),
      pinned: pinnedProjectIds.has(id) || pinnedProjectIds.has(key),
      domIndex,
      source: 'codex-global-state',
    });
  };

  const appendLocal = (projectPath, domIndex) => {
    const normalized = String(projectPath || '').trim();
    if (!normalized || !path.isAbsolute(normalized)) return;
    const key = IS_WINDOWS ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    seen.add(key);
    const label = path.basename(normalized.replace(/[\\/]+$/, '')) || normalized;
    result.push({
      id: normalized,
      label,
      rawText: label,
      path: normalized,
      projectPath: normalized,
      projectKey: normalized,
      remoteAlias: '',
      remoteHostId: '',
      pinned: pinnedProjectIds.has(normalized)
        || pinnedProjectIds.has(IS_WINDOWS ? normalized.toLowerCase() : normalized),
      domIndex,
      source: 'codex-global-state',
    });
  };

  ordered.forEach((entry, index) => {
    const remote = remoteById.get(entry);
    if (remote) appendRemote(remote, index);
    else appendLocal(entry, index);
  });
  for (const project of remoteProjects) appendRemote(project, result.length);
  return result;
}

function cockpitToolsDataDirCandidates() {
  const fromEnv = String(process.env.COCKPIT_TOOLS_DATA_DIR || process.env.ANTIGRAVITY_COCKPIT_DATA_DIR || '')
    .split(path.delimiter)
    .map(item => item.trim())
    .filter(Boolean);
  const userProfileDirs = [];
  if (IS_WINDOWS) {
    try {
      for (const entry of fs.readdirSync('C:\\Users', { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        userProfileDirs.push(path.join('C:\\Users', entry.name, '.antigravity_cockpit'));
      }
    } catch {}
  }
  const candidates = [
    ...fromEnv,
    path.join(os.homedir(), '.antigravity_cockpit'),
    path.join(process.env.USERPROFILE || os.homedir(), '.antigravity_cockpit'),
    ...userProfileDirs,
  ];
  const seen = new Set();
  const dirs = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    const key = IS_WINDOWS ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(resolved);
  }
  return dirs;
}

function sanitizeAccountPublicInfo(account = {}) {
  const id = String(account.id || account.account_id || '').trim();
  const email = String(account.email || account.user_email || '').trim();
  const accountName = String(account.account_name || account.accountName || account.workspace || account.name || '').trim();
  const accountStructure = String(account.account_structure || account.accountStructure || '').trim();
  const planType = String(account.plan_type || account.planType || account.plan || account.subscription_tier || '').trim();
  const subscriptionActiveUntil = String(account.subscription_active_until || account.subscriptionActiveUntil || '').trim();
  return {
    id,
    email,
    accountName,
    workspace: accountName,
    accountStructure,
    planType,
    subscriptionActiveUntil,
  };
}

function readCockpitCodexCurrentAccount() {
  for (const dataDir of cockpitToolsDataDirCandidates()) {
    const indexFile = path.join(dataDir, 'codex_accounts.json');
    const index = readJsonObjectFile(indexFile);
    const accounts = Array.isArray(index.accounts) ? index.accounts : [];
    if (!accounts.length && !index.current_account_id) continue;

    let accountId = String(index.current_account_id || '').trim();
    if (!accountId) {
      const newest = accounts
        .slice()
        .sort((a, b) => Number(b?.last_used || b?.created_at || 0) - Number(a?.last_used || a?.created_at || 0))[0];
      accountId = String(newest?.id || '').trim();
    }
    if (!accountId) continue;

    const row = accounts.find(item => String(item?.id || '').trim() === accountId) || {};
    const detailFile = path.join(dataDir, 'codex_accounts', `${accountId}.json`);
    const detail = readJsonObjectFile(detailFile);
    const info = sanitizeAccountPublicInfo({ ...row, ...detail, id: accountId });
    const statTimes = [];
    for (const file of [indexFile, detailFile]) {
      try { statTimes.push(fs.statSync(file).mtimeMs); } catch {}
    }
    const updatedAt = statTimes.length ? new Date(Math.max(...statTimes)).toISOString() : new Date().toISOString();
    return {
      ok: true,
      available: Boolean(info.id || info.email || info.accountName),
      source: 'cockpit-tools',
      ...info,
      updatedAt,
    };
  }
  return {
    ok: true,
    available: false,
    source: 'cockpit-tools',
    message: '没有读取到 Cockpit Tools 的当前 Codex 账号。',
    updatedAt: new Date().toISOString(),
  };
}

function handleCodexAccountInfo(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const account = readCockpitCodexCurrentAccount();
  return json(res, 200, account);
}

function writeJsonObjectFileAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function chooseCodexGlobalStateFile(remoteAlias = '') {
  const candidates = codexGlobalStateFileCandidates();
  const hostId = `remote-ssh-discovered:${safeRemoteSshAlias(remoteAlias) || remoteAlias}`;
  let fallback = '';
  for (const file of candidates) {
    if (!fallback) fallback = file;
    const state = readJsonObjectFile(file);
    const projects = Array.isArray(state['remote-projects']) ? state['remote-projects'] : [];
    const connections = Array.isArray(state['codex-managed-remote-connections']) ? state['codex-managed-remote-connections'] : [];
    if (projects.some(item => item && item.hostId === hostId)) return file;
    if (connections.some(item => item && (item.hostId === hostId || item.alias === remoteAlias))) return file;
  }
  if (fallback) return fallback;
  return path.join(CODEX_HOME_DIRS[0] || path.join(os.homedir(), '.codex'), '.codex-global-state.json');
}

function registerCodexGlobalRemoteProject({ remoteAlias, remotePath } = {}) {
  const alias = safeRemoteSshAlias(remoteAlias || '');
  const remoteProjectPath = String(remotePath || '').replace(/\/+$/, '') || '/';
  if (!alias || !remoteProjectPath.startsWith('/')) {
    const error = new Error('远程项目参数不正确。');
    error.status = 400;
    error.code = 'REMOTE_PROJECT_TARGET_INVALID';
    throw error;
  }
  const hostId = `remote-ssh-discovered:${alias}`;
  const projectName = remoteProjectPath.split('/').filter(Boolean).pop() || alias;
  const stateFile = chooseCodexGlobalStateFile(alias);
  const state = readJsonObjectFile(stateFile);
  const projects = Array.isArray(state['remote-projects']) ? state['remote-projects'].slice() : [];
  let project = projects.find(item => item && item.hostId === hostId && String(item.remotePath || '').replace(/\/+$/, '') === remoteProjectPath);
  let created = false;
  if (!project) {
    project = {
      hostId,
      id: crypto.randomUUID(),
      label: projectName,
      remotePath: remoteProjectPath,
    };
    projects.unshift(project);
    created = true;
  } else if (project.label !== projectName || project.remotePath !== remoteProjectPath) {
    project.label = project.label || projectName;
    project.remotePath = remoteProjectPath;
  }
  state['remote-projects'] = projects;
  const connections = Array.isArray(state['codex-managed-remote-connections'])
    ? state['codex-managed-remote-connections'].slice()
    : [];
  if (!connections.some(item => item && item.hostId === hostId)) {
    connections.push({ hostId, displayName: alias, source: 'discovered', alias, hostname: null, sshPort: null, identity: null });
  }
  state['codex-managed-remote-connections'] = connections;
  const auto = state['remote-connection-auto-connect-by-host-id'] && typeof state['remote-connection-auto-connect-by-host-id'] === 'object'
    ? { ...state['remote-connection-auto-connect-by-host-id'] }
    : {};
  auto[hostId] = true;
  state['remote-connection-auto-connect-by-host-id'] = auto;
  state['selected-remote-host-id'] = hostId;
  const order = Array.isArray(state['project-order']) ? state['project-order'].slice() : [];
  if (project.id && !order.includes(project.id)) order.unshift(project.id);
  state['project-order'] = order;
  const atom = state['electron-persisted-atom-state'] && typeof state['electron-persisted-atom-state'] === 'object'
    ? { ...state['electron-persisted-atom-state'] }
    : {};
  if (project.id) atom[`sidebar-project-expanded-v1-codex:${project.id}`] = true;
  state['electron-persisted-atom-state'] = atom;
  writeJsonObjectFileAtomic(stateFile, state);
  return {
    ok: true,
    method: 'codex-global-state',
    stateFile,
    created,
    alreadyRegistered: !created,
    remoteAlias: alias,
    remoteHostId: hostId,
    remotePath: remoteProjectPath,
    projectName: project.label || projectName,
    projectId: project.id,
  };
}

function findCodexGlobalRemoteProject({ remoteAlias, remotePath } = {}) {
  const alias = safeRemoteSshAlias(remoteAlias || '');
  const normalizedPath = String(remotePath || '').replace(/\/+$/, '') || '/';
  if (!alias || !normalizedPath.startsWith('/')) return null;
  const hostId = `remote-ssh-discovered:${alias}`;
  for (const stateFile of codexGlobalStateFileCandidates()) {
    const state = readJsonObjectFile(stateFile);
    const projects = Array.isArray(state['remote-projects']) ? state['remote-projects'] : [];
    const project = projects.find(item => item
      && item.hostId === hostId
      && (String(item.remotePath || '').replace(/\/+$/, '') || '/') === normalizedPath);
    if (project) return { stateFile, hostId, project };
  }
  return null;
}

async function waitForCodexGlobalRemoteProject(target = {}, timeoutMs = 12000) {
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 12000);
  do {
    const found = findCodexGlobalRemoteProject(target);
    if (found) return found;
    await delay(220);
  } while (Date.now() < deadline);
  return null;
}

async function cdpReloadCodexAfterRemoteProjectStateMutation() {
  try {
    await withCodexCdp(async client => {
      await cdpReturnToMainApp(client).catch(() => {});
      await client.call('Page.reload', { ignoreCache: true }).catch(async () => {
        await cdpEvaluate(client, `(() => { location.reload(); return { ok: true }; })()`);
      });
    });
  } catch (error) {
    return { ok: false, warning: error?.message || String(error) };
  }
  await delay(2600);
  invalidateCdpReadMicroCache();
  return { ok: true };
}

async function handleRemoteProjects(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  const hosts = configuredRemoteProjectHosts();
  if (req.method === 'GET') {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const alias = String(url.searchParams.get('host') || hosts[0]?.alias || '').trim();
      const host = remoteProjectHostByAlias(alias);
      if (!host) return json(res, 400, { ok: false, code: 'REMOTE_HOST_NOT_ALLOWED', message: '不支持该远程主机。', hosts });
      const result = await listRemoteProjectDirectory(host, url.searchParams.get('path') || host.root);
      return json(res, 200, { ...result, hosts });
    } catch (error) {
      return json(res, error.status || 500, { ok: false, code: error.code || 'REMOTE_DIRECTORY_FAILED', message: error.message || '读取远程目录失败。', hosts });
    }
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  try {
    const action = String(payload.action || 'add').trim().toLowerCase();
    const hostAliases = hosts.map(item => item.alias);
    if (action === 'open') {
      const result = await runRemoteProjectMutationExclusive(async () => {
        const wizard = await cdpRemoteProjectWizardStep({ action: 'open', hostAliases });
        if (!wizard?.ok) {
          const error = new Error(wizard?.reason || '无法打开桌面 Codex 的远程项目窗口。');
          error.status = 500;
          error.code = 'REMOTE_PROJECT_WIZARD_OPEN_FAILED';
          error.details = wizard;
          throw error;
        }
        let host = remoteProjectHostByAlias(wizard.selectedHost) || hosts[0] || null;
        if (!host) {
          const error = new Error('桌面 Codex 没有可用的远程主机。');
          error.status = 400;
          error.code = 'REMOTE_HOST_NOT_ALLOWED';
          throw error;
        }
        let remotePath = host.root;
        try {
          remotePath = safeRemoteProjectPath(host, wizard.path || host.root);
        } catch {
          const selected = await cdpRemoteProjectWizardStep({
            action: 'select-host',
            remoteAlias: host.alias,
            remotePath: host.root,
            hostAliases,
          });
          if (!selected?.ok) {
            const error = new Error(selected?.reason || '无法同步桌面 Codex 的远程主机。');
            error.status = 500;
            error.code = 'REMOTE_PROJECT_WIZARD_SYNC_FAILED';
            error.details = selected;
            throw error;
          }
          remotePath = host.root;
        }
        const listing = await listRemoteProjectDirectory(host, remotePath);
        remoteProjectWizardSession = {
          id: crypto.randomUUID(),
          openedAt: Date.now(),
          host: host.alias,
          path: listing.path,
        };
        return { wizard, listing, host };
      });
      return json(res, 200, {
        ...result.listing,
        ok: true,
        action,
        sessionId: remoteProjectWizardSession.id,
        hosts,
        host: result.host,
        desktop: result.wizard,
        message: '已在当前 Codex Desktop 窗口打开远程项目选择。',
      });
    }
    if (action === 'cancel') {
      const wizard = await runRemoteProjectMutationExclusive(() => cdpRemoteProjectWizardStep({ action: 'cancel', hostAliases }));
      remoteProjectWizardSession = null;
      return json(res, wizard?.ok ? 200 : 500, {
        ok: Boolean(wizard?.ok),
        action,
        desktop: wizard,
        message: wizard?.ok ? '已取消添加远程项目。' : (wizard?.reason || '无法关闭桌面 Codex 的远程项目窗口。'),
      });
    }
    if (payload.sessionId && remoteProjectWizardSession && payload.sessionId !== remoteProjectWizardSession.id) {
      return json(res, 409, {
        ok: false,
        code: 'REMOTE_PROJECT_SESSION_STALE',
        message: '远程项目选择会话已变化，请重新打开“添加 SSH 项目”。',
      });
    }
    const host = remoteProjectHostByAlias(payload.host || payload.remoteAlias);
    if (!host) {
      return json(res, 400, { ok: false, code: 'REMOTE_HOST_NOT_ALLOWED', message: '不支持该远程主机。', hosts });
    }
    const remotePath = safeRemoteProjectPath(host, payload.path);
    if (action === 'select-host' || action === 'navigate') {
      const result = await runRemoteProjectMutationExclusive(async () => {
        const wizard = await cdpRemoteProjectWizardStep({
          action: action === 'select-host' ? 'select-host' : 'set-path',
          remoteAlias: host.alias,
          remotePath,
          hostAliases,
        });
        if (!wizard?.ok) {
          const error = new Error(wizard?.reason || '桌面 Codex 未同步远程项目选择。');
          error.status = 500;
          error.code = 'REMOTE_PROJECT_WIZARD_SYNC_FAILED';
          error.details = wizard;
          throw error;
        }
        const listing = await listRemoteProjectDirectory(host, remotePath);
        if (!remoteProjectWizardSession) {
          remoteProjectWizardSession = { id: crypto.randomUUID(), openedAt: Date.now(), host: host.alias, path: listing.path };
        } else {
          remoteProjectWizardSession.host = host.alias;
          remoteProjectWizardSession.path = listing.path;
        }
        return { wizard, listing };
      });
      return json(res, 200, {
        ...result.listing,
        ok: true,
        action,
        sessionId: remoteProjectWizardSession.id,
        hosts,
        host: { alias: host.alias, label: host.label, root: host.root },
        desktop: result.wizard,
        message: `已同步到 ${host.alias}：${result.listing.path}`,
      });
    }
    if (action !== 'add') {
      return json(res, 400, { ok: false, code: 'REMOTE_PROJECT_ACTION_INVALID', message: '不支持该远程项目操作。' });
    }
    const result = await runRemoteProjectMutationExclusive(async () => {
      const existing = findCodexGlobalRemoteProject({ remoteAlias: host.alias, remotePath });
      let registered;
      if (existing) {
        await cdpRemoteProjectWizardStep({ action: 'cancel', hostAliases }).catch(() => {});
        registered = {
          ok: true,
          method: 'codex-global-state-existing',
          stateFile: existing.stateFile,
          created: false,
          alreadyRegistered: true,
          remoteAlias: host.alias,
          remoteHostId: existing.hostId,
          remotePath,
          projectName: existing.project.label || path.posix.basename(remotePath) || host.alias,
          projectId: existing.project.id || '',
          verified: true,
        };
      } else {
        const wizard = await cdpRemoteProjectWizardStep({
          action: 'add',
          remoteAlias: host.alias,
          remotePath,
          hostAliases,
        });
        if (!wizard?.ok) {
          const error = new Error(wizard?.reason || 'Codex Desktop 添加远程项目失败。');
          error.status = 500;
          error.code = 'REMOTE_PROJECT_CDP_FAILED';
          error.details = wizard;
          throw error;
        }
        const persisted = await waitForCodexGlobalRemoteProject({ remoteAlias: host.alias, remotePath }, 15000);
        if (!persisted) {
          const error = new Error(`Codex Desktop 未保存目标项目：${host.alias} ${remotePath}`);
          error.status = 500;
          error.code = 'REMOTE_PROJECT_NOT_PERSISTED';
          error.details = { host: host.alias, remotePath, wizard };
          throw error;
        }
        registered = {
          ...wizard,
          method: 'codex-desktop-live-project-wizard',
          stateFile: persisted.stateFile,
          created: true,
          alreadyRegistered: false,
          remoteAlias: host.alias,
          remoteHostId: persisted.hostId,
          remotePath,
          projectName: persisted.project.label || path.posix.basename(remotePath) || host.alias,
          projectId: persisted.project.id || '',
          verified: true,
        };
      }
      await activateNewRemoteCodexThread({
        remoteAlias: host.alias,
        remoteHostId: host.alias,
        projectName: registered.projectName || path.posix.basename(remotePath) || remotePath,
        projectPath: remotePath,
        remoteProjectId: registered.projectId || '',
        projectId: registered.projectId || '',
        isRemoteThread: true,
      });
      return registered;
    });
    remoteProjectWizardSession = null;
    codexProjectOrderCache = { at: 0, projects: [] };
    codexCurrentAccountThreadScopeCache = { at: 0, scope: null };
    return json(res, 200, {
      ok: true,
      pending: true,
      host: { alias: host.alias, label: host.label, root: host.root },
      path: remotePath,
      projectName: result.projectName || path.posix.basename(remotePath),
      projectPath: remotePath,
      remoteAlias: host.alias,
      remoteHostId: host.alias,
      remoteProjectId: result.projectId || '',
      projectId: result.projectId || '',
      scope: 'project',
      result,
      message: `已将 ${remotePath} 添加到 Codex Desktop，并打开该项目的新线程。`,
    });
  } catch (error) {
    const explained = explainTargetError(error, 'codex');
    return json(res, error.status || 500, { ok: false, code: error.code || 'REMOTE_PROJECT_ADD_FAILED', ...explained, message: error.message || '添加远程项目失败。', details: error.details || null });
  }
}

function jsLiteral(value) {
  return JSON.stringify(String(value || ''));
}

function cdpVisibleHelperSource() {
  return `el => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }`;
}

function cdpDomClickHelperSource() {
  return `el => {
    if (!el) return;
    const resetHorizontalLayoutScroll = () => {
      const candidates = [document.scrollingElement, document.documentElement, document.body, ...document.querySelectorAll('*')];
      for (const node of candidates) {
        try {
          if (!node || !node.scrollLeft) continue;
          const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : { width: window.innerWidth, height: window.innerHeight };
          const className = String(node.className || '');
          const isShell = /app-shell|main-content|overflow-hidden|isolate/.test(className)
            || rect.width >= Math.min(520, window.innerWidth * 0.45)
            || node === document.scrollingElement
            || node === document.documentElement
            || node === document.body;
          if (isShell) node.scrollLeft = 0;
        } catch {}
      }
    };
    resetHorizontalLayoutScroll();
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    try { el.focus?.({ preventScroll: true }); } catch {}
    const rect = el.getBoundingClientRect();
    const base = {
      bubbles: true,
      cancelable: true,
      view: window,
      button: 0,
      clientX: rect.left + Math.max(1, Math.min(rect.width - 1, rect.width / 2)),
      clientY: rect.top + Math.max(1, Math.min(rect.height - 1, rect.height / 2)),
    };
    const pointer = type => new PointerEvent(type, {
      ...base,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      buttons: type === 'pointerdown' ? 1 : 0,
    });
    const mouse = type => new MouseEvent(type, {
      ...base,
      buttons: type === 'mousedown' ? 1 : 0,
    });
    try { el.click?.(); } catch {}
    for (const event of [
      pointer('pointerover'),
      pointer('pointerenter'),
      mouse('mouseover'),
      mouse('mouseenter'),
      pointer('pointermove'),
      mouse('mousemove'),
      pointer('pointerdown'),
      mouse('mousedown'),
      pointer('pointerup'),
      mouse('mouseup'),
      mouse('click'),
    ]) {
      el.dispatchEvent(event);
    }
    resetHorizontalLayoutScroll();
    window.requestAnimationFrame(resetHorizontalLayoutScroll);
    setTimeout(resetHorizontalLayoutScroll, 0);
  }`;
}

function codexThreadTitleForCdp(threadId) {
  if (!isCodexThreadId(threadId)) return '';
  const thread = listCodexThreads(240).find(item => item.id === threadId);
  if (thread) return thread.name || thread.title || thread.preview || '';
  const remote = remoteThreadMetaCache.get(threadId);
  return remote ? (remote.name || '') : '';
}

async function cdpClickThread(client, threadId = '', options = {}) {
  if (!isCodexThreadId(threadId)) return { ok: true, skipped: true };
  const title = String(options.title || codexThreadTitleForCdp(threadId) || '').trim();
  const file = findCodexSessionFileByThreadId(threadId);
  const metaCwd = file ? readSessionMeta(file).cwd || '' : '';
  const project = classifyThreadProject(validLocalDirectory(metaCwd) || '');
  const remoteMeta = remoteThreadMetaCache.get(threadId) || null;
  const projectLabel = project.isProjectThread ? project.projectName : remoteMeta?.projectName || '';
  // 收起侧栏时线程行会从 DOM 卸载，导致找不到目标线程行而切换/发送失败：先按需展开侧栏，
  // 点完在 finally 里恢复原状（本来就展开的不动它；激活在收回前已确认，输入框在主内容区不受收起影响）。
  const sidebarExpandedByUs = await cdpExpandSidebarForRead(client).catch(() => false);
  try {
  const result = await cdpEvaluate(client, `(async () => {
    const threadId = ${jsLiteral(threadId)};
    const wanted = ${jsLiteral(title)};
    const projectLabel = ${jsLiteral(projectLabel)};
    const visible = ${cdpVisibleHelperSource()};
    const domClick = ${cdpDomClickHelperSource()};
    const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const threadAttrMatches = el => {
      const value = String(el.getAttribute('data-app-action-sidebar-thread-id') || '');
      return value === threadId || value === 'local:' + threadId || value.endsWith(':' + threadId);
    };
    const activeMatches = el => Boolean(
      el && threadAttrMatches(el) && (
        el.getAttribute('data-app-action-sidebar-thread-active') === 'true' ||
        el.getAttribute('aria-current') === 'page' ||
        el.getAttribute('aria-selected') === 'true'
      )
    );
    const allThreadRows = () => [...document.querySelectorAll('[data-app-action-sidebar-thread-row],[data-app-action-sidebar-thread-id]')]
      .filter(el => el.getAttribute('role') === 'button' || el.hasAttribute('data-app-action-sidebar-thread-row'));
    const exactRow = () => allThreadRows().find(threadAttrMatches) || null;
    const titleRow = () => {
      if (!wanted) return null;
      return [...document.querySelectorAll('[role="button"],[data-app-action-sidebar-thread-row],button,.group')]
        .filter(el => {
          if (!visible(el)) return false;
          const text = normalize(el.innerText);
          if (!text || !text.includes(wanted)) return false;
          const rect = el.getBoundingClientRect();
          if (rect.x > 340 || rect.width < 120 || rect.height < 20 || rect.height > 96) return false;
          if (/新任务|新对话|搜索|插件|自动化|置顶|项目|任务|对话|展开显示|环境信息|来源|提交或推送|创建拉取请求/.test(text)) return false;
          return true;
        })[0] || null;
    };
    const ensureProjectExpanded = async () => {
      if (!projectLabel || exactRow()) return false;
      const projectRows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[role="button"]')]
        .filter(visible)
        .filter(el => {
          const label = el.getAttribute('data-app-action-sidebar-project-label') || el.getAttribute('aria-label') || normalize(el.innerText);
          return label === projectLabel;
        });
      const projectRow = projectRows[0] || null;
      if (!projectRow) return false;
      if (projectRow.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || projectRow.getAttribute('aria-expanded') === 'false') {
        domClick(projectRow);
        await sleep(280);
      }
      return true;
    };
    const expandVisibleProjectsForUnknownThread = async () => {
      if (projectLabel || exactRow()) return false;
      let changed = false;
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[role="button"]')]
        .filter(visible)
        .filter(el => {
          const label = el.getAttribute('data-app-action-sidebar-project-label') || el.getAttribute('aria-label') || normalize(el.innerText);
          if (!label || /^(任务|对话|置顶|项目|设置|新任务|新对话|搜索|插件|已安排)$/.test(label)) return false;
          return el.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || el.getAttribute('aria-expanded') === 'false';
        });
      for (const projectRow of rows.slice(0, 80)) {
        domClick(projectRow);
        changed = true;
        await sleep(90);
      }
      const moreButtons = [...document.querySelectorAll('button,[role="button"]')]
        .filter(visible)
        .filter(el => /^(展开显示|show more|show all)$/i.test(normalize(el.innerText || el.getAttribute('aria-label') || '')));
      for (const button of moreButtons.slice(0, 30)) {
        domClick(button);
        changed = true;
        await sleep(80);
      }
      if (changed) await sleep(360);
      return changed;
    };
    const sidebarScroller = () => {
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-thread-id],[data-app-action-sidebar-project-row]')].filter(visible);
      const candidates = [...document.querySelectorAll('nav,aside,main,section,div')].filter(el => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        if (rect.left > 560 || rect.width > 620 || rect.height < 180) return false;
        if (el.scrollHeight <= el.clientHeight + 40) return false;
        return rows.some(row => el.contains(row));
      });
      return candidates.sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0] || null;
    };
    const findProjectRow = () => {
      if (!projectLabel) return null;
      return [...document.querySelectorAll('[data-app-action-sidebar-project-row],[role="button"]')]
        .filter(visible)
        .find(el => {
          const label = el.getAttribute('data-app-action-sidebar-project-label') || el.getAttribute('aria-label') || normalize(el.innerText);
          return label === projectLabel || normalize(label).startsWith(projectLabel + ' ') || normalize(label).includes(projectLabel);
        }) || null;
    };
    const searchVisible = async () => {
      let row = exactRow();
      if (!row) {
        await ensureProjectExpanded();
        row = exactRow();
      }
      if (!row) {
        await expandVisibleProjectsForUnknownThread();
        row = exactRow();
      }
      if (!row && !projectLabel) row = titleRow();
      return row;
    };
    const searchWithSidebarScroll = async () => {
      let row = await searchVisible();
      if (row) return row;
      const scroller = sidebarScroller();
      if (!scroller) return null;
      const originalTop = scroller.scrollTop;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const step = Math.max(160, Math.floor(scroller.clientHeight * 0.72));
      const positions = [originalTop, 0];
      for (let top = 0; top <= maxTop + 1; top += step) positions.push(Math.min(maxTop, top));
      positions.push(maxTop);
      const seen = new Set();
      for (const top of positions) {
        const key = Math.round(top);
        if (seen.has(key)) continue;
        seen.add(key);
        scroller.scrollTop = top;
        await sleep(170);
        if (projectLabel) {
          const projectRow = findProjectRow();
          if (projectRow) {
            if (projectRow.getAttribute('data-app-action-sidebar-project-collapsed') === 'true' || projectRow.getAttribute('aria-expanded') === 'false') {
              domClick(projectRow);
              await sleep(280);
            }
          }
        }
        row = await searchVisible();
        if (row) return row;
      }
      scroller.scrollTop = originalTop;
      await sleep(80);
      return null;
    };

    let row = null;
    const findDeadline = Date.now() + 2400;
    while (!row && Date.now() < findDeadline) {
      row = await searchWithSidebarScroll();
      if (!row) await sleep(120);
    }
    if (!row) {
      const knownRows = allThreadRows().map(el => ({
        id: el.getAttribute('data-app-action-sidebar-thread-id') || '',
        active: el.getAttribute('data-app-action-sidebar-thread-active') || '',
        text: normalize(el.innerText).slice(0, 80),
      })).slice(0, 30);
      return { ok: false, reason: '没有在 Codex DOM 中找到目标线程行', threadId, wanted, projectLabel, knownRows };
    }

    const beforeActive = activeMatches(row);
    const beforeActiveId = allThreadRows().find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true')?.getAttribute('data-app-action-sidebar-thread-id') || '';
    if (!beforeActive) domClick(row);

    let activeRow = beforeActive ? row : null;
    const deadline = Date.now() + 2400;
    while (!activeRow && Date.now() < deadline) {
      await sleep(120);
      activeRow = allThreadRows().find(activeMatches) || null;
    }
    if (!activeRow) {
      const afterActiveId = allThreadRows().find(el => el.getAttribute('data-app-action-sidebar-thread-active') === 'true')?.getAttribute('data-app-action-sidebar-thread-id') || '';
      return {
        ok: false,
        reason: 'CDP 已点击目标线程，但 Codex 没有确认切换成功，已中止发送',
        threadId,
        wanted,
        clickedText: normalize(row.innerText).slice(0, 160),
        beforeActiveId,
        afterActiveId,
      };
    }

    const rect = activeRow.getBoundingClientRect();
    return {
      ok: true,
      threadId,
      title: wanted || activeRow.getAttribute('data-app-action-sidebar-thread-title') || '',
      projectLabel,
      alreadyActive: beforeActive,
      activeId: activeRow.getAttribute('data-app-action-sidebar-thread-id') || '',
      clickedText: normalize(activeRow.innerText).slice(0, 160),
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    };
  })()`);
  if (!result || !result.ok) throw new Error(result?.reason || `CDP 切线程失败：${threadId}`);
  lastCodexThreadActivation = { threadId, at: Date.now() };
  const settleMs = options.settleMs ?? (result.alreadyActive ? CODEX_CDP_ACTIVE_THREAD_SETTLE_MS : CODEX_CDP_THREAD_SETTLE_MS);
  await delay(settleMs);
  return result;
  } finally {
    if (sidebarExpandedByUs) await cdpRestoreSidebarCollapsed(client).catch(() => {});
  }
}

async function cdpFocusComposer(client, options = {}) {
  const result = await cdpEvaluate(client, `(async () => {
    const visible = ${cdpVisibleHelperSource()};
    const domClick = ${cdpDomClickHelperSource()};
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    let editor = null;
    const deadline = Date.now() + 2200;
    while (!editor && Date.now() < deadline) {
      editor = [...document.querySelectorAll('.ProseMirror[contenteditable="true"],.ProseMirror')]
        .find(visible) || null;
      if (!editor) await sleep(100);
    }
    if (!editor) return { ok: false, reason: '找不到 Codex 输入框' };
    editor.focus();
    return {
      ok: true,
      activeTag: document.activeElement && document.activeElement.tagName,
      activeClass: document.activeElement ? String(document.activeElement.className || '') : '',
      waitedMs: Math.max(0, 2200 - (deadline - Date.now())),
      text: (editor.innerText || editor.value || '').slice(0, 200),
    };
  })()`);
  if (!result || !result.ok) throw new Error(result?.reason || 'CDP 聚焦 Codex 输入框失败。');
  if (options.clear) {
    await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
    await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 });
    await client.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, modifiers: 0 });
    await client.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8, modifiers: 0 });
    await delay(50);
  }
  return result;
}

async function cdpInsertText(client, text) {
  await client.call('Input.insertText', { text: String(text || '') });
  await delay(80);
  const result = await cdpEvaluate(client, `(() => {
    const visible = ${cdpVisibleHelperSource()};
    const editor = [...document.querySelectorAll('.ProseMirror[contenteditable="true"],.ProseMirror')]
      .find(visible);
    return {
      ok: Boolean(editor),
      text: editor ? (editor.innerText || editor.value || '').slice(0, 500) : '',
      html: editor ? (editor.innerHTML || '').slice(0, 500) : '',
    };
  })()`);
  if (!result || !result.ok) throw new Error('CDP 插入文字后找不到输入框。');
  return result;
}

function attachmentDisplayName(attachment = {}) {
  return String(attachment.name || path.basename(attachment.filePath || '') || 'attachment');
}

function cdpAttachmentSnapshotExpression(attachments = []) {
  return `(() => {
    const visible = ${cdpVisibleHelperSource()};
    const names = ${JSON.stringify(attachments.map(attachmentDisplayName))};
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const normalizeKey = text => normalize(text).toLowerCase();
    const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')].find(visible);
    const root = editor && (editor.closest('form') || editor.closest('[data-testid]') || editor.parentElement);
    const candidates = [...document.querySelectorAll('button,[role="button"],a,div,span,img,svg,[aria-label],[data-testid]')]
      .filter(el => {
        if (!visible(el)) return false;
        const rect = el.getBoundingClientRect();
        if (root) {
          const rootRect = root.getBoundingClientRect();
          if (rect.bottom < rootRect.top - 260 || rect.top > rootRect.bottom + 220) return false;
        }
        return true;
      })
      .map(el => ({
        tag: el.tagName,
        text: normalize(el.innerText || el.getAttribute('aria-label') || el.title || el.alt || '').slice(0, 220),
        aria: el.getAttribute('aria-label') || '',
        title: el.title || '',
        alt: el.alt || '',
        src: el.tagName === 'IMG' ? (el.currentSrc || el.src || '').slice(0, 80) : '',
        cls: String(el.className || '').slice(0, 120),
      }));
    const haystack = candidates.map(item => [item.text, item.aria, item.title, item.alt, item.src, item.cls].join(' ')).join('\\n');
    const haystackKey = normalizeKey(haystack);
    const matchedNames = names.filter(name => name && haystackKey.includes(normalizeKey(name)));
    const likely = candidates.filter(item => /attach|attachment|file|image|upload|preview|remove|删除|移除|附件|文件|图片|照片/i.test([item.text, item.aria, item.title, item.alt, item.src, item.cls].join(' ')));
    return {
      matchedNames,
      likelyCount: likely.length,
      imageCount: candidates.filter(item => item.tag === 'IMG').length,
      sample: likely.slice(0, 20),
      editorText: editor ? normalize(editor.innerText || editor.value || '').slice(0, 200) : '',
    };
  })()`;
}

async function cdpAttachmentSnapshot(client, attachments = []) {
  return cdpEvaluate(client, cdpAttachmentSnapshotExpression(attachments));
}

function cdpAttachmentSnapshotScore(snapshot = {}, attachments = []) {
  const matched = Array.isArray(snapshot.matchedNames) ? snapshot.matchedNames.length : 0;
  const likely = Number(snapshot.likelyCount || 0);
  const images = Number(snapshot.imageCount || 0);
  return matched * 100 + likely * 3 + images;
}

function cdpAttachmentSnapshotIncreased(before = {}, after = {}, attachments = []) {
  const matched = Array.isArray(after?.matchedNames) ? after.matchedNames.length : 0;
  if (matched >= Math.min(attachments.length, 1)) return true;
  if (Number(after?.imageCount || 0) > Number(before?.imageCount || 0)) return true;
  if (Number(after?.likelyCount || 0) > Number(before?.likelyCount || 0)) return true;
  return cdpAttachmentSnapshotScore(after, attachments) > cdpAttachmentSnapshotScore(before, attachments) + 2;
}

async function cdpWaitForAttachmentIncrease(client, before, attachments = [], timeoutMs = 3600) {
  const start = Date.now();
  const beforeScore = cdpAttachmentSnapshotScore(before, attachments);
  let last = null;
  while (Date.now() - start < timeoutMs) {
    await delay(180);
    last = await cdpAttachmentSnapshot(client, attachments);
    const score = cdpAttachmentSnapshotScore(last, attachments);
    if (cdpAttachmentSnapshotIncreased(before, last, attachments)) return { ok: true, snapshot: last, score, beforeScore };
  }
  return { ok: false, snapshot: last, score: cdpAttachmentSnapshotScore(last || {}, attachments), beforeScore };
}

function mimeForCodexFileInjection(attachment = {}) {
  const mime = String(attachment && attachment.mime || '').toLowerCase();
  // Codex Desktop applies a stricter image-input pipeline to File objects with
  // image/* MIME (currently surfacing a 5MB image limit). Codex Mini already
  // enforces its own user-facing limits before this point, so image uploads are
  // intentionally handed to Codex as ordinary local file attachments while
  // preserving the original filename/path for attachment references.
  if (mime.startsWith('image/')) return 'application/octet-stream';
  return mime || 'application/octet-stream';
}

async function cdpInjectAttachmentsByDropOrPaste(client, attachments = [], mode = 'drop') {
  const payloads = attachments.map(attachment => {
    const filePath = attachment.filePath || '';
    return {
      name: attachmentDisplayName(attachment),
      mime: mimeForCodexFileInjection(attachment),
      sourceMime: attachment.mime || '',
      filePath,
      dataBase64: attachment.dataBase64 || fs.readFileSync(filePath).toString('base64'),
    };
  });
  return cdpEvaluate(client, `(async () => {
    const payloads = ${JSON.stringify(payloads)};
    const mode = ${JSON.stringify(mode)};
    const visible = ${cdpVisibleHelperSource()};
    const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')].find(visible);
    if (!editor) return { ok: false, reason: '找不到 Codex 输入框' };
    editor.focus();
    const dataTransfer = new DataTransfer();
    const files = payloads.map(payload => {
      const binary = atob(payload.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], payload.name, { type: payload.mime || 'application/octet-stream' });
      // Codex Desktop treats non-image drops/pastes as local file references.
      // Electron's native File objects expose a real path; synthetic browser File
      // objects do not, so provide the same shape for Codex's composer parser.
      for (const key of ['path', 'fsPath', 'localPath', 'webkitRelativePath']) {
        try { Object.defineProperty(file, key, { value: payload.filePath || payload.name, configurable: true }); } catch {}
      }
      dataTransfer.items.add(file);
      return file;
    });
    const composerRoot = editor.closest('form') || editor.closest('[data-testid]') || editor;
    const portal = document.querySelector('[data-above-composer-portal],#above-composer-portal,[data-above-composer-queue-portal],#above-composer-queue-portal');
    const targets = [...new Set([portal, composerRoot, editor, document.body, document.documentElement, window].filter(Boolean))];
    const fileNames = files.map(file => file.name);
    const sizes = files.map(file => file.size);
    const editorTag = editor.tagName;
    const targetTag = (portal || composerRoot).tagName || 'WINDOW';
    const dispatchWithData = (eventTarget, event) => {
      try { Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true }); } catch {}
      try { Object.defineProperty(event, 'clipboardData', { value: dataTransfer, configurable: true }); } catch {}
      return eventTarget.dispatchEvent(event);
    };
    if (mode === 'paste') {
      const dispatches = [];
      for (const target of targets) {
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dataTransfer });
        try {
          const item = { tag: target.tagName || 'WINDOW' };
          item.accepted = dispatchWithData(target, event);
          item.defaultPrevented = event.defaultPrevented;
          dispatches.push(item);
          if (event.defaultPrevented) break;
        } catch (error) {
          dispatches.push({ tag: target.tagName || 'WINDOW', error: String(error && error.message || error) });
        }
      }
      return { ok: true, mode, count: fileNames.length, fileNames, sizes, targetTag: editorTag, dispatches, defaultPrevented: dispatches.some(item => item.defaultPrevented) };
    }
    const dispatches = [];
    for (const target of targets) {
      for (const type of ['dragenter', 'dragover']) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
        try { dispatches.push({ type, tag: target.tagName || 'WINDOW', accepted: dispatchWithData(target, event), defaultPrevented: event.defaultPrevented }); } catch (error) { dispatches.push({ type, tag: target.tagName || 'WINDOW', error: String(error && error.message || error) }); }
      }
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer });
      try { dispatches.push({ type: 'drop', tag: target.tagName || 'WINDOW', accepted: dispatchWithData(target, drop), defaultPrevented: drop.defaultPrevented }); } catch (error) { dispatches.push({ type: 'drop', tag: target.tagName || 'WINDOW', error: String(error && error.message || error) }); }
      if (drop.defaultPrevented) break;
    }
    return { ok: true, mode, count: fileNames.length, fileNames, sizes, targetTag, dispatches, defaultPrevented: dispatches.some(item => item.defaultPrevented) };
  })()`);
}

async function cdpInjectAttachmentsByNativeDrag(client, attachments = []) {
  const filePaths = attachments.map(item => item.filePath).filter(Boolean);
  if (!filePaths.length) return { ok: false, reason: '没有可拖拽的本机文件路径' };
  const target = await cdpEvaluate(client, `(() => {
    const visible = ${cdpVisibleHelperSource()};
    const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')].find(visible);
    if (!editor) return null;
    const root = editor.closest('form') || editor.closest('[data-testid]') || editor;
    const rect = root.getBoundingClientRect();
    const fallback = editor.getBoundingClientRect();
    const use = rect.width > 0 && rect.height > 0 ? rect : fallback;
    return { x: Math.round(use.left + use.width / 2), y: Math.round(use.top + use.height / 2), tag: root.tagName || editor.tagName };
  })()`);
  if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) return { ok: false, reason: '找不到可拖拽的 Codex 输入区域' };
  const items = attachments.map(item => ({
    mimeType: item.mime || 'application/octet-stream',
    data: attachmentDisplayName(item),
    title: attachmentDisplayName(item),
    baseURL: '',
  }));
  const data = { items, files: filePaths, dragOperationsMask: 1 };
  const common = { x: target.x, y: target.y, data };
  await client.call('Input.dispatchDragEvent', { type: 'dragEnter', ...common });
  await delay(120);
  await client.call('Input.dispatchDragEvent', { type: 'dragOver', ...common });
  await delay(120);
  await client.call('Input.dispatchDragEvent', { type: 'drop', ...common });
  return { ok: true, method: 'native-drag', count: filePaths.length, filePaths, target };
}

async function cdpInjectAttachmentsBySyntheticEvents(client, attachments = []) {
  if (!attachments.length) return { ok: true, skipped: true };
  const attempts = [];
  for (const mode of ['drop', 'paste']) {
    const before = await cdpAttachmentSnapshot(client, attachments);
    const injected = [];
    injected.push(await cdpInjectAttachmentsByDropOrPaste(client, attachments, mode));
    const waited = await cdpWaitForAttachmentIncrease(client, before, attachments);
    attempts.push({ mode, injected, waited });
    if (waited.ok) return { ok: true, method: `synthetic-${mode}`, attempts, snapshot: waited.snapshot };
  }
  return { ok: false, attempts };
}

async function cdpAttachFilesToComposer(client, attachments = []) {
  if (!attachments.length) return { ok: true, skipped: true };
  await cdpFocusComposer(client, { clear: false });
  const hasImageAttachment = attachments.some(item => attachmentKindFromMime(item.mime) === 'image');
  const beforeNative = await cdpAttachmentSnapshot(client, attachments);
  const native = await cdpInjectAttachmentsByNativeDrag(client, attachments).catch(error => ({ ok: false, error: String(error && error.message || error) }));
  if (native.ok) {
    const waited = await cdpWaitForAttachmentIncrease(client, beforeNative, attachments);
    if (waited.ok) return { ok: true, method: 'native-drag', native, snapshot: waited.snapshot };
    native.waited = waited;
  }
  // Image attachments must not fall back to JS synthetic File/DataTransfer: that
  // path is not equivalent to a real file drag and can trigger Codex's 5MB image
  // branch even when the official app accepts the same file via native drag.
  if (hasImageAttachment) {
    const error = new Error('图片没有被 Codex 接受为原生文件拖拽，已停止发送；不会再回退到会触发 5MB 的合成图片事件。');
    error.status = 400;
    error.code = 'CDP_NATIVE_IMAGE_DRAG_FAILED';
    error.details = { native };
    throw error;
  }
  const synthetic = await cdpInjectAttachmentsBySyntheticEvents(client, attachments);
  if (synthetic.ok) return { ...synthetic, nativeAttempt: native };
  const error = new Error('Codex 没有接受 CDP 直塞附件，已停止发送；不会再点击加号或打开文件选择器。');
  error.status = 400;
  error.code = 'CDP_ATTACHMENTS_FAILED';
  error.details = { native, synthetic };
  throw error;
}

async function cdpClickComposerSend(client) {
  const result = await cdpEvaluate(client, `(async () => {
    const visible = ${cdpVisibleHelperSource()};
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const findSendButton = () => {
      const editor = [...document.querySelectorAll('.ProseMirror[contenteditable="true"],.ProseMirror')]
        .filter(visible)
        .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0] || null;
      const root = editor && (editor.closest('form') || editor.closest('[data-testid*="composer"]') || editor.closest('[class*="composer"]') || editor.parentElement);
      const editorRect = editor?.getBoundingClientRect();
      const buttons = editor ? [...document.querySelectorAll('button,[role="button"]')].filter(button => {
        const rect = button.getBoundingClientRect();
        const label = normalize([button.innerText, button.getAttribute('aria-label'), button.title].filter(Boolean).join(' '));
        return visible(button)
          && rect.width <= 64 && rect.height <= 64
          && rect.right >= editorRect.left - 20
          && rect.left <= editorRect.right + 120
          && rect.bottom >= editorRect.bottom - 10
          && rect.top <= editorRect.bottom + 92
          && !/停止|stop|听写|dictat|附件|attach|添加文件|add file|模型|model|权限|permission|目标|target|完全访问|访问/.test(label);
      }) : [];
      const enabledButtons = buttons.filter(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true');
      const describe = button => normalize([button.innerText, button.getAttribute('aria-label'), button.title].filter(Boolean).join(' '));
      const score = button => {
        const rect = button.getBoundingClientRect();
        const label = describe(button);
        let value = 0;
        if (/发送|提交|send|submit/i.test(label)) value += 500;
        if (!label && rect.x > editorRect.x + editorRect.width * 0.82) value += 280;
        if (/停止|stop|附件|attach|添加|add|模型|model|权限|permission/i.test(label)) value -= 500;
        if (rect.left >= editorRect.right - 20) value += 120;
        if (rect.x > editorRect.x + editorRect.width * 0.72) value += 60;
        if (String(button.className || '').includes('opacity-50')) value -= 120;
        value -= Math.abs((rect.y + rect.height / 2) - (editorRect.y + editorRect.height / 2)) / 5;
        return value;
      };
      const ranked = enabledButtons.map(button => ({ button, score: score(button), label: describe(button) })).sort((a, b) => b.score - a.score);
      const best = ranked[0] || null;
      const button = best && best.score > 0 ? best.button : null;
      return {
        button,
        rootFound: Boolean(root),
        buttonCount: buttons.length,
        disabledCount: buttons.length - enabledButtons.length,
        editorText: editor ? normalize(editor.innerText || editor.value || '').slice(0, 120) : '',
        candidates: ranked.slice(0, 8).map(item => {
          const r = item.button.getBoundingClientRect();
          return { label: item.label, score: item.score, cls: String(item.button.className || '').slice(0, 80), rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
        }),
      };
    };
    let last = null;
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      last = findSendButton();
      if (last.button) break;
      await sleep(90);
    }
    if (!last || !last.button) {
      return {
        ok: false,
        reason: '找不到可用发送按钮',
        rootFound: Boolean(last && last.rootFound),
        buttonCount: last ? last.buttonCount : 0,
        disabledCount: last ? last.disabledCount : 0,
        editorText: last ? last.editorText : '',
        candidates: last ? last.candidates : [],
      };
    }
    const sendButton = last.button;
    const rect = sendButton.getBoundingClientRect();
    return {
      ok: true,
      aria: sendButton.getAttribute('aria-label') || '',
      editorCleared: false,
      candidates: last.candidates,
      waitedMs: Math.max(0, 1800 - (deadline - Date.now())),
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    };
  })()`);
  if (!result || !result.ok) throw new Error(result?.reason || 'CDP 点击发送按钮失败。');
  if (result.rect) {
    const x = Number(result.rect.x) + Number(result.rect.w) / 2;
    const y = Number(result.rect.y) + Number(result.rect.h) / 2;
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }
  await delay(CODEX_COMMAND_SETTLE_MS);
  return result;
}

async function cdpSubmitComposerByEnter(client) {
  await client.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    modifiers: 0,
  });
  await client.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    modifiers: 0,
  });
  const validation = await cdpEvaluate(client, `(async () => {
    const visible = ${cdpVisibleHelperSource()};
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    for (let attempt = 0; attempt < 24; attempt += 1) {
      await sleep(100);
      const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')]
        .filter(visible)
        .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0] || null;
      const text = editor ? normalize(editor.innerText || editor.value || '') : '';
      if (!text) return { ok: true, editorCleared: true };
    }
    return { ok: false, reason: '按 Enter 后输入框未清空，未确认消息提交成功' };
  })()`);
  // The Codex desktop can accept the Enter submit and then briefly detach/re-render
  // the composer while the assistant run starts. Treat a post-submit validation
  // miss as a soft warning; otherwise the web/mobile side may show a false CDP
  // error even though the desktop already received and is processing the message.
  if (!validation?.ok) {
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ok: true, method: 'enter', confirmed: false, warning: validation?.reason || '按 Enter 后未能二次确认输入框状态' };
  }
  await delay(CODEX_COMMAND_SETTLE_MS);
  return { ok: true, method: 'enter', confirmed: true, ...validation };
}

async function cdpSendTextToCodex(text, threadId = '', options = {}) {
  const attachments = Array.isArray(options.attachments) ? options.attachments : [];
  return withCodexCdp(async client => {
    await cdpReturnToMainApp(client);
    let selected = { ok: true, skipped: true };
    if (threadId) {
      const active = await cdpReadActiveThreadFast(client).catch(error => ({ ok: false, error: String(error && error.message || error) }));
      if (active.ok && normalizeCodexDomThreadId(active.activeThreadId) === normalizeCodexDomThreadId(threadId)) {
        lastCodexThreadActivation = { threadId, at: Date.now() };
        selected = {
          ok: true,
          method: 'cdp-active-thread-fast-path',
          threadId,
          alreadyActive: true,
          fastPath: true,
          activeId: active.rawActiveThreadId || active.activeThreadId,
          activeThreadText: active.activeThreadText || '',
        };
        await delay(options.settleMs ?? CODEX_CDP_ACTIVE_THREAD_SETTLE_MS);
      } else {
        selected = await cdpClickThread(client, threadId, { settleMs: options.settleMs });
      }
    }
    await cdpFocusComposer(client, { clear: true });
    const attached = attachments.length ? await cdpAttachFilesToComposer(client, attachments) : { ok: true, skipped: true };
    if (text) await cdpInsertText(client, text);
    const sent = (attachments.length || options.submitByEnter) ? await cdpSubmitComposerByEnter(client) : await cdpClickComposerSend(client);
    return { ok: true, method: 'cdp', selected, attached, sent };
  });
}

async function cdpReturnToMainApp(client) {
  const result = await cdpEvaluate(client, `(() => {
    const visible = ${cdpVisibleHelperSource()};
    const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
    const button = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(item => {
      const label = normalize([item.innerText, item.getAttribute('aria-label'), item.title].filter(Boolean).join(' '));
      if (!/^(返回应用|back to app)$/i.test(label)) return false;
      const rect = item.getBoundingClientRect();
      return rect.x < 260 && rect.y < 140;
    });
    if (!button) return { ok: true, changed: false };
    button.click();
    return { ok: true, changed: true };
  })()`);
  if (result?.changed) await delay(500);
  return result;
}

async function cdpRemoteProjectWizardStep({ action = 'open', remoteAlias = '', remotePath = '', hostAliases = [] } = {}) {
  return withCodexCdp(async client => {
    if (action === 'open') {
      await cdpReturnToMainApp(client);
      await cdpExpandSidebarForRead(client).catch(() => false);
    }
    const result = await cdpEvaluate(client, `(async () => {
      const action = ${jsLiteral(action)};
      const requestedHost = ${jsLiteral(remoteAlias)};
      const requestedPath = ${jsLiteral(remotePath)};
      const knownHosts = ${JSON.stringify(hostAliases)};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const textOf = el => normalize([
        el?.innerText,
        el?.textContent,
        el?.getAttribute?.('aria-label'),
        el?.title,
      ].filter(Boolean).join(' '));
      const controls = (root = document) => [...root.querySelectorAll('button,a,[role="button"],[role="radio"],[role="option"],[role="menuitem"],input')]
        .filter(visible);
      const waitFor = async (fn, timeout = 9000, interval = 120) => {
        const deadline = Date.now() + timeout;
        let value = null;
        while (Date.now() < deadline) {
          value = fn();
          if (value) return value;
          await sleep(interval);
        }
        return null;
      };
      const findDialog = () => [...document.querySelectorAll('[role="dialog"]')].filter(visible)
        .find(el => /New remote project|新建远程项目/i.test(textOf(el))) || null;
      const hostFromText = text => {
        const normalized = normalize(text);
        const words = normalized.split(/\\s+/).filter(Boolean);
        return [...knownHosts].sort((a, b) => b.length - a.length).find(alias => {
          if (words.includes(alias)) return true;
          const compact = normalized.replace(/\\s+/g, '');
          return compact === alias || compact === alias.repeat(2) || compact === alias.repeat(3) || compact === alias.repeat(4);
        }) || '';
      };
      const findHostButton = dialog => controls(dialog).find(el => el.tagName === 'BUTTON' && hostFromText(textOf(el)))
        || controls(dialog).find(el => el.tagName === 'BUTTON' && /A40|L40|远程主机|remote host/i.test(textOf(el)));
      const findPathInput = dialog => controls(dialog).find(el => el.tagName === 'INPUT' && /文件夹|路径|folder|path/i.test(textOf(el)))
        || controls(dialog).find(el => el.tagName === 'INPUT');
      const readState = dialog => {
        const hostButton = findHostButton(dialog);
        const pathInput = findPathInput(dialog);
        const submit = controls(dialog).find(el => /^(添加项目|Add project)(\\s+\\1)?$/i.test(textOf(el)));
        return {
          ok: true,
          action,
          open: true,
          selectedHost: hostFromText(textOf(hostButton)) || normalize(hostButton?.innerText || ''),
          path: String(pathInput?.value || '').trim(),
          canAdd: Boolean(submit && !submit.disabled && submit.getAttribute('aria-disabled') !== 'true'),
          dialogText: textOf(dialog).slice(0, 800),
        };
      };
      const ensureDialog = async () => {
        let dialog = findDialog();
        if (dialog) return dialog;
        const addProject = controls().find(el => /添加新项目|Add new project/i.test(textOf(el)));
        if (!addProject) return null;
        domClick(addProject);
        const createDialog = await waitFor(() => [...document.querySelectorAll('[role="dialog"]')].filter(visible)
          .find(el => /创建项目|Create project/i.test(textOf(el))), 7000);
        if (!createDialog) return null;
        const remoteRadio = controls(createDialog).find(el => el.getAttribute('role') === 'radio' && /远程|Remote/i.test(textOf(el)));
        if (!remoteRadio) return null;
        domClick(remoteRadio);
        await sleep(350);
        const next = controls(createDialog).find(el => /下一步|Next/i.test(textOf(el)));
        if (!next) return null;
        domClick(next);
        dialog = await waitFor(findDialog, 9000);
        return dialog;
      };
      const selectHost = async (dialog, alias) => {
        if (!alias) return { ok: true, dialog };
        let hostButton = findHostButton(dialog);
        if (!hostButton) return { ok: false, reason: '远程项目窗口中找不到主机下拉框' };
        if (hostFromText(textOf(hostButton)) !== alias) {
          domClick(hostButton);
          const option = await waitFor(() => controls().find(el => {
            const role = el.getAttribute('role');
            return (role === 'menuitem' || role === 'option') && hostFromText(textOf(el)) === alias;
          }), 6000);
          if (!option) {
            return {
              ok: false,
              reason: '桌面 Codex 的远程主机列表中找不到目标主机',
              requestedHost: alias,
              options: controls().filter(el => ['menuitem', 'option'].includes(el.getAttribute('role'))).map(textOf),
            };
          }
          domClick(option);
          await sleep(850);
          dialog = findDialog() || dialog;
          hostButton = findHostButton(dialog);
        }
        if (hostFromText(textOf(hostButton)) !== alias) {
          return { ok: false, reason: '桌面 Codex 未切换到目标远程主机', requestedHost: alias, actualHost: hostFromText(textOf(hostButton)) || textOf(hostButton) };
        }
        return { ok: true, dialog };
      };
      const setPath = async (dialog, value) => {
        if (!value) return { ok: true, dialog };
        const input = findPathInput(dialog);
        if (!input) return { ok: false, reason: '远程项目窗口中找不到文件夹路径输入框' };
        if (String(input.value || '').trim() !== value) {
          input.focus();
          input.select?.();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(input, value);
          else input.value = value;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(900);
        }
        const currentDialog = findDialog() || dialog;
        const currentInput = findPathInput(currentDialog);
        if (String(currentInput?.value || '').trim() !== value) {
          return { ok: false, reason: '桌面 Codex 的文件夹路径未同步', requestedPath: value, actualPath: String(currentInput?.value || '').trim() };
        }
        return { ok: true, dialog: currentDialog };
      };

      if (action === 'cancel') {
        const dialog = findDialog();
        if (!dialog) return { ok: true, action, open: false, alreadyClosed: true };
        const cancel = controls(dialog).find(el => /^(取消|Cancel)(\\s+\\1)?$/i.test(textOf(el)))
          || controls(dialog).find(el => /^(关闭|Close)(\\s+\\1)?$/i.test(textOf(el)));
        if (cancel) domClick(cancel);
        else {
          const close = controls(dialog).find(el => /关闭|Close/i.test(textOf(el)));
          if (close) domClick(close);
        }
        const closed = await waitFor(() => !findDialog(), 5000);
        return { ok: Boolean(closed), action, open: !closed, reason: closed ? '' : '桌面 Codex 的远程项目窗口未关闭' };
      }

      let dialog = await ensureDialog();
      if (!dialog) return { ok: false, action, reason: '无法在当前 Codex Desktop 窗口打开“New remote project”' };
      if (action === 'open') return readState(dialog);

      const hostResult = await selectHost(dialog, requestedHost);
      if (!hostResult.ok) return { ...hostResult, action };
      dialog = hostResult.dialog;
      const pathResult = await setPath(dialog, requestedPath);
      if (!pathResult.ok) return { ...pathResult, action };
      dialog = pathResult.dialog;

      if (action !== 'add') return readState(dialog);
      const submit = await waitFor(() => {
        const current = findDialog() || dialog;
        return controls(current).find(el => {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
          return /^(添加项目|Add project)(\\s+\\1)?$/i.test(textOf(el));
        });
      }, 12000, 180);
      if (!submit) return { ...readState(findDialog() || dialog), ok: false, action, reason: '远程路径未通过 Codex 校验，“添加项目”按钮仍不可用' };
      domClick(submit);
      const closed = await waitFor(() => !findDialog(), 15000, 200);
      if (!closed) return { ...readState(findDialog() || dialog), ok: false, action, reason: '点击“添加项目”后桌面窗口未关闭' };
      return {
        ok: true,
        action,
        open: false,
        selectedHost: requestedHost,
        path: requestedPath,
        projectName: requestedPath.split('/').filter(Boolean).pop() || requestedPath,
      };
    })()`, 60000);
    invalidateCdpReadMicroCache();
    return result;
  });
}

async function cdpRegisterRemoteProjectViaProjectWizard({ remoteAlias, remotePath } = {}) {
  const alreadyPersisted = findCodexGlobalRemoteProject({ remoteAlias, remotePath });
  if (alreadyPersisted) {
    return {
      ok: true,
      stage: 'already-registered',
      method: 'codex-global-state-existing',
      stateFile: alreadyPersisted.stateFile,
      created: false,
      alreadyRegistered: true,
      remoteAlias,
      remoteHostId: alreadyPersisted.hostId,
      remotePath,
      projectName: alreadyPersisted.project.label || path.posix.basename(remotePath) || remoteAlias,
      projectId: alreadyPersisted.project.id || '',
      verified: true,
    };
  }
  const uiResult = await withCodexCdp(async client => {
    await cdpReturnToMainApp(client);
    await cdpExpandSidebarForRead(client).catch(() => false);
    try {
      return await cdpEvaluate(client, `(async () => {
        const remoteAlias = ${jsLiteral(remoteAlias)};
        const remotePath = ${jsLiteral(remotePath)};
        const visible = ${cdpVisibleHelperSource()};
        const domClick = ${cdpDomClickHelperSource()};
        const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const textOf = el => normalize([
          el?.innerText,
          el?.textContent,
          el?.getAttribute?.('aria-label'),
          el?.title,
        ].filter(Boolean).join(' '));
        const controls = (root = document) => [...root.querySelectorAll('button,a,[role="button"],[role="radio"],[role="option"],[role="menuitem"],input')]
          .filter(visible);
        const waitFor = async (fn, timeout = 8000, interval = 120) => {
          const deadline = Date.now() + timeout;
          let value = null;
          while (Date.now() < deadline) {
            value = fn();
            if (value) return value;
            await sleep(interval);
          }
          return null;
        };
        const stage = { value: 'close-existing-dialogs' };
        for (let i = 0; i < 5; i += 1) {
          const close = controls().find(el => /^(关闭|Close|取消|Cancel)$/.test(textOf(el)));
          if (!close) break;
          close.click();
          await sleep(260);
        }

        stage.value = 'open-create-project-dialog';
        const addProject = controls().find(el => /添加新项目|Add new project/i.test(textOf(el)));
        if (!addProject) return { ok: false, stage: stage.value, reason: '主界面找不到“添加新项目”按钮', controls: controls().map(textOf).slice(0, 80) };
        addProject.click();
        const createDialog = await waitFor(() => [...document.querySelectorAll('[role="dialog"]')].filter(visible)
          .find(el => /创建项目|Create project/i.test(textOf(el))), 7000);
        if (!createDialog) return { ok: false, stage: stage.value, reason: '“创建项目”窗口没有打开', body: textOf(document.body).slice(0, 1000) };

        stage.value = 'choose-remote-existing-folder';
        const remoteRadio = controls(createDialog).find(el => el.getAttribute('role') === 'radio' && /远程|Remote/i.test(textOf(el)));
        if (!remoteRadio) return { ok: false, stage: stage.value, reason: '创建项目窗口中找不到“远程”选项', controls: controls(createDialog).map(el => ({ text: textOf(el), role: el.getAttribute('role') || '' })) };
        remoteRadio.click();
        await sleep(420);
        const next = controls(createDialog).find(el => /下一步|Next/i.test(textOf(el)));
        if (!next) return { ok: false, stage: stage.value, reason: '创建项目窗口中找不到“下一步”按钮' };
        next.click();

        stage.value = 'open-new-remote-project-dialog';
        const dialog = await waitFor(() => [...document.querySelectorAll('[role="dialog"]')].filter(visible)
          .find(el => /New remote project|新建远程项目/i.test(textOf(el))), 9000);
        if (!dialog) return { ok: false, stage: stage.value, reason: '“New remote project”窗口没有打开', body: textOf(document.body).slice(0, 1200) };

        stage.value = 'select-remote-host';
        const hostButton = controls(dialog).find(el => el.tagName === 'BUTTON' && /^(A40|L40|L40_via_A40)(\\s+\\1)?$/i.test(textOf(el)))
          || controls(dialog).find(el => el.tagName === 'BUTTON' && /A40|L40/.test(textOf(el)));
        if (!hostButton) return { ok: false, stage: stage.value, reason: '远程项目窗口中找不到主机下拉按钮', controls: controls(dialog).map(textOf).slice(0, 40) };
        const hostTextMatches = text => {
          const value = normalize(text);
          return value === remoteAlias || value.replace(/\\s+/g, '') === remoteAlias + remoteAlias;
        };
        if (!hostTextMatches(textOf(hostButton))) {
          domClick(hostButton);
          const hostOption = await waitFor(() => controls().find(el => el.getAttribute('role') === 'menuitem'
            && hostTextMatches(textOf(el))), 5000);
          if (!hostOption) return { ok: false, stage: stage.value, reason: '主机菜单中找不到目标远程主机', remoteAlias, options: controls().filter(el => el.getAttribute('role') === 'menuitem').map(textOf) };
          domClick(hostOption);
          await sleep(900);
        }

        stage.value = 'fill-remote-path';
        const refreshedDialog = [...document.querySelectorAll('[role="dialog"]')].filter(visible)
          .find(el => /New remote project|新建远程项目/i.test(textOf(el))) || dialog;
        const pathInput = controls(refreshedDialog).find(el => el.tagName === 'INPUT' && /文件夹|路径|folder|path/i.test(textOf(el)))
          || controls(refreshedDialog).find(el => el.tagName === 'INPUT');
        if (!pathInput) return { ok: false, stage: stage.value, reason: '找不到远程文件夹路径输入框', dialogText: textOf(refreshedDialog).slice(0, 800) };
        pathInput.focus();
        pathInput.select?.();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(pathInput, remotePath);
        else pathInput.value = remotePath;
        pathInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: remotePath }));
        pathInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(1100);

        stage.value = 'submit-project';
        const submitDialog = [...document.querySelectorAll('[role="dialog"]')].filter(visible)
          .find(el => /New remote project|新建远程项目/i.test(textOf(el))) || refreshedDialog;
        const submit = await waitFor(() => controls(submitDialog).find(el => {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
          return /^(添加项目|Add project)(\\s+\\1)?$/i.test(textOf(el));
        }), 12000, 180);
        if (!submit) return { ok: false, stage: stage.value, reason: '远程路径未通过 Codex 校验，添加按钮仍不可用', remoteAlias, remotePath, dialogText: textOf(submitDialog).slice(0, 1000) };
        submit.click();
        const closed = await waitFor(() => !document.body.contains(submitDialog) || !visible(submitDialog), 15000, 200);
        if (!closed) return { ok: false, stage: stage.value, reason: '点击添加项目后窗口未关闭', dialogText: textOf(submitDialog).slice(0, 1000) };
        return { ok: true, stage: 'completed', remoteAlias, remotePath, projectName: remotePath.split('/').filter(Boolean).pop() || remotePath };
      })()`, 90000);
    } finally {
      invalidateCdpReadMicroCache();
    }
  });
  if (!uiResult?.ok) {
    const error = new Error(uiResult?.reason || 'Codex Desktop 添加远程项目失败。');
    error.status = 500;
    error.code = 'REMOTE_PROJECT_CDP_FAILED';
    error.details = uiResult;
    throw error;
  }
  const persisted = await waitForCodexGlobalRemoteProject({ remoteAlias, remotePath }, 15000);
  if (!persisted) {
    const error = new Error(`Codex Desktop 未保存目标项目：${remoteAlias} ${remotePath}`);
    error.status = 500;
    error.code = 'REMOTE_PROJECT_NOT_PERSISTED';
    error.details = { remoteAlias, remotePath, uiResult };
    throw error;
  }
  return {
    ...uiResult,
    method: 'codex-desktop-project-wizard',
    stateFile: persisted.stateFile,
    created: true,
    alreadyRegistered: false,
    remoteAlias,
    remoteHostId: persisted.hostId,
    remotePath,
    projectName: persisted.project.label || path.posix.basename(remotePath) || remoteAlias,
    projectId: persisted.project.id || '',
    verified: true,
  };
}

async function cdpRegisterRemoteProject(target = {}) {
  const remoteAlias = String(target.remoteAlias || '').trim();
  const remotePath = String(target.remotePath || '').trim();
  if (!remoteAlias || !remotePath) {
    const error = new Error('缺少远程主机或项目路径。');
    error.status = 400;
    error.code = 'REMOTE_PROJECT_TARGET_INVALID';
    throw error;
  }
  return cdpRegisterRemoteProjectViaProjectWizard({ remoteAlias, remotePath });
  const directRegistered = registerCodexGlobalRemoteProject({ remoteAlias, remotePath });
  await cdpReloadCodexAfterRemoteProjectStateMutation();
  const persistedDirect = await waitForCodexGlobalRemoteProject({ remoteAlias, remotePath }, 12000);
  if (!persistedDirect) {
    const error = new Error(`Codex Desktop 未保存目标项目：${remoteAlias} ${remotePath}`);
    error.status = 500;
    error.code = 'REMOTE_PROJECT_NOT_PERSISTED';
    error.details = { remoteAlias, remotePath, directRegistered };
    throw error;
  }
  const visibleDirect = await withCodexCdp(async client => {
    await cdpReturnToMainApp(client).catch(() => {});
    await cdpExpandSidebarForRead(client).catch(() => false);
    return cdpEvaluate(client, `(() => {
      const projectName = ${jsLiteral(persistedDirect.project.label || path.posix.basename(remotePath) || remotePath)};
      const remoteAlias = ${jsLiteral(remoteAlias)};
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const rows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label],[data-app-action-sidebar-project-path]')];
      const candidates = rows.map(row => {
        const container = row.hasAttribute('data-app-action-sidebar-project-row')
          ? row
          : row.closest('[data-app-action-sidebar-project-row]') || row.parentElement;
        const text = normalize(container?.innerText || container?.textContent || '');
        const label = normalize(
          row.getAttribute('data-app-action-sidebar-project-label')
          || container?.getAttribute?.('data-app-action-sidebar-project-label')
          || text
        );
        return { text, label, visible: visible(container), exactProject: label.includes(projectName) || text.includes(projectName), exactHost: label.includes(remoteAlias) || text.includes(remoteAlias) };
      }).filter(item => item.visible && item.exactProject && item.exactHost);
      return { ok: candidates.length > 0, projectName, remoteAlias, candidates: candidates.slice(0, 6) };
    })()`);
  }).catch(error => ({ ok: false, reason: error.message || String(error) }));
  if (!visibleDirect?.ok) {
    const error = new Error(`Codex Desktop 侧栏未显示目标项目：${remoteAlias} ${persistedDirect.project.label || path.posix.basename(remotePath)}`);
    error.status = 500;
    error.code = 'REMOTE_PROJECT_NOT_VISIBLE';
    error.details = { remoteAlias, remotePath, directRegistered, persisted: persistedDirect, visible: visibleDirect };
    throw error;
  }
  return {
    ...directRegistered,
    method: 'codex-global-state-verified',
    stateFile: persistedDirect.stateFile,
    created: directRegistered.created,
    alreadyRegistered: !directRegistered.created,
    remoteAlias,
    remoteHostId: persistedDirect.hostId,
    remotePath,
    projectName: persistedDirect.project.label || path.posix.basename(remotePath) || remoteAlias,
    projectId: persistedDirect.project.id || directRegistered.projectId || '',
    verified: true,
    visible: visibleDirect,
  };
  const uiResult = await withCodexCdp(async client => {
    await cdpReturnToMainApp(client);
    await cdpExpandSidebarForRead(client).catch(() => false);
    const activeBefore = await cdpReadActiveThreadFast(client).catch(() => ({ ok: false, activeThreadId: '' }));
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Control', code: 'ControlLeft', modifiers: 2,
      windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17,
    }).catch(() => {});
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyDown', key: ',', code: 'Comma', modifiers: 2,
      windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188,
    }).catch(() => {});
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ',', code: 'Comma', modifiers: 2,
      windowsVirtualKeyCode: 188, nativeVirtualKeyCode: 188,
    }).catch(() => {});
    await client.call('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Control', code: 'ControlLeft', modifiers: 0,
      windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17,
    }).catch(() => {});
    await delay(650);
    const clickNativeRect = async rect => {
      if (!rect || !Number.isFinite(Number(rect.x)) || !Number.isFinite(Number(rect.y))) return false;
      const x = Number(rect.x) + Math.max(1, Number(rect.w) / 2);
      const y = Number(rect.y) + Math.max(1, Number(rect.h) / 2);
      await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      return true;
    };
    const settingsEntry = async () => cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const rectOf = el => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
      };
      const controls = [...document.querySelectorAll('button,a,[role="button"],[role="menuitem"]')].filter(visible);
      const back = controls.find(el => /^(返回应用|back to app)$/i.test(normalize(el.innerText || el.getAttribute('aria-label'))));
      if (back) return { page: 'settings' };
      const menu = controls.find(el => el.getAttribute('role') === 'menuitem'
        && /^(设置|settings)(?:\\s|$)/i.test(normalize(el.innerText || el.textContent)));
      if (menu) return { page: 'menu', rect: rectOf(menu) };
      const account = controls.find(el => /打开设置|open settings/i.test(normalize(el.getAttribute('aria-label') || '')));
      return account ? { page: 'main', rect: rectOf(account) } : { page: 'missing' };
    })()`);
    let entry = await settingsEntry();
    if (entry?.page === 'main' && await clickNativeRect(entry.rect)) {
      await delay(420);
      entry = await settingsEntry();
    }
    if (entry?.page === 'menu' && await clickNativeRect(entry.rect)) await delay(720);
    let result = null;
    try {
      result = await cdpEvaluate(client, `(async () => {
        const remoteAlias = ${jsLiteral(remoteAlias)};
        const remotePath = ${jsLiteral(remotePath)};
        const visible = ${cdpVisibleHelperSource()};
        const domClick = ${cdpDomClickHelperSource()};
        const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        const clickable = el => {
          if (!el) return null;
          if (el.matches?.('button,a,[role="button"],[role="menuitem"],[role="option"]')) return el;
          return el.closest?.('button,a,[role="button"],[role="menuitem"],[role="option"]') || el;
        };
        const allClickable = (root = document) => [...root.querySelectorAll('button,a,[role="button"],[role="menuitem"],[role="option"]')].filter(visible);
        const textOf = el => normalize([el?.innerText, el?.textContent, el?.getAttribute?.('aria-label'), el?.title].filter(Boolean).join(' '));
        const exact = (values, root = document) => {
          const wanted = values.map(value => String(value).toLowerCase());
          return allClickable(root).find(el => wanted.includes(textOf(el).toLowerCase())) || null;
        };
        const waitFor = async (fn, timeout = 6500, interval = 100) => {
          const deadline = Date.now() + timeout;
          let value = null;
          while (Date.now() < deadline) {
            value = fn();
            if (value) return value;
            await sleep(interval);
          }
          return null;
        };
        const stage = { value: 'open-settings' };
        let backButton = exact(['返回应用', 'Back to app']);
        if (!backButton) {
          const findSettingsMenuItem = () => allClickable().find(el => {
            const text = textOf(el);
            const role = el.getAttribute('role') || '';
            return (role === 'menuitem' || el.closest('[role="menu"]'))
              && /^(设置|settings)(?:\s|$)/i.test(text);
          }) || null;
          let settingsMenuItem = findSettingsMenuItem();
          const settingsButton = settingsMenuItem ? null : allClickable().map(el => {
            const label = textOf(el);
            const lower = label.toLowerCase();
            const rect = el.getBoundingClientRect();
            const html = String(el.outerHTML || '').toLowerCase();
            const aria = String(el.getAttribute?.('aria-label') || '').toLowerCase();
            const inSidebar = rect.left < 430;
            const inTopRight = rect.top < 170 && rect.left > window.innerWidth - 160 && rect.width <= 80 && rect.height <= 80;
            let score = 0;
            if (/打开设置|open settings/i.test(aria)) score += 800;
            if ((inSidebar || inTopRight) && /打开设置|open settings/i.test(label)) score += 500;
            if ((inSidebar || inTopRight) && /^(设置|settings)$/i.test(label)) score += 250;
            if ((inSidebar || inTopRight) && (/设置|settings|preferences/i.test(label) || /settings|preferences/.test(aria))) score += 180;
            if ((inSidebar || inTopRight) && /gear|cog|settings|preferences/.test(html)) score += 80;
            if (inSidebar && /workspace|account|profile|账户|个人资料/i.test(label)) score += 50;
            if (inSidebar) score += 40;
            if (rect.top > window.innerHeight - 180 && inSidebar) score += 80;
            if (inTopRight) score += 60;
            return { el, score, rect, label, aria };
          }).filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score || b.rect.top - a.rect.top || a.rect.left - b.rect.left)[0]?.el || null;
          if (!settingsButton && !settingsMenuItem) {
            return {
              ok: false,
              stage: stage.value,
              reason: '找不到 Codex Desktop 设置按钮',
              controls: allClickable().map(el => {
                const rect = el.getBoundingClientRect();
                return { text: textOf(el) || String(el.outerHTML || '').slice(0, 120), left: Math.round(rect.left), top: Math.round(rect.top) };
              }).slice(0, 60),
            };
          }
          if (settingsButton) {
            settingsButton.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            await sleep(120);
            settingsButton.click();
            backButton = await waitFor(() => exact(['返回应用', 'Back to app']), 900, 100);
          }
          if (!backButton) {
            settingsMenuItem = settingsMenuItem || await waitFor(findSettingsMenuItem, 3500, 100);
            if (!settingsMenuItem) {
              return {
                ok: false,
                stage: stage.value,
                reason: '账户菜单中找不到“设置”入口',
                settingsButton: settingsButton ? textOf(settingsButton) : '',
                controls: allClickable().map(el => ({ text: textOf(el), role: el.getAttribute('role') || '' }))
                  .filter(item => /设置|settings|个人|profile|账户|account/i.test(item.text)).slice(-30),
              };
            }
            settingsMenuItem.click();
            backButton = await waitFor(() => exact(['返回应用', 'Back to app']), 12000, 120);
          }
        }
        if (!backButton) return { ok: false, stage: stage.value, reason: 'Codex Desktop 设置页没有打开' };

        stage.value = 'select-environment-scope';
        let scopeButton = allClickable().find(el => {
          const text = textOf(el);
          const rect = el.getBoundingClientRect();
          return rect.left < 320 && rect.top < 150 && (text === remoteAlias || /^(所有设置|All settings)$/i.test(text));
        }) || null;
        if (scopeButton && textOf(scopeButton) !== remoteAlias) {
          scopeButton.click();
          const hostOption = await waitFor(() => exact([remoteAlias]), 3500);
          if (!hostOption) return { ok: false, stage: stage.value, reason: '设置环境列表中找不到远程主机', remoteAlias };
          hostOption.click();
          await sleep(500);
        } else if (!scopeButton) {
          const hostAlreadyVisible = [...document.querySelectorAll('*')].filter(visible).some(el => {
            const rect = el.getBoundingClientRect();
            return rect.left < 240 && rect.top < 150 && normalize(el.textContent) === remoteAlias;
          });
          if (!hostAlreadyVisible) return { ok: false, stage: stage.value, reason: '找不到设置环境选择器', remoteAlias };
        }

        stage.value = 'open-environment-page';
        const environmentItem = exact(['环境', 'Environment']);
        if (!environmentItem) return { ok: false, stage: stage.value, reason: '找不到“环境”设置项' };
        environmentItem.click();
        const addProjectButton = await waitFor(() => {
          const candidates = allClickable().filter(el => /^(添加项目|Add project)$/i.test(textOf(el)));
          return candidates.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0] || null;
        }, 6500);
        if (!addProjectButton) return { ok: false, stage: stage.value, reason: '环境页面中找不到“添加项目”按钮' };

        stage.value = 'open-new-remote-project';
        addProjectButton.click();
        const dialog = await waitFor(() => [...document.querySelectorAll('[role="dialog"]')].filter(visible).find(el => {
          const text = normalize(el.innerText || el.textContent);
          return /New remote project|新建远程项目/i.test(text);
        }), 6500);
        if (!dialog) return { ok: false, stage: stage.value, reason: '“New remote project”窗口没有打开' };

        stage.value = 'select-remote-host';
        const hostControl = allClickable(dialog).find(el => {
          const text = textOf(el);
          return text === remoteAlias || /远程主机|remote host/i.test(text);
        }) || null;
        if (hostControl && textOf(hostControl) !== remoteAlias) {
          hostControl.click();
          const hostOption = await waitFor(() => exact([remoteAlias]), 3000);
          if (!hostOption) return { ok: false, stage: stage.value, reason: '远程项目窗口中找不到指定主机', remoteAlias };
          hostOption.click();
          await sleep(280);
        }

        stage.value = 'fill-remote-path';
        const pathInput = [...dialog.querySelectorAll('input')].filter(visible).find(input => {
          const label = normalize([input.getAttribute('aria-label'), input.placeholder].filter(Boolean).join(' '));
          return /文件夹|路径|folder|path/i.test(label);
        }) || [...dialog.querySelectorAll('input')].filter(visible).find(input => input.type !== 'search') || null;
        if (!pathInput) return { ok: false, stage: stage.value, reason: '找不到远程文件夹路径输入框' };
        pathInput.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(pathInput, remotePath);
        else pathInput.value = remotePath;
        pathInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: remotePath }));
        pathInput.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(450);

        stage.value = 'submit-project';
        const submit = await waitFor(() => allClickable(dialog).find(el => {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
          return /^(添加项目|Add project)$/i.test(textOf(el));
        }), 12000, 180);
        if (!submit) {
          return {
            ok: false,
            stage: stage.value,
            reason: '远程路径未通过 Codex 校验，添加按钮仍不可用',
            remotePath,
            dialogText: normalize(dialog.innerText || dialog.textContent).slice(0, 500),
          };
        }
        submit.click();
        const closed = await waitFor(() => !document.body.contains(dialog) || !visible(dialog), 12000, 180);
        if (!closed) {
          const dialogText = normalize(dialog.innerText || dialog.textContent).slice(0, 600);
          return { ok: false, stage: stage.value, reason: 'Codex 没有完成远程项目注册', remotePath, dialogText };
        }
        stage.value = 'verify-project-added';
        const projectName = remotePath.split('/').filter(Boolean).pop() || remotePath;
        const verified = await waitFor(() => {
          const rows = [...document.querySelectorAll('*')].filter(visible).map(el => normalize(el.innerText || el.textContent)).filter(Boolean);
          return rows.some(text => text === projectName || text.includes(projectName));
        }, 8000, 250);
        if (!verified) {
          return {
            ok: false,
            stage: stage.value,
            reason: 'Codex Desktop 未确认添加项目：' + projectName,
            remotePath,
            projectName,
            pageText: normalize(document.body.innerText || document.body.textContent).slice(0, 1000),
          };
        }
        await sleep(500);
        return { ok: true, stage: 'completed', remoteAlias, remotePath, projectName };
      })()`);
      if (!result?.ok) {
        const error = new Error(result?.reason || 'Codex Desktop 添加远程项目失败。');
        error.status = 500;
        error.code = 'REMOTE_PROJECT_CDP_FAILED';
        error.details = result;
        throw error;
      }
      return result;
    } finally {
      await client.call('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      }).catch(() => {});
      await client.call('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
      }).catch(() => {});
      await cdpReturnToMainApp(client).catch(() => {});
      invalidateCdpReadMicroCache();
    }
  });
  const persisted = await waitForCodexGlobalRemoteProject({ remoteAlias, remotePath }, 15000);
  if (!persisted) {
    const error = new Error(`Codex Desktop 未保存目标项目：${remoteAlias} ${remotePath}`);
    error.status = 500;
    error.code = 'REMOTE_PROJECT_NOT_PERSISTED';
    error.details = { remoteAlias, remotePath, uiResult };
    throw error;
  }
  return {
    ...uiResult,
    method: 'codex-desktop-ui',
    stateFile: persisted.stateFile,
    created: true,
    alreadyRegistered: false,
    remoteAlias,
    remoteHostId: persisted.hostId,
    remotePath,
    projectName: persisted.project.label || path.posix.basename(remotePath) || remoteAlias,
    projectId: persisted.project.id || '',
    verified: true,
  };
}

async function cdpActivateNewThread(target = {}) {
  return withCodexCdp(async client => {
    await cdpReturnToMainApp(client);
    // 「新对话」按钮在侧栏，收起时找不到：先按需展开，建完在 finally 里恢复原状（本来就展开的不动它）
    const sidebarExpandedByUs = await cdpExpandSidebarForRead(client).catch(() => false);
    try {
    let selected = { ok: true, skipped: true };
    if (isCodexThreadId(target.anchorThreadId)) {
      selected = await cdpClickThread(client, target.anchorThreadId);
    }
    const projectName = target.scope === 'project' ? (String(target.projectName || '').trim() || classifyThreadProject(target.cwd).projectName) : '';
    const remoteAlias = target.scope === 'project' ? String(target.remoteAlias || '').trim() : '';
    const remoteProjectId = target.scope === 'project' ? String(target.remoteProjectId || target.projectId || '').trim() : '';
    const result = await cdpEvaluate(client, `(async () => {
      const projectName = ${jsLiteral(projectName)};
      const remoteAlias = ${jsLiteral(remoteAlias)};
      const remoteProjectId = ${jsLiteral(remoteProjectId)};
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const buttonText = item => normalize([
        item.innerText,
        item.getAttribute('aria-label'),
        item.getAttribute('title')
      ].filter(Boolean).join(' '));
      const isNewChatButton = item => /新对话|新建(?:对话|线程|任务)|开始新(?:对话|任务)|new (?:chat|conversation|task)|start new (?:chat|task)/i.test(buttonText(item));
      let button = null;
      if (projectName) {
        const rows = [...document.querySelectorAll('[data-app-action-sidebar-project-row],[data-app-action-sidebar-project-label],[data-app-action-sidebar-project-path]')];
        const candidates = rows.map(row => {
          const container = row.hasAttribute('data-app-action-sidebar-project-row')
            ? row
            : row.closest('[data-app-action-sidebar-project-row]') || row.parentElement;
          const text = normalize(container?.innerText || container?.textContent || '');
          const label = normalize(
            row.getAttribute('data-app-action-sidebar-project-label')
            || container?.getAttribute?.('data-app-action-sidebar-project-label')
            || text
          );
          const projectId = normalize(
            row.getAttribute('data-app-action-sidebar-project-id')
            || container?.getAttribute?.('data-app-action-sidebar-project-id')
            || ''
          );
          const aliasMatched = !remoteAlias || label.includes(remoteAlias) || text.includes(remoteAlias);
          let score = 0;
          if (remoteProjectId && projectId === remoteProjectId) score += 1200;
          if (label === projectName || text === projectName) score += 200;
          if (label.includes(projectName) || text.includes(projectName)) score += 100;
          if (remoteAlias && aliasMatched) score += 300;
          return { row, container, text, label, projectId, aliasMatched, score };
        }).filter(item => item.container && (item.aliasMatched || (remoteProjectId && item.projectId === remoteProjectId)) && item.score > 0).sort((a, b) => b.score - a.score);
        const project = candidates[0] || null;
        if (!project) return { ok: false, reason: 'Codex Desktop 侧栏中找不到目标项目', projectName, remoteAlias };
        project.container.scrollIntoView({ block: 'center', inline: 'nearest' });
        await sleep(180);
        const scopes = [project.container, project.container.parentElement, project.container.closest('li')].filter(Boolean);
        const localButtons = [...new Set(scopes.flatMap(scope => [...scope.querySelectorAll('button,[role="button"]')]))];
        button = localButtons.find(item => {
          const aria = item.getAttribute('aria-label') || '';
          const ariaLow = aria.toLowerCase();
          return isNewChatButton(item)
            || (aria.includes(projectName) && (ariaLow.includes('new chat') || ariaLow.includes('new conversation')));
        });
        if (!button) {
          return {
            ok: false,
            reason: '找到了目标项目，但找不到该项目的新建对话按钮',
            projectName,
            remoteAlias,
            projectText: project.text,
            controls: localButtons.map(buttonText).filter(Boolean).slice(0, 12),
          };
        }
      }
      if (!projectName) button = [...document.querySelectorAll('button,[role="button"]')].filter(visible).find(item => {
        const t = normalize(item.innerText);
        const a = normalize(item.getAttribute('aria-label') || '');
        const tl = t.toLowerCase();
        const al = a.toLowerCase();
        return t.startsWith('新对话') || t.startsWith('新建任务') || t.startsWith('开始新任务')
          || tl.startsWith('new chat') || tl.startsWith('new conversation') || tl.startsWith('new task')
          || al.startsWith('new chat') || al.startsWith('new conversation') || al.startsWith('new task')
          || al.startsWith('start new chat') || al.startsWith('start new task');
      });
      if (!button) return { ok: false, reason: '找不到新对话按钮', projectName };
      const rect = button.getBoundingClientRect();
      button.click();
      await sleep(900);
      const composerEditor = [...document.querySelectorAll('.ProseMirror[contenteditable="true"],.ProseMirror')]
        .filter(visible)
        .sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0] || null;
      const chips = [...document.querySelectorAll('button,[role="button"],span,div')]
        .filter(visible)
        .map(el => {
          const r = el.getBoundingClientRect();
          return { text: normalize(el.innerText || el.getAttribute('aria-label') || el.title || ''), rect: { x: r.x, y: r.y, w: r.width, h: r.height } };
        })
        .filter(item => item.rect.y > window.innerHeight * 0.50 && item.rect.y < window.innerHeight - 60 && item.text)
        .slice(-80);
      const chipText = chips.map(item => item.text).join(' | ');
      const projectConfirmed = !projectName || chipText.includes(projectName);
      const remoteConfirmed = !remoteAlias || chipText.includes(remoteAlias) || chipText.includes('远程') || chipText.toLowerCase().includes('remote');
      if (projectName && (!composerEditor || !projectConfirmed || !remoteConfirmed)) {
        return { ok: false, reason: '新建后未确认进入目标项目输入框', projectName, remoteAlias, projectConfirmed, remoteConfirmed, chipText: chipText.slice(0, 500) };
      }
      return { ok: true, projectName, remoteAlias, text: normalize(button.innerText), aria: button.getAttribute('aria-label') || '', rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, projectConfirmed, remoteConfirmed };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || 'CDP 新建线程失败。');
    await delay(CODEX_CDP_THREAD_SETTLE_MS + 180);
    lastCodexThreadActivation = { threadId: '', at: 0 };
    return { ...result, selected };
    } finally {
      if (sidebarExpandedByUs) await cdpRestoreSidebarCollapsed(client).catch(() => {});
    }
  });
}

async function cdpStopCodexResponse(threadId = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 180 }) : { ok: true, skipped: true };
    const findStop = async () => cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\s+/g, ' ').trim();
      const editors = [...document.querySelectorAll('.ProseMirror[contenteditable="true"],.ProseMirror,textarea[placeholder],textarea')]
        .filter(visible).sort((a,b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
      const editor = editors[0] || null;
      const editorRect = editor?.getBoundingClientRect() || { left: 0, right: innerWidth, top: innerHeight * .55, bottom: innerHeight, y: innerHeight * .55, height: innerHeight * .45 };
      const candidates = [...document.querySelectorAll('button,[role="button"]')].filter(button => {
        if (!visible(button) || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
        const label = normalize([button.getAttribute('aria-label'), button.getAttribute('title'), button.innerText].join(' '));
        return /停止|stop|取消生成|cancel generation|cancel response/i.test(label);
      }).map(button => {
        const rect = button.getBoundingClientRect();
        const label = normalize([button.getAttribute('aria-label'), button.getAttribute('title'), button.innerText].join(' '));
        let score = 0;
        if (/停止生成|停止回复|stop generating|stop response/i.test(label)) score += 700;
        else if (/停止|stop/i.test(label)) score += 400;
        if (rect.top >= editorRect.top - 80 && rect.bottom <= editorRect.bottom + 120) score += 260;
        if (rect.left >= editorRect.right - 100) score += 140;
        if (rect.width <= 72 && rect.height <= 72) score += 80;
        score -= Math.abs((rect.y + rect.height / 2) - (editorRect.y + editorRect.height / 2)) / 8;
        return { button, label, score, rect };
      }).sort((a,b) => b.score - a.score);
      const best = candidates[0];
      if (!best) return { ok: false, reason: '当前 Codex 输入区没有可用的停止按钮', candidates: [] };
      const stopButton = best.button;
      const rect = stopButton.getBoundingClientRect();
      return { ok: true, aria: stopButton.getAttribute('aria-label') || '', text: (stopButton.innerText || '').trim(), score: best.score, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, candidates: candidates.slice(0,5).map(item => ({ label:item.label, score:item.score })) };
    })()`);
    let result = await findStop();
    if (!result || !result.ok) {
      const error = new Error(result?.reason || 'CDP 停止回复失败。');
      error.status = 409;
      error.code = 'STOP_BUTTON_NOT_FOUND';
      error.details = result || {};
      throw error;
    }
    const nativeClick = async rect => {
      const x = Number(rect.x) + Number(rect.w) / 2;
      const y = Number(rect.y) + Number(rect.h) / 2;
      await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    await nativeClick(result.rect);
    await delay(320);
    const stillRunning = await findStop();
    if (stillRunning?.ok && stillRunning.rect) {
      await nativeClick(stillRunning.rect);
      await delay(420);
    }
    const finalState = await findStop();
    if (finalState?.ok) {
      const error = new Error('已点击停止按钮，但 Codex 仍显示正在运行，请稍后重试。');
      error.status = 409;
      error.code = 'STOP_NOT_CONFIRMED';
      error.details = { initial: result, final: finalState };
      throw error;
    }
    return { ...result, stopped: true, selected };
  });
}

async function cdpSwitchComposerModel(threadId = '', targetModel = '') {
  const target = typeof targetModel === 'string' ? { displayName: targetModel } : { ...(targetModel || {}) };
  const targetDisplayName = String(target.displayName || target.label || target.id || '').trim();
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 180 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const targetModel = ${JSON.stringify(target)};
      const targetDisplayName = String(targetModel.displayName || targetModel.label || targetModel.id || '').trim();
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const resetHorizontalLayoutScroll = () => {
        for (const node of [document.scrollingElement, document.documentElement, document.body, ...document.querySelectorAll('*')]) {
          try {
            if (!node || !node.scrollLeft) continue;
            const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : { width: window.innerWidth };
            const className = String(node.className || '');
            if (/app-shell|main-content|overflow-hidden|isolate/.test(className) || rect.width >= Math.min(520, window.innerWidth * 0.45)) node.scrollLeft = 0;
          } catch {}
        }
      };
      const modelTextPattern = /GPT|5\\.\\d|CX_|LR_|mimo|deepseek|中转|模型/i;
      const speedTextPattern = /速度|speed|fast|slow|quick|快速|慢速|均衡|balanced/i;
      const reasoningLabels = ['极低', '低', '中', '高', '超高'];
      const reasoningFromFooterText = text => {
        const parts = normalize(text).split(' ').filter(Boolean);
        const last = parts[parts.length - 1] || '';
        return reasoningLabels.includes(last) ? last : '';
      };
      const modelTextFromFooterText = text => {
        const parts = normalize(text).split(' ').filter(Boolean);
        const last = parts[parts.length - 1] || '';
        return reasoningLabels.includes(last) ? parts.slice(0, -1).join(' ') : parts.join(' ');
      };
      const comparableModelText = text => normalize(text)
        .replace(/[（(]中转[）)]/g, '')
        .replace(/[\s_-]+/g, '')
        .toLowerCase();
      const targetAliases = Array.from(new Set([
        targetDisplayName,
        targetModel.label,
        targetModel.id,
        String(targetDisplayName || '').replace(/^GPT-?(\d)/i, 'GPT $1'),
        String(targetDisplayName || '').replace(/^GPT\s+(\d)/i, 'GPT-$1'),
      ].map(value => normalize(value)).filter(Boolean)));
      const matchesTargetModelText = text => {
        const raw = normalize(text);
        if (!raw) return false;
        const modelText = modelTextFromFooterText(raw);
        const compact = comparableModelText(modelText);
        const versionText = comparableModelText(targetModel.version || '');
        const relayPattern = /中转|LR_|CX_|mimo|deepseek|aimami_relay/i;
        const strongAliases = targetAliases.filter(alias => !/^v?\d+(?:\.\d+)?(?:\s*pro)?$/i.test(alias));
        const strongAliasMatches = pattern => strongAliases
          .filter(alias => pattern.test(alias))
          .some(alias => raw.includes(alias) || modelText.includes(alias) || comparableModelText(alias) === compact);
        if (targetModel.source === 'official') {
          if (relayPattern.test(raw)) return false;
          if (versionText && (compact === versionText || compact.includes(versionText) || compact.includes('gpt' + versionText))) return true;
          return strongAliasMatches(/gpt/i);
        }
        if (targetModel.source === 'relay') {
          if (relayPattern.test(raw) && versionText && compact.includes(versionText)) return true;
          if (!/gpt/i.test(modelText) && versionText && (compact === versionText || compact.includes(versionText))) return true;
          return strongAliasMatches(relayPattern);
        }
        return targetAliases.some(alias => raw.includes(alias) || modelText.includes(alias) || comparableModelText(alias) === compact);
      };
      const hasOpenMenu = () => [...document.querySelectorAll('[role="menu"]')].filter(visible).some(menu => menu.getAttribute('data-state') === 'open' || normalize(menu.innerText));
      const hasModelTargetItem = () => [...document.querySelectorAll('[role="menuitem"]')]
        .filter(visible)
        .some(item => normalize(item.innerText) === targetDisplayName);
      const getTrigger = () => [...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
        .filter(visible)
        .map(button => ({ button, rect: button.getBoundingClientRect(), text: normalize(button.innerText) }))
        .filter(item => item.rect.x > 300 && item.rect.y > window.innerHeight * 0.45)
        .sort((a, b) => b.rect.y - a.rect.y || b.rect.x - a.rect.x)[0];

      resetHorizontalLayoutScroll();
      let trigger = getTrigger();
      if (!trigger) return { ok: false, reason: '找不到模型/推理菜单按钮' };
      const reasoningBefore = reasoningFromFooterText(trigger.text);

      if (!hasModelTargetItem()) {
        if (hasOpenMenu()) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
          document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, view: window, clientX: 1, clientY: 1 }));
          document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window, clientX: 1, clientY: 1 }));
          document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window, clientX: 1, clientY: 1 }));
          document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: 1, clientY: 1 }));
          await sleep(140);
          resetHorizontalLayoutScroll();
          trigger = getTrigger() || trigger;
        }
        domClick(trigger.button);
        await sleep(280);
      }

      const submenuEntries = [...document.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')]
        .filter(visible)
        .map(item => ({ item, text: normalize(item.innerText), rect: item.getBoundingClientRect() }))
        .filter(entry => entry.text && !speedTextPattern.test(entry.text));
      let submenuTrigger = submenuEntries
        .filter(entry => modelTextPattern.test(entry.text))
        .sort((a, b) => b.rect.y - a.rect.y || b.rect.x - a.rect.x)[0]?.item || null;
      if (!submenuTrigger && submenuEntries.length === 1) {
        submenuTrigger = submenuEntries[0].item;
      }
      if (!submenuTrigger) {
        return {
          ok: false,
          reason: '找不到模型子菜单入口',
          targetDisplayName,
          menuText: [...document.querySelectorAll('[role="menu"]')].map(item => normalize(item.innerText)).join(' | ').slice(0, 800),
          menuItems: [...document.querySelectorAll('[role="menuitem"]')].filter(visible).map(item => normalize(item.innerText)).filter(Boolean).slice(0, 40),
        };
      }

      let target = null;
      const findTarget = () => {
        const modelItems = [...document.querySelectorAll('[role="menuitem"]')]
          .filter(visible)
          .map(item => ({ item, text: normalize(item.innerText), selected: item.getAttribute('data-model-selected') === 'true', popup: item.getAttribute('aria-haspopup') || '' }))
          .filter(entry => entry.text && !entry.popup && !reasoningLabels.includes(entry.text));
        return modelItems.find(entry => entry.text === targetDisplayName)
          || modelItems.find(entry => targetAliases.includes(entry.text))
          || modelItems.find(entry => targetDisplayName && entry.text.includes(targetDisplayName))
          || modelItems.find(entry => targetAliases.some(alias => alias && entry.text.length >= 3 && alias.length >= 3 && (entry.text.includes(alias) || alias.includes(entry.text))))
          || modelItems.find(entry => matchesTargetModelText(entry.text))
          || null;
      };

      target = findTarget();
      if (!target) {
        domClick(submenuTrigger);
        const deadline = Date.now() + 1800;
        while (!target && Date.now() < deadline) {
          await sleep(120);
          target = findTarget();
        }
      }
      if (!target) {
        return {
          ok: false,
          reason: '找不到目标模型菜单项',
          targetDisplayName,
          submenuText: normalize(submenuTrigger.innerText),
          items: [...document.querySelectorAll('[role="menuitem"]')].filter(visible).map(item => normalize(item.innerText)).filter(Boolean).slice(0, 60),
        };
      }

      domClick(target.item);
      let footerText = '';
      let afterText = '';
      const deadlineAfterClick = Date.now() + 2200;
      while (Date.now() < deadlineAfterClick) {
        await sleep(140);
        resetHorizontalLayoutScroll();
        trigger = getTrigger() || trigger;
        footerText = normalize([...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
          .filter(visible)
          .map(item => item.innerText)
          .join(' '));
        afterText = trigger ? normalize(trigger.button.innerText) : footerText;
        if (matchesTargetModelText(footerText) || matchesTargetModelText(afterText)) break;
      }
      if (!matchesTargetModelText(footerText) && !matchesTargetModelText(afterText)) {
        return {
          ok: false,
          reason: '已点击目标模型，但 Codex 页脚没有确认切换成功',
          targetDisplayName,
          targetModel,
          targetAliases,
          clickedText: target.text,
          footerText,
          afterText,
          submenuText: normalize(submenuTrigger.innerText),
        };
      }
      let restoredReasoning = null;
      const reasoningAfterModelClick = reasoningFromFooterText(afterText || footerText);
      if (reasoningBefore && reasoningAfterModelClick && reasoningAfterModelClick !== reasoningBefore) {
        trigger = getTrigger() || trigger;
        domClick(trigger.button);
        await sleep(260);
        const reasoningTarget = [...document.querySelectorAll('[role="menuitem"]')]
          .filter(visible)
          .map(item => ({ item, text: normalize(item.innerText) }))
          .find(entry => entry.text === reasoningBefore);
        if (reasoningTarget) {
          domClick(reasoningTarget.item);
          const reasoningDeadline = Date.now() + 1800;
          while (Date.now() < reasoningDeadline) {
            await sleep(140);
            resetHorizontalLayoutScroll();
            trigger = getTrigger() || trigger;
            footerText = normalize([...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
              .filter(visible)
              .map(item => item.innerText)
              .join(' '));
            afterText = trigger ? normalize(trigger.button.innerText) : footerText;
            if ((matchesTargetModelText(footerText) || matchesTargetModelText(afterText)) && reasoningFromFooterText(afterText || footerText) === reasoningBefore) break;
          }
          restoredReasoning = { from: reasoningAfterModelClick, to: reasoningBefore, clickedText: reasoningTarget.text };
        } else {
          restoredReasoning = { from: reasoningAfterModelClick, to: reasoningBefore, reason: '找不到原推理档位菜单项' };
        }
      }
      return { ok: true, targetDisplayName, targetModel, actualModelDisplayName: modelTextFromFooterText(afterText || footerText), clickedText: target.text, alreadySelected: target.selected, footerText, afterText, restoredReasoning, submenuText: normalize(submenuTrigger.innerText) };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || `CDP 模型切换失败：${targetDisplayName}`);
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

async function cdpSwitchComposerReasoning(threadId = '', targetDisplayName = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 180 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const targetDisplayName = ${jsLiteral(targetDisplayName)};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const reasoningFromFooterText = text => {
        const parts = normalize(text).split(' ').filter(Boolean);
        const last = parts[parts.length - 1] || '';
        return ['极低', '低', '中', '高', '超高'].includes(last) ? last : '';
      };
      const trigger = [...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
        .filter(visible)
        .map(button => ({ button, rect: button.getBoundingClientRect(), text: normalize(button.innerText) }))
        .filter(item => item.rect.x > 300 && item.rect.y > window.innerHeight * 0.55)
        .sort((a, b) => b.rect.y - a.rect.y || b.rect.x - a.rect.x)[0];
      if (!trigger) return { ok: false, reason: '找不到模型/推理菜单按钮' };

      domClick(trigger.button);
      await sleep(260);

      const reasoningItems = [...document.querySelectorAll('[role="menuitem"]')]
        .filter(visible)
        .map(item => ({ item, text: normalize(item.innerText), selected: item.getAttribute('data-reasoning-selected') === 'true' }))
        .filter(entry => ['低', '中', '高', '超高'].includes(entry.text));
      const target = reasoningItems.find(entry => entry.text === targetDisplayName);
      if (!target) return { ok: false, reason: '找不到目标推理模式菜单项', targetDisplayName, items: reasoningItems.map(entry => entry.text) };
      domClick(target.item);
      let triggerAfter = null;
      const deadline = Date.now() + 1800;
      while (Date.now() < deadline) {
        await sleep(140);
        triggerAfter = [...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
          .filter(visible)
          .map(button => ({ text: normalize(button.innerText), effort: button.getAttribute('data-selected-reasoning-effort') }))
          .find(item => reasoningFromFooterText(item.text) === targetDisplayName || item.effort);
        if (triggerAfter && reasoningFromFooterText(triggerAfter.text) === targetDisplayName) break;
      }
      if (!triggerAfter || reasoningFromFooterText(triggerAfter.text) !== targetDisplayName) {
        return { ok: false, reason: '已点击目标推理模式，但 Codex 页脚没有确认切换成功', targetDisplayName, clickedText: target.text, triggerText: triggerAfter?.text || '', selectedReasoningEffort: triggerAfter?.effort || '' };
      }
      return { ok: true, targetDisplayName, clickedText: target.text, alreadySelected: target.selected, triggerText: triggerAfter?.text || '', selectedReasoningEffort: triggerAfter?.effort || '' };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || `CDP 推理模式切换失败：${targetDisplayName}`);
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

async function cdpSwitchComposerSpeed(threadId = '', targetDisplayName = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 180 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const targetDisplayName = ${jsLiteral(targetDisplayName)};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const trigger = [...document.querySelectorAll('button[data-codex-intelligence-trigger]')]
        .filter(visible)
        .map(button => ({ button, rect: button.getBoundingClientRect(), text: normalize(button.innerText) }))
        .filter(item => item.rect.x > 300 && item.rect.y > window.innerHeight * 0.55)
        .sort((a, b) => b.rect.y - a.rect.y || b.rect.x - a.rect.x)[0];
      if (!trigger) return { ok: false, reason: '找不到模型/推理/速度菜单按钮' };
      domClick(trigger.button);
      await sleep(260);
      const visibleItems = () => [...document.querySelectorAll('[role="menuitem"],button')]
        .filter(visible)
        .map(item => ({ item, text: normalize(item.innerText || item.textContent) }))
        .filter(entry => entry.text);
      const speedEntry = visibleItems().find(entry => /^速度$|^speed$/i.test(entry.text) || /速度/.test(entry.text));
      if (!speedEntry) return { ok: false, reason: '找不到速度子菜单', menuItems: visibleItems().map(entry => entry.text).slice(-30) };
      domClick(speedEntry.item);
      await sleep(220);
      const target = visibleItems().find(entry => entry.text === targetDisplayName || entry.text.startsWith(targetDisplayName + ' '));
      if (!target) return { ok: false, reason: '找不到目标速度菜单项', targetDisplayName, items: visibleItems().map(entry => entry.text).slice(-20) };
      domClick(target.item);
      await sleep(260);
      return { ok: true, targetDisplayName, clickedText: target.text };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || `CDP 速度切换失败：${targetDisplayName}`);
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

// 3b64b2 待发送队列「引导」按钮：手机端按第 N 条引导 → 在 Codex 排队 portal 里找到对应卡片点击其「引导」按钮
// portal 选择器：[data-above-composer-queue-portal]；每条排队条上「引导」按钮：button[aria-label="引导"]
// 对应策略：先按文本前缀匹配（防错位），找不到回退到第 queueIndex 个按钮
async function cdpPromoteQueuedMessage(threadId = '', queueIndex = 0, queueText = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 160 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const queueIndex = ${Number.isFinite(queueIndex) ? queueIndex : 0};
      const queueText = ${jsLiteral(String(queueText || ''))};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const findPortal = () => document.querySelector('[data-above-composer-queue-portal],#above-composer-queue-portal');
      const collectGuideButtons = () => {
        const portal = findPortal();
        if (!portal) return [];
        return [...portal.querySelectorAll('button[aria-label="引导"]')].filter(visible);
      };
      const portal = findPortal();
      if (!portal) return { ok: false, reason: '找不到 Codex 排队 portal 容器（可能当前 Codex 没排队）' };
      const guideButtons = collectGuideButtons();
      if (!guideButtons.length) return { ok: false, reason: 'Codex 排队 portal 里没有引导按钮（队列空？）', portalChildCount: portal.childElementCount };
      const queueTextKey = normalize(queueText).slice(0, 30);
      const findCardFor = button => {
        let el = button.parentElement;
        let candidate = null;
        for (let i = 0; i < 12 && el && el !== portal && el !== document.body; i += 1) {
          const btnCount = el.querySelectorAll('button[aria-label="引导"]').length;
          // 单卡片 = 内含恰好 1 个引导按钮 + 文本不为空
          if (btnCount === 1) {
            const txt = normalize(el.innerText || el.textContent || '');
            if (txt.length >= 6) candidate = el;
          } else if (btnCount > 1 && candidate) {
            // 一旦走到 wrapper 级（多按钮），就停在前一层
            break;
          }
          el = el.parentElement;
        }
        return candidate || button.parentElement;
      };
      const buttonInfos = guideButtons.map(button => {
        const card = findCardFor(button);
        const cardText = card ? normalize(card.innerText || card.textContent).slice(0, 240) : '';
        return { button, card, cardText };
      });
      let chosen = null;
      let matchMode = '';
      if (queueTextKey) {
        chosen = buttonInfos.find(info => info.cardText && info.cardText.includes(queueTextKey)) || null;
        if (chosen) matchMode = 'text';
      }
      if (!chosen && queueIndex >= 0 && queueIndex < buttonInfos.length) {
        chosen = buttonInfos[queueIndex];
        matchMode = 'index';
      }
      if (!chosen) {
        return {
          ok: false,
          reason: '没找到对应排队条目的引导按钮',
          queueIndex,
          queueText: queueTextKey,
          guideButtonCount: guideButtons.length,
          cardTexts: buttonInfos.map(info => info.cardText.slice(0, 80)),
        };
      }
      const cardTextBefore = chosen.cardText;
      domClick(chosen.button);
      const beforeCount = guideButtons.length;
      let afterCount = beforeCount;
      const deadline = Date.now() + 1600;
      while (Date.now() < deadline) {
        await sleep(120);
        afterCount = collectGuideButtons().length;
        if (afterCount < beforeCount) break;
      }
      return {
        ok: afterCount < beforeCount,
        matchMode,
        queueIndex,
        cardTextBefore,
        beforeCount,
        afterCount,
      };
    })()`);
    if (!result || !result.ok) {
      const error = new Error(result?.reason || '在 Codex 端引导对应排队消息失败');
      error.status = 400;
      error.code = 'PROMOTE_FAILED';
      error.details = result;
      throw error;
    }
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

// 3b64b2 删除排队消息：在 Codex 排队 portal 里找到对应那条卡片，点它的「删除排队的消息」按钮
// 锚点用每条都有的「引导」按钮定位卡片；同样 queueText 前缀优先、queueIndex 回退，精确删第 N 条
async function cdpDeleteQueuedMessage(threadId = '', queueIndex = 0, queueText = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 160 }) : { ok: true, skipped: true };
    const result = await cdpEvaluate(client, `(async () => {
      const queueIndex = ${Number.isFinite(queueIndex) ? queueIndex : 0};
      const queueText = ${jsLiteral(String(queueText || ''))};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const findPortal = () => document.querySelector('[data-above-composer-queue-portal],#above-composer-queue-portal');
      const collectAnchors = () => {
        const portal = findPortal();
        if (!portal) return [];
        return [...portal.querySelectorAll('button[aria-label="引导"]')].filter(visible);
      };
      const portal = findPortal();
      if (!portal) return { ok: false, reason: '找不到 Codex 排队 portal 容器（可能当前 Codex 没排队）' };
      const findCardFor = button => {
        let el = button.parentElement;
        let candidate = null;
        for (let i = 0; i < 12 && el && el !== portal && el !== document.body; i += 1) {
          const btnCount = el.querySelectorAll('button[aria-label="引导"]').length;
          if (btnCount === 1) {
            const txt = normalize(el.innerText || el.textContent || '');
            if (txt.length >= 6) candidate = el;
          } else if (btnCount > 1 && candidate) {
            break;
          }
          el = el.parentElement;
        }
        return candidate || button.parentElement;
      };
      const anchors = collectAnchors();
      if (!anchors.length) return { ok: false, reason: 'Codex 排队 portal 里没有排队条目（队列空？）', portalChildCount: portal.childElementCount };
      const queueTextKey = normalize(queueText).slice(0, 30);
      const cards = anchors.map(button => {
        const card = findCardFor(button);
        const cardText = card ? normalize(card.innerText || card.textContent).slice(0, 240) : '';
        const deleteBtn = card ? card.querySelector('button[aria-label="删除排队的消息"]') : null;
        return { card, cardText, deleteBtn };
      });
      let chosen = null;
      let matchMode = '';
      if (queueTextKey) {
        chosen = cards.find(info => info.cardText && info.cardText.includes(queueTextKey)) || null;
        if (chosen) matchMode = 'text';
      }
      if (!chosen && queueIndex >= 0 && queueIndex < cards.length) {
        chosen = cards[queueIndex];
        matchMode = 'index';
      }
      if (!chosen || !chosen.deleteBtn) {
        return {
          ok: false,
          reason: !chosen ? '没找到对应排队条目' : '该排队条目上找不到删除按钮',
          queueIndex,
          queueText: queueTextKey,
          anchorCount: anchors.length,
          cardTexts: cards.map(info => info.cardText.slice(0, 80)),
        };
      }
      const cardTextBefore = chosen.cardText;
      domClick(chosen.deleteBtn);
      const beforeCount = anchors.length;
      let afterCount = beforeCount;
      const deadline = Date.now() + 1600;
      while (Date.now() < deadline) {
        await sleep(120);
        afterCount = collectAnchors().length;
        if (afterCount < beforeCount) break;
      }
      return { ok: afterCount < beforeCount, matchMode, queueIndex, cardTextBefore, beforeCount, afterCount };
    })()`);
    if (!result || !result.ok) {
      const error = new Error(result?.reason || '在 Codex 端删除对应排队消息失败');
      error.status = 400;
      error.code = 'QUEUE_DELETE_FAILED';
      error.details = result;
      throw error;
    }
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

// 3b64b2 读回当前线程在 Codex 端的真实排队（只读，不点任何按钮）：手机端刷新/切线程后用它恢复待发送卡片
async function cdpListQueuedMessages(threadId = '') {
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 140 }) : { ok: true, skipped: true };
    const wantId = String(threadId || '').replace(/^local:/, '').replace(/^cloud:/, '');
    const result = await cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const portal = document.querySelector('[data-above-composer-queue-portal],#above-composer-queue-portal');
      if (!portal) return { ok: true, items: [] };
      // 校验 portal 属于目标线程，避免读到别的线程的排队
      const wantId = ${jsLiteral(wantId)};
      if (wantId) {
        const convId = String(portal.getAttribute('data-above-composer-conversation-id') || '').replace(/^local:/, '').replace(/^cloud:/, '');
        if (convId && convId !== wantId) return { ok: true, items: [], mismatch: true };
      }
      const anchors = [...portal.querySelectorAll('button[aria-label="引导"]')].filter(visible);
      const findCardFor = button => {
        let el = button.parentElement, candidate = null;
        for (let i = 0; i < 12 && el && el !== portal && el !== document.body; i += 1) {
          const c = el.querySelectorAll('button[aria-label="引导"]').length;
          if (c === 1) { const t = normalize(el.innerText || el.textContent || ''); if (t.length >= 1) candidate = el; }
          else if (c > 1 && candidate) break;
          el = el.parentElement;
        }
        return candidate || button.parentElement;
      };
      const items = anchors.map((b, idx) => {
        const card = findCardFor(b);
        let text = card ? normalize(card.innerText || card.textContent) : '';
        // 去掉卡片上的按钮文字，只留消息正文
        text = text.replace(/删除排队的消息/g, '').replace(/引导/g, '').replace(/删除/g, '').replace(/重试/g, '').replace(/取消重试/g, '').trim();
        return { index: idx, text: text.slice(0, 400) };
      }).filter(it => it.text);
      return { ok: true, items };
    })()`);
    return { ...(result || { ok: true, items: [] }), selected };
  });
}

// 96b0c1 手机端 @ / 斜杠菜单：在 Codex 输入框注入 @ 或 / 触发原生菜单，读出候选项后回退还原（不留痕）
// 用 dispatchKeyEvent 走真键盘事件（Codex 菜单只认 keydown，Input.insertText 不触发）；
// @ 是 shift+2，/ 是单键；读完连发 Backspace 删掉刚才注入的字符，再发 Escape 兜底关菜单。
const COMPOSER_TRIGGER_KEY_CONFIG = {
  '@': { key: '@', code: 'Digit2', keyCode: 50, modifiers: 8, text: '@' },
  '/': { key: '/', code: 'Slash', keyCode: 191, modifiers: 0, text: '/' },
};

async function cdpPressOneKey(client, cfg) {
  await client.call('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: cfg.key,
    code: cfg.code,
    windowsVirtualKeyCode: cfg.keyCode,
    nativeVirtualKeyCode: cfg.keyCode,
    modifiers: cfg.modifiers || 0,
    ...(cfg.text ? { text: cfg.text } : {}),
  });
  await client.call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: cfg.key,
    code: cfg.code,
    windowsVirtualKeyCode: cfg.keyCode,
    nativeVirtualKeyCode: cfg.keyCode,
    modifiers: cfg.modifiers || 0,
  });
}

async function cdpFetchComposerMenu(threadId = '', trigger = '@') {
  const cfg = COMPOSER_TRIGGER_KEY_CONFIG[trigger];
  if (!cfg) {
    const error = new Error('只支持 @ 或 / 触发');
    error.status = 400;
    error.code = 'BAD_TRIGGER';
    throw error;
  }
  return withCodexCdp(async client => {
    const selected = threadId ? await cdpClickThread(client, threadId, { settleMs: 160 }) : { ok: true, skipped: true };
    await cdpFocusComposer(client, { clear: false });
    const beforeLen = await cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')].find(visible);
      return editor ? String(editor.innerText || editor.value || '').length : 0;
    })()`);
    await cdpPressOneKey(client, cfg);
    let snapshot = null;
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      snapshot = await cdpEvaluate(client, `(() => {
        const visible = ${cdpVisibleHelperSource()};
        const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
        const root = document.querySelector('[data-composer-overlay-floating-ui]');
        if (!root || !visible(root)) return null;
        const groups = [];
        const seen = new Set();
        const pushItem = (item, group) => {
          if (!item || !item.title) return;
          const key = group + '\\u0001' + item.title;
          if (seen.has(key)) return;
          seen.add(key);
          let bucket = groups.find(b => b.group === group);
          if (!bucket) { bucket = { group, items: [] }; groups.push(bucket); }
          bucket.items.push(item);
        };
        // 兼容两种菜单结构：
        //  · @ 菜单 = div[role=menuitem]，aria-label 是干净标题，描述在 span.text-secondary
        //  · / 菜单 = button[data-list-navigation-item]，无 aria-label，描述在 span.text-token-description-foreground，标题=整段文本去掉描述（再去掉末尾 个人/personal 作用域标签）
        const ITEM_SELECTOR = '[role="menuitem"],[role="option"],button[data-list-navigation-item="true"]';
        const parseItem = el => {
          const descEl = el.querySelector('[class*="description-foreground"],.text-secondary,.text-tertiary');
          const desc = descEl ? normalize(descEl.innerText || descEl.textContent) : '';
          const ariaTitle = normalize(el.getAttribute('aria-label') || '');
          let title = ariaTitle;
          if (!title) {
            const full = normalize(el.innerText || el.textContent);
            title = desc ? normalize(full.split(desc)[0]) : full;
            // 去掉末尾的作用域标签（skill 项常见 " 个人" / " personal"）
            title = title.replace(/\\s*(个人|personal|工作区|workspace)\\s*$/i, '').trim();
          }
          if (!title) return null;
          const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
          return { title, desc, value: title, disabled };
        };
        const collectIn = (container, group) => {
          const items = [...container.querySelectorAll(ITEM_SELECTOR)]
            .filter(el => visible(el) && root.contains(el));
          for (const el of items) pushItem(parseItem(el), group);
        };
        const groupContainers = [...root.querySelectorAll('[role="group"]')].filter(visible);
        if (groupContainers.length) {
          for (const container of groupContainers) {
            const group = normalize(container.getAttribute('aria-label') || container.getAttribute('data-group') || '');
            collectIn(container, group);
          }
          collectIn(root, ''); // 兜底：不在任何 group 下的项
        } else {
          collectIn(root, '');
        }
        return { groups };
      })()`);
      if (snapshot && Array.isArray(snapshot.groups) && snapshot.groups.some(g => g.items.length)) break;
      await delay(70);
    }
    // 清理：回退掉刚注入的触发字符，关菜单
    await cdpPressOneKey(client, { key: 'Backspace', code: 'Backspace', keyCode: 8, modifiers: 0 });
    await cdpPressOneKey(client, { key: 'Escape', code: 'Escape', keyCode: 27, modifiers: 0 });
    // 再做一次"editor 文本长度回到原值"的轻校验，回不去就再 backspace 几次保险
    const afterLen = await cdpEvaluate(client, `(() => {
      const visible = ${cdpVisibleHelperSource()};
      const editor = [...document.querySelectorAll('.ProseMirror,[contenteditable="true"],textarea,input')].find(visible);
      return editor ? String(editor.innerText || editor.value || '').length : 0;
    })()`).catch(() => beforeLen);
    let extraBackspaces = 0;
    while (afterLen > beforeLen && extraBackspaces < 3) {
      await cdpPressOneKey(client, { key: 'Backspace', code: 'Backspace', keyCode: 8, modifiers: 0 });
      extraBackspaces += 1;
    }
    await delay(60);
    const groups = (snapshot && Array.isArray(snapshot.groups)) ? snapshot.groups : [];
    const itemCount = groups.reduce((sum, g) => sum + (g.items?.length || 0), 0);
    return {
      ok: true,
      trigger,
      groups,
      itemCount,
      selected,
      menuFound: itemCount > 0,
    };
  });
}

async function cdpRunThreadAction(threadId, command, options = {}) {
  return withCodexCdp(async client => {
    const selected = await cdpClickThread(client, threadId, { settleMs: 180 });
    const actionLabel = command === 'archive'
      ? '归档对话'
      : command === 'pin'
        ? (options.pinned === false ? '取消置顶对话' : '置顶对话')
        : command === 'rename'
          ? '重命名对话'
          : '';
    const result = await cdpEvaluate(client, `(async () => {
      const command = ${jsLiteral(command)};
      const actionLabel = ${jsLiteral(actionLabel)};
      const newName = ${jsLiteral(options.name || '')};
      const visible = ${cdpVisibleHelperSource()};
      const domClick = ${cdpDomClickHelperSource()};
      const normalize = text => String(text || '').replace(/\\s+/g, ' ').trim();
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const menuButton = [...document.querySelectorAll('button[aria-label]')]
        .filter(visible)
        .filter(button => {
          const a = button.getAttribute('aria-label') || '';
          const al = a.toLowerCase();
          return a === '对话操作' || al === 'conversation actions' || al.includes('conversation action') || al === 'more options';
        })
        .map(button => ({ button, rect: button.getBoundingClientRect() }))
        .filter(item => item.rect.x > 300 && item.rect.y < 80)
        .sort((a, b) => a.rect.x - b.rect.x)[0]?.button;
      if (!menuButton) return { ok: false, reason: '找不到顶部“对话操作”按钮' };

      // 中文 pin/unpin 区分依赖 actionLabel 互不为前缀（'取消置顶对话' 与 '置顶对话'），改文案需保持该不变量
      const matchAction = (text) => {
        const t = normalize(text);
        const tl = t.toLowerCase();
        if (actionLabel && t.startsWith(actionLabel)) return true;
        if (command === 'archive') return tl.startsWith('archive') && !tl.startsWith('archived');
        if (command === 'pin' && actionLabel === '取消置顶对话') return t.startsWith('取消置顶') || tl.startsWith('unpin');
        if (command === 'pin') return t.startsWith('置顶') || tl.startsWith('pin to top') || (tl.startsWith('pin') && !tl.startsWith('pinned'));
        if (command === 'rename') return tl.startsWith('rename');
        return false;
      };
      const findActionItem = () => {
        const items = [...document.querySelectorAll('[role="menuitem"]')].filter(visible);
        const item = items.find(entry => matchAction(entry.innerText));
        return { item, items };
      };

      let { item: actionItem, items: menuItems } = findActionItem();
      if (!actionItem) {
        domClick(menuButton);
        await sleep(220);
        ({ item: actionItem, items: menuItems } = findActionItem());
      }
      if (!actionItem) {
        return { ok: false, reason: '找不到' + actionLabel + '菜单项', items: menuItems.map(item => normalize(item.innerText)).filter(Boolean).slice(0, 30) };
      }
      const rect = actionItem.getBoundingClientRect();
      domClick(actionItem);
      await sleep(260);

      if (command === 'rename') {
        const input = [...document.querySelectorAll('input[aria-label="对话标题"],input,textarea')]
          .filter(visible)
          .find(item => item.closest('[role="dialog"]') || item.getAttribute('aria-label') === '对话标题');
        if (!input) return { ok: false, reason: '找不到重命名对话标题输入框' };
        input.focus();
        const valueSetter = Object.getOwnPropertyDescriptor(input.constructor.prototype, 'value')?.set;
        if (valueSetter) valueSetter.call(input, newName);
        else input.value = newName;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: newName, inputType: 'insertText' }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(80);
        const saveButton = [...document.querySelectorAll('button')]
          .filter(visible)
          .find(button => {
            const t = normalize(button.innerText);
            const tl = t.toLowerCase();
            return (t === '保存' || tl === 'save' || tl === 'done' || tl === 'confirm' || tl === 'rename')
              && (button.closest('[role="dialog"]') || button.type === 'submit');
          });
        if (!saveButton) return { ok: false, reason: '找不到重命名保存按钮' };
        domClick(saveButton);
        await sleep(360);
        return { ok: true, command, text: normalize(actionItem.innerText), name: newName, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
      }
      return { ok: true, command, actionLabel, text: normalize(actionItem.innerText), rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } };
    })()`);
    if (!result || !result.ok) throw new Error(result?.reason || `CDP 线程操作失败：${command}`);
    await delay(CODEX_COMMAND_SETTLE_MS);
    return { ...result, selected };
  });
}

async function focusTarget(target, threadId = '', options = {}) {
  if (target !== 'codex') {
    const error = new Error('当前版本已移除旧 macOS 自动化，只支持通过 CDP DOM 控制 Codex。');
    error.status = 400;
    error.code = 'UNSUPPORTED_TARGET';
    throw error;
  }
  if (threadId) {
    await withCodexCdp(client => cdpClickThread(client, threadId, { settleMs: 120 }));
  }
  if (!options.skipComposerClick) {
    await withCodexCdp(client => cdpFocusComposer(client));
  }
}

async function activateCodexThread(threadId = '', options = {}) {
  logChatGptUiaWatcher('activate-request', `${threadId};windows=${IS_WINDOWS};selectScript=${fs.existsSync(CHATGPT_UIA_SELECT_SCRIPT)}`);
  if (!isCodexThreadId(threadId)) return;
  if (options.allowCached && hasFreshCodexThreadActivation(threadId)) return;
  if (IS_WINDOWS && fs.existsSync(CHATGPT_UIA_SELECT_SCRIPT)) {
    await activateChatGptThreadWithUia(threadId, null, options);
    return;
  }
  try {
    await withCodexCdp(client => cdpClickThread(client, threadId));
    return;
  } catch (cdpError) {
    if (!IS_WINDOWS) throw cdpError;
    await activateChatGptThreadWithUia(threadId, cdpError, options);
  }
}

function resolveChatGptThreadTitle(threadId = '') {
  const cached = (chatGptUiaThreadLookup.threads || []).find(item => item?.id === threadId);
  if (cached) return String(cached.name || cached.title || '').trim();
  const remoteMeta = remoteThreadMetaCache.get(threadId);
  if (remoteMeta) return String(remoteMeta.name || '').trim();
  try {
    const thread = listCodexThreads(1200, { includeSubagents: true, includeAllSessions: true })
      .find(item => item?.id === threadId);
    return String(thread?.name || thread?.title || '').trim();
  } catch {
    return '';
  }
}

async function activateChatGptThreadWithUia(threadId = '', cdpError = null, options = {}) {
  logChatGptUiaWatcher('activate-uia', `${threadId}`);
  if (!fs.existsSync(CHATGPT_UIA_SELECT_SCRIPT)) throw cdpError || new Error('ChatGPT UIA selector is unavailable');
  const current = readChatGptUiaSnapshot(12000);
  const cachedThread = (chatGptUiaThreadLookup.threads || []).find(item => item?.id === threadId);
  const cachedTitle = String(cachedThread?.name || cachedThread?.title || '').trim();
  const wantedScore = scoreChatGptTaskTitleMatch(cachedTitle, current?.currentTitle);
  if (readCodexDesktopActiveThreadId() === threadId) {
    logChatGptUiaWatcher('activate-already-confirmed-id', `${threadId}`);
    lastChatGptUiaActivation = { threadId, at: Date.now() };
    return;
  }
  // Similar task titles are common (for example “手机codex部署” and
  // “手机codex部署1”).  Substring/fuzzy scores are useful for locating a
  // row, but they are not proof that the desktop is already on this thread.
  // Only an exact/space-normalized title match may short-circuit activation.
  // A web click already navigates by the official thread id. The subsequent
  // send must reuse that freshly confirmed activation instead of navigating
  // again: a second deep link can transiently hide the sidebar row and make
  // the selector report a false failure. Never cache by title alone because
  // titles are not unique.
  if (wantedScore >= 98
      && lastChatGptUiaActivation.threadId === threadId
      && Date.now() - lastChatGptUiaActivation.at < 120000) return;
  const explorer = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'explorer.exe')
    : 'explorer.exe';
  const deepLink = `codex://threads/${threadId}`;
  const title = cachedTitle || resolveChatGptThreadTitle(threadId);
  if (options.allowTitleFallback !== true) try {
    const navigation = spawn(explorer, [deepLink], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    navigation.unref();
    // The immutable session-id deep link is the authoritative navigation, but
    // launching the URI only proves Windows accepted it.  Do not publish a
    // successful selection until the Codex window has actually hydrated the
    // requested task; otherwise a draft can be written into the previous task.
    const baselineTitle = String(current?.currentTitle || '').trim();
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await delay(300);
      if (readCodexDesktopActiveThreadId() === threadId) {
        logChatGptUiaWatcher('activate-confirmed-id', `${threadId}`);
        lastChatGptUiaActivation = { threadId, at: Date.now() };
        return;
      }
      const observed = readChatGptUiaSnapshot(2500);
      const observedTitle = String(observed?.currentTitle || '').trim();
      if (!observedTitle) continue;
      const titleChanged = !baselineTitle || normalizeChatGptTaskTitle(observedTitle) !== normalizeChatGptTaskTitle(baselineTitle);
      const titleLooksLikeTarget = title && chatGptVisibleTitleMatchesTarget(title, observedTitle);
      // The official deep link is the identity source. The UI watcher only
      // confirms that the visible desktop header settled; Codex may append a
      // numeric suffix to duplicate display titles.
      if (options.allowTitleFallback !== true && (titleChanged || titleLooksLikeTarget)) {
        logChatGptUiaWatcher('activate-confirmed', `${threadId};observed=${observedTitle};baseline=${baselineTitle}`);
        lastChatGptUiaActivation = { threadId, at: Date.now() };
        return;
      }
    }
  } catch {}
  if (!title) throw cdpError || new Error(`Cannot resolve ChatGPT task title for ${threadId}`);
  if (options.allowTitleFallback === true && title) {
    const powershell = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';
    const payloadFile = path.join(path.dirname(CHATGPT_UIA_STATE_FILE), `uia-select-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
    fs.writeFileSync(payloadFile, JSON.stringify({
      title,
      windowHandle: Number(current?.windowHandle) || 0,
    }), 'utf8');
    const args = [
      '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', CHATGPT_UIA_SELECT_SCRIPT,
      '-PayloadFile', payloadFile,
    ];
    let selected;
    try {
      logChatGptUiaWatcher('activate-title-fallback', `${threadId};title=${title}`);
      selected = await runCommandOutput(powershell, args, 14000);
    } finally {
      try { fs.unlinkSync(payloadFile); } catch {}
    }
    if (selected?.ok) {
      const confirmDeadline = Date.now() + 12000;
      while (Date.now() < confirmDeadline) {
        await delay(250);
        const confirmedThreadId = readCodexDesktopActiveThreadId();
        if (confirmedThreadId === threadId) {
          logChatGptUiaWatcher('activate-title-confirmed-id', `${threadId};title=${title}`);
          lastChatGptUiaActivation = { threadId, at: Date.now() };
          await delay(500);
          return;
        }
      }
      logChatGptUiaWatcher('activate-title-wrong-id', `${threadId};actual=${readCodexDesktopActiveThreadId() || ''};title=${title}`);
    } else {
      logChatGptUiaWatcher('activate-title-failed', `${threadId};${selected?.stderr || selected?.stdout || ''}`);
    }
  }
  // Never trust a title click alone. Duplicate display titles are common, so
  // the Desktop log must confirm the complete immutable session id.
  const sessionError = new Error(`Desktop did not confirm session ${threadId} after deep-link navigation`);
  sessionError.code = 'CHATGPT_UIA_SESSION_NOT_CONFIRMED';
  logChatGptUiaWatcher('activate-not-confirmed', `${threadId};title=${title}`);
  throw sessionError;
  /*
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const payloadFile = path.join(path.dirname(CHATGPT_UIA_STATE_FILE), `uia-select-${process.pid}-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(payloadFile, JSON.stringify({
    title,
    windowHandle: Number(current?.windowHandle) || 0,
  }), 'utf8');
  const args = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', CHATGPT_UIA_SELECT_SCRIPT,
    '-PayloadFile', payloadFile,
  ];
  let selected;
  try {
    // Keep UIA row selection as a compatibility fallback for older Codex
    // builds that do not register the official codex://threads deep link.
    selected = await runCommandOutput(powershell, args, 9000);
  } finally {
    try { fs.unlinkSync(payloadFile); } catch {}
  }
  if (!selected.ok) {
    const error = new Error(selected.stderr || selected.stdout || cdpError?.message || `Unable to select ChatGPT task: ${title}`);
    error.code = 'CHATGPT_UIA_SELECT_FAILED';
    throw error;
  }
  lastChatGptUiaActivation = { threadId, at: Date.now() };
  // The header changes before the thread composer finishes hydrating. Give
  // the official deep-link navigation a short settle window so paste/Enter
  // cannot land in the previous thread's composer.
  await delay(800);
  // The send script immediately performs its own exact header check before
  // touching the composer. Avoid three extra full UI-tree scans here: on
  // Windows they compete with the watcher and can delay a single send by a
  // minute. Standalone selection is subsequently confirmed by the watcher.
  return;
  */
}

async function sendChatGptMessageWithUiaWithoutWatcher({ threadId = '', titleOverride = '', text = '', attachments = [], preserveExistingAttachments = false, skipActivation = false } = {}) {
  if (!IS_WINDOWS || !fs.existsSync(CHATGPT_UIA_SEND_SCRIPT)) {
    const error = new Error('Windows UI Automation sender is unavailable');
    error.code = 'CHATGPT_UIA_SEND_UNAVAILABLE';
    throw error;
  }
  const title = String(titleOverride || '').trim() || resolveChatGptThreadTitle(threadId);
  if (!title) {
    const error = new Error(`Cannot resolve ChatGPT task title for ${threadId}`);
    error.code = 'CHATGPT_UIA_SEND_TITLE_MISSING';
    throw error;
  }
  if (!skipActivation) {
    await activateChatGptThreadWithUia(threadId, null, {
      allowTitleFallback: remoteThreadMetaCache.has(threadId),
    });
  }
  // The send script captures its own baseline from the exact target window.
  // Avoid a second full UIA scan here; it races the dynamic Electron tree.
  const baselineAssistantTexts = [];
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const payloadFile = path.join(UPLOAD_DIR, `uia-send-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.json`);
  fs.writeFileSync(payloadFile, JSON.stringify({
    title,
    text: String(text || ''),
    attachmentPaths: preserveExistingAttachments
      ? []
      : (attachments || []).map(item => item?.filePath).filter(Boolean),
    preserveExistingAttachments: preserveExistingAttachments === true,
  }), 'utf8');
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  try {
    const result = await runCommandOutput(powershell, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', CHATGPT_UIA_SEND_SCRIPT,
      '-PayloadFile', payloadFile,
    ], 45000);
    if (!result.ok) {
      const error = new Error(result.stderr || result.stdout || 'Windows UI Automation did not send the message');
      error.code = 'CHATGPT_UIA_SEND_FAILED';
      throw error;
    }
    const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    let parsed = null;
    try { parsed = JSON.parse(lines[lines.length - 1] || '{}'); } catch {}
    if (!parsed?.ok || !parsed?.confirmed) {
      const error = new Error(parsed?.reason || 'Windows UI Automation did not confirm the message');
      error.code = 'CHATGPT_UIA_SEND_UNCONFIRMED';
      throw error;
    }
    const directBaseline = Array.isArray(parsed.baselineAssistantTexts)
      ? parsed.baselineAssistantTexts.map(item => String(item || '').replace(/\s+/g, ' ').trim()).filter(Boolean)
      : [];
    return { ...parsed, baselineAssistantTexts: directBaseline.length ? directBaseline : baselineAssistantTexts };
  } finally {
    try { fs.unlinkSync(payloadFile); } catch {}
  }
}

async function sendChatGptMessageWithUia(options = {}) {
  // Select by session id while the observer is still running, then let it
  // publish the target task's composer/draft before pausing UIA for typing.
  const targetThreadId = options.threadId || '';
  await activateChatGptThreadWithUia(targetThreadId, null, {
    allowTitleFallback: remoteThreadMetaCache.has(targetThreadId),
  });
  await delay(650);
  const watcherPaused = pauseChatGptUiaWatcher();
  if (watcherPaused) await delay(500);
  try {
    return await sendChatGptMessageWithUiaWithoutWatcher({ ...options, skipActivation: true });
  } finally {
    if (watcherPaused) resumeChatGptUiaWatcher();
  }
}

async function sendNewChatGptMessageWithUia(options = {}) {
  const watcherPaused = pauseChatGptUiaWatcher();
  if (watcherPaused) await delay(350);
  try {
    return await sendChatGptMessageWithUiaWithoutWatcher({
      ...options,
      threadId: '',
      titleOverride: 'New task',
      skipActivation: true,
    });
  } finally {
    if (watcherPaused) resumeChatGptUiaWatcher();
  }
}

async function setChatGptDraftWithUia({ threadId = '', text = '', attachments = [], attachmentSignature = '', preserveExistingAttachmentCount = 0 } = {}) {
  if (!IS_WINDOWS || !isCodexThreadId(threadId) || !fs.existsSync(CHATGPT_UIA_DRAFT_WORKER_SCRIPT)) {
    const error = new Error('Windows desktop draft synchronization is unavailable');
    error.code = 'CHATGPT_UIA_DRAFT_UNAVAILABLE';
    throw error;
  }
  startChatGptUiaDraftWorker();
  let cachedSessionIsTarget = lastChatGptUiaActivation.threadId === threadId
    && Date.now() - Number(lastChatGptUiaActivation.at || 0) < 30 * 60 * 1000;
  const desktopSessionIsTarget = readCodexDesktopActiveThreadId() === threadId;
  if (desktopSessionIsTarget && !cachedSessionIsTarget) {
    lastChatGptUiaActivation = { threadId, at: Date.now() };
    cachedSessionIsTarget = true;
  }
  const currentSnapshot = readChatGptUiaSnapshot(15000);
  const resolvedTitle = resolveChatGptThreadTitle(threadId);
  const currentLooksLikeTarget = Boolean(resolvedTitle && currentSnapshot?.currentTitle
    && chatGptVisibleTitleMatchesTarget(resolvedTitle, currentSnapshot.currentTitle));
  if (!remoteThreadMetaCache.has(threadId) && !cachedSessionIsTarget && currentLooksLikeTarget) {
    // A session-ID deep link may already have landed while the watcher was
    // being restarted. The desktop title can carry a numeric duplicate
    // suffix, so accept the stable visible target and bind the in-memory
    // session identity before writing the draft.
    lastChatGptUiaActivation = { threadId, at: Date.now() };
  }
  if (!cachedSessionIsTarget && (remoteThreadMetaCache.has(threadId) || !currentLooksLikeTarget)) {
    // The deep link contains the immutable session id. Never select a draft
    // target by title: two tasks are allowed to have the same display name.
    await activateChatGptThreadWithUia(threadId, null, {
      allowTitleFallback: remoteThreadMetaCache.has(threadId),
    });
    await delay(350);
  }
  const activationOwnsTarget = lastChatGptUiaActivation.threadId === threadId
    && Date.now() - Number(lastChatGptUiaActivation.at || 0) < 30 * 60 * 1000;
  if (!activationOwnsTarget) {
    const error = new Error('Windows desktop is not on the requested session id');
    error.code = 'CHATGPT_UIA_SESSION_NOT_CONFIRMED';
    throw error;
  }
  // Immediately after an exact deep-link switch the desktop header can be
  // blank for one animation frame while the composer is already hydrated.
  // The session id was established by the deep link, so use the fresh raw
  // geometry instead of falling back to a stale title-derived identity.
  // A full Electron UIA tree walk can take well over five seconds on a long
  // task. The worker re-validates the handle and composer geometry before it
  // types, so allow the most recent stable geometry for up to 30 seconds.
  const snapshot = readChatGptUiaRawSnapshot(30000);
  if (!snapshot?.windowHandle || !snapshot?.composerRect) {
    const error = new Error('Windows desktop composer is unavailable');
    error.code = 'CHATGPT_UIA_DRAFT_UNAVAILABLE';
    throw error;
  }
  const commandId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  writeJsonObjectFileAtomic(CHATGPT_UIA_DRAFT_COMMAND_FILE, {
    id: commandId,
    threadId,
    text: String(text || ''),
    attachmentPaths: (attachments || []).map(item => String(item?.filePath || '')).filter(Boolean),
    attachmentNames: (attachments || []).map(item => String(item?.name || path.basename(item?.filePath || ''))),
    attachmentSignature: String(attachmentSignature || ''),
    preserveExistingAttachmentCount: Math.max(0, Number(preserveExistingAttachmentCount) || 0),
    windowHandle: Number(snapshot.windowHandle),
    createdAt: new Date().toISOString(),
  });
  // Text-only draft updates are nearly instantaneous. Attachment updates also
  // have to open the native picker and wait for Codex Desktop to ingest the
  // selected files.  Do not hold the HTTP request open until that native
  // operation completes: the public HTTPS relay may close a long request
  // before the desktop picker finishes.  A pending response is still an
  // accepted session-ID command; the UI watcher will publish the attachment
  // thumbnail as soon as ingestion completes.
  const attachmentWork = (attachments || []).length > 0
    || Number(preserveExistingAttachmentCount) > 0
    || Boolean(String(attachmentSignature || ''));
  const deadline = Date.now() + (attachmentWork ? 8500 : 6500);
  while (Date.now() < deadline) {
    try {
      const state = JSON.parse(fs.readFileSync(CHATGPT_UIA_DRAFT_STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (String(state?.processedCommandId || '') === commandId) {
        if (String(state?.appliedCommandId || '') === commandId && String(state?.appliedThreadId || '') === threadId) {
          return { ok: true, accepted: true, confirmed: true, method: 'windows-uia-draft-message', commandId };
        }
        const error = new Error(String(state?.error || 'Windows desktop draft was not confirmed'));
        error.code = 'CHATGPT_UIA_DRAFT_NOT_CONFIRMED';
        throw error;
      }
    } catch (error) {
      if (error?.code === 'CHATGPT_UIA_DRAFT_NOT_CONFIRMED') throw error;
    }
    await delay(60);
  }
  if (attachmentWork) {
    return {
      ok: true,
      accepted: true,
      confirmed: false,
      pending: true,
      method: 'windows-uia-draft-message-pending',
      commandId,
    };
  }
  const error = new Error('Windows desktop draft confirmation timed out');
  error.code = 'CHATGPT_UIA_DRAFT_NOT_CONFIRMED';
  throw error;
}

async function activateNewChatGptThreadWithUia({ scope = 'conversation', projectName = '', anchorThreadId = '' } = {}) {
  if (!IS_WINDOWS || !fs.existsSync(CHATGPT_UIA_NEW_THREAD_SCRIPT)) {
    const error = new Error('Windows desktop new-task control is unavailable');
    error.code = 'CHATGPT_UIA_NEW_THREAD_UNAVAILABLE';
    throw error;
  }
  if (scope === 'project' && isCodexThreadId(anchorThreadId)) {
    await activateChatGptThreadWithUia(anchorThreadId);
    await delay(350);
  }
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const payloadFile = path.join(UPLOAD_DIR, `uia-new-thread-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.json`);
  fs.writeFileSync(payloadFile, JSON.stringify({
    scope: scope === 'project' ? 'project' : 'conversation',
    projectName: String(projectName || '').trim(),
    controlNames: scope === 'project'
      ? [`在 ${String(projectName || '').trim()} 中新建任务`, `在 ${String(projectName || '').trim()} 中新建对话`]
      : ['新建任务', '新建对话', '开始新任务', 'New task', 'New chat', 'New conversation'],
  }), 'utf8');
  const powershell = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  const watcherPaused = pauseChatGptUiaWatcher();
  if (watcherPaused) await delay(250);
  try {
    const result = await runCommandOutput(powershell, [
      '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', CHATGPT_UIA_NEW_THREAD_SCRIPT,
      '-PayloadFile', payloadFile,
    ], 15000);
    if (!result.ok) {
      const error = new Error(result.stderr || result.stdout || 'Windows desktop did not open a new task');
      error.code = 'CHATGPT_UIA_NEW_THREAD_FAILED';
      throw error;
    }
    const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean);
    let parsed = null;
    try { parsed = JSON.parse(lines[lines.length - 1] || '{}'); } catch {}
    if (!parsed?.ok) {
      const error = new Error('Windows desktop did not confirm the new task');
      error.code = 'CHATGPT_UIA_NEW_THREAD_FAILED';
      throw error;
    }
    lastChatGptUiaActivation = { threadId: '', at: Date.now() };
    lastChatGptUiaNewThreadActivation = {
      at: Date.now(),
      scope: scope === 'project' ? 'project' : 'conversation',
      projectName: String(projectName || '').trim(),
    };
    return parsed;
  } finally {
    try { fs.unlinkSync(payloadFile); } catch {}
    if (watcherPaused) resumeChatGptUiaWatcher();
  }
}

async function handleCodexDraft(req, res) {
  let payload = {};
  try { payload = JSON.parse(await readBody(req) || '{}'); }
  catch { return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: '草稿同步请求格式不正确。' }); }
  const threadId = String(payload.threadId || '').trim();
  const text = String(payload.text || '');
  if (!isCodexThreadId(threadId)) return json(res, 400, { ok: false, code: 'THREAD_REQUIRED', message: '缺少有效的 session ID。' });
  if (text.length > 100000) return json(res, 413, { ok: false, code: 'DRAFT_TOO_LARGE', message: '草稿内容过长。' });
  try {
    const incomingAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const desktopAttachments = incomingAttachments.filter(item => String(item?.origin || '') === 'desktop');
    const uploadAttachments = incomingAttachments.filter(item => String(item?.origin || '') !== 'desktop');
    if (MAX_ATTACHMENTS > 0 && incomingAttachments.length > MAX_ATTACHMENTS) {
      return json(res, 400, { ok: false, code: 'BAD_ATTACHMENT', message: `附件最多一次同步 ${MAX_ATTACHMENTS} 个。` });
    }
    const attachmentSignature = String(payload.attachmentSignature || crypto.createHash('sha256')
      .update(JSON.stringify(incomingAttachments.map(item => ({
        name: String(item?.name || ''),
        type: String(item?.type || ''),
        dataUrl: String(item?.dataUrl || ''),
      }))))
      .digest('hex'));
    let cached = composerDraftAttachmentCache.get(threadId);
    const cacheUsable = cached?.signature === attachmentSignature
      && (cached.attachments || []).every(item => item?.filePath && fs.existsSync(item.filePath));
    if (!cacheUsable) {
      const decoded = decodeAttachments(uploadAttachments, `draft-${threadId}-${attachmentSignature.slice(0, 16)}`);
      cached = { signature: attachmentSignature, attachments: decoded, updatedAt: Date.now() };
      composerDraftAttachmentCache.set(threadId, cached);
    } else {
      cached.updatedAt = Date.now();
    }
    const result = await setChatGptDraftWithUia({
      threadId,
      text,
      attachments: cached.attachments || [],
      attachmentSignature,
      preserveExistingAttachmentCount: desktopAttachments.length,
    });
    return json(res, 200, {
      ok: true,
      threadId,
      text,
      method: result.method,
      commandId: result.commandId || '',
      attachmentCount: (cached.attachments || []).length + desktopAttachments.length,
      attachmentSignature,
      accepted: result.accepted === true,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    return json(res, 409, { ok: false, code: error.code || 'DRAFT_SYNC_FAILED', message: error.message || '草稿同步失败。' });
  }
}

function windowsUiaAssistantTexts(snapshot = null) {
  return (Array.isArray(snapshot?.visibleAssistantTexts) ? snapshot.visibleAssistantTexts : [])
    .map(item => ({
      text: String(item?.text || '').replace(/\s+/g, ' ').trim(),
      x: Number(item?.x) || 0,
      y: Number(item?.y) || 0,
    }))
    .filter(item => item.text);
}

function assistantTextDelta(rows = [], baselineTexts = []) {
  const remaining = new Map();
  for (const text of baselineTexts || []) remaining.set(text, (remaining.get(text) || 0) + 1);
  const delta = [];
  for (const row of rows) {
    const count = remaining.get(row.text) || 0;
    if (count > 0) remaining.set(row.text, count - 1);
    else delta.push(row);
  }
  return delta;
}

function rememberWindowsUiaSendRun({ threadId = '', clientRequestId = '', text = '', attachments = [], startedAt = '', baselineAssistantTexts = [] } = {}) {
  if (!threadId) return null;
  const createdAt = Date.parse(startedAt || '') || Date.now();
  const run = {
    threadId,
    clientRequestId,
    text: String(text || ''),
    attachments: (attachments || []).map(item => ({
      filePath: item?.filePath || '',
      name: item?.name || '',
      mime: item?.mime || '',
      size: Number(item?.size) || 0,
      kind: item?.kind || '',
    })),
    baselineAssistantTexts: Array.isArray(baselineAssistantTexts) ? baselineAssistantTexts : [],
    createdAt,
    startedAt: new Date(createdAt).toISOString(),
    updatedAt: new Date().toISOString(),
    sawRunning: false,
    final: '',
    completedAt: '',
  };
  const runs = windowsUiaSendRuns.get(threadId) || [];
  runs.push(run);
  windowsUiaSendRuns.set(threadId, runs.filter(item => item && Date.now() - item.createdAt < 180 * 24 * 60 * 60 * 1000).slice(-500));
  persistWindowsUiaSendRuns();
  return run;
}

function persistWindowsUiaSendRuns() {
  try {
    fs.mkdirSync(path.dirname(WINDOWS_UIA_SEND_RUNS_FILE), { recursive: true });
    const tempFile = `${WINDOWS_UIA_SEND_RUNS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      threads: Object.fromEntries(windowsUiaSendRuns),
    }), 'utf8');
    fs.renameSync(tempFile, WINDOWS_UIA_SEND_RUNS_FILE);
  } catch {}
}

function activeWindowsUiaSendRun(threadId = '', clientRequestId = '') {
  const runs = windowsUiaSendRuns.get(threadId) || [];
  if (clientRequestId) {
    const exact = [...runs].reverse().find(item => item.clientRequestId === clientRequestId);
    if (exact) return exact;
  }
  return [...runs].reverse().find(item => !item.completedAt && Date.now() - item.createdAt < 30 * 60 * 1000) || null;
}

function enrichStatusWithWindowsUiaRun(status, options = {}, snapshotOverride = null) {
  const threadId = status?.threadId || options.threadId || '';
  const run = activeWindowsUiaSendRun(threadId, options.clientRequestId || '');
  if (!run) return status;
  // The session log becomes authoritative as soon as the turn is complete.
  // Visible UI rows can shift when the conversation scrolls; an old answer
  // that re-enters the viewport must never be recorded as a new final answer.
  if (status?.status === 'complete' && String(status?.final || '').trim()) {
    run.final = String(status.final).trim();
    run.completedAt = status.completedAt || status.updatedAt || new Date().toISOString();
    run.updatedAt = status.updatedAt || run.completedAt;
    persistWindowsUiaSendRuns();
    return status;
  }
  const snapshot = snapshotOverride || readChatGptUiaSnapshot(12000);
  const title = resolveChatGptThreadTitle(threadId);
  if (!snapshot || scoreChatGptTaskTitleMatch(title, snapshot.currentTitle) < 98) return status;
  const rows = windowsUiaAssistantTexts(snapshot);
  const delta = assistantTextDelta(rows, run.baselineAssistantTexts);
  const latest = delta[delta.length - 1] || rows[rows.length - 1] || null;
  const currentSignature = rows.map(item => item.text).join('\n');
  const baselineSignature = (run.baselineAssistantTexts || []).join('\n');
  const changed = currentSignature !== baselineSignature;
  if (snapshot.desktopRunning) run.sawRunning = true;
  run.updatedAt = snapshot.updatedAt || new Date().toISOString();

  // Visible accessibility rows are useful for a live preview, but they are
  // not a reliable completion boundary: scrolling can make an older reply
  // enter the viewport just after a new send. Only the exact session log turn
  // above may finalize a run. This keeps same-title and rapid consecutive
  // sends from inheriting the previous task's answer.
  const common = {
    ...(status || {}),
    ok: true,
    available: true,
    threadId,
    sessionFile: status?.sessionFile || '',
    expectedUserMatched: true,
    turnUserMessage: run.text || (run.attachments.length ? ' ' : ''),
    turnUserMessageAt: run.startedAt,
    turnUserLabel: run.attachments.length ? `你 · ${summarizeHistoryAttachmentKinds(run.attachments)}` : '你',
    turnUserAttachments: run.attachments.map(item => historyAttachmentFromPath(item.filePath, threadId)),
    updatedAt: run.updatedAt,
  };
  if (run.final) {
    return {
      ...common,
      active: false,
      status: 'complete',
      completedAt: run.completedAt,
      durationMs: Math.max(0, Date.parse(run.completedAt) - run.createdAt),
      processText: '',
      preview: run.final,
      final: run.final,
      error: '',
      steps: [],
      plan: { available: false, items: [], completed: 0, total: 0, currentIndex: 0, progress: 0 },
      changes: [],
    };
  }
  return {
    ...common,
    active: true,
    status: snapshot.desktopRunning ? 'running' : 'waiting',
    durationMs: Math.max(0, Date.now() - run.createdAt),
    preview: delta.length && snapshot.desktopRunning
      ? delta.map(item => item.text).join('\n\n')
      : '已发送，等待 Codex 开始处理这条消息…',
    final: '',
    error: '',
  };
}

function mergeWindowsUiaHistory(history, threadId = '', limit = MAX_HISTORY_MESSAGES) {
  const base = history && typeof history === 'object' ? history : { ok: true, available: false, threadId, messages: [] };
  const messages = Array.isArray(base.messages) ? [...base.messages] : [];
  const runs = windowsUiaSendRuns.get(threadId) || [];
  const normalizedHistoryText = value => String(value || '').replace(/\s+/g, ' ').trim();
  const equivalentHistoryText = (left, right) => {
    const a = normalizedHistoryText(left);
    const b = normalizedHistoryText(right);
    if (a === b) return true;
    if (!a || !b || Math.abs(a.length - b.length) > 3) return false;
    return a.includes(b) || b.includes(a);
  };
  const nearMessage = (role, text, timestamp) => messages.find(item => {
    if (item?.role !== role || !equivalentHistoryText(item?.text, text)) return false;
    const left = Date.parse(item?.timestamp || '');
    const right = Date.parse(timestamp || '');
    return !Number.isFinite(left) || !Number.isFinite(right) || Math.abs(left - right) < 120000;
  });
  const hasNearMessage = (role, text, timestamp) => Boolean(nearMessage(role, text, timestamp));
  for (const run of runs) {
    const userText = run.text || (run.attachments.length ? ' ' : '');
    const realUserMessage = userText ? nearMessage('user', userText, run.startedAt) : null;
    const realUserAt = Date.parse(realUserMessage?.timestamp || run.startedAt || '');
    const realAssistantAfterRun = realUserMessage && messages.some(item => {
      if (item?.role !== 'assistant') return false;
      const at = Date.parse(item?.timestamp || '');
      return !Number.isFinite(at) || !Number.isFinite(realUserAt)
        || (at >= realUserAt - 1000 && at - realUserAt < 10 * 60 * 1000);
    });
    if (userText && !hasNearMessage('user', userText, run.startedAt)) {
      const attachmentRows = run.attachments.map(item => historyAttachmentFromPath(item.filePath, threadId));
      messages.push({
        role: 'user',
        label: attachmentRows.length ? `你 · ${summarizeHistoryAttachmentKinds(attachmentRows)}` : '你',
        text: userText,
        attachments: attachmentRows,
        timestamp: run.startedAt,
      });
    }
    if (run.final && !realAssistantAfterRun && !hasNearMessage('assistant', run.final, run.completedAt)) {
      messages.push({ role: 'assistant', label: 'Codex', text: run.final, attachments: [], steps: [], timestamp: run.completedAt });
    }
  }
  messages.sort((a, b) => (Date.parse(a?.timestamp || '') || 0) - (Date.parse(b?.timestamp || '') || 0));
  const max = Math.max(1, Math.min(Number(limit) || MAX_HISTORY_MESSAGES, MAX_HISTORY_MESSAGES));
  return { ...base, ok: true, available: Boolean(base.available || runs.length), threadId, messages: messages.slice(-max) };
}

async function activateNewCodexThread(cwd = '', anchorThreadId = '', options = {}) {
  await cdpActivateNewThread({ scope: 'project', cwd, anchorThreadId, projectName: options.projectName || '' });
}

async function activateNewRemoteCodexThread(target = {}) {
  rememberRemoteThreadMetaFromPayload({
    ...target,
    id: target.anchorThreadId || '',
    name: target.name || '',
  }, target.anchorThreadId || '');
  await cdpActivateNewThread({
    scope: 'project',
    cwd: '',
    anchorThreadId: '',
    projectName: target.projectName || '',
    remoteAlias: target.remoteAlias || '',
    remoteProjectId: target.remoteProjectId || target.projectId || '',
    projectId: target.projectId || target.remoteProjectId || '',
  });
}

async function activateNewProjectlessCodexThread(anchorThreadId = '') {
  await cdpActivateNewThread({ scope: 'conversation', anchorThreadId });
}

function validLocalDirectory(value) {
  const normalized = value ? path.normalize(value) : '';
  if (!normalized || !path.isAbsolute(normalized)) return '';
  try {
    return fs.statSync(normalized).isDirectory() ? normalized : '';
  } catch {
    return '';
  }
}

function normalizeNewThreadScope(payload = {}) {
  const raw = typeof payload.scope === 'string' ? payload.scope.trim().toLowerCase() : '';
  if (raw === 'conversation' || raw === 'project') return raw;
  if (payload.isProjectThread === false) return 'conversation';
  if (payload.isProjectThread === true) return 'project';
  return '';
}

function projectCwdOrEmpty(value) {
  const cwd = validLocalDirectory(value);
  if (!cwd) return '';
  return classifyThreadProject(cwd).isProjectThread ? cwd : '';
}

function resolveNewThreadTarget(payload = {}) {
  const scope = normalizeNewThreadScope(payload);
  const projectPath = projectCwdOrEmpty(typeof payload.projectPath === 'string' ? payload.projectPath : '');
  const rawProjectPath = typeof payload.projectPath === 'string' ? payload.projectPath.trim() : '';
  const projectName = String(payload.projectName || '').trim().slice(0, 120);
  const remoteAlias = safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || '');
  const remoteHostId = normalizeRemoteThreadHostId(payload.remoteHostId || '');
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';

  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }

  if (scope === 'conversation') {
    return { scope: 'conversation', cwd: '', anchorThreadId: threadId };
  }

  if (scope === 'project' && (payload.isRemoteThread === true || remoteAlias || remoteHostId || rawProjectPath.startsWith('/'))) {
    return {
      scope: 'project',
      cwd: '',
      projectPath: rawProjectPath,
      projectName: projectName || remoteAlias || '远程项目',
      projectKey: String(payload.projectKey || '').trim().slice(0, 240),
      remoteProjectId: String(payload.remoteProjectId || payload.projectId || '').trim().slice(0, 240),
      projectId: String(payload.projectId || payload.remoteProjectId || '').trim().slice(0, 240),
      remoteAlias,
      remoteHostId,
      anchorThreadId: threadId,
      isRemoteThread: true,
    };
  }

  if (scope === 'project' && projectPath) {
    return { scope: 'project', cwd: projectPath, anchorThreadId: threadId };
  }

  if (threadId) {
    const file = findCodexSessionFileByThreadId(threadId);
    const metaCwd = file ? readSessionMeta(file).cwd || '' : '';
    const metaProject = classifyThreadProject(validLocalDirectory(metaCwd) || '');
    if (metaProject.isProjectThread) {
      return { scope: 'project', cwd: metaProject.projectPath, anchorThreadId: threadId };
    }
    return { scope: 'conversation', cwd: '', anchorThreadId: threadId };
  }

  if (projectPath) return { scope: 'project', cwd: projectPath, anchorThreadId: '' };
  return { scope: 'conversation', cwd: '', anchorThreadId: '' };
}

async function handleNewCodexThread(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  try {
    const target = resolveNewThreadTarget(payload);
    if (target.isRemoteThread) {
      await activateNewRemoteCodexThread(target);
      touchCodexMiniSyncRevision({
        activeThreadSource: 'web-new-thread',
        activeThreadTitle: target.projectName || '',
      });
      return json(res, 200, {
        ok: true,
        pending: true,
        cwd: '',
        projectName: target.projectName,
        projectPath: target.projectPath || '',
        projectKey: target.projectKey || '',
        remoteAlias: target.remoteAlias || '',
        remoteHostId: target.remoteHostId || '',
        scope: 'project',
        message: `已在 Codex 打开“${target.projectName}”的新线程。`,
      });
    }
    const project = classifyThreadProject(target.cwd);
    if (IS_WINDOWS && fs.existsSync(CHATGPT_UIA_NEW_THREAD_SCRIPT)) {
      // Current Windows builds no longer expose CDP. Go directly through the
      // native control so opening a blank task does not inherit a CDP timeout.
      await activateNewChatGptThreadWithUia({
        scope: project.isProjectThread ? 'project' : 'conversation',
        projectName: project.projectName || target.projectName || '',
        anchorThreadId: target.anchorThreadId || '',
      });
    } else {
      try {
        if (project.isProjectThread) {
          await activateNewCodexThread(target.cwd, target.anchorThreadId, { projectName: target.projectName || '' });
        } else {
          await activateNewProjectlessCodexThread(target.anchorThreadId);
        }
      } catch (error) {
        if (!isCodexCdpUnavailableError(error)) throw error;
      }
    }
    touchCodexMiniSyncRevision({
      activeThreadSource: 'web-new-thread',
      activeThreadTitle: project.projectName || '',
    });
    return json(res, 200, {
      ok: true,
      pending: true,
      method: 'cdp-or-cli-session',
      cwd: project.isProjectThread ? target.cwd : '',
      projectName: project.projectName,
      projectPath: project.projectPath,
      projectKey: project.projectKey,
      scope: project.isProjectThread ? 'project' : 'conversation',
      message: project.isProjectThread
        ? `已在 Codex 打开“${project.projectName}”的新线程。`
        : '已在 Codex 打开一个新的对话线程。',
    });
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '新建线程失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained });
  }
}

function sanitizeFileName(name, fallback = 'attachment') {
  const base = path.basename(String(name || fallback)).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 100);
  return base || fallback;
}

function extensionForMime(mime) {
  if (mime === 'image/png') return '.png';
  if (mime === 'image/jpeg') return '.jpg';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/heic') return '.heic';
  if (mime === 'application/pdf') return '.pdf';
  if (mime === 'text/plain') return '.txt';
  if (mime === 'text/markdown') return '.md';
  if (mime === 'text/csv') return '.csv';
  if (mime === 'application/zip') return '.zip';
  return '.bin';
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value >= 1024 * 1024) return `${Math.round(value / 1024 / 1024)}MB`;
  if (value >= 1024) return `${Math.round(value / 1024)}KB`;
  return `${value}B`;
}

const IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const VIDEO_OR_FILE_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const CODEX_STATUS_TAIL_BYTES = Math.max(CODEX_SESSION_TAIL_BYTES, Math.ceil(IMAGE_ATTACHMENT_BYTES * 4 / 3) + 4 * 1024 * 1024);
function attachmentKindFromMime(mime = '', name = '') {
  const value = String(mime || '').toLowerCase();
  const fileName = String(name || '').toLowerCase();
  if (fileName.endsWith('.psd') || fileName.endsWith('.psb')) return 'file';
  if (value.includes('photoshop')) return 'file';
  if (value.startsWith('image/')) return 'image';
  if (value.startsWith('video/')) return 'video';
  return 'file';
}

function attachmentKindLabel(kind = 'file') {
  if (kind === 'image') return '图片';
  if (kind === 'video') return '视频';
  return '文件';
}

function decodeAttachment(attachment, index, requestDir = UPLOAD_DIR) {
  const dataUrl = String(attachment && attachment.dataUrl || '');
  const match = dataUrl.match(/^data:([^,]*),(.*)$/s);
  if (!match) throw new Error('附件数据格式不正确。');
  const header = String(match[1] || '');
  if (!/(^|;)base64(;|$)/i.test(header)) throw new Error('附件数据格式不正确。');
  const dataMime = header.split(';')[0] || '';
  const mime = String(attachment && attachment.type || dataMime || 'application/octet-stream').toLowerCase();
  const buffer = Buffer.from(String(match[2] || '').replace(/\s+/g, ''), 'base64');
  if (!buffer.length) throw new Error('附件数据为空。');
  if (MAX_ATTACHMENT_BYTES > 0 && buffer.length > MAX_ATTACHMENT_BYTES) throw new Error(`单个附件太大，请控制在 ${formatBytes(MAX_ATTACHMENT_BYTES)} 以内。`);
  const kind = attachmentKindFromMime(mime, attachment.name || '');
  const kindLimit = kind === 'image' ? IMAGE_ATTACHMENT_BYTES : VIDEO_OR_FILE_ATTACHMENT_BYTES;
  if (buffer.length > kindLimit) throw new Error(`单个${attachmentKindLabel(kind)}太大，请控制在 ${formatBytes(kindLimit)} 以内。`);
  fs.mkdirSync(requestDir, { recursive: true });
  const ext = path.extname(attachment.name || '') || extensionForMime(mime);
  const fallbackName = `attachment-${index}${ext}`;
  let fileName = sanitizeFileName(attachment.name || fallbackName, fallbackName);
  if (!path.extname(fileName) && ext) fileName += ext;
  const filePath = path.join(requestDir, `${String(index + 1).padStart(2, '0')}-${fileName}`);
  fs.writeFileSync(filePath, buffer);
  return { filePath, mime, name: attachment.name || fileName, size: buffer.length, kind, dataBase64: buffer.toString('base64') };
}

function decodeAttachments(input, requestId = '') {
  if (!Array.isArray(input)) return [];
  if (MAX_ATTACHMENTS > 0 && input.length > MAX_ATTACHMENTS) throw new Error(`附件最多一次发送 ${MAX_ATTACHMENTS} 个。`);
  const safeRequestId = sanitizeFileName(requestId || `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`, 'upload');
  const requestDir = path.join(UPLOAD_DIR, safeRequestId);
  return input.map((attachment, index) => decodeAttachment(attachment, index, requestDir));
}

async function pasteAndEnter(text, target = 'frontmost', attachments = [], threadId = '', options = {}) {
  if (target !== 'codex') {
    const error = new Error('当前版本已移除旧 macOS 自动化，只支持通过 CDP DOM 控制 Codex。');
    error.status = 400;
    error.code = 'UNSUPPORTED_TARGET';
    throw error;
  }
  return cdpSendTextToCodex(text, options.skipComposerClick ? '' : threadId, {
    settleMs: undefined,
    attachments,
    submitByEnter: Boolean(options.submitByEnter),
  });
}

function modelSwitchTargetForCurrent(current = {}, requestedTarget = '') {
  const explicit = String(requestedTarget || '').trim();
  if (COMMON_MODEL_TARGETS[explicit]) return COMMON_MODEL_TARGETS[explicit];
  const catalogTarget = findModelOption(explicit);
  if (catalogTarget) return catalogTarget;
  if (current.source === 'official' && current.version === '5.4') return COMMON_MODEL_TARGETS['relay-5.4'];
  if (current.source === 'official' && current.version === '5.5') return COMMON_MODEL_TARGETS['relay-5.5'];
  if (current.source === 'relay' && current.version === '5.4') return COMMON_MODEL_TARGETS['relay-5.5'];
  if (current.source === 'relay' && current.version === '5.5') return COMMON_MODEL_TARGETS['relay-5.4'];
  return COMMON_MODEL_TARGETS['relay-5.5'];
}

async function switchCodexGuiModel(threadId = '', targetKey = '') {
  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }
  const file = threadId ? findCodexSessionFileByThreadId(threadId) : findLatestCodexSessionFile();
  const current = file ? currentModelFromItems(readJsonlTailObjects(file, CODEX_SESSION_TAIL_BYTES)) : modelInfoFromId('');
  const target = modelSwitchTargetForCurrent(current, targetKey);

  const switchResult = await cdpSwitchComposerModel(threadId, target);

  return {
    ok: true,
    threadId,
    currentModel: current,
    targetModel: { ...target, available: true, updatedAt: new Date().toISOString(), actualDisplayName: switchResult.actualModelDisplayName || '' },
    switchResult,
    message: `已切换到 ${target.displayName}`,
  };
}

function reasoningModeTargetForCurrent(current = {}, requestedTarget = '') {
  const explicit = String(requestedTarget || '').trim();
  if (REASONING_MODE_TARGETS[explicit]) return REASONING_MODE_TARGETS[explicit];
  const order = ['low', 'medium', 'high', 'xhigh'];
  const currentIndex = order.indexOf(current.key);
  const nextKey = order[(currentIndex + 1 + order.length) % order.length] || 'medium';
  return REASONING_MODE_TARGETS[nextKey] || REASONING_MODE_TARGETS.medium;
}

async function switchCodexReasoningMode(threadId = '', targetKey = '') {
  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }
  const file = threadId ? findCodexSessionFileByThreadId(threadId) : findLatestCodexSessionFile();
  const current = file ? currentReasoningModeFromItems(readJsonlTailObjects(file, CODEX_SESSION_TAIL_BYTES)) : reasoningModeFromValue('');
  const target = reasoningModeTargetForCurrent(current, targetKey);

  await cdpSwitchComposerReasoning(threadId, target.displayName);

  return {
    ok: true,
    threadId,
    currentReasoningMode: current,
    targetReasoningMode: { ...target, available: true, updatedAt: new Date().toISOString() },
    message: `已切换推理模式为 ${target.displayName}`,
  };
}

function speedModeTargetForCurrent(current = {}, requestedTarget = '') {
  const explicit = String(requestedTarget || '').trim();
  if (SPEED_MODE_TARGETS[explicit]) return SPEED_MODE_TARGETS[explicit];
  const normalized = explicit.toLowerCase();
  if (normalized === 'fast' || normalized === 'quick' || normalized === '快速') return SPEED_MODE_TARGETS.fast;
  return SPEED_MODE_TARGETS.standard;
}

async function switchCodexSpeedMode(threadId = '', targetKey = '') {
  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }
  const target = speedModeTargetForCurrent({}, targetKey);
  const switchResult = await cdpSwitchComposerSpeed(threadId, target.displayName);
  return {
    ok: true,
    threadId,
    targetSpeedMode: { ...target, available: true, updatedAt: new Date().toISOString() },
    switchResult,
    message: `已切换速度为 ${target.displayName}`,
  };
}

async function switchCodexPermissionMode(threadId = '', targetKey = '') {
  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }
  const target = PERMISSION_MODE_TARGETS[String(targetKey || '').trim()];
  if (!target) {
    const error = new Error('权限模式不正确。');
    error.status = 400;
    error.code = 'BAD_PERMISSION_MODE';
    throw error;
  }
  const switchResult = await cdpSwitchPermissionMode(threadId, target.key);
  const updatedAt = new Date().toISOString();
  return {
    ok: true,
    threadId,
    targetPermissionMode: { ...target, available: true, displayText: switchResult.afterText || target.label, updatedAt },
    switchResult,
    message: `已切换权限为 ${target.label}`,
  };
}

async function stopCodexResponse(threadId = '') {
  await cdpStopCodexResponse(threadId);
}

async function runCodexThreadCommand(threadId, command, options = {}) {
  if (threadId && !isCodexThreadId(threadId)) {
    const error = new Error('线程 ID 不正确。');
    error.status = 400;
    error.code = 'BAD_THREAD_ID';
    throw error;
  }

  if (command === 'archive') {
    await cdpRunThreadAction(threadId, 'archive');
    return { message: '已归档当前 Codex 线程。' };
  }

  if (command === 'pin') {
    try {
      await cdpRunThreadAction(threadId, 'pin', { pinned: options.pinned });
      return { message: options.pinned ? '已置顶当前 Codex 线程。' : '已取消置顶当前 Codex 线程。' };
    } catch (error) {
      // ChatGPT 新版默认不开放 CDP 时，仍保留桥接端的置顶状态，避免网页/手机端
      // 点击置顶直接报错并丢失状态。桌面端恢复 CDP 后会继续尝试同步真实菜单状态。
      const text = String(error?.message || error || '');
      if (/CDP|调试端口|WebSocket|页面不可用|连接超时/i.test(text)) {
        return {
          message: options.pinned ? '已记录置顶当前 Codex 线程（桌面端暂不可控）。' : '已记录取消置顶当前 Codex 线程（桌面端暂不可控）。',
          localOnly: true,
        };
      }
      throw error;
    }
  }

  if (command === 'rename') {
    const name = String(options.name || '').replace(/\s+/g, ' ').trim();
    if (!name) {
      const error = new Error('新名称不能为空。');
      error.status = 400;
      error.code = 'EMPTY_THREAD_NAME';
      throw error;
    }
    if (name.length > 120) {
      const error = new Error('新名称太长，请控制在 120 个字符以内。');
      error.status = 400;
      error.code = 'THREAD_NAME_TOO_LONG';
      throw error;
    }
    await cdpRunThreadAction(threadId, 'rename', { name });
    return { message: '已重命名当前 Codex 线程。', name };
  }

  const error = new Error('不支持的线程操作。');
  error.status = 400;
  error.code = 'BAD_THREAD_ACTION';
  throw error;
}

async function handleThreadAction(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const action = String(payload.action || '').trim();
  if (!isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }

  try {
    const state = readCodexMiniState();
    let result;
    if (action === 'archive') {
      result = await runCodexThreadCommand(threadId, 'archive');
      state.archivedThreadIds = setThreadSetMembership(state.archivedThreadIds, threadId, true);
      state.pinnedThreadIds = setThreadSetMembership(state.pinnedThreadIds, threadId, false);
    } else if (action === 'pin' || action === 'unpin') {
      const pinned = action === 'pin';
      result = await runCodexThreadCommand(threadId, 'pin', { pinned });
      state.pinnedThreadIds = setThreadSetMembership(state.pinnedThreadIds, threadId, pinned);
    } else if (action === 'rename') {
      result = await runCodexThreadCommand(threadId, 'rename', { name: payload.name });
      state.titleOverrides = state.titleOverrides || {};
      state.titleOverrides[threadId] = { name: result.name, renamedAt: new Date().toISOString() };
    } else {
      return json(res, 400, { ok: false, code: 'BAD_THREAD_ACTION', message: '不支持的线程操作。' });
    }
    writeCodexMiniState(state);
    touchCodexMiniSyncRevision();
    const nextThreadId = action === 'archive' ? (listCodexThreads(120)[0]?.id || '') : threadId;
    return json(res, 200, {
      ok: true,
      action,
      threadId,
      nextThreadId,
      syncRevision: Number(readCodexMiniState().syncRevision) || 0,
      ...result,
    });
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '线程操作失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained });
  }
}

async function handleStopCodex(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  if (threadId && !isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }

  try {
    await stopCodexResponse(threadId);
    return json(res, 200, { ok: true, threadId, message: '已向 Codex 发送终止指令。' });
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'STOP_FAILED', message: error.message || '终止失败。', details: error.details || null });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained });
  }
}

async function handleModelSwitch(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const target = typeof payload.target === 'string' ? payload.target : '';
  try {
    const result = await switchCodexGuiModel(threadId, target);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '切换模型失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 切换 Codex 模型。请确认线程守护 App 正在运行。' });
  }
}

async function handleReasoningMode(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const target = typeof payload.target === 'string' ? payload.target : '';
  try {
    const result = await switchCodexReasoningMode(threadId, target);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '切换推理模式失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 切换 Codex 推理模式。请确认线程守护 App 正在运行。' });
  }
}

async function handleSpeedMode(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const target = typeof payload.target === 'string' ? payload.target : '';
  try {
    const result = await switchCodexSpeedMode(threadId, target);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '切换速度失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 切换 Codex 速度。请确认线程守护 App 正在运行。' });
  }
}

async function handleApprovalMode(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const target = typeof payload.target === 'string' ? payload.target : '';
  try {
    const result = await switchCodexPermissionMode(threadId, target);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '切换权限模式失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 切换 Codex 权限模式。请确认线程守护 App 正在运行。' });
  }
}

async function handleQueuePromote(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const queueIndex = Number.isFinite(payload.queueIndex) ? Math.max(0, Math.floor(payload.queueIndex)) : 0;
  const queueText = typeof payload.queueText === 'string' ? payload.queueText : '';
  if (threadId && !isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }
  try {
    const result = await cdpPromoteQueuedMessage(threadId, queueIndex, queueText);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '引导排队消息失败。', details: error.details });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 引导排队消息，请确认 Codex 正在运行且有排队' });
  }
}

async function handleQueueDelete(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const queueIndex = Number.isFinite(payload.queueIndex) ? Math.max(0, Math.floor(payload.queueIndex)) : 0;
  const queueText = typeof payload.queueText === 'string' ? payload.queueText : '';
  if (threadId && !isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }
  try {
    const result = await cdpDeleteQueuedMessage(threadId, queueIndex, queueText);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '删除排队消息失败。', details: error.details });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 删除排队消息，请确认 Codex 正在运行且有排队' });
  }
}

async function handleQueueList(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  if (threadId && !isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }
  try {
    const result = await cdpListQueuedMessages(threadId);
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '读取排队失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 读取排队列表' });
  }
}

async function handleComposerMenu(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const trigger = typeof payload.trigger === 'string' ? payload.trigger : '@';
  if (!['@', '/'].includes(trigger)) {
    return json(res, 400, { ok: false, code: 'BAD_TRIGGER', message: '只支持 @ 或 / 触发' });
  }
  if (threadId && !isCodexThreadId(threadId)) {
    return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  }
  try {
    // 短缓存：同一线程的 @ / 斜杠候选短时间内基本不变，反复开关菜单直接命中缓存秒回；
    // 并发同 key 请求复用同一次读取（cdpReadShared 内含 in-flight 去重）
    const result = await cdpReadShared(`composer-menu:${trigger}:${threadId}`, 6000, () => cdpFetchComposerMenu(threadId, trigger));
    return json(res, 200, result);
  } catch (error) {
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '读取 Codex 菜单失败。' });
    }
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '没能通过 CDP DOM 读取 Codex 菜单，请确认线程守护 App 正在运行' });
  }
}

async function handleApprovalPrompt(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const threadId = url.searchParams.get('thread') || '';
    if (threadId && !isCodexThreadId(threadId)) {
      return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
    }
    const result = await cdpReadShared(`approval-prompt:${threadId}`, 900, () => cdpReadApprovalPrompt(threadId));
    return json(res, 200, result);
  } catch (error) {
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: '读取 Codex 审批弹窗失败。' });
  }
}

async function handleApprovalPromptAction(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const threadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const action = typeof payload.action === 'string' ? payload.action : '';
  const text = typeof payload.text === 'string' ? payload.text : '';
  if (threadId && !isCodexThreadId(threadId)) return json(res, 400, { ok: false, code: 'BAD_THREAD_ID', message: '线程 ID 不正确。' });
  if (!['allow', 'allowAlways', 'deny', 'submit'].includes(action)) return json(res, 400, { ok: false, code: 'BAD_APPROVAL_ACTION', message: '审批操作不正确。' });

  try {
    const result = await cdpActOnApprovalPrompt(threadId, action, text);
    return json(res, 200, { ok: true, ...result, message: action === 'deny' ? '已拒绝 Codex 审批' : '已提交 Codex 审批' });
  } catch (error) {
    const explained = explainTargetError(error, 'codex');
    return json(res, 500, { ok: false, ...explained, message: error.message || '操作 Codex 审批弹窗失败。' });
  }
}

async function handleSend(req, res) {
  if (!isAuthorized(req)) {
    return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。请使用启动服务时打印出来的完整手机链接。' });
  }

  let payload;
  try {
    const body = await readBody(req);
    payload = JSON.parse(body || '{}');
  } catch (error) {
    return json(res, error.status || 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  const text = typeof payload.text === 'string' ? payload.text : '';
  const target = payload.target === 'codex' ? 'codex' : 'frontmost';
  let selectedThreadId = typeof payload.threadId === 'string' ? payload.threadId : '';
  const isRemoteThreadSend = payload.isRemoteThread === true || Boolean(safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || '') || normalizeRemoteThreadHostId(payload.remoteHostId || ''));
  if (isRemoteThreadSend) rememberRemoteThreadMetaFromPayload(payload, selectedThreadId);
  // The Codex CDP worker is an independent window. Never trust a previous sync cache
  // for sends: always click the selected thread immediately before inserting.
  const assumeThreadSynced = false;
  const expectNewThread = payload.expectNewThread === true && target === 'codex' && !selectedThreadId;
  const directPasteWithoutClick = payload.directPasteWithoutClick === true && expectNewThread;
  const previousThreadId = isCodexThreadId(payload.previousThreadId) ? payload.previousThreadId : '';
  const rawExpectedNewThreadCwd = typeof payload.expectedCwd === 'string' ? payload.expectedCwd.trim() : '';
  const expectedNewThreadCwd = validLocalDirectory(rawExpectedNewThreadCwd);
  const clientRequestId = normalizeClientRequestId(payload.clientRequestId);
  cleanupRecentSendRequests();
  if (clientRequestId) {
    const existing = recentSendRequests.get(clientRequestId);
    if (existing?.result) return json(res, 200, { ...existing.result, duplicate: true });
    if (existing?.watch) {
      return json(res, 200, {
        ok: true,
        duplicate: true,
        message: '这条发送请求已经被接收，正在继续等待 Codex 回复。',
        target,
        sentAt: existing.sentAt,
        watch: existing.watch,
      });
    }
  }
  const requestedAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const desktopComposerAttachments = requestedAttachments.filter(item => String(item?.origin || '') === 'desktop');
  let attachments = [];
  try {
    attachments = decodeAttachments(
      requestedAttachments.filter(item => String(item?.origin || '') !== 'desktop'),
      clientRequestId,
    );
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_ATTACHMENT', message: error.message || '附件不正确。' });
  }
  if (!text.trim() && !attachments.length && !desktopComposerAttachments.length) {
    return json(res, 400, { ok: false, code: 'EMPTY_MESSAGE', message: '请输入文字或添加附件。' });
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return json(res, 413, { ok: false, code: 'TEXT_TOO_LONG', message: `文字太长了，请控制在 ${MAX_TEXT_LENGTH} 字以内。` });
  }

  const sendFingerprint = sendRequestFingerprint({
    text,
    target,
    threadId: selectedThreadId,
    remoteAlias: safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || ''),
    remoteHostId: normalizeRemoteThreadHostId(payload.remoteHostId || ''),
    expectedCwd: rawExpectedNewThreadCwd,
    attachments,
  });
  const recentFingerprintSend = recentSendFingerprints.get(sendFingerprint);
  if (recentFingerprintSend && recentFingerprintSend.clientRequestId !== clientRequestId) {
    if (recentFingerprintSend.result) {
      return json(res, 200, { ...recentFingerprintSend.result, duplicate: true, deduplicatedBy: 'message-fingerprint' });
    }
    if (recentFingerprintSend.watch) {
      return json(res, 200, {
        ok: true,
        duplicate: true,
        deduplicatedBy: 'message-fingerprint',
        message: '相同消息已经被接收，正在继续等待 Codex 回复。',
        target,
        sentAt: recentFingerprintSend.sentAt,
        watch: recentFingerprintSend.watch,
      });
    }
  }

  try {
    const watchSince = new Date(Date.now() - 150).toISOString();
    const watchSinceMs = Date.parse(watchSince) || Date.now();
    const watchFile = expectNewThread ? null : selectedThreadId ? findCodexSessionFileByThreadId(selectedThreadId) : findLatestCodexSessionFile();
    let watchFileSizeBefore = 0;
    if (watchFile) {
      try { watchFileSizeBefore = fs.statSync(watchFile).size; } catch {}
    }
    let watch = target === 'codex' ? {
      since: watchSince,
      threadId: selectedThreadId,
      sessionFile: watchFile ? path.basename(watchFile) : '',
      expectNewThread,
      excludeThreadId: expectNewThread ? previousThreadId : '',
      cwd: expectNewThread ? (isRemoteThreadSend ? rawExpectedNewThreadCwd : expectedNewThreadCwd) : '',
      expectedUserText: text,
      clientRequestId,
      remoteAlias: isRemoteThreadSend ? safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || '') : '',
      remoteHostId: isRemoteThreadSend ? (payload.remoteHostId || '') : '',
    } : null;
    if (clientRequestId) {
      recentSendRequests.set(clientRequestId, {
        createdAt: Date.now(),
        sentAt: new Date().toISOString(),
        watch,
      });
    }
    recentSendFingerprints.set(sendFingerprint, {
      clientRequestId,
      createdAt: Date.now(),
      sentAt: new Date().toISOString(),
      watch,
    });
    let sendMethod = 'cdp';
    let directUiaError = null;
    const canSendWithWindowsUia = IS_WINDOWS && target === 'codex' && !expectNewThread && selectedThreadId && !isRemoteThreadSend;
    const canSendNewWithWindowsUia = IS_WINDOWS
      && target === 'codex'
      && expectNewThread
      && !isRemoteThreadSend
      && Date.now() - Number(lastChatGptUiaNewThreadActivation.at || 0) < 2 * 60 * 1000;
    const sendWithWindowsUia = async () => {
      const uiaSend = await sendChatGptMessageWithUia({
        threadId: selectedThreadId,
        text,
        attachments,
        preserveExistingAttachments: requestedAttachments.length > 0,
      });
      if (!uiaSend?.ok) throw new Error('Windows UI Automation sender did not return success');
      // Once the native sender has pressed Enter, it is the sole owner of this
      // user action.  A busy desktop task can keep that submission queued for
      // longer than the normal session-log confirmation window.  Starting the
      // CLI in that interval creates two real turns when the queued Enter is
      // eventually accepted.
      sendMethod = 'windows-uia-pending';
      rememberWindowsUiaSendRun({
        threadId: selectedThreadId,
        clientRequestId,
        text,
        attachments,
        startedAt: watchSince,
        baselineAssistantTexts: uiaSend.baselineAssistantTexts || [],
      });
      if (text && watchFile) {
        const written = await waitForSessionTextAfterOffset(watchFile, watchFileSizeBefore, text, 8000);
        if (written) sendMethod = 'windows-uia';
      }
    };

    if (canSendNewWithWindowsUia) {
      const uiaSend = await sendNewChatGptMessageWithUia({ text, attachments });
      if (!uiaSend?.ok) throw new Error('Windows UI Automation sender did not submit the first new-task message');
      sendMethod = 'windows-uia-new';
    }

    // The current Windows Codex app does not expose a CDP port. Waiting for
    // CDP to time out before using the native UI can exceed the HTTPS tunnel
    // request window, even though the desktop click itself succeeds.
    if (canSendWithWindowsUia) {
      try {
        await sendWithWindowsUia();
      } catch (caught) {
        directUiaError = caught;
        appendCodexCliFallbackLog({ event: 'uia-send-failed', threadId: selectedThreadId, detail: String(caught?.message || caught).slice(0, 1200) });
      }
    }

    if (canSendWithWindowsUia && directUiaError) {
      // A native Enter can succeed just before UIA loses the re-rendered DOM.
      // Check the authoritative session log first so a fallback can never
      // submit the same message twice.
      const alreadyWritten = await waitForSessionTextAfterOffset(watchFile || '', watchFileSizeBefore, text, 3500);
      if (alreadyWritten) {
        sendMethod = 'windows-uia-session-confirmed';
        directUiaError = null;
      } else {
        // Resume through the official Codex CLI only when no user message was
        // written by UIA. This path does not touch the desktop composer/draft.
        if (desktopComposerAttachments.length) throw directUiaError;
        const cliSafe = (attachments || []).every(item => item?.kind === 'image');
        if (!cliSafe) throw directUiaError;
        const fallback = await runCodexCliFallback({
          threadId: selectedThreadId,
          text,
          cwd: watchFile ? (readSessionMeta(watchFile).cwd || '') : '',
          attachments,
          expectNewThread: false,
          sessionFile: watchFile || '',
        });
        if (!fallback?.ok) throw directUiaError;
        sendMethod = 'codex-cli-session';
        directUiaError = null;
      }
    }

    try {
      if (sendMethod === 'cdp') {
        // Never hand an existing Windows desktop task to a second sender after
        // native UI submission fails. The CLI fallback can press Enter while a
        // desktop draft is focused, producing an unrelated/duplicate message.
        await pasteAndEnter(text, target, attachments, selectedThreadId, { assumeThreadSynced, skipComposerClick: directPasteWithoutClick, submitByEnter: true });
      }
      if (isCodexThreadId(selectedThreadId)) {
        updateCodexMiniActiveThread(selectedThreadId, isRemoteThreadSend ? 'send-target-remote' : 'send-target', {
          title: typeof payload.threadTitle === 'string' ? payload.threadTitle : (typeof payload.projectName === 'string' ? payload.projectName : ''),
        });
      }
    } catch (error) {
      // 新版 ChatGPT/Codex 默认可能没有 CDP 端口。仅对本机 Codex 回退到官方 CLI，
      // CLI 使用同一 CODEX_HOME 写 session 文件，桌面端和手机端随后会读到完全相同的任务。
      if (target !== 'codex' || !isCodexCdpUnavailableError(error)) throw error;
      let uiaError = directUiaError;
      if (IS_WINDOWS && !expectNewThread && selectedThreadId && !directUiaError) {
        try {
          await sendWithWindowsUia();
        } catch (caught) {
          uiaError = caught;
          appendCodexCliFallbackLog({ event: 'uia-send-failed', threadId: selectedThreadId, detail: String(caught?.message || caught).slice(0, 1200) });
        }
      }
      if (!sendMethod.startsWith('windows-uia')) {
        if (isRemoteThreadSend) throw uiaError || error;
        if (desktopComposerAttachments.length) throw uiaError || error;
        const fallback = await runCodexCliFallback({
          threadId: selectedThreadId,
          text,
          cwd: expectNewThread ? expectedNewThreadCwd : (watchFile ? (readSessionMeta(watchFile).cwd || '') : ''),
          attachments,
          expectNewThread,
          sessionFile: watchFile || '',
        });
        if (!fallback?.ok) throw uiaError || error;
        sendMethod = 'codex-cli-session';
      }
      const fallbackState = updateCodexMiniActiveThread(selectedThreadId || threadIdFromSessionFile(watchFile || ''), 'send-target-fallback', {
        title: typeof payload.threadTitle === 'string' ? payload.threadTitle : (typeof payload.projectName === 'string' ? payload.projectName : ''),
      });
      if (fallbackState?.activeThreadId) {
        selectedThreadId = fallbackState.activeThreadId;
      }
    }
    if (expectNewThread && watch) {
      const newSessionFile = isRemoteThreadSend ? null : await waitForCodexSessionFileForNewSend({
        sinceMs: watchSinceMs,
        text,
        cwd: expectedNewThreadCwd,
        excludeThreadId: previousThreadId,
      }, sendMethod === 'codex-cli-session' ? 12000 : sendMethod === 'windows-uia-new' ? 8000 : 2600);
      if (newSessionFile) {
        const newThreadId = threadIdFromSessionFile(newSessionFile);
        if (sendMethod === 'windows-uia-new') lastChatGptUiaNewThreadActivation = { at: 0, scope: '', projectName: '' };
        updateCodexMiniActiveThread(newThreadId, 'send-created-thread', {
          title: typeof payload.threadTitle === 'string' ? payload.threadTitle : (typeof payload.projectName === 'string' ? payload.projectName : ''),
        });
        watch = {
          ...watch,
          threadId: newThreadId,
          sessionFile: path.basename(newSessionFile),
          expectNewThread: false,
          excludeThreadId: '',
        };
      } else if (isRemoteThreadSend) {
        const remoteThread = await waitForRemoteCodexThreadForNewSend({
          remoteAlias: payload.remoteAlias || payload.sshAlias || '',
          remoteHostId: payload.remoteHostId || '',
          projectName: payload.projectName || '',
          cwd: rawExpectedNewThreadCwd,
          text,
          sinceMs: watchSinceMs,
        });
        if (remoteThread) {
          rememberRemoteThreadMeta(remoteThread);
          updateCodexMiniActiveThread(remoteThread.id, 'send-created-remote-thread', {
            title: remoteThread.projectName || payload.projectName || '',
          });
          watch = {
            ...watch,
            threadId: remoteThread.id,
            sessionFile: '',
            remoteSessionFile: remoteThread.remoteSessionFile || '',
            remote: true,
            remoteAlias: remoteThread.remoteAlias || payload.remoteAlias || '',
            remoteHostId: remoteThread.remoteHostId || payload.remoteHostId || '',
            cwd: remoteThread.cwd || rawExpectedNewThreadCwd,
            expectNewThread: false,
            excludeThreadId: '',
          };
        } else {
          watch = {
            ...watch,
            remote: true,
            remoteAlias: safeRemoteSshAlias(payload.remoteAlias || payload.sshAlias || ''),
            remoteHostId: payload.remoteHostId || '',
            cwd: rawExpectedNewThreadCwd,
            expectNewThread: true,
            excludeThreadId: previousThreadId,
          };
        }
      }
    }
    const result = {
      ok: true,
      message: sendMethod === 'cdp'
        ? '已同步发送到 Codex。'
        : sendMethod.startsWith('windows-uia')
          ? '已通过桌面界面发送，正在同步桌面端与手机端。'
          : '已通过本机 Codex 会话发送，正在同步桌面端与手机端。',
      target,
      sentAt: new Date().toISOString(),
      attachments: attachments.map(item => ({ name: item.name, size: item.size, type: item.mime })),
      watch,
    };
    if (clientRequestId) {
      recentSendRequests.set(clientRequestId, {
        createdAt: Date.now(),
        sentAt: result.sentAt,
        watch,
        result,
      });
    }
    recentSendFingerprints.set(sendFingerprint, {
      clientRequestId,
      createdAt: Date.now(),
      sentAt: result.sentAt,
      watch,
      result,
    });
    return json(res, 200, result);
  } catch (error) {
    if (clientRequestId) recentSendRequests.delete(clientRequestId);
    const fingerprintEntry = recentSendFingerprints.get(sendFingerprint);
    if (fingerprintEntry?.clientRequestId === clientRequestId) recentSendFingerprints.delete(sendFingerprint);
    if (error && error.status) {
      return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '发送失败。' });
    }
    if (error?.code === 'CODEX_CLI_FALLBACK_FAILED' || error?.code === 'CODEX_CLI_MESSAGE_NOT_CONFIRMED') {
      return json(res, 503, {
        ok: false,
        code: error.code,
        message: '消息未送达当前桌面任务，已停止等待。请保持当前桌面任务打开后重试一次。',
        detail: error.detail || error.message || '',
      });
    }
    const explained = explainTargetError(error, target);
    return json(res, 500, { ok: false, ...explained });
  }
}

// 手机网页首屏按哪种主题渲染：优先用手机自己写的 codexMiniTheme cookie，
// 全局 appearanceSettings 会被电脑端/手机端互相覆盖（light/dark 来回翻），不能作为手机端首屏的依据。
function requestPrefersLightTheme(req) {
  const cookie = String((req.headers && req.headers.cookie) || '');
  const match = /(?:^|;\s*)codexMiniTheme=(light|dark)(?:\s*;|\s*$)/.exec(cookie);
  if (match) return match[1] === 'light';
  return true;
}

// 同一份规范序列化，签名端和验签端必须一致（固定字段顺序，避免 key 顺序导致验签失败）
function canonicalWebManifestPayload(m) {
  return JSON.stringify({
    version: Number(m.version) || 0,
    generatedAt: m.generatedAt || '',
    disabled: !!m.disabled,
    files: (Array.isArray(m.files) ? m.files : []).map(f => ({ path: String(f.path), sha256: String(f.sha256), size: Number(f.size) || 0 })),
  });
}

function isSafeWebAssetPath(rel) {
  if (!rel || typeof rel !== 'string') return false;
  if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\') || path.isAbsolute(rel) || rel.startsWith('.')) return false;
  return WEB_UPDATE_SAFE_EXT.has(path.extname(rel).toLowerCase());
}

function readWebCacheVersion() {
  try {
    const v = Number(String(fs.readFileSync(path.join(WEB_CACHE_DIR, '.version'), 'utf8')).trim());
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch { return 0; }
}

// 同名文件若已在已验证的 web-cache 里，返回缓存路径；否则空（回退内置 public）
function webCacheFilePath(relSafe) {
  if (WEB_CACHE_VERSION <= 0 || !relSafe) return '';
  const p = path.join(WEB_CACHE_DIR, relSafe);
  try { if (fs.statSync(p).isFile()) return p; } catch {}
  return '';
}

function httpGetBuffer(urlStr, timeoutMs = 8000, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let mod;
    try { mod = String(urlStr).startsWith('https:') ? require('https') : require('http'); } catch (e) { return reject(e); }
    const req = mod.get(urlStr, { timeout: timeoutMs }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size > maxBytes) { req.destroy(); reject(new Error('too large')); } else chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function verifyWebManifest(rawBuf) {
  const obj = JSON.parse(rawBuf.toString('utf8'));
  const sig = obj.signature;
  if (typeof sig !== 'string' || !sig) throw new Error('no signature');
  const ok = crypto.verify(null, Buffer.from(canonicalWebManifestPayload(obj), 'utf8'), crypto.createPublicKey(WEB_UPDATE_PUBLIC_KEY_PEM), Buffer.from(sig, 'base64'));
  if (!ok) throw new Error('bad signature');
  return obj;
}

async function checkWebUpdate() {
  if (!WEB_UPDATE_ENABLED) return;
  let manifest;
  try {
    const raw = await httpGetBuffer(WEB_UPDATE_MANIFEST_URL, 8000, 256 * 1024);
    manifest = verifyWebManifest(raw); // 验签失败抛错 → 不更新
  } catch { return; } // 离线 / 验签失败 / 解析失败 → 保持现状
  const version = Number(manifest.version) || 0;
  if (manifest.disabled) { // 急停开关：清缓存回退内置
    if (WEB_CACHE_VERSION !== 0) {
      try { fs.rmSync(WEB_CACHE_DIR, { recursive: true, force: true }); } catch {}
      WEB_CACHE_VERSION = 0;
      console.log('[web-update] disabled by manifest, reverted to bundled');
    }
    return;
  }
  if (version <= WEB_CACHE_VERSION) return; // 不比本地新
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  if (!files.length) return;
  const staging = `${WEB_CACHE_DIR}.staging-${version}`;
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    for (const f of files) {
      const rel = String(f.path || '');
      if (!isSafeWebAssetPath(rel)) throw new Error('unsafe path: ' + rel);
      const buf = await httpGetBuffer(new URL(rel, WEB_UPDATE_MANIFEST_URL).toString(), 15000, 16 * 1024 * 1024);
      if (crypto.createHash('sha256').update(buf).digest('hex') !== String(f.sha256)) throw new Error('hash mismatch: ' + rel);
      const dest = path.join(staging, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
    }
    // 全部验证通过 → 原子换入（staging 和 web-cache 同父目录，rename 原子）
    fs.rmSync(WEB_CACHE_DIR, { recursive: true, force: true });
    fs.renameSync(staging, WEB_CACHE_DIR);
    fs.writeFileSync(path.join(WEB_CACHE_DIR, '.version'), String(version));
    WEB_CACHE_VERSION = version;
    console.log(`[web-update] applied v${version}: ${files.map(f => f.path).join(', ')}`);
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
    console.warn('[web-update] failed, kept current:', error && error.message || error);
  }
}

function startWebUpdateWatcher() {
  if (!WEB_UPDATE_ENABLED) return;
  WEB_CACHE_VERSION = readWebCacheVersion();
  setTimeout(() => { checkWebUpdate().catch(() => {}); }, 12000);
  setInterval(() => { checkWebUpdate().catch(() => {}); }, Math.max(15 * 60 * 1000, WEB_UPDATE_CHECK_INTERVAL_MS));
}

function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';

  const bundledPath = path.normalize(path.join(PUBLIC_DIR, pathname));
  const relative = path.relative(PUBLIC_DIR, bundledPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  // 前端热更新：同名文件若已在已验证的 web-cache 里，优先用缓存版
  const filePath = webCacheFilePath(relative) || bundledPath;

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath);
    // 浅色外观时在服务端直接写对首屏 meta：theme-color 影响 Safari 顶部，
    // apple-mobile-web-app-status-bar-style 只在主屏幕 Web App 启动时读取，JS 运行时改不了
    if ((ext === '.html' || ext === '.webmanifest') && requestPrefersLightTheme(req)) {
      data = Buffer.from(
        data.toString('utf8')
          // 主屏幕 Web App 启动首帧若是深色，iOS 会把状态栏取色锁死，之后 JS 再切浅色也不跟。
          // 直接在 <html> 写上 theme-light，让首帧即浅色，状态栏才会取到浅色。
          .replace('<html lang="zh-CN">', '<html lang="zh-CN" class="theme-light">')
          .replace('<meta name="theme-color" content="#000000" />', '<meta name="theme-color" content="#f7f7fa" />')
          .replace('<meta name="apple-mobile-web-app-status-bar-style" content="black" />', '<meta name="apple-mobile-web-app-status-bar-style" content="default" />')
          .replace('"background_color": "#0d0d0d"', '"background_color": "#f2f2f7"')
          .replace('"theme_color": "#0d0d0d"', '"theme_color": "#f7f7fa"'),
        'utf8'
      );
    }
    const headers = {
      'content-type': mimeTypes[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'content-length': data.length,
    };
    if (ext === '.html' && url.searchParams.get('token') === TOKEN) {
      headers['set-cookie'] = `codexMiniToken=${encodeURIComponent(TOKEN)}; Path=/; SameSite=Lax; Max-Age=31536000`;
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function getLanApiBases() {
  const nets = os.networkInterfaces();
  const bases = new Set();
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) bases.add(`http://${net.address}:${PORT}`);
    }
  }
  return [...bases];
}

function handleClientConfig(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  const entitlement = BETA_MODE ? currentCodexMiniEntitlement() : { active: !LOCAL_ONLY_MODE };
  const betaRelayBases = BETA_MODE && entitlement.active ? [betaRelayBaseForDevice(entitlement.deviceId)] : [];
  const betaRelayUnlocked = Boolean(betaRelayBases.length);
  const localOnly = BETA_MODE ? !betaRelayUnlocked : LOCAL_ONLY_MODE;
  return json(res, 200, {
    ok: true,
    service: 'codex-mini',
    appName: APP_NAME,
    platform: LOCAL_PLATFORM,
    platformLabel: LOCAL_PLATFORM_LABEL,
    osRelease: os.release(),
    betaMode: BETA_MODE,
    localOnly,
    localApiBases: getLanApiBases(),
    relayApiBases: betaRelayUnlocked ? betaRelayBases : (localOnly ? [] : RELAY_BASES),
    betaRelayUnlocked,
    license: BETA_MODE ? { active: entitlement.active, reason: entitlement.reason || '', plan: entitlement.plan || '', expiresAt: entitlement.expiresAt || '', deviceId: entitlement.deviceId || getCodexMiniDeviceId(), purchaseURLs: codexMiniPurchaseURLs() } : null,
    modelOptions: (() => {
      const preferred = [
        COMMON_MODEL_TARGETS['official-5.6-sol'],
        COMMON_MODEL_TARGETS['official-5.6-terra'],
        COMMON_MODEL_TARGETS['official-5.6-luna'],
        COMMON_MODEL_TARGETS['official-5.5'],
        COMMON_MODEL_TARGETS['official-5.4'],
        COMMON_MODEL_TARGETS['official-5.4-mini'],
        COMMON_MODEL_TARGETS['official-5.3-codex'],
        COMMON_MODEL_TARGETS['official-5.2'],
      ].filter(Boolean);
      const preferredIds = new Set(preferred.map(item => item.id));
      return [...preferred, ...readModelCatalogOptions().filter(item => !preferredIds.has(item.id))]
        .map(item => ({ key: item.key || item.id, ...item }));
    })(),
    appearanceSettings: currentAppearanceSettings(),
  });
}

async function handleAppearanceSettings(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  if (req.method === 'GET') {
    return json(res, 200, { ok: true, settings: currentAppearanceSettings() });
  }
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  const state = readCodexMiniState();
  state.appearanceSettings = normalizeAppearanceSettings({ ...state.appearanceSettings, ...(payload.settings || payload) });
  writeCodexMiniState(state);
  return json(res, 200, { ok: true, settings: state.appearanceSettings, message: '设置已保存' });
}

function normalizeFlatSidebarPreferences(value = {}) {
  const source = value && typeof value === 'object' ? value : {};
  const mode = source.mode === 'list' ? 'list' : 'project';
  const allowedSortModes = new Set(['priority', 'recent', 'manual']);
  const chatSortMode = allowedSortModes.has(source.chatSortMode) ? source.chatSortMode : 'priority';
  const projectSortMode = allowedSortModes.has(source.projectSortMode) ? source.projectSortMode : chatSortMode;
  return { initialized: true, mode, chatSortMode, projectSortMode };
}

function readFlatSidebarPreferences() {
  for (const stateFile of codexGlobalStateFileCandidates()) {
    const state = readJsonObjectFile(stateFile);
    const atom = state && state['electron-persisted-atom-state'];
    const value = atom && atom['flat-project-sidebar-preferences-v1'];
    if (value && typeof value === 'object') {
      return { ...normalizeFlatSidebarPreferences(value), stateFile };
    }
  }
  return { ...normalizeFlatSidebarPreferences(), stateFile: '' };
}

function writeFlatSidebarPreferences(preferences = {}) {
  const normalized = normalizeFlatSidebarPreferences(preferences);
  const candidates = codexGlobalStateFileCandidates();
  let stateFile = candidates.find(file => {
    const state = readJsonObjectFile(file);
    return Boolean(state?.['electron-persisted-atom-state']?.['flat-project-sidebar-preferences-v1']);
  }) || candidates.find(file => fs.existsSync(file)) || candidates[0];
  if (!stateFile) throw new Error('没有找到 Codex Desktop 全局状态文件。');
  const state = readJsonObjectFile(stateFile);
  const atom = state['electron-persisted-atom-state'] && typeof state['electron-persisted-atom-state'] === 'object'
    ? { ...state['electron-persisted-atom-state'] }
    : {};
  atom['flat-project-sidebar-preferences-v1'] = normalized;
  state['electron-persisted-atom-state'] = atom;
  writeJsonObjectFileAtomic(stateFile, state);
  return { ...normalized, stateFile };
}

async function syncFlatSidebarPreferencesToDesktop(preferences = {}) {
  const normalized = normalizeFlatSidebarPreferences(preferences);
  const result = await withCodexCdp(client => cdpEvaluate(client, `(async () => {
    const clean = value => String(value || '').replace(/\\s+/g, ' ').trim();
    const visible = el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const wantedMode = ${JSON.stringify(normalized.mode === 'list' ? '在一个列表中' : '按项目')};
    const wantedSort = ${JSON.stringify({ priority: '优先级', recent: '最近更新', manual: '手动排序' }[normalized.chatSortMode])};
    const findTaskHeader = () => [...document.querySelectorAll('div,span,p,h1,h2,h3,button')]
      .filter(visible)
      .filter(el => clean(el.innerText || el.textContent) === '任务')
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0] || null;
    const activate = element => {
      if (!element) return false;
      element.scrollIntoView({ block: 'center', inline: 'nearest' });
      const pointer = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      element.dispatchEvent(new pointer('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      return true;
    };
    const openTaskMenu = async () => {
      const label = findTaskHeader();
      if (!label) return false;
      const row = label.closest('section,[data-sidebar-section],div') || label.parentElement;
      const containers = [row, row?.parentElement, label.parentElement].filter(Boolean);
      const buttons = containers.flatMap(node => [...node.querySelectorAll('button,[role="button"]')]).filter(visible);
      const trigger = document.querySelector('button[aria-label="任务侧边栏选项"]') || buttons.find(button => {
        const text = clean(button.innerText || button.textContent);
        const aria = clean(button.getAttribute('aria-label') || button.getAttribute('title') || '');
        return text === '...' || text === '…' || /任务.*(菜单|选项)|更多/.test(aria);
      }) || buttons.filter(button => button !== label && button.getBoundingClientRect().top < label.getBoundingClientRect().bottom + 12)
        .sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left)[0];
      if (!trigger) return false;
      activate(trigger);
      await wait(220);
      return trigger.getAttribute('aria-expanded') === 'true' || trigger.getAttribute('data-state') === 'open' || Boolean(document.querySelector('[role="menu"][data-state="open"]'));
    };
    const clickChoice = async text => {
      const target = [...document.querySelectorAll('[role="menuitemradio"],[role="menuitem"],[role="option"],button,div')]
        .filter(visible)
        .filter(el => clean(el.innerText || el.textContent) === text)
        .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width)[0];
      if (!target) return false;
      activate(target);
      await wait(180);
      return true;
    };
    const modeMenu = await openTaskMenu();
    const modeClicked = modeMenu ? await clickChoice(wantedMode) : false;
    const sortMenu = await openTaskMenu();
    const sortClicked = sortMenu ? await clickChoice(wantedSort) : false;
    return { ok: modeClicked || sortClicked, modeClicked, sortClicked, wantedMode, wantedSort };
  })()`, 8000));
  return result && typeof result === 'object' ? result : { ok: false };
}

async function handleSidebarPreferences(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  if (req.method === 'GET') return json(res, 200, { ok: true, ...readFlatSidebarPreferences() });
  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }
  try {
    const stored = writeFlatSidebarPreferences(payload.preferences || payload);
    let desktop = { ok: false };
    try { desktop = await syncFlatSidebarPreferencesToDesktop(stored); } catch (error) { desktop = { ok: false, message: error.message || String(error) }; }
    invalidateCdpReadMicroCache();
    return json(res, 200, {
      ok: true,
      ...stored,
      desktopSynced: desktop.ok === true,
      desktop,
      message: desktop.ok === true ? '任务栏整理与排序已同步到 Codex Desktop。' : '任务栏设置已保存，将在 Codex Desktop 下次刷新时生效。',
    });
  } catch (error) {
    return json(res, 500, { ok: false, code: 'SIDEBAR_PREFERENCES_FAILED', message: error.message || '保存任务栏设置失败。' });
  }
}

function assistantFileReferencesForThread(threadId) {
  const file = findCodexSessionFileByThreadId(threadId);
  if (!file) return new Set();
  const refs = new Set();
  const toolNamesByCallId = new Map();
  const items = readTailLinesWithLimit(file, CODEX_HISTORY_TAIL_BYTES).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  const compactedTexts = collectCompactedInternalTexts(items);
  for (const item of items) {
    const payload = item.payload || {};
    if (item.type === 'response_item' && payload.type === 'function_call' && payload.call_id) {
      toolNamesByCallId.set(payload.call_id, payload.name || '');
      continue;
    }
    if (item.type === 'response_item' && payload.type === 'function_call_output' && payload.call_id) {
      const generated = generatedImageAttachmentsFromToolOutput(payload, toolNamesByCallId.get(payload.call_id) || '', threadId);
      for (const attachment of generated) {
        const filePath = normalizeLocalFileReference(new URLSearchParams(String(attachment.downloadPath || '').split('?')[1] || '').get('path') || '');
        if (filePath) refs.add(filePath);
      }
      continue;
    }
    if (item.type === 'event_msg') {
      const generated = generatedImageAttachmentsFromEvent(payload, threadId);
      for (const attachment of generated) {
        const filePath = normalizeLocalFileReference(new URLSearchParams(String(attachment.downloadPath || '').split('?')[1] || '').get('path') || '');
        if (filePath) refs.add(filePath);
      }
      if (generated.length) continue;
    }
    let text = '';
    // User-uploaded files are legitimate files for this thread too.  Include
    // them in the scoped download allow-list so historical image previews do
    // not get rejected with FILE_NOT_IN_THREAD.
    if ((item.type === 'response_item' && payload.type === 'message' && payload.role === 'user')
      || (item.type === 'event_msg' && payload.type === 'user_message')) {
      for (const filePath of extractUserAttachments(payload)) {
        const normalized = normalizeLocalFileReference(filePath);
        if (normalized) refs.add(normalized);
      }
    }
    if (item.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
      text = sanitizeAssistantHistoryTextForItems(extractMessageText(payload.content), compactedTexts);
    } else if (item.type === 'event_msg' && payload.type === 'task_complete') {
      text = sanitizeAssistantHistoryTextForItems(payload.last_agent_message || '', compactedTexts);
    }
    if (!text) continue;
    for (const filePath of extractLocalFileReferencesFromText(text)) refs.add(filePath);
  }
  return refs;
}

function referencedFileMatches(requestedPath, refs) {
  const normalized = normalizeLocalFileReference(requestedPath);
  if (!normalized || !refs.has(normalized)) return false;
  try {
    const realRequested = fs.realpathSync(normalized);
    for (const ref of refs) {
      try { if (fs.realpathSync(ref) === realRequested) return true; } catch {}
    }
  } catch {}
  return refs.has(normalized);
}

function responseAttachmentInfoFromRequest(url) {
  const threadId = url.searchParams.get('thread') || '';
  const requestedPath = normalizeLocalFileReference(url.searchParams.get('path') || '');
  if (!isCodexThreadId(threadId)) { const error = new Error('线程 ID 不正确。'); error.status = 400; error.code = 'BAD_THREAD_ID'; throw error; }
  if (!requestedPath) { const error = new Error('文件路径不正确。'); error.status = 400; error.code = 'BAD_FILE_PATH'; throw error; }
  if (!referencedFileMatches(requestedPath, assistantFileReferencesForThread(threadId))) { const error = new Error('这个文件没有出现在当前 Codex 回复里，不能下载。'); error.status = 403; error.code = 'FILE_NOT_IN_THREAD'; throw error; }
  let stat;
  try { stat = fs.statSync(requestedPath); } catch { const error = new Error(IS_WINDOWS ? 'Windows 上没有找到这个文件。' : 'Mac 上没有找到这个文件。'); error.status = 404; error.code = 'FILE_NOT_FOUND'; throw error; }
  if (!stat.isFile()) { const error = new Error('这不是一个可下载文件。'); error.status = 400; error.code = 'NOT_A_FILE'; throw error; }
  const name = path.basename(requestedPath);
  const mime = mimeForFilePath(requestedPath);
  const kind = attachmentKindFromMime(mime, name);
  const limit = responseAttachmentLimitFor(kind);
  if (stat.size > limit) { const error = new Error(`${attachmentKindLabel(kind)}太大，请控制在 ${formatBytes(limit)} 以内。`); error.status = 413; error.code = 'FILE_TOO_LARGE'; throw error; }
  return { threadId, requestedPath, stat, name, mime, kind, limit };
}

function handleCodexFile(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { requestedPath, stat, name, mime, kind } = responseAttachmentInfoFromRequest(url);
    const inline = url.searchParams.get('inline') === '1' && kind === 'image';
    res.writeHead(200, {
      ...corsHeaders(),
      'content-type': mime,
      'content-length': stat.size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': contentDispositionValue(inline, name),
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(requestedPath).on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }).pipe(res);
  } catch (error) {
    if (error && error.status) return json(res, error.status, { ok: false, code: error.code || 'BAD_REQUEST', message: error.message || '读取附件失败。' });
    return json(res, 500, { ok: false, code: 'FILE_DOWNLOAD_FAILED', message: '读取附件失败。', detail: String(error && error.message || error) });
  }
}

function handleHealth(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  scheduleCodexMiniTitleStatusRefresh();
  return json(res, 200, {
    ok: true,
    service: 'codex-mini',
    host: os.hostname(),
    now: new Date().toISOString(),
  });
}

const KEEP_AWAKE_TOGGLE_GIF = Buffer.from('R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');

function handleKeepAwakeToggle(req, res) {
  if (!isAuthorized(req)) {
    res.writeHead(401, { ...corsHeaders(), 'content-type': 'image/gif', 'cache-control': 'no-store', 'content-length': KEEP_AWAKE_TOGGLE_GIF.length });
    res.end(KEEP_AWAKE_TOGGLE_GIF);
    return;
  }
  if (BETA_MODE) {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const enabled = url.searchParams.get('enabled') === '1' || url.searchParams.get('enabled') === 'true';
      enabled ? startKeepAwake() : stopKeepAwake();
      scheduleCodexMiniTitleStatusRefresh({ force: true });
    } catch {}
  }
  res.writeHead(200, { ...corsHeaders(), 'content-type': 'image/gif', 'cache-control': 'no-store', 'content-length': KEEP_AWAKE_TOGGLE_GIF.length });
  res.end(KEEP_AWAKE_TOGGLE_GIF);
}

async function handleKeepAwake(req, res) {
  if (!isAuthorized(req)) return json(res, 401, { ok: false, code: 'UNAUTHORIZED', message: '访问令牌不正确。' });
  if (!BETA_MODE) return json(res, 404, { ok: false, code: 'NOT_AVAILABLE', message: '当前版本不支持保持亮屏。' });

  if (req.method === 'GET') {
    return json(res, 200, { ok: true, ...keepAwakeStatus() });
  }

  let payload = {};
  try {
    payload = JSON.parse(await readBody(req) || '{}');
  } catch (error) {
    return json(res, 400, { ok: false, code: 'BAD_REQUEST', message: error.message || '请求格式不正确。' });
  }

  try {
    const enabled = payload.enabled === true;
    const status = enabled ? startKeepAwake() : stopKeepAwake();
    scheduleCodexMiniTitleStatusRefresh({ force: true });
    const enabledMessage = IS_WINDOWS
      ? '已开启保持亮屏，Windows 不会自动熄屏或休眠'
      : '已开启保持亮屏，Mac 不会自动休眠，也会持续阻止显示器睡眠和屏幕保护';
    return json(res, 200, {
      ok: true,
      ...status,
      message: status.enabled ? enabledMessage : '已关闭保持亮屏',
    });
  } catch (error) {
    return json(res, 500, {
      ok: false,
      code: error.code || 'KEEP_AWAKE_FAILED',
      message: error.message || '切换保持亮屏失败。',
    });
  }
}

function getLanUrls() {
  const nets = os.networkInterfaces();
  const urls = new Set([`http://localhost:${PORT}/?token=${TOKEN}`]);
  for (const entries of Object.values(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.add(`http://${net.address}:${PORT}/?token=${TOKEN}`);
      }
    }
  }
  return [...urls];
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') return options(res);
  // 所有变更类操作都是 POST：先失效只读 CDP 微缓存，确保操作后的下一轮轮询读到最新 GUI 状态
  if (req.method === 'POST') invalidateCdpReadMicroCache();
  // 本机密码（二次验证）：开启且未解锁时，拦截除白名单外的所有接口，服务端强制把关，避免绕过前端
  if (lockGateBlocks(req)) return json(res, 401, { ok: false, code: 'LOCKED', message: '需要先输入本机密码' });
  // APP 登录保护：开启后，除登录/配置/静态资源外，所有 Codex API 都需要登录 proof。
  if (loginGateBlocks(req)) return json(res, 401, { ok: false, code: 'LOGIN_REQUIRED', message: '需要先登录 Codex Mini' });
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/login')) return handleLogin(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/security')) return handleSecurity(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/health')) return handleHealth(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/config')) return handleClientConfig(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/account')) return handleCodexAccountInfo(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/appearance-settings')) return handleAppearanceSettings(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/sidebar-preferences')) return handleSidebarPreferences(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex-mini/license')) return handleCodexMiniLicenseStatus(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex-mini/trial')) return handleCodexMiniTrial(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex-mini/activate')) return handleCodexMiniLicenseActivate(req, res);
  if (req.method === 'POST' && req.url.startsWith('/send')) return handleSend(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/threads')) return handleThreads(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/history')) return handleThreadHistory(req, res);
  if ((req.method === 'GET' || req.method === 'HEAD') && req.url.startsWith('/codex/file')) return handleCodexFile(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/remote-projects')) return handleRemoteProjects(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/project-order')) return handleCodexProjectOrder(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/gui-status')) return handleCodexGuiStatus(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/draft')) return handleCodexDraft(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/approval-prompt')) return handleApprovalPrompt(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/status')) return handleCodexStatus(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/cdp-launch')) return handleCodexCdpLaunch(req, res);
  if (req.method === 'GET' && req.url.startsWith('/codex/keep-awake-toggle')) return handleKeepAwakeToggle(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/keep-awake')) return handleKeepAwake(req, res);
  if ((req.method === 'GET' || req.method === 'POST') && req.url.startsWith('/codex/controlled-codex')) return handleControlledCodex(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/select')) return handleSelectThread(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/new-thread')) return handleNewCodexThread(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/thread-action')) return handleThreadAction(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/model-switch')) return handleModelSwitch(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/reasoning-mode')) return handleReasoningMode(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/speed-mode')) return handleSpeedMode(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/approval-mode')) return handleApprovalMode(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/composer-menu')) return handleComposerMenu(req, res);
  if (req.method === 'POST' && (req.url.startsWith('/codex/queue-promote') || req.url.startsWith('/queue-promote'))) return handleQueuePromote(req, res);
  if (req.method === 'POST' && (req.url.startsWith('/codex/queue-delete') || req.url.startsWith('/queue-delete'))) return handleQueueDelete(req, res);
  if (req.method === 'POST' && (req.url.startsWith('/codex/queue-list') || req.url.startsWith('/queue-list'))) return handleQueueList(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/approval-prompt-action')) return handleApprovalPromptAction(req, res);
  if (req.method === 'POST' && req.url.startsWith('/codex/stop')) return handleStopCodex(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  json(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' });
});

server.on('error', error => {
  // 端口被占等 listen 失败：给出清晰中文提示并优雅退出，而不是抛 uncaughtException 弹一堆 node 堆栈。
  if (error && error.code === 'EADDRINUSE') {
    console.error(`[codex-mini] 端口 ${PORT} 已被占用，无法启动。请关闭占用该端口的程序，或重启电脑后重试。`);
  } else {
    console.error('[codex-mini] 服务监听失败:', error && error.stack || error);
  }
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  startUploadCacheCleanup();
  ensureKeepAwakeDesired();
  startBetaTunnelSoon();
  startCodexMiniTitleStatusWatcher();
  startWebUpdateWatcher();
  startTaskCompletionNotificationWatcher();
  const urls = getLanUrls();
  console.log('\nCodex mini is running.');
  console.log('Keep this terminal open, put your Mac cursor where you want text, then open one of these URLs on your phone:');
  for (const url of urls) console.log(`  ${url}`);
  console.log('\nTip: phone and Mac must be on the same Wi‑Fi. Press Ctrl+C to stop.\n');
});

process.on('exit', cleanupKeepAwake);
process.on('SIGINT', () => {
  cleanupKeepAwake();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanupKeepAwake();
  process.exit(143);
});

// 兜底：隧道/CDP 等异步路径上漏网的未捕获异常只记录日志，不让单个 IO 错误（EPIPE/ECONNRESET 等）
// 把整个本机桥接进程打挂导致手机断连。LaunchAgent/服务虽然会重启，但重启会丢掉当前 CDP 连接与会话状态。
process.on('uncaughtException', error => {
  console.error('[codex-mini] uncaughtException:', error && error.stack || error);
});
process.on('unhandledRejection', error => {
  console.error('[codex-mini] unhandledRejection:', error && error.stack || error);
});
