const authPage = document.getElementById("authPage");
const mainPage = document.getElementById("mainPage");
const statusBox = document.getElementById("status");

let socket = null;
let currentFriend = null;
let currentUser = null;
let searchTimer = null;
let loadedMessageIds = new Set();
let peerConnection = null;
let localStream = null;
let remoteStream = null;
let pendingIceCandidates = [];
let activeCall = null;
let incomingCall = null;
let microphoneEnabled = true;


function showForm(type) {
    const login = type === "login";
    document.getElementById("loginForm").classList.toggle("hidden", !login);
    document.getElementById("registerForm").classList.toggle("hidden", login);
    document.getElementById("loginTab").classList.toggle("active", login);
    document.getElementById("registerTab").classList.toggle("active", !login);
    statusBox.textContent = login ? "Welcome back!" : "Create your new account";
}

function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

async function api(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        headers: {
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });

    const result = await response.json();

    if (!response.ok) {
        throw new Error(result.error || "An error occurred");
    }

    return result;
}

/* Socket.IO */

function connectSocket() {
    if (socket) {
        if (!socket.connected) socket.connect();
        return;
    }

    socket = io();

    socket.on("new_message", message => {
        const isCurrentChat = currentFriend &&
            (Number(message.senderId) === Number(currentFriend.id) ||
             Number(message.recipientId) === Number(currentFriend.id));

        if (isCurrentChat) {
            appendMessage(message);
        }


        loadConversations();
    });

    socket.on("message_updated", message => {
        const old = document.querySelector(
            '.message-bubble[data-message-id="' + message.id + '"]'
        );
        if (old) {
            old.textContent = message.content;
        }
        loadConversations();
    });

    socket.on("call_request", data => {
        if (activeCall || incomingCall) {
            socket.emit("call_decline", {
                callId: data.callId
            });
            return;
        }

        incomingCall = {
            callId: String(data.callId),
            friendId: Number(data.friendId),
            callerName: String(data.callerName || "Unknown user")
        };

        document.getElementById("incomingCallerName").textContent =
            incomingCall.callerName;

        showPanel("incomingCallPanel");
    });

    socket.on("call_accept", async data => {
        activeCall = {
            callId: String(data.callId),
            friendId: Number(data.friendId),
            callerName: String(currentFriend?.username || "User"),
            role: "caller"
        };

        document.getElementById("callPersonName").textContent =
            activeCall.callerName;

        document.getElementById("callStatus").textContent =
            "Call accepted. Connecting audio...";

        showPanel("callPanel");

        try {
            await startOutgoingWebRTC();
        } catch (error) {
            console.error("Outgoing WebRTC error:", error);
            document.getElementById("callStatus").textContent =
                error.message || "Unable to connect audio.";
        }
    });

    socket.on("call_offer", async data => {
        try {
            await handleIncomingOffer(data);
        } catch (error) {
            console.error("Incoming offer error:", error);
            document.getElementById("callStatus").textContent =
                "Unable to establish audio connection.";
        }
    });

    socket.on("call_answer", async data => {
        if (!activeCall || activeCall.role !== "caller" ||
            activeCall.callId !== String(data.callId) || !peerConnection) {
            return;
        }

        try {
            await peerConnection.setRemoteDescription(
                new RTCSessionDescription(data.description)
            );

            for (const candidate of pendingIceCandidates) {
                await peerConnection.addIceCandidate(
                    new RTCIceCandidate(candidate)
                );
            }
            pendingIceCandidates = [];

            document.getElementById("callStatus").textContent =
                "Audio connection established.";
        } catch (error) {
            console.error("Call answer error:", error);
            document.getElementById("callStatus").textContent =
                "Unable to establish audio connection.";
        }
    });

    socket.on("call_ice_candidate", async data => {
        if (!activeCall ||
            activeCall.callId !== String(data.callId) ||
            !peerConnection) {
            return;
        }

        if (!peerConnection.remoteDescription) {
            pendingIceCandidates.push(data.candidate);
            return;
        }

        try {
            await peerConnection.addIceCandidate(
                new RTCIceCandidate(data.candidate)
            );
        } catch (error) {
            console.error("ICE candidate error:", error);
        }
    });

    socket.on("call_decline", data => {
        if (!activeCall || activeCall.callId !== String(data.callId))
            return;

        cleanupCall();
        document.getElementById("chatStatus").textContent =
            "Call declined.";
        showPanel("chatPanel");
    });

    socket.on("call_end", data => {
        const callId = String(data.callId);

        if (activeCall?.callId !== callId &&
            incomingCall?.callId !== callId)
            return;

        cleanupCall();
        showHome();
    });

    socket.on("message_deleted", data => {
        const old = document.querySelector(
            '.message-bubble[data-message-id="' + data.id + '"]'
        );
        if (old) old.remove();
        loadedMessageIds.delete(Number(data.id));
        loadConversations();
    });
}

