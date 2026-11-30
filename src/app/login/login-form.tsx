type LoginFormProps = {
  error: string | null;
  nextPath: string;
};

export function LoginForm({ error, nextPath }: LoginFormProps) {
  return (
    <form action="/api/login" method="post" className="flex flex-col gap-4">
      <input name="next" type="hidden" value={nextPath} />
      <div className="flex flex-col gap-2">
        <label htmlFor="password" className="text-xs font-semibold text-muted">
          Admin password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          className="h-12 rounded-md border border-workspace-line-strong bg-workspace-surface-raised px-4 text-base text-foreground outline-none transition-colors placeholder:text-muted focus:border-accent/60 focus:bg-workspace-surface"
        />
      </div>

      {error ? (
        <p className="rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        className="inline-flex h-12 items-center justify-center rounded-full bg-brand px-4 text-sm font-extrabold text-brand-contrast transition-[opacity,transform] hover:opacity-90 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
      >
        Sign in
      </button>
    </form>
  );
}
