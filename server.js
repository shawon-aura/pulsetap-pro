import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { GoogleGenAI, Type } from "@google/genai";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
} else if (fs.existsSync("./serviceAccountKey.json")) {
  serviceAccount = JSON.parse(fs.readFileSync("./serviceAccountKey.json", "utf8"));
} else {
  throw new Error("serviceAccountKey.json বা FIREBASE_SERVICE_ACCOUNT_JSON পাওয়া যায়নি।");
}

if (!getApps().length) {
  initializeApp({
    credential: cert(serviceAccount),
  });
}

const db = getFirestore();
const gamesCollection = db.collection("custom_games");

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const WEB_APP_URL = (process.env.WEB_APP_URL || "https://pulsetap-pro.onrender.com/").trim();

const ALLOWED_MODES = ["snake", "ludo", "dodger", "collector", "tap_reflex"];

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

function detectModeFromPrompt(text = "") {
  const q = text.toLowerCase();
  if (q.includes("snake") || q.includes("সাপ")) return "snake";
  if (
    q.includes("ludo") ||
    q.includes("লুডু") ||
    q.includes("dice") ||
    q.includes("বোর্ড") ||
    q.includes("board")
  ) {
    return "ludo";
  }
  if (
    q.includes("dodge") ||
    q.includes("avoid") ||
    q.includes("বাধা") ||
    q.includes("এড়ানো") ||
    q.includes("meteor")
  ) {
    return "dodger";
  }
  if (
    q.includes("collect") ||
    q.includes("catch") ||
    q.includes("ধরা") ||
    q.includes("coin") ||
    q.includes("gem")
  ) {
    return "collector";
  }
  return "tap_reflex";
}

