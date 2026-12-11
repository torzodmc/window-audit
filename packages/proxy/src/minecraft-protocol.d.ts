declare module 'minecraft-protocol' {
  import type { EventEmitter } from 'node:events';

  export interface PacketMeta {
    name: string;
    state: string;
    size?: number;
  }

  export interface Client extends EventEmitter {
    username?: string;
    state: string;
    socket?: {
      remoteAddress?: string;
      remotePort?: number;
      localAddress?: string;
      localPort?: number;
    };
    write(name: string, data: unknown): void;
    end(reason?: string): void;
    on(event: 'packet', listener: (data: any, meta: PacketMeta) => void): this;
    on(event: 'end' | 'close', listener: () => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
  }

  export interface Server extends EventEmitter {
    port?: number;
    clients?: Record<string, Client>;
    on(event: 'login', listener: (client: Client) => void): this;
    on(event: 'listening', listener: () => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    close(callback?: () => void): void;
  }

  export function createServer(options: Record<string, unknown>): Server;
  export function createClient(options: Record<string, unknown>): Client;
  export const states: Record<string, string> & { PLAY: string };

  const mc: {
    createServer: typeof createServer;
    createClient: typeof createClient;
    states: typeof states;
  };
  export default mc;
}