/* WebRTC connection */

function createPeerConnection() {
    if (peerConnection) {
        peerConnection.close();
    }

    remoteStream = new MediaStream();

    peerConnection = new RTCPeerConnection({
        iceServers: [
            { urls: "stun:stun.l.google.com:19302" }
        ]
    });

    peerConnection.ontrack = event => {
        remoteStream.addTrack(event.track);
        document.getElementById("remoteAudio").srcObject = remoteStream;
    };

    peerConnection.onicecandidate = event => {
        if (event.candidate && activeCall && socket?.connected) {
            socket.emit("call_ice_candidate", {
                callId: activeCall.callId,
                candidate: event.candidate
            });
        }
    };

    return peerConnection;
}

async function prepareLocalAudio() {
    if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone access requires HTTPS or localhost.");
    }

    localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false
    });

    const pc = createPeerConnection();

    localStream.getTracks().forEach(track => {
        pc.addTrack(track, localStream);
    });

    return pc;
}

async function startOutgoingWebRTC() {
    if (!activeCall || activeCall.role !== "caller" || !peerConnection) {
        throw new Error("Call is not ready.");
    }

    const pc = peerConnection;
    const offer = await pc.createOffer();

    await pc.setLocalDescription(offer);

    socket.emit("call_offer", {
        callId: activeCall.callId,
        description: pc.localDescription
    }, result => {
        if (!result?.success) {
            document.getElementById("callStatus").textContent =
                result?.error || "Unable to send call offer.";
        }
    });

    document.getElementById("callStatus").textContent =
        "Waiting for audio connection...";
}

async function handleIncomingOffer(data) {
    if (!activeCall || activeCall.role !== "callee" ||
        activeCall.callId !== String(data.callId) || !peerConnection) {
        return;
    }

    const pc = peerConnection;

    await pc.setRemoteDescription(
        new RTCSessionDescription(data.description)
    );

    for (const candidate of pendingIceCandidates) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
    pendingIceCandidates = [];

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    socket.emit("call_answer", {
        callId: activeCall.callId,
        description: pc.localDescription
    });

    document.getElementById("callStatus").textContent =
        "Connecting audio...";
}

function cleanupCall() {
    if (peerConnection) {
        peerConnection.ontrack = null;
        peerConnection.onicecandidate = null;
        peerConnection.close();
        peerConnection = null;
    }

    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
        localStream = null;
    }

    if (remoteStream) {
        remoteStream.getTracks().forEach(track => track.stop());
        remoteStream = null;
    }
    document.getElementById("remoteAudio").srcObject = null;

    pendingIceCandidates = [];
    activeCall = null;
    incomingCall = null;
    microphoneEnabled = true;
}

/* Main pages */

function showMain(user) {
    currentUser = user;

    authPage.classList.add("hidden");
    mainPage.classList.remove("hidden");

    document.getElementById("welcomeName").textContent = user.username;
    document.getElementById("userId").textContent =
        "Account ID: " + user.id;

    connectSocket();
    showHome();

}

function showAuth() {
    if (socket) {
        socket.disconnect();
        socket = null;
    }

    currentUser = null;
    currentFriend = null;

    mainPage.classList.add("hidden");
    authPage.classList.remove("hidden");
}

function showHome() {
    currentFriend = null;

    document.querySelectorAll(
        "#mainPage > .topbar, #mainPage > .welcome, #mainPage > .section-title, #mainPage > .action-card, #mainPage > .empty, #mainPage > .bottom, #mainPage > #conversationsList"
    ).forEach(el => el.classList.remove("hidden"));

    ["addFriendPanel", "friendsPanel", "chatPanel", "callPanel", "incomingCallPanel"].forEach(id => {
        document.getElementById(id).classList.add("hidden");
    });

    loadConversations();
}

