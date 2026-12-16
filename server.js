const express = require("express");
const http = require("http");
const session = require("express-session");
const { Server } = require("socket.io");
const { DatabaseSync } = require("node:sqlite");
const crypto = require("crypto");
const { promisify } = require("util");
const path = require("path");
const multer = require("multer");
const os = require("os");
const { execFileSync } = require("child_process");

const scrypt = promisify(crypto.scrypt);
const app = express();
const server = http.createServer(app);
const io = new Server(server);
const db = new DatabaseSync("database.db");
const activeCalls = new Map();

const uploadsDir = path.join(__dirname, "uploads");
require("fs").mkdirSync(uploadsDir, { recursive: true });

function getUserActiveCall(userId) {
    for (const [callId, call] of activeCalls) {
        if (call.callerId === userId || call.calleeId === userId)
            return { callId, ...call };
    }
    return null;
}


db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS friend_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    requester_id INTEGER NOT NULL,
    recipient_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(requester_id, recipient_id),
    CHECK(requester_id != recipient_id)
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    recipient_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);



CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL UNIQUE,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    FOREIGN KEY(message_id) REFERENCES messages(id)
);

CREATE INDEX IF NOT EXISTS idx_attachments_message
ON attachments(message_id);

CREATE INDEX IF NOT EXISTS idx_messages_pair
ON messages(sender_id, recipient_id, id);
`);


app.use(express.json({limit:"1mb"}));

const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, callback) => {
            callback(null, uploadsDir);
        },
        filename: (req, file, callback) => {
            callback(null, crypto.randomUUID());
        }
    }),
    limits: {
        fileSize: 1024 * 1024 * 1024,
        files: 1
    }
});



class SQLiteSessionStore extends session.Store {
    constructor() {
        super();
        db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                sid TEXT PRIMARY KEY,
                sess TEXT NOT NULL,
                expires INTEGER NOT NULL
            )
        `);
    }

    get(sid, callback) {
        try {
            const row = db.prepare(
                "SELECT sess, expires FROM sessions WHERE sid = ?"
            ).get(sid);

            if (!row) return callback(null, null);

            if (row.expires <= Date.now()) {
                db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
                return callback(null, null);
            }

            callback(null, JSON.parse(row.sess));
        } catch (err) {
            callback(err);
        }
    }

    set(sid, sess, callback) {
        try {
            const expires = sess.cookie && sess.cookie.expires
                ? new Date(sess.cookie.expires).getTime()
                : Date.now() + (sess.cookie?.maxAge || 86400000);

            db.prepare(`
                INSERT INTO sessions (sid, sess, expires)
                VALUES (?, ?, ?)
                ON CONFLICT(sid) DO UPDATE SET
                    sess = excluded.sess,
                    expires = excluded.expires
            `).run(sid, JSON.stringify(sess), expires);

            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    destroy(sid, callback) {
        try {
            db.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }

    touch(sid, sess, callback) {
        try {
            const expires = sess.cookie && sess.cookie.expires
                ? new Date(sess.cookie.expires).getTime()
                : Date.now() + (sess.cookie?.maxAge || 86400000);

            db.prepare(
                "UPDATE sessions SET expires = ? WHERE sid = ?"
            ).run(expires, sid);

            if (callback) callback(null);
        } catch (err) {
            if (callback) callback(err);
        }
    }
}

const sessionMiddleware = session({
    store: new SQLiteSessionStore(),
    secret: process.env.SESSION_SECRET || "localmessenger-development-secret-change-before-deployment",
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: 7 * 24 * 60 * 60 * 1000
    }
});

app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname,"public")));

/* Share login sessions with Socket.IO */
io.engine.use(sessionMiddleware);

function requireLogin(req,res,next) {
    if (!req.session.userId)
        return res.status(401).json({error:"Please log in first."});
    next();
}




function areFriends(a,b) {
    return !!db.prepare(`
        SELECT id FROM friend_requests
        WHERE status='accepted'
        AND ((requester_id=? AND recipient_id=?)
          OR (requester_id=? AND recipient_id=?))
    `).get(a,b,b,a);
}

