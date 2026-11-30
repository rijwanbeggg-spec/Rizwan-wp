const express = require('express');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const fs = require('fs-extra');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Active sessions aur running tasks store karne ke liye
const sessions = new Map();
const tasks = new Map();

const AUTH_DIR = path.join(__dirname, 'sessions');
fs.ensureDirSync(AUTH_DIR);

// WhatsApp Session Start karne ka function
async function startWhatsAppSession(sessionId, phoneNumber = null, res = null) {
    const sessionPath = path.join(AUTH_DIR, sessionId);
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        browser: ['Ubuntu', 'Chrome', '20.0.04']
    });

    sessions.set(sessionId, { sock, status: 'CONNECTING', qr: null, pairingCode: null });

    // Agar Phone Number diya hai to Pairing Code generate karein
    if (phoneNumber && !sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
                const code = await sock.requestPairingCode(cleanNumber);
                const sessionData = sessions.get(sessionId);
                if (sessionData) {
                    sessionData.pairingCode = code;
                    sessions.set(sessionId, sessionData);
                }
            } catch (err) {
                console.error('Pairing Code Error:', err);
            }
        }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        const sessionData = sessions.get(sessionId) || {};

        if (qr && !phoneNumber) {
            sessionData.qr = await QRCode.toDataURL(qr);
            sessionData.status = 'QR_READY';
            sessions.set(sessionId, sessionData);
        }

        if (connection === 'close') {
            const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
            if (shouldReconnect) {
                startWhatsAppSession(sessionId);
            } else {
                sessions.delete(sessionId);
                fs.removeSync(sessionPath);
            }
        } else if (connection === 'open') {
            sessionData.status = 'CONNECTED';
            sessionData.qr = null;
            sessionData.pairingCode = null;
            sessions.set(sessionId, sessionData);
            console.log(`Session ${sessionId} Connected!`);
        }
    });
}

// API: Naya Session Create karne ke liye (QR ya Number se)
app.post('/api/session/create', async (req, res) => {
    const { sessionId, method, phoneNumber } = req.body;
    if (!sessionId) return res.status(400).json({ error: 'Session Name zaroori hai' });

    await startWhatsAppSession(sessionId, method === 'number' ? phoneNumber : null);
    res.json({ success: true, sessionId });
});

// API: Session ka QR ya Pairing Code check karne ke liye
app.get('/api/session/status/:sessionId', (req, res) => {
    const data = sessions.get(req.params.sessionId);
    if (!data) return res.json({ status: 'NOT_FOUND' });
    res.json({
        status: data.status,
        qr: data.qr,
        pairingCode: data.pairingCode
    });
});

// API: Bulk / Offline Messaging Task Start karne ke liye
app.post('/api/task/start', async (req, res) => {
    const { taskName, sessionId, targets, message, delaySeconds } = req.body;
    const session = sessions.get(sessionId);

    if (!session || session.status !== 'CONNECTED') {
        return res.status(400).json({ error: 'WhatsApp connected nahi hai!' });
    }

    const taskId = 'task_' + Date.now();
    const numbers = targets.split('\n').map(n => n.trim()).filter(n => n.length > 5);

    const taskInfo = {
        id: taskId,
        name: taskName || sessionId,
        sessionId,
        status: 'RUNNING',
        sentCount: 0,
        total: numbers.length,
        createdAt: new Date().toLocaleString('en-IN'),
        isStopped: false
    };

    tasks.set(taskId, taskInfo);

    // Background loop jo aapke offline hone par bhi chalta rahega
    (async () => {
        for (let i = 0; i < numbers.length; i++) {
            const currentTask = tasks.get(taskId);
            if (!currentTask || currentTask.isStopped) break;

            let target = numbers[i].replace(/[^0-9]/g, '');
            const jid = target.includes('@g.us') ? numbers[i] : `${target}@s.whatsapp.net`;

            try {
                await session.sock.sendMessage(jid, { text: message });
                currentTask.sentCount++;
            } catch (err) {
                console.error(`Failed to send to ${target}:`, err.message);
            }

            // Delay between messages
            await new Promise(resolve => setTimeout(resolve, (delaySeconds || 5) * 1000));
        }

        const finalTask = tasks.get(taskId);
        if (finalTask && !finalTask.isStopped) {
            finalTask.status = 'COMPLETED';
        }
    })();

    res.json({ success: true, taskId });
});

// API: Task Stop karne ke liye
app.post('/api/task/stop/:taskId', (req, res) => {
    const task = tasks.get(req.params.taskId);
    if (task) {
        task.isStopped = true;
        task.status = 'STOPPED';
    }
    res.json({ success: true });
});

// API: Dashboard ka live data lane ke liye
app.get('/api/dashboard', (req, res) => {
    const activeSessionsCount = Array.from(sessions.values()).filter(s => s.status === 'CONNECTED').length;
    const taskList = Array.from(tasks.values());
    res.json({
        activeSessions: activeSessionsCount,
        tasks: taskList
    });
});

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
