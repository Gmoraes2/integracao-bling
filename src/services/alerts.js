"use strict";
const axios = require("axios");
function safeMessage(error) {
  return String((error && error.message) || error || "Erro desconhecido")
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redigido]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [redigido]")
    .replace(
      /(client_secret|refresh_token|access_token)=([^&\s]+)/gi,
      "$1=[redigido]",
    )
    .slice(0, 1500);
}
async function sendAlert(title, error, context = {}) {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  const text =
    "[" +
    (process.env.APP_NAME || "Bling-Braspress") +
    "] " +
    title +
    "\n" +
    safeMessage(error) +
    (context.jobId ? "\nJob: " + context.jobId : "") +
    (context.orderId ? "\nPedido: " + context.orderId : "");
  try {
    const telegram = /api\.telegram\.org\/bot[^/]+\/sendMessage/i.test(url);
    const body = telegram
      ? { chat_id: process.env.TELEGRAM_CHAT_ID, text }
      : { content: text };
    if (telegram && !body.chat_id) return false;
    await axios.post(url, body, { timeout: 8000, maxRedirects: 0 });
    return true;
  } catch (e) {
    console.error("Falha ao enviar alerta:", safeMessage(e));
    return false;
  }
}
module.exports = { sendAlert, safeMessage };
