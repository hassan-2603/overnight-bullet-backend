import crypto from 'crypto';
import Decimal from 'decimal.js';
import { z } from 'zod';
import {
  AllocationPreview,
  SizingMode,
  StrategySettingsDTO,
  TradingMode,
} from '../../shared/types';
import { store } from '../../database/store';
import { prisma } from '../../database/prisma';
import { calculatePositionSizing } from '../strategy/strategy-rules';
import { marketDataService } from '../market-data/market-data.service';
import { zebuMyntClient } from '../broker/zebu-mynt.client';
import { norenWstpClient } from '../broker/noren-wstp.client';

export const updateSettingsSchema = z
  .object({
    totalCapital: z.number().min(10_000, 'Total capital must be at least ₹10,000').max(1_000_000_000),
    startingCapital: z.number().min(10_000).max(1_000_000_000).optional(),
    niftyAllocationPct: z.number().min(0).max(100),
    sensexAllocationPct: z.number().min(0).max(100),
    sensex0920AllocationPct: z.number().min(0).max(100).optional(),
    sensex0920SizingMode: z.enum(['COMPOUNDING', 'FIXED_PREMIUM']).optional(),
    sensex0920StartingCapital: z.number().min(0).max(1_000_000_000).optional(),
    sizingMode: z.enum(['COMPOUNDING', 'FIXED_PREMIUM']),
    tradingMode: z.enum(['PAPER', 'LIVE']).optional(),
    liveTradingConfirmed: z.boolean().optional(),
    niftyEnabled: z.boolean().optional(),
    sensexEnabled: z.boolean().optional(),
    sensex0920Enabled: z.boolean().optional(),
    brokeragePerLotPerOrder: z.number().min(0).max(500).optional(),
  })
  .refine((data) => data.niftyAllocationPct + data.sensexAllocationPct <= 100, {
    message: 'Combined NIFTY + SENSEX allocation on main account cannot exceed 100%',
    path: ['sensexAllocationPct'],
  });

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;

export class SettingsService {
  public getCurrentSettings(): StrategySettingsDTO {
    return { ...store.getState().settings };
  }

  public getVersionHistory() {
    return store.getState().settingsVersions;
  }

