import crypto from 'crypto';
import { IndexSymbol, TradingMode } from '../../shared/types';

export interface BrokerOrderRequest {
  idempotencyKey: string;
  index: IndexSymbol;
  contractSymbol: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  lots: number;
  lotSize: number;
  marketPrice: number;
  mode: TradingMode;
  simulatePartialFillQty?: number;
  simulateRejectReason?: string;
}

export interface BrokerOrderResponse {
  brokerOrderId: string;
  status: 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED' | 'CANCELLED';
  filledQuantity: number;
  remainingQuantity: number;
  averagePrice: number;
  fills: Array<{
    brokerFillId: string;
    quantity: number;
    price: number;
    filledAtUtc: string;
  }>;
  rejectionReason?: string;
}

export interface BrokerPositionSnapshot {
  contractSymbol: string;
  index: IndexSymbol;
  quantity: number;
  averagePrice: number;
}

export interface IBrokerAdapter {
  readonly providerName: string;
  isConnected(): boolean;
  placeMarketOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse>;
  cancelOrder(brokerOrderId: string): Promise<{ cancelled: boolean; brokerOrderId: string }>;
  getOpenPositions(): Promise<BrokerPositionSnapshot[]>;
  setSimulatedPosition?(pos: BrokerPositionSnapshot | null, contractSymbol: string): void;
}

export class PaperBrokerAdapter implements IBrokerAdapter {
  public readonly providerName = 'PAPER_SIMULATOR';
  private connected = true;
  private ordersByIdempotency = new Map<string, BrokerOrderResponse>();
  private openPositions = new Map<string, BrokerPositionSnapshot>();
  private cancelledOrders = new Set<string>();

  public isConnected(): boolean {
    return this.connected;
  }

  public setConnected(connected: boolean): void {
    this.connected = connected;
  }

  public async placeMarketOrder(req: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    if (!this.connected) {
      throw new Error('Broker disconnected: unable to submit order');
    }

    // Idempotency check prevents duplicate order submission at broker boundary
    const existing = this.ordersByIdempotency.get(req.idempotencyKey);
    if (existing) {
      return existing;
    }

    const brokerOrderId = `PAPER-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    if (req.simulateRejectReason) {
      const rejected: BrokerOrderResponse = {
        brokerOrderId,
        status: 'REJECTED',
        filledQuantity: 0,
        remainingQuantity: req.quantity,
        averagePrice: 0,
        fills: [],
        rejectionReason: req.simulateRejectReason,
      };
      this.ordersByIdempotency.set(req.idempotencyKey, rejected);
      return rejected;
    }

    const filledQty =
      req.simulatePartialFillQty != null &&
      req.simulatePartialFillQty > 0 &&
      req.simulatePartialFillQty < req.quantity
        ? req.simulatePartialFillQty
        : req.quantity;

    const remainingQty = req.quantity - filledQty;
    const status = remainingQty === 0 ? 'FILLED' : 'PARTIALLY_FILLED';
    const now = new Date().toISOString();

    const response: BrokerOrderResponse = {
      brokerOrderId,
      status,
      filledQuantity: filledQty,
      remainingQuantity: remainingQty,
      averagePrice: Number(req.marketPrice.toFixed(2)),
      fills: [
        {
          brokerFillId: `FILL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          quantity: filledQty,
          price: Number(req.marketPrice.toFixed(2)),
          filledAtUtc: now,
        },
      ],
    };

    // Update simulated broker position book
    const current = this.openPositions.get(req.contractSymbol);
    if (req.side === 'BUY') {
      const nextQty = (current?.quantity ?? 0) + filledQty;
      this.openPositions.set(req.contractSymbol, {
        contractSymbol: req.contractSymbol,
        index: req.index,
        quantity: nextQty,
        averagePrice: req.marketPrice,
      });
    } else {
      const nextQty = Math.max(0, (current?.quantity ?? 0) - filledQty);
      if (nextQty === 0) {
        this.openPositions.delete(req.contractSymbol);
      } else {
        this.openPositions.set(req.contractSymbol, {
          contractSymbol: req.contractSymbol,
          index: req.index,
          quantity: nextQty,
          averagePrice: current?.averagePrice ?? req.marketPrice,
        });
      }
    }

    this.ordersByIdempotency.set(req.idempotencyKey, response);
    return response;
  }

  public async cancelOrder(brokerOrderId: string): Promise<{ cancelled: boolean; brokerOrderId: string }> {
    this.cancelledOrders.add(brokerOrderId);
    return { cancelled: true, brokerOrderId };
  }

  public async getOpenPositions(): Promise<BrokerPositionSnapshot[]> {
    return [...this.openPositions.values()];
  }

  public setSimulatedPosition(pos: BrokerPositionSnapshot | null, contractSymbol: string): void {
    if (!pos || pos.quantity <= 0) {
      this.openPositions.delete(contractSymbol);
    } else {
      this.openPositions.set(contractSymbol, pos);
    }
  }

  public reset(): void {
    this.ordersByIdempotency.clear();
    this.openPositions.clear();
    this.cancelledOrders.clear();
    this.connected = true;
  }
}

/**
 * Live broker adapter placeholder — intentionally blocks real order submission
 * until an official broker SDK (e.g. Fyers / Zerodha Kite / Upstox / Angel One)
 * is configured with valid API credentials and verified order reconciliation.
 */
export class LiveBrokerAdapter implements IBrokerAdapter {
  public readonly providerName = 'LIVE_BROKER_UNCONFIGURED';

  public isConnected(): boolean {
    return false;
  }

  public async placeMarketOrder(): Promise<BrokerOrderResponse> {
    throw new Error(
      'Live broker integration is not configured. Configure a verified broker adapter (e.g. Fyers / Zerodha Kite) before enabling live order execution.'
    );
  }

  public async cancelOrder(brokerOrderId: string): Promise<{ cancelled: boolean; brokerOrderId: string }> {
    throw new Error(`Live broker not configured to cancel ${brokerOrderId}`);
  }

  public async getOpenPositions(): Promise<BrokerPositionSnapshot[]> {
    throw new Error('Live broker not configured to fetch positions');
  }
}

export const paperBroker = new PaperBrokerAdapter();
export const liveBroker = new LiveBrokerAdapter();