app.post("/api/register",async (req,res) => {
    try {
        const {username,password} = req.body;

        if (typeof username !== "string" || typeof password !== "string")
            return res.status(400).json({error:"Enter a username and password."});

        const name = username.trim();

        if (!/^[\p{L}\p{N}_.-]{3,24}$/u.test(name))
            return res.status(400).json({error:"Username must be between 3 and 24 characters."});

        if (password.length < 8 || password.length > 128)
            return res.status(400).json({error:"Password must be between 8 and 128 characters."});

        const salt = crypto.randomBytes(16).toString("hex");
        const hash = await scrypt(password,salt,64);

        const result = db.prepare(`
            INSERT INTO users(username,password_hash,salt) VALUES(?,?,?)
        `).run(name,hash.toString("hex"),salt);

        req.session.userId = Number(result.lastInsertRowid);
        res.json({success:true,user:{id:Number(result.lastInsertRowid),username:name}});
    } catch(error) {
        if (String(error.message).includes("UNIQUE"))
            return res.status(409).json({error:"Username is already taken."});
        console.error(error);
        res.status(500).json({error:"A server error occurred."});
    }
});

app.post("/api/login",async (req,res) => {
    try {
        const {username,password} = req.body;

        if (typeof username !== "string" || typeof password !== "string")
            return res.status(400).json({error:"Enter your login details."});

        const user = db.prepare("SELECT * FROM users WHERE username=?").get(username.trim());

        if (!user)
            return res.status(401).json({error:"Incorrect username or password."});

        const hash = await scrypt(password,user.salt,64);
        const stored = Buffer.from(user.password_hash,"hex");

        if (hash.length !== stored.length || !crypto.timingSafeEqual(hash,stored))
            return res.status(401).json({error:"Incorrect username or password."});

        req.session.userId = user.id;
        res.json({success:true,user:{id:user.id,username:user.username}});
    } catch(error) {
        console.error(error);
        res.status(500).json({error:"A server error occurred."});
    }
});

app.get("/api/me",requireLogin,(req,res) => {
    const user = db.prepare("SELECT id,username FROM users WHERE id=?").get(req.session.userId);
    if (!user) return res.status(401).json({error:"Account not found."});
    res.json({user});
});

app.post("/api/logout",(req,res) => {
    req.session.destroy(() => res.json({success:true}));
});

/* Search users */
app.get("/api/users/search",requireLogin,(req,res) => {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json({users:[]});

    const users = db.prepare(`
        SELECT id,username FROM users
        WHERE username LIKE ? COLLATE NOCASE AND id != ?
        ORDER BY username LIMIT 30
    `).all("%" + q.replace(/[%_\\]/g,"\\$&") + "%",req.session.userId);

    res.json({users});
});

/* Friend requests */
app.post("/api/friends/request",requireLogin,(req,res) => {
    const targetId = Number(req.body.userId);
    const myId = req.session.userId;

    if (!Number.isSafeInteger(targetId) || targetId <= 0 || targetId === myId)
        return res.status(400).json({error:"Invalid account."});

    if (!db.prepare("SELECT id FROM users WHERE id=?").get(targetId))
        return res.status(404).json({error:"User not found."});

    const existing = db.prepare(`
        SELECT * FROM friend_requests
        WHERE (requester_id=? AND recipient_id=?)
           OR (requester_id=? AND recipient_id=?)
    `).get(myId,targetId,targetId,myId);

    if (existing && existing.status === "accepted")
        return res.status(409).json({error:"This user is already your friend."});

    if (existing && existing.status === "pending")
        return res.status(409).json({error:"A friend request between you already exists."});

    if (existing)
        db.prepare("DELETE FROM friend_requests WHERE id=?").run(existing.id);

    db.prepare(`
        INSERT INTO friend_requests(requester_id,recipient_id,status)
        VALUES(?,?,'pending')
    `).run(myId,targetId);

    res.json({success:true,message:"Friend request sent."});
});