  public computePreview(input: {
    totalCapital: number;
    startingCapital?: number;
    niftyAllocationPct: number;
    sensexAllocationPct: number;
    sensex0920AllocationPct?: number;
    sensex0920Capital?: number;
    sensex0920SizingMode?: SizingMode;
    sensex0920StartingCapital?: number;
    sizingMode: SizingMode;
    niftyEnabled?: boolean;
    sensexEnabled?: boolean;
    sensex0920Enabled?: boolean;
  }): AllocationPreview {
    const state = store.getState();
    const currentSettings = state.settings;
    const niftyEnabled = input.niftyEnabled ?? currentSettings.niftyEnabled;
    const sensexEnabled = input.sensexEnabled ?? currentSettings.sensexEnabled;
    const sensex0920Enabled = input.sensex0920Enabled ?? (currentSettings.sensex0920Enabled ?? true);
    const startingCapital = input.startingCapital ?? input.totalCapital;
    const basisCapital =
      input.sizingMode === 'COMPOUNDING' ? input.totalCapital : startingCapital;

    const niftySamplePrem =
      state.engineStates.NIFTY.currentOptionPremium ??
      marketDataService.getSamplePreviewPremium('NIFTY');
    const sensexSamplePrem =
      state.engineStates.SENSEX.currentOptionPremium ??
      marketDataService.getSamplePreviewPremium('SENSEX');

    const niftyAllocPct = niftyEnabled ? input.niftyAllocationPct : 0;
    const sensexAllocPct = sensexEnabled ? input.sensexAllocationPct : 0;
    const sensex0920AllocPct = sensex0920Enabled
      ? (input.sensex0920AllocationPct ?? currentSettings.sensex0920AllocationPct ?? 0)
      : 0;
    const s0920Cap = Math.max(0, input.sensex0920Capital ?? 0);

    const niftySizing = calculatePositionSizing({
      currentCapital: input.totalCapital,
      startingCapital,
      allocationPct: niftyAllocPct,
      sizingMode: input.sizingMode,
      optionPremium: niftySamplePrem,
      lotSize: state.lotSizes.NIFTY,
    });

    const sensexSizing = calculatePositionSizing({
      currentCapital: input.totalCapital,
      startingCapital,
      allocationPct: sensexAllocPct,
      sizingMode: input.sizingMode,
      optionPremium: sensexSamplePrem,
      lotSize: state.lotSizes.SENSEX,
    });

    // Overnight SENSEX 09:20 strictly sizes from its own dedicated Zebu account margin / fixed capital
    const s0920SizingMode = currentSettings.sensex0920SizingMode ?? 'COMPOUNDING';
    const s0920StartCap =
      currentSettings.sensex0920StartingCapital && currentSettings.sensex0920StartingCapital > 0
        ? currentSettings.sensex0920StartingCapital
        : s0920Cap;
    const sensex0920Sizing = calculatePositionSizing({
      currentCapital: s0920Cap,
      startingCapital: s0920StartCap,
      allocationPct: sensex0920AllocPct,
      sizingMode: s0920SizingMode,
      optionPremium: sensexSamplePrem,
      lotSize: state.lotSizes.SENSEX,
    });

    // Main account combined & unused reserve (strictly NIFTY + SENSEX on main account)
    const combinedAllocationAmount = Number(
      (niftySizing.allocationAmount + sensexSizing.allocationAmount).toFixed(2)
    );
    const combinedAllocationPct = Number((niftyAllocPct + sensexAllocPct).toFixed(2));
    const unusedCapitalAmount = Number(
      Math.max(0, input.totalCapital - combinedAllocationAmount).toFixed(2)
    );
    const unusedCapitalPct = Number(Math.max(0, 100 - combinedAllocationPct).toFixed(2));

    return {
      totalCapital: input.totalCapital,
      basisCapital,
      sizingMode: input.sizingMode,
      niftyAllocationAmount: niftySizing.allocationAmount,
      sensexAllocationAmount: sensexSizing.allocationAmount,
      sensex0920AllocationAmount: sensex0920Sizing.allocationAmount,
      combinedAllocationAmount,
      combinedAllocationPct,
      unusedCapitalAmount,
      unusedCapitalPct,
      nifty: {
        enabled: niftyEnabled,
        allocationAmount: niftySizing.allocationAmount,
        lotSize: state.lotSizes.NIFTY,
        samplePremium: niftySamplePrem,
        costPerLot: niftySizing.costPerLot,
        affordableLots: niftySizing.affordableLots,
        totalQuantity: niftySizing.totalQuantity,
        estimatedInvested: niftySizing.amountInvested,
        skipReason: niftyEnabled ? niftySizing.skipReason : 'NIFTY disabled',
      },
      sensex: {
        enabled: sensexEnabled,
        allocationAmount: sensexSizing.allocationAmount,
        lotSize: state.lotSizes.SENSEX,
        samplePremium: sensexSamplePrem,
        costPerLot: sensexSizing.costPerLot,
        affordableLots: sensexSizing.affordableLots,
        totalQuantity: sensexSizing.totalQuantity,
        estimatedInvested: sensexSizing.amountInvested,
        skipReason: sensexEnabled ? sensexSizing.skipReason : 'SENSEX disabled',
      },
      sensex0920: {
        enabled: sensex0920Enabled,
        allocationAmount: sensex0920Sizing.allocationAmount,
        lotSize: state.lotSizes.SENSEX,
        samplePremium: sensexSamplePrem,
        costPerLot: sensex0920Sizing.costPerLot,
        affordableLots: sensex0920Sizing.affordableLots,
        totalQuantity: sensex0920Sizing.totalQuantity,
        estimatedInvested: sensex0920Sizing.amountInvested,
        skipReason: !sensex0920Enabled
          ? 'SENSEX 09:20 disabled'
          : sensex0920AllocPct <= 0
          ? 'Set % > 0 to enable SENSEX 09:20'
          : s0920Cap <= 0
          ? 'Dedicated account margin is ₹0 (loads at 08:45 AM IST)'
          : sensex0920Sizing.skipReason,
      },
    };
  }

  public validateLiveTradingEligibility(confirmRequested: boolean): {
    eligible: boolean;
    checks: Array<{ key: string; label: string; passed: boolean; message: string }>;
  } {
    const state = store.getState();
    const zebuConnected = zebuMyntClient.isAuthenticated();
    const wsConnected = norenWstpClient.isConnected();
    const checks = [
      {
        key: 'broker',
        label: 'Live Zebu MYNT Connection',
        passed: zebuConnected,
        message: zebuConnected
          ? 'Zebu MYNT QuickAuth connected'
          : 'Connect Zebu MYNT QuickAuth below first',
      },
      {
        key: 'marketData',
        label: 'Live NorenWSTP Feed',
        passed: wsConnected,
        message: wsConnected ? 'NorenWSTP live stream active' : 'NorenWSTP WebSocket offline',
      },
      {
        key: 'instrumentMaster',
        label: 'Instrument Master Verification',
        passed: Boolean(state.instrumentMasterSyncedAt) && state.instruments.length > 0,
        message: state.instrumentMasterSyncedAt
          ? `Synced (${state.instruments.length} contracts)`
          : 'Not synced',
      },
      {
        key: 'capitalSettings',
        label: 'Saved Capital Settings',
        passed: state.settings.totalCapital >= 10_000,
        message: `Total capital ₹${state.settings.totalCapital.toLocaleString('en-IN')}`,
      },
      {
        key: 'confirmation',
        label: 'Explicit User Confirmation',
        passed: confirmRequested,
        message: confirmRequested ? 'Explicitly confirmed' : 'Confirmation checkbox required',
      },
    ];

    return {
      eligible: checks.every((c) => c.passed),
      checks,
    };
  }

