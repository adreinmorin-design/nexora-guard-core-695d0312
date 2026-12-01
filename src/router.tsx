import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { currentCspNonce } from "./lib/csp-nonce";

export const getRouter = () => {
  const queryClient = new QueryClient();
  const nonce = currentCspNonce();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
    // Inline hydration scripts carry this response's CSP nonce (server only).
    ...(nonce ? { ssr: { nonce } } : {}),
  });

  return router;
};
