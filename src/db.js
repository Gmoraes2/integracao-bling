"use strict";
const fs = require("node:fs"),
  path = require("node:path"),
  Database = require("better-sqlite3");
const dir = path.resolve(
  process.env.DATA_DIR || path.join(process.cwd(), "data"),
);
fs.mkdirSync(dir, { recursive: true });
const dbFile = path.resolve(
  process.env.DB_PATH || path.join(dir, "database.sqlite"),
);
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new Database(dbFile, {
  timeout: Number(process.env.SQLITE_BUSY_TIMEOUT_MS || 5000),
});
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = NORMAL");
db.exec(
  [
    "CREATE TABLE IF NOT EXISTS bling_tokens (id INTEGER PRIMARY KEY CHECK(id=1), access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS auth_locks (lock_key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS oauth_states (state_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS queue_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT,type TEXT NOT NULL,payload_json TEXT NOT NULL,dedupe_key TEXT UNIQUE,status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','dead')),attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,locked_until INTEGER,last_error TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_queue_ready ON queue_jobs(status,available_at,locked_until,id)",
    "CREATE TABLE IF NOT EXISTS shipments (order_id TEXT PRIMARY KEY,order_number TEXT NOT NULL,invoice_number TEXT,quote_id TEXT,tracking_json TEXT,tracking_state TEXT,last_tracking_at INTEGER,next_tracking_at INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS freight_quotes (id TEXT PRIMARY KEY,order_id TEXT NOT NULL,carrier_code TEXT NOT NULL,freight_amount REAL NOT NULL,delivery_estimate TEXT,provider_quote_id TEXT,quote_fingerprint TEXT NOT NULL,tracking_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applying','applied','expired')),expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL,applied_at INTEGER)",
    "CREATE TABLE IF NOT EXISTS cotacoes (id INTEGER PRIMARY KEY AUTOINCREMENT,protocolo TEXT NOT NULL UNIQUE,pedido_id TEXT NOT NULL,pedido_numero TEXT NOT NULL,cliente_nome TEXT,cep_destino TEXT NOT NULL,uf_destino TEXT,peso_total REAL NOT NULL,valor_mercadoria REAL NOT NULL,status TEXT NOT NULL, resumo_json TEXT NOT NULL,created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS cotacao_opcoes (id INTEGER PRIMARY KEY AUTOINCREMENT,cotacao_id INTEGER NOT NULL,transportadora TEXT NOT NULL,servico TEXT,modal TEXT,valor_frete REAL,prazo_dias INTEGER,protocolo_transportadora TEXT,erro_mensagem TEXT,raw_payload TEXT,created_at INTEGER NOT NULL,FOREIGN KEY(cotacao_id) REFERENCES cotacoes(id) ON DELETE CASCADE)",
    "CREATE INDEX IF NOT EXISTS idx_cotacoes_created ON cotacoes(created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_cotacao_opcoes_quote ON cotacao_opcoes(cotacao_id,id)",
    "CREATE INDEX IF NOT EXISTS idx_freight_quotes_order ON freight_quotes(order_id,created_at)",
    "CREATE INDEX IF NOT EXISTS idx_shipments_due ON shipments(next_tracking_at,tracking_state)",
    "CREATE TABLE IF NOT EXISTS tracking_audit (id INTEGER PRIMARY KEY AUTOINCREMENT,order_id TEXT NOT NULL,invoice_number TEXT,endpoint TEXT,outcome TEXT NOT NULL,http_status INTEGER,tracking_number TEXT,transport_status TEXT,latest_occurrence TEXT,occurrences_json TEXT,error_message TEXT,created_at INTEGER NOT NULL)",
  ].join(";\n") + ";",
);

// Additive migrations keep existing local SQLite databases usable.
const shipmentColumns = new Set(
  db.pragma("table_info(shipments)").map((column) => column.name),
);
for (const [name, type] of [
  ["invoice_issued_at", "INTEGER"],
  ["carrier_cnpj", "TEXT"],
  ["bling_object_id", "TEXT"],
  ["carrier_code", "TEXT NOT NULL DEFAULT 'braspress'"],
]) {
  if (!shipmentColumns.has(name)) {
    db.exec("ALTER TABLE shipments ADD COLUMN " + name + " " + type);
  }
}
db.exec(
  "CREATE INDEX IF NOT EXISTS idx_shipments_invoice_date ON shipments(invoice_issued_at,next_tracking_at)",
);
const quoteOptionColumns = new Set(
  db.pragma("table_info(cotacao_opcoes)").map((column) => column.name),
);
if (!quoteOptionColumns.has("servico"))
  db.exec("ALTER TABLE cotacao_opcoes ADD COLUMN servico TEXT");
