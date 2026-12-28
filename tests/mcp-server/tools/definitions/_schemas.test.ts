/**
 * @fileoverview Tests for the identifier schemas and normalizers shared by the
 * tool definitions: the PMID and PMC ID normalizers (#161, #170, #329), the
 * rejection a PMID input gives a PMC ID or DOI (#355), the DOI schema the
 * DOI-taking tools validate with, and the DOI link and `doi:` reading
 * (`normalizeDoi`, from `src/services/doi.ts`) that `doiInputSchema` applies
 * before it (#299).
 * @module tests/mcp-server/tools/definitions/_schemas.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { cpuMsPerCall } from '../../../_helpers.js';

const schemas = await import('@/mcp-server/tools/definitions/_schemas.js');
const { normalizeDoi } = await import('@/services/doi.js');

/** The pattern `doiStringSchema` advertises, held here as an independent fact. */
const DOI_PATTERN = /^10\.[^\s,]+\/[^\s,]+$/;

const DOI_MESSAGE =
  'DOI must start with "10." and contain a "/" (e.g. "10.1093/nar/gks1195"). Remove any whitespace or commas — provide each DOI separately.';

/**
 * Doubling from 5k to 320k characters, each size checked against `expected` and
 * an absolute bound before the next one runs, with the 5k baseline timed again
 * beside it so a core switch between readings cannot skew the ratio. Linear work
 * grows 64× across the span; the least growth over the baselines read beside
 * each size must stay under 256.
 */
function expectLinear(
  build: (n: number) => string,
  run: (value: string) => unknown,
  expected: unknown,
) {
  const base = build(5_000);
  const baselines: number[] = [];
  let largest = 0;
  for (let n = 5_000; n <= 320_000; n *= 2) {
    const value = build(n);
    expect(run(value)).toEqual(expected);
    baselines.push(cpuMsPerCall(5_000, () => run(base)));
    largest = cpuMsPerCall(n, () => run(value));
    expect(largest).toBeLessThan(10);
  }
  expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
}

describe('doiStringSchema', () => {
  it.each([
    '10.1093/nar/gks1195',
    '10.1002/(SICI)1097-4636(199706)35:4<449::AID-JBM5>3.0.CO;2-H',
    '10.5555/doi:inside',
    '10.1093/nar/gks1195.',
    '10.1//',
    '10.a/b',
  ])('accepts %s', (value) => {
    expect(schemas.doiStringSchema.safeParse(value)).toEqual({ success: true, data: value });
  });

  it.each([
    'doi:10.1093/nar/gks1195',
    '11.1093/nar/gks1195',
    '10.1093',
    '10./x',
    '10.1/',
    '10.1093/nar,gks1195',
    '10.1093/nar gks1195',
    ' 10.1093/nar/gks1195',
    '10.1093/nar/gks1195 ',
    '10.1093%2Fnar%2Fgks1195',
    '',
  ])('rejects %j with the regex issue it has always raised', (value) => {
    const result = schemas.doiStringSchema.safeParse(value);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toStrictEqual([
      {
        origin: 'string',
        code: 'invalid_format',
        format: 'regex',
        pattern: String(DOI_PATTERN),
        path: [],
        message: DOI_MESSAGE,
      },
    ]);
  });

  it('accepts exactly the strings its advertised pattern matches', async () => {
    // Seeded differential over short strings built from the characters the
    // pattern branches on, after each prefix that reaches a different branch.
    const unit = fc.constantFrom('1', '0', '.', '/', ',', ' ', '\t', '\n', ' ', ' ', 'a', ':', '%');
    const prefix = fc.constantFrom('', '1', '10', '10.', '10./', '10.1', '10.1/', 'doi:10.');
    await fc.assert(
      fc.property(prefix, fc.string({ unit, maxLength: 10 }), (head, tail) => {
        const value = head + tail;
        expect(schemas.doiStringSchema.safeParse(value).success).toBe(DOI_PATTERN.test(value));
      }),
      { seed: 299, numRuns: 20_000 },
    );
  });

  it('advertises the pattern as its JSON Schema', () => {
    expect(
      schemas.doiStringSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }),
    ).toStrictEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
      pattern: DOI_PATTERN.source,
    });
  });

  describe('linear time on caller-sized input', () => {
    it.each<[string, (n: number) => string, boolean]>([
      ['case 1', (n) => `10.${'/'.repeat(n)} `, false],
      ['case 2', (n) => `10.${'/'.repeat(n)},`, false],
      ['case 3', (n) => `10.${'a/'.repeat(n / 2)} `, false],
      ['case 4', (n) => `10.${'/'.repeat(n)}`, true],
      ['case 5', (n) => `10.${'1'.repeat(n)}/1`, true],
      ['case 6', (n) => `10.${'/x'.repeat(n / 2)}\ny`, false],
      ['case 7', (n) => `10./${'  \r\n'.repeat(n / 4)}`, false],
    ])(
      'stays linear (%s)',
      (_label, build, valid) => {
        expectLinear(build, (value) => schemas.doiStringSchema.safeParse(value).success, valid);
      },
      0,
    );
  });
});

