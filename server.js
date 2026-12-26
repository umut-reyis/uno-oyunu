const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 4000;
const MAX_PLAYERS = 20;

// --- RENDER POSTGRESQL BAĞLANTISI ---
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

async function initDB() {
  if (!process.env.DATABASE_URL) {
    console.warn("Uyarı: DATABASE_URL tanımlı değil.");
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      key TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      is_founder BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  console.log("PostgreSQL accounts tablosu hazır.");
}

initDB().catch((err) => {
  console.error("Veritabanı başlatma hatası:", err.message);
});

// --- AKTİF SUNUCULAR (ODALAR) ---
const rooms = new Map();

function normalizeName(name) {
  return String(name || "").trim().toLowerCase();
}

function getRoomList(searchQuery = "") {
  const q = normalizeName(searchQuery);
  const list = [];
  for (const room of rooms.values()) {
    if (!q || normalizeName(room.name).includes(q)) {
      list.push({
        name: room.name,
        owner: room.owner,
        playerCount: room.players.length,
        botCount: room.bots.length,
        maxPlayers: MAX_PLAYERS,
        started: room.started
      });
    }
  }
  return list;
}

function getNextFreeSeat(room) {
  const taken = new Set([
    ...room.players.map((p) => p.seat),
    ...room.bots.map((b) => b.seat)
  ]);
  for (let seat = 0; seat < MAX_PLAYERS; seat++) {
    if (!taken.has(seat)) return seat;
  }
  return -1;
}

function broadcastRoomState(room) {
  io.to(room.key).emit("game_state", {
    ...room,
    allSeatsCount: room.players.length + room.bots.length
  });
}

function broadcastRoomList() {
  io.emit("server_list", getRoomList());
}

function advanceTurn(room, step = 1) {
  const total = room.players.length + room.bots.length;
  if (total === 0) return;
  room.turnIndex = (((room.turnIndex + step * room.direction) % total) + total) % total;
}

// --- FRONTEND DOSYASI ---
function resolveFrontendFile() {
  const candidates = ["index.html", "unoo.html"];
  for (const file of candidates) {
    const fullPath = path.join(__dirname, file);
    if (fs.existsSync(fullPath)) return fullPath;
  }
  return null;
}

app.use(express.static(__dirname));
app.use(express.json());

app.get("/", (req, res) => {
  const htmlFile = resolveFrontendFile();
  if (htmlFile) return res.sendFile(htmlFile);
  res.status(200).send("UNO 3D sunucusu çalışıyor. index.html veya unoo.html ekleyin.");
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, rooms: rooms.size });
});

app.get("/api/servers", (req, res) => {
  const q = req.query.q || "";
  res.json(getRoomList(q));
});

