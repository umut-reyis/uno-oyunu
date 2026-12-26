const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 25 * 1024 * 1024, // Özel ses dosyası ve ses parçacıkları için geniş sınır
  cors: { origin: "*" }
});

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error("HATA: DATABASE_URL ayarlanmamış! Render PostgreSQL Internal Database URL ekleyin.");
}

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id SERIAL PRIMARY KEY,
      username VARCHAR(32) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  console.log("PostgreSQL accounts tablosu hazır.");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, key] = stored.split(":");
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

app.use(express.static(__dirname));

app.get("/", (req, res) => {
  const unooPath = path.join(__dirname, "unoo.html");
  res.sendFile(unooPath, (err) => {
    if (err) {
      res.sendFile(path.join(__dirname, "index.html"));
    }
  });
});

// Sunucular: roomKey -> roomState
const rooms = new Map();
const MAX_PLAYERS_PER_ROOM = 20;

const COLORS = ["red", "blue", "green", "yellow"];
const VALUES = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "+2", "REV", "SKIP"];

function createCard() {
  if (Math.random() < 0.14) {
    return { color: "wild", value: Math.random() < 0.5 ? "WILD" : "+4" };
  }
  return {
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    value: VALUES[Math.floor(Math.random() * VALUES.length)]
  };
}

function createRoom(serverName, ownerUsername, maxSeats = MAX_PLAYERS_PER_ROOM) {
  const safeCap = Math.max(2, Math.min(MAX_PLAYERS_PER_ROOM, Number(maxSeats) || MAX_PLAYERS_PER_ROOM));
  return {
    key: serverName.toLowerCase(),
    name: serverName,
    owner: ownerUsername,
    maxPlayers: safeCap,
    players: [],
    bots: [],
    turnIndex: 0,
    direction: 1,
    activeColor: "red",
    topCard: { color: "red", value: "5" },
    rules: {
      stackDraw: true
    }
  };
}

function getServerList(query = "") {
  const q = String(query || "").trim().toLowerCase();
  const list = [];
  for (const room of rooms.values()) {
    if (q && !room.name.toLowerCase().includes(q)) continue;
    list.push({
      name: room.name,
      owner: room.owner,
      playerCount: room.players.length,
      botCount: room.bots.length,
      maxPlayers: room.maxPlayers
    });
  }
  return list;
}

function getAllParticipants(room) {
  return [
    ...room.players.map((p, idx) => ({
      id: p.id,
      username: p.username,
      name: p.username,
      isFounder: p.isFounder,
      isBot: false,
      seat: idx,
      seatIndex: idx,
      cardCount: p.handCount,
      handCount: p.handCount,
      micEnabled: Boolean(p.micEnabled),
      micOn: Boolean(p.micEnabled)
    })),
    ...room.bots.map((b, idx) => {
      const seatIdx = room.players.length + idx;
      return {
        id: b.id,
        username: b.name,
        name: b.name,
        isFounder: false,
        isBot: true,
        seat: seatIdx,
        seatIndex: seatIdx,
        cardCount: b.handCount,
        handCount: b.handCount,
        micEnabled: false,
        micOn: false
      };
    })
  ];
}

function advanceTurn(room, steps = 1) {
  const total = room.players.length + room.bots.length;
  if (total <= 0) {
    room.turnIndex = 0;
    return;
  }
  const delta = room.direction * steps;
  room.turnIndex = (((room.turnIndex + delta) % total) + total) % total;
}

function broadcastRoomState(room) {
  const combined = getAllParticipants(room);
  if (combined.length > 0 && room.turnIndex >= combined.length) {
    room.turnIndex = room.turnIndex % combined.length;
  }

  const payload = {
    serverName: room.name,
    maxSeats: room.maxPlayers,
    players: room.players.map((p, idx) => ({
      id: p.id,
      username: p.username,
      name: p.username,
      isFounder: p.isFounder,
      isBot: false,
      seat: idx,
      seatIndex: idx,
      cardCount: p.handCount,
      handCount: p.handCount,
      micEnabled: Boolean(p.micEnabled),
      micOn: Boolean(p.micEnabled)
    })),
    bots: room.bots.map((b, idx) => ({
      id: b.id,
      username: b.name,
      name: b.name,
      isFounder: false,
      isBot: true,
      seat: room.players.length + idx,
      seatIndex: room.players.length + idx,
      cardCount: b.handCount,
      handCount: b.handCount
    })),
    turnIndex: room.turnIndex,
    direction: room.direction,
    activeColor: room.activeColor,
    topCard: room.topCard,
    rules: room.rules
  };

  io.to(room.key).emit("game_state", payload);
  io.to(room.key).emit("room:state", {
    maxSeats: room.maxPlayers,
    players: combined,
    turnIndex: room.turnIndex,
    direction: room.direction,
    topCard: room.topCard
  });
}

