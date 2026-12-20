/**
 * Fetches a development asset from this server's own origin, without following redirects. A
 * redirect from the asset URL refuses the fetch instead of sending the board to another origin.
 */
export function fetchOwnAsset(url: URL): Promise<Response> {
  return fetch(url, { redirect: "error" });
}
