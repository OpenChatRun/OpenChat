import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

const again = new WeakSet<Query>();

/**
 * Has each of these queries that is still loading for the first time read once more when it ends. Its answer may be
 * from before what just happened, and `invalidateQueries` does nothing then: a query without data keeps its request.
 */
export function rereadLoading(client: QueryClient, queryKey: QueryKey) {
  for (const query of client.getQueryCache().findAll({ queryKey })) {
    if (query.state.data !== undefined || query.state.fetchStatus === 'idle' || again.has(query)) continue;
    again.add(query);
    // It joins the request under way, and ends once the answer is stored.
    void query.fetch().then(
      () => {
        again.delete(query);
        void client.invalidateQueries({ queryKey: query.queryKey, exact: true });
      },
      () => again.delete(query),
    );
  }
}

/** Reads these queries again, whether or not they have loaded yet. */
export function refresh(client: QueryClient, queryKey: QueryKey) {
  rereadLoading(client, queryKey);
  void client.invalidateQueries({ queryKey });
}
