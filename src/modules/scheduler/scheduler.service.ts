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

    // 09:15 IST Mon-Fri: Reconcile overnight positions & evaluate opening tick against 30% SL
    const t0915 = cron.schedule(
      '15 9 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          await zebuLiveEngine.activateNextDayStopLoss0915(ist.dateStr);
          store.addSchedulerRecord({
            jobName: 'SL_ACTIVATION_0915',
            index: null,
            scheduledFor: new Date().toISOString(),
            status: 'SUCCESS',
            message: `LIVE 09:15 IST SL-LMT / gap-down evaluation completed for ${ist.dateStr}`,
          });
          return;
        }

        await executionEngine.reconcileWithBroker();
        const openPositions = executionEngine.getOpenPositions();
        for (const pos of openPositions) {
          const prem = marketDataService.getOptionPremium(pos.contractSymbol, pos.index);
          if (prem == null) continue;
          await executionEngine.processExitTick({
            positionId: pos.id,
            currentDate: ist.dateStr,
            currentTimeIst: '09:15',
            currentPremium: prem,
            isOpeningTickAt0915: true,
          });
        }
        store.addSchedulerRecord({
          jobName: 'SL_ACTIVATION_0915',
          index: null,
          scheduledFor: new Date().toISOString(),
          status: 'SUCCESS',
          message: `PAPER evaluated ${openPositions.length} open overnight position(s) at 09:15 IST`,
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

    // 15:20 IST Mon-Fri: Daily Signal Evaluation & Independent NIFTY + SENSEX Entry
    const t1520 = cron.schedule(
      '20 15 * * 1-5',
      async () => {
        const ist = getIstParts();
        if (!isTradingDay(ist.dateStr)) return;
        const mode = store.getState().settings.tradingMode;

        if (mode === 'LIVE') {
          // Run NIFTY and SENSEX independently so one index can never block the other
          await Promise.all(
            (['NIFTY', 'SENSEX'] as IndexSymbol[]).map(async (index) => {
              try {
                const res = await zebuLiveEngine.executeLiveEntryForIndex(index, ist.dateStr);
                store.addSchedulerRecord({
                  jobName: 'DAILY_SIGNAL_1520',
                  index,
                  scheduledFor: new Date().toISOString(),
                  status: res.executed ? 'SUCCESS' : 'SKIPPED',
                  message: res.reason,
                });
              } catch (err) {
                store.addSchedulerRecord({
                  jobName: 'DAILY_SIGNAL_1520',
                  index,
                  scheduledFor: new Date().toISOString(),
                  status: 'FAILED',
                  message: (err as Error).message,
                });
              }
            })
          );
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

    this.tasks.push(t0915, t0916, t1520);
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
        { name: 'SL_ACTIVATION_0915', cron: '15 9 * * 1-5', timeIst: '09:15 IST' },
        { name: 'MANDATORY_EXIT_0916', cron: '16 9 * * 1-5', timeIst: '09:16 IST' },
        { name: 'DAILY_SIGNAL_1520', cron: '20 15 * * 1-5', timeIst: '15:20 IST' },
      ],
      recentExecutions: store.getState().schedulerRecords.slice(0, 20),
    };
  }
}

export const schedulerService = new SchedulerService();
