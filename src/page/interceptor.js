'use strict';

/**
 * Roda no MAIN world da página (declarado assim no manifest, `world: "MAIN"`),
 * não no isolated world da extensão — só nesse mundo dá pra trocar o
 * XMLHttpRequest/fetch que o próprio Maps enxerga.
 *
 * Antes disso era injetado via <script src> criado por outro content script
 * (src/content/bootstrap.js, removido). Isso perdia corrida contra o bundle do
 * Maps: o <script> injetado carrega de forma assíncrona, e se o bundle do
 * Maps capturasse `XMLHttpRequest.prototype.open`/`send` num closure ANTES do
 * nosso script terminar de carregar, as chamadas seguintes usavam o
 * closure antigo, direto o original — o patch existia, mas nunca era chamado.
 * Sintoma: 0 leads novos após a primeira leva, sem erro nenhum (visto ao vivo
 * em 2026-07-31, mesmo com o parser corrigido no dia anterior). `world: "MAIN"`
 * com `run_at: "document_start"` faz o Chrome garantir a ordem de execução
 * antes de qualquer script da própria página — sem essa corrida.
 *
 * O Google Maps não expõe API nas páginas de busca, mas ele mesmo consulta um
 * endpoint interno `/search`. Em vez de raspar o DOM renderizado, este script
 * intercepta a resposta crua dessa chamada e a repassa para o content script
 * via postMessage. Dados completos, sem depender de layout.
 *
 * Intercepta XHR **e** fetch: o Maps usa XHR hoje, mas uma migração para fetch
 * deixaria a extensão silenciosamente vazia — sem erro, sem lead, sem pista.
 */

(() => {
  const SEARCH_PATH = '/search';

  function isSearchUrl(url) {
    if (!url) return false;
    try {
      // URLs relativas ("/search?...") e absolutas do próprio Maps.
      const path = url.startsWith('http') ? new URL(url).pathname : String(url);
      return path.startsWith(SEARCH_PATH);
    } catch (error) {
      return String(url).startsWith(SEARCH_PATH);
    }
  }

  function publish(body, source) {
    if (!body) return;
    try {
      window.postMessage({ type: 'search', data: body, source }, '*');
    } catch (error) {
      console.error('[gms] falha ao repassar resposta:', error);
    }
  }

  // --- XMLHttpRequest -------------------------------------------------------
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;

  proto.open = function (method, url) {
    this._gmsUrl = url;
    return originalOpen.apply(this, arguments);
  };

  proto.send = function () {
    this.addEventListener('readystatechange', () => {
      if (this.readyState !== 4) return;
      if (!isSearchUrl(this._gmsUrl)) return;
      publish(this.response, 'xhr');
    });
    return originalSend.apply(this, arguments);
  };

  // --- fetch ----------------------------------------------------------------
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function (input, init) {
      const response = await originalFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input && input.url;
        if (isSearchUrl(url)) {
          // clone() é obrigatório: ler o corpo original deixaria a página sem ele.
          response
            .clone()
            .text()
            .then((body) => publish(body, 'fetch'))
            .catch(() => {});
        }
      } catch (error) {
        console.error('[gms] falha ao inspecionar fetch:', error);
      }
      return response;
    };
  }
})();
