import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { env } from './config/env';
import { store } from './database/store';
import { dashboardService } from './modules/dashboard/dashboard.service';
import { settingsService } from './modules/settings/settings.service';
import { instrumentsService } from './modules/instruments/instruments.service';
import { executionEngine } from './modules/execution/execution.engine';
import { tradeLedgerService } from './modules/trade-ledger/trade-ledger.service';
import { marketDataService } from './modules/market-data/market-data.service';
import { analyticsService } from './modules/analytics/analytics.service';
import { backtestingService } from './modules/backtesting/backtesting.service';
import { schedulerService } from './modules/scheduler/scheduler.service';
import { authService } from './modules/authentication/auth.service';
import { zebuSessionService } from './modules/broker/zebu-session.service';
import { zebuLiveEngine } from './modules/execution/zebu-execution.engine';
import { realtimeCandleService } from './modules/market-data/realtime-candle.service';
import { PLAYBOOK_RULES } from './shared/constants';
import { ExitReason, IndexSymbol, OptionType, SizingMode } from './shared/types';
import { wsHub } from './modules/websockets/ws.hub';

export function createApp() {
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  const allowedOrigins =
    env.CORS_ORIGIN === '*'
      ? true
      : [
          ...env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
          'http://localhost:5173',
          'http://localhost:3000',
        ];
  app.use(
    cors({
      origin: allowedOrigins,
      credentials: true,
    })
  );
  app.use(express.json({ limit: '2mb' }));

  // Health
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      strategy: 'Overnight Bullet',
      timezone: 'Asia/Kolkata',
      tradingMode: store.getState().settings.tradingMode,
      historicalTradesLoaded: store.getRawHistoricalTrades().length,
      timestampUtc: new Date().toISOString(),
    });
  });

  // Auth (session token for trader UI)
  app.post('/api/auth/login', (req, res) => {
    const email = String(req.body?.email || 'trader@overnightbullet.local');
    const user = {
      id: 'trader-1',
      email,
      name: 'Overnight Bullet Trader',
      role: 'ADMIN' as const,
    };
    const token = authService.issueToken(user);
    res.json({ token, user });
  });

  // Strategy Playbook Rules
  app.get('/api/strategy/playbook', (_req, res) => {
    res.json({
      name: 'Overnight Bullet',
      rules: PLAYBOOK_RULES,
      skippedDays: store.getSkippedDays(),
    });
  });

  // Dashboard
  app.get('/api/dashboard/summary', (_req, res) => {
    res.json(dashboardService.getDashboardSummary());
  });

  // Settings
  app.get('/api/settings', (_req, res) => {
    const settings = settingsService.getCurrentSettings();
    const preview = settingsService.computePreview({
      totalCapital: settings.totalCapital,
      startingCapital: settings.startingCapital,
      niftyAllocationPct: settings.niftyAllocationPct,
      sensexAllocationPct: settings.sensexAllocationPct,
      sizingMode: settings.sizingMode,
      niftyEnabled: settings.niftyEnabled,
      sensexEnabled: settings.sensexEnabled,
    });
    const liveEligibility = settingsService.validateLiveTradingEligibility(
      settings.liveTradingConfirmed
    );
    res.json({
      settings,
      preview,
      liveEligibility,
      versions: settingsService.getVersionHistory().slice(0, 20),
      instruments: instrumentsService.getInstrumentOverview(),
    });
  });

  app.post('/api/settings/preview', (req, res, next) => {
    try {
      const preview = settingsService.computePreview({
        totalCapital: Number(req.body.totalCapital),
        startingCapital:
          req.body.startingCapital != null ? Number(req.body.startingCapital) : undefined,
        niftyAllocationPct: Number(req.body.niftyAllocationPct),
        sensexAllocationPct: Number(req.body.sensexAllocationPct),
        sizingMode: req.body.sizingMode as SizingMode,
        niftyEnabled: req.body.niftyEnabled,
        sensexEnabled: req.body.sensexEnabled,
      });
      res.json({ preview });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/settings', (req, res, next) => {
    try {
      const result = settingsService.saveSettings(req.body);
      wsHub.broadcast('settings:updated', result.settings);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Instruments
  app.get('/api/instruments', (_req, res) => {
    res.json(instrumentsService.getInstrumentOverview());
  });

  app.post('/api/instruments/sync', (_req, res) => {
    const synced = instrumentsService.syncInstrumentMaster();
    res.json(synced);
  });

  // Positions & Paper Execution Controls
  app.get('/api/positions', (_req, res) => {
    res.json({
      openPositions: executionEngine.getOpenPositions(),
      recentOrders: store.getState().orders.slice(0, 50),
      stopLossEvents: store.getState().stopLossEvents.slice(0, 50),
    });
  });

  app.post('/api/execution/paper-entry', async (req, res, next) => {
    try {
      const result = await executionEngine.evaluateAndEnter({
        index: req.body.index as IndexSymbol,
        tradingDate: String(req.body.tradingDate),
        open0915: Number(req.body.open0915),
        close1519: Number(req.body.close1519),
        optionPremium: Number(req.body.optionPremium),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/execution/paper-exit-tick', async (req, res, next) => {
    try {
      const result = await executionEngine.processExitTick({
        positionId: String(req.body.positionId),
        currentDate: String(req.body.currentDate),
        currentTimeIst: String(req.body.currentTimeIst),
        currentPremium: Number(req.body.currentPremium),
        isOpeningTickAt0915: Boolean(req.body.isOpeningTickAt0915),
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/execution/reconcile', async (_req, res, next) => {
    try {
      const result = await executionEngine.reconcileWithBroker();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Trade Ledger & Individual Trade Chart
  app.get('/api/trades', (req, res) => {
    const result = tradeLedgerService.listTrades({
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.pageSize ? Number(req.query.pageSize) : 25,
      index: (req.query.index as 'ALL' | IndexSymbol) || 'ALL',
      optionType: (req.query.optionType as 'ALL' | OptionType) || 'ALL',
      exitReason: (req.query.exitReason as 'ALL' | ExitReason) || 'ALL',
      outcome: (req.query.outcome as 'ALL' | 'WIN' | 'LOSS') || 'ALL',
      search: req.query.search ? String(req.query.search) : undefined,
      startDate: req.query.startDate ? String(req.query.startDate) : undefined,
      endDate: req.query.endDate ? String(req.query.endDate) : undefined,
      sortBy: (req.query.sortBy as keyof import('./shared/types').TradeLedgerRow) || 'tradingDate',
      sortDir: req.query.sortDir === 'asc' ? 'asc' : 'desc',
      source: (req.query.source as 'ALL' | 'HISTORICAL_REPORT' | 'PAPER' | 'LIVE') || 'ALL',
    });
    res.json(result);
  });

  app.get('/api/trades/:tradeId', (req, res) => {
    const details = tradeLedgerService.getTradeDetails(req.params.tradeId);
    if (!details) {
      res.status(404).json({ error: 'Trade not found' });
      return;
    }
    res.json(details);
  });

  app.get('/api/trades/:tradeId/chart', (req, res) => {
    const chart = marketDataService.getTradeChartData(req.params.tradeId);
    if (!chart) {
      res.status(404).json({ error: 'Trade not found' });
      return;
    }
    res.json(chart);
  });

  // Analytics
  app.get('/api/analytics', (req, res) => {
    const result = analyticsService.computeFullAnalytics({
      startingCapital: req.query.startingCapital ? Number(req.query.startingCapital) : undefined,
      niftyAllocationPct: req.query.niftyAllocationPct
        ? Number(req.query.niftyAllocationPct)
        : undefined,
      sensexAllocationPct: req.query.sensexAllocationPct
        ? Number(req.query.sensexAllocationPct)
        : undefined,
      sizingMode: req.query.sizingMode as SizingMode | undefined,
      indexFilter: (req.query.indexFilter as 'BOTH' | 'NIFTY' | 'SENSEX') || 'BOTH',
      startDate: req.query.startDate ? String(req.query.startDate) : undefined,
      endDate: req.query.endDate ? String(req.query.endDate) : undefined,
    });
    res.json(result);
  });

  // Backtesting
  app.get('/api/backtest/sessions', (_req, res) => {
    res.json({ sessions: backtestingService.listSessions() });
  });

  app.post('/api/backtest/run', (req, res, next) => {
    try {
      const result = backtestingService.runBacktest(req.body);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Scheduler & Audit Logs
  app.get('/api/scheduler', (_req, res) => {
    res.json(schedulerService.getStatus());
  });

  app.get('/api/audit-logs', (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json({ logs: store.getState().auditLogs.slice(0, limit) });
  });

  // Zebu MYNT (QuickAuth + NorenWSTP) Broker Endpoints
  app.get('/api/broker/zebu/status', async (_req, res) => {
    const status = await zebuSessionService.getStatus();
    res.json(status);
  });

  app.post('/api/broker/zebu/connect', async (req, res, next) => {
    try {
      const { clientId, password, totpOrSecret, vendorCode, apiSecret } = req.body || {};
      if (!clientId || !password || !totpOrSecret || !vendorCode || !apiSecret) {
        res.status(400).json({
          error: 'clientId, password, totpOrSecret, vendorCode, and apiSecret are required',
        });
        return;
      }
      const result = await zebuSessionService.connectWithQuickAuth({
        clientId: String(clientId),
        password: String(password),
        totpOrSecret: String(totpOrSecret),
        vendorCode: String(vendorCode),
        apiSecret: String(apiSecret),
      });
      wsHub.broadcast('zebu:status', { connected: true, uid: result.session.uid });
      res.json({
        connected: true,
        uid: result.session.uid,
        expiresAtUtc: result.expiresAt.toISOString(),
        availableMargin: result.limits ? result.limits.availableMargin.toNumber() : null,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/broker/zebu/disconnect', async (_req, res, next) => {
    try {
      await zebuSessionService.disconnect('User disconnected');
      wsHub.broadcast('zebu:status', { connected: false });
      res.json({ connected: false });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/broker/zebu/limits', async (_req, res, next) => {
    try {
      const limits = await zebuSessionService.verifyLiveAvailableMargin();
      res.json({
        cash: limits.cash.toNumber(),
        payin: limits.payin.toNumber(),
        brkcollamt: limits.brkcollamt.toNumber(),
        marginused: limits.marginused.toNumber(),
        availableMargin: limits.availableMargin.toNumber(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/broker/zebu/reconcile', async (_req, res, next) => {
    try {
      const result = await zebuLiveEngine.reconcileScopedPositions();
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Live 1-Minute Market Candles (NIFTY NSE|26000 & SENSEX BSE|1)
  app.get('/api/market/live-candles', (req, res) => {
    const index = (String(req.query.index || 'NIFTY').toUpperCase() === 'SENSEX'
      ? 'SENSEX'
      : 'NIFTY') as IndexSymbol;
    const bars = realtimeCandleService.getTodayCandles(index);
    const ltp = realtimeCandleService.getLatestSpotLtp(index);
    const todayDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(
      new Date()
    );
    const open0915 = realtimeCandleService.getOfficial0915Open(index, todayDate);

    // If no live Zebu bars yet (e.g. outside market hours or disconnected), provide latest historical session candles
    let fallbackBars: Array<{
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
    }> = [];
    let sessionDate = todayDate;

    if (bars.length === 0) {
      const trades = store.getRawHistoricalTrades().filter((t) => t.ix === index);
      const latest = trades[trades.length - 1];
      if (latest) {
        sessionDate = latest.d;
        const rawDay = store.getIndexDayCandles(index, latest.d);
        if (rawDay) {
          const baseUtc = new Date(`${latest.d}T09:15:00+05:30`).getTime() / 1000;
          for (let i = 0; i < rawDay.o.length; i++) {
            if (rawDay.o[i] == null || rawDay.h[i] == null || rawDay.l[i] == null || rawDay.c[i] == null) {
              continue;
            }
            fallbackBars.push({
              time: Math.floor(baseUtc + i * 60),
              open: rawDay.o[i]!,
              high: rawDay.h[i]!,
              low: rawDay.l[i]!,
              close: rawDay.c[i]!,
            });
          }
        }
      }
    }

    res.json({
      index,
      token: index === 'NIFTY' ? 'NSE|26000' : 'BSE|1',
      sessionDate,
      isLiveFeed: bars.length > 0,
      ltp: ltp ? ltp.toNumber() : fallbackBars[fallbackBars.length - 1]?.close ?? null,
      official0915Open: open0915 ? open0915.toNumber() : fallbackBars[0]?.open ?? null,
      candles:
        bars.length > 0
          ? bars.map((b) => ({
              time: b.timeSec,
              open: b.open.toNumber(),
              high: b.high.toNumber(),
              low: b.low.toNumber(),
              close: b.close.toNumber(),
            }))
          : fallbackBars,
    });
  });

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'Validation error',
        details: err.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(400).json({ error: message });
  });

  return app;
}
