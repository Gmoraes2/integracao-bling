"use strict";
const crypto = require("node:crypto");
const { getCarrierAdapter, resolveCarrierCode } = require("../carriers");
const bling = require("./blingApi");
const { statements } = require("../db");
const { sendAlert } = require("./alerts");
class ValidationError extends Error {
  constructor(message, statusCode = 422) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = statusCode;
  }
}
function getPath(obj, dotted) {
  return String(dotted || "")
    .split(".")
    .filter(Boolean)
    .reduce((v, k) => v && v[k], obj);
}
function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function shouldQuoteOrder(order, config = process.env) {
  const status = String(
    (order.situacao && (order.situacao.valor || order.situacao.nome)) ||
      order.situacao ||
      "",
  ).toLowerCase();
  if (/(cancel|exclu|devolvid)/.test(status))
    return { accepted: false, reason: "Pedido cancelado ou excluído." };
  const carrierCode = resolveCarrierCode(order, config);
  if (!carrierCode)
    return { accepted: false, reason: "Transportadora não configurada." };
  return { accepted: true, carrierCode };
}
function dimension(value, unit) {
  const n = positive(value);
  if (!n) return null;
  const u = String(
    unit || process.env.BLING_DIMENSION_UNIT || "cm",
  ).toLowerCase();
  if (["m", "metro", "metros"].includes(u)) return n;
  if (["mm", "milimetro", "milimetros"].includes(u)) return n / 1000;
  return n / 100;
}
function productDimensions(p) {
  const d = p.dimensoes || p.dimensao || {},
    unit = d.unidadeMedida || d.unidade || p.unidadeMedidaDimensoes;
  const result = {
    comprimento: dimension(
      d.comprimento || d.profundidade || p.profundidade || p.comprimento,
      unit,
    ),
    largura: dimension(d.largura || p.largura, unit),
    altura: dimension(d.altura || p.altura, unit),
  };
  return result.comprimento && result.largura && result.altura ? result : null;
}
function itemProductId(item) {
  return (item.produto && item.produto.id) || item.idProduto || item.produtoId;
}
function postalCode(order, contact, useConfiguredFallback = true) {
  const addresses = [
    order.transporte && order.transporte.enderecoEntrega,
    order.enderecoEntrega,
    order.contato && order.contato.enderecoEntrega,
    contact && contact.enderecoEntrega,
    contact && contact.endereco,
    order.endereco,
  ];
  for (const address of addresses) {
    if (!address || typeof address !== "object") continue;
    const candidates = [
      address,
      address.geral,
      address.entrega,
      address.enderecoEntrega,
      address.destinatario,
      address.delivery,
    ];
    for (const candidate of candidates) {
      const cep = candidate && (candidate.cep || candidate.codigoPostal);
      if (cep) return cep;
    }
  }
  return useConfiguredFallback ? process.env.BRASPRESS_CEP_DESTINO || "" : "";
}
async function buildOrderQuote(order) {
  const items = Array.isArray(order.itens) ? order.itens : [];
  if (!items.length) throw new ValidationError("Pedido sem itens.");
  const products = await Promise.all(
    items.map(async (item) => {
      if (
        item.produto &&
        (item.produto.pesoBruto ||
          item.produto.dimensoes ||
          item.produto.largura)
      )
        return item.produto;
      const id = itemProductId(item);
      if (!id) throw new ValidationError("Item sem ID de produto.");
      const value = await bling.getProduto(id);
      return (value && value.data) || value || {};
    }),
  );
  let totalVolumes = 0,
    totalWeight = 0,
    allWeights = true;
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i],
      product = products[i] || {},
      quantity = Math.ceil(positive(item.quantidade || 1) || 0);
    if (!quantity) throw new ValidationError("Quantidade inválida no pedido.");
    const dims = productDimensions(product);
    if (!dims)
      throw new ValidationError(
        "Dimensões ausentes ou inválidas no produto " +
          String(product.codigo || product.id || itemProductId(item)) +
          ".",
      );
    const key = [dims.comprimento, dims.largura, dims.altura].join(":"),
      old = groups.get(key);
    groups.set(key, { ...dims, volumes: (old ? old.volumes : 0) + quantity });
    totalVolumes += quantity;
    const unitWeight = positive(
      product.pesoBruto || product.pesoLiquido || item.peso,
    );
    if (unitWeight) totalWeight += unitWeight * quantity;
    else allWeights = false;
  }
  const transport = order.transporte || {};
  const weight =
    positive(transport.pesoBruto || order.pesoBruto) ||
    (allWeights ? totalWeight : 0);
  if (!weight)
    throw new ValidationError(
      "Peso ausente/incompleto: informe peso total no pedido ou nos produtos.",
    );
  let contact = order.contato || {};
  const hasContactDocument = (value) =>
    Boolean(value && (value.numeroDocumento || value.cnpj || value.cpf));
  if (
    contact.id &&
    (!hasContactDocument(contact) || !postalCode(order, contact))
  ) {
    const value = await bling.request(
      "GET",
      "/contatos/" + encodeURIComponent(String(contact.id)),
    );
    contact = { ...contact, ...((value && value.data) || value || {}) };
  }
  const recipient = contact.numeroDocumento || contact.cnpj || contact.cpf;
  const destinationCep = postalCode(order, contact);
  if (!destinationCep)
    throw new ValidationError(
      "CEP de destino ausente no endereço de entrega do pedido ou do contato no Bling.",
    );
  const goods =
    positive(order.totalProdutos || order.total) ||
    items.reduce(
      (sum, item) =>
        sum +
        Number(item.quantidade || 0) * Number(item.valor || item.preco || 0),
      0,
    );
  if (!goods) throw new ValidationError("Valor da mercadoria ausente.");
  return {
    cnpjDestinatario: recipient,
    cepDestino: destinationCep,
    peso: weight,
    volumes: totalVolumes,
    vlrMercadoria: goods,
    cubagem: Array.from(groups.values()),
  };
}
function digits(value) {
  return String(value == null ? "" : value).replace(/\D/g, "");
}
function packageDimensionsCm(product) {
  const dimensions = productDimensions(product);
  if (!dimensions) return { comprimentoCm: null, larguraCm: null, alturaCm: null };
  return {
    comprimentoCm: Number((dimensions.comprimento * 100).toFixed(2)),
    larguraCm: Number((dimensions.largura * 100).toFixed(2)),
    alturaCm: Number((dimensions.altura * 100).toFixed(2)),
  };
}
async function getFreightQuoteDraftByOrderNumber(orderNumberValue) {
  const orderId = await findPedidoVendaIdByNumber(orderNumberValue),
    response = await bling.getPedidoVenda(orderId),
    order = normalizePedidoVenda(response, orderId),
    warnings = [];
  if (!order.id) throw new ValidationError("Pedido não encontrado no Bling.", 404);
  const items = Array.isArray(order.itens) ? order.itens : [];
  if (!items.length) throw new ValidationError("Pedido sem itens.");
  const products = await Promise.all(items.map(async (item) => {
    let product = item.produto || {};
    const hasDetails = product.pesoBruto || product.dimensoes || product.largura;
    const id = itemProductId(item);
    if (!hasDetails && id) {
      try {
        const value = await bling.getProduto(id);
        product = { ...product, ...((value && value.data) || value || {}) };
      } catch (error) {
        warnings.push("Não foi possível ler os dados de um produto no Bling; confira peso e dimensões.");
      }
    }
    const quantity = Math.ceil(positive(item.quantidade || 1) || 0),
      unitWeight = positive(product.pesoBruto || product.pesoLiquido || item.peso),
      dimensions = packageDimensionsCm(product);
    if (!unitWeight) warnings.push("Peso não encontrado para um item; preencha o peso total manualmente.");
    if (!dimensions.comprimentoCm) warnings.push("Dimensões não encontradas para um item; preencha os campos em centímetros.");
    return {
      description: String(item.descricao || product.descricao || product.nome || "Produto").slice(0, 160),
      quantity,
      unitWeightKg: unitWeight,
      ...dimensions,
    };
  }));
  let contact = order.contato || {};
  if (contact.id && (!(contact.numeroDocumento || contact.cnpj || contact.cpf) || !postalCode(order, contact, false))) {
    try {
      const value = await bling.request("GET", "/contatos/" + encodeURIComponent(String(contact.id)));
      contact = { ...contact, ...((value && value.data) || value || {}) };
    } catch (error) {
      warnings.push("O Bling não permitiu consultar o contato; preencha CPF/CNPJ e CEP de destino manualmente.");
    }
  }
  const goodsValue = positive(order.totalProdutos || order.total) || items.reduce(
      (sum, item) => sum + Number(item.quantidade || 0) * Number(item.valor || item.preco || 0), 0),
    savedWeight = positive(order.transporte?.pesoBruto || order.pesoBruto),
    completeItemWeights = products.every((item) => item.unitWeightKg),
    weightKg = savedWeight || (completeItemWeights
      ? products.reduce((sum, item) => sum + item.unitWeightKg * item.quantity, 0)
      : null);
  return {
    orderNumber: String(orderNumberValue).trim(),
    customer: String(contact.nome || contact.nomeFantasia || order.contato?.nome || "").slice(0, 160),
    recipientDocument: digits(contact.numeroDocumento || contact.cnpj || contact.cpf),
    destinationPostalCode: digits(postalCode(order, contact, false)),
    goodsValue: Number(goodsValue.toFixed(2)),
    weightKg,
    volumeCount: products.reduce((sum, item) => sum + item.quantity, 0),
    packages: products,
    warnings: [...new Set(warnings)],
  };
}
function normalizeWebQuoteInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ValidationError("Dados da cotação inválidos.", 400);
  const positiveNumber = (value, label, max) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0 || (max && number > max))
      throw new ValidationError(label + " inválido.", 400);
    return number;
  };
  const postal = digits(input.destinationPostalCode),
    document = digits(input.recipientDocument),
    weight = positiveNumber(input.weightKg, "Peso", 100000),
    goodsValue = positiveNumber(input.goodsValue, "Valor da mercadoria", 100000000),
    packages = Array.isArray(input.packages) ? input.packages : [];
  if (postal.length !== 8) throw new ValidationError("CEP de destino deve conter 8 dígitos.", 400);
  if (![11, 14].includes(document.length)) throw new ValidationError("CPF/CNPJ do destinatário inválido.", 400);
  if (!packages.length || packages.length > 50) throw new ValidationError("Informe de 1 a 50 volumes com dimensões.", 400);
  let volumes = 0;
  const cubagem = packages.map((item) => {
    const quantity = Math.floor(positiveNumber(item.quantity, "Quantidade de volumes", 10000));
    volumes += quantity;
    if (volumes > 10000) throw new ValidationError("O total de volumes excede o limite.", 400);
    return {
      comprimento: positiveNumber(item.lengthCm, "Comprimento", 100000) / 100,
      largura: positiveNumber(item.widthCm, "Largura", 100000) / 100,
      altura: positiveNumber(item.heightCm, "Altura", 100000) / 100,
      volumes: quantity,
    };
  });
  return {
    cnpjDestinatario: document,
    cepDestino: postal,
    peso: weight,
    volumes,
    vlrMercadoria: goodsValue,
    cubagem,
  };
}
function orderNumber(order) {
  return String(
    getPath(order, process.env.BRASPRESS_ORDER_NUMBER_FIELD || "numero") ||
      order.numeroLoja ||
      order.id,
  );
}
function parseDate(value) {
  if (!value) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const normalized = String(value).trim().replace(" ", "T");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}
