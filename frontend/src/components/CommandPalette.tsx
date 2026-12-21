import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { Icons, restoreFocus } from './ui'

export interface Command { id: string; label: string; group: string; icon?: ReactNode; meta?: string; keywords?: string; run: () => void }

// Closing is synchronous: the page stops being inert and focus is back on the opener before a command runs, so a
// command that opens another layer (the evidence sheet) or changes route starts from a focusable page.
function closeDialog(d: HTMLDialogElement | null, returnTo: HTMLElement | null) {
  if (!d?.open) return
  d.close()
  restoreFocus(returnTo)
}

/**
 * Ctrl/Cmd+K menu on a native modal <dialog>: the browser supplies the top layer, background inertness and Escape.
 * Combobox pattern: focus stays in the input, arrows move the active option, Enter runs it.
 */
export function CommandPalette({ open, onClose, commands }: { open: boolean; onClose: () => void; commands: Command[] }) {
  const ref = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const id = useId()

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? commands.filter((c) => `${c.label} ${c.group} ${c.keywords ?? ''}`.toLowerCase().includes(q)) : commands
  }, [commands, query])
  const groups = [...new Set(shown.map((c) => c.group))]

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      returnTo.current = document.activeElement === document.body ? null : (document.activeElement as HTMLElement | null)
      d.showModal()
      input.current?.focus()
    } else if (!open) closeDialog(d, returnTo.current)
  }, [open])

  const close = () => {
    setQuery(''); setActive(0)
    closeDialog(ref.current, returnTo.current)
    onClose()
  }
  const run = (c: Command | undefined) => {
    if (!c) return
    close()
    c.run()
  }
  const onKey = (e: React.KeyboardEvent) => {
    const n = shown.length
    if (e.key === 'ArrowDown' && n) { e.preventDefault(); setActive((a) => (a + 1) % n) }
    else if (e.key === 'ArrowUp' && n) { e.preventDefault(); setActive((a) => (a - 1 + n) % n) }
    else if (e.key === 'Home' && n) { e.preventDefault(); setActive(0) }
    else if (e.key === 'End' && n) { e.preventDefault(); setActive(n - 1) }
    else if (e.key === 'Enter') { e.preventDefault(); run(shown[active]) }
  }
  // On the dialog, so it also applies when focus is not in the input. preventDefault tells the layers below
  // (drawer, evidence sheet) and the shell's Ctrl+K handler that the menu consumed the key.
  const onDialogKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); close() }
  }
  const optionId = (i: number) => `${id}-o${i}`

  useEffect(() => { document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' }) })

  return (
    <dialog
      ref={ref}
      aria-label="Command menu"
      onCancel={(e) => { e.preventDefault(); close() }}
      onKeyDown={onDialogKey}
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
      className="m-0 mx-auto mt-[12vh] w-[min(640px,calc(100vw-24px))] max-w-none overflow-hidden rounded-[16px] border border-line bg-panel/95 p-0 text-ink shadow-[var(--shadow-float)] backdrop-blur-xl opacity-0 scale-[0.98] transition-[opacity,scale,display,overlay] transition-discrete duration-200 ease-out-quint open:opacity-100 open:scale-100 starting:open:opacity-0 starting:open:scale-[0.98]"
    >
      <div className="flex items-center gap-3 border-b border-line px-4">
        <span className="text-ink3">{Icons.search}</span>
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-activedescendant={shown.length ? optionId(active) : undefined}
          aria-autocomplete="list"
          aria-label="Search commands and workspaces"
          placeholder="Go to a workspace or run a command"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0) }}
          onKeyDown={onKey}
          className="h-14 min-w-0 flex-1 border-0 bg-transparent text-[15px] text-ink outline-none focus-visible:outline-none placeholder:text-ink3"
        />
        <kbd>Esc</kbd>
      </div>
      <div id={`${id}-list`} role="listbox" aria-label="Commands" className="max-h-[min(420px,60vh)] overflow-y-auto p-2">
        {groups.map((g) => (
          <div key={g} role="group" aria-labelledby={`${id}-${g}`}>
            <div id={`${id}-${g}`} className="px-3 pb-1 pt-2.5 text-xs font-medium text-ink3">{g}</div>
            {shown.map((c, i) => c.group === g && (
              <div
                key={c.id}
                id={optionId(i)}
                role="option"
                aria-selected={i === active}
                onMouseMove={() => setActive(i)}
                onClick={() => run(c)}
                className={`flex min-h-10 cursor-pointer items-center gap-3 rounded-[9px] px-3 text-[14px] transition-colors duration-150 ${i === active ? 'bg-accentsoft text-ink' : 'text-ink2'}`}
              >
                <span className={i === active ? 'text-accent' : 'text-ink3'}>{c.icon}</span>
                <span className="flex-1 truncate">{c.label}</span>
                {c.meta && <span className="text-xs text-ink3">{c.meta}</span>}
              </div>
            ))}
          </div>
        ))}
        {!shown.length && <p role="status" className="m-0 px-3 py-8 text-center text-[13px] text-ink3">No command matches “{query}”.</p>}
      </div>
      <div className="flex items-center gap-4 border-t border-line px-4 py-2.5 text-xs text-ink3">
        <span className="flex items-center gap-1.5"><kbd>↑</kbd><kbd>↓</kbd> Move</span>
        <span className="flex items-center gap-1.5"><kbd>Enter</kbd> Run</span>
        <span className="ml-auto flex items-center gap-1.5"><kbd>Ctrl</kbd><kbd>K</kbd> Open anywhere</span>
      </div>
    </dialog>
  )
}
