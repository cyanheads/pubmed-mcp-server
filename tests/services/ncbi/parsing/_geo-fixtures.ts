/**
 * @fileoverview ELink `pubmed_gds` and ESummary `db=gds` answers for the GEO series
 * lookup of `pubmed_fetch_articles` (#384), laid out as NCBI sends them on 2026-12-28.
 *
 * Accessions, titles, types, organisms, sample counts, and cited PMIDs are NCBI's own,
 * character references included; summaries, relations, and most of each sample list are
 * trimmed. NCBI places no restriction on using GEO data.
 * @module tests/services/ncbi/parsing/_geo-fixtures
 */

/** One `<DocumentSummary>` of a `db=gds` answer; every field is raw XML text. */
export interface GeoDocument {
  accession: string;
  gdsType: string;
  /** Raw `<n_samples>` text. Where GEO gives no count the XML says `0`; the JSON form is blank. */
  nSamples: string;
  pmids: string[];
  taxon: string;
  title: string;
  uid: string;
}

/** The article with eight linked series and no `DataBankList`. */
export const HIPS_PMID = '37587336';
/** The article whose `DataBankList` names only a figshare DOI, linked to GSE225147. */
export const FIGSHARE_PMID = '37588058';

const HIPS_TITLE =
  'Transient naive reprogramming corrects hiPS cells functionally and epigenetically';
const RNA_SEQ = 'Expression profiling by high throughput sequencing';
const BINDING = 'Genome binding/occupancy profiling by high throughput sequencing';
const METHYLATION = 'Methylation profiling by high throughput sequencing';

const hips = (gse: number, suffix: string, gdsType: string, nSamples: string): GeoDocument => ({
  uid: String(200_000_000 + gse),
  accession: `GSE${gse}`,
  title: `${HIPS_TITLE}${suffix}`,
  gdsType,
  taxon: 'Homo sapiens',
  nSamples,
  pmids: [HIPS_PMID],
});

/** PMID 37587336's eight series in ELink's order; GSE159297 is the SuperSeries of the others. */
export const HIPS_SERIES: GeoDocument[] = [
  hips(246103, ' [scRNA-Seq]', RNA_SEQ, '2'),
  hips(239579, ' [ONT DNA-seq]', 'Other', '6'),
  hips(178779, ' [ATAC-seq]', BINDING, '12'),
  hips(160933, ' [WGBS 2]', METHYLATION, '23'),
  hips(159718, ' [ChIP-seq]', BINDING, '22'),
  hips(159297, '', `${RNA_SEQ}; ${METHYLATION}; ${BINDING}`, '112'),
  hips(159296, ' [WGBS]', METHYLATION, '48'),
  hips(159114, ' [RNA-Seq]', RNA_SEQ, '12'),
];

/** A series citing three articles. */
export const SHARED_SERIES: GeoDocument = {
  uid: '200217517',
  accession: 'GSE217517',
  title: 'Paired bulk and single-cell RNA-seq on high-grade serous ovarian cancer (HGSOC) samples',
  gdsType: RNA_SEQ,
  taxon: 'Homo sapiens',
  nSamples: '34',
  pmids: ['37864274', '40197327', '41648422'],
};

/** A third-party reanalysis for which GEO gives neither a sample count nor an organism. */
export const BLANK_FIELDS_SERIES: GeoDocument = {
  uid: '200232215',
  accession: 'GSE232215',
  title:
    'K562 and human brain transcriptomes, and various epigenomes from K562 and human/mouse brain curated from public databases and re-analyzed for comparison with the single-stranded DNA open-chromatin detected by CHEX-seq',
  gdsType: `Third-party reanalysis; ${RNA_SEQ}; ${BINDING}; Other; ${METHYLATION}`,
  taxon: '',
  nSamples: '0',
  pmids: ['37963886'],
};