function showPanel(panelId) {
    document.querySelectorAll(
        "#mainPage > .topbar, #mainPage > .welcome, #mainPage > .section-title, #mainPage > .action-card, #mainPage > .empty, #mainPage > .bottom, #mainPage > #conversationsList"
    ).forEach(el => el.classList.add("hidden"));

    ["addFriendPanel", "friendsPanel", "chatPanel", "callPanel", "incomingCallPanel"].forEach(id => {
        document.getElementById(id).classList.add("hidden");
    });

    document.getElementById(panelId).classList.remove("hidden");
}

/* Registration */

document.getElementById("registerForm").addEventListener("submit", async event => {
    event.preventDefault();

    const form = event.target;
    const inputs = form.querySelectorAll("input");

    const username = inputs[0].value.trim();
    const password = inputs[1].value;
    const confirmation = inputs[2].value;
    const button = form.querySelector("button");

    if (password !== confirmation) {
        statusBox.textContent = "Passwords do not match";
        return;
    }

    button.disabled = true;
    statusBox.textContent = "Creating account...";

    try {
        const result = await api("/api/register", {
            method: "POST",
            body: JSON.stringify({ username, password })
        });

        form.reset();
        showMain(result.user);
    } catch (error) {
        statusBox.textContent = error.message;
    } finally {
        button.disabled = false;
    }
});

/* Login */

document.getElementById("loginForm").addEventListener("submit", async event => {
    event.preventDefault();

    const form = event.target;
    const inputs = form.querySelectorAll("input");

    const username = inputs[0].value.trim();
    const password = inputs[1].value;
    const button = form.querySelector("button");

    button.disabled = true;
    statusBox.textContent = "Logging in...";

    try {
        const result = await api("/api/login", {
            method: "POST",
            body: JSON.stringify({ username, password })
        });

        form.reset();
        showMain(result.user);
    } catch (error) {
        statusBox.textContent = error.message;
    } finally {
        button.disabled = false;
    }
});

/* Logout */

document.getElementById("logoutButton").addEventListener("click", async () => {
    try {
        await api("/api/logout", {
            method: "POST",
            body: "{}"
        });

        showAuth();
        showForm("login");
        statusBox.textContent = "Logged out successfully";
    } catch (error) {
        alert(error.message);
    }
});

/* Panels */

document.getElementById("addFriendButton").addEventListener("click", async () => {
    showPanel("addFriendPanel");

    document.getElementById("friendSearchInput").value = "";
    document.getElementById("searchResults").replaceChildren();
    document.getElementById("friendStatus").textContent = "";

    await loadRequests();
});

document.getElementById("friendsButton").addEventListener("click", async () => {
    showPanel("friendsPanel");
    await loadFriends();
});

document.querySelectorAll(".backButton").forEach(button => {
    button.addEventListener("click", showHome);
});

document.getElementById("chatBackButton").addEventListener("click", showHome);

document.getElementById("acceptCallButton").addEventListener("click", async () => {
    if (!incomingCall || !socket?.connected) return;

    const caller = incomingCall;
    const status = document.getElementById("callStatus");
    status.textContent = "Requesting microphone access...";

    try {
        await prepareLocalAudio();

        socket.emit("call_accept", {
            callId: caller.callId
        }, result => {
            if (!result?.success) {
                cleanupCall();
                status.textContent =
                    result?.error || "Unable to accept call.";
                return;
            }

            activeCall = {
                ...caller,
                role: "callee"
            };
            incomingCall = null;

            document.getElementById("callPersonName").textContent =
                caller.callerName;
            status.textContent = "Waiting for caller audio...";
            showPanel("callPanel");
        });
    } catch (error) {
        cleanupCall();
        status.textContent =
            error.message || "Microphone access failed.";
    }
});

document.getElementById("toggleMicrophoneButton").addEventListener("click", () => {
    if (!localStream) return;

    const audioTrack = localStream.getAudioTracks()[0];
    if (!audioTrack) return;

    audioTrack.enabled = !audioTrack.enabled;
    microphoneEnabled = audioTrack.enabled;

    document.getElementById("toggleMicrophoneButton").textContent =
        microphoneEnabled ? "Microphone On" : "Microphone Off";
});

document.getElementById("endCallButton").addEventListener("click", () => {
    if (!activeCall) return;

    socket.emit("call_end", {
        callId: activeCall.callId
    });

    cleanupCall();
    showHome();
});