function sanitizeGameConfig(rawConfig, fallbackPrompt = "") {
  const detectedMode = detectModeFromPrompt(
    `${fallbackPrompt} ${rawConfig?.title || ""} ${rawConfig?.description || ""}`
  );
  const mode = ALLOWED_MODES.includes(rawConfig?.gameMode) ? rawConfig.gameMode : detectedMode;
  const hexColor = /^#[0-9A-Fa-f]{6}$/.test(rawConfig?.targetColor || "")
    ? rawConfig.targetColor
    : mode === "snake"
      ? "#10b981"
      : mode === "ludo"
        ? "#f59e0b"
        : mode === "dodger"
          ? "#ef4444"
          : mode === "collector"
            ? "#38bdf8"
            : "#a855f7";

  return {
    id: `game_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    gameMode: mode,
    title: String(rawConfig?.title || fallbackPrompt || `${mode.toUpperCase()} Pro`).slice(0, 50),
    description: String(
      rawConfig?.description ||
        (mode === "snake"
          ? "সাপ চালিয়ে খাবার খান এবং দেয়াল বা নিজের লেজ এড়িয়ে চলুন।"
          : mode === "ludo"
            ? "ডাইস রোল করে বোর্ডের শেষ প্রান্তে সবার আগে পৌঁছান।"
            : mode === "dodger"
              ? "বাম-ডানে সরে এসে বিপদ এড়িয়ে টিকে থাকুন।"
              : mode === "collector"
                ? "ভালো আইটেম ধরুন, লাল বিপদ এড়িয়ে চলুন।"
                : "টার্গেটে দ্রুত ট্যাপ করে সর্বোচ্চ স্কোর গড়ুন।")
    ).slice(0, 140),
    durationSec: Math.min(
      60,
      Math.max(12, Number(rawConfig?.durationSec) || (mode === "snake" || mode === "ludo" ? 45 : 20))
    ),
    targetSizePx: Math.min(84, Math.max(36, Number(rawConfig?.targetSizePx) || 52)),
    pointsPerTap: Math.min(25, Math.max(1, Number(rawConfig?.pointsPerTap) || 2)),
    speedLevel: Math.min(10, Math.max(1, Number(rawConfig?.speedLevel) || 5)),
    targetColor: hexColor,
    targetLabel: String(rawConfig?.targetLabel || (mode === "ludo" ? "ROLL" : "GO")).slice(0, 10),
    createdAtMs: Date.now(),
    createdAt: new Date().toISOString(),
  };
}

function buildSmartFallbackGame(promptText) {
  const mode = detectModeFromPrompt(promptText);
  return sanitizeGameConfig(
    {
      gameMode: mode,
      title: `${promptText.slice(0, 26)} (${mode.toUpperCase()})`,
      description: `"${promptText}" অনুযায়ী ${mode} ইঞ্জিনে তৈরি গেম।`,
      durationSec: mode === "snake" || mode === "ludo" ? 45 : 20,
      targetSizePx: 50,
      pointsPerTap: 2,
      speedLevel: 5,
      targetLabel: mode === "ludo" ? "ROLL" : "PLAY",
    },
    promptText
  );
}

app.post("/api/generate-game", async (req, res) => {
  const { prompt } = req.body || {};
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "গেমের একটি প্রম্পট দিন।" });
  }

  const cleanPrompt = prompt.trim().slice(0, 300);

  try {
    let safeGame;

    if (ai) {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: `You are a game designer for PulseTap Hub. Analyze the user prompt: "${cleanPrompt}".
Pick the best gameMode from ["snake", "ludo", "dodger", "collector", "tap_reflex"].
- Use "snake" if the user asks for snake / সাপ.
- Use "ludo" if the user asks for ludo / লুডু / dice / board race.
- Use "dodger" if dodging / avoiding obstacles / বাধা এড়ানো.
- Use "collector" if catching / collecting items / coins / gems.
- Use "tap_reflex" otherwise.
Return strict JSON.`,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              gameMode: { type: Type.STRING },
              title: { type: Type.STRING },
              description: { type: Type.STRING },
              durationSec: { type: Type.INTEGER },
              targetSizePx: { type: Type.INTEGER },
              pointsPerTap: { type: Type.INTEGER },
              speedLevel: { type: Type.INTEGER },
              targetColor: { type: Type.STRING },
              targetLabel: { type: Type.STRING },
            },
            required: [
              "gameMode",
              "title",
              "description",
              "durationSec",
              "targetSizePx",
              "pointsPerTap",
              "speedLevel",
              "targetColor",
              "targetLabel",
            ],
          },
        },
      });

      const parsed = JSON.parse(response.text || "{}");
      safeGame = sanitizeGameConfig(parsed, cleanPrompt);
    } else {
      safeGame = buildSmartFallbackGame(cleanPrompt);
    }

    await gamesCollection.doc(safeGame.id).set(safeGame);
    return res.status(201).json({ game: safeGame });
  } catch (err) {
    console.error("POST /api/generate-game Gemini error, using fallback:", err?.message || err);
    try {
      const fallbackGame = buildSmartFallbackGame(cleanPrompt);
      await gamesCollection.doc(fallbackGame.id).set(fallbackGame);
      return res.status(201).json({ game: fallbackGame, fallback: true });
    } catch (dbErr) {
      console.error("Firestore save error:", dbErr);
      return res.status(500).json({ error: "Firestore-এ গেম সেভ করা যায়নি।" });
    }
  }
});

app.get("/api/games", async (req, res) => {
  try {
    const snapshot = await gamesCollection
      .orderBy("createdAtMs", "desc")
      .limit(50)
      .get();

    const games = snapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    return res.json({ games });
  } catch (err) {
    console.error("GET /api/games error:", err);
    return res.status(500).json({ error: "গেম লিস্ট লোড করা যায়নি।" });
  }
});

app.post("/api/chat", async (req, res) => {
  const { message } = req.body || {};
  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "মেসেজ দিন।" });
  }

  const cleanMsg = message.trim().slice(0, 500);

  try {
    if (!ai) {
      return res.json({
        reply: `আপনি বলেছেন: "${cleanMsg}"। AI Maker থেকে সাপ, লুডু, ডজার বা কালেক্টর গেম তৈরি করে খেলতে পারেন!`,
      });
    }

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: `You are the helpful assistant inside PulseTap Hub, a Telegram mini-app featuring Snake, Ludo Board Race, Dodger, Collector, and 108 Reflex levels. Reply concisely and helpfully in Bengali unless asked otherwise. User: ${cleanMsg}`,
    });

    return res.json({ reply: response.text || "কোনো উত্তর পাওয়া যায়নি।" });
  } catch (err) {
    console.error("POST /api/chat Gemini error:", err?.message || err);
    return res.json({
      reply: "AI সার্ভিস সাময়িকভাবে ব্যস্ত আছে, তবে আপনি Games ও AI Maker ট্যাব থেকে সাপ, লুডু ও অন্যান্য গেম খেলতে পারবেন।",
    });
  }
});

app.all("/api/monetag-postback", async (req, res) => {
  try {
    const payload = {
      ...req.query,
      ...req.body,
      receivedAt: new Date().toISOString(),
    };
    console.log("Monetag Postback received:", payload);

    await db.collection("monetag_postbacks").add(payload);
    return res.status(200).send("OK");
  } catch (err) {
    console.error("Monetag postback error:", err);
    return res.status(200).send("OK");
  }
});

// Telegram Bot Webhook Endpoint
app.post("/api/telegram-webhook", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(200).send("OK");
    const msg = req.body?.message;
    const chatId = msg?.chat?.id;
    const text = (msg?.text || "").trim();

    if (chatId && text) {
      const replyText =
        text === "/start"
          ? "স্বাগতম PulseTap Pro-তে! নিচের বাটন চেপে গেম ড্যাশবোর্ড খুলুন অথবা যেকোনো গেম আইডিয়া লিখুন।"
          : "গেম ড্যাশবোর্ড খুলতে নিচের বাটনে ক্লিক করুন:";

      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: replyText,
          reply_markup: {
            inline_keyboard: [
              [{ text: "🎮 Open PulseTap Pro", web_app: { url: WEB_APP_URL } }],
            ],
          },
        }),
      });
    }
    return res.status(200).send("OK");
  } catch (err) {
    console.error("Telegram webhook error:", err);
    return res.status(200).send("OK");
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