app.get("/api/friends/requests",requireLogin,(req,res) => {
    const requests = db.prepare(`
        SELECT fr.id,fr.created_at,u.id AS userId,u.username
        FROM friend_requests fr
        JOIN users u ON u.id=fr.requester_id
        WHERE fr.recipient_id=? AND fr.status='pending'
        ORDER BY fr.created_at DESC
    `).all(req.session.userId);

    res.json({requests});
});

app.post("/api/friends/requests/:id/:action",requireLogin,(req,res) => {
    const id = Number(req.params.id);
    const action = req.params.action;

    if (!Number.isSafeInteger(id) || !["accept","reject"].includes(action))
        return res.status(400).json({error:"Invalid request."});

    const request = db.prepare(`
        SELECT * FROM friend_requests
        WHERE id=? AND recipient_id=? AND status='pending'
    `).get(id,req.session.userId);

    if (!request)
        return res.status(404).json({error:"Friend request not found."});

    if (action === "accept") {
        db.prepare("UPDATE friend_requests SET status='accepted' WHERE id=?").run(id);
        return res.json({success:true,message:"Friend request accepted."});
    }

    db.prepare("DELETE FROM friend_requests WHERE id=?").run(id);
    res.json({success:true,message:"Friend request declined."});
});

app.get("/api/friends",requireLogin,(req,res) => {
    const friends = db.prepare(`
        SELECT u.id,u.username
        FROM friend_requests fr
        JOIN users u ON u.id =
            CASE WHEN fr.requester_id=? THEN fr.recipient_id ELSE fr.requester_id END
        WHERE (fr.requester_id=? OR fr.recipient_id=?)
          AND fr.status='accepted'
        ORDER BY u.username
    `).all(req.session.userId,req.session.userId,req.session.userId);

    res.json({friends});
});

/* Conversation list */
app.get("/api/conversations",requireLogin,(req,res) => {
    const myId = req.session.userId;

    const conversations = db.prepare(`
        SELECT
            u.id AS userId,
            u.username,
            m.content AS lastMessage,
            m.created_at AS lastMessageAt,
            m.sender_id AS lastSenderId
        FROM friend_requests fr
        JOIN users u ON u.id =
            CASE WHEN fr.requester_id=? THEN fr.recipient_id ELSE fr.requester_id END
        LEFT JOIN messages m ON m.id = (
            SELECT MAX(m2.id) FROM messages m2
            WHERE (m2.sender_id=? AND m2.recipient_id=u.id)
               OR (m2.sender_id=u.id AND m2.recipient_id=?)
        )
        WHERE (fr.requester_id=? OR fr.recipient_id=?)
          AND fr.status='accepted'
        ORDER BY COALESCE(m.id,0) DESC,u.username
    `).all(myId,myId,myId,myId,myId);

    res.json({conversations});
});


/* Edit own text message */
app.patch("/api/messages/:id", requireLogin, (req, res) => {
    const messageId = Number(req.params.id);
    const myId = req.session.userId;
    const content = typeof req.body?.content === "string"
        ? req.body.content.trim()
        : "";

    if (!Number.isSafeInteger(messageId) || messageId <= 0)
        return res.status(400).json({error:"Invalid message ID"});

    if (!content || content.length > 4000)
        return res.status(400).json({error:"Message must contain 1-4000 characters"});

    const message = db.prepare(`
        SELECT id, sender_id AS senderId, recipient_id AS recipientId
        FROM messages WHERE id=?
    `).get(messageId);

    if (!message || message.senderId !== myId)
        return res.status(404).json({error:"Message not found"});

    if (!areFriends(myId, message.recipientId))
        return res.status(403).json({error:"You can only edit messages sent to friends"});

    if (db.prepare("SELECT 1 FROM attachments WHERE message_id=?").get(messageId))
        return res.status(400).json({error:"Attachments cannot be edited"});

    db.prepare("UPDATE messages SET content=? WHERE id=? AND sender_id=?")
        .run(content, messageId, myId);

    const updatedMessage = db.prepare(`
        SELECT id, sender_id AS senderId, recipient_id AS recipientId,
               content, created_at AS createdAt
        FROM messages WHERE id=?
    `).get(messageId);

    io.to("user:" + message.recipientId).emit("message_updated", updatedMessage);
    io.to("user:" + myId).emit("message_updated", updatedMessage);

    res.json({success:true, message:updatedMessage});
});


