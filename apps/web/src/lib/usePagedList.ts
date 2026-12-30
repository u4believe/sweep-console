import { useEffect, useState } from "react";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:4000";
const PAGE_SIZE = 10;

interface Page<T> {
  data: T[];
  page: number;
  pages: number;
  total: number;
}

/**
 * A list the API serves a page at a time, newest first.
 *
 * `path` includes its own query string; changing it goes back to page one.
 * `summary` is what the API adds beside page one: totals and counts for the
 * whole list, which a page of ten cannot give.
 */
export function usePagedList<T, Summary = object>(path: string, failure: string) {
  const [asked, setAsked] = useState({ path, page: 1 });
  const page = asked.path === path ? asked.page : 1;
  const [shown, setShown] = useState<(Page<T> & { path: string }) | null>(null);
  const [summary, setSummary] = useState<Partial<Summary> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    // A slow answer for a page already left must not replace the current one.
    let alive = true;
    setLoading(true);
    setError("");
    const query = `limit=${PAGE_SIZE}&page=${page}${page === 1 ? "&summary=1" : ""}`;
    fetch(`${API_URL}${path}${path.includes("?") ? "&" : "?"}${query}`, { credentials: "include" })
      .catch(() => { throw new Error("Could not reach the API server"); })
      .then((r) => r.json().catch(() => ({})) as Promise<Partial<Page<T>> & { error?: { message?: string } }>)
      .then((json) => {
        if (!alive) return;
        if (!json.data) throw new Error(json.error?.message ?? failure);
        const { data, page: at = 1, pages = 1, total = data.length } = json;
        setShown({ path, data, page: at, pages, total });
        if (page === 1) setSummary(json as unknown as Partial<Summary>);
      })
      .catch((e: Error) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, page, failure]);

  // The last page stays up while the next one loads; another tab's never does.
  const current = shown?.path === path ? shown : null;
  return {
    rows: current?.data ?? null,
    summary,
    /** Only when there is nothing to show; otherwise the pager reports it. */
    error: current ? "" : error,
    pager: {
      page: current?.page ?? 1,
      pages: current?.pages ?? 1,
      total: current?.total ?? 0,
      pageSize: PAGE_SIZE,
      loading,
      error,
      onPage: (n: number) => setAsked({ path, page: n }),
    },
  };
}