/** A title with character references, Markdown characters, and a trailing space. */
export const CUT_AND_TAG_TITLE =
  'DNA-contact mutant p53 displaces BRCA2 from chromatin and drives R-loop associated genome instability [CUT&amp;Tag ] ';

/** `<LinkSetDb>` holding `uids`. */
const linkSetDb = (uids: readonly string[]) =>
  `<LinkSetDb>
      <DbTo>gds</DbTo>
      <LinkName>pubmed_gds</LinkName>
      ${uids.map((uid) => `<Link>\n\t\t\t\t<Id>${uid}</Id>\n\t\t\t</Link>`).join('\n        ')}
    </LinkSetDb>`;

/** An ELink document around raw `<eLinkResult>` content. */
export const elinkDocument = (content: string) =>
  `<?xml version="1.0" encoding="UTF-8" ?>
<!DOCTYPE eLinkResult PUBLIC "-//NLM//DTD elink 20101123//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20101123/elink.dtd">
<eLinkResult>
${content}
</eLinkResult>
`;

/** The `<IdList>` ELink opens its answer with, repeating every PMID it was asked about. */
export const idList = (pmids: readonly string[]) =>
  `<DbFrom>pubmed</DbFrom>
    <IdList>
      ${pmids.map((pmid) => `<Id>${pmid}</Id>`).join('\n      ')}
    </IdList>`;

/**
 * ELink's answer for `pmids` in one `id`: one `LinkSet` with every UID merged, and no
 * `LinkSetDb` at all when nothing is linked.
 */
export function elinkXml(pmids: readonly string[], uids: readonly string[]): string {
  return elinkDocument(`
  <LinkSet>
    ${idList(pmids)}
    ${uids.length > 0 ? linkSetDb(uids) : ''}
  </LinkSet>`);
}

/** One series summary, with a two-entry sample list whose titles would read as fields. */
export function geoDocumentXml(doc: GeoDocument): string {
  return `<DocumentSummary uid="${doc.uid}">
	<Accession>${doc.accession}</Accession>
	<GDS></GDS>
	<title>${doc.title}</title>
	<summary>Trimmed.</summary>
	<GPL>24676</GPL>
	<GSE>${doc.accession.slice(3)}</GSE>
	<taxon>${doc.taxon}</taxon>
	<entryType>GSE</entryType>
	<gdsType>${doc.gdsType}</gdsType>
	<ptechType></ptechType>
	<PDAT>2023/08/16</PDAT>
	<Samples>
		<Sample>
			<Accession>GSM4819221</Accession>
			<Title>Fibroblast d0 rep 1</Title>
		</Sample>
		<Sample>
			<Accession>GSM4819222</Accession>
			<Title>Fibroblast d0 rep 2</Title>
		</Sample>
	</Samples>
	<Relations>
	</Relations>
	<n_samples>${doc.nSamples}</n_samples>
	<SamplesTaxa></SamplesTaxa>
	<PubMedIds>
		${doc.pmids.map((pmid) => `<int>${pmid}</int>`).join('\n\t\t')}
	</PubMedIds>
	<Projects>
	</Projects>
</DocumentSummary>`;
}

/** What ESummary returns, under HTTP 200, for a UID it cannot describe. */
export const undescribedDocumentXml = (uid: string) =>
  `<DocumentSummary uid="${uid}">
<error>cannot get document summary</error>
</DocumentSummary>`;

/** An ESummary `db=gds` answer holding these `<DocumentSummary>` elements. */
export function geoSummaryXml(documents: readonly string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" ?>
<!DOCTYPE eSummaryResult PUBLIC "-//NLM//DTD esummary gds 20170126//EN" "https://eutils.ncbi.nlm.nih.gov/eutils/dtd/20170126/esummary_gds.dtd">
<eSummaryResult>
<DocumentSummarySet status="OK">
<DbBuild>Build261227-1952.1</DbBuild>
${documents.join('\n')}
</DocumentSummarySet>
</eSummaryResult>
`;
}
