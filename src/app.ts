import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { env } from './config/env';
import { store } from './database/store';
import { prisma } from './database/prisma';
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
import { overnightSensex0920AuthService } from './modules/broker/strategy-zebu-auth.service';
import { zebuMyntClient } from './modules/broker/zebu-mynt.client';
import { zebuLiveEngine } from './modules/execution/zebu-execution.engine';
import { realtimeCandleService } from './modules/market-data/realtime-candle.service';
import {
  calculateAtmStrike,
  calculatePositionSizing,
  evaluateSignalDirection,
} from './modules/strategy/strategy-rules';
import { getIstParts } from './common/time';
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
  app.get('/api/dashboard/summary', async (_req, res, next) => {
    try {
      const summary = await dashboardService.getDashboardSummary();
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/dashboard/trade-calendar', async (req, res, next) => {
    try {
      const month = req.query.month ? String(req.query.month) : undefined;
      res.json(await dashboardService.getTradeCalendar(month));
    } catch (err) {
      next(err);
    }
  });

  // Settings
  app.get('/api/settings', async (_req, res) => {
    const settings = settingsService.getCurrentSettings();
    const s0920State = await overnightSensex0920AuthService.getState().catch(() => null);
    const preview = settingsService.computePreview({
      totalCapital: settings.totalCapital,
      startingCapital: settings.startingCapital,
      niftyAllocationPct: settings.niftyAllocationPct,
      sensexAllocationPct: settings.sensexAllocationPct,
      sensex0920AllocationPct: settings.sensex0920AllocationPct ?? 0,
      sensex0920Capital: s0920State?.available_margin ?? 0,
      sizingMode: settings.sizingMode,
      niftyEnabled: settings.niftyEnabled,
      sensexEnabled: settings.sensexEnabled,
      sensex0920Enabled: settings.sensex0920Enabled ?? true,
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

  app.post('/api/settings/preview', async (req, res, next) => {
    try {
      const s0920State = await overnightSensex0920AuthService.getState().catch(() => null);
      const preview = settingsService.computePreview({
        totalCapital: Number(req.body.totalCapital),
        startingCapital:
          req.body.startingCapital != null ? Number(req.body.startingCapital) : undefined,
        niftyAllocationPct: Number(req.body.niftyAllocationPct),
        sensexAllocationPct: Number(req.body.sensexAllocationPct),
        sensex0920AllocationPct:
          req.body.sensex0920AllocationPct != null
            ? Number(req.body.sensex0920AllocationPct)
            : 0,
        sensex0920Capital: s0920State?.available_margin ?? 0,
        sizingMode: req.body.sizingMode as SizingMode,
        niftyEnabled: req.body.niftyEnabled,
        sensexEnabled: req.body.sensexEnabled,
        sensex0920Enabled: req.body.sensex0920Enabled,
      });
      res.json({ preview });
    } catch (err) {
      next(err);
    }
  });

  app.put('/api/settings', async (req, res, next) => {
    try {
      const body = req.body as Record<string, unknown>;
      const current = settingsService.getCurrentSettings();
      const requestedMode = (body.tradingMode as string | undefined) ?? current.tradingMode;
      const s0920Enabled =
        body.sensex0920Enabled !== undefined
          ? Boolean(body.sensex0920Enabled)
          : current.sensex0920Enabled ?? true;
      const s0920Pct =
        body.sensex0920AllocationPct !== undefined
          ? Number(body.sensex0920AllocationPct)
          : current.sensex0920AllocationPct ?? 0;
      const mainLive =
        Boolean(body.niftyEnabled ?? current.niftyEnabled) ||
        Boolean(body.sensexEnabled ?? current.sensexEnabled);

      // Mandatory safety guard: require dedicated non-colliding Zebu account before LIVE for Overnight SENSEX 09:20
      if (requestedMode === 'LIVE' && s0920Enabled && s0920Pct > 0) {
        await overnightSensex0920AuthService.assertLiveEligibility({
          mainActiveUid: zebuMyntClient.getSession()?.uid ?? null,
          mainStrategiesLive: mainLive,
        });
      }

      const result = settingsService.saveSettings(req.body);
      wsHub.broadcast('settings:updated', result.settings);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Dedicated isolated Zebu MYNT QuickAuth endpoints ONLY for Overnight SENSEX 09:20
  app.get('/api/strategies/overnight-sensex-0920/state', async (_req, res) => {
    const state = await overnightSensex0920AuthService.getState();
    res.json(state);
  });

  app.post('/api/strategies/overnight-sensex-0920/account/connect', async (req, res, next) => {
    try {
      const state = await overnightSensex0920AuthService.connect(req.body);
      wsHub.broadcast('strategy:sensex0920:auth', state);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/strategies/overnight-sensex-0920/account/disconnect', async (_req, res, next) => {
    try {
      const state = await overnightSensex0920AuthService.disconnect();
      wsHub.broadcast('strategy:sensex0920:auth', state);
      res.json(state);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/strategies/overnight-sensex-0920/limits', async (_req, res, next) => {
    try {
      const limits = await overnightSensex0920AuthService.refreshLiveLimits();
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

  app.put('/api/strategies/overnight-sensex-0920/config', async (req, res, next) => {
    try {
      const b = (req.body || {}) as Record<string, unknown>;
      const current = settingsService.getCurrentSettings();
      const allocPct =
        b.allocation_pct !== undefined
          ? Number(b.allocation_pct)
          : current.sensex0920AllocationPct ?? 0;
      const sizingMode =
        b.sizing_mode === 'FIXED_PREMIUM' || b.sizing_mode === 'COMPOUNDING'
          ? b.sizing_mode
          : current.sensex0920SizingMode ?? 'COMPOUNDING';
      const startingCap =
        b.starting_capital !== undefined
          ? Number(b.starting_capital)
          : current.sensex0920StartingCapital ?? 0;
      const enabled =
        b.enabled !== undefined ? Boolean(b.enabled) : current.sensex0920Enabled ?? true;

      if (!Number.isFinite(allocPct) || allocPct < 0 || allocPct > 100) {
        res.status(400).json({ error: 'allocation_pct must be between 0 and 100' });
        return;
      }
      if (!Number.isFinite(startingCap) || startingCap < 0) {
        res.status(400).json({ error: 'starting_capital must be >= 0' });
        return;
      }

      // Enforce dedicated non-colliding account guard when LIVE and allocation > 0
      if (current.tradingMode === 'LIVE' && enabled && allocPct > 0) {
        await overnightSensex0920AuthService.assertLiveEligibility({
          mainActiveUid: zebuMyntClient.getSession()?.uid ?? null,
          mainStrategiesLive: Boolean(current.niftyEnabled || current.sensexEnabled),
        });
      }

      const st = store.getState();
      st.settings.sensex0920AllocationPct = allocPct;
      st.settings.sensex0920SizingMode = sizingMode;
      st.settings.sensex0920StartingCapital = startingCap;
      st.settings.sensex0920Enabled = enabled;
      store.persist();

      const updatedState = await overnightSensex0920AuthService.getState();
      wsHub.broadcast('strategy:sensex0920:auth', updatedState);
      res.json(updatedState);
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

  // Positions & Paper Execution Controls (ONLY Overnight Bullet's own positions — never pre-existing broker trades)
  app.get('/api/positions', async (_req, res) => {
    const liveDbPositions = await zebuLiveEngine.getLiveOpenPositionsFromDb();
    const paperPositions = executionEngine.getOpenPositions();
    let liveOrders: Array<Record<string, unknown>> = [];
    let liveSlEvents: Array<Record<string, unknown>> = [];
    try {
      const dbOrders = await prisma.orderSlice.findMany({
        orderBy: { createdAt: 'desc' },
        take: 40,
      });
      liveOrders = dbOrders.map((o) => ({
        id: o.id,
        brokerOrderId: o.brokerOrderId,
        index: o.index,
        contractSymbol: o.contractSymbol,
        side: o.side,
        quantity: o.quantity,
        filledQuantity: o.filledQuantity,
        averagePrice: o.averagePrice ? Number(o.averagePrice) : o.limitPrice ? Number(o.limitPrice) : null,
        status: o.status,
        mode: o.mode,
        reason: `${o.purpose} (${o.priceType})`,
        createdAt: o.createdAt.toISOString(),
      }));
      const dbSl = await prisma.stopLossEvent.findMany({
        orderBy: { occurredAtUtc: 'desc' },
        take: 40,
      });
      liveSlEvents = dbSl.map((ev) => ({
        id: ev.id,
        positionId: ev.positionId,
        eventType: ev.eventType,
        triggerPremium: Number(ev.triggerPremium),
        observedPremium: Number(ev.observedPremium),
        eventTimeIst: ev.eventTimeIst,
        occurredAtUtc: ev.occurredAtUtc.toISOString(),
        notes: ev.notes,
      }));
    } catch {
      // ignore if DB unavailable in unit tests
    }

    res.json({
      openPositions: [...liveDbPositions, ...paperPositions],
      recentOrders: [...liveOrders, ...store.getState().orders.slice(0, 30)],
      stopLossEvents: [...liveSlEvents, ...store.getState().stopLossEvents.slice(0, 30)],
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

  app.post('/api/broker/credentials', async (req, res, next) => {
    try {
      const b = (req.body || {}) as Record<string, unknown>;
      const result = await zebuSessionService.saveEncryptedCredentials({
        clientId: String(b.client_id ?? b.clientId ?? ''),
        vendorCode:
          b.vendor_code != null || b.vendorCode != null
            ? String(b.vendor_code ?? b.vendorCode)
            : undefined,
        password: b.password != null ? String(b.password) : undefined,
        apiSecret:
          b.api_secret != null || b.apiSecret != null
            ? String(b.api_secret ?? b.apiSecret)
            : undefined,
        totpOrSecret:
          b.totp_secret != null || b.totpOrSecret != null || b.factor2 != null
            ? String(b.totp_secret ?? b.totpOrSecret ?? b.factor2)
            : undefined,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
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

  // Read-only Live Dry-Run: resolves today's exact NIFTY & SENSEX weekly contracts, official lot sizes, freeze qty & live option premiums (ZERO orders placed)
  app.get('/api/execution/live-dry-run', async (_req, res, next) => {
    try {
      const ist = getIstParts();
      const settings = store.getState().settings;
      const limits = await zebuSessionService.verifyLiveAvailableMargin(ist.dateStr);
      const effectiveCap = Math.min(settings.totalCapital, limits.availableMargin.toNumber());

      const results: Record<string, unknown> = {};
      for (const index of ['NIFTY', 'SENSEX'] as IndexSymbol[]) {
        const open0915 =
          realtimeCandleService.getOfficial0915Open(index, ist.dateStr) ||
          (await zebuMyntClient.fetchOfficial0915Open({ index, tradingDate: ist.dateStr }));
        const ltp = realtimeCandleService.getLatestSpotLtp(index);
        if (!open0915 || !ltp) {
          results[index] = { ready: false, reason: 'Missing live 09:15 open or spot LTP' };
          continue;
        }
        const optType = evaluateSignalDirection(open0915.toNumber(), ltp.toNumber());
        const strike = calculateAtmStrike(index, ltp.toNumber());
        const contract = await zebuMyntClient.resolveOptionContract({
          index,
          strike,
          optionType: optType,
          tradingDate: ist.dateStr,
        });
        if (!contract) {
          results[index] = { ready: false, reason: `Contract not found for ${index} ${strike} ${optType}` };
          continue;
        }
        const quote = await zebuMyntClient.getQuotes(contract.exchange, contract.token);
        const allocPct = index === 'NIFTY' ? settings.niftyAllocationPct : settings.sensexAllocationPct;
        const sizing = calculatePositionSizing({
          currentCapital: effectiveCap,
          startingCapital: settings.startingCapital,
          allocationPct: allocPct,
          sizingMode: settings.sizingMode,
          optionPremium: quote.lp.toNumber(),
          lotSize: contract.lotSize,
        });
        results[index] = {
          ready: true,
          tradingDate: ist.dateStr,
          open0915: open0915.toNumber(),
          currentSpot: ltp.toNumber(),
          direction: optType,
          atmStrike: strike,
          exchange: contract.exchange,
          tsym: contract.tsym,
          dname: contract.dname,
          expiryDate: contract.expiryDate,
          officialLotSize: contract.lotSize,
          freezeQty: contract.freezeQty,
          liveOptionPremium: quote.lp.toNumber(),
          allocationAmount: sizing.allocationAmount,
          affordableLots: sizing.affordableLots,
          totalQuantity: sizing.totalQuantity,
          estimatedInvested: sizing.amountInvested,
        };
      }

      res.json({
        tradingMode: settings.tradingMode,
        savedTotalCapital: settings.totalCapital,
        liveAvailableMargin: limits.availableMargin.toNumber(),
        effectiveCapital: effectiveCap,
        indices: results,
      });
    } catch (err) {
      next(err);
    }
  });

  // Live 1-Minute Market Candles (NIFTY NSE|26000 & SENSEX BSE|1) — strictly real live/TPSeries data only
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

    res.json({
      index,
      token: index === 'NIFTY' ? 'NSE|26000' : 'BSE|1',
      sessionDate: todayDate,
      isLiveFeed: bars.length > 0 || ltp !== null,
      ltp: ltp ? ltp.toNumber() : null,
      official0915Open: open0915 ? open0915.toNumber() : null,
      candles: bars.map((b) => ({
        time: b.timeSec,
        open: b.open.toNumber(),
        high: b.high.toNumber(),
        low: b.low.toNumber(),
        close: b.close.toNumber(),
      })),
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