describe('normalizePmid', () => {
  it.each([
    ['00000001', '1'],
    ['0023193287', '23193287'],
    ['00000000', '0'],
    ['0', '0'],
    ['1', '1'],
    ['10', '10'],
    ['100', '100'],
    ['23193287', '23193287'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(schemas.normalizePmid(input)).toBe(expected);
  });

  it('returns the canonical decimal form of the number any accepted PMID spells', async () => {
    await fc.assert(
      fc.property(fc.stringMatching(/^\d{1,30}$/), (pmid) => {
        expect(schemas.pmidStringSchema.safeParse(pmid).success).toBe(true);
        const normalized = schemas.normalizePmid(pmid);
        expect(normalized).toMatch(/^(0|[1-9]\d*)$/);
        expect(normalized).toBe(BigInt(pmid).toString());
        expect(schemas.normalizePmid(normalized)).toBe(normalized);
      }),
      { seed: 161 },
    );
  });
});

describe('a PMC ID or DOI sent to a PMID input (#355)', () => {
  const ROUTE = 'Take it to the other tool.';
  const PMC_ID_MESSAGE =
    "This is a PMC ID, not a PMID: its digits are not the article's PMID. Take it to the other tool.";
  const DOI_AS_PMID_MESSAGE = 'This is a DOI, not a PMID. Take it to the other tool.';
  const PMID_MESSAGE =
    'PMID must be a numeric identifier (e.g. "13054692"). Remove any whitespace, commas, or "PMID:" prefix — provide each PMID separately.';

  const messageFor = (value: unknown) =>
    schemas.pmidInputSchema(ROUTE).safeParse(value).error?.issues[0]?.message;

  it.each([
    ['PMC3531190', PMC_ID_MESSAGE],
    ['pmc3531190', PMC_ID_MESSAGE],
    ['Pmc3531190', PMC_ID_MESSAGE],
    ['PMC0003531190', PMC_ID_MESSAGE],
    ['10.1093/nar/gks1195', DOI_AS_PMID_MESSAGE],
    ['https://doi.org/10.1093/nar/gks1195', DOI_AS_PMID_MESSAGE],
    ['http://dx.doi.org/10.1093/nar/gks1195', DOI_AS_PMID_MESSAGE],
    ['https://doi.org/10.1093%2Fnar%2Fgks1195?utm_source=x', DOI_AS_PMID_MESSAGE],
    ['doi:10.1093/nar/gks1195', DOI_AS_PMID_MESSAGE],
    ['DOI: 10.1093/nar/gks1195', DOI_AS_PMID_MESSAGE],
    // No DOI the DOI inputs accept, but DOIs all the same: their rejection says how to send them.
    ['10.1093/nar/gks1195,10.1056/NEJMoa1911303', DOI_AS_PMID_MESSAGE],
    ['10.1093/nar/gks1195 ', DOI_AS_PMID_MESSAGE],
  ])('names %j for what it is and ends in the route', (value, message) => {
    expect(schemas.otherIdRejection(value, ROUTE)).toBe(message);
    expect(messageFor(value)).toBe(message);
  });

  it.each([
    'abc',
    '',
    '13054692 ',
    '13054692,20502474',
    'PMID:123',
    'PMID: 13054692',
    'https://pubmed.ncbi.nlm.nih.gov/13054692/',
    'PMC',
    'PMC 3531190',
    'PMC3531190x',
    'PMC3531190.1',
    'PMC3531190\n',
    'PMCID: PMC3531190',
    'https://pmc.ncbi.nlm.nih.gov/articles/PMC3531190/',
    'PMC3531190,PMC3531191',
    '10.1056',
    '1.10/x',
    'doi:10.1056',
    'https://example.org/10.1093/nar/gks1195',
  ])('gives %j the plain PMID message, which never advises stripping to the digits', (value) => {
    expect(schemas.otherIdRejection(value, ROUTE)).toBeUndefined();
    expect(messageFor(value)).toBe(PMID_MESSAGE);
    expect(schemas.pmidStringSchema.safeParse(value).error?.issues[0]?.message).toBe(PMID_MESSAGE);
  });

  it.each(['23193287', '00023193287', '0', '3531190'])('accepts %s as sent', (value) => {
    expect(schemas.pmidInputSchema(ROUTE).safeParse(value)).toEqual({ success: true, data: value });
  });

  it('judges each array element by its own shape, under its own path', () => {
    const result = z
      .array(schemas.pmidInputSchema(ROUTE))
      .safeParse(['PMC3531190', 'https://doi.org/10.1093/nar/gks1195', '23193287', 'PMID:123']);

    expect(result.error?.issues.map(({ path, message }) => [path, message])).toEqual([
      [[0], PMC_ID_MESSAGE],
      [[1], DOI_AS_PMID_MESSAGE],
      [[3], PMID_MESSAGE],
    ]);
  });

  it('leaves a value that is no string to the type check', () => {
    const result = schemas.pmidInputSchema(ROUTE).safeParse(null);
    expect(result.error?.issues.map(({ code }) => code)).toEqual(['invalid_type']);
  });

  it('is advertised as the plain PMID pattern, with no trace of the route', () => {
    const target = { target: 'draft-2020-12' } as const;
    const advertised = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'string',
      pattern: '^\\d+$',
    };
    expect(schemas.pmidInputSchema(ROUTE)['~standard'].jsonSchema.input(target)).toStrictEqual(
      advertised,
    );
    expect(schemas.pmidStringSchema['~standard'].jsonSchema.input(target)).toStrictEqual(
      advertised,
    );
  });

  describe('linear time on caller-sized input', () => {
    it.each<[string, (n: number) => string, string | undefined]>([
      ['a PMC ID', (n) => `PMC${'1'.repeat(n)}`, PMC_ID_MESSAGE],
      ['a PMC ID with a tail', (n) => `PMC${'1'.repeat(n)}x`, PMID_MESSAGE],
      ['a digit run with a tail', (n) => `${'1'.repeat(n)}x`, PMID_MESSAGE],
      ['a DOI', (n) => `10.${'/'.repeat(n)}`, DOI_AS_PMID_MESSAGE],
      [
        'an encoded DOI link',
        (n) => `https://doi.org/10.1/${'%2F'.repeat(n / 3)}`,
        DOI_AS_PMID_MESSAGE,
      ],
      ['a DOI link that names none', (n) => `https://doi.org/${'/'.repeat(n)} `, PMID_MESSAGE],
      ['a doi: form', (n) => `doi:${' '.repeat(n)}10.1/x`, DOI_AS_PMID_MESSAGE],
      ['a doi: form that names none', (n) => `doi:${' '.repeat(n)}`, PMID_MESSAGE],
      ['one long line ending in a break', (n) => `doi:10.${'/x'.repeat(n / 2)}\ny`, PMID_MESSAGE],
      ['line breaks throughout', (n) => `doi:${'  \r\n'.repeat(n / 4)}`, PMID_MESSAGE],
    ])(
      'stays linear (%s)',
      (_label, build, message) => {
        // Zod builds an issue's message when it is read, so the timed call reads it.
        expectLinear(build, messageFor, message);
      },
      0,
    );
  });
});

