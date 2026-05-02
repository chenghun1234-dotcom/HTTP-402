import xrpl from "xrpl";

const gatewayUrl = process.env.TOLLGATE_URL || "http://127.0.0.1:8787/feed/whale-flows";
const xrplServer = process.env.XRPL_SERVER || "wss://s1.ripple.com";
const xrplSecret = process.env.XRPL_SECRET;
const xrplSeed = process.env.XRPL_SEED;

async function main() {
  ensureSignerConfigured();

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
  const client = new xrpl.Client(xrplServer);
  const wallet = xrpl.Wallet.fromSeed(xrplSecret || xrplSeed);

  await client.connect();

  try {
    const payment = {
      TransactionType: "Payment",
      Account: wallet.classicAddress,
      Destination: destination,
      Amount: amountDrops,
      Memos: [
        {
          Memo: {
            MemoData: xrpl.convertStringToHex(challengeId)
          }
        }
      ]
    };

    const prepared = await client.autofill(payment);
    const signed = wallet.sign(prepared);
    const result = await client.submitAndWait(signed.tx_blob);

    const txResult = result.result?.meta?.TransactionResult;
    if (txResult !== "tesSUCCESS") {
      throw new Error(`XRPL payment failed with result ${txResult || "unknown"}`);
    }

    console.log("Payment submitted:");
    console.log(
      JSON.stringify(
        {
          hash: signed.hash,
          account: wallet.classicAddress,
          destination,
          amount_drops: amountDrops,
          challenge_id: challengeId
        },
        null,
        2
      )
    );

    return signed.hash;
  } finally {
    await client.disconnect();
  }
}

function ensureSignerConfigured() {
  if (xrplSecret || xrplSeed) {
    return;
  }

  throw new Error(
    [
      "Missing XRPL signer credentials.",
      "Set one of these environment variables before running:",
      "  XRPL_SECRET=<family seed or secret>",
      "  XRPL_SEED=<family seed or secret>",
      "",
      "Example:",
      '  $env:XRPL_SECRET="sTEST_ONLY_EXAMPLE_SECRET"',
      '  $env:XRPL_SERVER="wss://s.altnet.rippletest.net:51233"'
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
