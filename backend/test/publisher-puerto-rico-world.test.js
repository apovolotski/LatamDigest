import test from "node:test";
import assert from "node:assert/strict";
import { articleID } from "../src/articleIdentity.js";
import { feedConfigs, isRelevantArticle } from "../src/feedSearch.js";
import { fetchArticlesForFeed } from "../scripts/generate-static-feeds.mjs";

const puertoRico = { id: "PR", name: "Puerto Rico" };
const world = feedConfigs.find(feed => feed.key === "world");
const navyHeadline = "Armada y Guardia Costera de Estados Unidos analizan operaciones conjuntas y fortalecen los lazos de cooperación en San Juan, Puerto Rico";
const energyHeadline = "Proyecto eléctrico con Puerto Rico enfrenta cuestionamientos por suministro local y beneficios para RD";

test("PR/world recovers from two independent publishers when the news search and all previous sources return no stories", async () => {
  const publishedAt = new Date(Date.now() - 4 * 86_400_000).toISOString();
  const entryDate = new Date(Date.now() - 86_400_000).toISOString();
  const oldDate = new Date(Date.now() - 13.5 * 86_400_000).toISOString();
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
    title, publishedAt: new Date().toISOString(), url: "https://ehplus.do/noticia/"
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