  public saveSettings(rawInput: unknown): {
    settings: StrategySettingsDTO;
    preview: AllocationPreview;
    version: number;
  } {
    const parsed = updateSettingsSchema.parse(rawInput);
    const state = store.getState();
    const current = state.settings;

    const requestedMode: TradingMode = parsed.tradingMode ?? current.tradingMode;
    if (requestedMode === 'LIVE') {
      const gate = this.validateLiveTradingEligibility(Boolean(parsed.liveTradingConfirmed));
      if (!gate.eligible) {
        const failed = gate.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.label}: ${c.message}`)
          .join('; ');
        throw new Error(`Cannot enable LIVE trading — ${failed}`);
      }
    }

    const preview = this.computePreview({
      totalCapital: parsed.totalCapital,
      startingCapital: parsed.startingCapital ?? current.startingCapital,
      niftyAllocationPct: parsed.niftyAllocationPct,
      sensexAllocationPct: parsed.sensexAllocationPct,
      sensex0920AllocationPct:
        parsed.sensex0920AllocationPct ?? current.sensex0920AllocationPct ?? 0,
      sensex0920SizingMode:
        parsed.sensex0920SizingMode ?? current.sensex0920SizingMode ?? 'COMPOUNDING',
      sensex0920StartingCapital:
        parsed.sensex0920StartingCapital ?? current.sensex0920StartingCapital ?? 0,
      sizingMode: parsed.sizingMode,
      niftyEnabled: parsed.niftyEnabled ?? current.niftyEnabled,
      sensexEnabled: parsed.sensexEnabled ?? current.sensexEnabled,
      sensex0920Enabled: parsed.sensex0920Enabled ?? (current.sensex0920Enabled ?? true),
    });

    const nextVersion = current.version + 1;
    const savedAt = new Date().toISOString();

    const updated: StrategySettingsDTO = {
      ...current,
      version: nextVersion,
      totalCapital: parsed.totalCapital,
      startingCapital: parsed.startingCapital ?? parsed.totalCapital,
      niftyAllocationPct: parsed.niftyAllocationPct,
      sensexAllocationPct: parsed.sensexAllocationPct,
      sensex0920AllocationPct:
        parsed.sensex0920AllocationPct ?? current.sensex0920AllocationPct ?? 0,
      sensex0920SizingMode:
        parsed.sensex0920SizingMode ?? current.sensex0920SizingMode ?? 'COMPOUNDING',
      sensex0920StartingCapital:
        parsed.sensex0920StartingCapital ?? current.sensex0920StartingCapital ?? 0,
      sizingMode: parsed.sizingMode,
      tradingMode: requestedMode,
      liveTradingConfirmed: requestedMode === 'LIVE' ? Boolean(parsed.liveTradingConfirmed) : false,
      niftyEnabled: parsed.niftyEnabled ?? current.niftyEnabled,
      sensexEnabled: parsed.sensexEnabled ?? current.sensexEnabled,
      sensex0920Enabled: parsed.sensex0920Enabled ?? (current.sensex0920Enabled ?? true),
      brokeragePerLotPerOrder:
        parsed.brokeragePerLotPerOrder ?? current.brokeragePerLotPerOrder,
      savedAt,
    };

    state.settings = updated;
    state.settingsVersions.unshift({
      id: crypto.randomUUID(),
      version: nextVersion,
      snapshot: { ...updated },
      preview,
      savedAt,
    });
    store.persist();

    // Persist asynchronously to PostgreSQL TradingConfig so live engine & DB stay in sync
    void prisma.tradingConfig
      .create({
        data: {
          version: nextVersion,
          totalCapital: new Decimal(updated.totalCapital).toFixed(4),
          startingCapital: new Decimal(updated.startingCapital).toFixed(4),
          niftyAllocationPct: new Decimal(updated.niftyAllocationPct).toFixed(4),
          sensexAllocationPct: new Decimal(updated.sensexAllocationPct).toFixed(4),
          sensex0920AllocationPct: new Decimal(updated.sensex0920AllocationPct ?? 0).toFixed(4),
          sizingMode: updated.sizingMode,
          tradingMode: updated.tradingMode,
          liveTradingConfirmed: updated.liveTradingConfirmed,
          niftyEnabled: updated.niftyEnabled,
          sensexEnabled: updated.sensexEnabled,
          sensex0920Enabled: updated.sensex0920Enabled ?? true,
          brokeragePerLotPerOrder: new Decimal(updated.brokeragePerLotPerOrder).toFixed(4),
        },
      })
      .catch(() => {});

    store.addAuditLog(
      'SETTINGS',
      'SETTINGS_SAVED',
      {
        version: nextVersion,
        totalCapital: updated.totalCapital,
        niftyAllocationPct: updated.niftyAllocationPct,
        sensexAllocationPct: updated.sensexAllocationPct,
        sizingMode: updated.sizingMode,
        tradingMode: updated.tradingMode,
      },
      'StrategySettings',
      updated.id
    );

    return { settings: updated, preview, version: nextVersion };
  }
}

export const settingsService = new SettingsService();
