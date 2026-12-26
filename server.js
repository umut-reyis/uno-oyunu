const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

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

// Ana HTML dosyasini bul (index.html veya unoo.html)
function resolveFrontendFile() {
  const candidates = ["index.html", "unoo.html"];
  for (const file of candidates) {
    const fullPath = path.join(__dirname, file);
    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
  }
  return null;
}

app.use(express.static(__dirname));

app.get("/", (req, res) => {
  const htmlFile = resolveFrontendFile();
  if (htmlFile) {
    return res.sendFile(htmlFile);
  }
  res.status(200).send("UNO 3D sunucusu calisiyor. index.html veya unoo.html ekleyin.");
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, players: state.players.length });
});

const state = {
  roomCode: "UNO3D",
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

function getNextFreeSeat() {
  const taken = new Set([
    ...state.players.map((p) => p.seat),
    ...state.bots.map((b) => b.seat)
  ]);
  for (let seat = 0; seat < MAX_PLAYERS; seat++) {
    if (!taken.has(seat)) return seat;
  }
  return -1;
}

function broadcastState() {
  io.emit("game_state", {
    ...state,
    allSeatsCount: state.players.length + state.bots.length
  });
}

function advanceTurn(step = 1) {
  const total = state.players.length + state.bots.length;
  if (total === 0) return;
  state.turnIndex = (((state.turnIndex + step * state.direction) % total) + total) % total;
}

io.on("connection", (socket) => {
  socket.on("join_game", (payload = {}) => {
    const username = String(payload.username || `Oyuncu_${socket.id.slice(0, 4)}`).trim().slice(0, 24);
    const isFounder = username.toLowerCase() === "umut";

    const existingIndex = state.players.findIndex((p) => p.id === socket.id);
    if (existingIndex !== -1) {
      state.players[existingIndex].username = username;
      state.players[existingIndex].isFounder = isFounder;
      broadcastState();
      return;
    }

    if (state.players.length + state.bots.length >= MAX_PLAYERS) {
      socket.emit("error_msg", "Masa dolu (en fazla 20 oyuncu/bot).");
      return;
    }

    const seat = getNextFreeSeat();
    const player = {
      id: socket.id,
      username,
      isFounder,
      seat,
      cardCount: Number(payload.cardCount) || 7,
      micEnabled: Boolean(payload.micEnabled),
      ready: true
    };

    state.players.push(player);
    socket.emit("joined", player);
    broadcastState();
  });

  socket.on("play_card", (payload = {}) => {
    if (payload.card) {
      state.topCard = payload.card;
      if (payload.card.color && payload.card.color !== "wild") {
        state.activeColor = payload.card.color;
      }
    }
    if (payload.chosenColor) {
      state.activeColor = payload.chosenColor;
    }
    if (payload.reverse) {
      state.direction *= -1;
    }
    const skipStep = payload.skip ? 2 : 1;
    advanceTurn(skipStep);

    io.emit("card_played", {
      by: socket.id,
      card: payload.card || null,
      activeColor: state.activeColor,
      direction: state.direction,
      turnIndex: state.turnIndex
    });
    broadcastState();
  });

  socket.on("draw_card", (payload = {}) => {
    const count = Math.max(1, Math.min(10, Number(payload.count) || 1));
    advanceTurn(1);
    io.emit("card_drawn", {
      by: socket.id,
      count,
      turnIndex: state.turnIndex
    });
    broadcastState();
  });

  socket.on("update_rules", (rules = {}) => {
    const sender = state.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    state.customRules = {
      ...state.customRules,
      ...rules
    };
    broadcastState();
  });

  socket.on("spawn_bot", (botData = {}) => {
    const sender = state.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    if (state.players.length + state.bots.length >= MAX_PLAYERS) return;

    const seat = getNextFreeSeat();
    const botIndex = state.bots.length + 1;
    state.bots.push({
      id: `bot_${Date.now()}_${botIndex}`,
      username: String(botData.name || `Bot_${botIndex}`).slice(0, 20),
      isBot: true,
      seat,
      cardCount: 7
    });
    broadcastState();
  });

  socket.on("founder_action", (actionData = {}) => {
    const sender = state.players.find((p) => p.id === socket.id);
    if (!sender || !sender.isFounder) return;
    io.emit("founder_action", {
      type: actionData.type || "effect",
      sound: actionData.sound || null,
      targetSeat: actionData.targetSeat ?? null,
      timestamp: Date.now()
    });
  });

  socket.on("chat_message", (msg = "") => {
    const sender = state.players.find((p) => p.id === socket.id);
    const cleanText = String(msg).trim().slice(0, 240);
    if (!cleanText) return;
    io.emit("chat_message", {
      sender: sender ? sender.username : "Misafir",
      isFounder: Boolean(sender && sender.isFounder),
      text: cleanText,
      time: new Date().toISOString()
    });
  });

  socket.on("disconnect", () => {
    state.players = state.players.filter((p) => p.id !== socket.id);
    if (state.players.length === 0) {
      state.bots = [];
      state.turnIndex = 0;
      state.started = false;
    } else {
      state.turnIndex = state.turnIndex % Math.max(1, state.players.length + state.bots.length);
    }
    broadcastState();
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`3D UNO sunucusu ${PORT} portunda calisiyor.`);
});
