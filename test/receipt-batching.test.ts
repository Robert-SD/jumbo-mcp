/**
 * Receipt-detail batching and fan-out caps.
 *
 * The digest, receipt search and statiegeld summary resolve uploaded receipts
 * through aliased GraphQL batches instead of one request per receipt, and the
 * digest caps its per-term catalog searches. Mocked HTTP only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.JUMBO_TOKEN = "***";
process.env.JUMBO_TOKENS_FILE = "/nonexistent/jumbo-mcp/tokens.json";
delete process.env.JUMBO_REFRESH_TOKEN;
delete process.env.JUMBO_MCP_CACHE;

const { JumboClient } = await import("../src/client.js");

type Call = { op: string | undefined; body: any };
let calls: Call[] = [];

const op = (body: any) => (/(?:query|mutation)\s+(\w+)/.exec(body?.query || "") || [])[1];

function installFetch(handler: (body: any) => any): void {
  calls = [];
  (globalThis as any).fetch = async (_url: string, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ op: op(body), body });
    return handler(body);
  };
}
function json(data: any, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
  };
}
function receiptDoc(lines: string[]): string {
  return JSON.stringify({
    documents: [
      {
        documents: [
          {
            printSections: [
              {
                textObjects: [
                  {
                    textLines: lines.map((t) => ({ texts: [{ text: t }] })),
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}
const recent = (daysAgo = 1) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
const opsSeen = () => calls.map((c) => c.op);

function overview(count: number) {
  return json({
    data: {
      receiptOverview: {
        totalResults: count,
        pageSize: 25,
        currentPage: 0,
        receipts: Array.from({ length: count }, (_, i) => ({
          transactionId: `t${i}`,
          purchaseEndOn: recent(i + 1),
          receiptSource: "DIGITAL",
          store: { storeId: "s1", name: "Jumbo Test" },
          pointBalance: 1,
        })),
      },
    },
  });
}

function batchReply(variables: Record<string, string>, receiptFor: (id: string) => any) {
  const data: Record<string, any> = {};
  for (const key of Object.keys(variables)) {
    data[key.replace(/^transactionId/, "r")] = receiptFor(variables[key]);
  }
  return json({ data });
}

function receiptWith(lines: string[]) {
  return {
    receiptImage: { image: receiptDoc(lines), type: "json" },
    store: { storeId: "s1", name: "Jumbo Test" },
    purchaseEndOn: recent(1),
    receiptSource: "DIGITAL",
  };
}

test("digest: N receipts resolve in one aliased batch request, not one per receipt", async () => {
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return body.query.includes("page: 0")
          ? overview(3)
          : json({ data: { receiptOverview: { totalResults: 3, pageSize: 25, currentPage: 1, receipts: [] } } });
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, () =>
          receiptWith(["OMSCHRIJVING", "Halfvolle melk 2,19", "Totaal 2,19"])
        );
      case "PromoDigestSearch":
        return json({ data: { searchProducts: { count: 0, products: [] } } });
      case "PromoDigestCustomerPromotions":
        return json({ data: { getCustomerPromotions: [] } });
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const client = new JumboClient();
  const d = await client.getPromoDigest({ minTimes: 1 });

  assert.equal(d.scanned.receipts_scanned, 3);
  assert.equal(d.scanned.distinct_terms, 1);
  assert.deepEqual(d.not_matched, ["Halfvolle melk"]);

  const batchCalls = calls.filter((c) => c.op === "GetDigitalReceiptBatch");
  assert.equal(batchCalls.length, 1);
  assert.equal(calls.filter((c) => c.op === "GetDigitalReceipt").length, 0);

  const vars = batchCalls[0].body.variables;
  assert.deepEqual(Object.keys(vars).sort(), ["transactionId0", "transactionId1", "transactionId2"]);
  assert.deepEqual(
    ["transactionId0", "transactionId1", "transactionId2"].map((k) => vars[k]),
    ["t0", "t1", "t2"]
  );
  assert.ok(batchCalls[0].body.query.includes("r0: receipt(transactionId: $transactionId0)"));
  assert.ok(batchCalls[0].body.query.includes("r2: receipt(transactionId: $transactionId2)"));
});

test("digest: a repeated call is served from the receipt-detail cache", async () => {
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return body.query.includes("page: 0")
          ? overview(2)
          : json({ data: { receiptOverview: { totalResults: 2, pageSize: 25, currentPage: 1, receipts: [] } } });
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, () =>
          receiptWith(["OMSCHRIJVING", "Halfvolle melk 2,19", "Totaal 2,19"])
        );
      case "PromoDigestSearch":
        return json({ data: { searchProducts: { count: 0, products: [] } } });
      case "PromoDigestCustomerPromotions":
        return json({ data: { getCustomerPromotions: [] } });
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const client = new JumboClient();
  await client.getPromoDigest({ minTimes: 1 });
  const afterFirst = opsSeen().filter((o) => o === "GetDigitalReceiptBatch").length;
  const searchesAfterFirst = opsSeen().filter((o) => o === "PromoDigestSearch").length;
  assert.equal(afterFirst, 1);

  await client.getPromoDigest({ minTimes: 1 });
  assert.equal(opsSeen().filter((o) => o === "GetDigitalReceiptBatch").length, afterFirst);
  assert.equal(opsSeen().filter((o) => o === "PromoDigestSearch").length, searchesAfterFirst);
  // Live overview is never cached: it is the only op that repeats.
  assert.equal(opsSeen().filter((o) => o === "GetReceiptOverview").length, 4);
});

test("digest: an all-null batch is not cached (id forms must stay retryable)", async () => {
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return body.query.includes("page: 0")
          ? overview(1)
          : json({ data: { receiptOverview: { totalResults: 1, pageSize: 25, currentPage: 1, receipts: [] } } });
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, () => null);
      case "GetDigitalReceipt":
        return json({ data: { receipt: null } });
      case "PromoDigestCustomerPromotions":
        return json({ data: { getCustomerPromotions: [] } });
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const client = new JumboClient();
  const first = await client.getPromoDigest({ minTimes: 1 });
  const second = await client.getPromoDigest({ minTimes: 1 });
  assert.equal(first.scanned.distinct_terms, 0);
  assert.equal(second.scanned.distinct_terms, 0);
  assert.equal(opsSeen().filter((o) => o === "GetDigitalReceiptBatch").length, 2);
});

test("digest: frequent-term searches are capped at 40", async () => {
  const items = Array.from({ length: 45 }, (_, i) => `Product ${String(i).padStart(2, "0")}`);
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return body.query.includes("page: 0")
          ? overview(1)
          : json({ data: { receiptOverview: { totalResults: 1, pageSize: 25, currentPage: 1, receipts: [] } } });
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, () =>
          receiptWith([
            "OMSCHRIJVING",
            ...items.flatMap((line) => [line, "  2 X 1,99 3,98"]),
            "Totaal 179,10",
          ])
        );
      case "PromoDigestSearch":
        return json({ data: { searchProducts: { count: 0, products: [] } } });
      case "PromoDigestCustomerPromotions":
        return json({ data: { getCustomerPromotions: [] } });
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const realSetTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = ((fn: any) => {
    fn();
    return 0;
  }) as any;
  try {
    const client = new JumboClient();
    const d = await client.getPromoDigest({ minTimes: 2 });
    assert.equal(d.scanned.frequent_terms, 45);
    assert.equal(calls.filter((c) => c.op === "PromoDigestSearch").length, 40);
    assert.ok(d.notes.some((n) => n.includes("40 of 45 frequent term(s) searched")));
  } finally {
    (globalThis as any).setTimeout = realSetTimeout;
  }
});

test("searchReceipts: scans receipts through one batch request", async () => {
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return overview(3);
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, (id) =>
          receiptWith(
            id === "t1"
              ? ["OMSCHRIJVING", "Havermelk 1,29", "Totaal 1,29"]
              : ["OMSCHRIJVING", "Kaas 3,99", "Totaal 3,99"]
          )
        );
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const r = await new JumboClient().searchReceipts("havermelk", 10);
  assert.equal(r.receipts_scanned, 3);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].transaction_id, "t1");
  assert.deepEqual(r.matches[0].matched_items.map((i) => i.name), ["Havermelk"]);
  assert.equal(calls.filter((c) => c.op === "GetDigitalReceiptBatch").length, 1);
  assert.equal(calls.filter((c) => c.op === "GetDigitalReceipt").length, 0);
});

test("searchStores: limit caps returned stores while total_found stays the full count", async () => {
  const stores = Array.from({ length: 5 }, (_, i) => ({
    storeId: String(i + 1),
    name: `Jumbo ${i + 1}`,
    distance: "1.0",
    location: {
      address: { street: "Straat", houseNumber: "1", city: "Utrecht", postalCode: "3500AA" },
    },
    openingHours: {},
    facilities: { locationType: "SUPERMARKET" },
  }));
  installFetch((body) => {
    if (op(body) === "GetStoreList") {
      return json({ data: { storesByCoordinates: { stores, totalCount: 5 } } });
    }
    throw new Error("unexpected op " + op(body));
  });

  const client = new JumboClient();
  const limited = await client.searchStores({ latitude: 52.09, longitude: 5.12, limit: 2 });
  assert.equal(limited.stores.length, 2);
  assert.equal(limited.total_found, 5);

  const byDefault = await client.searchStores({ latitude: 52.09, longitude: 5.12 });
  assert.equal(byDefault.stores.length, 5);

  installFetch((body) => {
    if (op(body) === "GetStoreList") {
      const lots = Array.from({ length: 25 }, (_, i) => ({ ...stores[0], storeId: String(i) }));
      return json({ data: { storesByCoordinates: { stores: lots, totalCount: 25 } } });
    }
    throw new Error("unexpected op " + op(body));
  });
  const capped = await new JumboClient().searchStores({ latitude: 52.09, longitude: 5.12 });
  assert.equal(capped.stores.length, 20);
  assert.equal(capped.total_found, 25);
});

test("digest: an unknown storage-key form is learned once, then re-batched", async () => {
  const keys = ["a1-uid-1.json", "a2-uid-2.json", "a3-uid-3.json"];
  const stems = keys.map((k) => k.replace(/\.json$/, ""));
  const lines = ["OMSCHRIJVING", "Melk 2,19", "Totaal 2,19"];
  installFetch((body) => {
    switch (op(body)) {
      case "GetReceiptOverview":
        return body.query.includes("page: 0")
          ? json({
              data: {
                receiptOverview: {
                  totalResults: 3,
                  pageSize: 25,
                  currentPage: 0,
                  receipts: keys.map((k, i) => ({
                    transactionId: k,
                    purchaseEndOn: recent(i + 1),
                    receiptSource: "DIGITAL",
                    store: { storeId: "s1", name: "Jumbo Test" },
                    pointBalance: 1,
                  })),
                },
              },
            })
          : json({ data: { receiptOverview: { totalResults: 3, pageSize: 25, currentPage: 1, receipts: [] } } });
      case "GetDigitalReceiptBatch":
        return batchReply(body.variables, (id) => (stems.includes(id) ? receiptWith(lines) : null));
      case "GetDigitalReceipt":
        return json({
          data: {
            receipt: stems.includes(body.variables?.transactionId) ? receiptWith(lines) : null,
          },
        });
      case "PromoDigestSearch":
        return json({ data: { searchProducts: { count: 0, products: [] } } });
      case "PromoDigestCustomerPromotions":
        return json({ data: { getCustomerPromotions: [] } });
      default:
        throw new Error("unexpected op " + op(body));
    }
  });

  const d = await new JumboClient().getPromoDigest({ minTimes: 1 });
  assert.equal(d.scanned.distinct_terms, 1);
  // 1 raw-form batch (miss) + 2 single probes to learn the stem + 1 re-batch of the rest.
  assert.equal(calls.filter((c) => c.op === "GetDigitalReceiptBatch").length, 2);
  assert.equal(calls.filter((c) => c.op === "GetDigitalReceipt").length, 2);
  const rebatch = calls.filter((c) => c.op === "GetDigitalReceiptBatch")[1];
  assert.deepEqual(
    [rebatch.body.variables.transactionId0, rebatch.body.variables.transactionId1],
    [stems[1], stems[2]]
  );
});
