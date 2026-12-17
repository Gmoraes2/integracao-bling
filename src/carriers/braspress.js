"use strict";
const axios = require("axios");
const digits = (value) => String(value == null ? "" : value).replace(/\D/g, "");
function required(value, label) {
  if (value == null || String(value).trim() === "")
    throw new Error(label + " obrigatório.");
  return value;
}
function unwrap(data) {
  return data && Object.prototype.hasOwnProperty.call(data, "data")
    ? data.data
    : data;
}

class BraspressApiError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "BraspressApiError";
    this.statusCode = Number(details.statusCode || details.httpStatus || 0);
    this.dateTime = details.dateTime || null;
    this.errorList = Array.isArray(details.errorList) ? details.errorList : [];
    this.isNotFound = this.statusCode === 404;
  }
}

function errorMessage(body, fallback) {
  const primary = body && body.message;
  const details = Array.isArray(body && body.errorList)
    ? body.errorList
        .map((item) => {
          if (typeof item === "string") return item;
          if (!item || typeof item !== "object") return String(item || "");
          return item.message || item.descricao || item.description || JSON.stringify(item);
        })
        .filter(Boolean)
    : [];
  return [primary || fallback, ...details].filter(Boolean).join("; ");
}

function toBraspressError(error) {
  if (error instanceof BraspressApiError) return error;
  const body = error && error.response && error.response.data;
  const httpStatus = error && error.response && error.response.status;
  const bodyStatus = body && Number(body.statusCode);
  return new BraspressApiError(
    errorMessage(body, error && error.message ? error.message : "Falha na API Braspress."),
    {
      statusCode: bodyStatus || httpStatus,
      dateTime: body && body.dateTime,
      errorList: body && body.errorList,
    },
  );
}

function parseTrackingResponse(response) {
  const body = unwrap(response);
  const bodyStatus = body && Number(body.statusCode);
  if (bodyStatus >= 400) {
    throw new BraspressApiError(errorMessage(body, "Erro de tracking Braspress."), {
      statusCode: bodyStatus,
      dateTime: body.dateTime,
      errorList: body.errorList,
    });
  }

  const list = Array.isArray(body)
    ? body
    : Array.isArray(body && body.conhecimentos)
      ? body.conhecimentos
      : body && body.conhecimentos
        ? [body.conhecimentos]
        : body && typeof body === "object" && (body.numero || body.status)
          ? [body]
          : [];
  const valid = list.filter((item) => item && typeof item === "object");
  return { body, conhecimentos: valid, conhecimento: valid.at(-1) || null };
}

