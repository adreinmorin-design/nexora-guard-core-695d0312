import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";
import { isNavItemActive, visibleNav } from "./nav";
import { Menu, ShieldCheck, X } from "lucide-react";

export function AppShell({
  children,
  org,
  roles,
  email,
}: {
  children: ReactNode;
  org?: string | undefined;
  roles?: string[] | undefined;
  email?: string | null | undefined;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const groups = useMemo(() => visibleNav(roles), [roles]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  async function signOut() {
    await queryClient.cancelQueries();
    queryClient.clear();
    await supabase.auth.signOut();
    navigate({ to: "/auth", search: { next: "/overview" }, replace: true });
  }

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[15rem_1fr]">
      {open ? (
        <button
          type="button"
          aria-label="Close navigation"
          className="fixed inset-0 z-30 bg-background/70 backdrop-blur-sm lg:hidden"
          onClick={() => setOpen(false)}
        />
      ) : null}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 w-64 max-w-[85vw] overflow-y-auto border-r border-border bg-surface lg:sticky lg:top-0 lg:block lg:h-screen lg:w-auto lg:max-w-none",
          open ? "block" : "hidden",
        )}
      >
        <div className="flex items-center gap-2.5 border-b border-border px-5 py-5">
          <div className="grid h-7 w-7 place-items-center rounded-md border border-primary/35 bg-primary/10">
            <ShieldCheck className="h-4 w-4 text-primary" />
          </div>
          <div>
            <div className="font-display text-sm font-semibold tracking-[0.2em]">NEXORA</div>
            <div className="text-[10px] text-muted-foreground">AI control plane</div>
          </div>
        </div>

        <nav className="space-y-5 px-3 py-4" aria-label="Console">
          {groups.map((group) => (
            <div key={group.group}>
              <div className="px-3 pb-1.5 text-[10px] font-medium tracking-[0.14em] text-muted-foreground/75 uppercase">
                {group.group}
              </div>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const active = isNavItemActive(item, pathname);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "block rounded-md px-3 py-1.5 text-sm transition-colors",
                        active
                          ? "bg-primary/10 font-medium text-primary"
                          : "text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>

      <div className="flex min-h-screen min-w-0 flex-col">
        <header className="sticky top-0 z-30 flex min-h-14 items-center justify-between gap-3 border-b border-border bg-background/90 px-4 backdrop-blur lg:px-7">
          <div className="flex min-w-0 items-center gap-3">
            <button
              onClick={() => setOpen((value) => !value)}
              aria-label="Toggle navigation"
              aria-expanded={open}
              className="rounded-md border border-border p-1.5 text-muted-foreground lg:hidden"
            >
              {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{org ?? "Loading workspace…"}</div>
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-primary" />
                Protected
                {roles?.length ? (
                  <span className="hidden sm:inline">· {roles[0]?.replaceAll("_", " ")}</span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="hidden max-w-56 truncate text-xs text-muted-foreground md:inline">
              {email}
            </span>
            <button
              onClick={signOut}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              Sign out
            </button>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 lg:px-7 lg:py-7">{children}</main>
      </div>
    </div>
  );
}
