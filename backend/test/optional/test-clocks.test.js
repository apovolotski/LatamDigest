import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkTestClocks, clockViolations } from "../../scripts/check-test-clocks.mjs";

test("clock guard catches the archive, HTTP-date and refresh timing regressions", () => {
  for (const source of [
    "const post = () => new Date(Date.now() - 86400000).toISOString().slice(0,19); assert.equal(actual, post());",
    "const retryAt = new Date(Date.now() + 30_000).toUTCString();",
    "assert.ok(Date.parse(s.updatedAt) > Date.now() - 60000);",
    "const date = () => new Date().toISOString();",
    "const alias = Date; new alias();",
    "const now = globalThis.Date['now'];",
    "const { now } = Date;",
    "const time = Date();",
    "const stamp = new Date(...args);",
    "const stamp = `timestamp=${Date /* current */ .now()}`;",
    "assert.ok(performance.now() - start < 20);",
    "process.hrtime.bigint();",
    "Temporal.Now.instant();"
  ]) assert.ok(clockViolations(source).length, source);
});

test("clock guard accepts stable fixtures, explicit conversions and scoped time travel", () => {
  assert.deepEqual(clockViolations(`
    // Date.now() and new Date() in comments and strings are examples.
    const example = "Date.now()";
    const now = Date.parse("2026-12-20T12:04:47.750Z");
    t.mock.timers.enable({ apis: ["Date"], now });
    t.mock.timers.tick(49 * 3600_000);
    assert.equal(actual, new Date(now + 49 * 3600_000).toISOString());
    assert.equal(item.pubDate, posts[0].date_gmt + "Z");
    const old = new Date(fixtureNow - 14 * 86400000);
    assert.ok(old instanceof Date);
    const headers = { Date: new Date(Date.UTC(2026, 11, 20)).toUTCString() };
  `), []);
});

test("clock guard checks nested helpers and all suites, with locations, and fails closed", t => {
  const root = mkdtempSync(join(tmpdir(), "clock-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => checkTestClocks(root), /No test sources/);
  for (const name of ["feed.test.js", "maintenance/new.test.js", "optional/helper.mjs", "support/date.cjs"]) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "// helper\n  Date.now()");
    assert.throws(() => checkTestClocks(root), error => error.message.includes(name + ":2:3"));
    writeFileSync(file, "new Date(0)");
  }
  assert.equal(checkTestClocks(root), 4);
  writeFileSync(join(root, "broken.js"), "const =");
  assert.throws(() => checkTestClocks(root), /broken.js/);
});