describe('normalizePmcid (#170, #329)', () => {
  it.each([
    ['PMC3531190', 'PMC3531190'],
    ['pmc3531190', 'PMC3531190'],
    ['Pmc3531190', 'PMC3531190'],
    ['3531190', 'PMC3531190'],
    ['PMC0003531190', 'PMC3531190'],
    ['pmc0003531190', 'PMC3531190'],
    ['0003531190', 'PMC3531190'],
    ['PMC0', 'PMC0'],
    ['PMC000', 'PMC0'],
    ['pmc000', 'PMC0'],
    ['000', 'PMC0'],
    ['0', 'PMC0'],
    ['PMC10', 'PMC10'],
    ['PMC0100', 'PMC100'],
    ['PMC10000000000000000000000', 'PMC10000000000000000000000'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(schemas.normalizePmcid(input)).toBe(expected);
  });

  it('returns PMC and the canonical decimal form of the number any accepted PMC ID spells', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('', 'PMC', 'pmc', 'Pmc', 'pMc'),
        fc.stringMatching(/^\d{1,30}$/),
        (prefix, digits) => {
          const pmcid = `${prefix}${digits}`;
          expect(schemas.pmcidStringSchema.safeParse(pmcid).success).toBe(true);
          const normalized = schemas.normalizePmcid(pmcid);
          expect(normalized).toBe(`PMC${BigInt(digits).toString()}`);
          expect(schemas.pmcidStringSchema.safeParse(normalized).success).toBe(true);
          expect(schemas.normalizePmcid(normalized)).toBe(normalized);
        },
      ),
      { seed: 329 },
    );
  });
});

