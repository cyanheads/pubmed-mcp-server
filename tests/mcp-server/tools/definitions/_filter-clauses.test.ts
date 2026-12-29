/**
 * @fileoverview Unit tests for the clause each `pubmed_search_articles` filter
 * value becomes (#363): how `author` and `language` operators are applied inside
 * one group, what is sent as written, how a `Not` that opens an author's name was
 * read (#376), and the linear-time cases. The counts named beside a form are
 * ESearch's, 2026-12-22.
 * @module tests/mcp-server/tools/definitions/_filter-clauses.test
 */

import { describe, expect, it } from 'vitest';
import {
  authorReadAsExclusion,
  type BooleanField,
  booleanFilterClause,
  isUnsearchablePhrase,
  quotedFilterClause,
  withoutQuotes,
} from '@/mcp-server/tools/definitions/_filter-clauses.js';
import { cpuMsPerCall } from '../../../_helpers.js';

/** The clause `value` becomes, or `negated`. */
const clauseOf = (value: string, field: BooleanField) => {
  const filter = booleanFilterClause(value, field);
  return filter.kind === 'clause' ? filter.clause : filter.kind;
};

/** The author whose opening `Not` PubMed split off, given what ESearch reported of the search. */
const misread = (names: string[], queryTranslation: string, PhraseNotFound?: string[]) =>
  authorReadAsExclusion(names, {
    queryTranslation,
    ...(PhraseNotFound && { errorList: { PhraseNotFound } }),
  });

