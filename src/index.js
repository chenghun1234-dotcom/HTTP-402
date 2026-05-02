const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

const PAYMENT_HASH_HEADER = "x-payment-hash";
const PAYMENT_CHALLENGE_HEADER = "x-payment-challenge";

const PRODUCT_CATALOG = {
  "whale-flows": {
    id: "whale-flows",
    description: "Deterministic summary of notable XRP account activity.",
    priceDrops: "1000",
    buildPayload: ({ url }) => buildWhaleFlowsPayload(url)
  },
  "agent-reputation": {
    id: "agent-reputation",
    description: "Rule-based trust score for a wallet or agent identifier.",
    priceDrops: "1500",
    buildPayload: ({ url }) => buildAgentReputationPayload(url)
  },
  "routing-hints": {
    id: "routing-hints",
    description: "Deterministic route preferences for an agent market or payment flow.",
    priceDrops: "750",
    buildPayload: ({ url }) => buildRoutingHintsPayload(url)
  }
};

export default {
  async fetch(request, env, ctx) {
    try {
      return await routeRequest(request, env, ctx);
    } catch (error) {
      return json(
        {
          error: "internal_error",
          message: error instanceof Error ? error.message : "Unknown error"
        },
        500
      );
    }
  }
};

async function routeRequest(request, env, ctx) {
  const url = new URL(request.url);

  if (request.method !== "GET") {
    return json({ error: "method_not_allowed" }, 405);
  }

  if (url.pathname === "/" || url.pathname === "/catalog") {
    return json({
      service: "xrp-agent-tollgate",
      payment_asset: "XRP",
      products: Object.values(PRODUCT_CATALOG).map(({ id, description }) => ({
        id,
        description,
        price_drops: getProductPriceDrops(PRODUCT_CATALOG[id], env),
        href: `/feed/${id}`
      }))
    });
  }

  if (!url.pathname.startsWith("/feed/")) {
    return json({ error: "not_found" }, 404);
  }

  const productId = url.pathname.slice("/feed/".length);
  const product = PRODUCT_CATALOG[productId];

  if (!product) {
    return json({ error: "unknown_product", productId }, 404);
  }

  const paymentHash = request.headers.get(PAYMENT_HASH_HEADER);
  const challengeId = request.headers.get(PAYMENT_CHALLENGE_HEADER);

  if (!paymentHash || !challengeId) {
    return await issuePaymentChallenge(product, env);
  }

  const verification = await verifyPaidAccess({
    paymentHash,
    challengeId,
    productId,
    env
  });

  if (!verification.ok) {
    return json(
      {
        error: "payment_invalid",
        reason: verification.reason
      },
      403
    );
  }

  ctx.waitUntil(markPaymentUsed(env, paymentHash, challengeId, productId));

  const payload = product.buildPayload({ url });

  return json({
    product: product.id,
    paid_with: paymentHash,
    settled_amount_drops: verification.settledAmountDrops,
    data: payload
  }, 200, {
    "x-product-id": product.id,
    "x-price-drops": getProductPriceDrops(product, env)
  });
}

async function issuePaymentChallenge(product, env) {
  const challengeId = crypto.randomUUID();
  const ttlSeconds = getChallengeTtlSeconds(env);
  const priceDrops = getProductPriceDrops(product, env);
  const challengeKey = challengeStorageKey(challengeId);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  await env.PAYMENT_CACHE.put(
    challengeKey,
    JSON.stringify({
      productId: product.id,
      priceDrops,
      expiresAt
    }),
    { expirationTtl: ttlSeconds }
  );

  return json(
    {
      error: "payment_required",
      asset: "XRP",
      pay_to: env.XRP_DESTINATION,
      amount_drops: priceDrops,
      challenge_id: challengeId,
      expires_at: expiresAt,
      settlement_hint: "Include the challenge ID as an XRPL memo and resend with payment headers."
    },
    402,
    {
      "x-pay-to": env.XRP_DESTINATION,
      "x-amount-drops": priceDrops,
      "x-payment-challenge": challengeId,
      "x-payment-network": "xrpl-mainnet"
    }
  );
}

async function verifyPaidAccess({ paymentHash, challengeId, productId, env }) {
  const usedPaymentKey = paymentStorageKey(paymentHash);
  const existing = await env.PAYMENT_CACHE.get(usedPaymentKey);

  if (existing) {
    return { ok: false, reason: "payment_hash_already_spent" };
  }

  const challengeRaw = await env.PAYMENT_CACHE.get(challengeStorageKey(challengeId));
  if (!challengeRaw) {
    return { ok: false, reason: "challenge_missing_or_expired" };
  }

  const challenge = JSON.parse(challengeRaw);
  if (challenge.productId !== productId) {
    return { ok: false, reason: "challenge_product_mismatch" };
  }

  const tx = await fetchTransaction(env, paymentHash);

  if (!tx.validated) {
    return { ok: false, reason: "transaction_not_validated" };
  }

  if (tx.meta?.TransactionResult !== "tesSUCCESS") {
    return { ok: false, reason: "transaction_failed" };
  }

  const amountDrops = extractDeliveredAmountDrops(tx);
  if (!amountDrops) {
    return { ok: false, reason: "non_xrp_or_missing_amount" };
  }

  if (BigInt(amountDrops) < BigInt(challenge.priceDrops)) {
    return { ok: false, reason: "amount_below_price" };
  }

  if (tx.tx_json?.Destination !== env.XRP_DESTINATION) {
    return { ok: false, reason: "destination_mismatch" };
  }

  const memoValues = extractMemoStrings(tx.tx_json?.Memos);
  if (!memoValues.includes(challengeId)) {
    return { ok: false, reason: "challenge_memo_missing" };
  }

  return {
    ok: true,
    settledAmountDrops: amountDrops
  };
}

