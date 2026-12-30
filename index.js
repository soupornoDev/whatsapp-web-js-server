const fs = require("fs");
const path = require("path");
const http = require("http");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const qrImage = require("qr-image");
const nodemailer = require("nodemailer");
const qrcode = require("qrcode-terminal");
const ytSearch = require("yt-search");

const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const downloadMp3 = require("./bot-src/download-mp3");

// ==========================================
// CONFIG
// ==========================================

const botName = (process.env.BOT_NAME || "WhatsApp Music Bot").trim();

const emailUser = (
  process.env.EMAIL_USER ||
  process.env.GMAIL_USER ||
  ""
).trim();

const emailPass = (
  process.env.EMAIL_PASS ||
  process.env.GMAIL_APP_PASSWORD ||
  ""
).replace(/["'\s]/g, "");

const emailTo = (
  process.env.EMAIL_TO ||
  process.env.TO_EMAIL ||
  emailUser
).trim();

const PORT = Number.parseInt(process.env.PORT, 10) || 3000;
const MAX_DURATION_SECONDS = 15 * 60;
const MAX_FILE_SIZE_MB = 20;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

let currentQr = null;
let isClientReady = false;
const startTime = Date.now();

// Persistent session folder (mount a Render Disk at DATA_PATH to keep QR login across restarts)
const authDataPath =
  process.env.DATA_PATH ||
  process.env.SESSION_DIR ||
  path.join(__dirname, ".wwebjs_auth");

const findChromePath = () => {
  const envCandidates = [
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH,
  ];
  for (const p of envCandidates) {
    if (p && fs.existsSync(p)) return p;
  }

  const candidatePaths =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          path.join(
            process.env.LOCALAPPDATA || "",
            "Google\\Chrome\\Application\\chrome.exe"
          ),
        ]
      : [
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
        ];

  for (const p of candidatePaths) {
    if (p && fs.existsSync(p)) return p;
  }

  return undefined;
};

const safeReact = async (msg, emoji) => {
  try {
    if (msg && typeof msg.react === "function") {
      await msg.react(emoji);
    }
  } catch {
    // Ignore reaction errors
  }
};

const escapeHtml = (str = "") =>
  String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// ==========================================
// HTTP SERVER (RENDER HEALTH CHECK & WEB QR)
// ==========================================

const server = http.createServer((req, res) => {
  const url = req.url ? req.url.split("?")[0] : "/";

  if (url === "/" || url === "/health") {
    const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
    const hours = Math.floor(uptimeSec / 3600);
    const minutes = Math.floor((uptimeSec % 3600) / 60);
    const seconds = uptimeSec % 60;

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });

    return res.end(
      JSON.stringify({
        status: "ok",
        bot: botName,
        whatsappStatus: isClientReady
          ? "ready"
          : currentQr
          ? "waiting_for_qr"
          : "initializing",
        uptime: `${hours}h ${minutes}m ${seconds}s`,
        hasQr: Boolean(currentQr),
        qrUrl: currentQr ? "/qr" : null,
      })
    );
  }

  if (url === "/qr.png") {
    if (!currentQr) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("QR Code not available or client is already authenticated.");
    }
    try {
      const qrPngBuffer = qrImage.imageSync(currentQr, { type: "png" });
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      });
      return res.end(qrPngBuffer);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain" });
      return res.end("Error generating QR image");
    }
  }

  if (url === "/qr") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    });

    const safeBotName = escapeHtml(botName);

    if (isClientReady) {
      return res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${safeBotName} - Online</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#fff;text-align:center}.card{background:#1e293b;padding:2.5rem 2rem;border-radius:16px;max-width:420px;width:90%}h1{color:#22c55e;margin:0 0 1rem}p{color:#94a3b8}</style>
</head><body><div class="card"><h1>✅ Bot Online</h1><p><strong>${safeBotName}</strong> is authenticated and listening.</p></div></body></html>`);
    }

    if (currentQr) {
      return res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${safeBotName} - Scan QR</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="20">
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#fff;text-align:center}.card{background:#1e293b;padding:2rem;border-radius:16px;max-width:420px;width:90%}h1{color:#38bdf8;margin:0 0 .5rem}p{color:#94a3b8}img{background:#fff;padding:12px;border-radius:12px;width:250px;height:250px;display:block;margin:1rem auto}</style>
</head><body><div class="card"><h1>Scan with WhatsApp</h1><p>Linked Devices &gt; Link a Device</p><img src="/qr.png?t=${Date.now()}" alt="WhatsApp QR Code" /></div></body></html>`);
    }

    return res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${safeBotName} - Starting</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="5">
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#fff;text-align:center}.card{background:#1e293b;padding:2.5rem 2rem;border-radius:16px;max-width:420px;width:90%}h1{color:#f59e0b;margin:0 0 1rem}p{color:#94a3b8}</style>
</head><body><div class="card"><h1>⏳ Initializing...</h1><p>Starting WhatsApp client. QR will appear shortly.</p></div></body></html>`);
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not Found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`🌐 HTTP health server listening on 0.0.0.0:${PORT}`);
});

// ==========================================
// WHATSAPP CLIENT
// ==========================================

const detectedChromePath = findChromePath();
console.log(
  detectedChromePath
    ? `🌐 Using browser executable: ${detectedChromePath}`
    : "ℹ️ Using Puppeteer-managed browser executable."
);

const puppeteerArgs = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-accelerated-2d-canvas",
  "--no-first-run",
  "--disable-gpu",
];

if (process.platform !== "win32") {
  puppeteerArgs.push("--no-zygote");
}

const client = new Client({
  authStrategy: new LocalAuth({
    clientId: "whatsapp-bot",
    dataPath: authDataPath,
  }),
  puppeteer: {
    headless: true,
    executablePath: detectedChromePath,
    args: puppeteerArgs,
  },
});

client.on("qr", async (qr) => {
  currentQr = qr;
  isClientReady = false;
  console.log("\nScan this QR code at /qr or below:\n");
  try {
    qrcode.generate(qr, { small: true });
  } catch (err) {
    console.error("❌ Terminal QR error:", err.message);
  }

  const validEmailConfig =
    emailUser &&
    emailPass &&
    !emailUser.includes("your_email") &&
    !emailPass.includes("your_app_password");

  if (!validEmailConfig) return;

  try {
    const qrPngBuffer = qrImage.imageSync(qr, { type: "png" });
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: emailUser, pass: emailPass },
    });

    await transporter.sendMail({
      from: `"${botName}" <${emailUser}>`,
      to: emailTo,
      subject: `${botName} - WhatsApp QR Code`,
      text: `Scan this QR code within 1 minute to link ${botName}.`,
      attachments: [{ filename: "qrcode.png", content: qrPngBuffer }],
    });
    console.log(`✅ QR emailed to ${emailTo}`);
  } catch (err) {
    console.error("❌ Failed to send QR email:", err.message);
  }
});

client.on("loading_screen", (percent, message) => {
  console.log(`Loading: ${percent}% - ${message}`);
});

client.on("authenticated", () => {
  currentQr = null;
  console.log("✅ WhatsApp authenticated.");
});

client.on("auth_failure", (message) => {
  isClientReady = false;
  console.error("❌ Auth failure:", message);
});

client.on("ready", () => {
  currentQr = null;
  isClientReady = true;
  console.log(`✅ ${botName} is ready.`);
});

client.on("disconnected", (reason) => {
  isClientReady = false;
  currentQr = null;
  console.warn("⚠️ Disconnected:", reason);
});

client.on("message_create", async (msg) => {
  try {
    if (!msg || !msg.body) return;
    const body = msg.body.trim();
    if (!body.startsWith(".")) return;

    const chatId = msg.fromMe ? msg.to : msg.from;
    if (!chatId) return;

    const isGroup = chatId.endsWith("@g.us");
    const lowerBody = body.toLowerCase();

    if (lowerBody === ".ping") {
      await msg.reply("🏓 pong");
      return;
    }

    if (lowerBody === ".status") {
      const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
      const h = Math.floor(uptimeSec / 3600);
      const m = Math.floor((uptimeSec % 3600) / 60);
      const s = uptimeSec % 60;
      await msg.reply(`*${botName} Status*\n\n🟢 Online\n⏱️ Uptime: ${h}h ${m}m ${s}s`);
      return;
    }

    if (lowerBody === ".menu" || lowerBody === ".help") {
      await msg.reply(
        `*${botName}*\n\n` +
          `🎵 *.play <song name>*\n` +
          `👥 *.tagall*\n` +
          `🏓 *.ping*\n` +
          `📊 *.status*\n` +
          `📖 *.menu* / *.help*\n\n` +
          `_Limit: ${MAX_DURATION_SECONDS / 60} min / ${MAX_FILE_SIZE_MB} MB_`
      );
      return;
    }

    if (lowerBody === ".tagall") {
      if (!isGroup) {
        await msg.reply("❌ This command only works in groups.");
        return;
      }
      const chat = await msg.getChat();
      const participants = chat.participants || [];
      if (!participants.length) {
        await msg.reply("❌ No group members found.");
        return;
      }
      const mentions = [];
      let text = "📢 *Attention Everyone!*\n\n";
      for (const p of participants) {
        const id = p.id?._serialized;
        if (!id) continue;
        mentions.push(id);
        text += `@${p.id?.user || "member"} `;
      }
      await chat.sendMessage(text, { mentions });
      return;
    }

    if (lowerBody === ".play" || lowerBody.startsWith(".play ")) {
      const songName = body.slice(5).trim();
      if (!songName) {
        await msg.reply("❌ Usage: .play <song name>");
        return;
      }

      let filePath = null;
      try {
        await safeReact(msg, "🔍");
        const searchResults = await ytSearch(songName);
        const song = searchResults?.videos?.[0];
        if (!song) {
          await safeReact(msg, "❌");
          await msg.reply("❌ Song not found.");
          return;
        }

        const duration = Number(song.duration?.seconds || 0);
        if (duration <= 0 || duration > MAX_DURATION_SECONDS) {
          await safeReact(msg, "❌");
          await msg.reply("❌ Invalid or too-long song duration.");
          return;
        }

        await safeReact(msg, "⬇️");
        filePath = await downloadMp3(song.url);
        if (!filePath || !fs.existsSync(filePath)) {
          throw new Error("Downloaded file missing.");
        }

        const stats = fs.statSync(filePath);
        if (stats.size > MAX_FILE_SIZE_BYTES) {
          await safeReact(msg, "❌");
          await msg.reply(`❌ File exceeds ${MAX_FILE_SIZE_MB} MB.`);
          return;
        }

        await safeReact(msg, "✅");
        const media = MessageMedia.fromFilePath(filePath);
        try {
          await msg.reply(media, undefined, { sendAudioAsVoice: false });
        } catch {
          await client.sendMessage(chatId, media, { sendAudioAsVoice: false });
        }
      } catch (error) {
        console.error("❌ Play error:", error.message);
        await safeReact(msg, "❌");
        await msg.reply("❌ Failed to download or send the song.").catch(() => {});
      } finally {
        if (filePath && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      }
      return;
    }

    const command = body.split(/\s+/)[0];
    if (command.startsWith(".")) {
      await msg.reply(`❌ Unknown command: ${command}\nType *.menu* for help.`);
    }
  } catch (error) {
    console.error("❌ Message handler error:", error.message);
  }
});

// ==========================================
// PROCESS GUARDS & INIT
// ==========================================

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

async function startClient() {
  try {
    console.log(`🚀 Starting ${botName}...`);
    await client.initialize();
  } catch (err) {
    console.error("❌ Failed to initialize client:", err?.message || err);
    const msg = String(err?.message || "");
    if (
      msg.includes("Socket") ||
      msg.includes("Evaluation failed") ||
      msg.includes("auth timeout") ||
      msg.includes("Protocol error")
    ) {
      try {
        if (fs.existsSync(authDataPath)) {
          fs.rmSync(authDataPath, { recursive: true, force: true });
          console.log("🧹 Cleared corrupted auth folder.");
        }
      } catch (cleanErr) {
        console.error("Cleanup failed:", cleanErr.message);
      }
    }
  }
}

startClient();