describe('booleanFilterClause — author (issue #363)', () => {
  it.each([
    // Sent as before: one name, whatever PubMed does with its words.
    ['Smith J', 'Smith J[Author]'],
    ['  Smith J  ', '  Smith J  [Author]'],
    ['Liu, David R', 'Liu, David R[Author]'],
    ['"Smith, John"', '"Smith, John"[Author]'],
    ['"Bar OR D"', '"Bar OR D"[Author]'],
    ['Or CM', 'Or CM[Author]'],
    ['Or', 'Or[Author]'],
    ['BAR OR', 'BAR OR[Author]'],
    ['Not R', 'Not R[Author]'],
    ['Not R. A.', 'Not R. A.[Author]'],
    ['Not Christelle', 'Not Christelle[Author]'],
    ['Not Liu DR', 'Not Liu DR[Author]'],
    ['NOT', 'NOT[Author]'],
    ['smith<j', 'smith<j[Author]'],
    ['(Smith J)', 'Smith J[Author]'],
    // Always an operator to PubMed.
    ['Liu DR OR Kim JS', '(Liu DR[Author] OR Kim JS[Author])'],
    ['Liu DR or Kim JS', '(Liu DR[Author] OR Kim JS[Author])'],
    ['Liu DR|Kim JS', '(Liu DR[Author] OR Kim JS[Author])'],
    ['Liu DR\u00a0OR\u00a0Kim JS', '(Liu DR[Author] OR Kim JS[Author])'],
    ['Liu DR AND Newby GA', '(Liu DR[Author] AND Newby GA[Author])'],
    ['Liu DR NOT Newby GA', '(Liu DR[Author] NOT Newby GA[Author])'],
    // PubMed drops the NOT of `AND NOT`: 41 with it, against 69 excluded.
    ['Liu DR AND NOT Newby GA', '(Liu DR[Author] NOT Newby GA[Author])'],
    ['BAR OR D', '(BAR[Author] OR D[Author])'],
    // Looked up as one name first, so kept whole and contained.
    ['Bar Or D', '(Bar Or D[Author])'],
    ['Bar-Or D', '(Bar-Or D[Author])'],
    ['Liu DR/OR/Kim JS', '(Liu DR/OR/Kim JS[Author])'],
    ['Liu DR & Newby GA', '(Liu DR & Newby GA[Author])'],
    [
      'Centers for Disease Control and Prevention',
      '(Centers for Disease Control and Prevention[Author])',
    ],
    ['Bar Or D OR Lee K', '((Bar Or D[Author]) OR Lee K[Author])'],
    ['Lee K OR Or CM', '(Lee K[Author] OR (Or CM[Author]))'],
    ['Liu DR OR Not Christelle', '(Liu DR[Author] OR (Not Christelle[Author]))'],
    ['"Bar OR D" OR Lee K', '("Bar OR D"[Author] OR Lee K[Author])'],
    // More than one operator, and nesting past the first level.
    ['A OR B AND C NOT D', '(A[Author] OR B[Author] AND C[Author] NOT D[Author])'],
    [
      '((A OR B) AND (C OR (D NOT E))) NOT F',
      '(((A[Author] OR B[Author]) AND (C[Author] OR (D[Author] NOT E[Author]))) NOT F[Author])',
    ],
    ['Smith (Jones OR Lee)', '(Smith[Author] AND (Jones[Author] OR Lee[Author]))'],
    ['((A OR B))', '(A[Author] OR B[Author])'],
    ['Liu (David) R OR Kim JS', '(Liu David R[Author] OR Kim JS[Author])'],
    // Nothing in a value closes the filter's group or joins the next filter.
    ['Liu DR) OR (Kim JS', '(Liu DR[Author] OR Kim JS[Author])'],
    ['Smith J)', 'Smith J[Author]'],
    ['((Smith J)', 'Smith J[Author]'],
    ['"Smith J', 'Smith J[Author]'],
    ['A OR () OR B', '(A[Author] OR B[Author])'],
    ['Smith J|', 'Smith J[Author]'],
    ['|"', '(|[Author])'],
    // A name that ends in its own field tag gets no second one.
    ['Smith J[Author]', 'Smith J[Author]'],
    ['(Smith J[Author])', 'Smith J[Author]'],
    ['Smith J[au] OR Jones K', '(Smith J[au] OR Jones K[Author])'],
    ['(A OR B)[1au] NOT C', '((A[1au] OR B[1au]) NOT C[Author])'],
    ['(A OR B)[Author]', '(A[Author] OR B[Author])'],
    ['Smith [18F]', 'Smith [18F][Author]'],
    ['[Author]', '[Author][Author]'],
  ])('sends %j as %j', (value, clause) => {
    expect(clauseOf(value, 'Author')).toBe(clause);
  });

  it.each([
    'NOT Liu DR',
    'not Liu DR',
    'NOT CM',
    '(NOT Liu DR)',
    'Liu DR OR NOT Kim JS',
    'Liu DR NOT NOT Kim JS',
    'Liu DR AND (NOT Kim JS)',
  ])('refuses %j, whose NOT has no name right before it', (value) => {
    expect(clauseOf(value, 'Author')).toBe('negated');
  });
});

