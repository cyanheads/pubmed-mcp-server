/**
 * @fileoverview Tests for the convert-ids tool.
 * @module tests/mcp-server/tools/definitions/convert-ids.tool.test
 */

import type { ContentBlock } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCommonMark, textBlocks } from '../../../_helpers.js';

const mockIdConvert = vi.fn();
vi.mock('@/services/ncbi/ncbi-service.js', () => ({
  getNcbiService: () => ({ idConvert: mockIdConvert }),
}));

const { convertIdsTool } = await import('@/mcp-server/tools/definitions/convert-ids.tool.js');

describe('convertIdsTool', () => {
  it('validates input schema', () => {
    const input = convertIdsTool.input.parse({ ids: ['23193287'], idType: 'pmid' });
    expect(input.ids).toEqual(['23193287']);
    expect(input.idType).toBe('pmid');
  });

  it('rejects empty ids array', () => {
    expect(() => convertIdsTool.input.parse({ ids: [], idType: 'pmid' })).toThrow();
  });

  it('rejects more than 50 ids', () => {
    const ids = Array.from({ length: 51 }, (_, i) => String(i));
    expect(() => convertIdsTool.input.parse({ ids, idType: 'pmid' })).toThrow();
  });

  it('rejects invalid idType', () => {
    expect(() => convertIdsTool.input.parse({ ids: ['123'], idType: 'invalid' })).toThrow();
  });

  it('accepts all valid idType values with format-appropriate IDs', () => {
    expect(() => convertIdsTool.input.parse({ ids: ['23193287'], idType: 'pmid' })).not.toThrow();
    expect(() =>
      convertIdsTool.input.parse({ ids: ['PMC3531190'], idType: 'pmcid' }),
    ).not.toThrow();
    expect(() =>
      convertIdsTool.input.parse({ ids: ['10.1093/nar/gks1195'], idType: 'doi' }),
    ).not.toThrow();
  });

  it('maps successful conversion records', async () => {
    mockIdConvert.mockResolvedValue([
      {
        'requested-id': '23193287',
        pmid: '23193287',
        pmcid: 'PMC3531190',
        doi: '10.1093/nar/gks1195',
      },
    ]);

    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['23193287'], idType: 'pmid' });
    const result = await convertIdsTool.handler(input, ctx);

    expect(result.records).toEqual([
      {
        requestedId: '23193287',
        pmid: '23193287',
        pmcid: 'PMC3531190',
        doi: '10.1093/nar/gks1195',
      },
    ]);
    expect(result.totalConverted).toBe(1);
    expect(result.totalSubmitted).toBe(1);
  });

  it('reports a PMID past 2^53 as the digits the service returns, on both surfaces (#322)', async () => {
    const pmids = ['10000000000000000000000', '9007199254740993'];
    mockIdConvert.mockResolvedValue(
      pmids.map((pmid) => ({
        pmid,
        'requested-id': pmid,
        status: 'error',
        errmsg: 'Identifier not found in PMC',
      })),
    );

    const result = await runToolContract(convertIdsTool, { ids: pmids, idType: 'pmid' });

    expect(result.isError).toBeFalsy();
    const { records } = result.structuredContent as {
      records: { requestedId: string; pmid?: string }[];
    };
    expect(records.map((r) => [r.requestedId, r.pmid])).toEqual(pmids.map((p) => [p, p]));
    const text = textBlocks(result.content as ContentBlock[])
      .map((b) => b.text)
      .join('\n');
    for (const pmid of pmids) expect(text).toContain(`| ${pmid} | ${pmid} | - | - |`);
  });

  it('counts error records as not converted', async () => {
    mockIdConvert.mockResolvedValue([
      {
        'requested-id': '23193287',
        pmid: '23193287',
        pmcid: 'PMC3531190',
        doi: '10.1093/nar/gks1195',
      },
      { 'requested-id': '99999999', errmsg: 'Not a valid ID', status: 'error' },
    ]);

    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['23193287', '99999999'], idType: 'pmid' });
    const result = await convertIdsTool.handler(input, ctx);

    expect(result.totalConverted).toBe(1);
    expect(result.totalSubmitted).toBe(2);
    expect(result.records[1]).toEqual({ requestedId: '99999999', errmsg: 'Not a valid ID' });
  });

  describe('PMC-not-found errmsg rewrite (issue #43)', () => {
    it('rewrites the upstream "Identifier not found in PMC" wording with a recovery hint', async () => {
      mockIdConvert.mockResolvedValue([
        {
          'requested-id': '37952131',
          pmid: '37952131',
          errmsg: 'Identifier not found in PMC',
        },
      ]);

      const ctx = createMockContext({ errors: convertIdsTool.errors });
      const input = convertIdsTool.input.parse({ ids: ['37952131'], idType: 'pmid' });
      const result = await convertIdsTool.handler(input, ctx);

      expect(result.records[0]?.errmsg).toContain('pubmed_fetch_articles');
      expect(result.records[0]?.errmsg).not.toBe('Identifier not found in PMC');
    });

    it('leaves other NCBI error messages untouched', async () => {
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '99999999', errmsg: 'Some other error from NCBI' },
      ]);

      const ctx = createMockContext({ errors: convertIdsTool.errors });
      const input = convertIdsTool.input.parse({ ids: ['99999999'], idType: 'pmid' });
      const result = await convertIdsTool.handler(input, ctx);

      expect(result.records[0]?.errmsg).toBe('Some other error from NCBI');
    });
  });

  it('omits undefined optional fields from records', async () => {
    mockIdConvert.mockResolvedValue([
      { 'requested-id': 'PMC3531190', pmcid: 'PMC3531190', pmid: '23193287' },
    ]);

    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['PMC3531190'], idType: 'pmcid' });
    const result = await convertIdsTool.handler(input, ctx);

    expect(result.records[0]).not.toHaveProperty('doi');
    expect(result.records[0]).not.toHaveProperty('errmsg');
  });

  it('passes idType through to service', async () => {
    mockIdConvert.mockResolvedValue([]);

    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['10.1093/nar/gks1195'], idType: 'doi' });
    await convertIdsTool.handler(input, ctx);

    expect(mockIdConvert).toHaveBeenCalledWith(
      ['10.1093/nar/gks1195'],
      'doi',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it('handles batch of multiple IDs', async () => {
    mockIdConvert.mockResolvedValue([
      { 'requested-id': '111', pmid: '111', pmcid: 'PMC1' },
      { 'requested-id': '222', pmid: '222', pmcid: 'PMC2' },
      { 'requested-id': '333', pmid: '333', pmcid: 'PMC3' },
    ]);

    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['111', '222', '333'], idType: 'pmid' });
    const result = await convertIdsTool.handler(input, ctx);

    // Each element carries its own answer, not a neighbour's
    expect(result.records).toEqual([
      { requestedId: '111', pmid: '111', pmcid: 'PMC1' },
      { requestedId: '222', pmid: '222', pmcid: 'PMC2' },
      { requestedId: '333', pmid: '333', pmcid: 'PMC3' },
    ]);
    expect(result.totalConverted).toBe(3);
  });

  it('formats successful conversions as markdown table', () => {
    const blocks = textBlocks(
      convertIdsTool.format!({
        records: [
          {
            requestedId: '23193287',
            pmid: '23193287',
            pmcid: 'PMC3531190',
            doi: '10.1093/nar/gks1195',
          },
        ],
        totalConverted: 1,
        totalSubmitted: 1,
      }),
    );

    expect(blocks[0]?.text).toContain('**Converted:** 1/1');
    expect(blocks[0]?.text).toContain('23193287');
    expect(blocks[0]?.text).toContain('PMC3531190');
    expect(blocks[0]?.text).toContain('10.1093/nar/gks1195');
  });

  it('renders error records in the unified table', () => {
    const blocks = textBlocks(
      convertIdsTool.format!({
        records: [{ requestedId: '99999999', errmsg: 'Not a valid ID' }],
        totalConverted: 0,
        totalSubmitted: 1,
      }),
    );

    const text = blocks[0]?.text ?? '';
    expect(text).toContain('**Converted:** 0/1');
    expect(text).toContain('| Requested ID | PMID | PMCID | DOI | Error |');
    expect(text).toContain('| 99999999 | - | - | - | Not a valid ID |');
  });

  it('renders successes and failures in one table', () => {
    const blocks = textBlocks(
      convertIdsTool.format!({
        records: [
          {
            requestedId: '23193287',
            pmid: '23193287',
            pmcid: 'PMC3531190',
            doi: '10.1093/nar/gks1195',
          },
          { requestedId: '99999999', errmsg: 'Not a valid ID' },
        ],
        totalConverted: 1,
        totalSubmitted: 2,
      }),
    );

    const text = blocks[0]?.text ?? '';
    expect(text).toContain('| 23193287 | 23193287 | PMC3531190 | 10.1093/nar/gks1195 | - |');
    expect(text).toContain('| 99999999 | - | - | - | Not a valid ID |');
  });

  it('formats dash for missing optional fields', () => {
    const blocks = textBlocks(
      convertIdsTool.format!({
        records: [{ requestedId: 'PMC3531190', pmcid: 'PMC3531190', pmid: '23193287' }],
        totalConverted: 1,
        totalSubmitted: 1,
      }),
    );

    expect(blocks[0]?.text).toContain('| PMC3531190 | 23193287 | PMC3531190 | - | - |');
  });

  it('escapes the requested ID, DOI and error message as table cells (issue #255)', () => {
    const text =
      textBlocks(
        convertIdsTool.format!({
          records: [
            { requestedId: '10.1000/a|b', doi: '10.1000/a|b', errmsg: 'invalid | *id* format' },
          ],
          totalConverted: 0,
          totalSubmitted: 1,
        }),
      )[0]?.text ?? '';

    // An unescaped `|` would end the cell and push every later value one column left.
    expect(text).toContain(
      '| 10.1000/a\\|b | - | - | 10.1000/a\\|b | invalid \\| \\*id\\* format |',
    );
  });

  describe('per-element identifier validation (issue #120)', () => {
    /**
     * Every id that is one identifier, in a form its idType accepts, beside the
     * form it is sent upstream in — a PMC ID as `PMC<digits>` (#329).
     */
    const ACCEPTED: ReadonlyArray<[idType: 'pmid' | 'pmcid' | 'doi', id: string, sent: string]> = [
      ['pmid', '39060015', '39060015'],
      ['pmcid', 'PMC7096777', 'PMC7096777'],
      ['pmcid', '7096777', 'PMC7096777'],
      ['doi', '10.1093/nar/gks1195', '10.1093/nar/gks1195'],
      // The DOI Handbook's own worked example — parens, slashes, colons,
      // angle brackets and a semicolon are all legal DOI characters upstream
      // parses as one identifier.
      [
        'doi',
        '10.1002/(SICI)1097-0258(19980815/30)17:15/16<1661::AID-SIM968>3.0.CO;2-2',
        '10.1002/(SICI)1097-0258(19980815/30)17:15/16<1661::AID-SIM968>3.0.CO;2-2',
      ],
    ];

    /** Elements that pack several identifiers into one array slot. */
    const PACKED: ReadonlyArray<[idType: 'pmid' | 'pmcid' | 'doi', id: string]> = [
      ['pmid', '39060015,38407394'],
      ['pmcid', '7096777,7096778'],
      ['doi', '10.1002/a,b'],
    ];

    it.each(PACKED)(
      'rejects a comma-packed %s element before any upstream call',
      async (idType, id) => {
        mockIdConvert.mockClear();
        const ctx = createMockContext({ errors: convertIdsTool.errors });
        const input = convertIdsTool.input.parse({ ids: [id], idType });

        await expect(convertIdsTool.handler(input, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'malformed_id' },
        });
        expect(mockIdConvert).not.toHaveBeenCalled();
      },
    );

    it('names the offending element and the one-per-element rule on both error surfaces', async () => {
      mockIdConvert.mockClear();
      const result = await runToolContract(convertIdsTool, {
        ids: ['39060015,38407394'],
        idType: 'pmid',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'malformed_id' } },
      });
      expect(result.structuredContent).not.toHaveProperty('records');

      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('39060015,38407394');
      expect(text).toMatch(/Recovery:/);
      expect(text).toMatch(/one identifier per/i);
      expect(mockIdConvert).not.toHaveBeenCalled();
    });

    describe('a PMC ID or DOI sent as idType "pmid" (#355)', () => {
      const OTHER_ID_ROUTE =
        'Submit PMC IDs with idType "pmcid" and DOIs with idType "doi", one type per call.';
      const CONTRACT_RECOVERY =
        'Submit one identifier per `ids` element, in the declared idType format; the same packed value will be rejected again.';

      const rejected = async (ids: string[], idType: 'pmid' | 'pmcid' | 'doi') => {
        mockIdConvert.mockClear();
        const result = await runToolContract(convertIdsTool, { ids, idType });
        expect(result.isError).toBe(true);
        expect(mockIdConvert).not.toHaveBeenCalled();
        const { error } = result.structuredContent as {
          error: { code: number; message: string; data: { reason: string; recovery: unknown } };
        };
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('malformed_id');
        const text = textBlocks(result.content as ContentBlock[])
          .map((b) => b.text)
          .join('\n');
        return { error, text };
      };

      it.each([
        ['PMC3531190', "This is a PMC ID, not a PMID: its digits are not the article's PMID."],
        ['https://doi.org/10.1093/nar/gks1195', 'This is a DOI, not a PMID.'],
      ])('routes %s to its own idType in the message and the recovery hint', async (id, what) => {
        const { error, text } = await rejected(['23193287', id], 'pmid');

        expect(error.message).toBe(`Invalid pmid element "${id}". ${what} ${OTHER_ID_ROUTE}`);
        expect(error.data.recovery).toEqual({ hint: OTHER_ID_ROUTE });
        expect(text).toContain(`${what} ${OTHER_ID_ROUTE}`);
        expect(text).not.toContain('in the declared idType format');
      });

      it.each([
        ['pmid', 'PMID:123', 'PMID must be a numeric identifier'],
        ['pmcid', '10.1093/nar/gks1195', 'PMC ID must be digits'],
        ['doi', 'PMC3531190', 'DOI must start with "10."'],
      ] as const)(
        'keeps the %s message and the contract recovery for %s',
        async (idType, id, message) => {
          const { error, text } = await rejected([id], idType);

          expect(error.message).toContain(`Invalid ${idType} element "${id}". ${message}`);
          expect(error.data.recovery).toEqual({ hint: CONTRACT_RECOVERY });
          expect(readCommonMark(text)).toContain(`Recovery: ${CONTRACT_RECOVERY}`);
          expect(text).not.toContain(OTHER_ID_ROUTE);
        },
      );
    });

    it('declares malformed_id as a non-retryable validation error', () => {
      expect(convertIdsTool.errors?.find((e) => e.reason === 'malformed_id')).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        retryable: false,
      });
    });

    it.each(ACCEPTED)(
      'passes a well-formed %s element %s through to the service as %s',
      async (idType, id, sent) => {
        mockIdConvert.mockClear();
        mockIdConvert.mockResolvedValue([{ 'requested-id': sent, pmid: '1' }]);

        const ctx = createMockContext({ errors: convertIdsTool.errors });
        const input = convertIdsTool.input.parse({ ids: [id], idType });
        const result = await convertIdsTool.handler(input, ctx);

        expect(mockIdConvert).toHaveBeenCalledWith([sent], idType, expect.anything());
        expect(result.totalSubmitted).toBe(1);
        // The converter's echo of the element is matched back to it
        expect(result.totalConverted).toBe(1);
      },
    );

    it('submits a mixed PMC-prefixed and bare-digit PMCID batch as PMC<digits> (#73, #329)', async () => {
      mockIdConvert.mockClear();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': 'PMC3531190', pmcid: 'PMC3531190', pmid: '23193287' },
        { 'requested-id': 'PMC7925010', pmcid: 'PMC7925010', pmid: '33654060' },
      ]);

      const ctx = createMockContext({ errors: convertIdsTool.errors });
      const input = convertIdsTool.input.parse({
        ids: ['PMC3531190', '7925010'],
        idType: 'pmcid',
      });
      const result = await convertIdsTool.handler(input, ctx);

      expect(mockIdConvert).toHaveBeenCalledWith(
        ['PMC3531190', 'PMC7925010'],
        'pmcid',
        expect.anything(),
      );
      expect(result.totalConverted).toBe(2);
    });

    it('holds records.length === totalSubmitted on a partially failing batch', async () => {
      mockIdConvert.mockClear();
      mockIdConvert.mockResolvedValue([
        { 'requested-id': '23193287', pmid: '23193287', pmcid: 'PMC3531190' },
        { 'requested-id': '37952131', pmid: '37952131', errmsg: 'Identifier not found in PMC' },
      ]);

      const result = await runToolContract(convertIdsTool, {
        ids: ['23193287', '37952131'],
        idType: 'pmid',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        totalConverted: 1,
        totalSubmitted: 2,
      });
      const structured = result.structuredContent as { records: unknown[] };
      expect(structured.records).toHaveLength(2);

      const text = textBlocks(result.content as ContentBlock[])
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('**Converted:** 1/2');
      expect(text).toContain('pubmed_fetch_articles');
    });
  });
});