describe('normalizeDoi (#299)', () => {
  const BARE = '10.1093/nar/gks1195';

  it.each([
    ['https://doi.org/10.1093/nar/gks1195', BARE],
    ['http://doi.org/10.1093/nar/gks1195', BARE],
    ['https://dx.doi.org/10.1093/nar/gks1195', BARE],
    ['http://dx.doi.org/10.1093/nar/gks1195', BARE],
    ['HTTPS://DOI.ORG/10.1093/nar/gks1195', BARE],
    ['https://DX.Doi.org/10.1093/NAR/gks1195', '10.1093/NAR/gks1195'],
    ['https://doi.org/10.1093%2Fnar%2Fgks1195', BARE],
    ['https://doi.org/10.1093/nar/gks1195?utm_source=x', BARE],
    ['https://doi.org/10.1093/nar/gks1195#sec1', BARE],
    ['https://doi.org/10.1093/nar/gks1195?a=1#b?c', BARE],
    [
      'https://doi.org/10.1002/(SICI)1097-4636(199706)35:4%3C449::AID-JBM5%3E3.0.CO;2-H',
      '10.1002/(SICI)1097-4636(199706)35:4<449::AID-JBM5>3.0.CO;2-H',
    ],
    ['https://doi.org/10.1000/a/../b', '10.1000/a/../b'],
    ['doi:10.1093/nar/gks1195', BARE],
    ['DOI: 10.1093/nar/gks1195', BARE],
    ['Doi:  10.1093/nar/gks1195', BARE],
    ['doi:\t10.1093/nar/gks1195', BARE],
  ])('reads %s as %s', (value, bare) => {
    expect(normalizeDoi(value)).toBe(bare);
    expect(schemas.doiInputSchema.safeParse(value)).toEqual({ success: true, data: bare });
  });

  it.each([
    // A value starting `10.` is never rewritten, valid or not.
    BARE,
    '10.1093/NAR/GKS1195',
    '10.5555/doi:inside',
    '10.5555/http://inside',
    '10.1093/nar/gks1195.',
    '10.1093%2Fnar%2Fgks1195',
    // Nothing else reduces to a DOI.
    'https://example.org/10.1093/nar/gks1195',
    'https://www.doi.org/10.1093/nar/gks1195',
    'https://doi.org.example.com/10.1093/nar/gks1195',
    'ftp://doi.org/10.1093/nar/gks1195',
    'https:/doi.org/10.1093/nar/gks1195',
    'urn:doi:10.1093/nar/gks1195',
    'https://doi.org/doi:10.1093/nar/gks1195',
    'doi:https://doi.org/10.1093/nar/gks1195',
    'doi:doi:10.1093/nar/gks1195',
    'doi:11.1/x',
    'doi:',
    'doi:10.1093',
    'https://doi.org/',
    'https://doi.org/?x=10.1/y',
    'https://doi.org/%E0%A4%A',
    'https://doi.org/10.1093/nar%2Cgks1195',
    'https://doi.org/10.1093/nar%20gks1195',
    'https://doi.org/10.1093/nar gks1195',
    // No surrounding whitespace is trimmed.
    ' doi:10.1093/nar/gks1195',
    'doi:10.1093/nar/gks1195 ',
    ' https://doi.org/10.1093/nar/gks1195',
    'https://doi.org/10.1093/nar/gks1195\n',
  ])('leaves %j as sent', (value) => {
    expect(normalizeDoi(value)).toBe(value);
  });

  it('rejects what it leaves as sent with the plain DOI rejection, under the value sent', () => {
    const result = schemas.doiInputSchema.safeParse('https://doi.org/10.1093/nar%2Cgks1195');
    expect(result.success).toBe(false);
    expect(result.error?.issues).toStrictEqual([
      {
        origin: 'string',
        code: 'invalid_format',
        format: 'regex',
        pattern: String(DOI_PATTERN),
        path: [],
        message: DOI_MESSAGE,
      },
    ]);
  });

  it('returns either the value as sent or a DOI the schema accepts, and is idempotent', async () => {
    const unit = fc.constantFrom(
      'https://',
      'http://',
      'dx.',
      'doi.org/',
      'doi:',
      'DOI: ',
      '10.',
      '1',
      '/',
      '%2F',
      '%2C',
      '%',
      '?',
      '#',
      ' ',
      ',',
      'a',
    );
    await fc.assert(
      fc.property(fc.string({ unit, maxLength: 8 }), (value) => {
        const read = normalizeDoi(value);
        if (read !== value) expect(schemas.doiStringSchema.safeParse(read).success).toBe(true);
        expect(normalizeDoi(read)).toBe(read);
      }),
      { seed: 299, numRuns: 20_000 },
    );
  });

  it('leaves the advertised JSON Schema the plain DOI pattern', () => {
    const target = { target: 'draft-2020-12' } as const;
    expect(schemas.doiInputSchema['~standard'].jsonSchema.input(target)).toStrictEqual(
      schemas.doiStringSchema['~standard'].jsonSchema.input(target),
    );
  });

  describe('linear time on caller-sized input', () => {
    it.each<[string, (n: number) => string, boolean]>([
      ['case 1', (n) => `https://doi.org/10.1/${'%2F'.repeat(n / 3)}`, true],
      ['case 2', (n) => `https://doi.org/${'/'.repeat(n)} `, false],
      ['case 3', (n) => `https://doi.org/10.1/${'%'.repeat(n)}`, false],
      ['case 4', (n) => `https://doi.org/10.1/x${'?'.repeat(n)}`, true],
      ['case 5', (n) => `doi:${' '.repeat(n)}10.1/x`, true],
      ['case 6', (n) => `doi:10.${'/'.repeat(n)} `, false],
      ['case 7', (n) => `doi:10.${'1'.repeat(n)}/1`, true],
      ['case 8', (n) => `doi:10.${'/x'.repeat(n / 2)}\ny`, false],
      ['case 9', (n) => `doi:${'  \r\n'.repeat(n / 4)}`, false],
    ])(
      'stays linear (%s)',
      (_label, build, valid) => {
        expectLinear(build, (value) => schemas.doiInputSchema.safeParse(value).success, valid);
      },
      0,
    );
  });
});
