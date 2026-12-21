import cron, { ScheduledTask } from 'node-cron';
import { store } from '../../database/store';
import { executionEngine } from '../execution/execution.engine';
import { zebuLiveEngine } from '../execution/zebu-execution.engine';
import { marketDataService } from '../market-data/market-data.service';
import { getIstParts, isTradingDay, IST_TIMEZONE } from '../../common/time';
import { IndexSymbol } from '../../shared/types';

export class SchedulerService {
  private tasks: ScheduledTask[] = [];
  private running = false;

  public start(): void {
    if (this.running) return;
    this.running = true;

    // 09:15 IST Mon-Fri: Morning session sync & live option tick subscribe (NO stop-loss)
    const t0915 = cron.schedule(
      '15 9 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          await zebuLiveEngine.activateNextDayStopLoss0915(ist.dateStr);
          store.addSchedulerRecord({
            jobName: 'MORNING_PREP_0915',
            index: null,
            scheduledFor: new Date().toISOString(),
            status: 'SUCCESS',
            message: `LIVE 09:15 IST morning prep completed (No SL · awaiting 09:16 IST exit) for ${ist.dateStr}`,
          });
          return;
        }

        await executionEngine.reconcileWithBroker();
        store.addSchedulerRecord({
          jobName: 'MORNING_PREP_0915',
          index: null,
          scheduledFor: new Date().toISOString(),
          status: 'SUCCESS',
          message: `PAPER 09:15 IST morning prep completed (No SL · awaiting 09:16 IST exit)`,
        });
      },
      { timezone: IST_TIMEZONE }
    );

    // 09:16 IST Mon-Fri: Mandatory market exit for any remaining open positions
    const t0916 = cron.schedule(
      '16 9 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          await zebuLiveEngine.executeMandatoryExit0916(ist.dateStr);
          store.addSchedulerRecord({
            jobName: 'MANDATORY_EXIT_0916',
            index: null,
            scheduledFor: new Date().toISOString(),
            status: 'SUCCESS',
            message: `LIVE mandatory 09:16 IST 4-step Safe Exit completed for ${ist.dateStr}`,
          });
          return;
        }

        const openPositions = executionEngine.getOpenPositions();
        for (const pos of openPositions) {
          const prem = marketDataService.getOptionPremium(pos.contractSymbol, pos.index);
          if (prem == null) continue;
          await executionEngine.processExitTick({
            positionId: pos.id,
            currentDate: ist.dateStr,
            currentTimeIst: '09:16',
            currentPremium: prem,
          });
        }
        store.addSchedulerRecord({
          jobName: 'MANDATORY_EXIT_0916',
          index: null,
          scheduledFor: new Date().toISOString(),
          status: 'SUCCESS',
          message: `PAPER executed mandatory 09:16 IST exit sweep across ${openPositions.length} position(s)`,
        });
      },
      { timezone: IST_TIMEZONE }
    );

    // 09:20 IST Mon-Fri: Mandatory market exit for Overnight SENSEX 09:20 positions
    const t0920 = cron.schedule(
      '20 9 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          await zebuLiveEngine.executeMandatoryExit0920(ist.dateStr);
          store.addSchedulerRecord({
            jobName: 'MANDATORY_EXIT_0920',
            index: 'SENSEX',
            scheduledFor: new Date().toISOString(),
            status: 'SUCCESS',
            message: `LIVE mandatory 09:20 IST 4-step Safe Exit completed for SENSEX 09:20 (${ist.dateStr})`,
          });
        }
      },
      { timezone: IST_TIMEZONE }
    );

    // 15:20 IST Mon-Fri: Daily Signal Evaluation & Independent NIFTY + SENSEX (09:16) + SENSEX (09:20) Entry
    const t1520 = cron.schedule(
      '20 15 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          // Run NIFTY (09:16) and SENSEX (09:16 -> 09:20 ATM -> 09:20 1-strike ITM) independently
          const runLeg = async (
            index: IndexSymbol,
            exitTimeIst: '09:16' | '09:20',
            jobName: string,
            isItmLeg = false
          ) => {
            try {
              const res = await zebuLiveEngine.executeLiveEntryForIndex(
                index,
                ist.dateStr,
                exitTimeIst,
                isItmLeg
              );
              store.addSchedulerRecord({
                jobName,
                index,
                scheduledFor: new Date().toISOString(),
                status: res.executed ? 'SUCCESS' : 'SKIPPED',
                message: res.reason,
              });
            } catch (err) {
              store.addSchedulerRecord({
                jobName,
                index,
                scheduledFor: new Date().toISOString(),
                status: 'FAILED',
                message: (err as Error).message,
              });
            }
          };

          await Promise.all([
            runLeg('NIFTY', '09:16', 'DAILY_SIGNAL_1520', false),
            (async () => {
              await runLeg('SENSEX', '09:16', 'DAILY_SIGNAL_1520', false);
              await runLeg('SENSEX', '09:20', 'DAILY_SIGNAL_1520_SENSEX_0920_ATM', false);
              await runLeg('SENSEX', '09:20', 'DAILY_SIGNAL_1520_SENSEX_0920_ITM', true);
            })(),
          ]);
          return;
        }

        for (const index of ['NIFTY', 'SENSEX'] as IndexSymbol[]) {
          const quote = marketDataService.getSignalQuoteFromCandles(index, ist.dateStr);
          if (!quote) {
            store.addSchedulerRecord({
              jobName: 'DAILY_SIGNAL_1520',
              index,
              scheduledFor: new Date().toISOString(),
              status: 'SKIPPED',
              message: `No 09:15/15:19 candle data available for ${index} on ${ist.dateStr}`,
            });
            continue;
          }
          const prem = marketDataService.getSamplePreviewPremium(index);
          const res = await executionEngine.evaluateAndEnter({
            index,
            tradingDate: ist.dateStr,
            open0915: quote.open0915,
            close1519: quote.close1519,
            optionPremium: prem,
          });
          store.addSchedulerRecord({
            jobName: 'DAILY_SIGNAL_1520',
            index,
            scheduledFor: new Date().toISOString(),
            status: res.executed ? 'SUCCESS' : 'SKIPPED',
            message: res.reason,
          });
        }
      },
      { timezone: IST_TIMEZONE }
    );

    this.tasks.push(t0915, t0916, t0920, t1520);
  }

  public stop(): void {
    for (const t of this.tasks) {
      t.stop();
    }
    this.tasks = [];
    this.running = false;
  }

  public getStatus() {
    return {
      running: this.running,
      timezone: IST_TIMEZONE,
      tradingMode: store.getState().settings.tradingMode,
      jobs: [
        { name: 'MORNING_PREP_0915', cron: '15 9 * * 1-5', timeIst: '09:15 IST' },
        { name: 'MANDATORY_EXIT_0916', cron: '16 9 * * 1-5', timeIst: '09:16 IST' },
        { name: 'MANDATORY_EXIT_0920', cron: '20 9 * * 1-5', timeIst: '09:20 IST' },
        { name: 'DAILY_SIGNAL_1520', cron: '20 15 * * 1-5', timeIst: '15:20 IST' },
      ],
      recentExecutions: store.getState().schedulerRecords.slice(0, 20),
    };
  }
}

export const schedulerService = new SchedulerService();