describe('authorReadAsExclusion (issue #363)', () => {
  // The `QueryTranslation` ESearch gave each clause, 2026-12-22.
  it.each([
    [
      'a name its author index holds',
      ['Not Christelle'],
      'not, christelle[Author] OR not christelle[Author]',
      undefined,
    ],
    ['initials', ['Not R'], 'not r[Author]', undefined],
    [
      'a surname it holds no Not for',
      ['Not Smith'],
      '"Not"[All Fields] AND Smith[Author]',
      'Not Smith',
    ],
    [
      'a surname and initials it reads two ways',
      ['Liu DR', 'Not Kim JS'],
      'liu, dr[Author] OR liu dr[Author] OR ("Not"[All Fields] AND (kim, js[Author] OR kim js[Author]))',
      'Not Kim JS',
    ],
    ['a comma after Not', ['Not, Rolf'], '"Not"[All Fields] AND rolf[Author]', 'Not, Rolf'],
    [
      'a hyphenated name',
      ['Not Marie-Claire'],
      '"Not"[All Fields] AND Marie-Claire[Author]',
      'Not Marie-Claire',
    ],
    [
      'the word Not in the query, beside an author PubMed holds',
      ['Not R'],
      '"Not"[All Fields] AND "smoking"[MeSH Terms] AND not r[Author]',
      undefined,
    ],
    [
      'no name that opens with Not',
      ['Smith J'],
      '"Not"[All Fields] AND smith j[Author]',
      undefined,
    ],
  ])('for %s', (_, names, translation, expected) => {
    expect(misread(names, translation)).toBe(expected);
  });

  // PubMed writes the rest of the name in its own spelling and word order, and can
  // expand, quote, or drop a word of it. Translations captured 2026-12-26. (#376)
  it.each([
    ['an accent', 'Not Müller', '"Not"[All Fields] AND Muller[Author]'],
    ['an accent typed apart', 'Not Mu\u0308ller', '"Not"[All Fields] AND Muller[Author]'],
    ['a letter with no accent', 'Not Straßer', '"Not"[All Fields] AND Strasser[Author]'],
    ['a schwa', 'Not Əliyev', '"Not"[All Fields] AND Aliyev[Author]'],
    ['a curly apostrophe', 'Not O’Brien', '"Not"[All Fields] AND O\'Brien[Author]'],
    [
      'two surnames',
      'Not Garcia Lopez',
      '"Not"[All Fields] AND ((lopez, garcia[Author] OR garcia, lopez[Author]) OR garcia lopez[Author])',
    ],
    [
      'two accented surnames',
      'Not García López',
      '"Not"[All Fields] AND ((lopez, garcia[Author] OR garcia, lopez[Author]) OR garcia lopez[Author])',
    ],
    [
      'particles',
      'Not de la Cruz',
      '"Not"[All Fields] AND (la cruz, de[Author] OR de la cruz[Author])',
    ],
    [
      'a surname with a stop in it',
      'Not St. John',
      '"Not"[All Fields] AND ((st, john[Author] OR john, st[Author]) OR st john[Author])',
    ],
    ['a wildcard', 'Not Muller*', '"Not"[All Fields] AND "muller*"[Author]'],
    ['quotes', 'Not "Muller"', '"Not"[All Fields] AND "Muller"[Author]'],
    ['surname and forename', 'Not Muller, Karl', '"Not"[All Fields] AND muller, karl[Author]'],
    ['a stop after Not', 'Not. Muller', '"not"[All Fields] AND Muller[Author]'],
    ['a slash after Not', 'Not/Muller', '"Not"[All Fields] AND Muller[Author]'],
    ['a capital NOT and a stop', 'NOT. Muller', '"not"[All Fields] AND Muller[Author]'],
    [
      'a word PubMed expands',
      'Not Rose de la Cruz',
      '("Not"[All Fields] AND ("rosa"[MeSH Terms] OR "rosa"[All Fields] OR "rose"[All Fields])) AND (la cruz, de[Author] OR de la cruz[Author])',
    ],
    ['a word in another script', 'Not 王 J', '"Not"[All Fields] AND J[Author]'],
    ['a first-author field tag', 'Not Müller', '"Not"[All Fields] AND Muller[Author - First]'],
  ])('finds the split of a name with %s', (_, name, translation) => {
    expect(misread([name], translation)).toBe(name);
  });

  it('finds the split when PubMed matched one word of the name nowhere', () => {
    expect(
      misread(['Not Muller-Schmidt J'], '"Not"[All Fields] AND J[Author]', ['Muller-Schmidt']),
    ).toBe('Not Muller-Schmidt J');
    expect(
      misread(
        ['Not Qqqqx Garcia', 'Smith J'],
        '("Not"[All Fields] AND Garcia[Author]) OR smith j[Author]',
        ['Qqqqx'],
      ),
    ).toBe('Not Qqqqx Garcia');
  });

  it('names the one that was split, not one PubMed holds', () => {
    expect(
      misread(
        ['Not Christelle', 'Not Müller'],
        'not, christelle[Author] OR not christelle[Author] OR ("Not"[All Fields] AND Muller[Author])',
      ),
    ).toBe('Not Müller');
    expect(
      misread(
        ['Liu DR', 'Not Müller'],
        '(liu, dr[Author] OR liu dr[Author]) NOT ("Not"[All Fields] AND Muller[Author])',
      ),
    ).toBe('Not Müller');
  });

  // Each beside a query that searches the word "not".
  it.each([
    ['Not Christelle', '"not"[All Fields] AND (not, christelle[Author] OR not christelle[Author])'],
    ['Not Chrístelle', '"not"[All Fields] AND (not, christelle[Author] OR not christelle[Author])'],
    ['Not, Christelle', '"Not"[All Fields] AND not christelle[Author - First]'],
    ['Not R*', '"Not"[All Fields] AND "not r*"[Author]'],
    ['Not C.', '"not"[All Fields] AND not c[Author]'],
    ['Not Müller-Schmidt', '"Not"[All Fields] AND Not Muller-Schmidt[Author]'],
    ['Not 王', '"Not"[All Fields] AND Not[Author]'],
  ])('leaves %j, which PubMed kept whole', (name, translation) => {
    expect(misread([name], translation)).toBeUndefined();
  });

  // PubMed drops an author it holds nowhere from an OR, and reports it with or
  // without its Not. Captured 2026-12-26.
  it.each([
    ['Not Müller-Schmidt', 'Muller-Schmidt'],
    // Of several words, ESearch lists the last alone when it drops the name.
    ['Not Garcia Qqqqx', 'Qqqqx'],
    ['Not Qqqqx Wwwwz', 'Wwwwz'],
    ['Not García Müller-Qqqqx', 'Muller-Qqqqx'],
    ['Not/Müller-Schmidt', 'Muller-Schmidt'],
    ['Not-Müller', 'Not-Muller'],
  ])(
    'leaves %j, which PubMed dropped whole, beside a query that searches the word "not"',
    (name, reported) => {
      expect(
        misread([name, 'Smith J'], '"not"[All Fields] AND smith j[Author]', [reported]),
      ).toBeUndefined();
    },
  );

  it.each(['Notter J', 'Nothnagel M', 'Not', 'Not-Muller', 'Smith Not'])(
    'reads no Not in %j',
    (name) => {
      expect(
        misread([name], '"Not"[All Fields] AND Muller[Author] AND not muller[Author]'),
      ).toBeUndefined();
    },
  );
});