function runBotTurnIfNeeded(room) {
  const combined = getAllParticipants(room);
  if (combined.length === 0) return;
  const current = combined[room.turnIndex % combined.length];
  if (!current || !current.isBot) return;

  const botObj = room.bots.find((b) => b.id === current.id);
  if (!botObj) return;

  setTimeout(() => {
    const activeRoom = rooms.get(room.key);
    if (!activeRoom) return;
    const listNow = getAllParticipants(activeRoom);
    if (listNow.length === 0) return;
    const nowTurn = listNow[activeRoom.turnIndex % listNow.length];
    if (!nowTurn || nowTurn.id !== botObj.id) return;

    const played = createCard();
    activeRoom.topCard = played;
    if (played.color && played.color !== "wild") {
      activeRoom.activeColor = played.color;
    } else {
      activeRoom.activeColor = COLORS[Math.floor(Math.random() * COLORS.length)];
    }
    if (played.value === "REV") {
      activeRoom.direction *= -1;
    }
    botObj.handCount = Math.max(1, (botObj.handCount || 7) - 1);

    const skipSteps = played.value === "SKIP" || played.value === "+2" ? 2 : 1;
    advanceTurn(activeRoom, skipSteps);
    broadcastRoomState(activeRoom);
    runBotTurnIfNeeded(activeRoom);
  }, 850);
}