document.getElementById("rejectCallButton").addEventListener("click", () => {
    if (!incomingCall) return;

    socket.emit("call_decline", {
        callId: incomingCall.callId
    });

    incomingCall = null;
    showHome();
});


document.getElementById("startCallButton").addEventListener("click", async () => {
    if (!currentFriend || !socket?.connected || activeCall || incomingCall) {
        document.getElementById("chatStatus").textContent =
            "Unable to start call. Check your connection or call status.";
        return;
    }

    const friend = currentFriend;
    const status = document.getElementById("chatStatus");
    status.textContent = "Requesting microphone access...";

    try {
        await prepareLocalAudio();

        socket.emit("call_request", {
            friendId: Number(friend.id)
        }, result => {
            if (!result?.success) {
                localStream?.getTracks().forEach(track => track.stop());
                localStream = null;
                peerConnection?.close();
                peerConnection = null;
                status.textContent = result?.error || "Unable to start call.";
                return;
            }

            activeCall = {
                callId: String(result.callId),
                friendId: Number(friend.id),
                callerName: friend.username,
                role: "caller"
            };

            status.textContent = "Calling " + friend.username + "...";
        });
    } catch (error) {
        localStream?.getTracks().forEach(track => track.stop());
        localStream = null;
        peerConnection?.close();
        peerConnection = null;
        status.textContent = error.message || "Microphone access failed.";
    }
});


/* Friend search */

async function searchUsers() {
    const input = document.getElementById("friendSearchInput");
    const results = document.getElementById("searchResults");
    const query = input.value.trim();

    results.replaceChildren();

    if (query.length < 2) return;

    try {
        const data = await api(
            "/api/users/search?q=" + encodeURIComponent(query)
        );

        if (!data.users.length) {
            results.append(
                makeElement("p", "muted", "No users found")
            );
            return;
        }

        for (const user of data.users) {
            const row = makeElement("div", "action-card");
            const info = makeElement("div", "");

            info.append(makeElement("h3", "", user.username));
            info.append(makeElement("p", "muted", "Account ID: " + user.id));

            const button = makeElement("button", "icon-button", "Add");
            button.addEventListener("click", () => sendFriendRequest(user.id));

            row.append(info, button);
            results.append(row);
        }
    } catch (error) {
        results.append(makeElement("p", "muted", error.message));
    }
}

document.getElementById("friendSearchInput").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(searchUsers, 300);
});

async function sendFriendRequest(userId) {
    const status = document.getElementById("friendStatus");

    try {
        const result = await api("/api/friends/request", {
            method: "POST",
            body: JSON.stringify({ userId })
        });

        status.textContent = result.message;
    } catch (error) {
        status.textContent = error.message;
    }
}

/* Incoming friend requests */

async function loadRequests() {
    const box = document.getElementById("incomingRequests");
    box.replaceChildren();

    try {
        const data = await api("/api/friends/requests");

        if (!data.requests.length) {
            box.append(makeElement("p", "muted", "No incoming requests"));
            return;
        }

        for (const request of data.requests) {
            const row = makeElement("div", "action-card");
            const info = makeElement("div", "");

            info.append(makeElement("h3", "", request.username));
            info.append(
                makeElement("p", "muted", "Account ID: " + request.userId)
            );

            const accept = makeElement("button", "icon-button", "Accept");
            const reject = makeElement("button", "icon-button", "Reject");

            accept.addEventListener("click", () =>
                handleRequest(request.id, "accept")
            );

            reject.addEventListener("click", () =>
                handleRequest(request.id, "reject")
            );

            row.append(info, accept, reject);
            box.append(row);
        }
    } catch (error) {
        box.append(makeElement("p", "muted", error.message));
    }
}

async function handleRequest(id, action) {
    const status = document.getElementById("friendStatus");

    try {
        const result = await api(
            "/api/friends/requests/" + id + "/" + action,
            {
                method: "POST",
                body: "{}"
            }
        );

        status.textContent = result.message;

        await loadRequests();
        await loadFriends();
        await loadConversations();
    } catch (error) {
        status.textContent = error.message;
    }
}

/* Friends list */

