"use client";

import { Search, X } from "lucide-react";

export function SymbolSearchInput({
  value,
  onChange,
  placeholder = "搜索币种...",
  ariaLabel = "搜索币种",
  matchSummary,
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  matchSummary?: string | null;
  className?: string;
}) {
  const hasQuery = value.trim().length > 0;
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <div className="relative min-w-0 flex-1 sm:w-56 sm:flex-none">
        <Search
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted"
        />
        <input
          type="text"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && value) {
              event.preventDefault();
              onChange("");
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          data-symbol-search
          className="h-9 w-full rounded-full border border-line bg-workspace-surface pl-8 pr-7 text-base text-foreground placeholder:text-muted focus:border-accent focus:outline-none sm:h-8 sm:text-xs"
        />
        {value ? (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => onChange("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted hover:text-foreground"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      {hasQuery && matchSummary ? (
        <span data-symbol-search-summary className="text-xs font-medium text-muted">
          {matchSummary}
        </span>
      ) : null}
    </div>
  );
}
