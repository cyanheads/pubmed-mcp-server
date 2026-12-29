/**
 * @fileoverview Tells what a paragraph states by its own words, for a footnote that
 * carries no heading and no type: eNeuro deposits `The authors declare no competing
 * financial interests.` as `<fn fn-type="other">`, and many of Europe PMC's copies
 * leave the type off every footnote. The wordings are those of the author notes and
 * closing statements of 1,600 PMC articles. Each test reads a paragraph sentence by
 * sentence, and takes nothing that only mentions its subject. (#380, #395, #399)
 * @module src/services/ncbi/parsing/statement-wording
 */

/**
 * A sentence that says who funded the work: `This work was supported by…` in a
 * J Neurosci footnote, `Funding was provided by…` in an eNeuro one, `Supported by…` in
 * the World Journal series. `A.B. was supported by…` is read from the stop of the
 * initials on.
 */
const FUNDED =
  /(?:^|[.;:]\s)(?:(?:(?:this|these|the|our|research (?:reported )?in this) (?:\w+[ -]){0,4})?(?:was|were|is|has been) )?(?:(?:(?:\w+ly|in part) )?(?:supported|funded)(?: and (?:supported|funded))?(?: in part|, in part,| \w+ly)? by|(?:funding|(?:financial )?support)(?: for (?:\w+[ -]){1,6}?)? ?(?:was|were|is|has been) provided (?:in part )?(?:by|from|through))\b/i;

/** A sentence that says nobody did: `This research received no external funding.` */
const NOT_FUNDED =
  /(?:^|[.;:]\s)(?:(?:the authors?(?:\(s\))?|this \w+|we|there) (?:\w+ ){1,2}?)?no (?:\w+ ){0,3}?funding\b/i;

