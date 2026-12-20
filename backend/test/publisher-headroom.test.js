import { fixtureNow } from "./fixture-time.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import {countryPublisherFeeds,regionalPublisherFeeds} from '../src/publisherSources.js';
import {fetchPublisherArticles} from '../scripts/generate-static-feeds.mjs';
import {feedConfigs} from '../src/feedSearch.js';

test('default discovery continues past two nearly expired publishers while preserving valid sparse fallback',async t=>{
 const previous=countryPublisherFeeds.MX,regional=[...regionalPublisherFeeds];
 t.after(()=>{countryPublisherFeeds.MX=previous;regionalPublisherFeeds.splice(0,regionalPublisherFeeds.length,...regional);});
 const hosts=['old-a.example','old-b.example','fresh.example'];
 countryPublisherFeeds.MX=hosts.map(host=>({url:`https://${host}/feed`,name:host,hosts:[host]}));regionalPublisherFeeds.length=0;
 const oldDate=new Date(fixtureNow-12*86400000).toISOString(),freshDate=new Date(fixtureNow-86400000).toISOString();
 const titles=['México: empresas anuncian contratos','México: empresas amplían negocios','México: empresas crean nuevas tiendas','México: empresas anuncian nuevas inversiones'];
 const stories=hosts.flatMap((host,i)=>(i===0?[0,1]:[i+1]).map(n=>({title:titles[n],url:`https://${host}/article-${n}`,publishedAt:i===2?freshDate:oldDate})));
 function network(fresh=true){return async u=>{
  if(u.hostname==='fresh.example'&&!fresh)return new Response('mock unavailable',{status:503});
  const exact=stories.find(a=>a.url===u.href);
  if(exact)return new Response(`<meta property="og:title" content="${exact.title}"><meta property="article:published_time" content="${exact.publishedAt}">`);
  return new Response(`<rss><channel>${stories.filter(a=>new URL(a.url).hostname===u.hostname).map(a=>`<item><title>${a.title}</title><link>${a.url}</link><pubDate>${a.publishedAt}</pubDate></item>`).join('')}</channel></rss>`);
 };}
 const country={id:'MX',name:'Mexico'},feed=feedConfigs.find(f=>f.key==='business');
 const result=await fetchPublisherArticles(country,feed,{fetchImpl:network(),sleep:async()=>{}});
 assert.equal(result.length,4);assert.equal(result[0].publishedAt,freshDate);assert.equal(result[0].sourceName,'fresh.example');
 const limited=await fetchPublisherArticles(country,feed,{fetchImpl:network(false),sleep:async()=>{}});
 assert.equal(limited.length,3);assert.ok(limited.every(a=>a.publishedAt===oldDate));
});

test('syndicated headline aliases cannot satisfy independent coverage', async t => {
 const previous = countryPublisherFeeds.MX;
 const regional = [...regionalPublisherFeeds];
 t.after(() => {
  countryPublisherFeeds.MX = previous;
  regionalPublisherFeeds.splice(0, regionalPublisherFeeds.length, ...regional);
 });
 const dates = new Date(fixtureNow - 86400000).toISOString();
 const articles = [
  ['first.example', 'México: empresas amplían sus operaciones', 'original'],
  ['first.example', 'México: empresas anuncian nuevos contratos', 'contracts'],
  ['syndicate.example', 'Mexico — empresas amplían sus operaciones', 'copy'],
  ['independent.example', 'México: una empresa invertirá en una fábrica', 'factory']
 ].map(([host, title, slug]) => ({host, title, url: `https://${host}/${slug}`}));
 countryPublisherFeeds.MX = ['first.example', 'syndicate.example', 'missing.example', 'independent.example']
  .map(host => ({url: `https://${host}/feed`, name: host, hosts: [host]}));
 regionalPublisherFeeds.length = 0;
 const feed = feedConfigs.find(f => f.key === 'business');
 const fetchImpl = async url => {
  const article = articles.find(a => a.url === url.href);
  if (article) return new Response(`<meta property="og:title" content="${article.title}"><meta property="article:published_time" content="${dates}">`);
  const entries = articles.filter(a => a.host === url.hostname)
   .map(a => `<item><title>${a.title}</title><link>${a.url}</link><pubDate>${dates}</pubDate></item>`);
  return new Response(`<rss><channel>${entries.join('')}</channel></rss>`);
 };
 const result = await fetchPublisherArticles({id: 'MX', name: 'Mexico'}, feed, {fetchImpl});
 assert.deepEqual(result.map(a => a.url), [articles[0].url, articles[1].url, articles[3].url]);
 assert.deepEqual(result.coverage.publishers, ['first.example', 'independent.example']);
});
