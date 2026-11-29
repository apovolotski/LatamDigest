import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {auditPublisherCoverage, hostedPublisherReport, hostedPublisherSummary}
  from '../../scripts/audit-publisher-coverage.mjs';
import {feedConfigs} from '../../src/feedSearch.js';
import {MAX_PUBLICATION_AGE_MS} from '../../src/feedFreshness.js';

const now = Date.parse('2026-11-29T07:07:00Z');
const hour = 3600000;
const source = 'a'.repeat(40);
const countries = JSON.parse(await fs.readFile(
  new URL('../../../LatamDigest/Resources/Countries.json', import.meta.url), 'utf8'));
const story = (sourceName, headroom) => ({
  sourceName, publishedAt: new Date(now - MAX_PUBLICATION_AGE_MS + headroom * hour).toISOString(),
  title: 'Unneeded article text', url: 'https://publisher.example/story?tracking=value'
});
const matrix = () => ({
  expected: 240, blockedGoogleRequests: 0,
  rows: countries.flatMap(country => feedConfigs.map(feed => ({
    country: country.id, feed: feed.key, checkedAt: new Date(now - 5 * 60000).toISOString(),
    articles: [story('Publisher A', 90), story('Publisher A', 60), story('Publisher B', 49)]
  })))
});

test('hosted audit marks the whole matrix complete and excludes article text and URLs', () => {
  const report = hostedPublisherReport(matrix(), source, undefined, now);
  assert.equal(report.status, 'healthy');
  assert.equal(report.checked, 240);
  assert.equal(report.googleRequests, 0);
  assert.equal(report.storedStoriesUsed, false);
  assert.deepEqual(report.thin, []);
  assert.equal(report.source, source);
  assert.doesNotMatch(JSON.stringify(report), /tracking|Unneeded article text|publisher\.example/);
});

test('hosted audit warns about near expiry and independent gaps before publication failure', () => {
  const scan = matrix();
  const index = scan.rows.findIndex(row => row.country === 'GF' && row.feed === 'world');
  scan.rows[index].articles = [story('Publisher A', 80), story('Publisher A', 62), story('Publisher B', 47)];
  let report = hostedPublisherReport(scan, source, undefined, now);
  assert.equal(report.status, 'thin');
  assert.deepEqual(report.thin, ['GF/world']);
  assert.deepEqual(report.empty, []);
  assert.match(hostedPublisherSummary(report), /GF\/world.*3 eligible stories.*1 publisher with/);
  scan.rows[index].articles = [story('Publisher A', -0.01)];
  report = hostedPublisherReport(scan, source, undefined, now);
  assert.deepEqual(report.empty, ['GF/world']);
  assert.equal(report.status, 'empty');
  assert.equal(report.checked, 240);
});

test('partial, duplicate, blocked, or unassociated results cannot report healthy audit coverage', () => {
  const scan = matrix();
  assert.equal(hostedPublisherReport(scan, 'unverified', undefined, now).status, 'incomplete');
  assert.equal(hostedPublisherReport(scan, source, 'deadline', now).status, 'incomplete');
  assert.equal(hostedPublisherReport({...scan, blockedGoogleRequests: 1}, source, undefined, now).status, 'incomplete');
  const first = scan.rows.shift();
  assert.equal(hostedPublisherReport(scan, source, undefined, now).status, 'incomplete');
  scan.rows.push({...first, country: 'ZZ'});
  assert.equal(hostedPublisherReport(scan, source, undefined, now).status, 'incomplete');
  scan.rows.push(scan.rows.shift());
  scan.rows[239] = scan.rows[0];
  assert.equal(hostedPublisherReport(scan, source, undefined, now).status, 'incomplete');
});

test('the audit transport never sends Google requests or allows Google redirects', async () => {
  const reachable = [];
  const report = await auditPublisherCoverage({
    countries: countries.slice(0, 1), feeds: feedConfigs.slice(0, 1),
    fetchPublisherArticles: async (_country, _feed, {fetchImpl}) => {
      await assert.rejects(async () => fetchImpl('https://news.google.com/rss'), /Google requests are disabled/);
      await fetchImpl('https://publisher.example/feed', {
        allowedHosts: ['publisher.example', 'news.google.com', 'www.google.co.uk.']
      });
      return [];
    },
    fetchImpl: async (url, request) => {
      reachable.push([url, request.allowedHosts]);
      return new Response();
    }
  });
  assert.deepEqual(reachable, [['https://publisher.example/feed', ['publisher.example']]]);
  assert.equal(report.blockedGoogleRequests, 1);
});

test('scheduled or manual audit is separate from the hourly controller and cannot write to the repository', async () => {
  const workflow = await fs.readFile(new URL('../../../.github/workflows/hosted-maintenance.yml', import.meta.url), 'utf8');
  const [controller, audit] = workflow.split('\n  independent-coverage:');
  assert.match(controller, /cron: "37 \* \* \* \*"/);
  assert.match(controller, /github\.event\.schedule == '37 \* \* \* \*'/);
  assert.match(controller, /\|\| !inputs\.independent_coverage_only/);
  assert.match(controller, /group: hosted-maintenance/);
  assert.match(audit, /github\.event\.schedule == '7 1,7,13,19 \* \* \*'/);
  assert.match(audit, /group: hosted-independent-coverage/);
  assert.match(audit, /github\.ref == 'refs\/heads\/main'/);
  assert.match(audit, /permissions:\s+contents: read/);
  assert.doesNotMatch(audit, /: write|GH_TOKEN|hosted-watchdog/);
  assert.match(audit, /audit-publisher-coverage\.mjs --hosted/);
  assert.match(audit, /watchdog-evidence\/independent-coverage\.json/);
});
