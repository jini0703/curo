import type { QueryClient } from "@tanstack/react-query";

export const CONVERSATIONS_QUERY_KEY = ["conversations"] as const;

/**
 * Marks the conversations list cache stale and refreshes any existing cached
 * entry (including inactive queries when `/history` is unmounted), so newly
 * created, ended, or deleted sessions appear immediately when navigating to
 * `/history`.
 */
export function invalidateConversationsCache(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    queryKey: CONVERSATIONS_QUERY_KEY,
    refetchType: "all",
  });
}
