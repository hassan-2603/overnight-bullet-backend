import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import Decimal from 'decimal.js';
import {
  OVERNIGHT_SENSEX_0920_BROKER_NAME,
  StrategyZebuAuthService,
  maskUserId,
} from '../src/modules/broker/strategy-zebu-auth.service';
import { ZebuMyntClient } from '../src/modules/broker/zebu-mynt.client';
import { ZebuLiveExecutionEngine } from '../src/modules/execution/zebu-execution.engine';
import { prisma } from '../src/database/prisma';
import { store } from '../src/database/store';
import { env } from '../src/config/env';

describe('Overnight SENSEX 09:20 — Isolated Dedicated Zebu QuickAuth & Guards', () => {
  let dbRows: Array<Record<string, any>> = [];

  beforeAll(() => {
    if (!env.CREDENTIAL_ENCRYPTION_KEY) {
      (env as any).CREDENTIAL_ENCRYPTION_KEY = crypto
        .randomBytes(32)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    }
  });

  beforeEach(() => {
    dbRows = [];
    vi.restoreAllMocks();

    vi.spyOn(prisma.brokerAccount, 'findFirst').mockImplementation(async (args: any) => {
      const bn = args?.where?.brokerName;
      const matches = bn ? dbRows.filter((r) => r.brokerName === bn) : [...dbRows];
      return (matches[matches.length - 1] as any) || null;
    });

    vi.spyOn(prisma.brokerAccount, 'create').mockImplementation(async (args: any) => {
      const row = { id: dbRows.length + 1, ...args.data };
      dbRows.push(row);
      return row as any;
    });

    vi.spyOn(prisma.brokerAccount, 'update').mockImplementation(async (args: any) => {
      const row = dbRows.find((r) => r.id === args.where.id);
      if (row) Object.assign(row, args.data);
      return row as any;
    });

    vi.spyOn(prisma.executionLog, 'create').mockResolvedValue({} as any);
    vi.spyOn(prisma.tradingConfig, 'updateMany').mockResolvedValue({ count: 1 } as any);
  });

  it('1. Masks user IDs safely and connects via dedicated QuickAuth under isolated brokerName', async () => {
    expect(maskUserId('47000S24')).toBe('47****24');

    const dedicatedClient = new ZebuMyntClient();
    const quickAuthSpy = vi.spyOn(dedicatedClient, 'quickAuth').mockResolvedValue({
      uid: '47000S24',
      actid: '47000S24',
      susertoken: 'DEDICATED_SUSER_TOKEN_XYZ',
    });
    vi.spyOn(dedicatedClient, 'getLimits').mockResolvedValue({
      cash: new Decimal(2_500_000),
      payin: new Decimal(0),
      brkcollamt: new Decimal(0),
      marginused: new Decimal(0),
      availableMargin: new Decimal(2_500_000),
    });

    const auth = new StrategyZebuAuthService(OVERNIGHT_SENSEX_0920_BROKER_NAME, dedicatedClient);
    const state = await auth.connect({
      user_id: '47000S24',
      password: 'SecretPassword!',
      factor2: '123456',
      vendor_code: '47000S24_U',
      api_secret: 'MyApiSecret',
    });

    expect(quickAuthSpy).toHaveBeenCalledTimes(1);
    expect(dbRows).toHaveLength(1);
    expect(dbRows[0].brokerName).toBe('zebu_strategy_overnight_sensex_0920');
    expect(dbRows[0].encryptedSession).not.toContain('DEDICATED_SUSER_TOKEN_XYZ'); // Fernet-encrypted
    expect(state.broker_connected).toBe(true);
    expect(state.broker_user_id_masked).toBe('47****24');
    expect(state.available_margin).toBe(2_500_000);
    // Zero secrets exposed in state DTO
    expect(JSON.stringify(state)).not.toContain('DEDICATED_SUSER_TOKEN_XYZ');
    expect(JSON.stringify(state)).not.toContain('SecretPassword!');
  });

  it('2. Auto-expires at 06:00:00 AM IST, marks isConnected=false, and blocks LIVE start', async () => {
    const dedicatedClient = new ZebuMyntClient();
    vi.spyOn(dedicatedClient, 'quickAuth').mockResolvedValue({
      uid: '47000S24',
      actid: '47000S24',
      susertoken: 'TOKEN_BEFORE_0600',
    });
    vi.spyOn(dedicatedClient, 'getLimits').mockRejectedValue(new Error('skip'));

    const auth = new StrategyZebuAuthService(OVERNIGHT_SENSEX_0920_BROKER_NAME, dedicatedClient);
    await auth.connect({
      user_id: '47000S24',
      password: 'pw',
      factor2: '111222',
      vendor_code: '47000S24_U',
      api_secret: 'sec',
    });

    // Simulate clock moving past expiresAt (06:00:00 AM IST)
    const afterExpiry = new Date(dbRows[0].expiresAt.getTime() + 1000);
    const active = await auth.getActiveSession(afterExpiry);
    expect(active).toBeNull();
    expect(dbRows[0].isConnected).toBe(false);

    await expect(
      auth.assertLiveEligibility({
        mainActiveUid: '47000S34',
        mainStrategiesLive: true,
        now: afterExpiry,
      })
    ).rejects.toThrow(
      'Connect a dedicated Zebu MYNT account inside Overnight SENSEX 09:20 before starting LIVE mode.'
    );
  });

  it('3. Blocks LIVE mode if Overnight SENSEX 09:20 uses the same Client ID as the main website while main strategies are LIVE', async () => {
    const dedicatedClient = new ZebuMyntClient();
    vi.spyOn(dedicatedClient, 'quickAuth').mockResolvedValue({
      uid: '47000S34',
      actid: '47000S34',
      susertoken: 'SAME_UID_TOKEN',
    });
    vi.spyOn(dedicatedClient, 'getLimits').mockRejectedValue(new Error('skip'));

    const auth = new StrategyZebuAuthService(OVERNIGHT_SENSEX_0920_BROKER_NAME, dedicatedClient);
    await auth.connect({
      user_id: '47000S34',
      password: 'pw',
      factor2: '111222',
      vendor_code: '47000S34_U',
      api_secret: 'sec',
    });

    // Same Client ID as main account -> MUST be blocked
    await expect(
      auth.assertLiveEligibility({ mainActiveUid: '47000S34', mainStrategiesLive: true })
    ).rejects.toThrow(/cannot use the same Zebu account/i);

    // Different Client ID from main account -> allowed
    const sess = await auth.assertLiveEligibility({
      mainActiveUid: '99999X99',
      mainStrategiesLive: true,
    });
    expect(sess.uid).toBe('47000S34');
  });

  it('4. Disconnect clears encrypted token, pauses LIVE automation, and does NOT place any exit orders', async () => {
    const dedicatedClient = new ZebuMyntClient();
    const placeOrderSpy = vi.spyOn(dedicatedClient, 'placeOrder');
    vi.spyOn(dedicatedClient, 'quickAuth').mockResolvedValue({
      uid: '47000S24',
      actid: '47000S24',
      susertoken: 'ACTIVE_TOKEN',
    });
    vi.spyOn(dedicatedClient, 'getLimits').mockRejectedValue(new Error('skip'));

    const st = store.getState();
    const prevMode = st.settings.tradingMode;
    const prevEnabled = st.settings.sensex0920Enabled;
    st.settings.tradingMode = 'LIVE';
    st.settings.sensex0920Enabled = true;

    const auth = new StrategyZebuAuthService(OVERNIGHT_SENSEX_0920_BROKER_NAME, dedicatedClient);
    await auth.connect({
      user_id: '47000S24',
      password: 'pw',
      factor2: '111222',
      vendor_code: '47000S24_U',
      api_secret: 'sec',
    });

    const afterDisconnect = await auth.disconnect();
    expect(afterDisconnect.broker_connected).toBe(false);
    expect(afterDisconnect.broker_user_id_masked).toBeNull();
    expect(dbRows[0].encryptedSession).toBeNull();
    expect(dbRows[0].expiresAt).toBeNull();
    expect(st.settings.sensex0920Enabled).toBe(false);
    expect(placeOrderSpy).not.toHaveBeenCalled();

    st.settings.tradingMode = prevMode;
    st.settings.sensex0920Enabled = prevEnabled;
  });

  it('5. Overnight SENSEX 09:20 exit strictly uses its dedicated ZebuMyntClient and NEVER touches main website client', async () => {
    const mainClient = new ZebuMyntClient();
    mainClient.setSession({ uid: '47000S34', actid: '47000S34', susertoken: 'MAIN_TOKEN' });
    const mainPlaceOrderSpy = vi.spyOn(mainClient, 'placeOrder');
    const mainPosBookSpy = vi.spyOn(mainClient, 'getPositionBook');

    const dedicatedClient = new ZebuMyntClient();
    vi.spyOn(dedicatedClient, 'quickAuth').mockResolvedValue({
      uid: '47000S24',
      actid: '47000S24',
      susertoken: 'DEDICATED_TOKEN',
    });
    vi.spyOn(dedicatedClient, 'getLimits').mockRejectedValue(new Error('skip'));
    vi.spyOn(dedicatedClient, 'getQuotes').mockResolvedValue({
      lp: new Decimal(500),
      open: new Decimal(500),
      high: new Decimal(505),
      low: new Decimal(495),
      close: new Decimal(500),
      tickSize: new Decimal(0.05),
      lotSize: 20,
    });
    vi.spyOn(dedicatedClient, 'getOrderBook').mockResolvedValue([]);
    vi.spyOn(dedicatedClient, 'getTradeBook').mockResolvedValue([]);
    const dedicatedPosSpy = vi
      .spyOn(dedicatedClient, 'getPositionBook')
      .mockResolvedValueOnce([
        { exch: 'BFO', tsym: 'SENSEX26D2483900CE', netqty: '200', daysellavgprc: '0', prd: 'M' } as any,
      ])
      .mockResolvedValueOnce([
        { exch: 'BFO', tsym: 'SENSEX26D2483900CE', netqty: '0', daysellavgprc: '495.00', prd: 'M' } as any,
      ]);
    const dedicatedPlaceSpy = vi
      .spyOn(dedicatedClient, 'placeOrder')
      .mockResolvedValue({ norenordno: 'ORD_DED_1', stat: 'Ok' });

    const auth = new StrategyZebuAuthService(OVERNIGHT_SENSEX_0920_BROKER_NAME, dedicatedClient);
    await auth.connect({
      user_id: '47000S24',
      password: 'pw',
      factor2: '123456',
      vendor_code: '47000S24_U',
      api_secret: 'sec',
    });

    vi.spyOn(prisma.position, 'findMany').mockResolvedValue([
      {
        id: 'pos_0920_1',
        index: 'SENSEX',
        exchange: 'BFO',
        token: '999999',
        contractSymbol: 'SENSEX26D2483900CE',
        optionType: 'CE',
        strike: 83900,
        expiryDate: '2026-12-24',
        entryDate: '2026-12-18',
        exitTimeIst: '09:20',
        entryPremium: new Decimal(450),
        originalStopLoss: new Decimal(0),
        activeStopLoss: new Decimal(0),
        currentLtp: new Decimal(500),
        lotSize: 20,
        freezeQty: 1000,
        tickSize: new Decimal(0.05),
        openQuantity: 200,
        slCoveredQty: 0,
        status: 'OPEN',
        slActive: false,
      } as any,
    ]);
    vi.spyOn(prisma.position, 'update').mockResolvedValue({} as any);
    vi.spyOn(prisma.orderSlice, 'create').mockResolvedValue({} as any);
    vi.spyOn(prisma, '$transaction').mockResolvedValue(undefined as any);

    const engine = new ZebuLiveExecutionEngine(mainClient, auth);
    await engine.executeMandatoryExit0920('2026-12-21');

    // Dedicated client placed the exit order; main website client was NEVER touched!
    expect(dedicatedPlaceSpy).toHaveBeenCalledTimes(1);
    expect(dedicatedPosSpy).toHaveBeenCalled();
    expect(mainPlaceOrderSpy).not.toHaveBeenCalled();
    expect(mainPosBookSpy).not.toHaveBeenCalled();
  });
});
