const gatewayUrl = process.env.TOLLGATE_URL || "http://127.0.0.1:8787/feed/whale-flows";

async function main() {
  const firstResponse = await fetch(gatewayUrl, {
    headers: {
      accept: "application/json"
    }
  });

  if (firstResponse.status !== 402) {
    const body = await safeJson(firstResponse);
    console.log(JSON.stringify({ status: firstResponse.status, body }, null, 2));
    return;
  }

  const challenge = await firstResponse.json();
  console.log("Received payment challenge:");
  console.log(JSON.stringify(challenge, null, 2));

  const txHash = await submitXrplPayment({
    destination: challenge.pay_to,
    amountDrops: challenge.amount_drops,
    challengeId: challenge.challenge_id
  });

  const secondResponse = await fetch(gatewayUrl, {
    headers: {
      accept: "application/json",
      "x-payment-hash": txHash,
      "x-payment-challenge": challenge.challenge_id
    }
  });

  const payload = await safeJson(secondResponse);
  console.log("Unlocked response:");
  console.log(JSON.stringify({ status: secondResponse.status, payload }, null, 2));
}

async function submitXrplPayment({ destination, amountDrops, challengeId }) {
  const existingHash = process.env.XRPL_PAYMENT_HASH;
  if (existingHash) {
    console.log("Using XRPL_PAYMENT_HASH from environment.");
    return existingHash;
  }

  const sellerAccount = process.env.XRP_DESTINATION;
  if (sellerAccount && sellerAccount === destination) {
    console.warn("Warning: buyer env wallet matches destination wallet. Check your test setup.");
  }

  throw new Error(
    [
      "No XRPL payment executor is configured.",
      "Set XRPL_PAYMENT_HASH to a validated payment transaction hash after sending:",
      `  destination: ${destination}`,
      `  amount_drops: ${amountDrops}`,
      `  memo: ${challengeId}`,
      "",
      "If you already have a signer or bot, replace submitXrplPayment() with that integration."
    ].join("\n")
  );
}

async function safeJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
