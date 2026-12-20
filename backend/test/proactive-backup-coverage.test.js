import { fixtureNow } from "./fixture-time.js";
import test from "node:test";
import assert from "node:assert/strict";
import { fetchArticlesForFeed } from "../scripts/generate-static-feeds.mjs";
import { feedConfigs, isRelevantArticle } from "../src/feedSearch.js";

const world = feedConfigs.find(feed => feed.key === "world");

test("three eligible but nearly expiring search results still trigger direct publisher recovery", async () => {
  const country = { id: "PR", name: "Puerto Rico" };
  const oldDate = new Date(fixtureNow - 12 * 86_400_000).toISOString();
  const freshDate = new Date(fixtureNow - 2 * 86_400_000).toISOString();
  let searches = 0;
  let backups = 0;
  const feed = `<rss><channel>${["España", "México", "Canadá"].map((partner, i) =>
    `<item><title>Puerto Rico amplía cooperación con ${partner}</title><link>https://example.com/story-${i}</link><source>Example</source><pubDate>${oldDate}</pubDate></item>`
  ).join("")}</channel></rss>`;
  const fresh = { id: "fresh", title: "Puerto Rico refuerza cooperación con República Dominicana",
    url: "https://example.com/current", sourceName: "Independent publisher", publishedAt: freshDate };
  const articles = await fetchArticlesForFeed(country, world, {
    fetchImpl: async () => new Response(++searches === 1 ? "<rss><channel></channel></rss>" : feed),
    fetchPublisher: async () => { backups++; return [fresh]; }
  });
  assert.equal(searches, 2);
  assert.equal(backups, 1);
  assert.equal(articles.length, 4);
  assert.equal(articles[0], fresh);
  assert.ok(articles.slice(1).every(article => article.publishedAt === oldDate));
});

test("reviewed French Guiana cross-border report qualifies without generalizing to Amazonia headlines", () => {
  const country = { id: "GF", name: "French Guiana" };
  const title = "Bioéconomie : la Guyane joue collectif en Amazonie !";
  const url = "https://www.ewag.fr/articles/bioeconomie-la-guyane-joue-collectif-en-amazonie/";
  const publishedAt = new Date(fixtureNow - 86_400_000).toISOString();
  const relevant = article => isRelevantArticle(article, country, world, { lookbackDays: 13 });
  assert.equal(relevant({ title, url, publishedAt }), true);
  assert.equal(relevant({ title, url: "https://example.com/unverified", publishedAt }), false);
  assert.equal(relevant({ title: "La Guyane joue collectif en Amazonie : nouvelle compétition", url, publishedAt }), false);
  assert.equal(relevant({ title, url, publishedAt: new Date(fixtureNow - 14 * 86_400_000).toISOString() }), false);
});

test("Trinidad's reviewed energy talks require both participants and an explicit negotiation subject", () => {
  const country = { id: "TT", name: "Trinidad and Tobago" };
  const title = "Delegación de Trinidad y Tobago arriba a Venezuela para revisar acuerdos energéticos";
  const relevant = candidate => isRelevantArticle({
    title: candidate, url: "https://elcooperante.com/noticia/", publishedAt: new Date(fixtureNow).toISOString()
  }, country, world, { lookbackDays: 13 });
  assert.equal(relevant(title), true);
  assert.equal(relevant(title.replace("Venezuela", "Tobago")), false);
  assert.equal(relevant(title.replace("acuerdos energéticos", "precios locales")), false);
});

test("backup inventory does not rely on fixture dashboards, a translated Guyana oil story, or a match prediction", () => {
  const recent = new Date(fixtureNow).toISOString();
  const relevant = (id, name, key, sourceName, title) => isRelevantArticle(
    { title, sourceName, publishedAt: recent, url: "https://example.com/story" },
    { id, name }, feedConfigs.find(feed => feed.key === key), { lookbackDays: 13 });
  assert.equal(relevant("CL", "Chile", "sports", "AS Chile",
    "Deportes Concepción vs U. de Chile: estadísticas previas y datos en directo | Liga Chilena 2026"), false);
  assert.equal(relevant("CL", "Chile", "sports", "AS Chile",
    "Chile gana el torneo de fútbol con un gol en el último minuto"), true);
  assert.equal(relevant("GF", "French Guiana", "business", "TradingView",
    "Exxon lance la production pétrolière à Uaru, portant la capacité de la Guyane à 1,1 million de barils par jour"), false);
  assert.equal(relevant("GF", "French Guiana", "business", "EWAG",
    "Des entreprises de Guyane française examinent la production pétrolière d’Exxon au projet Uaru"), true);
  const prediction = "Hasta dónde llegará la Selección Ecuatoriana en el Mundial Sub-17 según la IA";
  assert.equal(relevant("EC", "Ecuador", "tech", "El Futbolero Ecuador", prediction), false);
  assert.equal(relevant("EC", "Ecuador", "sports", "El Futbolero Ecuador", prediction), true);
});
