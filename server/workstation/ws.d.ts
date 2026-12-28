declare module "ws" {
  namespace WebSocket {
    type RawData = Buffer | ArrayBuffer | Buffer[];
  }
  class WebSocket {
    static readonly OPEN: number;
    readonly readyState: number;
    constructor(url: string, options?: Record<string, unknown>);
    on(event: "message", listener: (data: RawData) => void): this;
    on(event: "close", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "open", listener: () => void): this;
    once(event: "open", listener: () => void): this;
    once(event: "error", listener: (error: Error) => void): this;
    send(data: string, callback?: (error?: Error) => void): void;
    close(): void;
  }
  export default WebSocket;
}
