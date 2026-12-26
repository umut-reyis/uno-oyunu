const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 25 * 1024 * 1024,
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
      banned_until BIGINT DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  await pool.query(`
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS password_hash TEXT;
  `);
  await pool.query(`
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS banned_until BIGINT DEFAULT 0;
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
    serverBans: new Map(), // usernameLower -> { username, until }
    turnIndex: 0,
    direction: 1,
    activeColor: "red",
    topCard: { color: "red", value: "5" },
    rules: {
      stackDraw: true
    }
  };
}

function cleanupExpiredServerBans(room) {
  if (!room || !room.serverBans) return;
  const now = Date.now();
  for (const [k, info] of room.serverBans.entries()) {
    if (!info || info.until <= now) {
      room.serverBans.delete(k);
    }
  }
}

async function getBanListForRoom(room) {
  cleanupExpiredServerBans(room);
  const now = Date.now();
  const entries = [];

  for (const info of room.serverBans.values()) {
    const remMin = Math.max(1, Math.ceil((info.until - now) / 60000));
    entries.push({
      username: info.username,
      type: "server",
      until: info.until,
      remainingMinutes: remMin
    });
  }

  if (pool) {
    try {
      const res = await pool.query(
        "SELECT username, banned_until FROM accounts WHERE banned_until > $1 ORDER BY username ASC",
        [now]
      );
      for (const row of res.rows) {
        const until = Number(row.banned_until) || 0;
        const remMin = Math.max(1, Math.ceil((until - now) / 60000));
        entries.push({
          username: row.username,
          type: "account",
          until,
          remainingMinutes: remMin
        });
      }
    } catch (err) {
      console.error("Ban listesi okuma hatası:", err);
    }
  }

  return entries;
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
      micOn: Boolean(p.micEnabled),
      canVoiceChat: Boolean(p.canVoiceChat),
      pitchShift: Number(p.pitchShift || 0)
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
        micOn: false,
        canVoiceChat: false,
        pitchShift: 0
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

async function broadcastRoomState(room) {
  const combined = getAllParticipants(room);
  if (combined.length > 0 && room.turnIndex >= combined.length) {
    room.turnIndex = room.turnIndex % combined.length;
  }

  const banList = await getBanListForRoom(room);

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
      micOn: Boolean(p.micEnabled),
      canVoiceChat: Boolean(p.canVoiceChat),
      pitchShift: Number(p.pitchShift || 0)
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
    banList,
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
    banList,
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
        "INSERT INTO accounts (username, password_hash, banned_until) VALUES ($1, $2, 0)",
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
        "SELECT username, password_hash, banned_until FROM accounts WHERE LOWER(username) = LOWER($1)",
        [cleanUser]
      );
      if (result.rows.length === 0) {
        return cb && cb({ ok: false, error: "Hesap bulunamadı." });
      }

      const account = result.rows[0];
      if (!verifyPassword(cleanPass, account.password_hash)) {
        return cb && cb({ ok: false, error: "Şifre hatalı." });
      }

      const now = Date.now();
      const bannedUntil = Number(account.banned_until) || 0;
      if (bannedUntil > now) {
        const remMin = Math.max(1, Math.ceil((bannedUntil - now) / 60000));
        return cb && cb({ ok: false, error: `Bu hesap süreli banlı (${remMin} dk kaldı).` });
      }

      currentUsername = account.username;
      const isFounder = account.username.toLowerCase() === "umut";
      return cb && cb({ ok: true, user: { username: account.username, isFounder } });
    } catch (err) {
      console.error("login_account hatası:", err);
      return cb && cb({ ok: false, error: "Veritabanı giriş hatası." });
    }
  });

  // Otomatik Giriş Kontrolü (Oturum / Çık-Gir)
  socket.on("auto_login", async ({ username }, cb) => {
    try {
      if (!pool) return cb && cb({ ok: false });
      const cleanUser = String(username || "").trim();
      if (!cleanUser) return cb && cb({ ok: false });

      const result = await pool.query(
        "SELECT username, banned_until FROM accounts WHERE LOWER(username) = LOWER($1)",
        [cleanUser]
      );
      if (result.rows.length === 0) {
        return cb && cb({ ok: false });
      }
      const account = result.rows[0];
      const now = Date.now();
      const bannedUntil = Number(account.banned_until) || 0;
      if (bannedUntil > now) {
        const remMin = Math.max(1, Math.ceil((bannedUntil - now) / 60000));
        return cb && cb({ ok: false, error: `Bu hesap süreli banlı (${remMin} dk kaldı).` });
      }

      currentUsername = account.username;
      const isFounder = account.username.toLowerCase() === "umut";
      return cb && cb({ ok: true, user: { username: account.username, isFounder } });
    } catch (err) {
      console.error("auto_login hatası:", err);
      return cb && cb({ ok: false });
    }
  });

  // Hesabı Sil
  socket.on("delete_account", async ({ username }, cb) => {
    try {
      if (!pool) return cb && cb({ ok: false, error: "Veritabanı bağlı değil." });
      const targetUser = String(username || currentUsername || "").trim();
      if (!targetUser) return cb && cb({ ok: false, error: "Hesap bulunamadı." });

      await pool.query("DELETE FROM accounts WHERE LOWER(username) = LOWER($1)", [targetUser]);
      if (currentRoomKey && rooms.has(currentRoomKey)) {
        const room = rooms.get(currentRoomKey);
        room.players = room.players.filter((p) => p.username.toLowerCase() !== targetUser.toLowerCase());
        broadcastRoomState(room);
      }
      currentUsername = null;
      return cb && cb({ ok: true });
    } catch (err) {
      console.error("delete_account hatası:", err);
      return cb && cb({ ok: false, error: "Hesap silinemedi." });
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
      micEnabled: false,
      canVoiceChat: isFounder,
      pitchShift: 0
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

    cleanupExpiredServerBans(room);
    const serverBan = room.serverBans.get(actor.toLowerCase());
    if (serverBan && serverBan.until > Date.now()) {
      const remMin = Math.max(1, Math.ceil((serverBan.until - Date.now()) / 60000));
      const msg = `Bu sunucudan süreli banlısınız (${remMin} dk kaldı).`;
      socket.emit("server_error", msg);
      return cb && cb({ ok: false, error: msg });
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
      micEnabled: false,
      canVoiceChat: isFounder,
      pitchShift: 0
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

  // 10) Kurucu (umut) Aksiyonları, Sesli Sohbet, Banlar & PCM Ses Yayını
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

  // Kurucu veya yetkili oyuncunun mikrofon durumunu ve ses tonunu yay
  socket.on("founder:mic", ({ username, micOn, pitchShift }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender) return;
    if (!sender.isFounder && !sender.canVoiceChat) return;

    sender.micEnabled = Boolean(micOn);
    if (typeof pitchShift === "number") {
      sender.pitchShift = Math.max(-24, Math.min(24, pitchShift));
    }
    const targetName = username || sender.username;
    socket.to(room.key).emit("founder:mic", {
      username: targetName,
      micOn: sender.micEnabled,
      pitchShift: sender.pitchShift
    });
    broadcastRoomState(room);
  });

  // Kesintisiz canlı PCM ses parçacığı aktarımı (pitch ve sampleRate bilgisi ile)
  socket.on("founder:mic_chunk", ({ username, pcm, chunk, sampleRate, pitchShift }) => {
    if (!currentRoomKey) return;
    if (!Array.isArray(pcm) && !chunk) return;
    const room = rooms.get(currentRoomKey);
    if (!room) return;
    const sender = room.players.find((p) => p.id === socket.id);
    if (!sender) return;
    if (!sender.isFounder && !sender.canVoiceChat) return;

    const shift = typeof pitchShift === "number"
      ? Math.max(-24, Math.min(24, pitchShift))
      : Number(sender.pitchShift || 0);

    socket.to(room.key).emit("founder:mic_chunk", {
      username: username || sender.username,
      pcm: Array.isArray(pcm) ? pcm : undefined,
      chunk: chunk || undefined,
      sampleRate: Number(sampleRate) || 16000,
      pitchShift: shift
    });
  });

  // Seçili kişiye sesli sohbet izni verme / alma
  socket.on("founder:set_voice_perm", ({ targetUsername, allow }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const target = room.players.find(
      (p) => p.username.toLowerCase() === String(targetUsername || "").toLowerCase()
    );
    if (!target) return;

    target.canVoiceChat = Boolean(allow);
    if (!target.canVoiceChat && !target.isFounder) {
      target.micEnabled = false;
    }

    io.to(target.id).emit("voice_permission_updated", {
      username: target.username,
      canVoiceChat: target.canVoiceChat
    });
    broadcastRoomState(room);
  });

  // Sunucudan At
  socket.on("founder:kick_player", ({ targetUsername }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const cleanTarget = String(targetUsername || "").trim();
    if (!cleanTarget || cleanTarget.toLowerCase() === "umut") return;

    const kickedList = room.players.filter(
      (p) => p.username.toLowerCase() === cleanTarget.toLowerCase()
    );
    room.players = room.players.filter(
      (p) => p.username.toLowerCase() !== cleanTarget.toLowerCase()
    );

    kickedList.forEach((kp) => {
      const targetSocket = io.sockets.sockets.get(kp.id);
      if (targetSocket) {
        targetSocket.leave(room.key);
        targetSocket.emit("kicked_from_server", {
          reason: "Kurucu tarafından sunucudan atıldınız."
        });
      }
    });

    broadcastRoomState(room);
    io.emit("server_list", getServerList(""));
  });

  // Süreli Sunucu Banı
  socket.on("founder:ban_server", async ({ targetUsername, minutes }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const cleanTarget = String(targetUsername || "").trim();
    const mins = Math.max(1, Number(minutes) || 10);
    if (!cleanTarget || cleanTarget.toLowerCase() === "umut") return;

    const until = Date.now() + mins * 60 * 1000;
    room.serverBans.set(cleanTarget.toLowerCase(), {
      username: cleanTarget,
      until
    });

    const bannedPlayers = room.players.filter(
      (p) => p.username.toLowerCase() === cleanTarget.toLowerCase()
    );
    room.players = room.players.filter(
      (p) => p.username.toLowerCase() !== cleanTarget.toLowerCase()
    );

    bannedPlayers.forEach((bp) => {
      const targetSocket = io.sockets.sockets.get(bp.id);
      if (targetSocket) {
        targetSocket.leave(room.key);
        targetSocket.emit("kicked_from_server", {
          reason: `Sunucudan ${mins} dakika süreli banlandınız.`
        });
      }
    });

    await broadcastRoomState(room);
    io.emit("server_list", getServerList(""));
  });

  // Süreli Hesap Banı (PostgreSQL)
  socket.on("founder:ban_account", async ({ targetUsername, minutes }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const cleanTarget = String(targetUsername || "").trim();
    const mins = Math.max(1, Number(minutes) || 10);
    if (!cleanTarget || cleanTarget.toLowerCase() === "umut") return;

    const until = Date.now() + mins * 60 * 1000;

    if (pool) {
      try {
        await pool.query(
          "UPDATE accounts SET banned_until = $1 WHERE LOWER(username) = LOWER($2)",
          [until, cleanTarget]
        );
      } catch (err) {
        console.error("founder:ban_account DB hatası:", err);
      }
    }

    const bannedPlayers = room.players.filter(
      (p) => p.username.toLowerCase() === cleanTarget.toLowerCase()
    );
    room.players = room.players.filter(
      (p) => p.username.toLowerCase() !== cleanTarget.toLowerCase()
    );

    bannedPlayers.forEach((bp) => {
      const targetSocket = io.sockets.sockets.get(bp.id);
      if (targetSocket) {
        targetSocket.leave(room.key);
        targetSocket.emit("kicked_from_server", {
          reason: `Hesabınız ${mins} dakika süreli banlandı.`
        });
      }
    });

    await broadcastRoomState(room);
    io.emit("server_list", getServerList(""));
  });

  // Ban Kaldır
  socket.on("founder:unban", async ({ targetUsername, banType }) => {
    if (!currentRoomKey) return;
    const room = rooms.get(currentRoomKey);
    if (!room || !requireFounder(room)) return;

    const cleanTarget = String(targetUsername || "").trim();
    if (!cleanTarget) return;

    if (!banType || banType === "server") {
      room.serverBans.delete(cleanTarget.toLowerCase());
    }

    if ((!banType || banType === "account") && pool) {
      try {
        await pool.query(
          "UPDATE accounts SET banned_until = 0 WHERE LOWER(username) = LOWER($1)",
          [cleanTarget]
        );
      } catch (err) {
        console.error("founder:unban DB hatası:", err);
      }
    }

    await broadcastRoomState(room);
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