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
    const botName = requestedName || `Bot_${room.bots.length + 1}`; room.bots.push({ id: `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, name: botName, handCount: 7 });  broadcastRoomState(room); io.emit("server_list", getServerList("")); });  socket.on("update_rules", (rules = {}) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return; room.rules = { ...room.rules, ...rules }; broadcastRoomState(room); });  socket.on("founder_action", (fx = {}) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return; io.to(room.key).emit("founder_action", fx); });  socket.on("founder:drink", ({ username }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return; io.to(room.key).emit("founder:drink", { username: username \vert{}\vert{} "umut" }); });  socket.on("founder:burp", ({ username }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return; io.to(room.key).emit("founder:burp", { username: username \vert{}\vert{} "umut" }); });  // Kurucu veya yetkili oyuncunun mikrofon durumunu ve ses tonunu yay socket.on("founder:mic", ({ username, micOn, pitchShift }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room) return; const sender = room.players.find((p) => p.id === socket.id); if (!sender) return; if (!sender.isFounder && !sender.canVoiceChat) return;  sender.micEnabled = Boolean(micOn); if (typeof pitchShift === "number") { sender.pitchShift = Math.max(-24, Math.min(24, pitchShift)); } const targetName = username \vert{}\vert{} sender.username; socket.to(room.key).emit("founder:mic", { username: targetName, micOn: sender.micEnabled, pitchShift: sender.pitchShift }); broadcastRoomState(room); });  // Kesintisiz canlı PCM ses parçacığı aktarımı (pitch ve sampleRate bilgisi ile) socket.on("founder:mic_chunk", ({ username, pcm, chunk, sampleRate, pitchShift }) => { if (!currentRoomKey) return; if (!Array.isArray(pcm) && !chunk) return; const room = rooms.get(currentRoomKey); if (!room) return; const sender = room.players.find((p) => p.id === socket.id); if (!sender) return; if (!sender.isFounder && !sender.canVoiceChat) return;  const shift = typeof pitchShift === "number" ? Math.max(-24, Math.min(24, pitchShift)) : Number(sender.pitchShift \vert{}\vert{} 0);  socket.to(room.key).emit("founder:mic_chunk", { username: username \vert{}\vert{} sender.username, pcm: Array.isArray(pcm) ? pcm : undefined, chunk: chunk \vert{}\vert{} undefined, sampleRate: Number(sampleRate) \vert{}\vert{} 16000, pitchShift: shift }); });  // Seçili kişiye sesli sohbet izni verme / alma socket.on("founder:set_voice_perm", ({ targetUsername, allow }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return;  const target = room.players.find( (p) => p.username.toLowerCase() === String(targetUsername \vert{}\vert{} "").toLowerCase() ); if (!target) return;  target.canVoiceChat = Boolean(allow); if (!target.canVoiceChat && !target.isFounder) { target.micEnabled = false; }  io.to(target.id).emit("voice_permission_updated", { username: target.username, canVoiceChat: target.canVoiceChat }); broadcastRoomState(room); });  // Sunucudan At socket.on("founder:kick_player", ({ targetUsername }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return;  const cleanTarget = String(targetUsername \vert{}\vert{} "").trim(); if (!cleanTarget \vert{}\vert{} cleanTarget.toLowerCase() === "umut") return;  const kickedList = room.players.filter( (p) => p.username.toLowerCase() === cleanTarget.toLowerCase() ); room.players = room.players.filter( (p) => p.username.toLowerCase() !== cleanTarget.toLowerCase() );  kickedList.forEach((kp) => { const targetSocket = io.sockets.sockets.get(kp.id); if (targetSocket) { targetSocket.leave(room.key); targetSocket.emit("kicked_from_server", { reason: "Kurucu tarafından sunucudan atıldınız." }); } });  broadcastRoomState(room); io.emit("server_list", getServerList("")); });  // Süreli Sunucu Banı socket.on("founder:ban_server", async ({ targetUsername, minutes }) => { if (!currentRoomKey) return; const room = rooms.get(currentRoomKey); if (!room \vert{}\vert{} !requireFounder(room)) return;  const cleanTarget = String(targetUsername \vert{}\vert{} "").trim(); const mins = Math.max(1, Number(minutes) \vert{}\vert{} 10); if (!cleanTarget \vert{}\vert{} cleanTarget.toLowerCase() === "umut") return;  const until = Date.now() + mins * 60 * 1000; room.serverBans.set(cleanTarget.toLowerCase(), { username: cleanTarget, until });  const bannedPlayers = room.players.filter( (p) => p.username.toLowerCase() === cleanTarget.toLowerCase() ); room.players = room.players.filter( (p) => p.username.toLowerCase() !== cleanTarget.toLowerCase() );  bannedPlayers.forEach((bp) => { const targetSocket = io.sockets.sockets.get(bp.id); if (targetSocket) { targetSocket.leave(room.key); targetSocket.emit("kicked_from_server", { reason: `Sunucudan ${mins} dakika süreli banlandınız.`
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
      console.log(`3D UNO sunucusu ${PORT} portunda çalışıyor.`); }); }); ```  ---  ### 2. Tam `unoo.html`  ```html <!DOCTYPE html> <html lang="tr"> <head> <meta charset="UTF-8" /> <meta name="viewport" content="width=device-width, initial-scale=1.0, user-scalable=no" /> <title>3D UNO Salonu</title> <script src="https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js"></script> <script src="https://cdn.socket.io/4.7.5/socket.io.min.js"></script> <style> * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; } body, html { width: 100\%; height: 100\%; overflow: hidden; background: #10131a; color: #f3f4f6; } #scene-container { position: fixed; inset: 0; z-index: 1; }  /* Giriş / Kayıt / Sunucu Ekranı */ #auth-screen { position: fixed; inset: 0; z-index: 30; display: flex; align-items: center; justify-content: center; background: radial-gradient(circle at top, #1e293b, #090d16); padding: 16px; } .card { width: 100\%; max-width: 440px; background: rgba(20, 27, 40, 0.95); border: 1px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,0.6); } .card h1 { font-size: 1.4rem; margin-bottom: 6px; } .card p.sub { font-size: 0.85rem; color: #9ca3af; margin-bottom: 16px; } .tabs { display: flex; gap: 8px; margin-bottom: 16px; } .tabs button { flex: 1; padding: 10px; border-radius: 10px; border: 1px solid #334155; background: #0f172a; color: #cbd5e1; cursor: pointer; font-weight: 600; } .tabs button.active { background: #2563eb; border-color: #3b82f6; color: #fff; } .field { margin-bottom: 12px; } .field label { display: block; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 4px; } .field input, .field select { width: 100\%; padding: 10px 12px; border-radius: 10px; border: 1px solid #334155; background: #0b1120; color: #fff; font-size: 0.95rem; } .btn { width: 100\%; padding: 11px 14px; border-radius: 10px; border: none; background: #16a34a; color: #fff; font-weight: 700; cursor: pointer; font-size: 0.95rem; } .btn:hover { filter: brightness(1.08); } .btn-secondary { background: #334155; } .btn-warn { background: #d97706; } .btn-danger { background: #dc2626; } .error-msg { color: #f87171; font-size: 0.85rem; margin-top: 10px; min-height: 20px; }  /* Sunucu Oluştur / Sunucuya Gir Arayüzü */ #server-screen { display: none; } .user-bar { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; background: #0b1120; border: 1px solid #334155; border-radius: 10px; padding: 8px 12px; margin-bottom: 14px; font-size: 0.85rem; } .mode-switch { display: flex; gap: 8px; margin-bottom: 14px; } .mode-switch button { flex: 1; padding: 10px; border-radius: 10px; border: 1px solid #334155; background: #0f172a; color: #cbd5e1; cursor: pointer; font-weight: 700; font-size: 0.88rem; } .mode-switch button.active { background: #16a34a; border-color: #22c55e; color: #fff; } #server-list { max-height: 210px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; margin-top: 8px; } .server-item { display: flex; justify-content: space-between; align-items: center; padding: 10px 12px; border-radius: 10px; border: 1px solid #334155; background: #0b1120; color: #fff; cursor: pointer; text-align: left; width: 100\%; } .server-item:hover { border-color: #3b82f6; background: #131c31; } .server-meta { font-size: 0.76rem; color: #9ca3af; margin-top: 2px; } .server-cap { font-size: 0.78rem; font-weight: 700; padding: 4px 8px; border-radius: 999px; background: #1e293b; color: #e2e8f0; }  /* Oyun HUD */ #hud { position: fixed; inset: 0; z-index: 10; pointer-events: none; display: none; } .hud-interactive { pointer-events: auto; }  #top-bar { position: absolute; top: 12px; left: 12px; right: 12px; display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; } .badge-box { background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 8px 12px; font-size: 0.85rem; } .founder-tag { background: #dc2626; color: #ffffff; font-weight: 800; padding: 2px 8px; border-radius: 6px; margin-left: 6px; font-size: 0.75rem; border: 1px solid #f87171; }  /* Kurucu Paneli */ #founder-panel { position: absolute; top: 64px; right: 12px; width: 310px; max-height: 75vh; overflow-y: auto; background: rgba(15, 23, 42, 0.94); border: 1px solid rgba(239, 68, 68, 0.55); border-radius: 14px; padding: 12px; display: none; } #founder-panel h3 { font-size: 0.95rem; color: #fca5a5; margin-bottom: 10px; } .panel-section { border-top: 1px solid rgba(255,255,255,0.1); padding-top: 10px; margin-top: 10px; } .panel-row { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; align-items: center; } .panel-row button, .panel-row input, .panel-row select { font-size: 0.78rem; padding: 6px 8px; } .mod-list { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; } .mod-row { background: rgba(11, 17, 32, 0.9); border: 1px solid rgba(255,255,255,0.1); border-radius: 8px; padding: 6px 8px; font-size: 0.76rem; } .mod-row-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-weight: 700; } .mod-actions { display: flex; gap: 4px; flex-wrap: wrap; } .mini-btn { border: none; border-radius: 6px; padding: 4px 6px; font-size: 0.7rem; font-weight: 700; color: #fff; cursor: pointer; }  /* Sohbet */ #chat-box { position: absolute; bottom: 148px; left: 12px; width: 280px; background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 10px; } #chat-messages { max-height: 120px; overflow-y: auto; font-size: 0.8rem; margin-bottom: 8px; } #chat-messages div { margin-bottom: 4px; word-break: break-word; } #chat-form { display: flex; gap: 6px; } #chat-input { flex: 1; padding: 6px 8px; border-radius: 8px; border: 1px solid #334155; background: #0b1120; color: #fff; font-size: 0.8rem; }  /* UNO El Alanı */ #hand-area { position: absolute; bottom: 10px; left: 50\%; transform: translateX(-50\%); max-width: 96vw; display: flex; gap: 8px; overflow-x: auto; padding: 8px 12px; background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(255,255,255,0.14); border-radius: 14px; } .uno-card { min-width: 66px; height: 96px; border-radius: 10px; display: flex; flex-direction: column; align-items: center; justify-content: center; font-weight: 800; font-size: 1rem; color: #fff; cursor: pointer; border: 3px solid rgba(255,255,255,0.85); box-shadow: 0 6px 14px rgba(0,0,0,0.45); transition: transform 0.15s ease; user-select: none; position: relative; } .uno-card:hover { transform: translateY(-8px); } .c-red { background: #dc2626; } .c-blue { background: #2563eb; } .c-green { background: #16a34a; } .c-yellow { background: #ca8a04; } .c-wild { background: #1e293b; } .uno-card span.small { font-size: 0.65rem; opacity: 0.85; margin-top: 4px; }  #toast-banner { position: absolute; top: 64px; left: 50\%; transform: translateX(-50\%); background: rgba(30, 41, 59, 0.95); border: 1px solid rgba(255,255,255,0.2); padding: 8px 16px; border-radius: 999px; font-size: 0.88rem; display: none; } </style> </head> <body> <div id="scene-container"></div>  <!-- GİRİŞ / KAYIT VE SUNUCU LOBİSİ --> <div id="auth-screen"> <div class="card"> <h1>3D UNO Salonu</h1> <p class="sub">Hesaplar sunucuda saklanır. <code>umut</code> hesabı Kurucu yetkisi alır.</p>  <div id="auth-box"> <div class="tabs"> <button id="tab-login" class="active" type="button">Giriş Yap</button> <button id="tab-register" type="button">Hesap Oluştur</button> </div>  <div class="field"> <label for="auth-username">Kullanıcı Adı</label> <input id="auth-username" type="text" placeholder="Örn: umut veya oyuncu1" maxlength="20" /> </div> <div class="field"> <label for="auth-password">Şifre</label> <input id="auth-password" type="password" placeholder="Şifreniz" maxlength="32" /> </div>  <button id="auth-submit" class="btn" type="button">Giriş Yap</button> <div id="auth-error" class="error-msg"></div> </div>  <div id="server-screen"> <div class="user-bar"> <span>Hesap: <strong id="active-account-label"></strong></span> <div style="display:flex;gap:6px;"> <button id="btn-switch-account" class="btn btn-secondary" type="button" style="width:auto;padding:5px 8px;font-size:0.74rem;">Çıkış Yap</button> <button id="btn-delete-account" class="btn btn-danger" type="button" style="width:auto;padding:5px 8px;font-size:0.74rem;">Hesabı Sil</button> </div> </div>  <div class="mode-switch"> <button id="mode-create-btn" class="active" type="button">Sunucu Oluştur</button> <button id="mode-join-btn" type="button">Sunucuya Gir</button> </div>  <div id="create-server-box"> <div class="field"> <label for="new-server-name">Sunucu Adı</label> <input id="new-server-name" type="text" placeholder="Sunucu adını yazın" maxlength="32" /> </div> <div class="field"> <label for="room-seats">Masa Kişi Sayısı (2 - 20)</label> <select id="room-seats"></select> </div> <button id="btn-create-server" class="btn" type="button">Sunucu Oluştur</button> <div id="create-error" class="error-msg"></div> </div>  <div id="join-server-box" style="display:none;"> <div class="field"> <label for="search-server-input">Sunucu Ara</label> <input id="search-server-input" type="text" placeholder="Sunucu adı ara..." maxlength="32" /> </div> <div id="server-list"></div> <div id="join-error" class="error-msg"></div> </div> </div> </div> </div>  <!-- OYUN HUD --> <div id="hud"> <div id="top-bar"> <div class="badge-box hud-interactive"> <span id="player-badge"></span> <span id="turn-badge" style="margin-left:12px; color:#93c5fd;"></span> <span id="top-card-badge" style="margin-left:12px; color:#fde047;"></span> </div> <div class="badge-box hud-interactive" style="display:flex; gap:8px; align-items:center;"> <button id="player-voice-btn" class="btn btn-secondary" style="display:none; width:auto; padding:6px 10px;">Mikrofonu Aç</button> <button id="draw-card-btn" class="btn btn-secondary" style="width:auto; padding:6px 10px;">Kart Çek</button> <button id="leave-btn" class="btn btn-danger" style="width:auto; padding:6px 10px;">Çıkış</button> </div> </div>  <div id="toast-banner"></div>  <!-- SADECE KURUCU (umut) PANELİ --> <div id="founder-panel" class="hud-interactive"> <h3>Kurucu Kontrol Paneli (umut)</h3>  <div class="panel-row"> <button id="btn-drink" class="btn btn-secondary" style="flex:1;">İçecek İç</button> <button id="btn-burp" class="btn btn-warn" style="flex:1;">Geğir</button> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Mikrofon (Sadece Kurucu)</div> <div class="panel-row"> <button id="btn-mic-toggle" class="btn" style="flex:1;">Mikrofonu Aç</button> </div> <div class="panel-row"> <label for="pitch-select" style="font-size:0.76rem; color:#cbd5e1;">Ses Tonu:</label> <select id="pitch-select" style="flex:1; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#fff;"></select> </div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Kişiye Sesli Sohbet Ver / Al</div> <div class="panel-row"> <select id="voice-target-select" style="flex:1; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#fff;"></select> </div> <div class="panel-row"> <button id="btn-grant-voice" class="btn" style="flex:1;">Sesli Sohbet Ver</button> <button id="btn-revoke-voice" class="btn btn-danger" style="flex:1;">Sesli Sohbet Al</button> </div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Sunucudaki Kişiler & Ban</div> <div id="room-players-mod-list" class="mod-list"></div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Ban Listesi</div> <div id="banned-users-list" class="mod-list"></div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Cihazdan Ses Seç & Oynat</div> <input id="audio-file-input" type="file" accept="audio/*" style="margin-top:6px; font-size:0.75rem; width:100\%;" /> <div class="panel-row"> <button id="btn-audio-play" class="btn" style="flex:1;">Oynat</button> <button id="btn-audio-stop" class="btn btn-danger" style="flex:1;">Durdur</button> </div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Kamera Modu</div> <div class="panel-row"> <button id="btn-cam-1p" class="btn btn-secondary" style="flex:1;">1. Şahıs</button> <button id="btn-cam-3p" class="btn btn-secondary" style="flex:1;">3. Şahıs</button> </div> </div>  <div class="panel-section"> <div style="font-size:0.8rem; font-weight:700;">Bot Bas (Etiketsiz)</div> <div class="panel-row"> <input id="bot-name-input" type="text" placeholder="Bot adı" style="flex:1; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#fff;" /> <button id="btn-add-bot" class="btn" style="width:auto;">Bot Bas</button> </div> <div style="font-size:0.78rem; margin-top:8px; color:#cbd5e1;">Bot Adına Mesaj Gönder:</div> <div class="panel-row"> <select id="bot-chat-select" style="flex:1; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#fff;"></select> </div> <div class="panel-row"> <input id="bot-chat-input" type="text" placeholder="Bot mesajı..." style="flex:1; border-radius:8px; border:1px solid #334155; background:#0b1120; color:#fff;" /> <button id="btn-send-bot-chat" class="btn btn-secondary" style="width:auto;">Gönder</button> </div> </div> </div>  <!-- SOHBET --> <div id="chat-box" class="hud-interactive"> <div id="chat-messages"></div> <form id="chat-form"> <input id="chat-input" type="text" placeholder="Mesaj yaz..." maxlength="140" /> <button type="submit" class="btn" style="width:auto; padding:6px 10px; font-size:0.8rem;">Yolla</button> </form> </div>  <!-- ELDEKİ KARTLAR --> <div id="hand-area" class="hud-interactive"></div> </div>  <script> const SESSION_STORAGE_KEY = 'uno3d_saved_account_v1';  const seatsSelect = document.getElementById('room-seats'); for (let i = 2; i <= 20; i++) { const opt = document.createElement('option'); opt.value = i; opt.textContent = `${i} Kişilik Masa`;
      if (i === 6) opt.selected = true;
      seatsSelect.appendChild(opt);
    }

    const pitchSelect = document.getElementById('pitch-select');
    for (let p = -24; p <= 24; p++) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = p > 0 ? `+${p}` : `${p}`; if (p === 0) opt.selected = true; pitchSelect.appendChild(opt); }  const socket = typeof io !== 'undefined' ? io({ transports: ['websocket', 'polling'] }) : null;  // ---------------- SES EFEKTLERİ, ÖZEL SES VE KESİNTİSİZ PCM MİKROFON YAYINI ---------------- const AudioContextClass = window.AudioContext \vert{}\vert{} window.webkitAudioContext; let audioCtx = null; function ensureAudioCtx() { if (!audioCtx && AudioContextClass) audioCtx = new AudioContextClass(); if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {}); }  let customAudioUrl = null; const customAudioEl = new Audio(); customAudioEl.loop = false;  let micSourceNode = null; let micProcessorNode = null; let micSendCtx = null; let playbackCtx = null; let nextPlayTime = 0;  function playBurpSound() { ensureAudioCtx(); if (!audioCtx) return; const now = audioCtx.currentTime; const osc = audioCtx.createOscillator(); const gain = audioCtx.createGain(); osc.type = 'sawtooth'; osc.frequency.setValueAtTime(145, now); osc.frequency.exponentialRampToValueAtTime(52, now + 0.55); gain.gain.setValueAtTime(0.28, now); gain.gain.exponentialRampToValueAtTime(0.001, now + 0.58); osc.connect(gain); gain.connect(audioCtx.destination); osc.start(now); osc.stop(now + 0.6); }  function ensurePlaybackCtx() { if (!playbackCtx && AudioContextClass) { playbackCtx = new AudioContextClass({ sampleRate: 16000 }); } if (playbackCtx && playbackCtx.state === 'suspended') { playbackCtx.resume().catch(() => {}); } if (playbackCtx && nextPlayTime < playbackCtx.currentTime) { nextPlayTime = playbackCtx.currentTime + 0.04; } }  function playPcmSamples(samplesArray, pitchSemitones = 0, sampleRate = 16000) { ensurePlaybackCtx(); if (!playbackCtx \vert{}\vert{} !Array.isArray(samplesArray) \vert{}\vert{} samplesArray.length === 0) return;  const audioBuffer = playbackCtx.createBuffer(1, samplesArray.length, sampleRate); const channelData = audioBuffer.getChannelData(0); for (let i = 0; i < samplesArray.length; i++) { channelData[i] = Math.max(-1, Math.min(1, samplesArray[i] / 32768)); }  const src = playbackCtx.createBufferSource(); src.buffer = audioBuffer;  const shift = Math.max(-24, Math.min(24, Number(pitchSemitones \vert{}\vert{} 0))); src.detune.value = shift * 100; src.connect(playbackCtx.destination);  const startAt = Math.max(playbackCtx.currentTime + 0.02, nextPlayTime); src.start(startAt);  const rateMultiplier = Math.pow(2, shift / 12); nextPlayTime = startAt + (audioBuffer.duration / Math.max(0.25, rateMultiplier)); }  function startMicStreaming(stream) { if (!AudioContextClass \vert{}\vert{} !socket \vert{}\vert{} !socket.connected \vert{}\vert{} !stream) return; stopMicStreaming(); try { micSendCtx = new AudioContextClass({ sampleRate: 16000 }); if (micSendCtx.state === 'suspended') { micSendCtx.resume().catch(() => {}); } micSourceNode = micSendCtx.createMediaStreamSource(stream); micProcessorNode = micSendCtx.createScriptProcessor(2048, 1, 1);  micProcessorNode.onaudioprocess = (ev) => { if (!micActive \vert{}\vert{} !socket \vert{}\vert{} !socket.connected) return; const input = ev.inputBuffer.getChannelData(0); let energy = 0; const pcm16 = new Array(input.length); for (let i = 0; i < input.length; i++) { const s = Math.max(-1, Math.min(1, input[i])); energy += Math.abs(s); pcm16[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767); } if (energy / input.length < 0.0012) return;  const pitchVal = parseInt(pitchSelect.value, 10) \vert{}\vert{} 0; socket.emit('founder:mic_chunk', { username: currentUser, pcm: pcm16, sampleRate: micSendCtx.sampleRate \vert{}\vert{} 16000, pitchShift: pitchVal }); };  micSourceNode.connect(micProcessorNode); micProcessorNode.connect(micSendCtx.destination); } catch {} }  function stopMicStreaming() { try { if (micProcessorNode) { micProcessorNode.disconnect(); micProcessorNode.onaudioprocess = null; } if (micSourceNode) micSourceNode.disconnect(); if (micSendCtx && micSendCtx.state !== 'closed') { micSendCtx.close().catch(() => {}); } } catch {} micProcessorNode = null; micSourceNode = null; micSendCtx = null; }  // ---------------- OYUN DURUMU ---------------- let authMode = 'login'; let currentUser = null; let isFounder = false; let canVoiceChat = false; let maxSeats = 6; let micStream = null; let micActive = false; let cameraMode = '1p'; let yaw = 0, pitch = -0.25; let isDragging = false, lastX = 0, lastY = 0; let contextLost = false; let serverListCache = []; let banListCache = [];  const COLORS = ['red', 'blue', 'green', 'yellow']; const VALUES = ['0','1','2','3','4','5','6','7','8','9','SKIP','REV','+2'];  const state = { players: [], myHand: [], topCard: { color: 'red', value: '5' }, turnIndex: 0, direction: 1 };  function createDeck() { const deck = []; for (const color of COLORS) { for (const val of VALUES) { deck.push({ color, value: val }); if (val !== '0') deck.push({ color, value: val }); } } for (let i = 0; i < 4; i++) { deck.push({ color: 'wild', value: 'WILD' }); deck.push({ color: 'wild', value: '+4' }); } return deck.sort(() => Math.random() - 0.5); }  let localDeck = createDeck();  function showToast(msg, ms = 2500) { const el = document.getElementById('toast-banner'); el.textContent = msg; el.style.display = 'block'; clearTimeout(el._t); el._t = setTimeout(() => { el.style.display = 'none'; }, ms); }  function appendChat(sender, text) { const box = document.getElementById('chat-messages'); const div = document.createElement('div'); const founderBadge = String(sender).toLowerCase() === 'umut' ? ' <span class="founder-tag">Kurucu</span>' : ''; div.innerHTML = `<strong>${escapeHtml(sender)}</strong>${founderBadge}:${escapeHtml(text)}`;
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }

    function escapeHtml(str) {
      return String(str).replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[s]));
    }

    // ---------------- THREE.JS 3D SAHNE ----------------
    const container = document.getElementById('scene-container');
    const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    container.appendChild(renderer.domElement);

    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      contextLost = true;
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      contextLost = false;
      builtSeatCount = -1;
      lastPlayerSignature = '';
      syncSceneIfNeeded();
    });

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x111827);

    const camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.1, 80);

    scene.add(new THREE.AmbientLight(0xffffff, 0.9));
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.0);
    dirLight.position.set(6, 12, 6);
    scene.add(dirLight);

    const floor = new THREE.Mesh(
      new THREE.CylinderGeometry(14, 14, 0.2, 24),
      new THREE.MeshStandardMaterial({ color: 0x1f2937 })
    );
    floor.position.y = -0.1;
    scene.add(floor);

    const tableRadius = 3.2;
    const tableTop = new THREE.Mesh(
      new THREE.CylinderGeometry(tableRadius, tableRadius, 0.18, 24),
      new THREE.MeshStandardMaterial({ color: 0x065f46, roughness: 0.65 })
    );
    tableTop.position.y = 1.1;
    scene.add(tableTop);

    const tableLeg = new THREE.Mesh(
      new THREE.CylinderGeometry(0.45, 0.7, 1.1, 14),
      new THREE.MeshStandardMaterial({ color: 0x4b5563 })
    );
    tableLeg.position.y = 0.55;
    scene.add(tableLeg);

    const centerCardMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.55, 0.03, 0.8),
      new THREE.MeshStandardMaterial({ color: 0xdc2626 })
    );
    centerCardMesh.position.set(0, 1.21, 0);
    scene.add(centerCardMesh);

    const sharedSeatGeo = new THREE.BoxGeometry(0.75, 0.12, 0.75);
    const sharedBackGeo = new THREE.BoxGeometry(0.75, 0.75, 0.12);
    const sharedSeatMat = new THREE.MeshStandardMaterial({ color: 0x374151 });
    const sharedBackMat = new THREE.MeshStandardMaterial({ color: 0x4b5563 });
    const sharedTorsoGeo = new THREE.CapsuleGeometry(0.28, 0.65, 4, 8);
    const sharedHeadGeo = new THREE.SphereGeometry(0.26, 10, 10);
    const sharedHeadMat = new THREE.MeshStandardMaterial({ color: 0xfde68a });
    const sharedCupGeo = new THREE.CylinderGeometry(0.1, 0.08, 0.26, 8);
    const sharedCupMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8 });

    const seatsGroup = new THREE.Group();
    const charactersGroup = new THREE.Group();
    scene.add(seatsGroup);
    scene.add(charactersGroup);

    function disposeGroupSprites(group) {
      group.traverse((obj) => {
        if (obj.isSprite && obj.material) {
          if (obj.material.map) obj.material.map.dispose();
          obj.material.dispose();
        }
      });
    }

    function createSpriteLabel(text, bgColor = '#111827', textColor = '#ffffff') {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 96;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = bgColor;
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(12, 12, 232, 72, 18);
      } else {
        ctx.rect(12, 12, 232, 72);
      }
      ctx.fill();
      ctx.fillStyle = textColor;
      ctx.font = 'bold 28px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, 128, 48);
      const tex = new THREE.CanvasTexture(canvas);
      tex.needsUpdate = true;
      const mat = new THREE.SpriteMaterial({ map: tex, transparent: true });
      const sprite = new THREE.Sprite(mat);
      sprite.scale.set(1.3, 0.48, 1);
      return sprite;
    }

    let builtSeatCount = -1;
    let lastPlayerSignature = '';

    function rebuildSeats(count) {
      if (builtSeatCount === count) return;
      builtSeatCount = count;
      while (seatsGroup.children.length) {
        seatsGroup.remove(seatsGroup.children[0]);
      }
      const chairDist = tableRadius + 1.15;
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2;
        const x = Math.cos(angle) * chairDist;
        const z = Math.sin(angle) * chairDist;

        const seat = new THREE.Mesh(sharedSeatGeo, sharedSeatMat);
        seat.position.set(x, 0.65, z);
        seat.lookAt(0, 0.65, 0);
        seatsGroup.add(seat);

        const back = new THREE.Mesh(sharedBackGeo, sharedBackMat);
        back.position.set(x + Math.cos(angle) * 0.34, 1.02, z + Math.sin(angle) * 0.34);
        back.lookAt(0, 1.02, 0);
        seatsGroup.add(back);
      }
    }

    function getPlayerSignature(now) {
      return `${maxSeats}\vert{}${currentUser}|` + state.players.map((p, idx) => {
        const micOn = Boolean(p.micOn) || (now < (p.speakingUntil || 0));
        const blink = micOn ? (Math.floor(now / 320) % 2) : 0;
        const drinking = now < (p.drinkUntil || 0) ? 1 : 0;
        const uno = p.handCount === 1 ? 1 : 0;
        return `${p.name}:${p.seatIndex ?? idx}:${p.isFounder ? 1 : 0}:${uno}:${micOn ? 1 : 0}:${blink}:${drinking}`; }).join(';'); }  function syncSceneIfNeeded() { rebuildSeats(maxSeats); const now = Date.now(); const sig = getPlayerSignature(now); if (sig === lastPlayerSignature) return; lastPlayerSignature = sig;  disposeGroupSprites(charactersGroup); while (charactersGroup.children.length) { charactersGroup.remove(charactersGroup.children[0]); }  state.players.forEach((p, idx) => { const seatIdx = p.seatIndex ?? (idx \% maxSeats); const angle = (seatIdx / maxSeats) * Math.PI * 2; const px = Math.cos(angle) * (tableRadius + 1.25); const pz = Math.sin(angle) * (tableRadius + 1.25);  const charGroup = new THREE.Group(); charGroup.position.set(px, 0, pz); charGroup.lookAt(0, 0, 0);  const bodyColor = p.isFounder ? 0xdc2626 : (p.name === currentUser ? 0x2563eb : 0x64748b); const torso = new THREE.Mesh( sharedTorsoGeo, new THREE.MeshStandardMaterial({ color: bodyColor }) ); torso.position.y = 1.15; charGroup.add(torso);  const head = new THREE.Mesh(sharedHeadGeo, sharedHeadMat); head.position.y = 1.82; charGroup.add(head);  const labelText = p.isFounder ? `${p.name} [Kurucu]` : p.name;
        const nameSprite = createSpriteLabel(labelText, 'rgba(15,23,42,0.88)', '#ffffff');
        nameSprite.position.set(0, 2.32, 0);
        charGroup.add(nameSprite);

        if (p.handCount === 1) {
          const unoSprite = createSpriteLabel('UNO!', '#dc2626', '#ffffff');
          unoSprite.position.set(0, 2.82, 0);
          charGroup.add(unoSprite);
        }

        const micActiveForPlayer = Boolean(p.micOn) || (now < (p.speakingUntil || 0));
        if (micActiveForPlayer) {
          const blink = Math.floor(now / 320) % 2 === 0;
          const micSprite = createSpriteLabel(
            blink ? '🎙️ MİKROFON' : '🔴 MİKROFON',
            blink ? '#16a34a' : '#dc2626',
            '#ffffff'
          );
          micSprite.position.set(0, 3.32, 0);
          charGroup.add(micSprite);
        }

        if (now < (p.drinkUntil || 0)) {
          const cup = new THREE.Mesh(sharedCupGeo, sharedCupMat);
          cup.position.set(0.35, 1.55, 0.25);
          charGroup.add(cup);
          const drinkSprite = createSpriteLabel('🥤 İçiyor', '#0284c7', '#ffffff');
          drinkSprite.position.set(0.55, 2.05, 0);
          charGroup.add(drinkSprite);
        }

        charactersGroup.add(charGroup);
      });
    }

    renderer.domElement.addEventListener('pointerdown', (e) => {
      ensurePlaybackCtx();
      isDragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    });
    window.addEventListener('pointermove', (e) => {
      if (!isDragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      yaw -= dx * 0.006;
      pitch = Math.max(-Math.PI / 2 + 0.08, Math.min(Math.PI / 2 - 0.08, pitch - dy * 0.006));
    });
    window.addEventListener('pointerup', () => { isDragging = false; });

    function updateCamera() {
      const me = state.players.find(p => p.name === currentUser);
      const seatIdx = me ? (me.seatIndex ?? 0) : 0;
      const angle = (seatIdx / maxSeats) * Math.PI * 2;
      const baseX = Math.cos(angle) * (tableRadius + 1.25);
      const baseZ = Math.sin(angle) * (tableRadius + 1.25);

      const dir = new THREE.Vector3(
        Math.cos(pitch) * Math.sin(yaw),
        Math.sin(pitch),
        Math.cos(pitch) * Math.cos(yaw)
      ).normalize();

      if (isFounder && cameraMode === '3p') {
        camera.position.set(baseX - dir.x * 3.8, 3.2, baseZ - dir.z * 3.8);
        camera.lookAt(baseX + dir.x * 4, 1.4 + dir.y * 4, baseZ + dir.z * 4);
      } else {
        camera.position.set(baseX, 1.82, baseZ);
        camera.lookAt(baseX + dir.x * 5, 1.82 + dir.y * 5, baseZ + dir.z * 5);
      }
    }

    function animate() {
      requestAnimationFrame(animate);
      if (contextLost) return;
      syncSceneIfNeeded();
      updateCamera();
      renderer.render(scene, camera);
    }
    animate();

    window.addEventListener('resize', () => {
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(window.innerWidth, window.innerHeight);
    });

    // ---------------- UNO ARAYÜZ & KURALLAR ----------------
    function canPlayCard(card) {
      if (!card) return false;
      if (card.color === 'wild') return true;
      return card.color === state.topCard.color || card.value === state.topCard.value;
    }

    function renderHand() {
      const handEl = document.getElementById('hand-area');
      handEl.innerHTML = '';
      state.myHand.forEach((card, idx) => {
        const div = document.createElement('div');
        div.className = `uno-card c-${card.color}`; div.innerHTML = `<div>${card.value}</div><span class="small">${card.color.toUpperCase()}</span>`;
        div.onclick = () => playCard(idx);
        handEl.appendChild(div);
      });

      const colorHex = { red: 0xdc2626, blue: 0x2563eb, green: 0x16a34a, yellow: 0xca8a04, wild: 0x1e293b };
      centerCardMesh.material.color.setHex(colorHex[state.topCard.color] || 0xdc2626);
      document.getElementById('top-card-badge').textContent = `Yer Kartı: ${state.topCard.color.toUpperCase()} ${state.topCard.value}`;  const safeIdx = state.players.length > 0 ? (state.turnIndex \% state.players.length) : 0; const turnPlayer = state.players[safeIdx]; document.getElementById('turn-badge').textContent = turnPlayer ? `Sıra: ${turnPlayer.name}` : '';
      lastPlayerSignature = '';
    }

    function playCard(idx) {
      const card = state.myHand[idx];
      if (!card) return;
      if (!canPlayCard(card)) {
        showToast('Bu kart yerdeki kartla uyuşmuyor.');
        return;
      }

      if (socket && socket.connected && state.players.length > 0) {
        const currentTurnPlayer = state.players[state.turnIndex % state.players.length];
        if (currentTurnPlayer && currentTurnPlayer.name !== currentUser) {
          showToast(`Sıra sende değil! Şu an sıra: ${currentTurnPlayer.name}`);
          return;
        }
      }

      state.myHand.splice(idx, 1);
      const playedCard = card.color === 'wild' ? { color: 'red', value: card.value } : card;
      state.topCard = playedCard;

      const me = state.players.find(p => p.name === currentUser);
      if (me) me.handCount = state.myHand.length;
      if (me && me.handCount === 1) {
        showToast(`${me.name}: UNO!`); }  if (socket && socket.connected) { socket.emit('uno:play', { card: playedCard, chosenColor: playedCard.color, reverse: card.value === 'REV', skip: card.value === 'SKIP' \vert{}\vert{} card.value === '+2', handCount: state.myHand.length }); } else { advanceTurnLocal(); } renderHand(); }  function advanceTurnLocal() { if (state.players.length === 0) return; state.turnIndex = (state.turnIndex + state.direction + state.players.length) \% state.players.length; const nextP = state.players[state.turnIndex]; if (nextP && nextP.isBot) { setTimeout(() => botTurn(nextP), 900); } }  function botTurn(botPlayer) { botPlayer.handCount = Math.max(1, (botPlayer.handCount \vert{}\vert{} 5) - 1); if (botPlayer.handCount === 1) { showToast(`${botPlayer.name}: UNO!`);
      }
      const sample = createDeck()[0];
      state.topCard = sample.color === 'wild' ? { color: 'blue', value: '3' } : sample;
      advanceTurnLocal();
      renderHand();
    }

    document.getElementById('draw-card-btn').onclick = () => {
      if (socket && socket.connected && state.players.length > 0) {
        const currentTurnPlayer = state.players[state.turnIndex % state.players.length];
        if (currentTurnPlayer && currentTurnPlayer.name !== currentUser) {
          showToast(`Sıra sende değil! Şu an sıra: ${currentTurnPlayer.name}`); return; } }  if (localDeck.length === 0) localDeck = createDeck(); const drawn = localDeck.pop(); state.myHand.push(drawn); const me = state.players.find(p => p.name === currentUser); if (me) me.handCount = state.myHand.length;  if (socket && socket.connected) { socket.emit('uno:draw', { handCount: state.myHand.length }); } else { advanceTurnLocal(); } renderHand(); };  // ---------------- GİRİŞ / KAYIT, OTOMATİK OTURUM VE SUNUCU LOBİ ---------------- const tabLogin = document.getElementById('tab-login'); const tabRegister = document.getElementById('tab-register'); const authSubmit = document.getElementById('auth-submit'); const authError = document.getElementById('auth-error'); const authBox = document.getElementById('auth-box'); const serverScreen = document.getElementById('server-screen');  tabLogin.onclick = () => { authMode = 'login'; tabLogin.classList.add('active'); tabRegister.classList.remove('active'); authSubmit.textContent = 'Giriş Yap'; authError.textContent = ''; };  tabRegister.onclick = () => { authMode = 'register'; tabRegister.classList.add('active'); tabLogin.classList.remove('active'); authSubmit.textContent = 'Hesap Oluştur'; authError.textContent = ''; };  function showServerLobby(userObj) { currentUser = userObj.username; isFounder = Boolean(userObj.isFounder) \vert{}\vert{} currentUser.toLowerCase() === 'umut'; try { localStorage.setItem(SESSION_STORAGE_KEY, currentUser); } catch {} document.getElementById('active-account-label').textContent = currentUser; authBox.style.display = 'none'; serverScreen.style.display = 'block'; if (socket) socket.emit('list_servers', ''); }  function clearSavedSessionAndShowAuth() { currentUser = null; isFounder = false; canVoiceChat = false; try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch {} serverScreen.style.display = 'none'; authBox.style.display = 'block'; document.getElementById('auth-password').value = ''; authError.textContent = ''; }  document.getElementById('btn-switch-account').onclick = () => { clearSavedSessionAndShowAuth(); };  document.getElementById('btn-delete-account').onclick = () => { if (!currentUser) return; const onay = confirm(`"${currentUser}" hesabını kalıcı olarak silmek istediğine emin misin?`);
      if (!onay) return;
      if (socket) {
        socket.emit('delete_account', { username: currentUser }, (res) => {
          if (!res || !res.ok) {
            alert((res && res.error) || 'Hesap silinemedi.');
            return;
          }
          clearSavedSessionAndShowAuth();
        });
      } else {
        clearSavedSessionAndShowAuth();
      }
    };

    authSubmit.onclick = () => {
      authError.textContent = '';
      const username = document.getElementById('auth-username').value.trim();
      const password = document.getElementById('auth-password').value;

      if (!username || !password) {
        authError.textContent = 'Kullanıcı adı ve şifre zorunludur.';
        return;
      }
      if (!socket) {
        authError.textContent = 'Sunucu bağlantısı bulunamadı.';
        return;
      }

      const eventName = authMode === 'register' ? 'register_account' : 'login_account';
      socket.emit(eventName, { username, password }, (res) => {
        if (!res || !res.ok) {
          authError.textContent = (res && res.error) || 'İşlem başarısız.';
          return;
        }
        showServerLobby(res.user || { username, isFounder: username.toLowerCase() === 'umut' });
      });
    };

    function tryAutoLogin() {
      let savedUser = '';
      try { savedUser = localStorage.getItem(SESSION_STORAGE_KEY) || ''; } catch {}
      if (!savedUser || !socket) return;
      const attempt = () => {
        socket.emit('auto_login', { username: savedUser }, (res) => {
          if (res && res.ok && res.user) {
            showServerLobby(res.user);
          } else if (res && res.error) {
            authError.textContent = res.error;
          }
        });
      };
      if (socket.connected) attempt();
      else socket.once('connect', attempt);
    }
    tryAutoLogin();

    const modeCreateBtn = document.getElementById('mode-create-btn');
    const modeJoinBtn = document.getElementById('mode-join-btn');
    const createServerBox = document.getElementById('create-server-box');
    const joinServerBox = document.getElementById('join-server-box');
    const searchServerInput = document.getElementById('search-server-input');
    const serverListEl = document.getElementById('server-list');

    modeCreateBtn.onclick = () => {
      modeCreateBtn.classList.add('active');
      modeJoinBtn.classList.remove('active');
      createServerBox.style.display = 'block';
      joinServerBox.style.display = 'none';
      document.getElementById('create-error').textContent = '';
    };

    modeJoinBtn.onclick = () => {
      modeJoinBtn.classList.add('active');
      modeCreateBtn.classList.remove('active');
      createServerBox.style.display = 'none';
      joinServerBox.style.display = 'block';
      document.getElementById('join-error').textContent = '';
      if (socket) socket.emit('list_servers', searchServerInput.value.trim());
    };

    document.getElementById('btn-create-server').onclick = () => {
      const errEl = document.getElementById('create-error');
      errEl.textContent = '';
      const serverName = document.getElementById('new-server-name').value.trim();
      maxSeats = parseInt(document.getElementById('room-seats').value, 10) || 6;

      if (!serverName) {
        errEl.textContent = 'Lütfen bir sunucu adı girin.';
        return;
      }
      if (!socket) {
        errEl.textContent = 'Sunucu bağlantısı bulunamadı.';
        return;
      }

      socket.emit('create_server', { serverName, username: currentUser, maxSeats }, (res) => {
        if (!res || !res.ok) {
          errEl.textContent = (res && res.error) || 'Bu sunucu adı zaten alınmış veya oluşturulamadı.';
          return;
        }
        enterGame(currentUser);
      });
    };

    searchServerInput.oninput = () => {
      const q = searchServerInput.value.trim().toLowerCase();
      renderServerList(serverListCache.filter(s => String(s.name || '').toLowerCase().includes(q)));
      if (socket) socket.emit('list_servers', searchServerInput.value.trim());
    };

    function renderServerList(list) {
      serverListEl.innerHTML = '';
      if (!Array.isArray(list) || list.length === 0) {
        serverListEl.innerHTML = '<div style="font-size:0.82rem;color:#9ca3af;padding:10px;text-align:center;">Eşleşen sunucu bulunamadı.</div>';
        return;
      }
      list.forEach((srv) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'server-item';
        const total = (srv.playerCount ?? 0) + (srv.botCount ?? 0);
        const cap = srv.maxPlayers || srv.maxSeats || 20;
        btn.innerHTML = `
          <div>
            <div style="font-weight:700;font