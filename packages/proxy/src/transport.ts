/** Minimal transport surface implemented by minecraft-protocol (and fakes). */
export interface ProxyPacketMeta {
  name: string;
  state: string;
}

export interface ProxySocketInfo {
  remoteAddress?: string;
  remotePort?: number;
  localAddress?: string;
  localPort?: number;
}

export interface ProxyPeer {
  username?: string;
  state: string;
  socket?: ProxySocketInfo;
  write(name: string, data: unknown): void;
  end(reason?: string): void;
  on(event: 'packet', listener: (data: any, meta: ProxyPacketMeta) => void): unknown;
  on(event: 'end', listener: (reason?: string) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ProxyServer {
  port?: number;
  /** Node's net.Server surface; used to resolve ephemeral (`listen.port: 0`) ports. */
  socketServer?: { address(): { port: number } | string | null };
  on(event: 'login', listener: (client: ProxyPeer) => void): unknown;
  on(event: 'playerJoin', listener: (client: ProxyPeer) => void): unknown;
  on(event: 'listening', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'listening', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  close(callback?: () => void): unknown;
}

export interface ProxyTransport {
  createServer(options: Record<string, unknown>): ProxyServer;
  createClient(options: Record<string, unknown>): ProxyPeer;
}