io.on("connection", (socket) => {
  let currentRoomKey = null;
  let currentUsername = null;

  // 1) Hesap Kayıt (Render PostgreSQL)
  socket.on("register_account", async ({ username, password }, cb) => {
    try {
      if (!pool) {
        return cb && cb({ ok: false, error: "DATABASE_URL ayarlanmamış." });
      }
      const cleanUser = String(username || "").trim();
      const cleanPass = String(password || "");
      if (cleanUser.length < 2 || cleanPass.length < 3) {
        return cb && cb({ ok: false, error: "Kullanıcı adı en az 2, şifre en az 3 karakter olmalı." });
      }

      const existing = await pool.query(
        "SELECT id FROM accounts WHERE LOWER(username) = LOWER($1)",
        [cleanUser]
      );
      if (existing.rows.length > 0) {
        return cb && cb({ ok: false, error: "Bu kullanıcı adı zaten alınmış." });
      }

      const passwordHash = hashPassword(cleanPass);
      await pool.query(
        "INSERT INTO accounts (username, password_hash) VALUES ($1, $2)",
        [cleanUser, passwordHash]
      );

      currentUsername = cleanUser;
      const isFounder = cleanUser.toLowerCase() === "umut";
      return cb && cb({ ok: true, user: { username: cleanUser, isFounder } });
    } catch (err) {
      console.error("register_account hatası:", err);
      return cb && cb({ ok: false, error: "Veritabanı kayıt hatası." });
    }
  });

  // 2) Hesap Giriş (Render PostgreSQL)
  socket.on("login_account", async ({ username, password }, cb) => {
    try {
      if (!pool) {
        return cb && cb({ ok: false, error: "DATABASE_URL ayarlanmamış." });
      }
      const cleanUser = String(username || "").trim();
      const cleanPass = String(password || "");
      if (!cleanUser || !cleanPass) {
        return cb && cb({ ok: false, error: "Kullanıcı adı ve şifre gerekli." });
      }

      const result = await pool.query(
        "SELECT username, password_hash FROM accounts WHERE LOWER(username) = LOWER($1)",
        [cleanUser]
      );
      if (result.rows.length === 0) {
        return cb && cb({ ok: false, error: "Hesap bulunamadı." });
      }

      const account = result.rows[0];
      if (!verifyPassword(cleanPass, account.password_hash)) {
        return cb && cb({ ok: false, error: "Şifre hatalı." });
      }

      currentUsername = account.username;
      const isFounder = account.username.toLowerCase() === "umut";
      return cb && cb({ ok: true, user: { username: account.username, isFounder } });
    } catch (err) {
      console.error("login_account hatası:", err);
      return cb && cb({ ok: false, error: "Veritabanı giriş hatası." });
    }
  });

  // 3) Sunucu Listele / Ara
  socket.on("list_servers", (query = "") => {
    socket.emit("server_list", getServerList(query));
  });

  // 4) Sunucu Oluştur
  socket.on("create_server", ({ serverName, username, maxSeats }, cb) => {
    const cleanName = String(serverName || "").trim();
    const actor = String(username || currentUsername || "").trim();

    if (!actor) {
      return cb && cb({ ok: false, error: "Önce hesabınıza giriş yapın." });
    }
    if (!cleanName || cleanName.length < 2) {
      return cb && cb({ ok: false, error: "Sunucu adı en az 2 karakter olmalı." });
    }

    const key = cleanName.toLowerCase();
    if (rooms.has(key)) {
      socket.emit("server_error", "Bu sunucu adı zaten alınmış!");
      return cb && cb({ ok: false, error: "Bu sunucu adı zaten alınmış!" });
    }

    if (currentRoomKey && rooms.has(currentRoomKey)) {
      socket.leave(currentRoomKey);
    }

    const room = createRoom(cleanName, actor, maxSeats);
    const isFounder = actor.toLowerCase() === "umut";
    const player = {
      id: socket.id,
      username: actor,
      isFounder,
      handCount: 7,
      micEnabled: false
    };

    room.players.push(player);
    rooms.set(key, room);
    currentRoomKey = key;
    currentUsername = actor;
    socket.join(key);

    socket.emit("joined", player);
    broadcastRoomState(room);
    io.emit("server_list", getServerList(""));

    return cb && cb({ ok: true, serverName: cleanName });
  });

  // 5) Sunucuya Gir
  socket.on("join_server", ({ serverName, username }, cb) => {
    const cleanName = String(serverName || "").trim();
    const actor = String(username || currentUsername || "").trim();
    const key = cleanName.toLowerCase();

    if (!actor) {
      return cb && cb({ ok: false, error: "Önce hesabınıza giriş yapın." });
    }

    const room = rooms.get(key);
    if (!room) {
      socket.emit("server_error", "Sunucu bulunamadı.");
      return cb && cb({ ok: false, error: "Sunucu bulunamadı." });
    }

    const totalOccupied = room.players.length + room.bots.length;
    if (totalOccupied >= room.maxPlayers) {
      socket.emit("server_error", `Sunucu dolu (maksimum ${room.maxPlayers} kişi).`);
      return cb && cb({ ok: false, error: `Sunucu dolu (maksimum ${room.maxPlayers} kişi).` });
    }

    const nameTaken =
      room.players.some((p) => p.username.toLowerCase() === actor.toLowerCase()) ||
      room.bots.some((b) => b.name.toLowerCase() === actor.toLowerCase());

    if (nameTaken) {
      socket.emit("server_error", "Bu kullanıcı adı bu sunucuda zaten masada.");
      return cb && cb({ ok: false, error: "Bu kullanıcı adı bu sunucuda zaten masada." });
    }

    if (currentRoomKey && rooms.has(currentRoomKey)) {
      socket.leave(currentRoomKey);
    }

    const isFounder = actor.toLowerCase() === "umut";
    const player = {
      id: socket.id,
      username: actor,
      isFounder,
      handCount: 7,
      micEnabled: false
    };

    room.players.push(player);
    currentRoomKey = key;
    currentUsername = actor;
    socket.join(key);

    socket.emit("joined", player);
    broadcastRoomState(room);
    io.emit("server_list", getServerList(""));

    return cb && cb({ ok: true, serverName: room.name });
  });

  // 6) Lobiden Ayrıl
  socket.on("leave_server", () => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    socket.leave(currentRoomKey);

    if (room) {
      room.players = room.players.filter((p) => p.id !== socket.id);
      if (room.players.length === 0) {
        rooms.delete(currentRoomKey);
      } else {
        broadcastRoomState(room);
        runBotTurnIfNeeded(room);
      }
    }
    currentRoomKey = null;
    io.emit("server_list", getServerList(""));
  });

  // 7) Kart Oynama & Sıra İlerletme
  function handlePlay(payload = {}) {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;

    const sender = room.players.find((p) => p.id === socket.id);
    if (sender && typeof payload.handCount === "number") {
      sender.handCount = Math.max(0, payload.handCount);
    }

    if (payload.card) {
      room.topCard = payload.card;
      if (payload.card.color && payload.card.color !== "wild") {
        room.activeColor = payload.card.color;
      }
    }
    if (payload.chosenColor && COLORS.includes(payload.chosenColor)) {
      room.activeColor = payload.chosenColor;
    }
    if (payload.reverse) {
      room.direction *= -1;
    }

    const steps = payload.skip ? 2 : 1;
    advanceTurn(room, steps);
    broadcastRoomState(room);
    runBotTurnIfNeeded(room);
  }

  socket.on("play_card", handlePlay);
  socket.on("uno:play", handlePlay);

  // 8) Kart Çekme & Sıra İlerletme
  function handleDraw(payload = {}) {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;

    const sender = room.players.find((p) => p.id === socket.id);
    if (sender) {
      if (typeof payload.handCount === "number") {
        sender.handCount = payload.handCount;
      } else {
        sender.handCount += Number(payload.count) || 1;
      }
    }

    advanceTurn(room, 1);
    broadcastRoomState(room);
    runBotTurnIfNeeded(room);
  }

  socket.on("draw_card", handleDraw);
  socket.on("uno:draw", handleDraw);

  // 9) Sohbet
  socket.on("chat_message", (text) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const senderObj = room.players.find((p) => p.id === socket.id);
    const cleanText = String(text || "").trim().slice(0, 200);
    if (!cleanText) return;

    const msgPayload = {
      sender: senderObj ? senderObj.username : currentUsername || "Oyuncu",
      isFounder: Boolean(senderObj && senderObj.isFounder),
      text: cleanText
    };
    io.to(room.key).emit("chat_message", msgPayload);
    io.to(room.key).emit("chat:message", msgPayload);
  });

  socket.on("chat:message", ({ sender, text }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const cleanText = String(text || "").trim().slice(0, 200);
    if (!cleanText) return;

    const senderObj = room.players.find((p) => p.id === socket.id);
    const name = (senderObj && senderObj.username) || sender || currentUsername || "Oyuncu";
    const msgPayload = {
      sender: name,
      isFounder: name.toLowerCase() === "umut",
      text: cleanText
    };
    io.to(room.key).emit("chat_message", msgPayload);
    io.to(room.key).emit("chat:message", msgPayload);
  });

  // 10) Kurucu (umut) Aksiyonları, Ses & Mikrofon Yayını
  function requireFounder(room) {
    const sender = room.players.find((p) => p.id === socket.id);
    return Boolean(sender && sender.isFounder);
  }

  socket.on("spawn_bot", (payload = {}) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const totalOccupied = room.players.length + room.bots.length;
    if (totalOccupied >= room.maxPlayers) return;

    const requestedName = String(payload.name || "").trim();
    const botName = requestedName || `Bot_${room.bots.length + 1}`;
    room.bots.push({
      id: `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: botName,
      handCount: 7
    });

    broadcastRoomState(room);
    io.emit("server_list", getServerList(""));
  });

  socket.on("update_rules", (rules = {}) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    room.rules = { ...room.rules, ...rules };
    broadcastRoomState(room);
  });

  socket.on("founder_action", (fx = {}) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    io.to(room.key).emit("founder_action", fx);
  });

  socket.on("founder:drink", ({ username }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    io.to(room.key).emit("founder:drink", { username: username || "umut" });
  });

  socket.on("founder:burp", ({ username }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    io.to(room.key).emit("founder:burp", { username: username || "umut" });
  });

  socket.on("founder:mic", ({ username, micOn }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (sender) sender.micEnabled = Boolean(micOn);
    socket.to(room.key).emit("founder:mic", {
      username: username || (sender && sender.username) || "umut",
      micOn: Boolean(micOn)
    });
    broadcastRoomState(room);
  });

  socket.on("founder:mic_chunk", ({ username, chunk }) => {
    if (!currentRoomKey || !chunk) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    socket.to(room.key).emit("founder:mic_chunk", {
      username: username || "umut",
      chunk
    });
  });

  socket.on("founder:audio_play", ({ username, dataUrl }) => {
    if (!currentRoomKey || !dataUrl) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    socket.to(room.key).emit("founder:audio_play", {
      username: username || "umut",
      dataUrl
    });
  });

  socket.on("founder:audio_stop", ({ username }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    socket.to(room.key).emit("founder:audio_stop", {
      username: username || "umut"
    });
  });

  socket.on("founder:bot_chat", ({ botName, text }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;
    const cleanBot = String(botName || "").trim();
    const cleanText = String(text || "").trim().slice(0, 200);
    if (!cleanBot || !cleanText) return;
    const payload = { sender: cleanBot, isFounder: false, text: cleanText };
    io.to(room.key).emit("chat_message", payload);
    io.to(room.key).emit("chat:message", payload);
  });

  // 11) Bağlantı Kopması
  socket.on("disconnect", () => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    room.players = room.players.filter((p) => p.id !== socket.id);
    if (room.players.length === 0) {
      rooms.delete(currentRoomKey);
    } else {
      broadcastRoomState(room);
      runBotTurnIfNeeded(room);
    }
    io.emit("server_list", getServerList(""));
  });
});

initDb()
  .catch((err) => {
    console.error("Veritabanı başlatma hatası:", err.message);
  })
  .finally(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`3D UNO sunucusu ${PORT} portunda çalışıyor.`);
    });
  });