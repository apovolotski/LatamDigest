import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createFeedRequestContext, fetchPublisherArticles} from './generate-static-feeds.mjs';
import {feedConfigs} from '../src/feedSearch.js';
import {BACKUP_DISCOVERY_HEADROOM_HOURS, MAX_PUBLICATION_AGE_MS} from '../src/feedFreshness.js';
import {publisherSourcesFor} from '../src/publisherSources.js';
import {publisherFetch} from '../src/publisherHttp.js';

const EXPECTED_FEEDS = 240;
const googleHost = hostname => /(?:^|\.)google(?:\.[a-z]+)+\.?$/i.test(hostname);

// Readiness is deliberately stricter than publication. A sparse but relevant
// feed remains supported; this diagnostic identifies where to research backups.
export function publisherReadiness(articles, now = Date.now()) {
  const publishers = [...new Set(articles.map(article => article.sourceName))];
  const headroom = publishers.map(name => ({name, hours: Math.max(...articles
    .filter(article => article.sourceName === name)
    .map(article => (Date.parse(article.publishedAt) + MAX_PUBLICATION_AGE_MS - now) / 3600000))}));
  const reasons = [];
  if (articles.length < 3) reasons.push('fewer_than_three_articles');
  if (publishers.length < 2) reasons.push('fewer_than_two_publishers');
  if (headroom.filter(publisher => publisher.hours >= BACKUP_DISCOVERY_HEADROOM_HOURS).length < 2)
    reasons.push('less_than_two_publishers_with_48h_headroom');
  return {verifiedPublishers: publishers, headroom, thin: reasons.length > 0, reasons};
}

export async function auditPublisherCoverage(options = {}) {
  const countries = options.countries ?? JSON.parse(await fs.readFile(
    new URL('../../LatamDigest/Resources/Countries.json', import.meta.url), 'utf8'));
  const feeds = options.feeds ?? feedConfigs;
  const requestContext = createFeedRequestContext();
  const stopped = new AbortController();
  const signal = AbortSignal.any([options.signal ?? AbortSignal.timeout(30 * 60000), stopped.signal]);
  const report = {startedAt: new Date().toISOString(), scope: 'independent publishers only; no Google or feed cache',
    expected: countries.length * feeds.length, completed: 0, blockedGoogleRequests: 0, empty: [], thin: [], rows: []};
  const fetchImpl = (input, request) => {
    if (googleHost(new URL(input).hostname)) {
      report.blockedGoogleRequests++;
      throw new Error('Google requests are disabled during independent coverage checks.');
    }
    return (options.fetchImpl ?? publisherFetch)(input, {
      ...request, allowedHosts: request?.allowedHosts?.filter(host => !googleHost(host))
    });
  };
  let nextCountry = 0;
  const workers = Array.from({length: Math.min(3, countries.length)}, async () => {
    while (nextCountry < countries.length) {
      const country = countries[nextCountry++];
      for (const feed of feeds) {
        signal.throwIfAborted();
        const articles = await (options.fetchPublisherArticles ?? fetchPublisherArticles)(country, feed,
          {requestContext, signal, minimumPublishers: 2, minimumHeadroomHours: BACKUP_DISCOVERY_HEADROOM_HOURS, fetchImpl});
        signal.throwIfAborted();
        const key = `${country.id}/${feed.key}`;
        const readiness = publisherReadiness(articles);
        report.rows.push({country: country.id, feed: feed.key, checkedAt: new Date().toISOString(),
          configuredPublishers: new Set(publisherSourcesFor(country, feed).map(source => source.name)).size,
          ...readiness, articles});
        report.completed = report.rows.length;
        if (!articles.length) report.empty.push(key);
        if (readiness.thin) report.thin.push(key);
        report.checkedAt = new Date().toISOString();
        await options.onProgress?.(report, key);
      }
    }
  });
  try {
    await Promise.all(workers);
  } catch (error) {
    stopped.abort(error);
    await Promise.allSettled(workers);
    throw error;
  }
  report.rows.sort((a, b) => `${a.country}/${a.feed}`.localeCompare(`${b.country}/${b.feed}`));
  return report;
}

