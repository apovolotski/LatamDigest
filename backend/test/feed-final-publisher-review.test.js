import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {feedConfigs,isRelevantArticle} from '../src/feedSearch.js';
import {fetchArticlesForFeed,generateFeeds} from '../scripts/generate-static-feeds.mjs';
const cases=[
 ['TT','world','Trinidad and Tobago denies talks with US to accept third-country deportees','Caribbean National Weekly','www.caribbeannationalweekly.com'],
 ['TT','culture','German tourist alleges $11K fraud over undelivered Tobago Carnival package','Trinidad Guardian','www.guardian.co.tt'],
 ['SV','crime','El salvadoreño Iván Barton llevó justicia en un partido de gran importancia en Egipto','La Prensa Gráfica',null]
];
const feed=key=>feedConfigs.find(f=>f.key===key),country=id=>({id,name:id});
const article=(title,sourceName,url='https://news.google.com/rss/articles/reviewed')=>({title,sourceName,url,publishedAt:new Date(Date.now()-86400000).toISOString()});
const relevant=(id,key,a)=>isRelevantArticle(a,country(id),feed(key),{lookbackDays:13});
for(const [id,key,title,sourceName,host] of cases.slice(0,2))test(`reviewed ${sourceName} timestamp discrepancy requires direct original-date verification`,()=>{
 assert.equal(relevant(id,key,article(title,sourceName)),false);
 assert.equal(relevant(id,'top',article(title,sourceName)),false);
 assert.equal(relevant(id,key,article(title,sourceName,`https://${host}/reviewed`)),true);
 assert.equal(relevant(id,key,article(title,sourceName,`https://${host}.evil.example/reviewed`)),false);
 assert.equal(relevant(id,key,article(id==='TT'&&key==='world'?'Trinidad announces new bilateral cooperation':'Trinidad presents a new music festival',sourceName)),true);
});
test('refereeing justice does not establish crime while independent criminal evidence remains eligible',()=>{
 const [id,key,title,sourceName]=cases[2];
 assert.equal(relevant(id,key,article(title,sourceName)),false);
 assert.equal(relevant(id,'top',article(title,sourceName)),true);
 assert.equal(relevant(id,key,article(title+': investigan un delito',sourceName)),true);
 assert.equal(relevant(id,key,article('El Salvador: árbitro reclama justicia en un partido de fútbol',sourceName)),false);
});
test('live Google selection rejects reviewed misdates and figurative referee justice',async()=>{
 for(const [id,key,title,sourceName] of cases){
  const a=article(title,sourceName),xml=`<rss><channel><item><title><![CDATA[${title}]]></title><link>${a.url}</link><source>${sourceName}</source><pubDate>${a.publishedAt}</pubDate></item></channel></rss>`;
  const fetchImpl=async u=>u.hostname==='news.google.com'?new Response(xml):new Response('mock no publisher evidence',{status:503});
  assert.equal((await fetchArticlesForFeed(country(id),feed(key),{fetchImpl,sleep:async()=>{}})).length,0);
 }
});
test('cached recovery cannot restore reviewed misdates or a referee crime placement',async t=>{
 for(const [id,key,title,sourceName] of cases){
  const destination=await mkdtemp(path.join(tmpdir(),'latam-final-review-'));t.after(()=>rm(destination,{recursive:true,force:true}));
  const options={destination,countries:[country(id)],feeds:[feed(key),feed('top')]};
  await generateFeeds({...options,fetchFeed:async()=>[article(title,sourceName)]});
  await generateFeeds({...options,fetchFeed:async(_,f)=>f.key===key?[]:[article(id==='TT'?'Trinidad announces reforms':'El Salvador anuncia reformas','Example')]});
  const manifest=JSON.parse(await readFile(path.join(destination,'manifest.json')));
  assert.equal(manifest.countries[0].feeds[key].count,0);
  assert.equal(manifest.countries[0].feeds[key].updatedAt,null);
 }
});

test('verified forum and national school football routes retain country, topic and date boundaries', () => {
 const forum = article('XXIX UNITED STATES – SPAIN FORUM', 'Fundación Consejo España-Estados Unidos',
  'https://spainusa.org/en/xxix-foro-espana-estados-unidos/');
 assert.equal(relevant('PR', 'world', forum), true);
 assert.equal(relevant('PR', 'business', forum), false);
 assert.equal(relevant('PR', 'world', {...forum, url: forum.url.replace('/en/', '/es/')}), false);
 assert.equal(relevant('PR', 'world', {...forum, publishedAt: new Date(Date.now() - 14 * 86400000).toISOString()}), false);
 const match = article('Naparima And Presentation College Into SSFL Intercol Knockout South Zone Semi-finals', 'IzzSo',
  'https://izzso.com/naparima-and-presentation-college-into-ssfl-intercol-knockout-south-zone-semi-finals/');
 assert.equal(relevant('TT', 'sports', match), true);
 assert.equal(relevant('TT', 'sports', {...match, url: match.url.replace('izzso.com/', 'izzso.com.example/')}), false);
 assert.equal(relevant('TT', 'sports', {...match, title: 'Intercol 26: entry forms available'}), false);
});

test('explicit custody, treaty and sovereign-fund reporting retain topic boundaries', () => {
 assert.equal(relevant('PY', 'crime', article('Se fuga de una prisión paraguaya un hombre buscado en Brasil por tráfico de drogas', 'ABC Color')), true);
 assert.equal(relevant('PY', 'crime', article('Paraguay presentará programa de control del tráfico de vehículos', 'ABC Color')), false);
 assert.equal(relevant('UY', 'world', article('Uruguay y Brasil rechazaron en la OEA la convocatoria al TIAR para combatir el crimen organizado', 'La Diaria')), true);
 assert.equal(relevant('UY', 'world', article('Uruguay presenta galería de fotos en la OEA', 'La Diaria')), false);
 assert.equal(relevant('TT', 'economy', article('Trinidad and Tobago government makes two withdrawals in excess of US$379.6 million from HSF', 'Caribbean News Agency')), true);
 assert.equal(relevant('TT', 'economy', article('Trinidad and Tobago government makes two withdrawals', 'Example')), false);
 assert.equal(relevant('GY', 'culture', article('A rising star in Guyana’s martial arts arena', 'Example')), false);
 assert.equal(relevant('GY', 'culture', article('Documentary on a rising star in Guyana’s martial arts arena', 'Example')), true);
 assert.equal(relevant('UY', 'business', article('Muere empresaria uruguaya en un siniestro', 'Example')), false);
});

test('a debate about the sports economy and a pageant eligibility dispute cannot pad sports or arts', () => {
 const debate = article('Tobago Day Youth Debate 2026: Sports As A Business For Tobago’s Economy', 'TTT News');
 assert.equal(relevant('TT', 'sports', debate), false);
 assert.equal(relevant('TT', 'economy', debate), true);
 const pageant = article('Miss Universe Guyana franchise defends appointee’s heritage but offers no records', 'News Room Guyana');
 assert.equal(relevant('GY', 'culture', pageant), false);
 const genuine = article('Dutch DJ Quintino headlines as Guyana’s SounDown festival returns', 'News Room Guyana');
 assert.equal(relevant('GY', 'culture', genuine), true);
});