async function loadFriends() {
    const box = document.getElementById("friendsList");
    box.replaceChildren();

    try {
        const data = await api("/api/friends");

        if (!data.friends.length) {
            box.append(makeElement("div", "empty", "You haven't added any friends yet"));
            return;
        }

        for (const friend of data.friends) {
            const row = makeElement("div", "action-card");
            const avatar = makeElement("div", "action-icon", "👤");
            const info = makeElement("div", "");

            info.append(makeElement("h3", "", friend.username));
            info.append(
                makeElement("p", "muted", "Account ID: " + friend.id)
            );

            row.append(avatar, info);

            row.addEventListener("click", () => openChat(friend));
            box.append(row);
        }
    } catch (error) {
        box.append(makeElement("p", "muted", error.message));
    }
}

/* Conversations list */

async function loadConversations() {
    const box = document.getElementById("conversationsList");

    if (!box || !currentUser) return;

    try {
        const data = await api("/api/conversations");
        box.replaceChildren();

        if (!data.conversations.length) {
            box.append(makeElement(
                "div",
                "empty",
                "No chats yet. Add a friend to start a conversation!"
            ));
            return;
        }

        for (const conversation of data.conversations) {
            const row = makeElement("div", "action-card");
            const avatar = makeElement("div", "action-icon", "💬");
            const info = makeElement("div", "");

            info.append(makeElement("h3", "", conversation.username));

            let preview = "Start chatting now";

            if (conversation.lastMessage) {
                const prefix =
                    Number(conversation.lastSenderId) === Number(currentUser.id)
                    ? "You: "
                    : "";

                preview = prefix + conversation.lastMessage;
            }

            info.append(makeElement("p", "muted", preview));

            row.append(avatar, info);
            row.addEventListener("click", () => openChat({
                id: conversation.userId,
                username: conversation.username
            }));

            box.append(row);
        }
    } catch (error) {
        box.replaceChildren(
            makeElement("p", "muted", error.message)
        );
    }
}

/* Open chat */

async function openChat(friend) {
    currentFriend = friend;
    loadedMessageIds = new Set();

    showPanel("chatPanel");

    document.getElementById("chatFriendName").textContent =
        friend.username;

    document.getElementById("chatMessages").replaceChildren();
    document.getElementById("chatStatus").textContent = "Loading messages...";

    try {
        const data = await api("/api/messages/" + friend.id);

        if (currentFriend?.id !== friend.id) return;

        for (const message of data.messages) {
            appendMessage(message);
        }

    } catch (error) {
        document.getElementById("chatStatus").textContent = error.message;
    }
}

/* Display message */


function openMessageMenu(bubble, message) {
    const previous = document.getElementById("messageActionMenu");
    if (previous) previous.remove();

    const menu = document.createElement("div");
    menu.id = "messageActionMenu";
    menu.style.cssText = [
        "position:fixed",
        "z-index:99999",
        "background:#172033",
        "border:1px solid #475569",
        "border-radius:10px",
        "padding:6px",
        "min-width:130px",
        "box-shadow:0 5px 20px #0008"
    ].join(";");

    function addButton(label, action, color = "white") {
        const button = document.createElement("button");
        button.textContent = label;
        button.style.cssText =
            "display:block;width:100%;padding:10px;border:0;" +
            "background:transparent;color:" + color +
            ";text-align:left;font-size:15px";
        button.addEventListener("click", async () => {
            menu.remove();
            await action();
        });
        menu.append(button);
    }

    if (!message.attachment) {
        addButton("Edit", async () => {
            const content = prompt("Edit message:", message.content);
            if (content === null || !content.trim()) return;

            try {
                const response = await fetch(
                    "/api/messages/" + encodeURIComponent(message.id),
                    {
                        method: "PATCH",
                        credentials: "same-origin",
                        headers: {"Content-Type": "application/json"},
                        body: JSON.stringify({content: content.trim()})
                    }
                );
                const result = await response.json();
                if (!response.ok) throw new Error(result.error || "Edit failed");
            } catch (error) {
                alert(error.message);
            }
        });
    }

    addButton("Delete", async () => {
        if (!confirm("Delete this message?")) return;

        try {
            const response = await fetch(
                "/api/messages/" + encodeURIComponent(message.id),
                {method: "DELETE", credentials: "same-origin"}
            );
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "Delete failed");
        } catch (error) {
            alert(error.message);
        }
    }, "#f87171");

    addButton("Cancel", () => {});

    document.body.append(menu);

    const rect = bubble.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - 150)) + "px";
    menu.style.top = Math.max(8, Math.min(rect.top, innerHeight - 150)) + "px";

    setTimeout(() => {
        document.addEventListener("pointerdown", function closeMenu(event) {
            if (!menu.contains(event.target)) {
                menu.remove();
                document.removeEventListener("pointerdown", closeMenu);
            }
        });
    }, 0);
}

