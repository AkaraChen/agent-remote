import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, type RouterHistory } from "@tanstack/react-router";
import { createAppRouter } from "@/router";

export function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });
}

export function App({
  history,
  queryClient: externalQueryClient,
}: {
  history?: RouterHistory;
  queryClient?: QueryClient;
}) {
  const [queryClient] = React.useState(() => externalQueryClient ?? createAppQueryClient());
  const [router] = React.useState(() => createAppRouter(history));

  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
