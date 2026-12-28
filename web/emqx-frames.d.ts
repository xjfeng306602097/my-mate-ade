export function isEmqxHello(packet: Uint8Array): boolean;
export function emqxFrames(role: "host" | "app", handlers: {
  publish(packet: Uint8Array, done: (error?: Error | null) => void): void;
  message(data: string | ArrayBuffer): void;
  close(code: number): void;
}): {
  readonly bufferedAmount: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  receive(packet: Uint8Array): void;
  close(code?: number): void;
  destroy(): void;
};
