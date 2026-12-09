export interface SegmentedOption<T extends string> {
  value: T
  label: string
  count?: number | string | null
}

interface SegmentedProps<T extends string> {
  value: T
  options: Array<SegmentedOption<T>>
  onChange: (value: T) => void
  ariaLabel?: string
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: SegmentedProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="inline-flex max-w-full flex-wrap gap-0.5 rounded-xl border border-line/60 bg-lift/90 p-[3px]"
    >
      {options.map((option) => {
        const on = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(option.value)}
            className={`inline-flex min-h-8 items-center rounded-[9px] px-3 text-[13px] whitespace-nowrap transition-[background-color,color,box-shadow,transform] duration-150 active:scale-[0.97] ${
              on
                ? 'bg-panel font-medium text-ink shadow-sm ring-1 ring-line/60'
                : 'text-muted hover:text-ink'
            }`}
          >
            {option.label}
            {option.count != null && option.count !== '' ? (
              <span className={`ml-1.5 tabular-nums ${on ? 'text-brand' : 'text-muted/75'}`}>
                {option.count}
              </span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}
