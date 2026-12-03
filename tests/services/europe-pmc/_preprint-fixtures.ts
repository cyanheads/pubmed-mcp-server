/**
 * @fileoverview Europe PMC records carrying a preprint server
 * (`bookOrReportDetails.publisher`) and links between a preprint and its
 * published version (`commentCorrectionList`), as the `/search` endpoint served
 * them on 2026-12-03, trimmed to the fields the tools read. Shared by the
 * readers' tests and both Europe PMC tools' wiring tests. (#328)
 * @module tests/services/europe-pmc/_preprint-fixtures
 */

/**
 * PPR1367458 as a `core` result: a bioRxiv preprint with one `Preprint of` link
 * to MED/43044327, whose `reference` carries Europe PMC's line break and
 * four-space indentation.
 */
export const PPR1367458_CORE = {
  id: 'PPR1367458',
  source: 'PPR',
  title: 'Biochemical reassessment of the activation of PANK1 by SGLT2 inhibitors',
  bookOrReportDetails: { publisher: 'bioRxiv', yearOfPublication: 2026 },
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'MED',
        id: '43044327',
        reference: 'Biochemical and biophysical research communications. \n    2026 Nov;844:154897',
        type: 'Preprint of',
        note: 'Link created based on a title-first author match',
        orderIn: 10001,
      },
    ],
  },
};

/** PPR1367458 as a `lite` result: the server, and no `commentCorrectionList`. */
export const PPR1367458_LITE = {
  id: 'PPR1367458',
  source: 'PPR',
  title: 'Biochemical reassessment of the activation of PANK1 by SGLT2 inhibitors',
  bookOrReportDetails: { publisher: 'bioRxiv', yearOfPublication: 2026 },
};

/**
 * MED/43044327 as a `core` result: the published version, with one `Preprint
 * in` link back, which carries no `reference`, and no `bookOrReportDetails`.
 */
export const MED43044327_CORE = {
  id: '43044327',
  source: 'MED',
  pmid: '43044327',
  title: 'Biochemical reassessment of the activation of PANK1 by SGLT2 inhibitors.',
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'PPR',
        id: 'PPR1367458',
        type: 'Preprint in',
        note: 'Link created based on a title-first author match',
        orderIn: 10002,
      },
    ],
  },
};

/** MED/43044327 as a `lite` result: no list, no `bookOrReportDetails`. */
export const MED43044327_LITE = {
  id: '43044327',
  source: 'MED',
  pmid: '43044327',
  title: 'Biochemical reassessment of the activation of PANK1 by SGLT2 inhibitors.',
  journalTitle: 'Biochem Biophys Res Commun',
};

/** PPR1308370 as a `core` result: a Research Square preprint linked by Crossref. */
export const PPR1308370_CORE = {
  id: 'PPR1308370',
  source: 'PPR',
  title:
    'Short- and long-term effects of dapagliflozin as an adjunct to insulin therapy in diabetic dogs: A pilot study',
  bookOrReportDetails: { publisher: 'Research Square', yearOfPublication: 2026 },
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'MED',
        id: '42993417',
        reference: 'Veterinary research communications. 2026 Nov;51(1):37',
        type: 'Preprint of',
        note: 'CrossRef Pre-print loader',
        orderIn: 10001,
      },
    ],
  },
};

/**
 * PPR697503 as a `core` result: a PsyArXiv preprint whose `reference` carries a
 * raw ampersand beside the line break.
 */
export const PPR697503_CORE = {
  id: 'PPR697503',
  source: 'PPR',
  bookOrReportDetails: { publisher: 'PsyArXiv', yearOfPublication: 2026 },
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'MED',
        id: '43052524',
        reference: 'Attention, perception & psychophysics. \n    2026 Nov;89(1):4',
        type: 'Preprint of',
        note: 'Link created based on a title-first author match',
        orderIn: 10001,
      },
    ],
  },
};

/** MED/42962293 as a `core` result: an `Update of` link ahead of its `Preprint in`. */
export const MED42962293_CORE = {
  id: '42962293',
  source: 'MED',
  pmid: '42962293',
  title:
    'Axonal spike-count regimes link spinal cord stimulation periodicity to artificial sensory detection and discrimination in rodents.',
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'MED',
        id: '42099432',
        reference: 'bioRxiv. 2026 Apr 29:2026.04.25.720749. doi: 10.64898/2026.04.25.720749.',
        type: 'Update of',
        orderIn: 1,
      },
      {
        source: 'PPR',
        id: 'PPR1212952',
        type: 'Preprint in',
        note: 'Link created based on a title-first author match',
        orderIn: 10002,
      },
    ],
  },
};

/** MED/42000234 as a `core` result: an erratum and two retraction links, no preprint link. */
export const MED42000234_CORE = {
  id: '42000234',
  source: 'MED',
  pmid: '42000234',
  title:
    "Corrigendum to ''Analysis of the Application Value of Multi-slice Spiral CT and Multimodal MRI in Screening Patients with Bipolar Disorder'' Psychiatry research. Neuroimaging, 358, 112178.",
  commentCorrectionList: {
    commentCorrection: [
      {
        source: 'MED',
        id: '41775206',
        reference:
          'Psychiatry Res Neuroimaging. 2026 Jun;358:112178. doi: 10.1016/j.pscychresns.2026.112178.',
        type: 'Erratum for',
        orderIn: 1,
      },
      {
        source: 'MED',
        id: '42315454',
        reference:
          'Psychiatry Res Neuroimaging. 2026 Oct;362:112268. doi: 10.1016/j.pscychresns.2026.112268.',
        type: 'Retraction in',
        orderIn: 2,
      },
      {
        source: 'MED',
        id: '42527287',
        reference:
          'Psychiatry Res Neuroimaging. 2026 Dec;363:112287. doi: 10.1016/j.pscychresns.2026.112287.',
        type: 'Retraction in',
        orderIn: 3,
      },
    ],
  },
};

/**
 * MED/32134616, a Bookshelf (GeneReviews) record: Europe PMC sends
 * `bookOrReportDetails.publisher` on it too, naming the book's publisher.
 */
export const MED32134616_BOOKSHELF = {
  id: '32134616',
  source: 'MED',
  pmid: '32134616',
  title: 'Danon Disease',
  bookOrReportDetails: {
    publisher: 'University of Washington, Seattle, Seattle (WA)',
    comprisingTitle: 'GeneReviews®',
    yearOfPublication: 1993,
  },
};

/** PPR1367458's link, as both tools return it: the reference's line break collapsed. */
export const PPR1367458_LINK = {
  type: 'Preprint of',
  source: 'MED',
  epmcId: '43044327',
  reference: 'Biochemical and biophysical research communications. 2026 Nov;844:154897',
  note: 'Link created based on a title-first author match',
};

/** MED/43044327's link back, as both tools return it: no `reference`. */
export const MED43044327_LINK = {
  type: 'Preprint in',
  source: 'PPR',
  epmcId: 'PPR1367458',
  note: 'Link created based on a title-first author match',
};
