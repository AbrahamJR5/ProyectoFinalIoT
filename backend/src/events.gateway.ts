import { WebSocketGateway, WebSocketServer, OnGatewayConnection } from '@nestjs/websockets';
import { Server, WebSocket } from 'ws';
import { IncomingMessage } from 'node:http';
@WebSocketGateway({ path: '/ws', maxPayload: 1024 })
export class EventsGateway implements OnGatewayConnection {
  @WebSocketServer() server!: Server;
  handleConnection(client: WebSocket, req: IncomingMessage) {
    let valid = false;
    try { valid = new URL(req.headers.origin ?? '').host === req.headers.host; } catch {}
    if (!valid) {client.close(1008, 'Origen no permitido'); return;}
    client.send(JSON.stringify({event:'refresh'}));
  }
  refresh() {
    for (const c of this.server?.clients ?? []) {
      if (c.readyState === WebSocket.OPEN) {
        if (c.bufferedAmount > 65536) c.terminate();
        else c.send(JSON.stringify({event:'refresh'}));
      }
    }
  }
}