/** Curly quotes and full-width brackets and separators, which PubMed reads as syntax. (#376) */
describe('filter clauses — look-alikes of query syntax', () => {
  it.each<[string, BooleanField, string]>([
    ['Liu DR） OR （Kim JS', 'Author', '(Liu DR[Author] OR Kim JS[Author])'],
    ['“Smith J” OR “Lee K”', 'Author', '("Smith J"[Author] OR "Lee K"[Author])'],
    ['“Smith J”', 'Author', '"Smith J"[Author]'],
    ['“Smith J', 'Author', 'Smith J[Author]'],
    ['«Smith J» ［1au］', 'Author', '"Smith J" [1au]'],
    ['english，french', 'Language', '(english[Language] OR french[Language])'],
    [
      'english； french／german',
      'Language',
      '(english[Language] OR french[Language] OR german[Language])',
    ],
    ['english＆french', 'Language', '(english[Language] AND french[Language])'],
    ['english） OR （french', 'Language', '(english[Language] OR french[Language])'],
    // Letters and apostrophes are sent as written.
    ['O’Brien É', 'Author', 'O’Brien É[Author]'],
  ])('sends %j under %s as %j', (value, field, clause) => {
    expect(clauseOf(value, field)).toBe(clause);
  });

  it.each([
    ['Lancet” OR “BMJ', 'Journal', '"Lancet OR BMJ"[Journal]'],
    ['«NEJM»', 'Journal', '"NEJM"[Journal]'],
    ['“Asthma”［mh］', 'MeSH Terms', '"Asthma"[mh]'],
    ['Alzheimer’s Disease', 'MeSH Terms', '"Alzheimer’s Disease"[MeSH Terms]'],
  ])('sends %j under %s as %j', (value, tag, clause) => {
    expect(quotedFilterClause(withoutQuotes(value), tag)).toBe(clause);
  });
});