class BraspressAdapter {
  constructor(config = process.env) {
    this.config = config;
    const username = config.BRASPRESS_USER || config.BRASPRESS_USERNAME;
    const password = config.BRASPRESS_PASS || config.BRASPRESS_PASSWORD;
    if (!username || !password)
      throw new Error("Configure BRASPRESS_USER e BRASPRESS_PASS.");
    this.http = axios.create({
      baseURL: (
        config.BRASPRESS_API_BASE_URL || "https://api.braspress.com"
      ).replace(/\/+$/, ""),
      timeout: Number(config.BRASPRESS_TIMEOUT_MS || 20000),
      auth: {
        username,
        password,
      },
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      maxRedirects: 0,
    });
  }
  async quote(payload) {
    try {
      const data = unwrap(
        (await this.http.post("/v1/cotacao/calcular/json", payload)).data,
      );
      if (data && Number(data.statusCode) >= 400) {
        throw new BraspressApiError(errorMessage(data, "Braspress recusou a cotação."), {
          statusCode: data.statusCode,
          dateTime: data.dateTime,
          errorList: data.errorList,
        });
      }
      return data;
    } catch (error) {
      throw toBraspressError(error);
    }
  }
  buildQuotePayload(input) {
    return buildQuotePayload({ ...input, config: this.config });
  }
  normalizeQuoteResponse(response) {
    return unwrap(response);
  }
  configuredModalCodes() {
    const configured = String(
      this.config.BRASPRESS_MODALS || this.config.BRASPRESS_MODAL || "R",
    )
      .split(",")
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    return [...new Set(configured.map((value) => {
      if (["R", "RODOVIARIO", "RODOVIÁRIO"].includes(value)) return "R";
      if (["A", "AEREO", "AÉREO"].includes(value)) return "A";
      throw new Error(
        "BRASPRESS_MODALS aceita R/RODOVIARIO e A/AEREO, conforme a API Braspress.",
      );
    }))];
  }
  supportedQuoteModals() {
    return this.configuredModalCodes().map((code) =>
      code === "A" ? "AEREO" : "RODOVIARIO",
    );
  }
  async quoteOptions(input, selectedModals) {
    const configuredCodes = this.configuredModalCodes();
    const selected = Array.isArray(selectedModals)
      ? new Set(selectedModals.map((value) => String(value).toUpperCase()))
      : null;
    const modalCodes = configuredCodes.filter((code) =>
      !selected || selected.has(code === "A" ? "AEREO" : "RODOVIARIO"),
    );
    if (!modalCodes.length)
      throw new Error("Selecione ao menos uma modalidade habilitada para a Braspress.");
    const results = await Promise.allSettled(
      modalCodes.map(async (modalCode) => {
        const raw = await this.quote(
          this.buildQuotePayload({ ...input, modal: modalCode }),
        );
        const result = unwrap(raw);
        const quote = findQuoteObject(result);
        const value = numericQuoteValue(quote.totalFrete);
        if (value == null || value <= 0) {
          throw new Error(
            "A Braspress não retornou totalFrete válido para o modal " + modalCode + ".",
          );
        }
        return {
          transportadora: "Braspress",
          modal: modalCode === "A" ? "AEREO" : "RODOVIARIO",
          valorFrete: Number(value.toFixed(2)),
          prazoDias: positiveInteger(quote.prazo),
          protocoloTransportadora:
            quote.id == null ? null : String(quote.id),
          raw,
        };
      }),
    );
    return results.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      return {
        transportadora: "Braspress",
        modal: modalCodes[index] === "A" ? "AEREO" : "RODOVIARIO",
        erroMensagem: result.reason && result.reason.message
          ? String(result.reason.message).slice(0, 1000)
          : "Falha na cotação Braspress.",
        raw: null,
      };
    });
  }
  async getTrackingCnpjForOrder(order, getContact) {
    const freightType = String(
      (order.transporte && order.transporte.tipoFrete) ||
      this.config.BRASPRESS_TIPO_FRETE ||
      "1",
    );
    if (freightType === "2" || /fob/i.test(freightType)) {
      const contact = await getContact(order);
      return digits(contact.numeroDocumento || contact.cnpj || contact.cpf);
    }
    return digits(this.config.BRASPRESS_TRACKING_CNPJ || "27119590000122");
  }
  async getTrackingByOrder(cnpj, number) {
    return this._tracking("/v3/tracking/byNumPedido/", cnpj, number);
  }
  async getTrackingByInvoice(cnpj, number) {
    return this._tracking("/v3/tracking/byNf/", cnpj, number);
  }
  async _tracking(path, cnpj, number) {
    const clean = digits(required(cnpj, "CNPJ tomador"));
    if (![11, 14].includes(clean.length))
      throw new Error("CNPJ/CPF do tomador deve conter 11 ou 14 dígitos.");
    const rawNumber = String(required(number, "Número tracking")).trim();
    const cleanNumber = path.includes("byNf")
      ? digits(rawNumber)
      : encodeURIComponent(rawNumber);
    if (!cleanNumber) throw new Error("Número da NF deve conter dígitos.");
    try {
      const response = await this.http.get(
        path + clean + "/" + cleanNumber + "/json",
      );
      return response.data;
    } catch (error) {
      throw toBraspressError(error);
    }
  }
}
function buildQuotePayload(input) {
  const config = input.config || process.env,
    clean = (v) => digits(v);
  const sender = clean(
    required(config.BRASPRESS_CNPJ_REMETENTE, "BRASPRESS_CNPJ_REMETENTE"),
  );
  const recipient = clean(
    required(
      input.cnpjDestinatario || config.BRASPRESS_CNPJ_DESTINATARIO,
      "documento destinatário",
    ),
  );
  const origin = clean(
    required(config.BRASPRESS_CEP_ORIGEM, "BRASPRESS_CEP_ORIGEM"),
  );
  const destination = clean(required(input.cepDestino, "CEP destino"));
  if (sender.length !== 14)
    throw new Error("CNPJ remetente deve ter 14 dígitos.");
  if (![11, 14].includes(recipient.length))
    throw new Error("Documento destinatário deve ter 11 ou 14 dígitos.");
  if (origin.length !== 8 || destination.length !== 8)
    throw new Error("CEP deve ter 8 dígitos.");
  const positive = (v, label) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0)
      throw new Error(label + " precisa ser maior que zero.");
    return n;
  };
  if (!Array.isArray(input.cubagem) || !input.cubagem.length)
    throw new Error("Cubagem obrigatória.");
  const type = String(config.BRASPRESS_TIPO_FRETE || "1");
  if (!["1", "2", "3"].includes(type))
    throw new Error("BRASPRESS_TIPO_FRETE aceita 1, 2 ou 3.");
  const result = {
    cnpjRemetente: sender,
    cnpjDestinatario: recipient,
    modal: input.modal || config.BRASPRESS_MODAL || "R",
    tipoFrete: type,
    cepOrigem: origin,
    cepDestino: destination,
    vlrMercadoria: positive(input.vlrMercadoria, "Valor mercadoria"),
    peso: positive(input.peso, "Peso"),
    volumes: Math.floor(positive(input.volumes, "Volumes")),
    cubagem: input.cubagem.map((v) => ({
      comprimento: positive(v.comprimento, "Comprimento"),
      largura: positive(v.largura, "Largura"),
      altura: positive(v.altura, "Altura"),
      volumes: Math.floor(positive(v.volumes, "Volumes cubagem")),
    })),
  };
  if (type === "3")
    result.cnpjConsignado = clean(
      required(config.BRASPRESS_CNPJ_CONSIGNADO, "BRASPRESS_CNPJ_CONSIGNADO"),
    );
  return result;
}
function numericQuoteValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  const normalized = text.includes(",")
    ? text.replace(/\./g, "").replace(",", ".")
    : text;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : null;
}
function findQuoteObject(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5)
    throw new Error("Resposta de cotação da Braspress em formato inválido.");
  if (Array.isArray(value)) {
    for (let i = value.length - 1; i >= 0; i -= 1) {
      try {
        return findQuoteObject(value[i], depth + 1);
      } catch (_) {}
    }
    throw new Error("Resposta de cotação da Braspress sem totalFrete.");
  }
  if (Object.prototype.hasOwnProperty.call(value, "totalFrete")) return value;
  for (const key of ["data", "cotacao", "resultado", "result", "frete"])
    if (value[key] && typeof value[key] === "object") {
      try {
        return findQuoteObject(value[key], depth + 1);
      } catch (_) {}
    }
  throw new Error("Resposta de cotação da Braspress sem totalFrete.");
}
module.exports = {
  BraspressAdapter,
  BraspressApiError,
  buildQuotePayload,
  findQuoteObject,
  parseTrackingResponse,
  toBraspressError,
};