function enableMessageLongPress(bubble, message) {
    let pressTimer = null;
    let opened = false;

    const open = () => {
        opened = true;
        openMessageMenu(bubble, message);
    };

    bubble.addEventListener("pointerdown", event => {
        if (event.target.closest("video, audio, a, button")) return;
        opened = false;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(open, 550);
    });

    ["pointerup", "pointercancel", "pointerleave"].forEach(type => {
        bubble.addEventListener(type, () => clearTimeout(pressTimer));
    });

    bubble.addEventListener("contextmenu", event => {
        event.preventDefault();
        clearTimeout(pressTimer);
        open();
    });
}

function appendMessage(message) {
    const box = document.getElementById("chatMessages");

    if (!box || !currentFriend) return;

    if (loadedMessageIds.has(message.id)) return;
    loadedMessageIds.add(message.id);

    const mine = Number(message.senderId) === Number(currentUser.id);

    const bubble = makeElement(
        "div",
        mine ? "message-bubble mine" : "message-bubble received"
    );

    bubble.style.cssText = [
        "max-width:80%",
        "width:fit-content",
        "padding:10px 14px",
        "margin:8px 0",
        "border-radius:15px",
        "overflow-wrap:anywhere",
        mine ? "margin-left:auto" : "margin-right:auto",
        mine ? "background:#2563eb" : "background:#263449",
        "color:white"
    ].join(";");

    bubble.dataset.messageId = String(message.id);

    const file = message.attachment;

    if (!file) {
        bubble.textContent = message.content;
    } else {
        const type = file.mimeType || "";
        const name = file.originalName || "File";
        const previewUrl = file.previewUrl;
        const downloadUrl = file.downloadUrl;

        if (type.startsWith("image/")) {
            const img = document.createElement("img");
            img.src = previewUrl;
            img.alt = name;
            img.loading = "lazy";
            img.style.cssText =
                "display:block;max-width:100%;max-height:300px;border-radius:10px";
            bubble.append(img);
        } else if (type.startsWith("video/")) {
            const video = document.createElement("video");
            video.src = previewUrl;
            video.controls = true;
            video.preload = "metadata";
            video.style.cssText =
                "display:block;max-width:100%;max-height:300px;border-radius:10px";
            bubble.append(video);
        } else if (type.startsWith("audio/")) {
            const audio = document.createElement("audio");
            audio.src = previewUrl;
            audio.controls = true;
            audio.preload = "none";
            audio.style.maxWidth = "100%";
            bubble.append(audio);
        } else {
            const fileName = makeElement("div", "");
            fileName.textContent = "📎 " + name;
            bubble.append(fileName);
        }

        const download = document.createElement("a");
        download.href = downloadUrl;
        download.textContent = "Download file";
        download.download = "";
        download.style.cssText =
            "display:block;margin-top:8px;color:white;text-decoration:underline";
        bubble.append(download);
    }

    box.append(bubble);

    if (mine) enableMessageLongPress(bubble, message);

    box.scrollTop = box.scrollHeight;
}


/* Upload attachment */
const attachButton = document.getElementById("attachButton");
const fileInput = document.getElementById("fileInput");

if (attachButton && fileInput) {
    attachButton.addEventListener("click", () => {
        if (!currentFriend) return;
        fileInput.click();
    });

    fileInput.addEventListener("change", async () => {
        const file = fileInput.files[0];
        if (!file || !currentFriend) return;

        const friendId = currentFriend.id;
        const status = document.getElementById("chatStatus");
        const formData = new FormData();
        formData.append("file", file);

        attachButton.disabled = true;
        status.textContent = "Uploading file...";

        try {
            const response = await fetch(
                "/api/upload/" + encodeURIComponent(friendId),
                {
                    method: "POST",
                    body: formData,
                    credentials: "same-origin"
                }
            );

            const result = await response.json();

            if (!response.ok || !result.success) {
                throw new Error(result.error || "Failed to upload file");
            }

            if (currentFriend && Number(currentFriend.id) === Number(friendId)) {
                appendMessage(result.message);
                status.textContent = "File uploaded and sent";
            }
        } catch (error) {
            status.textContent = error.message || "An error occurred while uploading the file";
        } finally {
            attachButton.disabled = false;
            fileInput.value = "";
        }
    });
}


