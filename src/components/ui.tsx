import { ChevronDown, Check, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'

// ---- Modal -----------------------------------------------------------------

export function Modal({ open, onClose, title, children, width = 480 }: { open: boolean; onClose: () => void; title: string; children: ReactNode; width?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('input,button:not([data-close])')?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  // Rendered on <body>: a parent with a backdrop filter (the sticky header) would trap a fixed overlay.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-3 backdrop-blur-sm sm:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className="max-h-[88vh] w-full overflow-y-auto rounded-2xl border border-line-2 bg-card p-5 shadow-2xl" style={{ maxWidth: width }}>
        <div className="mb-4 flex items-center justify-between gap-4">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button data-close onClick={onClose} className="flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-card-2 hover:text-ink" aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  )
}

// ---- Popover / dropdown ----------------------------------------------------

export function useOutside<T extends HTMLElement>(open: boolean, close: () => void) {
  const ref = useRef<T>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close])
  return ref
}

export function Select<T extends string>({ value, options, onChange, label, align = 'left' }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string; align?: 'left' | 'right' }) {
  const [open, setOpen] = useState(false)
  const ref = useOutside<HTMLDivElement>(open, () => setOpen(false))
  const current = options.find((o) => o.value === value)
  return (
    <div ref={ref} className="relative">
      <button className="chip min-h-[40px] min-w-[150px] justify-between !px-3.5" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open} aria-label={label}>
        {current?.label}
        <ChevronDown size={14} />
      </button>
      {open && (
        <ul role="listbox" className={`absolute z-30 mt-2 min-w-full overflow-hidden rounded-xl border border-line-2 bg-card-2 py-1 shadow-xl ${align === 'right' ? 'right-0' : 'left-0'}`}>
          {options.map((o) => (
            <li key={o.value}>
              <button
                role="option"
                aria-selected={o.value === value}
                className="flex min-h-[40px] w-full items-center justify-between gap-6 px-3.5 text-left font-mono text-[11px] uppercase tracking-wider text-muted hover:bg-card-3 hover:text-ink"
                onClick={() => {
                  onChange(o.value)
                  setOpen(false)
                }}
              >
                {o.label}
                {o.value === value && <Check size={14} />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ---- Toasts ----------------------------------------------------------------

interface Toast {
  id: number
  title: string
  body?: string
  tone: 'ok' | 'error'
}

const useToasts = create<{ list: Toast[] }>(() => ({ list: [] }))
let toastId = 0

export function toast(title: string, body?: string, tone: Toast['tone'] = 'ok') {
  const id = ++toastId
  useToasts.setState((s) => ({ list: [...s.list, { id, title, body, tone }].slice(-3) }))
  setTimeout(() => useToasts.setState((s) => ({ list: s.list.filter((t) => t.id !== id) })), 4200)
}

export function Toaster() {
  const list = useToasts((s) => s.list)
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(360px,calc(100vw-32px))] flex-col gap-2" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`pointer-events-auto rounded-xl border bg-card-2 px-4 py-3 shadow-xl ${t.tone === 'error' ? 'border-down/50' : 'border-line-2'}`}>
          <p className={`text-sm font-medium ${t.tone === 'error' ? 'text-down' : 'text-ink'}`}>{t.title}</p>
          {t.body && <p className="mt-0.5 text-[13px] text-muted">{t.body}</p>}
        </div>
      ))}
    </div>
  )
}

// ---- Misc ------------------------------------------------------------------

export function Delta({ value, className = '' }: { value: number; className?: string }) {
  const cls = value > 0.0005 ? 'text-up' : value < -0.0005 ? 'text-down' : 'text-muted'
  const pct = value * 100
  const txt = `${Math.abs(pct) >= 1000 ? Math.round(pct).toLocaleString('en-US') : pct.toFixed(2)}%`
  return <span className={`font-mono num ${cls} ${className}`}>({pct > 0 ? '' : pct < 0 ? '−' : ''}{txt.replace('-', '')})</span>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-line-2 px-6 py-14 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mt-2 text-sm text-muted">{children}</div>}
    </div>
  )
}
