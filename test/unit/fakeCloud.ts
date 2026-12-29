import * as http from 'http';
import { AddressInfo } from 'net';

/** A small stand-in for the Risco Cloud API, shaped after pyrisco's tests. */
export class FakeCloud {
  server!: http.Server;
  baseUrl = '';
  logins = 0;
  armedState = 1;
  zoneStatus = 0;
  bypassed = false;
  /** Answer the next N GetState calls that ask the panel with result 72. */
  panelUnreachable = 0;
  /**
   * The panel is offline: calls that ask the panel get result 72, and calls
   * that don't get the state from when it went offline.
   */
  offline = false;
  private cached: ReturnType<FakeCloud['state']> | null = null;
  /** Answer the next N GetState calls without the partitions and zones. */
  omitLists = 0;
  /** Answer the next N logins with a server error and no token. */
  loginErrors = 0;
  /** Answer the next N site calls with status 401. */
  expireSessions = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  requests: { path: string; body: any }[] = [];
  private sse: http.ServerResponse[] = [];

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/webapi`;
    return this;
  }

  async stop(): Promise<void> {
    for (const res of this.sse) {
      res.end();
    }
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  state() {
    return {
      partitions: [{ id: 0, armedState: this.armedState, alarmState: 0, exitDelayTO: 0, groups: [{ id: 0, state: 1 }] }],
      zones: [
        { zoneID: 0, zoneName: 'Front door', zoneType: 1, status: this.bypassed ? 2 : this.zoneStatus },
        { zoneID: 1, zoneName: 'Hall', zoneType: 1, status: 0 },
      ],
    };
  }

  sendRuntimeUpdate(data: Record<string, unknown>): void {
    for (const res of this.sse) {
      res.write(`event: runtimeUpdate\r\ndata: ${JSON.stringify(data)}\r\n\r\n`);
    }
  }

  get sseClients(): number {
    return this.sse.filter((r) => !r.writableEnded && !r.destroyed).length;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url!, 'http://x');
    const path = url.pathname.replace('/webapi', '');
    if (req.method === 'GET' && path.endsWith('/sse/connect')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': hello\n\n');
      this.sse.push(res);
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      this.requests.push({ path, body });
      const send = (json: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (path === '/api/auth/login') {
        this.logins++;
        if (this.loginErrors > 0) {
          this.loginErrors--;
          return send({ status: 500, errorText: 'Internal server error' });
        }
        if (body.password !== 'secret') {
          return send({ status: 401, errorText: 'bad' });
        }
        return send({ status: 200, response: { accessToken: 'token' } });
      }
      if (req.headers.authorization !== 'Bearer token') {
        return send({ status: 401, errorText: 'no token' });
      }
      if (path === '/api/wuws/site/GetAll') {
        return send({ status: 200, result: 0, response: [{ id: 7, name: 'Home', siteUUID: 'uuid-7' }] });
      }
      if (path === '/api/wuws/site/7/Login') {
        return send({ status: 200, result: 0, response: { sessionId: 'session' } });
      }
      if (this.expireSessions > 0) {
        this.expireSessions--;
        return send({ status: 401, errorText: 'expired' });
      }
      if (!this.offline) {
        this.cached = null;
      } else if (path.includes('/ControlPanel/') && !path.endsWith('/GetEventLog')) {
        this.cached ??= this.state();
        if (body.fromControlPanel) {
          return send({ status: 200, result: 72 });
        }
        const cached = this.cached;
        return send({ status: 200, result: 0, response: path.endsWith('/GetState') ? { state: { status: cached } } : cached });
      }
      if (path === '/api/wuws/site/7/ControlPanel/GetState') {
        if (this.omitLists > 0) {
          this.omitLists--;
          return send({ status: 200, result: 0, response: { state: { status: {} } } });
        }
        if (body.fromControlPanel && this.panelUnreachable > 0) {
          this.panelUnreachable--;
          return send({ status: 200, result: 72 });
        }
        return send({ status: 200, result: 0, response: { state: { status: this.state() } } });
      }
      if (path === '/api/wuws/site/7/ControlPanel/PartArm') {
        const p = body.partitions[0];
        if (p.armedState) {
          this.armedState = p.armedState;
        }
        return send({ status: 200, result: 0, response: this.state() });
      }
      if (path === '/api/wuws/site/7/ControlPanel/SetZoneBypassStatus') {
        this.bypassed = body.zones[0].Status === 2;
        return send({ status: 200, result: 0, response: this.state() });
      }
      if (path === '/api/wuws/site/7/ControlPanel/GetEventLog') {
        return send({ status: 200, result: 0, response: { controlPanelEventsList: [
          { eventId: 13, eventText: 'Armed', eventName: 'Arm', logTime: '2026-12-08T10:00:00Z', group: 1,
            groupName: 'Arm', sourceType: 2, sourceID: 1, partAssociationCSV: '0', priority: 1 },
        ] } });
      }
      res.writeHead(404);
      res.end();
    });
  }
}