describe('booleanFilterClause — language (issue #363)', () => {
  it.each([
    ['eng', 'eng[Language]'],
    ['  english  ', '  english  [Language]'],
    ['(english)', 'english[Language]'],
    ['eng>', 'eng>[Language]'],
    ['english[la]', 'english[la]'],
    ['english OR french', '(english[Language] OR french[Language])'],
    ['English Or French', '(English[Language] OR French[Language])'],
    ['english and french', '(english[Language] AND french[Language])'],
    ['english&french', '(english[Language] AND french[Language])'],
    ['english NOT french', '(english[Language] NOT french[Language])'],
    ['english, not french', '(english[Language] NOT french[Language])'],
    ['english, french', '(english[Language] OR french[Language])'],
    ['english;french', '(english[Language] OR french[Language])'],
    ['english/french', '(english[Language] OR french[Language])'],
    ['english|french', '(english[Language] OR french[Language])'],
    ['english and/or french', '(english[Language] OR french[Language])'],
    ['english, french; or german', '(english[Language] OR french[Language] OR german[Language])'],
    ['english, french, and german', '(english[Language] OR french[Language] OR german[Language])'],
    // An `and` that ends a list joins its last language; a capital AND still applies.
    ['english, french and german', '(english[Language] OR french[Language] OR german[Language])'],
    ['english; french & german', '(english[Language] OR french[Language] OR german[Language])'],
    [
      '(english, french) AND german',
      '((english[Language] OR french[Language]) AND german[Language])',
    ],
    [
      'english, french and not german',
      '(english[Language] OR french[Language] NOT german[Language])',
    ],
    ['greek, modern and french', '(greek, modern[Language] AND french[Language])'],
    // The one language name PubMed holds with a comma in it.
    ['greek, modern', 'greek, modern[Language]'],
    [
      'english, Greek, Modern, french',
      '(english[Language] OR Greek, Modern[Language] OR french[Language])',
    ],
    ['greek, modernish', '(greek[Language] OR modernish[Language])'],
    ['(english OR french)', '(english[Language] OR french[Language])'],
    ['"english" OR "french"', '("english"[Language] OR "french"[Language])'],
    // No language is named by an operator, so one with nothing to join is dropped.
    ['english,', 'english[Language]'],
    ['english OR', 'english[Language]'],
    ['OR english', 'english[Language]'],
    ['english NOT', 'english NOT[Language]'],
    [',', '(,[Language])'],
  ])('sends %j as %j', (value, clause) => {
    expect(clauseOf(value, 'Language')).toBe(clause);
  });

  it.each(['NOT english', 'not english', 'Not english', 'english OR NOT french'])(
    'refuses %j',
    (value) => {
      expect(clauseOf(value, 'Language')).toBe('negated');
    },
  );

  it('names each language searched, without its field tag', () => {
    expect(booleanFilterClause(' en[la], Greek, Modern OR french ', 'Language')).toEqual({
      kind: 'clause',
      clause: '(en[la] OR Greek, Modern[Language] OR french[Language])',
      clauses: ['en[la]', 'Greek, Modern[Language]', 'french[Language]'],
      names: ['en', 'Greek, Modern', 'french'],
    });
  });
});

