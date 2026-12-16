import { Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { executionEngine } from '../execution/execution.engine';
import { getIstParts } from '../../common/time';

export class WebSocketHub {
  private wss: WebSocketServer | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  public attach(server: HttpServer): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });

    this.wss.on('connection', (ws) => {
      ws.send(
        JSON.stringify({
          type: 'connected',
          serverTimeIst: getIstParts().timeStr,
          timestampUtc: new Date().toISOString(),
        })
      );
    });

    executionEngine.onEvent((event, payload) => {
      this.broadcast(event, payload);
    });

    this.heartbeatTimer = setInterval(() => {
      const ist = getIstParts();
      this.broadcast('heartbeat', {
        dateIst: ist.dateStr,
        timeIst: ist.timeStr,
        timestampUtc: new Date().toISOString(),
      });
    }, 5000);
  }

  public broadcast(type: string, payload: unknown): void {
    if (!this.wss) return;
    const msg = JSON.stringify({ type, payload, timestampUtc: new Date().toISOString() });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    }
  }

  public close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.wss?.close();
    this.wss = null;
  }
}

export const wsHub = new WebSocketHub();
