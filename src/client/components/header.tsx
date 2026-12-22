import type { ReactNode } from "react";

const pages = { Server: { href: "/", subtitle: "NPU server" }, Models: { href: "/models", subtitle: "Model catalog" }, Dictation: { href: "/dictation", subtitle: "Live dictation" } };

export function Header({ page, children }: { page: keyof typeof pages; children?: ReactNode }) {
  return <header className="flex flex-wrap items-center gap-5 border-b border-line px-4 py-4 sm:px-7">
    <h1 className="text-lg font-semibold">FastFlowLM <span className="ml-2 text-sm font-normal text-muted">{pages[page].subtitle}</span></h1>
    <nav aria-label="Dashboard" className="flex gap-4">
      {(Object.keys(pages) as (keyof typeof pages)[]).map(name => <a key={name} href={pages[name].href} aria-current={page === name ? "page" : undefined} className={page === name ? "underline underline-offset-4" : "text-muted no-underline"}>{name}</a>)}
    </nav>
    {children}
  </header>;
}
