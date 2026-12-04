import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import crypto from "crypto";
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
const sessionsCollection = db.collection("sessions");
const marketplaceTasksCollection = db.collection("marketplace_tasks");
const taskSubmissionsCollection = db.collection("task_submissions");
const transactionsCollection = db.collection("transactions");
const jackpotSpinsCollection = db.collection("jackpot_spins");
const depositsCollection = db.collection("deposits");
const withdrawalsCollection = db.collection("withdrawals");

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;
const GEMINI_MODEL = "gemini-3.5-flash-lite";

const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const WEB_APP_URL = (process.env.WEB_APP_URL || "https://pulsetap-pro.onrender.com/").trim();

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

const ALLOWED_MODES = ["snake", "ludo", "dodger", "collector", "tap_reflex"];
const ALLOWED_ROLES = ["user", "buyer"];
const ALLOWED_CURRENCIES = ["USD", "BTC", "USDT", "EUR"];
const ALLOWED_METHODS = [
  "Bitcoin (BTC)",
  "USD Card / Stripe",
  "PayPal",
  "USDT (TRC20/ERC20)",
  "International Wire / Wise",
];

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

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash = "") {
  const [salt, originalHex] = String(storedHash).split(":");
  if (!salt || !originalHex) return false;
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function sanitizeUserResponse(u = {}) {
  const { passwordHash, ...safeUser } = u;
  return safeUser;
}

function isAdminUser(user) {
  if (!user) return false;
  if (user.role === "admin") return true;
  if (user.email && ADMIN_EMAILS.includes(String(user.email).toLowerCase())) return true;
  return false;
}

async function getAuthenticatedUser(req) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) return null;

  const sessionSnap = await sessionsCollection.doc(token).get();
  if (!sessionSnap.exists) return null;

  const sessionData = sessionSnap.data();
  if (!sessionData?.userId) return null;

  const userRef = usersCollection.doc(sessionData.userId);
  const userSnap = await userRef.get();
  if (!userSnap.exists) return null;

  const rawUser = userSnap.data();
  const effectiveRole = isAdminUser(rawUser) ? "admin" : rawUser.role || "user";

  return {
    token,
    userRef,
    user: { ...rawUser, role: effectiveRole },
  };
}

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

// ---------- AUTH ROUTES ----------

