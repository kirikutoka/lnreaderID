#!/usr/bin/env node

// Offline listing regressions using synthetic pages; no network requests.
// Run with: node --test scripts/test-novelringan.js

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const nodeRequire = createRequire(import.meta.url);
const baseUrl = 'https://novelringan.com';
const bundled = await build({
  entryPoints: [path.join(repoRoot, 'plugins/indonesian/novelringan.ts')],
  bundle: true,
  platform: 'node',
  packages: 'external',
  format: 'cjs',
  target: 'node22',
  write: false,
  logLevel: 'silent',
  alias: {
    '@libs': path.join(repoRoot, 'src/libs'),
    '@': path.join(repoRoot, 'src'),
  },
  plugins: [
    {
      name: 'mock-network',
      setup(builder) {
        builder.onResolve({ filter: /^@libs\/fetch$/ }, () => ({
          path: '@libs/fetch',
          external: true,
        }));
      },
    },
  ],
});

function createPlugin(route) {
  const requests = [];
  const fetchApi = async input => {
    const url = new URL(String(input));
    requests.push(url);
    const response = await route(url);
    assert.ok(response instanceof Response, `Unexpected request: ${url}`);
    return response;
  };
  const require = specifier =>
    specifier === '@libs/fetch' ? { fetchApi } : nodeRequire(specifier);
  const module = { exports: {} };
  new Function(
    'require',
    'module',
    'exports',
    'Buffer',
    'atob',
    'TextDecoder',
    'TextEncoder',
    bundled.outputFiles[0].text,
  )(
    require,
    module,
    module.exports,
    undefined,
    undefined,
    undefined,
    undefined,
  );
  return { plugin: module.exports.default, requests };
}

function defaultFilters(plugin) {
  return Object.fromEntries(
    Object.entries(plugin.filters).map(([key, filter]) => [
      key,
      { type: filter.type, value: structuredClone(filter.value) },
    ]),
  );
}

function catalogPage(names = []) {
  const cards = names
    .map(
      name => `<article class="post">
        <img data-sxrx="2026/12/${name}.jpg">
        <h2 class="entry-title"><a href="${baseUrl}/series/${name}/">${name}</a></h2>
      </article>`,
    )
    .join('');
  return new Response(
    `<html><body><main class="content"><div class="listupd">${cards}</div></main></body></html>`,
    { headers: { 'content-type': 'text/html' } },
  );
}

function pageNumber(url) {
  return Number(url.pathname.match(/\/page\/(\d+)\//)?.[1] || '1');
}

test('Latest returns chapter updates instead of the popular default on every page', async () => {
  const { plugin } = createPlugin(url => {
    const updated = url.searchParams.get('order') === 'update';
    return catalogPage([
      `${updated ? 'new-chapter' : 'popular'}-${pageNumber(url)}`,
    ]);
  });
  const filters = defaultFilters(plugin);
  const options = { filters, showLatestNovels: true };
  assert.equal(
    (await plugin.popularNovels(1, options))[0].name,
    'new-chapter-1',
  );
  assert.equal(
    (await plugin.popularNovels(2, options))[0].name,
    'new-chapter-2',
  );
  assert.equal(filters.sort.value, 'popular');
});

test('Popular keeps the selected sort and filters across distinct pages', async () => {
  const { plugin, requests } = createPlugin(url => {
    assert.equal(url.searchParams.get('order'), 'title');
    assert.equal(url.searchParams.get('status'), 'Completed');
    assert.deepEqual(url.searchParams.getAll('type[]'), ['light-novel-jp']);
    assert.deepEqual(url.searchParams.getAll('genre[]'), ['action', 'fantasy']);
    return catalogPage([`filtered-${pageNumber(url)}`]);
  });
  const filters = defaultFilters(plugin);
  filters.sort.value = 'title';
  filters.status.value = 'Completed';
  filters.type.value = ['light-novel-jp'];
  filters.genre.value = ['action', 'fantasy'];
  const options = { filters, showLatestNovels: false };
  const first = await plugin.popularNovels(1, options);
  const second = await plugin.popularNovels(2, options);
  assert.deepEqual(
    first.map(novel => novel.path),
    ['series/filtered-1/'],
  );
  assert.deepEqual(
    second.map(novel => novel.path),
    ['series/filtered-2/'],
  );
  assert.equal(
    first[0].cover,
    `${plugin.coverUriPrefix}2026/12/filtered-1.jpg`,
  );
  assert.notEqual(requests[0].href, requests[1].href);
});

test('missing or partial filter values use defaults without breaking later pages', async () => {
  const { plugin, requests } = createPlugin(url =>
    catalogPage([`${url.searchParams.get('order')}-${pageNumber(url)}`]),
  );
  const latest = await plugin.popularNovels(2, { showLatestNovels: true });
  assert.equal(latest[0].name, 'update-2');
  const popular = await plugin.popularNovels(2, { filters: {} });
  assert.equal(popular[0].name, 'popular-2');
  await plugin.popularNovels(2, {
    filters: { status: { value: 'Completed' } },
  });
  assert.equal(requests[2].searchParams.get('status'), 'Completed');
  assert.equal(requests[2].searchParams.get('order'), 'popular');
});

test('filter values cannot accidentally add query parameters', async () => {
  const { plugin } = createPlugin(url => {
    assert.deepEqual(url.searchParams.getAll('genre[]'), ['science & magic']);
    assert.deepEqual(url.searchParams.getAll('type[]'), ['Novel + Special']);
    assert.equal(url.searchParams.get('order'), 'popular');
    assert.equal(url.searchParams.has('magic'), false);
    return catalogPage(['escaped-filters']);
  });
  const filters = defaultFilters(plugin);
  filters.genre.value = ['science & magic'];
  filters.type.value = ['Novel + Special'];
  const novels = await plugin.popularNovels(2, { filters });
  assert.equal(novels[0].name, 'escaped-filters');
});

test('a failed next-page request remains an error and can be retried', async t => {
  for (const status of [403, 503]) {
    await t.test(`HTTP ${status}`, async () => {
      let nextPageAttempts = 0;
      const { plugin, requests } = createPlugin(url => {
        if (pageNumber(url) === 1) return catalogPage(['first-page']);
        if (++nextPageAttempts === 1) {
          return new Response('<html><body>Request blocked</body></html>', {
            status,
          });
        }
        return catalogPage(['next-page']);
      });
      const options = { filters: defaultFilters(plugin) };
      assert.equal((await plugin.popularNovels(1, options)).length, 1);
      await assert.rejects(plugin.popularNovels(2, options), error => {
        assert.equal(error.status, status);
        assert.ok(error.message.includes(String(status)));
        return true;
      });
      const retry = await plugin.popularNovels(2, options);
      assert.equal(retry[0].name, 'next-page');
      assert.equal(requests[1].href, requests[2].href);
    });
  }
});

test('a valid empty catalog ends pagination', async () => {
  const { plugin } = createPlugin(() => catalogPage());
  assert.deepEqual(
    await plugin.popularNovels(2, { filters: defaultFilters(plugin) }),
    [],
  );
});

test('an HTTP 200 error page is not mistaken for the end of the catalog', async () => {
  const { plugin } = createPlugin(
    () =>
      new Response(
        '<html><body><h1>Temporarily unavailable</h1></body></html>',
      ),
  );
  await assert.rejects(
    plugin.popularNovels(2, { filters: defaultFilters(plugin) }),
  );
});