describe('booleanFilterClause — names sent in quotes (issue #388)', () => {
  const quoting = (value: string, ...names: string[]) => {
    const filter = booleanFilterClause(value, 'Author', new Set(names));
    return filter.kind === 'clause' ? filter.clause : filter.kind;
  };

  it.each([
    ['Buckbery S', ['Buckbery S'], '"Buckbery S"[Author]'],
    [' Buckbery S. ', ['Buckbery S.'], '"Buckbery S."[Author]'],
    ['Buckbery S[1au]', ['Buckbery S'], '"Buckbery S"[1au]'],
    ['(O’Buckbery S[ir])', ['O’Buckbery S'], '"O’Buckbery S"[ir]'],
    ['Buckbery S*', ['Buckbery S*'], '"Buckbery S"[Author]'],
    ['Liu (David) R', ['Liu David R'], '"Liu David R"[Author]'],
    ['Or QX', ['Or QX'], '"Or QX"[Author]'],
    // Every other name, the operators, and the grouping stay.
    ['Buckbery S OR Kim JS', ['Buckbery S'], '("Buckbery S"[Author] OR Kim JS[Author])'],
    [
      '((A OR Buckbery S)[1au] AND NOT Lee K[ir]) | Buckbery S',
      ['Buckbery S'],
      '(((A[1au] OR "Buckbery S"[1au]) NOT Lee K[ir]) OR "Buckbery S"[Author])',
    ],
    ['Kim JS NOT Qqqqx AB', ['Qqqqx AB'], '(Kim JS[Author] NOT "Qqqqx AB"[Author])'],
    ['Kim JS OR Lee K', ['Buckbery S'], '(Kim JS[Author] OR Lee K[Author])'],
  ])('sends %j with %j quoted as %j', (value, names, clause) => {
    expect(quoting(value, ...names)).toBe(clause);
  });
});

describe('quotedFilterClause — one quoted phrase (issue #363)', () => {
  it.each([
    ['Lancet" OR "BMJ', 'Journal', '"Lancet OR BMJ"[Journal]'],
    ['"NEJM"', 'Journal', '"NEJM"[Journal]'],
    ['Diabetes Mellitus, Type 2', 'MeSH Terms', '"Diabetes Mellitus, Type 2"[MeSH Terms]'],
    ['Cell (Cambridge, Mass.)', 'Journal', '"Cell (Cambridge, Mass.)"[Journal]'],
    ['Science and Medicine', 'Journal', '"Science and Medicine"[Journal]'],
    ['"Asthma"[mh]', 'MeSH Terms', '"Asthma"[mh]'],
    ['Asthma [mh:noexp] ', 'MeSH Terms', '"Asthma"[mh:noexp]'],
    ['[Review]', 'Publication Type', '"[Review]"[Publication Type]'],
    ['[Journal]', 'Journal', '"[Journal]"[Journal]'],
  ])('sends %j under %s as %j', (value, tag, clause) => {
    expect(quotedFilterClause(withoutQuotes(value), tag)).toBe(clause);
  });
});

/**
 * What PubMed does with each name as sent is ESearch's own, 2026-12-28: it drops the
 * letters of any script but Latin and Greek, then searches for the rest.
 */
