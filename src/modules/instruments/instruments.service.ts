import { IndexSymbol, OptionType } from '../../shared/types';
import { store, StoredInstrument } from '../../database/store';
import {
  formatOptionContractSymbol,
  generateHolidayAdjustedExpiries,
  selectWeeklyExpiry,
} from '../strategy/strategy-rules';
import { getIstParts } from '../../common/time';

export class InstrumentsService {
  public getLotSize(index: IndexSymbol): number {
    return store.getState().lotSizes[index];
  }

  public getAvailableExpiries(index: IndexSymbol): string[] {
    return store.getState().expiryCalendar[index] || [];
  }

  public selectNextWeeklyExpiry(index: IndexSymbol, tradingDate: string): string | null {
    const expiries = this.getAvailableExpiries(index);
    return selectWeeklyExpiry(index, tradingDate, expiries);
  }

  public validateContract(params: {
    index: IndexSymbol;
    expiryDate: string;
    strike: number;
    optionType: OptionType;
  }): StoredInstrument | null {
    const state = store.getState();
    const found = state.instruments.find(
      (i) =>
        i.index === params.index &&
        i.expiryDate === params.expiryDate &&
        i.strike === params.strike &&
        i.optionType === params.optionType &&
        i.isActive
    );
    if (found) return found;

    // If expiry is valid in the official expiry calendar and strike aligns with official step,
    // dynamically register the contract from the official lot size (simulating broker master lookup)
    const validExpiry = state.expiryCalendar[params.index]?.includes(params.expiryDate);
    const step = params.index === 'NIFTY' ? state.settings.niftyStrikeStep : state.settings.sensexStrikeStep;
    if (validExpiry && params.strike % step === 0 && params.strike > 0) {
      const symbol = formatOptionContractSymbol(
        params.index,
        params.expiryDate,
        params.strike,
        params.optionType
      );
      const inst: StoredInstrument = {
        id: `${params.index === 'NIFTY' ? 'NSE' : 'BSE'}-${params.expiryDate}-${params.strike}-${params.optionType}`,
        index: params.index,
        symbol,
        exchange: params.index === 'NIFTY' ? 'NSE' : 'BSE',
        optionType: params.optionType,
        strike: params.strike,
        expiryDate: params.expiryDate,
        lotSize: state.lotSizes[params.index],
        tickSize: 0.05,
        isActive: true,
        syncedAt: new Date().toISOString(),
      };
      state.instruments.push(inst);
      store.persist();
      return inst;
    }
    return null;
  }

  public syncInstrumentMaster(): {
    syncedAt: string;
    totalContracts: number;
    lotSizes: Record<IndexSymbol, number>;
    expiries: Record<IndexSymbol, string[]>;
  } {
    const state = store.getState();
    const todayIst = getIstParts().dateStr;
    state.expiryCalendar = {
      NIFTY: generateHolidayAdjustedExpiries('NIFTY', todayIst, 8),
      SENSEX: generateHolidayAdjustedExpiries('SENSEX', todayIst, 8),
    };
    const now = new Date().toISOString();
    state.instrumentMasterSyncedAt = now;
    store.persist();
    store.addAuditLog('INSTRUMENTS', 'MASTER_SYNCED', {
      niftyExpiries: state.expiryCalendar.NIFTY.slice(0, 4),
      sensexExpiries: state.expiryCalendar.SENSEX.slice(0, 4),
      lotSizes: state.lotSizes,
    });
    return {
      syncedAt: now,
      totalContracts: state.instruments.length,
      lotSizes: state.lotSizes,
      expiries: state.expiryCalendar,
    };
  }

  public getInstrumentOverview() {
    const state = store.getState();
    const todayIst = getIstParts().dateStr;
    return {
      synced: Boolean(state.instrumentMasterSyncedAt),
      lastSyncedUtc: state.instrumentMasterSyncedAt,
      totalContracts: state.instruments.length,
      NIFTY: {
        index: 'NIFTY' as IndexSymbol,
        exchange: 'NSE',
        lotSize: state.lotSizes.NIFTY,
        strikeStep: state.settings.niftyStrikeStep,
        availableExpiries: state.expiryCalendar.NIFTY.slice(0, 6),
        selectedExpiry: selectWeeklyExpiry('NIFTY', todayIst, state.expiryCalendar.NIFTY),
        selectedStrike: state.engineStates.NIFTY.selectedStrike,
        selectedOptionType: state.engineStates.NIFTY.signalDirection,
        contractSymbol: state.engineStates.NIFTY.contractSymbol,
      },
      SENSEX: {
        index: 'SENSEX' as IndexSymbol,
        exchange: 'BSE',
        lotSize: state.lotSizes.SENSEX,
        strikeStep: state.settings.sensexStrikeStep,
        availableExpiries: state.expiryCalendar.SENSEX.slice(0, 6),
        selectedExpiry: selectWeeklyExpiry('SENSEX', todayIst, state.expiryCalendar.SENSEX),
        selectedStrike: state.engineStates.SENSEX.selectedStrike,
        selectedOptionType: state.engineStates.SENSEX.signalDirection,
        contractSymbol: state.engineStates.SENSEX.contractSymbol,
      },
    };
  }
}

export const instrumentsService = new InstrumentsService();