async function contactForOrder(order) {
  let contact = order.contato || {};
  if (contact.id && !contact.numeroDocumento && !contact.cnpj && !contact.cpf) {
    const result = await bling.request(
      "GET",
      "/contatos/" + encodeURIComponent(String(contact.id)),
    );
    contact = (result && result.data) || result || {};
  }
  return contact;
}
async function trackingCnpjForCarrier(carrier, order, quoteInput) {
  if (typeof carrier.getTrackingCnpjForOrder !== "function")
    throw new ValidationError("Adaptador sem regra de CNPJ tomador do tracking.");
  const freightType = String(
    (order.transporte && order.transporte.tipoFrete) ||
      process.env.BRASPRESS_TIPO_FRETE ||
      "1",
  );
  if (quoteInput && quoteInput.cnpjDestinatario && (freightType === "2" || /fob/i.test(freightType)))
    return digits(quoteInput.cnpjDestinatario);
  return carrier.getTrackingCnpjForOrder(order, contactForOrder);
}
function invoiceDetails(order) {
  return (
    order.notaFiscal ||
    order.nfe ||
    (Array.isArray(order.notasFiscais) && order.notasFiscais[0]) ||
    {}
  );
}
function quoteObjects(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 3) return [];
  if (Array.isArray(value)) return value.flatMap((item) => quoteObjects(item, depth + 1));
  const values = [value];
  for (const key of ["data", "cotacao", "resultado", "result", "servico", "frete"]) {
    if (value[key] && typeof value[key] === "object")
      values.push(...quoteObjects(value[key], depth + 1));
  }
  return values;
}
function money(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/[^\d,.-]/g, "");
  if (!text) return null;
  const normalized = text.includes(",")
    ? text.replace(/\./g, "").replace(",", ".")
    : text;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}
