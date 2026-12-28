/**
 * @fileoverview Tests for the NCBI response handler (XML/JSON/text parsing and error detection).
 * @module tests/services/ncbi/response-handler.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { XMLParser } from 'fast-xml-parser';
import { describe, expect, it, vi } from 'vitest';
import { XML_PROCESS_ENTITIES_OPTIONS } from '@/services/ncbi/parsing/ordered-xml-parser-options.js';
import { parsePmcArticle } from '@/services/ncbi/parsing/pmc-article-parser.js';
import {
  childrenOf,
  findOne,
  type JatsNodeList,
  tagNameOf,
  textOf,
} from '@/services/ncbi/parsing/pmc-xml-helpers.js';
import {
  dropElement,
  flattenInlineMarkup,
  NcbiResponseHandler,
} from '@/services/ncbi/response-handler.js';
import { cpuMsPerCall } from '../../_helpers.js';

vi.mock('@cyanheads/mcp-ts-core/utils', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
  requestContextService: {
    createRequestContext: vi.fn(() => ({ requestId: 'test' })),
  },
}));

function createHandler() {
  return new NcbiResponseHandler();
}

describe('NcbiResponseHandler', () => {
  describe('parseAndHandleResponse - text mode', () => {
    it('returns raw text for retmode=text', () => {
      const handler = createHandler();
      const result = handler.parseAndHandleResponse<string>('raw text', 'efetch', {
        retmode: 'text',
      });
      expect(result).toBe('raw text');
    });
  });

  describe('parseAndHandleResponse - xml mode', () => {
    it('parses valid XML', () => {
      const handler = createHandler();
      const xml = '<?xml version="1.0"?><eSearchResult><Count>42</Count></eSearchResult>';
      const result = handler.parseAndHandleResponse<Record<string, unknown>>(xml, 'esearch', {
        retmode: 'xml',
      });
      expect(result).toHaveProperty('eSearchResult');
      expect((result.eSearchResult as Record<string, unknown>).Count).toBe(42);
    });

    it('parses XML with more than 1000 numeric character references', () => {
      const handler = createHandler();
      const xml = `<?xml version="1.0"?><root><value>${'&#x2013;'.repeat(1001)}</value></root>`;
      const result = handler.parseAndHandleResponse<Record<string, unknown>>(xml, 'efetch', {
        retmode: 'xml',
      });

      expect((result.root as Record<string, unknown>).value).toBe('–'.repeat(1001));
    });

    describe('the entity limits cover declared entities only', () => {
      /** One past `maxTotalExpansions`. */
      const PAST_LIMIT = 100_001;
      const parseWithLimits = (xml: string) =>
        new XMLParser({ processEntities: XML_PROCESS_ENTITIES_OPTIONS, htmlEntities: true }).parse(
          xml,
        ) as { a: string };

      it.each([
        ['numeric character references', '&#x4e2d;', '中'],
        ['predefined entities', '&amp;', '&'],
      ])('parses more %s than the limit on both parsers', (_what, reference, character) => {
        const xml = `<?xml version="1.0"?><root><value>${reference.repeat(PAST_LIMIT)}</value></root>`;
        const flat = createHandler().parseAndHandleResponse<{ root: { value: string } }>(
          xml,
          'efetch',
          { retmode: 'xml' },
        );
        expect(flat.root.value === character.repeat(PAST_LIMIT)).toBe(true);

        const ordered = createHandler().parseAndHandleResponse<JatsNodeList>(xml, 'efetch', {
          retmode: 'xml',
          useOrderedParser: true,
        });
        const value = findOne(findOne(ordered, 'root'), 'value');
        expect(childrenOf(value ?? {}).map(textOf)).toEqual([character.repeat(PAST_LIMIT)]);
      });

      it('counts a declared entity, and parses up to the limit', () => {
        const uses = (count: number) =>
          `<!DOCTYPE a [<!ENTITY x "y">]><a>${'&x;'.repeat(count)}</a>`;
        expect(parseWithLimits(uses(PAST_LIMIT - 1)).a).toHaveLength(PAST_LIMIT - 1);
        expect(() => parseWithLimits(uses(PAST_LIMIT))).toThrow(
          'Entity expansion count limit exceeded: 100001 > 100000',
        );
      });

      it('counts a declared entity beside numeric references, which stay uncounted', () => {
        const mixed = (declared: number) =>
          `<!DOCTYPE a [<!ENTITY x "y">]><a>${'&#x4e2d;'.repeat(PAST_LIMIT)}${'&x;'.repeat(declared)}</a>`;
        expect(parseWithLimits(mixed(1)).a.endsWith('中y')).toBe(true);
        expect(() => parseWithLimits(mixed(PAST_LIMIT))).toThrow(
          'Entity expansion count limit exceeded: 100001 > 100000',
        );
      });

      it('limits the text declared entities add', () => {
        const xml = `<!DOCTYPE a [<!ENTITY x "${'y'.repeat(1003)}">]><a>${'&x;'.repeat(101)}</a>`;
        expect(() => parseWithLimits(xml)).toThrow('Expanded content length limit exceeded');
      });

      it('never expands an entity declared in terms of another', () => {
        const xml = '<!DOCTYPE a [<!ENTITY x "y"><!ENTITY z "&x;&x;">]><a>&x;|&z;</a>';
        expect(parseWithLimits(xml).a).toBe('y|&z;');
      });

      it('rejects a response that declares entities before either parser reads it', () => {
        for (const useOrderedParser of [false, true]) {
          expect(() =>
            createHandler().parseAndHandleResponse(
              '<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x "y"><!ENTITY z "&x;&x;">]><a>&z;</a>',
              'efetch',
              { retmode: 'xml', useOrderedParser },
            ),
          ).toThrow('Received invalid XML from NCBI.');
        }
      });
    });

    it('decodes mixed decimal and hexadecimal numeric entities', () => {
      const handler = createHandler();
      const xml =
        '<?xml version="1.0"?><root><value>Caf&#233; &#x2013; &#x3b2;-catenin</value></root>';
      const result = handler.parseAndHandleResponse<Record<string, unknown>>(xml, 'efetch', {
        retmode: 'xml',
      });

      expect((result.root as Record<string, unknown>).value).toBe(
        'Caf\u00e9 \u2013 \u03b2-catenin',
      );
    });

    it('keeps numeric-looking bibliographic tokens verbatim on the ordered parser path (regression #69)', () => {
      const handler = createHandler();
      // The ordered (PMC JATS) parser must not coerce page tokens: <lpage>
      // 4002.e26 is a valid JS numeric literal that String()s back to
      // 4.002e+29, and 0123 drops its leading zero \u2014 both are stringified
      // downstream, so coercion is pure corruption. The regular parser still
      // coerces (see the Count===42 test above); only the ordered path changes.
      const xml = `<?xml version="1.0"?><pmc-articleset><article><back><ref-list><ref id="bib2"><element-citation><fpage>0123</fpage><lpage>4002.e26</lpage></element-citation></ref></ref-list></back></article></pmc-articleset>`;
      const result = handler.parseAndHandleResponse<unknown[]>(xml, 'efetch', {
        retmode: 'xml',
        useOrderedParser: true,
      });
      const serialized = JSON.stringify(result);
      expect(serialized).toContain('"4002.e26"');
      expect(serialized).toContain('"0123"');
      expect(serialized).not.toMatch(/e\+\d+/);
    });

    describe('ESpell on the ordered parser path (regression #108, #241)', () => {
      /** The exact ESpell body NCBI returns for an all-numeric term. */
      const espellXml = (query: string, corrected = '', spelled = '<SpelledQuery/>') =>
        `<?xml version="1.0"?><eSpellResult><Database>pubmed</Database><Query>${query}</Query>${
          corrected ? `<CorrectedQuery>${corrected}</CorrectedQuery>` : '<CorrectedQuery/>'
        }${spelled}<ERROR/></eSpellResult>`;

      const parseOrdered = (xml: string) =>
        createHandler().parseAndHandleResponse<JatsNodeList>(xml, 'espell', {
          retmode: 'xml',
          useOrderedParser: true,
        });

      /** The text of one `<eSpellResult>` child, as eSpell reads it. */
      const field = (xml: string, tag: string) =>
        childrenOf(findOne(findOne(parseOrdered(xml), 'eSpellResult'), tag) ?? {})
          .map(textOf)
          .join('');

      const parseEspell = (xml: string) => ({
        eSpellResult: { Query: field(xml, 'Query'), CorrectedQuery: field(xml, 'CorrectedQuery') },
      });

      it('characterizes the default parser: an all-numeric ESpell term is coerced to a number', () => {
        // The bug, pinned. `parseTagValue: true` turns <Query>33306283</Query>
        // into a number before eSpell reads it, so the tool's string output
        // schema rejects the result after a successful round-trip.
        // The body goes without its `<ERROR/>`, which the flat parser reads as an error.
        const result = createHandler().parseAndHandleResponse<{
          eSpellResult: { Query?: unknown };
        }>(espellXml('33306283').replace('<ERROR/>', ''), 'espell', { retmode: 'xml' });

        expect(result.eSpellResult.Query).toBe(33306283);
      });

      it('keeps an all-numeric term a string', () => {
        expect(parseEspell(espellXml('33306283')).eSpellResult.Query).toBe('33306283');
      });

      it('round-trips a leading-zero term byte-identically', () => {
        // String() at the read site cannot recover this: 007 → 7 → "7".
        expect(parseEspell(espellXml('007')).eSpellResult.Query).toBe('007');
      });

      it('round-trips an exponential-literal term byte-identically', () => {
        // Same: 1e5 → 100000 → "100000".
        expect(parseEspell(espellXml('1e5')).eSpellResult.Query).toBe('1e5');
      });

      it('keeps a genuine correction readable and leaves alphabetic terms alone', () => {
        const result = parseEspell(espellXml('cancr', 'cancer'));
        expect(result.eSpellResult.Query).toBe('cancr');
        expect(result.eSpellResult.CorrectedQuery).toBe('cancer');
      });

      it('reads an empty <CorrectedQuery/> as an empty string, not a missing key', () => {
        const result = parseEspell(espellXml('33306283'));
        expect(result.eSpellResult.CorrectedQuery).toBe('');
      });

      it('keeps <SpelledQuery> segments in document order with their whitespace', () => {
        // A flat parse groups the segments by tag name and trims them, losing
        // which caller span each replacement stands for.
        const xml = espellXml(
          'heart  attack   treatmnt',
          'heart attack treatment',
          '<SpelledQuery><Original>heart  attack   </Original><Replaced>treatment</Replaced><Original> 2</Original></SpelledQuery>',
        );
        const segments = childrenOf(
          findOne(findOne(parseOrdered(xml), 'eSpellResult'), 'SpelledQuery') ?? {},
        ).map((node) => [tagNameOf(node), childrenOf(node).map(textOf).join('')]);

        expect(segments).toEqual([
          ['Original', 'heart  attack   '],
          ['Replaced', 'treatment'],
          ['Original', ' 2'],
        ]);
      });

      it('leaves the default parser coercing — the opt-in is scoped, not global', () => {
        const handler = createHandler();
        const result = handler.parseAndHandleResponse<Record<string, unknown>>(
          '<?xml version="1.0"?><eSearchResult><Count>42</Count></eSearchResult>',
          'esearch',
          { retmode: 'xml' },
        );
        expect((result.eSearchResult as Record<string, unknown>).Count).toBe(42);
      });

      it('reads the empty <ERROR/> ESpell sends with every answer as no error', () => {
        const xml =
          '<?xml version="1.0"?><eSpellResult><Database>pubmed</Database><Query>cancr</Query>' +
          '<CorrectedQuery>cancer</CorrectedQuery><SpelledQuery/><ERROR/></eSpellResult>';
        expect(parseEspell(xml)).toEqual({
          eSpellResult: { Query: 'cancr', CorrectedQuery: 'cancer' },
        });
      });

      it('surfaces the message of a non-empty ESpell <ERROR>', () => {
        const xml =
          '<?xml version="1.0"?><eSpellResult><Database>pubmed</Database><Query>cancr</Query>' +
          '<CorrectedQuery/><SpelledQuery/><ERROR>Backend spell service unavailable</ERROR></eSpellResult>';
        expect(() => parseOrdered(xml)).toThrow(McpError);
        expect(() => parseOrdered(xml)).toThrow(
          /^NCBI API Error: Backend spell service unavailable$/,
        );
      });
    });

    it('throws on invalid XML', () => {
      const handler = createHandler();
      expect(() =>
        handler.parseAndHandleResponse('<broken>xml', 'esearch', { retmode: 'xml' }),
      ).toThrow(/invalid XML/i);
    });

    it('invalid XML stamps reason ncbi_invalid_response', () => {
      const handler = createHandler();
      try {
        handler.parseAndHandleResponse('<broken>xml', 'esearch', { retmode: 'xml' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.SerializationError,
          data: {
            reason: 'ncbi_invalid_response',
            endpoint: 'esearch',
          },
        });
      }
    });

    it('classifies HTML returned on the XML path as service unavailable', () => {
      const handler = createHandler();

      try {
        handler.parseAndHandleResponse(
          '<!DOCTYPE html><html><body>rate limited</body></html>',
          'efetch',
          {
            retmode: 'xml',
          },
        );
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('HTML response instead of XML'),
          data: {
            reason: 'ncbi_unreachable',
            endpoint: 'efetch',
          },
        });
      }
    });

    it('NCBI ERROR-tag in XML stamps reason ncbi_unreachable', () => {
      const handler = createHandler();
      const xml =
        '<?xml version="1.0"?><eSummaryResult><ERROR>Invalid uid</ERROR></eSummaryResult>';
      try {
        handler.parseAndHandleResponse(xml, 'esummary', { retmode: 'xml' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'ncbi_unreachable',
            endpoint: 'esummary',
          },
        });
      }
    });

    it('throws on eSearchResult.ERROR instead of parsing it as a zero-hit result', () => {
      const handler = createHandler();
      // Without this path an upstream eSearch failure parses cleanly, leaving no
      // Count to read — the caller sees totalCount 0 and an empty PMID list.
      const xml = `<?xml version="1.0"?><eSearchResult><ERROR>Search Backend failed: Exception: 'retstart' cannot be larger than 9998.</ERROR></eSearchResult>`;
      try {
        handler.parseAndHandleResponse(xml, 'esearch', { retmode: 'xml' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'ncbi_unreachable',
            endpoint: 'esearch',
            ncbiErrors: [expect.stringContaining("'retstart' cannot be larger than 9998")],
          },
        });
      }
    });

    it('classifies "cannot get document summary" as NotFound (not retryable)', () => {
      const handler = createHandler();
      const xml =
        '<?xml version="1.0"?><eSummaryResult><ERROR>UID=99999999999: cannot get document summary</ERROR></eSummaryResult>';
      try {
        handler.parseAndHandleResponse(xml, 'esummary', { retmode: 'xml' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'ncbi_resource_not_found',
            endpoint: 'esummary',
            ncbiErrors: ['UID=99999999999: cannot get document summary'],
          },
        });
      }
    });

    it('classifies "Empty id list" as NotFound when ERROR_PATHS match', () => {
      const handler = createHandler();
      // ESummary returns this when called against a UID that NCBI cannot resolve;
      // we use the eSummaryResult.ERROR path which the response-handler watches.
      const xml =
        '<?xml version="1.0"?><eSummaryResult><ERROR>Empty id list - nothing todo</ERROR></eSummaryResult>';
      try {
        handler.parseAndHandleResponse(xml, 'esummary', { retmode: 'xml' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'ncbi_resource_not_found' },
        });
      }
    });

    it('throws on NCBI error in XML response', () => {
      const handler = createHandler();
      const xml =
        '<?xml version="1.0"?><eSummaryResult><ERROR>Invalid uid</ERROR></eSummaryResult>';
      expect(() => handler.parseAndHandleResponse(xml, 'esummary', { retmode: 'xml' })).toThrow(
        /NCBI API Error/,
      );
    });

    it('detects uppercase NCBI error tags before using the ordered parser', () => {
      const handler = createHandler();
      const xml =
        '<?xml version="1.0"?><eSummaryResult><ERROR>Invalid uid</ERROR></eSummaryResult>';

      expect(() =>
        handler.parseAndHandleResponse(xml, 'esummary', {
          retmode: 'xml',
          useOrderedParser: true,
        }),
      ).toThrow(/NCBI API Error.*Invalid uid/);
    });

    it('returns raw XML when returnRawXml is true', () => {
      const handler = createHandler();
      const xml = '<?xml version="1.0"?><root><data>hello</data></root>';
      const result = handler.parseAndHandleResponse<string>(xml, 'efetch', {
        retmode: 'xml',
        returnRawXml: true,
      });
      expect(result).toBe(xml);
    });

    it('wraps XML parser failures as serialization errors', () => {
      const handler = createHandler();
      // `xmlParser` is private, so patch it through an unknown cast.
      (handler as unknown as { xmlParser: { parse: (input: string) => never } }).xmlParser = {
        parse: () => {
          throw new Error('synthetic parser failure');
        },
      };

      try {
        handler.parseAndHandleResponse(
          '<?xml version="1.0"?><root><data>hello</data></root>',
          'efetch',
          {
            retmode: 'xml',
          },
        );
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(McpError);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.SerializationError,
          message: expect.stringContaining('synthetic parser failure'),
          data: {
            reason: 'ncbi_invalid_response',
            endpoint: 'efetch',
          },
        });
      }
    });
  });

  describe('parseAndHandleResponse - json mode', () => {
    it('parses valid JSON', () => {
      const handler = createHandler();
      const json = '{"result":{"count":10}}';
      const result = handler.parseAndHandleResponse<{ result: { count: number } }>(
        json,
        'esearch',
        { retmode: 'json' },
      );
      expect(result.result.count).toBe(10);
    });

    it('throws on invalid JSON', () => {
      const handler = createHandler();
      expect(() =>
        handler.parseAndHandleResponse('not json', 'esearch', { retmode: 'json' }),
      ).toThrow(/Failed to parse/);
    });

    it('invalid JSON stamps reason ncbi_invalid_response', () => {
      const handler = createHandler();
      try {
        handler.parseAndHandleResponse('not json', 'esearch', { retmode: 'json' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.SerializationError,
          data: {
            reason: 'ncbi_invalid_response',
            endpoint: 'esearch',
          },
        });
      }
    });

    it('throws on JSON response with error field', () => {
      const handler = createHandler();
      const json = '{"error":"Invalid ID"}';
      expect(() => handler.parseAndHandleResponse(json, 'esearch', { retmode: 'json' })).toThrow(
        /NCBI API Error.*Invalid ID/,
      );
    });

    it('JSON error-field stamps reason ncbi_unreachable', () => {
      const handler = createHandler();
      const json = '{"error":"Invalid ID"}';
      try {
        handler.parseAndHandleResponse(json, 'esearch', { retmode: 'json' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'ncbi_unreachable',
            endpoint: 'esearch',
          },
        });
      }
    });

    it('JSON error-field carries the error text as ncbiErrors, like an XML <ERROR>', () => {
      const handler = createHandler();
      let thrown: unknown;
      try {
        handler.parseAndHandleResponse('{"error":"Invalid ID"}', 'esearch', { retmode: 'json' });
      } catch (error: unknown) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ data: { ncbiErrors: ['Invalid ID'] } });
      expect((thrown as McpError).data).not.toHaveProperty('ncbiError');
    });

    it('JSON error-field for missing record stamps reason ncbi_resource_not_found', () => {
      const handler = createHandler();
      const json = '{"error":"UID=99999999999: cannot get document summary"}';
      try {
        handler.parseAndHandleResponse(json, 'esummary', { retmode: 'json' });
        throw new Error('Expected parseAndHandleResponse to throw');
      } catch (error: unknown) {
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'ncbi_resource_not_found',
            endpoint: 'esummary',
          },
        });
      }
    });
  });

  describe('parseAndHandleResponse - default xml', () => {
    it('defaults to xml when no options', () => {
      const handler = createHandler();
      const xml = '<?xml version="1.0"?><root><value>1</value></root>';
      const result = handler.parseAndHandleResponse<Record<string, unknown>>(xml, 'test');
      expect(result).toHaveProperty('root');
    });

    it('returns raw text for unknown retmode values', () => {
      const handler = createHandler();
      const result = handler.parseAndHandleResponse<string>('raw response', 'efetch', {
        retmode: 'unknown' as never,
      });
      expect(result).toBe('raw response');
    });
  });

  describe('inline markup flattening (issue #41)', () => {
    it('maps <sup> digits to Unicode superscript', () => {
      expect(flattenInlineMarkup('1.73 m<sup>2</sup>')).toBe('1.73 m²');
      expect(flattenInlineMarkup('cm<sup>3</sup>')).toBe('cm³');
    });

    it('maps <sup> with leading minus to superscript minus', () => {
      expect(flattenInlineMarkup('kg m<sup>-2</sup>')).toBe('kg m⁻²');
      expect(flattenInlineMarkup('kg m<sup>−2</sup>')).toBe('kg m⁻²');
    });

    it('maps <sub> and <inf> digits to Unicode subscript', () => {
      expect(flattenInlineMarkup('H<sub>2</sub>O')).toBe('H₂O');
      expect(flattenInlineMarkup('CO<inf>2</inf>')).toBe('CO₂');
    });

    it('falls back to ^X / _X for unmappable inner content', () => {
      expect(flattenInlineMarkup('x<sup>foo</sup>')).toBe('x^foo');
      expect(flattenInlineMarkup('x<sub>foo</sub>')).toBe('x_foo');
    });

    it('leaves an unmappable payload in the encoding it arrived in', () => {
      // The fallback must not emit decoded text: this pass runs before the XML
      // parser, so a decoded `&` would break the document.
      expect(flattenInlineMarkup('AT<sup>&amp;T</sup>')).toBe('AT^&amp;T');
    });

    it('flattens an already-raised mark to itself, entity-encoded or not (#114)', () => {
      // `<sup>` around ® is presentation, not content — and it reaches this pass
      // as the entity, so a per-character lookup over `&#xae;` can only miss.
      expect(flattenInlineMarkup('GeneReviews<sup>&#xae;</sup>')).toBe('GeneReviews®');
      expect(flattenInlineMarkup('GeneReviews<sup>®</sup>')).toBe('GeneReviews®');
      expect(flattenInlineMarkup('StatPearls<sup>&#x2122;</sup>')).toBe('StatPearls™');
    });

    it('strips emphasis tags but keeps content', () => {
      expect(flattenInlineMarkup('<i>in vivo</i>')).toBe('in vivo');
      expect(flattenInlineMarkup('<b>bold</b>')).toBe('bold');
      expect(flattenInlineMarkup('<u>under</u>')).toBe('under');
      expect(flattenInlineMarkup('<sc>SmallCaps</sc>')).toBe('SmallCaps');
    });

    it('survives parsing inside AbstractText (regression for PMID 38785209)', () => {
      const handler = createHandler();
      const xml = `<?xml version="1.0"?><PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>38785209</PMID><Article><Abstract><AbstractText>eGFR of 50 to 75 ml per minute per 1.73 m<sup>2</sup> of body-surface area</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;
      const result = handler.parseAndHandleResponse<Record<string, unknown>>(xml, 'efetch');
      const articleSet = result.PubmedArticleSet as Record<string, unknown>;
      const article = (articleSet.PubmedArticle as Record<string, unknown>[])[0];
      const medline = article!.MedlineCitation as Record<string, unknown>;
      const abs = (medline.Article as Record<string, unknown>).Abstract as Record<string, unknown>;
      expect(abs.AbstractText).toBe(
        'eGFR of 50 to 75 ml per minute per 1.73 m² of body-surface area',
      );
    });

    it('does not pre-flatten on the ordered parser path (PMC JATS preserves markup)', () => {
      const handler = createHandler();
      const xml = `<?xml version="1.0"?><pmc-articleset><article><body><sec><p>x<sup>2</sup></p></sec></body></article></pmc-articleset>`;
      const result = handler.parseAndHandleResponse<unknown[]>(xml, 'efetch', {
        retmode: 'xml',
        useOrderedParser: true,
      });
      // Ordered parser keeps <sup> as a node, not flattened text. Walking the
      // tree would find a `sup` key — exact shape is implementation detail of
      // the JATS parser, but the input must reach it unmodified.
      const serialized = JSON.stringify(result);
      expect(serialized).toContain('"sup"');
    });
  });

  describe('Bookshelf records (#114)', () => {
    const bookSet = (body: string) =>
      createHandler().parseAndHandleResponse<Record<string, Record<string, unknown>>>(
        `<?xml version="1.0"?><PubmedArticleSet>${body}</PubmedArticleSet>`,
        'efetch',
        { retmode: 'xml' },
      ).PubmedArticleSet as Record<string, unknown>;

    it('parses a single PubmedBookArticle as an array', () => {
      const set = bookSet(
        '<PubmedBookArticle><BookDocument><PMID>20301425</PMID><Book><BookTitle>GeneReviews</BookTitle></Book></BookDocument></PubmedBookArticle>',
      );
      expect(Array.isArray(set.PubmedBookArticle)).toBe(true);
      expect(set.PubmedBookArticle).toHaveLength(1);
    });

    it('keeps a leading-zero ISBN intact instead of coercing it to a number', () => {
      const set = bookSet(
        '<PubmedBookArticle><BookDocument><PMID>42691195</PMID><Book><Isbn>0309605393</Isbn></Book></BookDocument></PubmedBookArticle>',
      );
      const books = set.PubmedBookArticle as { BookDocument: { Book: { Isbn: unknown } } }[];
      expect(books[0]?.BookDocument.Book.Isbn).toEqual(['0309605393']);
    });

    it('still coerces every other numeric tag value', () => {
      const set = bookSet(
        '<PubmedBookArticle><BookDocument><PMID>1</PMID><Book><PubDate><Year>1993</Year></PubDate></Book></BookDocument></PubmedBookArticle>',
      );
      const books = set.PubmedBookArticle as {
        BookDocument: { Book: { PubDate: { Year: unknown } } };
      }[];
      expect(books[0]?.BookDocument.Book.PubDate.Year).toBe(1993);
    });
  });

  describe('extractNcbiErrorMessages', () => {
    it('extracts error from eSummaryResult.ERROR', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({
        eSummaryResult: { ERROR: 'bad uid' },
      });
      expect(messages).toEqual(['bad uid']);
    });

    it('extracts error text from parsed XML nodes with attributes', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({
        ERROR: { '#text': 'bad uid', '@_code': '400' },
      });
      expect(messages).toEqual(['bad uid']);
    });

    it('sanitizes raw NCBI C++ transport traces', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({
        ERROR: 'NCBI C++ Exception: CTxRawClient closed connection EOF',
      });
      expect(messages).toEqual([
        'NCBI API temporarily unavailable (connection reset) — try again in a few seconds.',
      ]);
    });

    it('sanitizes raw NCBI C++ internal traces', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({
        ERROR: 'NCBI C++ Exception: CException from backend worker',
      });
      expect(messages).toEqual([
        'NCBI API returned an internal error — try again in a few seconds.',
      ]);
    });

    it('extracts warnings when no errors present', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({
        eSearchResult: {
          WarningList: { QuotedPhraseNotFound: 'some phrase' },
        },
      });
      // The warning's own text, not just the label the handler puts in front of it.
      expect(messages).toEqual(['Warning: some phrase']);
    });

    it('returns unknown error message for empty structure', () => {
      const handler = createHandler();
      const messages = handler.extractNcbiErrorMessages({});
      expect(messages).toEqual(['Unknown NCBI API error.']);
    });
  });
});

// ─── Invisible format characters (#224) ──────────────────────────────────────

describe('invisible format characters are dropped before parsing (#224)', () => {
  /** A PMC EFetch body holding one `<article>` with `inner`, parsed and read as an article. */
  const pmcArticle = (inner: string) => {
    const nodes = createHandler().parseAndHandleResponse<JatsNodeList>(
      `<?xml version="1.0" ?>\n<pmc-articleset><article>${inner}</article></pmc-articleset>`,
      'efetch',
      { retmode: 'xml', useOrderedParser: true },
    );
    const article = findOne(childrenOf(findOne(nodes, 'pmc-articleset') ?? {}), 'article');
    if (!article) throw new Error('no <article> parsed');
    return parsePmcArticle(article);
  };

  it('reads U+FEFF in PMC12266799 as nothing, not as a space that splits a word', () => {
    const article = pmcArticle(
      '<body><sec><title>Results</title><table-wrap id="T1"><label>Table 1</label>' +
        '<table><tbody><tr><td>MELD</td></tr></tbody></table><table-wrap-foot><fn><p>' +
        'HPS, hepatopulmonary s\uFEFFyndrome; HRS, hepatorenal syndrome\uFEFF; SBP, spontaneous bacterial peritonitis\uFEFF;' +
        '</p></fn></table-wrap-foot></table-wrap></sec></body>' +
        '<back><ref-list><ref id="R10"><label>10</label><mixed-citation>EASL. J Hepatol. 2024;79:1180\uFEFF–1211.</mixed-citation></ref></ref-list></back>',
    );
    expect(article.tables?.[0]?.footnotes).toBe(
      'HPS, hepatopulmonary syndrome; HRS, hepatorenal syndrome; SBP, spontaneous bacterial peritonitis;',
    );
    expect(article.references?.[0]?.citation).toBe('EASL. J Hepatol. 2024;79:1180–1211.');
  });

  it('drops soft hyphens and zero width spaces inside words, keeping a real space beside one', () => {
    const article = pmcArticle(
      '<body><sec><title>Methods</title><p>BMI ≥30 kg/m\u200B\u200B\u200B\u200B\u200B<sup>2</sup>, ' +
        'employ\u00ADment and well\u00ADbe\u00ADing; bleeding \uFEFFincreased in VoPham, \uFEFFKristin.</p></sec></body>',
    );
    expect(article.sections[0]?.text).toBe(
      'BMI ≥30 kg/m2, employment and wellbeing; bleeding increased in VoPham, Kristin.',
    );
  });

  it('keeps U+200C, U+200D and U+2060, which carry meaning in some scripts', () => {
    const article = pmcArticle(
      '<body><sec><title>S</title><p>a\u200Cb c\u200Dd e\u2060f</p></sec></body>',
    );
    expect(article.sections[0]?.text).toBe('a\u200Cb c\u200Dd e\u2060f');
  });

  it('drops them on the PubMed record path as well', () => {
    const parsed = createHandler().parseAndHandleResponse<{
      PubmedArticleSet: {
        PubmedArticle: {
          MedlineCitation: {
            Article: { ArticleTitle: unknown; Abstract: { AbstractText: unknown } };
          };
        }[];
      };
    }>(
      '<?xml version="1.0"?><PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>1</PMID><Article>' +
        '<ArticleTitle>Employ\u00ADment and s\uFEFFyndrome</ArticleTitle><Abstract><AbstractText>' +
        'Rates rose in kg/m\u200B<sup>2</sup> terms.</AbstractText></Abstract></Article></MedlineCitation>' +
        '</PubmedArticle></PubmedArticleSet>',
      'efetch',
      { retmode: 'xml' },
    );
    const record = parsed.PubmedArticleSet.PubmedArticle[0]?.MedlineCitation.Article;
    expect(record?.ArticleTitle).toBe('Employment and syndrome');
    expect(record?.Abstract.AbstractText).toBe('Rates rose in kg/m² terms.');
  });

  it('parses text without them exactly as before', () => {
    const xml =
      '<?xml version="1.0"?><pmc-articleset><article><body><p>A <italic>b</italic> c.</p></body></article></pmc-articleset>';
    const parse = () =>
      JSON.stringify(
        createHandler().parseAndHandleResponse<unknown>(xml, 'efetch', {
          retmode: 'xml',
          useOrderedParser: true,
        }),
      );
    expect(parse()).toBe(
      '[{"?xml":[{"#text":""}],":@":{"@_version":"1.0"}},{"pmc-articleset":[{"article":[{"body":[{"p":[{"#text":"A "},{"italic":[{"#text":"b"}]},{"#text":" c."}]}]}]}]}]',
    );
  });
});

// ─── Single-element list normalization (#138) ────────────────────────────────

describe('NCBI_ARRAY_JPATHS single-element normalization (#138)', () => {
  const parse = (xml: string): unknown =>
    createHandler().parseAndHandleResponse<unknown>(xml, 'efetch', { retmode: 'xml' });

  /**
   * Read a parsed response by the same dotted jpath fast-xml-parser reports,
   * stepping into the first entry of any list on the way, so an assertion names
   * the path under test rather than a cast chain.
   */
  const at = (root: unknown, jpath: string): unknown => {
    let current: unknown = root;
    for (const key of jpath.split('.')) {
      const target = Array.isArray(current) ? current[0] : current;
      current = (target as Record<string, unknown> | undefined)?.[key];
    }
    return current;
  };

  /** True when the value at `jpath` parsed as an array rather than a scalar. */
  const isList = (root: unknown, jpath: string): boolean => Array.isArray(at(root, jpath));

  it('normalizes every EFetch list a one-entry article collapses', () => {
    const xml =
      '<?xml version="1.0"?><PubmedArticleSet><PubmedArticle><MedlineCitation>' +
      '<PMID>1</PMID><Article><AuthorList><Author><LastName>Solo</LastName>' +
      '<AffiliationInfo><Affiliation>Only lab</Affiliation></AffiliationInfo></Author></AuthorList>' +
      '<GrantList><Grant><GrantID>G1</GrantID></Grant></GrantList>' +
      '<PublicationTypeList><PublicationType>Journal Article</PublicationType></PublicationTypeList>' +
      '</Article><MeshHeadingList><MeshHeading><DescriptorName>Humans</DescriptorName>' +
      '<QualifierName>genetics</QualifierName></MeshHeading></MeshHeadingList>' +
      '<KeywordList><Keyword>solo</Keyword></KeywordList></MedlineCitation>' +
      '<PubmedData><History><PubMedPubDate PubStatus="pubmed"><Year>2026</Year></PubMedPubDate>' +
      '</History></PubmedData></PubmedArticle></PubmedArticleSet>';

    const parsed = parse(xml);
    const citation = 'PubmedArticleSet.PubmedArticle.MedlineCitation';
    const article = `${citation}.Article`;

    for (const jpath of [
      'PubmedArticleSet.PubmedArticle',
      `${article}.AuthorList.Author`,
      `${article}.AuthorList.Author.AffiliationInfo`,
      `${article}.GrantList.Grant`,
      `${article}.PublicationTypeList.PublicationType`,
      `${citation}.MeshHeadingList.MeshHeading`,
      `${citation}.MeshHeadingList.MeshHeading.QualifierName`,
      `${citation}.KeywordList.Keyword`,
      'PubmedArticleSet.PubmedArticle.PubmedData.History.PubMedPubDate',
    ]) {
      expect(isList(parsed, jpath), jpath).toBe(true);
    }
  });

  it('normalizes the Bookshelf lists a one-entry book article collapses', () => {
    const xml =
      '<?xml version="1.0"?><PubmedArticleSet><PubmedBookArticle><BookDocument><PMID>2</PMID>' +
      '<AuthorList><Author><LastName>Solo</LastName>' +
      '<AffiliationInfo><Affiliation>Only lab</Affiliation></AffiliationInfo></Author></AuthorList>' +
      '<Book><AuthorList><Author><LastName>Ed</LastName></Author></AuthorList>' +
      '<Isbn>0309605393</Isbn><ELocationID EIdType="doi">10.1/x</ELocationID></Book>' +
      '<PublicationType>Review</PublicationType><KeywordList><Keyword>solo</Keyword></KeywordList>' +
      '</BookDocument><PubmedBookData><History><PubMedPubDate PubStatus="pubmed">' +
      '<Year>2026</Year></PubMedPubDate></History></PubmedBookData>' +
      '</PubmedBookArticle></PubmedArticleSet>';

    const parsed = parse(xml);
    const book = 'PubmedArticleSet.PubmedBookArticle';
    const doc = `${book}.BookDocument`;

    for (const jpath of [
      book,
      `${doc}.AuthorList`,
      `${doc}.AuthorList.Author`,
      `${doc}.AuthorList.Author.AffiliationInfo`,
      `${doc}.PublicationType`,
      `${doc}.KeywordList.Keyword`,
      `${doc}.Book.AuthorList`,
      `${doc}.Book.AuthorList.Author`,
      `${doc}.Book.Isbn`,
      `${doc}.Book.ELocationID`,
      `${book}.PubmedBookData.History.PubMedPubDate`,
    ]) {
      expect(isList(parsed, jpath), jpath).toBe(true);
    }
  });

  it('normalizes a one-hit ESearch id list', () => {
    const xml =
      '<?xml version="1.0"?><eSearchResult><Count>1</Count><IdList><Id>39000000</Id></IdList>' +
      '</eSearchResult>';
    // NcbiService.eSearch maps over `IdList.Id` with no ensureArray, so this is
    // the one entry the set is load-bearing for.
    expect(isList(parse(xml), 'eSearchResult.IdList.Id')).toBe(true);
  });

  it('normalizes a one-entry ELink link set without turning Link/Id into a list', () => {
    const xml =
      '<?xml version="1.0"?><eLinkResult><LinkSet><DbFrom>pubmed</DbFrom><LinkSetDb>' +
      '<LinkName>pubmed_pubmed</LinkName><Link><Id>39000001</Id></Link></LinkSetDb>' +
      '</LinkSet></eLinkResult>';

    const parsed = parse(xml);
    expect(isList(parsed, 'eLinkResult.LinkSet.LinkSetDb')).toBe(true);
    expect(isList(parsed, 'eLinkResult.LinkSet.LinkSetDb.Link')).toBe(true);
    // `<LinkSet>` is read as a single object and `<Link>` carries exactly one
    // `<Id>`, which find-related reads without ensureArray — listing either
    // would strand every related PMID. Assert the value first: a path that
    // resolves to nothing is not an array either, so `isList` alone would pass
    // on a misspelling.
    expect(at(parsed, 'eLinkResult.LinkSet')).toBeDefined();
    expect(isList(parsed, 'eLinkResult.LinkSet')).toBe(false);
    expect(at(parsed, 'eLinkResult.LinkSet.LinkSetDb.Link.Id')).toBe(39000001);
    expect(isList(parsed, 'eLinkResult.LinkSet.LinkSetDb.Link.Id')).toBe(false);
  });

  it('normalizes ESummary DocSum items at every nesting level', () => {
    const xml =
      '<?xml version="1.0"?><eSummaryResult><DocSum><Id>68003924</Id>' +
      '<Item Name="DS_IdxLinks" Type="List"><Item Name="IdxLink" Type="Structure">' +
      '<Item Name="TreeNum" Type="String">C18.452.394</Item></Item></Item>' +
      '</DocSum></eSummaryResult>';

    // A version-1 DocSum nests `<Item>` to any depth (a `List` of `Structure`s
    // of fields), so every level must normalize, not just the first.
    const parsed = parse(xml);
    for (const jpath of [
      'eSummaryResult.DocSum',
      'eSummaryResult.DocSum.Item',
      'eSummaryResult.DocSum.Item.Item',
      'eSummaryResult.DocSum.Item.Item.Item',
    ]) {
      expect(isList(parsed, jpath), jpath).toBe(true);
    }
  });

  it('normalizes a one-entry EInfo field list and link list', () => {
    const xml =
      '<?xml version="1.0"?><eInfoResult><DbInfo><DbName>pubmed</DbName>' +
      '<FieldList><Field><Name>TIAB</Name></Field></FieldList>' +
      '<LinkList><Link><Name>pubmed_pmc</Name></Link></LinkList></DbInfo></eInfoResult>';

    const parsed = parse(xml);
    expect(isList(parsed, 'eInfoResult.DbInfo.FieldList.Field')).toBe(true);
    expect(isList(parsed, 'eInfoResult.DbInfo.LinkList.Link')).toBe(true);
  });

  it('normalizes a one-entry MeSH descriptor record', () => {
    const xml =
      '<?xml version="1.0"?><DescriptorRecordSet><DescriptorRecord><DescriptorUI>D003924</DescriptorUI>' +
      '<TreeNumberList><TreeNumber>C18.452.394</TreeNumber></TreeNumberList>' +
      '<ConceptList><Concept><ConceptUI>M0005768</ConceptUI>' +
      '<TermList><Term><String>Diabetes Mellitus</String></Term></TermList>' +
      '</Concept></ConceptList></DescriptorRecord></DescriptorRecordSet>';

    const parsed = parse(xml);
    const record = 'DescriptorRecordSet.DescriptorRecord';

    for (const jpath of [
      record,
      `${record}.TreeNumberList.TreeNumber`,
      `${record}.ConceptList.Concept`,
      `${record}.ConceptList.Concept.TermList.Term`,
    ]) {
      expect(isList(parsed, jpath), jpath).toBe(true);
    }
  });

  it('normalizes a one-substance ChemicalList and a lone Language on both record kinds (#295)', () => {
    // PMID 30831668 lists one substance; PMID 34463784 one language.
    const xml =
      '<?xml version="1.0"?><PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>34463784</PMID>' +
      '<Article><ArticleTitle>[Heart failure].</ArticleTitle><Language>ger</Language>' +
      '<VernacularTitle>Neues zur Diagnostik und Therapie der Herzinsuffizienz.</VernacularTitle></Article>' +
      '<ChemicalList><Chemical><RegistryNumber>0</RegistryNumber>' +
      '<NameOfSubstance UI="D002317">Cardiovascular Agents</NameOfSubstance></Chemical></ChemicalList>' +
      '</MedlineCitation></PubmedArticle><PubmedBookArticle><BookDocument><PMID>20301295</PMID>' +
      '<Book><BookTitle>GeneReviews</BookTitle></Book><Language>eng</Language></BookDocument>' +
      '</PubmedBookArticle></PubmedArticleSet>';

    const parsed = parse(xml);
    const citation = 'PubmedArticleSet.PubmedArticle.MedlineCitation';
    for (const jpath of [
      `${citation}.ChemicalList.Chemical`,
      `${citation}.Article.Language`,
      'PubmedArticleSet.PubmedBookArticle.BookDocument.Language',
    ]) {
      expect(isList(parsed, jpath), jpath).toBe(true);
    }
    expect(at(parsed, `${citation}.Article.Language`)).toEqual(['ger']);
    // A title is one element, never a list.
    expect(at(parsed, `${citation}.Article.VernacularTitle`)).toBe(
      'Neues zur Diagnostik und Therapie der Herzinsuffizienz.',
    );
  });
});

// ─── ChemicalList RegistryNumber kept as written (#295) ──────────────────────

describe('RegistryNumber is exempt from numeric coercion (#295)', () => {
  const chemical = (registryNumber: string, ui: string, name: string) =>
    `<Chemical><RegistryNumber>${registryNumber}</RegistryNumber><NameOfSubstance UI="${ui}">${name}</NameOfSubstance></Chemical>`;

  const parseChemicals = (chemicals: string) => {
    const set = createHandler().parseAndHandleResponse<{
      PubmedArticleSet: {
        PubmedArticle: {
          MedlineCitation: {
            ChemicalList: { Chemical: { RegistryNumber: unknown }[] | { RegistryNumber: unknown } };
            PMID: unknown;
          };
        }[];
      };
    }>(
      `<?xml version="1.0"?><PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>39701097</PMID><ChemicalList>${chemicals}</ChemicalList></MedlineCitation></PubmedArticle></PubmedArticleSet>`,
      'efetch',
      { retmode: 'xml' },
    ).PubmedArticleSet;
    const citation = set.PubmedArticle[0]?.MedlineCitation;
    const entries = [citation?.ChemicalList.Chemical ?? []].flat();
    return { citation, registryNumbers: entries.map((c) => c.RegistryNumber) };
  };

  it("keeps NCBI's placeholder 0 and an all-digit UNII as the text NCBI wrote", () => {
    // PMID 39701097: Irinotecan's UNII is all digits; PMID 31535829's D entries carry 0.
    const { registryNumbers } = parseChemicals(
      chemical('7673326042', 'D000077146', 'Irinotecan') +
        chemical('0', 'D000970', 'Antineoplastic Agents') +
        chemical('1ULL0QJ8UC', 'C529054', 'dapagliflozin') +
        chemical('EC 2.7.10.1', 'D066246', 'ErbB Receptors') +
        chemical('50-00-0', 'D005557', 'Formaldehyde') +
        chemical('007', 'C000000', 'leading zeros'),
    );
    expect(registryNumbers).toStrictEqual([
      '7673326042',
      '0',
      '1ULL0QJ8UC',
      'EC 2.7.10.1',
      '50-00-0',
      '007',
    ]);
  });

  it('still coerces the PMID beside it', () => {
    expect(parseChemicals(chemical('0', 'D000970', 'Antineoplastic Agents')).citation?.PMID).toBe(
      39701097,
    );
  });
});

// ─── ESummary notice RefSource and Note kept as written (#338) ───────────────

describe('an ESummary notice’s RefSource and Note are exempt from numeric coercion (#338)', () => {
  interface Reference {
    Note: unknown;
    PMID: unknown;
    RefSource: unknown;
  }

  const parseReferences = (references: string, tail = '') => {
    const summary = createHandler().parseAndHandleResponse<{
      eSummaryResult: {
        DocumentSummarySet: {
          DocumentSummary: { Note?: unknown; References: { Reference: Reference | Reference[] } };
        };
      };
    }>(
      `<?xml version="1.0"?><eSummaryResult><DocumentSummarySet status="OK"><DocumentSummary uid = "1"><References>${references}</References>${tail}</DocumentSummary></DocumentSummarySet></eSummaryResult>`,
      'esummary',
      { retmode: 'xml' },
    ).eSummaryResult.DocumentSummarySet.DocumentSummary;
    return { summary, references: [summary.References.Reference].flat() };
  };

  const reference = (refSource: string, note: string) =>
    `<Reference><RefSource>${refSource}</RefSource><RefType>Erratum in</RefType><PMID>0</PMID><Note>${note}</Note></Reference>`;

  it('keeps numeric-looking text as NCBI wrote it', () => {
    const { references } = parseReferences(
      reference('007', '1.50') + reference('0x1A', '300460') + reference('1e3', '-0'),
    );

    expect(references.map((r) => [r.RefSource, r.Note])).toStrictEqual([
      ['007', '1.50'],
      ['0x1A', '300460'],
      ['1e3', '-0'],
    ]);
  });

  it('still coerces the PMID beside them and a same-named element elsewhere', () => {
    const { summary, references } = parseReferences(reference('7', '7'), '<Note>007</Note>');

    expect(references[0]?.PMID).toBe(0);
    expect(summary.Note).toBe(7);
  });
});

// ─── An element dropped before parsing (#384) ────────────────────────────────

describe('dropElement (#384)', () => {
  it.each([
    ['the element, wherever it stands', '<a><X>1</X><b/><X>2</X></a>', '<a><b/></a>'],
    ['an empty one', '<a><X></X>t</a>', '<a>t</a>'],
    ['one spanning lines', '<a>\n<X>\n<c>1</c>\r\n</X>\n</a>', '<a>\n\n</a>'],
    ['the whole text', '<X>1</X>', ''],
    ['nothing from a text without it', '<a><b>1</b></a>', '<a><b>1</b></a>'],
    ['nothing from an empty text', '', ''],
    ['no self-closing one', '<a><X/><X />t</a>', '<a><X/><X />t</a>'],
    ['no element with attributes', '<a><X n="1">1</X></a>', '<a><X n="1">1</X></a>'],
    ['no element whose name only starts with it', '<a><Xs>1</Xs></a>', '<a><Xs>1</Xs></a>'],
    ['no opener cut off from its closer', '<a><X>1</X><X>2', '<a><X>2'],
    ['no opener cut off inside its closer', '<a><X>2</X', '<a><X>2</X'],
  ])('removes %s', (_label, xml, expected) => {
    expect(dropElement(xml, 'X')).toBe(expected);
  });

  it('leaves a self-closing or attributed element to be parsed, and the text around it whole', () => {
    const parse = (samples: string) =>
      createHandler().parseAndHandleResponse<{ r: Record<string, unknown> }>(
        `<r>${samples}<n>1</n></r>`,
        'esummary',
        { retmode: 'xml', omitElement: 'Samples' },
      ).r;
    expect(parse('<Samples><n>7</n></Samples>')).toEqual({ n: 1 });
    expect(parse('')).toEqual({ n: 1 });
    expect(parse('<Samples/>')).toEqual({ Samples: '', n: 1 });
    expect(parse('<Samples k="v"><s>7</s></Samples>')).toEqual({
      Samples: { '@_k': 'v', s: 7 },
      n: 1,
    });
  });

  it('keeps a body cut off inside the element invalid', () => {
    for (const cut of ['<r><n>1</n><Samples>', '<r><Samples>1</Samples><Samples><s>2</s>']) {
      expect(() =>
        createHandler().parseAndHandleResponse(cut, 'esummary', {
          retmode: 'xml',
          omitElement: 'Samples',
        }),
      ).toThrow('Received invalid XML from NCBI.');
    }
  });

  it('removes nothing unless asked to', () => {
    expect(
      createHandler().parseAndHandleResponse('<r><Samples>1</Samples></r>', 'esummary', {
        retmode: 'xml',
      }),
    ).toEqual({ r: { Samples: 1 } });
  });

  it.each<[string, (n: number) => string]>([
    ['openers with no closer', (n) => '<X>'.repeat(n / 3)],
    ['openers with one closer', (n) => `${'<X>'.repeat(n / 3)}</X>`],
    ['closers with no opener', (n) => '</X>'.repeat(n / 4)],
    ['empty elements', (n) => '<X></X>'.repeat(n / 7)],
    ['openers cut before their end', (n) => '<X'.repeat(n / 2)],
    ['closers cut before their end', (n) => `<X>${'</X'.repeat(n / 3)}`],
    ['a long digit run in one element', (n) => `<X>${'1'.repeat(n)}</X>`],
    ['one long line ending in a break', (n) => `<X>${'§1 x'.repeat(n / 4)}\n</X>`],
    ['line breaks throughout', (n) => `<X>${'  \r\n'.repeat(n / 4)}`],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      // Each size is checked before the next runs, with the 5k baseline timed again
      // beside it so a core switch between readings cannot skew the ratio.
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const xml = build(n);
        baselines.push(cpuMsPerCall(5_000, () => dropElement(base, 'X')));
        largest = cpuMsPerCall(n, () => dropElement(xml, 'X'));
        expect(largest).toBeLessThan(200);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});

describe('a GEO record’s title is exempt from numeric coercion (#384)', () => {
  const title = (tag: string) =>
    createHandler().parseAndHandleResponse<{
      eSummaryResult: { DocumentSummarySet: { DocumentSummary: Record<string, unknown> } };
    }>(
      `<eSummaryResult><DocumentSummarySet status="OK"><DocumentSummary uid="1"><${tag}>007</${tag}></DocumentSummary></DocumentSummarySet></eSummaryResult>`,
      'esummary',
      { retmode: 'xml' },
    ).eSummaryResult.DocumentSummarySet.DocumentSummary[tag];

  it('keeps `title` as text and leaves a PubMed summary’s `Title` coerced as before', () => {
    expect(title('title')).toBe('007');
    expect(title('Title')).toBe(7);
  });
});

// ─── ESearch user-echo text fields kept verbatim (#349) ──────────────────────

describe('ESearch user-echo text fields are exempt from numeric/boolean coercion (#349)', () => {
  interface ParsedESearch {
    eSearchResult: {
      Count: unknown;
      ErrorList?: { FieldNotFound?: unknown; PhraseNotFound?: unknown };
      IdList?: { Id?: unknown[] };
      QueryTranslation?: unknown;
      RetMax?: unknown;
      RetStart?: unknown;
      WarningList?: {
        FieldNotFound?: unknown;
        PhraseNotFound?: unknown;
        QuotedPhraseNotFound?: unknown;
      };
    };
  }

  const parseESearch = (innerXml: string) =>
    createHandler().parseAndHandleResponse<ParsedESearch>(
      `<?xml version="1.0" encoding="UTF-8" ?><eSearchResult><Count>0</Count><RetMax>0</RetMax><RetStart>0</RetStart><IdList><Id>12345</Id></IdList>${innerXml}</eSearchResult>`,
      'esearch',
      { retmode: 'xml' },
    ).eSearchResult;

  it.each(['9876543210', '009876543210', '1e5', '0x1A', 'true', 'false'])(
    'keeps %s verbatim as a string across all six ESearch user-echo paths',
    (raw) => {
      const res = parseESearch(
        `<QueryTranslation>${raw}</QueryTranslation>` +
          `<ErrorList><PhraseNotFound>${raw}</PhraseNotFound><FieldNotFound>${raw}</FieldNotFound></ErrorList>` +
          `<WarningList><PhraseNotFound>${raw}</PhraseNotFound><FieldNotFound>${raw}</FieldNotFound><QuotedPhraseNotFound>${raw}</QuotedPhraseNotFound></WarningList>`,
      );

      expect(res.QueryTranslation).toBe(raw);
      expect(res.ErrorList?.PhraseNotFound).toBe(raw);
      expect(res.ErrorList?.FieldNotFound).toBe(raw);
      expect(res.WarningList?.PhraseNotFound).toBe(raw);
      expect(res.WarningList?.FieldNotFound).toBe(raw);
      expect(res.WarningList?.QuotedPhraseNotFound).toBe(raw);
      expect(res.Count).toBe(0);
      expect(res.RetMax).toBe(0);
      expect(res.RetStart).toBe(0);
      expect(res.IdList?.Id).toEqual([12345]);
    },
  );

  it('still decodes XML entities on all six ESearch user-echo paths', () => {
    const res = parseESearch(
      '<QueryTranslation>a &amp; b &lt;c&gt;</QueryTranslation>' +
        '<ErrorList><PhraseNotFound>x &amp; y</PhraseNotFound><FieldNotFound>f&lt;1&gt;</FieldNotFound></ErrorList>' +
        '<WarningList><PhraseNotFound>p&gt;0</PhraseNotFound><FieldNotFound>w&amp;z</FieldNotFound><QuotedPhraseNotFound>"&lt;q&gt;"</QuotedPhraseNotFound></WarningList>',
    );

    expect(res.QueryTranslation).toBe('a & b <c>');
    expect(res.ErrorList?.PhraseNotFound).toBe('x & y');
    expect(res.ErrorList?.FieldNotFound).toBe('f<1>');
    expect(res.WarningList?.PhraseNotFound).toBe('p>0');
    expect(res.WarningList?.FieldNotFound).toBe('w&z');
    expect(res.WarningList?.QuotedPhraseNotFound).toBe('"<q>"');
  });
});
