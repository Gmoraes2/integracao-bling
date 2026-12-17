"use strict";
const { claimNextJob, statements } = require("../db");
const integration = require("../services/integracao");
const { sendAlert, safeMessage } = require("../services/alerts");
let timer = null,
  active = false,
  lastStarted = 0;
const maxAttempts = Number(process.env.QUEUE_MAX_ATTEMPTS || 8),
  leaseMs = Number(process.env.QUEUE_LOCK_LEASE_MS || 300000);
const minInterval = Number(process.env.BLING_MIN_REQUEST_INTERVAL_MS || 350);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function retryAfter(error) {
  const value =
    error &&
    error.response &&
    error.response.headers &&
    error.response.headers["retry-after"];
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
async function dispatch(job) {
  const p = JSON.parse(job.payload_json);
  if (job.type === "order.quote")
    return { ignored: true, reason: "Cotação agora exige solicitação explícita." };
  if (job.type === "order.webhook")
    return integration.handleOrderWebhook(p.event);
  if (job.type === "tracking.sync") return integration.syncTracking();
  throw new Error("Tipo de job desconhecido: " + job.type);
}
async function processOne() {
  const now = Date.now(),
    job = claimNextJob(now, leaseMs);
  if (!job) return false;
  await wait(Math.max(0, minInterval - (now - lastStarted)));
  lastStarted = Date.now();
  try {
    await dispatch(job);
    statements.markDone.run(Date.now(), job.id);
  } catch (error) {
    const dead = job.attempts >= maxAttempts,
      delay = Math.min(21600000, 1000 * 2 ** Math.min(job.attempts, 15));
    const jitter = Math.floor(Math.random() * Math.min(delay / 5, 30000));
    statements.retryJob.run({
      id: job.id,
      status: dead ? "dead" : "queued",
      availableAt: Date.now() + Math.max(retryAfter(error), delay + jitter),
      lastError: safeMessage(error),
      now: Date.now(),
    });
    if (dead) {
      await sendAlert("Job falhou após limite de tentativas", error, {
        jobId: job.id,
      });
    }
  }
  return true;
}
function startWorker(options = {}) {
  if (timer) return timer;
  timer = setInterval(
    async () => {
      if (active) return;
      active = true;
      try {
        await processOne();
      } catch (error) {
        console.error("Worker:", safeMessage(error));
      } finally {
        active = false;
      }
    },
    Number(options.intervalMs || process.env.QUEUE_POLL_INTERVAL_MS || 500),
  );
  timer.unref();
  return timer;
}
function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}
module.exports = { processOne, startWorker, stopWorker };
