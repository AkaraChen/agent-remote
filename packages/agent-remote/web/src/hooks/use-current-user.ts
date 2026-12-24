import { useQuery } from "@tanstack/react-query";
import { getApiClient, queryKeys } from "@/api";

export function useCurrentUser() {
  return useQuery({
    queryKey: queryKeys.me,
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      const res = await getApiClient().api.me.$get();
      if (res.status === 401 || res.status === 403) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`Failed to fetch current user (${res.status})`);
      }
      return await res.json();
    },
  });
}