// --- SOCKET.IO OLAYLARI ---
io.on("connection", (socket) => {
  let currentRoomKey = null;
  let currentUser = null;

  socket.emit("server_list", getRoomList());

  // Hesap Oluştur (PostgreSQL)
  socket.on("register_account", async (payload = {}, cb) => {
    const username = String(payload.username || "").trim().slice(0, 24);
    const password = String(payload.password || "").trim();
    const key = normalizeName(username);

    if (!username || username.length < 2) {
      const res = { ok: false, error: "Kullanıcı adı en az 2 karakter olmalı." };
      if (typeof cb === "function") cb(res);
      return socket.emit("auth_result", res);
    }
    if (!password || password.length < 3) {
      const res = { ok: false, error: "Şifre en az 3 karakter olmalı." };
      if (typeof cb === "function") cb(res);
      return socket.emit("auth_result", res);
    }
    if (!process.env.DATABASE_URL) {
      const res = { ok: false, error: "DATABASE_URL ayarlanmamış." };
      if (typeof cb === "function") cb(res);
      return socket.emit("auth_result", res);
    }

    try {
      const existing = await pool.query("SELECT key FROM accounts WHERE key = $1", [key]);
      if (existing.rows.length > 0) {
        const res = { ok: false, error: "Bu kullanıcı adı zaten alınmış." };
        if (typeof cb === "function") cb(res);
        return socket.emit("auth_result", res);
      }

      const isFounder = key === "umut";
      await pool.query(
        "INSERT INTO accounts (key, username, password, is_founder) VALUES ($1, $2, $3, $4)",
        [key, username, password, isFounder]
      );

      currentUser = { username, isFounder };
      const res = { ok: true, user: currentUser };
      if (typeof cb === "function") cb(res);
      socket.emit("auth_result", res);
    } catch (err) {
      console.error("Kayıt hatası:", err.message);
      const res = { ok: false, error: "Sunucu veritabanı hatası." };
      if (typeof cb === "function") cb(res);
      socket.emit("auth_result", res);
    }
  });

  // Giriş Yap (PostgreSQL)
  socket.on("login_account", async (payload = {}, cb) => {
    const username = String(payload.username || "").trim();
    const password = String(payload.password || "").trim();
    const key = normalizeName(username);

    if (!process.env.DATABASE_URL) {
      const res = { ok: false, error: "DATABASE_URL ayarlanmamış." };
      if (typeof cb === "function") cb(res);
      return socket.emit("auth_result", res);
    }

    try {
      const result = await pool.query(
        "SELECT username, password, is_founder FROM accounts WHERE key = $1",
        [key]
      );
      const acc = result.rows[0];

      if (!acc || acc.password !== password) {
        const res = { ok: false, error: "Kullanıcı adı veya şifre hatalı." };
        if (typeof cb === "function") cb(res);
        return socket.emit("auth_result", res);
      }

      currentUser = { username: acc.username, isFounder: Boolean(acc.is_founder) };
      const res = { ok: true, user: currentUser };
      if (typeof cb === "function") cb(res);
      socket.emit("auth_result", res);
    } catch (err) {
      console.error("Giriş hatası:", err.message);
      const res = { ok: false, error: "Sunucu veritabanı hatası." };
      if (typeof cb === "function") cb(res);
      socket.emit("auth_result", res);
    }
  });

  // Sunucu Listele / Ara
  socket.on("list_servers", (searchQuery = "", cb) => {
    const list = getRoomList(searchQuery);
    if (typeof cb === "function") cb(list);
    socket.emit("server_list", list);
  });

  // Sunucu Oluştur
  socket.on("create_server", (payload = {}, cb) => {
    const serverName = String(payload.serverName || "").trim().slice(0, 32);
    const key = normalizeName(serverName);

    if (!serverName || serverName.length < 2) {
      const res = { ok: false, error: "Sunucu adı en az 2 karakter olmalı." };
      if (typeof cb === "function") cb(res);
      return socket.emit("server_error", res.error);
    }

    if (rooms.has(key)) {
      const res = { ok: false, error: "Bu sunucu adı zaten alınmış! Başka bir ad dene." };
      if (typeof cb === "function") cb(res);
      return socket.emit("server_error", res.error);
    }

    const username = String(
      (currentUser && currentUser.username) || payload.username || `Oyuncu_${socket.id.slice(0, 4)}`
    ).trim().slice(0, 24);
    const isFounder = normalizeName(username) === "umut";

    const room = {
      key,
      name: serverName,
      owner: username,
      players: [],
      bots: [],
      customRules: {
        stackDraw: true,
        jumpIn: false,
        sevenSwap: false
      },
      turnIndex: 0,
      direction: 1,
      topCard: null,
      activeColor: "red",
      started: false
    };

    rooms.set(key, room);
    joinRoomInternal(room, username, isFounder, payload);

    const res = { ok: true, serverName: room.name };
    if (typeof cb === "function") cb(res);
    socket.emit("server_created", res);
    broadcastRoomList();
  });

  // Sunucuya Gir
  socket.on("join_server", (payload = {}, cb) => {
    const serverName = String(payload.serverName || "").trim();
    const key = normalizeName(serverName);
    const room = rooms.get(key);

    if (!room) {
      const res = { ok: false, error: "Sunucu bulunamadı." };
      if (typeof cb === "function") cb(res);
      return socket.emit("server_error", res.error);
    }

    if (room.players.length + room.bots.length >= MAX_PLAYERS) {
      const res = { ok: false, error: "Masa dolu (en fazla 20 oyuncu/bot)." };
      if (typeof cb === "function") cb(res);
      return socket.emit("server_error", res.error);
    }

    const username = String(
      (currentUser && currentUser.username) || payload.username || `Oyuncu_${socket.id.slice(0, 4)}`
    ).trim().slice(0, 24);
    const isFounder = normalizeName(username) === "umut";

    joinRoomInternal(room, username, isFounder, payload);

    const res = { ok: true, serverName: room.name };
    if (typeof cb === "function") cb(res);
    broadcastRoomList();
  });

  function joinRoomInternal(room, username, isFounder, payload = {}) {
    if (currentRoomKey && rooms.has(currentRoomKey) && currentRoomKey !== room.key) {
      leaveCurrentRoom();
    }

    currentRoomKey = room.key;
    socket.join(room.key);

    const existing = room.players.find((p) => p.id === socket.id);
    if (existing) {
      existing.username = username;
      existing.isFounder = isFounder;
      socket.emit("joined", { ...existing, serverName: room.name });
      broadcastRoomState(room);
      return;
    }

    const seat = getNextFreeSeat(room);
    const player = {
      id: socket.id,
      username,
      isFounder,
      seat,
      cardCount: Number(payload.cardCount) || 7,
      micEnabled: Boolean(payload.micEnabled),
      ready: true
    };

    room.players.push(player);
    socket.emit("joined", { ...player, serverName: room.name });
    broadcastRoomState(room);
  }

  function leaveCurrentRoom() {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (room) {
      room.players = room.players.filter((p) => p.id !== socket.id);
      if (room.players.length === 0) {
        rooms.delete(currentRoomKey);
      } else {
        room.turnIndex = room.turnIndex % Math.max(1, room.players.length + room.bots.length);
        broadcastRoomState(room);
      }
    }
    socket.leave(currentRoomKey);
    currentRoomKey = null;
    broadcastRoomList();
  }

  // Oyun Olayları
  socket.on("play_card", (payload = {}) => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    if (payload.card) {
      room.topCard = payload.card;
      if (payload.card.color && payload.card.color !== "wild") {
        room.activeColor = payload.card.color;
      }
    }
    if (payload.chosenColor) room.activeColor = payload.chosenColor;
    if (payload.reverse) room.direction *= -1;
    advanceTurn(room, payload.skip ? 2 : 1);

    io.to(room.key).emit("card_played", {
      by: socket.id,
      card: payload.card || null,
      activeColor: room.activeColor,
      direction: room.direction,
      turnIndex: room.turnIndex
    });
    broadcastRoomState(room);
  });

  socket.on("draw_card", (payload = {}) => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const count = Math.max(1, Math.min(10, Number(payload.count) || 1));
    advanceTurn(room, 1);
    io.to(room.key).emit("card_drawn", {
      by: socket.id,
      count,
      turnIndex: room.turnIndex
    });
    broadcastRoomState(room);
  });

  socket.on("update_rules", (rules = {}) => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    room.customRules = { ...room.customRules, ...rules };
    broadcastRoomState(room);
  });

  socket.on("spawn_bot", (botData = {}) => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    if (room.players.length + room.bots.length >= MAX_PLAYERS) return;

    const seat = getNextFreeSeat(room);
    const botIndex = room.bots.length + 1;
    room.bots.push({
      id: `bot_${Date.now()}_${botIndex}`,
      username: String(botData.name || `Bot_${botIndex}`).slice(0, 20),
      isBot: true,
      seat,
      cardCount: 7
    });
    broadcastRoomState(room);
    broadcastRoomList();
  });

  socket.on("founder_action", (actionData = {}) => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    io.to(room.key).emit("founder_action", {
      type: actionData.type || "effect",
      sound: actionData.sound || null,
      targetSeat: actionData.targetSeat ?? null,
      timestamp: Date.now()
    });
  });

  socket.on("chat_message", (msg = "") => {
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    const cleanText = String(msg).trim().slice(0, 240);
    if (!cleanText) return;
    io.to(room.key).emit("chat_message", {
      sender: sender ? sender.username : "Misafir",
      isFounder: Boolean(sender && sender.isFounder),
      text: cleanText,
      time: new Date().toISOString()
    });
  });

  socket.on("leave_server", () => {
    leaveCurrentRoom();
  });

  socket.on("disconnect", () => {
    leaveCurrentRoom();
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D UNO sunucusu ${PORT} portunda çalışıyor.`);
});