/* Delete own message */
app.delete("/api/messages/:id", requireLogin, (req, res) => {
    const fs = require("fs");
    const messageId = Number(req.params.id);
    const myId = req.session.userId;

    if (!Number.isSafeInteger(messageId) || messageId <= 0)
        return res.status(400).json({error:"Invalid message ID"});

    const message = db.prepare(`
        SELECT id, sender_id AS senderId, recipient_id AS recipientId
        FROM messages WHERE id=?
    `).get(messageId);

    if (!message || message.senderId !== myId)
        return res.status(404).json({error:"Message not found"});

    if (!areFriends(myId, message.recipientId))
        return res.status(403).json({error:"You can only delete messages sent to friends"});

    const attachment = db.prepare(`
        SELECT stored_name AS storedName
        FROM attachments WHERE message_id=?
    `).get(messageId);

    db.exec("BEGIN");
    try {
        db.prepare("DELETE FROM attachments WHERE message_id=?").run(messageId);
        db.prepare("DELETE FROM messages WHERE id=? AND sender_id=?").run(messageId, myId);
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }

    if (attachment) {
        const filePath = path.join(__dirname, "uploads", attachment.storedName);
        try {
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch (error) {
            console.error("Attachment cleanup error:", error);
        }
    }

    io.to("user:" + message.recipientId).emit("message_deleted", {id:messageId});
    io.to("user:" + myId).emit("message_deleted", {id:messageId});

    res.json({success:true});
});

/* Load previous messages */
app.get("/api/messages/:friendId",requireLogin,(req,res) => {
    const friendId = Number(req.params.friendId);
    const myId = req.session.userId;

    if (!Number.isSafeInteger(friendId) || !areFriends(myId,friendId))
        return res.status(403).json({error:"You can only message your friends."});

    const messages = db.prepare(`
        SELECT id,sender_id AS senderId,recipient_id AS recipientId,
               content,created_at AS createdAt
        FROM messages
        WHERE (sender_id=? AND recipient_id=?)
           OR (sender_id=? AND recipient_id=?)
        ORDER BY id DESC LIMIT 200
    `).all(myId,friendId,friendId,myId).reverse();

    const getAttachment = db.prepare(`
        SELECT id, original_name AS originalName,
               mime_type AS mimeType, size
        FROM attachments
        WHERE message_id=?
    `);

    for (const message of messages) {
        const file = getAttachment.get(message.id);
        if (file) {
            message.attachment = {
                ...file,
                previewUrl: "/api/attachments/" + file.id + "/preview",
                downloadUrl: "/api/attachments/" + file.id + "/download"
            };
        }
    }

    res.json({messages});
});


/* Upload attachment */
function receiveUpload(req, res, next) {
    upload.single("file")(req, res, error => {
        if (!error) return next();

        console.error("Upload middleware error:", error);

        const isMulterError = error instanceof multer.MulterError;
        const isSizeLimit = isMulterError && error.code === "LIMIT_FILE_SIZE";

        res.status(isMulterError ? (isSizeLimit ? 413 : 400) : 500).json({
            error: isSizeLimit
                ? "File exceeds the 1 GB upload limit."
                : "Could not receive the uploaded file."
        });
    });
}

app.post("/api/upload/:friendId", requireLogin, receiveUpload, (req, res) => {
    const fs = require("fs");
    const friendId = Number(req.params.friendId);
    const myId = req.session.userId;
    const file = req.file;

    if (!Number.isSafeInteger(friendId) || friendId <= 0 || friendId === myId) {
        if (file) fs.unlinkSync(file.path);
        return res.status(400).json({error:"Invalid recipient."});
    }

    if (!areFriends(myId, friendId)) {
        if (file) fs.unlinkSync(file.path);
        return res.status(403).json({error:"You can only send files to your friends."});
    }

    if (!file) {
        return res.status(400).json({error:"No file selected."});
    }

    try {
        const originalName = path.basename(file.originalname)
            .replace(/[\u0000-\u001f\u007f]/g, "")
            .slice(0, 255) || "file";

        const result = db.prepare(`
            INSERT INTO messages(sender_id, recipient_id, content)
            VALUES(?,?,?)
        `).run(myId, friendId, "[Attachment]");

        const messageId = Number(result.lastInsertRowid);

        const attachmentResult = db.prepare(`
            INSERT INTO attachments(
                message_id, original_name, stored_name, mime_type, size
            )
            VALUES(?,?,?,?,?)
        `).run(
            messageId,
            originalName,
            file.filename,
            file.mimetype || "application/octet-stream",
            file.size
        );

        const attachment = {
            id: Number(attachmentResult.lastInsertRowid),
            originalName,
            mimeType: file.mimetype || "application/octet-stream",
            size: file.size,
            previewUrl: "/api/attachments/" + Number(attachmentResult.lastInsertRowid) + "/preview",
            downloadUrl: "/api/attachments/" + Number(attachmentResult.lastInsertRowid) + "/download"
        };

        const message = {
            id: messageId,
            senderId: myId,
            recipientId: friendId,
            content: "[Attachment]",
            createdAt: new Date().toISOString(),
            attachment
        };

        io.to("user:" + myId).to("user:" + friendId)
            .emit("new_message", message);

        const sender = db.prepare(
            "SELECT username FROM users WHERE id = ?"
        ).get(myId);
res.json({success:true, message});
    } catch (error) {
        try { fs.unlinkSync(file.path); } catch (_) {}
        console.error("Upload error:", error);
        res.status(500).json({error:"Could not save the file."});
    }
});


/* Protected attachment preview and download */
function getAuthorizedAttachment(req, res) {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
        res.status(400).json({error:"Invalid file ID."});
        return null;
    }

    const attachment = db.prepare(`
        SELECT a.id, a.original_name, a.stored_name, a.mime_type,
               m.sender_id, m.recipient_id
        FROM attachments a
        JOIN messages m ON m.id = a.message_id
        WHERE a.id = ?
    `).get(id);

    if (!attachment) {
        res.status(404).json({error:"File not found."});
        return null;
    }

    const myId = req.session.userId;
    const isParticipant =
        Number(attachment.sender_id) === Number(myId) ||
        Number(attachment.recipient_id) === Number(myId);

    if (!isParticipant ||
        !areFriends(attachment.sender_id, attachment.recipient_id)) {
        res.status(403).json({error:"You do not have permission to access this file."});
        return null;
    }

    return attachment;
}

