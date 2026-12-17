"use strict";

const crypto = require("node:crypto");

const COOKIE_NAME = "cotacao_session";
const SESSION_DURATION_SECONDS = 8 * 60 * 60;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const failedLogins = new Map();

function isConfigured(config = process.env) {
  return Boolean(
    config.WEB_USER &&
      config.WEB_PASSWORD &&
      typeof config.WEB_SESSION_SECRET === "string" &&
      config.WEB_SESSION_SECRET.length >= 32,
  );
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function authenticate(username, password, config = process.env) {
  return isConfigured(config) &&
    safeEqual(username, config.WEB_USER) &&
    safeEqual(password, config.WEB_PASSWORD);
}

function sign(value, secret) {
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function createToken(config = process.env, now = Date.now()) {
  const payload = Buffer.from(
    JSON.stringify({ sub: config.WEB_USER, exp: now + SESSION_DURATION_SECONDS * 1000 }),
  ).toString("base64url");
  return payload + "." + sign(payload, config.WEB_SESSION_SECRET);
}

function cookieFromHeader(header) {
  for (const part of String(header || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === COOKIE_NAME)
      return part.slice(separator + 1).trim();
  }
  return "";
}

function loginIsLimited(key, now = Date.now()) {
  const state = failedLogins.get(String(key));
  if (!state) return false;
  if (state.resetAt <= now) {
    failedLogins.delete(String(key));
    return false;
  }
  return state.count >= MAX_LOGIN_FAILURES;
}

function recordLoginFailure(key, now = Date.now()) {
  const index = String(key);
  const old = failedLogins.get(index);
  if (!old || old.resetAt <= now) {
    failedLogins.set(index, { count: 1, resetAt: now + FAILED_LOGIN_WINDOW_MS });
  } else {
    old.count += 1;
  }
  if (failedLogins.size > 5000) {
    for (const [candidate, state] of failedLogins) {
      if (state.resetAt <= now) failedLogins.delete(candidate);
    }
  }
}

function clearLoginFailures(key) {
  failedLogins.delete(String(key));
}

function hasValidSession(req, config = process.env, now = Date.now()) {
  if (!isConfigured(config)) return false;
  const token = cookieFromHeader(req && req.headers && req.headers.cookie);
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return false;
  if (!safeEqual(signature, sign(payload, config.WEB_SESSION_SECRET))) return false;
  try {
    const content = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return content.sub === config.WEB_USER && Number(content.exp) > now;
  } catch (_) {
    return false;
  }
}

function sessionCookie(token, secure) {
  return COOKIE_NAME + "=" + encodeURIComponent(token) +
    "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" + SESSION_DURATION_SECONDS +
    (secure ? "; Secure" : "");
}

function clearSessionCookie(secure) {
  return COOKIE_NAME + "=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0" +
    (secure ? "; Secure" : "");
}

module.exports = {
  authenticate,
  clearSessionCookie,
  createToken,
  hasValidSession,
  isConfigured,
  clearLoginFailures,
  loginIsLimited,
  recordLoginFailure,
  sessionCookie,
};
