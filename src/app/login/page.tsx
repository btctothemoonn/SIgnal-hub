import type { Metadata } from "next";
import { normalizeAdminNextPath } from "@/lib/admin-auth";
import { LoginForm } from "./login-form";
import { SignalLogo, SignalWordmark } from "@/components/signal-logo";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in | Signal Hub",
};

type LoginPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = searchParams ? await searchParams : {};
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  const rawError = Array.isArray(params.error) ? params.error[0] : params.error;
  const nextPath = normalizeAdminNextPath(rawNext);
  const error =
    rawError === "config"
      ? "Admin login is not configured."
      : rawError === "invalid"
        ? "Invalid password."
        : null;

  return (
    <main data-login-workspace className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6">
      <section className="mx-auto flex min-h-[calc(100vh-4rem)] w-full max-w-sm flex-col justify-center">
        <div className="rounded-xl bg-workspace-surface p-6 shadow-[0_24px_60px_-40px_rgba(0,0,0,0.6)] sm:p-7">
          <div className="mb-6 flex items-center gap-3">
            <SignalLogo className="h-11 w-11" />
            <div className="min-w-0">
              <h1 className="text-xl leading-tight">
                <span aria-hidden="true"><SignalWordmark /></span>
                <span className="sr-only">Signal Hub</span>
              </h1>
              <p className="mt-0.5 text-sm text-muted">Admin access</p>
            </div>
          </div>
          <LoginForm error={error} nextPath={nextPath} />
        </div>
      </section>
    </main>
  );
}