const statements = {
  getToken: db.prepare(
    "SELECT access_token AS accessToken,refresh_token AS refreshToken,expires_at AS expiresAt FROM bling_tokens WHERE id=1",
  ),
  saveToken: db.prepare(
    "INSERT INTO bling_tokens(id,access_token,refresh_token,expires_at,updated_at) VALUES(1,@accessToken,@refreshToken,@expiresAt,@now) ON CONFLICT(id) DO UPDATE SET access_token=excluded.access_token,refresh_token=excluded.refresh_token,expires_at=excluded.expires_at,updated_at=excluded.updated_at",
  ),
  insertState: db.prepare(
    "INSERT INTO oauth_states(state_hash,expires_at,created_at) VALUES(?,?,?)",
  ),
  consumeState: db.prepare(
    "DELETE FROM oauth_states WHERE state_hash=? AND expires_at>?",
  ),
  cleanupStates: db.prepare("DELETE FROM oauth_states WHERE expires_at<=?"),
  removeExpiredLock: db.prepare(
    "DELETE FROM auth_locks WHERE lock_key=? AND expires_at<=?",
  ),
  acquireLock: db.prepare(
    "INSERT OR IGNORE INTO auth_locks(lock_key,owner,expires_at) VALUES(?,?,?)",
  ),
  releaseLock: db.prepare(
    "DELETE FROM auth_locks WHERE lock_key=? AND owner=?",
  ),
  enqueue: db.prepare(
    "INSERT INTO queue_jobs(type,payload_json,dedupe_key,status,available_at,created_at,updated_at) VALUES(@type,@payloadJson,@dedupeKey,'queued',@now,@now,@now) ON CONFLICT(dedupe_key) DO NOTHING",
  ),
  getReadyJob: db.prepare(
    "SELECT * FROM queue_jobs WHERE (status='queued' AND available_at<=@now) OR (status='running' AND locked_until<=@now) ORDER BY available_at,id LIMIT 1",
  ),
  claimJob: db.prepare(
    "UPDATE queue_jobs SET status='running',attempts=attempts+1,locked_until=@lockedUntil,updated_at=@now WHERE id=@id",
  ),
  markDone: db.prepare(
    "UPDATE queue_jobs SET status='done',locked_until=NULL,last_error=NULL,updated_at=? WHERE id=?",
  ),
  retryJob: db.prepare(
    "UPDATE queue_jobs SET status=@status,available_at=@availableAt,locked_until=NULL,last_error=@lastError,updated_at=@now WHERE id=@id",
  ),
  saveShipment: db.prepare(
    "INSERT INTO shipments(order_id,order_number,invoice_number,invoice_issued_at,carrier_cnpj,carrier_code,quote_id,next_tracking_at,created_at,updated_at) VALUES(@orderId,@orderNumber,@invoiceNumber,@invoiceIssuedAt,@carrierCnpj,@carrierCode,@quoteId,@nextTrackingAt,@now,@now) ON CONFLICT(order_id) DO UPDATE SET order_number=excluded.order_number,invoice_number=COALESCE(excluded.invoice_number,shipments.invoice_number),invoice_issued_at=COALESCE(excluded.invoice_issued_at,shipments.invoice_issued_at),carrier_cnpj=COALESCE(excluded.carrier_cnpj,shipments.carrier_cnpj),carrier_code=excluded.carrier_code,quote_id=COALESCE(excluded.quote_id,shipments.quote_id),next_tracking_at=excluded.next_tracking_at,updated_at=excluded.updated_at",
  ),
  expireFreightQuotes: db.prepare(
    "UPDATE freight_quotes SET status='expired' WHERE status IN ('pending','applying') AND expires_at<=?",
  ),
  createFreightQuote: db.prepare(
    "INSERT INTO freight_quotes(id,order_id,carrier_code,freight_amount,delivery_estimate,provider_quote_id,quote_fingerprint,tracking_json,status,expires_at,created_at) VALUES(@id,@orderId,@carrierCode,@freightAmount,@deliveryEstimate,@providerQuoteId,@quoteFingerprint,@trackingJson,'pending',@expiresAt,@createdAt)",
  ),
  insertCotacao: db.prepare(
    "INSERT INTO cotacoes(protocolo,pedido_id,pedido_numero,cliente_nome,cep_destino,uf_destino,peso_total,valor_mercadoria,status,resumo_json,created_at) VALUES(@protocolo,@pedidoId,@pedidoNumero,@clienteNome,@cepDestino,@ufDestino,@pesoTotal,@valorMercadoria,@status,@resumoJson,@createdAt)",
  ),
  insertCotacaoOpcao: db.prepare(
    "INSERT INTO cotacao_opcoes(cotacao_id,transportadora,servico,modal,valor_frete,prazo_dias,protocolo_transportadora,erro_mensagem,raw_payload,created_at) VALUES(@cotacaoId,@transportadora,@servico,@modal,@valorFrete,@prazoDias,@protocoloTransportadora,@erroMensagem,@rawPayload,@createdAt)",
  ),
  listCotacoes: db.prepare(
    "SELECT id,protocolo,pedido_id,pedido_numero,cliente_nome,cep_destino,uf_destino,peso_total,valor_mercadoria,status,created_at,resumo_json FROM cotacoes ORDER BY created_at DESC,id DESC LIMIT ?",
  ),
  findCotacaoByProtocol: db.prepare(
    "SELECT * FROM cotacoes WHERE protocolo=?",
  ),
  listCotacaoOpcoes: db.prepare(
    "SELECT * FROM cotacao_opcoes WHERE cotacao_id=? ORDER BY CASE WHEN valor_frete IS NULL THEN 1 ELSE 0 END,valor_frete ASC,prazo_dias ASC,id ASC",
  ),
  getFreightQuote: db.prepare(
    "SELECT * FROM freight_quotes WHERE id=@id AND order_id=@orderId",
  ),
  claimFreightQuote: db.prepare(
    "UPDATE freight_quotes SET status='applying' WHERE id=@id AND order_id=@orderId AND status='pending' AND expires_at>@now",
  ),
  markFreightQuoteApplied: db.prepare(
    "UPDATE freight_quotes SET status='applied',applied_at=@now WHERE id=@id AND status='applying'",
  ),
  releaseFreightQuote: db.prepare(
    "UPDATE freight_quotes SET status='pending' WHERE id=@id AND status='applying'",
  ),
  dueShipments: db.prepare(
    "SELECT * FROM shipments WHERE next_tracking_at<=@now AND (invoice_issued_at>=@cutoff OR invoice_issued_at IS NULL) AND (invoice_number IS NOT NULL OR @allowOrderFallback=1) AND COALESCE(tracking_state,'') NOT IN ('delivered','entregue','finalizado') ORDER BY next_tracking_at LIMIT @limit",
  ),
  countEligibleShipments: db.prepare(
    "SELECT COUNT(*) AS count FROM shipments WHERE next_tracking_at<=@now AND (invoice_issued_at>=@cutoff OR invoice_issued_at IS NULL) AND (invoice_number IS NOT NULL OR @allowOrderFallback=1) AND COALESCE(tracking_state,'') NOT IN ('delivered','entregue','finalizado')",
  ),
  updateShipmentInvoice: db.prepare(
    "UPDATE shipments SET invoice_number=COALESCE(@invoiceNumber,invoice_number),invoice_issued_at=@invoiceIssuedAt,carrier_cnpj=COALESCE(@carrierCnpj,carrier_cnpj),updated_at=@now WHERE order_id=@orderId",
  ),
  saveTracking: db.prepare(
    "UPDATE shipments SET tracking_json=@trackingJson,tracking_state=@trackingState,invoice_number=COALESCE(@invoiceNumber,invoice_number),bling_object_id=COALESCE(@blingObjectId,bling_object_id),last_tracking_at=@now,next_tracking_at=@nextTrackingAt,updated_at=@now WHERE order_id=@orderId",
  ),
  insertTrackingAudit: db.prepare(
    "INSERT INTO tracking_audit(order_id,invoice_number,endpoint,outcome,http_status,tracking_number,transport_status,latest_occurrence,occurrences_json,error_message,created_at) VALUES(@orderId,@invoiceNumber,@endpoint,@outcome,@httpStatus,@trackingNumber,@transportStatus,@latestOccurrence,@occurrencesJson,@errorMessage,@createdAt)",
  ),
};
const claimNextJob = db.transaction((now, leaseMs) => {
  const job = statements.getReadyJob.get({ now });
  if (!job) return null;
  statements.claimJob.run({ id: job.id, now, lockedUntil: now + leaseMs });
  return { ...job, attempts: job.attempts + 1 };
});
function enqueueJob(type, payload, dedupeKey) {
  const now = Date.now(),
    result = statements.enqueue.run({
      type,
      payloadJson: JSON.stringify(payload || {}),
      dedupeKey: dedupeKey || null,
      now,
    });
  return { id: result.lastInsertRowid, inserted: result.changes > 0 };
}
module.exports = { db, statements, claimNextJob, enqueueJob };
