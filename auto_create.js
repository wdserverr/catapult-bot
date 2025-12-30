require('dotenv').config();
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

// ================= CONFIG =================
const TARGET_SITE = 'https://catapult.trade';
const JWT_TOKEN = process.env.JWT_TOKEN;

const BATCH_SIZE = 3;
const POLL_INTERVAL_MS = 2000;
const OPEN_TOKEN_PAGE = false; 

const priceModes = [
  'One',
  'Ten',
  'Hundred',
  'FiveHundred'
];
const tokens = {
  pintu: {
    fileId: '1563029',
    name: 'PINTU',
    symbol: 'PINTU',
    rank: 'Public',
    turboTokenMode: 'Mayhem',
  },
  binance: {
    fileId: '1563019',
    name: 'BINANCE',
    symbol: 'BINANCE',
    rank: 'Public',
    turboTokenMode: 'Mayhem',
  },
  bybit: {
    fileId: '1563036',
    name: 'BYBIT',
    symbol: 'BYBIT',
    rank: 'Public',
    turboTokenMode: 'Mayhem',
  },
  tokocrypto: {
    fileId: '1562892',
    name: 'TOKOCRYPTO',
    symbol: 'TOKOCRYPTO',
    rank: 'Public',
    turboTokenMode: 'Mayhem',
  },
};

// ================= STATE =================
/**
 * tokenId => { page?, meta }
 */
const activeTokens = new Map();

let expiredCount = 0;
let isClaiming = false;
let pollingTimer = null;

// ================= UTILS =================
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];
const pickRandomToken = obj => pickRandom(Object.values(obj));