app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, password, role } = req.body || {};
    const cleanName = String(name || "").trim().slice(0, 80);
    const cleanEmail = String(email || "").trim().toLowerCase().slice(0, 120);
    const cleanPassword = String(password || "");
    const cleanRole = ALLOWED_ROLES.includes(role) ? role : "user";

    if (!cleanName || !cleanEmail || cleanPassword.length < 6) {
      return res.status(400).json({
        error: "নাম, বৈধ ইমেইল এবং কমপক্ষে ৬ অক্ষরের পাসওয়ার্ড দিন।",
      });
    }

    const existing = await usersCollection.where("email", "==", cleanEmail).limit(1).get();
    if (!existing.empty) {
      return res.status(409).json({ error: "এই ইমেইল দিয়ে ইতিমধ্যে অ্যাকাউন্ট খোলা আছে।" });
    }

    const userId = `acc_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const token = crypto.randomBytes(24).toString("hex");
    const assignedRole = ADMIN_EMAILS.includes(cleanEmail) ? "admin" : cleanRole;

    const userDoc = {
      userId,
      name: cleanName,
      email: cleanEmail,
      role: assignedRole,
      passwordHash: hashPassword(cleanPassword),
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

    await usersCollection.doc(userId).set(userDoc);
    await sessionsCollection.doc(token).set({
      userId,
      createdAt: new Date().toISOString(),
    });

    await transactionsCollection.add({
      userId,
      type: "welcome_bonus",
      amount: WELCOME_BONUS,
      balanceAfter: WELCOME_BONUS,
      note: `নতুন ${assignedRole.toUpperCase()} অ্যাকাউন্ট ওয়েলকাম বোনাস`,
      createdAt: new Date().toISOString(),
    });

    return res.status(201).json({
      ok: true,
      token,
      user: sanitizeUserResponse(userDoc),
    });
  } catch (err) {
    console.error("POST /api/auth/register error:", err);
    return res.status(500).json({ error: "অ্যাকাউন্ট রেজিস্ট্রি করা যায়নি।" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    const cleanPassword = String(password || "");

    if (!cleanEmail || !cleanPassword) {
      return res.status(400).json({ error: "ইমেইল এবং পাসওয়ার্ড দিন।" });
    }

    const snap = await usersCollection.where("email", "==", cleanEmail).limit(1).get();
    if (snap.empty) {
      return res.status(401).json({ error: "ইমেইল বা পাসওয়ার্ড সঠিক নয়।" });
    }

    const userData = snap.docs[0].data();
    if (!verifyPassword(cleanPassword, userData.passwordHash)) {
      return res.status(401).json({ error: "ইমেইল বা পাসওয়ার্ড সঠিক নয়।" });
    }

    const token = crypto.randomBytes(24).toString("hex");
    await sessionsCollection.doc(token).set({
      userId: userData.userId,
      createdAt: new Date().toISOString(),
    });

    const effectiveRole = isAdminUser(userData) ? "admin" : userData.role || "user";

    return res.json({
      ok: true,
      token,
      user: sanitizeUserResponse({ ...userData, role: effectiveRole }),
    });
  } catch (err) {
    console.error("POST /api/auth/login error:", err);
    return res.status(500).json({ error: "লগইন করা যায়নি।" });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (auth?.token) {
      await sessionsCollection.doc(auth.token).delete();
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error("POST /api/auth/logout error:", err);
    return res.status(500).json({ error: "লগআউট করা যায়নি।" });
  }
});

app.get("/api/auth/me", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "লগইন করা নেই।" });
    }

    const [txSnap, depSnap, wdSnap] = await Promise.all([
      transactionsCollection.where("userId", "==", auth.user.userId).limit(25).get(),
      depositsCollection.where("userId", "==", auth.user.userId).limit(20).get(),
      withdrawalsCollection.where("userId", "==", auth.user.userId).limit(20).get(),
    ]);

    const transactions = txSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const deposits = depSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const withdrawals = wdSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    return res.json({
      ok: true,
      user: sanitizeUserResponse(auth.user),
      transactions,
      deposits,
      withdrawals,
    });
  } catch (err) {
    console.error("GET /api/auth/me error:", err);
    return res.status(500).json({ error: "প্রোফাইল তথ্য লোড করা যায়নি।" });
  }
});

// ---------- SETTINGS & WALLET (PENDING DEPOSIT + WITHDRAW) ----------

app.post("/api/user/settings", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "আগে লগইন করুন।" });
    }

    const { settings } = req.body || {};
    const cleanSettings = {
      soundEnabled: Boolean(settings?.soundEnabled),
      hapticsEnabled: Boolean(settings?.hapticsEnabled),
      autoOpenMaker: Boolean(settings?.autoOpenMaker),
    };

    await auth.userRef.set(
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

// ডিপোজিট রিকোয়েস্ট -> সবসময় "pending" স্ট্যাটাসে সেভ হবে (Admin Approve করলে ব্যালেন্সে যোগ হবে)
app.post("/api/wallet/deposit/request", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "ডিপোজিট করতে আগে লগইন করুন।" });
    }

    const { amount, currency, method, paymentRef } = req.body || {};
    const numAmount = Number(amount);
    const cleanCurrency = ALLOWED_CURRENCIES.includes(String(currency || "").toUpperCase())
      ? String(currency).toUpperCase()
      : "USD";
    const cleanMethod = ALLOWED_METHODS.includes(method) ? method : "Bitcoin (BTC)";
    const cleanRef = String(paymentRef || "").trim().slice(0, 140);

    if (!numAmount || numAmount <= 0 || numAmount > 1000000) {
      return res.status(400).json({ error: "সঠিক ডিপোজিট অ্যামাউন্ট দিন।" });
    }
    if (!cleanRef) {
      return res.status(400).json({ error: "TxID / Wallet / Payment রেফারেন্স দিন।" });
    }

    const depRef = depositsCollection.doc();
    const depositDoc = {
      id: depRef.id,
      userId: auth.user.userId,
      userName: auth.user.name || "Member",
      userEmail: auth.user.email || "",
      userRole: auth.user.role || "user",
      amount: numAmount,
      currency: cleanCurrency,
      method: cleanMethod,
      paymentRef: cleanRef,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    await depRef.set(depositDoc);

    return res.status(201).json({
      ok: true,
      message: "ডিপোজিট রিকোয়েস্ট Pending অবস্থায় জমা হয়েছে। অ্যাডমিন অনুমোদন করলে ব্যালেন্সে যোগ হবে।",
      deposit: depositDoc,
    });
  } catch (err) {
    console.error("POST /api/wallet/deposit/request error:", err);
    return res.status(500).json({ error: "ডিপোজিট রিকোয়েস্ট জমা দেওয়া যায়নি।" });
  }
});

// উইথড্র রিকোয়েস্ট -> ব্যালেন্স হোল্ড করে "pending" স্ট্যাটাসে সেভ হবে
app.post("/api/wallet/withdraw", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "উইথড্র করতে আগে লগইন করুন।" });
    }

    const { amount, currency, method, destination } = req.body || {};
    const amt = Number(amount);
    const cleanCurrency = ALLOWED_CURRENCIES.includes(String(currency || "").toUpperCase())
      ? String(currency).toUpperCase()
      : "USD";
    const cleanMethod = ALLOWED_METHODS.includes(method) ? method : "Bitcoin (BTC)";
    const cleanDest = String(destination || "").trim().slice(0, 140);

    if (!amt || amt <= 0 || !cleanDest) {
      return res.status(400).json({ error: "উইথড্র অ্যামাউন্ট এবং রিসিভিং অ্যাড্রেস/নম্বর দিন।" });
    }

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(auth.userRef);
      const currentBalance = Number(snap.data()?.balance) || 0;
      if (currentBalance < amt) {
        throw new Error("INSUFFICIENT_BALANCE");
      }

      const nextBalance = currentBalance - amt;
      const wdRef = withdrawalsCollection.doc();

      tx.set(
        auth.userRef,
        {
          balance: nextBalance,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(wdRef, {
        id: wdRef.id,
        userId: auth.user.userId,
        userName: auth.user.name || "Member",
        userEmail: auth.user.email || "",
        userRole: auth.user.role || "user",
        amount: amt,
        currency: cleanCurrency,
        method: cleanMethod,
        destination: cleanDest,
        status: "pending",
        createdAt: new Date().toISOString(),
      });

      tx.set(transactionsCollection.doc(), {
        userId: auth.user.userId,
        type: "withdraw_pending",
        amount: -amt,
        balanceAfter: nextBalance,
        note: `উইথড্র রিকোয়েস্ট (${cleanMethod} · ${amt} ${cleanCurrency})`,
        createdAt: new Date().toISOString(),
      });

      return { balance: nextBalance, withdrawalId: wdRef.id };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    if (err?.message === "INSUFFICIENT_BALANCE") {
      return res.status(400).json({ error: "উইথড্র করার মতো পর্যাপ্ত ব্যালেন্স নেই।" });
    }
    console.error("POST /api/wallet/withdraw error:", err);
    return res.status(500).json({ error: "উইথড্র রিকোয়েস্ট করা যায়নি।" });
  }
});

// ---------- ADMIN DASHBOARD ROUTES ----------

app.get("/api/admin/overview", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth || auth.user.role !== "admin") {
      return res.status(403).json({ error: "শুধুমাত্র অ্যাডমিন এই ড্যাশবোর্ড দেখতে পারবেন।" });
    }

    const [depSnap, wdSnap, usersSnap, tasksSnap] = await Promise.all([
      depositsCollection.limit(100).get(),
      withdrawalsCollection.limit(100).get(),
      usersCollection.limit(100).get(),
      marketplaceTasksCollection.limit(100).get(),
    ]);

    const deposits = depSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const withdrawals = wdSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const users = usersSnap.docs.map((d) => sanitizeUserResponse(d.data()));
    const tasks = tasksSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

    return res.json({
      ok: true,
      stats: {
        totalUsers: users.length,
        totalBuyers: users.filter((u) => u.role === "buyer").length,
        totalTasks: tasks.length,
        pendingDeposits: deposits.filter((x) => x.status === "pending").length,
        pendingWithdrawals: withdrawals.filter((x) => x.status === "pending").length,
      },
      deposits,
      withdrawals,
      users,
    });
  } catch (err) {
    console.error("GET /api/admin/overview error:", err);
    return res.status(500).json({ error: "অ্যাডমিন ওভারভিউ লোড করা যায়নি।" });
  }
});

app.post("/api/admin/deposits/:depositId/review", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth || auth.user.role !== "admin") {
      return res.status(403).json({ error: "অ্যাডমিন অনুমতি প্রয়োজন।" });
    }

    const depositId = String(req.params.depositId || "").trim();
    const action = req.body?.action === "approve" ? "approve" : "reject";
    const creditAmount = Math.min(1000000, Math.max(0, Number(req.body?.creditAmount) || 0));

    const depRef = depositsCollection.doc(depositId);

    const result = await db.runTransaction(async (tx) => {
      const depSnap = await tx.get(depRef);
      if (!depSnap.exists) throw new Error("DEPOSIT_NOT_FOUND");

      const depData = depSnap.data();
      if (depData.status !== "pending") throw new Error("ALREADY_REVIEWED");

      if (action === "reject") {
        tx.set(
          depRef,
          {
            status: "rejected",
            reviewedBy: auth.user.email,
            reviewedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        return { status: "rejected" };
      }

      const finalCredit = creditAmount > 0 ? creditAmount : Number(depData.amount) || 0;
      const targetUserRef = usersCollection.doc(depData.userId);
      const userSnap = await tx.get(targetUserRef);
      if (!userSnap.exists) throw new Error("USER_NOT_FOUND");

      const currentBal = Number(userSnap.data()?.balance) || 0;
      const nextBal = currentBal + finalCredit;

      tx.set(
        targetUserRef,
        {
          balance: nextBal,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(
        depRef,
        {
          status: "approved",
          creditedAmount: finalCredit,
          reviewedBy: auth.user.email,
          reviewedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(transactionsCollection.doc(), {
        userId: depData.userId,
        type: "deposit_approved",
        amount: finalCredit,
        balanceAfter: nextBal,
        note: `ডিপোজিট অনুমোদিত (${depData.method} · ${depData.amount} ${depData.currency})`,
        createdAt: new Date().toISOString(),
      });

      return { status: "approved", creditedAmount: finalCredit, nextBalance: nextBal };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    const errMap = {
      DEPOSIT_NOT_FOUND: [404, "ডিপোজিট রিকোয়েস্ট পাওয়া যায়নি।"],
      ALREADY_REVIEWED: [400, "এই ডিপোজিট ইতিমধ্যে রিভিউ করা হয়েছে।"],
      USER_NOT_FOUND: [404, "ইউজারের অ্যাকাউন্ট পাওয়া যায়নি।"],
    };
    if (err?.message && errMap[err.message]) {
      const [code, msg] = errMap[err.message];
      return res.status(code).json({ error: msg });
    }
    console.error("POST /api/admin/deposits/:depositId/review error:", err);
    return res.status(500).json({ error: "ডিপোজিট রিভিউ করা যায়নি।" });
  }
});

app.post("/api/admin/withdrawals/:withdrawalId/review", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth || auth.user.role !== "admin") {
      return res.status(403).json({ error: "অ্যাডমিন অনুমতি প্রয়োজন।" });
    }

    const withdrawalId = String(req.params.withdrawalId || "").trim();
    const action = req.body?.action === "approve" ? "approve" : "reject";
    const wdRef = withdrawalsCollection.doc(withdrawalId);

    const result = await db.runTransaction(async (tx) => {
      const wdSnap = await tx.get(wdRef);
      if (!wdSnap.exists) throw new Error("WITHDRAWAL_NOT_FOUND");

      const wdData = wdSnap.data();
      if (wdData.status !== "pending") throw new Error("ALREADY_REVIEWED");

      if (action === "approve") {
        tx.set(
          wdRef,
          {
            status: "paid",
            reviewedBy: auth.user.email,
            reviewedAt: new Date().toISOString(),
          },
          { merge: true }
        );
        return { status: "paid" };
      }

      const refundAmount = Number(wdData.amount) || 0;
      const targetUserRef = usersCollection.doc(wdData.userId);
      const userSnap = await tx.get(targetUserRef);
      if (!userSnap.exists) throw new Error("USER_NOT_FOUND");

      const currentBal = Number(userSnap.data()?.balance) || 0;
      const nextBal = currentBal + refundAmount;

      tx.set(
        targetUserRef,
        {
          balance: nextBal,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(
        wdRef,
        {
          status: "rejected",
          reviewedBy: auth.user.email,
          reviewedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(transactionsCollection.doc(), {
        userId: wdData.userId,
        type: "withdraw_refunded",
        amount: refundAmount,
        balanceAfter: nextBal,
        note: `উইথড্র রিজেক্ট ও ব্যালেন্স ফেরত (${wdData.method})`,
        createdAt: new Date().toISOString(),
      });

      return { status: "rejected", refunded: refundAmount, nextBalance: nextBal };
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    const errMap = {
      WITHDRAWAL_NOT_FOUND: [404, "উইথড্র রিকোয়েস্ট পাওয়া যায়নি।"],
      ALREADY_REVIEWED: [400, "এই উইথড্র ইতিমধ্যে রিভিউ করা হয়েছে।"],
      USER_NOT_FOUND: [404, "ইউজারের অ্যাকাউন্ট পাওয়া যায়নি।"],
    };
    if (err?.message && errMap[err.message]) {
      const [code, msg] = errMap[err.message];
      return res.status(code).json({ error: msg });
    }
    console.error("POST /api/admin/withdrawals/:withdrawalId/review error:", err);
    return res.status(500).json({ error: "উইথড্র রিভিউ করা যায়নি।" });
  }
});

// ---------- MARKETPLACE TASKS (CREATE + CLAIM) ----------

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

app.post("/api/marketplace/tasks", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "টাস্ক তৈরি করতে আগে লগইন করুন।" });
    }

    const { title, description, rewardPerTask, totalSlots } = req.body || {};
    const safeTitle = String(title || "").trim().slice(0, 80);
    const safeDesc = String(description || "").trim().slice(0, 240);
    const reward = Math.min(500, Math.max(1, Number(rewardPerTask) || 0));
    const slots = Math.min(100, Math.max(1, Number(totalSlots) || 0));

    if (!safeTitle || !reward || !slots) {
      return res.status(400).json({
        error: "টাস্কের শিরোনাম, প্রতি টাস্কের রিওয়ার্ড এবং স্লট সংখ্যা সঠিকভাবে দিন।",
      });
    }

    const totalBudget = reward * slots;
    const newTaskRef = marketplaceTasksCollection.doc();

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(auth.userRef);
      const userData = snap.data();
      const currentBalance = Number(userData?.balance) || 0;
      if (currentBalance < totalBudget) {
        throw new Error("INSUFFICIENT_BALANCE");
      }

      const nextBalance = currentBalance - totalBudget;
      const nextCreatedCount = (Number(userData?.tasksCreated) || 0) + 1;

      const taskDoc = {
        id: newTaskRef.id,
        creatorId: auth.user.userId,
        creatorName: userData?.name || "Buyer",
        creatorRole: userData?.role || "buyer",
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
        auth.userRef,
        {
          balance: nextBalance,
          tasksCreated: nextCreatedCount,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      tx.set(newTaskRef, taskDoc);
      tx.set(transactionsCollection.doc(), {
        userId: auth.user.userId,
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
    if (err?.message === "INSUFFICIENT_BALANCE") {
      return res.status(400).json({ error: "এই বাজেটের জন্য পর্যাপ্ত ব্যালেন্স নেই।" });
    }
    console.error("POST /api/marketplace/tasks error:", err);
    return res.status(500).json({ error: "টাস্ক তৈরি করা যায়নি।" });
  }
});

app.post("/api/marketplace/tasks/:taskId/claim", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "টাস্ক ক্লেইম করতে আগে লগইন করুন।" });
    }

    const taskId = String(req.params.taskId || "").trim();
    const { proofText } = req.body || {};
    const safeWorkerId = auth.user.userId;

    const taskRef = marketplaceTasksCollection.doc(taskId);
    const submissionId = `${taskId}_${safeWorkerId}`;
    const submissionRef = taskSubmissionsCollection.doc(submissionId);

    const result = await db.runTransaction(async (tx) => {
      const [taskSnap, workerSnap, subSnap] = await Promise.all([
        tx.get(taskRef),
        tx.get(auth.userRef),
        tx.get(submissionRef),
      ]);

      if (!taskSnap.exists) throw new Error("TASK_NOT_FOUND");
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
        auth.userRef,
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
        workerName: workerData?.name || "User",
        proofText: String(proofText || "Completed task").slice(0, 200),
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

// ---------- JACKPOT ----------

app.post("/api/jackpot/spin", async (req, res) => {
  try {
    const auth = await getAuthenticatedUser(req);
    if (!auth) {
      return res.status(401).json({ error: "জ্যাকপট স্পিন করতে আগে লগইন করুন।" });
    }

    const won = pickWeightedSlot(JACKPOT_SLOTS);

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(auth.userRef);
      const currentBalance = Number(snap.data()?.balance) || 0;
      const nextBalance = currentBalance + won.points;

      tx.set(
        auth.userRef,
        {
          balance: nextBalance,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      tx.set(jackpotSpinsCollection.doc(), {
        userId: auth.user.userId,
        slotId: won.id,
        label: won.label,
        points: won.points,
        createdAt: new Date().toISOString(),
      });

      tx.set(transactionsCollection.doc(), {
        userId: auth.user.userId,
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
    console.error("POST /api/jackpot/spin error:", err);
    return res.status(500).json({ error: "জ্যাকপট স্পিন করা যায়নি।" });
  }
});

// ---------- AI GAME MAKER, GAMES & AI CHAT ----------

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
    console.error("POST /api/generate-game error, using fallback:", err?.message || err);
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
2) Then provide a clean, ready-to-use game prompt that can be sent directly into AI Game Maker, including game type, visual vibe, pace, and scoring/reward rules.`,
    });

    const textOut = response.text || "";
    return res.json({
      reply: textOut || "কোনো উত্তর পাওয়া যায়নি।",
      generatedPrompt: textOut,
    });
  } catch (err) {
    console.error("POST /api/chat error:", err?.message || err);
    const fallbackPrompt = `"${cleanMsg}" অনুযায়ী একটি প্রফেশনাল গেম তৈরি করুন যেখানে স্কোর বাড়ার সাথে চ্যালেঞ্জ বাড়ে এবং বোনাস পয়েন্ট পাওয়া যায়।`;
    return res.json({
      reply: `AI চ্যাট সাময়িকভাবে ব্যস্ত, তবে আপনার জন্য এই প্রম্পটটি তৈরি করা হলো:\n\n${fallbackPrompt}`,
      generatedPrompt: fallbackPrompt,
    });
  }
});

// ---------- MONETAG & TELEGRAM WEBHOOK ----------

app.all("/api/monetag-postback", async (req, res) => {
  try {
    const payload = {
      ...req.query,
      ...req.body,
      receivedAt: new Date().toISOString(),
    };
    await db.collection("monetag_postbacks").add(payload);
    return res.status(200).send("OK");
  } catch (err) {
    console.error("Monetag postback error:", err);
    return res.status(200).send("OK");
  }
});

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