describe('names PubMed has nothing to search for (issue #377)', () => {
  /** The names refused in `value`, or its clause when none is. */
  const refused = (value: string, field: BooleanField) => {
    const filter = booleanFilterClause(value, field);
    if (filter.kind === 'negated') return filter.kind;
    return filter.kind === 'clause' ? filter.clause : filter.names;
  };

  it.each<[string, string[]]>([
    // Nothing left: `cancer AND 王[Author]` ran as `cancer AND AND[Author]`.
    ['王', ['王']],
    ['Иванов И', ['Иванов И']],
    ['王伟1', ['王伟1']],
    ['١٢٣', ['١٢٣']],
    // Initials left: `李 J` ran as `J[Author]`, 1,165 records.
    ['李 J', ['李 J']],
    ['李J', ['李J']],
    ['李, J.-K.', ['李, J.-K.']],
    ['劉 DH', ['劉 DH']],
    ['劉 d h', ['劉 d h']],
    ['劉 D Jr', ['劉 D Jr']],
    ["李 O'", ["李 O'"]],
    ['LI 伟', ['LI 伟']],
    ['王伟 MD', ['王伟 MD']],
    // `et al` is no name either: `李 J et al` ran as `"J"[All Fields] AND et al[Author]`.
    ['李 J et al.', ['李 J et al.']],
    ['王伟, et al', ['王伟, et al']],
    // Quoted, or with its own field tag: the rule reads the name.
    ['"王伟"', ['"王伟"']],
    ['“王伟”', ['"王伟"']],
    ['李 J[au]', ['李 J']],
    ['李 J[Author - Full]', ['李 J']],
    ['北京大学[ad]', ['北京大学']],
    // Any one name of a group, and every one is reported.
    ['Kim JS OR 王伟', ['王伟']],
    ['王伟 OR Wang W', ['王伟']],
    ['Wang W NOT 王伟', ['王伟']],
    ['(王伟 OR 李 J) AND (Wang W | 佐藤 T)', ['王伟', '李 J', '佐藤 T']],
    ['(王伟 OR 李娜)[1au]', ['王伟', '李娜']],
    // Greek letters are spelled out by name, and the author index holds none of these:
    // `Παπαδόπουλος Κ` ran as `kappa[Author]`, 44 records.
    ['Παπαδόπουλος', ['Παπαδόπουλος']],
    ['Παπαδόπουλος Κ', ['Παπαδόπουλος Κ']],
    ['Νίκος A', ['Νίκος A']],
    ['Νι\u0301κος A[lastau]', ['Νι\u0301κος A']],
  ])('refuses the author %j', (value, names) => {
    expect(refused(value, 'Author')).toEqual(names);
  });

  it.each([
    // A Latin name beside the other: 112,069 records either way, as for `Wang W`.
    ['Wang W 王伟', 'Wang W 王伟[Author]'],
    ['王伟/Wang W', '王伟/Wang W[Author]'],
    ['Wang W (王伟)', 'Wang W 王伟[Author]'],
    ['WU Y 吴勇', 'WU Y 吴勇[Author]'],
    ['Li 伟', 'Li 伟[Author]'],
    ['山田 Taro', '山田 Taro[Author]'],
    ['WHO 世界卫生组织', 'WHO 世界卫生组织[Author]'],
    ['Wang W 王伟 OR Kim JS', '(Wang W 王伟[Author] OR Kim JS[Author])'],
    ['Νίκος Smith', 'Νίκος Smith[Author]'],
    // Initials alone, or a name in letters PubMed reads, are sent as before.
    ['J', 'J[Author]'],
    ['LI', 'LI[Author]'],
    ['Mu\u0308ller J', 'Mu\u0308ller J[Author]'],
    ['Oʼbrien C', 'Oʼbrien C[Author]'],
    ['TNF-α Study Group', 'TNF-α Study Group[Author]'],
    ['αβ', 'αβ[Author]'],
    // Another field can hold what the author index does not. PubMed lists two
    // records under this group, and an address by its acronym.
    ['ΕΥΖΗΝ Study Group[cn]', 'ΕΥΖΗΝ Study Group[cn]'],
    ['ΕΥΖΗΝ[cn]', 'ΕΥΖΗΝ[cn]'],
    ['中国 CN[ad]', '中国 CN[ad]'],
  ])('sends the author %j as %j', (value, clause) => {
    expect(refused(value, 'Author')).toBe(clause);
  });

  it('refuses a NOT with nothing before it first', () => {
    expect(refused('NOT 王伟', 'Author')).toBe('negated');
    expect(refused('李 J OR NOT Smith J', 'Author')).toBe('negated');
  });

  it.each<[string, string | string[]]>([
    ['中文', ['中文']],
    ['русский, english', ['русский']],
    ['chinese or 中文', ['中文']],
    ['中文[la]', ['中文']],
    ['ελληνικά', ['ελληνικά']],
    ['chinese (中文)', 'chinese 中文[Language]'],
    ['español', 'español[Language]'],
  ])('reads the language %j as %j', (value, expected) => {
    expect(refused(value, 'Language')).toEqual(expected);
  });

  it.each([
    ['中华医学杂志', 'Journal', true],
    ['《柳叶刀》', 'Journal', true],
    ['中华医学杂志[ta]', 'Journal', true],
    ['Ιατρική', 'Journal', true],
    ['肿瘤', 'MeSH Terms', true],
    ['肿瘤/治疗 [mh]', 'MeSH Terms', true],
    ['综述', 'Publication Type', true],
    // The same count as `Lancet` alone, 15,790.
    ['Lancet 柳叶刀', 'Journal', false],
    ['Lancet柳叶刀', 'Journal', false],
    ['中华医学杂志 0376-2491', 'Journal', false],
    // Quoted, one letter is a name of its own (`"C"[Journal]`), never an initial.
    ['C 杂志', 'Journal', false],
    ['TNF-α', 'MeSH Terms', false],
    ['αβγ-lactam[nm]', 'MeSH Terms', false],
    ['ΕΥΖΗΝ[cn]', 'MeSH Terms', false],
    ['Lancet', 'Journal', false],
  ])('for the phrase %j under %s, refused is %s', (value, tag, expected) => {
    expect(isUnsearchablePhrase(withoutQuotes(value), tag)).toBe(expected);
  });
});