function formatUsdFromDrops(drops) {
  const usd = Number(BigInt(drops)) / 1_000_000;
  return `$${usd.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

// ================= MAIN =================
async function startApp() {
  const browser = await puppeteer.connect({
    browserURL: 'http://127.0.0.1:9222',
    defaultViewport: null,
  });

  const page = await browser.newPage();

  // ================= CREATE TOKEN =================
  async function createToken() {
    const token = pickRandomToken(tokens);
    const priceMode = pickRandom(priceModes);

    console.log(`🚀 CREATE | ${token.symbol} | ${priceMode}`);

    const res = await page.evaluate(
      async ({ jwt, input }) => {
        const r = await fetch('https://catapult.trade/graphql', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            operationName: 'TurboTokenCreate',
            query: `
              mutation TurboTokenCreate($input: CreateTurboTokenInput!) {
                turboTokenCreate(input: $input)
              }
            `,
            variables: { input },
          }),
        });
        return r.json();
      },
      {
        jwt: JWT_TOKEN,
        input: {
          fileId: token.fileId,
          name: token.name,
          symbol: token.symbol,
          rank: token.rank,
          turboTokenMode: token.turboTokenMode,
          priceMode,
        },
      }
    );

    if (res.errors) throw res.errors;

    const tokenId = res.data.turboTokenCreate;

    let tokenPage = null;
    if (OPEN_TOKEN_PAGE) {
      tokenPage = await browser.newPage();
      await tokenPage.goto(
        `https://catapult.trade/turbo/tokens/${tokenId}`,
        { waitUntil: 'domcontentloaded' }
      );
    }

    activeTokens.set(tokenId, { page: tokenPage, meta: token });
    console.log('✅ CREATED:', tokenId);
  }

  // ================= CLAIM ALL FEES =================
  async function claimAllFees() {
    if (isClaiming) return;
    isClaiming = true;

    console.log('💰 CLAIMING ALL FEES');

    for (let i = 1; i <= 5; i++) {
      const res = await page.evaluate(async jwt => {
        const r = await fetch('https://catapult.trade/graphql', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            operationName: 'TurboFeesClaimAllCreatorFees',
            query: `
              mutation TurboFeesClaimAllCreatorFees {
                turboFeesClaimAllCreatorFees {
                  claimedAmountUsdtDrops
                }
              }
            `,
          }),
        });
        return r.json();
      }, JWT_TOKEN);

      if (res.errors?.[0]?.extensions?.code === 'NOT_FOUND') {
        console.log(`⏳ FEES NOT READY (${i}/5)`);
        await sleep(3000);
        continue;
      }

      console.log(
        '✅ CLAIMED:',
        formatUsdFromDrops(
          res.data.turboFeesClaimAllCreatorFees.claimedAmountUsdtDrops
        )
      );
      break;
    }

    isClaiming = false;
  }

  // ================= POLLING =================
  function startPolling() {
    if (pollingTimer) return;

    console.log('📡 START POLLING (2s)');
    pollingTimer = setInterval(async () => {
      try {
        const res = await page.evaluate(async jwt => {
          const r = await fetch('https://catapult.trade/graphql', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${jwt}`,
            },
            body: JSON.stringify({
              operationName: 'TurboTokenDetailsMyLaunchedList',
              query: `
                query TurboTokenDetailsMyLaunchedList(
                  $cursor: CursorPaginationInput,
                  $filter: TurboTokenLaunchedListFilter
                ) {
                  turboTokenDetailsMyLaunchedList(
                    cursor: $cursor,
                    filter: $filter
                  ) {
                    items {
                      symbol
                      totalVolumeUsdtDrops
                    }
                  }
                }
              `,
              variables: {
                cursor: { limit: 10 },
                filter: { active: true },
              },
            }),
          });
          return r.json();
        }, JWT_TOKEN);

        const items =
          res?.data?.turboTokenDetailsMyLaunchedList?.items;
        if (!items) return;

        console.clear();
        console.log('📊 ACTIVE TOKENS\n');
        for (const t of items) {
          console.log(
            `${t.symbol.padEnd(10)} > ${formatUsdFromDrops(
              t.totalVolumeUsdtDrops
            )}`
          );
        }
      } catch (e) {
        console.error('❌ POLL ERROR', e.message);
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollingTimer) {
      clearInterval(pollingTimer);
      pollingTimer = null;
      console.log('🛑 STOP POLLING');
    }
  }

  // ================= WS HANDLER =================
  await page.exposeFunction(
    'onTurboTokenExpiration',
    async ({ tokenId }) => {
      const entry = activeTokens.get(tokenId);
      if (!entry) return;

      console.log('⏰ EXPIRED:', tokenId);

      if (entry.page) {
        await entry.page.close().catch(() => { });
      }

      activeTokens.delete(tokenId);
      expiredCount++;

      if (expiredCount === BATCH_SIZE) {
        stopPolling();
        expiredCount = 0;

        await claimAllFees();

        console.log('🔁 RESTARTING BATCH');
        for (let i = 0; i < BATCH_SIZE; i++) {
          await sleep(1500);
          await createToken();
        }

        startPolling();
      }
    }
  );

  // ================= CONNECT =================
  await page.goto(TARGET_SITE, { waitUntil: 'networkidle2' });
  await sleep(4000);

  await page.evaluate(jwt => {
    import('https://esm.sh/graphql-ws').then(({ createClient }) => {
      const client = createClient({
        url: 'wss://catapult.trade/graphql',
        connectionParams: {
          authorization: `Bearer ${jwt}`,
        },
      });

      client.subscribe(
        {
          query: `
            subscription TurboTokenExpiration {
              turboTokenExpiration {
                tokenId
              }
            }
          `,
        },
        {
          next: ({ data }) => {
            if (data?.turboTokenExpiration) {
              window.onTurboTokenExpiration(
                data.turboTokenExpiration
              );
            }
          },
        }
      );
    });
  }, JWT_TOKEN);

  // ================= START =================
  console.log(`🔥 STARTING BATCH x${BATCH_SIZE}`);
  for (let i = 0; i < BATCH_SIZE; i++) {
    await sleep(1500);
    await createToken();
  }

  startPolling();
}

startApp().catch(console.error);
