import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { uploadMedia } from "../../src/db/object-storage";

/** Keys in the stand-in file store. */
export const files = new Set<string>();
export const putFile = (key: string) => uploadMedia({ key, body: Buffer.from("x"), contentType: "image/png" });

let refuseFile: (key: string) => boolean = () => false;
/** Makes the store refuse requests whose key or folder matches. */
export function refuseFiles(matches: (key: string) => boolean): void {
  refuseFile = matches;
}

/** Few results per page, so that paging is used. */
const LIST_PAGE = 2;

const store = createServer((req, res) => {
  const url = new URL(req.url!, "http://store");
  const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
  const prefix = url.searchParams.get("prefix") ?? "";
  req.resume().on("end", () => {
    if (refuseFile(key || prefix)) return res.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    if (req.method === "PUT") files.add(key);
    if (req.method === "DELETE") files.delete(key);
    if (req.method !== "GET") return res.writeHead(200).end();

    const delimiter = url.searchParams.get("delimiter");
    const toEntry = (file: string) => {
      const end = delimiter ? file.indexOf(delimiter, prefix.length) : -1;
      return end < 0 ? `<Contents><Key>${file}</Key></Contents>` : `<CommonPrefixes><Prefix>${file.slice(0, end + 1)}</Prefix></CommonPrefixes>`;
    };
    const entries = [...new Set([...files].filter((file) => file.startsWith(prefix)).sort().map(toEntry))];
    // Like the real one: the next page starts after the last entry, also when entries were deleted in between.
    const after = url.searchParams.get("continuation-token");
    const rest = after ? entries.filter((entry) => entry > Buffer.from(after, "hex").toString()) : entries;
    const page = rest.slice(0, LIST_PAGE);
    const hasMore = rest.length > LIST_PAGE;
    const next = hasMore
      ? `<NextContinuationToken>${Buffer.from(page[page.length - 1]).toString("hex")}</NextContinuationToken>`
      : "";
    res.writeHead(200, { "Content-Type": "application/xml" });
    res.end(`<ListBucketResult><IsTruncated>${hasMore}</IsTruncated>${next}${page.join("")}</ListBucketResult>`);
  });
});

/** Requests the stand-in search server got. */
export const searchCalls: Array<{ path: string; body: string }> = [];
/** What a search for all documents of an index returns. */
export const indexed: Record<string, Array<{ _id: string; _source: Record<string, string> }>> = {};

const searchServer = createServer((req, res) => {
  let body = "";
  req.on("data", (part) => (body += part)).on("end", () => {
    searchCalls.push({ path: req.url!, body });
    const index = /^\/(\w+)\/_search/.exec(req.url!)?.[1];
    res.writeHead(200, { "Content-Type": "application/json", "X-Elastic-Product": "Elasticsearch" });
    const hits = index ? (indexed[index] ?? []) : [];
    res.end(JSON.stringify({ deleted: 1, _scroll_id: "s", hits: { total: { value: hits.length, relation: "eq" }, hits } }));
  });
});

const address = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

export async function startStores(): Promise<void> {
  for (const server of [store, searchServer]) await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  process.env.MEDIA_S3_ENDPOINT = address(store);
  process.env.MEDIA_S3_ACCESS_KEY = "test";
  process.env.MEDIA_S3_SECRET_KEY = "test";
  process.env.ELASTICSEARCH_URL = address(searchServer);
}

export function stopStores(): void {
  for (const server of [store, searchServer]) {
    server.closeAllConnections();
    server.close();
  }
}