function summarizeFreightQuote(result) {
  const entries = quoteObjects(result);
  let amount = null,
    source = null;
  for (const entry of entries) {
    for (const key of ["totalFrete", "valorTotal", "valorFrete", "frete", "valor"]) {
      const parsed = money(entry[key]);
      if (parsed != null) {
        amount = parsed;
        source = entry;
        break;
      }
    }
    if (amount != null) break;
  }
  if (amount == null)
    throw new ValidationError(
      "A Braspress respondeu sem um valor de frete reconhecido (totalFrete/valorTotal/valorFrete).",
      502,
    );
  const estimate = source.prazo ?? source.prazoEntrega ?? source.previsaoEntrega ?? null;
  return {
    freight: Number(amount.toFixed(2)),
    deliveryEstimate: estimate == null ? null : String(estimate).slice(0, 100),
    validity: source.validade == null ? null : String(source.validade).slice(0, 100),
    providerQuoteId: source.id == null ? null : String(source.id).slice(0, 100),
  };
}
function normalizePedidoVenda(response, requestedId) {
  let order = response;
  for (let depth = 0; depth < 4; depth += 1) {
    if (Array.isArray(order)) {
      order = order[0];
      continue;
    }
    if (
      order &&
      typeof order === "object" &&
      !order.id &&
      order.data &&
      typeof order.data === "object"
    ) {
      order = order.data;
      continue;
    }
    break;
  }
  if (!order || typeof order !== "object" || Array.isArray(order)) return {};
  if (!order.id && Object.keys(order).length)
    return { ...order, id: String(requestedId) };
  return order;
}
async function quoteOrder(orderId, options = {}) {
  const response = await bling.getPedidoVenda(orderId),
    order = normalizePedidoVenda(response, orderId);
  if (!order.id) {
    console.warn("Bling não retornou um pedido reconhecível", {
      requestedOrderId: String(orderId),
      responseType: Array.isArray(response) ? "array" : typeof response,
      responseKeys:
        response && typeof response === "object" && !Array.isArray(response)
          ? Object.keys(response).slice(0, 20)
          : [],
    });
    throw new ValidationError("Pedido não encontrado no Bling.");
  }
  let eligibility = shouldQuoteOrder(order);
  if (
    options.carrierCode &&
    !eligibility.accepted &&
    eligibility.reason === "Transportadora não configurada."
  )
    eligibility = { accepted: true, carrierCode: options.carrierCode };
  if (
    options.carrierCode &&
    eligibility.accepted &&
    eligibility.carrierCode !== options.carrierCode
  )
    return {
      skipped: true,
      reason: "O pedido está associado a outra transportadora.",
      orderId: String(orderId),
    };
  if (!eligibility.accepted)
    return {
      skipped: true,
      reason: eligibility.reason,
      orderId: String(orderId),
    };
  const carrierCode = eligibility.carrierCode;
  if (!carrierCode)
    return {
      skipped: true,
      reason: "Transportadora não configurada.",
      orderId: String(orderId),
    };
  const quoteInput = options.quoteInput || await buildOrderQuote(order),
    carrier = options.carrier || getCarrierAdapter(carrierCode);
  if (!carrier) throw new ValidationError("Adaptador da transportadora não registrado.");
  if (typeof carrier.buildQuotePayload !== "function")
    throw new ValidationError("Adaptador sem montagem de payload de cotação.");
  const payload = carrier.buildQuotePayload(quoteInput);
  const quote = await carrier.quote(payload),
    result = carrier.normalizeQuoteResponse
      ? carrier.normalizeQuoteResponse(quote)
      : (quote && quote.data) || quote || {};
  const quoteSummary = summarizeFreightQuote(result);
  let invoice = invoiceDetails(order);
  if (invoice.id && !(invoice.dataEmissao || invoice.emissao || invoice.data)) {
    try {
      invoice = (await bling.getNotaFiscal(invoice.id)) || invoice;
    } catch (error) {
      console.warn("Não foi possível obter a emissão da NF-e do pedido", order.id, error.message);
    }
  }
  const nf = invoice.numero || null;
  const invoiceIssuedAt = parseDate(
    invoice.dataEmissao || invoice.emissao || invoice.data,
  );
  const carrierCnpj = await trackingCnpjForCarrier(carrier, order, options.quoteInput);
  const now = Date.now(),
    quoteFingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify({ quoteInput, currentFreight: order.transporte?.frete ?? null }))
      .digest("hex"),
    trackingContext = {
      orderId: String(order.id),
      orderNumber: orderNumber(order),
      invoiceNumber: nf ? String(nf) : null,
      invoiceIssuedAt,
      carrierCnpj: carrierCnpj || null,
      carrierCode,
      quoteInput,
      orderInputFingerprint: crypto.createHash("sha256").update(JSON.stringify({
        itens: order.itens || [],
        contatoId: order.contato?.id || null,
        totalProdutos: order.totalProdutos ?? null,
        total: order.total ?? null,
      })).digest("hex"),
      quoteId: quoteSummary.providerQuoteId,
      nextTrackingAt: now + Number(process.env.TRACKING_INITIAL_DELAY_MINUTES || 30) * 60000,
      now,
    };
  if (options.persistShipment !== false) statements.saveShipment.run(trackingContext);
  return {
    orderId: String(order.id),
    carrierCode,
    quote: quoteSummary,
    quoteFingerprint,
    trackingContext,
  };
}
async function requestFreightQuote(orderId, options = {}) {
  const result = await quoteOrder(orderId, {
    ...options,
    persistShipment: false,
  });
  if (result.skipped) throw new ValidationError(result.reason, 422);
  const now = Date.now(),
    quoteId = crypto.randomBytes(24).toString("base64url"),
    expiresAt = now + 30 * 60 * 1000;
  statements.expireFreightQuotes.run(now);
  statements.createFreightQuote.run({
    id: quoteId,
    orderId: result.orderId,
    carrierCode: result.carrierCode,
    freightAmount: result.quote.freight,
    deliveryEstimate: result.quote.deliveryEstimate,
    providerQuoteId: result.quote.providerQuoteId,
    quoteFingerprint: result.quoteFingerprint,
    trackingJson: JSON.stringify(result.trackingContext),
    expiresAt,
    createdAt: now,
  });
  return {
    quoteId,
    orderId: result.orderId,
    carrier: result.carrierCode,
    quote: result.quote,
    status: "awaiting_approval",
    expiresAt: new Date(expiresAt).toISOString(),
  };
}
async function findPedidoVendaIdByNumber(orderNumber) {
  const number = String(orderNumber == null ? "" : orderNumber).trim();
  if (!/^\d+$/.test(number))
    throw new ValidationError("Número da venda inválido.", 400);

  const response = await bling.listarPedidosVenda({
      numero: number,
      pagina: 1,
      limite: 100,
    }),
    orders = Array.isArray(response)
      ? response
      : Array.isArray(response && response.data)
        ? response.data
        : [],
    matches = orders.filter(
      (order) => String(order && order.numero).trim() === number,
    );

  const uniqueMatches = [...new Map(matches.filter((order) => order && order.id)
    .map((order) => [String(order.id), order])).values()];
  if (!uniqueMatches.length)
    throw new ValidationError(
      `Venda número ${number} não encontrada no Bling.`,
      404,
    );
  if (uniqueMatches.length > 1)
    throw new ValidationError(
      `Mais de uma venda número ${number} foi encontrada. Use o ID interno do pedido.`,
      409,
    );
  return String(uniqueMatches[0].id);
}
async function requestFreightQuoteByOrderNumber(orderNumber, webInput) {
  const orderId = await findPedidoVendaIdByNumber(orderNumber);
  console.info("Número da venda resolvido pelo Bling", {
    orderNumber: String(orderNumber).trim(),
    internalOrderId: orderId,
  });
  const quote = await requestFreightQuote(orderId, {
    carrierCode: "braspress",
    quoteInput: webInput ? normalizeWebQuoteInput(webInput) : undefined,
  });
  return { ...quote, orderNumber: String(orderNumber).trim() };
}
async function applyFreightQuote(orderId, quoteId, options = {}) {
  const now = Date.now();
  statements.expireFreightQuotes.run(now);
  let row = statements.getFreightQuote.get({ id: quoteId, orderId: String(orderId) });
  if (!row) throw new ValidationError("Cotação não encontrada para este pedido.", 404);
  if (row.status === "expired")
    throw new ValidationError("Cotação expirada. Solicite uma nova cotação.", 410);
  if (row.status !== "pending")
    throw new ValidationError("Cotação já aplicada ou em processamento.", 409);
  if (!statements.claimFreightQuote.run({ id: quoteId, orderId: String(orderId), now }).changes)
    throw new ValidationError("Cotação já aplicada ou em processamento.", 409);
  try {
    const response = await bling.getPedidoVenda(orderId),
      order = normalizePedidoVenda(response, orderId);
    if (!order.id) {
      console.warn("Bling não retornou um pedido reconhecível ao aplicar frete", {
        requestedOrderId: String(orderId),
        responseType: Array.isArray(response) ? "array" : typeof response,
        responseKeys:
          response && typeof response === "object" && !Array.isArray(response)
            ? Object.keys(response).slice(0, 20)
            : [],
      });
      throw new ValidationError("Pedido não encontrado no Bling.", 404);
    }
    let eligibility = shouldQuoteOrder(order);
    if (
      options.carrierCode &&
      !eligibility.accepted &&
      eligibility.reason === "Transportadora não configurada."
    )
      eligibility = { accepted: true, carrierCode: options.carrierCode };
    if (!eligibility.accepted || eligibility.carrierCode !== row.carrier_code)
      throw new ValidationError(
        "O pedido mudou desde a cotação. Solicite uma nova cotação para a logística atual.",
        409,
      );
    const tracking = JSON.parse(row.tracking_json),
      currentQuoteInput = tracking.quoteInput || await buildOrderQuote(order),
      currentOrderFingerprint = crypto.createHash("sha256").update(JSON.stringify({
        itens: order.itens || [],
        contatoId: order.contato?.id || null,
        totalProdutos: order.totalProdutos ?? null,
        total: order.total ?? null,
      })).digest("hex"),
      currentFingerprint = crypto
        .createHash("sha256")
        .update(JSON.stringify({
          quoteInput: currentQuoteInput,
          currentFreight: order.transporte?.frete ?? null,
        }))
        .digest("hex");
    if (
      currentFingerprint !== row.quote_fingerprint ||
      (tracking.orderInputFingerprint && tracking.orderInputFingerprint !== currentOrderFingerprint)
    )
      throw new ValidationError(
        "Os dados do pedido ou o frete mudaram desde a cotação. Solicite uma nova cotação.",
        409,
      );
    await bling.updatePedidoVendaFreight(orderId, row.freight_amount);
    const appliedAt = Date.now();
    tracking.now = appliedAt;
    tracking.nextTrackingAt =
      appliedAt + Number(process.env.TRACKING_INITIAL_DELAY_MINUTES || 30) * 60000;
    statements.saveShipment.run(tracking);
    statements.markFreightQuoteApplied.run({ id: quoteId, now: appliedAt });
    return {
      orderId: String(orderId),
      status: "applied",
      freight: row.freight_amount,
      deliveryEstimate: row.delivery_estimate,
    };
  } catch (error) {
    statements.releaseFreightQuote.run({ id: quoteId });
    throw error;
  }
}
async function applyFreightQuoteByOrderNumber(orderNumber, quoteId) {
  const orderId = await findPedidoVendaIdByNumber(orderNumber),
    result = await applyFreightQuote(orderId, quoteId, {
      carrierCode: "braspress",
    });
  return { ...result, orderNumber: String(orderNumber).trim() };
}
function isDelivered(knowledge) {
  if (knowledge.dataEntrega) return true;
  const status = String(knowledge.status || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return !/nao\s+entregue/.test(status) &&
    /(entregue|entrega realizada|entrega concluida|finalizado)/.test(status);
}
function trackingState(knowledge) {
  const status = String(knowledge.status || "").trim();
  return isDelivered(knowledge) ? "delivered" : status || "in_transit";
}
function latestOccurrence(knowledge) {
  const timeline = Array.isArray(knowledge.timeline) ? knowledge.timeline : [];
  const latest = timeline.filter((event) => event && event.descricao).at(-1);
  return knowledge.ultimaOcorrencia || (latest && latest.descricao) || null;
}
function auditTracking(row, data) {
  statements.insertTrackingAudit.run({
    orderId: row.order_id,
    invoiceNumber: row.invoice_number,
    endpoint: data.endpoint || null,
    outcome: data.outcome,
    httpStatus: data.httpStatus || null,
    trackingNumber: data.knowledge && data.knowledge.numero
      ? String(data.knowledge.numero)
      : null,
    transportStatus: data.knowledge && data.knowledge.status
      ? String(data.knowledge.status)
      : null,
    latestOccurrence: data.knowledge ? latestOccurrence(data.knowledge) : null,
    occurrencesJson: JSON.stringify(
      (data.knowledge && data.knowledge.ocorrencias) || [],
    ),
    errorMessage: data.errorMessage || null,
    createdAt: Date.now(),
  });
}
function responseId(response) {
  const body = (response && response.data) || response || {};
  return body.idObjeto || body.id || (body.objeto && body.objeto.id) || null;
}
function logisticsIdFromOrder(order) {
  return (
    getPath(order, "transporte.transportadora.id") ||
    getPath(order, "transporte.logistica.id") ||
    getPath(order, "logistica.id") ||
    process.env.BLING_LOGISTICS_ID ||
    null
  );
}
function logisticsObjectPayload(order, knowledge, delivered) {
  const occurrence = latestOccurrence(knowledge);
  const pendencies = Array.isArray(knowledge.ocorrencias)
    ? knowledge.ocorrencias
        .filter((item) => item && item.descricao)
        .map((item) => item.data ? item.descricao + " (" + item.data + ")" : item.descricao)
    : [];
  const timeline = Array.isArray(knowledge.timeline)
    ? knowledge.timeline
        .filter((item) => item && item.descricao)
        .map((item) => item.data ? item.descricao + " (" + item.data + ")" : item.descricao)
    : [];
  const observation = [
    "Braspress status: " + String(knowledge.status || "indisponível"),
    occurrence ? "Última ocorrência: " + occurrence : null,
    knowledge.dataOcorrencia ? "Data ocorrência: " + knowledge.dataOcorrencia : null,
    pendencies.length ? "Pendências: " + pendencies.join(" | ") : null,
    timeline.length ? "Timeline: " + timeline.join(" | ") : null,
  ].filter(Boolean).join("\n").slice(0, 4000);
  const mappedStatus = delivered
    ? process.env.BLING_LOGISTICS_STATUS_DELIVERED || "ENTREGUE"
    : process.env.BLING_LOGISTICS_STATUS_IN_TRANSIT || knowledge.status || "EM_TRANSITO";
  const payload = {
    idPedidoVenda: Number(order.id) || order.id,
    codigoRastreamento: String(knowledge.numero),
    situacao: mappedStatus,
    observacao: observation,
  };
  if (knowledge.previsaoEntrega) payload.previsaoEntrega = knowledge.previsaoEntrega;
  if (knowledge.dataEntrega) payload.dataEntrega = knowledge.dataEntrega;
  const logisticId = logisticsIdFromOrder(order);
  if (logisticId) payload.idLogistica = Number(logisticId) || logisticId;
  if (process.env.BRASPRESS_TRACKING_URL) {
    payload.urlRastreamento = process.env.BRASPRESS_TRACKING_URL;
  }
  return payload;
}
async function syncTracking() {
  const now = Date.now();
  const ageDays = Number(process.env.BRASPRESS_TRACKING_MAX_AGE_DAYS || 90);
  if (!Number.isFinite(ageDays) || ageDays <= 0) {
    throw new Error("BRASPRESS_TRACKING_MAX_AGE_DAYS precisa ser positivo.");
  }
  const allowOrderFallback = process.env.BRASPRESS_TRACKING_ORDER_FALLBACK === "true";
  const query = {
    now,
    cutoff: now - ageDays * 24 * 60 * 60 * 1000,
    allowOrderFallback: allowOrderFallback ? 1 : 0,
    limit: Number(process.env.TRACKING_BATCH_SIZE || 50),
  };
  const rows = statements.dueShipments.all(query), results = [];
  for (const row of rows) {
    const attemptedAt = Date.now();
    let endpoint = null;
    try {
      const carrier = getCarrierAdapter(row.carrier_code);
      if (!carrier)
        throw new Error(
          "Adaptador de transportadora não registrado: " + row.carrier_code,
        );
      const orderResponse = await bling.getPedidoVenda(row.order_id);
      const order = (orderResponse && orderResponse.data) || orderResponse || {};
      let invoice = invoiceDetails(order);
      if (invoice.id && !(invoice.dataEmissao || invoice.emissao || invoice.data)) {
        try {
          invoice = (await bling.getNotaFiscal(invoice.id)) || invoice;
        } catch (error) {
          console.warn("Não foi possível consultar a NF-e no Bling", row.order_id, error.message);
        }
      }
      const invoiceNumber = String(row.invoice_number || invoice.numero || "").replace(/\D/g, "");
      const invoiceIssuedAt = row.invoice_issued_at || parseDate(
        invoice.dataEmissao || invoice.emissao || invoice.data,
      );
      const cnpj =
        row.carrier_cnpj || (await trackingCnpjForCarrier(carrier, order));
      if (invoiceIssuedAt) {
        statements.updateShipmentInvoice.run({
          orderId: row.order_id,
          invoiceNumber: invoiceNumber || null,
          invoiceIssuedAt,
          carrierCnpj: cnpj || null,
          now: attemptedAt,
        });
      }
      if (!invoiceIssuedAt) {
        auditTracking(row, { outcome: "waiting_invoice_date", errorMessage: "Data de emissão da NF-e indisponível no Bling." });
        results.push({ orderId: row.order_id, state: "waiting_invoice_date" });
        continue;
      }
      if (invoiceIssuedAt < query.cutoff) {
        auditTracking(row, { outcome: "outside_90_day_window", errorMessage: "NF-e fora da janela de consulta Braspress." });
        results.push({ orderId: row.order_id, state: "outside_90_day_window" });
        continue;
      }
      let response;
      if (invoiceNumber) {
        endpoint = "byNf";
        response = await carrier.getTrackingByInvoice(cnpj, invoiceNumber);
      } else if (allowOrderFallback && row.order_number) {
        endpoint = "byNumPedido";
        response = await carrier.getTrackingByOrder(cnpj, row.order_number);
      } else {
        auditTracking(row, { outcome: "waiting_invoice", errorMessage: "NF-e ainda não associada ao pedido." });
        results.push({ orderId: row.order_id, state: "waiting_invoice" });
        continue;
      }

      const parsed = carrier.parseTrackingResponse(response);
      const knowledge = parsed.conhecimento;
      if (!knowledge) {
        statements.saveTracking.run({
          orderId: row.order_id,
          trackingJson: JSON.stringify(parsed.body),
          trackingState: row.tracking_state || "pending",
          invoiceNumber: row.invoice_number,
          blingObjectId: row.bling_object_id,
          now: attemptedAt,
          nextTrackingAt:
            attemptedAt + Number(process.env.TRACKING_RETRY_MINUTES || 60) * 60000,
        });
        auditTracking(row, { endpoint, outcome: "awaiting_posting", httpStatus: 200 });
        results.push({ orderId: row.order_id, state: "pending" });
        continue;
      }
      if (!knowledge.numero) {
        throw new Error("Conhecimento Braspress retornado sem o campo numero.");
      }

      const responseNfs = Array.isArray(knowledge.notasFiscais) ? knowledge.notasFiscais : [];
      const matchedInvoice = responseNfs.some((nf) =>
        String(nf && nf.numero || "").replace(/\D/g, "") === invoiceNumber,
      );
      if (invoiceNumber && responseNfs.length && !matchedInvoice) {
        throw new Error("A NF-e retornada pela Braspress não corresponde à NF-e consultada.");
      }
      const delivered = isDelivered(knowledge);
      const state = trackingState(knowledge);
      const payload = logisticsObjectPayload(order, knowledge, delivered);
      const savedObject = await bling.saveLogisticsObject(
        row.bling_object_id ||
          getPath(order, "transporte.objetoLogistico.id") ||
          getPath(order, "transporte.objeto.id") ||
          getPath(order, "logistica.objetoLogistico.id") ||
          getPath(order, "logistica.objeto.id"),
        payload,
      );
      const objectId = responseId(savedObject) || row.bling_object_id || null;
      const pendingOccurrences = Array.isArray(knowledge.ocorrencias) ? knowledge.ocorrencias : [];
      const oldKnowledge = row.tracking_json ? (() => { try { return JSON.parse(row.tracking_json); } catch (_) { return {}; } })() : {};
      const occurrenceChanged = JSON.stringify(oldKnowledge.ocorrencias || []) !== JSON.stringify(pendingOccurrences);
      const nf = responseNfs.find((item) => String(item.numero || "").replace(/\D/g, "") === invoiceNumber);
      statements.saveTracking.run({
        orderId: row.order_id,
        trackingJson: JSON.stringify(knowledge),
        trackingState: state,
        invoiceNumber: nf ? String(nf.numero) : row.invoice_number,
        blingObjectId: objectId,
        now: attemptedAt,
        nextTrackingAt:
          attemptedAt + Number(process.env.TRACKING_POLL_MINUTES || 120) * 60000,
      });
      auditTracking(row, { endpoint, outcome: delivered ? "delivered" : "updated", httpStatus: 200, knowledge });
      if (pendingOccurrences.length && occurrenceChanged) {
        await sendAlert("Braspress informou ocorrência pendente", {
          message: pendingOccurrences.map((item) => item.descricao + (item.data ? " (" + item.data + ")" : "")).join("; "),
        }, { orderId: row.order_id });
      }
      results.push({ orderId: row.order_id, state });
    } catch (error) {
      const notFound = error.name === "BraspressApiError" &&
        Number(error.statusCode || (error.response && error.response.status)) === 404;
      const outcome = notFound ? "awaiting_posting" : "error";
      statements.saveTracking.run({
        orderId: row.order_id,
        trackingJson: row.tracking_json,
        trackingState: notFound ? "pending" : row.tracking_state || "pending",
        invoiceNumber: row.invoice_number,
        blingObjectId: row.bling_object_id,
        now: attemptedAt,
        nextTrackingAt:
          attemptedAt + Number(process.env.TRACKING_RETRY_MINUTES || 60) * 60000,
      });
      auditTracking(row, { endpoint, outcome, httpStatus: error.statusCode || (error.response && error.response.status), errorMessage: error.message });
      if (!notFound) await sendAlert("Falha ao sincronizar tracking", error, { orderId: row.order_id });
      results.push({ orderId: row.order_id, state: outcome, error: notFound ? undefined : error.message });
    }
  }
  return { processed: results.length, results };
}
async function handleOrderWebhook(event) {
  return {
    ignored: true,
    reason: "A cotação agora exige solicitação explícita para evitar cotações em toda atualização do pedido.",
    eventId: event && event.eventId,
  };
}
module.exports = {
  ValidationError,
  buildOrderQuote,
  handleOrderWebhook,
  quoteOrder,
  requestFreightQuote,
  requestFreightQuoteByOrderNumber,
  getFreightQuoteDraftByOrderNumber,
  applyFreightQuote,
  applyFreightQuoteByOrderNumber,
  parseDate,
  trackingState,
  isDelivered,
  logisticsObjectPayload,
  shouldQuoteOrder,
  syncTracking,
};
