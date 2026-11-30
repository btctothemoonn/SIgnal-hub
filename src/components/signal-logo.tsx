export function SignalLogo({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
      data-signal-logo
      className={`shrink-0 ${className}`}
    >
      <rect width="32" height="32" rx="9" className="fill-brand" />
      <path
        d="M6.5 17.5h4.2l2.6-6.5 4.1 11 3-8.2 1.6 3.7h3.5"
        fill="none"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-brand-contrast"
      />
    </svg>
  );
}

export function SignalWordmark({ className = "" }: { className?: string }) {
  return (
    <span
      className={`truncate font-extrabold tracking-tight text-foreground ${className}`}
    >
      Signal<span className="text-accent">Hub</span>
    </span>
  );
}