async function fetchTransaction(env, hash) {
  const rpcResponse = await fetch(env.XRP_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: "tx",
      params: [
        {
          transaction: hash,
          binary: false
        }
      ]
    })
  });

  if (!rpcResponse.ok) {
    throw new Error(`XRPL RPC returned ${rpcResponse.status}`);
  }

  const rpcPayload = await rpcResponse.json();
  const result = rpcPayload?.result;

  if (!result || result.error) {
    throw new Error(result?.error_message || result?.error || "Unable to read XRPL transaction");
  }

  return result;
}

async function markPaymentUsed(env, paymentHash, challengeId, productId) {
  await env.PAYMENT_CACHE.put(
    paymentStorageKey(paymentHash),
    JSON.stringify({
      challengeId,
      productId,
      usedAt: new Date().toISOString()
    }),
    { expirationTtl: 60 * 60 * 24 * 30 }
  );
}

function extractDeliveredAmountDrops(tx) {
  const delivered = tx.meta?.delivered_amount;
  if (typeof delivered === "string") {
    return delivered;
  }

  const amount = tx.tx_json?.Amount;
  return typeof amount === "string" ? amount : null;
}

function extractMemoStrings(memos = []) {
  return memos
    .map((entry) => entry?.Memo?.MemoData)
    .filter(Boolean)
    .map(hexToUtf8)
    .filter(Boolean);
}

function hexToUtf8(value) {
  try {
    const bytes = value.match(/.{1,2}/g)?.map((pair) => Number.parseInt(pair, 16)) ?? [];
    return new TextDecoder().decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

function paymentStorageKey(paymentHash) {
  return `payment:${paymentHash}`;
}

function challengeStorageKey(challengeId) {
  return `challenge:${challengeId}`;
}

function getProductPriceDrops(product, env) {
  return product.priceDrops || env.PRICE_DROPS || "1000";
}

function getChallengeTtlSeconds(env) {
  return Number.parseInt(env.CHALLENGE_TTL_SECONDS || "90", 10);
}

function buildWhaleFlowsPayload(url) {
  const window = url.searchParams.get("window") || "5m";
  const minAmountDrops = Number.parseInt(url.searchParams.get("min_amount_drops") || "5000000", 10);
  const baseAccounts = [
    { address: "rEXAMPLEWHALE1", direction: "out", amount_drops: 12500000, venue: "dex" },
    { address: "rEXAMPLEWHALE2", direction: "in", amount_drops: 8300000, venue: "bridge" },
    { address: "rEXAMPLEWHALE3", direction: "out", amount_drops: 4100000, venue: "custody" }
  ];

  const accounts = baseAccounts
    .filter((entry) => entry.amount_drops >= minAmountDrops)
    .map((entry) => ({
      ...entry,
      amount_drops: String(entry.amount_drops)
    }));

  return {
    network: "XRPL",
    window,
    min_amount_drops: String(minAmountDrops),
    matched_accounts: accounts.length,
    accounts
  };
}

function buildAgentReputationPayload(url) {
  const subject = url.searchParams.get("address") || url.searchParams.get("agent") || "unknown-agent";
  const checks = [];
  let score = 50;

  if (subject.startsWith("r") && subject.length >= 25) {
    checks.push("shape_valid_wallet");
    score += 15;
  } else {
    checks.push("shape_unknown");
    score -= 10;
  }

  if (/\d/.test(subject)) {
    checks.push("contains_numeric_entropy");
    score += 5;
  }

  if (/[A-Z]/.test(subject) && /[a-z]/.test(subject)) {
    checks.push("mixed_case_identifier");
    score += 5;
  }

  if (subject.length >= 30) {
    checks.push("sufficient_identifier_length");
    score += 10;
  }

  if (subject.includes("test") || subject.includes("demo")) {
    checks.push("non_production_marker");
    score -= 15;
  }

  score = Math.max(0, Math.min(100, score));

  return {
    subject,
    scoring_version: "v1",
    score,
    trust_band: trustBandFromScore(score),
    rules_matched: checks
  };
}

function buildRoutingHintsPayload(url) {
  const market = url.searchParams.get("market") || "xrpl";
  const urgency = url.searchParams.get("urgency") || "normal";

  return {
    market,
    urgency,
    recommended_order: [
      "quote-free-path",
      "single-hop-liquidity",
      "direct-settlement"
    ],
    constraints: {
      max_round_trips: urgency === "high" ? 1 : 2,
      require_deterministic_pricing: true,
      allow_partial_fill: false
    }
  };
}

function trustBandFromScore(score) {
  if (score >= 80) {
    return "high";
  }
  if (score >= 60) {
    return "medium";
  }
  return "low";
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      ...JSON_HEADERS,
      ...headers
    }
  });
}
