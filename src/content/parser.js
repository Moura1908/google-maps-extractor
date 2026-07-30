'use strict';

/**
 * Parser do payload interno de busca do Google Maps.
 *
 * O Maps não expõe API nas páginas de busca: a listagem trafega como um blob
 * JSON com prefixo anti-hijacking e arrays *posicionais* — sem nome de campo.
 * Os índices abaixo vieram de engenharia reversa e são a peça mais frágil da
 * extensão: quando o Google reordena o array, é exatamente aqui que quebra.
 *
 * Estrutura: corpo -> envelope.d (string) -> array gigante -> [64] é o feed.
 * Cada item do feed guarda os dados no ÚLTIMO elemento do próprio array.
 *
 * Mapa completo, verificado e versionado: docs/payload-map.md — inclui o
 * procedimento de remapeamento quando um índice quebrar.
 */

/** Índices conhecidos dentro do registro de um estabelecimento. */
const FIELD_PATHS = {
  name: [11],
  website: [7, 0],
  phone: [178, 0, 0],
  reviewCount: [4, 8],
  averageRating: [4, 7],
  categories: [13],
  placeID: [78],
  cID: [37, 0, 0, 29, 1],
  address: [2],
  latitude: [9, 2],
  longitude: [9, 3],
  workingHours: [203, 0],
};

/**
 * Lê um caminho de índices sem explodir quando algum nível não existe.
 * Um índice que mudou deve custar UM campo, nunca o lead inteiro.
 */
function pick(source, path, fallback = '') {
  let cursor = source;
  for (const step of path) {
    if (cursor === null || cursor === undefined) return fallback;
    cursor = cursor[step];
  }
  return cursor === null || cursor === undefined ? fallback : cursor;
}

/** Prefixo anti-JSON-hijacking que o Google antepõe ao array de resultados. */
const ANTI_HIJACKING_PREFIX = ")]}'\n";
/** Envelope legado visto em outras APIs do Google: `/*""*\/{"d": "...">}`. */
const LEGACY_ENVELOPE_PREFIX = '/*""*/';

/**
 * Desembrulha o corpo bruto da resposta de /search.
 *
 * Formato real observado: `)]}'\n` direto seguido do array gigante — sem
 * nenhum envelope por fora. Um envelope `/*""*\/{"d": ")]}'\n[...]"}"` já foi
 * visto em outras respostas do Google e é aceito aqui por precaução, mas o
 * /search de hoje não o usa (era o formato presumido antes de 2026-07-30,
 * quando se descobriu que ele nunca aparecia e zerava toda extração).
 */
function unwrapSearchBody(rawBody) {
  let text = String(rawBody);
  if (text.startsWith(LEGACY_ENVELOPE_PREFIX)) {
    const envelope = JSON.parse(text.slice(LEGACY_ENVELOPE_PREFIX.length));
    text = envelope.d;
  }
  return JSON.parse(text.slice(ANTI_HIJACKING_PREFIX.length));
}

/**
 * Horários vêm como [rótuloDoDia, índiceDaSemana, ?, [[faixa], ...]].
 * Viram colunas planas do tipo `0_segunda-feira` para caírem bem no CSV.
 */
function parseWorkingHours(entry) {
  const columns = {};
  const days = [];
  try {
    const raw = pick(entry, FIELD_PATHS.workingHours, null);
    if (!raw) return columns;
    for (const day of raw) {
      days.push({
        day: day[0],
        weekDay: day[1],
        hours: (day[3] || []).map((slot) => slot[0]).join(', '),
      });
    }
  } catch (error) {
    console.warn('[gms] erro ao processar horários:', error);
    return columns;
  }
  days.sort((a, b) => a.weekDay - b.weekDay);
  for (const day of days) columns[`${day.weekDay}_${day.day}`] = day.hours;
  return columns;
}

/** Converte um registro cru do feed em um lead. Devolve null se não der. */
function parseFeedEntry(feedItem) {
  const entry = feedItem[feedItem.length - 1];
  const name = pick(entry, FIELD_PATHS.name);
  // Sem nome não é um estabelecimento — é linha de controle do próprio feed.
  if (!name) return null;

  const workingHours = parseWorkingHours(entry);

  return {
    name,
    phone: pick(entry, FIELD_PATHS.phone),
    website: pick(entry, FIELD_PATHS.website),
    address: (pick(entry, FIELD_PATHS.address, []) || []).join(','),
    email: '',
    placeID: pick(entry, FIELD_PATHS.placeID),
    cID: pick(entry, FIELD_PATHS.cID),
    category: (pick(entry, FIELD_PATHS.categories, []) || []).join(';'),
    reviewCount: pick(entry, FIELD_PATHS.reviewCount),
    averageRating: pick(entry, FIELD_PATHS.averageRating),
    latitude: pick(entry, FIELD_PATHS.latitude),
    longitude: pick(entry, FIELD_PATHS.longitude),
    // Sinal explícito para src/shared/opportunity.js — as colunas de horário em
    // si têm nomes dinâmicos (`0_segunda-feira`), não dá para checar "tem
    // horário" varrendo chaves arbitrárias no objeto do lead.
    has_working_hours: Object.keys(workingHours).length > 0,
    ...workingHours,
  };
}

/**
 * Modo debug: guarda o último feed cru para inspeção no console da aba.
 *
 * É assim que se remapeia um índice quebrado — ou se descobre um campo novo
 * (Plus Code, status do negócio, faixa de preço) sem chutar posição:
 *
 *   copy(__gmsDebug.lastFeed[0])   // no console da aba do Maps
 */
const __gmsDebug = { lastFeed: null, lastEntry: null };
if (typeof window !== 'undefined') window.__gmsDebug = __gmsDebug;

/** Recebe o corpo bruto de /search e devolve a lista de leads encontrados. */
function parseSearchResponse(rawBody) {
  const results = unwrapSearchBody(rawBody);
  const feed = results[64];
  if (!Array.isArray(feed)) return [];

  __gmsDebug.lastFeed = feed;
  if (feed.length > 0) __gmsDebug.lastEntry = feed[0][feed[0].length - 1];

  const leads = [];
  for (const feedItem of feed) {
    try {
      const lead = parseFeedEntry(feedItem);
      if (lead) leads.push(lead);
    } catch (error) {
      console.warn('[gms] erro ao processar item do feed:', error);
    }
  }
  return leads;
}

// Exportado para os testes em Node; no content script o escopo já é compartilhado.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseSearchResponse, parseFeedEntry, unwrapSearchBody, pick, FIELD_PATHS };
}