// The hosted artifact records coverage signals only. Publisher article text
// and URLs are unnecessary for triage and are left out of the public artifact.
export function hostedPublisherReport(report, source, failure, now = Date.now()) {
  const completedAt = new Date(now).toISOString();
  const rows = (report?.rows ?? []).map(row => {
    // A story can reach the existing publication limit while other feeds are
    // being checked. Assess the full snapshot against one completion time.
    const articles = row.articles.filter(article => Date.parse(article.publishedAt) + MAX_PUBLICATION_AGE_MS >= now);
    return {country: row.country, feed: row.feed, checkedAt: row.checkedAt, articleCount: articles.length,
      ...publisherReadiness(articles, now)};
  }).sort((a, b) => (a.country + '/' + a.feed).localeCompare(b.country + '/' + b.feed));
  const keys = rows.map(row => row.country + '/' + row.feed);
  const complete = !failure && /^[a-f0-9]{40}$/.test(source ?? '') && !report?.blockedGoogleRequests &&
    report?.expected === EXPECTED_FEEDS && rows.length === EXPECTED_FEEDS &&
    new Set(keys).size === EXPECTED_FEEDS && new Set(rows.map(row => row.country)).size === 24 && rows.every(row => /^[A-Z]{2}$/.test(row.country) &&
      feedConfigs.some(feed => feed.key === row.feed));
  const empty = rows.filter(row => row.articleCount === 0).map(row => row.country + '/' + row.feed);
  const thin = rows.filter(row => row.thin).map(row => row.country + '/' + row.feed);
  return {status: !complete ? 'incomplete' : empty.length ? 'empty' : thin.length ? 'thin' : 'healthy',
    source, startedAt: report?.startedAt ?? null, completedAt, expected: EXPECTED_FEEDS, checked: rows.length,
    scope: 'live independent publishers only', blockedGoogleRequests: report?.blockedGoogleRequests ?? 0,
    googleRequests: 0, storedStoriesUsed: false, headroomHours: BACKUP_DISCOVERY_HEADROOM_HOURS,
    empty, thin, rows, ...(failure ? {failure} : {})};
}

export function hostedPublisherSummary(report) {
  const lines = ['## Independent publisher coverage', '',
    `**${report.status}** · ${report.checked}/${report.expected} feeds checked live`, '',
    `The readiness target is three eligible stories and two independent publishers with ${report.headroomHours} hours of publication headroom.`, ''];
  if (report.status === 'incomplete')
    lines.push('The audit could not verify the full matrix. Review this run and its partial results.', '');
  for (const row of report.rows.filter(row => row.thin)) {
    const withHeadroom = row.headroom.filter(publisher => publisher.hours >= report.headroomHours).length;
    lines.push(`- \`${row.country}/${row.feed}\` · ${row.articleCount} eligible stories · ${withHeadroom} publisher${withHeadroom === 1 ? '' : 's'} with ${report.headroomHours} hours of headroom`);
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const hosted = args[0] === '--hosted';
  if (hosted) args.shift();
  if (args.length !== 2 || args[0] !== '--output')
    throw new Error('Usage: node scripts/audit-publisher-coverage.mjs [--hosted] --output <report.json>');
  const output = path.resolve(args[1]);
  if (hosted) {
    let scan, failure;
    try {
      scan = await auditPublisherCoverage({onProgress: progress => {
        scan = progress;
        if (progress.completed % 24 === 0)
          console.log(`Independent coverage checked ${progress.completed}/${progress.expected} feeds.`);
      }});
    } catch (error) {
      // Leave partial evidence without surfacing upstream response data.
      failure = error?.name === 'TimeoutError' ? 'deadline' : 'scan_failed';
    }
    const report = hostedPublisherReport(scan, process.env.LATAM_AUDIT_SOURCE ?? process.env.GITHUB_SHA, failure);
    await fs.mkdir(path.dirname(output), {recursive: true});
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
    if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, hostedPublisherSummary(report));
    console.log(`Independent coverage: ${report.status}; ${report.checked}/${report.expected} checked, ${report.thin.length} below the readiness target, ${report.empty.length} empty.`);
    if (report.status === 'incomplete') process.exitCode = 1;
    else if (report.status !== 'healthy')
      console.log('::warning title=Independent publisher coverage::See the run summary for feeds below the backup coverage target.');
  } else {
    let pendingWrite = Promise.resolve();
    const report = await auditPublisherCoverage({onProgress: async (progress, key) => {
      const snapshot = JSON.stringify(progress, null, 2) + '\n';
      pendingWrite = pendingWrite.then(async () => {
        await fs.writeFile(output + '.tmp', snapshot);
        await fs.rename(output + '.tmp', output);
      });
      await pendingWrite;
      console.log(`${progress.completed}/${progress.expected} ${key}: ${progress.rows.at(-1).articles.length} articles, ${progress.rows.at(-1).verifiedPublishers.length} publishers`);
    }});
    await fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
    console.log(`Independent coverage: ${report.completed - report.empty.length}/${report.expected}; ${report.thin.length} need additional resilience review.`);
    if (report.empty.length) process.exitCode = 1;
  }
}