/**
 * PMC gives an article its ID when it accepts it, which for an embargoed one is
 * months before anyone can open it. The converter says so, and the tool passed the
 * ID on without a word. (#386)
 */
describe('an article PMC has not released yet', () => {
  /** Live converter records: PMID 43236606, embargoed, and PMID 40397026, released. */
  const EMBARGOED = {
    doi: '10.1039/d6md00961a',
    live: false,
    pmcid: 'PMC13897885',
    pmid: '43236606',
    'release-date': '2027-12-15',
    'requested-id': '43236606',
  };
  const RELEASED = {
    doi: '10.1177/22143602251339569',
    pmcid: 'PMC13142837',
    pmid: '40397026',
    'requested-id': '40397026',
  };

  async function convert(records: object[], ids: string[]) {
    mockIdConvert.mockResolvedValue(records);
    const result = await runToolContract(convertIdsTool, { ids, idType: 'pmid' });
    expect(result.isError).toBeFalsy();
    return {
      ...(result.structuredContent as { records: object[]; totalConverted: number }),
      text: textBlocks(result.content as ContentBlock[])
        .map((block) => block.text)
        .join('\n'),
    };
  }

  it('carries its release date on both surfaces, beside a released article without one', async () => {
    const { records, totalConverted, text } = await convert(
      [EMBARGOED, RELEASED],
      ['43236606', '40397026'],
    );

    expect(records).toEqual([
      {
        requestedId: '43236606',
        pmid: '43236606',
        pmcid: 'PMC13897885',
        doi: '10.1039/d6md00961a',
        releaseDate: '2027-12-15',
      },
      {
        requestedId: '40397026',
        pmid: '40397026',
        pmcid: 'PMC13142837',
        doi: '10.1177/22143602251339569',
      },
    ]);
    // The ID is real, so the conversion counts as one.
    expect(totalConverted).toBe(2);
    expect(text).toContain('| Requested ID | PMID | PMCID | PMC release date | DOI | Error |');
    expect(text).toContain(
      '| 43236606 | 43236606 | PMC13897885 | 2027-12-15 | 10.1039/d6md00961a | - |',
    );
    expect(text).toContain(
      '| 40397026 | 40397026 | PMC13142837 | - | 10.1177/22143602251339569 | - |',
    );
  });

  it('leaves the table as it was when every article is out', async () => {
    const { records, text } = await convert([RELEASED], ['40397026']);
    expect(records[0]).not.toHaveProperty('releaseDate');
    expect(text).toContain('| Requested ID | PMID | PMCID | DOI | Error |');
    expect(text).not.toContain('release date');
  });

  it('reports no date for an article PMC says is live', async () => {
    const { records } = await convert(
      [{ ...RELEASED, live: true, 'release-date': '2026-01-01' }],
      ['40397026'],
    );
    expect(records[0]).not.toHaveProperty('releaseDate');
  });
});

describe('convertIdsTool call deadline (issue #310)', () => {
  const STARTED_AT = Date.UTC(2026, 0, 1);

  beforeEach(() => {
    mockIdConvert.mockReset();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(STARTED_AT);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes the ID Converter the deadline the call starts, beside ctx.signal', async () => {
    mockIdConvert.mockResolvedValue([]);
    const ctx = createMockContext({ errors: convertIdsTool.errors });
    const input = convertIdsTool.input.parse({ ids: ['23193287'], idType: 'pmid' });
    await convertIdsTool.handler(input, ctx);

    expect(mockIdConvert).toHaveBeenCalledTimes(1);
    const [ids, idType, options] = mockIdConvert.mock.lastCall ?? [];
    expect([ids, idType]).toEqual([['23193287'], 'pmid']);
    expect(options).toEqual({
      signal: ctx.signal,
      deadline: { expiresAt: STARTED_AT + 50_000, totalMs: 50_000 },
    });
    expect(options.signal).toBe(ctx.signal);
  });
});
