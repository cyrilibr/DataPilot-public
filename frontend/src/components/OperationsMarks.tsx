import type {
  OperationsAttemptState,
  OperationsEpistemicState,
  OperationsRunState,
} from '../api/operations-types'
import { ATTEMPT_STATE_LABELS, EPISTEMIC_LABELS, RUN_STATE_LABELS } from '../lib/operationsLabels'
import { Chip } from './ui'

const RUN_STATE_STYLE: Record<OperationsRunState, { glyph: string; text: string }> = {
  running: { glyph: '●', text: 'text-accent' },
  succeeded: { glyph: '✓', text: 'text-positive' },
  failed: { glyph: '✕', text: 'text-danger' },
  cancelled: { glyph: '⊘', text: 'text-caution' },
  interrupted: { glyph: '!', text: 'text-caution' },
}

const ATTEMPT_STATE_STYLE: Record<OperationsAttemptState, { glyph: string; text: string }> = {
  running: { glyph: '●', text: 'text-accent' },
  succeeded: { glyph: '✓', text: 'text-positive' },
  failed: { glyph: '✕', text: 'text-danger' },
  timed_out: { glyph: '!', text: 'text-danger' },
  cancelled: { glyph: '⊘', text: 'text-caution' },
  interrupted: { glyph: '△', text: 'text-caution' },
}

/** Non-color glyph paired with explicit text for pipeline run state. */
export function RunStateMark({ state, compact }: { state: OperationsRunState; compact?: boolean }) {
  const st = RUN_STATE_STYLE[state]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap font-medium ${compact ? 'text-[12px]' : 'text-[13px]'} ${st.text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {st.glyph}
      </span>
      {RUN_STATE_LABELS[state]}
    </span>
  )
}

/** Non-color glyph paired with explicit text for stage attempt state. */
export function AttemptStateMark({ state, compact }: { state: OperationsAttemptState; compact?: boolean }) {
  const st = ATTEMPT_STATE_STYLE[state]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap font-medium ${compact ? 'text-[12px]' : 'text-[13px]'} ${st.text}`}>
      <span aria-hidden className="inline-block w-3 text-center font-mono text-[12px] leading-none">
        {st.glyph}
      </span>
      {ATTEMPT_STATE_LABELS[state]}
    </span>
  )
}

/** Epistemic badge distinguishing observed, historical, unknown, and unavailable evidence. */
export function EpistemicChip({ state }: { state: OperationsEpistemicState }) {
  switch (state) {
    case 'observed':
      return <Chip tone="accent">{EPISTEMIC_LABELS[state]}</Chip>
    case 'historical':
      return <Chip tone="neutral">{EPISTEMIC_LABELS[state]}</Chip>
    case 'unknown':
    case 'unavailable':
      return (
        <Chip tone="caution" dashed>
          {EPISTEMIC_LABELS[state]}
        </Chip>
      )
  }
}
