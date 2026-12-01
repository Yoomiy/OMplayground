import { createRealtimeRefresh } from "@/lib/realtimeRefresh";
import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { respondToFriendRequest } from "@/lib/friendsApi";
import type { FriendshipRow } from "@/hooks/useFriendships";

/**
 * Tracks the most recent incoming pending friend request for the current user.
 */
export function usePendingFriendRequest(userId: string | undefined) {
  const [request, setRequest] = useState<FriendshipRow | null>(null);

  useEffect(() => {
    if (!userId) {
      setRequest(null);
      return;
    }

    let cancelled = false;

    const recovery = createRealtimeRefresh("friend-requests", async () => {
      const { data, error } = await supabase
        .from("friendships")
        .select("id, requester_id, addressee_id, status, created_at, updated_at")
        .eq("addressee_id", userId)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1);
      if (cancelled || error) return false;
      const row = (data?.[0] as FriendshipRow | undefined) ?? null;
      setRequest(row);
    });

    recovery.subscribe(() => supabase
      .channel(`friend-requests:${userId}`)
      .on("postgres_changes", {
        event: "*", schema: "public", table: "friendships", filter: `addressee_id=eq.${userId}`,
      }, recovery.refresh)
    );

    return () => {
      cancelled = true;
      recovery.dispose();
    };
  }, [userId]);

  const accept = useCallback(async () => {
    if (!request) return;
    await respondToFriendRequest(request.id, true);
    setRequest(null);
  }, [request]);

  const decline = useCallback(async () => {
    if (!request) return;
    await respondToFriendRequest(request.id, false);
    setRequest(null);
  }, [request]);

  return { request, accept, decline };
}
