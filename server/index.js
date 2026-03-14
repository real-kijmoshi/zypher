const express = require("express");
const http = require("http");
const socketIO = require("socket.io");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const fs = require("fs");
const path = require("path");

require("dotenv").config();

// Suppress the Node.js experimental SQLite warning (it works fine on v24+)
process.on('warning', w => {
    if (w.name === 'ExperimentalWarning' && w.message.includes('SQLite')) return;
    console.warn(w.stack);
});

const { DatabaseSync } = require("node:sqlite");

// ── Load config from file (written by 'zypher server quickstart') ────────────
let _cfg = {};
if (process.env.ZYPHER_CONFIG) {
    try { _cfg = JSON.parse(fs.readFileSync(process.env.ZYPHER_CONFIG, "utf8")); }
    catch (err) { console.error("Failed to load ZYPHER_CONFIG:", err.message); process.exit(1); }
}

const PORT            = _cfg.port            || parseInt(process.env.PORT            || "3000", 10);
const JWT_SECRET      = _cfg.jwtSecret       || process.env.JWT_SECRET              || crypto.randomBytes(32).toString("hex");
const MASTER_PASSWORD = _cfg.masterPassword  || process.env.MASTER_PASSWORD         || null;
const RATE_LIMIT_MAX  = _cfg.rateLimit       || parseInt(process.env.RATE_LIMIT     || "100", 10);
const MAX_BODY_SIZE   = _cfg.maxBodySize     || process.env.MAX_BODY_SIZE           || "64kb";

if (!MASTER_PASSWORD) {
    console.error("FATAL: masterPassword must be set in config or MASTER_PASSWORD env var — refusing to start.");
    process.exit(1);
}

// ── Validation constants ──────────────────────────────────────────────────────
const USERNAME_RE      = /^[a-zA-Z0-9_-]{2,32}$/;
const BASE64_RE        = /^[A-Za-z0-9+/]{40,}={0,2}$/;  // >= 40 chars (covers 256-bit keys)
const MAX_CIPHERTEXT   = 32 * 1024;   // 32 KB per message
const MAX_QUEUE_ROWS   = 500;         // max offline messages queued per user
const MAX_BUNDLES      = 200;         // max key bundles per upload
const MAX_ONLINE_QUERY = 100;         // max usernames in one /online POST

// ── Timing-safe master password check ────────────────────────────────────────
function checkMasterPassword(provided) {
    if (typeof provided !== 'string') return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(MASTER_PASSWORD);
    if (a.length !== b.length) {
        // Still run a dummy comparison so the timing is consistent
        crypto.timingSafeEqual(Buffer.alloc(1), Buffer.alloc(1));
        return false;
    }
    return crypto.timingSafeEqual(a, b);
}

// ── SQLite database ───────────────────────────────────────────────────────────
const DB_PATH = process.env.ZYPHER_CONFIG
    ? path.join(path.dirname(process.env.ZYPHER_CONFIG), "zypher.db")
    : path.join(__dirname, "zypher.db");

const db = new DatabaseSync(DB_PATH);

