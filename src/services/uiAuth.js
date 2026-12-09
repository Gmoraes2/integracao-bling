"use strict";
const crypto = require("node:crypto");
const COOKIE = "bling_ui_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const attempts = new Map();

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function configurationReady() {
  return Boolean(
    process.env.WEB_USER &&
    String(process.env.WEB_PASSWORD || "").length >= 12 &&
    String(process.env.WEB_SESSION_SECRET || "").length >= 32,
  );
}

function sign(payload) {
  return crypto.createHmac("sha256", process.env.WEB_SESSION_SECRET).update(payload).digest("base64url");
}

function issueSession(username) {
  const payload = Date.now() + "." + Buffer.from(username).toString("base64url");
  return payload + "." + sign(payload);
}

function validSession(value) {
  if (!configurationReady() || !value) return false;
  const parts = String(value).split(".");
  if (parts.length !== 3) return false;
  const payload = parts.slice(0, 2).join("."),
    expected = sign(payload);
  if (!safeEqual(parts[2], expected)) return false;
  const issuedAt = Number(parts[0]);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > SESSION_TTL_MS || issuedAt > Date.now()) return false;
  try {
    return Buffer.from(parts[1], "base64url").toString("utf8") === process.env.WEB_USER;
  } catch (_) {
    return false;
  }
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.WEB_COOKIE_SECURE === "true",
    path: "/api/ui",
    maxAge: SESSION_TTL_MS,
  };
}

function loginRateLimited(ip) {
  const now = Date.now(), entry = attempts.get(ip) || { count: 0, until: now + 15 * 60 * 1000 };
  if (entry.until <= now) {
    entry.count = 0;
    entry.until = now + 15 * 60 * 1000;
  }
  entry.count += 1;
  attempts.set(ip, entry);
  if (attempts.size > 500) {
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
  }
  return entry.count > 10;
}

function createSession(req, res) {
  if (!configurationReady())
    return res.status(503).json({ error: "Configure WEB_USER, WEB_PASSWORD e WEB_SESSION_SECRET no .env." });
  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (loginRateLimited(ip)) return res.status(429).json({ error: "Muitas tentativas. Aguarde 15 minutos." });
  const body = req.body || {};
  if (!safeEqual(body.username, process.env.WEB_USER) || !safeEqual(body.password, process.env.WEB_PASSWORD))
    return res.status(401).json({ error: "Usuário ou senha incorretos." });
  attempts.delete(ip);
  res.cookie(COOKIE, issueSession(process.env.WEB_USER), cookieOptions());
  return res.status(200).json({ authenticated: true });
}

function readCookie(req) {
  const header = String(req.get("cookie") || "");
  for (const part of header.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) {
      try { return decodeURIComponent(value.join("=")); } catch (_) { return ""; }
    }
  }
  return "";
}

function requireUiSession(req, res, next) {
  if (!configurationReady())
    return res.status(503).json({ error: "A página de cotação não está configurada." });
  if (!validSession(readCookie(req))) return res.status(401).json({ error: "Sessão expirada. Entre novamente." });
  return next();
}

function requireSameOrigin(req, res, next) {
  const origin = req.get("origin"), host = req.get("host");
  if (!origin || !host) return res.status(403).json({ error: "Origem da solicitação inválida." });
  try {
    if (new URL(origin).host !== host) return res.status(403).json({ error: "Origem da solicitação inválida." });
  } catch (_) {
    return res.status(403).json({ error: "Origem da solicitação inválida." });
  }
  return next();
}

function clearSession(_req, res) {
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: "strict", secure: process.env.WEB_COOKIE_SECURE === "true", path: "/api/ui" });
  return res.status(200).json({ authenticated: false });
}

module.exports = { createSession, requireUiSession, requireSameOrigin, clearSession, validSession, readCookie };
