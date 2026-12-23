/**
 * @fileoverview A query NCBI refuses to run, across the tools that send a caller's text to
 * ESearch: each reports `ncbi_query_refused` with the recovery that fits the refusal, on
 * both surfaces, instead of the empty result ESearch's count of 0 reads as. Over the real
 * NCBI service with only `fetch` faked; which answers are refusals is tabled in
 * `ncbi-service.test.ts`.
 * @module tests/mcp-server/tools/definitions/refused-query.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { textBlocks } from '../../../_helpers.js';

const harness = vi.hoisted(() => ({ ncbi: undefined as unknown }));
vi.mock('@/services/ncbi/ncbi-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/ncbi/ncbi-service.js')>()),
  getNcbiService: () => harness.ncbi,
}));

const { NcbiService } = await import('@/services/ncbi/ncbi-service.js');
const { NcbiApiClient } = await import('@/services/ncbi/api-client.js');
const { NcbiResponseHandler } = await import('@/services/ncbi/response-handler.js');
const { findRelatedTool } = await import('@/mcp-server/tools/definitions/find-related.tool.js');
const { lookupMeshTool } = await import('@/mcp-server/tools/definitions/lookup-mesh.tool.js');
const { searchArticlesTool } = await import(
  '@/mcp-server/tools/definitions/search-articles.tool.js'
);

/** ESearch's live answer to `"patient #1"` (2026-12-22). */
const REFUSED =
  '<?xml version="1.0" encoding="UTF-8" ?>\n<eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList/><TranslationSet/><QueryTranslation/><WarningList><OutputMessage>Wrong subquery #1</OutputMessage><OutputMessage>No items found.</OutputMessage></WarningList></eSearchResult>';
/** A `similar` list for the filter to run on. */
const NEIGHBORS =
  '<?xml version="1.0" encoding="UTF-8" ?>\n<eLinkResult><LinkSet><LinkSetDb><DbTo>pubmed</DbTo><LinkName>pubmed_pubmed</LinkName><Link><Id>36069759</Id></Link></LinkSetDb></LinkSet></eLinkResult>';

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (pathname.endsWith('/elink.fcgi')) return new Response(NEIGHBORS);
    if (pathname.endsWith('/esearch.fcgi')) return new Response(REFUSED);
    throw new Error(`unexpected request ${pathname}`);
  });
  harness.ncbi = new NcbiService(
    new NcbiApiClient({ toolIdentifier: 'test', timeoutMs: 20_000 }),
    createPacer({ name: 'ncbi-test' }),
    new NcbiResponseHandler(),
    0,
    60_000,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a query NCBI refuses to run', () => {
  const query = '"patient #1"';
  it.each([
    ['pubmed_search_articles', () => runToolContract(searchArticlesTool, { query })],
    ['pubmed_find_related', () => runToolContract(findRelatedTool, { pmid: '31634902', query })],
    ['pubmed_lookup_mesh', () => runToolContract(lookupMeshTool, { query })],
  ])('is an input error on %s, not an empty result', async (_tool, run) => {
    const result = await run();

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'ncbi_query_refused',
        retryable: false,
        recovery: { hint: expect.stringContaining('Write the number without its `#`') },
      },
    });
    const text = textBlocks(result.content as ContentBlock[])
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('reference to an earlier search');
    expect(text).toContain('Recovery: Write the number without its');
  });
});