app.get("/api/attachments/:id/preview", requireLogin, (req, res) => {
    const file = getAuthorizedAttachment(req, res);
    if (!file) return;

    const allowedTypes = new Set([
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "video/mp4", "video/webm",
        "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm"
    ]);

    if (!allowedTypes.has(file.mime_type)) {
        return res.status(415).json({error:"This file type does not support preview."});
    }

    res.setHeader("Content-Type", file.mime_type);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");

    res.sendFile(path.join(__dirname, "uploads", file.stored_name));
});

app.get("/api/attachments/:id/download", requireLogin, (req, res) => {
    const file = getAuthorizedAttachment(req, res);
    if (!file) return;

    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");

    res.download(
        path.join(__dirname, "uploads", file.stored_name),
        file.original_name
    );
});

/* Socket.IO authentication */
io.on("connection",(socket) => {
    const userId = socket.request.session?.userId;

    if (!userId) {
        socket.disconnect(true);
        return;
    }

    socket.join("user:" + userId);

    socket.on("send_message",(data,callback) => {
        const reply = typeof callback === "function" ? callback : () => {};

        try {
            const friendId = Number(data?.friendId);
            const content = typeof data?.content === "string" ? data.content.trim() : "";

            if (!Number.isSafeInteger(friendId) || friendId <= 0 || friendId === userId)
                return reply({success:false,error:"Invalid recipient."});

            if (!content || content.length > 4000)
                return reply({success:false,error:"Message is empty or too long."});

            if (!areFriends(userId,friendId))
                return reply({success:false,error:"You can only message your friends."});

            const result = db.prepare(`
                INSERT INTO messages(sender_id,recipient_id,content)
                VALUES(?,?,?)
            `).run(userId,friendId,content);

            const message = db.prepare(`
                SELECT id,sender_id AS senderId,recipient_id AS recipientId,
                       content,created_at AS createdAt
                FROM messages WHERE id=?
            `).get(Number(result.lastInsertRowid));

            io.to("user:" + userId).to("user:" + friendId)
                .emit("new_message",message);

            const sender = db.prepare(
                "SELECT username FROM users WHERE id = ?"
            ).get(userId);
reply({success:true,message});
        } catch(error) {
            console.error("Message error:",error);
            reply({success:false,error:"Could not send the message."});
        }
    });

    /* WebRTC call signaling */

    function closeCall(callId, notifyEvent) {
        const call = activeCalls.get(callId);
        if (!call) return false;

        if (userId !== call.callerId && userId !== call.calleeId)
            return false;

        activeCalls.delete(callId);

        const otherUserId = userId === call.callerId
            ? call.calleeId
            : call.callerId;

        io.to("user:" + otherUserId).emit(notifyEvent, {callId});
        return true;
    }

    const relayCallSignal = (eventName, expectedPhase) => {
        socket.on(eventName, (data, callback) => {
            const reply = typeof callback === "function" ? callback : () => {};

            try {
                const callId = String(data?.callId || "");
                const call = activeCalls.get(callId);

                if (!call || call.phase !== expectedPhase ||
                    (userId !== call.callerId && userId !== call.calleeId)) {
                    return reply({success:false, error:"Invalid call signal"});
                }

                const otherUserId = userId === call.callerId
                    ? call.calleeId
                    : call.callerId;

                let signal;

                if (eventName === "call_offer" || eventName === "call_answer") {
                    const description = data?.description;

                    if (!description || typeof description.sdp !== "string" ||
                        description.sdp.length > 100000 ||
                        !["offer", "answer"].includes(description.type)) {
                        return reply({success:false, error:"Invalid session description"});
                    }

                    if ((eventName === "call_offer" && description.type !== "offer") ||
                        (eventName === "call_answer" && description.type !== "answer")) {
                        return reply({success:false, error:"Invalid description type"});
                    }

                    signal = {callId, description};
                } else {
                    const candidate = data?.candidate;

                    if (!candidate || typeof candidate.candidate !== "string" ||
                        candidate.candidate.length > 4096) {
                        return reply({success:false, error:"Invalid ICE candidate"});
                    }

                    signal = {callId, candidate};
                }

                io.to("user:" + otherUserId).emit(eventName, signal);
                reply({success:true});
            } catch (error) {
                console.error("Call signal error:", error);
                reply({success:false, error:"Call signaling failed"});
            }
        });
    };

    relayCallSignal("call_offer", "accepted");
    relayCallSignal("call_answer", "accepted");
    relayCallSignal("call_ice_candidate", "accepted");

    socket.on("call_decline", (data, callback) => {
        const reply = typeof callback === "function" ? callback : () => {};
        const callId = String(data?.callId || "");

        if (!closeCall(callId, "call_decline"))
            return reply({success:false, error:"Invalid call"});

        reply({success:true});
    });

    socket.on("call_end", (data, callback) => {
        const reply = typeof callback === "function" ? callback : () => {};
        const callId = String(data?.callId || "");

        if (!closeCall(callId, "call_end"))
            return reply({success:false, error:"Invalid call"});

        reply({success:true});
    });

    socket.on("call_accept", (data, callback) => {
        const reply = typeof callback === "function" ? callback : () => {};

        try {
            const callId = String(data?.callId || "");
            const call = activeCalls.get(callId);

            if (!call || call.calleeId !== userId || call.phase !== "ringing")
                return reply({success:false, error:"Invalid or expired call"});

            call.phase = "accepted";

            io.to("user:" + call.callerId).emit("call_accept", {
                callId,
                friendId: userId
            });

            reply({success:true});
        } catch (error) {
            console.error("Call accept error:", error);
            reply({success:false, error:"Unable to accept call"});
        }
    });

    socket.on("call_request", async (data, callback) => {
        const reply = typeof callback === "function" ? callback : () => {};

        try {
            const friendId = Number(data?.friendId);

            if (!Number.isSafeInteger(friendId) || friendId <= 0 ||
                friendId === userId || !areFriends(userId, friendId)) {
                return reply({success:false, error:"Invalid call recipient"});
            }

            const recipientSockets = await io.in("user:" + friendId).fetchSockets();

            if (recipientSockets.length === 0)
                return reply({success:false, error:"User is offline"});

            if (getUserActiveCall(userId) || getUserActiveCall(friendId))
                return reply({success:false, error:"One of the users is busy"});

            const caller = db.prepare(
                "SELECT username FROM users WHERE id=?"
            ).get(userId);

            const callId = crypto.randomUUID();

            activeCalls.set(callId, {
                callerId: userId,
                calleeId: friendId,
                phase: "ringing"
            });

            io.to("user:" + friendId).emit("call_request", {
                callId,
                friendId: userId,
                callerName: caller?.username || "Unknown user"
            });

            reply({success:true, callId});
        } catch (error) {
            console.error("Call request error:", error);
            reply({success:false, error:"Unable to start call"});
        }
    });


    socket.on("disconnect", async () => {

        const remainingSockets = await io.in("user:" + userId).fetchSockets();

        if (remainingSockets.length === 0) {
            const call = getUserActiveCall(userId);

            if (call) {
                activeCalls.delete(call.callId);

                const otherUserId = userId === call.callerId
                    ? call.calleeId
                    : call.callerId;

                io.to("user:" + otherUserId).emit("call_end", {
                    callId: call.callId
                });
            }
        }
    });
});