describe('filter clauses — linear time (issue #363)', () => {
  const fill = (text: string, n: number) => text.repeat(Math.floor(n / text.length));

  it.each<[string, (n: number) => string]>([
    ['openers', (n) => `${fill('(', n)}a`],
    ['closers', (n) => `a${fill(')', n)}`],
    ['nested pairs', (n) => `${fill('(', n / 2)}a${fill(')', n / 2)}`],
    ['nested groups', (n) => `${fill('(a|', (n * 3) / 4)}b${fill(')', n / 4)}`],
    ['a run of operators', (n) => `a${fill('|', n)}b`],
    ['names and operators', (n) => `${fill('a|', n)}b`],
    ['an unpaired quote', (n) => `"${fill('a ', n)}`],
    ['brackets', (n) => fill('[a', n)],
    ['field tags', (n) => `a${fill('[au]', n)}`],
    ['punctuation after a name', (n) => `a${fill('.', n)}`],
    ['punctuation after an operator word', (n) => `a or${fill('.', n)}`],
    ['punctuation after Not', (n) => `Not A${fill('.', n)}`],
    ['names that open with Not', (n) => `${fill('Not ab|', n)}b`],
    ['a Not searched as a word, many times', (n) => fill('"Not"[All Fields] AND (', n)],
    ['accents after Not', (n) => `Not A${fill('\u0301', n)}`],
    ['Greek letters after Not', (n) => `Not A${fill('α', n)}`],
    ['curly quotes and full-width brackets', (n) => fill('“a（', n)],
    ['one name in another script', (n) => fill('王', n)],
    ['names in another script', (n) => `${fill('王 J|', n)}王`],
    ['Greek words', (n) => fill('αβγ ', n)],
    ['et after a name in another script', (n) => `王 ${fill('et ', n)}`],
    ['spaces after et', (n) => `王 et${fill(' ', n)}x`],
    ['spaces after greek', (n) => `greek,${fill(' ', n)}x`],
    ['a long digit run', (n) => fill('1', n)],
    ['one long line ending in a break', (n) => `${fill('§1 x', n)}\ny`],
    ['line breaks throughout', (n) => `a${fill('  \r\n', n)}`],
  ])(
    'scales linearly from 5k to 320k characters: %s',
    (_label, build) => {
      const run = (value: string) => {
        const author = booleanFilterClause(value, 'Author');
        misread(
          author.kind === 'clause' ? [...author.names] : ['Not x'],
          `"Not"[All Fields] ${value}`,
          [value],
        );
        booleanFilterClause(value, 'Language');
        quotedFilterClause(withoutQuotes(value), 'Journal');
        isUnsearchablePhrase(withoutQuotes(value), 'Journal');
      };
      // Doubling from 5k, each size under the absolute bound before the next
      // runs, with the 5k baseline timed again beside it.
      const base = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 5_000; n <= 320_000; n *= 2) {
        const value = build(n);
        baselines.push(cpuMsPerCall(5_000, () => run(base)));
        largest = cpuMsPerCall(n, () => run(value));
        expect(largest).toBeLessThan(1_000);
      }
      // Linear work grows 64× across the span; quadratic grows 4096×.
      expect(largest / Math.max(...baselines, 0.0005)).toBeLessThan(256);
    },
    0,
  );
});
