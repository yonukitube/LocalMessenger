from pathlib import Path

p = Path("server.js")
s = p.read_text()

marker = "/* Load previous messages */"

route = '''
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

    db.transaction(() => {
        db.prepare("DELETE FROM attachments WHERE message_id=?").run(messageId);
        db.prepare("DELETE FROM messages WHERE id=? AND sender_id=?").run(messageId, myId);
    })();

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

'''

if marker not in s:
    raise SystemExit("Insertion point not found.")

if 'app.delete("/api/messages/:id"' in s:
    raise SystemExit("Delete route already exists.")

p.write_text(s.replace(marker, route + marker, 1))
print("Delete route added.")
