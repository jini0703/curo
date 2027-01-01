import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { AlertCircle, Download, RefreshCw, Trash2 } from "lucide-react";
import {
  deleteConversation,
  getConversation,
  listConversations,
  listLoginHistory,
} from "@/lib/curo/chat.functions";
import { CONVERSATIONS_QUERY_KEY, invalidateConversationsCache } from "@/lib/curo/query-keys";
import { formatUserAgent } from "@/lib/curo/auth-utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export const Route = createFileRoute("/_authenticated/history")({
  head: () => ({
    meta: [{ title: "CURO — Your history" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: HistoryPage,
});

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

function HistoryPage() {
  const qc = useQueryClient();
  const list = useServerFn(listConversations);
  const del = useServerFn(deleteConversation);
  const get = useServerFn(getConversation);
  const logins = useServerFn(listLoginHistory);
  const navigate = useNavigate();

  const [pendingDelete, setPendingDelete] = useState<{ id: string; title: string } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);

  const conv = useQuery({ queryKey: CONVERSATIONS_QUERY_KEY, queryFn: () => list() });
  const logs = useQuery({ queryKey: ["logins"], queryFn: () => logins() });

  const confirmDelete = async () => {
    if (!pendingDelete || deletingId) return;
    const { id } = pendingDelete;
    setDeletingId(id);
    try {
      await del({ data: { id } });
      await invalidateConversationsCache(qc);
      toast.success("Conversation deleted");
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Could not delete conversation");
    } finally {
      setDeletingId(null);
      setPendingDelete(null);
    }
  };

  const onExport = async (id: string, title: string) => {
    if (exportingId) return;
    setExportingId(id);
    try {
      const res = await get({ data: { id } });
      const lines = res.messages.map(
        (m) => `[${formatDate(m.created_at)}] ${m.role.toUpperCase()}: ${m.content}`,
      );
      const blob = new Blob([`CURO — ${title}\n\n${lines.join("\n\n")}`], {
        type: "text/plain;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `curo-${id.slice(0, 8)}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Export failed");
    } finally {
      setExportingId(null);
    }
  };

  const conversations = conv.data?.conversations ?? [];
  const loginRows = logs.data?.logins ?? [];

  return (
    <main className="mx-auto max-w-6xl px-5 sm:px-6 py-8 sm:py-10">
      <h1 className="font-display text-3xl sm:text-4xl font-bold">Your conversations</h1>
      <p className="text-white/75 mt-2">Resume, replay, export, or delete past chats.</p>

      <section className="mt-7 sm:mt-8 grid gap-3" aria-label="Saved conversations">
        {conv.isLoading && (
          <div className="glass rounded-2xl p-6 text-white/70 text-sm">
            Loading your conversations…
          </div>
        )}

        {conv.isError && (
          <div
            role="alert"
            className="glass rounded-2xl p-6 border border-rose-400/40 bg-rose-950/50 flex flex-wrap items-center justify-between gap-4"
          >
            <div className="flex items-center gap-3 text-sm text-rose-100">
              <AlertCircle className="size-5 shrink-0 text-rose-300" />
              <span>
                {conv.error instanceof Error
                  ? conv.error.message
                  : "Could not load your conversations."}
              </span>
            </div>
            <button
              type="button"
              onClick={() => conv.refetch()}
              className="inline-flex items-center gap-1.5 rounded-full glass px-4 py-1.5 text-xs text-white hover:bg-white/10"
            >
              <RefreshCw className="size-3.5" /> Retry
            </button>
          </div>
        )}

        {!conv.isLoading && !conv.isError && conversations.length === 0 && (
          <div className="glass rounded-3xl p-8 text-center">
            <p className="text-white/75">No conversations yet.</p>
            <button
              type="button"
              onClick={() => navigate({ to: "/home" })}
              className="mt-4 rounded-full gradient-curo px-5 py-2 text-white text-sm font-medium shadow-glow"
            >
              Start one
            </button>
          </div>
        )}

        {conversations.map((c) => (
          <article
            key={c.id}
            className="glass rounded-2xl p-4 flex flex-col gap-3 hover:bg-white/5 transition"
          >
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
              <div className="flex items-center gap-3 flex-1 min-w-0">
                <div
                  aria-hidden="true"
                  className="size-10 rounded-2xl gradient-curo flex items-center justify-center text-sm font-bold shrink-0"
                >
                  {c.robot === "aria" ? "A" : "L"}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-medium flex flex-wrap items-center gap-2">
                    <span className="truncate">{c.title ?? "Untitled"}</span>
                    {typeof c.score === "number" && (
                      <span className="text-[10px] uppercase tracking-wider rounded-full px-2 py-0.5 gradient-curo text-white shrink-0">
                        {c.score}/100
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-white/65 mt-0.5">
                    {c.mode} · {formatDate(c.started_at)}
                    {c.duration_s
                      ? ` · ${Math.floor(c.duration_s / 60)}m ${c.duration_s % 60}s`
                      : ""}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                <Link
                  to="/chat/$conversationId"
                  params={{ conversationId: c.id }}
                  className="rounded-full glass px-3.5 py-1.5 text-xs font-medium hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
                >
                  Resume
                </Link>
                <button
                  type="button"
                  disabled={exportingId === c.id}
                  onClick={() => onExport(c.id, c.title ?? "chat")}
                  aria-label={`Export ${c.title ?? "conversation"}`}
                  className="rounded-full glass p-2 hover:bg-white/10 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-300/80"
                  title="Export transcript"
                >
                  <Download className="size-4" />
                </button>
                <button
                  type="button"
                  disabled={deletingId === c.id}
                  onClick={() =>
                    setPendingDelete({ id: c.id, title: c.title ?? "this conversation" })
                  }
                  aria-label={`Delete ${c.title ?? "conversation"}`}
                  className="rounded-full glass p-2 hover:bg-red-500/30 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300/80"
                  title="Delete conversation"
                >
                  <Trash2 className="size-4" />
                </button>
              </div>
            </div>
            {c.summary && (
              <div className="text-sm text-white/75 whitespace-pre-wrap border-t border-white/10 pt-3">
                {c.summary}
              </div>
            )}
          </article>
        ))}
      </section>

      <section className="mt-12" aria-label="Recent sign-ins">
        <h2 className="font-display text-xl mb-3">Recent sign-ins</h2>
        <div className="glass rounded-2xl divide-y divide-white/10">
          {logs.isLoading && <div className="p-4 text-white/65 text-sm">Loading…</div>}
          {logs.isError && (
            <div className="p-4 text-rose-200 text-sm flex items-center justify-between gap-3">
              <span>Could not load sign-in history.</span>
              <button
                type="button"
                onClick={() => logs.refetch()}
                className="rounded-full glass px-3 py-1 text-xs text-white hover:bg-white/10"
              >
                Retry
              </button>
            </div>
          )}
          {!logs.isLoading && !logs.isError && loginRows.length === 0 && (
            <div className="p-4 text-white/65 text-sm">No sign-ins recorded yet.</div>
          )}
          {loginRows.map((l) => (
            <div
              key={l.id}
              className="p-3.5 text-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1"
            >
              <span>{formatDate(l.signed_in_at)}</span>
              <span
                className="text-xs text-white/60 truncate max-w-full sm:max-w-[55%]"
                title={l.user_agent ?? undefined}
              >
                {formatUserAgent(l.user_agent)}
              </span>
            </div>
          ))}
        </div>
      </section>

      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !deletingId) setPendingDelete(null);
        }}
      >
        <AlertDialogContent className="glass-strong border border-white/15 text-white rounded-3xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-display">Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription className="text-white/75">
              This will permanently delete “{pendingDelete?.title}” and all of its messages. This
              action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={Boolean(deletingId)}
              className="rounded-full glass border-white/15 text-white hover:bg-white/10 hover:text-white"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={Boolean(deletingId)}
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
              className="rounded-full bg-red-500 hover:bg-red-600 text-white"
            >
              {deletingId ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
}
