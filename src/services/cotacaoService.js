"use strict";

const crypto = require("node:crypto");
const bling = require("./blingApi");
const integration = require("./integracao");
const { db, statements } = require("../db");
const { listActiveQuoteCarriers, listQuoteCarrierOptions } = require("../carriers");

const ValidationError = integration.ValidationError;
const digits = (value) => String(value == null ? "" : value).replace(/\D/g, "");

function unwrap(value) {
  let result = value;
  for (let i = 0; i < 4; i += 1) {
    if (Array.isArray(result)) {
      result = result[0];
      continue;
    }
    if (
      result &&
      typeof result === "object" &&
      !result.id &&
      result.data &&
      typeof result.data === "object"
    ) {
      result = result.data;
      continue;
    }
    break;
  }
  return result && typeof result === "object" && !Array.isArray(result)
    ? result
    : {};
}

function httpStatus(error) {
  return Number(
    (error && error.response && error.response.status) ||
      (error && error.statusCode) ||
      0,
  );
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function customerName(order, contact) {
  const nestedContact = contact && contact.contato && typeof contact.contato === "object"
    ? contact.contato
    : {};
  const orderContact = order && order.contato && typeof order.contato === "object"
    ? order.contato
    : {};
  const customer = order && order.cliente && typeof order.cliente === "object"
    ? order.cliente
    : {};
  return firstText(
    contact && contact.nome,
    contact && contact.nomeFantasia,
    contact && contact.razaoSocial,
    contact && contact.nomeCompleto,
    nestedContact.nome,
    nestedContact.nomeFantasia,
    nestedContact.razaoSocial,
    orderContact.nome,
    orderContact.nomeFantasia,
    customer.nome,
    customer.nomeFantasia,
    order && order.nomeCliente,
  );
}

async function resolveOrder(pedido) {
  const requested = String(pedido == null ? "" : pedido).trim();
  if (!/^\d{1,20}$/.test(requested))
    throw new ValidationError("Informe o ID interno ou o número visível do pedido.", 400);

  try {
    const response = await bling.getPedidoVenda(requested);
    const data = unwrap(response);
    if (data.id) return integration.normalizePedidoVenda(data, requested);
  } catch (error) {
    if (httpStatus(error) !== 404) throw error;
  }

  const orderId = await integration.findPedidoVendaIdByNumber(requested);
  const response = await bling.getPedidoVenda(orderId);
  const data = unwrap(response);
  const order = data.id
    ? integration.normalizePedidoVenda(data, orderId)
    : {};
  if (!order.id) throw new ValidationError("Pedido não encontrado no Bling.", 404);
  return order;
}

async function loadContact(order) {
  const contact = order.contato || {};
  if (!contact.id) return contact;
  const hasCep = integration.postalCodeFromOrder(order, contact);
  const hasDocument = contact.numeroDocumento || contact.cnpj || contact.cpf;
  const hasUf = contact.uf ||
    (contact.enderecoEntrega && contact.enderecoEntrega.uf) ||
    (contact.endereco && contact.endereco.uf);
  if (hasCep && hasDocument && hasUf && customerName(order, contact)) return contact;
  const response = await bling.request(
    "GET",
    "/contatos/" + encodeURIComponent(String(contact.id)),
  );
  const details = unwrap(response);
  const detailContact = details.contato && typeof details.contato === "object"
    ? details.contato
    : details;
  return { ...contact, ...detailContact };
}

async function loadProducts(order) {
  const items = Array.isArray(order.itens) ? order.itens : [];
  if (!items.length) throw new ValidationError("Pedido sem itens.");
  const detailedItems = await Promise.all(items.map(async (item) => {
    const embedded = item && item.produto;
    const id = (embedded && embedded.id) || item.idProduto || item.produtoId;
    const sku = String((embedded && embedded.codigo) || item.codigo || item.descricao || "sem-SKU");
    if (!id)
      throw new ValidationError("Não foi possível identificar o ID do produto/SKU " + sku + " no pedido.");
    let productResponse;
    try {
      productResponse = await bling.getProduto(id);
    } catch (error) {
      if (httpStatus(error) === 404)
        throw new ValidationError("Produto/SKU " + sku + " não encontrado no Bling.");
      throw error;
    }
    const product = unwrap(productResponse);
    if (!product.id && !product.codigo)
      throw new ValidationError("O Bling não retornou o cadastro do produto/SKU " + sku + ".");
    return { ...item, produto: product };
  }));
  return { ...order, itens: detailedItems };
}

function protocolDate(now) {
  const date = new Date(now);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("");
}

function createProtocol(now) {
  return "COT-" + protocolDate(now) + "-" + crypto.randomBytes(2).toString("hex").toUpperCase();
}

function quoteSummary(row) {
  let summary = {};
  try {
    summary = JSON.parse(row.resumo_json || "{}");
  } catch (_) {}
  return {
    id: row.id,
    protocolo: row.protocolo,
    pedidoId: String(row.pedido_id),
    pedidoNumero: String(row.pedido_numero),
    clienteNome: row.cliente_nome,
    cepDestino: row.cep_destino,
    ufDestino: row.uf_destino,
    pesoTotal: Number(row.peso_total),
    valorMercadoria: Number(row.valor_mercadoria),
    status: row.status,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    resumo: summary,
  };
}

function optionFromRow(row) {
  return {
    id: row.id,
    transportadora: row.transportadora,
    servico: row.servico || null,
    modal: row.modal,
    valorFrete: row.valor_frete == null ? null : Number(row.valor_frete),
    prazoDias: row.prazo_dias == null ? null : Number(row.prazo_dias),
    protocoloTransportadora: row.protocolo_transportadora || null,
    erroMensagem: row.erro_mensagem || null,
  };
}

function rawJson(value) {
  let serialized;
  try {
    serialized = JSON.stringify(value == null ? null : value);
  } catch (_) {
    serialized = JSON.stringify({ error: "Resposta não serializável" });
  }
  return serialized.length > 100000 ? serialized.slice(0, 100000) : serialized;
}

function normalizedOptions(protocol, carrierResults, now) {
  const saved = [];
  for (const result of carrierResults) {
    if (result.status === "fulfilled") {
      const options = Array.isArray(result.value) ? result.value : [result.value];
      const before = saved.length;
      for (const option of options) {
        if (option && option.erroMensagem) {
          saved.push({
            transportadora: String(option.transportadora || result.carrier?.displayName || result.carrier?.code || "Transportadora"),
            servico: option.servico == null ? null : String(option.servico),
            modal: ["RODOVIARIO", "AEREO", "FLUVIAL"].includes(option.modal) ? option.modal : null,
            valorFrete: null,
            prazoDias: null,
            protocoloTransportadora: null,
            erroMensagem: String(option.erroMensagem).slice(0, 1000),
            rawPayload: option.raw == null ? null : rawJson(option.raw),
            createdAt: now,
          });
          continue;
        }
        const price = Number(option && option.valorFrete);
        if (!option || !option.transportadora ||
            !["RODOVIARIO", "AEREO", "FLUVIAL"].includes(option.modal) ||
            !Number.isFinite(price) || price <= 0) continue;
        saved.push({
          transportadora: String(option.transportadora),
          servico: option.servico == null ? null : String(option.servico),
          modal: String(option.modal),
          valorFrete: price,
          prazoDias: option.prazoDias != null && Number.isFinite(Number(option.prazoDias))
            ? Math.ceil(Number(option.prazoDias))
            : null,
          protocoloTransportadora: option.protocoloTransportadora == null ? null : String(option.protocoloTransportadora),
          erroMensagem: null,
          rawPayload: rawJson(option.raw),
          createdAt: now,
        });
      }
      if (saved.length === before) {
        const carrier = result.carrier;
        saved.push({
          transportadora: carrier ? carrier.displayName || carrier.code : "Transportadora",
          servico: null,
          modal: null,
          valorFrete: null,
          prazoDias: null,
          protocoloTransportadora: null,
          erroMensagem: "O adaptador não retornou opções de frete válidas.",
          rawPayload: null,
          createdAt: now,
        });
      }
      continue;
    }
    const carrier = result.carrier;
    saved.push({
      transportadora: carrier ? carrier.displayName || carrier.code : "Transportadora",
      servico: null,
      modal: null,
      valorFrete: null,
      prazoDias: null,
      protocoloTransportadora: null,
      erroMensagem: String(result.reason && result.reason.message || "Falha na cotação da transportadora.").slice(0, 1000),
      rawPayload: null,
      createdAt: now,
    });
  }
  return saved;
}

function normalizeModal(value) {
  const key = String(value || "").trim().toUpperCase();
  const normalized = {
    "RODOVIÁRIO": "RODOVIARIO",
    R: "RODOVIARIO",
    "AÉREO": "AEREO",
    A: "AEREO",
    FLUVIAL: "FLUVIAL",
  }[key] || key;
  return ["RODOVIARIO", "AEREO", "FLUVIAL"].includes(normalized)
    ? normalized
    : null;
}

function selectQuoteCarriers(requestedSelection) {
  const active = listActiveQuoteCarriers();
  if (!active.length)
    throw new ValidationError("Nenhuma transportadora ativa e configurada para cotação.", 503);
  if (requestedSelection == null) {
    return active.map((carrier) => ({
      carrier,
      modals: carrier.quoteModals || [],
    }));
  }
  if (!requestedSelection || typeof requestedSelection !== "object" || Array.isArray(requestedSelection))
    throw new ValidationError("Seleção de transportadoras inválida.", 400);

  const requestedCodes = Object.keys(requestedSelection);
  if (!requestedCodes.length)
    throw new ValidationError("Selecione ao menos uma transportadora e modalidade.", 400);

  const activeByCode = new Map(active.map((carrier) => [carrier.code, carrier]));
  for (const code of requestedCodes) {
    if (!activeByCode.has(code))
      throw new ValidationError("Transportadora não configurada ou indisponível: " + code + ".", 400);
  }

  const selected = [];
  for (const [code, rawModals] of Object.entries(requestedSelection)) {
    if (!Array.isArray(rawModals))
      throw new ValidationError("As modalidades de " + code + " devem ser enviadas como uma lista.", 400);
    if (!rawModals.length) continue;
    const carrier = activeByCode.get(code);
    const supported = new Set(carrier.quoteModals || []);
    const modals = [...new Set(rawModals.map(normalizeModal).filter(Boolean))];
    if (modals.length !== rawModals.length || modals.some((modal) => !supported.has(modal)))
      throw new ValidationError("Modalidade inválida para " + carrier.displayName + ".", 400);
    selected.push({ carrier, modals });
  }
  if (!selected.length)
    throw new ValidationError("Selecione ao menos uma modalidade para cotar.", 400);
  return selected;
}

async function cotarPedido(pedido, requestedSelection) {
  const selectedCarriers = selectQuoteCarriers(requestedSelection);
  const order = await resolveOrder(pedido);
  const contact = await loadContact(order);
  const withProducts = await loadProducts({ ...order, contato: contact });
  const enrichedOrder = { ...withProducts, contato: contact };
  const freightInput = await integration.buildOrderQuote(enrichedOrder);
  const cep = digits(integration.postalCodeFromOrder(enrichedOrder, contact));
  if (cep.length !== 8)
    throw new ValidationError("CEP de destino ausente ou inválido no pedido/contato do Bling.");
  const document = digits(contact.numeroDocumento || contact.cnpj || contact.cpf || freightInput.cnpjDestinatario);
  if (![11, 14].includes(document.length))
    throw new ValidationError("CPF/CNPJ do cliente ausente ou inválido no contato do pedido.");

  const incomplete = (freightInput.itens || []).find((item) =>
    !Number.isFinite(Number(item.pesoUnitario)) || Number(item.pesoUnitario) <= 0 ||
    !item.dimensoes || item.valorUnitario == null || !Number.isFinite(Number(item.valorUnitario)),
  );
  if (incomplete) {
    const reason = !Number.isFinite(Number(incomplete.pesoUnitario)) || Number(incomplete.pesoUnitario) <= 0
      ? "peso bruto ausente ou inválido"
      : !incomplete.dimensoes
        ? "dimensões ausentes ou inválidas"
        : "valor do item ausente ou inválido";
    throw new ValidationError(
      "Cadastro incompleto no produto/SKU " + incomplete.sku + ": " + reason + ".",
    );
  }
  const lineValue = (freightInput.itens || []).reduce(
    (sum, item) => sum + Math.max(0, Number(item.valorUnitario || 0)) * Number(item.quantidade || 0),
    0,
  );
  const declaredOrderValue = Number(order.totalProdutos);
  const merchandiseValue = Number.isFinite(declaredOrderValue) && declaredOrderValue > 0
    ? declaredOrderValue
    : lineValue || Number(freightInput.vlrMercadoria);
  if (!Number.isFinite(merchandiseValue) || merchandiseValue <= 0)
    throw new ValidationError("Valor total da mercadoria ausente ou inválido.");

  freightInput.cepDestino = cep;
  freightInput.cnpjDestinatario = document;
  freightInput.contatoTelefone = contact.telefone || contact.celular ||
    contact.telefoneComercial || contact.telefoneResidencial ||
    (contact.enderecoEntrega && contact.enderecoEntrega.telefone) || "";
  freightInput.clienteNome = customerName(enrichedOrder, contact);
  freightInput.vlrMercadoria = Number(merchandiseValue.toFixed(2));
  freightInput.pedidoNumero = String(order.numero || order.numeroLoja || pedido).trim();

  const settledCarriers = await Promise.allSettled(
    selectedCarriers.map(({ carrier, modals }) => carrier.quoteOptions(freightInput, modals)),
  );
  const carrierResults = settledCarriers.map((result, index) => ({
    ...result,
    carrier: selectedCarriers[index].carrier,
  }));

  const now = Date.now();
  let protocol = createProtocol(now);
  let attempts = 0;
  while (statements.findCotacaoByProtocol.get(protocol) && attempts < 20) {
    protocol = createProtocol(now);
    attempts += 1;
  }
  if (statements.findCotacaoByProtocol.get(protocol))
    throw new Error("Não foi possível gerar um protocolo único de cotação.");
  const number = String(order.numero || order.numeroLoja || pedido).trim();
  const uf = String(freightInput.clienteUf || contact.uf || "").trim().toUpperCase() || null;
  const summary = {
    pedidoId: String(order.id),
    pedidoNumero: number,
    clienteNome: customerName(enrichedOrder, contact),
    cepDestino: cep,
    ufDestino: uf,
    pesoTotal: Number(freightInput.peso),
    volumes: Number(freightInput.volumes),
    valorMercadoria: Number(freightInput.vlrMercadoria),
    itens: freightInput.itens.map((item) => ({
      sku: item.sku,
      nome: item.nome,
      quantidade: item.quantidade,
      pesoUnitario: item.pesoUnitario,
      dimensoesMetros: item.dimensoes,
      valorUnitario: item.valorUnitario,
    })),
  };
  const options = normalizedOptions(protocol, carrierResults, now);
  const successful = options.filter((option) => option.valorFrete != null);
  const failed = options.length - successful.length;
  const status = !successful.length ? "failed" : failed ? "partial" : "completed";

  const save = db.transaction(() => {
    const inserted = statements.insertCotacao.run({
      protocolo: protocol,
      pedidoId: String(order.id),
      pedidoNumero: number,
      clienteNome: summary.clienteNome,
      cepDestino: cep,
      ufDestino: uf,
      pesoTotal: summary.pesoTotal,
      valorMercadoria: summary.valorMercadoria,
      status,
      resumoJson: JSON.stringify(summary),
      createdAt: now,
    });
    for (const option of options) {
      statements.insertCotacaoOpcao.run({
        cotacaoId: inserted.lastInsertRowid,
        transportadora: option.transportadora,
        servico: option.servico,
        modal: option.modal,
        valorFrete: option.valorFrete,
        prazoDias: option.prazoDias,
        protocoloTransportadora: option.protocoloTransportadora,
        erroMensagem: option.erroMensagem,
        rawPayload: option.rawPayload,
        createdAt: option.createdAt,
      });
    }
    return inserted.lastInsertRowid;
  });
  const cotacaoId = save();
  const row = statements.findCotacaoByProtocol.get(protocol);
  return {
    ...quoteSummary(row),
    opcoes: statements.listCotacaoOpcoes.all(cotacaoId).map(optionFromRow),
  };
}

function listarCotacoes(limit = 30) {
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  return statements.listCotacoes.all(safeLimit).map(quoteSummary);
}

function obterCotacao(protocol) {
  const row = statements.findCotacaoByProtocol.get(String(protocol));
  if (!row) throw new ValidationError("Cotação não encontrada.", 404);
  return {
    ...quoteSummary(row),
    opcoes: statements.listCotacaoOpcoes.all(row.id).map(optionFromRow),
  };
}

function listarTransportadoras() {
  return listQuoteCarrierOptions();
}

module.exports = {
  cotarPedido,
  listarCotacoes,
  listarTransportadoras,
  obterCotacao,
};
