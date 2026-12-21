import type { CopilotAnswered, CopilotApi } from '../api/copilot-types'
import type { Dataset } from '../api/types'
import { originOf } from '../mock/copilot'
import type { EvidenceItem, EvidenceSource, Provenance } from '../state/evidence'
import type { Entry } from '../state/useCopilot'
import { longDate } from './dates'
import { CATALOG, formatCell } from './copilot'

const interval = (r: { start_date: string; end_date: string }) => `${r.start_date} to ${r.end_date}`

/** Provenance of what the Copilot shows: a fixture replay is the mock stroke, a live turn the API stroke, and with no Copilot only documentation speaks. */
export const copilotProvenance = (api: CopilotApi | undefined): Provenance => (api ? (api.origin === 'live' ? 'api' : 'mock') : 'docs')

export const provider = (r: CopilotAnswered['provider']) =>
  r.mode === 'deterministic' ? `Deterministic, grammar ${r.grammar_revision}, no model` : `${r.mode === 'fixture' ? 'Fixture adapter (simulated inference)' : 'Local model'} ${r.model} ${r.revision}, status ${r.status}`

function answerItem(e: Entry, a: CopilotAnswered, provenance: Provenance): EvidenceItem {
  const { result: res } = a
  const m = res.table.measure
  const cited = a.citation ? res.table.rows[a.citation.row]?.[res.table.columns.findIndex((c) => c.name === a.citation!.column)] : undefined
  const origin = originOf(a)
  return {
    id: `turn:${e.id}`, kind: 'Answer', title: e.question,
    value: a.citation ? formatCell(m, cited ?? null) : undefined,
    summary: a.answer,
    why: `${CATALOG[m.metric].name}. ${CATALOG[m.metric].definition}`,
    facts: [
      ...(provenance === 'mock' ? [{ label: 'Origin', value: `Recorded fixture${origin ? `: ${origin}` : ''}. Not a live answer.` }] : []),
      { label: 'Produced by', value: provider(a.provider) },
      { label: 'Dataset version', value: a.dataset.dataset_version }, { label: 'Source', value: a.dataset.source === 'synthetic' ? 'Synthetic demo data' : 'Olist public dataset' },
      { label: 'Published', value: longDate(a.dataset.published_at.slice(0, 10)) },
      { label: 'Interval, end excluded', value: interval(a.range) },
      { label: 'Shape and template', value: `${res.shape}, ${res.evidence.template}` },
      { label: 'View', value: res.evidence.view },
      { label: 'Catalog and policy', value: `${res.evidence.catalog}, ${res.evidence.policy}` },
      { label: 'Integrity checks', value: res.evidence.checks.join(', ') },
      { label: 'Rows returned', value: `${res.returned_rows}${res.available_rows === undefined ? '' : ` of ${res.available_rows} eligible`}${res.truncated ? ', truncated' : ''}` },
      { label: 'Cited cell', value: a.citation ? `Row ${a.citation.row + 1}, ${a.citation.column}` : 'None, no row to cite' },
      { label: 'Time, total (database)', value: `${a.timings_ms.total} ms (${a.timings_ms.database} ms)` },
      { label: 'Request ID', value: a.request_id },
    ],
    raw: [
      provenance === 'mock'
        ? 'No request was made. This recorded response was replayed in this browser; it does not come from the scope above.'
        : `POST /api/v1/copilot/turns  ${JSON.stringify({ question: e.request.question, expected_dataset_version: e.request.expected_dataset_version, range: e.request.range })}`,
      '',
      `-- ${res.evidence.view}, template ${res.evidence.template}. Read-only; placeholders are bound, never interpolated.`,
      res.evidence.sql,
      `-- bindings ${res.evidence.bindings.map((b, i) => `$${i + 1} = ${b}`).join(', ')}`,
    ],
    provenance,
  }
}

/** What the panel can explain on the Copilot workspace: the lanes and scope, and one item per answered turn. */
export function copilotEvidence(api: CopilotApi | undefined, dataset: Dataset | undefined, entries: Entry[]): EvidenceSource {
  const provenance = copilotProvenance(api)
  const state = !api ? 'Not enabled. Live activation is on hold pending a security review.' : api.origin === 'fixture' ? 'Fixture replay. Recorded responses in this browser.' : 'Live'
  const scope: EvidenceItem = {
    id: 'scope', kind: 'Workspace scope', title: 'AI Copilot',
    summary: !api
      ? 'The deterministic Copilot exists on the backend only. This page sends no Copilot request and shows no answer. What it describes comes from the project documentation.'
      : 'Recorded responses are replayed in this browser to show how answers, evidence and refusals look. No question leaves the page and no SQL runs.',
    why: 'Deterministic lane: the question must match grammar en-1, and the server compiles one reviewed template over two approved Gold views. A model is not involved. Assisted lane: a model would propose a reading and you would confirm it. That lane has no contract or approval.',
    facts: [
      { label: 'State', value: state },
      { label: 'Deterministic lane', value: 'Grammar en-1, catalog gold-1, policy guard-1' },
      { label: 'Assisted interpretation', value: 'Not authorized. No contract' },
      { label: 'Hosted inference', value: 'Not authorized' },
      { label: 'Copilot requests', value: 'None sent' },
      { label: 'Dataset requests', value: 'One read-only GET for the dataset facts (answered by the built-in mock API in mock mode)' },
      ...(dataset ? [{ label: 'Scope dataset version', value: dataset.dataset_version }, { label: 'Scope interval, end excluded', value: interval(dataset.default_range) }] : []),
    ],
    provenance,
  }
  const items: Record<string, EvidenceItem> = {}
  for (const e of entries) if (e.outcome.kind === 'turn' && e.outcome.response.status === 'answered') items[`turn:${e.id}`] = answerItem(e, e.outcome.response, provenance)
  return { scope, items }
}
