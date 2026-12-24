// Claude calls: pull a search query out of an upload, and write the report.
const Anthropic = require('@anthropic-ai/sdk');

const DEFAULT_MODEL = 'claude-haiku-5-5';
const model = () => process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;

const SECTIONS = [
  'Background', 'Methods', 'Findings', 'Gaps', 'Next Steps', 'References', 'Decision Log'
];

// Claude writes these five. References and the Decision Log are built from the
// ledger, so payments and DOIs in them cannot be invented.
const WRITTEN = {
  background: 'Context and motivation for the research question',
  methods: 'How the papers were found, scored and selected',
  findings: 'Main insights, citing DOIs from the supplied papers only',
  gaps: 'What the supplied papers leave unanswered',
  next_steps: 'Recommended follow-up work'
};

const REPORT_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(
    Object.entries(WRITTEN).map(([key, description]) => [key, { type: 'string', description }])
  ),
  required: Object.keys(WRITTEN),
  additionalProperties: false
};

const SYSTEM = 'You are LitPay Research Assistant. Cite sources by DOI and prefer open access when ' +
  'utility is equal. Use only the papers supplied. Never invent a DOI, and say so when something is unknown.';

let client;
const getClient = () => (client ??= new Anthropic());

/** Text of a finished response. Thinking blocks may come first, so select by type. */
function responseText(message) {
  if (!['end_turn', 'stop_sequence'].includes(message.stop_reason)) {
    throw new Error(`Claude stopped early: ${message.stop_reason}`);
  }
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!text) throw new Error('Claude returned no text');
  return text;
}

async function extractQuery(buffer, isPdf) {
  const document = isPdf
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } }
    : { type: 'text', text: `<document>\n${buffer.toString('utf8').slice(0, 5000)}\n</document>` };
  const message = await getClient().messages.create({
    model: model(),
    max_tokens: 2000,
    system: 'You extract research queries from documents. Return only the query, as a concise search phrase.',
    messages: [{
      role: 'user',
      content: [document, {
        type: 'text',
        text: 'Give the main research topic of this document as a 2-10 word query for academic paper search.'
      }]
    }]
  });
  return responseText(message);
}

const cents = (n) => `$${(n / 100).toFixed(2)}`;

function buildPrompt({ query, papers, totalCostCents, instructions }) {
  const list = papers.map((p, i) => {
    const claims = (p.claims || []).map((c) => `\n   - ${c}`).join('');
    return `${i + 1}. DOI ${p.doi}: ${p.title || 'title unknown'}` +
      `${p.abstract ? `\n   Abstract: ${p.abstract}` : ''}${claims}`;
  }).join('\n');
  return `Research query: ${query}

Purchased papers (${papers.length}, ${cents(totalCostCents)} in total):
${list || 'None. Say plainly that no papers were purchased.'}
${instructions ? `\nUser instructions: ${instructions}\n` : ''}
Write the report. Use Markdown inside each field but no headings. Aim for 1,200 to 2,000 tokens overall.`;
}

function assembleReport(parts, { query, papers, decisions }) {
  const references = papers.map((p) =>
    `- [${p.title || p.doi}](https://doi.org/${p.doi}), DOI ${p.doi}, paid ${cents(p.costCents)}, tx \`${p.txHash || 'none'}\``);
  const body = [
    parts.background, parts.methods, parts.findings, parts.gaps, parts.next_steps,
    references.join('\n') || 'No papers were purchased.',
    decisions.map((d) => `- ${d}`).join('\n') || 'No purchases were attempted.'
  ];
  // A heading inside a field would break the fixed structure; show it as bold text
  const clean = (text) => text.trim().replace(/^#{1,6}\s+(.*)$/gm, '**$1**');
  return `# ${query}\n\n` + SECTIONS.map((name, i) => `## ${name}\n\n${clean(body[i])}`).join('\n\n') + '\n';
}

const DOI = /\b10\.\d{4,9}\/[^\s"'<>\])]+/g;
const extractDois = (text) => [...new Set((text.match(DOI) || []).map((d) => d.replace(/[.,;:*`]+$/, '')))];

/** Structure and citation check used on every report. */
function validateReport(markdown, knownDois = []) {
  const headers = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
  const known = new Set(knownDois.map((d) => d.toLowerCase()));
  return {
    structureOk: headers.length === SECTIONS.length && headers.every((h, i) => h === SECTIONS[i]),
    headers,
    unknownDois: extractDois(markdown).filter((d) => !known.has(d.toLowerCase()))
  };
}

async function synthesize(input) {
  const message = await getClient().messages.create({
    model: model(),
    max_tokens: 8000, // includes any thinking; the report itself is asked to stay under 2,000
    system: SYSTEM,
    messages: [{ role: 'user', content: buildPrompt(input) }],
    output_config: { format: { type: 'json_schema', schema: REPORT_SCHEMA } }
  });
  const parts = JSON.parse(responseText(message));
  for (const key of REPORT_SCHEMA.required) {
    if (typeof parts[key] !== 'string' || !parts[key].trim()) throw new Error(`Report is missing "${key}"`);
  }
  const markdown = assembleReport(parts, input);
  return {
    markdown,
    model: message.model,
    usage: message.usage,
    ...validateReport(markdown, input.papers.map((p) => p.doi))
  };
}

module.exports = {
  DEFAULT_MODEL, SECTIONS, extractQuery, synthesize, validateReport, extractDois
};
