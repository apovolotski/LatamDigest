import { fixtureNow } from "./fixture-time.js";
import test from "node:test";
import assert from "node:assert/strict";
import { articleID } from "../src/articleIdentity.js";
import { feedConfigs, isRelevantArticle } from "../src/feedSearch.js";
import { verifyPublisherArticle } from "../src/publisherArticle.js";
import { publisherSourcesFor } from "../src/publisherSources.js";
import { fetchPublisherArticles, fetchArticlesForFeed } from "../scripts/generate-static-feeds.mjs";

const puertoRico = { id: "PR", name: "Puerto Rico" };
const world = feedConfigs.find(feed => feed.key === "world");
const navyHeadline = "Armada y Guardia Costera de Estados Unidos analizan operaciones conjuntas y fortalecen los lazos de cooperación en San Juan, Puerto Rico";
const energyHeadline = "Proyecto eléctrico con Puerto Rico enfrenta cuestionamientos por suministro local y beneficios para RD";

test("PR/world recovers from two independent publishers when the news search and all previous sources return no stories", async () => {
  const publishedAt = new Date(fixtureNow - 4 * 86_400_000).toISOString();
  const entryDate = new Date(fixtureNow - 86_400_000).toISOString();
  const oldDate = new Date(fixtureNow - 13.5 * 86_400_000).toISOString();
  const navyURL = "https://armada.mil.do/noticias/cooperacion/";
  const oldURL = "https://armada.mil.do/noticias/cooperacion-anterior/";
  const energyURL = "https://ehplus.do/proyecto-electrico/";
  const undatedURL = "https://ehplus.do/proyecto-duplicado/";
  const documents = new Map([
    [navyURL, { headline: navyHeadline, date: publishedAt }],
    [oldURL, { headline: navyHeadline + " en reunión anterior", date: oldDate }],
    [energyURL, { headline: energyHeadline, date: publishedAt }],
    [undatedURL, { headline: energyHeadline + " en debate" }]
  ]);
  const fetchImpl = async url => {
    if (url.hostname === "armada.mil.do" && url.pathname === "/wp-json/wp/v2/posts") {
      assert.equal(url.searchParams.get("search"), "Puerto Rico");
      return Response.json([navyURL, oldURL].map((link, index) => ({
        id: index + 1, link, title: { rendered: documents.get(link).headline },
        date_gmt: entryDate.slice(0, 19)
      })));
    }
    if (url.hostname === "ehplus.do" && url.searchParams.get("feed") === "rss2") {
      assert.equal(url.searchParams.get("s"), "Puerto Rico");
      const items = [energyURL, undatedURL].map(link =>
        `<item><link>${link}</link><title>${documents.get(link).headline}</title><pubDate>${entryDate}</pubDate></item>`);
      return new Response(`<rss><channel>${items.join("")}</channel></rss>`);
    }
    const document = documents.get(url.href);
    if (document) {
      const date = document.date
        ? `<meta property="article:published_time" content="${document.date}">`
        : "";
      return new Response(`<h1>${document.headline}</h1>${date}`);
    }
    return url.hostname === "news.google.com"
      ? new Response("<rss><channel></channel></rss>")
      : new Response(null, { status: 404 });
  };
  const result = await fetchArticlesForFeed(puertoRico, world, { fetchImpl });
  assert.deepEqual(result.map(article => article.url).sort(), [navyURL, energyURL]);
  assert.deepEqual(new Set(result.map(article => article.sourceName)),
    new Set(["Armada República Dominicana", "EH+ News"]));
  for (const article of result) {
    assert.equal(article.publishedAt, publishedAt);
    assert.equal(article.id, articleID(article.url));
  }
});

test("Puerto Rico World requires an actual cross-border project or other affairs evidence", () => {
  const relevant = title => isRelevantArticle({
    title, publishedAt: new Date(fixtureNow).toISOString(), url: "https://ehplus.do/noticia/"
  }, puertoRico, world, { lookbackDays: 13 });
  assert.equal(relevant(energyHeadline), true);
  assert.equal(relevant(navyHeadline), true);
  for (const title of [
    "Proyecto eléctrico con Puerto Rico genera dudas por suministro local",
    "Proyecto eléctrico de Puerto Rico enfrenta cuestionamientos por su costo",
    "Armada Dominicana honra en Puerto Rico el legado de las Hermanas Mirabal",
    "RD anuncia un proyecto eléctrico en Santo Domingo"
  ]) assert.equal(relevant(title), false, title);
});

