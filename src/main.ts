import http from 'http';
import { env } from './config/env';
import { store } from './database/store';
import { createApp } from './app';
import { wsHub } from './modules/websockets/ws.hub';
import { schedulerService } from './modules/scheduler/scheduler.service';
import { executionEngine } from './modules/execution/execution.engine';
import { norenWstpClient, NorenOrderUpdateEvent, NorenTickEvent } from './modules/broker/noren-wstp.client';
import { zebuSessionService } from './modules/broker/zebu-session.service';
import { overnightSensex0920AuthService } from './modules/broker/strategy-zebu-auth.service';
import { getIstParts, isTradingDay } from './common/time';
import { realtimeCandleService } from './modules/market-data/realtime-candle.service';
import { zebuLiveEngine } from './modules/execution/zebu-execution.engine';

async function bootstrap() {
  store.init();
  if (store.getState().settings.tradingMode === 'PAPER') {
    await executionEngine.recoverOnStartup();
  }

  const app = createApp();
  const server = http.createServer(app);
  wsHub.attach(server);

  // Wire Zebu NorenWSTP real-time pipeline -> Candle Builder -> Live Execution Engine -> WebSocket UI
  zebuLiveEngine.setBroadcaster((event, payload) => wsHub.broadcast(event, payload));

  realtimeCandleService.on('tick', (payload) => wsHub.broadcast('TICK', payload));
  realtimeCandleService.on('candle_update', (payload) => wsHub.broadcast('CANDLE_UPDATE', payload));
  realtimeCandleService.on('candle_close', (payload) => wsHub.broadcast('CANDLE_CLOSE', payload));

  norenWstpClient.on('authenticated', async () => {
    await zebuSessionService.updateWsStatus(true).catch(() => {});
    wsHub.broadcast('zebu:status', { connected: true, wsConnected: true });
    // Auto-backfill today's 1-minute candles on every NorenWSTP reconnect (ck: OK)
    await realtimeCandleService.backfillTodayFromTpSeries().catch(() => {});
  });

  norenWstpClient.on('wsError', (err: Error) => {
    console.warn('[NorenWSTP]', err.message);
  });

  norenWstpClient.on('disconnected', async () => {
    await zebuSessionService.updateWsStatus(false).catch(() => {});
    wsHub.broadcast('zebu:status', { wsConnected: false });
  });

  norenWstpClient.on('tick', (tick: NorenTickEvent) => {
    realtimeCandleService.onSpotTick(tick);
    zebuLiveEngine.onOptionTick(tick);
  });

  norenWstpClient.on('orderUpdate', (evt: NorenOrderUpdateEvent) => {
    void zebuLiveEngine.onOrderStreamUpdate(evt);
  });

  // Auto-restore unexpired Fernet Zebu session (or sync shared TTS session) without re-calling QuickAuth
  try {
    const syncedShared = await zebuSessionService.syncFromSharedTts();
    const restored = syncedShared || (await zebuSessionService.restoreSessionOnStartup());
    if (restored) {
      await zebuLiveEngine.hydrateCacheFromDb();
      await realtimeCandleService.backfillTodayFromTpSeries();
      console.log(
        syncedShared
          ? '[Zebu MYNT] Synced active shared session from read-only TTS and connected NorenWSTP.'
          : '[Zebu MYNT] Restored unexpired session from PostgreSQL and reconnected NorenWSTP.'
      );
    }
  } catch {
    console.log('[Zebu MYNT] PostgreSQL session auto-restore skipped (database offline or no session).');
  }

  // 1-second IST server clock: flushes rolled candles promptly at :00, enforces 06:00 AM IST expiry,
  // and runs 08:45 AM IST automatic QuickAuth login + 5-minute failure retry loop (08:50 -> 15:55 IST)
  let lastAutoLoginSlotKey: string | null = null;
  let autoLoginPendingForDate: string | null = null;
  let autoLoginRunning = false;

  let lastS0920AutoLoginSlotKey: string | null = null;
  let s0920AutoLoginPendingForDate: string | null = null;
  let s0920AutoLoginRunning = false;

  const runS0920AutoLogin = async (tradingDate: string, trigger: string) => {
    if (s0920AutoLoginRunning) return;
    s0920AutoLoginRunning = true;
    try {
      const res = await overnightSensex0920AuthService.autoLoginFromSavedCredentials(trigger);
      if (res.success) {
        s0920AutoLoginPendingForDate = null;
        const st = await overnightSensex0920AuthService.getState();
        wsHub.broadcast('strategy:sensex0920:auth', st);
      } else {
        s0920AutoLoginPendingForDate = tradingDate;
      }
    } finally {
      s0920AutoLoginRunning = false;
    }
  };

  const runAutoLogin = async (tradingDate: string, trigger: string) => {
    if (autoLoginRunning) return;
    autoLoginRunning = true;
    try {
      const res = await zebuSessionService.autoLoginFromSavedCredentials(trigger);
      if (res.success) {
        autoLoginPendingForDate = null;
        await zebuLiveEngine.hydrateCacheFromDb().catch(() => {});
        const openPositions = await zebuLiveEngine.getLiveOpenPositionsFromDb().catch(() => []);
        if (openPositions.length > 0) {
          const rows = await import('./database/prisma').then((m) =>
            m.prisma.position.findMany({
              where: { status: 'OPEN', mode: 'LIVE' },
              select: { exchange: true, token: true },
            })
          ).catch(() => []);
          const keys = rows.map((r) => `${r.exchange}|${r.token}`);
          if (keys.length > 0) {
            await norenWstpClient.subscribeTokens(keys).catch(() => {});
          }
        }
        await realtimeCandleService.backfillTodayFromTpSeries().catch(() => {});
        const status = await zebuSessionService.getStatus();
        wsHub.broadcast('broker:status', status);
      } else {
        autoLoginPendingForDate = tradingDate;
      }
    } finally {
      autoLoginRunning = false;
    }
  };

  const serverClock = setInterval(() => {
    realtimeCandleService.flushCompletedCandleIfMinuteRolled();
    void zebuSessionService.enforceExpiryIfNeeded().catch(() => {});

    const ist = getIstParts();
    if (!isTradingDay(ist.dateStr)) return;

    const slotKey = `${ist.dateStr}:${ist.hhmm}`;
    const minuteOfDay = ist.hours * 60 + ist.minutes;

    // Primary automatic login at 08:45 AM IST sharp (Mon-Fri trading days)
    if (ist.hours === 8 && ist.minutes === 45 && lastAutoLoginSlotKey !== slotKey) {
      lastAutoLoginSlotKey = slotKey;
      autoLoginPendingForDate = ist.dateStr;
      void runAutoLogin(ist.dateStr, 'IST_08:45');
    }

    if (ist.hours === 8 && ist.minutes === 45 && lastS0920AutoLoginSlotKey !== slotKey) {
      lastS0920AutoLoginSlotKey = slotKey;
      s0920AutoLoginPendingForDate = ist.dateStr;
      void runS0920AutoLogin(ist.dateStr, 'IST_08:45');
    }

    // Automatic 5-minute retry loop on failure from 08:50 to 15:55 IST (Main Account)
    if (
      autoLoginPendingForDate === ist.dateStr &&
      minuteOfDay >= 8 * 60 + 50 &&
      minuteOfDay <= 15 * 60 + 55 &&
      ist.minutes % 5 === 0 &&
      lastAutoLoginSlotKey !== slotKey
    ) {
      lastAutoLoginSlotKey = slotKey;
      void (async () => {
        const st = await zebuSessionService.getStatus();
        if (st.connected) {
          autoLoginPendingForDate = null;
          return;
        }
        await runAutoLogin(ist.dateStr, `IST_RETRY_${ist.hhmm}`);
      })();
    }

    // Automatic 5-minute retry loop on failure from 08:50 to 15:55 IST (Overnight SENSEX 09:20)
    if (
      s0920AutoLoginPendingForDate === ist.dateStr &&
      minuteOfDay >= 8 * 60 + 50 &&
      minuteOfDay <= 15 * 60 + 55 &&
      ist.minutes % 5 === 0 &&
      lastS0920AutoLoginSlotKey !== slotKey
    ) {
      lastS0920AutoLoginSlotKey = slotKey;
      void (async () => {
        const st = await overnightSensex0920AuthService.getState();
        if (st.broker_connected) {
          s0920AutoLoginPendingForDate = null;
          return;
        }
        await runS0920AutoLogin(ist.dateStr, `IST_RETRY_${ist.hhmm}`);
      })();
    }
  }, 1000);

  // 30-second read-only shared TTS session rotation check (handles 06:00 AM IST daily token refresh)
  const sharedSyncClock = setInterval(() => {
    void zebuSessionService.syncFromSharedTts().catch(() => {});
  }, 30_000);

  schedulerService.start();

  server.listen(env.PORT, () => {
    console.log(
      `[Overnight Bullet Backend] listening on http://localhost:${env.PORT} (WS: /ws, Mode: ${store.getState().settings.tradingMode})`
    );
  });

  const shutdown = () => {
    clearInterval(serverClock);
    clearInterval(sharedSyncClock);
    schedulerService.stop();
    norenWstpClient.disconnect();
    wsHub.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start Overnight Bullet backend:', err);
  process.exit(1);
});