const httpsDir = path.join(__dirname, "https");
const nginxConfig = path.join(httpsDir, "nginx.conf");

let nginxStartedByThisProcess = false;

function ensureLocalMessengerCertificate() {
    const fs = require("fs");

    const cert = path.join(httpsDir, "server.crt");
    const key = path.join(httpsDir, "server.key");
    const caCert = path.join(httpsDir, "ca", "local-ca.crt");
    const caKey = path.join(httpsDir, "ca", "local-ca.key");
    const caServerKey = path.join(httpsDir, "ca", "server.key");
    const workDir = path.join(httpsDir, "ca");

    fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });

    if (!fs.existsSync(caCert) ||
        !fs.existsSync(caKey) ||
        !fs.existsSync(caServerKey)) {
        throw new Error("LocalMessenger CA files are missing. Refusing to replace the trusted CA.");
    }

    const candidates = [];

    for (const entries of Object.values(os.networkInterfaces())) {
        for (const item of entries || []) {
            if (item.family === "IPv4" &&
                !item.internal &&
                !item.address.startsWith("169.254.")) {
                candidates.push(item.address);
            }
        }
    }

    const ip = candidates.find(a =>
        /^10\./.test(a) ||
        /^192\.168\./.test(a) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(a)
    ) || candidates[0];

    if (!ip) {
        throw new Error("No IPv4 network address was found.");
    }

    const san = "IP:" + ip + ",IP:127.0.0.1,DNS:localhost";
    let valid = false;

    if (fs.existsSync(cert) && fs.existsSync(key)) {
        try {
            const certSan = execFileSync("openssl", [
                "x509", "-in", cert, "-noout", "-ext", "subjectAltName"
            ], { encoding: "utf8" });

            execFileSync("openssl", [
                "x509", "-in", cert, "-checkend", "2592000", "-noout"
            ], { stdio: "ignore" });

            execFileSync("openssl", [
                "verify", "-CAfile", caCert, cert
            ], { stdio: "ignore" });

            valid = certSan.includes("IP Address:" + ip);
        } catch (_) {
            valid = false;
        }
    }

    if (valid) {

        return false;
    }


    const csr = path.join(workDir, "server.csr");
    const ext = path.join(workDir, "server.ext");
    const newCert = path.join(workDir, "server.crt.new");
    const newKey = key + ".new";

    try {
        fs.writeFileSync(ext, [
            "basicConstraints=CA:FALSE",
            "keyUsage=digitalSignature,keyEncipherment",
            "extendedKeyUsage=serverAuth",
            "subjectAltName=" + san
        ].join("\n") + "\n");

        execFileSync("openssl", [
            "req", "-new",
            "-key", caServerKey,
            "-out", csr,
            "-subj", "/CN=" + ip,
            "-addext", "subjectAltName=" + san
        ], { stdio: "ignore" });

        execFileSync("openssl", [
            "x509", "-req",
            "-in", csr,
            "-CA", caCert,
            "-CAkey", caKey,
            "-CAcreateserial",
            "-out", newCert,
            "-days", "365",
            "-sha256",
            "-extfile", ext
        ], { stdio: "ignore" });

        execFileSync("openssl", [
            "verify", "-CAfile", caCert, newCert
        ], { stdio: "ignore" });

        fs.copyFileSync(caServerKey, newKey);
        fs.chmodSync(newKey, 0o600);
        fs.chmodSync(newCert, 0o644);

        fs.renameSync(newKey, key);
        fs.renameSync(newCert, cert);

        return true;
    } catch (error) {
        try { fs.unlinkSync(newCert); } catch (_) {}
        try { fs.unlinkSync(newKey); } catch (_) {}
        throw error;
    }
}