/** A sentence that thanks a funder: `We are grateful for the financial assistance provided by…`. */
const FUNDER_THANKED =
  /(?:^\W{0,3}|[.;:]\s)(?:we|i|(?:the|all) authors?) (?:\w+ ){0,5}?(?:thank|grateful|thankful|indebted|appreciate|acknowledge)(?: [\w'’-]+){0,6}? (?:funding|financial (?:support|assistance|aid))\b/i;

/** Whether a paragraph says who funded the work, or that nobody did. */
export function statesFunding(text: string): boolean {
  return FUNDED.test(text) || NOT_FUNDED.test(text) || FUNDER_THANKED.test(text);
}

/**
 * Whether a paragraph says in one sentence that authors contributed equally. Typed
 * `con` it marks their names and is no statement of who did what (`#Equate
 * contributions`, PMC6909970).
 */
export function isEqualContribution(text: string): boolean {
  if (!/contribut\w{0,6}\s+equally|equa(?:l|lly|te)\s+contribut/i.test(text)) return false;
  const sentence = text.replace(/\b(?:\p{Lu}|Drs?|Prof)\./gu, '').trimEnd();
  const stop = sentence.search(/[.;:]/);
  return stop === -1 || stop === sentence.length - 1;
}

/** A sentence in which the authors thank someone; `acknowledge no…` and `acknowledge that…` declare. */
const THANKS =
  /(?:^\W{0,3}|[.;:]\s)(?:we|i|(?:the|all) authors?) (?:\w+ ){0,5}?(?:thank|grateful|thankful|indebted|appreciate|acknowledge(?! (?:no|that)\b))\b/i;

/** Whether a paragraph thanks someone for their part in the work. */
export function statesThanks(text: string): boolean {
  return THANKS.test(text) && !isEqualContribution(text);
}

/** The words for a competing interest, however qualified, in the languages PMC's author notes use. */
const INTEREST =
  /(?<!\p{L})(?:(?:conflict(?:s|ing)?|competing|duality)(?:[ -][\p{L}\d/]+){0,5}?[ -]interests?|(?:financial|commercial|proprietary|equity)(?:(?:, | and | or |\/)[\p{L}-]+){0,3} (?:interests?|relationships?)|conflictos?(?: \p{L}+)? de inter[eé]s(?:es)?|conflitos?(?: \p{L}+)? de interesses?|(?:conflits?|liens?) d['’]int[eé]r[eê]ts?|conflitt[oi] d(?:i |['’])interess[ei]|interessens?konflikte?n?)(?!\p{L})/iu;

/** What a sentence does with an interest when it states one: denies it, has it, or declares it. */
const STATES =
  /(?<!\p{L})(?:no|not|none|nor|neither|without|absence|ha(?:s|ve|d)|holds?|declar(?:es?|ed|an?|am)|reports?|reported|discloses?|disclosed|n[aã]o|ning[uú]n|nenhum|aucune?|d[eé]clar(?:e|ent)|dichiarano?|keine?)(?!\p{L})/iu;

/** An interest named in the heading a sentence opens with, whatever follows: `Conflicto de intereses: Ninguno`. */
const HEADS_INTEREST = /^[^:：]{0,60}[:：]/;

/** Denials that name no interest: `The authors have nothing to disclose`, `The others report no conflicts`. */
const DENIAL =
  /\b(?:nothing(?: \w+)? to (?:disclose|declare|report)|no (?:\w+ ){0,3}?(?:disclosures?|conflicts?) (?:to (?:disclose|declare|report)|(?:were|was) (?:reported|declared|disclosed))|(?:declare|report|disclose|have|has|had)(?:s|d|ed)? no (?:\w+ ){0,3}?(?:disclosures?|conflicts?)|no benefits? in any form)\b/i;

/**
 * A sentence on where the statement is, or on a rule, and not the statement:
 * `Competing interests… are disclosed at the end of this article` (PMC13754286), and
 * the terms data are shared on.
 */
const ELSEWHERE =
  /\b(?:(?:disclosed|available|listed|found|provided|described|given) (?:at|in|on|with|online)|refers? to|policy|requests?|ensur(?:e|es|ing))\b/i;

/** One word of a name, or its initials run together: `Smith`, `N.W.O.`, `K.S.-L.`. */
const NAME = "\\p{Lu}[\\p{L}.’'-]{0,30}";
const TITLE = '(?:Drs?|Prof(?:essor)?s?)\\.? ';

/** Someone with a title, by initials alone (`DAT`), or by two to four names. Each reads one way only. */
const PERSON = `(?:${TITLE}${NAME}(?: ${NAME}){0,3}|(?!${TITLE})(?:(?:\\p{Lu}[.’'-]{0,2}){2,6}|${NAME}(?: ${NAME}){1,3}))`;
const PEOPLE = `(?:${PERSON}(?:(?:,? (?:and|&) |, )${PERSON}){0,60}|(?:The|These|All|Both|Some|One of the) authors?)`;

/** Up to three words before a noun, none of which makes a note on where someone works today. */
const QUALIFIERS = '(?:(?!now |currently |presently )[\\p{L}-]+ ){0,3}?';

/** What someone is to a company, has in one, and gets from one. A government is no company. */
const ROLE = `(?:is|are|was|were|has been|have been|(?:has |have )?served? as|serves as|acts? as|acted as) ${QUALIFIERS}(?:(?:consultants?|advis[eo]rs?) (?:for|to|of|with)|(?:employees? of|employed by)(?! (?:the )?(?:U\\.?S\\.?|United|[Ff]ederal|[Gg]overnment|National) )|(?:share|stock)holders?|(?:co-?)?inventors?|(?:co-?)?founders?|members? of (?:the |an? )?${QUALIFIERS}[Aa]dvisory [Bb]oards?)`;
const HOLDING = `(?:has|have|had|holds?|held|owns?|owned) ${QUALIFIERS}(?:stocks?|shares|equity|patents?|consulted for)`;
const PAYMENT = `(?:(?:has |have )?(?:received|participated in)|receives?|reports?|reported|discloses?|disclosed|declares?|declared) (?:[\\p{L}/-]+,? ){0,8}?(?:consult(?:ing|ancy|ant)|honorari(?:um|a)|royalt(?:y|ies)|(?:personal|speakers?[’']?|speaking|lecture|advisory) fees?|[Aa]dvisory [Bb]oards?|stocks?|patents?|intellectual property)`;

/**
 * A paragraph that opens with an interest of someone named, and no word for one:
 * `S.C.C. serves as a consultant for Alevian…` (PMC13803462). A consultant `in` a
 * branch of medicine has none.
 */
const DISCLOSURE = new RegExp(
  `^\\W{0,3}${PEOPLE} (?:${ROLE}|${HOLDING}|${PAYMENT})(?!\\p{L})`,
  'u',
);

/** Whether a sentence says that someone has a competing interest, or that nobody has. */
function isInterestSentence(sentence: string): boolean {
  if (ELSEWHERE.test(sentence)) return false;
  if (DENIAL.test(sentence)) return true;
  if (!INTEREST.test(sentence)) return false;
  return STATES.test(sentence) || INTEREST.test(HEADS_INTEREST.exec(sentence)?.[0] ?? '');
}

/**
 * Whether a paragraph states the authors' competing interests, or that they have none.
 * `None declared.` alone does not say what it answers, and is left out. (#395)
 */
export function statesInterests(text: string): boolean {
  return DISCLOSURE.test(text) || text.split(/[.;]\s/).some(isInterestSentence);
}
