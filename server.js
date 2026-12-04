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
const usersCollection = db.collection("users");
const marketplaceTasksCollection = db.collection("marketplace_tasks");
const taskSubmissionsCollection = db.collection("task_submissions");
const transactionsCollection = db.collection("transactions");
const jackpotSpinsCollection = db.collection("jackpot_spins");

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const WEB_APP_URL = (process.env.WEB_APP_URL || "https://pulsetap-pro.onrender.com/").trim();

const ALLOWED_MODES = ["snake", "ludo", "dodger", "collector", "tap_reflex"];
const WELCOME_BONUS = 50;

const JACKPOT_SLOTS = [
  { id: "spark", label: "Lucky Spark", points: 10, weight: 45 },
  { id: "silver", label: "Silver Boost", points: 25, weight: 30 },
  { id: "gold", label: "Gold Surge", points: 60, weight: 18 },
  { id: "mega", label: "MEGA JACKPOT", points: 150, weight: 7 },
];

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

function pickWeightedSlot(slots) {
  const totalWeight = slots.reduce((sum, item) => sum + item.weight, 0);
  let r = Math.random() * totalWeight;
  for (const slot of slots) {
    if (r < slot.weight) return slot;
    r -= slot.weight;
  }
  return slots[0];
}

// ইউজার প্রোফাইল ইনিশিয়ালাইজ / লোড
app.post("/api/user/init", async (req, res) => {
  try {
    const { userId, name, username } = req.body || {};
    const safeId = String(userId || "").trim().slice(0, 80);
    if (!safeId) {
      return res.status(400).json({ error: "userId প্রয়োজন।" });
    }

    const userRef = usersCollection.doc(safeId);
    const snap = await userRef.get();

    if (!snap.exists) {
      const newUser = {
        userId: safeId,
        name: String(name || "PulseTap Member").slice(0, 80),
        username: String(username || "").slice(0, 50),
        balance: WELCOME_BONUS,
        tasksCreated: 0,
        tasksCompleted: 0,
        settings: {
          soundEnabled: true,
          hapticsEnabled: true,
          autoOpenMaker: true,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await userRef.set(newUser);
      await transactionsCollection.add({
        userId: safeId,
        type: "welcome_bonus",
        amount: WELCOME_BONUS,
        balanceAfter: WELCOME_BONUS,
        note: "নতুন অ্যাকাউন্ট ওয়েলকাম বোনাস",
        createdAt: new Date().toISOString(),
      });
      return res.json({ user: newUser });
    }

    const existing = snap.data();
    const updated = {
      ...(name ? { name: String(name).slice(0, 80) } : {}),
      ...(username !== undefined ? { username: String(username).slice(0, 50) } : {}),
      updatedAt: new Date().toISOString(),
    };
    await userRef.set(updated, { merge: true });

    const txSnap = await transactionsCollection
      .where("userId", "==", safeId)
      .limit(20)
      .get();

    const transactions = txSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    return res.json({
      user: { ...existing, ...updated },
      transactions,
    });
  } catch (err) {
    console.error("POST /api/user/init error:", err);
    return res.status(500).json({ error: "ইউজার প্রোফাইল লোড করা যায়নি।" });
  }
});

// ইউজার সেটিংস সেভ
app.post("/api/user/settings", async (req, res) => {
  try {
    const { userId, settings } = req.body || {};
    const safeId = String(userId || "").trim();
    if (!safeId || !settings || typeof settings !== "object") {
      return res.status(400).json({ error: "সঠিক তথ্য দিন।" });
    }

    const cleanSettings = {
      soundEnabled: Boolean(settings.soundEnabled),
      hapticsEnabled: Boolean(settings.hapticsEnabled),
      autoOpenMaker: Boolean(settings.autoOpenMaker),
    };

    await usersCollection.doc(safeId).set(
      {
        settings: cleanSettings,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );

    return res.json({ ok: true, settings: cleanSettings });
  } catch (err) {
    console.error("POST /api/user/settings error:", err);
    return res.status(500).json({ error: "সেটিংস সেভ করা যায়নি।" });
  }
});

// মার্কেটপ্লেস টাস্ক লিস্ট
app.get("/api/marketplace/tasks", async (req, res) => {
  try {
    const snap = await marketplaceTasksCollection
      .orderBy("createdAtMs", "desc")
      .limit(50)
      .get();

    const tasks = snap.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    return res.json({ tasks });
  } catch (err) {
    console.error("GET /api/marketplace/tasks error:", err);
    return res.status(500).json({ error: "টাস্ক লিস্ট লোড করা যায়নি।" });
  }
});

// ইউজার/বায়ার নতুন টাস্ক তৈরি করবে
app.post("/api/marketplace/tasks", async (req, res) => {
  try {
    const { creatorId, creatorName, title, description, rewardPerTask, totalSlots } =
      req.body || {};

    const safeCreatorId = String(creatorId || "").trim();
    const safeTitle = String(title || "").trim().slice(0, 80);
    const safeDesc = String(description || "").trim().slice(0, 240);
    const reward = Math.min(500, Math.max(1, Number(rewardPerTask) || 0));
    const slots = Math.min(100, Math.max(1, Number(totalSlots) || 0));

    if (!safeCreatorId || !safeTitle || !reward || !slots) {
      return res.status(400).json({
        error: "টাস্কের শিরোনাম, প্রতি টাস্কের রিওয়ার্ড এবং স্লট সংখ্যা সঠিকভাবে দিন।",
      });
    }

    const totalBudget = reward * slots;
    const creatorRef = usersCollection.doc(safeCreatorId);
    const newTaskRef = marketplaceTasksCollection.doc();

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(creatorRef);
      if (!snap.exists) throw new Error("USER_NOT_FOUND");

      const userData = snap.data();
      const currentBalance = Number(userData?.balance) || 0;
      if (currentBalance < totalBudget) {
        throw new Error("INSUFFICIENT_BALANCE");
      }

      const nextBalance = currentBalance - totalBudget;
      const nextCreatedCount = (Number(userData?.tasksCreated) || 0) + 1;

      const taskDoc = {
        id: newTaskRef.id,
        creatorId: safeCreatorId,
        creatorName: String(creatorName || userData?.name || "Buyer").slice(0, 60),
        title: safeTitle,
        description: safeDesc || "নির্দেশনা অনুযায়ী কাজটি সম্পন্ন করুন।",
        rewardPerTask: reward,
        totalSlots: slots,
        remainingSlots: slots,
        lockedBudget: totalBudget,
        status: "active",
        createdAtMs: Date.now(),
        createdAt: new Date().toISOString(),
      };

      tx.set(
        creatorRef,
        {
          balance: nextBalance,
          tasksCreated: nextCreatedCount,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      tx.set(newTaskRef, taskDoc);
      tx.set(transactionsCollection.doc(), {
        userId: safeCreatorId,
        type: "task_create_escrow",
        taskId: newTaskRef.id,
        amount: -totalBudget,
        balanceAfter: nextBalance,
        note: `টাস্ক তৈরি: ${safeTitle}`,
        createdAt: new Date().toISOString(),
      });

      return { task: taskDoc, balance: nextBalance, tasksCreated: nextCreatedCount };
    });

    return res.status(201).json({ ok: true, ...result });
  } catch (err) {
    if (err?.message === "USER_NOT_FOUND") {
      return res.status(404).json({ error: "ইউজার অ্যাকাউন্ট পাওয়া যায়নি।" });
    }
    if (err?.message === "INSUFFICIENT_BALANCE") {
      return res.status(400).json({ error: "এই বাজেটের জন্য পর্যাপ্ত ব্যালেন্স নেই।" });
    }
    console.error("POST /api/marketplace/tasks error:", err);
    return res.status(500).json({ error: "টাস্ক তৈরি করা যায়নি।" });
  }
});

// অন্য ইউজার টাস্ক সম্পন্ন করে রিওয়ার্ড ক্লেইম করবে
app.post("/api/marketplace/tasks/:taskId/claim", async (req, res) => {
  try {
    const taskId = String(req.params.taskId || "").trim();
    const { workerId, workerName, proofText } = req.body || {};
    const safeWorkerId = String(workerId || "").trim();

    if (!taskId || !safeWorkerId) {
      return res.status(400).json({ error: "taskId এবং workerId প্রয়োজন।" });
    }

    const taskRef = marketplaceTasksCollection.doc(taskId);
    const workerRef = usersCollection.doc(safeWorkerId);
    const submissionId = `${taskId}_${safeWorkerId}`;
    const submissionRef = taskSubmissionsCollection.doc(submissionId);

    const result = await db.runTransaction(async (tx) => {
      const [taskSnap, workerSnap, subSnap] = await Promise.all([
        tx.get(taskRef),
        tx.get(workerRef),
        tx.get(submissionRef),
      ]);

      if (!taskSnap.exists) throw new Error("TASK_NOT_FOUND");
      if (!workerSnap.exists) throw new Error("WORKER_NOT_FOUND");
      if (subSnap.exists) throw new Error("ALREADY_CLAIMED");

      const taskData = taskSnap.data();
      if (taskData.creatorId === safeWorkerId) {
        throw new Error("SELF_CLAIM_NOT_ALLOWED");
      }
      if (taskData.status !== "active" || (Number(taskData.remainingSlots) || 0) <= 0) {
        throw new Error("NO_SLOTS_LEFT");
      }

      const reward = Number(taskData.rewardPerTask) || 0;
      const nextSlots = Number(taskData.remainingSlots) - 1;
      const nextStatus = nextSlots <= 0 ? "completed" : "active";
      const workerData = workerSnap.data();
      const currentBalance = Number(workerData?.balance) || 0;
      const nextBalance = currentBalance + reward;
      const nextCompletedCount = (Number(workerData?.tasksCompleted) || 0) + 1;

      tx.set(
        taskRef,
        {
          remainingSlots: nextSlots,
          status: nextStatus,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(
        workerRef,
        {
          balance: nextBalance,
          tasksCompleted: nextCompletedCount,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(submissionRef, {
        taskId,
        workerId: safeWorkerId,
        workerName: String(workerName || workerData?.name || "Member").slice(0, 60),
        proofText: String(proofText || "Completed").slice(0, 200),
        rewardEarned: reward,
        status: "approved",
        createdAt: new Date().toISOString(),
      });

      tx.set(transactionsCollection.doc(), {
        userId: safeWorkerId,
        type: "task_reward",
        taskId,
        amount: reward,
        balanceAfter: nextBalance,
        note: `টাস্ক রিওয়ার্ড: ${taskData.title}`,
        createdAt: new Date().toISOString(),
      });

      return {
        rewardEarned: reward,
        balance: nextBalance,
        tasksCompleted: nextCompletedCount,
        remainingSlots: nextSlots,
        status: nextStatus,
      };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    const map = {
      TASK_NOT_FOUND: [404, "টাস্কটি পাওয়া যায়নি।"],
      WORKER_NOT_FOUND: [404, "ইউজার প্রোফাইল পাওয়া যায়নি।"],
      ALREADY_CLAIMED: [400, "আপনি ইতিমধ্যে এই টাস্কটি সম্পন্ন করেছেন।"],
      SELF_CLAIM_NOT_ALLOWED: [400, "নিজের তৈরি টাস্ক থেকে নিজে রিওয়ার্ড নেওয়া যাবে না।"],
      NO_SLOTS_LEFT: [400, "এই টাস্কের সব স্লট শেষ হয়ে গেছে।"],
    };
    if (err?.message && map[err.message]) {
      const [code, message] = map[err.message];
      return res.status(code).json({ error: message });
    }
    console.error("POST /api/marketplace/tasks/:taskId/claim error:", err);
    return res.status(500).json({ error: "টাস্ক ক্লেইম করা যায়নি।" });
  }
});

// Jackpot Spin
app.post("/api/jackpot/spin", async (req, res) => {
  try {
    const { userId } = req.body || {};
    const safeUserId = String(userId || "").trim();
    if (!safeUserId) {
      return res.status(400).json({ error: "userId প্রয়োজন।" });
    }

    const userRef = usersCollection.doc(safeUserId);
    const won = pickWeightedSlot(JACKPOT_SLOTS);

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) throw new Error("USER_NOT_FOUND");

      const currentBalance = Number(snap.data()?.balance) || 0;
      const nextBalance = currentBalance + won.points;

      tx.set(
        userRef,
        {
          balance: nextBalance,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(jackpotSpinsCollection.doc(), {
        userId: safeUserId,
        slotId: won.id,
        label: won.label,
        points: won.points,
        createdAt: new Date().toISOString(),
      });

      tx.set(transactionsCollection.doc(), {
        userId: safeUserId,
        type: "jackpot_win",
        amount: won.points,
        balanceAfter: nextBalance,
        note: `জ্যাকপট: ${won.label}`,
        createdAt: new Date().toISOString(),
      });

      return { reward: won, balance: nextBalance };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    if (err?.message === "USER_NOT_FOUND") {
      return res.status(404).json({ error: "ইউজার প্রোফাইল পাওয়া যায়নি।" });
    }
    console.error("POST /api/jackpot/spin error:", err);
    return res.status(500).json({ error: "জ্যাকপট স্পিন করা যায়নি।" });
  }
});

// AI Game Maker
app.post("/api/generate-game", async (req, res) => {
  const { prompt } = req.body || {};
  if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
    return res.status(400).json({ error: "গেমের একটি প্রম্পট দিন।" });
  }

  const cleanPrompt = prompt.trim().slice(0, 400);

  try {
    let safeGame;

    if (ai) {
      const response = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: `You are a game designer for PulseTap Pro. Analyze the user prompt: "${cleanPrompt}".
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

// গেম লিস্ট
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

// AI Chat -> রেডি-টু-ইউজ গেম প্রম্পট তৈরি
app.post("/api/chat", async (req, res) => {
  const { message } = req.body || {};
  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "মেসেজ দিন।" });
  }

  const cleanMsg = message.trim().slice(0, 500);

  try {
    if (!ai) {
      const promptOut = `"${cleanMsg}" এর ওপর ভিত্তি করে একটি রোমাঞ্চকর গেম তৈরি করুন যেখানে বোনাস পয়েন্ট, ধাপে ধাপে বাড়তি গতি এবং স্পষ্ট লক্ষ্য থাকবে।`;
      return res.json({
        reply: `আপনার আইডিয়া থেকে এই প্রম্পটটি তৈরি করা হয়েছে:\n\n${promptOut}`,
        generatedPrompt: promptOut,
      });
    }

    const response = await ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: `You are a game prompt architect for PulseTap Pro (modes: snake, ludo, dodger, collector, tap_reflex).
The user says: "${cleanMsg}".
Reply in clear Bengali:
1) Give a short helpful note on the game idea.
2) Then output a clean, ready-to-use game prompt that the user can send directly into AI Game Maker, including game type, theme/mood, pace, and reward/scoring rules.`,
    });

    const textOut = response.text || "";
    return res.json({
      reply: textOut || "কোনো উত্তর পাওয়া যায়নি।",
      generatedPrompt: textOut,
    });
  } catch (err) {
    console.error("POST /api/chat Gemini error:", err?.message || err);
    const fallbackPrompt = `"${cleanMsg}" অনুযায়ী একটি প্রফেশনাল গেম তৈরি করুন যেখানে স্কোর বাড়ার সাথে চ্যালেঞ্জ বাড়ে এবং বোনাস পয়েন্ট পাওয়া যায়।`;
    return res.json({
      reply: `AI চ্যাট সাময়িকভাবে ব্যস্ত, তবে আপনার জন্য এই প্রম্পটটি তৈরি করা হলো:\n\n${fallbackPrompt}`,
      generatedPrompt: fallbackPrompt,
    });
  }
});

// Monetag Postback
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

// Telegram Webhook
app.post("/api/telegram-webhook", async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(200).send("OK");
    const msg = req.body?.message;
    const chatId = msg?.chat?.id;
    const text = (msg?.text || "").trim();

    if (chatId && text) {
      const replyText =
        text === "/start"
          ? "স্বাগতম PulseTap Pro-তে! এখানে পাবেন মাইক্রো-টাস্ক মার্কেটপ্লেস, গেমস, AI গেম মেকার, AI চ্যাট এবং জ্যাকপট। নিচের বাটন চেপে অ্যাপ খুলুন:"
          : "PulseTap Pro খুলতে নিচের বাটনে ক্লিক করুন:";

      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: replyText,
          reply_markup: {
            inline_keyboard: [
              [{ text: "🚀 Open PulseTap Pro", web_app: { url: WEB_APP_URL } }],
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
