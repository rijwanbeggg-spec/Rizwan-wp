const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
  delay
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'ChangeThisAdminKey123';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const AUTH_ROOT = path.join(__dirname, 'auth_sessions');
if (!fs.existsSync(AUTH_ROOT)) {
  fs.mkdirSync(AUTH_ROOT, { recursive: true });
}

// Active sessions map: sessionKey -> { id, sock, authFolder, status, qrDataUrl, pairingCode, phoneNumber, ownerLabel, startedAt, error }
const sessions = new Map();

// Active background tasks map: taskId -> { id, sessionId, taskName, status, createdAt, sentCount, totalCount, delaySec, isStopped, logs }
const tasks = new Map();

function sanitizeKey(raw) {
  return String(raw || '')
    .replace(/[^0-9a-zA-Z_-]/g, '')
    .slice(0, 40);
}

function formatDateTime(dateObj = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(dateObj.getDate())}/${pad(dateObj.getMonth() + 1)}/${dateObj.getFullYear()} ${pad(dateObj.getHours())}:${pad(dateObj.getMinutes())}:${pad(dateObj.getSeconds())}`;
}

function cleanupAuth(folderPath) {
  try {
    if (folderPath && fs.existsSync(folderPath)) {
      fs.rmSync(folderPath, { recursive: true, force: true });
    }
  } catch (e) {
    console.error('Auth cleanup error:', e.message);
  }
}

async function stopAndRemoveSession(sessionKey, deleteAuth = false) {
  const entry = sessions.get(sessionKey);
  if (!entry) return false;

  try {
    if (entry.sock) {
      entry.sock.ev.removeAllListeners();
      await entry.sock.end(new Error('Stopped by admin')).catch(() => {});
    }
  } catch (e) {
    console.error('Socket stop error:', e.message);
  }

  if (deleteAuth && entry.authFolder) {
    cleanupAuth(entry.authFolder);
  }

  sessions.delete(sessionKey);
  return true;
}

// Admin middleware: sirf valid admin key wale hi admin actions kar sakte hain
function requireAdmin(req, res, next) {
  const token =
    req.headers['x-admin-key'] ||
    req.body?.adminKey ||
    req.query?.adminKey ||
    '';

  if (!token || token !== ADMIN_SECRET) {
    return res.status(401).json({
      error: 'Unauthorized: Sirf admin hi yeh action kar sakta hai.'
    });
  }
  next();
}

function attachConnectionHandlers(sock, saveCreds, sessionKey, authFolder, sessionState) {
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sessionState.status = 'qr_ready';
      try {
        sessionState.qrDataUrl = await QRCode.toDataURL(qr, { width: 260, margin: 1 });
      } catch (e) {
        sessionState.error = 'QR render error: ' + e.message;
      }
    }

    if (connection === 'open') {
      sessionState.status = 'connected';
      sessionState.qrDataUrl = null;
      sessionState.pairingCode = null;
      sessionState.error = null;
      const waUser = sock.user?.id ? sock.user.id.split(':')[0] : sessionState.phoneNumber;
      if (waUser) {
        sessionState.phoneNumber = waUser;
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      if (loggedOut) {
        sessionState.status = 'logged_out';
        cleanupAuth(authFolder);
        sessions.delete(sessionKey);
      } else {
        if (sessions.has(sessionKey)) {
          sessionState.status = 'disconnected';
        }
      }
    }
  });
}

// 1. Start Session (QR aur/ya WhatsApp Number Pairing Code dono support)
app.post('/connect', async (req, res) => {
  const rawPhone = String(req.body?.phoneNumber || '').replace(/\D/g, '');
  const label = String(req.body?.label || '').trim().slice(0, 40);
  const mode = req.body?.mode === 'code' ? 'code' : 'qr';

  const sessionKey = sanitizeKey(
    rawPhone ? `${rawPhone}_${Date.now().toString().slice(-4)}` : `sess_${Date.now()}`
  );
  const authFolder = path.join(AUTH_ROOT, sessionKey);

  await stopAndRemoveSession(sessionKey, true);

  const sessionState = {
    id: sessionKey,
    sock: null,
    authFolder,
    status: 'starting',
    qrDataUrl: null,
    pairingCode: null,
    phoneNumber: rawPhone || null,
    ownerLabel: label || (rawPhone ? `+${rawPhone}` : 'QR User'),
    startedAt: new Date().toISOString(),
    error: null
  };

  sessions.set(sessionKey, sessionState);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authFolder);

    const sock = makeWASocket({
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
      }
    });

    sessionState.sock = sock;
    attachConnectionHandlers(sock, saveCreds, sessionKey, authFolder, sessionState);

    if (mode === 'code') {
      if (!rawPhone || rawPhone.length < 8) {
        await stopAndRemoveSession(sessionKey, true);
        return res.status(400).json({
          error: 'Country code ke saath sahi WhatsApp number daalein (jaise 919876543210).'
        });
      }

      await delay(1500);
      if (!sock.authState.creds.registered) {
        const code = await sock.requestPairingCode(rawPhone);
        sessionState.pairingCode = code;
        sessionState.status = 'pairing_code_ready';
      }
    } else {
      for (let i = 0; i < 20; i++) {
        if (sessionState.qrDataUrl || sessionState.status === 'connected' || sessionState.status === 'error') {
          break;
        }
        await delay(300);
      }
    }

    return res.json({
      id: sessionKey,
      status: sessionState.status,
      qrDataUrl: sessionState.qrDataUrl,
      pairingCode: sessionState.pairingCode,
      phoneNumber: sessionState.phoneNumber
    });
  } catch (err) {
    sessionState.status = 'error';
    sessionState.error = err.message;
    await stopAndRemoveSession(sessionKey, true);
    return res.status(500).json({
      error: 'Connect karte waqt error aaya.',
      details: err.message
    });
  }
});

// 2. Session Status Polling
app.get('/status', (req, res) => {
  const id = sanitizeKey(req.query.id || req.query.number || '');
  if (!id || !sessions.has(id)) {
    return res.status(404).json({ status: 'not_found' });
  }
  const { sock, authFolder, ...publicState } = sessions.get(id);
  return res.json(publicState);
});

// 3. Offline / Bulk Messaging Task Start Karna
app.post('/api/task/start', async (req, res) => {
  const sessionId = sanitizeKey(req.body?.sessionId || '');
  const taskName = String(req.body?.taskName || '').trim().slice(0, 50) || sessionId;
  const rawTargets = String(req.body?.targets || '');
  const messageText = String(req.body?.message || '').trim();
  const delaySec = Math.max(1, parseInt(req.body?.delaySec, 10) || 5);
  const loopMode = Boolean(req.body?.loopMode); // Agar continuous/offline loop chahiye

  const session = sessions.get(sessionId);
  if (!session || session.status !== 'connected' || !session.sock) {
    return res.status(400).json({ error: 'Pehle WhatsApp session connect karein!' });
  }

  const targetList = rawTargets
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 8);

  if (targetList.length === 0 || !messageText) {
    return res.status(400).json({ error: 'Kam se kam ek valid number aur message text daalein.' });
  }

  const taskId = `task_${Date.now()}`;
  const taskObj = {
    id: taskId,
    sessionId,
    taskName,
    status: 'RUNNING',
    createdAt: formatDateTime(new Date()),
    sentCount: 0,
    totalCount: targetList.length,
    delaySec,
    loopMode,
    isStopped: false,
    logs: []
  };

  tasks.set(taskId, taskObj);

  // Background runner (phone/browser offline hone par bhi chalta rahega)
  (async () => {
    do {
      for (let i = 0; i < targetList.length; i++) {
        const currentTask = tasks.get(taskId);
        const currentSession = sessions.get(sessionId);

        if (!currentTask || currentTask.isStopped) return;
        if (!currentSession || currentSession.status !== 'connected') {
          currentTask.status = 'SESSION_DISCONNECTED';
          return;
        }

        const rawTarget = targetList[i];
        const jid = rawTarget.includes('@')
          ? rawTarget
          : `${rawTarget.replace(/\D/g, '')}@s.whatsapp.net`;

        try {
          await currentSession.sock.sendMessage(jid, { text: messageText });
          currentTask.sentCount += 1;
          currentTask.logs.unshift(`[${formatDateTime()}] Sent to ${rawTarget}`);
          if (currentTask.logs.length > 50) currentTask.logs.pop();
        } catch (err) {
          currentTask.logs.unshift(`[${formatDateTime()}] Failed (${rawTarget}): ${err.message}`);
        }

        await delay(delaySec * 1000);
      }
    } while (tasks.get(taskId)?.loopMode && !tasks.get(taskId)?.isStopped);

    const finishedTask = tasks.get(taskId);
    if (finishedTask && !finishedTask.isStopped) {
      finishedTask.status = 'COMPLETED';
    }
  })();

  return res.json({ ok: true, taskId, task: taskObj });
});

// 4. Task Stop Karna (UI ke "Stop" button ke liye)
app.post('/api/task/stop', (req, res) => {
  const taskId = sanitizeKey(req.body?.id || '');
  const task = tasks.get(taskId);
  if (!task) {
    return res.status(404).json({ error: 'Task nahi mila.' });
  }
  task.isStopped = true;
  task.status = 'STOPPED';
  return res.json({ ok: true });
});

// 5. Dashboard Live Overview (Har 15 sec me poll hota hai)
app.get('/api/overview', (req, res) => {
  let activeSessionsCount = 0;
  const connectedSessions = [];

  for (const [, s] of sessions.entries()) {
    if (s.status === 'connected') {
      activeSessionsCount++;
      connectedSessions.push({
        id: s.id,
        ownerLabel: s.ownerLabel,
        phoneNumber: s.phoneNumber
      });
    }
  }

  const allTasks = Array.from(tasks.values()).map(({ logs, ...rest }) => rest);

  return res.json({
    serverOnline: true,
    activeSessions: activeSessionsCount,
    connectedSessions,
    tasks: allTasks
  });
});

// 6. Single Task Details (View Details button ke liye)
app.get('/api/task/details/:id', (req, res) => {
  const taskId = sanitizeKey(req.params.id || '');
  const task = tasks.get(taskId);
  if (!task) return res.status(404).json({ error: 'Task nahi mila.' });
  return res.json(task);
});

// 7. ADMIN ONLY: Sabhi chalte hue servers/sessions ki list dekhna
app.get('/api/admin/sessions', requireAdmin, (req, res) => {
  const list = [];
  for (const [, entry] of sessions.entries()) {
    list.push({
      id: entry.id,
      ownerLabel: entry.ownerLabel,
      phoneNumber: entry.phoneNumber,
      status: entry.status,
      startedAt: entry.startedAt,
      error: entry.error
    });
  }
  return res.json({
    totalRunning: list.length,
    sessions: list
  });
});

// 8. ADMIN ONLY: Kisi bhi session/server ko stop karna
app.post('/api/admin/stop', requireAdmin, async (req, res) => {
  const targetId = sanitizeKey(req.body?.id || '');
  const removeAuth = Boolean(req.body?.removeAuth);

  if (!targetId || !sessions.has(targetId)) {
    return res.status(404).json({ error: 'Session nahi mila ya pehle hi stop ho chuka hai.' });
  }

  await stopAndRemoveSession(targetId, removeAuth);
  return res.json({
    ok: true,
    message: `Session ${targetId} stop kar diya gaya.`
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