/* Voice recording */
const recordButton = document.getElementById("recordButton");

if (recordButton) {
    let recorder = null;
    let audioChunks = [];
    let recording = false;
    let recordingStream = null;

    recordButton.addEventListener("click", async () => {
        const status = document.getElementById("chatStatus");

        if (recording && recorder) {
            recorder.stop();
            recordButton.disabled = true;
            recordButton.textContent = "Preparing recording...";
            return;
        }

        if (!currentFriend) return;

        if (!navigator.mediaDevices?.getUserMedia ||
            typeof MediaRecorder === "undefined") {
            status.textContent = "Voice recording is not supported in this browser or connection.";
            return;
        }

        const friendId = currentFriend.id;

        try {
            recordingStream = await navigator.mediaDevices.getUserMedia({
                audio: true
            });

            const mimeType = [
                "audio/webm;codecs=opus",
                "audio/ogg;codecs=opus",
                "audio/mp4"
            ].find(type => MediaRecorder.isTypeSupported(type));

            recorder = new MediaRecorder(
                recordingStream,
                mimeType ? {mimeType} : {}
            );

            audioChunks = [];

            recorder.addEventListener("dataavailable", event => {
                if (event.data.size > 0) {
                    audioChunks.push(event.data);
                }
            });

            recorder.addEventListener("stop", async () => {
                recording = false;

                recordingStream?.getTracks().forEach(track => track.stop());
                recordingStream = null;

                const blob = new Blob(audioChunks, {
                    type: recorder.mimeType || "audio/webm"
                });

                recorder = null;
                audioChunks = [];

                if (!blob.size) {
                    status.textContent = "No audio was recorded.";
                    recordButton.disabled = false;
                    recordButton.textContent = "🎙 Record";
                    return;
                }

                const extension = blob.type.includes("ogg")
                    ? "ogg"
                    : blob.type.includes("mp4")
                    ? "m4a"
                    : "webm";

                const formData = new FormData();
                formData.append("file", blob, "voice-message." + extension);

                status.textContent = "Sending voice recording...";

                try {
                    const response = await fetch(
                        "/api/upload/" + encodeURIComponent(friendId),
                        {
                            method: "POST",
                            body: formData,
                            credentials: "same-origin"
                        }
                    );

                    const result = await response.json();

                    if (!response.ok || !result.success) {
                        throw new Error(result.error || "Failed to send recording");
                    }

                    if (currentFriend &&
                        Number(currentFriend.id) === Number(friendId)) {
                        appendMessage(result.message);
                        status.textContent = "Voice recording sent";
                    }
                } catch (error) {
                    status.textContent =
                        error.message || "An error occurred while sending the recording";
                } finally {
                    recordButton.disabled = false;
                    recordButton.textContent = "🎙 Record";
                }
            });

            recorder.start();
            recording = true;
            recordButton.textContent = "⏹ Stop Recording";
            status.textContent = "Recording...";

        } catch (error) {
            recording = false;
            recordingStream?.getTracks().forEach(track => track.stop());
            recordingStream = null;
            status.textContent = "Could not access the microphone. Check microphone permission and secure connection.";
            recordButton.textContent = "🎙 Record";
        }
    });
}

/* Send message */

document.getElementById("messageForm").addEventListener("submit", event => {
    event.preventDefault();

    const input = document.getElementById("messageInput");
    const status = document.getElementById("chatStatus");
    const content = input.value.trim();

    if (!content || !currentFriend) return;

    if (!socket || !socket.connected) {
        status.textContent = "No server connection";
        return;
    }

    const friendId = currentFriend.id;

    status.textContent = "Sending...";

    socket.emit("send_message", {
        friendId,
        content
    }, result => {
        if (!result || !result.success) {
            status.textContent =
                result?.error || "Failed to send message";
            return;
        }

        if (currentFriend?.id === friendId) {
            appendMessage(result.message);
            status.textContent = "Sent";
        }

        input.value = "";
        loadConversations();
    });
});

/* Check saved login session */

async function checkSession() {
    try {
        const result = await api("/api/me");
        showMain(result.user);
    } catch (error) {
        showAuth();
        showForm("login");
    }
}

checkSession();
