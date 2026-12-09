"use strict";
const cron = require("node-cron");
const { enqueueJob, statements } = require("../db");
const { sendAlert } = require("../services/alerts");
let task = null;

function enqueueEligibleTracking() {
  const now = Date.now();
  const ageDays = Number(process.env.BRASPRESS_TRACKING_MAX_AGE_DAYS || 90);
  if (!Number.isFinite(ageDays) || ageDays <= 0) {
    throw new Error("BRASPRESS_TRACKING_MAX_AGE_DAYS precisa ser positivo.");
  }
  const allowOrderFallback = process.env.BRASPRESS_TRACKING_ORDER_FALLBACK === "true";
  const eligible = statements.countEligibleShipments.get({
    now,
    cutoff: now - ageDays * 24 * 60 * 60 * 1000,
    allowOrderFallback: allowOrderFallback ? 1 : 0,
  });
  if (!eligible.count) return { queued: false, eligible: 0 };

  const bucket = new Date(now).toISOString().slice(0, 16);
  const result = enqueueJob("tracking.sync", {}, "tracking:" + bucket);
  return { queued: result.inserted, eligible: eligible.count };
}

function startTrackingCron() {
  if (task) return task;
  const expression = process.env.TRACKING_CRON || "*/15 * * * *";
  if (!cron.validate(expression)) throw new Error("TRACKING_CRON inválida.");
  task = cron.schedule(
    expression,
    async () => {
      try {
        enqueueEligibleTracking();
      } catch (error) {
        console.error("Falha ao preparar fila de tracking:", error.message);
        await sendAlert("Falha ao preparar fila de tracking", error);
      }
    },
    { timezone: process.env.TZ || "America/Sao_Paulo" },
  );
  return task;
}
function stopTrackingCron() {
  if (task) task.stop();
  task = null;
}
module.exports = { enqueueEligibleTracking, startTrackingCron, stopTrackingCron };
