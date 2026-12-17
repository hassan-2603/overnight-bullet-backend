import http from 'http';
import { env } from './config/env';
import { store } from './database/store';
import { createApp } from './app';
import { wsHub } from './modules/websockets/ws.hub';
import { schedulerService } from './modules/scheduler/scheduler.service';
import { executionEngine } from './modules/execution/execution.engine';
import { norenWstpClient, NorenOrderUpdateEvent, NorenTickEvent } from './modules/broker/noren-wstp.client';
import { zebuSessionService } from './modules/broker/zebu-session.service';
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

  // 1-second IST server clock: flushes rolled candles promptly at :00 & enforces 06:00 AM IST expiry
  const serverClock = setInterval(() => {
    realtimeCandleService.flushCompletedCandleIfMinuteRolled();
    void zebuSessionService.enforceExpiryIfNeeded().catch(() => {});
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