const prensaHost = "articulos.prensaabierta.com";
const prensaHeadline = "Puerto Rico y Malta fortalecen sus vínculos culturales, comerciales y turísticos";
const prensaURL = "https://articulos.prensaabierta.com/puerto-rico-y-malta/";
const prensaPost = "https://articulos.prensaabierta.com/wp-json/wp/v2/posts/88223";
const prensaSource = publisherSourcesFor(puertoRico, world).find(source => source.name === "Prensa Abierta");

test("Puerto Rico World can use the original date on Prensa Abierta's linked publisher record", async () => {
  const original = new Date(fixtureNow - 86_400_000).toISOString().slice(0, 19);
  const discovery = new Date(fixtureNow).toISOString().slice(0, 19);
  const articles = await fetchPublisherArticles(puertoRico, world, { fetchImpl: async url => {
    assert.notEqual(url.hostname, "news.google.com");
    if (url.hostname === prensaHost && url.searchParams.get("search") === "embajador") {
      return Response.json([{ id: 88223, link: prensaURL, title: { rendered: prensaHeadline }, date_gmt: discovery }]);
    }
    if (url.href === prensaURL) {
      return new Response('<h1>' + prensaHeadline + '</h1><link rel="alternate" type="application/json" href="' + prensaPost + '">');
    }
    if (url.href === prensaPost) {
      return Response.json({ id: 88223, link: prensaURL, type: "post", status: "publish",
        title: { rendered: prensaHeadline }, date_gmt: original, modified_gmt: discovery });
    }
    return new Response(null, { status: 404 });
  } });
  assert.deepEqual(articles.map(({ id, url, publishedAt }) => ({ id, url, publishedAt })),
    [{ id: articleID(prensaURL), url: prensaURL, publishedAt: original + ".000Z" }]);
});

test("Prensa Abierta date verification requires a matching original page and published record", async () => {
  const article = { title: prensaHeadline, url: prensaURL };
  const record = { id: 88223, link: prensaURL, type: "post", status: "publish",
    title: { rendered: prensaHeadline }, date_gmt: "2026-12-10T13:52:21" };
  for (const scenario of [
    { originalHeadline: "Another story", requests: 0 },
    { alternate: "https://another.example/wp-json/wp/v2/posts/88223", requests: 0 },
    { metadata: '<meta property="article:published_time" content="2026-12-10">', requests: 0 },
    { record: { id: 88224 }, requests: 1 },
    { record: { link: prensaURL + "other/" }, requests: 1 },
    { record: { title: { rendered: "Another story" } }, requests: 1 },
    { record: { date_gmt: undefined, modified_gmt: record.date_gmt }, requests: 1 },
    { record: { date_gmt: "2026-02-30T13:52:21" }, requests: 1 }
  ]) {
    let requests = 0;
    const result = await verifyPublisherArticle(article, prensaSource, { fetchImpl: async (url, options) => {
      assert.equal(url.hostname, prensaHost);
      if (url.href === prensaURL) return new Response('<h1>' + (scenario.originalHeadline ?? prensaHeadline) +
        '</h1><link rel="alternate" type="application/json" href="' + (scenario.alternate ?? prensaPost) + '">' +
        (scenario.metadata ?? ""));
      assert.equal(url.href, prensaPost);
      assert.equal(options.redirect, "error");
      requests++;
      return Response.json({ ...record, ...scenario.record });
    } });
    assert.equal(result, null);
    assert.equal(requests, scenario.requests);
  }
});

test("The reviewed Malta headline does not extend to unreviewed publishers or stories", () => {
  const article = { title: prensaHeadline, url: prensaURL, sourceName: "Prensa Abierta",
    publishedAt: new Date(fixtureNow).toISOString() };
  assert.equal(isRelevantArticle(article, puertoRico, world, { lookbackDays: 13 }), true);
  assert.equal(isRelevantArticle({ ...article, url: "https://example.com/related/" }, puertoRico, world, { lookbackDays: 13 }), false);
  assert.equal(isRelevantArticle({ ...article, title: "Puerto Rico y Malta protagonizan una muestra cultural" },
    puertoRico, world, { lookbackDays: 13 }), false);
});
