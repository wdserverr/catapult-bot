require('dotenv').config();
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const TARGET = 20
// ================= CONFIGURATION =================
// --- STRATEGY SETTINGS ---
const SL_PERCENT = -80;              
const BUY_USDT_DROPS = '1000000';    

// --- TRAILING STOP SETTINGS ---
const USE_TRAILING = true;           // Set to false to use simple TP instead
const TRAILING_ARM_PERCENT = TARGET;     // Start trailing when profit hits this %
const TRAILING_DROP_PERCENT = 5;     // Sell if price drops this % from the peak
const SIMPLE_TP_PERCENT = TARGET;        // Only used if USE_TRAILING = false

// --- TARGET FILTERING ---
const SPEED_MODE_INPUT = ["CRACK"]; // Options: CRACK, MAYHEM, FAST, FLASH

const MAX_RUN = 10;                  // Stop script after this many attempts
const AUTOSELL_ON_EXIT = true;       // Force sell open positions if you press Ctrl+C
const AUTO_OPEN_TAB = false;          // Open the token page in browser for visual check

// ================= SYSTEM CONSTANTS =================
const TARGET_SITE = 'https://catapult.trade';
const JWT_TOKEN = process.env.JWT_TOKEN;

const speedModeType = {
  CRACK: 'CRACK',
  MAYHEM: 'MAYHEM',
  FAST: 'FAST',
  FLASH: 'FLASH'
};

// ================= STATE MANAGEMENT =================
// positionId -> { buyPrice, tokenId, symbol, maxPnl }
const positions = new Map();
let isRunning = false;
let runCount = 0;
let lastOpenPosition = null;
let globalSendClosePosition = null;

// ================= STATS SUMMARY =================
let totalPnlDrops = 0n;
let totalTrades = 0;
let winCount = 0;
let lossCount = 0;

// ================= UTILITIES =================
function dropsToUsd(drops) {
  const v = BigInt(drops);
  const sign = v < 0n ? '-' : '';
  const abs = v < 0n ? -v : v;
  return `${sign}${abs / 1_000_000n}.${(abs % 1_000_000n)
    .toString()
    .padStart(6, '0')}`;
}

function normalizeSpeedMode(input) {
  const ALL = new Set(Object.values(speedModeType));
  if (!input) return ALL;
  if (typeof input === 'string') return ALL.has(input) ? new Set([input]) : ALL;
  if (Array.isArray(input)) {
    const valid = input.filter(v => ALL.has(v));
    return valid.length ? new Set(valid) : ALL;
  }
  return ALL;
}

function calcPnlPercent(buy, current) {
  return ((current - buy) / buy) * 100;
}

function printSummary() {
  console.log('\n📊 ===== SESSION SUMMARY =====');
  console.log(`Trades   : ${totalTrades}`);
  console.log(`Wins     : ${winCount}`);
  console.log(`Losses   : ${lossCount}`);
  console.log(`Total PnL: ${dropsToUsd(totalPnlDrops.toString())} USD`);
  console.log('================================\n');
}

const SPEED_MODE = normalizeSpeedMode(SPEED_MODE_INPUT);
console.log('ACTIVE SPEED MODES:', [...SPEED_MODE]);