db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        username      TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        identity_key  TEXT NOT NULL,
        pre_key       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dm_queue (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient   TEXT    NOT NULL,
        from_user   TEXT    NOT NULL,
        ciphertext  TEXT    NOT NULL,
        nonce       TEXT    NOT NULL,
        ratchet_key TEXT    NOT NULL,
        timestamp   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS grps (
        name  TEXT PRIMARY KEY,
        owner TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_members (
        group_name TEXT NOT NULL,
        username   TEXT NOT NULL,
        PRIMARY KEY (group_name, username)
    );
    CREATE TABLE IF NOT EXISTS group_queue (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        group_name TEXT    NOT NULL,
        recipient  TEXT    NOT NULL,
        from_user  TEXT    NOT NULL,
        ciphertext TEXT    NOT NULL,
        nonce      TEXT    NOT NULL,
        timestamp  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_key_bundles (
        group_name  TEXT NOT NULL,
        username    TEXT NOT NULL,
        enc_key     TEXT NOT NULL,
        nonce       TEXT NOT NULL,
        ratchet_key TEXT NOT NULL,
        PRIMARY KEY (group_name, username)
    );
`);

// ── Prepared statements ───────────────────────────────────────────────────────
const dbq = {
    // users
    userGet:    db.prepare("SELECT * FROM users WHERE username = ?"),
    userInsert: db.prepare("INSERT INTO users (username, password_hash, identity_key, pre_key) VALUES (?, ?, ?, ?)"),
    userKeys:   db.prepare("UPDATE users SET identity_key = ?, pre_key = ? WHERE username = ?"),

    // dm_queue
    dmPush:     db.prepare("INSERT INTO dm_queue (recipient, from_user, ciphertext, nonce, ratchet_key, timestamp) VALUES (?, ?, ?, ?, ?, ?)"),
    dmFetch:    db.prepare("SELECT * FROM dm_queue WHERE recipient = ? ORDER BY id"),
    dmClear:    db.prepare("DELETE FROM dm_queue WHERE recipient = ?"),

    // groups
    grpGet:     db.prepare("SELECT * FROM grps WHERE name = ?"),
    grpInsert:  db.prepare("INSERT INTO grps (name, owner) VALUES (?, ?)"),
    grpMyList:  db.prepare("SELECT g.name, g.owner, COUNT(m.username) AS member_count FROM grps g JOIN group_members m ON g.name = m.group_name WHERE g.name IN (SELECT group_name FROM group_members WHERE username = ?) GROUP BY g.name"),
    grpMembers: db.prepare("SELECT username FROM group_members WHERE group_name = ?"),
    grpIsMember:db.prepare("SELECT 1 FROM group_members WHERE group_name = ? AND username = ?"),
    grpAddMember:db.prepare("INSERT OR IGNORE INTO group_members (group_name, username) VALUES (?, ?)"),

    // group_queue
    gqPush:     db.prepare("INSERT INTO group_queue (group_name, recipient, from_user, ciphertext, nonce, timestamp) VALUES (?, ?, ?, ?, ?, ?)"),
    gqFetch:    db.prepare("SELECT * FROM group_queue WHERE group_name = ? AND recipient = ? ORDER BY id"),
    gqClear:    db.prepare("DELETE FROM group_queue WHERE group_name = ? AND recipient = ?"),

    // group_key_bundles
    bndGet:     db.prepare("SELECT enc_key, nonce, ratchet_key FROM group_key_bundles WHERE group_name = ? AND username = ?"),
    bndUpsert:  db.prepare("INSERT INTO group_key_bundles (group_name, username, enc_key, nonce, ratchet_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT(group_name, username) DO UPDATE SET enc_key=excluded.enc_key, nonce=excluded.nonce, ratchet_key=excluded.ratchet_key"),
};

console.log(`SQLite database: ${DB_PATH}`);

const app = express();
const server = http.createServer(app);
const io = socketIO(server, {
    cors: { origin: "*" }
});

app.use(express.json({ limit: MAX_BODY_SIZE }));
app.use(helmet());

// Global rate limit
const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
});
app.use(limiter);

// Strict limiter on auth endpoints (20 req / 15 min per IP)
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests, try again later" },
});

// Health check (used by CLI to test connectivity)
app.get("/health", (_req, res) => res.json({ ok: true }));

function generateToken(username) {
    return jwt.sign({ username }, JWT_SECRET, { expiresIn: "8h", algorithm: "HS256" });
}

function authMiddleware(req, res, next) {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).json({ error: "Missing token" });

    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.username = decoded.username;
        next();
    } catch {
        res.status(401).json({ error: "Invalid token" });
    }
}

/*
REGISTER
Client sends:
- password
- identityKey (Ed25519 public)
- preKey (X25519 public)
*/

app.post("/register", authLimiter, async (req, res) => {
    const { username, password, identityKey, preKey, masterPassword } = req.body;

    if (!checkMasterPassword(masterPassword))
        return res.status(403).json({ error: "Invalid master password" });

    if (typeof username !== 'string' || !USERNAME_RE.test(username))
        return res.status(400).json({ error: "Username must be 2-32 chars: letters, digits, _ or -" });
    if (typeof password !== 'string' || password.length < 6)
        return res.status(400).json({ error: "Password must be at least 6 characters" });
    if (typeof identityKey !== 'string' || !BASE64_RE.test(identityKey))
        return res.status(400).json({ error: "Invalid identityKey" });
    if (typeof preKey !== 'string' || !BASE64_RE.test(preKey))
        return res.status(400).json({ error: "Invalid preKey" });

    if (dbq.userGet.get(username))
        return res.status(409).json({ error: "User exists" });

    const passwordHash = await bcrypt.hash(password, 12);
    dbq.userInsert.run(username, passwordHash, identityKey, preKey);
    res.json({ success: true });
});

/*
LOGIN
*/

app.post("/login", authLimiter, async (req, res) => {
    const { username, password } = req.body;

    // Validate input before any DB query
    if (typeof username !== 'string' || !USERNAME_RE.test(username) ||
        typeof password !== 'string' || !password.length)
        return res.status(401).json({ error: "Invalid credentials" });

    const user = dbq.userGet.get(username);

    // Always run bcrypt to prevent timing-based user enumeration
    const dummyHash = "$2b$12$invalidhashpadding00000000000000000000000000000" + Math.random().toString(36).substring(2);
    const valid = await bcrypt.compare(password, user ? user.password_hash : dummyHash);

    if (!user || !valid)
        return res.status(401).json({ error: "Invalid credentials" });

    res.json({
        token:       generateToken(username),
        identityKey: user.identity_key,
        preKey:      user.pre_key,
    });
});

/*
Get user public keys
*/

app.get("/keys/:username", authMiddleware, (req, res) => {
    const user = dbq.userGet.get(req.params.username);
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ identityKey: user.identity_key, preKey: user.pre_key });
});

/*
RE-KEY  — authenticated user replaces their own public keys.
Used when a client has no local private keys (e.g. new machine).
*/
app.put("/keys", authMiddleware, (req, res) => {
    const { identityKey, preKey } = req.body;
    if (typeof identityKey !== 'string' || !BASE64_RE.test(identityKey) ||
        typeof preKey !== 'string'      || !BASE64_RE.test(preKey))
        return res.status(400).json({ error: "identityKey and preKey must be valid base64 public keys" });

    if (!dbq.userGet.get(req.username))
        return res.status(404).json({ error: "User not found" });

    dbq.userKeys.run(identityKey, preKey, req.username);
    res.json({ success: true });
});

/*
SOCKET CONNECTION
*/

io.use((socket,next)=>{
    const token = socket.handshake.auth.token;

    try{
        const decoded = jwt.verify(token,JWT_SECRET);
        socket.username = decoded.username;
        next();
    }catch{
        next(new Error("Auth failed"));
    }
});

io.on("connection",(socket)=>{

    const username = socket.username;

    socket.join(username);

    /*
    send encrypted message

    message format (client encrypted):
    {
        to,
        ciphertext,
        nonce,
        ratchetKey
    }
    */

    socket.on("send_message", (data) => {
        if (!data || typeof data !== 'object') return;
        const { to, ciphertext, nonce, ratchetKey } = data;

        // Validate all fields
        if (typeof to !== 'string' || !USERNAME_RE.test(to)) return;
        if (typeof ciphertext !== 'string' || ciphertext.length > MAX_CIPHERTEXT) return;
        if (typeof nonce !== 'string' || nonce.length > 64) return;
        if (typeof ratchetKey !== 'string' || ratchetKey.length > 256) return;
        if (!dbq.userGet.get(to)) return; // don't relay to non-existent users

        const payload = {
            from: username, ciphertext, nonce, ratchetKey,
            timestamp: Date.now()
        };

        const recipientRoom = io.sockets.adapter.rooms.get(to);
        if (!recipientRoom || recipientRoom.size === 0) {
            // Cap queue to prevent flooding
            const queued = db.prepare("SELECT COUNT(*) AS cnt FROM dm_queue WHERE recipient = ?").get(to);
            if (queued.cnt < MAX_QUEUE_ROWS)
                dbq.dmPush.run(to, username, ciphertext, nonce, ratchetKey, payload.timestamp);
        }

        io.to(to).emit("receive_message", payload);
    });

    socket.on("fetch_messages", () => {
        const rows = dbq.dmFetch.all(username);
        const msgs = rows.map(r => ({
            from: r.from_user, ciphertext: r.ciphertext,
            nonce: r.nonce, ratchetKey: r.ratchet_key, timestamp: r.timestamp
        }));
        socket.emit("message_history", msgs);
        dbq.dmClear.run(username);
    });

    // ── Group socket events ──────────────────────────────────────────────────

    socket.on("send_group_message", (data) => {
        if (!data || typeof data !== 'object') return;
        const { groupName, ciphertext, nonce } = data;
        if (typeof groupName !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(groupName)) return;
        if (typeof ciphertext !== 'string' || ciphertext.length > MAX_CIPHERTEXT) return;
        if (typeof nonce !== 'string' || nonce.length > 64) return;
        if (!dbq.grpGet.get(groupName)) return;
        if (!dbq.grpIsMember.get(groupName, username)) return;

        const timestamp = Date.now();
        const members   = dbq.grpMembers.all(groupName).map(r => r.username);
        const payload   = { from: username, groupName, ciphertext, nonce, timestamp };

        for (const member of members) {
            const room = io.sockets.adapter.rooms.get(member);
            if (!room || room.size === 0) {
                const queued = db.prepare("SELECT COUNT(*) AS cnt FROM group_queue WHERE group_name = ? AND recipient = ?").get(groupName, member);
                if (queued.cnt < MAX_QUEUE_ROWS)
                    dbq.gqPush.run(groupName, member, username, ciphertext, nonce, timestamp);
            }
            io.to(member).emit("receive_group_message", payload);
        }
    });

    socket.on("fetch_group_messages", (data) => {
        const groupName = data && data.groupName;
        if (!groupName) return;
        if (!dbq.grpGet.get(groupName)) return;
        if (!dbq.grpIsMember.get(groupName, username)) return;
        const rows = dbq.gqFetch.all(groupName, username);
        const msgs = rows.map(r => ({
            from: r.from_user, groupName: r.group_name,
            ciphertext: r.ciphertext, nonce: r.nonce, timestamp: r.timestamp
        }));
        socket.emit("group_message_history", { groupName, msgs });
        dbq.gqClear.run(groupName, username);
    });

});

// ── Group REST endpoints ─────────────────────────────────────────────────────

// Create a group
app.post("/groups", authMiddleware, (req, res) => {
    const { name } = req.body;
    if (!name || !/^[a-zA-Z0-9_-]{1,32}$/.test(name))
        return res.status(400).json({ error: "Invalid group name — 1-32 chars: a-z A-Z 0-9 _ -" });
    if (dbq.grpGet.get(name))
        return res.status(409).json({ error: "Group already exists" });
    dbq.grpInsert.run(name, req.username);
    dbq.grpAddMember.run(name, req.username);
    res.json({ name, members: [req.username] });
});

// List groups I belong to
app.get("/groups", authMiddleware, (req, res) => {
    const rows = dbq.grpMyList.all(req.username);
    res.json({ groups: rows.map(r => ({ name: r.name, owner: r.owner, memberCount: r.member_count })) });
});

// Get group info + member list (member-gated)
app.get("/groups/:name", authMiddleware, (req, res) => {
    const g = dbq.grpGet.get(req.params.name);
    if (!g) return res.status(404).json({ error: "Group not found" });
    if (!dbq.grpIsMember.get(req.params.name, req.username))
        return res.status(403).json({ error: "Not a member" });
    const members = dbq.grpMembers.all(req.params.name).map(r => r.username);
    res.json({ name: g.name, owner: g.owner, members });
});

// Invite a user (any existing member can invite)
app.post("/groups/:name/invite", authMiddleware, (req, res) => {
    const g = dbq.grpGet.get(req.params.name);
    if (!g) return res.status(404).json({ error: "Group not found" });
    if (!dbq.grpIsMember.get(req.params.name, req.username))
        return res.status(403).json({ error: "Not a member" });
    const { username: invitee } = req.body;
    if (!invitee) return res.status(400).json({ error: "username required" });
    if (!dbq.userGet.get(invitee)) return res.status(404).json({ error: "User not found" });
    if (dbq.grpIsMember.get(req.params.name, invitee))
        return res.status(409).json({ error: "Already a member" });
    dbq.grpAddMember.run(req.params.name, invitee);
    io.to(invitee).emit("group_invite", { groupName: g.name, invitedBy: req.username });
    res.json({ success: true });
});

// Upload encrypted group-key bundles for one or more members
app.post("/groups/:name/key_bundle", authMiddleware, (req, res) => {
    if (!dbq.grpGet.get(req.params.name))
        return res.status(404).json({ error: "Group not found" });
    if (!dbq.grpIsMember.get(req.params.name, req.username))
        return res.status(403).json({ error: "Not a member" });
    const { bundles } = req.body;
    if (!Array.isArray(bundles)) return res.status(400).json({ error: "bundles must be an array" });
    if (bundles.length > MAX_BUNDLES) return res.status(400).json({ error: "Too many bundles" });
    for (const b of bundles) {
        if (typeof b.username === 'string' && USERNAME_RE.test(b.username) &&
                dbq.grpIsMember.get(req.params.name, b.username) &&
                typeof b.encKey === 'string' && BASE64_RE.test(b.encKey) &&
                typeof b.nonce === 'string' && b.nonce.length <= 64 &&
                typeof b.ratchetKey === 'string' && b.ratchetKey.length <= 256) {
            dbq.bndUpsert.run(req.params.name, b.username, b.encKey, b.nonce, b.ratchetKey);
        }
    }
    res.json({ success: true });
});

// Fetch my own encrypted group-key bundle
app.get("/groups/:name/key_bundle", authMiddleware, (req, res) => {
    if (!dbq.grpGet.get(req.params.name))
        return res.status(404).json({ error: "Group not found" });
    if (!dbq.grpIsMember.get(req.params.name, req.username))
        return res.status(403).json({ error: "Not a member" });
    const bundle = dbq.bndGet.get(req.params.name, req.username);
    if (!bundle) return res.status(404).json({ error: "No key bundle for you yet" });
    res.json({ encKey: bundle.enc_key, nonce: bundle.nonce, ratchetKey: bundle.ratchet_key });
});

// Online presence — who among a list of usernames has an active socket?
app.post("/online", authMiddleware, (req, res) => {
    const { usernames } = req.body;
    if (!Array.isArray(usernames)) return res.status(400).json({ error: "usernames must be an array" });
    if (usernames.length > MAX_ONLINE_QUERY) return res.status(400).json({ error: "Too many usernames" });
    const online = usernames.filter(u => {
        if (typeof u !== 'string' || !USERNAME_RE.test(u)) return false;
        const room = io.sockets.adapter.rooms.get(u);
        return room && room.size > 0;
    });
    res.json({ online });
});

// Online presence — return all currently connected usernames
app.get("/online", authMiddleware, (req, res) => {
    const rooms = io.sockets.adapter.rooms;
    const socketIds = new Set(io.sockets.sockets.keys());
    const online = [];
    for (const [room] of rooms) {
        // Socket.IO creates a room per socket ID — skip those, keep named rooms (usernames)
        if (!socketIds.has(room)) online.push(room);
    }
    res.json({ online });
});

server.listen(PORT, () => {
    console.log(`Secure E2EE server running on :${PORT}`);
});