function startLocalMessengerNginx() {
    const fs = require("fs");

    const certChanged = ensureLocalMessengerCertificate();
    const pidFile = path.join(httpsDir, "nginx.pid");

    if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());

        if (Number.isInteger(pid) && pid > 1) {
            try {
                process.kill(pid, 0);

                if (certChanged) {
                    execFileSync("nginx", ["-t", "-c", nginxConfig], {
                        stdio: "ignore"
                    });
                    execFileSync("nginx", ["-c", nginxConfig, "-s", "reload"], {
                        stdio: "ignore"
                    });
                } else {
                }
                return;
            } catch (error) {
                if (error.code === "ESRCH") {
                    fs.unlinkSync(pidFile);
                } else {
                    throw error;
                }
            }
        } else {
            fs.unlinkSync(pidFile);
        }
    }

    execFileSync("nginx", ["-t", "-c", nginxConfig], {
        stdio: "ignore"
    });

    execFileSync("nginx", ["-c", nginxConfig], {
        stdio: "ignore"
    });

    nginxStartedByThisProcess = true;
}


function stopLocalMessengerNginx() {
    if (!nginxStartedByThisProcess) return;

    try {
        execFileSync("nginx", ["-c", nginxConfig, "-s", "quit"], {
            stdio: "ignore"
        });
    } catch (error) {
        console.error("Could not stop LocalMessenger Nginx:", error.message);
    }
}

let shuttingDown = false;

function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;

    let finished = false;

    const finish = () => {
        if (finished) return;
        finished = true;
        stopLocalMessengerNginx();
        process.exit(0);
    };

    if (server.listening) {
        server.close(finish);
        setTimeout(finish, 3000).unref();
    } else {
        finish();
    }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(3000,"0.0.0.0",() => {
    try {
        startLocalMessengerNginx();
    } catch (error) {
        console.error("HTTPS/Nginx startup failed:", error.message);
    }

    const interfaces = os.networkInterfaces();
    let localIP = "127.0.0.1";

    for (const entries of Object.values(interfaces)) {
        const address = entries.find(
            item => item.family === "IPv4" && !item.internal
        );
        if (address) {
            localIP = address.address;
            break;
        }
    }

    console.log("https://" + localIP + ":8444");
});