// ================= MAIN APPLICATION =================
async function startApp() {
  // Connect to existing Chrome instance
  const browser = await puppeteer.connect({
    browserURL: 'http://127.0.0.1:9222',
    defaultViewport: null,
  });

  const page = await browser.newPage();
  let tokenPage = null;

  // ---------- BUY FUNCTION ----------
  async function sendBuyPosition(token) {
    console.log(`🚀 ATTEMPTING BUY: ${token.symbol} (${token.speedMode})`);

    await page.evaluate(
      async ({ tokenId, usdtDrops, jwt }) => {
        await fetch('https://catapult.trade/graphql', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            operationName: 'TurboTokenBuyByUsd',
            query: `
              mutation TurboTokenBuyByUsd($input: TurboTokenBuyByUsdInput!) {
                turboTokenBuyByUsd(input: $input) { id }
              }
            `,
            variables: {
              input: {
                tokenId,
                usdtDrops,
                limitConfig: null,
              },
            },
          }),
        });
      },
      {
        tokenId: token.id,
        usdtDrops: BUY_USDT_DROPS,
        jwt: JWT_TOKEN,
      }
    );

    if (AUTO_OPEN_TAB) {
      if (tokenPage) {
        await tokenPage.close().catch(() => { });
        tokenPage = null;
      }
      tokenPage = await browser.newPage();
      await tokenPage.goto(
        `https://catapult.trade/turbo/tokens/${token.id}`,
        { waitUntil: 'domcontentloaded' }
      );
    }
  }

  // ---------- CLOSE FUNCTION ----------
  async function sendClosePosition(positionId, tokenId, reason = 'EXIT') {
    console.log(`⚠️ CLOSING POSITION: ${reason}`);

    await page.evaluate(
      async ({ positionId, tokenId, jwt }) => {
        await fetch('https://catapult.trade/graphql', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({
            operationName: 'TurboTokenClosePosition',
            query: `
              mutation TurboTokenClosePosition($positionId: String!, $tokenId: String!) {
                turboTokenClosePositionV2(positionId: $positionId, tokenId: $tokenId) {
                  positionId
                }
              }
            `,
            variables: { positionId, tokenId },
          }),
        });
      },
      { positionId, tokenId, jwt: JWT_TOKEN }
    );

    if (tokenPage) {
      await tokenPage.close().catch(() => { });
      tokenPage = null;
    }
  }
  globalSendClosePosition = sendClosePosition;

  // ---------- WEBSOCKET LISTENERS ----------

  // 1. Token Creation Listener
  await page.exposeFunction('onTokenCreated', async (data) => {
    if (!data?.token) return;

    // Filter by Speed Mode
    if (!SPEED_MODE.has(data.token.speedMode)) return;

    // Prevent double buying
    if (isRunning) return;

    if (runCount >= MAX_RUN) {
      console.log('🛑 Max runs reached.');
      printSummary();
      process.exit(0);
      return;
    }

    isRunning = true;
    runCount++;

    await sendBuyPosition(data.token);
  });

  // 2. Position Update Listener (The Brain)
  await page.exposeFunction('onOpenPositions', async (evt) => {
    const raw = evt.payload;
    if (!raw?.id) return;
    const id = raw.id;

    // --- CASE A: BUY CONFIRMED ---
    if (evt.__typename === 'TurboTokenPositionCreatedEventOutput') {
      positions.set(id, {
        buyPrice: Number(raw.buyPriceUsdtDrops),
        tokenId: raw.token.id,
        symbol: raw.token.symbol,
        maxPnl: -100 // Initialize max PnL very low
      });

      lastOpenPosition = {
        positionId: id,
        tokenId: raw.token.id,
        symbol: raw.token.symbol,
      }

      console.log(
        `✅ FILLED ${raw.token.symbol} @ $${dropsToUsd(raw.buyPriceUsdtDrops)} [${[...SPEED_MODE]}]`
      );
      return;
    }

    // --- CASE B: PRICE UPDATE ---
    if (evt.__typename === 'TurboTokenPositionUpdatedEventOutput') {
      const pos = positions.get(id);
      if (!pos) return;

      const currentPrice = Number(raw.currentPriceUsdtDrops);
      const currentPnl = calcPnlPercent(pos.buyPrice, currentPrice);

      // Update Max PnL for Trailing Logic
      if (currentPnl > pos.maxPnl) {
        pos.maxPnl = currentPnl;
      }

      // Visual Log
      const trailInfo = USE_TRAILING
        ? ` | Peak: ${pos.maxPnl.toFixed(2)}%`
        : '';
      console.log(`📉 ${pos.symbol} PnL: ${currentPnl.toFixed(2)}%${trailInfo}`);

      // --- STRATEGY LOGIC ---

      // 1. HARD STOP LOSS (Always Active)
      if (currentPnl <= SL_PERCENT) {
        await sendClosePosition(id, pos.tokenId, `STOP LOSS (${currentPnl.toFixed(2)}%)`);
        return;
      }

      // 2. TRAILING STOP EXECUTION
      if (USE_TRAILING) {
        // Only activate if we passed the ARM threshold
        if (pos.maxPnl >= TRAILING_ARM_PERCENT) {
          const triggerPrice = pos.maxPnl - TRAILING_DROP_PERCENT;

          if (currentPnl <= triggerPrice) {
            await sendClosePosition(
              id,
              pos.tokenId,
              `TRAILING STOP (Peak ${pos.maxPnl.toFixed(1)}% -> Exit ${currentPnl.toFixed(1)}%)`
            );
          }
        }
      }
      // 3. SIMPLE TAKE PROFIT (Fallback if trailing is off)
      else if (currentPnl >= SIMPLE_TP_PERCENT) {
        await sendClosePosition(id, pos.tokenId, `TAKE PROFIT (${currentPnl.toFixed(2)}%)`);
      }
      return;
    }

    // --- CASE C: POSITION CLOSED ---
    if (evt.__typename === 'TurboTokenPositionClosedEventOutput') {
      const pos = positions.get(id);
      if (!pos) return;

      const pnlDrops = BigInt(raw.pnlUsdtDrops);
      const pnlUsd = dropsToUsd(raw.pnlUsdtDrops);
      const isWin = pnlDrops >= 0n;

      totalTrades++;
      totalPnlDrops += pnlDrops;
      if (isWin) winCount++; else lossCount++;

      console.log(`${isWin ? '🟢 WIN ' : '🔴 LOSS'} ${pos.symbol} :: $${pnlUsd} PnL`);

      positions.delete(id);
      lastOpenPosition = null;
      isRunning = false; // Reset flag to allow next buy

      console.log('waiting for next token...');
    }
  });

  // ---------- STARTUP SEQUENCE ----------
  await page.goto(TARGET_SITE, { waitUntil: 'networkidle2' });

  // Inject WebSocket Listener into Browser Context
  await page.evaluate(async (jwt) => {
    // Dynamic import inside browser
    const { createClient } = await import('https://esm.sh/graphql-ws');

    const client = createClient({
      url: 'wss://catapult.trade/graphql',
      connectionParams: { authorization: `Bearer ${jwt}` },
    });

    // Sub 1: New Tokens
    client.subscribe(
      { query: `subscription { turboTokenCreated { token { id symbol speedMode } } }` },
      { next: ({ data }) => data && window.onTokenCreated(data.turboTokenCreated) }
    );

    // Sub 2: My Positions
    client.subscribe(
      {
        query: `
          subscription {
            turboTokenOpenPositions {
              __typename
              ... on TurboTokenPositionCreatedEventOutput {
                payload { id buyPriceUsdtDrops token { id symbol } }
              }
              ... on TurboTokenPositionUpdatedEventOutput {
                payload { id currentPriceUsdtDrops }
              }
              ... on TurboTokenPositionClosedEventOutput {
                payload { id pnlUsdtDrops }
              }
            }
          }
        `,
      },
      { next: ({ data }) => data && window.onOpenPositions(data.turboTokenOpenPositions) }
    );
  }, JWT_TOKEN);

  console.log('✅ BOT INITIALIZED & LISTENING');
}

startApp().catch(console.error);

// ---------- SAFETY EXIT ----------
process.on('SIGINT', async () => {
  console.log('\n⛔ MANUAL STOP DETECTED (CTRL+C)');

  if (lastOpenPosition && AUTOSELL_ON_EXIT) {
    console.log(`🚨 EMERGENCY CLOSING: ${lastOpenPosition.symbol}`);
    try {
      await globalSendClosePosition(
        lastOpenPosition.positionId,
        lastOpenPosition.tokenId,
        'EMERGENCY EXIT'
      );
      await new Promise(r => setTimeout(r, 2000));
    } catch (err) {
      console.error('❌ FAILED TO CLOSE', err);
    }
  }

  printSummary();
  process.exit();
});